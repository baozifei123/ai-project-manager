//! AI Asset Update Radar:
//! Precision, on-demand update checker covering:
//! 1. Claude Code plugins & marketplaces (`~/.claude/plugins/installed_plugins.json` + git `ls-remote`)
//! 2. Local pinned MCP servers (npm global packages, local git repos, Python `.venv` dist-info -> PyPI,
//!    and known GitHub Release binaries; automatically marks remote HTTP/SSE & npx/uvx runners cleanly)
//! 3. CC-Switch GitHub-sourced skills (`~/.cc-switch/cc-switch.db`, read-only upstream commit radar)
//!
//! Never runs automatically on startup; results are cached for 24h in SQLite `settings`.

use crate::db::Database;
use chrono::{DateTime, Duration, Utc};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Instant;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const CACHE_SETTING_KEY: &str = "ai_update_radar_cache";
const CACHE_TTL_HOURS: i64 = 24;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginMarketplaceUpdateItem {
    pub name: String,
    pub repo: Option<String>,
    pub branch: Option<String>,
    pub local_sha: Option<String>,
    pub remote_sha: Option<String>,
    pub last_updated: Option<String>,
    /// `"outdated"` | `"up_to_date"` | `"error"`
    pub status: String,
    pub detail: Option<String>,
    pub repo_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginUpdateItem {
    pub id: String,
    pub name: String,
    pub marketplace: String,
    pub installed_version: Option<String>,
    pub installed_sha: Option<String>,
    pub latest_sha: Option<String>,
    pub last_updated: Option<String>,
    /// `"outdated"` | `"up_to_date"` | `"unknown"`
    pub status: String,
    pub detail: Option<String>,
    pub repo_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpUpdateItem {
    pub name: String,
    pub engines: Vec<String>,
    /// `"npm"` | `"pypi"` | `"git"` | `"github_release"` | `"remote"` | `"dynamic"` | `"manual"`
    pub source_kind: String,
    pub package_name: Option<String>,
    pub current_version: Option<String>,
    pub latest_version: Option<String>,
    /// `"outdated"` | `"up_to_date"` | `"remote_managed"` | `"dynamic"` | `"manual"` | `"error"`
    pub status: String,
    pub upgrade_command: Option<String>,
    pub release_url: Option<String>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillRepoUpdateItem {
    pub repo: String,
    pub branch: Option<String>,
    pub skill_names: Vec<String>,
    pub local_synced_at: Option<String>,
    pub latest_commit_sha: Option<String>,
    pub latest_commit_at: Option<String>,
    pub latest_commit_message: Option<String>,
    /// `"outdated"` | `"up_to_date"` | `"unknown"` | `"error"`
    pub status: String,
    pub repo_url: String,
    pub commits_url: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiUpdateRadarReport {
    pub checked_at: String,
    pub from_cache: bool,
    pub duration_ms: u64,
    pub total_outdated: usize,
    pub plugins_outdated: usize,
    pub mcps_outdated: usize,
    pub skills_outdated: usize,
    pub marketplaces: Vec<PluginMarketplaceUpdateItem>,
    pub plugins: Vec<PluginUpdateItem>,
    pub mcps: Vec<McpUpdateItem>,
    pub skills: Vec<SkillRepoUpdateItem>,
    pub local_only_skills_count: usize,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginUpdateExecResult {
    pub ok: bool,
    pub target: String,
    pub command: String,
    pub stdout: String,
    pub stderr: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalSkillInventoryItem {
    pub name: String,
    pub description: Option<String>,
    pub directory: String,
    pub repo: Option<String>,
    pub branch: Option<String>,
    pub enabled_engines: Vec<String>,
    pub local_synced_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalAiAssetsInventory {
    pub marketplaces: Vec<PluginMarketplaceUpdateItem>,
    pub plugins: Vec<PluginUpdateItem>,
    pub mcps: Vec<McpUpdateItem>,
    pub skills: Vec<GlobalSkillInventoryItem>,
    pub total_skills: usize,
    pub repo_backed_skills_count: usize,
    pub local_only_skills_count: usize,
    pub engine_skill_counts: BTreeMap<String, usize>,
    pub cached_radar: Option<AiUpdateRadarReport>,
}

// ============================================================================
// Pure Helpers (Version Comparison, Extraction & Validation)
// ============================================================================

/// Normalize a version string by stripping leading `v`/`V` and whitespace.
pub fn normalize_version_str(raw: &str) -> String {
    raw.trim()
        .trim_start_matches(['v', 'V'])
        .trim()
        .to_string()
}

/// Compare two version strings (handles semver, `0.0.1a4`, `1.12.1`, build metadata).
/// Returns `true` iff `latest` is strictly newer than `current`.
pub fn is_version_newer(current: &str, latest: &str) -> bool {
    let c = normalize_version_str(current);
    let l = normalize_version_str(latest);
    if c.is_empty() || l.is_empty() || c.eq_ignore_ascii_case(&l) {
        return false;
    }

    fn parse_parts(s: &str) -> (Vec<u64>, Option<String>) {
        let base_and_meta = s.split('+').next().unwrap_or(s);
        // Split off pre-release suffix like `-alpha.1` or PEP 440 `a4` / `b1` / `rc1`
        let mut nums = Vec::new();
        let mut pre: Option<String> = None;
        for seg in base_and_meta.split('.') {
            if let Some((num_part, rest)) = seg.split_once('-') {
                if let Ok(n) = num_part.parse::<u64>() {
                    nums.push(n);
                }
                pre = Some(rest.to_ascii_lowercase());
                break;
            }
            let digits_end = seg
                .find(|ch: char| !ch.is_ascii_digit())
                .unwrap_or(seg.len());
            if digits_end > 0 {
                if let Ok(n) = seg[..digits_end].parse::<u64>() {
                    nums.push(n);
                }
            }
            if digits_end < seg.len() {
                pre = Some(seg[digits_end..].to_ascii_lowercase());
                break;
            }
        }
        (nums, pre)
    }

    let (c_nums, c_pre) = parse_parts(&c);
    let (l_nums, l_pre) = parse_parts(&l);
    if c_nums.is_empty() || l_nums.is_empty() {
        return c != l;
    }
    let max_len = c_nums.len().max(l_nums.len());
    for i in 0..max_len {
        let cv = *c_nums.get(i).unwrap_or(&0);
        let lv = *l_nums.get(i).unwrap_or(&0);
        if lv != cv {
            return lv > cv;
        }
    }
    // Equal numeric tuple: stable release (None) is newer than pre-release (Some)
    match (c_pre, l_pre) {
        (Some(_), None) => true,
        (None, Some(_)) => false,
        (Some(cp), Some(lp)) => lp > cp,
        (None, None) => false,
    }
}

/// Validate a safe plugin/marketplace identifier before passing to `claude plugin` CLI.
pub fn is_safe_plugin_identifier(raw: &str) -> bool {
    let s = raw.trim();
    !s.is_empty()
        && s.len() <= 128
        && !s.starts_with('-')
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '@'))
}

/// Parse `github.com/<owner>/<repo>` from a git remote URL (HTTPS or SSH).
pub fn parse_github_repo_from_remote(remote: &str) -> Option<String> {
    let r = remote.trim().trim_end_matches('/').trim_end_matches(".git");
    if let Some(rest) = r.strip_prefix("git@github.com:") {
        let parts: Vec<&str> = rest.split('/').filter(|s| !s.is_empty()).collect();
        if parts.len() >= 2 {
            return Some(format!("{}/{}", parts[0], parts[1]));
        }
    }
    if let Some(idx) = r.to_ascii_lowercase().find("github.com/") {
        let rest = &r[idx + "github.com/".len()..];
        let parts: Vec<&str> = rest.split('/').filter(|s| !s.is_empty()).collect();
        if parts.len() >= 2 {
            return Some(format!("{}/{}", parts[0], parts[1]));
        }
    }
    None
}

/// Extract the installed npm package root directory (containing `package.json`) from a path
/// pointing inside `node_modules/<pkg>/...` or `node_modules/@scope/<pkg>/...`.
pub fn extract_npm_package_dir(path_str: &str) -> Option<PathBuf> {
    let normalized = path_str.replace('/', "\\");
    let lower = normalized.to_ascii_lowercase();
    let needle = "\\node_modules\\";
    let idx = lower.find(needle)?;
    let prefix = &normalized[..idx + needle.len()];
    let after = &normalized[idx + needle.len()..];
    let mut segs = after.split('\\').filter(|s| !s.is_empty());
    let first = segs.next()?;
    let pkg_dir = if first.starts_with('@') {
        let second = segs.next()?;
        PathBuf::from(format!("{prefix}{first}\\{second}"))
    } else {
        PathBuf::from(format!("{prefix}{first}"))
    };
    if pkg_dir.join("package.json").is_file() {
        Some(pkg_dir)
    } else {
        None
    }
}

/// Read `Name` and `Version` from a Python `.dist-info/METADATA` file.
pub fn parse_python_metadata_name_version(raw: &str) -> Option<(String, String)> {
    let mut name: Option<String> = None;
    let mut version: Option<String> = None;
    for line in raw.lines() {
        if line.trim().is_empty() {
            break;
        }
        if name.is_none() {
            if let Some(rest) = line.strip_prefix("Name:") {
                let v = rest.trim();
                if !v.is_empty() {
                    name = Some(v.to_string());
                }
            }
        }
        if version.is_none() {
            if let Some(rest) = line.strip_prefix("Version:") {
                let v = rest.trim();
                if !v.is_empty() {
                    version = Some(v.to_string());
                }
            }
        }
        if name.is_some() && version.is_some() {
            break;
        }
    }
    Some((name?, version?))
}

fn normalize_py_dist_name(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c == '-' || c == '.' || c == ' ' {
                '_'
            } else {
                c.to_ascii_lowercase()
            }
        })
        .collect()
}

fn find_python_venv_package(exe_path: &Path) -> Option<(PathBuf, String, String)> {
    // Expect `<venv>/Scripts/<exe>.exe` (Windows) or `<venv>/bin/<exe>` (Unix)
    let scripts_dir = exe_path.parent()?;
    let scripts_name = scripts_dir.file_name()?.to_string_lossy().to_ascii_lowercase();
    if scripts_name != "scripts" && scripts_name != "bin" {
        return None;
    }
    let venv_dir = scripts_dir.parent()?;
    let site_packages = venv_dir.join("Lib").join("site-packages");
    if !site_packages.is_dir() {
        return None;
    }
    let exe_stem = exe_path.file_stem()?.to_string_lossy().to_string();
    let target_norm = normalize_py_dist_name(&exe_stem);
    if target_norm == "python" || target_norm == "python3" || target_norm == "pythonw" {
        return None;
    }

    let entries = fs::read_dir(&site_packages).ok()?;
    let mut best_match: Option<(String, String)> = None;
    for entry in entries.flatten() {
        let p = entry.path();
        let Some(fname) = p.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !fname.ends_with(".dist-info") {
            continue;
        }
        let meta_path = p.join("METADATA");
        let Ok(raw) = fs::read_to_string(&meta_path) else {
            continue;
        };
        let Some((pkg_name, pkg_ver)) = parse_python_metadata_name_version(&raw) else {
            continue;
        };
        let dist_norm = normalize_py_dist_name(&pkg_name);
        if dist_norm == target_norm {
            return Some((venv_dir.to_path_buf(), pkg_name, pkg_ver));
        }
        if best_match.is_none()
            && (dist_norm.starts_with(&target_norm) || target_norm.starts_with(&dist_norm))
        {
            best_match = Some((pkg_name, pkg_ver));
        }
    }
    best_match.map(|(n, v)| (venv_dir.to_path_buf(), n, v))
}

fn find_enclosing_git_repo(start: &Path, home_dir: Option<&Path>) -> Option<PathBuf> {
    let mut cur = if start.is_file() {
        start.parent()?.to_path_buf()
    } else {
        start.to_path_buf()
    };
    for _ in 0..5 {
        if let Some(h) = home_dir {
            if cur == h {
                break;
            }
        }
        if cur.join(".git").exists() {
            return Some(cur);
        }
        let Some(parent) = cur.parent() else {
            break;
        };
        if parent == cur {
            break;
        }
        cur = parent.to_path_buf();
    }
    None
}

fn run_git_capture(args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.args(args);
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = cmd
        .output()
        .map_err(|e| format!("执行 git 失败: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() {
            format!("git 返回非零退出码: {:?}", out.status.code())
        } else {
            err
        });
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn git_ls_remote_head(repo_dir_or_url: &str, branch: Option<&str>, is_local_dir: bool) -> Result<String, String> {
    let ref_target = branch
        .map(str::trim)
        .filter(|b| !b.is_empty() && *b != "HEAD")
        .map(|b| format!("refs/heads/{b}"))
        .unwrap_or_else(|| "HEAD".to_string());

    let out = if is_local_dir {
        run_git_capture(&["-C", repo_dir_or_url, "ls-remote", "origin", &ref_target])
            .or_else(|_| run_git_capture(&["-C", repo_dir_or_url, "ls-remote", "origin", "HEAD"]))?
    } else {
        run_git_capture(&["ls-remote", repo_dir_or_url, &ref_target])
            .or_else(|_| run_git_capture(&["ls-remote", repo_dir_or_url, "HEAD"]))?
    };

    let first_line = out.lines().next().unwrap_or("").trim();
    let sha = first_line
        .split_whitespace()
        .next()
        .unwrap_or("")
        .trim();
    if sha.len() < 7 {
        return Err("远端未返回有效 commit SHA".to_string());
    }
    Ok(sha.to_string())
}

fn short_sha(sha: &str) -> String {
    sha.trim().chars().take(8).collect()
}

fn build_http_client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .user_agent("ai-project-manager/2.13")
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))
}

fn github_get_json(client: &reqwest::blocking::Client, url: &str) -> Result<Value, String> {
    let mut req = client
        .get(url)
        .header("Accept", "application/vnd.github+json");
    if let Ok(tok) = std::env::var("GITHUB_TOKEN").or_else(|_| std::env::var("GH_TOKEN")) {
        let t = tok.trim();
        if !t.is_empty() {
            req = req.bearer_auth(t);
        }
    }
    let resp = req
        .send()
        .map_err(|e| format!("请求 GitHub 失败: {e}"))?;
    let status = resp.status();
    if status.as_u16() == 403 {
        return Err("GitHub API 限流 (403)".to_string());
    }
    if !status.is_success() {
        return Err(format!("GitHub API HTTP {}", status.as_u16()));
    }
    resp.json::<Value>()
        .map_err(|e| format!("解析 GitHub 响应失败: {e}"))
}

// ============================================================================
// 1. Claude Plugins & Marketplaces Checker
// ============================================================================

fn check_claude_plugins_and_marketplaces(
    home: &Path,
    warnings: &mut Vec<String>,
) -> (Vec<PluginMarketplaceUpdateItem>, Vec<PluginUpdateItem>) {
    let plugins_dir = home.join(".claude").join("plugins");
    let mkt_path = plugins_dir.join("known_marketplaces.json");
    let inst_path = plugins_dir.join("installed_plugins.json");

    struct MktJob {
        name: String,
        repo: Option<String>,
        install_location: String,
        last_updated: Option<String>,
    }

    let mut mkt_jobs: Vec<MktJob> = Vec::new();
    if let Ok(raw) = fs::read_to_string(&mkt_path) {
        if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) {
            for (name, val) in map {
                let loc = val
                    .get("installLocation")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let repo = val
                    .get("source")
                    .and_then(|s| s.get("repo"))
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string);
                let last_updated = val
                    .get("lastUpdated")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string);
                mkt_jobs.push(MktJob {
                    name,
                    repo,
                    install_location: loc,
                    last_updated,
                });
            }
        }
    }
    mkt_jobs.sort_by(|a, b| a.name.cmp(&b.name));

    let marketplaces: Vec<PluginMarketplaceUpdateItem> = std::thread::scope(|scope| {
        let handles: Vec<_> = mkt_jobs
            .iter()
            .map(|job| {
                scope.spawn(move || {
                    let loc_path = Path::new(&job.install_location);
                    let repo_url = job
                        .repo
                        .as_deref()
                        .map(|r| format!("https://github.com/{r}"));
                    if !loc_path.join(".git").exists() {
                        return PluginMarketplaceUpdateItem {
                            name: job.name.clone(),
                            repo: job.repo.clone(),
                            branch: None,
                            local_sha: None,
                            remote_sha: None,
                            last_updated: job.last_updated.clone(),
                            status: "error".to_string(),
                            detail: Some("市场目录非 Git 仓库，无法远程比对".to_string()),
                            repo_url,
                        };
                    }
                    let local_full = run_git_capture(&["-C", &job.install_location, "rev-parse", "HEAD"]).ok();
                    let branch = run_git_capture(&["-C", &job.install_location, "rev-parse", "--abbrev-ref", "HEAD"])
                        .ok()
                        .filter(|b| !b.is_empty() && b != "HEAD");
                    match git_ls_remote_head(&job.install_location, branch.as_deref(), true) {
                        Ok(remote_full) => {
                            let local_s = local_full.as_deref().map(short_sha);
                            let remote_s = Some(short_sha(&remote_full));
                            let is_outdated = match local_full.as_deref() {
                                Some(l) => !remote_full.eq_ignore_ascii_case(l),
                                None => false,
                            };
                            PluginMarketplaceUpdateItem {
                                name: job.name.clone(),
                                repo: job.repo.clone(),
                                branch,
                                local_sha: local_s,
                                remote_sha: remote_s,
                                last_updated: job.last_updated.clone(),
                                status: if is_outdated { "outdated" } else { "up_to_date" }.to_string(),
                                detail: if is_outdated {
                                    Some("上游市场有新提交，可一键刷新".to_string())
                                } else {
                                    Some("已是最新".to_string())
                                },
                                repo_url,
                            }
                        }
                        Err(err) => PluginMarketplaceUpdateItem {
                            name: job.name.clone(),
                            repo: job.repo.clone(),
                            branch,
                            local_sha: local_full.as_deref().map(short_sha),
                            remote_sha: None,
                            last_updated: job.last_updated.clone(),
                            status: "error".to_string(),
                            detail: Some(err),
                            repo_url,
                        },
                    }
                })
            })
            .collect();
        handles
            .into_iter()
            .filter_map(|h| h.join().ok())
            .collect()
    });

    let mkt_by_name: HashMap<&str, &PluginMarketplaceUpdateItem> = marketplaces
        .iter()
        .map(|m| (m.name.as_str(), m))
        .collect();

    let mut plugins: Vec<PluginUpdateItem> = Vec::new();
    match fs::read_to_string(&inst_path) {
        Ok(raw) => {
            if let Ok(root) = serde_json::from_str::<Value>(&raw) {
                let map_opt = root
                    .get("plugins")
                    .and_then(|v| v.as_object())
                    .or_else(|| root.as_object());
                if let Some(map) = map_opt {
                    for (id, val) in map {
                        let entry = val
                            .as_array()
                            .and_then(|arr| arr.first())
                            .unwrap_or(val);
                        let (name, marketplace) = match id.split_once('@') {
                            Some((n, m)) => (n.to_string(), m.to_string()),
                            None => (id.clone(), String::new()),
                        };
                        let installed_version = entry
                            .get("version")
                            .and_then(|v| v.as_str())
                            .map(ToString::to_string);
                        let installed_sha = entry
                            .get("gitCommitSha")
                            .and_then(|v| v.as_str())
                            .map(short_sha)
                            .filter(|s| !s.is_empty());
                        let last_updated = entry
                            .get("lastUpdated")
                            .and_then(|v| v.as_str())
                            .or_else(|| entry.get("installedAt").and_then(|v| v.as_str()))
                            .map(ToString::to_string);

                        let mkt_info = mkt_by_name.get(marketplace.as_str()).copied();
                        let latest_sha = mkt_info
                            .and_then(|m| m.remote_sha.clone().or_else(|| m.local_sha.clone()));
                        let repo_url = mkt_info.and_then(|m| m.repo_url.clone());

                        let (status, detail) = match (installed_sha.as_deref(), latest_sha.as_deref()) {
                            (Some(inst), Some(lat)) => {
                                if !inst.eq_ignore_ascii_case(lat) {
                                    (
                                        "outdated".to_string(),
                                        Some(format!("已装 {inst} → 远端最新 {lat}")),
                                    )
                                } else {
                                    ("up_to_date".to_string(), Some("已是最新提交".to_string()))
                                }
                            }
                            _ => (
                                "unknown".to_string(),
                                Some("缺少提交哈希，无法精确比对".to_string()),
                            ),
                        };

                        plugins.push(PluginUpdateItem {
                            id: id.clone(),
                            name,
                            marketplace,
                            installed_version,
                            installed_sha,
                            latest_sha,
                            last_updated,
                            status,
                            detail,
                            repo_url,
                        });
                    }
                }
            }
        }
        Err(_) => {
            if plugins_dir.exists() {
                warnings.push("未读取到 ~/.claude/plugins/installed_plugins.json".to_string());
            }
        }
    }

    plugins.sort_by(|a, b| {
        let rank = |s: &str| match s {
            "outdated" => 0,
            "unknown" => 1,
            _ => 2,
        };
        rank(&a.status)
            .cmp(&rank(&b.status))
            .then_with(|| a.name.cmp(&b.name))
    });

    (marketplaces, plugins)
}

