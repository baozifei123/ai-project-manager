use ai_project_manager_lib::db::Database;
use ai_project_manager_lib::models::{
    path_key, ChangeKind, ChangeStatus, LifecycleStage, Priority, ProjectRecord,
};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Default)]
pub struct ParsedArgs {
    pub positionals: Vec<String>,
    pub flags: HashMap<String, Vec<String>>,
    pub bools: HashSet<String>,
}

impl ParsedArgs {
    pub fn parse(raw: &[String]) -> Self {
        let mut out = Self::default();
        let mut i = 0;
        while i < raw.len() {
            let arg = &raw[i];
            if arg == "--" {
                out.positionals.extend(raw[i + 1..].iter().cloned());
                break;
            }
            if let Some(rest) = arg.strip_prefix("--") {
                if let Some((k, v)) = rest.split_once('=') {
                    out.flags
                        .entry(k.to_string())
                        .or_default()
                        .push(v.to_string());
                } else if is_known_bool_flag(rest) {
                    out.bools.insert(rest.to_string());
                } else if i + 1 < raw.len() && !raw[i + 1].starts_with("--") {
                    out.flags
                        .entry(rest.to_string())
                        .or_default()
                        .push(raw[i + 1].clone());
                    i += 1;
                } else {
                    out.bools.insert(rest.to_string());
                }
            } else if arg == "-h" {
                out.bools.insert("help".to_string());
            } else if arg == "-V" {
                out.bools.insert("version".to_string());
            } else {
                out.positionals.push(arg.clone());
            }
            i += 1;
        }
        out
    }

    pub fn has(&self, k: &str) -> bool {
        self.bools.contains(k) || self.flags.contains_key(k)
    }

    pub fn get(&self, k: &str) -> Option<&str> {
        self.flags.get(k).and_then(|v| v.last()).map(|s| s.as_str())
    }

    pub fn csv(&self, k: &str) -> Vec<String> {
        let mut out = Vec::new();
        if let Some(vals) = self.flags.get(k) {
            for v in vals {
                for part in v.split(',') {
                    let s = part.trim();
                    if !s.is_empty() {
                        out.push(s.to_string());
                    }
                }
            }
        }
        out
    }
}

fn is_known_bool_flag(name: &str) -> bool {
    matches!(
        name,
        "json"
            | "help"
            | "version"
            | "dry-run"
            | "sessions-only"
            | "restore"
            | "all"
            | "hidden"
            | "pin"
            | "unpin"
            | "no-pin"
            | "star"
            | "unstar"
            | "starred"
            | "hide"
            | "unhide"
            | "sync"
            | "pull"
            | "probe"
            | "global"
            | "restore-claude"
            | "force-working"
            | "archived"
            | "unmanaged"
            | "include-running"
            | "include-pinned"
            | "force-dirty"
            | "full-history"
            | "rebuild"
            | "clean-legacy-mcp"
            | "mcp-health"
            | "probe-mcp"
            | "repair-codex-paths"
            | "refresh"
            | "force"
            | "include-archived"
            | "only-archived"
            | "only-gems"
            | "hide-unassigned"
            | "rebuild-telemetry"
    )
}

pub fn resolve_db_path(override_path: Option<&str>) -> PathBuf {
    if let Some(p) = override_path {
        if !p.trim().is_empty() {
            return PathBuf::from(p.trim());
        }
    }
    if let Ok(custom) = std::env::var("AI_PM_DB_PATH") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom);
        }
    }
    if let Some(roaming) = dirs::data_dir() {
        return roaming.join("com.local.ai-project-manager").join("data.db");
    }
    PathBuf::from("data.db")
}

