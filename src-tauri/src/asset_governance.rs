//! Unified Global AI Asset Governance Engine (Skills & MCP).
//!
//! Provides:
//! 1. Unified global inventory merging CC-Switch DB (`~/.cc-switch/cc-switch.db`),
//!    filesystem directories/junctions, and live engine configs (Claude, Codex, AGY, Gemini).
//! 2. Unified 8-category purpose classification (built-in rules + DB manual overrides + custom tags).
//! 3. Strict real-usage frequency scanner across Claude JSONL, Codex JSONL, and CC-Switch session index:
//!    - Skills: separates hard invokes (`/skill`, `$skill`, `Skill` tool_use, `SKILL.md` read) from mentions.
//!    - MCP: counts ONLY real `tool_use` / `function_call` invocations (`mcp__<server>__*`), never prompt declarations.
//! 4. Safe bidirectional mutations:
//!    - Per-engine & global disable/enable syncing `cc-switch.db` (with `.ai-pm.bak` backup),
//!      engine junctions, AGY `skills.json` exclude, `~/.claude.json`, `~/.gemini/config/mcp_config.json`,
//!      and `~/.codex/config.toml` (via `toml_edit` preserving comments).
//!    - Recoverable Trash Vault (`~/.cc-switch/.skills-trash/` + SQLite `asset_trash` snapshot) with
//!      1-click Restore and explicitly confirmed Purge.

use crate::antigravity::{self, matches_agy_pattern};
use crate::claude_config::{
    classify_mcp_category, classify_skill_category, estimate_mcp_always_on_tokens,
    estimate_skill_tokens_for_mode, parse_markdown_frontmatter_rich, summarize_mcp_entry,
    write_json_atomically_with_backup,
};
use crate::db::{AssetTrashRow, AssetUsageCacheRow, Database};
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, UNIX_EPOCH};
use toml_edit::{Array, DocumentMut, Item, Table, Value as TomlValue};
use uuid::Uuid;

#[cfg(windows)]
use std::os::windows::fs::MetadataExt;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

pub const VALID_ASSET_CATEGORIES: &[&str] = &[
    "dev", "audit", "finance", "office", "media", "thinking", "notes", "other",
];

// ============================================================================
// Data Models (camelCase IPC contract)
// ============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AssetEngineFlags {
    pub claude: bool,
    pub codex: bool,
    pub agy: bool,
    pub gemini: bool,
}

impl AssetEngineFlags {
    pub fn any_enabled(&self) -> bool {
        self.claude || self.codex || self.agy || self.gemini
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetEnginePatch {
    pub claude: Option<bool>,
    pub codex: Option<bool>,
    pub agy: Option<bool>,
    pub gemini: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetUsageMetric {
    pub invoke_count: u64,
    pub mention_count: u64,
    pub session_count: u64,
    pub last_used_at: Option<String>,
    pub scanned_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GovernedSkillItem {
    pub dir_name: String,
    pub name: String,
    pub description: String,
    pub repo: Option<String>,
    pub branch: Option<String>,
    pub auto_category: String,
    pub effective_category: String,
    pub category_overridden: bool,
    pub custom_tags: Vec<String>,
    pub cc_switch_enabled: AssetEngineFlags,
    pub live_enabled: AssetEngineFlags,
    pub agy_excluded: bool,
    pub agy_ghost_loaded: bool,
    pub in_cc_switch_db: bool,
    pub disk_bytes: u64,
    pub file_count: usize,
    pub estimated_tokens: u64,
    pub usage: Option<AssetUsageMetric>,
    pub signals: Vec<String>,
    pub missing_deps: Vec<String>,
    pub local_synced_at: Option<String>,
    pub entry_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GovernedMcpItem {
    pub name: String,
    pub description: String,
    pub source_kind: String,
    pub transport: String,
    pub target_summary: String,
    pub auto_category: String,
    pub effective_category: String,
    pub category_overridden: bool,
    pub custom_tags: Vec<String>,
    pub cc_switch_enabled: AssetEngineFlags,
    pub live_enabled: AssetEngineFlags,
    pub in_cc_switch_db: bool,
    pub estimated_tokens: u64,
    pub usage: Option<AssetUsageMetric>,
    pub signals: Vec<String>,
    pub possible_duplicate_of: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetTrashItem {
    pub id: String,
    pub asset_kind: String,
    pub asset_id: String,
    pub display_name: String,
    pub category: Option<String>,
    pub original_path: Option<String>,
    pub trash_path: Option<String>,
    pub size_bytes: u64,
    pub deleted_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetGovernanceSummary {
    pub skills_total: usize,
    pub skills_active: usize,
    pub skills_all_disabled: usize,
    pub skills_zero_usage: usize,
    pub skills_agy_ghost: usize,
    pub skills_active_tokens: u64,
    pub skills_total_bytes: u64,
    pub mcps_total: usize,
    pub mcps_active: usize,
    pub mcps_all_disabled: usize,
    pub mcps_zero_usage: usize,
    pub mcps_active_tokens: u64,
    pub trash_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetGovernanceSnapshot {
    pub skills: Vec<GovernedSkillItem>,
    pub mcps: Vec<GovernedMcpItem>,
    pub trash: Vec<AssetTrashItem>,
    pub last_usage_scan_at: Option<String>,
    pub summary: AssetGovernanceSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetActionReport {
    pub ok: bool,
    pub affected_count: usize,
    pub skipped_count: usize,
    pub warnings: Vec<String>,
    pub message: String,
}

// ============================================================================
// Validation & Filesystem Helpers
// ============================================================================

fn validate_asset_name(raw: &str, kind_label: &str) -> Result<String, String> {
    let s = raw.trim();
    if s.is_empty()
        || s == "."
        || s == ".."
        || s.contains('/')
        || s.contains('\\')
        || s.contains("..")
        || s.chars().any(|c| c.is_control())
    {
        return Err(format!("无效的{kind_label}标识：{raw}"));
    }
    Ok(s.to_string())
}

fn epoch_secs(raw: i64) -> Option<i64> {
    if raw <= 0 {
        None
    } else if raw > 10_000_000_000 {
        Some(raw / 1000)
    } else {
        Some(raw)
    }
}

fn epoch_to_iso(secs: Option<i64>) -> Option<String> {
    secs.and_then(|s| DateTime::<Utc>::from_timestamp(s, 0))
        .map(|dt| dt.to_rfc3339())
}

fn dir_size_and_files(root: &Path) -> (u64, usize) {
    if !root.is_dir() {
        return (0, 0);
    }
    let mut bytes = 0u64;
    let mut files = 0usize;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            let p = entry.path();
            let Ok(meta) = fs::symlink_metadata(&p) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push(p);
            } else {
                bytes = bytes.saturating_add(meta.len());
                files = files.saturating_add(1);
            }
        }
    }
    (bytes, files)
}

fn is_link_or_junction(path: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        false
    }
}

fn create_dir_link(link_path: &Path, target_dir: &Path) -> Result<(), String> {
    if let Some(parent) = link_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    if link_path.exists() || is_link_or_junction(link_path) {
        return Ok(());
    }
    #[cfg(windows)]
    {
        let mut cmd = Command::new("cmd");
        cmd.args([
            "/C",
            "mklink",
            "/J",
            &link_path.to_string_lossy(),
            &target_dir.to_string_lossy(),
        ]);
        cmd.creation_flags(CREATE_NO_WINDOW);
        let out = cmd
            .output()
            .map_err(|e| format!("创建目录联接失败: {e}"))?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr);
            let stdout = String::from_utf8_lossy(&out.stdout);
            return Err(format!(
                "mklink /J 失败: {} {}",
                stdout.trim(),
                stderr.trim()
            ));
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        std::os::unix::fs::symlink(target_dir, link_path)
            .map_err(|e| format!("创建符号链接失败: {e}"))
    }
}

fn remove_dir_link_safely(link_path: &Path) -> Result<bool, String> {
    if fs::symlink_metadata(link_path).is_err() {
        return Ok(false);
    }
    if !is_link_or_junction(link_path) {
        return Err(format!(
            "{} 不是符号链接/目录联接，为防误删已跳过移除",
            link_path.display()
        ));
    }
    fs::remove_dir(link_path)
        .or_else(|_| fs::remove_file(link_path))
        .map_err(|e| format!("移除链接 {} 失败: {e}", link_path.display()))?;
    Ok(true)
}

fn move_dir_safely(src: &Path, dst: &Path) -> Result<(), String> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目标目录失败: {e}"))?;
    }
    match fs::rename(src, dst) {
        Ok(()) => Ok(()),
        Err(_) => {
            crate::claude_config::copy_dir_recursive(src, dst)?;
            fs::remove_dir_all(src).map_err(|e| format!("清理原目录失败: {e}"))?;
            Ok(())
        }
    }
}

fn backup_file_if_exists(path: &Path) -> Result<(), String> {
    if !path.is_file() {
        return Ok(());
    }
    let bak = PathBuf::from(format!("{}.ai-pm.bak", path.to_string_lossy()));
    fs::copy(path, &bak).map_err(|e| format!("备份 {} 失败: {e}", path.display()))?;
    Ok(())
}

fn open_cc_switch_rw(home: &Path) -> Result<Option<Connection>, String> {
    let db_path = home.join(".cc-switch").join("cc-switch.db");
    if !db_path.is_file() {
        return Ok(None);
    }
    backup_file_if_exists(&db_path)?;
    let conn = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("打开 cc-switch.db 失败: {e}"))?;
    let _ = conn.busy_timeout(Duration::from_millis(5000));
    Ok(Some(conn))
}

fn table_columns(conn: &Connection, table: &str) -> HashSet<String> {
    let sql = format!("PRAGMA table_info({table})");
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return HashSet::new();
    };
    let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(1)) else {
        return HashSet::new();
    };
    rows.flatten().map(|s| s.to_ascii_lowercase()).collect()
}

fn read_row_as_json(
    conn: &Connection,
    table: &str,
    where_col: &str,
    key: &str,
) -> Option<Value> {
    let sql = format!("SELECT * FROM {table} WHERE {where_col} = ?1 LIMIT 1");
    let mut stmt = conn.prepare(&sql).ok()?;
    let col_names: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
    let mut rows = stmt.query(params![key]).ok()?;
    let row = rows.next().ok()??;
    let mut map = Map::new();
    for (idx, col) in col_names.iter().enumerate() {
        let val = match row.get_ref(idx).ok()? {
            rusqlite::types::ValueRef::Null => Value::Null,
            rusqlite::types::ValueRef::Integer(i) => Value::Number(i.into()),
            rusqlite::types::ValueRef::Real(f) => serde_json::Number::from_f64(f)
                .map(Value::Number)
                .unwrap_or(Value::Null),
            rusqlite::types::ValueRef::Text(t) => {
                Value::String(String::from_utf8_lossy(t).to_string())
            }
            rusqlite::types::ValueRef::Blob(_) => Value::Null,
        };
        map.insert(col.clone(), val);
    }
    Some(Value::Object(map))
}