// ============================================================================
// 2. Local Pinned MCP Servers Checker (Cross-Engine Deduplicated)
// ============================================================================

#[derive(Debug, Clone)]
struct RawMcpSpec {
    name: String,
    engines: Vec<String>,
    transport_type: Option<String>,
    url: Option<String>,
    command: Option<String>,
    args: Vec<String>,
}

fn collect_global_mcps(home: &Path) -> Vec<RawMcpSpec> {
    let mut by_name: BTreeMap<String, RawMcpSpec> = BTreeMap::new();

    let mut upsert = |engine: &str, name: String, val: &Value| {
        let transport_type = val
            .get("type")
            .and_then(|v| v.as_str())
            .map(ToString::to_string);
        let url = val
            .get("url")
            .or_else(|| val.get("serverUrl"))
            .and_then(|v| v.as_str())
            .map(ToString::to_string);
        let command = val
            .get("command")
            .and_then(|v| v.as_str())
            .map(ToString::to_string);
        let args: Vec<String> = val
            .get("args")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(ToString::to_string))
                    .collect()
            })
            .unwrap_or_default();

        by_name
            .entry(name.clone())
            .and_modify(|e| {
                if !e.engines.iter().any(|x| x == engine) {
                    e.engines.push(engine.to_string());
                }
                if e.command.is_none() && command.is_some() {
                    e.command = command.clone();
                    e.args = args.clone();
                }
                if e.url.is_none() && url.is_some() {
                    e.url = url.clone();
                }
            })
            .or_insert_with(|| RawMcpSpec {
                name,
                engines: vec![engine.to_string()],
                transport_type,
                url,
                command,
                args,
            });
    };

    // Claude global MCPs (~/.claude.json)
    if let Ok(raw) = fs::read_to_string(home.join(".claude.json")) {
        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
            if let Some(map) = v.get("mcpServers").and_then(|m| m.as_object()) {
                for (name, cfg) in map {
                    upsert("Claude", name.clone(), cfg);
                }
            }
        }
    }

    // AGY global MCPs (~/.gemini/config/mcp_config.json)
    if let Ok(raw) = fs::read_to_string(home.join(".gemini").join("config").join("mcp_config.json")) {
        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
            if let Some(map) = v.get("mcpServers").and_then(|m| m.as_object()) {
                for (name, cfg) in map {
                    upsert("AGY", name.clone(), cfg);
                }
            }
        }
    }

    // Codex global MCPs (~/.codex/config.toml)
    let codex_home = std::env::var("CODEX_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".codex"));
    if let Ok(raw) = fs::read_to_string(codex_home.join("config.toml")) {
        if let Ok(doc) = raw.parse::<toml_edit::DocumentMut>() {
            if let Some(tbl) = doc.get("mcp_servers").and_then(|i| i.as_table()) {
                for (name, item) in tbl.iter() {
                    let Some(st) = item.as_table() else { continue };
                    let mut map = serde_json::Map::new();
                    if let Some(c) = st.get("command").and_then(|v| v.as_str()) {
                        map.insert("command".to_string(), Value::String(c.to_string()));
                    }
                    if let Some(u) = st.get("url").and_then(|v| v.as_str()) {
                        map.insert("url".to_string(), Value::String(u.to_string()));
                    }
                    if let Some(arr) = st.get("args").and_then(|v| v.as_array()) {
                        let vals: Vec<Value> = arr
                            .iter()
                            .filter_map(|x| x.as_str().map(|s| Value::String(s.to_string())))
                            .collect();
                        map.insert("args".to_string(), Value::Array(vals));
                    }
                    upsert("Codex", name.to_string(), &Value::Object(map));
                }
            }
        }
    }

    by_name.into_values().collect()
}