pub fn resolve_t3_home(db: &Database, override_path: Option<&str>) -> Option<String> {
    if let Some(p) = override_path {
        let t = p.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    db.get_settings()
        .ok()
        .map(|s| s.t3code_home_path.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub fn project_label(p: &ProjectRecord) -> String {
    p.display_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&p.folder_name)
        .to_string()
}

pub fn find_project<'a>(
    projects: &'a [ProjectRecord],
    target: Option<&str>,
) -> Option<&'a ProjectRecord> {
    let raw = target
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            std::env::current_dir()
                .ok()
                .map(|p| p.to_string_lossy().to_string())
        })?;

    // 1. Exact ID match
    if let Some(p) = projects.iter().find(|p| p.id == raw) {
        return Some(p);
    }

    // 2. Exact path or subdirectory match
    let key = path_key(&raw);
    if let Some(p) = projects.iter().find(|p| path_key(&p.path) == key) {
        return Some(p);
    }
    let mut best_sub: Option<&ProjectRecord> = None;
    for p in projects {
        let pk = path_key(&p.path);
        let prefix = format!("{pk}\\");
        if key.starts_with(&prefix)
            && best_sub.is_none_or(|b| pk.len() > path_key(&b.path).len())
        {
            best_sub = Some(p);
        }
    }
    if best_sub.is_some() {
        return best_sub;
    }

    // 3. Exact folder/display name match (case-insensitive)
    let ql = raw.to_lowercase();
    if let Some(p) = projects.iter().find(|p| {
        p.folder_name.to_lowercase() == ql
            || p.display_name
                .as_deref()
                .map(|d| d.to_lowercase() == ql)
                .unwrap_or(false)
    }) {
        return Some(p);
    }

    // 4. Substring match on folder/display name/path
    projects.iter().find(|p| {
        p.folder_name.to_lowercase().contains(&ql)
            || p.display_name
                .as_deref()
                .map(|d| d.to_lowercase().contains(&ql))
                .unwrap_or(false)
            || p.path.to_lowercase().contains(&ql)
    })
}

pub fn require_project<'a>(
    projects: &'a [ProjectRecord],
    target: Option<&str>,
) -> Result<&'a ProjectRecord, String> {
    find_project(projects, target).ok_or_else(|| match target {
        Some(t) => format!("未找到匹配的项目：{t}"),
        None => "当前目录不在已纳管项目中，请传入项目名称、ID 或路径".to_string(),
    })
}

pub fn parse_stage(s: &str) -> Result<LifecycleStage, String> {
    match s.trim().to_lowercase().as_str() {
        "inbox" | "idea" => Ok(LifecycleStage::Inbox),
        "active" => Ok(LifecycleStage::Active),
        "standby" | "maintained" | "paused" => Ok(LifecycleStage::Standby),
        "archived" => Ok(LifecycleStage::Archived),
        other => Err(format!(
            "无效阶段：{other}（可选：inbox, active, standby, archived；兼容旧值：idea, maintained, paused）"
        )),
    }
}

pub fn parse_priority(s: &str) -> Result<Priority, String> {
    match s.trim().to_lowercase().as_str() {
        "high" => Ok(Priority::High),
        "medium" => Ok(Priority::Medium),
        "low" => Ok(Priority::Low),
        other => Err(format!("无效优先级：{other}（可选：high, medium, low）")),
    }
}

pub fn parse_kind(s: &str) -> Result<ChangeKind, String> {
    match s.trim().to_lowercase().as_str() {
        "feature" => Ok(ChangeKind::Feature),
        "bug" => Ok(ChangeKind::Bug),
        "polish" | "refactor" => Ok(ChangeKind::Polish),
        "chore" => Ok(ChangeKind::Chore),
        other => Err(format!(
            "无效类型：{other}（可选：feature, bug, polish, chore）"
        )),
    }
}

pub fn parse_change_status(s: &str) -> Result<ChangeStatus, String> {
    match s.trim().to_lowercase().as_str() {
        "open" => Ok(ChangeStatus::Open),
        "in_progress" | "in-progress" | "doing" => Ok(ChangeStatus::InProgress),
        "done" => Ok(ChangeStatus::Done),
        "dropped" => Ok(ChangeStatus::Dropped),
        other => Err(format!(
            "无效待改状态：{other}（可选：open, in_progress, done, dropped）"
        )),
    }
}

pub fn print_output(as_json: bool, val: &Value, human: &str) {
    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(val).unwrap_or_else(|_| val.to_string())
        );
    } else if !human.is_empty() {
        println!("{human}");
    } else {
        println!(
            "{}",
            serde_json::to_string_pretty(val).unwrap_or_else(|_| val.to_string())
        );
    }
}