fn restore_json_row_to_table(conn: &Connection, table: &str, row_json: &Value) -> Result<(), String> {
    let Some(obj) = row_json.as_object() else {
        return Ok(());
    };
    let valid_cols = table_columns(conn, table);
    let mut cols = Vec::new();
    let mut values: Vec<rusqlite::types::Value> = Vec::new();
    for (k, v) in obj {
        if !valid_cols.contains(&k.to_ascii_lowercase()) {
            continue;
        }
        cols.push(k.as_str());
        let sv = match v {
            Value::Null => rusqlite::types::Value::Null,
            Value::Bool(b) => rusqlite::types::Value::Integer(if *b { 1 } else { 0 }),
            Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    rusqlite::types::Value::Integer(i)
                } else if let Some(f) = n.as_f64() {
                    rusqlite::types::Value::Real(f)
                } else {
                    rusqlite::types::Value::Null
                }
            }
            Value::String(s) => rusqlite::types::Value::Text(s.clone()),
            other => rusqlite::types::Value::Text(other.to_string()),
        };
        values.push(sv);
    }
    if cols.is_empty() {
        return Ok(());
    }
    let placeholders: Vec<String> = (1..=cols.len()).map(|i| format!("?{i}")).collect();
    let sql = format!(
        "INSERT OR REPLACE INTO {table} ({}) VALUES ({})",
        cols.join(", "),
        placeholders.join(", ")
    );
    conn.execute(&sql, rusqlite::params_from_iter(values.iter()))
        .map_err(|e| format!("还原 cc-switch.db.{table} 记录失败: {e}"))?;
    Ok(())
}

// ============================================================================
// Live Engine Readers (AGY skills.json, Claude, Codex, AGY MCP)
// ============================================================================

fn read_agy_global_skill_excludes(home: &Path) -> (bool, Vec<String>) {
    let manifest = home.join(".gemini").join("config").join("skills.json");
    let Ok(raw) = fs::read_to_string(&manifest) else {
        return (false, Vec::new());
    };
    let Ok(root) = serde_json::from_str::<Value>(&raw) else {
        return (false, Vec::new());
    };
    let cc_skills_key = crate::models::path_key(&home.join(".cc-switch").join("skills").to_string_lossy());
    let mut mounts_cc_switch = false;
    let mut excludes = Vec::new();
    if let Some(arr) = root.get("exclude").and_then(Value::as_array) {
        for v in arr {
            if let Some(s) = v.as_str() {
                excludes.push(s.to_string());
            }
        }
    }
    if let Some(entries) = root.get("entries").and_then(Value::as_array) {
        for e in entries {
            if let Some(p) = e.get("path").and_then(Value::as_str) {
                let norm = crate::models::path_key(p);
                if norm == cc_skills_key || norm.ends_with("/.cc-switch/skills") {
                    mounts_cc_switch = true;
                }
            }
            if let Some(arr) = e.get("exclude").and_then(Value::as_array) {
                for v in arr {
                    if let Some(s) = v.as_str() {
                        excludes.push(s.to_string());
                    }
                }
            }
        }
    }
    (mounts_cc_switch, excludes)
}

fn read_json_mcp_servers(path: &Path) -> BTreeMap<String, Value> {
    let Ok(raw) = fs::read_to_string(path) else {
        return BTreeMap::new();
    };
    let Ok(root) = serde_json::from_str::<Value>(&raw) else {
        return BTreeMap::new();
    };
    let mut out = BTreeMap::new();
    if let Some(map) = root.get("mcpServers").and_then(Value::as_object) {
        for (k, v) in map {
            out.insert(k.clone(), v.clone());
        }
    }
    out
}

fn read_codex_mcp_servers(home: &Path) -> BTreeMap<String, (bool, Value)> {
    let cfg_path = home.join(".codex").join("config.toml");
    let Ok(raw) = fs::read_to_string(&cfg_path) else {
        return BTreeMap::new();
    };
    let Ok(doc) = raw.parse::<DocumentMut>() else {
        return BTreeMap::new();
    };
    let mut out = BTreeMap::new();
    let Some(mcp_tbl) = doc.get("mcp_servers").and_then(|i| i.as_table_like()) else {
        return out;
    };
    for (name, item) in mcp_tbl.iter() {
        let Some(tbl) = item.as_table_like() else {
            continue;
        };
        let enabled = tbl
            .get("enabled")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let mut obj = Map::new();
        if let Some(cmd) = tbl.get("command").and_then(|v| v.as_str()) {
            obj.insert("command".to_string(), Value::String(cmd.to_string()));
        }
        if let Some(url) = tbl.get("url").and_then(|v| v.as_str()) {
            obj.insert("url".to_string(), Value::String(url.to_string()));
        }
        if let Some(args) = tbl.get("args").and_then(|v| v.as_array()) {
            let arr: Vec<Value> = args
                .iter()
                .filter_map(|v| v.as_str().map(|s| Value::String(s.to_string())))
                .collect();
            if !arr.is_empty() {
                obj.insert("args".to_string(), Value::Array(arr));
            }
        }
        out.insert(name.to_string(), (enabled, Value::Object(obj)));
    }
    out
}

fn detect_skill_missing_deps(dir_name: &str) -> Vec<String> {
    let mut missing = Vec::new();
    let lower = dir_name.to_ascii_lowercase();
    let env_unset = |k: &str| std::env::var(k).map(|v| v.trim().is_empty()).unwrap_or(true);
    let cli_missing = |bin: &str| {
        let Some(path_os) = std::env::var_os("PATH") else {
            return true;
        };
        for dir in std::env::split_paths(&path_os) {
            #[cfg(windows)]
            let candidates = [
                format!("{bin}.exe"),
                format!("{bin}.cmd"),
                format!("{bin}.bat"),
                format!("{bin}.com"),
                bin.to_string(),
            ];
            #[cfg(not(windows))]
            let candidates = [bin.to_string()];
            for c in candidates {
                if dir.join(c).is_file() {
                    return false;
                }
            }
        }
        true
    };

    if lower == "ima-skill"
        && (env_unset("IMA_OPENAPI_CLIENTID") || env_unset("IMA_OPENAPI_APIKEY"))
    {
        missing.push("缺少 IMA_OPENAPI 环境变量".to_string());
    }
    if lower.starts_with("orca") && cli_missing("orca") {
        missing.push("PATH 未检测到 orca CLI".to_string());
    }
    if (lower == "hyperframes" || lower == "hyperframes-cli") && cli_missing("hyperframes") {
        missing.push("PATH 未检测到 hyperframes CLI".to_string());
    }
    missing
}

// ============================================================================
// Snapshot Builder (Instant Read Using Cached Usage Stats)
// ============================================================================

struct CcSkillRow {
    name: String,
    description: String,
    repo: Option<String>,
    branch: Option<String>,
    enabled: AssetEngineFlags,
    synced_at: Option<String>,
}

struct CcMcpRow {
    description: String,
    server_config: Value,
    enabled: AssetEngineFlags,
}

fn read_cc_switch_skills(home: &Path) -> BTreeMap<String, CcSkillRow> {
    let mut out = BTreeMap::new();
    let db_path = home.join(".cc-switch").join("cc-switch.db");
    let Ok(conn) = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return out;
    };
    let _ = conn.busy_timeout(Duration::from_millis(1000));
    let cols = table_columns(&conn, "skills");
    if cols.is_empty() {
        return out;
    }
    let sel = |c: &str| {
        if cols.contains(c) {
            format!("COALESCE({c}, 0)")
        } else {
            "0".to_string()
        }
    };
    let sql = format!(
        "SELECT name, COALESCE(description, ''), COALESCE(directory, name),
                COALESCE(repo_owner, ''), COALESCE(repo_name, ''), COALESCE(repo_branch, ''),
                COALESCE(installed_at, 0), COALESCE(updated_at, 0),
                {}, {}, {}, {}
         FROM skills",
        sel("enabled_claude"),
        sel("enabled_codex"),
        sel("enabled_agy"),
        sel("enabled_gemini"),
    );
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return out;
    };
    let Ok(rows) = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, String>(4)?,
            r.get::<_, String>(5)?,
            r.get::<_, i64>(6)?,
            r.get::<_, i64>(7)?,
            r.get::<_, i64>(8)?,
            r.get::<_, i64>(9)?,
            r.get::<_, i64>(10)?,
            r.get::<_, i64>(11)?,
        ))
    }) else {
        return out;
    };
    for (name, desc, dir, owner, repo_name, branch, inst, upd, c, x, a, g) in rows.flatten() {
        let dir_clean = if dir.trim().is_empty() {
            name.trim().to_string()
        } else {
            dir.trim().to_string()
        };
        let repo = if !owner.trim().is_empty() && !repo_name.trim().is_empty() {
            Some(format!("{}/{}", owner.trim(), repo_name.trim()))
        } else {
            None
        };
        let sync_ts = epoch_secs(inst).max(epoch_secs(upd));
        out.insert(
            dir_clean,
            CcSkillRow {
                name: name.trim().to_string(),
                description: desc.trim().to_string(),
                repo,
                branch: if branch.trim().is_empty() {
                    None
                } else {
                    Some(branch.trim().to_string())
                },
                enabled: AssetEngineFlags {
                    claude: c != 0,
                    codex: x != 0,
                    agy: a != 0,
                    gemini: g != 0,
                },
                synced_at: epoch_to_iso(sync_ts),
            },
        );
    }
    out
}

fn read_cc_switch_mcps(home: &Path) -> BTreeMap<String, CcMcpRow> {
    let mut out = BTreeMap::new();
    let db_path = home.join(".cc-switch").join("cc-switch.db");
    let Ok(conn) = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return out;
    };
    let _ = conn.busy_timeout(Duration::from_millis(1000));
    let cols = table_columns(&conn, "mcp_servers");
    if cols.is_empty() {
        return out;
    }
    let sel = |c: &str| {
        if cols.contains(c) {
            format!("COALESCE({c}, 0)")
        } else {
            "0".to_string()
        }
    };
    let sql = format!(
        "SELECT COALESCE(name, id), COALESCE(description, ''), COALESCE(server_config, '{{}}'),
                {}, {}, {}, {}
         FROM mcp_servers",
        sel("enabled_claude"),
        sel("enabled_codex"),
        sel("enabled_agy"),
        sel("enabled_gemini"),
    );
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return out;
    };
    let Ok(rows) = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, i64>(3)?,
            r.get::<_, i64>(4)?,
            r.get::<_, i64>(5)?,
            r.get::<_, i64>(6)?,
        ))
    }) else {
        return out;
    };
    for (name, desc, cfg_raw, c, x, a, g) in rows.flatten() {
        let name_clean = name.trim().to_string();
        if name_clean.is_empty() {
            continue;
        }
        let server_config = serde_json::from_str::<Value>(&cfg_raw)
            .unwrap_or_else(|_| Value::Object(Map::new()));
        out.insert(
            name_clean,
            CcMcpRow {
                description: desc.trim().to_string(),
                server_config,
                enabled: AssetEngineFlags {
                    claude: c != 0,
                    codex: x != 0,
                    agy: a != 0,
                    gemini: g != 0,
                },
            },
        );
    }
    out
}