fn read_local_repo_version(repo_dir: &Path) -> Option<String> {
    if let Ok(raw) = fs::read_to_string(repo_dir.join("package.json")) {
        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
            if let Some(ver) = v.get("version").and_then(|x| x.as_str()) {
                return Some(ver.to_string());
            }
        }
    }
    if let Ok(raw) = fs::read_to_string(repo_dir.join("pyproject.toml")) {
        for line in raw.lines() {
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix("version") {
                if let Some((_, val)) = rest.split_once('=') {
                    let clean = val.trim().trim_matches(['"', '\'']);
                    if !clean.is_empty() {
                        return Some(clean.to_string());
                    }
                }
            }
        }
    }
    None
}

fn probe_single_mcp(
    spec: &RawMcpSpec,
    home: &Path,
    client: &reqwest::blocking::Client,
) -> McpUpdateItem {
    // 1. Remote HTTP/SSE
    if spec.url.is_some()
        || spec
            .transport_type
            .as_deref()
            .is_some_and(|t| matches!(t.to_ascii_lowercase().as_str(), "http" | "sse" | "streamable-http"))
    {
        return McpUpdateItem {
            name: spec.name.clone(),
            engines: spec.engines.clone(),
            source_kind: "remote".to_string(),
            package_name: None,
            current_version: None,
            latest_version: None,
            status: "remote_managed".to_string(),
            upgrade_command: None,
            release_url: spec.url.clone(),
            detail: Some("远程 HTTP/SSE 服务，由服务端自动更新".to_string()),
        };
    }

    let cmd_str = spec.command.as_deref().unwrap_or("").trim();
    let cmd_lower = cmd_str.to_ascii_lowercase();
    let first_arg_lower = spec.args.first().map(|s| s.to_ascii_lowercase()).unwrap_or_default();
    let all_tokens: Vec<&str> = std::iter::once(cmd_str)
        .chain(spec.args.iter().map(|s| s.as_str()))
        .collect();

    // 2. Dynamic runner (`uvx` / `npx`)
    let is_uvx = cmd_lower == "uvx" || cmd_lower.ends_with("\\uvx.exe") || cmd_lower.ends_with("/uvx");
    let is_npx = cmd_lower == "npx"
        || cmd_lower.ends_with("\\npx.cmd")
        || cmd_lower.ends_with("\\npx.exe")
        || ((cmd_lower == "cmd" || cmd_lower == "cmd.exe")
            && spec.args.iter().any(|a| a.eq_ignore_ascii_case("npx")));
    if is_uvx || is_npx {
        let pkg = spec
            .args
            .iter()
            .find(|a| {
                let al = a.to_ascii_lowercase();
                !al.starts_with('-') && !matches!(al.as_str(), "/c" | "/d" | "npx" | "uvx" | "-y")
            })
            .cloned();
        let runner = if is_uvx { "uvx" } else { "npx" };
        return McpUpdateItem {
            name: spec.name.clone(),
            engines: spec.engines.clone(),
            source_kind: "dynamic".to_string(),
            package_name: pkg.clone(),
            current_version: None,
            latest_version: None,
            status: "dynamic".to_string(),
            upgrade_command: None,
            release_url: None,
            detail: Some(format!("由 {runner} 按需运行（动态解析最新版本）")),
        };
    }

    // 3. Local npm package (any token inside `node_modules/<pkg>`)
    if let Some(pkg_dir) = all_tokens.iter().find_map(|t| extract_npm_package_dir(t)) {
        if let Ok(raw) = fs::read_to_string(pkg_dir.join("package.json")) {
            if let Ok(pj) = serde_json::from_str::<Value>(&raw) {
                let pkg_name = pj
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or(&spec.name)
                    .to_string();
                let cur_ver = pj
                    .get("version")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string);
                let encoded = pkg_name.replace('/', "%2F");
                let registry_url = format!("https://registry.npmjs.org/{encoded}/latest");
                let release_url = Some(format!("https://www.npmjs.com/package/{pkg_name}"));
                let upgrade_cmd = Some(format!("npm install -g {pkg_name}@latest"));
                match client.get(&registry_url).send().and_then(|r| r.json::<Value>()) {
                    Ok(v) => {
                        let latest = v.get("version").and_then(|x| x.as_str()).map(ToString::to_string);
                        let outdated = match (cur_ver.as_deref(), latest.as_deref()) {
                            (Some(c), Some(l)) => is_version_newer(c, l),
                            _ => false,
                        };
                        return McpUpdateItem {
                            name: spec.name.clone(),
                            engines: spec.engines.clone(),
                            source_kind: "npm".to_string(),
                            package_name: Some(pkg_name),
                            current_version: cur_ver,
                            latest_version: latest,
                            status: if outdated { "outdated" } else { "up_to_date" }.to_string(),
                            upgrade_command: upgrade_cmd,
                            release_url,
                            detail: Some(if outdated {
                                "npm 注册表有新版本".to_string()
                            } else {
                                "已是 npm 最新版".to_string()
                            }),
                        };
                    }
                    Err(e) => {
                        return McpUpdateItem {
                            name: spec.name.clone(),
                            engines: spec.engines.clone(),
                            source_kind: "npm".to_string(),
                            package_name: Some(pkg_name),
                            current_version: cur_ver,
                            latest_version: None,
                            status: "error".to_string(),
                            upgrade_command: upgrade_cmd,
                            release_url,
                            detail: Some(format!("查询 npm 失败: {e}")),
                        };
                    }
                }
            }
        }
    }

    // Resolve candidate filesystem path from command or first path-like arg
    let fs_target: Option<PathBuf> = [cmd_str]
        .into_iter()
        .chain(spec.args.iter().map(|s| s.as_str()))
        .find_map(|tok| {
            let p = PathBuf::from(tok);
            if p.exists() {
                Some(p)
            } else {
                None
            }
        });

    // 4. Local Git repo (e.g., gemini-bridge/.venv/Scripts/python.exe inside git clone)
    if let Some(target_path) = fs_target.as_deref() {
        if let Some(repo_dir) = find_enclosing_git_repo(target_path, Some(home)) {
            let repo_str = repo_dir.to_string_lossy().to_string();
            let local_full = run_git_capture(&["-C", &repo_str, "rev-parse", "HEAD"]).ok();
            let branch = run_git_capture(&["-C", &repo_str, "rev-parse", "--abbrev-ref", "HEAD"])
                .ok()
                .filter(|b| !b.is_empty() && b != "HEAD");
            let remote_url = run_git_capture(&["-C", &repo_str, "remote", "get-url", "origin"]).ok();
            let gh_repo = remote_url
                .as_deref()
                .and_then(parse_github_repo_from_remote);
            let release_url = gh_repo
                .as_deref()
                .map(|r| format!("https://github.com/{r}/commits"));
            let local_ver = read_local_repo_version(&repo_dir);
            let cur_display = match (local_ver.as_deref(), local_full.as_deref()) {
                (Some(v), Some(sha)) => Some(format!("{v} ({})", short_sha(sha))),
                (None, Some(sha)) => Some(short_sha(sha)),
                (Some(v), None) => Some(v.to_string()),
                _ => None,
            };
            let upgrade_cmd = Some(format!("git -C \"{repo_str}\" pull"));

            return match git_ls_remote_head(&repo_str, branch.as_deref(), true) {
                Ok(remote_full) => {
                    let outdated = local_full
                        .as_deref()
                        .map(|l| !remote_full.eq_ignore_ascii_case(l))
                        .unwrap_or(false);
                    McpUpdateItem {
                        name: spec.name.clone(),
                        engines: spec.engines.clone(),
                        source_kind: "git".to_string(),
                        package_name: gh_repo.or_else(|| {
                            repo_dir.file_name().map(|n| n.to_string_lossy().to_string())
                        }),
                        current_version: cur_display,
                        latest_version: Some(short_sha(&remote_full)),
                        status: if outdated { "outdated" } else { "up_to_date" }.to_string(),
                        upgrade_command: upgrade_cmd,
                        release_url,
                        detail: Some(if outdated {
                            "本地 Git 仓库落后于远端最新提交".to_string()
                        } else {
                            "已是远端最新提交".to_string()
                        }),
                    }
                }
                Err(e) => McpUpdateItem {
                    name: spec.name.clone(),
                    engines: spec.engines.clone(),
                    source_kind: "git".to_string(),
                    package_name: gh_repo,
                    current_version: cur_display,
                    latest_version: None,
                    status: "error".to_string(),
                    upgrade_command: upgrade_cmd,
                    release_url,
                    detail: Some(format!("查询远端 Git 失败: {e}")),
                },
            };
        }
    }

    // 5. Local Python `.venv` installed package -> PyPI
    if let Some(target_path) = fs_target.as_deref() {
        if let Some((venv_dir, pkg_name, cur_ver)) = find_python_venv_package(target_path) {
            let pypi_url = format!("https://pypi.org/pypi/{pkg_name}/json");
            let pip_path = venv_dir.join("Scripts").join("pip.exe");
            let upgrade_cmd = Some(format!("\"{}\" install -U {pkg_name}", pip_path.display()));
            let release_url = Some(format!("https://pypi.org/project/{pkg_name}/"));
            return match client.get(&pypi_url).send().and_then(|r| r.json::<Value>()) {
                Ok(v) => {
                    let latest = v
                        .get("info")
                        .and_then(|i| i.get("version"))
                        .and_then(|x| x.as_str())
                        .map(ToString::to_string);
                    let outdated = match latest.as_deref() {
                        Some(l) => is_version_newer(&cur_ver, l),
                        None => false,
                    };
                    McpUpdateItem {
                        name: spec.name.clone(),
                        engines: spec.engines.clone(),
                        source_kind: "pypi".to_string(),
                        package_name: Some(pkg_name),
                        current_version: Some(cur_ver),
                        latest_version: latest,
                        status: if outdated { "outdated" } else { "up_to_date" }.to_string(),
                        upgrade_command: upgrade_cmd,
                        release_url,
                        detail: Some(if outdated {
                            "PyPI 有新版本".to_string()
                        } else {
                            "已是 PyPI 最新版".to_string()
                        }),
                    }
                }
                Err(e) => McpUpdateItem {
                    name: spec.name.clone(),
                    engines: spec.engines.clone(),
                    source_kind: "pypi".to_string(),
                    package_name: Some(pkg_name),
                    current_version: Some(cur_ver),
                    latest_version: None,
                    status: "error".to_string(),
                    upgrade_command: upgrade_cmd,
                    release_url,
                    detail: Some(format!("查询 PyPI 失败: {e}")),
                },
            };
        }
    }

    // 6. Known GitHub Release binary (`github-mcp-server.exe`)
    if let Some(target_path) = fs_target.as_deref() {
        let exe_lower = target_path
            .file_name()
            .map(|n| n.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();
        if exe_lower.starts_with("github-mcp-server") {
            let mut cmd = Command::new(target_path);
            cmd.arg("--version");
            #[cfg(windows)]
            cmd.creation_flags(CREATE_NO_WINDOW);
            let cur_ver = cmd.output().ok().and_then(|o| {
                let text = String::from_utf8_lossy(&o.stdout);
                text.lines().find_map(|line| {
                    line.trim()
                        .strip_prefix("Version:")
                        .map(normalize_version_str)
                        .filter(|v| !v.is_empty())
                })
            });
            let release_url = Some("https://github.com/github/github-mcp-server/releases/latest".to_string());
            return match github_get_json(
                client,
                "https://api.github.com/repos/github/github-mcp-server/releases/latest",
            ) {
                Ok(v) => {
                    let latest = v
                        .get("tag_name")
                        .and_then(|x| x.as_str())
                        .map(normalize_version_str)
                        .filter(|s| !s.is_empty());
                    let outdated = match (cur_ver.as_deref(), latest.as_deref()) {
                        (Some(c), Some(l)) => is_version_newer(c, l),
                        _ => false,
                    };
                    McpUpdateItem {
                        name: spec.name.clone(),
                        engines: spec.engines.clone(),
                        source_kind: "github_release".to_string(),
                        package_name: Some("github/github-mcp-server".to_string()),
                        current_version: cur_ver,
                        latest_version: latest,
                        status: if outdated { "outdated" } else { "up_to_date" }.to_string(),
                        upgrade_command: None,
                        release_url,
                        detail: Some(if outdated {
                            "GitHub Releases 有新版二进制".to_string()
                        } else {
                            "已是最新 Release".to_string()
                        }),
                    }
                }
                Err(e) => McpUpdateItem {
                    name: spec.name.clone(),
                    engines: spec.engines.clone(),
                    source_kind: "github_release".to_string(),
                    package_name: Some("github/github-mcp-server".to_string()),
                    current_version: cur_ver,
                    latest_version: None,
                    status: "error".to_string(),
                    upgrade_command: None,
                    release_url,
                    detail: Some(e),
                },
            };
        }
    }

    // 7. Standalone local bundle/script (no upstream version source)
    let _ = first_arg_lower;
    McpUpdateItem {
        name: spec.name.clone(),
        engines: spec.engines.clone(),
        source_kind: "manual".to_string(),
        package_name: None,
        current_version: None,
        latest_version: None,
        status: "manual".to_string(),
        upgrade_command: None,
        release_url: None,
        detail: Some("本地独立脚本/二进制，无自动上游版本源".to_string()),
    }
}

