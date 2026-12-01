use crate::claude_config::write_json_atomically_with_backup;
use crate::models::{normalize_display_path, path_key};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static STEALTH_OP_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone)]
pub struct StealthPaths {
    pub jobs_dir: PathBuf,
    pub pins_file: PathBuf,
    pub roster_file: PathBuf,
    pub sessions_dir: PathBuf,
    pub vault_dir: PathBuf,
    pub manifest_file: PathBuf,
}

impl StealthPaths {
    pub fn from_claude_dir(claude_dir: &Path) -> Self {
        let jobs_dir = claude_dir.join("jobs");
        let pins_file = jobs_dir.join("pins.json");
        let roster_file = claude_dir.join("daemon").join("roster.json");
        let sessions_dir = claude_dir.join("sessions");
        let vault_dir = claude_dir.join("jobs-stealth");
        let manifest_file = vault_dir.join("manifest.json");
        Self {
            jobs_dir,
            pins_file,
            roster_file,
            sessions_dir,
            vault_dir,
            manifest_file,
        }
    }

    pub fn default_user() -> Result<Self, String> {
        let home = dirs::home_dir().ok_or_else(|| "无法获取用户主目录".to_string())?;
        Ok(Self::from_claude_dir(&home.join(".claude")))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HiddenAgentRecord {
    pub id: String,
    pub session_id: Option<String>,
    pub name: Option<String>,
    pub cwd: Option<String>,
    pub detail: Option<String>,
    pub original_state: String,
    pub was_pinned: bool,
    pub was_live: bool,
    pub hidden_at: String,
    #[serde(default)]
    pub hidden_by_global_toggle: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StealthManifest {
    #[serde(default = "default_manifest_version")]
    pub version: u32,
    #[serde(default)]
    pub stealth_active: bool,
    #[serde(default)]
    pub pin_on_restore: bool,
    #[serde(default)]
    pub auto_hide_enabled: bool,
    #[serde(default = "default_auto_hide_hours")]
    pub auto_hide_hours: u32,
    #[serde(default = "default_true")]
    pub auto_hide_skip_pinned: bool,
    #[serde(default = "default_true")]
    pub auto_hide_skip_live: bool,
    #[serde(default = "default_auto_hide_keep_per_project")]
    pub auto_hide_keep_per_project: u32,
    #[serde(default)]
    pub protected_session_ids: Vec<String>,
    #[serde(default)]
    pub protected_project_paths: Vec<String>,
    #[serde(default)]
    pub session_notes: BTreeMap<String, String>,
    #[serde(default)]
    pub hidden: BTreeMap<String, HiddenAgentRecord>,
}

fn default_manifest_version() -> u32 {
    1
}

fn default_true() -> bool {
    true
}

fn default_auto_hide_hours() -> u32 {
    72
}

fn default_auto_hide_keep_per_project() -> u32 {
    1
}

impl Default for StealthManifest {
    fn default() -> Self {
        Self {
            version: 1,
            stealth_active: false,
            pin_on_restore: false,
            auto_hide_enabled: false,
            auto_hide_hours: default_auto_hide_hours(),
            auto_hide_skip_pinned: true,
            auto_hide_skip_live: true,
            auto_hide_keep_per_project: default_auto_hide_keep_per_project(),
            protected_session_ids: Vec::new(),
            protected_project_paths: Vec::new(),
            session_notes: BTreeMap::new(),
            hidden: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSessionEntry {
    pub id: String,
    pub session_id: Option<String>,
    pub name: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
    pub cwd: Option<String>,
    pub state: String, // "working" | "blocked" | "done" | "stopped" | "unknown"
    pub tempo: Option<String>,
    pub detail: Option<String>,
    pub updated_at: Option<String>,
    pub created_at: Option<String>,
    pub is_live: bool,
    pub live_pids: Vec<u32>,
    pub is_pinned: bool,
    pub is_protected_session: bool,
    pub is_protected_by_project: bool,
    pub is_protected: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HiddenAgentEntry {
    #[serde(flatten)]
    pub record: HiddenAgentRecord,
    #[serde(default)]
    pub note: Option<String>,
    pub is_protected: bool,
    pub vault_folder_exists: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStealthOverview {
    pub stealth_active: bool,
    pub pin_on_restore: bool,
    pub auto_hide_enabled: bool,
    pub auto_hide_hours: u32,
    pub auto_hide_skip_pinned: bool,
    pub auto_hide_skip_live: bool,
    pub auto_hide_keep_per_project: u32,
    pub vault_dir: String,
    pub manifest_path: String,
    pub protected_session_ids: Vec<String>,
    pub protected_project_paths: Vec<String>,
    pub visible_agents: Vec<AgentSessionEntry>,
    pub hidden_agents: Vec<HiddenAgentEntry>,
    pub live_count: usize,
    pub working_live_count: usize,
    pub hidden_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedWorkingAgent {
    pub id: String,
    pub name: Option<String>,
    pub cwd: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StealthActionReport {
    pub action: String, // "hide" | "restore" | "noop"
    pub succeeded: Vec<String>,
    pub skipped_working: Vec<SkippedWorkingAgent>,
    pub failed: Vec<String>,
    pub stealth_active: bool,
    pub hidden_count: usize,
    pub message: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStealthConfigInput {
    pub pin_on_restore: Option<bool>,
    #[serde(default)]
    pub auto_hide_enabled: Option<bool>,
    #[serde(default)]
    pub auto_hide_hours: Option<u32>,
    #[serde(default)]
    pub auto_hide_skip_pinned: Option<bool>,
    #[serde(default)]
    pub auto_hide_skip_live: Option<bool>,
    #[serde(default)]
    pub auto_hide_keep_per_project: Option<u32>,
    pub protected_session_ids: Option<Vec<String>>,
    pub protected_project_paths: Option<Vec<String>>,
}

pub fn validate_job_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 64 {
        return Err(format!("非法的会话 ID: \"{id}\""));
    }
    if id.contains('/')
        || id.contains('\\')
        || id.contains("..")
        || id.starts_with('.')
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(format!("会话 ID 包含非法字符: \"{id}\""));
    }
    Ok(())
}

#[cfg(windows)]
fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(
            desired_access: u32,
            inherit_handle: i32,
            process_id: u32,
        ) -> *mut std::ffi::c_void;
        fn GetExitCodeProcess(handle: *mut std::ffi::c_void, exit_code: *mut u32) -> i32;
        fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
    }

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut exit_code);
        CloseHandle(handle);
        ok != 0 && exit_code == STILL_ACTIVE
    }
}

#[cfg(not(windows))]
fn is_pid_alive(_pid: u32) -> bool {
    false
}

fn terminate_pids_and_wait(pids: &[u32], timeout: Duration) {
    let self_pid = std::process::id();
    let targets: Vec<u32> = pids
        .iter()
        .copied()
        .filter(|&p| p != 0 && p != self_pid && is_pid_alive(p))
        .collect();
    if targets.is_empty() {
        return;
    }

    #[cfg(windows)]
    {
        for pid in &targets {
            let _ = Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .creation_flags(CREATE_NO_WINDOW)
                .output();
        }
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if targets.iter().all(|&p| !is_pid_alive(p)) {
                // Give Windows kernel & daemon a brief beat to release open handles on state.json
                thread::sleep(Duration::from_millis(120));
                break;
            }
            thread::sleep(Duration::from_millis(80));
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (targets, timeout);
    }
}

fn load_manifest(paths: &StealthPaths) -> StealthManifest {
    let Ok(raw) = fs::read_to_string(&paths.manifest_file) else {
        return StealthManifest::default();
    };
    serde_json::from_str::<StealthManifest>(&raw).unwrap_or_default()
}

fn save_manifest(paths: &StealthPaths, manifest: &StealthManifest) -> Result<(), String> {
    fs::create_dir_all(&paths.vault_dir).map_err(|e| format!("创建隐身保险箱目录失败: {e}"))?;
    let val = serde_json::to_value(manifest).map_err(|e| format!("序列化隐身清单失败: {e}"))?;
    write_json_atomically_with_backup(&paths.manifest_file, &val, ".ai-pm.bak")
}

fn load_pins(paths: &StealthPaths) -> Vec<String> {
    let Ok(raw) = fs::read_to_string(&paths.pins_file) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<String>>(&raw).unwrap_or_default()
}

fn save_pins(paths: &StealthPaths, pins: &[String]) -> Result<(), String> {
    fs::create_dir_all(&paths.jobs_dir).map_err(|e| format!("创建 jobs 目录失败: {e}"))?;
    let val = Value::Array(pins.iter().map(|s| json!(s)).collect());
    write_json_atomically_with_backup(&paths.pins_file, &val, ".ai-pm.bak")
}

// Unlike the read-only overview, mutations must never replace an unreadable or
// malformed pins file with an empty list.
fn load_pins_for_update(paths: &StealthPaths) -> Result<Vec<String>, String> {
    match fs::read_to_string(&paths.pins_file) {
        Ok(raw) => serde_json::from_str(&raw)
            .map_err(|e| format!("置顶文件格式无效，已取消修改: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("读取置顶文件失败，已取消修改: {e}")),
    }
}

pub fn set_agent_session_pins_at(
    paths: &StealthPaths,
    ids: &[String],
    pinned: bool,
) -> Result<usize, String> {
    let _guard = STEALTH_OP_LOCK
        .lock()
        .map_err(|_| "获取隐身操作锁失败".to_string())?;
    let mut unique = HashSet::new();
    for id in ids {
        validate_job_id(id)?;
        if !paths.jobs_dir.join(id).join("state.json").is_file() {
            return Err(format!("{id}: 可见会话不存在，已取消置顶操作"));
        }
        unique.insert(id.as_str());
    }
    let mut pins = load_pins_for_update(paths)?;
    let mut changed = 0;
    if pinned {
        for id in ids {
            if unique.remove(id.as_str()) && !pins.iter().any(|p| p == id) {
                pins.push(id.clone());
                changed += 1;
            }
        }
    } else {
        let before = pins.len();
        pins.retain(|id| !unique.contains(id.as_str()));
        changed = before - pins.len();
    }
    if changed > 0 {
        save_pins(paths, &pins)?;
    }
    Ok(changed)
}

pub fn set_agent_session_pins(ids: &[String], pinned: bool) -> Result<usize, String> {
    set_agent_session_pins_at(&StealthPaths::default_user()?, ids, pinned)
}

/// Remove pins from `~/.claude/jobs/pins.json` for visible offline sessions whose state is
/// `stopped`, `done`, or `unknown`. Active/live/working/blocked pinned sessions stay untouched.
pub fn unpin_stopped_agent_sessions_at(paths: &StealthPaths) -> Result<usize, String> {
    let _guard = STEALTH_OP_LOCK
        .lock()
        .map_err(|_| "获取隐身操作锁失败".to_string())?;
    let mut pins = load_pins_for_update(paths)?;
    if pins.is_empty() {
        return Ok(0);
    }
    let (live_by_job, live_by_sid) = collect_live_pid_maps(paths);
    let mut stale_ids = HashSet::new();
    for id in &pins {
        let dir = paths.jobs_dir.join(id);
        if !dir.is_dir() {
            continue;
        }
        let Some(meta) = read_job_state_dir(&dir) else {
            continue;
        };
        let is_live = live_by_job.contains_key(id)
            || meta
                .session_id
                .as_deref()
                .map(|sid| live_by_sid.contains_key(sid))
                .unwrap_or(false);
        if is_live {
            continue;
        }
        if matches!(meta.state.as_str(), "stopped" | "done" | "unknown") {
            stale_ids.insert(id.clone());
        }
    }
    if stale_ids.is_empty() {
        return Ok(0);
    }
    let before = pins.len();
    pins.retain(|id| !stale_ids.contains(id));
    let removed = before.saturating_sub(pins.len());
    if removed > 0 {
        save_pins(paths, &pins)?;
    }
    Ok(removed)
}

pub fn unpin_stopped_agent_sessions() -> Result<usize, String> {
    unpin_stopped_agent_sessions_at(&StealthPaths::default_user()?)
}

/// Collect alive PIDs mapped by both short job ID (`daemonShort`) and full `sessionId`.
fn collect_live_pid_maps(paths: &StealthPaths) -> (HashMap<String, Vec<u32>>, HashMap<String, Vec<u32>>) {
    let mut by_job_id: HashMap<String, Vec<u32>> = HashMap::new();
    let mut by_session_id: HashMap<String, Vec<u32>> = HashMap::new();

    // 1. Daemon roster.json -> workers.<shortId>.{pid, sessionId}
    if let Ok(raw) = fs::read_to_string(&paths.roster_file) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            if let Some(workers) = val.get("workers").and_then(|v| v.as_object()) {
                for (short_id, w) in workers {
                    if let Some(pid) = w.get("pid").and_then(|v| v.as_u64()).map(|n| n as u32) {
                        if is_pid_alive(pid) {
                            let entry = by_job_id.entry(short_id.clone()).or_default();
                            if !entry.contains(&pid) {
                                entry.push(pid);
                            }
                            if let Some(sid) = w.get("sessionId").and_then(|v| v.as_str()) {
                                let se = by_session_id.entry(sid.to_string()).or_default();
                                if !se.contains(&pid) {
                                    se.push(pid);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. ~/.claude/sessions/<pid>.json -> {pid, sessionId}
    if let Ok(entries) = fs::read_dir(&paths.sessions_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            let Ok(raw) = fs::read_to_string(&p) else {
                continue;
            };
            let Ok(val) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            let Some(pid) = val.get("pid").and_then(|v| v.as_u64()).map(|n| n as u32) else {
                continue;
            };
            if !is_pid_alive(pid) {
                continue;
            }
            if let Some(sid) = val.get("sessionId").and_then(|v| v.as_str()) {
                let se = by_session_id.entry(sid.to_string()).or_default();
                if !se.contains(&pid) {
                    se.push(pid);
                }
                if sid.len() >= 8 {
                    let short = sid[..8].to_string();
                    let je = by_job_id.entry(short).or_default();
                    if !je.contains(&pid) {
                        je.push(pid);
                    }
                }
            }
        }
    }

    (by_job_id, by_session_id)
}

#[derive(Debug, Clone)]
struct RawJobState {
    session_id: Option<String>,
    name: Option<String>,
    cwd: Option<String>,
    state: String,
    tempo: Option<String>,
    detail: Option<String>,
    created_at: Option<String>,
    updated_at: Option<String>,
}

fn read_job_state_dir(job_dir: &Path) -> Option<RawJobState> {
    let state_file = job_dir.join("state.json");
    let raw = fs::read_to_string(&state_file).ok()?;
    let val = serde_json::from_str::<Value>(&raw).ok()?;
    let session_id = val
        .get("resumeSessionId")
        .or_else(|| val.get("sessionId"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let name = val
        .get("name")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let cwd = val
        .get("cwd")
        .or_else(|| val.get("originCwd"))
        .and_then(|v| v.as_str())
        .map(normalize_display_path)
        .filter(|s| !s.is_empty());
    let state = val
        .get("state")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string();
    let tempo = val
        .get("tempo")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let detail = val
        .get("detail")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let created_at = val
        .get("createdAt")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let updated_at = val
        .get("updatedAt")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    Some(RawJobState {
        session_id,
        name,
        cwd,
        state,
        tempo,
        detail,
        created_at,
        updated_at,
    })
}

fn is_cwd_protected(cwd: Option<&str>, protected_path_keys: &HashSet<String>) -> bool {
    let Some(c) = cwd else {
        return false;
    };
    let key = path_key(c);
    if protected_path_keys.contains(&key) {
        return true;
    }
    // Also match sub-directories of a protected project (e.g., git worktrees or nested packages)
    protected_path_keys.iter().any(|pk| {
        if pk.is_empty() {
            return false;
        }
        let prefix = if pk.ends_with('\\') {
            pk.clone()
        } else {
            format!("{pk}\\")
        };
        key.starts_with(&prefix)
    })
}

fn rename_dir_with_retry(src: &Path, dst: &Path) -> Result<(), String> {
    let mut last_err = None;
    for attempt in 0..12 {
        match fs::rename(src, dst) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                if attempt < 11 {
                    thread::sleep(Duration::from_millis(120));
                }
            }
        }
    }
    Err(format!(
        "移动目录 {} -> {} 失败（文件可能仍被占用）: {}",
        src.display(),
        dst.display(),
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "未知错误".to_string())
    ))
}

fn reconcile_manifest_with_vault(paths: &StealthPaths, manifest: &mut StealthManifest) -> bool {
    let mut changed = false;

    // 1. Remove stale manifest records whose folder is no longer in vault
    let stale_ids: Vec<String> = manifest
        .hidden
        .keys()
        .filter(|id| !paths.vault_dir.join(id).is_dir())
        .cloned()
        .collect();
    for id in stale_ids {
        manifest.hidden.remove(&id);
        changed = true;
    }

    // 2. Discover orphan folders inside vault not tracked in manifest
    if let Ok(entries) = fs::read_dir(&paths.vault_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_dir() {
                continue;
            }
            let Some(name) = entry.file_name().to_str().map(|s| s.to_string()) else {
                continue;
            };
            if validate_job_id(&name).is_err() || manifest.hidden.contains_key(&name) {
                continue;
            }
            if let Some(raw) = read_job_state_dir(&p) {
                manifest.hidden.insert(
                    name.clone(),
                    HiddenAgentRecord {
                        id: name,
                        session_id: raw.session_id,
                        name: raw.name,
                        cwd: raw.cwd,
                        detail: raw.detail,
                        original_state: raw.state,
                        was_pinned: false,
                        was_live: false,
                        hidden_at: Utc::now().to_rfc3339(),
                        hidden_by_global_toggle: false,
                    },
                );
                changed = true;
            }
        }
    }

    if manifest.hidden.is_empty() && manifest.stealth_active {
        manifest.stealth_active = false;
        changed = true;
    }

    changed
}

pub fn inspect_agent_stealth_state_at(paths: &StealthPaths) -> Result<AgentStealthOverview, String> {
    let mut manifest = load_manifest(paths);
    if reconcile_manifest_with_vault(paths, &mut manifest) {
        let _ = save_manifest(paths, &manifest);
    }

    let pins_vec = load_pins(paths);
    let pins_set: HashSet<String> = pins_vec.into_iter().collect();
    let protected_sessions: HashSet<String> = manifest
        .protected_session_ids
        .iter()
        .cloned()
        .collect();
    let protected_path_keys: HashSet<String> = manifest
        .protected_project_paths
        .iter()
        .map(|p| path_key(p))
        .collect();

    let (by_job_id, by_session_id) = collect_live_pid_maps(paths);

    let mut visible_agents = Vec::new();
    if let Ok(entries) = fs::read_dir(&paths.jobs_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_dir() {
                continue;
            }
            let Some(id) = entry.file_name().to_str().map(|s| s.to_string()) else {
                continue;
            };
            if validate_job_id(&id).is_err() {
                continue;
            }
            let Some(raw) = read_job_state_dir(&p) else {
                continue;
            };

            let mut pids = by_job_id.get(&id).cloned().unwrap_or_default();
            if let Some(ref sid) = raw.session_id {
                if let Some(extra) = by_session_id.get(sid) {
                    for &pid in extra {
                        if !pids.contains(&pid) {
                            pids.push(pid);
                        }
                    }
                }
            }
            let is_live = !pids.is_empty();
            let is_pinned = pins_set.contains(&id);
            let is_protected_session = protected_sessions.contains(&id);
            let is_protected_by_project =
                is_cwd_protected(raw.cwd.as_deref(), &protected_path_keys);

            let note = manifest.session_notes.get(&id).cloned();
            visible_agents.push(AgentSessionEntry {
                id,
                session_id: raw.session_id,
                name: raw.name,
                note,
                cwd: raw.cwd,
                state: raw.state,
                tempo: raw.tempo,
                detail: raw.detail,
                updated_at: raw.updated_at,
                created_at: raw.created_at,
                is_live,
                live_pids: pids,
                is_pinned,
                is_protected_session,
                is_protected_by_project,
                is_protected: is_protected_session || is_protected_by_project,
            });
        }
    }

    // Sort: live first (working > blocked > done), then pinned, then non-done, then newest updatedAt
    visible_agents.sort_by(|a, b| {
        let state_rank = |s: &str| match s {
            "working" => 0,
            "blocked" => 1,
            "stopped" => 2,
            "done" => 3,
            _ => 4,
        };
        b.is_live
            .cmp(&a.is_live)
            .then_with(|| {
                if a.is_live && b.is_live {
                    state_rank(&a.state).cmp(&state_rank(&b.state))
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            .then_with(|| b.is_pinned.cmp(&a.is_pinned))
            .then_with(|| (a.state == "done").cmp(&(b.state == "done")))
            .then_with(|| b.updated_at.cmp(&a.updated_at))
            .then_with(|| a.id.cmp(&b.id))
    });

    let mut hidden_agents: Vec<HiddenAgentEntry> = manifest
        .hidden
        .values()
        .map(|rec| {
            let is_prot = protected_sessions.contains(&rec.id)
                || is_cwd_protected(rec.cwd.as_deref(), &protected_path_keys);
            let vault_folder_exists = paths.vault_dir.join(&rec.id).is_dir();
            let note = manifest.session_notes.get(&rec.id).cloned();
            HiddenAgentEntry {
                record: rec.clone(),
                note,
                is_protected: is_prot,
                vault_folder_exists,
            }
        })
        .collect();
    hidden_agents.sort_by(|a, b| b.record.hidden_at.cmp(&a.record.hidden_at));

    let live_count = visible_agents.iter().filter(|a| a.is_live).count();
    let working_live_count = visible_agents
        .iter()
        .filter(|a| a.is_live && a.state == "working")
        .count();
    let hidden_count = hidden_agents.len();

    Ok(AgentStealthOverview {
        stealth_active: manifest.stealth_active,
        pin_on_restore: manifest.pin_on_restore,
        auto_hide_enabled: manifest.auto_hide_enabled,
        auto_hide_hours: manifest.auto_hide_hours.clamp(1, 2160),
        auto_hide_skip_pinned: manifest.auto_hide_skip_pinned,
        auto_hide_skip_live: manifest.auto_hide_skip_live,
        auto_hide_keep_per_project: manifest.auto_hide_keep_per_project.min(10),
        vault_dir: paths.vault_dir.to_string_lossy().to_string(),
        manifest_path: paths.manifest_file.to_string_lossy().to_string(),
        protected_session_ids: manifest.protected_session_ids,
        protected_project_paths: manifest.protected_project_paths,
        visible_agents,
        hidden_agents,
        live_count,
        working_live_count,
        hidden_count,
    })
}

pub fn inspect_agent_stealth_state() -> Result<AgentStealthOverview, String> {
    let paths = StealthPaths::default_user()?;
    inspect_agent_stealth_state_at(&paths)
}

pub fn update_stealth_config_at(
    paths: &StealthPaths,
    input: UpdateStealthConfigInput,
) -> Result<AgentStealthOverview, String> {
    let _guard = STEALTH_OP_LOCK
        .lock()
        .map_err(|_| "获取隐身操作锁失败".to_string())?;
    let mut manifest = load_manifest(paths);

    if let Some(pin) = input.pin_on_restore {
        manifest.pin_on_restore = pin;
    }
    if let Some(enabled) = input.auto_hide_enabled {
        manifest.auto_hide_enabled = enabled;
    }
    if let Some(hours) = input.auto_hide_hours {
        manifest.auto_hide_hours = hours.clamp(1, 2160);
    }
    if let Some(skip_pinned) = input.auto_hide_skip_pinned {
        manifest.auto_hide_skip_pinned = skip_pinned;
    }
    if let Some(skip_live) = input.auto_hide_skip_live {
        manifest.auto_hide_skip_live = skip_live;
    }
    if let Some(keep_per_project) = input.auto_hide_keep_per_project {
        manifest.auto_hide_keep_per_project = keep_per_project.min(10);
    }
    if let Some(ids) = input.protected_session_ids {
        let mut clean = Vec::new();
        let mut seen = HashSet::new();
        for id in ids {
            let trimmed = id.trim().to_string();
            if validate_job_id(&trimmed).is_ok() && seen.insert(trimmed.clone()) {
                clean.push(trimmed);
            }
        }
        manifest.protected_session_ids = clean;
    }
    if let Some(proj_paths) = input.protected_project_paths {
        let mut clean = Vec::new();
        let mut seen = HashSet::new();
        for raw in proj_paths {
            let norm = normalize_display_path(&raw);
            let key = path_key(&norm);
            if !norm.is_empty() && seen.insert(key) {
                clean.push(norm);
            }
        }
        manifest.protected_project_paths = clean;
    }

    save_manifest(paths, &manifest)?;
    drop(_guard);
    inspect_agent_stealth_state_at(paths)
}

pub fn update_stealth_config(input: UpdateStealthConfigInput) -> Result<AgentStealthOverview, String> {
    let paths = StealthPaths::default_user()?;
    update_stealth_config_at(&paths, input)
}

pub fn set_agent_session_protection_at(
    paths: &StealthPaths,
    ids: &[String],
    protect: bool,
) -> Result<AgentStealthOverview, String> {
    let guard = STEALTH_OP_LOCK
        .lock()
        .map_err(|_| "获取隐身操作锁失败".to_string())?;
    let mut manifest = load_manifest(paths);
    for id in ids {
        validate_job_id(id)?;
        if !paths.jobs_dir.join(id).is_dir() && !paths.vault_dir.join(id).is_dir() {
            return Err(format!("{id}: 会话不存在，已取消保护设置"));
        }
    }
    let mut changed = false;
    for id in ids {
        let present = manifest.protected_session_ids.contains(id);
        if protect && !present {
            manifest.protected_session_ids.push(id.clone());
            changed = true;
        } else if !protect && present {
            manifest.protected_session_ids.retain(|existing| existing != id);
            changed = true;
        }
    }
    if changed {
        save_manifest(paths, &manifest)?;
    }
    drop(guard);
    inspect_agent_stealth_state_at(paths)
}

pub fn set_agent_session_protection(
    ids: &[String],
    protect: bool,
) -> Result<AgentStealthOverview, String> {
    set_agent_session_protection_at(&StealthPaths::default_user()?, ids, protect)
}

pub fn hide_agent_sessions_at(
    paths: &StealthPaths,
    ids: &[String],
    force_working: bool,
    by_global_toggle: bool,
) -> Result<StealthActionReport, String> {
    hide_agent_sessions_with_policy(paths, ids, force_working, by_global_toggle, false)
}

fn hide_agent_sessions_with_policy(
    paths: &StealthPaths,
    ids: &[String],
    force_working: bool,
    by_global_toggle: bool,
    skip_all_live: bool,
) -> Result<StealthActionReport, String> {
    let _guard = STEALTH_OP_LOCK
        .lock()
        .map_err(|_| "获取隐身操作锁失败".to_string())?;

    let mut manifest = load_manifest(paths);
    reconcile_manifest_with_vault(paths, &mut manifest);
    let mut pins = load_pins_for_update(paths)?;
    let (by_job_id, by_session_id) = collect_live_pid_maps(paths);
    let protected_paths: HashSet<String> = manifest
        .protected_project_paths
        .iter()
        .map(|path| path_key(path))
        .collect();

    fs::create_dir_all(&paths.vault_dir).map_err(|e| format!("创建隐身保险箱目录失败: {e}"))?;

    let mut succeeded = Vec::new();
    let mut skipped_working = Vec::new();
    let mut failed = Vec::new();
    let mut pins_changed = false;

    let mut dedup = HashSet::new();
    for raw_id in ids {
        let id = raw_id.trim();
        if !dedup.insert(id.to_string()) {
            continue;
        }
        if let Err(e) = validate_job_id(id) {
            failed.push(e);
            continue;
        }

        let src_dir = paths.jobs_dir.join(id);
        let dst_dir = paths.vault_dir.join(id);

        if !src_dir.is_dir() {
            if dst_dir.is_dir() {
                continue; // already hidden
            }
            failed.push(format!("{id}: 在 ~/.claude/jobs 中不存在"));
            continue;
        }
        if dst_dir.exists() {
            failed.push(format!("{id}: 隐身箱中已存在同名目录，已中止避免覆盖"));
            continue;
        }

        let Some(raw) = read_job_state_dir(&src_dir) else {
            failed.push(format!("{id}: 无法读取 state.json"));
            continue;
        };
        if manifest.protected_session_ids.iter().any(|protected| protected == id)
            || is_cwd_protected(raw.cwd.as_deref(), &protected_paths)
        {
            failed.push(format!("{id}: 会话或所属项目受保护，已跳过隐身"));
            continue;
        }

        let mut pids = by_job_id.get(id).cloned().unwrap_or_default();
        if let Some(ref sid) = raw.session_id {
            if let Some(extra) = by_session_id.get(sid) {
                for &pid in extra {
                    if !pids.contains(&pid) {
                        pids.push(pid);
                    }
                }
            }
        }
        let is_live = !pids.is_empty();

        // Q5 Scheme A: protect actively working live sessions unless explicitly forced
        if is_live && (skip_all_live || (raw.state == "working" && !force_working)) {
            skipped_working.push(SkippedWorkingAgent {
                id: id.to_string(),
                name: raw.name.clone(),
                cwd: raw.cwd.clone(),
            });
            continue;
        }

        if is_live {
            terminate_pids_and_wait(&pids, Duration::from_millis(2500));
        }

        if let Err(e) = rename_dir_with_retry(&src_dir, &dst_dir) {
            failed.push(format!("{id}: {e}"));
            continue;
        }

        let was_pinned = pins.iter().any(|p| p == id);
        if was_pinned {
            pins.retain(|p| p != id);
            pins_changed = true;
        }

        manifest.hidden.insert(
            id.to_string(),
            HiddenAgentRecord {
                id: id.to_string(),
                session_id: raw.session_id,
                name: raw.name,
                cwd: raw.cwd,
                detail: raw.detail,
                original_state: raw.state,
                was_pinned,
                was_live: is_live,
                hidden_at: Utc::now().to_rfc3339(),
                hidden_by_global_toggle: by_global_toggle,
            },
        );
        succeeded.push(id.to_string());
    }

    if pins_changed {
        save_pins(paths, &pins)?;
    }
    if by_global_toggle && !succeeded.is_empty() {
        manifest.stealth_active = true;
    }
    save_manifest(paths, &manifest)?;

    let message = build_hide_message(succeeded.len(), skipped_working.len(), failed.len());
    Ok(StealthActionReport {
        action: if succeeded.is_empty() {
            "noop".to_string()
        } else {
            "hide".to_string()
        },
        succeeded,
        skipped_working,
        failed,
        stealth_active: manifest.stealth_active,
        hidden_count: manifest.hidden.len(),
        message,
    })
}

pub fn hide_agent_sessions(
    ids: &[String],
    force_working: bool,
) -> Result<StealthActionReport, String> {
    let paths = StealthPaths::default_user()?;
    hide_agent_sessions_at(&paths, ids, force_working, false)
}

pub fn restore_agent_sessions_at(
    paths: &StealthPaths,
    ids: &[String],
    pin_after: Option<bool>,
) -> Result<StealthActionReport, String> {
    let _guard = STEALTH_OP_LOCK
        .lock()
        .map_err(|_| "获取隐身操作锁失败".to_string())?;

    let mut manifest = load_manifest(paths);
    reconcile_manifest_with_vault(paths, &mut manifest);
    let mut pins = load_pins_for_update(paths)?;
    let should_pin_default = pin_after.unwrap_or(manifest.pin_on_restore);

    fs::create_dir_all(&paths.jobs_dir).map_err(|e| format!("创建 jobs 目录失败: {e}"))?;

    let mut succeeded = Vec::new();
    let mut failed = Vec::new();
    let mut pins_changed = false;

    let mut dedup = HashSet::new();
    for raw_id in ids {
        let id = raw_id.trim();
        if !dedup.insert(id.to_string()) {
            continue;
        }
        if let Err(e) = validate_job_id(id) {
            failed.push(e);
            continue;
        }

        let src_dir = paths.vault_dir.join(id);
        let dst_dir = paths.jobs_dir.join(id);

        if !src_dir.is_dir() {
            if dst_dir.is_dir() {
                // Already restored on disk — clean stale manifest entry
                manifest.hidden.remove(id);
                continue;
            }
            failed.push(format!("{id}: 隐身箱中未找到目录"));
            continue;
        }
        if dst_dir.exists() {
            failed.push(format!("{id}: ~/.claude/jobs 中已存在同名目录，已中止避免覆盖"));
            continue;
        }

        if let Err(e) = rename_dir_with_retry(&src_dir, &dst_dir) {
            failed.push(format!("{id}: {e}"));
            continue;
        }

        // Restore pin policy:
        // - Always preserve original pin (`was_pinned == true`)
        // - When `pin_on_restore` is explicitly enabled, ONLY auto-pin active/live sessions
        //   (`was_live` or `working`/`blocked`). NEVER auto-pin `stopped`/`done`/`unknown`
        //   offline sessions so Claude Agent View's pinned area is never flooded with stopped cards.
        let rec = manifest.hidden.get(id);
        let was_pinned = rec.map(|r| r.was_pinned).unwrap_or(false);
        let deserves_smart_pin = rec
            .map(|r| {
                r.was_live
                    || matches!(r.original_state.as_str(), "working" | "blocked")
            })
            .unwrap_or(false);
        if (was_pinned || (should_pin_default && deserves_smart_pin))
            && !pins.iter().any(|p| p == id)
        {
            pins.push(id.to_string());
            pins_changed = true;
        }

        manifest.hidden.remove(id);
        succeeded.push(id.to_string());
    }

    if pins_changed {
        save_pins(paths, &pins)?;
    }
    if manifest.hidden.is_empty() {
        manifest.stealth_active = false;
    }
    save_manifest(paths, &manifest)?;

    let message = if succeeded.is_empty() && failed.is_empty() {
        "没有需要恢复的隐身会话".to_string()
    } else if failed.is_empty() {
        format!("已恢复 {} 条会话到 Agent View", succeeded.len())
    } else {
        format!(
            "已恢复 {} 条，失败 {} 条",
            succeeded.len(),
            failed.len()
        )
    };

    Ok(StealthActionReport {
        action: if succeeded.is_empty() {
            "noop".to_string()
        } else {
            "restore".to_string()
        },
        succeeded,
        skipped_working: Vec::new(),
        failed,
        stealth_active: manifest.stealth_active,
        hidden_count: manifest.hidden.len(),
        message,
    })
}

pub fn restore_agent_sessions(
    ids: &[String],
    pin_after: Option<bool>,
) -> Result<StealthActionReport, String> {
    let paths = StealthPaths::default_user()?;
    restore_agent_sessions_at(&paths, ids, pin_after)
}

pub fn hide_project_agent_sessions_at(
    paths: &StealthPaths,
    project_path: &str,
    force_working: bool,
) -> Result<StealthActionReport, String> {
    let target_key = path_key(project_path);
    if target_key.is_empty() {
        return Err("项目路径不能为空".to_string());
    }
    let mut match_set = HashSet::new();
    match_set.insert(target_key);

    let overview = inspect_agent_stealth_state_at(paths)?;
    let ids: Vec<String> = overview
        .visible_agents
        .iter()
        .filter(|a| is_cwd_protected(a.cwd.as_deref(), &match_set))
        .map(|a| a.id.clone())
        .collect();

    if ids.is_empty() {
        return Ok(StealthActionReport {
            action: "noop".to_string(),
            succeeded: Vec::new(),
            skipped_working: Vec::new(),
            failed: Vec::new(),
            stealth_active: overview.stealth_active,
            hidden_count: overview.hidden_count,
            message: "该项目在 Agent View 中没有可见会话".to_string(),
        });
    }

    hide_agent_sessions_at(paths, &ids, force_working, false)
}

pub fn hide_project_agent_sessions(
    project_path: &str,
    force_working: bool,
) -> Result<StealthActionReport, String> {
    let paths = StealthPaths::default_user()?;
    hide_project_agent_sessions_at(&paths, project_path, force_working)
}

pub fn restore_project_agent_sessions_at(
    paths: &StealthPaths,
    project_path: &str,
    pin_after: Option<bool>,
) -> Result<StealthActionReport, String> {
    let target_key = path_key(project_path);
    if target_key.is_empty() {
        return Err("项目路径不能为空".to_string());
    }
    let mut match_set = HashSet::new();
    match_set.insert(target_key);

    let overview = inspect_agent_stealth_state_at(paths)?;
    let ids: Vec<String> = overview
        .hidden_agents
        .iter()
        .filter(|h| is_cwd_protected(h.record.cwd.as_deref(), &match_set))
        .map(|h| h.record.id.clone())
        .collect();

    if ids.is_empty() {
        return Ok(StealthActionReport {
            action: "noop".to_string(),
            succeeded: Vec::new(),
            skipped_working: Vec::new(),
            failed: Vec::new(),
            stealth_active: overview.stealth_active,
            hidden_count: overview.hidden_count,
            message: "该项目当前没有已隐身的会话".to_string(),
        });
    }

    restore_agent_sessions_at(paths, &ids, pin_after)
}

pub fn restore_project_agent_sessions(
    project_path: &str,
    pin_after: Option<bool>,
) -> Result<StealthActionReport, String> {
    let paths = StealthPaths::default_user()?;
    restore_project_agent_sessions_at(&paths, project_path, pin_after)
}

pub fn batch_hide_project_agent_sessions_at(
    paths: &StealthPaths,
    project_paths: &[String],
    force_working: bool,
) -> Result<StealthActionReport, String> {
    let match_set: HashSet<String> = project_paths
        .iter()
        .map(|p| path_key(p))
        .filter(|k| !k.is_empty())
        .collect();
    if match_set.is_empty() {
        return Err("未选择有效的项目目录".to_string());
    }

    let overview = inspect_agent_stealth_state_at(paths)?;
    let ids: Vec<String> = overview
        .visible_agents
        .iter()
        .filter(|a| is_cwd_protected(a.cwd.as_deref(), &match_set))
        .map(|a| a.id.clone())
        .collect();

    if ids.is_empty() {
        return Ok(StealthActionReport {
            action: "noop".to_string(),
            succeeded: Vec::new(),
            skipped_working: Vec::new(),
            failed: Vec::new(),
            stealth_active: overview.stealth_active,
            hidden_count: overview.hidden_count,
            message: "所选项目在 Agent View 中没有可见会话".to_string(),
        });
    }

    hide_agent_sessions_at(paths, &ids, force_working, false)
}

pub fn batch_hide_project_agent_sessions(
    project_paths: &[String],
    force_working: bool,
) -> Result<StealthActionReport, String> {
    let paths = StealthPaths::default_user()?;
    batch_hide_project_agent_sessions_at(&paths, project_paths, force_working)
}

pub fn batch_restore_project_agent_sessions_at(
    paths: &StealthPaths,
    project_paths: &[String],
    pin_after: Option<bool>,
) -> Result<StealthActionReport, String> {
    let match_set: HashSet<String> = project_paths
        .iter()
        .map(|p| path_key(p))
        .filter(|k| !k.is_empty())
        .collect();
    if match_set.is_empty() {
        return Err("未选择有效的项目目录".to_string());
    }

    let overview = inspect_agent_stealth_state_at(paths)?;
    let ids: Vec<String> = overview
        .hidden_agents
        .iter()
        .filter(|h| is_cwd_protected(h.record.cwd.as_deref(), &match_set))
        .map(|h| h.record.id.clone())
        .collect();

    if ids.is_empty() {
        return Ok(StealthActionReport {
            action: "noop".to_string(),
            succeeded: Vec::new(),
            skipped_working: Vec::new(),
            failed: Vec::new(),
            stealth_active: overview.stealth_active,
            hidden_count: overview.hidden_count,
            message: "所选项目当前没有已隐身的会话".to_string(),
        });
    }

    restore_agent_sessions_at(paths, &ids, pin_after)
}

pub fn batch_restore_project_agent_sessions(
    project_paths: &[String],
    pin_after: Option<bool>,
) -> Result<StealthActionReport, String> {
    let paths = StealthPaths::default_user()?;
    batch_restore_project_agent_sessions_at(&paths, project_paths, pin_after)
}

fn entry_activity_unix_secs(paths: &StealthPaths, entry: &AgentSessionEntry) -> Option<i64> {
    for s in [entry.updated_at.as_deref(), entry.created_at.as_deref()].into_iter().flatten() {
        if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
            return Some(dt.timestamp());
        }
    }
    let dir = paths.jobs_dir.join(&entry.id);
    fs::metadata(&dir)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
}

/// Shared candidate selector used by both Smart Hide preview and execution.
fn select_smart_hide_candidates(
    paths: &StealthPaths,
    visible_agents: &[AgentSessionEntry],
    older_than_hours: u32,
    skip_pinned: bool,
    skip_live: bool,
    keep_per_project: u32,
) -> Vec<AgentSessionEntry> {
    let hours = older_than_hours.clamp(1, 2160) as i64;
    let cutoff_ts = Utc::now().timestamp() - hours * 3600;
    let keep_n = keep_per_project.min(10) as usize;

    let activity_ts: HashMap<&str, Option<i64>> = visible_agents
        .iter()
        .map(|a| (a.id.as_str(), entry_activity_unix_secs(paths, a)))
        .collect();

    let mut kept_by_project_quota: HashSet<String> = HashSet::new();
    if keep_n > 0 {
        let mut by_project: HashMap<String, Vec<(&AgentSessionEntry, i64)>> = HashMap::new();
        for a in visible_agents {
            let Some(cwd) = a.cwd.as_deref() else {
                continue;
            };
            let key = path_key(cwd);
            if key.is_empty() {
                continue;
            }
            let ts = activity_ts.get(a.id.as_str()).copied().flatten().unwrap_or(i64::MIN);
            by_project.entry(key).or_default().push((a, ts));
        }
        for mut group in by_project.into_values() {
            group.sort_by(|(a, ta), (b, tb)| tb.cmp(ta).then_with(|| a.id.cmp(&b.id)));
            for (entry, _) in group.into_iter().take(keep_n) {
                kept_by_project_quota.insert(entry.id.clone());
            }
        }
    }

    let mut candidates = Vec::new();
    for a in visible_agents {
        if a.is_protected {
            continue;
        }
        if skip_live && a.is_live {
            continue;
        }
        if !skip_live && a.is_live && a.state == "working" {
            continue;
        }
        if skip_pinned && a.is_pinned {
            continue;
        }
        if kept_by_project_quota.contains(&a.id) {
            continue;
        }
        if let Some(ts) = activity_ts.get(a.id.as_str()).copied().flatten() {
            if ts <= cutoff_ts {
                candidates.push(a.clone());
            }
        }
    }

    candidates
}

/// Preview stale visible sessions that would be hidden by Smart Hide under the given rules.
pub fn preview_smart_hide_stale_sessions_at(
    paths: &StealthPaths,
    older_than_hours: u32,
    skip_pinned: bool,
    skip_live: bool,
    keep_per_project: u32,
) -> Result<Vec<AgentSessionEntry>, String> {
    let overview = inspect_agent_stealth_state_at(paths)?;
    Ok(select_smart_hide_candidates(
        paths,
        &overview.visible_agents,
        older_than_hours,
        skip_pinned,
        skip_live,
        keep_per_project,
    ))
}

pub fn preview_smart_hide_stale_sessions(
    older_than_hours: u32,
    skip_pinned: bool,
    skip_live: bool,
    keep_per_project: u32,
) -> Result<Vec<AgentSessionEntry>, String> {
    let paths = StealthPaths::default_user()?;
    preview_smart_hide_stale_sessions_at(
        &paths,
        older_than_hours,
        skip_pinned,
        skip_live,
        keep_per_project,
    )
}

/// Hide stale non-protected visible sessions matching Smart Hide rules.
/// Re-checks live/protected state at execution time inside `hide_agent_sessions_with_policy`.
pub fn smart_hide_stale_sessions_at(
    paths: &StealthPaths,
    older_than_hours: u32,
    skip_pinned: bool,
    skip_live: bool,
    keep_per_project: u32,
) -> Result<StealthActionReport, String> {
    let overview = inspect_agent_stealth_state_at(paths)?;
    let candidates = select_smart_hide_candidates(
        paths,
        &overview.visible_agents,
        older_than_hours,
        skip_pinned,
        skip_live,
        keep_per_project,
    );
    let ids: Vec<String> = candidates.into_iter().map(|a| a.id).collect();

    if ids.is_empty() {
        return Ok(StealthActionReport {
            action: "noop".to_string(),
            succeeded: Vec::new(),
            skipped_working: Vec::new(),
            failed: Vec::new(),
            stealth_active: overview.stealth_active,
            hidden_count: overview.hidden_count,
            message: "没有符合超时条件的会话需要隐身".to_string(),
        });
    }

    hide_agent_sessions_with_policy(paths, &ids, false, false, skip_live)
}

pub fn smart_hide_stale_sessions(
    older_than_hours: u32,
    skip_pinned: bool,
    skip_live: bool,
    keep_per_project: u32,
) -> Result<StealthActionReport, String> {
    let paths = StealthPaths::default_user()?;
    smart_hide_stale_sessions_at(
        &paths,
        older_than_hours,
        skip_pinned,
        skip_live,
        keep_per_project,
    )
}

pub fn set_session_note_at(
    paths: &StealthPaths,
    id: &str,
    note: &str,
) -> Result<AgentStealthOverview, String> {
    validate_job_id(id)?;
    let _guard = STEALTH_OP_LOCK
        .lock()
        .map_err(|_| "获取隐身操作锁失败".to_string())?;
    let mut manifest = load_manifest(paths);
    let clean: String = note.trim().chars().take(120).collect();
    if clean.is_empty() {
        manifest.session_notes.remove(id);
    } else {
        manifest.session_notes.insert(id.to_string(), clean);
    }
    save_manifest(paths, &manifest)?;
    drop(_guard);
    inspect_agent_stealth_state_at(paths)
}

pub fn set_session_note(id: &str, note: &str) -> Result<AgentStealthOverview, String> {
    let paths = StealthPaths::default_user()?;
    set_session_note_at(&paths, id, note)
}

/// Remove old job-card folders ONLY inside `jobs-stealth/` vault whose `hidden_at` is older than
/// `older_than_days` and not protected. NEVER touches `~/.claude/projects/*.jsonl`.
pub fn prune_hidden_vault_at(
    paths: &StealthPaths,
    older_than_days: u32,
) -> Result<(usize, AgentStealthOverview), String> {
    let days = older_than_days.clamp(1, 3650) as i64;
    let cutoff_ts = Utc::now().timestamp() - days * 86400;
    let _guard = STEALTH_OP_LOCK
        .lock()
        .map_err(|_| "获取隐身操作锁失败".to_string())?;
    let mut manifest = load_manifest(paths);
    reconcile_manifest_with_vault(paths, &mut manifest);

    let protected_sessions: HashSet<String> = manifest
        .protected_session_ids
        .iter()
        .cloned()
        .collect();
    let protected_path_keys: HashSet<String> = manifest
        .protected_project_paths
        .iter()
        .map(|p| path_key(p))
        .collect();

    let mut to_remove = Vec::new();
    for (id, rec) in &manifest.hidden {
        if validate_job_id(id).is_err() {
            continue;
        }
        let is_prot = protected_sessions.contains(id)
            || is_cwd_protected(rec.cwd.as_deref(), &protected_path_keys);
        if is_prot {
            continue;
        }
        let hidden_ts = chrono::DateTime::parse_from_rfc3339(&rec.hidden_at)
            .ok()
            .map(|dt| dt.timestamp());
        if hidden_ts.is_some_and(|ts| ts <= cutoff_ts) {
            to_remove.push(id.clone());
        }
    }

    let mut pruned = 0usize;
    for id in to_remove {
        let folder = paths.vault_dir.join(&id);
        if folder.is_dir()
            && fs::remove_dir_all(&folder).is_err() {
                continue;
            }
        manifest.hidden.remove(&id);
        manifest.session_notes.remove(&id);
        pruned += 1;
    }

    if manifest.hidden.is_empty() {
        manifest.stealth_active = false;
    }
    if pruned > 0 {
        save_manifest(paths, &manifest)?;
    }
    drop(_guard);
    let overview = inspect_agent_stealth_state_at(paths)?;
    Ok((pruned, overview))
}

pub fn prune_hidden_vault(older_than_days: u32) -> Result<(usize, AgentStealthOverview), String> {
    let paths = StealthPaths::default_user()?;
    prune_hidden_vault_at(&paths, older_than_days)
}

pub fn batch_add_protected_projects_at(
    paths: &StealthPaths,
    project_paths: &[String],
) -> Result<(usize, AgentStealthOverview), String> {
    let _guard = STEALTH_OP_LOCK
        .lock()
        .map_err(|_| "获取隐身操作锁失败".to_string())?;
    let mut manifest = load_manifest(paths);
    let mut existing_keys: HashSet<String> = manifest
        .protected_project_paths
        .iter()
        .map(|p| path_key(p))
        .collect();
    let mut added = 0usize;
    for raw in project_paths {
        let norm = normalize_display_path(raw);
        let key = path_key(&norm);
        if !norm.is_empty() && existing_keys.insert(key) {
            manifest.protected_project_paths.push(norm);
            added += 1;
        }
    }
    if added > 0 {
        save_manifest(paths, &manifest)?;
    }
    drop(_guard);
    let ov = inspect_agent_stealth_state_at(paths)?;
    Ok((added, ov))
}

pub fn batch_add_protected_projects(
    project_paths: &[String],
) -> Result<(usize, AgentStealthOverview), String> {
    let paths = StealthPaths::default_user()?;
    batch_add_protected_projects_at(&paths, project_paths)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredAgentDir {
    pub path: String,
    pub folder_name: String,
    pub visible_count: usize,
    pub live_count: usize,
    pub active_in_view_count: usize,
    pub hidden_count: usize,
    pub is_user_home: bool,
    /// Set when this directory lives underneath a project already managed by
    /// the app (e.g. an umbrella folder imported earlier). The UI groups these
    /// separately instead of silently dropping them.
    #[serde(default)]
    pub managed_parent: Option<String>,
}

fn find_managed_ancestor(
    cwd: &str,
    managed_map: &HashMap<String, String>,
) -> Option<String> {
    let key = path_key(cwd);
    let mut best: Option<(&String, &String)> = None;
    for (pk, original) in managed_map {
        if pk.is_empty() || *pk == key {
            continue;
        }
        let prefix = if pk.ends_with('\\') {
            pk.clone()
        } else {
            format!("{pk}\\")
        };
        if key.starts_with(&prefix)
            && best.is_none_or(|(best_key, _)| pk.len() > best_key.len())
        {
            best = Some((pk, original));
        }
    }
    best.map(|(_, original)| original.clone())
}

pub fn list_unmanaged_agent_view_dirs(managed_paths: &[String]) -> Result<Vec<DiscoveredAgentDir>, String> {
    let paths = StealthPaths::default_user()?;
    list_unmanaged_agent_view_dirs_at(&paths, managed_paths)
}

pub fn list_unmanaged_agent_view_dirs_at(
    paths: &StealthPaths,
    managed_paths: &[String],
) -> Result<Vec<DiscoveredAgentDir>, String> {
    let overview = inspect_agent_stealth_state_at(paths)?;
    let managed_map: HashMap<String, String> = managed_paths
        .iter()
        .map(|p| (path_key(p), p.clone()))
        .collect();
    let managed_keys: HashSet<String> = managed_map.keys().cloned().collect();
    let home_key = dirs::home_dir()
        .map(|h| path_key(&h.to_string_lossy()))
        .unwrap_or_default();

    struct Acc {
        path: String,
        visible: usize,
        live: usize,
        active_in_view: usize,
        hidden: usize,
        managed_parent: Option<String>,
    }
    let mut map: HashMap<String, Acc> = HashMap::new();

    for a in &overview.visible_agents {
        let Some(ref cwd) = a.cwd else { continue };
        let key = path_key(cwd);
        if key.is_empty() || managed_keys.contains(&key) {
            continue;
        }
        // Sub-directories of managed projects are still listed, but tagged with
        // their managing ancestor so the UI can tuck them into a muted group.
        let managed_parent = find_managed_ancestor(cwd, &managed_map);
        if !Path::new(cwd).is_dir() {
            continue;
        }
        let acc = map.entry(key).or_insert_with(|| Acc {
            path: cwd.clone(),
            visible: 0,
            live: 0,
            active_in_view: 0,
            hidden: 0,
            managed_parent,
        });
        acc.visible += 1;
        if a.is_live {
            acc.live += 1;
        }
        if a.is_live || a.is_pinned || a.state != "done" {
            acc.active_in_view += 1;
        }
    }

    for h in &overview.hidden_agents {
        let Some(ref cwd) = h.record.cwd else {
            continue;
        };
        let key = path_key(cwd);
        if key.is_empty() || managed_keys.contains(&key) {
            continue;
        }
        let managed_parent = find_managed_ancestor(cwd, &managed_map);
        if !Path::new(cwd).is_dir() {
            continue;
        }
        let acc = map.entry(key).or_insert_with(|| Acc {
            path: cwd.clone(),
            visible: 0,
            live: 0,
            active_in_view: 0,
            hidden: 0,
            managed_parent,
        });
        acc.hidden += 1;
    }

    let mut out: Vec<DiscoveredAgentDir> = map
        .into_iter()
        .map(|(k, acc)| {
            let folder_name = Path::new(&acc.path)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(&acc.path)
                .to_string();
            DiscoveredAgentDir {
                is_user_home: !home_key.is_empty() && k == home_key,
                path: acc.path,
                folder_name,
                visible_count: acc.visible,
                live_count: acc.live,
                active_in_view_count: acc.active_in_view,
                hidden_count: acc.hidden,
                managed_parent: acc.managed_parent,
            }
        })
        .collect();

    out.sort_by(|a, b| {
        a.is_user_home
            .cmp(&b.is_user_home)
            .then_with(|| a.managed_parent.is_some().cmp(&b.managed_parent.is_some()))
            .then_with(|| b.live_count.cmp(&a.live_count))
            .then_with(|| b.active_in_view_count.cmp(&a.active_in_view_count))
            .then_with(|| b.hidden_count.cmp(&a.hidden_count))
            .then_with(|| b.visible_count.cmp(&a.visible_count))
            .then_with(|| a.folder_name.cmp(&b.folder_name))
    });

    Ok(out)
}

/// Global boss-key toggle (Alt+Shift+H / Tray / UI button).
/// Restore sessions previously hidden by this toggle, including legacy protected
/// sessions. Otherwise hide only unprotected, offline sessions; never stop live processes.
pub fn toggle_global_stealth_at(paths: &StealthPaths) -> Result<StealthActionReport, String> {
    let overview = inspect_agent_stealth_state_at(paths)?;

    let global_hidden_ids: Vec<String> = overview
        .hidden_agents
        .iter()
        .filter(|h| h.record.hidden_by_global_toggle)
        .map(|h| h.record.id.clone())
        .collect();

    if !global_hidden_ids.is_empty() {
        let mut report = restore_agent_sessions_at(paths, &global_hidden_ids, None)?;
        // Ensure stealth_active is cleared after explicit global restore
        let _guard = STEALTH_OP_LOCK
            .lock()
            .map_err(|_| "获取隐身操作锁失败".to_string())?;
        let mut m = load_manifest(paths);
        if m.stealth_active {
            m.stealth_active = false;
            save_manifest(paths, &m)?;
        }
        report.stealth_active = false;
        return Ok(report);
    }

    let eligible_ids: Vec<String> = overview
        .visible_agents
        .iter()
        .filter(|entry| !entry.is_protected && !entry.is_live)
        .map(|entry| entry.id.clone())
        .collect();
    if eligible_ids.is_empty() {
        return Ok(StealthActionReport {
            action: "noop".to_string(),
            succeeded: Vec::new(),
            skipped_working: Vec::new(),
            failed: Vec::new(),
            stealth_active: overview.stealth_active,
            hidden_count: overview.hidden_count,
            message: "没有可隐身的离线会话；受保护和在线会话均已跳过".to_string(),
        });
    }

    hide_agent_sessions_with_policy(paths, &eligible_ids, false, true, true)
}

pub fn toggle_global_stealth() -> Result<StealthActionReport, String> {
    let paths = StealthPaths::default_user()?;
    toggle_global_stealth_at(&paths)
}

fn build_hide_message(succeeded: usize, skipped_working: usize, failed: usize) -> String {
    let mut parts = Vec::new();
    if succeeded > 0 {
        parts.push(format!("已隐身 {succeeded} 条会话"));
    }
    if skipped_working > 0 {
        parts.push(format!("保护跳过 {skipped_working} 条正在运行的会话"));
    }
    if failed > 0 {
        parts.push(format!("失败 {failed} 条"));
    }
    if parts.is_empty() {
        "没有可隐身的会话".to_string()
    } else {
        parts.join("，")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn make_temp_claude_env() -> (PathBuf, StealthPaths) {
        let root = std::env::temp_dir().join(format!("ai-pm-stealth-test-{}", Uuid::new_v4()));
        let paths = StealthPaths::from_claude_dir(&root);
        fs::create_dir_all(&paths.jobs_dir).unwrap();
        fs::create_dir_all(&paths.sessions_dir).unwrap();
        fs::create_dir_all(paths.roster_file.parent().unwrap()).unwrap();
        (root, paths)
    }

    fn write_job(paths: &StealthPaths, id: &str, name: &str, cwd: &str, state: &str) {
        let dir = paths.jobs_dir.join(id);
        fs::create_dir_all(&dir).unwrap();
        let body = json!({
            "state": state,
            "tempo": if state == "working" { "active" } else { "idle" },
            "name": name,
            "cwd": cwd,
            "sessionId": format!("{id}-0000-0000-0000-000000000000"),
            "resumeSessionId": format!("{id}-0000-0000-0000-000000000000"),
            "updatedAt": "2026-11-27T12:00:00Z",
            "createdAt": "2026-11-27T10:00:00Z",
            "detail": "test detail"
        });
        fs::write(dir.join("state.json"), serde_json::to_string_pretty(&body).unwrap()).unwrap();
        fs::write(dir.join("timeline.jsonl"), "{\"t\":1}\n").unwrap();
    }

    #[test]
    fn discovery_lists_managed_children_without_reimporting_exact_paths() {
        let (root, paths) = make_temp_claude_env();
        let parent = root.join("AI测试区");
        let intermediate = parent.join("软件逆向");
        let child = intermediate.join("小审同学");
        let sibling = root.join("AI测试区-other");
        let missing = parent.join("已删除");
        fs::create_dir_all(&child).unwrap();
        fs::create_dir_all(&sibling).unwrap();

        let parent_path = parent.to_string_lossy().into_owned();
        let intermediate_path = intermediate.to_string_lossy().into_owned();
        let child_path = child.to_string_lossy().into_owned();
        let sibling_path = sibling.to_string_lossy().into_owned();
        write_job(&paths, "10000001", "已管理", &parent_path, "done");
        write_job(&paths, "10000002", "子项目", &child_path, "blocked");
        write_job(&paths, "10000003", "子项目历史", &child_path, "done");
        write_job(&paths, "10000004", "同前缀目录", &sibling_path, "done");
        write_job(
            &paths,
            "10000005",
            "已删除目录",
            &missing.to_string_lossy(),
            "done",
        );
        let hidden =
            hide_agent_sessions_at(&paths, &["10000003".to_string()], false, false).unwrap();
        assert_eq!(hidden.succeeded, vec!["10000003"]);

        let found = list_unmanaged_agent_view_dirs_at(
            &paths,
            &[parent_path.clone(), intermediate_path.clone()],
        )
        .unwrap();
        assert_eq!(found.len(), 2);
        assert!(found.iter().all(|d| d.path != parent_path));
        let nested = found.iter().find(|d| d.path == child_path).unwrap();
        assert_eq!(
            nested.managed_parent.as_deref(),
            Some(intermediate_path.as_str())
        );
        assert_eq!(
            (nested.visible_count, nested.active_in_view_count, nested.hidden_count),
            (1, 1, 1)
        );
        let unrelated = found.iter().find(|d| d.path == sibling_path).unwrap();
        assert!(unrelated.managed_parent.is_none());

        let found_with_child_managed = list_unmanaged_agent_view_dirs_at(
            &paths,
            &[parent_path, intermediate_path, child_path.clone()],
        )
        .unwrap();
        assert!(found_with_child_managed.iter().all(|d| d.path != child_path));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn hide_and_restore_preserves_files_and_pins() {
        let (root, paths) = make_temp_claude_env();
        write_job(&paths, "a1b2c3d4", "测试任务", r"E:\code\secret-app", "blocked");
        save_pins(&paths, &["a1b2c3d4".to_string(), "other123".to_string()]).unwrap();

        let hide_rep = hide_agent_sessions_at(&paths, &["a1b2c3d4".to_string()], false, false).unwrap();
        assert_eq!(hide_rep.action, "hide");
        assert_eq!(hide_rep.succeeded, vec!["a1b2c3d4"]);
        assert!(!paths.jobs_dir.join("a1b2c3d4").exists());
        assert!(paths.vault_dir.join("a1b2c3d4").join("state.json").is_file());
        assert_eq!(load_pins(&paths), vec!["other123"]);

        let overview = inspect_agent_stealth_state_at(&paths).unwrap();
        assert_eq!(overview.hidden_count, 1);
        assert!(overview.hidden_agents[0].record.was_pinned);
        assert!(overview.visible_agents.is_empty());

        // Restore with pin_after = Some(false): still restores pin because was_pinned was true
        let res_rep = restore_agent_sessions_at(&paths, &["a1b2c3d4".to_string()], Some(false)).unwrap();
        assert_eq!(res_rep.action, "restore");
        assert_eq!(res_rep.succeeded, vec!["a1b2c3d4"]);
        assert!(paths.jobs_dir.join("a1b2c3d4").join("timeline.jsonl").is_file());
        assert!(!paths.vault_dir.join("a1b2c3d4").exists());
        assert!(load_pins(&paths).contains(&"a1b2c3d4".to_string()));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn session_pins_use_job_ids_preserve_existing_and_reject_corruption() {
        let (root, paths) = make_temp_claude_env();
        write_job(&paths, "abcd0001", "会话一", r"E:\code\A", "done");
        write_job(&paths, "abcd0002", "会话二", r"E:\code\A", "done");
        save_pins(&paths, &["existing".to_string()]).unwrap();
        assert_eq!(set_agent_session_pins_at(&paths, &["abcd0001".into(), "abcd0002".into()], true).unwrap(), 2);
        assert_eq!(load_pins(&paths), vec!["existing", "abcd0001", "abcd0002"]);
        assert!(paths.jobs_dir.join("pins.json.ai-pm.bak").is_file());
        assert_eq!(set_agent_session_pins_at(&paths, &["abcd0001".into()], false).unwrap(), 1);
        assert_eq!(load_pins(&paths), vec!["existing", "abcd0002"]);
        fs::write(&paths.pins_file, "{broken").unwrap();
        assert!(set_agent_session_pins_at(&paths, &["abcd0001".into()], true).is_err());
        assert_eq!(fs::read_to_string(&paths.pins_file).unwrap(), "{broken");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn protection_uses_job_id_for_visible_and_hidden_sessions() {
        let (root, paths) = make_temp_claude_env();
        write_job(&paths, "abcd0011", "可见", r"E:\code\A", "done");
        write_job(&paths, "abcd0012", "隐藏", r"E:\code\A", "done");
        hide_agent_sessions_at(&paths, &["abcd0012".into()], false, false).unwrap();
        let ov = set_agent_session_protection_at(&paths, &["abcd0011".into(), "abcd0012".into()], true).unwrap();
        assert!(ov.visible_agents.iter().any(|entry| entry.id == "abcd0011" && entry.is_protected_session));
        assert!(ov.hidden_agents.iter().any(|entry| entry.record.id == "abcd0012" && entry.is_protected));
        let report = hide_agent_sessions_at(&paths, &["abcd0011".into()], true, false).unwrap();
        assert!(report.succeeded.is_empty());
        assert_eq!(report.failed.len(), 1);
        assert!(paths.jobs_dir.join("abcd0011").is_dir());
        set_agent_session_protection_at(&paths, &["abcd0011".into()], false).unwrap();
        assert_eq!(hide_agent_sessions_at(&paths, &["abcd0011".into()], false, false).unwrap().succeeded, vec!["abcd0011"]);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_path_traversal_ids() {
        assert!(validate_job_id("../evil").is_err());
        assert!(validate_job_id("a\\b").is_err());
        assert!(validate_job_id(".draft-123").is_err());
        assert!(validate_job_id("").is_err());
        assert!(validate_job_id("b9b59717").is_ok());
    }

    #[test]
    fn global_toggle_matches_session_and_project_paths_and_roundtrips() {
        let (root, paths) = make_temp_claude_env();
        write_job(&paths, "1111aaaa", "私密项目会话", r"E:\code\PrivateRepo", "done");
        write_job(&paths, "2222bbbb", "单选保护会话", r"E:\code\PublicRepo", "stopped");
        write_job(&paths, "3333cccc", "普通公开会话", r"E:\code\PublicRepo", "done");

        update_stealth_config_at(
            &paths,
            UpdateStealthConfigInput {
                pin_on_restore: Some(true),
                auto_hide_enabled: None,
                auto_hide_hours: None,
                auto_hide_skip_pinned: None,
                auto_hide_skip_live: None,
                auto_hide_keep_per_project: None,
                protected_session_ids: Some(vec!["2222bbbb".to_string()]),
                protected_project_paths: Some(vec![r"e:/code/privaterepo/".to_string()]),
            },
        )
        .unwrap();

        // The global toggle hides unprotected offline sessions, never protected ones.
        let r1 = toggle_global_stealth_at(&paths).unwrap();
        assert_eq!(r1.action, "hide");
        assert_eq!(r1.succeeded, vec!["3333cccc"]);
        assert!(r1.stealth_active);
        assert!(!paths.jobs_dir.join("3333cccc").exists());
        assert!(paths.jobs_dir.join("1111aaaa").exists());
        assert!(paths.jobs_dir.join("2222bbbb").exists());

        let r2 = toggle_global_stealth_at(&paths).unwrap();
        assert_eq!(r2.action, "restore");
        assert_eq!(r2.succeeded, vec!["3333cccc"]);
        assert!(!r2.stealth_active);
        assert!(paths.jobs_dir.join("3333cccc").is_dir());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn project_level_hide_and_smart_pin_restore() {
        let (root, paths) = make_temp_claude_env();
        write_job(&paths, "aa110001", "项目历史旧会话", r"E:\code\Alpha", "done");
        write_job(&paths, "aa110002", "项目原置顶会话", r"E:\code\Alpha", "done");
        write_job(&paths, "aa110003", "项目子目录阻塞会话", r"E:\code\Alpha\sub", "blocked");
        write_job(&paths, "aa110004", "项目已停止离线会话", r"E:\code\Alpha", "stopped");
        write_job(&paths, "bb220001", "其他项目会话", r"E:\code\Beta", "done");
        save_pins(&paths, &["aa110002".to_string()]).unwrap();

        let hide_rep = hide_project_agent_sessions_at(&paths, r"e:/code/alpha/", false).unwrap();
        assert_eq!(hide_rep.action, "hide");
        assert_eq!(hide_rep.succeeded.len(), 4);
        assert!(paths.jobs_dir.join("bb220001").is_dir());
        assert!(!paths.jobs_dir.join("aa110001").exists());
        assert!(!paths.jobs_dir.join("aa110002").exists());
        assert!(!paths.jobs_dir.join("aa110003").exists());
        assert!(!paths.jobs_dir.join("aa110004").exists());

        // Even with pin_after = Some(true), stopped & done sessions are NEVER auto-pinned!
        let res_rep =
            restore_project_agent_sessions_at(&paths, r"E:\code\Alpha", Some(true)).unwrap();
        assert_eq!(res_rep.action, "restore");
        assert_eq!(res_rep.succeeded.len(), 4);
        let pins = load_pins(&paths);
        assert!(!pins.contains(&"aa110001".to_string()));
        assert!(!pins.contains(&"aa110004".to_string()));
        assert!(pins.contains(&"aa110002".to_string()));
        assert!(pins.contains(&"aa110003".to_string()));

        // Cleanup command removes pinned stopped/done sessions while keeping blocked/active pins
        save_pins(
            &paths,
            &[
                "aa110002".to_string(),
                "aa110003".to_string(),
                "aa110004".to_string(),
            ],
        )
        .unwrap();
        let removed = unpin_stopped_agent_sessions_at(&paths).unwrap();
        assert_eq!(removed, 2);
        let after_pins = load_pins(&paths);
        assert_eq!(after_pins, vec!["aa110003".to_string()]);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn batch_multi_project_hide_restore_and_protect() {
        let (root, paths) = make_temp_claude_env();
        write_job(&paths, "a1000001", "P1会话", r"E:\code\P1", "done");
        write_job(&paths, "b2000002", "P2会话", r"E:\code\P2", "blocked");
        write_job(&paths, "c3000003", "P3会话", r"E:\code\P3", "done");

        let (added, ov1) = batch_add_protected_projects_at(
            &paths,
            &[r"E:\code\P1".to_string(), r"e:/code/p1/".to_string(), r"E:\code\P2".to_string()],
        )
        .unwrap();
        assert_eq!(added, 2);
        assert_eq!(ov1.protected_project_paths.len(), 2);

        let hide_rep = batch_hide_project_agent_sessions_at(
            &paths,
            &[r"E:\code\P1".to_string(), r"E:\code\P2".to_string()],
            false,
        )
        .unwrap();
        assert!(hide_rep.succeeded.is_empty());
        assert_eq!(hide_rep.failed.len(), 2);
        assert!(paths.jobs_dir.join("a1000001").is_dir());
        assert!(paths.jobs_dir.join("b2000002").is_dir());
        assert!(paths.jobs_dir.join("c3000003").is_dir());

        let res_rep = batch_restore_project_agent_sessions_at(
            &paths,
            &[r"E:\code\P1".to_string(), r"E:\code\P2".to_string()],
            None,
        )
        .unwrap();
        assert!(res_rep.succeeded.is_empty());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn protects_live_working_session_unless_forced() {
        let (root, paths) = make_temp_claude_env();
        write_job(&paths, "9999eeee", "正在干活", r"E:\code\ActiveRepo", "working");

        // Use current test process PID as a guaranteed-alive PID in roster.json
        // (and because force_working=false, it will be skipped and NEVER killed)
        let roster = json!({
            "workers": {
                "9999eeee": {
                    "pid": std::process::id(),
                    "sessionId": "9999eeee-0000-0000-0000-000000000000"
                }
            }
        });
        fs::write(&paths.roster_file, serde_json::to_string(&roster).unwrap()).unwrap();

        let rep = hide_agent_sessions_at(&paths, &["9999eeee".to_string()], false, false).unwrap();
        assert_eq!(rep.action, "noop");
        assert!(rep.succeeded.is_empty());
        assert_eq!(rep.skipped_working.len(), 1);
        assert_eq!(rep.skipped_working[0].id, "9999eeee");
        assert!(paths.jobs_dir.join("9999eeee").is_dir());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reconciles_orphan_vault_folder_and_prevents_overwrite_on_restore() {
        let (root, paths) = make_temp_claude_env();
        // Manually place an orphan job folder directly in vault
        let orphan_dir = paths.vault_dir.join("deadbeef");
        fs::create_dir_all(&orphan_dir).unwrap();
        fs::write(
            orphan_dir.join("state.json"),
            r#"{"state":"stopped","name":"孤儿会话","cwd":"E:\\code\\X"}"#,
        )
        .unwrap();

        let ov = inspect_agent_stealth_state_at(&paths).unwrap();
        assert_eq!(ov.hidden_count, 1);
        assert_eq!(ov.hidden_agents[0].record.id, "deadbeef");

        // Create a conflicting destination folder -> restore must refuse without clobbering
        write_job(&paths, "deadbeef", "冲突目录", r"E:\code\X", "done");
        let rep = restore_agent_sessions_at(&paths, &["deadbeef".to_string()], None).unwrap();
        assert!(rep.succeeded.is_empty());
        assert_eq!(rep.failed.len(), 1);
        assert!(paths.vault_dir.join("deadbeef").is_dir());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn smart_hide_notes_and_prune_vault() {
        let (root, paths) = make_temp_claude_env();
        let old_ts = (Utc::now() - chrono::Duration::hours(96)).to_rfc3339();
        let fresh_ts = Utc::now().to_rfc3339();

        let write_ts_job = |id: &str, name: &str, ts: &str| {
            let dir = paths.jobs_dir.join(id);
            fs::create_dir_all(&dir).unwrap();
            let state = json!({
                "id": id,
                "name": name,
                "cwd": r"E:\code\Demo",
                "state": "done",
                "updatedAt": ts,
                "createdAt": ts,
            });
            fs::write(dir.join("state.json"), state.to_string()).unwrap();
        };

        write_ts_job("old11111", "旧会话A", &old_ts);
        write_ts_job("old22222", "旧置顶B", &old_ts);
        write_ts_job("old33333", "旧保护C", &old_ts);
        write_ts_job("new44444", "新会话D", &fresh_ts);
        save_pins(&paths, &["old22222".to_string()]).unwrap();

        update_stealth_config_at(
            &paths,
            UpdateStealthConfigInput {
                pin_on_restore: None,
                auto_hide_enabled: Some(true),
                auto_hide_hours: Some(72),
                auto_hide_skip_pinned: Some(true),
                auto_hide_skip_live: Some(true),
                auto_hide_keep_per_project: Some(1),
                protected_session_ids: Some(vec!["old33333".to_string()]),
                protected_project_paths: None,
            },
        )
        .unwrap();

        let ov_note = set_session_note_at(&paths, "old11111", "核心排查备注").unwrap();
        assert_eq!(
            ov_note
                .visible_agents
                .iter()
                .find(|a| a.id == "old11111")
                .and_then(|a| a.note.as_deref()),
            Some("核心排查备注")
        );

        let preview = preview_smart_hide_stale_sessions_at(&paths, 72, true, true, 1).unwrap();
        assert_eq!(preview.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(), vec!["old11111"]);

        let rep = smart_hide_stale_sessions_at(&paths, 72, true, true, 1).unwrap();
        assert_eq!(rep.succeeded, vec!["old11111"]);
        assert!(paths.vault_dir.join("old11111").is_dir());
        assert!(paths.jobs_dir.join("old22222").is_dir()); // pinned skipped
        assert!(paths.jobs_dir.join("old33333").is_dir()); // protected skipped
        assert!(paths.jobs_dir.join("new44444").is_dir()); // fresh skipped

        // Backdate hidden_at to 40 days ago and verify vault pruning removes only old unprotected entry
        let mut manifest = load_manifest(&paths);
        if let Some(rec) = manifest.hidden.get_mut("old11111") {
            rec.hidden_at = (Utc::now() - chrono::Duration::days(40)).to_rfc3339();
        }
        save_manifest(&paths, &manifest).unwrap();

        let (pruned, ov_after) = prune_hidden_vault_at(&paths, 30).unwrap();
        assert_eq!(pruned, 1);
        assert_eq!(ov_after.hidden_count, 0);
        assert!(!paths.vault_dir.join("old11111").exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn smart_hide_respects_skip_live_keep_per_project_and_preview_parity() {
        let (root, paths) = make_temp_claude_env();
        let ts_10d = (Utc::now() - chrono::Duration::days(10)).to_rfc3339();
        let ts_5d = (Utc::now() - chrono::Duration::days(5)).to_rfc3339();
        let ts_4d = (Utc::now() - chrono::Duration::days(4)).to_rfc3339();

        let write_ts_job = |id: &str, name: &str, cwd: &str, state: &str, ts: &str| {
            let dir = paths.jobs_dir.join(id);
            fs::create_dir_all(&dir).unwrap();
            let payload = json!({
                "id": id,
                "name": name,
                "cwd": cwd,
                "state": state,
                "updatedAt": ts,
                "createdAt": ts,
            });
            fs::write(dir.join("state.json"), payload.to_string()).unwrap();
        };

        // Project Alpha: 3 stale offline sessions -> keep_per_project=1 keeps newest (a_new), hides a_mid + a_old
        write_ts_job("a1000001", "Alpha 最旧", r"E:\code\Alpha", "done", &ts_10d);
        write_ts_job("a1000002", "Alpha 次旧", r"E:\code\Alpha", "done", &ts_5d);
        write_ts_job("a1000003", "Alpha 较新", r"E:\code\Alpha", "done", &ts_4d);

        // Project Beta: 1 stale live-idle (state="done" but live PID in roster) + 1 stale offline
        write_ts_job("b2000001", "Beta 在线空闲", r"E:\code\Beta", "done", &ts_10d);
        write_ts_job("b2000002", "Beta 离线旧", r"E:\code\Beta", "done", &ts_5d);

        let roster = json!({
            "workers": {
                "b2000001": {
                    "pid": std::process::id(),
                    "sessionId": "b2000001-0000-0000-0000-000000000000"
                }
            }
        });
        fs::write(&paths.roster_file, serde_json::to_string(&roster).unwrap()).unwrap();

        // With keep_per_project = 1 and skip_live = true:
        // Alpha keeps a1000003; candidates are a1000002, a1000001.
        // Beta keeps b2000002 (newest in Beta), and skips b2000001 because skip_live = true!
        let p_keep1 = preview_smart_hide_stale_sessions_at(&paths, 72, true, true, 1).unwrap();
        let mut ids_keep1: Vec<String> = p_keep1.iter().map(|a| a.id.clone()).collect();
        ids_keep1.sort();
        assert_eq!(ids_keep1, vec!["a1000001", "a1000002"]);

        // With keep_per_project = 2 and skip_live = true:
        // Alpha keeps a1000003 + a1000002; only a1000001 is candidate.
        let p_keep2 = preview_smart_hide_stale_sessions_at(&paths, 72, true, true, 2).unwrap();
        assert_eq!(p_keep2.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(), vec!["a1000001"]);

        // With keep_per_project = 0 and skip_live = true:
        // All 3 Alpha + Beta offline b2000002 are candidates; live b2000001 is still skipped!
        let p_keep0 = preview_smart_hide_stale_sessions_at(&paths, 72, true, true, 0).unwrap();
        let mut ids_keep0: Vec<String> = p_keep0.iter().map(|a| a.id.clone()).collect();
        ids_keep0.sort();
        assert_eq!(ids_keep0, vec!["a1000001", "a1000002", "a1000003", "b2000002"]);

        // Execute with keep_per_project = 1, skip_live = true -> exact parity with preview
        let rep = smart_hide_stale_sessions_at(&paths, 72, true, true, 1).unwrap();
        let mut hidden_ids = rep.succeeded.clone();
        hidden_ids.sort();
        assert_eq!(hidden_ids, ids_keep1);
        assert!(paths.jobs_dir.join("a1000003").is_dir());
        assert!(paths.jobs_dir.join("b2000001").is_dir());
        assert!(paths.jobs_dir.join("b2000002").is_dir());

        let _ = fs::remove_dir_all(&root);
    }
}