pub fn get_asset_governance_snapshot_at(
    db: &Database,
    home: &Path,
) -> Result<AssetGovernanceSnapshot, String> {
    let skill_cat_overrides = db.list_asset_category_overrides("skill").unwrap_or_default();
    let mcp_cat_overrides = db.list_asset_category_overrides("mcp").unwrap_or_default();
    let skill_tags_map = db.list_asset_custom_tags("skill").unwrap_or_default();
    let mcp_tags_map = db.list_asset_custom_tags("mcp").unwrap_or_default();
    let (usage_map, last_usage_scan_at) = db.list_asset_usage_cache().unwrap_or_default();
    let trash_rows = db.list_asset_trash().unwrap_or_default();

    // --- 1. Build Governed Skills ---
    let cc_skills = read_cc_switch_skills(home);
    let cc_skills_root = home.join(".cc-switch").join("skills");
    let claude_skills_dir = home.join(".claude").join("skills");
    let codex_skills_dir = home.join(".codex").join("skills");
    let gemini_skills_dir = home.join(".gemini").join("config").join("skills");
    let (agy_mounts_cc, agy_excludes) = read_agy_global_skill_excludes(home);

    let mut all_skill_dirs: BTreeSet<String> = cc_skills.keys().cloned().collect();
    if let Ok(rd) = fs::read_dir(&cc_skills_root) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() {
                if let Some(dn) = p.file_name().and_then(|s| s.to_str()) {
                    if !dn.starts_with('.') {
                        all_skill_dirs.insert(dn.to_string());
                    }
                }
            }
        }
    }

    let mut skills: Vec<GovernedSkillItem> = Vec::with_capacity(all_skill_dirs.len());
    for dir_name in all_skill_dirs {
        let cc_row = cc_skills.get(&dir_name);
        let dir_path = cc_skills_root.join(&dir_name);
        let skill_md = dir_path.join("SKILL.md");

        let (fm_name, fm_desc) = if skill_md.is_file() {
            let head = crate::ai_registry::read_markdown_frontmatter_head(&skill_md)
                .unwrap_or_default();
            let fm = parse_markdown_frontmatter_rich(&head);
            (fm.name, fm.description)
        } else {
            (None, None)
        };

        let display_name = fm_name
            .filter(|s| !s.trim().is_empty())
            .or_else(|| cc_row.map(|r| r.name.clone()).filter(|s| !s.is_empty()))
            .unwrap_or_else(|| dir_name.clone());
        let description = fm_desc
            .filter(|s| !s.trim().is_empty())
            .or_else(|| cc_row.map(|r| r.description.clone()))
            .unwrap_or_default();
        let short_desc: String = description.chars().take(240).collect();

        let auto_category =
            classify_skill_category(&display_name, &dir_name, &description).to_string();
        let override_cat = skill_cat_overrides
            .get(&dir_name)
            .or_else(|| skill_cat_overrides.get(&display_name))
            .cloned();
        let category_overridden = override_cat.is_some();
        let effective_category = override_cat.unwrap_or_else(|| auto_category.clone());

        let custom_tags = skill_tags_map
            .get(&dir_name)
            .or_else(|| skill_tags_map.get(&display_name))
            .cloned()
            .unwrap_or_default();

        let cc_switch_enabled = cc_row.map(|r| r.enabled.clone()).unwrap_or_default();
        let agy_excluded = agy_excludes
            .iter()
            .any(|pat| matches_agy_pattern(pat, &dir_name));

        let live_claude = claude_skills_dir.join(&dir_name).exists();
        let live_codex = codex_skills_dir.join(&dir_name).exists();
        let live_gemini = gemini_skills_dir.join(&dir_name).exists();
        let live_agy = if agy_mounts_cc {
            dir_path.is_dir() && !agy_excluded
        } else {
            cc_switch_enabled.agy && !agy_excluded
        };
        let live_enabled = AssetEngineFlags {
            claude: live_claude,
            codex: live_codex,
            agy: live_agy,
            gemini: live_gemini,
        };

        let agy_ghost_loaded = !cc_switch_enabled.any_enabled() && live_agy;
        let (disk_bytes, file_count) = dir_size_and_files(&dir_path);
        let estimated_tokens = estimate_skill_tokens_for_mode(&display_name, &description, "on");

        let usage = usage_map
            .get(&("skill".to_string(), dir_name.to_ascii_lowercase()))
            .or_else(|| usage_map.get(&("skill".to_string(), display_name.to_ascii_lowercase())))
            .map(|r| AssetUsageMetric {
                invoke_count: r.invoke_count,
                mention_count: r.mention_count,
                session_count: r.session_count,
                last_used_at: r.last_used_at.clone(),
                scanned_at: r.scanned_at.clone(),
            });

        let missing_deps = detect_skill_missing_deps(&dir_name);
        let mut signals = Vec::new();
        if !live_enabled.any_enabled() {
            signals.push("all_disabled".to_string());
        }
        if agy_ghost_loaded {
            signals.push("agy_ghost_loaded".to_string());
        }
        if last_usage_scan_at.is_some()
            && usage.as_ref().map(|u| u.invoke_count).unwrap_or(0) == 0
        {
            signals.push("zero_usage".to_string());
        }
        if !missing_deps.is_empty() {
            signals.push("missing_dependency".to_string());
        }
        if disk_bytes >= 5 * 1024 * 1024 {
            signals.push("large_disk".to_string());
        }

        skills.push(GovernedSkillItem {
            dir_name: dir_name.clone(),
            name: display_name,
            description: short_desc,
            repo: cc_row.and_then(|r| r.repo.clone()),
            branch: cc_row.and_then(|r| r.branch.clone()),
            auto_category,
            effective_category,
            category_overridden,
            custom_tags,
            cc_switch_enabled,
            live_enabled,
            agy_excluded,
            agy_ghost_loaded,
            in_cc_switch_db: cc_row.is_some(),
            disk_bytes,
            file_count,
            estimated_tokens,
            usage,
            signals,
            missing_deps,
            local_synced_at: cc_row.and_then(|r| r.synced_at.clone()),
            entry_path: skill_md.to_string_lossy().to_string(),
        });
    }

    // --- 2. Build Governed MCPs (CC-Switch all + Live engines) ---
    let cc_mcps = read_cc_switch_mcps(home);
    let claude_mcps = read_json_mcp_servers(&home.join(".claude.json"));
    let agy_mcps = read_json_mcp_servers(&home.join(".gemini").join("config").join("mcp_config.json"));
    let codex_mcps = read_codex_mcp_servers(home);

    let mut all_mcp_names: BTreeSet<String> = cc_mcps.keys().cloned().collect();
    for k in claude_mcps.keys() {
        all_mcp_names.insert(k.clone());
    }
    for k in agy_mcps.keys() {
        all_mcp_names.insert(k.clone());
    }
    for k in codex_mcps.keys() {
        all_mcp_names.insert(k.clone());
    }

    // Detect near-duplicate MCP names (e.g. `qcc-document` vs `qcc-document-mcp`)
    let norm_mcp_key = |n: &str| {
        n.to_ascii_lowercase()
            .trim_end_matches("-mcp")
            .trim_end_matches("_mcp")
            .to_string()
    };
    let mut dup_groups: HashMap<String, Vec<String>> = HashMap::new();
    for name in &all_mcp_names {
        dup_groups
            .entry(norm_mcp_key(name))
            .or_default()
            .push(name.clone());
    }

    let mut mcps: Vec<GovernedMcpItem> = Vec::with_capacity(all_mcp_names.len());
    for name in all_mcp_names {
        let cc_row = cc_mcps.get(&name);
        let live_claude = claude_mcps.contains_key(&name);
        let live_agy = agy_mcps
            .get(&name)
            .map(|v| !v.get("disabled").and_then(Value::as_bool).unwrap_or(false))
            .unwrap_or(false);
        let live_codex = codex_mcps.get(&name).map(|(en, _)| *en).unwrap_or(false);
        let cc_switch_enabled = cc_row.map(|r| r.enabled.clone()).unwrap_or_default();
        let live_enabled = AssetEngineFlags {
            claude: live_claude,
            codex: live_codex,
            agy: live_agy,
            gemini: cc_switch_enabled.gemini,
        };

        let sample_cfg = cc_row
            .map(|r| r.server_config.clone())
            .or_else(|| claude_mcps.get(&name).cloned())
            .or_else(|| agy_mcps.get(&name).cloned())
            .or_else(|| codex_mcps.get(&name).map(|(_, v)| v.clone()))
            .unwrap_or_else(|| Value::Object(Map::new()));

        let view = summarize_mcp_entry(&name, &sample_cfg, "global", live_enabled.any_enabled());
        let transport = view.transport;
        let target_summary = view.target_summary;
        let source_kind = if sample_cfg.get("url").and_then(Value::as_str).is_some()
            || sample_cfg.get("serverUrl").and_then(Value::as_str).is_some()
        {
            "remote".to_string()
        } else if sample_cfg.get("command").and_then(Value::as_str).is_some() {
            "stdio".to_string()
        } else {
            "unknown".to_string()
        };

        let description = cc_row.map(|r| r.description.clone()).unwrap_or_default();
        let auto_category = classify_mcp_category(&name, &description).to_string();
        let override_cat = mcp_cat_overrides.get(&name).cloned();
        let category_overridden = override_cat.is_some();
        let effective_category = override_cat.unwrap_or_else(|| auto_category.clone());
        let custom_tags = mcp_tags_map.get(&name).cloned().unwrap_or_default();

        let token_group = if name.to_ascii_lowercase().starts_with("qcc-") {
            "qcc"
        } else if name.to_ascii_lowercase().contains("finance")
            || name.to_ascii_lowercase().contains("jianwei")
        {
            "finance"
        } else {
            "general"
        };
        let estimated_tokens = estimate_mcp_always_on_tokens(&name, token_group);

        let usage = usage_map
            .get(&("mcp".to_string(), name.to_ascii_lowercase()))
            .map(|r| AssetUsageMetric {
                invoke_count: r.invoke_count,
                mention_count: r.mention_count,
                session_count: r.session_count,
                last_used_at: r.last_used_at.clone(),
                scanned_at: r.scanned_at.clone(),
            });

        let possible_duplicate_of = dup_groups
            .get(&norm_mcp_key(&name))
            .filter(|g| g.len() > 1)
            .and_then(|g| g.iter().find(|other| *other != &name).cloned());

        let mut signals = Vec::new();
        if !live_enabled.any_enabled() {
            signals.push("all_disabled".to_string());
        }
        if last_usage_scan_at.is_some()
            && usage.as_ref().map(|u| u.invoke_count).unwrap_or(0) == 0
        {
            signals.push("zero_usage".to_string());
        }
        if possible_duplicate_of.is_some() {
            signals.push("possible_duplicate".to_string());
        }
        if cc_row.is_some()
            && (cc_switch_enabled.claude != live_enabled.claude
                || cc_switch_enabled.codex != live_enabled.codex
                || cc_switch_enabled.agy != live_enabled.agy)
        {
            signals.push("config_drift".to_string());
        }

        mcps.push(GovernedMcpItem {
            name,
            description,
            source_kind,
            transport,
            target_summary,
            auto_category,
            effective_category,
            category_overridden,
            custom_tags,
            cc_switch_enabled,
            live_enabled,
            in_cc_switch_db: cc_row.is_some(),
            estimated_tokens,
            usage,
            signals,
            possible_duplicate_of,
        });
    }

    let trash: Vec<AssetTrashItem> = trash_rows
        .into_iter()
        .map(|r| AssetTrashItem {
            id: r.id,
            asset_kind: r.asset_kind,
            asset_id: r.asset_id,
            display_name: r.display_name,
            category: r.category,
            original_path: r.original_path,
            trash_path: r.trash_path,
            size_bytes: r.size_bytes,
            deleted_at: r.deleted_at,
        })
        .collect();

    let summary = AssetGovernanceSummary {
        skills_total: skills.len(),
        skills_active: skills.iter().filter(|s| s.live_enabled.any_enabled()).count(),
        skills_all_disabled: skills
            .iter()
            .filter(|s| !s.live_enabled.any_enabled())
            .count(),
        skills_zero_usage: skills
            .iter()
            .filter(|s| s.signals.iter().any(|sig| sig == "zero_usage"))
            .count(),
        skills_agy_ghost: skills.iter().filter(|s| s.agy_ghost_loaded).count(),
        skills_active_tokens: skills
            .iter()
            .filter(|s| s.live_enabled.any_enabled())
            .map(|s| s.estimated_tokens)
            .sum(),
        skills_total_bytes: skills.iter().map(|s| s.disk_bytes).sum(),
        mcps_total: mcps.len(),
        mcps_active: mcps.iter().filter(|m| m.live_enabled.any_enabled()).count(),
        mcps_all_disabled: mcps
            .iter()
            .filter(|m| !m.live_enabled.any_enabled())
            .count(),
        mcps_zero_usage: mcps
            .iter()
            .filter(|m| m.signals.iter().any(|sig| sig == "zero_usage"))
            .count(),
        mcps_active_tokens: mcps
            .iter()
            .filter(|m| m.live_enabled.any_enabled())
            .map(|m| m.estimated_tokens)
            .sum(),
        trash_count: trash.len(),
    };

    Ok(AssetGovernanceSnapshot {
        skills,
        mcps,
        trash,
        last_usage_scan_at,
        summary,
    })
}