fn check_mcp_servers(home: &Path, client: &reqwest::blocking::Client) -> Vec<McpUpdateItem> {
    let specs = collect_global_mcps(home);
    let mut items: Vec<McpUpdateItem> = std::thread::scope(|scope| {
        let handles: Vec<_> = specs
            .iter()
            .map(|spec| scope.spawn(move || probe_single_mcp(spec, home, client)))
            .collect();
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    });
    items.sort_by(|a, b| {
        let rank = |s: &str| match s {
            "outdated" => 0,
            "error" => 1,
            "up_to_date" => 2,
            "dynamic" => 3,
            "remote_managed" => 4,
            _ => 5,
        };
        rank(&a.status)
            .cmp(&rank(&b.status))
            .then_with(|| a.name.cmp(&b.name))
    });
    items
}

// ============================================================================
// 3. CC-Switch GitHub-Sourced Skills Radar (Read-Only)
// ============================================================================

fn epoch_to_iso(raw: i64) -> Option<String> {
    if raw <= 0 {
        return None;
    }
    let secs = if raw > 10_000_000_000 { raw / 1000 } else { raw };
    DateTime::from_timestamp(secs, 0).map(|dt| dt.to_rfc3339())
}

fn epoch_secs(raw: i64) -> i64 {
    if raw > 10_000_000_000 {
        raw / 1000
    } else {
        raw
    }
}

fn check_cc_switch_skills(
    home: &Path,
    client: &reqwest::blocking::Client,
    warnings: &mut Vec<String>,
) -> (Vec<SkillRepoUpdateItem>, usize) {
    let db_path = home.join(".cc-switch").join("cc-switch.db");
    if !db_path.is_file() {
        return (Vec::new(), 0);
    }
    let Ok(conn) = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        warnings.push("无法只读打开 ~/.cc-switch/cc-switch.db".to_string());
        return (Vec::new(), 0);
    };
    let _ = conn.busy_timeout(std::time::Duration::from_millis(1500));

    let local_only_count: usize = conn
        .query_row(
            "SELECT COUNT(*) FROM skills WHERE repo_owner IS NULL OR TRIM(repo_owner) = '' OR repo_name IS NULL OR TRIM(repo_name) = ''",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0)
        .max(0) as usize;

    struct RepoGroup {
        owner: String,
        name: String,
        branch: Option<String>,
        skills: Vec<String>,
        max_sync_epoch: i64,
    }

    let mut groups: BTreeMap<(String, String, String), RepoGroup> = BTreeMap::new();
    let sql = "SELECT name, repo_owner, repo_name, COALESCE(repo_branch, ''), COALESCE(installed_at, 0), COALESCE(updated_at, 0)
               FROM skills
               WHERE repo_owner IS NOT NULL AND TRIM(repo_owner) != ''
                 AND repo_name IS NOT NULL AND TRIM(repo_name) != ''";
    if let Ok(mut stmt) = conn.prepare(sql) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, i64>(5)?,
            ))
        }) {
            for (skill_name, owner, repo_name, branch, inst_at, upd_at) in rows.flatten() {
                let owner_t = owner.trim().to_string();
                let repo_t = repo_name.trim().to_string();
                let branch_t = branch.trim().to_string();
                let sync_ts = epoch_secs(inst_at).max(epoch_secs(upd_at));
                let key = (
                    owner_t.to_ascii_lowercase(),
                    repo_t.to_ascii_lowercase(),
                    branch_t.to_ascii_lowercase(),
                );
                groups
                    .entry(key)
                    .and_modify(|g| {
                        if !g.skills.contains(&skill_name) {
                            g.skills.push(skill_name.clone());
                        }
                        if sync_ts > g.max_sync_epoch {
                            g.max_sync_epoch = sync_ts;
                        }
                    })
                    .or_insert_with(|| RepoGroup {
                        owner: owner_t,
                        name: repo_t,
                        branch: if branch_t.is_empty() {
                            None
                        } else {
                            Some(branch_t)
                        },
                        skills: vec![skill_name],
                        max_sync_epoch: sync_ts,
                    });
            }
        }
    }

    let group_list: Vec<RepoGroup> = groups.into_values().collect();
    let mut items: Vec<SkillRepoUpdateItem> = std::thread::scope(|scope| {
        let handles: Vec<_> = group_list
            .iter()
            .map(|g| {
                scope.spawn(move || {
                    let repo_slug = format!("{}/{}", g.owner, g.name);
                    let repo_url = format!("https://github.com/{repo_slug}");
                    let commits_url = match g.branch.as_deref() {
                        Some(b) => format!("{repo_url}/commits/{b}"),
                        None => format!("{repo_url}/commits"),
                    };
                    let api_url = match g.branch.as_deref() {
                        Some(b) => format!(
                            "https://api.github.com/repos/{repo_slug}/commits?sha={b}&per_page=1"
                        ),
                        None => format!("https://api.github.com/repos/{repo_slug}/commits?per_page=1"),
                    };
                    let mut skill_names = g.skills.clone();
                    skill_names.sort();
                    let local_synced_at = epoch_to_iso(g.max_sync_epoch);

                    match github_get_json(client, &api_url) {
                        Ok(Value::Array(arr)) if !arr.is_empty() => {
                            let top = &arr[0];
                            let sha = top.get("sha").and_then(|v| v.as_str()).map(short_sha);
                            let commit_date = top
                                .get("commit")
                                .and_then(|c| c.get("committer").or_else(|| c.get("author")))
                                .and_then(|a| a.get("date"))
                                .and_then(|d| d.as_str())
                                .map(ToString::to_string);
                            let commit_msg = top
                                .get("commit")
                                .and_then(|c| c.get("message"))
                                .and_then(|m| m.as_str())
                                .and_then(|m| m.lines().next())
                                .map(|l| l.trim().chars().take(80).collect::<String>());
                            let commit_ts = commit_date
                                .as_deref()
                                .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                                .map(|dt| dt.timestamp());

                            // Allow 5-minute clock skew tolerance
                            let (status, detail) = match (commit_ts, g.max_sync_epoch) {
                                (Some(cts), lts) if lts > 0 && cts > lts + 300 => (
                                    "outdated".to_string(),
                                    Some("上游仓库有更新提交，建议在 CC-Switch 检查同步".to_string()),
                                ),
                                (Some(_), lts) if lts > 0 => (
                                    "up_to_date".to_string(),
                                    Some("本地同步时间不晚于上游最新提交".to_string()),
                                ),
                                _ => (
                                    "unknown".to_string(),
                                    Some("缺少本地安装时间戳".to_string()),
                                ),
                            };

                            SkillRepoUpdateItem {
                                repo: repo_slug,
                                branch: g.branch.clone(),
                                skill_names,
                                local_synced_at,
                                latest_commit_sha: sha,
                                latest_commit_at: commit_date,
                                latest_commit_message: commit_msg,
                                status,
                                repo_url,
                                commits_url,
                                detail,
                            }
                        }
                        Ok(_) => SkillRepoUpdateItem {
                            repo: repo_slug,
                            branch: g.branch.clone(),
                            skill_names,
                            local_synced_at,
                            latest_commit_sha: None,
                            latest_commit_at: None,
                            latest_commit_message: None,
                            status: "unknown".to_string(),
                            repo_url,
                            commits_url,
                            detail: Some("上游仓库无提交记录".to_string()),
                        },
                        Err(err) => {
                            // Fallback to `git ls-remote` when GitHub API rate-limits
                            let git_url = format!("{repo_url}.git");
                            let fallback_sha =
                                git_ls_remote_head(&git_url, g.branch.as_deref(), false)
                                    .ok()
                                    .map(|s| short_sha(&s));
                            SkillRepoUpdateItem {
                                repo: repo_slug,
                                branch: g.branch.clone(),
                                skill_names,
                                local_synced_at,
                                latest_commit_sha: fallback_sha,
                                latest_commit_at: None,
                                latest_commit_message: None,
                                status: if err.contains("403") { "unknown" } else { "error" }.to_string(),
                                repo_url,
                                commits_url,
                                detail: Some(err),
                            }
                        }
                    }
                })
            })
            .collect();
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    });

    items.sort_by(|a, b| {
        let rank = |s: &str| match s {
            "outdated" => 0,
            "error" => 1,
            "unknown" => 2,
            _ => 3,
        };
        rank(&a.status)
            .cmp(&rank(&b.status))
            .then_with(|| a.repo.cmp(&b.repo))
    });

    (items, local_only_count)
}