pub fn get_asset_governance_snapshot(db: &Database) -> Result<AssetGovernanceSnapshot, String> {
    let home = dirs::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    get_asset_governance_snapshot_at(db, &home)
}

// ============================================================================
// Strict Real-Usage Frequency Scanner (Skills + MCP)
// ============================================================================

#[derive(Default)]
struct UsageAccumulator {
    invoke_count: u64,
    mention_count: u64,
    sessions: HashSet<String>,
    last_used_ts: i64,
}

impl UsageAccumulator {
    fn record_invoke(&mut self, session_key: &str, ts: i64) {
        self.invoke_count = self.invoke_count.saturating_add(1);
        self.sessions.insert(session_key.to_string());
        if ts > self.last_used_ts {
            self.last_used_ts = ts;
        }
    }

    fn record_mention(&mut self, session_key: &str, ts: i64) {
        self.mention_count = self.mention_count.saturating_add(1);
        self.sessions.insert(session_key.to_string());
        if ts > self.last_used_ts {
            self.last_used_ts = ts;
        }
    }
}

fn collect_jsonl_files(root: &Path, out: &mut Vec<PathBuf>) {
    if !root.is_dir() {
        return;
    }
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() {
                stack.push(p);
            } else if p.extension().and_then(|s| s.to_str()) == Some("jsonl") {
                out.push(p);
            }
        }
    }
}

fn extract_mcp_server_from_tool_name(tool_name: &str) -> Option<String> {
    let rest = tool_name.strip_prefix("mcp__")?;
    let idx = rest.find("__")?;
    let server = &rest[..idx];
    if server.is_empty() {
        None
    } else {
        Some(server.to_ascii_lowercase())
    }
}

fn is_token_boundary(b: u8) -> bool {
    !(b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Scan user/message text for hard skill invocations (`/<name>`, `$<name>`, `skills/<name>/SKILL.md`)
/// and plain mentions of known skill IDs.
fn scan_text_for_skills(
    text: &str,
    known_skills: &HashSet<String>,
    skill_acc: &mut HashMap<String, UsageAccumulator>,
    session_key: &str,
    ts: i64,
) {
    let lower = text.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let len = bytes.len();

    // 1. Scan `/<skill>` and `$<skill>` tokens
    let mut i = 0usize;
    let mut invoked_here: HashSet<String> = HashSet::new();
    while i < len {
        let b = bytes[i];
        if (b == b'/' || b == b'$') && (i == 0 || is_token_boundary(bytes[i - 1])) {
            let start = i + 1;
            let mut end = start;
            while end < len
                && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'-' || bytes[end] == b'_')
            {
                end += 1;
            }
            if end > start {
                let candidate = &lower[start..end];
                if known_skills.contains(candidate) && invoked_here.insert(candidate.to_string()) {
                    skill_acc
                        .entry(candidate.to_string())
                        .or_default()
                        .record_invoke(session_key, ts);
                }
            }
            i = end;
        } else {
            i += 1;
        }
    }

    // 2. Scan `skills/<dir>/skill.md` references
    let mut search_from = 0usize;
    while let Some(pos) = lower[search_from..].find("skills") {
        let abs = search_from + pos + 6;
        if abs < len && (bytes[abs] == b'/' || bytes[abs] == b'\\') {
            let start = abs + 1;
            let mut end = start;
            while end < len
                && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'-' || bytes[end] == b'_')
            {
                end += 1;
            }
            if end > start {
                let candidate = &lower[start..end];
                if known_skills.contains(candidate) && invoked_here.insert(candidate.to_string()) {
                    skill_acc
                        .entry(candidate.to_string())
                        .or_default()
                        .record_invoke(session_key, ts);
                }
            }
        }
        search_from = abs.min(len);
    }

    // 3. Plain mentions for distinctive skill names (contains `-` or len >= 6)
    for sk in known_skills {
        if sk.len() < 6 && !sk.contains('-') {
            continue;
        }
        if invoked_here.contains(sk) {
            continue;
        }
        if let Some(pos) = lower.find(sk.as_str()) {
            let before_ok = pos == 0 || is_token_boundary(bytes[pos - 1]);
            let after_pos = pos + sk.len();
            let after_ok = after_pos >= len || is_token_boundary(bytes[after_pos]);
            if before_ok && after_ok {
                skill_acc
                    .entry(sk.clone())
                    .or_default()
                    .record_mention(session_key, ts);
            }
        }
    }
}