// ============================================================================
// Public Entrypoints & 24h SQLite Cache
// ============================================================================

pub fn get_cached_ai_update_radar(db: &Database) -> Option<AiUpdateRadarReport> {
    let raw = db.get_setting(CACHE_SETTING_KEY).ok().flatten()?;
    let mut rep = serde_json::from_str::<AiUpdateRadarReport>(&raw).ok()?;
    rep.from_cache = true;
    Some(rep)
}

pub fn invalidate_ai_update_radar_cache(db: &Database) {
    let _ = db.set_setting(CACHE_SETTING_KEY, "");
}

pub fn check_ai_asset_updates(
    db: &Database,
    force_refresh: bool,
) -> Result<AiUpdateRadarReport, String> {
    if !force_refresh {
        if let Some(cached) = get_cached_ai_update_radar(db) {
            if let Ok(ts) = DateTime::parse_from_rfc3339(&cached.checked_at) {
                if Utc::now() - ts.with_timezone(&Utc) < Duration::hours(CACHE_TTL_HOURS) {
                    return Ok(cached);
                }
            }
        }
    }

    let started = Instant::now();
    let home = dirs::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    let client = build_http_client()?;

    let (marketplaces, plugins, mcps, skills, local_only_skills_count, warnings) =
        std::thread::scope(|scope| {
            let h_plugins = scope.spawn(|| {
                let mut w = Vec::new();
                let (m, p) = check_claude_plugins_and_marketplaces(&home, &mut w);
                (m, p, w)
            });
            let h_mcps = scope.spawn(|| check_mcp_servers(&home, &client));
            let h_skills = scope.spawn(|| {
                let mut w = Vec::new();
                let (s, local_cnt) = check_cc_switch_skills(&home, &client, &mut w);
                (s, local_cnt, w)
            });

            let (marketplaces, plugins, mut w1) = h_plugins.join().unwrap_or_default();
            let mcps = h_mcps.join().unwrap_or_default();
            let (skills, local_only_skills_count, w2) = h_skills.join().unwrap_or_default();
            w1.extend(w2);
            (marketplaces, plugins, mcps, skills, local_only_skills_count, w1)
        });

    let plugins_outdated = plugins.iter().filter(|p| p.status == "outdated").count();
    let mcps_outdated = mcps.iter().filter(|m| m.status == "outdated").count();
    let skills_outdated = skills.iter().filter(|s| s.status == "outdated").count();
    let total_outdated = plugins_outdated + mcps_outdated + skills_outdated;

    let report = AiUpdateRadarReport {
        checked_at: Utc::now().to_rfc3339(),
        from_cache: false,
        duration_ms: started.elapsed().as_millis() as u64,
        total_outdated,
        plugins_outdated,
        mcps_outdated,
        skills_outdated,
        marketplaces,
        plugins,
        mcps,
        skills,
        local_only_skills_count,
        warnings,
    };

    if let Ok(serialized) = serde_json::to_string(&report) {
        let _ = db.set_setting(CACHE_SETTING_KEY, &serialized);
    }

    Ok(report)
}

// ============================================================================
// Safe One-Click Claude Plugin / Marketplace Update
// ============================================================================

fn run_claude_cli(args: &[&str]) -> Result<(bool, String, String), String> {
    #[cfg(windows)]
    let out = {
        let mut cmd = Command::new("cmd.exe");
        cmd.arg("/C").arg("claude").args(args);
        cmd.env_remove("ELECTRON_RUN_AS_NODE");
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd.output()
            .map_err(|e| format!("执行 claude CLI 失败: {e}"))?
    };
    #[cfg(not(windows))]
    let out = {
        let mut cmd = Command::new("claude");
        cmd.args(args);
        cmd.env_remove("ELECTRON_RUN_AS_NODE");
        cmd.output()
            .map_err(|e| format!("执行 claude CLI 失败: {e}"))?
    };
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    Ok((out.status.success(), stdout, stderr))
}

pub fn update_claude_plugin_marketplace(
    db: &Database,
    marketplace: Option<&str>,
) -> Result<PluginUpdateExecResult, String> {
    let target = marketplace
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(m) = target {
        if !is_safe_plugin_identifier(m) || m.contains('@') {
            return Err("无效的 Marketplace 名称".to_string());
        }
    }

    let (args, cmd_label, target_label): (Vec<&str>, String, String) = match target {
        Some(m) => (
            vec!["plugin", "marketplace", "update", m],
            format!("claude plugin marketplace update {m}"),
            m.to_string(),
        ),
        None => (
            vec!["plugin", "marketplace", "update"],
            "claude plugin marketplace update".to_string(),
            "全部市场".to_string(),
        ),
    };

    let (ok, stdout, stderr) = run_claude_cli(&args)?;
    invalidate_ai_update_radar_cache(db);
    crate::ai_registry::invalidate_all_ai_config_caches();

    let message = if ok {
        format!("已刷新插件市场「{target_label}」")
    } else {
        format!(
            "刷新插件市场「{target_label}」失败：{}",
            if !stderr.is_empty() { &stderr } else { &stdout }
        )
    };

    Ok(PluginUpdateExecResult {
        ok,
        target: target_label,
        command: cmd_label,
        stdout,
        stderr,
        message,
    })
}

pub fn update_claude_plugin(
    db: &Database,
    plugin_id: &str,
) -> Result<PluginUpdateExecResult, String> {
    let pid = plugin_id.trim();
    if !is_safe_plugin_identifier(pid) {
        return Err("无效的插件 ID".to_string());
    }

    // Refresh its marketplace first so `claude plugin update` sees the latest upstream revision
    let mut combined_stdout = String::new();
    let mut combined_stderr = String::new();
    if let Some((_, mkt)) = pid.split_once('@') {
        if is_safe_plugin_identifier(mkt) {
            if let Ok((_, so, se)) = run_claude_cli(&["plugin", "marketplace", "update", mkt]) {
                if !so.is_empty() {
                    combined_stdout.push_str(&so);
                    combined_stdout.push('\n');
                }
                if !se.is_empty() {
                    combined_stderr.push_str(&se);
                    combined_stderr.push('\n');
                }
            }
        }
    }

    let (ok, stdout, stderr) = run_claude_cli(&["plugin", "update", pid])?;
    if !stdout.is_empty() {
        combined_stdout.push_str(&stdout);
    }
    if !stderr.is_empty() {
        combined_stderr.push_str(&stderr);
    }

    invalidate_ai_update_radar_cache(db);
    crate::ai_registry::invalidate_all_ai_config_caches();

    let message = if ok {
        format!("已更新插件「{pid}」（重启 Claude 会话后生效）")
    } else {
        let err = combined_stderr.trim();
        let out = combined_stdout.trim();
        format!(
            "更新插件「{pid}」失败：{}",
            if !err.is_empty() { err } else { out }
        )
    };

    Ok(PluginUpdateExecResult {
        ok,
        target: pid.to_string(),
        command: format!("claude plugin update {pid}"),
        stdout: combined_stdout.trim().to_string(),
        stderr: combined_stderr.trim().to_string(),
        message,
    })
}

// ============================================================================
// Fast Zero-Network Local Global AI Assets Inventory
// ============================================================================

fn read_local_claude_plugins_inventory(
    home: &Path,
) -> (Vec<PluginMarketplaceUpdateItem>, Vec<PluginUpdateItem>) {
    let plugins_dir = home.join(".claude").join("plugins");
    let mkt_path = plugins_dir.join("known_marketplaces.json");
    let inst_path = plugins_dir.join("installed_plugins.json");

    let mut marketplaces: Vec<PluginMarketplaceUpdateItem> = Vec::new();
    if let Ok(raw) = fs::read_to_string(&mkt_path) {
        if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) {
            for (name, val) in map {
                let loc = val
                    .get("installLocation")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let repo = val
                    .get("source")
                    .and_then(|s| s.get("repo"))
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string);
                let last_updated = val
                    .get("lastUpdated")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string);
                let repo_url = repo.as_deref().map(|r| format!("https://github.com/{r}"));
                let local_sha = if Path::new(loc).join(".git").exists() {
                    run_git_capture(&["-C", loc, "rev-parse", "HEAD"])
                        .ok()
                        .map(|s| short_sha(&s))
                } else {
                    None
                };
                let branch = if Path::new(loc).join(".git").exists() {
                    run_git_capture(&["-C", loc, "rev-parse", "--abbrev-ref", "HEAD"])
                        .ok()
                        .filter(|b| !b.is_empty() && b != "HEAD")
                } else {
                    None
                };
                marketplaces.push(PluginMarketplaceUpdateItem {
                    name,
                    repo,
                    branch,
                    local_sha,
                    remote_sha: None,
                    last_updated,
                    status: "up_to_date".to_string(),
                    detail: Some("未执行远端检查".to_string()),
                    repo_url,
                });
            }
        }
    }
    marketplaces.sort_by(|a, b| a.name.cmp(&b.name));
    let mkt_by_name: HashMap<&str, &PluginMarketplaceUpdateItem> =
        marketplaces.iter().map(|m| (m.name.as_str(), m)).collect();

    let mut plugins: Vec<PluginUpdateItem> = Vec::new();
    if let Ok(raw) = fs::read_to_string(&inst_path) {
        if let Ok(root) = serde_json::from_str::<Value>(&raw) {
            let map_opt = root
                .get("plugins")
                .and_then(|v| v.as_object())
                .or_else(|| root.as_object());
            if let Some(map) = map_opt {
                for (id, val) in map {
                    let entry = val.as_array().and_then(|arr| arr.first()).unwrap_or(val);
                    let (name, marketplace) = match id.split_once('@') {
                        Some((n, m)) => (n.to_string(), m.to_string()),
                        None => (id.clone(), String::new()),
                    };
                    let installed_version = entry
                        .get("version")
                        .and_then(|v| v.as_str())
                        .map(ToString::to_string);
                    let installed_sha = entry
                        .get("gitCommitSha")
                        .and_then(|v| v.as_str())
                        .map(short_sha)
                        .filter(|s| !s.is_empty());
                    let last_updated = entry
                        .get("lastUpdated")
                        .and_then(|v| v.as_str())
                        .or_else(|| entry.get("installedAt").and_then(|v| v.as_str()))
                        .map(ToString::to_string);
                    let repo_url = mkt_by_name
                        .get(marketplace.as_str())
                        .and_then(|m| m.repo_url.clone());
                    plugins.push(PluginUpdateItem {
                        id: id.clone(),
                        name,
                        marketplace,
                        installed_version,
                        installed_sha,
                        latest_sha: None,
                        last_updated,
                        status: "unknown".to_string(),
                        detail: Some("点击「检查全部更新」比对上游".to_string()),
                        repo_url,
                    });
                }
            }
        }
    }
    plugins.sort_by(|a, b| a.name.cmp(&b.name));
    (marketplaces, plugins)
}