fn scan_claude_jsonl_file(
    path: &Path,
    known_skills: &HashSet<String>,
    skill_acc: &mut HashMap<String, UsageAccumulator>,
    mcp_acc: &mut HashMap<String, UsageAccumulator>,
) {
    let Ok(file) = File::open(path) else {
        return;
    };
    let file_ts = fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let session_key = path.to_string_lossy().to_string();
    let reader = BufReader::new(file);

    for line_res in reader.lines() {
        let Ok(line) = line_res else {
            continue;
        };
        if line.len() > 2_000_000 {
            continue;
        }
        // Fast pre-filter: only parse lines that could contain tool_use or user messages
        let maybe_tool = line.contains("\"tool_use\"")
            && (line.contains("mcp__") || line.contains("\"Skill\"") || line.contains("SKILL.md"));
        let maybe_user = line.contains("\"role\":\"user\"") || line.contains("\"role\": \"user\"");
        if !maybe_tool && !maybe_user {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let entry_ts = val
            .get("timestamp")
            .and_then(Value::as_str)
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            .map(|dt| dt.timestamp())
            .unwrap_or(file_ts);

        let msg = val.get("message").unwrap_or(&val);
        let role = msg.get("role").and_then(Value::as_str).unwrap_or("");
        if let Some(content) = msg.get("content") {
            match content {
                Value::String(text) if role == "user" => {
                    scan_text_for_skills(text, known_skills, skill_acc, &session_key, entry_ts);
                }
                Value::Array(blocks) => {
                    for block in blocks {
                        let btype = block.get("type").and_then(Value::as_str).unwrap_or("");
                        if btype == "tool_use" {
                            let tool_name =
                                block.get("name").and_then(Value::as_str).unwrap_or("");
                            // Strict MCP real tool_use invocation
                            if let Some(server) = extract_mcp_server_from_tool_name(tool_name) {
                                mcp_acc
                                    .entry(server)
                                    .or_default()
                                    .record_invoke(&session_key, entry_ts);
                            } else if tool_name == "Skill" {
                                if let Some(sk) = block
                                    .get("input")
                                    .and_then(|i| i.get("skill"))
                                    .and_then(Value::as_str)
                                {
                                    let norm = sk.trim().to_ascii_lowercase();
                                    if known_skills.contains(&norm) {
                                        skill_acc
                                            .entry(norm)
                                            .or_default()
                                            .record_invoke(&session_key, entry_ts);
                                    }
                                }
                            } else if tool_name == "Read" || tool_name == "read_file" {
                                if let Some(fp) = block
                                    .get("input")
                                    .and_then(|i| {
                                        i.get("file_path")
                                            .or_else(|| i.get("path"))
                                            .or_else(|| i.get("Path"))
                                    })
                                    .and_then(Value::as_str)
                                {
                                    if fp.to_ascii_lowercase().ends_with("skill.md") {
                                        scan_text_for_skills(
                                            fp,
                                            known_skills,
                                            skill_acc,
                                            &session_key,
                                            entry_ts,
                                        );
                                    }
                                }
                            }
                        } else if btype == "text" && role == "user" {
                            if let Some(text) = block.get("text").and_then(Value::as_str) {
                                scan_text_for_skills(
                                    text,
                                    known_skills,
                                    skill_acc,
                                    &session_key,
                                    entry_ts,
                                );
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }
}

fn scan_codex_jsonl_file(
    path: &Path,
    known_skills: &HashSet<String>,
    skill_acc: &mut HashMap<String, UsageAccumulator>,
    mcp_acc: &mut HashMap<String, UsageAccumulator>,
) {
    let Ok(file) = File::open(path) else {
        return;
    };
    let file_ts = fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let session_key = path.to_string_lossy().to_string();
    let reader = BufReader::new(file);

    for line_res in reader.lines() {
        let Ok(line) = line_res else {
            continue;
        };
        if line.len() > 2_000_000 {
            continue;
        }
        let maybe_tool = line.contains("function_call") || line.contains("custom_tool_call");
        let maybe_user = line.contains("user_message") || line.contains("\"role\":\"user\"");
        if !maybe_tool && !maybe_user {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let entry_ts = val
            .get("timestamp")
            .and_then(Value::as_str)
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            .map(|dt| dt.timestamp())
            .unwrap_or(file_ts);

        let payload = val.get("payload").unwrap_or(&val);
        let ptype = payload.get("type").and_then(Value::as_str).unwrap_or("");
        if ptype == "function_call" || ptype == "custom_tool_call" {
            let name = payload.get("name").and_then(Value::as_str).unwrap_or("");
            if let Some(server) = extract_mcp_server_from_tool_name(name) {
                mcp_acc
                    .entry(server)
                    .or_default()
                    .record_invoke(&session_key, entry_ts);
            }
        } else if ptype == "user_message" {
            if let Some(text) = payload.get("message").and_then(Value::as_str) {
                scan_text_for_skills(text, known_skills, skill_acc, &session_key, entry_ts);
            }
        } else if payload.get("role").and_then(Value::as_str) == Some("user") {
            if let Some(arr) = payload.get("content").and_then(Value::as_array) {
                for b in arr {
                    if let Some(text) = b.get("text").and_then(Value::as_str) {
                        scan_text_for_skills(text, known_skills, skill_acc, &session_key, entry_ts);
                    }
                }
            }
        }
    }
}

fn scan_cc_switch_session_index(
    home: &Path,
    known_skills: &HashSet<String>,
    skill_acc: &mut HashMap<String, UsageAccumulator>,
) {
    let idx_path = home.join(".cc-switch").join("session-index.db");
    if !idx_path.is_file() {
        return;
    }
    let Ok(conn) = Connection::open_with_flags(
        &idx_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return;
    };
    let _ = conn.busy_timeout(Duration::from_millis(1000));
    let Ok(mut stmt) = conn.prepare("SELECT id, c0 FROM message_text_content") else {
        return;
    };
    let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))) else {
        return;
    };
    // Only record invokes from session-index.db for skills that haven't been overstated,
    // using distinct synthetic session keys per row bucket.
    for (row_id, txt) in rows.flatten() {
        if txt.is_empty() {
            continue;
        }
        let session_key = format!("cc-idx:{}", row_id / 20);
        scan_text_for_skills(&txt, known_skills, skill_acc, &session_key, 0);
    }
}

pub fn refresh_asset_usage_stats_at(
    db: &Database,
    home: &Path,
) -> Result<AssetGovernanceSnapshot, String> {
    let snapshot_pre = get_asset_governance_snapshot_at(db, home)?;
    let mut known_skills: HashSet<String> = HashSet::new();
    for s in &snapshot_pre.skills {
        known_skills.insert(s.dir_name.to_ascii_lowercase());
        known_skills.insert(s.name.to_ascii_lowercase());
    }

    let mut skill_acc: HashMap<String, UsageAccumulator> = HashMap::new();
    let mut mcp_acc: HashMap<String, UsageAccumulator> = HashMap::new();

    // 1. Scan Claude JSONL files (authoritative tool_use + user invocations)
    let mut claude_files = Vec::new();
    collect_jsonl_files(&home.join(".claude").join("projects"), &mut claude_files);
    for fp in &claude_files {
        scan_claude_jsonl_file(fp, &known_skills, &mut skill_acc, &mut mcp_acc);
    }

    // 2. Scan Codex JSONL files
    let mut codex_files = Vec::new();
    collect_jsonl_files(&home.join(".codex").join("sessions"), &mut codex_files);
    for fp in &codex_files {
        scan_codex_jsonl_file(fp, &known_skills, &mut skill_acc, &mut mcp_acc);
    }

    // 3. Supplement Skills from CC-Switch cross-engine session-index.db (captures AGY/older sessions)
    // Only fill skills that have fewer invokes or add AGY coverage cleanly without double counting Claude JSONL:
    // we scan into a separate accumulator and take max(jsonl_count, idx_count) for skills.
    let mut idx_skill_acc: HashMap<String, UsageAccumulator> = HashMap::new();
    scan_cc_switch_session_index(home, &known_skills, &mut idx_skill_acc);
    for (k, v) in idx_skill_acc {
        let entry = skill_acc.entry(k).or_default();
        if v.invoke_count > entry.invoke_count {
            entry.invoke_count = v.invoke_count;
        }
        if v.mention_count > entry.mention_count {
            entry.mention_count = v.mention_count;
        }
        if v.sessions.len() > entry.sessions.len() {
            for s in v.sessions {
                entry.sessions.insert(s);
            }
        }
    }

    let now_iso = Utc::now().to_rfc3339();
    let mut cache_rows: Vec<AssetUsageCacheRow> = Vec::new();

    for (sk, acc) in skill_acc {
        cache_rows.push(AssetUsageCacheRow {
            asset_kind: "skill".to_string(),
            asset_id: sk,
            invoke_count: acc.invoke_count,
            mention_count: acc.mention_count,
            session_count: acc.sessions.len() as u64,
            last_used_at: epoch_to_iso(if acc.last_used_ts > 0 {
                Some(acc.last_used_ts)
            } else {
                None
            }),
            scanned_at: now_iso.clone(),
        });
    }

    for (mcp, acc) in mcp_acc {
        cache_rows.push(AssetUsageCacheRow {
            asset_kind: "mcp".to_string(),
            asset_id: mcp,
            invoke_count: acc.invoke_count,
            mention_count: acc.mention_count,
            session_count: acc.sessions.len() as u64,
            last_used_at: epoch_to_iso(if acc.last_used_ts > 0 {
                Some(acc.last_used_ts)
            } else {
                None
            }),
            scanned_at: now_iso.clone(),
        });
    }

    // Always insert a sentinel row so `last_usage_scan_at` is recorded even on an empty machine
    cache_rows.push(AssetUsageCacheRow {
        asset_kind: "_meta".to_string(),
        asset_id: "last_scan".to_string(),
        invoke_count: 0,
        mention_count: 0,
        session_count: 0,
        last_used_at: None,
        scanned_at: now_iso,
    });

    db.replace_asset_usage_cache(&cache_rows)?;
    get_asset_governance_snapshot_at(db, home)
}

pub fn refresh_asset_usage_stats(db: &Database) -> Result<AssetGovernanceSnapshot, String> {
    let home = dirs::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    refresh_asset_usage_stats_at(db, &home)
}

// ============================================================================
// Mutations: Category & Tags, Bidirectional Engine Sync, Trash & Restore
// ============================================================================

pub fn set_asset_governance_meta(
    db: &Database,
    asset_kind: &str,
    asset_id: &str,
    category: Option<String>,
    custom_tags: Option<Vec<String>>,
) -> Result<(), String> {
    let kind = asset_kind.trim().to_ascii_lowercase();
    if kind != "skill" && kind != "mcp" {
        return Err(format!("不支持的资产类型：{asset_kind}"));
    }
    let id = validate_asset_name(asset_id, &kind)?;
    if let Some(cat_opt) = category {
        let trimmed = cat_opt.trim().to_ascii_lowercase();
        if trimmed.is_empty() || trimmed == "auto" {
            db.set_asset_category_override(&kind, &id, None)?;
        } else if VALID_ASSET_CATEGORIES.contains(&trimmed.as_str()) {
            db.set_asset_category_override(&kind, &id, Some(&trimmed))?;
        } else {
            return Err(format!("无效分类：{trimmed}"));
        }
    }
    if let Some(tags) = custom_tags {
        db.set_asset_custom_tags(&kind, &id, &tags)?;
    }
    Ok(())
}

pub fn set_global_skill_engines_at(
    home: &Path,
    skill_dirs: &[String],
    patch: &AssetEnginePatch,
) -> Result<AssetActionReport, String> {
    if skill_dirs.is_empty() {
        return Ok(AssetActionReport {
            ok: true,
            affected_count: 0,
            skipped_count: 0,
            warnings: Vec::new(),
            message: "未选择任何 Skill".to_string(),
        });
    }

    let cc_conn = open_cc_switch_rw(home)?;
    let cc_cols = cc_conn
        .as_ref()
        .map(|c| table_columns(c, "skills"))
        .unwrap_or_default();

    let cc_skills_root = home.join(".cc-switch").join("skills");
    let claude_skills_dir = home.join(".claude").join("skills");
    let codex_skills_dir = home.join(".codex").join("skills");
    let gemini_skills_dir = home.join(".gemini").join("config").join("skills");

    let mut affected = 0usize;
    let mut skipped = 0usize;
    let mut warnings = Vec::new();

    for raw_dir in skill_dirs {
        let Ok(dir) = validate_asset_name(raw_dir, "Skill") else {
            skipped += 1;
            continue;
        };
        let target_dir = cc_skills_root.join(&dir);

        // 1. Update cc-switch.db columns
        if let Some(ref conn) = cc_conn {
            let mut sets = Vec::new();
            let mut vals: Vec<i64> = Vec::new();
            for (opt, col) in [
                (patch.claude, "enabled_claude"),
                (patch.codex, "enabled_codex"),
                (patch.agy, "enabled_agy"),
                (patch.gemini, "enabled_gemini"),
            ] {
                if let Some(en) = opt {
                    if cc_cols.contains(col) {
                        sets.push(format!("{col} = ?"));
                        vals.push(if en { 1 } else { 0 });
                    }
                }
            }
            if !sets.is_empty() {
                let sql = format!(
                    "UPDATE skills SET {} WHERE directory = ? OR name = ?",
                    sets.join(", ")
                );
                let mut params_vec: Vec<rusqlite::types::Value> = vals
                    .into_iter()
                    .map(rusqlite::types::Value::Integer)
                    .collect();
                params_vec.push(rusqlite::types::Value::Text(dir.clone()));
                params_vec.push(rusqlite::types::Value::Text(dir.clone()));
                if let Err(e) = conn.execute(&sql, rusqlite::params_from_iter(params_vec.iter())) {
                    warnings.push(format!("{dir}: 更新 cc-switch.db 失败 ({e})"));
                }
            }
        }

        // 2. Sync Claude / Codex / Gemini directory junctions
        for (opt, eng_dir, eng_name) in [
            (patch.claude, &claude_skills_dir, "Claude"),
            (patch.codex, &codex_skills_dir, "Codex"),
            (patch.gemini, &gemini_skills_dir, "Gemini"),
        ] {
            if let Some(enable) = opt {
                let link_path = eng_dir.join(&dir);
                if enable {
                    if target_dir.is_dir() {
                        if let Err(e) = create_dir_link(&link_path, &target_dir) {
                            warnings.push(format!("{dir} ({eng_name}): {e}"));
                        }
                    } else {
                        warnings.push(format!("{dir} ({eng_name}): 源目录不存在，无法创建联接"));
                    }
                } else if let Err(e) = remove_dir_link_safely(&link_path) {
                    warnings.push(format!("{dir} ({eng_name}): {e}"));
                }
            }
        }

        // 3. Sync AGY ~/.gemini/config/skills.json exclude
        if let Some(agy_en) = patch.agy {
            if home.join(".gemini").join("config").join("skills.json").is_file() {
                if let Err(e) = antigravity::toggle_agy_global_skill_exclude_at(home, &dir, !agy_en)
                {
                    warnings.push(format!("{dir} (AGY): {e}"));
                }
            }
        }

        affected += 1;
    }

    crate::ai_registry::invalidate_skill_dir_caches();
    Ok(AssetActionReport {
        ok: true,
        affected_count: affected,
        skipped_count: skipped,
        warnings,
        message: format!("已更新 {affected} 个全局 Skill 的引擎开关状态"),
    })
}

pub fn set_global_skill_engines(
    skill_dirs: &[String],
    patch: &AssetEnginePatch,
) -> Result<AssetActionReport, String> {
    let home = dirs::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    set_global_skill_engines_at(&home, skill_dirs, patch)
}

fn write_mcp_to_json_file(
    cfg_path: &Path,
    name: &str,
    server_cfg: Option<&Value>,
    agy_mode: bool,
) -> Result<(), String> {
    let mut root: Value = if cfg_path.is_file() {
        let raw = fs::read_to_string(cfg_path)
            .map_err(|e| format!("读取 {} 失败: {e}", cfg_path.display()))?;
        serde_json::from_str(&raw).unwrap_or_else(|_| Value::Object(Map::new()))
    } else {
        Value::Object(Map::new())
    };
    let root_obj = root
        .as_object_mut()
        .ok_or_else(|| format!("{} 根对象无效", cfg_path.display()))?;
    let servers = root_obj
        .entry("mcpServers".to_string())
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or_else(|| format!("{} mcpServers 字段无效", cfg_path.display()))?;

    match server_cfg {
        Some(cfg) => {
            let mut normalized = cfg.clone();
            if agy_mode {
                if let Some(obj) = normalized.as_object_mut() {
                    obj.remove("disabled");
                }
            }
            servers.insert(name.to_string(), normalized);
        }
        None => {
            servers.remove(name);
        }
    }
    write_json_atomically_with_backup(cfg_path, &root, ".ai-pm.bak")
}

fn write_mcp_to_codex_toml(
    home: &Path,
    name: &str,
    server_cfg: Option<&Value>,
) -> Result<(), String> {
    let cfg_path = home.join(".codex").join("config.toml");
    let raw = if cfg_path.is_file() {
        fs::read_to_string(&cfg_path).map_err(|e| format!("读取 config.toml 失败: {e}"))?
    } else {
        String::new()
    };
    let mut doc = raw
        .parse::<DocumentMut>()
        .map_err(|e| format!("解析 config.toml 失败: {e}"))?;

    match server_cfg {
        Some(cfg) => {
            if doc.get("mcp_servers").is_none() {
                let mut tbl = Table::new();
                tbl.set_implicit(true);
                doc["mcp_servers"] = Item::Table(tbl);
            }
            let mut tbl = Table::new();
            if let Some(cmd) = cfg.get("command").and_then(Value::as_str) {
                tbl["command"] = toml_edit::value(cmd);
                if let Some(args) = cfg.get("args").and_then(Value::as_array) {
                    let mut arr = Array::new();
                    for a in args {
                        if let Some(s) = a.as_str() {
                            arr.push(s);
                        }
                    }
                    if !arr.is_empty() {
                        tbl["args"] = Item::Value(TomlValue::Array(arr));
                    }
                }
                if let Some(env_obj) = cfg.get("env").and_then(Value::as_object) {
                    if !env_obj.is_empty() {
                        let mut env_tbl = Table::new();
                        for (ek, ev) in env_obj {
                            if let Some(s) = ev.as_str() {
                                env_tbl[ek] = toml_edit::value(s);
                            }
                        }
                        tbl["env"] = Item::Table(env_tbl);
                    }
                }
            } else if let Some(url) = cfg
                .get("url")
                .or_else(|| cfg.get("serverUrl"))
                .and_then(Value::as_str)
            {
                tbl["url"] = toml_edit::value(url);
                if let Some(hdrs) = cfg.get("headers").and_then(Value::as_object) {
                    if !hdrs.is_empty() {
                        let mut h_tbl = Table::new();
                        for (hk, hv) in hdrs {
                            if let Some(s) = hv.as_str() {
                                h_tbl[hk] = toml_edit::value(s);
                            }
                        }
                        tbl["http_headers"] = Item::Table(h_tbl);
                    }
                }
            } else {
                return Err(format!("MCP「{name}」缺少有效的 command 或 url 配置"));
            }
            if let Some(mcp_root) = doc.get_mut("mcp_servers").and_then(|i| i.as_table_like_mut()) {
                mcp_root.insert(name, Item::Table(tbl));
            }
        }
        None => {
            if let Some(mcp_root) = doc.get_mut("mcp_servers").and_then(|i| i.as_table_like_mut()) {
                mcp_root.remove(name);
            }
        }
    }

    if let Some(parent) = cfg_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建 .codex 目录失败: {e}"))?;
    }
    backup_file_if_exists(&cfg_path)?;
    let tmp = cfg_path.with_extension("toml.tmp");
    fs::write(&tmp, doc.to_string()).map_err(|e| format!("写入 config.toml 失败: {e}"))?;
    fs::rename(&tmp, &cfg_path).map_err(|e| format!("替换 config.toml 失败: {e}"))?;
    Ok(())
}

pub fn set_global_mcp_engines_at(
    home: &Path,
    mcp_names: &[String],
    patch: &AssetEnginePatch,
) -> Result<AssetActionReport, String> {
    if mcp_names.is_empty() {
        return Ok(AssetActionReport {
            ok: true,
            affected_count: 0,
            skipped_count: 0,
            warnings: Vec::new(),
            message: "未选择任何 MCP".to_string(),
        });
    }

    let cc_mcps = read_cc_switch_mcps(home);
    let claude_mcps = read_json_mcp_servers(&home.join(".claude.json"));
    let agy_mcps =
        read_json_mcp_servers(&home.join(".gemini").join("config").join("mcp_config.json"));
    let codex_mcps = read_codex_mcp_servers(home);

    let cc_conn = open_cc_switch_rw(home)?;
    let cc_cols = cc_conn
        .as_ref()
        .map(|c| table_columns(c, "mcp_servers"))
        .unwrap_or_default();

    let claude_json = home.join(".claude.json");
    let agy_json = home.join(".gemini").join("config").join("mcp_config.json");

    let mut affected = 0usize;
    let mut skipped = 0usize;
    let mut warnings = Vec::new();

    for raw_name in mcp_names {
        let Ok(name) = validate_asset_name(raw_name, "MCP") else {
            skipped += 1;
            continue;
        };

        let server_cfg = cc_mcps
            .get(&name)
            .map(|r| r.server_config.clone())
            .or_else(|| claude_mcps.get(&name).cloned())
            .or_else(|| agy_mcps.get(&name).cloned())
            .or_else(|| codex_mcps.get(&name).map(|(_, v)| v.clone()));

        // 1. Update cc-switch.db
        if let Some(ref conn) = cc_conn {
            let mut sets = Vec::new();
            let mut vals: Vec<i64> = Vec::new();
            for (opt, col) in [
                (patch.claude, "enabled_claude"),
                (patch.codex, "enabled_codex"),
                (patch.agy, "enabled_agy"),
                (patch.gemini, "enabled_gemini"),
            ] {
                if let Some(en) = opt {
                    if cc_cols.contains(col) {
                        sets.push(format!("{col} = ?"));
                        vals.push(if en { 1 } else { 0 });
                    }
                }
            }
            if !sets.is_empty() {
                let sql = format!(
                    "UPDATE mcp_servers SET {} WHERE name = ? OR id = ?",
                    sets.join(", ")
                );
                let mut params_vec: Vec<rusqlite::types::Value> = vals
                    .into_iter()
                    .map(rusqlite::types::Value::Integer)
                    .collect();
                params_vec.push(rusqlite::types::Value::Text(name.clone()));
                params_vec.push(rusqlite::types::Value::Text(name.clone()));
                if let Err(e) = conn.execute(&sql, rusqlite::params_from_iter(params_vec.iter())) {
                    warnings.push(format!("{name}: 更新 cc-switch.db 失败 ({e})"));
                }
            }
        }

        // 2. Sync Claude ~/.claude.json
        if let Some(enable) = patch.claude {
            let res = if enable {
                match server_cfg.as_ref() {
                    Some(cfg) => write_mcp_to_json_file(&claude_json, &name, Some(cfg), false),
                    None => Err(format!("缺少 {name} 的配置模板，无法写入 ~/.claude.json")),
                }
            } else {
                write_mcp_to_json_file(&claude_json, &name, None, false)
            };
            if let Err(e) = res {
                warnings.push(format!("{name} (Claude): {e}"));
            }
        }

        // 3. Sync AGY ~/.gemini/config/mcp_config.json
        if let Some(enable) = patch.agy {
            let res = if enable {
                match server_cfg.as_ref() {
                    Some(cfg) => write_mcp_to_json_file(&agy_json, &name, Some(cfg), true),
                    None => Err(format!("缺少 {name} 的配置模板，无法写入 mcp_config.json")),
                }
            } else {
                write_mcp_to_json_file(&agy_json, &name, None, true)
            };
            if let Err(e) = res {
                warnings.push(format!("{name} (AGY): {e}"));
            }
        }

        // 4. Sync Codex ~/.codex/config.toml
        if let Some(enable) = patch.codex {
            let res = if enable {
                match server_cfg.as_ref() {
                    Some(cfg) => write_mcp_to_codex_toml(home, &name, Some(cfg)),
                    None => Err(format!("缺少 {name} 的配置模板，无法写入 config.toml")),
                }
            } else {
                write_mcp_to_codex_toml(home, &name, None)
            };
            if let Err(e) = res {
                warnings.push(format!("{name} (Codex): {e}"));
            }
        }

        affected += 1;
    }

    crate::ai_registry::invalidate_all_ai_config_caches();
    Ok(AssetActionReport {
        ok: true,
        affected_count: affected,
        skipped_count: skipped,
        warnings,
        message: format!("已更新 {affected} 个全局 MCP 的引擎开关状态"),
    })
}

pub fn set_global_mcp_engines(
    mcp_names: &[String],
    patch: &AssetEnginePatch,
) -> Result<AssetActionReport, String> {
    let home = dirs::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    set_global_mcp_engines_at(&home, mcp_names, patch)
}

// ============================================================================
// Recoverable Trash Vault (Trash / Restore / Permanent Purge)
// ============================================================================

pub fn trash_global_skills_at(
    db: &Database,
    home: &Path,
    skill_dirs: &[String],
) -> Result<AssetActionReport, String> {
    if skill_dirs.is_empty() {
        return Ok(AssetActionReport {
            ok: true,
            affected_count: 0,
            skipped_count: 0,
            warnings: Vec::new(),
            message: "未选择任何 Skill".to_string(),
        });
    }

    let cc_skills_root = home.join(".cc-switch").join("skills");
    let trash_root = home.join(".cc-switch").join(".skills-trash");
    let claude_skills_dir = home.join(".claude").join("skills");
    let codex_skills_dir = home.join(".codex").join("skills");
    let gemini_skills_dir = home.join(".gemini").join("config").join("skills");
    let cc_conn = open_cc_switch_rw(home)?;
    let cat_overrides = db.list_asset_category_overrides("skill").unwrap_or_default();

    let mut affected = 0usize;
    let mut skipped = 0usize;
    let mut warnings = Vec::new();
    let ts_tag = Utc::now().format("%Y%m%d_%H%M%S").to_string();

    for raw_dir in skill_dirs {
        let Ok(dir) = validate_asset_name(raw_dir, "Skill") else {
            skipped += 1;
            continue;
        };
        let src_dir = cc_skills_root.join(&dir);

        // 1. Remove engine links and AGY exclude
        for (eng_dir, eng_name) in [
            (&claude_skills_dir, "Claude"),
            (&codex_skills_dir, "Codex"),
            (&gemini_skills_dir, "Gemini"),
        ] {
            if let Err(e) = remove_dir_link_safely(&eng_dir.join(&dir)) {
                warnings.push(format!("{dir} ({eng_name}): {e}"));
            }
        }
        if home.join(".gemini").join("config").join("skills.json").is_file() {
            let _ = antigravity::toggle_agy_global_skill_exclude_at(home, &dir, false);
        }

        // 2. Capture & delete cc-switch.db row
        let cc_row_json = cc_conn.as_ref().and_then(|conn| {
            read_row_as_json(conn, "skills", "directory", &dir)
                .or_else(|| read_row_as_json(conn, "skills", "name", &dir))
        });
        if let Some(ref conn) = cc_conn {
            let _ = conn.execute(
                "DELETE FROM skills WHERE directory = ?1 OR name = ?1",
                params![dir],
            );
        }

        // 3. Move directory into recoverable `.skills-trash/`
        let (size_bytes, _) = dir_size_and_files(&src_dir);
        let trash_dir_opt = if src_dir.is_dir() {
            let dst = trash_root.join(format!("{ts_tag}_{dir}"));
            if let Err(e) = move_dir_safely(&src_dir, &dst) {
                warnings.push(format!("{dir}: 移入回收舱失败 ({e})"));
                skipped += 1;
                continue;
            }
            Some(dst.to_string_lossy().to_string())
        } else {
            None
        };

        let display_name = cc_row_json
            .as_ref()
            .and_then(|v| v.get("name"))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&dir)
            .to_string();
        let desc = cc_row_json
            .as_ref()
            .and_then(|v| v.get("description"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let category = cat_overrides
            .get(&dir)
            .cloned()
            .unwrap_or_else(|| classify_skill_category(&display_name, &dir, desc).to_string());

        let trash_row = AssetTrashRow {
            id: Uuid::new_v4().to_string(),
            asset_kind: "skill".to_string(),
            asset_id: dir.clone(),
            display_name,
            category: Some(category),
            original_path: Some(src_dir.to_string_lossy().to_string()),
            trash_path: trash_dir_opt,
            cc_switch_row_json: cc_row_json.map(|v| v.to_string()),
            engine_configs_json: None,
            size_bytes,
            deleted_at: Utc::now().to_rfc3339(),
        };
        db.insert_asset_trash(&trash_row)?;
        affected += 1;
    }

    crate::ai_registry::invalidate_skill_dir_caches();
    Ok(AssetActionReport {
        ok: true,
        affected_count: affected,
        skipped_count: skipped,
        warnings,
        message: format!("已将 {affected} 个 Skill 移入可恢复回收舱"),
    })
}

pub fn trash_global_skills(
    db: &Database,
    skill_dirs: &[String],
) -> Result<AssetActionReport, String> {
    let home = dirs::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    trash_global_skills_at(db, &home, skill_dirs)
}

pub fn trash_global_mcps_at(
    db: &Database,
    home: &Path,
    mcp_names: &[String],
) -> Result<AssetActionReport, String> {
    if mcp_names.is_empty() {
        return Ok(AssetActionReport {
            ok: true,
            affected_count: 0,
            skipped_count: 0,
            warnings: Vec::new(),
            message: "未选择任何 MCP".to_string(),
        });
    }

    let claude_json = home.join(".claude.json");
    let agy_json = home.join(".gemini").join("config").join("mcp_config.json");
    let claude_mcps = read_json_mcp_servers(&claude_json);
    let agy_mcps = read_json_mcp_servers(&agy_json);
    let codex_mcps = read_codex_mcp_servers(home);
    let cc_conn = open_cc_switch_rw(home)?;
    let cat_overrides = db.list_asset_category_overrides("mcp").unwrap_or_default();

    let mut affected = 0usize;
    let mut skipped = 0usize;
    let mut warnings = Vec::new();

    for raw_name in mcp_names {
        let Ok(name) = validate_asset_name(raw_name, "MCP") else {
            skipped += 1;
            continue;
        };

        let cc_row_json = cc_conn.as_ref().and_then(|conn| {
            read_row_as_json(conn, "mcp_servers", "name", &name)
                .or_else(|| read_row_as_json(conn, "mcp_servers", "id", &name))
        });

        let mut eng_snapshot = Map::new();
        if let Some(v) = claude_mcps.get(&name) {
            eng_snapshot.insert("claude".to_string(), v.clone());
        }
        if let Some(v) = agy_mcps.get(&name) {
            eng_snapshot.insert("agy".to_string(), v.clone());
        }
        if let Some((enabled, v)) = codex_mcps.get(&name) {
            let mut c = Map::new();
            c.insert("enabled".to_string(), Value::Bool(*enabled));
            c.insert("config".to_string(), v.clone());
            eng_snapshot.insert("codex".to_string(), Value::Object(c));
        }

        // Remove from all engine configs + cc-switch.db
        if claude_mcps.contains_key(&name) {
            if let Err(e) = write_mcp_to_json_file(&claude_json, &name, None, false) {
                warnings.push(format!("{name} (Claude): {e}"));
            }
        }
        if agy_mcps.contains_key(&name) {
            if let Err(e) = write_mcp_to_json_file(&agy_json, &name, None, true) {
                warnings.push(format!("{name} (AGY): {e}"));
            }
        }
        if codex_mcps.contains_key(&name) {
            if let Err(e) = write_mcp_to_codex_toml(home, &name, None) {
                warnings.push(format!("{name} (Codex): {e}"));
            }
        }
        if let Some(ref conn) = cc_conn {
            let _ = conn.execute(
                "DELETE FROM mcp_servers WHERE name = ?1 OR id = ?1",
                params![name],
            );
        }

        let desc = cc_row_json
            .as_ref()
            .and_then(|v| v.get("description"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let category = cat_overrides
            .get(&name)
            .cloned()
            .unwrap_or_else(|| classify_mcp_category(&name, desc).to_string());

        let trash_row = AssetTrashRow {
            id: Uuid::new_v4().to_string(),
            asset_kind: "mcp".to_string(),
            asset_id: name.clone(),
            display_name: name,
            category: Some(category),
            original_path: None,
            trash_path: None,
            cc_switch_row_json: cc_row_json.map(|v| v.to_string()),
            engine_configs_json: Some(Value::Object(eng_snapshot).to_string()),
            size_bytes: 0,
            deleted_at: Utc::now().to_rfc3339(),
        };
        db.insert_asset_trash(&trash_row)?;
        affected += 1;
    }

    crate::ai_registry::invalidate_all_ai_config_caches();
    Ok(AssetActionReport {
        ok: true,
        affected_count: affected,
        skipped_count: skipped,
        warnings,
        message: format!("已将 {affected} 个 MCP 移入可恢复回收舱"),
    })
}

pub fn trash_global_mcps(
    db: &Database,
    mcp_names: &[String],
) -> Result<AssetActionReport, String> {
    let home = dirs::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    trash_global_mcps_at(db, &home, mcp_names)
}

pub fn restore_trashed_asset_at(
    db: &Database,
    home: &Path,
    trash_id: &str,
) -> Result<AssetActionReport, String> {
    let Some(row) = db.get_asset_trash(trash_id)? else {
        return Err("回收舱中未找到该记录".to_string());
    };
    let mut warnings = Vec::new();
    let cc_conn = open_cc_switch_rw(home)?;

    if row.asset_kind == "skill" {
        let dir = validate_asset_name(&row.asset_id, "Skill")?;
        let target_dir = home.join(".cc-switch").join("skills").join(&dir);
        if target_dir.exists() {
            return Err(format!("无法还原：目标目录 {} 已存在同名 Skill", target_dir.display()));
        }
        if let Some(ref tp) = row.trash_path {
            let trash_dir = PathBuf::from(tp);
            if trash_dir.is_dir() {
                move_dir_safely(&trash_dir, &target_dir)?;
            } else {
                warnings.push(format!("回收目录 {} 不存在，仅还原数据库记录", trash_dir.display()));
            }
        }
        let mut restored_patch = AssetEnginePatch::default();
        if let (Some(ref conn), Some(ref json_str)) = (&cc_conn, &row.cc_switch_row_json) {
            if let Ok(val) = serde_json::from_str::<Value>(json_str) {
                restore_json_row_to_table(conn, "skills", &val)?;
                restored_patch.claude = val.get("enabled_claude").and_then(Value::as_i64).map(|n| n != 0);
                restored_patch.codex = val.get("enabled_codex").and_then(Value::as_i64).map(|n| n != 0);
                restored_patch.agy = val.get("enabled_agy").and_then(Value::as_i64).map(|n| n != 0);
                restored_patch.gemini = val.get("enabled_gemini").and_then(Value::as_i64).map(|n| n != 0);
            }
        }
        // Re-link enabled engines cleanly
        if target_dir.is_dir() {
            let _ = set_global_skill_engines_at(home, &[dir], &restored_patch);
        }
        db.delete_asset_trash(trash_id)?;
        crate::ai_registry::invalidate_skill_dir_caches();
        return Ok(AssetActionReport {
            ok: true,
            affected_count: 1,
            skipped_count: 0,
            warnings,
            message: format!("已还原 Skill「{}」", row.display_name),
        });
    }

    if row.asset_kind == "mcp" {
        let name = validate_asset_name(&row.asset_id, "MCP")?;
        if let (Some(ref conn), Some(ref json_str)) = (&cc_conn, &row.cc_switch_row_json) {
            if let Ok(val) = serde_json::from_str::<Value>(json_str) {
                restore_json_row_to_table(conn, "mcp_servers", &val)?;
            }
        }
        if let Some(ref eng_str) = row.engine_configs_json {
            if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(eng_str) {
                if let Some(v) = map.get("claude") {
                    if let Err(e) = write_mcp_to_json_file(&home.join(".claude.json"), &name, Some(v), false) {
                        warnings.push(format!("还原 Claude MCP 失败: {e}"));
                    }
                }
                if let Some(v) = map.get("agy") {
                    if let Err(e) = write_mcp_to_json_file(
                        &home.join(".gemini").join("config").join("mcp_config.json"),
                        &name,
                        Some(v),
                        true,
                    ) {
                        warnings.push(format!("还原 AGY MCP 失败: {e}"));
                    }
                }
                if let Some(v) = map.get("codex").and_then(|c| c.get("config")) {
                    if let Err(e) = write_mcp_to_codex_toml(home, &name, Some(v)) {
                        warnings.push(format!("还原 Codex MCP 失败: {e}"));
                    }
                }
            }
        }
        db.delete_asset_trash(trash_id)?;
        crate::ai_registry::invalidate_all_ai_config_caches();
        return Ok(AssetActionReport {
            ok: true,
            affected_count: 1,
            skipped_count: 0,
            warnings,
            message: format!("已还原 MCP「{}」", row.display_name),
        });
    }

    Err(format!("不支持还原的资产类型：{}", row.asset_kind))
}

pub fn restore_trashed_asset(db: &Database, trash_id: &str) -> Result<AssetActionReport, String> {
    let home = dirs::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    restore_trashed_asset_at(db, &home, trash_id)
}

pub fn purge_trashed_assets_at(
    db: &Database,
    home: &Path,
    trash_ids: &[String],
) -> Result<AssetActionReport, String> {
    let trash_root = home.join(".cc-switch").join(".skills-trash");
    let canonical_root = fs::canonicalize(&trash_root).ok();

    let mut affected = 0usize;
    let mut skipped = 0usize;
    let mut warnings = Vec::new();

    for id in trash_ids {
        let Some(row) = db.get_asset_trash(id)? else {
            skipped += 1;
            continue;
        };
        if let Some(ref tp) = row.trash_path {
            let p = PathBuf::from(tp);
            if p.exists() {
                // Guard: strictly allow permanent deletion ONLY inside `.skills-trash/`
                let inside_trash = match (&canonical_root, fs::canonicalize(&p).ok()) {
                    (Some(root), Some(target)) => target.starts_with(root) && target != *root,
                    _ => false,
                };
                if inside_trash {
                    if let Err(e) = fs::remove_dir_all(&p) {
                        warnings.push(format!("{}: 彻底删除目录失败 ({e})", row.display_name));
                        skipped += 1;
                        continue;
                    }
                } else {
                    warnings.push(format!(
                        "{}: 回收路径超出 .skills-trash 保护范围，已跳过磁盘删除",
                        row.display_name
                    ));
                }
            }
        }
        db.delete_asset_trash(id)?;
        affected += 1;
    }

    Ok(AssetActionReport {
        ok: true,
        affected_count: affected,
        skipped_count: skipped,
        warnings,
        message: format!("已彻底清空 {affected} 项回收舱记录"),
    })
}

pub fn purge_trashed_assets(
    db: &Database,
    trash_ids: &[String],
) -> Result<AssetActionReport, String> {
    let home = dirs::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    purge_trashed_assets_at(db, &home, trash_ids)
}

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn seed_fake_home(root: &Path) {
        fs::create_dir_all(root.join(".cc-switch").join("skills").join("demo-skill")).unwrap();
        fs::write(
            root.join(".cc-switch")
                .join("skills")
                .join("demo-skill")
                .join("SKILL.md"),
            "---\nname: demo-skill\ndescription: A TDD code helper skill\n---\n# Demo\n",
        )
        .unwrap();
        fs::create_dir_all(root.join(".cc-switch").join("skills").join("zombie-skill")).unwrap();
        fs::write(
            root.join(".cc-switch")
                .join("skills")
                .join("zombie-skill")
                .join("SKILL.md"),
            "---\nname: zombie-skill\ndescription: Never used zombie\n---\n",
        )
        .unwrap();

        let cc_db = root.join(".cc-switch").join("cc-switch.db");
        let conn = Connection::open(&cc_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE skills (
                id TEXT PRIMARY KEY,
                name TEXT,
                description TEXT,
                directory TEXT,
                repo_owner TEXT,
                repo_name TEXT,
                repo_branch TEXT,
                installed_at INTEGER,
                updated_at INTEGER,
                enabled_claude INTEGER,
                enabled_codex INTEGER,
                enabled_agy INTEGER,
                enabled_gemini INTEGER
            );
            CREATE TABLE mcp_servers (
                id TEXT PRIMARY KEY,
                name TEXT,
                server_config TEXT,
                description TEXT,
                enabled_claude INTEGER,
                enabled_codex INTEGER,
                enabled_agy INTEGER,
                enabled_gemini INTEGER
            );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO skills VALUES ('1','demo-skill','A TDD code helper','demo-skill','owner','repo','main',1700000000,1700000000,1,1,1,0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO skills VALUES ('2','zombie-skill','Never used zombie','zombie-skill',NULL,NULL,NULL,1700000000,1700000000,0,0,0,0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO mcp_servers VALUES ('qcc-doc','qcc-document','{\"type\":\"http\",\"url\":\"https://api.qcc.example/mcp\"}','企查查文档',0,0,0,0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO mcp_servers VALUES ('qcc-doc-mcp','qcc-document-mcp','{\"type\":\"http\",\"url\":\"https://api.qcc.example/mcp2\"}','企查查文档重复',0,0,0,0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO mcp_servers VALUES ('tavily','tavily','{\"type\":\"http\",\"url\":\"http://localhost:8080/mcp\"}','Web search',1,1,1,0)",
            [],
        )
        .unwrap();

        fs::create_dir_all(root.join(".gemini").join("config")).unwrap();
        let cc_skills_str = root
            .join(".cc-switch")
            .join("skills")
            .to_string_lossy()
            .replace('\\', "/");
        fs::write(
            root.join(".gemini").join("config").join("skills.json"),
            format!("{{\"entries\":[{{\"path\":\"{cc_skills_str}\",\"exclude\":[]}}]}}"),
        )
        .unwrap();
        fs::write(
            root.join(".gemini").join("config").join("mcp_config.json"),
            r#"{"mcpServers":{"tavily":{"type":"http","url":"http://localhost:8080/mcp"}}}"#,
        )
        .unwrap();
        fs::write(
            root.join(".claude.json"),
            r#"{"mcpServers":{"tavily":{"type":"http","url":"http://localhost:8080/mcp"}}}"#,
        )
        .unwrap();
        fs::create_dir_all(root.join(".codex")).unwrap();
        fs::write(
            root.join(".codex").join("config.toml"),
            "# keep my comment\n[mcp_servers.tavily]\nurl = \"http://localhost:8080/mcp\"\n",
        )
        .unwrap();
    }

    #[test]
    fn strict_mcp_tool_use_ignores_prompt_declarations() {
        let tmp = tempdir().unwrap();
        let home = tmp.path();
        seed_fake_home(home);

        // Seed a Claude JSONL containing BOTH a system prompt listing mcp__qcc-document__search
        // (NOT a tool_use) AND a real tool_use for mcp__tavily__search + user /demo-skill invoke.
        let proj = home.join(".claude").join("projects").join("p1");
        fs::create_dir_all(&proj).unwrap();
        let jsonl = [
            r#"{"type":"system","message":{"role":"system","content":"Available tools: mcp__qcc-document__search mcp__tavily__search"}}"#,
            r#"{"type":"user","timestamp":"2026-12-20T10:00:00Z","message":{"role":"user","content":"please run /demo-skill now"}}"#,
            r#"{"type":"assistant","timestamp":"2026-12-20T10:01:00Z","message":{"role":"assistant","content":[{"type":"tool_use","name":"mcp__tavily__search","input":{"q":"test"}}]}}"#,
        ]
        .join("\n");
        fs::write(proj.join("s1.jsonl"), jsonl).unwrap();

        let db = Database::open_in_memory().unwrap();
        let snap = refresh_asset_usage_stats_at(&db, home).unwrap();

        let demo = snap.skills.iter().find(|s| s.dir_name == "demo-skill").unwrap();
        assert_eq!(demo.usage.as_ref().unwrap().invoke_count, 1);
        assert_eq!(demo.effective_category, "dev");

        let zombie = snap.skills.iter().find(|s| s.dir_name == "zombie-skill").unwrap();
        assert!(zombie.agy_ghost_loaded, "zombie-skill disabled in cc-switch but mounted in AGY without exclude");
        assert!(zombie.signals.contains(&"zero_usage".to_string()));

        let tavily = snap.mcps.iter().find(|m| m.name == "tavily").unwrap();
        assert_eq!(tavily.usage.as_ref().unwrap().invoke_count, 1);
        assert_eq!(tavily.effective_category, "notes");

        let qcc = snap.mcps.iter().find(|m| m.name == "qcc-document").unwrap();
        assert_eq!(qcc.usage.as_ref().map(|u| u.invoke_count).unwrap_or(0), 0);
        assert_eq!(qcc.possible_duplicate_of.as_deref(), Some("qcc-document-mcp"));
        assert_eq!(qcc.effective_category, "finance");
    }

    #[test]
    fn skill_engine_sync_and_trash_restore_purge_roundtrip() {
        let tmp = tempdir().unwrap();
        let home = tmp.path();
        seed_fake_home(home);
        let db = Database::open_in_memory().unwrap();

        // Disable zombie-skill on AGY -> must add exclude and clear agy_ghost_loaded
        set_global_skill_engines_at(
            home,
            &["zombie-skill".to_string()],
            &AssetEnginePatch {
                claude: Some(false),
                codex: Some(false),
                agy: Some(false),
                gemini: Some(false),
            },
        )
        .unwrap();
        let snap = get_asset_governance_snapshot_at(&db, home).unwrap();
        let zombie = snap.skills.iter().find(|s| s.dir_name == "zombie-skill").unwrap();
        assert!(zombie.agy_excluded);
        assert!(!zombie.agy_ghost_loaded);

        // Trash zombie-skill -> moves out of skills/ into .skills-trash/
        let rep = trash_global_skills_at(&db, home, &["zombie-skill".to_string()]).unwrap();
        assert_eq!(rep.affected_count, 1);
        assert!(!home.join(".cc-switch").join("skills").join("zombie-skill").exists());

        let snap2 = get_asset_governance_snapshot_at(&db, home).unwrap();
        assert_eq!(snap2.trash.len(), 1);
        let trash_id = snap2.trash[0].id.clone();

        // Restore zombie-skill -> back in skills/ & cc-switch.db
        restore_trashed_asset_at(&db, home, &trash_id).unwrap();
        assert!(home.join(".cc-switch").join("skills").join("zombie-skill").is_dir());
        let snap3 = get_asset_governance_snapshot_at(&db, home).unwrap();
        assert_eq!(snap3.trash.len(), 0);
        assert!(snap3.skills.iter().any(|s| s.dir_name == "zombie-skill"));

        // Trash again and permanently purge
        trash_global_skills_at(&db, home, &["zombie-skill".to_string()]).unwrap();
        let tid2 = db.list_asset_trash().unwrap()[0].id.clone();
        purge_trashed_assets_at(&db, home, &[tid2]).unwrap();
        assert_eq!(db.list_asset_trash().unwrap().len(), 0);
    }

    #[test]
    fn mcp_engine_sync_preserves_codex_comments_and_trash_restore() {
        let tmp = tempdir().unwrap();
        let home = tmp.path();
        seed_fake_home(home);
        let db = Database::open_in_memory().unwrap();

        // Enable qcc-document across Claude, Codex, AGY
        set_global_mcp_engines_at(
            home,
            &["qcc-document".to_string()],
            &AssetEnginePatch {
                claude: Some(true),
                codex: Some(true),
                agy: Some(true),
                gemini: None,
            },
        )
        .unwrap();

        let toml_txt = fs::read_to_string(home.join(".codex").join("config.toml")).unwrap();
        assert!(toml_txt.contains("# keep my comment"), "Codex TOML comment must be preserved");
        assert!(toml_txt.contains("[mcp_servers.qcc-document]"));

        // Trash & restore MCP
        trash_global_mcps_at(&db, home, &["qcc-document".to_string()]).unwrap();
        let snap = get_asset_governance_snapshot_at(&db, home).unwrap();
        assert!(!snap.mcps.iter().any(|m| m.name == "qcc-document"));
        assert_eq!(snap.trash.len(), 1);

        restore_trashed_asset_at(&db, home, &snap.trash[0].id).unwrap();
        let snap2 = get_asset_governance_snapshot_at(&db, home).unwrap();
        let restored = snap2.mcps.iter().find(|m| m.name == "qcc-document").unwrap();
        assert!(restored.live_enabled.claude);
        assert!(restored.live_enabled.codex);
        assert!(restored.live_enabled.agy);
    }
}