fn probe_single_mcp_local_only(spec: &RawMcpSpec, home: &Path) -> McpUpdateItem {
    if spec.url.is_some()
        || spec
            .transport_type
            .as_deref()
            .is_some_and(|t| matches!(t.to_ascii_lowercase().as_str(), "http" | "sse" | "streamable-http"))
    {
        return McpUpdateItem {
            name: spec.name.clone(),
            engines: spec.engines.clone(),
            source_kind: "remote".to_string(),
            package_name: None,
            current_version: None,
            latest_version: None,
            status: "remote_managed".to_string(),
            upgrade_command: None,
            release_url: spec.url.clone(),
            detail: Some("远程 HTTP/SSE 服务，由服务端自动更新".to_string()),
        };
    }

    let cmd_str = spec.command.as_deref().unwrap_or("").trim();
    let cmd_lower = cmd_str.to_ascii_lowercase();
    let all_tokens: Vec<&str> = std::iter::once(cmd_str)
        .chain(spec.args.iter().map(|s| s.as_str()))
        .collect();

    let is_uvx = cmd_lower == "uvx" || cmd_lower.ends_with("\\uvx.exe") || cmd_lower.ends_with("/uvx");
    let is_npx = cmd_lower == "npx"
        || cmd_lower.ends_with("\\npx.cmd")
        || cmd_lower.ends_with("\\npx.exe")
        || ((cmd_lower == "cmd" || cmd_lower == "cmd.exe")
            && spec.args.iter().any(|a| a.eq_ignore_ascii_case("npx")));
    if is_uvx || is_npx {
        let pkg = spec
            .args
            .iter()
            .find(|a| {
                let al = a.to_ascii_lowercase();
                !al.starts_with('-') && !matches!(al.as_str(), "/c" | "/d" | "npx" | "uvx" | "-y")
            })
            .cloned();
        let runner = if is_uvx { "uvx" } else { "npx" };
        return McpUpdateItem {
            name: spec.name.clone(),
            engines: spec.engines.clone(),
            source_kind: "dynamic".to_string(),
            package_name: pkg,
            current_version: None,
            latest_version: None,
            status: "dynamic".to_string(),
            upgrade_command: None,
            release_url: None,
            detail: Some(format!("由 {runner} 按需运行（动态解析最新版本）")),
        };
    }

    if let Some(pkg_dir) = all_tokens.iter().find_map(|t| extract_npm_package_dir(t)) {
        if let Ok(raw) = fs::read_to_string(pkg_dir.join("package.json")) {
            if let Ok(pj) = serde_json::from_str::<Value>(&raw) {
                let pkg_name = pj
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or(&spec.name)
                    .to_string();
                let cur_ver = pj.get("version").and_then(|v| v.as_str()).map(ToString::to_string);
                return McpUpdateItem {
                    name: spec.name.clone(),
                    engines: spec.engines.clone(),
                    source_kind: "npm".to_string(),
                    package_name: Some(pkg_name.clone()),
                    current_version: cur_ver,
                    latest_version: None,
                    status: "up_to_date".to_string(),
                    upgrade_command: Some(format!("npm install -g {pkg_name}@latest")),
                    release_url: Some(format!("https://www.npmjs.com/package/{pkg_name}")),
                    detail: Some("点击「检查全部更新」比对 npm 最新版".to_string()),
                };
            }
        }
    }

    let fs_target: Option<PathBuf> = [cmd_str]
        .into_iter()
        .chain(spec.args.iter().map(|s| s.as_str()))
        .find_map(|tok| {
            let p = PathBuf::from(tok);
            if p.exists() { Some(p) } else { None }
        });

    if let Some(target_path) = fs_target.as_deref() {
        if let Some(repo_dir) = find_enclosing_git_repo(target_path, Some(home)) {
            let repo_str = repo_dir.to_string_lossy().to_string();
            let local_full = run_git_capture(&["-C", &repo_str, "rev-parse", "HEAD"]).ok();
            let remote_url = run_git_capture(&["-C", &repo_str, "remote", "get-url", "origin"]).ok();
            let gh_repo = remote_url.as_deref().and_then(parse_github_repo_from_remote);
            let local_ver = read_local_repo_version(&repo_dir);
            let cur_display = match (local_ver.as_deref(), local_full.as_deref()) {
                (Some(v), Some(sha)) => Some(format!("{v} ({})", short_sha(sha))),
                (None, Some(sha)) => Some(short_sha(sha)),
                (Some(v), None) => Some(v.to_string()),
                _ => None,
            };
            return McpUpdateItem {
                name: spec.name.clone(),
                engines: spec.engines.clone(),
                source_kind: "git".to_string(),
                package_name: gh_repo
                    .clone()
                    .or_else(|| repo_dir.file_name().map(|n| n.to_string_lossy().to_string())),
                current_version: cur_display,
                latest_version: None,
                status: "up_to_date".to_string(),
                upgrade_command: Some(format!("git -C \"{repo_str}\" pull")),
                release_url: gh_repo.map(|r| format!("https://github.com/{r}/commits")),
                detail: Some("本地 Git 仓库，点击「检查全部更新」比对远端".to_string()),
            };
        }
        if let Some((venv_dir, pkg_name, cur_ver)) = find_python_venv_package(target_path) {
            let pip_path = venv_dir.join("Scripts").join("pip.exe");
            return McpUpdateItem {
                name: spec.name.clone(),
                engines: spec.engines.clone(),
                source_kind: "pypi".to_string(),
                package_name: Some(pkg_name.clone()),
                current_version: Some(cur_ver),
                latest_version: None,
                status: "up_to_date".to_string(),
                upgrade_command: Some(format!("\"{}\" install -U {pkg_name}", pip_path.display())),
                release_url: Some(format!("https://pypi.org/project/{pkg_name}/")),
                detail: Some("点击「检查全部更新」比对 PyPI 最新版".to_string()),
            };
        }
        let exe_lower = target_path
            .file_name()
            .map(|n| n.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();
        if exe_lower.starts_with("github-mcp-server") {
            return McpUpdateItem {
                name: spec.name.clone(),
                engines: spec.engines.clone(),
                source_kind: "github_release".to_string(),
                package_name: Some("github/github-mcp-server".to_string()),
                current_version: None,
                latest_version: None,
                status: "up_to_date".to_string(),
                upgrade_command: None,
                release_url: Some("https://github.com/github/github-mcp-server/releases/latest".to_string()),
                detail: Some("点击「检查全部更新」比对最新 Release".to_string()),
            };
        }
    }

    McpUpdateItem {
        name: spec.name.clone(),
        engines: spec.engines.clone(),
        source_kind: "manual".to_string(),
        package_name: None,
        current_version: None,
        latest_version: None,
        status: "manual".to_string(),
        upgrade_command: None,
        release_url: None,
        detail: Some("本地独立脚本/二进制，无自动上游版本源".to_string()),
    }
}

pub(crate) fn read_local_cc_switch_skills_inventory(
    home: &Path,
) -> (Vec<GlobalSkillInventoryItem>, usize, usize, BTreeMap<String, usize>) {
    let mut items: Vec<GlobalSkillInventoryItem> = Vec::new();
    let mut repo_backed = 0usize;
    let mut local_only = 0usize;
    let mut engine_counts: BTreeMap<String, usize> = BTreeMap::new();

    let db_path = home.join(".cc-switch").join("cc-switch.db");
    if let Ok(conn) = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) {
        let _ = conn.busy_timeout(std::time::Duration::from_millis(1000));
        let col_set: std::collections::HashSet<String> = conn
            .prepare("PRAGMA table_info(skills)")
            .ok()
            .and_then(|mut s| {
                let rows = s.query_map([], |r| r.get::<_, String>(1)).ok()?;
                Some(rows.flatten().map(|c| c.to_ascii_lowercase()).collect())
            })
            .unwrap_or_default();

        let sel_flag = |col: &str| {
            if col_set.contains(col) {
                format!("COALESCE({col}, 0)")
            } else {
                "0".to_string()
            }
        };
        let sql = format!(
            "SELECT name, COALESCE(description, ''), COALESCE(directory, name),
                    COALESCE(repo_owner, ''), COALESCE(repo_name, ''), COALESCE(repo_branch, ''),
                    COALESCE(installed_at, 0), COALESCE(updated_at, 0),
                    {}, {}, {}, {}
             FROM skills
             ORDER BY LOWER(name) ASC",
            sel_flag("enabled_claude"),
            sel_flag("enabled_codex"),
            sel_flag("enabled_agy"),
            sel_flag("enabled_gemini"),
        );

        if let Ok(mut stmt) = conn.prepare(&sql) {
            if let Ok(rows) = stmt.query_map([], |r| {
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
            }) {
                for (name, desc, dir, owner, repo_name, branch, inst, upd, en_cc, en_cdx, en_agy, en_gem) in
                    rows.flatten()
                {
                    let owner_t = owner.trim();
                    let repo_t = repo_name.trim();
                    let repo = if !owner_t.is_empty() && !repo_t.is_empty() {
                        repo_backed += 1;
                        Some(format!("{owner_t}/{repo_t}"))
                    } else {
                        local_only += 1;
                        None
                    };
                    let mut enabled_engines = Vec::new();
                    for (flag, label) in [
                        (en_cc, "Claude"),
                        (en_cdx, "Codex"),
                        (en_agy, "AGY"),
                        (en_gem, "Gemini"),
                    ] {
                        if flag != 0 {
                            enabled_engines.push(label.to_string());
                            *engine_counts.entry(label.to_string()).or_insert(0) += 1;
                        }
                    }
                    let sync_ts = epoch_secs(inst).max(epoch_secs(upd));
                    items.push(GlobalSkillInventoryItem {
                        name,
                        description: if desc.trim().is_empty() {
                            None
                        } else {
                            Some(desc.trim().to_string())
                        },
                        directory: dir,
                        repo,
                        branch: if branch.trim().is_empty() {
                            None
                        } else {
                            Some(branch.trim().to_string())
                        },
                        enabled_engines,
                        local_synced_at: epoch_to_iso(sync_ts),
                    });
                }
            }
        }
    }

    (items, repo_backed, local_only, engine_counts)
}

pub fn get_global_ai_assets_inventory_at(
    home: &Path,
    cached_radar: Option<AiUpdateRadarReport>,
) -> GlobalAiAssetsInventory {
    let (local_mkts, local_plugins) = read_local_claude_plugins_inventory(home);
    let local_mcps: Vec<McpUpdateItem> = collect_global_mcps(home)
        .iter()
        .map(|spec| probe_single_mcp_local_only(spec, home))
        .collect();
    let (skills, repo_backed, local_only, engine_skill_counts) =
        read_local_cc_switch_skills_inventory(home);
    let total_skills = skills.len();

    // If a cached update radar exists, prefer its richer version/status data for plugins & mcps
    let (marketplaces, plugins, mcps) = if let Some(ref rad) = cached_radar {
        (
            if rad.marketplaces.is_empty() {
                local_mkts
            } else {
                rad.marketplaces.clone()
            },
            if rad.plugins.is_empty() {
                local_plugins
            } else {
                rad.plugins.clone()
            },
            if rad.mcps.is_empty() {
                local_mcps
            } else {
                rad.mcps.clone()
            },
        )
    } else {
        (local_mkts, local_plugins, local_mcps)
    };

    GlobalAiAssetsInventory {
        marketplaces,
        plugins,
        mcps,
        skills,
        total_skills,
        repo_backed_skills_count: repo_backed,
        local_only_skills_count: local_only,
        engine_skill_counts,
        cached_radar,
    }
}

pub fn get_global_ai_assets_inventory(db: &Database) -> Result<GlobalAiAssetsInventory, String> {
    let home = dirs::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    let cached_radar = get_cached_ai_update_radar(db);
    Ok(get_global_ai_assets_inventory_at(&home, cached_radar))
}
