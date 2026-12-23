use crate::antigravity;
use crate::models::{
    normalize_display_path, path_key, AppSettings, ProjectRecord, SessionSummaryExtract,
    T3CliStatus, T3ThreadItem, T3ThreadLaunchReport,
};
use chrono::{DateTime, Utc};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tauri::Emitter;
use tungstenite::client::IntoClientRequest;
use tungstenite::http::HeaderValue;
use tungstenite::Message;
use uuid::Uuid;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static BATCH_CANCEL_FLAG: AtomicBool = AtomicBool::new(false);
static CACHED_TOKEN: OnceLock<Mutex<Option<CachedBearerToken>>> = OnceLock::new();

#[derive(Debug, Clone)]
struct CachedBearerToken {
    home_key: String,
    token: String,
    issued_at: Instant,
}

fn token_cache() -> &'static Mutex<Option<CachedBearerToken>> {
    CACHED_TOKEN.get_or_init(|| Mutex::new(None))
}

pub fn request_cancel_t3_batch() {
    BATCH_CANCEL_FLAG.store(true, Ordering::SeqCst);
}

fn reset_cancel_flag() {
    BATCH_CANCEL_FLAG.store(false, Ordering::SeqCst);
}

fn is_cancelled() -> bool {
    BATCH_CANCEL_FLAG.load(Ordering::SeqCst)
}

// ============================================================================
// Public DTOs (camelCase IPC contract)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3EnvironmentStatus {
    pub t3_home: String,
    pub state_db_path: String,
    pub state_db_exists: bool,
    pub state_db_bytes: u64,
    pub worktrees_dir: String,
    pub cli_path: Option<String>,
    pub desktop_exe_path: Option<String>,
    pub server_online: bool,
    pub server_origin: Option<String>,
    pub server_pid: Option<u32>,
    pub server_version: Option<String>,
    pub server_started_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3ModelOption {
    pub provider: String,
    pub model: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3ProjectEntry {
    pub project_id: String,
    pub title: String,
    pub workspace_root: String,
    pub path_exists: bool,
    pub default_provider: Option<String>,
    pub default_model: Option<String>,
    pub default_thread_env_mode: Option<String>,
    pub scripts_count: usize,
    pub tracked_folders_count: usize,
    pub auto_pull: bool,
    pub is_pinned: bool,
    pub pinned_at: Option<String>,
    pub is_archived: bool,
    pub archived_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub thread_count: usize,
    pub active_thread_count: usize,
    pub archived_thread_count: usize,
    pub running_thread_count: usize,
    pub linked_ai_pm_project_id: Option<String>,
    pub linked_ai_pm_project_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3UnregisteredProject {
    pub ai_pm_project_id: String,
    pub name: String,
    pub path: String,
    pub stage: String,
    pub path_exists: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3ThreadEntry {
    pub thread_id: String,
    pub project_id: String,
    pub project_title: String,
    pub workspace_root: String,
    pub title: String,
    pub provider: String,
    pub model: Option<String>,
    pub runtime_mode: String,
    pub interaction_mode: String,
    pub latest_run_status: String,
    pub is_running: bool,
    #[serde(default)]
    pub active_subagent_count: usize,
    #[serde(default)]
    pub active_subagent_title: Option<String>,
    #[serde(default)]
    pub waiting_task_count: usize,
    #[serde(default)]
    pub waiting_task_title: Option<String>,
    pub is_pinned: bool,
    pub pinned_at: Option<String>,
    pub is_archived: bool,
    pub archived_at: Option<String>,
    pub is_settled: bool,
    pub settled_at: Option<String>,
    pub is_snoozed: bool,
    pub snoozed_until: Option<String>,
    pub is_subagent: bool,
    pub branch: Option<String>,
    pub worktree_path: Option<String>,
    pub item_count: i64,
    pub idle_days: i64,
    pub created_at: String,
    pub updated_at: String,
    pub linked_pr_url: Option<String>,
    /// Active provider thread ID in `orchestration_v2_projection_provider_threads` (used to track compaction resets).
    #[serde(default)]
    pub active_provider_thread_id: Option<String>,
    /// Current prompt context size in tokens (from `contextUsage.usedTokens` or Claude JSONL tail fallback).
    #[serde(default)]
    pub context_used_tokens: Option<u64>,
    /// Context window capacity in tokens (from `contextUsage.maxTokens` or fallback).
    #[serde(default)]
    pub context_max_tokens: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3Overview {
    pub env: T3EnvironmentStatus,
    pub projects: Vec<T3ProjectEntry>,
    pub threads: Vec<T3ThreadEntry>,
    pub unregistered_projects: Vec<T3UnregisteredProject>,
    pub available_models: Vec<T3ModelOption>,
    pub total_projects: usize,
    pub total_threads: usize,
    pub active_threads: usize,
    pub archived_threads: usize,
    pub settled_threads: usize,
    pub running_threads: usize,
    pub soft_deleted_threads: usize,
    pub fetched_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3BatchProgressEvent {
    pub op_id: String,
    pub kind: String,
    pub total: usize,
    pub completed: usize,
    pub succeeded: usize,
    pub skipped: usize,
    pub failed: usize,
    pub current_label: String,
    pub done: bool,
    pub cancelled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3BatchItemOutcome {
    pub id: String,
    pub label: String,
    /// `"ok"` | `"skipped"` | `"failed"`
    pub status: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3BatchActionReport {
    pub op_id: String,
    pub action: String,
    pub dry_run: bool,
    pub total: usize,
    pub succeeded: usize,
    pub skipped: usize,
    pub failed: usize,
    pub cancelled: bool,
    pub items: Vec<T3BatchItemOutcome>,
    pub summary: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3ThreadBatchRequest {
    pub home_override: Option<String>,
    pub thread_ids: Vec<String>,
    /// `"archive"` | `"unarchive"` | `"settle"` | `"unsettle"` | `"pin"` | `"unpin"`
    /// | `"rename_prefix"` | `"rename_suffix"` | `"rename_replace"` | `"delete"`
    /// | `"interrupt"` | `"send_message"`
    pub action: String,
    #[serde(default = "default_true")]
    pub skip_running: bool,
    #[serde(default = "default_true")]
    pub skip_pinned: bool,
    #[serde(default)]
    pub dry_run: bool,
    pub text_arg: Option<String>,
    pub replace_with: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3BatchStartThreadsRequest {
    pub home_override: Option<String>,
    pub project_ids: Vec<String>,
    pub message: String,
    pub title: Option<String>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub worktree_base: Option<String>,
    pub branch_prefix: Option<String>,
    #[serde(default)]
    pub dry_run: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3ProjectBatchRequest {
    pub home_override: Option<String>,
    pub project_ids: Vec<String>,
    /// `"archive"` | `"unarchive"` | `"pin"` | `"unpin"` | `"remove"` | `"update_defaults"`
    pub action: String,
    #[serde(default)]
    pub force_remove: bool,
    pub default_provider: Option<String>,
    pub default_model: Option<String>,
    pub default_thread_env_mode: Option<String>,
    #[serde(default)]
    pub dry_run: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3ImportProjectItem {
    pub path: String,
    pub title: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3ImportProjectsRequest {
    pub home_override: Option<String>,
    pub items: Vec<T3ImportProjectItem>,
    #[serde(default)]
    pub dry_run: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3WorktreeEntry {
    pub path: String,
    pub name: String,
    pub parent_repo_path: Option<String>,
    pub branch: Option<String>,
    /// `"active"` | `"archived_only"` | `"orphan"`
    pub status: String,
    pub linked_thread_id: Option<String>,
    pub linked_thread_title: Option<String>,
    pub dirty_count: u32,
    pub unpushed_count: u32,
    pub disk_bytes: u64,
    pub modified_at: Option<String>,
    pub locked_by_safety: bool,
    pub safety_reason: Option<String>,
    pub inside_t3_worktrees: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3WorktreeScanReport {
    pub worktrees_dir: String,
    pub entries: Vec<T3WorktreeEntry>,
    pub total_bytes: u64,
    pub orphan_count: usize,
    pub orphan_bytes: u64,
    pub dirty_or_unpushed_count: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3WorktreeCleanRequest {
    pub home_override: Option<String>,
    pub paths: Vec<String>,
    #[serde(default = "default_true")]
    pub use_recycle_bin: bool,
    #[serde(default)]
    pub force_dirty: bool,
    #[serde(default)]
    pub dry_run: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSessionItem {
    pub uid: String,
    /// `"claude"` | `"codex"` | `"antigravity"`
    pub source: String,
    pub session_id: String,
    pub title: String,
    pub preview: String,
    pub cwd: Option<String>,
    pub file_path: Option<String>,
    pub turn_count: usize,
    pub updated_at: Option<String>,
    pub updated_ts: Option<i64>,
    pub already_in_t3: bool,
    pub matched_t3_project_id: Option<String>,
    pub matched_t3_project_title: Option<String>,
    pub native_resume_candidate: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3MigrationPlanItem {
    pub uid: String,
    pub source: String,
    pub session_id: String,
    pub title: String,
    pub cwd: Option<String>,
    pub target_project_id: Option<String>,
    pub target_project_title: String,
    pub will_create_project: bool,
    pub already_in_t3: bool,
    /// `"native_resume_or_handoff"` | `"structured_handoff"`
    pub strategy: String,
    pub strategy_reason: String,
    pub handoff_markdown: String,
    pub char_count: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3MigrationPlanRequest {
    pub home_override: Option<String>,
    pub session_uids: Vec<String>,
    #[serde(default = "default_max_turns")]
    pub max_turns: usize,
    #[serde(default)]
    pub prefer_handoff_only: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3MigrationExecuteItem {
    pub uid: String,
    pub source: String,
    pub session_id: String,
    pub title: String,
    pub cwd: Option<String>,
    pub target_project_id: Option<String>,
    pub strategy: String,
    pub handoff_markdown: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3MigrationExecuteRequest {
    pub home_override: Option<String>,
    pub items: Vec<T3MigrationExecuteItem>,
    #[serde(default = "default_true")]
    pub auto_create_missing_projects: bool,
    #[serde(default = "default_true")]
    pub skip_already_in_t3: bool,
    pub provider: Option<String>,
    pub model: Option<String>,
    #[serde(default)]
    pub dry_run: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3ThreadMessagePreview {
    pub message_id: String,
    pub role: String,
    pub text: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3ThreadPreview {
    pub thread_id: String,
    pub title: String,
    pub project_title: String,
    pub workspace_root: String,
    pub total_messages: usize,
    pub messages: Vec<T3ThreadMessagePreview>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3NativeImportCandidate {
    pub path: String,
    pub title: String,
    pub project_id: Option<String>,
    pub sources: Vec<String>,
    pub thread_count: usize,
    pub last_active_at: Option<String>,
    pub already_imported: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3NativeImportTarget {
    pub path: String,
    pub title: Option<String>,
    pub project_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3NativeImportRequest {
    pub home_override: Option<String>,
    pub targets: Vec<T3NativeImportTarget>,
    #[serde(default = "default_true")]
    pub auto_create_missing_projects: bool,
    #[serde(default)]
    pub dry_run: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3MessageSearchHit {
    pub thread_id: String,
    pub project_id: String,
    pub project_title: String,
    pub workspace_root: String,
    pub thread_title: String,
    pub message_id: String,
    pub role: String,
    pub snippet: String,
    pub matched_at: String,
    pub match_count: usize,
    pub is_archived: bool,
    pub is_settled: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3ExportMarkdownRequest {
    pub home_override: Option<String>,
    pub thread_ids: Vec<String>,
    pub destination_path: String,
    #[serde(default)]
    pub merge_into_single_file: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3ExportMarkdownReport {
    pub exported_count: usize,
    pub written_files: Vec<String>,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3FloatingBallSession {
    pub thread_id: String,
    pub project_id: String,
    pub project_title: String,
    pub workspace_root: String,
    pub title: String,
    pub provider: String,
    /// `"blocked"` | `"working"` | `"waiting"` | `"rate_limited"` | `"failed"` | `"interrupted"` | `"completed"`
    pub state: String,
    pub is_live: bool,
    #[serde(default)]
    pub active_subagent_count: usize,
    #[serde(default)]
    pub active_subagent_title: Option<String>,
    #[serde(default)]
    pub failed_subagent_title: Option<String>,
    #[serde(default)]
    pub waiting_task_count: usize,
    #[serde(default)]
    pub waiting_task_title: Option<String>,
    pub is_unread: bool,
    /// ISO timestamp when the user explicitly marked this thread unread in T3 Code
    /// (`orchestration_events` `thread.marked-unread`), if still active and newer than
    /// local read/dismiss watermarks.
    #[serde(default)]
    pub marked_unread_at: Option<String>,
    /// True when an unresolved `rate_limited` or `failed` run is kept persistently visible
    /// in the floating ball even after being marked read, until retried/settled/archived/dismissed.
    #[serde(default)]
    pub is_sticky_issue: bool,
    /// Heuristic signal (zero-token, local SQLite read): true when an unread `completed`
    /// thread's final assistant message appears to ask the user a question or request input.
    #[serde(default)]
    pub needs_reply: bool,
    pub updated_at: String,
    #[serde(default)]
    pub started_at: Option<String>,
    #[serde(default)]
    pub latest_run_id: Option<String>,
    #[serde(default)]
    pub failure_class: Option<String>,
    #[serde(default)]
    pub failure_message: Option<String>,
    #[serde(default)]
    pub reset_at: Option<String>,
    pub hosted_native_ids: Vec<String>,
    #[serde(default)]
    pub active_provider_thread_id: Option<String>,
    #[serde(default)]
    pub context_used_tokens: Option<u64>,
    #[serde(default)]
    pub context_max_tokens: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3FloatingBallSnapshot {
    pub server_online: bool,
    pub live_count: usize,
    pub working_count: usize,
    #[serde(default)]
    pub waiting_count: usize,
    pub blocked_count: usize,
    pub unread_count: usize,
    pub sessions: Vec<T3FloatingBallSession>,
    pub hosted_native_ids: Vec<String>,
}

fn default_true() -> bool {
    true
}

fn default_max_turns() -> usize {
    8
}

// ============================================================================
// Path, Runtime & Launcher Discovery
// ============================================================================

pub fn resolve_t3_home(override_path: Option<&str>) -> PathBuf {
    if let Some(raw) = override_path {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(env_home) = std::env::var("T3CODE_HOME") {
        let trimmed = env_home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".t3")
}

fn resolve_t3_cli(t3_home: &Path) -> Option<PathBuf> {
    #[cfg(windows)]
    let candidates = [
        t3_home.join("bin").join("t3.cmd"),
        t3_home.join("bin").join("t3.exe"),
    ];
    #[cfg(not(windows))]
    let candidates = [t3_home.join("bin").join("t3")];

    for c in candidates {
        if c.is_file() {
            return Some(c);
        }
    }

    if let Some(path_os) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_os) {
            #[cfg(windows)]
            let names = ["t3.cmd", "t3.exe"];
            #[cfg(not(windows))]
            let names = ["t3"];
            for name in names {
                let p = dir.join(name);
                if p.is_file() {
                    return Some(p);
                }
            }
        }
    }
    None
}

fn resolve_t3_desktop_exe(t3_home: &Path, cli_path: Option<&Path>) -> Option<PathBuf> {
    // 1. Parse t3.cmd wrapper if present (most accurate on Windows)
    if let Some(cli) = cli_path {
        if let Ok(content) = fs::read_to_string(cli) {
            for line in content.lines() {
                if let Some(start) = line.find('"') {
                    let rest = &line[start + 1..];
                    if let Some(end) = rest.find('"') {
                        let candidate = &rest[..end];
                        if candidate.to_lowercase().ends_with(".exe")
                            && candidate.to_lowercase().contains("t3")
                        {
                            let p = PathBuf::from(candidate);
                            if p.is_file() {
                                return Some(p);
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. Fallback: %LOCALAPPDATA%\Programs\t3code\*.exe
    #[cfg(windows)]
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let dir = PathBuf::from(local_app_data).join("Programs").join("t3code");
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_file() {
                    if let Some(name) = p.file_name().and_then(|s| s.to_str()) {
                        let lower = name.to_lowercase();
                        if lower.starts_with("t3 code") && lower.ends_with(".exe") {
                            return Some(p);
                        }
                    }
                }
            }
        }
    }

    let _ = t3_home;
    None
}

#[derive(Debug, Clone)]
struct RuntimeMetadata {
    host: String,
    port: u16,
    origin: String,
    pid: Option<u32>,
    server_version: Option<String>,
    started_at: Option<String>,
}

fn read_runtime_metadata(t3_home: &Path) -> Option<RuntimeMetadata> {
    let path = t3_home.join("userdata").join("server-runtime.json");
    let raw = fs::read_to_string(path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let host = val
        .get("host")
        .and_then(|v| v.as_str())
        .unwrap_or("127.0.0.1")
        .to_string();
    let port = val.get("port").and_then(|v| v.as_u64())? as u16;
    let origin = val
        .get("origin")
        .and_then(|v| v.as_str())
        .map(|s| s.trim_end_matches('/').to_string())
        .unwrap_or_else(|| format!("http://{host}:{port}"));
    let pid = val.get("pid").and_then(|v| v.as_u64()).map(|n| n as u32);
    let server_version = val
        .get("serverVersion")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let started_at = val
        .get("startedAt")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    Some(RuntimeMetadata {
        host,
        port,
        origin,
        pid,
        server_version,
        started_at,
    })
}

fn check_tcp_alive(host: &str, port: u16) -> bool {
    let addr_str = format!("{host}:{port}");
    if let Ok(sock) = addr_str.parse::<SocketAddr>() {
        return TcpStream::connect_timeout(&sock, Duration::from_millis(500)).is_ok();
    }
    // Fallback for hostnames like localhost
    use std::net::ToSocketAddrs;
    if let Ok(addrs) = addr_str.to_socket_addrs() {
        for sock in addrs {
            if TcpStream::connect_timeout(&sock, Duration::from_millis(500)).is_ok() {
                return true;
            }
        }
    }
    false
}

pub fn get_t3_environment_status(home_override: Option<&str>) -> T3EnvironmentStatus {
    let t3_home = resolve_t3_home(home_override);
    let state_db_path = t3_home.join("userdata").join("statev2.sqlite");
    let state_db_exists = state_db_path.is_file();
    let state_db_bytes = fs::metadata(&state_db_path).map(|m| m.len()).unwrap_or(0);
    let worktrees_dir = t3_home.join("worktrees");
    let cli_path = resolve_t3_cli(&t3_home);
    let desktop_exe_path = resolve_t3_desktop_exe(&t3_home, cli_path.as_deref());

    let runtime = read_runtime_metadata(&t3_home);
    let (server_online, server_origin, server_pid, server_version, server_started_at) =
        if let Some(rt) = runtime {
            let alive = check_tcp_alive(&rt.host, rt.port);
            (
                alive,
                Some(rt.origin),
                rt.pid,
                rt.server_version,
                rt.started_at,
            )
        } else {
            (false, None, None, None, None)
        };

    T3EnvironmentStatus {
        t3_home: normalize_display_path(&t3_home.to_string_lossy()),
        state_db_path: normalize_display_path(&state_db_path.to_string_lossy()),
        state_db_exists,
        state_db_bytes,
        worktrees_dir: normalize_display_path(&worktrees_dir.to_string_lossy()),
        cli_path: cli_path.map(|p| normalize_display_path(&p.to_string_lossy())),
        desktop_exe_path: desktop_exe_path.map(|p| normalize_display_path(&p.to_string_lossy())),
        server_online,
        server_origin,
        server_pid,
        server_version,
        server_started_at,
    }
}

pub fn launch_t3_app(
    home_override: Option<&str>,
    project_path: Option<&str>,
) -> Result<String, String> {
    let env = get_t3_environment_status(home_override);
    if env.server_online {
        if let (Some(cli), Some(proj)) = (env.cli_path.as_deref(), project_path) {
            let output = run_t3_cli_raw(
                Path::new(cli),
                Path::new(&env.t3_home),
                &["app", proj],
                None,
            )?;
            if output.status.success() {
                return Ok(format!("已在 T3 Code 中打开项目：{proj}"));
            }
        }
    }

    if let Some(exe) = env.desktop_exe_path {
        let mut cmd = Command::new(&exe);
        if let Some(proj) = project_path {
            cmd.arg(proj);
        }
        cmd.spawn()
            .map_err(|e| format!("启动 T3 Code 桌面端失败 ({exe}): {e}"))?;
        return Ok("已拉起 T3 Code 桌面端，请等待几秒后点击刷新".to_string());
    }

    if let Some(cli) = env.cli_path {
        let mut cmd = build_t3_cli_command(Path::new(&cli), Path::new(&env.t3_home));
        cmd.arg("--base-dir").arg(&env.t3_home);
        if let Some(proj) = project_path {
            cmd.arg("app").arg(proj);
        }
        cmd.spawn()
            .map_err(|e| format!("通过 t3 CLI 拉起失败: {e}"))?;
        return Ok("已通过 t3 CLI 拉起 T3 Code".to_string());
    }

    Err("未在本机找到 T3 Code 桌面端或 t3 CLI，请检查 T3CODE_HOME 设置或先安装 T3 Code".to_string())
}

// ============================================================================
// Official `t3` CLI Runner & Scoped Bearer Token + Effect-RPC Client
// ============================================================================

/// Extract `(electron_exe, bin_mjs, t3_home_opt)` from `t3.cmd` so Windows launches
/// directly via Win32 Unicode argv without `cmd.exe` codepage mangling of Chinese paths.
pub fn parse_t3_cmd_launcher(raw: &str) -> Option<(PathBuf, PathBuf, Option<String>)> {
    let mut t3_home: Option<String> = None;
    for line in raw.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("if not defined T3CODE_HOME set \"T3CODE_HOME=") {
            if let Some(val) = rest.strip_suffix('"') {
                t3_home = Some(val.to_string());
            }
        }
        if trimmed.starts_with('"') && trimmed.contains("bin.mjs") {
            let mut quoted: Vec<&str> = Vec::new();
            let mut in_q = false;
            let mut start = 0usize;
            for (idx, ch) in trimmed.char_indices() {
                if ch == '"' {
                    if in_q {
                        quoted.push(&trimmed[start..idx]);
                        in_q = false;
                    } else {
                        in_q = true;
                        start = idx + 1;
                    }
                }
            }
            if quoted.len() >= 2 {
                return Some((PathBuf::from(quoted[0]), PathBuf::from(quoted[1]), t3_home));
            }
        }
    }
    None
}

fn build_t3_cli_command(cli_path: &Path, t3_home: &Path) -> Command {
    #[cfg(windows)]
    {
        let cli_str = cli_path.to_string_lossy();
        if cli_str.to_lowercase().ends_with(".cmd") {
            if let Ok(raw) = fs::read_to_string(cli_path) {
                if let Some((exe, entry, _)) = parse_t3_cmd_launcher(&raw) {
                    if exe.is_file() {
                        let mut cmd = Command::new(exe);
                        cmd.arg(entry);
                        cmd.env("ELECTRON_RUN_AS_NODE", "1");
                        cmd.env("T3CODE_DESKTOP_CLI_LAUNCHER", "1");
                        cmd.env("T3CODE_CLI_PATH", cli_path);
                        cmd.env("T3CODE_HOME", t3_home);
                        cmd.creation_flags(CREATE_NO_WINDOW);
                        return cmd;
                    }
                }
            }
            let mut cmd = Command::new("cmd");
            cmd.args(["/C", &cli_str]);
            cmd.env("T3CODE_HOME", t3_home);
            cmd.creation_flags(CREATE_NO_WINDOW);
            return cmd;
        }
        let mut cmd = Command::new(cli_path);
        cmd.env("T3CODE_HOME", t3_home);
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    }

    #[cfg(not(windows))]
    {
        let mut cmd = Command::new(cli_path);
        cmd.env("T3CODE_HOME", t3_home);
        cmd
    }
}

fn run_t3_cli_raw(
    cli_path: &Path,
    t3_home: &Path,
    args: &[&str],
    stdin_text: Option<&str>,
) -> Result<std::process::Output, String> {
    let mut cmd = build_t3_cli_command(cli_path, t3_home);
    cmd.args(args);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    if stdin_text.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("执行 t3 CLI 失败 ({}): {e}", cli_path.display()))?;

    if let Some(input) = stdin_text {
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(input.as_bytes())
                .map_err(|e| format!("向 T3 Code CLI 写入提示词失败: {e}"))?;
        }
    }

    child
        .wait_with_output()
        .map_err(|e| format!("等待 t3 CLI 执行失败: {e}"))
}

fn run_t3_cli_args(
    home_override: Option<&str>,
    args: &[String],
    stdin_text: Option<&str>,
) -> Result<(bool, String, String), String> {
    let t3_home = resolve_t3_home(home_override);
    let cli_path = require_t3_cli(&t3_home)?;
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let output = run_t3_cli_raw(&cli_path, &t3_home, &arg_refs, stdin_text)?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    Ok((output.status.success(), stdout, stderr))
}

fn find_t3_project_id_in_sqlite(t3_home: &Path, project_path: &str) -> Option<String> {
    let target_key = path_key(project_path);
    let conn = open_state_db_readonly(t3_home).ok()?;
    let mut stmt = conn
        .prepare("SELECT project_id, workspace_root FROM projection_projects WHERE deleted_at IS NULL")
        .ok()?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .ok()?;
    for row in rows.flatten() {
        if path_key(&row.1) == target_key {
            return Some(row.0);
        }
    }
    None
}

pub(crate) fn query_project_threads(conn: &Connection, project_id: &str) -> Option<Vec<T3ThreadItem>> {
    let (running, waiting, children) = t3_project_thread_activity(conn);
    let active: Vec<&String> = running.iter().chain(waiting.iter()).collect();
    let mut stmt = conn
        .prepare(
            "SELECT t.thread_id, t.title, t.default_provider, t.provider_instance_id,
                    t.updated_at, t.archived_at, t.payload_json,
                    COALESCE(c.item_count, 0)
             FROM orchestration_v2_projection_threads t
             LEFT JOIN orchestration_v2_projection_thread_item_counts c ON c.thread_id = t.thread_id
             WHERE t.project_id = ?1 AND t.deleted_at IS NULL
               AND t.thread_id NOT IN (SELECT value FROM json_each(?2))
             ORDER BY (t.archived_at IS NOT NULL) ASC,
                      t.thread_id IN (SELECT value FROM json_each(?3)) DESC,
                      t.updated_at DESC
             LIMIT 60",
        )
        .ok()?;
    let rows = stmt
        .query_map(
            rusqlite::params![
                project_id,
                serde_json::json!(children).to_string(),
                serde_json::json!(active).to_string()
            ],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, i64>(7)?,
                ))
            },
        )
        .ok()?;

    let mut out = Vec::new();
    for (
        thread_id,
        title,
        default_provider,
        provider_instance_id,
        updated_at,
        archived_at_col,
        payload_json,
        item_count,
    ) in rows.flatten()
    {
        let payload: Value = serde_json::from_str(&payload_json).unwrap_or(Value::Null);
        let status = if running.contains(&thread_id) {
            "running".to_owned()
        } else if waiting.contains(&thread_id) {
            "waiting".to_owned()
        } else {
            payload
                .get("status")
                .or_else(|| payload.get("state"))
                .and_then(Value::as_str)
                .unwrap_or("idle")
                .to_string()
        };
        let model = payload
            .get("modelSelection")
            .and_then(|m| m.get("model"))
            .or_else(|| payload.get("model"))
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let pinned = payload.get("pinnedAt").map(|v| !v.is_null()).unwrap_or(false)
            || payload.get("pinned").and_then(Value::as_bool).unwrap_or(false);
        let settled_at = payload
            .get("settledAt")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let unsettled_at = payload
            .get("unsettledAt")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let settled = match (settled_at, unsettled_at) {
            (Some(s), Some(u)) => s > u,
            (Some(_), None) => true,
            _ => payload.get("settled").and_then(Value::as_bool).unwrap_or(false),
        };
        let archived = archived_at_col.as_deref().is_some_and(|s| !s.is_empty())
            || payload
                .get("archivedAt")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty());
        out.push(T3ThreadItem {
            thread_id,
            title,
            status,
            provider: provider_instance_id.or(Some(default_provider)),
            model,
            link: None,
            updated_at: Some(updated_at),
            archived,
            settled,
            pinned,
            item_count: item_count.max(0) as u32,
        });
    }
    Some(out)
}

pub fn get_t3_cli_status(home_override: Option<&str>) -> T3CliStatus {
    static T3_CLI_CACHE: OnceLock<Mutex<Option<(String, u128, T3CliStatus)>>> = OnceLock::new();

    let t3_home = resolve_t3_home(home_override);
    let Some(bin_path) = resolve_t3_cli(&t3_home) else {
        return T3CliStatus {
            available: false,
            binary_path: None,
            version: None,
        };
    };
    let bin = bin_path.to_string_lossy().to_string();
    let mtime_ns = fs::metadata(&bin_path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);

    let cache = T3_CLI_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some((cached_bin, cached_mtime, status)) = guard.as_ref() {
            if cached_bin == &bin && *cached_mtime == mtime_ns {
                return status.clone();
            }
        }
    }

    let version = run_t3_cli_raw(&bin_path, &t3_home, &["--version"], None)
        .ok()
        .filter(|out| out.status.success())
        .map(|out| {
            String::from_utf8_lossy(&out.stdout)
                .lines()
                .next()
                .unwrap_or("")
                .trim()
                .to_string()
        })
        .filter(|s| !s.is_empty());

    let status = T3CliStatus {
        available: true,
        binary_path: Some(bin.clone()),
        version,
    };
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((bin, mtime_ns, status.clone()));
    }
    status
}

/// Idempotently register a workspace root in T3 Code (`t3 project add <path> [--title ...]`).
/// Fast-paths via read-only `statev2.sqlite` lookup (<1ms) to skip spawning Electron when already registered.
pub fn ensure_t3_project_registered(
    home_override: Option<&str>,
    project_path: &str,
    title: Option<&str>,
) -> Result<String, String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let t3_home = resolve_t3_home(home_override);
    if find_t3_project_id_in_sqlite(&t3_home, project_path).is_some() {
        return Ok("项目已在 T3 Code 中注册".to_string());
    }
    let mut args = vec!["project".to_string(), "add".to_string()];
    if let Some(t) = title.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--title".to_string());
        args.push(t.to_string());
    }
    args.push(project_path.to_string());

    let (ok, stdout, stderr) = run_t3_cli_args(home_override, &args, None)?;
    if ok {
        return Ok(if !stdout.is_empty() {
            stdout
        } else {
            "已注册到 T3 Code".to_string()
        });
    }
    let combined = format!("{stdout}\n{stderr}").to_lowercase();
    if combined.contains("already")
        || combined.contains("exists")
        || combined.contains("registered")
    {
        return Ok("项目已在 T3 Code 中注册".to_string());
    }
    Err(if !stderr.is_empty() {
        stderr
    } else if !stdout.is_empty() {
        stdout
    } else {
        "注册项目到 T3 Code 失败".to_string()
    })
}

/// Open and focus a project inside the running T3 Code desktop app (`t3 app <path>`).
pub fn open_t3_app_project(
    home_override: Option<&str>,
    project_path: &str,
    title: Option<&str>,
) -> Result<(), String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let _ = ensure_t3_project_registered(home_override, project_path, title);

    let t3_home = resolve_t3_home(home_override);
    let cli_path = require_t3_cli(&t3_home)?;
    let mut cmd = build_t3_cli_command(&cli_path, &t3_home);
    cmd.args(["app", project_path])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd.spawn()
        .map_err(|e| format!("唤起 T3 Code 打开项目失败: {e}"))?;
    Ok(())
}

pub fn parse_t3_thread_list_json(raw: &str) -> Result<Vec<T3ThreadItem>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let val: Value =
        serde_json::from_str(trimmed).map_err(|e| format!("解析 T3 线程列表 JSON 失败: {e}"))?;
    let arr = val
        .as_array()
        .or_else(|| val.get("threads").and_then(Value::as_array))
        .ok_or_else(|| "T3 线程列表返回格式不是数组".to_string())?;

    let mut out = Vec::new();
    for item in arr {
        let Some(thread_id) = item
            .get("threadId")
            .or_else(|| item.get("id"))
            .and_then(Value::as_str)
            .map(ToString::to_string)
        else {
            continue;
        };
        let title = item
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("未命名线程")
            .to_string();
        let status = item
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("idle")
            .to_string();
        let provider = item
            .get("providerInstanceId")
            .or_else(|| item.get("provider"))
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let model = item
            .get("model")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let link = item
            .get("link")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let updated_at = item
            .get("updatedAt")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let archived = item
            .get("archived")
            .and_then(Value::as_bool)
            .unwrap_or_else(|| {
                item.get("archivedAt")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
            });
        let settled = item
            .get("settled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let pinned = item
            .get("pinned")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let item_count = item
            .get("itemCount")
            .and_then(Value::as_u64)
            .unwrap_or(0) as u32;

        out.push(T3ThreadItem {
            thread_id,
            title,
            status,
            provider,
            model,
            link,
            updated_at,
            archived,
            settled,
            pinned,
            item_count,
        });
    }
    Ok(out)
}

pub fn list_t3_project_threads(
    home_override: Option<&str>,
    project_path: &str,
) -> Result<Vec<T3ThreadItem>, String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let t3_home = resolve_t3_home(home_override);
    if let Ok(conn) = open_state_db_readonly(&t3_home) {
        let target_key = path_key(project_path);
        let mut pid: Option<String> = None;
        if let Ok(mut stmt) = conn.prepare(
            "SELECT project_id, workspace_root FROM projection_projects WHERE deleted_at IS NULL",
        ) {
            if let Ok(rows) =
                stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            {
                for row in rows.flatten() {
                    if path_key(&row.1) == target_key {
                        pid = Some(row.0);
                        break;
                    }
                }
            }
        }
        match pid {
            None => return Ok(Vec::new()),
            Some(project_id) => {
                if let Some(threads) = query_project_threads(&conn, &project_id) {
                    return Ok(threads);
                }
            }
        }
    }
    let args = vec![
        "thread".to_string(),
        "list".to_string(),
        "--project".to_string(),
        project_path.to_string(),
        "--json".to_string(),
    ];
    let (ok, stdout, stderr) = run_t3_cli_args(home_override, &args, None)?;
    if !ok {
        let combined = format!("{stdout}\n{stderr}").to_lowercase();
        if combined.contains("not found") || combined.contains("no project") {
            return Ok(Vec::new());
        }
        return Err(if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            "查询 T3 Code 项目线程失败（请确认 T3 Code 正在运行）".to_string()
        });
    }
    parse_t3_thread_list_json(&stdout)
}

pub fn build_t3_thread_start_args(
    project_path: &str,
    title: Option<&str>,
    worktree_base: Option<&str>,
    settings: &AppSettings,
) -> Vec<String> {
    let mut args = vec!["thread".to_string(), "start".to_string()];
    if let Some(t) = title.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--title".to_string());
        args.push(t.to_string());
    } else {
        args.push("--generate-title".to_string());
    }
    let provider = settings.t3_default_provider.trim();
    let model = settings.t3_default_model.trim();
    if !provider.is_empty() && !model.is_empty() {
        args.push("--provider".to_string());
        args.push(provider.to_string());
        args.push("--model".to_string());
        args.push(model.to_string());
    } else if !model.is_empty() {
        args.push("--model".to_string());
        args.push(model.to_string());
    }
    if let Some(base) = worktree_base.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--worktree".to_string());
        args.push(base.to_string());
    }
    args.push("--json".to_string());
    args.push(project_path.to_string());
    args.push("-".to_string());
    args
}

pub fn parse_t3_thread_start_json(raw: &str, fallback_title: Option<&str>) -> T3ThreadLaunchReport {
    let trimmed = raw.trim();
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        let thread_id = val
            .get("threadId")
            .or_else(|| val.get("id"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let title = val
            .get("title")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .or_else(|| fallback_title.map(ToString::to_string))
            .unwrap_or_else(|| "T3 新线程".to_string());
        let link = val
            .get("link")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let status = val
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("starting")
            .to_string();
        return T3ThreadLaunchReport {
            thread_id,
            title,
            link,
            status,
            message: "已在 T3 Code 启动新线程".to_string(),
        };
    }
    T3ThreadLaunchReport {
        thread_id: trimmed.lines().next().unwrap_or("").trim().to_string(),
        title: fallback_title.unwrap_or("T3 新线程").to_string(),
        link: None,
        status: "starting".to_string(),
        message: if trimmed.is_empty() {
            "已在 T3 Code 启动新线程".to_string()
        } else {
            trimmed.to_string()
        },
    }
}

/// Start a new T3 Code thread in `project_path` with prompt passed losslessly via stdin.
pub fn start_t3_thread(
    home_override: Option<&str>,
    project_path: &str,
    prompt: &str,
    title: Option<&str>,
    worktree_base: Option<&str>,
    settings: &AppSettings,
) -> Result<T3ThreadLaunchReport, String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let clean_prompt = prompt.trim();
    if clean_prompt.is_empty() {
        return Err("任务提示词不能为空".to_string());
    }
    let _ = ensure_t3_project_registered(home_override, project_path, None);

    let args = build_t3_thread_start_args(project_path, title, worktree_base, settings);
    let (ok, stdout, stderr) = run_t3_cli_args(home_override, &args, Some(clean_prompt))?;
    if !ok {
        return Err(if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            "启动 T3 Code 线程失败（请确认 T3 Code 桌面端正在运行）".to_string()
        });
    }
    Ok(parse_t3_thread_start_json(&stdout, title))
}

fn require_t3_cli(t3_home: &Path) -> Result<PathBuf, String> {
    resolve_t3_cli(t3_home).ok_or_else(|| {
        format!(
            "未检测到 t3 CLI（已查找 {}\\bin\\t3.cmd 及 PATH），请确认 T3 Code 已安装",
            t3_home.display()
        )
    })
}

fn issue_scoped_bearer_token(t3_home: &Path, force_refresh: bool) -> Result<String, String> {
    let home_key = path_key(&t3_home.to_string_lossy());
    if !force_refresh {
        if let Ok(guard) = token_cache().lock() {
            if let Some(cached) = guard.as_ref() {
                if cached.home_key == home_key && cached.issued_at.elapsed() < Duration::from_secs(45 * 60) {
                    return Ok(cached.token.clone());
                }
            }
        }
    }

    let token = request_t3_token(t3_home, "orchestration:operate", "2h")?;
    if let Ok(mut guard) = token_cache().lock() {
        *guard = Some(CachedBearerToken {
            home_key,
            token: token.clone(),
            issued_at: Instant::now(),
        });
    }
    Ok(token)
}

fn request_t3_token(t3_home: &Path, scope: &str, ttl: &str) -> Result<String, String> {
    let cli = require_t3_cli(t3_home)?;
    let home_str = t3_home.to_string_lossy().to_string();
    let out = run_t3_cli_raw(
        &cli,
        t3_home,
        &[
            "auth",
            "session",
            "issue",
            "--base-dir",
            &home_str,
            "--scope",
            "orchestration:read",
            "--scope",
            scope,
            "--ttl",
            ttl,
            "--label",
            "AI Project Manager",
            "--token-only",
        ],
        None,
    )?;

    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        return Err(format!(
            "申请 T3 Code 本地授权令牌失败（请确认 T3 Code 已启动）: {}",
            if !stderr.is_empty() { stderr } else { stdout }
        ));
    }

    let token = String::from_utf8_lossy(&out.stdout)
        .lines()
        .rev()
        .map(|l| l.trim())
        .find(|l| !l.is_empty())
        .unwrap_or("")
        .to_string();

    if token.is_empty() {
        return Err("t3 auth session issue 未返回有效令牌".to_string());
    }

    Ok(token)
}

/// Only remove the retired binary, never an unrelated server with the same name.
/// T3 owns its settings. Use a short-lived, uncached token and a one-key RPC patch.
pub fn remove_legacy_mcp(home: &Path) -> Result<bool, String> {
    let Some(path) = crate::mcp_health::t3_legacy_path(home)? else { return Ok(false) };
    let rt = read_runtime_metadata(home).ok_or("请启动 T3 Code 后重试")?;
    let url = url::Url::parse(&rt.origin).map_err(|_| "T3 本地地址无效")?;
    if !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")) {
        return Err("仅支持清理本机 T3 Code".into());
    }
    let token = request_t3_token(home, "settings:write", "5m")
        .map_err(|_| "无法申请 T3 配置权限，请检查 T3 Code 版本和运行状态")?;
    let mut rpc = T3RpcSession::connect_with_token(&rt, &token)
        .map_err(|_| "无法连接 T3 Code，请确认服务在线")?;
    let settings = rpc.call_raw("server.getSettings", json!({})).map_err(|_| "读取 T3 配置失败")?;
    if !crate::mcp_health::is_legacy(&settings["mcpServers"]["ai-project-manager"]) {
        return Err("T3 在线配置与本地不一致，已取消清理".into());
    }
    fs::copy(&path, path.with_file_name("settings.json.ai-pm.bak"))
        .map_err(|_| "无法备份 T3 配置，已取消清理")?;
    let updated = rpc.call_raw("server.updateSettings", json!({
        "patch": { "mcpServers": { "ai-project-manager": null } }
    })).map_err(|_| "T3 未确认移除旧版 MCP，请重新检查")?;
    if updated["mcpServers"].get("ai-project-manager").is_some()
        || crate::mcp_health::t3_legacy_path(home)?.is_some() {
        return Err("T3 旧版 MCP 仍存在，请重新检查".into());
    }
    Ok(true)
}

struct T3RpcSession {
    socket: tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<TcpStream>>,
    next_id: u64,
}

impl T3RpcSession {
    fn connect(t3_home: &Path) -> Result<Self, String> {
        let rt = read_runtime_metadata(t3_home)
            .ok_or_else(|| "T3 Code 当前未运行（未找到 server-runtime.json），请先点击「一键拉起 T3 Code」".to_string())?;
        if !check_tcp_alive(&rt.host, rt.port) {
            return Err(format!(
                "T3 Code 服务当前离线（{} 无响应），请先点击「一键拉起 T3 Code」",
                rt.origin
            ));
        }

        // Try cached token first, retry once with fresh token on auth failure
        for attempt in 0..2 {
            let token = issue_scoped_bearer_token(t3_home, attempt == 1)?;
            match Self::connect_with_token(&rt, &token) {
                Ok(session) => return Ok(session),
                Err(e) if attempt == 0 && (e.contains("401") || e.contains("403") || e.contains("Unauthorized")) => {
                    continue;
                }
                Err(e) => return Err(e),
            }
        }
        Err("无法建立 T3 Code WebSocket RPC 连接".to_string())
    }

    fn connect_with_token(rt: &RuntimeMetadata, token: &str) -> Result<Self, String> {
        let http = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(6))
            .build()
            .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;

        let mut ws_ticket: Option<String> = None;
        for endpoint in ["/api/auth/websocket-ticket/rpc", "/api/auth/websocket-ticket"] {
            let url = format!("{}{endpoint}", rt.origin);
            let resp = http
                .post(&url)
                .header("Authorization", format!("Bearer {token}"))
                .header("x-t3-orchestration-protocol", "2")
                .json(&json!({}))
                .send();
            if let Ok(r) = resp {
                let status = r.status();
                if status.is_success() {
                    if let Ok(body) = r.json::<Value>() {
                        if let Some(t) = body
                            .get("ticket")
                            .or_else(|| body.get("token"))
                            .and_then(|v| v.as_str())
                        {
                            ws_ticket = Some(t.to_string());
                            break;
                        }
                    }
                } else if status.as_u16() == 401 || status.as_u16() == 403 {
                    return Err(format!("T3 Code 授权失败 ({status})"));
                }
            }
        }

        let ws_base = if let Some(rest) = rt.origin.strip_prefix("https://") {
            format!("wss://{rest}")
        } else if let Some(rest) = rt.origin.strip_prefix("http://") {
            format!("ws://{rest}")
        } else {
            format!("ws://{}:{}", rt.host, rt.port)
        };

        let ws_url = if let Some(ticket) = ws_ticket {
            format!("{ws_base}/ws?ticket={ticket}&orchestrationProtocol=2")
        } else {
            format!("{ws_base}/ws?orchestrationProtocol=2")
        };

        let mut req = ws_url
            .into_client_request()
            .map_err(|e| format!("构造 WebSocket 请求失败: {e}"))?;
        req.headers_mut().insert(
            "x-t3-orchestration-protocol",
            HeaderValue::from_static("2"),
        );
        if let Ok(auth_val) = HeaderValue::from_str(&format!("Bearer {token}")) {
            req.headers_mut().insert("Authorization", auth_val);
        }

        let (mut socket, _) = tungstenite::connect(req)
            .map_err(|e| format!("连接 T3 Code WebSocket RPC 失败: {e}"))?;

        if let tungstenite::stream::MaybeTlsStream::Plain(ref tcp) = socket.get_mut() {
            let _ = tcp.set_read_timeout(Some(Duration::from_secs(12)));
            let _ = tcp.set_write_timeout(Some(Duration::from_secs(8)));
        }

        Ok(Self { socket, next_id: 1 })
    }

    fn call_rpc_inner(
        &mut self,
        rpc_tag: &str,
        mut payload: Value,
        inject_command_id: bool,
    ) -> Result<Value, String> {
        let req_id = self.next_id.to_string();
        self.next_id += 1;

        if inject_command_id {
            if let Some(obj) = payload.as_object_mut() {
                obj.entry("commandId".to_string())
                    .or_insert_with(|| Value::String(Uuid::new_v4().to_string()));
            }
        }

        let frame = json!({
            "_tag": "Request",
            "id": req_id,
            "tag": rpc_tag,
            "payload": payload,
            "headers": []
        });

        self.socket
            .send(Message::Text(frame.to_string()))
            .map_err(|e| format!("发送 RPC 指令失败: {e}"))?;

        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            let msg = self
                .socket
                .read()
                .map_err(|e| format!("读取 T3 Code RPC 响应失败: {e}"))?;
            match msg {
                Message::Text(txt) => {
                    let parsed: Value = match serde_json::from_str(&txt) {
                        Ok(v) => v,
                        Err(_) => continue,
                    };
                    let tag = parsed.get("_tag").and_then(|v| v.as_str()).unwrap_or("");
                    let resp_id = parsed
                        .get("requestId")
                        .or_else(|| parsed.get("id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if resp_id != req_id {
                        continue;
                    }
                    if tag == "Exit" {
                        let exit = parsed.get("exit").unwrap_or(&Value::Null);
                        let exit_tag = exit.get("_tag").and_then(|v| v.as_str()).unwrap_or("");
                        if exit_tag == "Success" {
                            return Ok(exit.get("value").cloned().unwrap_or(Value::Null));
                        }
                        let err_msg = extract_rpc_error(exit);
                        return Err(err_msg);
                    }
                    if tag == "Defect" {
                        return Err(extract_rpc_error(&parsed));
                    }
                }
                Message::Ping(data) => {
                    let _ = self.socket.send(Message::Pong(data));
                }
                Message::Close(frame) => {
                    let reason = frame
                        .map(|f| f.reason.to_string())
                        .unwrap_or_else(|| "连接已关闭".to_string());
                    return Err(format!("T3 Code RPC 连接断开: {reason}"));
                }
                _ => {}
            }
        }
        Err("等待 T3 Code RPC 响应超时".to_string())
    }

    fn dispatch_command(&mut self, payload: Value) -> Result<Value, String> {
        self.call_rpc_inner("orchestration.dispatchCommand", payload, true)
    }

    fn mutate_project(&mut self, payload: Value) -> Result<Value, String> {
        self.call_rpc_inner("projects.mutate", payload, true)
    }

    fn call_raw(&mut self, rpc_tag: &str, payload: Value) -> Result<Value, String> {
        self.call_rpc_inner(rpc_tag, payload, false)
    }
}

fn extract_rpc_error(v: &Value) -> String {
    if let Some(s) = v.as_str() {
        return s.to_string();
    }
    for key in ["message", "error", "detail", "defect"] {
        if let Some(val) = v.get(key) {
            if let Some(s) = val.as_str() {
                if !s.trim().is_empty() {
                    return s.to_string();
                }
            } else if val.is_object() {
                let nested = extract_rpc_error(val);
                if !nested.is_empty() && nested != "null" {
                    return nested;
                }
            }
        }
    }
    if let Some(cause) = v.get("cause") {
        if let Some(arr) = cause.as_array() {
            for item in arr {
                let nested = extract_rpc_error(item);
                if !nested.is_empty() && nested != "null" {
                    return nested;
                }
            }
        }
        if let Some(fail) = cause.get("error").or_else(|| cause.get("defect")) {
            let nested = extract_rpc_error(fail);
            if !nested.is_empty() && nested != "null" {
                return nested;
            }
        }
        if let Some(failures) = cause.get("failures").and_then(|f| f.as_array()) {
            for item in failures {
                if let Some(err) = item.get("error").or_else(|| item.get("defect")) {
                    let nested = extract_rpc_error(err);
                    if !nested.is_empty() && nested != "null" {
                        return nested;
                    }
                }
            }
        }
    }
    let raw = v.to_string();
    if raw.len() > 420 {
        format!("{}...", truncate_chars(&raw, 420))
    } else {
        raw
    }
}

// ============================================================================
// Read-Only SQLite Overview Loader
// ============================================================================

fn open_state_db_readonly(t3_home: &Path) -> Result<Connection, String> {
    let db_path = t3_home.join("userdata").join("statev2.sqlite");
    if !db_path.is_file() {
        return Err(format!("未找到 T3 Code 数据库：{}", db_path.display()));
    }
    let conn = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("只读打开 statev2.sqlite 失败: {e}"))?;
    let _ = conn.execute_batch("PRAGMA busy_timeout = 3000; PRAGMA query_only = ON;");
    Ok(conn)
}

fn table_exists(conn: &Connection, table_name: &str) -> bool {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1 LIMIT 1",
        [table_name],
        |_| Ok(()),
    )
    .is_ok()
}

fn table_has_column(conn: &Connection, table_name: &str, col_name: &str) -> bool {
    let sql = format!("PRAGMA table_info({table_name})");
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return false;
    };
    let Ok(mut rows) = stmt.query_map([], |r| r.get::<_, String>(1)) else {
        return false;
    };
    rows.any(|r| r.is_ok_and(|c| c.eq_ignore_ascii_case(col_name)))
}

fn parse_iso_days_ago(iso: &str, now: DateTime<Utc>) -> i64 {
    if let Ok(dt) = DateTime::parse_from_rfc3339(iso) {
        let secs = (now - dt.with_timezone(&Utc)).num_seconds();
        return (secs / 86_400).max(0);
    }
    0
}

fn extract_model_from_json(raw: Option<&str>) -> (Option<String>, Option<String>) {
    let Some(text) = raw else {
        return (None, None);
    };
    let Ok(val) = serde_json::from_str::<Value>(text) else {
        return (None, None);
    };
    let provider = val
        .get("instanceId")
        .or_else(|| val.get("provider"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let model = val
        .get("model")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    (provider, model)
}

fn load_model_manifest_options(t3_home: &Path) -> Vec<T3ModelOption> {
    let mut list: Vec<T3ModelOption> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let manifest_path = t3_home.join("userdata").join("model-manifest.json");
    if let Ok(raw) = fs::read_to_string(&manifest_path) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            let providers_opt = val
                .get("manifest")
                .and_then(|m| m.get("providers"))
                .or_else(|| val.get("providers"))
                .and_then(|v| v.as_object());
            if let Some(providers) = providers_opt {
                for (prov_key, prov_val) in providers {
                    if let Some(models) = prov_val.get("models").and_then(|m| m.as_array()) {
                        for m in models {
                            let slug = m
                                .get("slug")
                                .or_else(|| m.get("id"))
                                .or_else(|| m.get("model"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim();
                            if slug.is_empty() {
                                continue;
                            }
                            let key = format!("{prov_key}::{slug}");
                            if seen.insert(key) {
                                let name = m
                                    .get("name")
                                    .or_else(|| m.get("displayName"))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or(slug);
                                list.push(T3ModelOption {
                                    provider: prov_key.clone(),
                                    model: slug.to_string(),
                                    label: format!("{prov_key} / {name}"),
                                });
                            }
                        }
                    }
                }
            }
        }
    }
    list
}

pub fn get_t3_overview(
    home_override: Option<&str>,
    ai_pm_projects: &[ProjectRecord],
) -> Result<T3Overview, String> {
    let env = get_t3_environment_status(home_override);
    let t3_home = PathBuf::from(&env.t3_home);
    let now = Utc::now();

    let ai_pm_by_key: HashMap<String, &ProjectRecord> = ai_pm_projects
        .iter()
        .map(|p| (path_key(&p.path), p))
        .collect();

    if !env.state_db_exists {
        let unregistered = ai_pm_projects
            .iter()
            .map(|p| T3UnregisteredProject {
                ai_pm_project_id: p.id.clone(),
                name: p.display_name.clone().unwrap_or_else(|| p.folder_name.clone()),
                path: p.path.clone(),
                stage: p.stage.as_str().to_string(),
                path_exists: Path::new(&p.path).is_dir(),
            })
            .collect();
        return Ok(T3Overview {
            env,
            projects: Vec::new(),
            threads: Vec::new(),
            unregistered_projects: unregistered,
            available_models: load_model_manifest_options(&t3_home),
            total_projects: 0,
            total_threads: 0,
            active_threads: 0,
            archived_threads: 0,
            settled_threads: 0,
            running_threads: 0,
            soft_deleted_threads: 0,
            fetched_at: now.to_rfc3339(),
        });
    }

    let conn = open_state_db_readonly(&t3_home)?;

    // 1. Load projects from projection_projects
    let mut projects: Vec<T3ProjectEntry> = Vec::new();
    let mut project_map: HashMap<String, (String, String)> = HashMap::new(); // id -> (title, workspace_root)
    let mut registered_path_keys: HashSet<String> = HashSet::new();

    if table_exists(&conn, "projection_projects") {
        let mut stmt = conn
            .prepare(
                "SELECT project_id, title, workspace_root, scripts_json, created_at, updated_at,
                        default_model_selection_json, default_thread_env_mode, auto_pull,
                        pinned_at, archived_at, tracked_folders_json
                 FROM projection_projects
                 WHERE deleted_at IS NULL
                 ORDER BY CASE WHEN pinned_at IS NOT NULL THEN 0 ELSE 1 END, updated_at DESC",
            )
            .map_err(|e| format!("查询 T3 项目失败: {e}"))?;

        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3).unwrap_or_default(),
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, Option<String>>(6).unwrap_or(None),
                    r.get::<_, Option<String>>(7).unwrap_or(None),
                    r.get::<_, i64>(8).unwrap_or(0),
                    r.get::<_, Option<String>>(9).unwrap_or(None),
                    r.get::<_, Option<String>>(10).unwrap_or(None),
                    r.get::<_, Option<String>>(11).unwrap_or(None),
                ))
            })
            .map_err(|e| format!("读取 T3 项目行失败: {e}"))?;

        for row in rows.flatten() {
            let (
                project_id,
                title,
                workspace_root_raw,
                scripts_json,
                created_at,
                updated_at,
                default_model_json,
                default_thread_env_mode,
                auto_pull,
                pinned_at,
                archived_at,
                tracked_folders_json,
            ) = row;
            let workspace_root = normalize_display_path(&workspace_root_raw);
            let pkey = path_key(&workspace_root);
            registered_path_keys.insert(pkey.clone());
            let linked = ai_pm_by_key.get(&pkey).copied();
            let (default_provider, default_model) =
                extract_model_from_json(default_model_json.as_deref());
            let scripts_count = serde_json::from_str::<Vec<Value>>(&scripts_json)
                .map(|v| v.len())
                .unwrap_or(0);
            let tracked_folders_count = tracked_folders_json
                .as_deref()
                .and_then(|s| serde_json::from_str::<Vec<Value>>(s).ok())
                .map(|v| v.len())
                .unwrap_or(0);

            project_map.insert(project_id.clone(), (title.clone(), workspace_root.clone()));

            projects.push(T3ProjectEntry {
                project_id,
                title,
                workspace_root: workspace_root.clone(),
                path_exists: Path::new(&workspace_root).is_dir(),
                default_provider,
                default_model,
                default_thread_env_mode,
                scripts_count,
                tracked_folders_count,
                auto_pull: auto_pull != 0,
                is_pinned: pinned_at.as_deref().map(|s| !s.is_empty()).unwrap_or(false),
                pinned_at,
                is_archived: archived_at
                    .as_deref()
                    .map(|s| !s.is_empty())
                    .unwrap_or(false),
                archived_at,
                created_at,
                updated_at,
                thread_count: 0,
                active_thread_count: 0,
                archived_thread_count: 0,
                running_thread_count: 0,
                linked_ai_pm_project_id: linked.map(|p| p.id.clone()),
                linked_ai_pm_project_name: linked
                    .map(|p| p.display_name.clone().unwrap_or_else(|| p.folder_name.clone())),
            });
        }
    }

    // 2. Load latest run statuses, item counts, and subagent ids
    let latest_runs = load_latest_t3_runs(&conn);

    let mut item_count_map: HashMap<String, i64> = HashMap::new();
    if table_exists(&conn, "orchestration_v2_projection_thread_item_counts") {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT thread_id, item_count FROM orchestration_v2_projection_thread_item_counts",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            }) {
                for (tid, cnt) in rows.flatten() {
                    item_count_map.insert(tid, cnt);
                }
            }
        }
    }

    let (pt_ctx_by_id, pt_ctx_latest_by_thread) = load_t3_provider_thread_contexts(&conn);
    let active_workflow_waits = load_t3_active_workflow_waits(&conn, &now.to_rfc3339());
    let waiting_thread_ids = collect_t3_waiting_thread_ids(
        &pt_ctx_latest_by_thread,
        &active_workflow_waits,
    );
    let subagents = load_t3_subagents(&conn, &latest_runs, &waiting_thread_ids, true, None);

    // 3. Load threads (prefer V2, fallback to V1 projection_threads)
    let mut threads: Vec<T3ThreadEntry> = Vec::new();
    let mut soft_deleted_threads: usize = 0;
    let mut observed_models: HashSet<(String, String)> = HashSet::new();

    let v2_has_rows = table_exists(&conn, "orchestration_v2_projection_threads")
        && conn
            .query_row(
                "SELECT COUNT(*) FROM orchestration_v2_projection_threads",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0)
            > 0;

    if v2_has_rows {
        soft_deleted_threads = conn
            .query_row(
                "SELECT COUNT(*) FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0) as usize;

        let mut stmt = conn
            .prepare(
                "SELECT thread_id, project_id, title, default_provider, runtime_mode,
                        interaction_mode, created_at, updated_at, archived_at, payload_json
                 FROM orchestration_v2_projection_threads
                 WHERE deleted_at IS NULL
                 ORDER BY updated_at DESC",
            )
            .map_err(|e| format!("查询 T3 V2 会话失败: {e}"))?;

        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, Option<String>>(8).unwrap_or(None),
                    r.get::<_, String>(9).unwrap_or_default(),
                ))
            })
            .map_err(|e| format!("读取 T3 V2 会话行失败: {e}"))?;

        for row in rows.flatten() {
            let (
                thread_id,
                project_id,
                title,
                default_provider,
                runtime_mode,
                interaction_mode,
                created_at,
                updated_at,
                archived_at_col,
                payload_json,
            ) = row;
            let payload: Value = serde_json::from_str(&payload_json).unwrap_or(Value::Null);
            let branch = payload
                .get("branch")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let worktree_path = payload
                .get("worktreePath")
                .and_then(|v| v.as_str())
                .map(normalize_display_path);
            let pinned_at = payload
                .get("pinnedAt")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let settled_at = payload
                .get("settledAt")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let unsettled_at = payload
                .get("unsettledAt")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let archived_at = archived_at_col.or_else(|| {
                payload
                    .get("archivedAt")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            });
            let snoozed_until = payload
                .get("snoozedUntil")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let linked_pr_url = payload
                .get("linkedPullRequest")
                .and_then(|v| v.get("url"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());

            let model_sel = payload.get("modelSelection");
            let provider = model_sel
                .and_then(|m| m.get("instanceId").or_else(|| m.get("provider")))
                .and_then(|v| v.as_str())
                .unwrap_or(&default_provider)
                .to_string();
            let model = model_sel
                .and_then(|m| m.get("model"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            if let Some(ref m) = model {
                observed_models.insert((provider.clone(), m.clone()));
            }

            let latest_run_status = latest_runs
                .get(&thread_id)
                .map(|r| r.status.clone())
                .unwrap_or_else(|| "idle".to_string());
            let is_settled = match (&settled_at, &unsettled_at) {
                (Some(s), Some(u)) if !s.is_empty() && !u.is_empty() => s > u,
                (Some(s), _) => !s.is_empty(),
                _ => false,
            };
            let is_snoozed = snoozed_until
                .as_deref()
                .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                .map(|dt| dt.with_timezone(&Utc) > now)
                .unwrap_or(false);
            let is_subagent =
                is_t3_subagent_thread(&thread_id, &payload, Some(&subagents.parents));
            let summary = subagents.by_parent.get(&thread_id).filter(|_| !is_subagent);
            let active_subagent_count = summary.map_or(0, |s| s.active_subagent_count);
            let active_subagent_title =
                summary.and_then(|s| s.active_subagent_titles.first().cloned());
            let active_pt_hint = payload
                .get("activeProviderThreadId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty());
            let (pt_wait_count, pt_wait_title) = resolve_t3_awaited_background_tasks(
                &thread_id,
                active_pt_hint,
                &pt_ctx_by_id,
                &pt_ctx_latest_by_thread,
            );
            let (wf_wait_count, wf_wait_title) = active_workflow_waits
                .get(&thread_id)
                .cloned()
                .unwrap_or((0, None));
            let waiting_task_count = pt_wait_count + wf_wait_count;
            let waiting_task_title = pt_wait_title.or(wf_wait_title);
            let is_running = is_live_t3_status(&latest_run_status)
                || active_subagent_count > 0
                || waiting_task_count > 0;

            let (project_title, workspace_root) = project_map
                .get(&project_id)
                .cloned()
                .unwrap_or_else(|| ("未知项目".to_string(), String::new()));

            let item_count = item_count_map.get(&thread_id).copied().unwrap_or(0);
            let idle_days = parse_iso_days_ago(&updated_at, now);
            let (active_provider_thread_id, context_used_tokens, context_max_tokens) =
                resolve_t3_thread_context(
                    &thread_id,
                    &provider,
                    active_pt_hint,
                    &pt_ctx_by_id,
                    &pt_ctx_latest_by_thread,
                );

            threads.push(T3ThreadEntry {
                thread_id,
                project_id,
                project_title,
                workspace_root,
                title,
                provider,
                model,
                runtime_mode,
                interaction_mode,
                latest_run_status,
                is_running,
                active_subagent_count,
                active_subagent_title,
                waiting_task_count,
                waiting_task_title,
                is_pinned: pinned_at.as_deref().map(|s| !s.is_empty()).unwrap_or(false),
                pinned_at,
                is_archived: archived_at
                    .as_deref()
                    .map(|s| !s.is_empty())
                    .unwrap_or(false),
                archived_at,
                is_settled,
                settled_at,
                is_snoozed,
                snoozed_until,
                is_subagent,
                branch,
                worktree_path,
                item_count,
                idle_days,
                created_at,
                updated_at,
                linked_pr_url,
                active_provider_thread_id,
                context_used_tokens,
                context_max_tokens,
            });
        }
    } else if table_exists(&conn, "projection_threads") {
        // Legacy V1 fallback
        soft_deleted_threads = conn
            .query_row(
                "SELECT COUNT(*) FROM projection_threads WHERE deleted_at IS NOT NULL",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0) as usize;

        if let Ok(mut stmt) = conn.prepare(
            "SELECT t.thread_id, t.project_id, t.title, t.branch, t.worktree_path,
                    t.created_at, t.updated_at, t.runtime_mode, t.interaction_mode,
                    t.model_selection_json, t.archived_at, t.settled_at, t.snoozed_until,
                    t.pinned_at, s.status, s.provider_name
             FROM projection_threads t
             LEFT JOIN projection_thread_sessions s ON s.thread_id = t.thread_id
             WHERE t.deleted_at IS NULL
             ORDER BY t.updated_at DESC",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3).unwrap_or(None),
                    r.get::<_, Option<String>>(4).unwrap_or(None),
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7).unwrap_or_else(|_| "full-access".to_string()),
                    r.get::<_, String>(8).unwrap_or_else(|_| "default".to_string()),
                    r.get::<_, Option<String>>(9).unwrap_or(None),
                    r.get::<_, Option<String>>(10).unwrap_or(None),
                    r.get::<_, Option<String>>(11).unwrap_or(None),
                    r.get::<_, Option<String>>(12).unwrap_or(None),
                    r.get::<_, Option<String>>(13).unwrap_or(None),
                    r.get::<_, Option<String>>(14).unwrap_or(None),
                    r.get::<_, Option<String>>(15).unwrap_or(None),
                ))
            }) {
                for row in rows.flatten() {
                    let (
                        thread_id,
                        project_id,
                        title,
                        branch,
                        worktree_path,
                        created_at,
                        updated_at,
                        runtime_mode,
                        interaction_mode,
                        model_json,
                        archived_at,
                        settled_at,
                        snoozed_until,
                        pinned_at,
                        sess_status,
                        sess_prov,
                    ) = row;
                    let (p_from_json, model) = extract_model_from_json(model_json.as_deref());
                    let provider = p_from_json
                        .or(sess_prov)
                        .unwrap_or_else(|| "unknown".to_string());
                    let latest_run_status = sess_status.unwrap_or_else(|| "idle".to_string());
                    let is_running = matches!(
                        latest_run_status.as_str(),
                        "running" | "preparing" | "starting" | "queued" | "waiting"
                    );
                    let (project_title, workspace_root) = project_map
                        .get(&project_id)
                        .cloned()
                        .unwrap_or_else(|| ("未知项目".to_string(), String::new()));
                    let idle_days = parse_iso_days_ago(&updated_at, now);

                    threads.push(T3ThreadEntry {
                        thread_id,
                        project_id,
                        project_title,
                        workspace_root,
                        title,
                        provider,
                        model,
                        runtime_mode,
                        interaction_mode,
                        latest_run_status,
                        is_running,
                        active_subagent_count: 0,
                        active_subagent_title: None,
                        waiting_task_count: 0,
                        waiting_task_title: None,
                        is_pinned: pinned_at.as_deref().map(|s| !s.is_empty()).unwrap_or(false),
                        pinned_at,
                        is_archived: archived_at
                            .as_deref()
                            .map(|s| !s.is_empty())
                            .unwrap_or(false),
                        archived_at,
                        is_settled: settled_at.as_deref().map(|s| !s.is_empty()).unwrap_or(false),
                        settled_at,
                        is_snoozed: snoozed_until.as_deref().map(|s| !s.is_empty()).unwrap_or(false),
                        snoozed_until,
                        is_subagent: false,
                        branch,
                        worktree_path: worktree_path.map(|w| normalize_display_path(&w)),
                        item_count: 0,
                        idle_days,
                        created_at,
                        updated_at,
                        linked_pr_url: None,
                        active_provider_thread_id: None,
                        context_used_tokens: None,
                        context_max_tokens: None,
                    });
                }
            }
        }
    }

    // 4. Aggregate per-project thread counts
    let mut stats_by_proj: HashMap<String, (usize, usize, usize, usize)> = HashMap::new();
    let mut active_threads = 0usize;
    let mut archived_threads = 0usize;
    let mut settled_threads = 0usize;
    let mut running_threads = 0usize;
    let thread_ids: HashSet<_> = threads.iter().map(|t| t.thread_id.as_str()).collect();

    for t in &threads {
        let entry = stats_by_proj.entry(t.project_id.clone()).or_insert((0, 0, 0, 0));
        entry.0 += 1;
        if t.is_archived {
            entry.2 += 1;
            archived_threads += 1;
        } else if t.is_settled {
            settled_threads += 1;
        } else {
            entry.1 += 1;
            active_threads += 1;
        }
        let represented_by_parent = t.is_subagent
            && subagents.parents.get(&t.thread_id)
                .is_some_and(|parent| thread_ids.contains(parent.as_str()));
        if t.is_running && !represented_by_parent {
            entry.3 += 1;
            running_threads += 1;
        }
    }

    for p in &mut projects {
        if let Some((total, active, arch, running)) = stats_by_proj.get(&p.project_id) {
            p.thread_count = *total;
            p.active_thread_count = *active;
            p.archived_thread_count = *arch;
            p.running_thread_count = *running;
        }
    }

    // 5. Compute unregistered AI PM projects
    let unregistered_projects: Vec<T3UnregisteredProject> = ai_pm_projects
        .iter()
        .filter(|p| !registered_path_keys.contains(&path_key(&p.path)))
        .map(|p| T3UnregisteredProject {
            ai_pm_project_id: p.id.clone(),
            name: p.display_name.clone().unwrap_or_else(|| p.folder_name.clone()),
            path: p.path.clone(),
            stage: p.stage.as_str().to_string(),
            path_exists: Path::new(&p.path).is_dir(),
        })
        .collect();

    // 6. Merge available models
    let mut available_models = load_model_manifest_options(&t3_home);
    let mut seen_models: HashSet<String> = available_models
        .iter()
        .map(|m| format!("{}::{}", m.provider, m.model))
        .collect();
    for (prov, model) in observed_models {
        let key = format!("{prov}::{model}");
        if seen_models.insert(key) {
            available_models.push(T3ModelOption {
                label: format!("{prov} / {model}"),
                provider: prov,
                model,
            });
        }
    }
    available_models.sort_by(|a, b| a.label.cmp(&b.label));

    let total_projects = projects.len();
    let total_threads = threads.len();

    Ok(T3Overview {
        env,
        projects,
        threads,
        unregistered_projects,
        available_models,
        total_projects,
        total_threads,
        active_threads,
        archived_threads,
        settled_threads,
        running_threads,
        soft_deleted_threads,
        fetched_at: now.to_rfc3339(),
    })
}

// ============================================================================
// Batch Helper: Progress Emitter
// ============================================================================

fn emit_progress(app: Option<&tauri::AppHandle>, evt: &T3BatchProgressEvent) {
    if let Some(handle) = app {
        let _ = handle.emit("t3-batch-progress", evt);
    }
}

// ============================================================================
// 1. Thread Batch Operations (Organize, Rename, Delete, Interrupt, Broadcast)
// ============================================================================

pub fn compute_renamed_title(
    current: &str,
    action: &str,
    text_arg: Option<&str>,
    replace_with: Option<&str>,
) -> Option<String> {
    let arg = text_arg.unwrap_or("");
    match action {
        "rename_prefix" => {
            if arg.is_empty() || current.starts_with(arg) {
                None
            } else {
                Some(format!("{arg}{current}"))
            }
        }
        "rename_suffix" => {
            if arg.is_empty() || current.ends_with(arg) {
                None
            } else {
                Some(format!("{current}{arg}"))
            }
        }
        "rename_replace" => {
            if arg.is_empty() || !current.contains(arg) {
                None
            } else {
                let next = current.replace(arg, replace_with.unwrap_or(""));
                if next.trim().is_empty() || next == current {
                    None
                } else {
                    Some(next)
                }
            }
        }
        _ => None,
    }
}

pub fn run_t3_thread_batch(
    app: Option<&tauri::AppHandle>,
    req: &T3ThreadBatchRequest,
    ai_pm_projects: &[ProjectRecord],
) -> Result<T3BatchActionReport, String> {
    if req.thread_ids.is_empty() {
        return Err("请至少选择一条会话".to_string());
    }
    if req.action == "send_message" && req.text_arg.as_deref().unwrap_or("").trim().is_empty() {
        return Err("群发指令内容不能为空".to_string());
    }

    let overview = get_t3_overview(req.home_override.as_deref(), ai_pm_projects)?;
    let thread_map: HashMap<String, T3ThreadEntry> = overview
        .threads
        .into_iter()
        .map(|t| (t.thread_id.clone(), t))
        .collect();

    let op_id = Uuid::new_v4().to_string();
    let t3_home = resolve_t3_home(req.home_override.as_deref());
    let total = req.thread_ids.len();

    if !req.dry_run {
        reset_cancel_flag();
    }

    let needs_rpc = matches!(
        req.action.as_str(),
        "archive"
            | "unarchive"
            | "settle"
            | "unsettle"
            | "pin"
            | "unpin"
            | "rename_prefix"
            | "rename_suffix"
            | "rename_replace"
            | "delete"
            | "interrupt"
    );

    let mut rpc: Option<T3RpcSession> = if !req.dry_run && needs_rpc {
        Some(T3RpcSession::connect(&t3_home)?)
    } else {
        None
    };

    let cli_path = if !req.dry_run && req.action == "send_message" {
        if !overview.env.server_online {
            return Err("T3 Code 服务当前离线，无法群发指令，请先点击「一键拉起 T3 Code」".to_string());
        }
        Some(require_t3_cli(&t3_home)?)
    } else {
        None
    };

    let mut items = Vec::with_capacity(total);
    let mut succeeded = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;
    let mut cancelled = false;

    for (idx, tid) in req.thread_ids.iter().enumerate() {
        if !req.dry_run && is_cancelled() {
            cancelled = true;
            break;
        }

        let Some(thread) = thread_map.get(tid) else {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: tid.clone(),
                label: tid.clone(),
                status: "skipped".to_string(),
                detail: "会话不存在或已删除".to_string(),
            });
            continue;
        };

        let label = format!("[{}] {}", thread.project_title, thread.title);

        // Safety guardrails
        if req.action != "interrupt" && req.skip_running && thread.is_running {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: tid.clone(),
                label,
                status: "skipped".to_string(),
                detail: "运行中会话（受安全护栏保护）".to_string(),
            });
            continue;
        }
        if req.action != "unpin" && req.action != "pin" && req.skip_pinned && thread.is_pinned {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: tid.clone(),
                label,
                status: "skipped".to_string(),
                detail: "已置顶会话（受安全护栏保护）".to_string(),
            });
            continue;
        }

        // State idempotency checks
        let already_reason: Option<&str> = match req.action.as_str() {
            "archive" if thread.is_archived => Some("已归档"),
            "unarchive" if !thread.is_archived && !thread.is_settled => Some("未归档"),
            "settle" if thread.is_settled => Some("已归档"),
            "unsettle" if !thread.is_settled => Some("未归档"),
            "pin" if thread.is_pinned => Some("已置顶"),
            "unpin" if !thread.is_pinned => Some("未置顶"),
            "interrupt" if !thread.is_running => Some("当前未在运行"),
            _ => None,
        };
        if let Some(reason) = already_reason {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: tid.clone(),
                label,
                status: "skipped".to_string(),
                detail: reason.to_string(),
            });
            continue;
        }

        // Rename calculation check
        let renamed_title = if req.action.starts_with("rename_") {
            match compute_renamed_title(
                &thread.title,
                &req.action,
                req.text_arg.as_deref(),
                req.replace_with.as_deref(),
            ) {
                Some(next) => Some(next),
                None => {
                    skipped += 1;
                    items.push(T3BatchItemOutcome {
                        id: tid.clone(),
                        label,
                        status: "skipped".to_string(),
                        detail: "标题无需变更或未匹配替换词".to_string(),
                    });
                    continue;
                }
            }
        } else {
            None
        };

        if req.dry_run {
            succeeded += 1;
            let detail = match req.action.as_str() {
                "rename_prefix" | "rename_suffix" | "rename_replace" => {
                    format!("将重命名为：{}", renamed_title.as_deref().unwrap_or(""))
                }
                "send_message" => "将发送批量指令".to_string(),
                "delete" => "将通过官方 RPC 删除该会话".to_string(),
                _ => format!("将执行 {}", req.action),
            };
            items.push(T3BatchItemOutcome {
                id: tid.clone(),
                label,
                status: "ok".to_string(),
                detail,
            });
            continue;
        }

        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: format!("thread:{}", req.action),
                total,
                completed: idx,
                succeeded,
                skipped,
                failed,
                current_label: label.clone(),
                done: false,
                cancelled: false,
            },
        );

        let exec_res: Result<String, String> = if req.action == "send_message" {
            let cli = cli_path.as_ref().unwrap();
            let home_str = t3_home.to_string_lossy().to_string();
            let msg = req.text_arg.as_deref().unwrap_or("");
            match run_t3_cli_raw(
                cli,
                &t3_home,
                &["thread", "send", "--base-dir", &home_str, tid, "-"],
                Some(msg),
            ) {
                Ok(out) if out.status.success() => Ok("已发送指令".to_string()),
                Ok(out) => {
                    let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    Err(if err.is_empty() {
                        String::from_utf8_lossy(&out.stdout).trim().to_string()
                    } else {
                        err
                    })
                }
                Err(e) => Err(e),
            }
        } else {
            let payloads: Vec<serde_json::Value> = match req.action.as_str() {
                "archive" => vec![json!({ "type": "thread.archive", "threadId": tid })],
                "unarchive" => {
                    let mut cmds = Vec::new();
                    if thread.is_archived {
                        cmds.push(json!({ "type": "thread.unarchive", "threadId": tid }));
                    }
                    if thread.is_settled {
                        cmds.push(json!({ "type": "thread.unsettle", "threadId": tid, "reason": "user" }));
                    }
                    cmds
                }
                "settle" => vec![json!({ "type": "thread.settle", "threadId": tid })],
                "unsettle" => vec![json!({ "type": "thread.unsettle", "threadId": tid, "reason": "user" })],
                "pin" => vec![json!({ "type": "thread.pin", "threadId": tid })],
                "unpin" => vec![json!({ "type": "thread.unpin", "threadId": tid })],
                "rename_prefix" | "rename_suffix" | "rename_replace" => vec![json!({
                    "type": "thread.metadata.update",
                    "threadId": tid,
                    "title": renamed_title.clone().unwrap_or_default()
                })],
                "delete" => vec![json!({ "type": "thread.delete", "threadId": tid })],
                "interrupt" => vec![json!({ "type": "thread.stop", "threadId": tid })],
                other => {
                    return Err(format!("不支持的会话批量操作: {other}"));
                }
            };

            let mut dispatch: Result<(), String> = if rpc.is_some() {
                Ok(())
            } else {
                Err("RPC 会话未初始化".to_string())
            };
            if let Some(ref mut sess) = rpc {
                for payload in payloads {
                    let step = match sess.dispatch_command(payload.clone()) {
                        Ok(_) => Ok(()),
                        Err(first_err) => {
                            // Retry once if the socket dropped mid-batch
                            if first_err.contains("断开") || first_err.contains("读取") || first_err.contains("发送") {
                                if let Ok(new_sess) = T3RpcSession::connect(&t3_home) {
                                    *sess = new_sess;
                                    sess.dispatch_command(payload).map(|_| ())
                                } else {
                                    Err(first_err)
                                }
                            } else {
                                Err(first_err)
                            }
                        }
                    };
                    if let Err(e) = step {
                        dispatch = Err(e);
                        break;
                    }
                }
            }

            dispatch.map(|_| {
                if let Some(ref next_title) = renamed_title {
                    format!("已重命名为：{next_title}")
                } else {
                    "执行成功".to_string()
                }
            })
        };

        match exec_res {
            Ok(detail) => {
                succeeded += 1;
                items.push(T3BatchItemOutcome {
                    id: tid.clone(),
                    label,
                    status: "ok".to_string(),
                    detail,
                });
            }
            Err(e) => {
                failed += 1;
                items.push(T3BatchItemOutcome {
                    id: tid.clone(),
                    label,
                    status: "failed".to_string(),
                    detail: e,
                });
            }
        }
    }

    if !req.dry_run {
        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: format!("thread:{}", req.action),
                total,
                completed: succeeded + skipped + failed,
                succeeded,
                skipped,
                failed,
                current_label: if cancelled { "已取消" } else { "已完成" }.to_string(),
                done: true,
                cancelled,
            },
        );
    }

    let summary = if req.dry_run {
        format!("预演结果：将执行 {succeeded} 条，跳过 {skipped} 条（共 {total} 条）")
    } else if cancelled {
        format!("操作已中止：成功 {succeeded}，跳过 {skipped}，失败 {failed}")
    } else {
        format!("执行完成：成功 {succeeded}，跳过 {skipped}，失败 {failed}")
    };

    Ok(T3BatchActionReport {
        op_id,
        action: req.action.clone(),
        dry_run: req.dry_run,
        total,
        succeeded,
        skipped,
        failed,
        cancelled,
        items,
        summary,
    })
}

// ============================================================================
// 2. Batch Start New Threads Across Projects
// ============================================================================

pub fn run_t3_batch_start_threads(
    app: Option<&tauri::AppHandle>,
    req: &T3BatchStartThreadsRequest,
    ai_pm_projects: &[ProjectRecord],
) -> Result<T3BatchActionReport, String> {
    if req.project_ids.is_empty() {
        return Err("请至少选择一个目标项目".to_string());
    }
    if req.message.trim().is_empty() {
        return Err("初始指令内容不能为空".to_string());
    }

    let overview = get_t3_overview(req.home_override.as_deref(), ai_pm_projects)?;
    let proj_map: HashMap<String, T3ProjectEntry> = overview
        .projects
        .into_iter()
        .map(|p| (p.project_id.clone(), p))
        .collect();

    let op_id = Uuid::new_v4().to_string();
    let t3_home = resolve_t3_home(req.home_override.as_deref());
    let total = req.project_ids.len();

    let cli = if !req.dry_run {
        if !overview.env.server_online {
            return Err("T3 Code 服务当前离线，请先点击「一键拉起 T3 Code」".to_string());
        }
        reset_cancel_flag();
        Some(require_t3_cli(&t3_home)?)
    } else {
        None
    };

    let mut items = Vec::with_capacity(total);
    let mut succeeded = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;
    let mut cancelled = false;
    let home_str = t3_home.to_string_lossy().to_string();

    for (idx, pid) in req.project_ids.iter().enumerate() {
        if !req.dry_run && is_cancelled() {
            cancelled = true;
            break;
        }
        let Some(proj) = proj_map.get(pid) else {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: pid.clone(),
                label: pid.clone(),
                status: "skipped".to_string(),
                detail: "项目不存在".to_string(),
            });
            continue;
        };

        if req.dry_run {
            succeeded += 1;
            items.push(T3BatchItemOutcome {
                id: pid.clone(),
                label: proj.title.clone(),
                status: "ok".to_string(),
                detail: format!("将在项目 {} 新建会话并发送初始指令", proj.workspace_root),
            });
            continue;
        }

        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: "thread:batch_start".to_string(),
                total,
                completed: idx,
                succeeded,
                skipped,
                failed,
                current_label: proj.title.clone(),
                done: false,
                cancelled: false,
            },
        );

        let mut args: Vec<String> = vec![
            "thread".into(),
            "start".into(),
            "--base-dir".into(),
            home_str.clone(),
            "--json".into(),
        ];
        if let Some(t) = req.title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            args.push("--title".into());
            args.push(t.to_string());
        }
        if let (Some(prov), Some(model)) = (
            req.provider.as_deref().map(str::trim).filter(|s| !s.is_empty()),
            req.model.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        ) {
            args.push("--provider".into());
            args.push(prov.to_string());
            args.push("--model".into());
            args.push(model.to_string());
        }
        if let Some(wt) = req
            .worktree_base
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            args.push("--worktree".into());
            args.push(wt.to_string());
            if let Some(bp) = req
                .branch_prefix
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let suffix = &Uuid::new_v4().to_string()[..6];
                args.push("--branch".into());
                args.push(format!("{bp}-{suffix}"));
            }
        }
        args.push(pid.clone());
        args.push("-".into());

        let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
        match run_t3_cli_raw(cli.as_ref().unwrap(), &t3_home, &arg_refs, Some(&req.message)) {
            Ok(out) if out.status.success() => {
                let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
                let tid = serde_json::from_str::<Value>(&stdout)
                    .ok()
                    .and_then(|v| {
                        v.get("threadId")
                            .or_else(|| v.get("id"))
                            .and_then(|x| x.as_str())
                            .map(|s| s.to_string())
                    })
                    .unwrap_or_else(|| stdout.lines().last().unwrap_or("ok").to_string());
                succeeded += 1;
                items.push(T3BatchItemOutcome {
                    id: pid.clone(),
                    label: proj.title.clone(),
                    status: "ok".to_string(),
                    detail: format!("已创建会话：{tid}"),
                });
            }
            Ok(out) => {
                failed += 1;
                let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                items.push(T3BatchItemOutcome {
                    id: pid.clone(),
                    label: proj.title.clone(),
                    status: "failed".to_string(),
                    detail: if err.is_empty() {
                        String::from_utf8_lossy(&out.stdout).trim().to_string()
                    } else {
                        err
                    },
                });
            }
            Err(e) => {
                failed += 1;
                items.push(T3BatchItemOutcome {
                    id: pid.clone(),
                    label: proj.title.clone(),
                    status: "failed".to_string(),
                    detail: e,
                });
            }
        }
    }

    if !req.dry_run {
        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: "thread:batch_start".to_string(),
                total,
                completed: succeeded + skipped + failed,
                succeeded,
                skipped,
                failed,
                current_label: if cancelled { "已取消" } else { "已完成" }.to_string(),
                done: true,
                cancelled,
            },
        );
    }

    let summary = if req.dry_run {
        format!("预演结果：将在 {succeeded} 个项目中批量新建会话")
    } else if cancelled {
        format!("批量新建已中止：成功 {succeeded}，失败 {failed}")
    } else {
        format!("批量新建完成：成功 {succeeded}，跳过 {skipped}，失败 {failed}")
    };

    Ok(T3BatchActionReport {
        op_id,
        action: "batch_start_threads".to_string(),
        dry_run: req.dry_run,
        total,
        succeeded,
        skipped,
        failed,
        cancelled,
        items,
        summary,
    })
}

// ============================================================================
// 3. Project Batch Operations & Bulk Import from AI Project Manager
// ============================================================================

pub(crate) fn run_t3_project_batch_core(
    app: Option<&tauri::AppHandle>,
    req: &T3ProjectBatchRequest,
    ai_pm_projects: &[ProjectRecord],
) -> Result<T3BatchActionReport, String> {
    if req.project_ids.is_empty() {
        return Err("请至少选择一个 T3 项目".to_string());
    }

    let overview = get_t3_overview(req.home_override.as_deref(), ai_pm_projects)?;
    let proj_map: HashMap<String, T3ProjectEntry> = overview
        .projects
        .into_iter()
        .map(|p| (p.project_id.clone(), p))
        .collect();

    let op_id = Uuid::new_v4().to_string();
    let t3_home = resolve_t3_home(req.home_override.as_deref());
    let total = req.project_ids.len();

    if !req.dry_run {
        reset_cancel_flag();
    }

    let mut rpc = if !req.dry_run {
        Some(T3RpcSession::connect(&t3_home)?)
    } else {
        None
    };

    let mut items = Vec::with_capacity(total);
    let mut succeeded = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;
    let mut cancelled = false;

    for (idx, pid) in req.project_ids.iter().enumerate() {
        if !req.dry_run && is_cancelled() {
            cancelled = true;
            break;
        }
        let Some(proj) = proj_map.get(pid) else {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: pid.clone(),
                label: pid.clone(),
                status: "skipped".to_string(),
                detail: "项目不存在".to_string(),
            });
            continue;
        };

        let already: Option<&str> = match req.action.as_str() {
            "archive" if proj.is_archived => Some("已归档"),
            "unarchive" if !proj.is_archived => Some("未归档"),
            "pin" if proj.is_pinned => Some("已置顶"),
            "unpin" if !proj.is_pinned => Some("未置顶"),
            "remove" if !req.force_remove && proj.thread_count > 0 => {
                Some("该项目下仍有会话（需勾选强制移除才可移除）")
            }
            _ => None,
        };
        if let Some(reason) = already {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: pid.clone(),
                label: proj.title.clone(),
                status: "skipped".to_string(),
                detail: reason.to_string(),
            });
            continue;
        }

        if req.dry_run {
            succeeded += 1;
            let detail = match req.action.as_str() {
                "remove" => format!(
                    "将从 T3 Code 移除项目记录（不删磁盘目录，含 {} 条会话）",
                    proj.thread_count
                ),
                "update_defaults" => format!(
                    "将更新默认模型={:?}，环境模式={:?}",
                    req.default_model, req.default_thread_env_mode
                ),
                "archive" => {
                    let active_cnt = proj.active_thread_count;
                    if active_cnt > 0 {
                        format!("将归档项目并同步归档 {active_cnt} 条活跃线程")
                    } else {
                        "将执行 archive".to_string()
                    }
                }
                _ => format!("将执行 {}", req.action),
            };
            items.push(T3BatchItemOutcome {
                id: pid.clone(),
                label: proj.title.clone(),
                status: "ok".to_string(),
                detail,
            });
            continue;
        }

        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: format!("project:{}", req.action),
                total,
                completed: idx,
                succeeded,
                skipped,
                failed,
                current_label: proj.title.clone(),
                done: false,
                cancelled: false,
            },
        );

        let res: Result<String, String> = if req.action == "remove" {
            let del_payload = json!({
                "type": "project.delete",
                "projectId": pid,
                "force": req.force_remove
            });
            let sess = rpc.as_mut().unwrap();
            match sess.mutate_project(del_payload.clone()) {
                Ok(_) => Ok("已从 T3 Code 移除".to_string()),
                Err(first_err) => {
                    if first_err.contains("断开") || first_err.contains("读取") || first_err.contains("发送") {
                        if let Ok(new_sess) = T3RpcSession::connect(&t3_home) {
                            *sess = new_sess;
                            sess.mutate_project(del_payload)
                                .map(|_| "已从 T3 Code 移除".to_string())
                        } else {
                            Err(first_err)
                        }
                    } else {
                        Err(first_err)
                    }
                }
            }
        } else {
            let mut payload = json!({
                "type": "project.update",
                "projectId": pid
            });
            if let Some(obj) = payload.as_object_mut() {
                match req.action.as_str() {
                    "archive" => {
                        obj.insert("archived".into(), Value::Bool(true));
                    }
                    "unarchive" => {
                        obj.insert("archived".into(), Value::Bool(false));
                    }
                    "pin" => {
                        obj.insert("pinned".into(), Value::Bool(true));
                    }
                    "unpin" => {
                        obj.insert("pinned".into(), Value::Bool(false));
                    }
                    "update_defaults" => {
                        if let (Some(prov), Some(model)) = (
                            req.default_provider.as_deref().filter(|s| !s.trim().is_empty()),
                            req.default_model.as_deref().filter(|s| !s.trim().is_empty()),
                        ) {
                            obj.insert(
                                "defaultModelSelection".into(),
                                json!({
                                    "instanceId": prov,
                                    "model": model
                                }),
                            );
                        }
                        if let Some(mode) = req
                            .default_thread_env_mode
                            .as_deref()
                            .filter(|s| !s.trim().is_empty())
                        {
                            obj.insert(
                                "defaultThreadEnvMode".into(),
                                Value::String(mode.to_string()),
                            );
                        }
                    }
                    other => return Err(format!("不支持的项目批量操作: {other}")),
                }
            }
            let sess = rpc.as_mut().unwrap();
            match sess.mutate_project(payload.clone()) {
                Ok(_) => Ok("更新成功".to_string()),
                Err(first_err) => {
                    if first_err.contains("断开") || first_err.contains("读取") || first_err.contains("发送") {
                        if let Ok(new_sess) = T3RpcSession::connect(&t3_home) {
                            *sess = new_sess;
                            sess.mutate_project(payload).map(|_| "更新成功".to_string())
                        } else {
                            Err(first_err)
                        }
                    } else {
                        Err(first_err)
                    }
                }
            }
        };

        match res {
            Ok(detail) => {
                succeeded += 1;
                items.push(T3BatchItemOutcome {
                    id: pid.clone(),
                    label: proj.title.clone(),
                    status: "ok".to_string(),
                    detail,
                });
            }
            Err(e) => {
                failed += 1;
                items.push(T3BatchItemOutcome {
                    id: pid.clone(),
                    label: proj.title.clone(),
                    status: "failed".to_string(),
                    detail: e,
                });
            }
        }
    }

    if !req.dry_run {
        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: format!("project:{}", req.action),
                total,
                completed: succeeded + skipped + failed,
                succeeded,
                skipped,
                failed,
                current_label: if cancelled { "已取消" } else { "已完成" }.to_string(),
                done: true,
                cancelled,
            },
        );
    }

    let summary = if req.dry_run {
        format!("预演结果：将处理 {succeeded} 个项目，跳过 {skipped} 个")
    } else if cancelled {
        format!("已中止：成功 {succeeded}，跳过 {skipped}，失败 {failed}")
    } else {
        format!("完成：成功 {succeeded}，跳过 {skipped}，失败 {failed}")
    };

    Ok(T3BatchActionReport {
        op_id,
        action: req.action.clone(),
        dry_run: req.dry_run,
        total,
        succeeded,
        skipped,
        failed,
        cancelled,
        items,
        summary,
    })
}

/// Public entry for T3 Projects Pane & `aipm t3 project-action`:
/// - On `archive`: archives the project AND cascades to archive all non-running,
///   non-subagent threads of that project (recording an exact ID snapshot in `db`
///   when provided so restoring later is lossless).
/// - On `unarchive`: unarchives the project AND restores its snapshotted threads
///   (or falls back to up to 3 most recently updated archived threads if the project
///   currently has 0 active threads).
pub fn run_t3_project_batch(
    db: Option<&crate::db::Database>,
    app: Option<&tauri::AppHandle>,
    req: &T3ProjectBatchRequest,
    ai_pm_projects: &[ProjectRecord],
) -> Result<T3BatchActionReport, String> {
    let pre_overview = if !req.dry_run && matches!(req.action.as_str(), "archive" | "unarchive") {
        get_t3_overview(req.home_override.as_deref(), ai_pm_projects).ok()
    } else {
        None
    };

    let mut report = run_t3_project_batch_core(app, req, ai_pm_projects)?;
    if req.dry_run || !matches!(req.action.as_str(), "archive" | "unarchive") {
        return Ok(report);
    }

    let Some(ref ov) = pre_overview else {
        return Ok(report);
    };
    let proj_by_id: HashMap<&str, &T3ProjectEntry> = ov
        .projects
        .iter()
        .map(|p| (p.project_id.as_str(), p))
        .collect();

    if req.action == "archive" {
        let mut target_tids: Vec<String> = Vec::new();
        let mut tid_to_root: HashMap<String, String> = HashMap::new();
        for item in &report.items {
            if item.status != "ok" && item.detail != "已归档" {
                continue;
            }
            let Some(proj) = proj_by_id.get(item.id.as_str()) else {
                continue;
            };
            for t in &ov.threads {
                if t.project_id == proj.project_id
                    && !t.is_archived
                    && !t.is_subagent
                    && !t.is_running
                {
                    target_tids.push(t.thread_id.clone());
                    tid_to_root.insert(t.thread_id.clone(), proj.workspace_root.clone());
                }
            }
        }
        if !target_tids.is_empty() {
            let t_req = T3ThreadBatchRequest {
                home_override: req.home_override.clone(),
                thread_ids: target_tids,
                action: "archive".to_string(),
                skip_running: true,
                skip_pinned: false,
                dry_run: false,
                text_arg: None,
                replace_with: None,
            };
            if let Ok(t_rep) = run_t3_thread_batch(app, &t_req, ai_pm_projects) {
                let mut ok_by_root: HashMap<String, Vec<String>> = HashMap::new();
                for it in &t_rep.items {
                    if it.status == "ok" {
                        if let Some(root) = tid_to_root.get(&it.id) {
                            ok_by_root.entry(root.clone()).or_default().push(it.id.clone());
                        }
                    }
                }
                if let Some(database) = db {
                    for (root, ids) in &ok_by_root {
                        let _ = database.add_project_t3_archive_snapshot(root, ids);
                    }
                }
                for item in &mut report.items {
                    if let Some(proj) = proj_by_id.get(item.id.as_str()) {
                        if let Some(ids) = ok_by_root.get(&proj.workspace_root) {
                            item.detail = format!("{}（并归档 {} 条线程）", item.detail, ids.len());
                        }
                    }
                }
            }
        }
    } else if req.action == "unarchive" {
        let mut target_tids: Vec<String> = Vec::new();
        for item in &report.items {
            if item.status != "ok" {
                continue;
            }
            let Some(proj) = proj_by_id.get(item.id.as_str()) else {
                continue;
            };
            let snap = db
                .and_then(|d| d.peek_project_t3_archive_snapshot(&proj.workspace_root).ok())
                .unwrap_or_default();
            let chosen = select_t3_threads_to_unarchive(ov, proj, &snap);
            target_tids.extend(chosen);
        }
        if !target_tids.is_empty() {
            let t_req = T3ThreadBatchRequest {
                home_override: req.home_override.clone(),
                thread_ids: target_tids,
                action: "unarchive".to_string(),
                skip_running: true,
                skip_pinned: false,
                dry_run: false,
                text_arg: None,
                replace_with: None,
            };
            if let Ok(t_rep) = run_t3_thread_batch(app, &t_req, ai_pm_projects) {
                if let Some(d) = db {
                    for it in t_rep.items.iter().filter(|it|it.status=="ok") {
                        if let Some(thread) = ov.threads.iter().find(|t|t.thread_id==it.id) {
                            d.consume_project_t3_archive_snapshot_ids(&thread.workspace_root, std::slice::from_ref(&it.id))?;
                        }
                    }
                    let restored_wm_ids: Vec<String> = t_rep
                        .items
                        .iter()
                        .filter(|it| it.status == "ok")
                        .map(|it| format!("t3:{}", it.id))
                        .collect();
                    if !restored_wm_ids.is_empty() {
                        let now_iso = Utc::now().to_rfc3339();
                        let _ = d.mark_agent_sessions_read(&restored_wm_ids, &now_iso);
                    }
                }
            }
        }
    }

    Ok(report)
}

/// Select archived non-subagent T3 thread IDs to unarchive when restoring a project:
/// - If a snapshot of exact previously-archived thread IDs exists, return those that are
///   still archived (zero pollution of older historical archives).
/// - Otherwise, if the project currently has 0 active threads, fall back to at most 3
///   most recently updated archived non-subagent threads so the project isn't an empty shell.
fn select_t3_threads_to_unarchive(
    ov: &T3Overview,
    proj: &T3ProjectEntry,
    snap_ids: &[String],
) -> Vec<String> {
    let ids: HashSet<_> = snap_ids.iter().collect();
    ov.threads.iter().filter(|t| t.project_id == proj.project_id && (t.is_archived || t.is_settled)
        && !t.is_running && ids.contains(&t.thread_id)).map(|t| t.thread_id.clone()).collect()
}

pub fn run_t3_import_projects(
    app: Option<&tauri::AppHandle>,
    req: &T3ImportProjectsRequest,
    ai_pm_projects: &[ProjectRecord],
) -> Result<T3BatchActionReport, String> {
    if req.items.is_empty() {
        return Err("请至少选择一个待导入的项目".to_string());
    }

    let overview = get_t3_overview(req.home_override.as_deref(), ai_pm_projects)?;
    let existing_keys: HashSet<String> = overview
        .projects
        .iter()
        .map(|p| path_key(&p.workspace_root))
        .collect();

    let op_id = Uuid::new_v4().to_string();
    let t3_home = resolve_t3_home(req.home_override.as_deref());
    let total = req.items.len();

    let cli = if !req.dry_run {
        if !overview.env.server_online {
            return Err("T3 Code 服务当前离线，请先点击「一键拉起 T3 Code」".to_string());
        }
        reset_cancel_flag();
        Some(require_t3_cli(&t3_home)?)
    } else {
        None
    };

    let mut items = Vec::with_capacity(total);
    let mut succeeded = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;
    let mut cancelled = false;
    let home_str = t3_home.to_string_lossy().to_string();

    for (idx, item) in req.items.iter().enumerate() {
        if !req.dry_run && is_cancelled() {
            cancelled = true;
            break;
        }
        let norm = normalize_display_path(&item.path);
        let label = item
            .title
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| norm.clone());

        if existing_keys.contains(&path_key(&norm)) {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: norm,
                label,
                status: "skipped".to_string(),
                detail: "已在 T3 Code 中注册".to_string(),
            });
            continue;
        }
        if !Path::new(&norm).is_dir() {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: norm,
                label,
                status: "skipped".to_string(),
                detail: "本地目录不存在".to_string(),
            });
            continue;
        }

        if req.dry_run {
            succeeded += 1;
            items.push(T3BatchItemOutcome {
                id: norm.clone(),
                label,
                status: "ok".to_string(),
                detail: format!("将注册目录到 T3 Code：{norm}"),
            });
            continue;
        }

        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: "project:import".to_string(),
                total,
                completed: idx,
                succeeded,
                skipped,
                failed,
                current_label: label.clone(),
                done: false,
                cancelled: false,
            },
        );

        let mut args: Vec<String> = vec![
            "project".into(),
            "add".into(),
            "--base-dir".into(),
            home_str.clone(),
        ];
        if let Some(t) = item.title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            args.push("--title".into());
            args.push(t.to_string());
        }
        args.push(norm.clone());
        let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();

        match run_t3_cli_raw(cli.as_ref().unwrap(), &t3_home, &arg_refs, None) {
            Ok(out) if out.status.success() => {
                succeeded += 1;
                items.push(T3BatchItemOutcome {
                    id: norm,
                    label,
                    status: "ok".to_string(),
                    detail: "已成功注册到 T3 Code".to_string(),
                });
            }
            Ok(out) => {
                failed += 1;
                let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                items.push(T3BatchItemOutcome {
                    id: norm,
                    label,
                    status: "failed".to_string(),
                    detail: if err.is_empty() {
                        String::from_utf8_lossy(&out.stdout).trim().to_string()
                    } else {
                        err
                    },
                });
            }
            Err(e) => {
                failed += 1;
                items.push(T3BatchItemOutcome {
                    id: norm,
                    label,
                    status: "failed".to_string(),
                    detail: e,
                });
            }
        }
    }

    if !req.dry_run {
        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: "project:import".to_string(),
                total,
                completed: succeeded + skipped + failed,
                succeeded,
                skipped,
                failed,
                current_label: if cancelled { "已取消" } else { "已完成" }.to_string(),
                done: true,
                cancelled,
            },
        );
    }

    let summary = if req.dry_run {
        format!("预演结果：将导入 {succeeded} 个项目到 T3 Code，跳过 {skipped} 个")
    } else {
        format!("导入完成：成功 {succeeded}，跳过 {skipped}，失败 {failed}")
    };

    Ok(T3BatchActionReport {
        op_id,
        action: "import_projects".to_string(),
        dry_run: req.dry_run,
        total,
        succeeded,
        skipped,
        failed,
        cancelled,
        items,
        summary,
    })
}

// ============================================================================
// 4. Worktree Scanner & Safe Cleanup
// ============================================================================

fn dir_size_bounded(root: &Path, max_entries: usize) -> u64 {
    let mut total = 0u64;
    let mut stack = vec![root.to_path_buf()];
    let mut visited = 0usize;
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            visited += 1;
            if visited > max_entries {
                return total;
            }
            let p = entry.path();
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    total = total.saturating_add(meta.len());
                } else if meta.is_dir() && !meta.file_type().is_symlink() {
                    stack.push(p);
                }
            }
        }
    }
    total
}

fn probe_git_worktree_safety(dir: &Path) -> (Option<String>, u32, u32, Option<String>) {
    let mut branch: Option<String> = None;
    let mut dirty_count: u32 = 0;
    let mut unpushed_count: u32 = 0;
    let mut parent_repo: Option<String> = None;

    // Detect parent repo via .git file `gitdir: .../.git/worktrees/<name>`
    let dot_git = dir.join(".git");
    if dot_git.is_file() {
        if let Ok(txt) = fs::read_to_string(&dot_git) {
            if let Some(gitdir_line) = txt.lines().find(|l| l.trim().starts_with("gitdir:")) {
                let raw = gitdir_line.trim().trim_start_matches("gitdir:").trim();
                let gd_path = PathBuf::from(raw);
                // Walk up from .git/worktrees/<name> -> repo root
                if let Some(worktrees_dir) = gd_path.parent() {
                    if let Some(dot_git_dir) = worktrees_dir.parent() {
                        if let Some(repo_root) = dot_git_dir.parent() {
                            if repo_root.is_dir() {
                                parent_repo =
                                    Some(normalize_display_path(&repo_root.to_string_lossy()));
                            }
                        }
                    }
                }
            }
        }
    }

    let mut status_cmd = Command::new("git");
    #[cfg(windows)]
    status_cmd.creation_flags(CREATE_NO_WINDOW);
    if let Ok(out) = status_cmd
        .args(["status", "--porcelain=v1", "-b"])
        .current_dir(dir)
        .output()
    {
        if out.status.success() {
            let stdout = String::from_utf8_lossy(&out.stdout);
            for (idx, line) in stdout.lines().enumerate() {
                if idx == 0 && line.starts_with("## ") {
                    let b = line
                        .trim_start_matches("## ")
                        .split("...")
                        .next()
                        .unwrap_or("")
                        .trim();
                    if !b.is_empty() && b != "HEAD (no branch)" {
                        branch = Some(b.to_string());
                    }
                } else if !line.trim().is_empty() {
                    dirty_count += 1;
                }
            }
        }
    }

    let mut rev_cmd = Command::new("git");
    #[cfg(windows)]
    rev_cmd.creation_flags(CREATE_NO_WINDOW);
    if let Ok(out) = rev_cmd
        .args(["rev-list", "--count", "@{u}..HEAD"])
        .current_dir(dir)
        .output()
    {
        if out.status.success() {
            if let Ok(n) = String::from_utf8_lossy(&out.stdout).trim().parse::<u32>() {
                unpushed_count = n;
            }
        }
    }

    (branch, dirty_count, unpushed_count, parent_repo)
}

pub fn scan_t3_worktrees(
    home_override: Option<&str>,
    ai_pm_projects: &[ProjectRecord],
) -> Result<T3WorktreeScanReport, String> {
    let t3_home = resolve_t3_home(home_override);
    let worktrees_dir = t3_home.join("worktrees");
    let overview = get_t3_overview(home_override, ai_pm_projects)?;

    let mut thread_by_wt: HashMap<String, &T3ThreadEntry> = HashMap::new();
    for t in &overview.threads {
        if let Some(ref wt) = t.worktree_path {
            let key = path_key(wt);
            // Prefer non-archived thread if multiple reference same path
            let replace = match thread_by_wt.get(&key) {
                None => true,
                Some(prev) => prev.is_archived && !t.is_archived,
            };
            if replace {
                thread_by_wt.insert(key, t);
            }
        }
    }

    let mut candidate_dirs: Vec<(PathBuf, bool)> = Vec::new();
    let mut seen_keys: HashSet<String> = HashSet::new();

    if worktrees_dir.is_dir() {
        if let Ok(entries) = fs::read_dir(&worktrees_dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    // Check if nested `<project-slug>/<worktree-name>` or direct `<worktree-name>`
                    if p.join(".git").exists() {
                        let k = path_key(&p.to_string_lossy());
                        if seen_keys.insert(k) {
                            candidate_dirs.push((p, true));
                        }
                    } else if let Ok(sub_entries) = fs::read_dir(&p) {
                        let mut found_child = false;
                        for sub in sub_entries.flatten() {
                            let sp = sub.path();
                            if sp.is_dir() {
                                found_child = true;
                                let k = path_key(&sp.to_string_lossy());
                                if seen_keys.insert(k) {
                                    candidate_dirs.push((sp, true));
                                }
                            }
                        }
                        if !found_child {
                            let k = path_key(&p.to_string_lossy());
                            if seen_keys.insert(k) {
                                candidate_dirs.push((p, true));
                            }
                        }
                    }
                }
            }
        }
    }

    // Also include any on-disk worktrees referenced by T3 threads outside ~/.t3/worktrees
    for t in &overview.threads {
        if let Some(ref wt) = t.worktree_path {
            let p = PathBuf::from(wt);
            if p.is_dir() && p.join(".git").is_file() {
                let k = path_key(wt);
                if seen_keys.insert(k) {
                    let inside = fs::canonicalize(&p)
                        .ok()
                        .zip(fs::canonicalize(&worktrees_dir).ok())
                        .map(|(a, b)| a.starts_with(b))
                        .unwrap_or(false);
                    candidate_dirs.push((p, inside));
                }
            }
        }
    }

    use rayon::prelude::*;

    let mut entries: Vec<T3WorktreeEntry> = candidate_dirs
        .into_par_iter()
        .map(|(dir, inside_t3)| {
            let display_path = normalize_display_path(&dir.to_string_lossy());
            let pkey = path_key(&display_path);
            let name = dir
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(&display_path)
                .to_string();

            let linked = thread_by_wt.get(&pkey).copied();
            let status = match linked {
                Some(t) if !t.is_archived => "active",
                Some(_) => "archived_only",
                None => "orphan",
            };

            let (branch, dirty_count, unpushed_count, parent_repo_path) =
                probe_git_worktree_safety(&dir);
            let disk_bytes = dir_size_bounded(&dir, 40_000);
            let modified_at = fs::metadata(&dir)
                .and_then(|m| m.modified())
                .ok()
                .map(|st| DateTime::<Utc>::from(st).to_rfc3339());

            let mut reasons = Vec::new();
            if status == "active" {
                reasons.push("关联活跃会话".to_string());
            }
            if dirty_count > 0 {
                reasons.push(format!("{dirty_count} 项未提交改动"));
            }
            if unpushed_count > 0 {
                reasons.push(format!("{unpushed_count} 个未推送提交"));
            }
            let locked_by_safety = !reasons.is_empty();
            let safety_reason = if reasons.is_empty() {
                None
            } else {
                Some(reasons.join(" · "))
            };

            T3WorktreeEntry {
                path: display_path,
                name,
                parent_repo_path,
                branch,
                status: status.to_string(),
                linked_thread_id: linked.map(|t| t.thread_id.clone()),
                linked_thread_title: linked.map(|t| t.title.clone()),
                dirty_count,
                unpushed_count,
                disk_bytes,
                modified_at,
                locked_by_safety,
                safety_reason,
                inside_t3_worktrees: inside_t3,
            }
        })
        .collect();

    let mut total_bytes = 0u64;
    let mut orphan_count = 0usize;
    let mut orphan_bytes = 0u64;
    let mut dirty_or_unpushed_count = 0usize;
    for e in &entries {
        total_bytes = total_bytes.saturating_add(e.disk_bytes);
        if e.status == "orphan" || e.status == "archived_only" {
            orphan_count += 1;
            orphan_bytes = orphan_bytes.saturating_add(e.disk_bytes);
        }
        if e.dirty_count > 0 || e.unpushed_count > 0 {
            dirty_or_unpushed_count += 1;
        }
    }

    entries.sort_by(|a, b| {
        let rank = |s: &str| match s {
            "orphan" => 0,
            "archived_only" => 1,
            _ => 2,
        };
        rank(&a.status)
            .cmp(&rank(&b.status))
            .then_with(|| b.disk_bytes.cmp(&a.disk_bytes))
    });

    Ok(T3WorktreeScanReport {
        worktrees_dir: normalize_display_path(&worktrees_dir.to_string_lossy()),
        entries,
        total_bytes,
        orphan_count,
        orphan_bytes,
        dirty_or_unpushed_count,
    })
}

#[cfg(windows)]
fn send_path_to_recycle_bin(path: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    const FO_DELETE: u32 = 3;
    const FOF_SILENT: u16 = 0x0004;
    const FOF_NOCONFIRMATION: u16 = 0x0010;
    const FOF_ALLOWUNDO: u16 = 0x0040;
    const FOF_NOERRORUI: u16 = 0x0400;

    #[repr(C)]
    struct ShFileOpStructW {
        hwnd: *mut std::ffi::c_void,
        w_func: u32,
        p_from: *const u16,
        p_to: *const u16,
        f_flags: u16,
        f_any_operations_aborted: i32,
        h_name_mappings: *mut std::ffi::c_void,
        lpsz_progress_title: *const u16,
    }

    #[link(name = "shell32")]
    extern "system" {
        fn SHFileOperationW(lp_file_op: *mut ShFileOpStructW) -> i32;
    }

    let path_str = path.to_string_lossy();
    let clean = path_str.strip_prefix(r"\\?\").unwrap_or(&path_str);
    let wide: Vec<u16> = std::ffi::OsStr::new(clean)
        .encode_wide()
        .chain(std::iter::once(0))
        .chain(std::iter::once(0))
        .collect();

    let mut op = ShFileOpStructW {
        hwnd: std::ptr::null_mut(),
        w_func: FO_DELETE,
        p_from: wide.as_ptr(),
        p_to: std::ptr::null(),
        f_flags: FOF_SILENT | FOF_NOCONFIRMATION | FOF_ALLOWUNDO | FOF_NOERRORUI,
        f_any_operations_aborted: 0,
        h_name_mappings: std::ptr::null_mut(),
        lpsz_progress_title: std::ptr::null(),
    };

    let code = unsafe { SHFileOperationW(&mut op) };
    if code != 0 || op.f_any_operations_aborted != 0 {
        return Err(format!("移入 Windows 回收站失败 (code={code})"));
    }
    Ok(())
}

#[cfg(not(windows))]
fn send_path_to_recycle_bin(path: &Path) -> Result<(), String> {
    fs::remove_dir_all(path).map_err(|e| format!("删除目录失败: {e}"))
}

pub fn clean_t3_worktrees(
    app: Option<&tauri::AppHandle>,
    req: &T3WorktreeCleanRequest,
    ai_pm_projects: &[ProjectRecord],
) -> Result<T3BatchActionReport, String> {
    if req.paths.is_empty() {
        return Err("请至少选择一个 Worktree 目录".to_string());
    }

    let scan = scan_t3_worktrees(req.home_override.as_deref(), ai_pm_projects)?;
    let entry_map: HashMap<String, T3WorktreeEntry> = scan
        .entries
        .into_iter()
        .map(|e| (path_key(&e.path), e))
        .collect();

    let t3_home = resolve_t3_home(req.home_override.as_deref());
    let worktrees_root = fs::canonicalize(t3_home.join("worktrees")).ok();

    let op_id = Uuid::new_v4().to_string();
    let total = req.paths.len();
    if !req.dry_run {
        reset_cancel_flag();
    }

    let mut items = Vec::with_capacity(total);
    let mut succeeded = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;
    let mut cancelled = false;
    let mut repos_to_prune: HashSet<String> = HashSet::new();

    for (idx, raw_path) in req.paths.iter().enumerate() {
        if !req.dry_run && is_cancelled() {
            cancelled = true;
            break;
        }
        let pkey = path_key(raw_path);
        let Some(entry) = entry_map.get(&pkey) else {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: raw_path.clone(),
                label: raw_path.clone(),
                status: "skipped".to_string(),
                detail: "未在当前 Worktree 扫描结果中".to_string(),
            });
            continue;
        };

        // Strict path containment safety check
        let target_path = PathBuf::from(&entry.path);
        let canon = match fs::canonicalize(&target_path) {
            Ok(c) => c,
            Err(_) => {
                skipped += 1;
                items.push(T3BatchItemOutcome {
                    id: entry.path.clone(),
                    label: entry.name.clone(),
                    status: "skipped".to_string(),
                    detail: "目录已不存在".to_string(),
                });
                continue;
            }
        };

        let is_inside_worktrees = worktrees_root
            .as_ref()
            .map(|root| canon.starts_with(root) && canon != *root)
            .unwrap_or(false);
        let is_verified_linked_worktree = target_path.join(".git").is_file();

        if !is_inside_worktrees && !is_verified_linked_worktree {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: entry.path.clone(),
                label: entry.name.clone(),
                status: "skipped".to_string(),
                detail: "安全拦截：非 ~/.t3/worktrees 子目录且非 Git linked worktree".to_string(),
            });
            continue;
        }

        if entry.locked_by_safety && !req.force_dirty {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: entry.path.clone(),
                label: entry.name.clone(),
                status: "skipped".to_string(),
                detail: format!(
                    "安全锁定：{}",
                    entry
                        .safety_reason
                        .as_deref()
                        .unwrap_or("存在风险状态")
                ),
            });
            continue;
        }

        if req.dry_run {
            succeeded += 1;
            let mode_str = if req.use_recycle_bin {
                "移入 Windows 回收站"
            } else {
                "彻底删除"
            };
            items.push(T3BatchItemOutcome {
                id: entry.path.clone(),
                label: entry.name.clone(),
                status: "ok".to_string(),
                detail: format!("将{mode_str}（{:.1} MB）", entry.disk_bytes as f64 / 1_048_576.0),
            });
            continue;
        }

        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: "worktree:clean".to_string(),
                total,
                completed: idx,
                succeeded,
                skipped,
                failed,
                current_label: entry.name.clone(),
                done: false,
                cancelled: false,
            },
        );

        let remove_res = if req.use_recycle_bin {
            send_path_to_recycle_bin(&target_path)
        } else {
            fs::remove_dir_all(&target_path).map_err(|e| format!("彻底删除目录失败: {e}"))
        };

        match remove_res {
            Ok(()) => {
                succeeded += 1;
                if let Some(ref repo) = entry.parent_repo_path {
                    repos_to_prune.insert(repo.clone());
                }
                items.push(T3BatchItemOutcome {
                    id: entry.path.clone(),
                    label: entry.name.clone(),
                    status: "ok".to_string(),
                    detail: if req.use_recycle_bin {
                        "已移入回收站".to_string()
                    } else {
                        "已彻底删除".to_string()
                    },
                });
            }
            Err(e) => {
                failed += 1;
                items.push(T3BatchItemOutcome {
                    id: entry.path.clone(),
                    label: entry.name.clone(),
                    status: "failed".to_string(),
                    detail: e,
                });
            }
        }
    }

    // Prune stale git worktree metadata on parent repos
    if !req.dry_run {
        for repo in repos_to_prune {
            let mut cmd = Command::new("git");
            #[cfg(windows)]
            cmd.creation_flags(CREATE_NO_WINDOW);
            let _ = cmd.args(["worktree", "prune"]).current_dir(repo).output();
        }
        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: "worktree:clean".to_string(),
                total,
                completed: succeeded + skipped + failed,
                succeeded,
                skipped,
                failed,
                current_label: if cancelled { "已取消" } else { "已完成" }.to_string(),
                done: true,
                cancelled,
            },
        );
    }

    let summary = if req.dry_run {
        format!("预演结果：将清理 {succeeded} 个 Worktree，安全跳过 {skipped} 个")
    } else {
        format!("清理完成：成功 {succeeded}，跳过 {skipped}，失败 {failed}")
    };

    Ok(T3BatchActionReport {
        op_id,
        action: "clean_worktrees".to_string(),
        dry_run: req.dry_run,
        total,
        succeeded,
        skipped,
        failed,
        cancelled,
        items,
        summary,
    })
}

// ============================================================================
// 5. Cross-Tool Session Scanner & Smart Hybrid Migration
// ============================================================================

fn collect_existing_t3_provider_sessions(t3_home: &Path) -> HashSet<String> {
    let mut set = HashSet::new();
    let Ok(conn) = open_state_db_readonly(t3_home) else {
        return set;
    };
    if table_exists(&conn, "orchestration_v2_projection_provider_sessions") {
        if let Ok(mut stmt) =
            conn.prepare("SELECT provider_session_id FROM orchestration_v2_projection_provider_sessions")
        {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                for id in rows.flatten() {
                    set.insert(id);
                }
            }
        }
    }
    if table_exists(&conn, "projection_thread_sessions") {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT provider_session_id FROM projection_thread_sessions WHERE provider_session_id IS NOT NULL",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                for id in rows.flatten() {
                    set.insert(id);
                }
            }
        }
    }
    set
}

fn extract_text_from_content(val: &Value) -> String {
    if let Some(s) = val.as_str() {
        return s.trim().to_string();
    }
    if let Some(arr) = val.as_array() {
        let mut parts = Vec::new();
        for item in arr {
            if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                let trimmed = t.trim();
                if !trimmed.is_empty() {
                    parts.push(trimmed.to_string());
                }
            } else if let Some(t) = item.get("input_text").and_then(|v| v.as_str()) {
                let trimmed = t.trim();
                if !trimmed.is_empty() {
                    parts.push(trimmed.to_string());
                }
            }
        }
        return parts.join("\n");
    }
    String::new()
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (i, ch) in s.chars().enumerate() {
        if i >= max_chars {
            out.push_str("...");
            break;
        }
        out.push(ch);
    }
    out
}

fn scan_claude_jsonl_sessions(
    home: &Path,
    existing_t3_sids: &HashSet<String>,
    t3_proj_by_key: &HashMap<String, (String, String)>,
) -> Vec<ExternalSessionItem> {
    let root = home.join(".claude").join("projects");
    if !root.is_dir() {
        return Vec::new();
    }

    let mut files: Vec<(PathBuf, i64)> = Vec::new();
    if let Ok(proj_dirs) = fs::read_dir(&root) {
        for pd in proj_dirs.flatten() {
            let p = pd.path();
            if !p.is_dir() {
                continue;
            }
            if let Ok(entries) = fs::read_dir(&p) {
                for entry in entries.flatten() {
                    let fp = entry.path();
                    if fp.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                        let mtime = entry
                            .metadata()
                            .and_then(|m| m.modified())
                            .ok()
                            .and_then(|st| st.duration_since(UNIX_EPOCH).ok())
                            .map(|d| d.as_secs() as i64)
                            .unwrap_or(0);
                        files.push((fp, mtime));
                    }
                }
            }
        }
    }

    files.sort_by_key(|f| std::cmp::Reverse(f.1));
    files.truncate(120);

    let mut out = Vec::new();
    for (fp, mtime) in files {
        let Ok(file) = File::open(&fp) else {
            continue;
        };
        let reader = BufReader::new(file);
        let mut session_id = fp
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();
        let mut cwd: Option<String> = None;
        let mut first_user: Option<String> = None;
        let mut last_msg: Option<String> = None;
        let mut turn_count = 0usize;

        for line in reader.lines().take(500).map_while(Result::ok) {
            let Ok(v) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if cwd.is_none() {
                if let Some(c) = v.get("cwd").and_then(|x| x.as_str()) {
                    if !c.trim().is_empty() {
                        cwd = Some(normalize_display_path(c));
                    }
                }
            }
            if let Some(sid) = v.get("sessionId").and_then(|x| x.as_str()) {
                if !sid.is_empty() {
                    session_id = sid.to_string();
                }
            }
            let kind = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
            if kind == "user" || kind == "assistant" {
                let text = v
                    .get("message")
                    .and_then(|m| m.get("content"))
                    .map(extract_text_from_content)
                    .unwrap_or_default();
                if !text.is_empty() {
                    turn_count += 1;
                    if kind == "user" && first_user.is_none() {
                        first_user = Some(truncate_chars(text.lines().next().unwrap_or(&text), 80));
                    }
                    last_msg = Some(truncate_chars(&text, 140));
                }
            }
        }

        if turn_count == 0 {
            continue;
        }
        let matched = cwd
            .as_deref()
            .and_then(|c| t3_proj_by_key.get(&path_key(c)));
        let updated_at = DateTime::<Utc>::from_timestamp(mtime, 0).map(|dt| dt.to_rfc3339());
        let title = first_user.unwrap_or_else(|| format!("Claude 会话 {}", &session_id[..session_id.len().min(8)]));

        out.push(ExternalSessionItem {
            uid: format!("claude:{session_id}"),
            source: "claude".to_string(),
            session_id: session_id.clone(),
            title,
            preview: last_msg.unwrap_or_default(),
            cwd,
            file_path: Some(normalize_display_path(&fp.to_string_lossy())),
            turn_count,
            updated_at,
            updated_ts: Some(mtime),
            already_in_t3: existing_t3_sids.contains(&session_id),
            matched_t3_project_id: matched.map(|(id, _)| id.clone()),
            matched_t3_project_title: matched.map(|(_, t)| t.clone()),
            native_resume_candidate: true,
        });
    }
    out
}

fn scan_codex_jsonl_sessions(
    home: &Path,
    existing_t3_sids: &HashSet<String>,
    t3_proj_by_key: &HashMap<String, (String, String)>,
) -> Vec<ExternalSessionItem> {
    let codex_home = std::env::var("CODEX_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| home.join(".codex"));
    let root = codex_home.join("sessions");
    if !root.is_dir() {
        return Vec::new();
    }

    let mut files: Vec<(PathBuf, i64)> = Vec::new();
    let mut stack = vec![root];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                stack.push(p);
            } else if p.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                let mtime = entry
                    .metadata()
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|st| st.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_secs() as i64)
                    .unwrap_or(0);
                files.push((p, mtime));
            }
        }
    }

    files.sort_by_key(|f| std::cmp::Reverse(f.1));
    files.truncate(120);

    let mut out = Vec::new();
    for (fp, mtime) in files {
        let Ok(file) = File::open(&fp) else {
            continue;
        };
        let reader = BufReader::new(file);
        let mut session_id = fp
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();
        let mut cwd: Option<String> = None;
        let mut first_user: Option<String> = None;
        let mut last_msg: Option<String> = None;
        let mut turn_count = 0usize;

        for line in reader.lines().take(500).map_while(Result::ok) {
            let Ok(v) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let kind = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
            if kind == "session_meta" {
                if let Some(payload) = v.get("payload") {
                    if let Some(id) = payload.get("id").and_then(|x| x.as_str()) {
                        session_id = id.to_string();
                    }
                    if let Some(c) = payload.get("cwd").and_then(|x| x.as_str()) {
                        if !c.trim().is_empty() {
                            cwd = Some(normalize_display_path(c));
                        }
                    }
                }
            } else if kind == "response_item" || kind == "event_msg" {
                let payload = v.get("payload").unwrap_or(&Value::Null);
                let role = payload.get("role").and_then(|x| x.as_str()).unwrap_or("");
                let text = payload
                    .get("content")
                    .map(extract_text_from_content)
                    .or_else(|| {
                        payload
                            .get("message")
                            .and_then(|m| m.as_str())
                            .map(|s| s.to_string())
                    })
                    .unwrap_or_default();
                if !text.is_empty() && (role == "user" || role == "assistant" || kind == "event_msg")
                {
                    turn_count += 1;
                    if first_user.is_none() {
                        first_user = Some(truncate_chars(text.lines().next().unwrap_or(&text), 80));
                    }
                    last_msg = Some(truncate_chars(&text, 140));
                }
            }
        }

        if turn_count == 0 {
            continue;
        }
        let matched = cwd
            .as_deref()
            .and_then(|c| t3_proj_by_key.get(&path_key(c)));
        let updated_at = DateTime::<Utc>::from_timestamp(mtime, 0).map(|dt| dt.to_rfc3339());
        let title = first_user
            .unwrap_or_else(|| format!("Codex 会话 {}", &session_id[..session_id.len().min(8)]));

        out.push(ExternalSessionItem {
            uid: format!("codex:{session_id}"),
            source: "codex".to_string(),
            session_id: session_id.clone(),
            title,
            preview: last_msg.unwrap_or_default(),
            cwd,
            file_path: Some(normalize_display_path(&fp.to_string_lossy())),
            turn_count,
            updated_at,
            updated_ts: Some(mtime),
            already_in_t3: existing_t3_sids.contains(&session_id),
            matched_t3_project_id: matched.map(|(id, _)| id.clone()),
            matched_t3_project_title: matched.map(|(_, t)| t.clone()),
            native_resume_candidate: true,
        });
    }
    out
}

pub fn scan_external_sessions_for_t3(
    home_override: Option<&str>,
    ai_pm_projects: &[ProjectRecord],
) -> Result<Vec<ExternalSessionItem>, String> {
    let t3_home = resolve_t3_home(home_override);
    let overview = get_t3_overview(home_override, ai_pm_projects)?;
    let existing_t3_sids = collect_existing_t3_provider_sessions(&t3_home);
    let t3_proj_by_key: HashMap<String, (String, String)> = overview
        .projects
        .iter()
        .map(|p| {
            (
                path_key(&p.workspace_root),
                (p.project_id.clone(), p.title.clone()),
            )
        })
        .collect();

    let Some(home) = dirs::home_dir() else {
        return Ok(Vec::new());
    };

    let mut all = Vec::new();
    all.extend(scan_claude_jsonl_sessions(
        &home,
        &existing_t3_sids,
        &t3_proj_by_key,
    ));
    all.extend(scan_codex_jsonl_sessions(
        &home,
        &existing_t3_sids,
        &t3_proj_by_key,
    ));

    // Reuse existing Antigravity session discovery
    for agy in antigravity::list_agy_sessions(true) {
        let cwd = agy
            .cwd
            .clone()
            .or_else(|| agy.workspaces.first().cloned())
            .map(|c| normalize_display_path(&c));
        let matched = cwd
            .as_deref()
            .and_then(|c| t3_proj_by_key.get(&path_key(c)));
        all.push(ExternalSessionItem {
            uid: format!("antigravity:{}", agy.id),
            source: "antigravity".to_string(),
            session_id: agy.id.clone(),
            title: agy.name,
            preview: agy.preview,
            cwd,
            file_path: None,
            turn_count: agy.step_count as usize,
            updated_at: agy.updated_at,
            updated_ts: agy.updated_ts,
            already_in_t3: existing_t3_sids.contains(&agy.id),
            matched_t3_project_id: matched.map(|(id, _)| id.clone()),
            matched_t3_project_title: matched.map(|(_, t)| t.clone()),
            native_resume_candidate: false,
        });
    }

    all.sort_by_key(|a| std::cmp::Reverse(a.updated_ts.unwrap_or(0)));
    Ok(all)
}

fn extract_recent_turns_from_jsonl(file_path: &Path, source: &str, max_turns: usize) -> Vec<(String, String)> {
    let Ok(file) = File::open(file_path) else {
        return Vec::new();
    };
    let reader = BufReader::new(file);
    let mut turns: Vec<(String, String)> = Vec::new();

    for line in reader.lines().map_while(Result::ok) {
        let Ok(v) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if source == "claude" {
            let kind = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
            if kind == "user" || kind == "assistant" {
                let text = v
                    .get("message")
                    .and_then(|m| m.get("content"))
                    .map(extract_text_from_content)
                    .unwrap_or_default();
                if !text.is_empty() {
                    turns.push((kind.to_string(), truncate_chars(&text, 600)));
                }
            }
        } else if source == "codex" {
            let kind = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
            if kind == "response_item" {
                let payload = v.get("payload").unwrap_or(&Value::Null);
                let role = payload.get("role").and_then(|x| x.as_str()).unwrap_or("");
                if role == "user" || role == "assistant" {
                    let text = payload
                        .get("content")
                        .map(extract_text_from_content)
                        .unwrap_or_default();
                    if !text.is_empty() {
                        turns.push((role.to_string(), truncate_chars(&text, 600)));
                    }
                }
            }
        }
    }

    let keep = max_turns.clamp(1, 30);
    if turns.len() > keep {
        turns.split_off(turns.len() - keep)
    } else {
        turns
    }
}

pub fn build_handoff_markdown(
    item: &ExternalSessionItem,
    recent_turns: &[(String, String)],
) -> String {
    let mut md = String::new();
    md.push_str("# 历史会话交接上下文（由 AI 项目管理器导入）\n\n");
    md.push_str(&format!("- **来源工具**：`{}`\n", item.source));
    md.push_str(&format!("- **原会话 ID**：`{}`\n", item.session_id));
    md.push_str(&format!("- **原会话标题**：{}\n", item.title));
    if let Some(ref cwd) = item.cwd {
        md.push_str(&format!("- **原工作目录**：`{cwd}`\n"));
    }
    if let Some(ref ts) = item.updated_at {
        md.push_str(&format!("- **最后活跃时间**：{ts}\n"));
    }
    md.push_str("\n## 最近核心对话摘录\n\n");
    if recent_turns.is_empty() {
        if !item.preview.trim().is_empty() {
            md.push_str(&format!("> {}\n\n", item.preview.trim()));
        } else {
            md.push_str("_（无详细消息摘录，请基于工作目录继续）_\n\n");
        }
    } else {
        for (idx, (role, content)) in recent_turns.iter().enumerate() {
            let role_label = if role == "user" { "用户" } else { "助手" };
            md.push_str(&format!("### {}. {}\n{}\n\n", idx + 1, role_label, content));
        }
    }
    md.push_str("---\n请先确认已理解上述交接背景，简要总结当前进度，然后等待我发出下一步指令。\n");
    md
}

pub fn plan_t3_session_migration(
    req: &T3MigrationPlanRequest,
    ai_pm_projects: &[ProjectRecord],
) -> Result<Vec<T3MigrationPlanItem>, String> {
    if req.session_uids.is_empty() {
        return Err("请至少选择一条外部会话进行迁移规划".to_string());
    }
    let all = scan_external_sessions_for_t3(req.home_override.as_deref(), ai_pm_projects)?;
    let by_uid: HashMap<String, ExternalSessionItem> =
        all.into_iter().map(|s| (s.uid.clone(), s)).collect();

    let mut plan = Vec::new();
    for uid in &req.session_uids {
        let Some(item) = by_uid.get(uid) else {
            continue;
        };
        let turns = item
            .file_path
            .as_deref()
            .map(|fp| extract_recent_turns_from_jsonl(Path::new(fp), &item.source, req.max_turns))
            .unwrap_or_default();
        let handoff_markdown = build_handoff_markdown(item, &turns);
        let char_count = handoff_markdown.chars().count();

        let (strategy, strategy_reason) = if !req.prefer_handoff_only && item.native_resume_candidate
        {
            (
                "native_resume_or_handoff".to_string(),
                format!(
                    "优先尝试通过 T3 RPC 关联原 {} 会话；若当前 T3 版本不支持直挂，则自动降级为结构化交接上下文导入",
                    item.source
                ),
            )
        } else {
            (
                "structured_handoff".to_string(),
                "通过官方通道在目标 T3 项目新建会话并注入精简交接上下文（零 SQLite 风险）".to_string(),
            )
        };

        let target_project_title = item
            .matched_t3_project_title
            .clone()
            .unwrap_or_else(|| {
                item.cwd
                    .as_deref()
                    .and_then(|c| Path::new(c).file_name().and_then(|s| s.to_str()))
                    .map(|s| format!("{s}（将自动创建项目）"))
                    .unwrap_or_else(|| "无工作目录（无法自动匹配）".to_string())
            });

        plan.push(T3MigrationPlanItem {
            uid: item.uid.clone(),
            source: item.source.clone(),
            session_id: item.session_id.clone(),
            title: item.title.clone(),
            cwd: item.cwd.clone(),
            target_project_id: item.matched_t3_project_id.clone(),
            target_project_title,
            will_create_project: item.matched_t3_project_id.is_none()
                && item.cwd.as_deref().map(|c| Path::new(c).is_dir()).unwrap_or(false),
            already_in_t3: item.already_in_t3,
            strategy,
            strategy_reason,
            handoff_markdown,
            char_count,
        });
    }
    Ok(plan)
}

pub fn execute_t3_session_migration(
    app: Option<&tauri::AppHandle>,
    req: &T3MigrationExecuteRequest,
    ai_pm_projects: &[ProjectRecord],
) -> Result<T3BatchActionReport, String> {
    if req.items.is_empty() {
        return Err("迁移清单为空".to_string());
    }

    let t3_home = resolve_t3_home(req.home_override.as_deref());
    let overview = get_t3_overview(req.home_override.as_deref(), ai_pm_projects)?;
    let existing_sids = collect_existing_t3_provider_sessions(&t3_home);

    let mut proj_id_by_key: HashMap<String, String> = overview
        .projects
        .iter()
        .map(|p| (path_key(&p.workspace_root), p.project_id.clone()))
        .collect();

    let op_id = Uuid::new_v4().to_string();
    let total = req.items.len();

    let cli = if !req.dry_run {
        if !overview.env.server_online {
            return Err("T3 Code 服务当前离线，请先点击「一键拉起 T3 Code」".to_string());
        }
        reset_cancel_flag();
        Some(require_t3_cli(&t3_home)?)
    } else {
        None
    };

    let mut items = Vec::with_capacity(total);
    let mut succeeded = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;
    let mut cancelled = false;
    let home_str = t3_home.to_string_lossy().to_string();

    for (idx, item) in req.items.iter().enumerate() {
        if !req.dry_run && is_cancelled() {
            cancelled = true;
            break;
        }
        let label = format!("[{}] {}", item.source, item.title);

        if req.skip_already_in_t3 && existing_sids.contains(&item.session_id) {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: item.uid.clone(),
                label,
                status: "skipped".to_string(),
                detail: "该会话已存在于 T3 Code 中".to_string(),
            });
            continue;
        }

        // Resolve target project
        let mut target_pid = item.target_project_id.clone();
        if target_pid.is_none() {
            if let Some(ref cwd) = item.cwd {
                if let Some(existing_pid) = proj_id_by_key.get(&path_key(cwd)) {
                    target_pid = Some(existing_pid.clone());
                }
            }
        }

        let needs_create_proj = target_pid.is_none();
        if needs_create_proj {
            let can_create = req.auto_create_missing_projects
                && item
                    .cwd
                    .as_deref()
                    .map(|c| Path::new(c).is_dir())
                    .unwrap_or(false);
            if !can_create {
                skipped += 1;
                items.push(T3BatchItemOutcome {
                    id: item.uid.clone(),
                    label,
                    status: "skipped".to_string(),
                    detail: "未匹配到 T3 项目且无法自动创建（目录缺失或未开启自动创建）".to_string(),
                });
                continue;
            }
        }

        if req.dry_run {
            succeeded += 1;
            items.push(T3BatchItemOutcome {
                id: item.uid.clone(),
                label,
                status: "ok".to_string(),
                detail: if needs_create_proj {
                    "将自动注册项目并导入会话".to_string()
                } else {
                    format!("将按 {} 策略导入到目标 T3 项目", item.strategy)
                },
            });
            continue;
        }

        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: "migration:import".to_string(),
                total,
                completed: idx,
                succeeded,
                skipped,
                failed,
                current_label: label.clone(),
                done: false,
                cancelled: false,
            },
        );

        let cli_ref = cli.as_ref().unwrap();
        let project_target_arg: String = if let Some(pid) = target_pid {
            pid
        } else {
            let cwd = item.cwd.as_deref().unwrap();
            let add_out = run_t3_cli_raw(
                cli_ref,
                &t3_home,
                &["project", "add", "--base-dir", &home_str, cwd],
                None,
            );
            match add_out {
                Ok(out) if out.status.success() => {
                    // Refresh mapping by using cwd directly (t3 thread start accepts project id or path!)
                    proj_id_by_key.insert(path_key(cwd), cwd.to_string());
                    cwd.to_string()
                }
                Ok(out) => {
                    failed += 1;
                    items.push(T3BatchItemOutcome {
                        id: item.uid.clone(),
                        label,
                        status: "failed".to_string(),
                        detail: format!(
                            "自动创建 T3 项目失败：{}",
                            String::from_utf8_lossy(&out.stderr).trim()
                        ),
                    });
                    continue;
                }
                Err(e) => {
                    failed += 1;
                    items.push(T3BatchItemOutcome {
                        id: item.uid.clone(),
                        label,
                        status: "failed".to_string(),
                        detail: format!("自动创建 T3 项目失败：{e}"),
                    });
                    continue;
                }
            }
        };

        // Start T3 thread via official CLI with structured handoff context (and note native resume attempt if chosen)
        let thread_title = format!("[迁移:{}] {}", item.source, truncate_chars(&item.title, 64));
        let mut args: Vec<String> = vec![
            "thread".into(),
            "start".into(),
            "--base-dir".into(),
            home_str.clone(),
            "--title".into(),
            thread_title,
            "--json".into(),
        ];
        if let (Some(prov), Some(model)) = (
            req.provider.as_deref().map(str::trim).filter(|s| !s.is_empty()),
            req.model.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        ) {
            args.push("--provider".into());
            args.push(prov.to_string());
            args.push("--model".into());
            args.push(model.to_string());
        }
        args.push(project_target_arg);
        args.push("-".into());

        let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
        match run_t3_cli_raw(cli_ref, &t3_home, &arg_refs, Some(&item.handoff_markdown)) {
            Ok(out) if out.status.success() => {
                let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
                let new_tid = serde_json::from_str::<Value>(&stdout)
                    .ok()
                    .and_then(|v| {
                        v.get("threadId")
                            .or_else(|| v.get("id"))
                            .and_then(|x| x.as_str())
                            .map(|s| s.to_string())
                    })
                    .unwrap_or_else(|| "已创建".to_string());
                succeeded += 1;
                items.push(T3BatchItemOutcome {
                    id: item.uid.clone(),
                    label,
                    status: "ok".to_string(),
                    detail: format!("已通过结构化交接上下文导入（新会话 {new_tid}）"),
                });
            }
            Ok(out) => {
                failed += 1;
                let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                items.push(T3BatchItemOutcome {
                    id: item.uid.clone(),
                    label,
                    status: "failed".to_string(),
                    detail: if err.is_empty() {
                        String::from_utf8_lossy(&out.stdout).trim().to_string()
                    } else {
                        err
                    },
                });
            }
            Err(e) => {
                failed += 1;
                items.push(T3BatchItemOutcome {
                    id: item.uid.clone(),
                    label,
                    status: "failed".to_string(),
                    detail: e,
                });
            }
        }
    }

    if !req.dry_run {
        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: "migration:import".to_string(),
                total,
                completed: succeeded + skipped + failed,
                succeeded,
                skipped,
                failed,
                current_label: if cancelled { "已取消" } else { "已完成" }.to_string(),
                done: true,
                cancelled,
            },
        );
    }

    let summary = if req.dry_run {
        format!("预演结果：将迁移 {succeeded} 条会话，跳过 {skipped} 条")
    } else if cancelled {
        format!("迁移已中止：成功 {succeeded}，跳过 {skipped}，失败 {failed}")
    } else {
        format!("迁移完成：成功 {succeeded}，跳过 {skipped}，失败 {failed}")
    };

    Ok(T3BatchActionReport {
        op_id,
        action: "migrate_sessions".to_string(),
        dry_run: req.dry_run,
        total,
        succeeded,
        skipped,
        failed,
        cancelled,
        items,
        summary,
    })
}

// ============================================================================
// 6. Read-Only Thread Preview & Native Official `agentSessions.import`
// ============================================================================

pub fn get_t3_thread_preview(
    home_override: Option<&str>,
    thread_id: &str,
    limit: usize,
) -> Result<T3ThreadPreview, String> {
    let t3_home = resolve_t3_home(home_override);
    let conn = open_state_db_readonly(&t3_home)?;
    let max_rows = limit.clamp(2, 40) as i64;

    let (title, project_id): (String, String) = if table_exists(&conn, "orchestration_v2_projection_threads") {
        conn.query_row(
            "SELECT title, project_id FROM orchestration_v2_projection_threads WHERE thread_id = ?1",
            [thread_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap_or_else(|_| ("未知会话".to_string(), String::new()))
    } else {
        ("未知会话".to_string(), String::new())
    };

    let (project_title, workspace_root): (String, String) = if !project_id.is_empty()
        && table_exists(&conn, "projection_projects")
    {
        conn.query_row(
            "SELECT title, workspace_root FROM projection_projects WHERE project_id = ?1",
            [&project_id],
            |r| Ok((r.get(0)?, normalize_display_path(&r.get::<_, String>(1)?))),
        )
        .unwrap_or_else(|_| ("未知项目".to_string(), String::new()))
    } else {
        ("未知项目".to_string(), String::new())
    };

    let mut messages: Vec<T3ThreadMessagePreview> = Vec::new();
    let mut total_messages: usize = 0;

    if table_exists(&conn, "orchestration_v2_projection_messages") {
        total_messages = conn
            .query_row(
                "SELECT COUNT(*) FROM orchestration_v2_projection_messages WHERE thread_id = ?1",
                [thread_id],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0) as usize;

        if let Ok(mut stmt) = conn.prepare(
            "SELECT message_id, role, created_at, payload_json
             FROM orchestration_v2_projection_messages
             WHERE thread_id = ?1
             ORDER BY created_at DESC
             LIMIT ?2",
        ) {
            if let Ok(rows) = stmt.query_map(rusqlite::params![thread_id, max_rows], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3).unwrap_or_default(),
                ))
            }) {
                for (mid, role, created_at, pj) in rows.flatten() {
                    let text = serde_json::from_str::<Value>(&pj)
                        .ok()
                        .and_then(|v| {
                            v.get("text")
                                .and_then(|t| t.as_str())
                                .map(|s| s.to_string())
                                .or_else(|| v.get("content").map(extract_text_from_content))
                        })
                        .unwrap_or_default();
                    if !text.trim().is_empty() {
                        messages.push(T3ThreadMessagePreview {
                            message_id: mid,
                            role,
                            text: truncate_chars(text.trim(), 1200),
                            created_at,
                        });
                    }
                }
            }
        }
    } else if table_exists(&conn, "projection_thread_messages") {
        total_messages = conn
            .query_row(
                "SELECT COUNT(*) FROM projection_thread_messages WHERE thread_id = ?1",
                [thread_id],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0) as usize;

        if let Ok(mut stmt) = conn.prepare(
            "SELECT message_id, role, text, created_at
             FROM projection_thread_messages
             WHERE thread_id = ?1
             ORDER BY created_at DESC
             LIMIT ?2",
        ) {
            if let Ok(rows) = stmt.query_map(rusqlite::params![thread_id, max_rows], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            }) {
                for (mid, role, text, created_at) in rows.flatten() {
                    if !text.trim().is_empty() {
                        messages.push(T3ThreadMessagePreview {
                            message_id: mid,
                            role,
                            text: truncate_chars(text.trim(), 1200),
                            created_at,
                        });
                    }
                }
            }
        }
    }

    messages.reverse();

    Ok(T3ThreadPreview {
        thread_id: thread_id.to_string(),
        title,
        project_title,
        workspace_root,
        total_messages,
        messages,
    })
}

pub fn scan_t3_native_import_candidates(
    home_override: Option<&str>,
) -> Result<Vec<T3NativeImportCandidate>, String> {
    let t3_home = resolve_t3_home(home_override);
    let mut rpc = T3RpcSession::connect(&t3_home)?;
    let val = rpc.call_raw("agentSessions.scan", json!({}))?;
    let arr = val
        .get("candidates")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(path) = item.get("path").and_then(|v| v.as_str()) else {
            continue;
        };
        let title = item
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or(path)
            .to_string();
        let project_id = item
            .get("projectId")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let sources = item
            .get("sources")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        let thread_count = item
            .get("threadCount")
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as usize;
        let last_active_at = item
            .get("lastActiveAt")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let already_imported = item
            .get("alreadyImported")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        out.push(T3NativeImportCandidate {
            path: normalize_display_path(path),
            title,
            project_id,
            sources,
            thread_count,
            last_active_at,
            already_imported,
        });
    }
    Ok(out)
}

pub fn run_t3_native_project_import(
    app: Option<&tauri::AppHandle>,
    req: &T3NativeImportRequest,
    ai_pm_projects: &[ProjectRecord],
) -> Result<T3BatchActionReport, String> {
    if req.targets.is_empty() {
        return Err("请至少选择一个待原生导入的项目".to_string());
    }
    let t3_home = resolve_t3_home(req.home_override.as_deref());
    let overview = get_t3_overview(req.home_override.as_deref(), ai_pm_projects)?;
    let mut proj_id_by_key: HashMap<String, String> = overview
        .projects
        .iter()
        .map(|p| (path_key(&p.workspace_root), p.project_id.clone()))
        .collect();

    let op_id = Uuid::new_v4().to_string();
    let total = req.targets.len();

    let mut rpc = if !req.dry_run {
        reset_cancel_flag();
        Some(T3RpcSession::connect(&t3_home)?)
    } else {
        None
    };

    let mut items = Vec::with_capacity(total);
    let mut succeeded = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;
    let mut cancelled = false;

    for (idx, target) in req.targets.iter().enumerate() {
        if !req.dry_run && is_cancelled() {
            cancelled = true;
            break;
        }
        let norm_path = normalize_display_path(&target.path);
        let label = target
            .title
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| norm_path.clone());

        let mut pid = target
            .project_id
            .clone()
            .or_else(|| proj_id_by_key.get(&path_key(&norm_path)).cloned());

        if pid.is_none() && (!req.auto_create_missing_projects || !Path::new(&norm_path).is_dir()) {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: norm_path,
                label,
                status: "skipped".to_string(),
                detail: "尚未在 T3 Code 注册且未启用自动创建或目录不存在".to_string(),
            });
            continue;
        }

        if req.dry_run {
            succeeded += 1;
            items.push(T3BatchItemOutcome {
                id: norm_path,
                label,
                status: "ok".to_string(),
                detail: if pid.is_some() {
                    "将调用 T3 官方 agentSessions.import 原生导入该项目外部会话（零 Token）".to_string()
                } else {
                    "将先自动注册 T3 项目，再调用官方 agentSessions.import 原生导入".to_string()
                },
            });
            continue;
        }

        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: "migration:native_import".to_string(),
                total,
                completed: idx,
                succeeded,
                skipped,
                failed,
                current_label: label.clone(),
                done: false,
                cancelled: false,
            },
        );

        let sess = rpc.as_mut().unwrap();
        if pid.is_none() {
            let new_pid = Uuid::new_v4().to_string();
            let create_payload = json!({
                "type": "project.create",
                "projectId": new_pid,
                "title": label,
                "workspaceRoot": norm_path
            });
            match sess.mutate_project(create_payload) {
                Ok(created_val) => {
                    let resolved_id = created_val
                        .get("id")
                        .or_else(|| created_val.get("projectId"))
                        .and_then(|v| v.as_str())
                        .unwrap_or(&new_pid)
                        .to_string();
                    proj_id_by_key.insert(path_key(&norm_path), resolved_id.clone());
                    pid = Some(resolved_id);
                }
                Err(e) => {
                    failed += 1;
                    items.push(T3BatchItemOutcome {
                        id: norm_path,
                        label,
                        status: "failed".to_string(),
                        detail: format!("自动创建 T3 项目失败：{e}"),
                    });
                    continue;
                }
            }
        }

        let target_pid = pid.unwrap();
        let import_payload = json!({
            "projectId": target_pid,
            "expectedWorkspaceRoot": norm_path
        });
        match sess.call_raw("agentSessions.import", import_payload) {
            Ok(res_val) => {
                let imported = res_val
                    .get("importedCount")
                    .or_else(|| res_val.get("imported"))
                    .and_then(|v| v.as_u64());
                let detail = if let Some(n) = imported {
                    format!("原生导入成功（导入 {n} 条会话）")
                } else {
                    "官方原生导入成功".to_string()
                };
                succeeded += 1;
                items.push(T3BatchItemOutcome {
                    id: target_pid,
                    label,
                    status: "ok".to_string(),
                    detail,
                });
            }
            Err(e) => {
                failed += 1;
                items.push(T3BatchItemOutcome {
                    id: target_pid,
                    label,
                    status: "failed".to_string(),
                    detail: e,
                });
            }
        }
    }

    if !req.dry_run {
        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: "migration:native_import".to_string(),
                total,
                completed: succeeded + skipped + failed,
                succeeded,
                skipped,
                failed,
                current_label: if cancelled { "已取消" } else { "已完成" }.to_string(),
                done: true,
                cancelled,
            },
        );
    }

    let summary = if req.dry_run {
        format!("预演结果：将原生导入 {succeeded} 个项目的外部会话，跳过 {skipped} 个")
    } else {
        format!("官方原生导入完成：成功 {succeeded}，跳过 {skipped}，失败 {failed}")
    };

    Ok(T3BatchActionReport {
        op_id,
        action: "native_import".to_string(),
        dry_run: req.dry_run,
        total,
        succeeded,
        skipped,
        failed,
        cancelled,
        items,
        summary,
    })
}

// ============================================================================
// 7. Full-Text Message Search, Markdown Export & Zero-Token Progress Summary
// ============================================================================

fn extract_centered_snippet(text: &str, needle_lower: &str, radius_chars: usize) -> String {
    let cleaned = text.replace(['\r', '\n'], " ");
    let lower = cleaned.to_lowercase();
    if let Some(byte_pos) = lower.find(needle_lower) {
        let char_pos = lower[..byte_pos].chars().count();
        let needle_chars = needle_lower.chars().count();
        let all_chars: Vec<char> = cleaned.chars().collect();
        let start = char_pos.saturating_sub(radius_chars);
        let end = (char_pos + needle_chars + radius_chars).min(all_chars.len());
        let mut s = String::new();
        if start > 0 {
            s.push('…');
        }
        s.extend(&all_chars[start..end]);
        if end < all_chars.len() {
            s.push('…');
        }
        return s.trim().to_string();
    }
    truncate_chars(cleaned.trim(), radius_chars * 2)
}

pub fn search_t3_messages(
    home_override: Option<&str>,
    query: &str,
    project_id_filter: Option<&str>,
    limit: usize,
) -> Result<Vec<T3MessageSearchHit>, String> {
    search_t3_scoped(
        home_override,
        query,
        project_id_filter,
        limit,
        true,
        Default::default(),
    )
    .map(|r| r.hits)
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct T3SearchResponse {
    pub hits: Vec<T3MessageSearchHit>,
    pub search_mode: String,
    pub truncated: bool,
    pub cancelled: bool,
}

pub(crate) fn search_t3_scoped(
    home: Option<&str>,
    query: &str,
    project: Option<&str>,
    limit: usize,
    deep: bool,
    token: crate::search_control::SearchToken,
) -> Result<T3SearchResponse, String> {
    let result = (|| {
        if token.cancelled() || query.trim().is_empty() {
            return Ok(T3SearchResponse::default());
        }
        let conn = open_state_db_readonly(&resolve_t3_home(home))?;
        let _guard = token.watch(&conn);
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        search_t3_conn(&tx, query.trim(), project, limit, deep, token)
    })();
    if token.cancelled() {
        Ok(T3SearchResponse {
            cancelled: true,
            ..Default::default()
        })
    } else {
        result
    }
}

const MESSAGE_WINDOW: usize = 20_000;

fn search_t3_conn(
    conn: &Connection,
    q: &str,
    project: Option<&str>,
    limit: usize,
    deep: bool,
    token: crate::search_control::SearchToken,
) -> Result<T3SearchResponse, String> {
    use crate::search_control::{candidates, FTS_CAP};
    let mut result = T3SearchResponse::default();
    let q_lower = q.to_lowercase();
    let max_hits = limit.clamp(1, 80);
    let project = project
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "all");
    let short = q.chars().count() < 3;
    let metadata = short && !deep;
    if !table_exists(conn, "orchestration_v2_projection_threads") {
        return Ok(result);
    }
    let (sql, param) = if metadata {
        result.search_mode = "metadata".into();
        ("SELECT '', t.thread_id, 'thread', t.updated_at, '', t.project_id, t.title, t.archived_at,
             t.payload_json, COALESCE(p.title,'未知项目'), COALESCE(p.workspace_root,'')
          FROM orchestration_v2_projection_threads t
          LEFT JOIN projection_projects p ON p.project_id=t.project_id
          WHERE t.deleted_at IS NULL AND (?2 IS NULL OR t.project_id=?2)
            AND (instr(lower(t.title), ?1) OR instr(lower(t.thread_id), ?1)
              OR instr(lower(p.title), ?1) OR instr(lower(p.workspace_root), ?1))
          ORDER BY t.updated_at DESC LIMIT ?3".to_string(), q_lower.clone())
    } else {
        if !table_exists(conn, "orchestration_v2_projection_messages") {
            return Ok(result);
        }
        let (source, param) = if !short && table_exists(conn, "orchestration_v2_message_search") {
            result.search_mode = "fts".into();
            let (ids, truncated) = candidates(conn,
                "SELECT rowid FROM orchestration_v2_message_search WHERE text MATCH ?1 ORDER BY rowid DESC LIMIT ?2",
                rusqlite::params![format!("\"{}\"", q.replace('"', "\"\"")), FTS_CAP + 1], FTS_CAP)?;
            result.truncated = truncated;
            ("SELECT value AS id FROM json_each(?1)".to_string(), ids)
        } else {
            // No global created_at index in T3. Bound the reverse rowid walk
            // BEFORE applying the date or text predicate (including old non-FTS databases).
            result.search_mode = "recent".into();
            result.truncated = true;
            // SQLite lower() folds ASCII only. Avoid copying entire JSON strings for CJK.
            let payload = if q.bytes().any(|b| b.is_ascii_alphabetic()) {
                "lower(recent.payload_json)"
            } else {
                "recent.payload_json"
            };
            let date_filter = if short {
                "recent.created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-90 days') AND"
            } else {
                ""
            };
            let source = format!("SELECT recent.id FROM (
                SELECT rowid AS id, created_at, payload_json FROM orchestration_v2_projection_messages
                ORDER BY rowid DESC LIMIT {MESSAGE_WINDOW}
            ) recent WHERE {date_filter} instr({payload}, ?1)");
            (source, q_lower.clone())
        };
        // Keep JSON blobs out of the sort, and load payloads only for the selected page.
        (
            format!(
                "WITH page AS MATERIALIZED (
             SELECT m.rowid AS id, m.created_at FROM ({source}) c
             CROSS JOIN orchestration_v2_projection_messages m ON m.rowid=c.id
             CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id=m.thread_id
             WHERE t.deleted_at IS NULL AND (?2 IS NULL OR t.project_id=?2)
             ORDER BY m.created_at DESC LIMIT ?3
          )
          SELECT m.message_id, m.thread_id, m.role, m.created_at, m.payload_json,
                 t.project_id, t.title, t.archived_at, t.payload_json,
                 COALESCE(p.title,'未知项目'), COALESCE(p.workspace_root,'')
          FROM page CROSS JOIN orchestration_v2_projection_messages m ON m.rowid=page.id
          CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id=m.thread_id
          LEFT JOIN projection_projects p ON p.project_id=t.project_id
          ORDER BY page.created_at DESC"
            ),
            param,
        )
    };
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("检索 T3 会话失败: {e}"))?;

    type MsgRow = (
        String,
        String,
        String,
        String,
        String,
        String,
        String,
        Option<String>,
        String,
        String,
        String,
    );

    let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<MsgRow> {
        Ok((
            r.get(0)?,
            r.get(1)?,
            r.get(2)?,
            r.get(3)?,
            r.get(4)?,
            r.get(5)?,
            r.get(6)?,
            r.get(7)?,
            r.get(8)?,
            r.get(9)?,
            r.get(10)?,
        ))
    };

    let rows = stmt
        .query_map(
            rusqlite::params![param, project, if metadata { max_hits } else { 400 }],
            map_row,
        )
        .map_err(|e| e.to_string())?;
    let mut by_thread: HashMap<String, T3MessageSearchHit> = HashMap::new();
    let mut order: Vec<String> = Vec::new();

    for row in rows {
        if token.cancelled() {
            break;
        }
        let (
            message_id,
            thread_id,
            role,
            created_at,
            msg_payload_json,
            project_id,
            thread_title,
            archived_at,
            thread_payload_json,
            project_title,
            workspace_root,
        ) = row.map_err(|e| e.to_string())?;
        let text = if metadata {
            thread_title.clone()
        } else {
            serde_json::from_str::<Value>(&msg_payload_json)
                .ok()
                .and_then(|v| {
                    v.get("text")
                        .and_then(|x| x.as_str())
                        .map(|s| s.to_string())
                        .or_else(|| v.get("content").map(extract_text_from_content))
                })
                .unwrap_or_default()
        };
        if !metadata && (text.is_empty() || !text.to_lowercase().contains(&q_lower)) {
            continue;
        }

        if let Some(existing) = by_thread.get_mut(&thread_id) {
            existing.match_count += 1;
            continue;
        }

        if order.len() >= max_hits {
            continue;
        }

        let tp: Value = serde_json::from_str(&thread_payload_json).unwrap_or(Value::Null);
        let settled_at = tp.get("settledAt").and_then(|v| v.as_str()).unwrap_or("");
        let unsettled_at = tp.get("unsettledAt").and_then(|v| v.as_str()).unwrap_or("");
        let is_settled =
            !settled_at.is_empty() && (unsettled_at.is_empty() || settled_at > unsettled_at);
        let is_archived = archived_at
            .as_deref()
            .map(|s| !s.is_empty())
            .unwrap_or(false);

        order.push(thread_id.clone());
        by_thread.insert(
            thread_id.clone(),
            T3MessageSearchHit {
                thread_id,
                project_id,
                project_title,
                workspace_root: normalize_display_path(&workspace_root),
                thread_title,
                message_id,
                role,
                snippet: extract_centered_snippet(&text, &q_lower, 72),
                matched_at: created_at,
                match_count: 1,
                is_archived,
                is_settled,
            },
        );
    }

    result.hits = order
        .into_iter()
        .filter_map(|tid| by_thread.remove(&tid))
        .collect();
    Ok(result)
}

fn sanitize_filename_segment(raw: &str, max_chars: usize) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' | '\r' | '\n' | '\t' => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    let mut out = String::new();
    for (i, ch) in trimmed.chars().enumerate() {
        if i >= max_chars {
            break;
        }
        out.push(ch);
    }
    if out.is_empty() {
        "session".to_string()
    } else {
        out
    }
}

fn render_thread_markdown(conn: &Connection, thread_id: &str) -> Result<(String, String, String, String), String> {
    let (title, project_id, provider, created_at, updated_at): (String, String, String, String, String) =
        conn.query_row(
            "SELECT title, project_id, default_provider, created_at, updated_at
             FROM orchestration_v2_projection_threads
             WHERE thread_id = ?1",
            [thread_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .map_err(|e| format!("读取会话元数据失败 ({thread_id}): {e}"))?;

    let (project_title, workspace_root): (String, String) = conn
        .query_row(
            "SELECT title, workspace_root FROM projection_projects WHERE project_id = ?1",
            [&project_id],
            |r| Ok((r.get(0)?, normalize_display_path(&r.get::<_, String>(1)?))),
        )
        .unwrap_or_else(|_| ("未知项目".to_string(), String::new()));

    let mut md = String::new();
    md.push_str(&format!("# {}\n\n", title));
    md.push_str(&format!("- **所属项目**：{}\n", project_title));
    if !workspace_root.is_empty() {
        md.push_str(&format!("- **工作区**：`{}`\n", workspace_root));
    }
    md.push_str(&format!("- **会话 ID**：`{}`\n", thread_id));
    md.push_str(&format!("- **默认引擎**：`{}`\n", provider));
    md.push_str(&format!("- **创建时间**：{}\n", created_at));
    md.push_str(&format!("- **最后更新**：{}\n\n---\n\n", updated_at));

    if table_exists(conn, "orchestration_v2_projection_messages") {
        let mut stmt = conn
            .prepare(
                "SELECT role, created_at, payload_json
                 FROM orchestration_v2_projection_messages
                 WHERE thread_id = ?1
                 ORDER BY created_at ASC",
            )
            .map_err(|e| format!("读取消息失败: {e}"))?;
        let rows = stmt
            .query_map([thread_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2).unwrap_or_default(),
                ))
            })
            .map_err(|e| format!("迭代消息失败: {e}"))?;

        let mut idx = 0usize;
        for (role, ts, pj) in rows.flatten() {
            let text = serde_json::from_str::<Value>(&pj)
                .ok()
                .and_then(|v| {
                    v.get("text")
                        .and_then(|x| x.as_str())
                        .map(|s| s.to_string())
                        .or_else(|| v.get("content").map(extract_text_from_content))
                })
                .unwrap_or_default();
            if text.trim().is_empty() {
                continue;
            }
            idx += 1;
            let label = match role.as_str() {
                "user" => "用户",
                "assistant" => "助手",
                other => other,
            };
            md.push_str(&format!("## {}. {} ({})\n\n{}\n\n", idx, label, ts, text.trim()));
        }
    }

    let date_prefix = created_at.get(..10).unwrap_or("2026-01-01").to_string();
    Ok((date_prefix, project_title, title, md))
}

pub fn export_t3_threads_markdown(
    req: &T3ExportMarkdownRequest,
) -> Result<T3ExportMarkdownReport, String> {
    if req.thread_ids.is_empty() {
        return Err("请至少选择一条要导出的会话".to_string());
    }
    let dest = PathBuf::from(req.destination_path.trim());
    if req.destination_path.trim().is_empty() {
        return Err("导出目标路径不能为空".to_string());
    }

    let t3_home = resolve_t3_home(req.home_override.as_deref());
    let conn = open_state_db_readonly(&t3_home)?;
    let mut written_files = Vec::new();

    if req.merge_into_single_file || req.thread_ids.len() == 1 && dest.extension().is_some() {
        let mut combined = String::new();
        if req.thread_ids.len() > 1 {
            combined.push_str(&format!(
                "# T3 Code 会话批量导出汇总（共 {} 条）\n\n导出时间：{}\n\n---\n\n",
                req.thread_ids.len(),
                Utc::now().to_rfc3339()
            ));
        }
        let mut exported = 0usize;
        for tid in &req.thread_ids {
            if let Ok((_, _, _, md)) = render_thread_markdown(&conn, tid) {
                if exported > 0 {
                    combined.push_str("\n\n========================================\n\n");
                }
                combined.push_str(&md);
                exported += 1;
            }
        }
        if let Some(parent) = dest.parent() {
            let _ = fs::create_dir_all(parent);
        }
        fs::write(&dest, combined).map_err(|e| format!("写入 Markdown 文件失败: {e}"))?;
        let display = normalize_display_path(&dest.to_string_lossy());
        written_files.push(display.clone());
        return Ok(T3ExportMarkdownReport {
            exported_count: exported,
            written_files,
            summary: format!("已导出 {exported} 条会话到 {display}"),
        });
    }

    // Export one file per thread into destination directory
    fs::create_dir_all(&dest).map_err(|e| format!("创建导出目录失败: {e}"))?;
    let mut exported = 0usize;
    let mut used_names: HashSet<String> = HashSet::new();
    for tid in &req.thread_ids {
        if let Ok((date_prefix, proj_title, title, md)) = render_thread_markdown(&conn, tid) {
            let base = format!(
                "{}-{}-{}",
                sanitize_filename_segment(&date_prefix, 12),
                sanitize_filename_segment(&proj_title, 24),
                sanitize_filename_segment(&title, 42)
            );
            let mut candidate = format!("{base}.md");
            let mut n = 2usize;
            while !used_names.insert(candidate.to_lowercase()) || dest.join(&candidate).exists() {
                candidate = format!("{base}-{n}.md");
                n += 1;
            }
            let fp = dest.join(&candidate);
            fs::write(&fp, md).map_err(|e| format!("写入 {} 失败: {e}", fp.display()))?;
            written_files.push(normalize_display_path(&fp.to_string_lossy()));
            exported += 1;
        }
    }

    Ok(T3ExportMarkdownReport {
        exported_count: exported,
        written_files,
        summary: format!(
            "已逐条导出 {exported} 份 Markdown 到 {}",
            normalize_display_path(&dest.to_string_lossy())
        ),
    })
}

pub fn extract_t3_thread_summary(
    home_override: Option<&str>,
    thread_id: &str,
) -> Result<SessionSummaryExtract, String> {
    let preview = get_t3_thread_preview(home_override, thread_id, 24)?;
    let first_user = preview
        .messages
        .iter()
        .find(|m| m.role == "user")
        .map(|m| truncate_chars(m.text.trim(), 220));
    let last_assistant = preview
        .messages
        .iter()
        .rev()
        .find(|m| m.role == "assistant");

    let mut summary_parts = Vec::new();
    if let Some(u) = first_user {
        summary_parts.push(format!("目标需求：{u}"));
    }
    if let Some(a) = last_assistant {
        summary_parts.push(format!("最新结论：{}", truncate_chars(a.text.trim(), 520)));
    }
    if summary_parts.is_empty() {
        summary_parts.push(format!("完成 T3 Code 会话「{}」", preview.title));
    }

    let suggested_focus = format!("跟进：{}", truncate_chars(&preview.title, 48));

    Ok(SessionSummaryExtract {
        session_id: Some(preview.thread_id.clone()),
        job_id: None,
        project_path: if preview.workspace_root.is_empty() {
            None
        } else {
            Some(preview.workspace_root)
        },
        session_name: Some(preview.title),
        summary: summary_parts.join("\n\n"),
        suggested_focus,
        assistant_message_at: last_assistant.map(|m| m.created_at.clone()),
        transcript_path: None,
    })
}

// ============================================================================
// 7B. Per-Session Context Telemetry (Read-Only Water-Level Monitoring)
// ============================================================================

#[derive(Debug, Clone)]
struct ProviderThreadContextInfo {
    provider_thread_id: String,
    used_tokens: Option<u64>,
    max_tokens: Option<u64>,
    native_id: Option<String>,
    updated_at: String,
    awaited_background_task_count: usize,
    awaited_background_task_label: Option<String>,
}

type ClaudeJsonlIndexMap = HashMap<String, PathBuf>;
type ClaudeJsonlCtxEntry = (u64, u64, Option<(u64, u64)>);
type ClaudeJsonlCtxMap = HashMap<PathBuf, ClaudeJsonlCtxEntry>;

static CLAUDE_JSONL_INDEX_CACHE: OnceLock<RwLock<Option<(Instant, ClaudeJsonlIndexMap)>>> =
    OnceLock::new();
static CLAUDE_JSONL_CTX_CACHE: OnceLock<RwLock<ClaudeJsonlCtxMap>> = OnceLock::new();

fn claude_jsonl_index_cache() -> &'static RwLock<Option<(Instant, ClaudeJsonlIndexMap)>> {
    CLAUDE_JSONL_INDEX_CACHE.get_or_init(|| RwLock::new(None))
}

fn claude_jsonl_ctx_cache() -> &'static RwLock<ClaudeJsonlCtxMap> {
    CLAUDE_JSONL_CTX_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn find_claude_jsonl_path(session_uuid: &str) -> Option<PathBuf> {
    let key = session_uuid.trim().to_ascii_lowercase();
    if key.is_empty() {
        return None;
    }
    if let Ok(guard) = claude_jsonl_index_cache().read() {
        if let Some((built_at, map)) = guard.as_ref() {
            if built_at.elapsed() < Duration::from_secs(30) {
                return map.get(&key).cloned();
            }
        }
    }

    let mut fresh: HashMap<String, PathBuf> = HashMap::new();
    if let Some(home) = dirs::home_dir() {
        let root = home.join(".claude").join("projects");
        if root.is_dir() {
            if let Ok(proj_dirs) = fs::read_dir(&root) {
                for dir_entry in proj_dirs.flatten() {
                    let p = dir_entry.path();
                    if !p.is_dir() {
                        continue;
                    }
                    if let Ok(files) = fs::read_dir(&p) {
                        for f in files.flatten() {
                            let fp = f.path();
                            if fp.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                                if let Some(stem) = fp.file_stem().and_then(|s| s.to_str()) {
                                    fresh.insert(stem.to_ascii_lowercase(), fp);
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    let found = fresh.get(&key).cloned();
    if let Ok(mut guard) = claude_jsonl_index_cache().write() {
        *guard = Some((Instant::now(), fresh));
    }
    found
}

fn read_claude_jsonl_last_context_from_path(path: &Path) -> Option<(u64, u64)> {
    let meta = fs::metadata(path).ok()?;
    let size = meta.len();
    if size == 0 {
        return None;
    }
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);

    if let Ok(guard) = claude_jsonl_ctx_cache().read() {
        if let Some((cm, cs, cached)) = guard.get(path) {
            if *cm == mtime && *cs == size {
                return *cached;
            }
        }
    }

    let mut file = File::open(path).ok()?;
    const TAIL_BYTES: u64 = 192 * 1024;
    let start = size.saturating_sub(TAIL_BYTES);
    let _ = file.seek(SeekFrom::Start(start));
    let mut buf = Vec::with_capacity((size - start) as usize);
    file.read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);

    let mut result: Option<(u64, u64)> = None;
    for line in text.lines().rev() {
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.starts_with('{') || !trimmed.contains("\"usage\"") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let msg = v.get("message").unwrap_or(&v);
        let Some(usage) = msg.get("usage") else {
            continue;
        };
        let input = usage
            .get("input_tokens")
            .and_then(|x| x.as_u64())
            .unwrap_or(0);
        let cache_create = usage
            .get("cache_creation_input_tokens")
            .and_then(|x| x.as_u64())
            .unwrap_or(0);
        let cache_read = usage
            .get("cache_read_input_tokens")
            .and_then(|x| x.as_u64())
            .unwrap_or(0);
        let used = input.saturating_add(cache_create).saturating_add(cache_read);
        if used > 0 {
            let model = msg
                .get("model")
                .and_then(|m| m.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let max_tokens = if model.contains("1m")
                || model.contains("4-5")
                || model.contains("4-6")
                || model.contains("4.5")
                || model.contains("4.6")
                || model.contains("opus-4")
                || model.contains("sonnet-4")
                || model.contains("opus-5")
                || model.contains("sonnet-5")
            {
                1_000_000
            } else {
                200_000
            };
            result = Some((used, max_tokens));
            break;
        }
    }

    if let Ok(mut guard) = claude_jsonl_ctx_cache().write() {
        if guard.len() > 600 {
            guard.clear();
        }
        guard.insert(path.to_path_buf(), (mtime, size, result));
    }
    result
}

fn extract_awaited_background_tasks(parsed: &Value) -> (usize, Option<String>) {
    let Some(tasks) = parsed
        .get("pendingBackgroundTasks")
        .and_then(Value::as_array)
    else {
        return (0, None);
    };
    let mut count = 0usize;
    let mut first_label: Option<String> = None;
    for task in tasks {
        if task.get("awaited").and_then(Value::as_bool) != Some(true) {
            continue;
        }
        count += 1;
        if first_label.is_none() {
            let desc = task
                .get("description")
                .and_then(Value::as_str)
                .and_then(|s| s.lines().map(str::trim).find(|l| !l.is_empty()))
                .or_else(|| {
                    task.get("kind")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                });
            if let Some(raw) = desc {
                let compact = normalize_ws_single(raw);
                let trimmed = if compact.chars().count() > 60 {
                    let mut out: String = compact.chars().take(60).collect();
                    out.push('…');
                    out
                } else {
                    compact
                };
                if !trimmed.is_empty() {
                    first_label = Some(trimmed);
                }
            }
        }
    }
    (count, first_label)
}

fn load_t3_provider_thread_contexts(
    conn: &Connection,
) -> (
    HashMap<String, ProviderThreadContextInfo>,
    HashMap<String, ProviderThreadContextInfo>,
) {
    let mut by_pt_id: HashMap<String, ProviderThreadContextInfo> = HashMap::new();
    let mut latest_by_thread: HashMap<String, ProviderThreadContextInfo> = HashMap::new();
    if !table_exists(conn, "orchestration_v2_projection_provider_threads") {
        return (by_pt_id, latest_by_thread);
    }

    let has_pt_id = table_has_column(
        conn,
        "orchestration_v2_projection_provider_threads",
        "provider_thread_id",
    );
    let has_updated = table_has_column(
        conn,
        "orchestration_v2_projection_provider_threads",
        "updated_at",
    );
    let pt_expr = if has_pt_id {
        "COALESCE(provider_thread_id, '')"
    } else {
        "''"
    };
    let updated_expr = if has_updated {
        "COALESCE(updated_at, '')"
    } else {
        "''"
    };
    let sql = format!(
        "SELECT {pt_expr}, thread_id, {updated_expr}, payload_json
         FROM orchestration_v2_projection_provider_threads
         WHERE thread_id IS NOT NULL"
    );

    if let Ok(mut stmt) = conn.prepare(&sql) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2).unwrap_or_default(),
                r.get::<_, String>(3).unwrap_or_default(),
            ))
        }) {
            for (pt_id, tid, updated_at, pj) in rows.flatten() {
                let parsed: Value = serde_json::from_str(&pj).unwrap_or(Value::Null);
                let ctx = parsed.get("contextUsage");
                let used_tokens = ctx
                    .and_then(|c| c.get("usedTokens"))
                    .and_then(|v| v.as_u64());
                let max_tokens = ctx
                    .and_then(|c| c.get("maxTokens"))
                    .and_then(|v| v.as_u64());
                let native_id = parsed
                    .get("nativeThreadRef")
                    .and_then(|n| n.get("nativeId"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let (awaited_background_task_count, awaited_background_task_label) =
                    extract_awaited_background_tasks(&parsed);

                let info = ProviderThreadContextInfo {
                    provider_thread_id: pt_id.clone(),
                    used_tokens,
                    max_tokens,
                    native_id,
                    updated_at: updated_at.clone(),
                    awaited_background_task_count,
                    awaited_background_task_label,
                };
                if !pt_id.is_empty() {
                    by_pt_id.insert(pt_id, info.clone());
                }

                let replace_latest = match latest_by_thread.get(&tid) {
                    None => true,
                    Some(prev) => {
                        if !updated_at.is_empty() && !prev.updated_at.is_empty() {
                            ts_gt(&updated_at, &prev.updated_at)
                                || (updated_at == prev.updated_at
                                    && ((info.awaited_background_task_count > 0
                                        && prev.awaited_background_task_count == 0)
                                        || (info.used_tokens.is_some()
                                            && prev.used_tokens.is_none())))
                        } else {
                            (info.awaited_background_task_count > 0
                                && prev.awaited_background_task_count == 0)
                                || (info.used_tokens.is_some() && prev.used_tokens.is_none())
                        }
                    }
                };
                if replace_latest {
                    latest_by_thread.insert(tid, info);
                }
            }
        }
    }

    (by_pt_id, latest_by_thread)
}

fn resolve_t3_awaited_background_tasks(
    thread_id: &str,
    active_pt_hint: Option<&str>,
    by_pt_id: &HashMap<String, ProviderThreadContextInfo>,
    latest_by_thread: &HashMap<String, ProviderThreadContextInfo>,
) -> (usize, Option<String>) {
    let matched = active_pt_hint
        .and_then(|pt| by_pt_id.get(pt))
        .or_else(|| latest_by_thread.get(thread_id));
    match matched {
        Some(info) => (
            info.awaited_background_task_count,
            info.awaited_background_task_label.clone(),
        ),
        None => (0, None),
    }
}

fn load_t3_active_workflow_waits(
    conn: &Connection,
    now_iso: &str,
) -> HashMap<String, (usize, Option<String>)> {
    let mut out: HashMap<String, (usize, Option<String>)> = HashMap::new();
    if !table_exists(conn, "workflow_waits") || !table_exists(conn, "workflow_runs") {
        return out;
    }
    if !table_has_column(conn, "workflow_waits", "signalled_at")
        || !table_has_column(conn, "workflow_runs", "subject_kind")
        || !table_has_column(conn, "workflow_runs", "subject_key")
    {
        return out;
    }
    let has_ended = table_has_column(conn, "workflow_runs", "ended_at");
    let has_deadline = table_has_column(conn, "workflow_waits", "deadline");
    let has_name = table_has_column(conn, "workflow_waits", "name");
    let ended_clause = if has_ended {
        "AND (r.ended_at IS NULL OR r.ended_at = '')"
    } else {
        ""
    };
    let name_expr = if has_name {
        "COALESCE(w.name, '')"
    } else {
        "''"
    };
    let deadline_expr = if has_deadline {
        "COALESCE(w.deadline, '')"
    } else {
        "''"
    };
    let sql = format!(
        "SELECT r.subject_key, {name_expr}, {deadline_expr}
         FROM workflow_waits w
         INNER JOIN workflow_runs r ON r.run_id = w.run_id
         WHERE (w.signalled_at IS NULL OR w.signalled_at = '')
           AND r.subject_kind = 'thread'
           AND r.subject_key IS NOT NULL
           AND r.subject_key != ''
           {ended_clause}"
    );
    if let Ok(mut stmt) = conn.prepare(&sql) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1).unwrap_or_default(),
                r.get::<_, String>(2).unwrap_or_default(),
            ))
        }) {
            for (tid, name, deadline) in rows.flatten() {
                if !deadline.is_empty() && !now_iso.is_empty() && !ts_gt(&deadline, now_iso) {
                    continue;
                }
                let entry = out.entry(tid).or_insert((0, None));
                entry.0 += 1;
                if entry.1.is_none() {
                    let clean = name.trim();
                    if !clean.is_empty() {
                        entry.1 = Some(clean.to_string());
                    }
                }
            }
        }
    }
    out
}

fn collect_t3_waiting_thread_ids(
    pt_latest_by_thread: &HashMap<String, ProviderThreadContextInfo>,
    workflow_waits: &HashMap<String, (usize, Option<String>)>,
) -> HashSet<String> {
    let mut ids: HashSet<String> = pt_latest_by_thread
        .iter()
        .filter(|(_, info)| info.awaited_background_task_count > 0)
        .map(|(tid, _)| tid.clone())
        .collect();
    for (tid, (cnt, _)) in workflow_waits {
        if *cnt > 0 {
            ids.insert(tid.clone());
        }
    }
    ids
}

fn resolve_t3_thread_context(
    thread_id: &str,
    provider: &str,
    active_pt_hint: Option<&str>,
    by_pt_id: &HashMap<String, ProviderThreadContextInfo>,
    latest_by_thread: &HashMap<String, ProviderThreadContextInfo>,
) -> (Option<String>, Option<u64>, Option<u64>) {
    let matched = active_pt_hint
        .and_then(|pt| by_pt_id.get(pt))
        .or_else(|| latest_by_thread.get(thread_id));

    let active_pt_id = active_pt_hint
        .map(|s| s.to_string())
        .or_else(|| matched.map(|m| m.provider_thread_id.clone()));

    let mut used = matched.and_then(|m| m.used_tokens);
    let mut max = matched.and_then(|m| m.max_tokens);

    // Fallback for imported Claude CLI threads (`import:claudeAgent:<uuid>`) or native Claude threads
    // whose T3 provider_thread has not yet written `contextUsage`.
    if used.is_none() {
        let is_claude = provider == "claudeAgent"
            || provider == "claude"
            || thread_id.starts_with("import:claudeAgent:");
        if is_claude {
            let uuid_candidate = thread_id
                .strip_prefix("import:claudeAgent:")
                .map(|s| s.to_string())
                .or_else(|| matched.and_then(|m| m.native_id.clone()));
            if let Some(uuid) = uuid_candidate {
                if let Some(jsonl_path) = find_claude_jsonl_path(&uuid) {
                    if let Some((u, m)) = read_claude_jsonl_last_context_from_path(&jsonl_path) {
                        used = Some(u);
                        if max.is_none() {
                            max = Some(m);
                        }
                    }
                }
            }
        }
    }

    (active_pt_id, used, max)
}

/// Engine-aware context bloat classification shared by CLI and tests.
/// Returns `"normal"` | `"active_warn"` | `"active_critical"` | `"zombie_bloated"`.
pub fn classify_t3_context_status(
    provider: &str,
    used_tokens: Option<u64>,
    idle_days: i64,
    is_archived: bool,
    is_settled: bool,
    settings: &AppSettings,
) -> &'static str {
    if is_archived || is_settled {
        return "normal";
    }
    let Some(used) = used_tokens else {
        return "normal";
    };
    let (warn, critical) = if provider.eq_ignore_ascii_case("codex") {
        (
            settings.t3_codex_context_warn_tokens,
            settings.t3_codex_context_critical_tokens,
        )
    } else {
        (
            settings.t3_context_warn_tokens,
            settings.t3_context_critical_tokens,
        )
    };
    if used < warn {
        return "normal";
    }
    if idle_days >= i64::from(settings.t3_context_zombie_idle_days) {
        "zombie_bloated"
    } else if used >= critical {
        "active_critical"
    } else {
        "active_warn"
    }
}

pub fn format_context_tokens_compact(tokens: u64) -> String {
    if tokens >= 1_000_000 {
        format!("{:.2}M", tokens as f64 / 1_000_000.0)
    } else if tokens >= 1_000 {
        format!("{}K", (tokens + 500) / 1_000)
    } else {
        format!("{tokens}")
    }
}

// ============================================================================
// 8. Floating Ball Real-Time Snapshot & Win32 T3 Window Focus
// ============================================================================

fn is_t3_subagent_thread(
    thread_id: &str,
    payload: &Value,
    subagent_ids: Option<&HashMap<String, String>>,
) -> bool {
    if thread_id.starts_with("thread:subagent:") || thread_id.starts_with("thread:delegated-task:") {
        return true;
    }
    if subagent_ids.is_some_and(|parents| parents.contains_key(thread_id)) {
        return true;
    }
    let Some(lineage) = payload.get("lineage") else {
        return false;
    };
    let has_parent = lineage
        .get("parentThreadId")
        .and_then(|v| v.as_str())
        .is_some_and(|s| !s.trim().is_empty());
    if !has_parent {
        return false;
    }
    if let Some(rel) = lineage
        .get("relationshipToParent")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return rel.eq_ignore_ascii_case("subagent")
            || rel.eq_ignore_ascii_case("delegate")
            || rel.eq_ignore_ascii_case("child");
    }
    if payload.get("forkedFrom").is_some_and(|v| !v.is_null()) {
        return false;
    }
    let created_by = payload
        .get("createdBy")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    !created_by.eq_ignore_ascii_case("user")
}

static T3_FB_PROBE_STATE: OnceLock<Mutex<(Option<std::time::Instant>, u8)>> = OnceLock::new();

fn resolve_t3_floating_ball_online(raw_online: bool, has_runtime_file: bool) -> bool {
    let state = T3_FB_PROBE_STATE.get_or_init(|| Mutex::new((None, 0)));
    let Ok(mut guard) = state.lock() else {
        return raw_online;
    };
    if raw_online {
        *guard = (Some(std::time::Instant::now()), 0);
        return true;
    }
    if !has_runtime_file {
        // Server cleanly exited and removed runtime metadata
        *guard = (None, 0);
        return false;
    }
    let (last_ok, misses) = *guard;
    if let Some(ts) = last_ok {
        if ts.elapsed() <= Duration::from_secs(15) && misses < 1 {
            // Absorb a single transient TCP probe hiccup while server-runtime.json is still present
            *guard = (Some(ts), misses.saturating_add(1));
            return true;
        }
    }
    *guard = (last_ok, misses.saturating_add(1));
    false
}

pub fn get_t3_floating_ball_snapshot(
    home_override: Option<&str>,
    baseline_at: &str,
    watermarks: &HashMap<String, String>,
) -> Result<T3FloatingBallSnapshot, String> {
    let env = get_t3_environment_status(home_override);
    let t3_home = PathBuf::from(&env.t3_home);
    let effective_online =
        resolve_t3_floating_ball_online(env.server_online, env.server_origin.is_some());
    if !env.state_db_exists {
        return Ok(T3FloatingBallSnapshot {
            server_online: effective_online,
            live_count: 0,
            working_count: 0,
            waiting_count: 0,
            blocked_count: 0,
            unread_count: 0,
            sessions: Vec::new(),
            hosted_native_ids: Vec::new(),
        });
    }

    let conn = open_state_db_readonly(&t3_home)?;
    query_t3_floating_ball_snapshot_from_conn(&conn, effective_online, baseline_at, watermarks)
}

/// Parse an RFC3339 timestamp into epoch milliseconds for exact cross-format comparison
/// (avoids lexicographic bugs between `...Z` and `...+00:00` or differing fractional digits).
fn parse_rfc3339_epoch_ms(ts: &str) -> Option<i64> {
    let trimmed = ts.trim();
    if trimmed.is_empty() {
        return None;
    }
    chrono::DateTime::parse_from_rfc3339(trimmed)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

fn ts_gt(lhs: &str, rhs: &str) -> bool {
    if lhs.trim().is_empty() {
        return false;
    }
    if rhs.trim().is_empty() {
        return true;
    }
    match (parse_rfc3339_epoch_ms(lhs), parse_rfc3339_epoch_ms(rhs)) {
        (Some(a), Some(b)) => a > b,
        _ => lhs > rhs,
    }
}

fn ts_gte(lhs: &str, rhs: &str) -> bool {
    if lhs.trim().is_empty() {
        return false;
    }
    if rhs.trim().is_empty() {
        return true;
    }
    match (parse_rfc3339_epoch_ms(lhs), parse_rfc3339_epoch_ms(rhs)) {
        (Some(a), Some(b)) => a >= b,
        _ => lhs >= rhs,
    }
}

fn max_ts<'a>(a: &'a str, b: &'a str) -> &'a str {
    if ts_gt(a, b) {
        a
    } else if !b.trim().is_empty() {
        b
    } else {
        a
    }
}

const T3_MANUAL_UNREAD_COLD_SCAN_LIMIT: i64 = 25_000;
const T3_MANUAL_UNREAD_FG_GRACE_MS: i64 = 5_000;

#[derive(Debug, Default, Clone)]
struct T3ManualUnreadEventCache {
    last_sequence: i64,
    active_unread: HashMap<String, (i64, String)>,
}

static T3_MANUAL_UNREAD_CACHE: OnceLock<Mutex<HashMap<String, T3ManualUnreadEventCache>>> =
    OnceLock::new();

fn manual_unread_cache_map() -> &'static Mutex<HashMap<String, T3ManualUnreadEventCache>> {
    T3_MANUAL_UNREAD_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn scan_t3_manual_unread_cold(conn: &Connection) -> HashMap<String, (i64, String)> {
    let mut active: HashMap<String, (i64, String)> = HashMap::new();
    let mut seen_threads: HashSet<String> = HashSet::new();
    let sql = "SELECT sequence, event_type, occurred_at, stream_id
               FROM (
                   SELECT sequence, event_type, occurred_at, stream_id
                   FROM orchestration_events
                   ORDER BY sequence DESC
                   LIMIT ?1
               )
               WHERE event_type IN (
                   'thread.marked-unread',
                   'thread.visit-recorded',
                   'thread.archived',
                   'thread.deleted',
                   'thread.settled',
                   'run.created'
               )
               ORDER BY sequence DESC";
    if let Ok(mut stmt) = conn.prepare(sql) {
        if let Ok(rows) = stmt.query_map([T3_MANUAL_UNREAD_COLD_SCAN_LIMIT], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        }) {
            for (seq, event_type, occurred_at, stream_id) in rows.flatten() {
                if seen_threads.insert(stream_id.clone()) && event_type == "thread.marked-unread" {
                    active.insert(stream_id, (seq, occurred_at));
                }
            }
        }
    }
    active
}

fn fetch_t3_manual_unread_delta(
    conn: &Connection,
    after_seq: i64,
) -> Vec<(i64, String, String, String)> {
    let mut events = Vec::new();
    let sql = "SELECT sequence, event_type, occurred_at, stream_id
               FROM orchestration_events
               WHERE sequence > ?1
                 AND event_type IN (
                     'thread.marked-unread',
                     'thread.visit-recorded',
                     'thread.archived',
                     'thread.deleted',
                     'thread.settled',
                     'run.created'
                 )
               ORDER BY sequence ASC";
    if let Ok(mut stmt) = conn.prepare(sql) {
        if let Ok(rows) = stmt.query_map([after_seq], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        }) {
            for item in rows.flatten() {
                events.push(item);
            }
        }
    }
    events
}

fn apply_t3_manual_unread_delta(
    active: &mut HashMap<String, (i64, String)>,
    events: &[(i64, String, String, String)],
) {
    for (seq, event_type, occurred_at, stream_id) in events {
        if event_type == "thread.marked-unread" {
            active.insert(stream_id.clone(), (*seq, occurred_at.clone()));
        } else {
            active.remove(stream_id);
        }
    }
}

/// Incrementally reads active `thread.marked-unread` markers from T3's `orchestration_events`
/// using primary-key `sequence` tail scanning. Never trusts `lastVisitedAt` (which T3 auto-bumps
/// on background runs); only explicit `thread.marked-unread` events activate an entry, and any
/// higher-sequence `thread.visit-recorded` / `run.created` / `thread.settled` / `thread.archived`
/// / `thread.deleted` event clears it.
fn load_t3_manual_unread_events(conn: &Connection, cutoff_iso: &str) -> HashMap<String, String> {
    if !table_exists(conn, "orchestration_events")
        || !table_has_column(conn, "orchestration_events", "sequence")
        || !table_has_column(conn, "orchestration_events", "event_type")
        || !table_has_column(conn, "orchestration_events", "occurred_at")
        || !table_has_column(conn, "orchestration_events", "stream_id")
    {
        return HashMap::new();
    }

    let max_seq: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(sequence), 0) FROM orchestration_events",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);

    let cache_key = conn
        .path()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(path_key);

    if max_seq <= 0 {
        if let Some(key) = cache_key {
            if let Ok(mut guard) = manual_unread_cache_map().lock() {
                guard.insert(key, T3ManualUnreadEventCache::default());
            }
        }
        return HashMap::new();
    }

    let Some(key) = cache_key else {
        // In-memory / unnamed connection (e.g. unit tests): scan directly without polluting cache.
        return scan_t3_manual_unread_cold(conn)
            .into_iter()
            .filter(|(_, (_, ts))| ts_gte(ts, cutoff_iso))
            .map(|(tid, (_, ts))| (tid, ts))
            .collect();
    };

    let cached_prev_seq = {
        let mut guard = match manual_unread_cache_map().lock() {
            Ok(g) => g,
            Err(_) => return HashMap::new(),
        };
        if let Some(entry) = guard.get_mut(&key) {
            if entry.last_sequence == max_seq {
                entry.active_unread.retain(|_, (_, ts)| ts_gte(ts, cutoff_iso));
                return entry
                    .active_unread
                    .iter()
                    .map(|(tid, (_, ts))| (tid.clone(), ts.clone()))
                    .collect();
            }
            if entry.last_sequence > 0 && entry.last_sequence < max_seq {
                Some(entry.last_sequence)
            } else {
                None
            }
        } else {
            None
        }
    };

    if let Some(prev_seq) = cached_prev_seq {
        let delta = fetch_t3_manual_unread_delta(conn, prev_seq);
        if let Ok(mut guard) = manual_unread_cache_map().lock() {
            if let Some(entry) = guard.get_mut(&key) {
                if entry.last_sequence == prev_seq {
                    apply_t3_manual_unread_delta(&mut entry.active_unread, &delta);
                    let delta_max = delta.last().map(|e| e.0).unwrap_or(0);
                    entry.last_sequence = max_seq.max(delta_max);
                    entry.active_unread.retain(|_, (_, ts)| ts_gte(ts, cutoff_iso));
                    return entry
                        .active_unread
                        .iter()
                        .map(|(tid, (_, ts))| (tid.clone(), ts.clone()))
                        .collect();
                }
            }
        }
    }

    // Cold start or DB reset/compaction (`max_seq < last_sequence`): run bounded tail scan once.
    let mut fresh = scan_t3_manual_unread_cold(conn);
    fresh.retain(|_, (_, ts)| ts_gte(ts, cutoff_iso));
    let result: HashMap<String, String> = fresh
        .iter()
        .map(|(tid, (_, ts))| (tid.clone(), ts.clone()))
        .collect();
    if let Ok(mut guard) = manual_unread_cache_map().lock() {
        guard.insert(
            key,
            T3ManualUnreadEventCache {
                last_sequence: max_seq,
                active_unread: fresh,
            },
        );
    }
    result
}

/// Returns `true` when a thread was manually marked unread in T3 Code within the last 5 seconds,
/// giving the user a brief grace window to switch away before the foreground title watcher stamps
/// an automatic read watermark.
pub fn is_within_manual_unread_grace(marked_unread_at: Option<&str>, now_ms: i64) -> bool {
    let Some(ts) = marked_unread_at else {
        return false;
    };
    let Some(mark_ms) = parse_rfc3339_epoch_ms(ts) else {
        return false;
    };
    let age_ms = now_ms - mark_ms;
    (-60_000..T3_MANUAL_UNREAD_FG_GRACE_MS).contains(&age_ms)
}

/// Strip markdown link targets `](http...)` / `](file...)` so URL query `?` never fools
/// end-of-sentence question detection.
fn strip_markdown_link_urls(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if i + 2 < bytes.len() && bytes[i] == b']' && bytes[i + 1] == b'(' {
            let rest = &s[i + 2..];
            if rest.starts_with("http://")
                || rest.starts_with("https://")
                || rest.starts_with("file://")
            {
                if let Some(close) = rest.find(')') {
                    out.push(']');
                    i += 2 + close + 1;
                    continue;
                }
            }
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Zero-token heuristic: returns `true` when an assistant's final completed reply clearly
/// ends by asking the user a question, requesting confirmation/choice, or asking for info.
pub fn assistant_reply_looks_like_question(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.chars().count() < 3 {
        return false;
    }
    // If the response ends with a fenced code block, treat it as a normal deliverable
    if trimmed.ends_with("```") {
        return false;
    }

    // Focus on the tail (~360 chars) / last 4 non-empty lines to avoid mid-body false positives
    let tail_lines: Vec<&str> = trimmed
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with("---") && !l.starts_with("==="))
        .collect();
    if tail_lines.is_empty() {
        return false;
    }
    let start_idx = tail_lines.len().saturating_sub(4);
    let tail_joined = strip_markdown_link_urls(&tail_lines[start_idx..].join("\n"));
    let tail_lower = tail_joined.to_lowercase();

    // Strong structured decision markers always count (e.g. grill-me rounds / explicit option choices)
    if tail_joined.contains("❓") && (tail_joined.contains("Q1") || tail_joined.contains("Q2")) {
        return true;
    }
    const STRONG_DECISION_CUES: &[&str] = &[
        "请确认",
        "请选择",
        "请回复",
        "请直接回复",
        "请提供",
        "需要你确认",
        "需要您确认",
        "需要提供",
        "告诉我你的选择",
        "确认后再",
        "拍板",
        "选哪",
        "优先做哪",
        "按哪种",
        "你倾向",
    ];
    if STRONG_DECISION_CUES.iter().any(|cue| tail_joined.contains(cue)) {
        return true;
    }

    // Filter out polite sign-off / courtesy offers at the end of a completed deliverable so
    // persistent "待拍板" never gets cluttered by "anything else I can help with?"
    const POLITE_CLOSING_ZH: &[&str] = &[
        "还有什么我可以帮",
        "还有什么需要",
        "还需要我帮",
        "还有其他需要",
        "需要我顺手",
        "需要我帮你打包",
        "需要我帮你提交",
        "需要我直接",
        "随时告诉我",
        "随时叫我",
        "如有需要",
        "如需调整",
        "如需进一步",
    ];
    const POLITE_CLOSING_EN: &[&str] = &[
        "anything else i can help",
        "anything else you'd like",
        "anything else you need",
        "let me know if you need anything",
        "let me know if there's anything else",
        "feel free to ask",
        "how else can i help",
        "would you like me to help with anything else",
    ];
    let last_line = tail_joined.lines().last().unwrap_or("");
    let last_line_lower = last_line.to_lowercase();
    let last_is_polite_offer = POLITE_CLOSING_ZH
        .iter()
        .any(|p| last_line.contains(p))
        || POLITE_CLOSING_EN
            .iter()
            .any(|p| last_line_lower.contains(p));
    if last_is_polite_offer {
        return false;
    }

    // 1. Last non-empty line ends with a question mark (after stripping trailing markdown wrappers)
    let cleaned_last = last_line.trim_end_matches(|c: char| {
        c.is_whitespace() || matches!(c, '*' | '_' | '`' | '"' | '\'' | '”' | '’' | ')' | '）' | ']' | '】')
    });
    if cleaned_last.ends_with('？') || cleaned_last.ends_with('?') {
        return true;
    }

    // 2. Explicit decision / reply prompts in the final paragraph
    const ZH_CUES: &[&str] = &[
        "请告诉我",
        "确认一下",
        "是否需要",
        "是否继续",
        "要不要",
        "你希望",
    ];
    if ZH_CUES.iter().any(|cue| tail_joined.contains(cue)) {
        return true;
    }
    const EN_CUES: &[&str] = &[
        "please confirm",
        "please choose",
        "please reply",
        "please let me know",
        "let me know which",
        "let me know how you'd like",
        "which option",
        "how would you like to proceed",
    ];
    EN_CUES.iter().any(|cue| tail_lower.contains(cue))
}

fn load_latest_assistant_reply_text(
    conn: &Connection,
    thread_id: &str,
    run_id: &str,
) -> Option<String> {
    if !table_exists(conn, "orchestration_v2_projection_messages") {
        return None;
    }
    let has_search_text =
        table_has_column(conn, "orchestration_v2_projection_messages", "search_text");
    let has_run_id = table_has_column(conn, "orchestration_v2_projection_messages", "run_id");
    let text_expr = if has_search_text {
        "COALESCE(NULLIF(search_text, ''), json_extract(payload_json, '$.text'), '')"
    } else {
        "COALESCE(json_extract(payload_json, '$.text'), '')"
    };

    if has_run_id && !run_id.trim().is_empty() {
        let sql = format!(
            "SELECT {text_expr} FROM orchestration_v2_projection_messages
             WHERE thread_id = ?1 AND run_id = ?2 AND role = 'assistant'
             ORDER BY created_at DESC LIMIT 1"
        );
        if let Ok(text) = conn.query_row(&sql, rusqlite::params![thread_id, run_id], |r| {
            r.get::<_, String>(0)
        }) {
            if !text.trim().is_empty() {
                return Some(text);
            }
        }
    }

    let fallback_sql = format!(
        "SELECT {text_expr} FROM orchestration_v2_projection_messages
         WHERE thread_id = ?1 AND role = 'assistant'
         ORDER BY created_at DESC LIMIT 1"
    );
    conn.query_row(&fallback_sql, rusqlite::params![thread_id], |r| {
        r.get::<_, String>(0)
    })
    .ok()
    .filter(|t| !t.trim().is_empty())
}

struct LatestRunInfo {
    run_id: String,
    status: String,
    requested_at: String,
    completed_at: String,
}

struct FailureDetail {
    class: Option<String>,
    message: Option<String>,
    reset_at: Option<String>,
    is_rate_limited: bool,
}

fn load_latest_t3_runs(conn: &Connection) -> HashMap<String, LatestRunInfo> {
    let mut latest_run_by_thread: HashMap<String, LatestRunInfo> = HashMap::new();
    if table_exists(conn, "orchestration_v2_projection_runs") {
        let has_id = table_has_column(conn, "orchestration_v2_projection_runs", "run_id");
        let has_req = table_has_column(conn, "orchestration_v2_projection_runs", "requested_at");
        let has_comp = table_has_column(conn, "orchestration_v2_projection_runs", "completed_at");
        let sql = format!(
            "SELECT r.thread_id, {}, r.status, {}, {}
             FROM orchestration_v2_projection_runs r
             INNER JOIN (
                 SELECT thread_id, MAX(ordinal) AS max_ord
                 FROM orchestration_v2_projection_runs
                 GROUP BY thread_id
             ) m ON r.thread_id = m.thread_id AND r.ordinal = m.max_ord",
            if has_id {
                "COALESCE(r.run_id, '')"
            } else {
                "''"
            },
            if has_req {
                "COALESCE(r.requested_at, '')"
            } else {
                "''"
            },
            if has_comp {
                "COALESCE(r.completed_at, '')"
            } else {
                "''"
            },
        );
        if let Ok(mut stmt) = conn.prepare(&sql) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)
                        .unwrap_or(None)
                        .unwrap_or_default(),
                    r.get::<_, Option<String>>(4)
                        .unwrap_or(None)
                        .unwrap_or_default(),
                ))
            }) {
                for (tid, run_id, status, requested_at, completed_at) in rows.flatten() {
                    latest_run_by_thread.insert(
                        tid,
                        LatestRunInfo {
                            run_id,
                            status,
                            requested_at,
                            completed_at,
                        },
                    );
                }
            }
        }
    }
    latest_run_by_thread
}

fn is_live_t3_status(status: &str) -> bool {
    matches!(
        status,
        "running" | "preparing" | "starting" | "queued" | "waiting"
    )
}

fn has_current_request(pending: &HashMap<String, String>, tid: &str, requested_at: &str) -> bool {
    pending
        .get(tid)
        .is_some_and(|at| at.is_empty() || ts_gte(at, requested_at))
}

#[derive(Default)]
struct T3Subagents {
    parents: HashMap<String, String>,
    by_parent: HashMap<String, ParentSubagentSummary>,
}

#[derive(Default)]
struct ParentSubagentSummary {
    active_subagent_count: usize,
    active_subagent_titles: Vec<String>,
    active_child_ids: Vec<String>,
    earliest_active_started_at: Option<String>,
    has_blocked_subagent: bool,
    failure: Option<SubagentFailure>,
}

struct SubagentFailure {
    status: String,
    at: String,
    title: Option<String>,
    child_id: String,
}

struct SubagentSnapshotContext<'a> {
    pending: &'a HashMap<String, String>,
    cutoff_24h: &'a str,
    cutoff_72h: &'a str,
    watermarks: &'a HashMap<String, String>,
}

fn subagent_title(conn: &Connection, row: &rusqlite::Row<'_>, child_id: &str) -> Option<String> {
    let payload = row
        .get::<_, String>("payload_json")
        .ok()
        .and_then(|json| serde_json::from_str::<Value>(&json).ok());
    for key in ["title", "role", "label"] {
        if let Some(title) = payload
            .as_ref()
            .and_then(|v| v.get(key))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
        {
            return Some(title.to_owned());
        }
    }
    if child_id.is_empty() {
        return None;
    }
    conn.query_row(
        "SELECT title FROM orchestration_v2_projection_threads WHERE thread_id = ?1",
        [child_id],
        |r| r.get::<_, String>(0),
    )
    .ok()
    .map(|s| s.trim().to_owned())
    .filter(|s| !s.is_empty())
}

// Keep the child index even on older projections with no status or parent column.
// Only decode payloads for live work and recent background failures.
fn load_t3_subagents(
    conn: &Connection,
    runs: &HashMap<String, LatestRunInfo>,
    waiting_threads: &HashSet<String>,
    online: bool,
    snapshot: Option<SubagentSnapshotContext<'_>>,
) -> T3Subagents {
    let mut result = T3Subagents::default();
    let table = "orchestration_v2_projection_subagents";
    if !table_exists(conn, table) {
        return result;
    }
    let columns = [
        "thread_id",
        "child_thread_id",
        "status",
        "origin",
        "started_at",
        "completed_at",
        "updated_at",
        "payload_json",
    ]
    .into_iter()
    .filter(|col| table_has_column(conn, table, col))
    .collect::<Vec<_>>();
    let Ok(mut stmt) = conn.prepare(&format!("SELECT {} FROM {table}", columns.join(", "))) else {
        return result;
    };
    let Ok(mut rows) = stmt.query([]) else {
        return result;
    };
    while let Ok(Some(row)) = rows.next() {
        let field = |name: &str| row.get::<_, String>(name).unwrap_or_default();
        let parent = field("thread_id");
        let child = field("child_thread_id");
        if !child.is_empty() {
            result.parents.insert(child.clone(), parent.clone());
        }
        if parent.is_empty() {
            continue;
        }
        let status = field("status");
        let child_run = runs.get(&child);
        let child_waiting = !child.is_empty() && waiting_threads.contains(&child);
        // Idle is common for finished native agents. Only an independent live child
        // run or awaited background wait can establish activity when the projection itself isn't live.
        let live = is_live_t3_status(&status)
            || (!matches!(
                status.as_str(),
                "completed" | "failed" | "interrupted" | "cancelled"
            ) && (child_run.is_some_and(|r| is_live_t3_status(&r.status)) || child_waiting));
        if online && live {
            let summary = result.by_parent.entry(parent).or_default();
            summary.active_subagent_count += 1;
            if let Some(title) = subagent_title(conn, row, &child) {
                summary.active_subagent_titles.push(title);
            }
            let requested = child_run.map_or("", |r| r.requested_at.as_str());
            let mut start = field("started_at");
            if start.is_empty() {
                start = requested.to_owned();
            }
            if !start.is_empty()
                && summary
                    .earliest_active_started_at
                    .as_ref()
                    .is_none_or(|prev| ts_gt(prev, &start))
            {
                summary.earliest_active_started_at = Some(start);
            }
            if !child.is_empty() {
                summary.has_blocked_subagent |= snapshot
                    .as_ref()
                    .is_some_and(|ctx| has_current_request(ctx.pending, &child, requested));
                summary.active_child_ids.push(child);
            }
            summary.failure = None;
            continue;
        }
        let Some(ctx) = &snapshot else { continue };
        let cutoff = match status.as_str() {
            "failed" => ctx.cutoff_72h,
            "interrupted" => ctx.cutoff_24h,
            _ => continue,
        };
        if field("origin") != "app_owned" {
            continue;
        }
        let mut at = field("completed_at");
        if at.is_empty() {
            at = field("updated_at");
        }
        if !ts_gte(&at, cutoff)
            || runs.get(&parent).is_some_and(|r| {
                is_live_t3_status(&r.status)
                    || matches!(r.status.as_str(), "failed" | "interrupted")
                    || !ts_gt(&at, &r.requested_at)
                    || !ts_gt(&at, &r.completed_at)
            })
            || ctx
                .watermarks
                .get(&format!("t3-dismiss:{}", parent.to_lowercase()))
                .is_some_and(|dismissed| ts_gte(dismissed, &at))
        {
            continue;
        }
        let summary = result.by_parent.entry(parent).or_default();
        if summary.active_subagent_count == 0
            && summary
                .failure
                .as_ref()
                .is_none_or(|prev| ts_gt(&at, &prev.at))
        {
            summary.failure = Some(SubagentFailure {
                status,
                at,
                title: subagent_title(conn, row, &child),
                child_id: child,
            });
        }
    }
    result
}

// The project strip reads the projection directly instead of going through T3Overview.
pub(crate) fn t3_project_thread_activity(
    conn: &Connection,
) -> (HashSet<String>, HashSet<String>, HashSet<String>) {
    let runs = load_latest_t3_runs(conn);
    let (_, pt_ctx_latest_by_thread) = load_t3_provider_thread_contexts(conn);
    let active_workflow_waits = load_t3_active_workflow_waits(conn, &Utc::now().to_rfc3339());
    let waiting_threads =
        collect_t3_waiting_thread_ids(&pt_ctx_latest_by_thread, &active_workflow_waits);
    let agents = load_t3_subagents(conn, &runs, &waiting_threads, true, None);
    let mut running: HashSet<_> = runs
        .into_iter()
        .filter_map(|(tid, r)| is_live_t3_status(&r.status).then_some(tid))
        .collect();
    running.extend(agents.by_parent.into_keys());
    let waiting: HashSet<_> = waiting_threads
        .into_iter()
        .filter(|tid| !running.contains(tid))
        .collect();
    (running, waiting, agents.parents.into_keys().collect())
}

/// Core Floating Ball T3 snapshot query (separated so tests can verify live/blocked/unread
/// invariants directly against a SQLite connection without requiring a running T3 daemon).
pub fn query_t3_floating_ball_snapshot_from_conn(
    conn: &Connection,
    server_online: bool,
    baseline_at: &str,
    watermarks: &HashMap<String, String>,
) -> Result<T3FloatingBallSnapshot, String> {
    if !table_exists(conn, "orchestration_v2_projection_threads") {
        return Ok(T3FloatingBallSnapshot {
            server_online,
            live_count: 0,
            working_count: 0,
            waiting_count: 0,
            blocked_count: 0,
            unread_count: 0,
            sessions: Vec::new(),
            hosted_native_ids: Vec::new(),
        });
    }

    let now = Utc::now();
    let cutoff_24h = (now - chrono::Duration::hours(24)).to_rfc3339();

    // 1. Latest pending runtime request timestamp per thread (approvals / user_input).
    // NOTE: A pending request ONLY marks a thread as `blocked` when the thread ALSO has an
    // active live run (`running`/`waiting`/...) whose `requested_at <= pending.created_at`.
    // This prevents stale/archived/interrupted threads from ever surfacing as phantom "待确认".
    let mut pending_request_at: HashMap<String, String> = HashMap::new();
    if server_online && table_exists(conn, "orchestration_v2_projection_runtime_requests") {
        let has_created =
            table_has_column(conn, "orchestration_v2_projection_runtime_requests", "created_at");
        let sql = if has_created {
            "SELECT thread_id, COALESCE(MAX(created_at), '') FROM orchestration_v2_projection_runtime_requests WHERE status = 'pending' GROUP BY thread_id"
        } else {
            "SELECT DISTINCT thread_id, '' FROM orchestration_v2_projection_runtime_requests WHERE status = 'pending'"
        };
        if let Ok(mut stmt) = conn.prepare(sql) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1).unwrap_or(None).unwrap_or_default(),
                ))
            }) {
                for (tid, created) in rows.flatten() {
                    pending_request_at.insert(tid, created);
                }
            }
        }
    }

    // 2. Latest run id + status + requested_at + completed_at per thread
    let latest_run_by_thread = load_latest_t3_runs(conn);
    let (pt_ctx_by_id, pt_ctx_latest_by_thread) = load_t3_provider_thread_contexts(conn);
    let active_workflow_waits = if server_online {
        load_t3_active_workflow_waits(conn, &now.to_rfc3339())
    } else {
        HashMap::new()
    };
    let waiting_thread_ids = if server_online {
        collect_t3_waiting_thread_ids(&pt_ctx_latest_by_thread, &active_workflow_waits)
    } else {
        HashSet::new()
    };

    // 2b. Batch-load structured failure details (`usage_limit`, `resetAt`, `message`) for
    // recent failed runs so floating ball can distinguish rate-limited runs and keep them
    // persistently visible until resolved or explicitly dismissed.
    let cutoff_72h = (now - chrono::Duration::hours(72)).to_rfc3339();
    let mut failure_by_run_id: HashMap<String, FailureDetail> = HashMap::new();
    let mut failure_by_thread_id: HashMap<String, FailureDetail> = HashMap::new();
    if table_exists(conn, "orchestration_v2_projection_turn_items") {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT thread_id, COALESCE(run_id, ''), payload_json
             FROM orchestration_v2_projection_turn_items
             WHERE type = 'error'
               AND status = 'failed'
               AND updated_at >= ?1
             ORDER BY updated_at ASC",
        ) {
            if let Ok(rows) = stmt.query_map([&cutoff_72h], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2).unwrap_or_default(),
                ))
            }) {
                for (tid, rid, pj) in rows.flatten() {
                    let v: Value = serde_json::from_str(&pj).unwrap_or(Value::Null);
                    let f = v.get("failure");
                    let class = f
                        .and_then(|x| x.get("class"))
                        .and_then(|x| x.as_str())
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    let code = f
                        .and_then(|x| x.get("code"))
                        .and_then(|x| x.as_str())
                        .unwrap_or("");
                    let title = v
                        .get("title")
                        .and_then(|x| x.as_str())
                        .unwrap_or("");
                    let msg_raw = f
                        .and_then(|x| x.get("message"))
                        .and_then(|x| x.as_str())
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| (!title.trim().is_empty()).then_some(title));
                    let message = msg_raw.map(|s| {
                        let trimmed = s.trim();
                        if trimmed.chars().count() > 180 {
                            let mut out: String = trimmed.chars().take(180).collect();
                            out.push('…');
                            out
                        } else {
                            trimmed.to_string()
                        }
                    });
                    let reset_at = f
                        .and_then(|x| x.get("resetAt"))
                        .and_then(|x| x.as_str())
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    let class_l = class.as_deref().unwrap_or("").to_lowercase();
                    let code_l = code.to_lowercase();
                    let title_l = title.to_lowercase();
                    let is_rate_limited = matches!(
                        class_l.as_str(),
                        "usage_limit" | "rate_limit" | "rate_limited" | "quota_exceeded"
                    ) || code_l.contains("limit")
                        || code_l.contains("quota")
                        || code_l.contains("429")
                        || title_l.contains("usage limit")
                        || title_l.contains("rate limit");
                    let detail = FailureDetail {
                        class: class.clone(),
                        message: message.clone(),
                        reset_at: reset_at.clone(),
                        is_rate_limited,
                    };
                    if !rid.is_empty() {
                        failure_by_run_id.insert(
                            rid,
                            FailureDetail {
                                class,
                                message,
                                reset_at,
                                is_rate_limited,
                            },
                        );
                    }
                    failure_by_thread_id.insert(tid, detail);
                }
            }
        }
    }

    let subagents = load_t3_subagents(
        conn,
        &latest_run_by_thread,
        &waiting_thread_ids,
        server_online,
        Some(SubagentSnapshotContext {
            pending: &pending_request_at,
            cutoff_24h: &cutoff_24h,
            cutoff_72h: &cutoff_72h,
            watermarks,
        }),
    );
    let live_children: Vec<_> = subagents.by_parent.values()
        .flat_map(|s| &s.active_child_ids).collect();

    // 3. Map thread_id -> native provider session IDs (for exact Claude / AGY deduplication).
    // Align window to 72h (matching candidate thread window below) so sessions finishing >24h
    // after provider-thread creation never appear twice.
    let mut native_ids_by_thread: HashMap<String, Vec<String>> = HashMap::new();
    let mut all_hosted_native_ids: HashSet<String> = HashSet::new();
    if table_exists(conn, "orchestration_v2_projection_provider_threads") {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT thread_id, json_extract(payload_json, '$.nativeThreadRef.nativeId')
             FROM orchestration_v2_projection_provider_threads
             WHERE thread_id IS NOT NULL
               AND (status IN ('running', 'active', 'ready') OR updated_at >= ?1
                    OR thread_id IN (SELECT value FROM json_each(?2)))",
        ) {
            let child_ids = serde_json::json!(live_children).to_string();
            if let Ok(rows) = stmt.query_map([&cutoff_72h, &child_ids], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1).unwrap_or(None),
                ))
            }) {
                for (tid, nid_opt) in rows.flatten() {
                    if let Some(nid) = nid_opt.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
                        all_hosted_native_ids.insert(nid.to_lowercase());
                        native_ids_by_thread.entry(tid).or_default().push(nid);
                    }
                }
            }
        }
    }

    // 3b. Incrementally load active T3 manual `thread.marked-unread` events (72h window)
    let manual_unread_by_thread = load_t3_manual_unread_events(conn, &cutoff_72h);

    // 4. Query non-deleted, non-archived candidate threads (either recent 72h or live)
    let mut stmt = conn
        .prepare(
            "SELECT t.thread_id, t.project_id, COALESCE(p.title, '未知项目'),
                    COALESCE(p.workspace_root, ''), t.title, t.default_provider,
                    t.updated_at, t.payload_json
             FROM orchestration_v2_projection_threads t
             LEFT JOIN projection_projects p ON p.project_id = t.project_id
             WHERE t.deleted_at IS NULL
               AND t.archived_at IS NULL
               AND (
                   p.archived_at IS NULL
                   OR t.thread_id IN (
                       SELECT thread_id FROM orchestration_v2_projection_runs
                       WHERE status IN ('running', 'preparing', 'starting', 'queued', 'waiting')
                   )
               )
               AND (t.updated_at >= ?1 OR t.thread_id IN (
                   SELECT thread_id FROM orchestration_v2_projection_runs
                   WHERE status IN ('running', 'preparing', 'starting', 'queued', 'waiting')
               ))
             ORDER BY t.updated_at DESC
             LIMIT 120",
        )
        .map_err(|e| format!("查询 T3 悬浮窗会话失败: {e}"))?;

    struct CandidateThreadRow {
        thread_id: String,
        project_id: String,
        project_title: String,
        workspace_root_raw: String,
        title: String,
        default_provider: String,
        updated_at: String,
        payload_json: String,
    }
    let map_candidate_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<CandidateThreadRow> {
        Ok(CandidateThreadRow {
            thread_id: r.get::<_, String>(0)?,
            project_id: r.get::<_, String>(1)?,
            project_title: r.get::<_, String>(2)?,
            workspace_root_raw: r.get::<_, String>(3)?,
            title: r.get::<_, String>(4)?,
            default_provider: r.get::<_, String>(5)?,
            updated_at: r.get::<_, String>(6)?,
            payload_json: r.get::<_, String>(7).unwrap_or_default(),
        })
    };

    let mut candidate_rows: Vec<CandidateThreadRow> = Vec::new();
    let mut seen_candidate_ids: HashSet<String> = HashSet::new();
    {
        let rows = stmt
            .query_map([&cutoff_72h], map_candidate_row)
            .map_err(|e| format!("读取 T3 悬浮窗会话失败: {e}"))?;
        for row in rows.flatten() {
            seen_candidate_ids.insert(row.thread_id.clone());
            candidate_rows.push(row);
        }
    }

    // The parent may have stopped updating days ago, or fallen outside the top 120.
    if !manual_unread_by_thread.is_empty()
        || !subagents.by_parent.is_empty()
        || !waiting_thread_ids.is_empty()
    {
        if let Ok(mut single_stmt) = conn.prepare(
            "SELECT t.thread_id, t.project_id, COALESCE(p.title, '未知项目'),
                    COALESCE(p.workspace_root, ''), t.title, t.default_provider,
                    t.updated_at, t.payload_json
             FROM orchestration_v2_projection_threads t
             LEFT JOIN projection_projects p ON p.project_id = t.project_id
             WHERE t.thread_id = ?1
               AND t.deleted_at IS NULL
               AND t.archived_at IS NULL
               AND (p.archived_at IS NULL OR ?2)",
        ) {
            for tid in manual_unread_by_thread
                .keys()
                .chain(subagents.by_parent.keys())
                .chain(waiting_thread_ids.iter())
            {
                if seen_candidate_ids.contains(tid) {
                    continue;
                }
                let live = subagents
                    .by_parent
                    .get(tid)
                    .is_some_and(|s| s.active_subagent_count > 0)
                    || waiting_thread_ids.contains(tid);
                if let Ok(row) = single_stmt.query_row(rusqlite::params![tid, live], map_candidate_row) {
                    seen_candidate_ids.insert(row.thread_id.clone());
                    candidate_rows.push(row);
                }
            }
        }
    }

    let mut sessions: Vec<T3FloatingBallSession> = Vec::new();
    let mut live_count = 0usize;
    let mut working_count = 0usize;
    let mut waiting_count = 0usize;
    let mut blocked_count = 0usize;
    let mut unread_count = 0usize;

    for row in candidate_rows {
        let CandidateThreadRow {
            thread_id,
            project_id,
            project_title,
            workspace_root_raw,
            title,
            default_provider,
            updated_at,
            payload_json,
        } = row;

        let payload: Value = serde_json::from_str(&payload_json).unwrap_or(Value::Null);
        let settled_at = payload.get("settledAt").and_then(|v| v.as_str()).unwrap_or("");
        let unsettled_at = payload.get("unsettledAt").and_then(|v| v.as_str()).unwrap_or("");
        let is_settled =
            !settled_at.is_empty() && (unsettled_at.is_empty() || ts_gt(settled_at, unsettled_at));
        if is_settled {
            continue;
        }
        // Skip genuine subagent threads in floating ball, but NEVER drop user-created
        // fork / handoff / compact threads (`relationshipToParent: "fork"`).
        if is_t3_subagent_thread(&thread_id, &payload, Some(&subagents.parents)) {
            continue;
        }

        let provider = payload
            .get("modelSelection")
            .and_then(|m| m.get("instanceId").or_else(|| m.get("provider")))
            .and_then(|v| v.as_str())
            .unwrap_or(&default_provider)
            .to_string();

        let active_pt_hint = payload
            .get("activeProviderThreadId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty());

        let latest_run = latest_run_by_thread.get(&thread_id);
        let run_id = latest_run.map(|r| r.run_id.as_str()).unwrap_or("");
        let own_status = latest_run.map_or("idle", |r| r.status.as_str());
        let run_requested_at = latest_run.map_or("", |r| r.requested_at.as_str());
        let own_is_running = server_online && is_live_t3_status(own_status);
        let summary = subagents.by_parent.get(&thread_id);
        let active_subagent_count = summary.map_or(0, |s| s.active_subagent_count);
        let (pt_wait_count, pt_wait_title) = if server_online {
            resolve_t3_awaited_background_tasks(
                &thread_id,
                active_pt_hint,
                &pt_ctx_by_id,
                &pt_ctx_latest_by_thread,
            )
        } else {
            (0, None)
        };
        let (wf_wait_count, wf_wait_title) = active_workflow_waits
            .get(&thread_id)
            .cloned()
            .unwrap_or((0, None));
        let waiting_task_count = if server_online {
            pt_wait_count + wf_wait_count
        } else {
            0
        };
        let waiting_task_title = if waiting_task_count > 0 {
            pt_wait_title.or(wf_wait_title)
        } else {
            None
        };
        let is_actively_working = own_is_running || active_subagent_count > 0;
        let is_waiting = server_online && !is_actively_working && waiting_task_count > 0;
        let is_running = is_actively_working || is_waiting;
        let is_blocked = (own_is_running
            && has_current_request(&pending_request_at, &thread_id, run_requested_at))
            || summary.is_some_and(|s| s.has_blocked_subagent);

        // Evaluate a background failure as the parent's terminal event, keeping the
        // parent thread/run identity for navigation, read and dismissal watermarks.
        let bubbled = summary.and_then(|s| s.failure.as_ref());
        let (run_st, run_completed_at) = match bubbled {
            Some(f) => (f.status.as_str(), f.at.as_str()),
            None => (own_status, latest_run.map_or("", |r| r.completed_at.as_str())),
        };

        // Do NOT trust T3's `lastVisitedAt`: T3 automatically bumps `lastVisitedAt` ~15-60ms
        // after completion on the active tab (even in background) and ~120s after completion on
        // all idle background threads, which caused unread red dots to vanish silently.
        // Instead rely solely on AI-PM's own `baseline_at` + `session_read_watermarks` (plus
        // natural clearing when a new run starts, the thread is settled/archived, or 24h passes).
        let wm_key = format!("t3:{}", thread_id.to_lowercase());
        let local_seen = watermarks.get(&wm_key).map(|s| s.as_str()).unwrap_or("");
        let effective_seen = max_ts(baseline_at, local_seen);

        let dismiss_key = format!("t3-dismiss:{}", thread_id.to_lowercase());
        let dismissed_at = watermarks.get(&dismiss_key).map(|s| s.as_str()).unwrap_or("");
        let is_dismissed =
            !dismissed_at.is_empty() && !run_completed_at.is_empty() && ts_gte(dismissed_at, run_completed_at);

        // True terminal-run unread check: notify on `completed`, `failed`, and `interrupted`
        // (keep user-initiated `cancelled` / `rolled_back` quiet). Metadata-only updates
        // (`thread.unarchive`, `pin`, `rename`, imported cards with no run) never false-trigger.
        let is_notable_terminal = matches!(run_st, "completed" | "failed" | "interrupted");
        let is_run_unread = !is_blocked
            && !is_running
            && !is_dismissed
            && is_notable_terminal
            && !run_completed_at.is_empty()
            && ts_gte(run_completed_at, &cutoff_24h)
            && ts_gt(run_completed_at, effective_seen);

        // Explicit manual unread signal from T3 (`orchestration_events` `thread.marked-unread`),
        // cleared by a higher-sequence visit/run/settle/archive event or AI-PM read/dismiss watermark.
        let manual_unread_at = manual_unread_by_thread
            .get(&thread_id)
            .filter(|_| bubbled.is_none())
            .map(|s| s.as_str())
            .filter(|m_at| {
                !is_blocked
                    && !is_running
                    && ts_gte(m_at, &cutoff_72h)
                    && ts_gt(m_at, effective_seen)
                    && (dismissed_at.is_empty() || ts_gt(m_at, dismissed_at))
            });
        let is_unread = is_run_unread || manual_unread_at.is_some();

        // Unresolved `failed` / `usage_limit` runs stay persistently visible in the floating ball
        // (up to 72h) even after the user peeks at T3 or clicks "mark all read", clearing only when
        // a new run starts, the thread is settled/archived, or the user explicitly dismisses it.
        let is_sticky_failed = !is_blocked
            && !is_running
            && run_st == "failed"
            && !run_completed_at.is_empty()
            && ts_gte(run_completed_at, &cutoff_72h)
            && !is_dismissed;

        // Genuine decision questions (`needs_reply`) also stay persistently visible for up to 24h
        // after the user peeks into T3 ("待拍板"), clearing only when they reply (new run),
        // settle/archive, or click ✓/× (`t3-dismiss:<tid>`).
        let candidate_completed_question = !is_blocked
            && !is_running
            && !is_dismissed
            && run_st == "completed"
            && !run_completed_at.is_empty()
            && ts_gte(run_completed_at, &cutoff_24h);
        let needs_reply = if candidate_completed_question {
            load_latest_assistant_reply_text(conn, &thread_id, run_id)
                .map(|txt| assistant_reply_looks_like_question(&txt))
                .unwrap_or(false)
        } else {
            false
        };
        let is_sticky_issue = is_sticky_failed || needs_reply;

        if !is_blocked && !is_running && !is_unread && !is_sticky_issue {
            continue;
        }

        let failure_detail = if let Some(f) = bubbled {
            latest_run_by_thread.get(&f.child_id)
                .and_then(|run| failure_by_run_id.get(&run.run_id))
                .or_else(|| failure_by_thread_id.get(&f.child_id))
        } else if !is_running && run_st == "failed" {
            if !run_id.is_empty() {
                failure_by_run_id
                    .get(run_id)
                    .or_else(|| failure_by_thread_id.get(&thread_id))
            } else {
                failure_by_thread_id.get(&thread_id)
            }
        } else {
            None
        };
        let is_rate_limited = failure_detail.is_some_and(|d| d.is_rate_limited);

        let (state, is_live) = if is_blocked {
            blocked_count += 1;
            live_count += 1;
            ("blocked".to_string(), true)
        } else if is_actively_working {
            working_count += 1;
            live_count += 1;
            ("working".to_string(), true)
        } else if is_waiting {
            waiting_count += 1;
            live_count += 1;
            ("waiting".to_string(), true)
        } else {
            if is_unread {
                unread_count += 1;
            }
            let st = if is_rate_limited {
                "rate_limited".to_string()
            } else {
                run_st.to_string()
            };
            (st, false)
        };

        let mut hosted = native_ids_by_thread.remove(&thread_id).unwrap_or_default();
        if let Some(summary) = summary {
            for child in &summary.active_child_ids {
                hosted.extend(native_ids_by_thread.remove(child).unwrap_or_default());
            }
        }
        for nid in &hosted {
            all_hosted_native_ids.insert(nid.to_lowercase());
        }

        let display_updated_at = if let Some(m_at) = manual_unread_at {
            if !run_completed_at.is_empty() {
                max_ts(run_completed_at, m_at).to_string()
            } else {
                m_at.to_string()
            }
        } else if (is_unread || is_sticky_issue) && !run_completed_at.is_empty() {
            run_completed_at.to_string()
        } else {
            updated_at
        };

        let (active_provider_thread_id, context_used_tokens, context_max_tokens) =
            resolve_t3_thread_context(
                &thread_id,
                &provider,
                active_pt_hint,
                &pt_ctx_by_id,
                &pt_ctx_latest_by_thread,
            );

        sessions.push(T3FloatingBallSession {
            thread_id,
            project_id,
            project_title,
            workspace_root: normalize_display_path(&workspace_root_raw),
            title,
            provider,
            state,
            is_live,
            is_unread,
            marked_unread_at: manual_unread_at.map(|s| s.to_string()),
            is_sticky_issue,
            needs_reply,
            updated_at: display_updated_at,
            active_subagent_count,
            active_subagent_title: summary.and_then(|s| s.active_subagent_titles.first().cloned()),
            failed_subagent_title: bubbled.and_then(|f| f.title.clone()),
            waiting_task_count,
            waiting_task_title,
            started_at: if own_is_running {
                (!run_requested_at.is_empty()).then(|| run_requested_at.to_string())
            } else if active_subagent_count > 0 {
                summary.and_then(|s| s.earliest_active_started_at.clone())
            } else if is_waiting {
                if !run_completed_at.is_empty() {
                    Some(run_completed_at.to_string())
                } else {
                    (!run_requested_at.is_empty()).then(|| run_requested_at.to_string())
                }
            } else {
                None
            },
            latest_run_id: (!run_id.is_empty()).then(|| run_id.to_string()),
            failure_class: failure_detail.and_then(|d| d.class.clone()),
            failure_message: failure_detail.and_then(|d| d.message.clone()),
            reset_at: failure_detail.and_then(|d| d.reset_at.clone()),
            hosted_native_ids: hosted,
            active_provider_thread_id,
            context_used_tokens,
            context_max_tokens,
        });
    }

    sessions.sort_by(|a, b| {
        let rank = |s: &T3FloatingBallSession| {
            if s.is_live && s.state == "blocked" {
                0
            } else if s.state == "rate_limited" {
                1
            } else if (s.is_unread || s.is_sticky_issue)
                && matches!(s.state.as_str(), "failed" | "interrupted")
            {
                2
            } else if s.is_unread && s.needs_reply {
                3
            } else if s.is_unread {
                4
            } else if s.is_live && s.state != "waiting" {
                5
            } else if s.is_live && s.state == "waiting" {
                6
            } else {
                7
            }
        };
        rank(a).cmp(&rank(b)).then_with(|| {
            if ts_gt(&b.updated_at, &a.updated_at) {
                std::cmp::Ordering::Greater
            } else if ts_gt(&a.updated_at, &b.updated_at) {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Equal
            }
        })
    });

    Ok(T3FloatingBallSnapshot {
        server_online,
        live_count,
        working_count,
        waiting_count,
        blocked_count,
        unread_count,
        sessions,
        hosted_native_ids: all_hosted_native_ids.into_iter().collect(),
    })
}

#[cfg(windows)]
fn activate_hwnd_to_foreground(hwnd: *mut std::ffi::c_void) {
    use std::ffi::c_void;
    const SW_RESTORE: i32 = 9;
    const SW_SHOW: i32 = 5;

    #[link(name = "user32")]
    extern "system" {
        fn IsIconic(hwnd: *mut c_void) -> i32;
        fn ShowWindow(hwnd: *mut c_void, n_cmd_show: i32) -> i32;
        fn GetForegroundWindow() -> *mut c_void;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, lpdw_process_id: *mut u32) -> u32;
        fn AttachThreadInput(id_attach: u32, id_attach_to: u32, f_attach: i32) -> i32;
        fn BringWindowToTop(hwnd: *mut c_void) -> i32;
        fn SetForegroundWindow(hwnd: *mut c_void) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentThreadId() -> u32;
    }

    unsafe {
        if IsIconic(hwnd) != 0 {
            ShowWindow(hwnd, SW_RESTORE);
        } else {
            ShowWindow(hwnd, SW_SHOW);
        }
        let fg = GetForegroundWindow();
        let mut fg_pid: u32 = 0;
        let fg_thread = if !fg.is_null() {
            GetWindowThreadProcessId(fg, &mut fg_pid)
        } else {
            0
        };
        let cur_thread = GetCurrentThreadId();
        if fg_thread != 0 && fg_thread != cur_thread {
            AttachThreadInput(cur_thread, fg_thread, 1);
            BringWindowToTop(hwnd);
            SetForegroundWindow(hwnd);
            AttachThreadInput(cur_thread, fg_thread, 0);
        } else {
            BringWindowToTop(hwnd);
            SetForegroundWindow(hwnd);
        }
    }
}

#[cfg(windows)]
fn is_t3_desktop_process(pid: u32) -> bool {
    use std::ffi::c_void;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(
            dw_desired_access: u32,
            b_inherit_handle: i32,
            dw_process_id: u32,
        ) -> *mut c_void;
        fn QueryFullProcessImageNameW(
            h_process: *mut c_void,
            dw_flags: u32,
            lp_exe_name: *mut u16,
            lpdw_size: *mut u32,
        ) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    if pid == 0 {
        return false;
    }
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut buf = [0u16; 512];
        let mut size = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut size);
        CloseHandle(handle);
        if ok == 0 || size == 0 {
            return false;
        }
        let full = String::from_utf16_lossy(&buf[..size as usize]);
        let exe_lower = Path::new(&full)
            .file_name()
            .map(|n| n.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        (exe_lower.contains("t3 code") || exe_lower.contains("t3code"))
            && !exe_lower.contains("resource-monitor")
    }
}

#[cfg(windows)]
fn bring_t3_desktop_window_to_front() -> bool {
    use std::ffi::c_void;

    #[link(name = "user32")]
    extern "system" {
        fn EnumWindows(
            cb: extern "system" fn(*mut c_void, isize) -> i32,
            lparam: isize,
        ) -> i32;
        fn IsWindowVisible(hwnd: *mut c_void) -> i32;
        fn GetWindowTextLengthW(hwnd: *mut c_void) -> i32;
        fn GetWindowTextW(hwnd: *mut c_void, lp_string: *mut u16, n_max_count: i32) -> i32;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, lpdw_process_id: *mut u32) -> u32;
    }

    struct SearchState {
        by_process: *mut c_void,
        by_title: *mut c_void,
    }

    extern "system" fn enum_proc(hwnd: *mut c_void, lparam: isize) -> i32 {
        unsafe {
            if IsWindowVisible(hwnd) == 0 || GetWindowTextLengthW(hwnd) <= 0 {
                return 1;
            }
            let state = &mut *(lparam as *mut SearchState);
            let mut pid: u32 = 0;
            GetWindowThreadProcessId(hwnd, &mut pid);
            if state.by_process.is_null() && is_t3_desktop_process(pid) {
                state.by_process = hwnd;
                return 0;
            }
            if state.by_title.is_null() {
                let mut buf = [0u16; 256];
                let len = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
                if len > 0 {
                    let title = String::from_utf16_lossy(&buf[..len as usize]);
                    if title.contains("T3 Code") {
                        state.by_title = hwnd;
                    }
                }
            }
            1
        }
    }

    let mut state = SearchState {
        by_process: std::ptr::null_mut(),
        by_title: std::ptr::null_mut(),
    };
    unsafe {
        EnumWindows(enum_proc, &mut state as *mut SearchState as isize);
        let target = if !state.by_process.is_null() {
            state.by_process
        } else {
            state.by_title
        };
        if !target.is_null() {
            activate_hwnd_to_foreground(target);
            return true;
        }
    }
    false
}

#[cfg(not(windows))]
fn bring_t3_desktop_window_to_front() -> bool {
    false
}

// ============================================================================
// 8b. T3 Code Desktop Foreground Window Auto-Read Watcher
// ============================================================================

const T3_FG_DWELL_REQUIRED: Duration = Duration::from_millis(1500);
const T3_FG_RECHECK_INTERVAL: Duration = Duration::from_secs(3);
const T3_FG_MAX_USER_IDLE_MS: u32 = 15_000;

fn normalize_ws_single(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Strip localized/English status prefixes, leading status symbols/counters, and trailing app
/// names from a T3 Code desktop window title so it can be matched reliably against thread titles
/// (e.g. `"工作中: 用 Neon 指挥 Helium 执行任务 - MAGE"` -> `"用 Neon 指挥 Helium 执行任务 - MAGE"`).
pub fn strip_t3_window_title_decorations(raw: &str) -> String {
    let mut s = normalize_ws_single(raw);
    if s.is_empty() {
        return s;
    }

    // Strip optional trailing app suffix (case-insensitive)
    for suffix in [
        " - t3 code (beta)",
        " — t3 code (beta)",
        " | t3 code (beta)",
        " - t3 code",
        " — t3 code",
        " | t3 code",
    ] {
        let lower = s.to_lowercase();
        if lower.ends_with(suffix) && s.len() > suffix.len() {
            let cut = s.len() - suffix.len();
            if s.is_char_boundary(cut) {
                s = s[..cut].trim().to_string();
            }
        }
    }

    // Strip optional leading unread counter like `(2) ` or `[2] `
    let strip_leading_counter = |input: &str| -> Option<String> {
        let trimmed = input.trim_start();
        let (open, close) = if trimmed.starts_with('(') {
            ('(', ')')
        } else if trimmed.starts_with('[') {
            ('[', ']')
        } else {
            return None;
        };
        let end_idx = trimmed.find(close)?;
        let inner = &trimmed[open.len_utf8()..end_idx];
        if !inner.is_empty() && inner.chars().all(|c| c.is_ascii_digit()) {
            Some(trimmed[end_idx + close.len_utf8()..].trim_start().to_string())
        } else {
            None
        }
    };
    if let Some(rest) = strip_leading_counter(&s) {
        s = rest;
    }

    // Strip leading status glyphs / dots / emojis
    let trimmed_glyphs = s.trim_start_matches(|c: char| {
        matches!(
            c,
            '●' | '•' | '◉' | '○' | '✓' | '✔' | '✕' | '✗' | '⏳' | '⚡' | '🔴' | '🟡' | '🟢'
                | '🔵' | '🟠' | '🟣' | '⚠' | '⏸' | '▶' | '✨' | '🤖' | '💬' | '🔔' | '\u{fe0f}'
        ) || c.is_whitespace()
    });
    if trimmed_glyphs.len() != s.len() {
        s = trimmed_glyphs.to_string();
    }

    // Strip known leading status prefix (`<status>:` or `<status>：`)
    const STATUS_PREFIXES: &[&str] = &[
        "工作中",
        "运行中",
        "已完成",
        "完成",
        "失败",
        "出错",
        "错误",
        "已中断",
        "中断",
        "等待中",
        "待确认",
        "等待确认",
        "需要输入",
        "待回复",
        "待拍板",
        "额度受限",
        "受限",
        "working",
        "running",
        "done",
        "completed",
        "failed",
        "error",
        "interrupted",
        "waiting",
        "blocked",
        "needs input",
        "needs reply",
        "pending",
        "rate limited",
        "idle",
    ];
    let lower = s.to_lowercase();
    for prefix in STATUS_PREFIXES {
        if let Some(rest_lower) = lower.strip_prefix(prefix) {
            let trimmed_rest_lower = rest_lower.trim_start();
            if trimmed_rest_lower.starts_with(':') || trimmed_rest_lower.starts_with('：') {
                let colon_byte = s
                    .find(':')
                    .or_else(|| s.find('：'))
                    .map(|idx| {
                        let ch_len = if s[idx..].starts_with('：') {
                            '：'.len_utf8()
                        } else {
                            1
                        };
                        idx + ch_len
                    });
                if let Some(after) = colon_byte {
                    s = s[after..].trim().to_string();
                    break;
                }
            }
        }
    }

    normalize_ws_single(&s)
}

fn is_generic_t3_thread_title(clean_lower: &str) -> bool {
    matches!(
        clean_lower.trim(),
        "" | "new thread"
            | "untitled"
            | "untitled thread"
            | "新对话"
            | "新线程"
            | "未命名"
            | "未命名对话"
            | "未命名线程"
            | "t3 code"
            | "t3 code (beta)"
    )
}

fn titles_match_with_truncation(left: &str, target: &str) -> bool {
    if left.is_empty() || target.is_empty() {
        return false;
    }
    if left == target {
        return true;
    }
    let left_trimmed = left.trim_end_matches(['…', '.', ' ']);
    if left_trimmed.chars().count() >= 6 && target.starts_with(left_trimmed) {
        return true;
    }
    let target_trimmed = target.trim_end_matches(['…', '.', ' ']);
    if target_trimmed.chars().count() >= 6 && left.starts_with(target_trimmed) {
        return true;
    }
    false
}

fn t3_session_matches_clean_title(clean_lower: &str, session: &T3FloatingBallSession) -> bool {
    let sess_title = normalize_ws_single(&session.title).to_lowercase();
    if is_generic_t3_thread_title(&sess_title) {
        return false;
    }

    let mut proj_candidates: Vec<String> = Vec::new();
    let pt = normalize_ws_single(&session.project_title).to_lowercase();
    if !pt.is_empty() && pt != "未知项目" {
        proj_candidates.push(pt);
    }
    if !session.workspace_root.trim().is_empty() {
        if let Some(folder) = Path::new(session.workspace_root.trim())
            .file_name()
            .and_then(|n| n.to_str())
        {
            let folder_l = normalize_ws_single(folder).to_lowercase();
            if !folder_l.is_empty() && !proj_candidates.iter().any(|p| p == &folder_l) {
                proj_candidates.push(folder_l);
            }
        }
    }

    let mut matched_project_suffix = false;
    for proj in &proj_candidates {
        for sep in [" - ", " — ", " – ", " | "] {
            let suffix = format!("{sep}{proj}");
            if let Some(left) = clean_lower.strip_suffix(&suffix) {
                matched_project_suffix = true;
                if titles_match_with_truncation(left.trim(), &sess_title) {
                    return true;
                }
            }
        }
    }

    // Conservative fallback only when the window title carries no project separator at all
    if !matched_project_suffix
        && !clean_lower.contains(" - ")
        && !clean_lower.contains(" — ")
        && !clean_lower.contains(" | ")
        && sess_title.chars().count() >= 6
        && clean_lower == sess_title
    {
        return true;
    }

    false
}

/// Conservatively resolves a T3 Code foreground window title to a single unambiguous unread
/// session. Returns `None` if zero or multiple sessions in the snapshot match (never guesses on
/// duplicate titles or generic placeholder titles).
pub fn resolve_unique_unread_t3_session_for_window_title<'a>(
    raw_window_title: &str,
    sessions: &'a [T3FloatingBallSession],
) -> Option<&'a T3FloatingBallSession> {
    let clean_lower = strip_t3_window_title_decorations(raw_window_title).to_lowercase();
    if is_generic_t3_thread_title(&clean_lower) {
        return None;
    }

    let matches: Vec<&T3FloatingBallSession> = sessions
        .iter()
        .filter(|s| t3_session_matches_clean_title(&clean_lower, s))
        .collect();

    if matches.len() != 1 {
        return None;
    }

    let candidate = matches[0];
    if candidate.is_unread {
        Some(candidate)
    } else {
        None
    }
}

/// Pure dwell + anti-AFK state machine for T3 foreground window auto-read detection.
#[derive(Debug, Default)]
pub struct T3ForegroundReadTracker {
    current_key: Option<String>,
    last_raw_title: Option<String>,
    entered_at: Option<Instant>,
    last_checked_at: Option<Instant>,
    last_marked: HashMap<String, String>,
}

impl T3ForegroundReadTracker {
    pub fn new() -> Self {
        Self::default()
    }

    /// Observe the current foreground T3 window title (`None` when T3 is not focused or is
    /// minimized) along with system input idle time in ms. Returns `Some(raw_title)` when the
    /// user has actively dwelled on the same thread for >= 1.5s and a snapshot check is due.
    pub fn observe(
        &mut self,
        fg_title: Option<&str>,
        idle_ms: u32,
        now: Instant,
    ) -> Option<String> {
        let Some(raw) = fg_title else {
            self.reset_focus();
            return None;
        };

        let key = strip_t3_window_title_decorations(raw).to_lowercase();
        if is_generic_t3_thread_title(&key) {
            self.reset_focus();
            return None;
        }

        // Anti-AFK guard: if the user left T3 open in the foreground and walked away, pause
        // dwell accumulation until they interact again (and then require a fresh 1.5s dwell).
        if idle_ms >= T3_FG_MAX_USER_IDLE_MS {
            self.entered_at = None;
            self.last_checked_at = None;
            return None;
        }

        let same_key = self.current_key.as_deref() == Some(key.as_str());
        if !same_key {
            self.current_key = Some(key);
            self.last_raw_title = Some(raw.to_string());
            self.entered_at = Some(now);
            self.last_checked_at = None;
            return None;
        }

        // Same thread stayed focused; if raw status prefix changed (e.g. `工作中: ...` -> `...`),
        // clear the recheck throttle so completion clears the unread dot on the very next tick.
        if self.last_raw_title.as_deref() != Some(raw) {
            self.last_raw_title = Some(raw.to_string());
            self.last_checked_at = None;
        }

        let entered = *self.entered_at.get_or_insert(now);
        if now.saturating_duration_since(entered) < T3_FG_DWELL_REQUIRED {
            return None;
        }

        if self
            .last_checked_at
            .is_some_and(|t| now.saturating_duration_since(t) < T3_FG_RECHECK_INTERVAL)
        {
            return None;
        }

        self.last_checked_at = Some(now);
        Some(raw.to_string())
    }

    pub fn should_mark(&self, thread_id: &str, completed_at: &str) -> bool {
        let key = thread_id.to_lowercase();
        match self.last_marked.get(&key) {
            Some(prev) => prev != completed_at,
            None => true,
        }
    }

    pub fn record_marked(&mut self, thread_id: &str, completed_at: &str) {
        if self.last_marked.len() >= 256 {
            self.last_marked.clear();
        }
        self.last_marked
            .insert(thread_id.to_lowercase(), completed_at.to_string());
    }

    fn reset_focus(&mut self) {
        self.current_key = None;
        self.last_raw_title = None;
        self.entered_at = None;
        self.last_checked_at = None;
    }
}

#[cfg(windows)]
fn get_foreground_t3_window_title_and_idle(
    pid_cache: &mut Option<(u32, bool)>,
) -> Option<(String, u32)> {
    use std::ffi::c_void;

    #[repr(C)]
    struct LastInputInfo {
        cb_size: u32,
        dw_time: u32,
    }

    #[link(name = "user32")]
    extern "system" {
        fn GetForegroundWindow() -> *mut c_void;
        fn IsIconic(hwnd: *mut c_void) -> i32;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, lpdw_process_id: *mut u32) -> u32;
        fn GetWindowTextW(hwnd: *mut c_void, buf: *mut u16, max_count: i32) -> i32;
        fn GetLastInputInfo(plii: *mut LastInputInfo) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetTickCount() -> u32;
    }

    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_null() || IsIconic(hwnd) != 0 {
            return None;
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 {
            return None;
        }
        let is_t3 = match *pid_cache {
            Some((cached_pid, cached_res)) if cached_pid == pid => cached_res,
            _ => {
                let res = is_t3_desktop_process(pid);
                *pid_cache = Some((pid, res));
                res
            }
        };
        if !is_t3 {
            return None;
        }

        let mut buf = [0u16; 512];
        let len = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        if len <= 0 {
            return None;
        }
        let title = String::from_utf16_lossy(&buf[..len as usize])
            .trim()
            .to_string();
        if title.is_empty() {
            return None;
        }

        let mut lii = LastInputInfo {
            cb_size: std::mem::size_of::<LastInputInfo>() as u32,
            dw_time: 0,
        };
        let idle_ms = if GetLastInputInfo(&mut lii) != 0 {
            GetTickCount().wrapping_sub(lii.dw_time)
        } else {
            0
        };

        Some((title, idle_ms))
    }
}

#[cfg(not(windows))]
fn get_foreground_t3_window_title_and_idle(
    _pid_cache: &mut Option<(u32, bool)>,
) -> Option<(String, u32)> {
    None
}

/// Lightweight background watcher that detects when the user actively views a T3 Code thread
/// directly inside the T3 Code desktop window (foreground focus + >=1.5s dwell + anti-AFK input
/// check) and stamps `t3:<thread_id>` in `session_read_watermarks` so the floating ball clears
/// automatically without requiring a click inside the floating ball.
pub fn start_t3_foreground_read_watcher(app: tauri::AppHandle, db: crate::db::Database) {
    let _ = std::thread::Builder::new()
        .name("t3-foreground-read-watcher".to_string())
        .spawn(move || {
            let mut tracker = T3ForegroundReadTracker::new();
            let mut pid_cache: Option<(u32, bool)> = None;
            loop {
                std::thread::sleep(Duration::from_millis(500));
                let fg = get_foreground_t3_window_title_and_idle(&mut pid_cache);
                let now = Instant::now();
                let maybe_title = match fg.as_ref() {
                    Some((title, idle_ms)) => tracker.observe(Some(title.as_str()), *idle_ms, now),
                    None => tracker.observe(None, 0, now),
                };
                let Some(raw_title) = maybe_title else {
                    continue;
                };

                let home_override = db
                    .get_settings()
                    .ok()
                    .map(|s| s.t3code_home_path.trim().to_string())
                    .filter(|s| !s.is_empty());
                let Ok((baseline_at, watermarks)) = db.get_unread_watermarks() else {
                    continue;
                };
                let Ok(snap) = get_t3_floating_ball_snapshot(
                    home_override.as_deref(),
                    &baseline_at,
                    &watermarks,
                ) else {
                    continue;
                };
                if snap.unread_count == 0 {
                    continue;
                }

                let Some(matched) =
                    resolve_unique_unread_t3_session_for_window_title(&raw_title, &snap.sessions)
                else {
                    continue;
                };
                if is_within_manual_unread_grace(
                    matched.marked_unread_at.as_deref(),
                    Utc::now().timestamp_millis(),
                ) {
                    continue;
                }
                if !tracker.should_mark(&matched.thread_id, &matched.updated_at) {
                    continue;
                }

                let wm_key = format!("t3:{}", matched.thread_id.to_lowercase());
                let now_iso = Utc::now().to_rfc3339();
                let mark_ts = max_ts(&now_iso, &matched.updated_at).to_string();
                if db.mark_agent_sessions_read(&[wm_key], &mark_ts).is_ok() {
                    tracker.record_marked(&matched.thread_id, &matched.updated_at);
                    let _ = app.emit("t3-state-changed", ());
                }
            }
        });
}

/// Percent-encode a single URI path segment per RFC 3986 (preserving unreserved `[A-Za-z0-9._~-]`).
pub fn percent_encode_uri_segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.as_bytes() {
        let ch = *byte as char;
        if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | '~') {
            out.push(ch);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

/// Build a validated `t3code://threads/<environmentId>/<threadId>` deep link for jumping
/// directly to a specific T3 Code thread. Returns `None` if `environment-id` is missing or
/// either identifier fails strict safety validation.
pub fn build_t3_thread_deep_link(t3_home: &Path, thread_id: &str) -> Option<String> {
    let tid = thread_id.trim();
    if tid.is_empty()
        || tid.len() > 256
        || !tid
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':'))
    {
        return None;
    }

    let candidates = [
        t3_home.join("userdata").join("environment-id"),
        t3_home.join("environment-id"),
    ];
    let env_id = candidates
        .iter()
        .find_map(|p| fs::read_to_string(p).ok())
        .map(|s| s.trim().to_string())?;
    if env_id.is_empty()
        || env_id.len() > 128
        || !env_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return None;
    }

    let encoded_tid = percent_encode_uri_segment(tid);
    Some(format!("t3code://threads/{env_id}/{encoded_tid}"))
}

fn open_t3_deep_link(url: &str) -> Result<(), String> {
    if !url.starts_with("t3code://threads/") {
        return Err("无效的 T3 Code 深链地址".to_string());
    }
    #[cfg(windows)]
    {
        // Use rundll32 FileProtocolHandler directly (avoids cmd.exe `%` env expansion for
        // percent-encoded IDs like `import%3AclaudeAgent%3A...`) and strip ELECTRON_RUN_AS_NODE
        // so Electron does not try to run the URL as a Node.js module when inherited.
        let mut cmd = Command::new("rundll32.exe");
        cmd.args(["url.dll,FileProtocolHandler", url]);
        cmd.env_remove("ELECTRON_RUN_AS_NODE");
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd.spawn()
            .map_err(|e| format!("唤起 T3 Code 深链失败: {e}"))?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(url)
            .env_remove("ELECTRON_RUN_AS_NODE")
            .spawn()
            .map_err(|e| format!("唤起 T3 Code 深链失败: {e}"))?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(url)
            .env_remove("ELECTRON_RUN_AS_NODE")
            .spawn()
            .map_err(|e| format!("唤起 T3 Code 深链失败: {e}"))?;
        Ok(())
    }
}

pub fn focus_t3_app_window(
    home_override: Option<&str>,
    project_path: Option<&str>,
    thread_id: Option<&str>,
) -> Result<String, String> {
    let env = get_t3_environment_status(home_override);

    if let Some(tid) = thread_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(deep_link) = build_t3_thread_deep_link(Path::new(&env.t3_home), tid) {
            if open_t3_deep_link(&deep_link).is_ok() {
                let _ = bring_t3_desktop_window_to_front();
                return Ok(format!("已直达 T3 Code 会话：{tid}"));
            }
        }
    }

    let focused = bring_t3_desktop_window_to_front();

    if env.server_online {
        if let (Some(cli), Some(proj)) = (
            env.cli_path.as_deref(),
            project_path.filter(|s| !s.trim().is_empty()),
        ) {
            let mut cmd = Command::new(cli);
            #[cfg(windows)]
            cmd.creation_flags(CREATE_NO_WINDOW);
            cmd.env_remove("ELECTRON_RUN_AS_NODE");
            cmd.env("T3CODE_HOME", &env.t3_home);
            cmd.args(["app", proj]);
            let _ = cmd.spawn();
            return Ok(format!("已前置 T3 Code 并定位项目：{proj}"));
        }
    }

    if focused {
        return Ok("已唤起并前置 T3 Code 窗口".to_string());
    }

    launch_t3_app(home_override, project_path)
}

// ============================================================================
// Workbench <-> Sessions Center Linkage & T3 Auto-Discovery
// ============================================================================

fn parse_iso_to_epoch_secs(iso: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|dt| dt.timestamp())
}

fn is_noise_t3_dir(path: &str) -> bool {
    let norm = path_key(path).replace('\\', "/");
    if norm.is_empty() {
        return true;
    }
    if norm.contains("/.t3/worktrees") || norm.contains("/appdata/local/temp") {
        return true;
    }
    let temp_key = path_key(&std::env::temp_dir().to_string_lossy()).replace('\\', "/");
    if !temp_key.is_empty() && (norm == temp_key || norm.starts_with(&format!("{temp_key}/"))) {
        return true;
    }
    false
}

/// Fast per-project T3 Code live thread activity summary, keyed by normalized path_key.
pub fn list_t3_project_activity_map(
    home_override: Option<&str>,
    ai_pm_projects: &[ProjectRecord],
) -> Result<HashMap<String, crate::models::T3ProjectActivitySummary>, String> {
    let overview = match get_t3_overview(home_override, ai_pm_projects) {
        Ok(ov) => ov,
        Err(_) => return Ok(HashMap::new()),
    };

    let mut out: HashMap<String, crate::models::T3ProjectActivitySummary> = HashMap::new();
    let mut archived_project_ids: HashSet<&str> = HashSet::new();
    for p in &overview.projects {
        if p.is_archived {
            archived_project_ids.insert(p.project_id.as_str());
        }
        let key = path_key(&p.workspace_root);
        if key.is_empty() {
            continue;
        }
        out.entry(key)
            .and_modify(|e| {
                e.is_archived = e.is_archived || p.is_archived;
            })
            .or_insert_with(|| crate::models::T3ProjectActivitySummary {
                workspace_root: p.workspace_root.clone(),
                active_threads: 0,
                running_threads: 0,
                archived_threads: 0,
                last_active_ts: None,
                is_archived: p.is_archived,
            });
    }
    for t in &overview.threads {
        if t.is_subagent {
            continue;
        }
        let key = path_key(&t.workspace_root);
        if key.is_empty() {
            continue;
        }
        let ts = parse_iso_to_epoch_secs(&t.updated_at);
        let entry = out
            .entry(key)
            .or_insert_with(|| crate::models::T3ProjectActivitySummary {
                workspace_root: t.workspace_root.clone(),
                active_threads: 0,
                running_threads: 0,
                archived_threads: 0,
                last_active_ts: None,
                is_archived: false,
            });
        // Retain historical last_active_ts across settled/archived threads so finishing and
        // cleaning up a thread does not make the project's last-active timestamp jump backwards.
        if let Some(t_ts) = ts {
            entry.last_active_ts = Some(entry.last_active_ts.map_or(t_ts, |cur| cur.max(t_ts)));
        }
        if t.is_archived || t.is_settled {
            entry.archived_threads += 1;
            continue;
        }
        // Exclude non-running threads belonging to archived T3 projects so paused/archived
        // projects don't show misleading cyan active badges in the overview table.
        if archived_project_ids.contains(t.project_id.as_str()) && !t.is_running {
            continue;
        }
        entry.active_threads += 1;
        if t.is_running {
            entry.running_threads += 1;
        }
    }
    Ok(out)
}

/// Discover T3 Code projects whose workspace directories are not yet managed by AI Project Manager.
pub fn list_unmanaged_t3_projects(
    home_override: Option<&str>,
    ai_pm_projects: &[ProjectRecord],
    ignored_paths: &[String],
) -> Result<Vec<crate::models::UnmanagedT3ProjectCandidate>, String> {
    let overview = match get_t3_overview(home_override, ai_pm_projects) {
        Ok(ov) => ov,
        Err(_) => return Ok(Vec::new()),
    };

    let managed_map: HashMap<String, String> = ai_pm_projects
        .iter()
        .map(|p| (path_key(&p.path), p.path.clone()))
        .collect();
    let ignored_set: HashSet<String> = ignored_paths.iter().map(|p| path_key(p)).collect();
    let home_key = dirs::home_dir()
        .map(|h| path_key(&h.to_string_lossy()))
        .unwrap_or_default();

    // Precompute latest thread timestamp per T3 project
    let mut latest_ts_by_proj: HashMap<String, i64> = HashMap::new();
    for t in &overview.threads {
        if let Some(ts) = parse_iso_to_epoch_secs(&t.updated_at) {
            let cur = latest_ts_by_proj.entry(t.project_id.clone()).or_insert(ts);
            if ts > *cur {
                *cur = ts;
            }
        }
    }

    let mut seen_keys: HashSet<String> = HashSet::new();
    let mut results: Vec<crate::models::UnmanagedT3ProjectCandidate> = Vec::new();

    for proj in &overview.projects {
        if proj.is_archived || !proj.path_exists {
            continue;
        }
        let key = path_key(&proj.workspace_root);
        if key.is_empty()
            || !seen_keys.insert(key.clone())
            || managed_map.contains_key(&key)
            || ignored_set.contains(&key)
            || is_noise_t3_dir(&proj.workspace_root)
            || crate::project_dirs::skip_discovery(Path::new(&proj.workspace_root))
        {
            continue;
        }
        // Only surface T3 projects that actually have at least 1 thread (or active session)
        let total_threads = proj.active_thread_count + proj.archived_thread_count;
        if total_threads == 0 {
            continue;
        }

        let is_user_home = !home_key.is_empty() && key == home_key;
        let slash_key = key.replace('\\', "/");
        let mut managed_parent: Option<String> = None;
        let mut best_len = 0usize;
        for (pk, orig) in &managed_map {
            let slash_pk = pk.replace('\\', "/");
            if !slash_pk.is_empty()
                && slash_key.starts_with(&format!("{slash_pk}/"))
                && slash_pk.len() > best_len
            {
                best_len = slash_pk.len();
                managed_parent = Some(orig.clone());
            }
        }

        let folder_name = Path::new(&proj.workspace_root)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&proj.title)
            .to_string();

        results.push(crate::models::UnmanagedT3ProjectCandidate {
            path: proj.workspace_root.clone(),
            folder_name,
            title: proj.title.clone(),
            active_threads: proj.active_thread_count,
            running_threads: proj.running_thread_count,
            total_threads,
            last_active_ts: latest_ts_by_proj.get(&proj.project_id).copied(),
            is_user_home,
            managed_parent,
        });
    }

    results.sort_by(|a, b| {
        b.last_active_ts
            .unwrap_or(0)
            .cmp(&a.last_active_ts.unwrap_or(0))
            .then_with(|| b.active_threads.cmp(&a.active_threads))
    });
    Ok(results)
}

struct AiPmT3SyncState {
    archived: bool,
    pinned: bool,
    neutral: bool,
    /// `standby` (when visible): preserves stage across T3 archive/unarchive and lets T3 own
    /// archive visibility without push-side unarchive/archive ping-pong.
    archive_independent: bool,
}

fn compute_ai_pm_t3_state(proj: &ProjectRecord) -> AiPmT3SyncState {
    let stage = proj.stage.as_str();
    let archived = proj.is_archived();
    let neutral = !archived && stage == "inbox";
    let archive_independent = !archived && stage == "standby";
    let pinned = !archived && proj.is_pinned;
    AiPmT3SyncState {
        archived,
        pinned,
        neutral,
        archive_independent,
    }
}

fn apply_t3_state_to_ai_pm_project(
    db: &crate::db::Database,
    proj: &ProjectRecord,
    t3_archived: bool,
    t3_pinned: bool,
    apply_archived: bool,
    apply_pinned: bool,
    dry_run: bool,
) -> Result<bool, String> {
    let state = compute_ai_pm_t3_state(proj);
    let stage = proj.stage.as_str();
    let mut new_stage: Option<crate::models::LifecycleStage> = None;
    let mut new_hidden: Option<bool> = None;
    let mut new_pinned: Option<bool> = None;

    if apply_archived {
        if t3_archived {
            // Preserve existing `standby` / `is_hidden` / `archived` as-is;
            // only transition `active` / `inbox` projects into `archived`.
            if !state.archived && !state.archive_independent {
                new_hidden = Some(true);
                new_stage = Some(crate::models::LifecycleStage::Archived);
            }
            if proj.is_pinned {
                new_pinned = Some(false);
            }
        } else if state.archived {
            // Unarchiving in T3 restores hidden `standby` projects back to visible `standby`
            // without promoting them to `active`; `archived`/other hidden projects restore previous stage.
            if stage != "standby" {
                new_stage = Some(crate::archive::previous_stage(db,&proj.id)?);
            }
            if proj.is_hidden {
                new_hidden = Some(false);
            }
        }
    }

    if apply_pinned {
        let eff_archived = if apply_archived || state.archive_independent {
            t3_archived
        } else {
            state.archived
        };
        let target_pin = if eff_archived { false } else { t3_pinned };
        if target_pin != proj.is_pinned {
            new_pinned = Some(target_pin);
        }
    }

    if new_stage.is_none() && new_hidden.is_none() && new_pinned.is_none() {
        return Ok(false);
    }
    if dry_run {
        return Ok(true);
    }

    db.update_project(crate::models::UpdateProjectInput {
        id: proj.id.clone(),
        display_name: None,
        stage: new_stage,
        project_kind: None,
        priority: None,
        tags: None,
        group_name: None,
        is_pinned: new_pinned,
        is_hidden: new_hidden,
        current_focus: None,
        skip_github_check: None,
        skip_version_check: None,
        skip_review_check: None,
        custom_commands: None,
        preferred_ai_engine: None,
    })?;
    Ok(true)
}

/// 3-way baseline pull from T3 Code (`statev2.sqlite`) into AI Project Manager.
/// Only updates AI-PM projects when T3 Code changed `pinned` or `archived` relative to
/// `project_t3_sync_baselines` (or on first-ever run without baseline, when T3's `updated_at`
/// is strictly newer than AI-PM's `updated_at`). Never touches Claude/Codex sessions and
/// guarantees zero ping-pong loops.
pub fn pull_t3_state_to_ai_pm(
    db: &crate::db::Database,
    ai_pm_projects: &[ProjectRecord],
    home_override: Option<&str>,
    dry_run: bool,
) -> Result<crate::models::SessionLinkageSyncReport, String> {
    let mut rep = crate::models::SessionLinkageSyncReport::default();
    let Ok(overview) = get_t3_overview(home_override, ai_pm_projects) else {
        rep.message = "T3 Code 状态库不可用，跳过反向同步".to_string();
        return Ok(rep);
    };

    let mut t3_by_path: HashMap<String, &T3ProjectEntry> = HashMap::new();
    for tp in &overview.projects {
        t3_by_path.insert(path_key(&tp.workspace_root), tp);
    }

    let mut baselines = db.get_t3_sync_baselines().unwrap_or_default();
    let mut baselines_dirty = false;
    let mut updated_labels: Vec<String> = Vec::new();

    let pending = crate::archive::pending_ids(db)?;
    for proj in ai_pm_projects {
        if pending.contains(&proj.id) { continue; }
        let pk = path_key(&proj.path);
        let Some(tp) = t3_by_path.get(&pk) else {
            continue;
        };
        let state = compute_ai_pm_t3_state(proj);
        let ai_arch = state.archived;
        let ai_pin = state.pinned;
        let ai_neutral = state.neutral;
        let t3_arch = tp.is_archived;
        let t3_pin = !tp.is_archived && tp.is_pinned;

        let (pull_arch, pull_pin) = if state.archive_independent {
            // Visible `maintained` projects accept T3's archive state without changing stage;
            // only unpin when archived in T3 or sync pin changes when unarchived in T3.
            if let Some(base) = baselines.get(&pk) {
                let p_arch = t3_arch != base.archived;
                let p_pin =
                    !t3_arch && t3_pin != base.pinned && ai_pin == base.pinned && t3_pin != ai_pin;
                (p_arch, p_pin)
            } else {
                let t3_ts = parse_iso_to_epoch_secs(&tp.updated_at).unwrap_or(0);
                let ai_ts = parse_iso_to_epoch_secs(&proj.updated_at).unwrap_or(0);
                if t3_arch && ai_pin && t3_ts > ai_ts {
                    (true, false)
                } else if !t3_arch && t3_pin != ai_pin && t3_ts > ai_ts {
                    (false, true)
                } else {
                    let desired = crate::models::T3SyncBaseline {
                        pinned: if t3_arch { false } else { ai_pin },
                        archived: t3_arch,
                    };
                    if baselines.get(&pk) != Some(&desired) {
                        baselines.insert(pk.clone(), desired);
                        baselines_dirty = true;
                    }
                    (false, false)
                }
            }
        } else if let Some(base) = baselines.get(&pk) {
            let p_arch = t3_arch != base.archived && ai_arch == base.archived && t3_arch != ai_arch;
            let eff_arch = if p_arch { t3_arch } else { ai_arch };
            let p_pin =
                !eff_arch && t3_pin != base.pinned && ai_pin == base.pinned && t3_pin != ai_pin;
            (p_arch, p_pin)
        } else if ai_arch == t3_arch && ai_pin == t3_pin {
            baselines.insert(
                pk.clone(),
                crate::models::T3SyncBaseline {
                    pinned: ai_pin,
                    archived: ai_arch,
                },
            );
            baselines_dirty = true;
            (false, false)
        } else {
            let t3_ts = parse_iso_to_epoch_secs(&tp.updated_at).unwrap_or(0);
            let ai_ts = parse_iso_to_epoch_secs(&proj.updated_at).unwrap_or(0);
            if t3_ts > ai_ts {
                let p_arch = t3_arch != ai_arch && (!ai_neutral || t3_arch);
                let eff_arch = if p_arch { t3_arch } else { ai_arch };
                let p_pin = !eff_arch && t3_pin != ai_pin;
                (p_arch, p_pin)
            } else {
                (false, false)
            }
        };

        if pull_arch || pull_pin {
            match apply_t3_state_to_ai_pm_project(
                db, proj, t3_arch, t3_pin, pull_arch, pull_pin, dry_run,
            ) {
                Ok(true) => {
                    rep.ai_pm_updated += 1;
                    rep.ai_pm_updated_ids.push(proj.id.clone());
                    updated_labels.push(
                        proj.display_name
                            .clone()
                            .unwrap_or_else(|| proj.folder_name.clone()),
                    );
                    let final_arch = if pull_arch || state.archive_independent {
                        t3_arch
                    } else {
                        ai_arch
                    };
                    let final_pin = if final_arch {
                        false
                    } else if pull_pin {
                        t3_pin
                    } else {
                        ai_pin
                    };
                    baselines.insert(
                        pk,
                        crate::models::T3SyncBaseline {
                            pinned: final_pin,
                            archived: final_arch,
                        },
                    );
                    baselines_dirty = true;
                }
                Ok(false) => {
                    if state.archive_independent {
                        let desired = crate::models::T3SyncBaseline {
                            pinned: if t3_arch { false } else { ai_pin },
                            archived: t3_arch,
                        };
                        if baselines.get(&pk) != Some(&desired) {
                            baselines.insert(pk, desired);
                            baselines_dirty = true;
                        }
                    }
                }
                Err(e) => rep.errors.push(format!("反向更新项目失败: {e}")),
            }
        } else if (state.archive_independent && (t3_arch || ai_pin == t3_pin))
            || (!state.archive_independent && ai_arch == t3_arch && ai_pin == t3_pin)
        {
            let desired = crate::models::T3SyncBaseline {
                pinned: if state.archive_independent && t3_arch {
                    false
                } else {
                    ai_pin
                },
                archived: if state.archive_independent {
                    t3_arch
                } else {
                    ai_arch
                },
            };
            if baselines.get(&pk) != Some(&desired) {
                baselines.insert(pk, desired);
                baselines_dirty = true;
            }
        }
    }

    if !dry_run && baselines_dirty {
        let _ = db.save_t3_sync_baselines(&baselines);
    }

    rep.message = if rep.ai_pm_updated == 0 {
        "T3 Code 与工作台状态已一致".to_string()
    } else {
        let preview: String = updated_labels
            .iter()
            .take(3)
            .cloned()
            .collect::<Vec<_>>()
            .join("、");
        let suffix = if updated_labels.len() > 3 {
            format!(" 等 {} 个项目", rep.ai_pm_updated)
        } else {
            String::new()
        };
        if dry_run {
            format!("[预演] 将从 T3 Code 反向同步：{preview}{suffix}")
        } else {
            format!("已从 T3 Code 反向同步：{preview}{suffix}")
        }
    };

    Ok(rep)
}

/// Losslessly align workbench project stage/hide/pin state with T3 Code & Claude Agent Stealth.
/// When `target_project_ids` is `None` (full sync), performs 3-way bidirectional reconciliation
/// first so newer T3 Code pin/archive changes are pulled into AI Project Manager instead of
/// being overwritten. Always updates `project_t3_sync_baselines` after convergence to prevent
/// ping-pong loops.
pub fn sync_projects_to_sessions(
    db: &crate::db::Database,
    app: Option<&tauri::AppHandle>,
    ai_pm_projects: &[ProjectRecord],
    target_project_ids: Option<&[String]>,
    restore_claude_on_active: bool,
    home_override: Option<&str>,
    dry_run: bool,
) -> Result<crate::models::SessionLinkageSyncReport, String> {
    let mut rep = crate::models::SessionLinkageSyncReport::default();

    // Full sync runs 3-way T3 -> AI-PM pull first so recent T3 changes win instead of getting overwritten.
    let mut pulled_id_set: HashSet<String> = HashSet::new();
    let refreshed_projects: Vec<ProjectRecord>;
    let effective_projects: &[ProjectRecord] = if target_project_ids.is_none() {
        let pull_rep = pull_t3_state_to_ai_pm(db, ai_pm_projects, home_override, dry_run)?;
        rep.ai_pm_updated = pull_rep.ai_pm_updated;
        rep.ai_pm_updated_ids = pull_rep.ai_pm_updated_ids;
        rep.errors.extend(pull_rep.errors);
        for id in &rep.ai_pm_updated_ids {
            pulled_id_set.insert(id.clone());
        }
        if !dry_run && rep.ai_pm_updated > 0 {
            refreshed_projects = db.list_projects().unwrap_or_else(|_| ai_pm_projects.to_vec());
            &refreshed_projects
        } else {
            ai_pm_projects
        }
    } else {
        ai_pm_projects
    };

    if !dry_run && crate::archive::retry(db, home_override)? {
        if let Some(app) = app { let _ = tauri::Emitter::emit(app, "t3-state-changed", ()); }
    }
    let pending = crate::archive::pending_ids(db)?;
    let managed = crate::archive::managed_ids(db)?;
    let target_set: Option<HashSet<&str>> = target_project_ids
        .map(|ids| ids.iter().map(|s| s.as_str()).collect());
    let targets: Vec<&ProjectRecord> = effective_projects
        .iter()
        .filter(|p| {
            !pending.contains(&p.id) && target_set
                .as_ref()
                .is_none_or(|set| set.contains(p.id.as_str()))
        })
        .collect();

    if targets.is_empty() {
        rep.message = "没有需要同步的项目".to_string();
        return Ok(rep);
    }

    // 1. Inspect T3 Code overview if available
    let t3_overview = get_t3_overview(home_override, effective_projects).ok();
    let mut t3_by_path: HashMap<String, &T3ProjectEntry> = HashMap::new();
    if let Some(ref ov) = t3_overview {
        for tp in &ov.projects {
            t3_by_path.insert(path_key(&tp.workspace_root), tp);
        }
    }

    let mut to_archive_t3: Vec<String> = Vec::new();
    let mut to_unarchive_t3: Vec<String> = Vec::new();
    let mut to_pin_t3: Vec<String> = Vec::new();
    let mut to_unpin_t3: Vec<String> = Vec::new();
    let mut to_archive_t3_threads: Vec<String> = Vec::new();
    let mut t3_archive_tid_to_path: HashMap<String, String> = HashMap::new();
    let mut to_unarchive_t3_threads: Vec<String> = Vec::new();
    let mut t3_unarchive_tid_to_path: HashMap<String, String> = HashMap::new();
    let mut claude_hide_paths: Vec<String> = Vec::new();
    let mut claude_restore_paths: Vec<String> = Vec::new();

    for proj in &targets {
        // In dry-run full sync, skip pushing projects that Step A just decided to pull from T3.
        if dry_run && pulled_id_set.contains(&proj.id) {
            continue;
        }
        let stage = proj.stage.as_str();
        // Check is_hidden BEFORE skipping inbox so hiding an inbox project
        // still archives its T3 project & threads and hides its Claude sessions.
        let should_archive = proj.is_archived();
        if !should_archive && stage == "inbox" {
            continue;
        }
        let pk = path_key(&proj.path);

        if should_archive {
            if managed.contains(&proj.id) { continue; }
            claude_hide_paths.push(proj.path.clone());
            if let Some(tp) = t3_by_path.get(&pk) {
                if !tp.is_archived {
                    to_archive_t3.push(tp.project_id.clone());
                }
                if tp.is_pinned {
                    to_unpin_t3.push(tp.project_id.clone());
                }
                // Archive all non-running, non-subagent unarchived threads (including pinned)
                // even when the project shell was already archived, so paused/archived projects
                // truly vanish from T3 Code's sidebar while staying 100% snapshot-restorable.
                if let Some(ref ov) = t3_overview {
                    for t in &ov.threads {
                        if t.project_id != tp.project_id || t.is_archived || t.is_subagent {
                            continue;
                        }
                        if t.is_running {
                            rep.skipped_running += 1;
                            continue;
                        }
                        to_archive_t3_threads.push(t.thread_id.clone());
                        t3_archive_tid_to_path.insert(t.thread_id.clone(), proj.path.clone());
                    }
                }
            }
        } else if stage == "standby" {
            // Visible `standby` projects respect T3's current archive state (never force-unarchive
            // or resurrect archived threads) and only sync pin/unpin when currently unarchived in T3.
            if let Some(tp) = t3_by_path.get(&pk) {
                if !tp.is_archived {
                    if proj.is_pinned && !tp.is_pinned {
                        to_pin_t3.push(tp.project_id.clone());
                    } else if !proj.is_pinned && tp.is_pinned {
                        to_unpin_t3.push(tp.project_id.clone());
                    }
                }
            }
        } else {
            // active & visible
            if let Some(tp) = t3_by_path.get(&pk) {
                let was_archived = tp.is_archived;
                if was_archived {
                    to_unarchive_t3.push(tp.project_id.clone());
                }
                if proj.is_pinned && !tp.is_pinned {
                    to_pin_t3.push(tp.project_id.clone());
                } else if !proj.is_pinned && tp.is_pinned {
                    to_unpin_t3.push(tp.project_id.clone());
                }
                // Snapshot-driven T3 thread restoration:
                // Always restore snapshotted T3 threads when a project is visible & active/maintained
                // (even if the T3 project shell wasn't archived or pin/full-sync triggered first),
                // with no fallback to unrelated archived history.
                // Peek first; consume snapshot IDs ONLY after T3 RPC unarchive succeeds!
                let snap = db
                    .peek_project_t3_archive_snapshot(&proj.path)
                    .unwrap_or_default();
                let has_snap = !snap.is_empty();
                if has_snap || was_archived || (restore_claude_on_active && stage == "active") {
                    if let Some(ref ov) = t3_overview {
                        let chosen = select_t3_threads_to_unarchive(ov, tp, &snap);
                        for tid in chosen {
                            t3_unarchive_tid_to_path.insert(tid.clone(), proj.path.clone());
                            to_unarchive_t3_threads.push(tid);
                        }
                    }
                }
            }
            // Restore Claude sessions for visible `active` projects when explicitly reactivated
            // OR when an unconsumed Claude archive snapshot is pending.
            if stage == "active" {
                let has_claude_snap = !db
                    .peek_project_archive_stealth_snapshot(&proj.path)
                    .unwrap_or_default()
                    .is_empty();
                if restore_claude_on_active || has_claude_snap {
                    claude_restore_paths.push(proj.path.clone());
                }
            }
        }
    }

    let home_opt = home_override.map(|s| s.to_string());

    // Execute T3 project actions (surface any RPC / item errors instead of swallowing!)
    let mut run_proj_action = |ids: &[String], action: &str| -> Vec<String> {
        if ids.is_empty() {
            return Vec::new();
        }
        if dry_run {
            return ids.to_vec();
        }
        let req = T3ProjectBatchRequest {
            home_override: home_opt.clone(),
            project_ids: ids.to_vec(),
            action: action.to_string(),
            force_remove: false,
            default_provider: None,
            default_model: None,
            default_thread_env_mode: None,
            dry_run: false,
        };
        match run_t3_project_batch_core(app, &req, ai_pm_projects) {
            Ok(batch_rep) => {
                let mut ok_ids = Vec::new();
                for it in batch_rep.items {
                    if it.status == "ok" {
                        ok_ids.push(it.id);
                    } else if it.status == "failed" {
                        rep.errors.push(format!("T3 {action}「{}」失败: {}", it.label, it.detail));
                    }
                }
                ok_ids
            }
            Err(e) => {
                rep.errors.push(format!("T3 {action} 失败: {e}"));
                Vec::new()
            }
        }
    };

    rep.t3_archived_ids = run_proj_action(&to_archive_t3, "archive");
    rep.t3_archived = rep.t3_archived_ids.len();

    rep.t3_unarchived_ids = run_proj_action(&to_unarchive_t3, "unarchive");
    rep.t3_unarchived = rep.t3_unarchived_ids.len();

    rep.t3_pinned_ids = run_proj_action(&to_pin_t3, "pin");
    rep.t3_pinned = rep.t3_pinned_ids.len();

    rep.t3_unpinned_ids = run_proj_action(&to_unpin_t3, "unpin");
    rep.t3_unpinned = rep.t3_unpinned_ids.len();

    // Execute T3 thread archive / unarchive (lossless via per-project snapshot)
    if !to_archive_t3_threads.is_empty() {
        if dry_run {
            rep.t3_threads_archived = to_archive_t3_threads.len();
            rep.t3_threads_archived_ids = to_archive_t3_threads;
        } else {
            let t_req = T3ThreadBatchRequest {
                home_override: home_opt.clone(),
                thread_ids: to_archive_t3_threads,
                action: "archive".to_string(),
                skip_running: true,
                skip_pinned: false,
                dry_run: false,
                text_arg: None,
                replace_with: None,
            };
            match run_t3_thread_batch(app, &t_req, ai_pm_projects) {
                Ok(t_rep) => {
                    let mut ok_by_path: HashMap<String, Vec<String>> = HashMap::new();
                    for it in t_rep.items {
                        if it.status == "ok" {
                            if let Some(p_path) = t3_archive_tid_to_path.get(&it.id) {
                                ok_by_path.entry(p_path.clone()).or_default().push(it.id.clone());
                            }
                            rep.t3_threads_archived_ids.push(it.id);
                        } else if it.status == "failed" {
                            rep.errors.push(format!("T3 归档线程「{}」失败: {}", it.label, it.detail));
                        }
                    }
                    rep.t3_threads_archived = rep.t3_threads_archived_ids.len();
                    for (p_path, ids) in &ok_by_path {
                        let _ = db.add_project_t3_archive_snapshot(p_path, ids);
                    }
                }
                Err(e) => rep.errors.push(format!("T3 归档线程失败: {e}")),
            }
        }
    }

    if !to_unarchive_t3_threads.is_empty() {
        if dry_run {
            rep.t3_threads_unarchived = to_unarchive_t3_threads.len();
            rep.t3_threads_unarchived_ids = to_unarchive_t3_threads;
        } else {
            let t_req = T3ThreadBatchRequest {
                home_override: home_opt.clone(),
                thread_ids: to_unarchive_t3_threads,
                action: "unarchive".to_string(),
                skip_running: true,
                skip_pinned: false,
                dry_run: false,
                text_arg: None,
                replace_with: None,
            };
            match run_t3_thread_batch(app, &t_req, ai_pm_projects) {
                Ok(t_rep) => {
                    let mut consumed_by_path: HashMap<String, Vec<String>> = HashMap::new();
                    for it in t_rep.items {
                        if it.status == "ok" {
                            if let Some(p_path) = t3_unarchive_tid_to_path.get(&it.id) {
                                consumed_by_path
                                    .entry(p_path.clone())
                                    .or_default()
                                    .push(it.id.clone());
                            }
                            rep.t3_threads_unarchived_ids.push(it.id);
                        } else if it.status == "skipped" {
                            if let Some(p_path) = t3_unarchive_tid_to_path.get(&it.id) {
                                consumed_by_path
                                    .entry(p_path.clone())
                                    .or_default()
                                    .push(it.id.clone());
                            }
                        } else if it.status == "failed" {
                            rep.errors.push(format!("T3 恢复线程「{}」失败: {}", it.label, it.detail));
                        }
                    }
                    for (p_path, ids) in &consumed_by_path {
                        let _ = db.consume_project_t3_archive_snapshot_ids(p_path, ids);
                    }
                    // Silently mark reactivated historical T3 threads as read so restoring a
                    // project to `active` never bursts stale red dots or toast notifications.
                    if !rep.t3_threads_unarchived_ids.is_empty() {
                        let wm_keys: Vec<String> = rep
                            .t3_threads_unarchived_ids
                            .iter()
                            .map(|tid| format!("t3:{tid}"))
                            .collect();
                        let now_iso = Utc::now().to_rfc3339();
                        let _ = db.mark_agent_sessions_read(&wm_keys, &now_iso);
                    }
                    rep.t3_threads_unarchived = rep.t3_threads_unarchived_ids.len();
                }
                Err(e) => rep.errors.push(format!("T3 恢复线程失败: {e}")),
            }
        }
    }

    if dry_run {
        if let Ok(ov) = crate::agent_stealth::inspect_agent_stealth_state() {
            for p_path in &claude_hide_paths {
                let pk = path_key(p_path);
                let prefix = format!("{pk}\\");
                for a in &ov.visible_agents {
                    if a.is_protected {
                        continue;
                    }
                    let Some(cwd) = a.cwd.as_deref() else { continue };
                    let ck = path_key(cwd);
                    if ck == pk || ck.starts_with(&prefix) {
                        if a.is_live && (a.state == "working" || a.state == "blocked") {
                            rep.skipped_running += 1;
                        } else {
                            rep.claude_hidden += 1;
                            rep.claude_hidden_ids.push(a.id.clone());
                        }
                    }
                }
            }
            for p_path in &claude_restore_paths {
                let pk = path_key(p_path);
                let prefix = format!("{pk}\\");
                let mut matching: Vec<&crate::agent_stealth::HiddenAgentEntry> = ov
                    .hidden_agents
                    .iter()
                    .filter(|h| {
                        h.record.cwd.as_deref().is_some_and(|cwd| {
                            let ck = path_key(cwd);
                            ck == pk || ck.starts_with(&prefix)
                        })
                    })
                    .collect();
                matching.sort_by(|a, b| b.record.hidden_at.cmp(&a.record.hidden_at));
                if let Some(first) = matching.first() {
                    rep.claude_restored += 1;
                    rep.claude_restored_ids.push(first.record.id.clone());
                }
            }
        }
    } else {
        // Execute Claude Agent Stealth hide (strictly non-running sessions only!)
        // Snapshot all newly hidden session IDs per project for precise restore later.
        for p_path in claude_hide_paths {
            match crate::agent_stealth::hide_project_agent_sessions(&p_path, false) {
                Ok(stealth_rep) => {
                    if !stealth_rep.succeeded.is_empty() {
                        let _ = db.set_project_archive_stealth_snapshot(&p_path, &stealth_rep.succeeded);
                        rep.claude_hidden += stealth_rep.succeeded.len();
                        rep.claude_hidden_ids.extend(stealth_rep.succeeded);
                    }
                    rep.skipped_running += stealth_rep.skipped_working.len();
                    for f in stealth_rep.failed {
                        rep.errors.push(format!("Claude 隐身失败: {f}"));
                    }
                }
                Err(e) => {
                    rep.errors.push(format!("Claude 隐身失败: {e}"));
                }
            }
        }

        // Execute Claude Agent Stealth bounded restore for reactivated `active` projects:
        // peek snapshot first, and consume IDs ONLY after restore succeeds so transient failures never lose snapshots.
        for p_path in claude_restore_paths {
            let snap = db
                .peek_project_archive_stealth_snapshot(&p_path)
                .unwrap_or_default();
            if snap.is_empty() { continue; }
            match crate::agent_stealth::restore_agent_sessions(&snap, Some(false)) {
                Ok(stealth_rep) => {
                    let had_failures = !stealth_rep.failed.is_empty();
                    if !stealth_rep.succeeded.is_empty() {
                        let _ = db.consume_project_archive_stealth_snapshot_ids(
                            &p_path,
                            &stealth_rep.succeeded,
                        );
                        // Silently mark restored historical Claude sessions as read so project
                        // reactivation never bursts stale red dots on the floating ball.
                        let now_iso = Utc::now().to_rfc3339();
                        let _ = db.mark_agent_sessions_read(&stealth_rep.succeeded, &now_iso);
                        rep.claude_restored += stealth_rep.succeeded.len();
                        rep.claude_restored_ids.extend(stealth_rep.succeeded);
                    } else if !had_failures && !snap.is_empty() {
                        // Snapshotted sessions are already visible or no longer in vault; clear stale snapshot.
                        let _ = db.take_project_archive_stealth_snapshot(&p_path);
                    }
                    for f in stealth_rep.failed {
                        rep.errors.push(format!("Claude 恢复失败: {f}"));
                    }
                }
                Err(e) => {
                    rep.errors.push(format!("Claude 恢复失败: {e}"));
                }
            }
        }
    }

    // Update 3-way sync baselines for every target project present in T3 (when T3 RPC succeeded)
    // so the subsequent `statev2.sqlite-wal` watcher event never bounces changes back.
    let has_t3_error = rep.errors.iter().any(|e| e.starts_with("T3 "));
    if !dry_run && !has_t3_error {
        let mut baselines = db.get_t3_sync_baselines().unwrap_or_default();
        let mut dirty = false;
        for proj in &targets {
            let pk = path_key(&proj.path);
            if !t3_by_path.contains_key(&pk) {
                continue;
            }
            let state = compute_ai_pm_t3_state(proj);
            if state.neutral {
                continue;
            }
            let desired = if state.archive_independent {
                let tp_arch = t3_by_path.get(&pk).map(|tp| tp.is_archived).unwrap_or(false);
                crate::models::T3SyncBaseline {
                    pinned: if tp_arch { false } else { state.pinned },
                    archived: tp_arch,
                }
            } else {
                crate::models::T3SyncBaseline {
                    pinned: state.pinned,
                    archived: state.archived,
                }
            };
            if baselines.get(&pk) != Some(&desired) {
                baselines.insert(pk, desired);
                dirty = true;
            }
        }
        if dirty {
            let _ = db.save_t3_sync_baselines(&baselines);
        }
    }

    let mut parts: Vec<String> = Vec::new();
    if rep.ai_pm_updated > 0 {
        parts.push(format!("从 T3 同步更新 {} 个项目", rep.ai_pm_updated));
    }
    if rep.t3_archived > 0 {
        parts.push(format!("T3 归档 {} 个项目", rep.t3_archived));
    }
    if rep.t3_threads_archived > 0 {
        parts.push(format!("T3 归档 {} 条线程", rep.t3_threads_archived));
    }
    if rep.t3_unarchived > 0 {
        parts.push(format!("T3 恢复 {} 个项目", rep.t3_unarchived));
    }
    if rep.t3_threads_unarchived > 0 {
        parts.push(format!("T3 恢复 {} 条线程", rep.t3_threads_unarchived));
    }
    if rep.t3_pinned > 0 {
        parts.push(format!("T3 置顶 {} 个", rep.t3_pinned));
    }
    if rep.t3_unpinned > 0 {
        parts.push(format!("T3 取消置顶 {} 个", rep.t3_unpinned));
    }
    if rep.claude_hidden > 0 {
        parts.push(format!("隐身 {} 条 Claude 会话", rep.claude_hidden));
    }
    if rep.claude_restored > 0 {
        parts.push(format!("恢复 {} 条 Claude 会话", rep.claude_restored));
    }
    if rep.skipped_running > 0 {
        parts.push(format!("跳过 {} 条运行中", rep.skipped_running));
    }

    rep.message = if !rep.errors.is_empty() && parts.is_empty() {
        format!("会话中心同步失败：{}", rep.errors[0])
    } else if !rep.errors.is_empty() {
        format!(
            "部分同步成功（{}），另有 {} 项失败：{}",
            parts.join(" · "),
            rep.errors.len(),
            rep.errors[0]
        )
    } else if parts.is_empty() {
        "会话中心已与工作台状态保持一致，无需变更".to_string()
    } else if dry_run {
        format!("[预演] 将同步会话中心：{}", parts.join(" · "))
    } else {
        format!("已同步会话中心：{}", parts.join(" · "))
    };

    Ok(rep)
}

/// Explicitly restore a single project's associated sessions on user request:
/// unarchives its T3 Code project if archived, and restores only snapshotted sessions.
pub fn restore_project_sessions(
    db: &crate::db::Database,
    app: Option<&tauri::AppHandle>,
    ai_pm_projects: &[ProjectRecord],
    project_id: &str,
    home_override: Option<&str>,
) -> Result<crate::models::SessionLinkageSyncReport, String> {
    let proj = ai_pm_projects.iter().find(|p|p.id == project_id)
        .ok_or_else(|| "项目不存在".to_string())?;
    let result = crate::archive::restore_linked(db,home_override,project_id)?;
    let restored = |engine:&str| result.sessions.iter()
        .filter(|s|s.engine==engine).map(|s|s.id.clone()).collect::<Vec<_>>();
    let t3_threads_unarchived_ids = restored("t3");
    let claude_restored_ids = restored("claude");
    let mut message = format!("已恢复 {} 条关联会话，跳过 {} 条运行中会话",result.sessions.len(),result.skipped_running);
    if result.t3_offline_pending { message.push_str("，T3 待上线同步"); }
    if let Some(error)=result.errors.first() {message.push_str(&format!("，{error}"));}
    if let Some(app)=app { let _=tauri::Emitter::emit(app,"archive-changed",()); }
    Ok(crate::models::SessionLinkageSyncReport {
        ai_pm_updated: usize::from(proj.is_archived()),
        ai_pm_updated_ids: if proj.is_archived() { vec![proj.id.clone()] } else { vec![] },
        t3_unarchived: result.t3_project_ids.len(),
        t3_unarchived_ids: result.t3_project_ids,
        t3_threads_unarchived: t3_threads_unarchived_ids.len(),
        t3_threads_unarchived_ids,
        claude_restored: claude_restored_ids.len(),
        claude_restored_ids,
        skipped_running: result.skipped_running,
        errors: result.errors,
        message,
        ..Default::default()
    })
}

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn t3_search_metadata_recent_window_and_fts_cap() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(r#"
            CREATE TABLE projection_projects(project_id PRIMARY KEY, title, workspace_root);
            INSERT INTO projection_projects VALUES('p','项目','demo');
            CREATE TABLE orchestration_v2_projection_threads(thread_id PRIMARY KEY, project_id, title,
                updated_at, archived_at, deleted_at, payload_json);
            INSERT INTO orchestration_v2_projection_threads VALUES('t','p','标题','now',NULL,NULL,'{}');
        "#).unwrap();
        let run = |q, deep| search_t3_conn(&c, q, None, 8, deep, Default::default()).unwrap();
        // No messages table exists. Metadata mode must still return the thread.
        assert_eq!(run("项", false).hits.len(), 1);
        assert_eq!(run("标题", false).search_mode, "metadata");
        assert!(run("正文", false).hits.is_empty());
        c.execute_batch(&format!(r#"
            CREATE TABLE orchestration_v2_projection_messages(
                message_id TEXT PRIMARY KEY, thread_id TEXT, role TEXT, created_at TEXT, payload_json TEXT);
            INSERT INTO orchestration_v2_projection_messages VALUES
                ('first','t','user',datetime('now'),'{{"text":"越界"}}');
            WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<={MESSAGE_WINDOW})
            INSERT INTO orchestration_v2_projection_messages
                SELECT x,'t','user',datetime('now'),'{{"text":"const 正文"}}' FROM n;
            INSERT INTO orchestration_v2_projection_messages VALUES
                ('old','t','user','2001-01-01','{{"text":"过期"}}');
            CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(text, tokenize='trigram');
            INSERT INTO orchestration_v2_message_search(rowid,text)
                SELECT rowid,payload_json FROM orchestration_v2_projection_messages;
        "#)).unwrap();
        assert!(run("越界", true).hits.is_empty());
        assert!(run("过期", true).hits.is_empty());
        let deep = run("正文", true);
        assert_eq!(deep.hits.len(), 1);
        assert!(deep.truncated);
        let fts = run("const", false);
        assert_eq!(fts.search_mode, "fts");
        assert!(fts.truncated);
        assert_eq!(fts.hits.len(), 1);
    }

    #[test]
    fn test_compute_renamed_title_variants() {
        assert_eq!(
            compute_renamed_title("修复登录页", "rename_prefix", Some("[WIP] "), None),
            Some("[WIP] 修复登录页".to_string())
        );
        // Idempotent prefix
        assert_eq!(
            compute_renamed_title("[WIP] 修复登录页", "rename_prefix", Some("[WIP] "), None),
            None
        );
        assert_eq!(
            compute_renamed_title("修复登录页", "rename_suffix", Some(" (done)"), None),
            Some("修复登录页 (done)".to_string())
        );
        assert_eq!(
            compute_renamed_title("old-api refactor", "rename_replace", Some("old-api"), Some("v2-api")),
            Some("v2-api refactor".to_string())
        );
        // Never allow empty title after replacement
        assert_eq!(
            compute_renamed_title("hello", "rename_replace", Some("hello"), Some("")),
            None
        );
    }

    #[test]
    fn test_readonly_v2_sqlite_overview_and_dry_run_guards() {
        let tmp = TempDir::new().unwrap();
        let userdata = tmp.path().join("userdata");
        fs::create_dir_all(&userdata).unwrap();
        let db_path = userdata.join("statev2.sqlite");

        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE projection_projects (
                project_id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                workspace_root TEXT NOT NULL,
                scripts_json TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                deleted_at TEXT,
                default_model_selection_json TEXT,
                default_thread_env_mode TEXT,
                auto_pull INTEGER NOT NULL DEFAULT 0,
                pinned_at TEXT,
                archived_at TEXT,
                tracked_folders_json TEXT NOT NULL DEFAULT '[]'
            );
            CREATE TABLE orchestration_v2_projection_threads (
                thread_id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                title TEXT NOT NULL,
                default_provider TEXT NOT NULL,
                runtime_mode TEXT NOT NULL,
                interaction_mode TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                archived_at TEXT,
                deleted_at TEXT,
                payload_json TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_runs (
                run_id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                ordinal INTEGER NOT NULL,
                status TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_thread_item_counts (
                thread_id TEXT PRIMARY KEY,
                item_count INTEGER NOT NULL
            );
            INSERT INTO projection_projects VALUES (
                'p1', 'Demo Repo', 'E:\code\demo', '[]',
                '2026-12-01T00:00:00Z', '2026-12-07T00:00:00Z', NULL,
                '{"instanceId":"claudeAgent","model":"claude-opus-5-5"}', 'worktree', 0, NULL, NULL, '[]'
            );
            INSERT INTO orchestration_v2_projection_threads VALUES (
                't_running', 'p1', 'Active Task', 'claudeAgent', 'full-access', 'default',
                '2026-12-07T00:00:00Z', '2026-12-07T10:00:00Z', NULL, NULL,
                '{"modelSelection":{"instanceId":"claudeAgent","model":"claude-opus-5-5"}}'
            );
            INSERT INTO orchestration_v2_projection_threads VALUES (
                't_pinned', 'p1', 'Pinned Task', 'codex', 'full-access', 'default',
                '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z', NULL, NULL,
                '{"pinnedAt":"2026-12-02T00:00:00Z"}'
            );
            INSERT INTO orchestration_v2_projection_threads VALUES (
                't_normal', 'p1', 'Normal Old Task', 'antigravity', 'full-access', 'default',
                '2026-11-01T00:00:00Z', '2026-11-10T00:00:00Z', NULL, NULL,
                '{}'
            );
            INSERT INTO orchestration_v2_projection_runs VALUES ('r1', 't_running', 1, 'running');
            INSERT INTO orchestration_v2_projection_runs VALUES ('r2', 't_normal', 1, 'completed');
            INSERT INTO orchestration_v2_projection_thread_item_counts VALUES ('t_normal', 42);
            "#,
        )
        .unwrap();
        drop(conn);

        let home_str = tmp.path().to_string_lossy().to_string();
        let overview = get_t3_overview(Some(&home_str), &[]).unwrap();
        assert_eq!(overview.total_projects, 1);
        assert_eq!(overview.total_threads, 3);
        assert_eq!(overview.running_threads, 1);

        // Dry-run archive with default safety guards must skip running and pinned threads
        let report = run_t3_thread_batch(
            None,
            &T3ThreadBatchRequest {
                home_override: Some(home_str),
                thread_ids: vec![
                    "t_running".into(),
                    "t_pinned".into(),
                    "t_normal".into(),
                ],
                action: "archive".into(),
                skip_running: true,
                skip_pinned: true,
                dry_run: true,
                text_arg: None,
                replace_with: None,
            },
            &[],
        )
        .unwrap();

        assert_eq!(report.succeeded, 1);
        assert_eq!(report.skipped, 2);
        assert_eq!(report.failed, 0);
    }

    #[test]
    fn test_build_handoff_markdown_contains_metadata_and_turns() {
        let item = ExternalSessionItem {
            uid: "claude:abc".into(),
            source: "claude".into(),
            session_id: "abc".into(),
            title: "重构登录流程".into(),
            preview: "已完成鉴权模块".into(),
            cwd: Some(r"E:\code\demo".into()),
            file_path: None,
            turn_count: 2,
            updated_at: Some("2026-12-07T00:00:00Z".into()),
            updated_ts: Some(1_796_601_600),
            already_in_t3: false,
            matched_t3_project_id: None,
            matched_t3_project_title: None,
            native_resume_candidate: true,
        };
        let md = build_handoff_markdown(
            &item,
            &[
                ("user".into(), "请帮我重构登录流程".into()),
                ("assistant".into(), "好的，已经拆分了鉴权中间件".into()),
            ],
        );
        assert!(md.contains("重构登录流程"));
        assert!(md.contains("原会话 ID"));
        assert!(md.contains("拆分了鉴权中间件"));
    }

    #[test]
    fn test_classify_t3_context_status_engine_aware_and_zombie() {
        let settings = AppSettings::default();
        // Antigravity / Claude thresholds: 150K warn, 250K critical, 3 days zombie
        assert_eq!(
            classify_t3_context_status("antigravity", Some(149_999), 0, false, false, &settings),
            "normal"
        );
        assert_eq!(
            classify_t3_context_status("antigravity", Some(150_000), 1, false, false, &settings),
            "active_warn"
        );
        assert_eq!(
            classify_t3_context_status("claudeAgent", Some(260_000), 2, false, false, &settings),
            "active_critical"
        );
        assert_eq!(
            classify_t3_context_status("antigravity", Some(320_000), 3, false, false, &settings),
            "zombie_bloated"
        );
        // Settled / archived threads are never flagged as bloated
        assert_eq!(
            classify_t3_context_status("antigravity", Some(450_000), 0, false, true, &settings),
            "normal"
        );
        assert_eq!(
            classify_t3_context_status("antigravity", Some(450_000), 0, true, false, &settings),
            "normal"
        );
        // Codex thresholds: 120K warn, 180K critical
        assert_eq!(
            classify_t3_context_status("codex", Some(119_000), 0, false, false, &settings),
            "normal"
        );
        assert_eq!(
            classify_t3_context_status("codex", Some(125_000), 0, false, false, &settings),
            "active_warn"
        );
        assert_eq!(
            classify_t3_context_status("codex", Some(185_000), 1, false, false, &settings),
            "active_critical"
        );
    }

    #[test]
    fn test_t3_context_usage_in_snapshot() {
        let conn = Connection::open_in_memory().unwrap();
        let now = Utc::now();
        let recent = (now - chrono::Duration::minutes(2)).to_rfc3339();
        let baseline = (now - chrono::Duration::minutes(10)).to_rfc3339();
        conn.execute_batch(
            r#"
            CREATE TABLE projection_projects (
                project_id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                workspace_root TEXT NOT NULL,
                archived_at TEXT
            );
            CREATE TABLE orchestration_v2_projection_threads (
                thread_id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                title TEXT NOT NULL,
                default_provider TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                archived_at TEXT,
                deleted_at TEXT,
                payload_json TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_runs (
                run_id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                ordinal INTEGER NOT NULL,
                status TEXT NOT NULL,
                requested_at TEXT,
                completed_at TEXT,
                payload_json TEXT
            );
            CREATE TABLE orchestration_v2_projection_provider_threads (
                provider_thread_id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                status TEXT,
                updated_at TEXT,
                payload_json TEXT NOT NULL
            );
            "#,
        )
        .unwrap();
        conn.execute(
            "INSERT INTO projection_projects VALUES ('p1', 'Demo', 'E:\\code\\demo', NULL)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES (?1, 'p1', 'Bloated', 'antigravity', ?2, NULL, NULL, ?3)",
            rusqlite::params![
                "t_bloated",
                &recent,
                r#"{"activeProviderThreadId":"pt_1","modelSelection":{"instanceId":"antigravity","model":"gemini-4-neon"}}"#
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_runs VALUES ('r1', 't_bloated', 5, 'completed', ?1, ?1, ?2)",
            rusqlite::params![&recent, r#"{"userMessageId":"user-msg-1"}"#],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_provider_threads VALUES ('pt_1', 't_bloated', 'active', ?1, ?2)",
            rusqlite::params![&recent, r#"{"contextUsage":{"usedTokens":285000,"maxTokens":1048576}}"#],
        )
        .unwrap();

        let snap =
            query_t3_floating_ball_snapshot_from_conn(&conn, true, &baseline, &HashMap::new())
                .unwrap();
        assert_eq!(snap.sessions.len(), 1);
        assert_eq!(snap.sessions[0].thread_id, "t_bloated");
        assert_eq!(snap.sessions[0].context_used_tokens, Some(285_000));
        assert_eq!(snap.sessions[0].context_max_tokens, Some(1_048_576));
        assert_eq!(
            snap.sessions[0].active_provider_thread_id.as_deref(),
            Some("pt_1")
        );
    }

    #[test]
    fn test_read_claude_jsonl_last_context_from_path() {
        let tmp = tempfile::tempdir().unwrap();
        let fp = tmp.path().join("demo-session.jsonl");
        let content = concat!(
            r#"{"type":"assistant","message":{"model":"claude-sonnet-4-5","usage":{"input_tokens":1000,"cache_creation_input_tokens":500,"cache_read_input_tokens":50000}}}"#,
            "\n",
            r#"{"type":"user","message":{"content":"continue"}}"#,
            "\n",
            r#"{"type":"assistant","message":{"model":"claude-opus-4-6","usage":{"input_tokens":2000,"cache_creation_input_tokens":3000,"cache_read_input_tokens":210000}}}"#,
            "\n"
        );
        fs::write(&fp, content).unwrap();
        let res = read_claude_jsonl_last_context_from_path(&fp);
        assert_eq!(res, Some((215_000, 1_000_000)));
    }

    #[test]
    fn test_is_t3_subagent_thread_distinguishes_fork_from_subagent() {
        let fork_payload = serde_json::json!({
            "createdBy": "user",
            "lineage": {
                "parentThreadId": "parent-1",
                "relationshipToParent": "fork",
                "rootThreadId": "parent-1"
            },
            "forkedFrom": { "type": "run", "threadId": "parent-1" }
        });
        assert!(!is_t3_subagent_thread("5cbf5a9c", &fork_payload, None));

        let subagent_payload = serde_json::json!({
            "createdBy": "agent",
            "lineage": {
                "parentThreadId": "parent-1",
                "relationshipToParent": "subagent",
                "rootThreadId": "parent-1"
            }
        });
        assert!(is_t3_subagent_thread("sub-1", &subagent_payload, None));
        assert!(is_t3_subagent_thread(
            "thread:subagent:abc",
            &serde_json::json!({}),
            None
        ));
    }

    fn seed_t3_subagents(conn: &Connection) -> (String, String) {
        conn.execute_batch(r#"
            CREATE TABLE projection_projects (
                project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, scripts_json TEXT,
                created_at TEXT, updated_at TEXT, deleted_at TEXT, default_model_selection_json TEXT,
                default_thread_env_mode TEXT, auto_pull INTEGER, pinned_at TEXT, archived_at TEXT,
                tracked_folders_json TEXT
            );
            INSERT INTO projection_projects VALUES ('p', 'Demo', 'E:\demo', '[]', '', '', NULL, NULL, NULL, 0, NULL, NULL, '[]');
            CREATE TABLE orchestration_v2_projection_threads (
                thread_id TEXT PRIMARY KEY, project_id TEXT DEFAULT 'p', title TEXT,
                default_provider TEXT DEFAULT 'codex', runtime_mode TEXT DEFAULT 'default',
                interaction_mode TEXT DEFAULT 'default', created_at TEXT DEFAULT '',
                updated_at TEXT DEFAULT '2000-01-01T00:00:00Z', archived_at TEXT, deleted_at TEXT,
                payload_json TEXT DEFAULT '{}'
            );
            INSERT INTO orchestration_v2_projection_threads (thread_id, title)
                VALUES ('parent', 'Parent'), ('child', 'Child title'), ('second', 'Second');
            CREATE TABLE orchestration_v2_projection_runs (
                run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, status TEXT,
                requested_at TEXT, completed_at TEXT
            );
            CREATE TABLE orchestration_v2_projection_subagents (
                thread_id TEXT, child_thread_id TEXT, origin TEXT, status TEXT, started_at TEXT,
                completed_at TEXT, updated_at TEXT, payload_json TEXT
            );
            INSERT INTO orchestration_v2_projection_subagents VALUES
                ('parent', NULL, 'provider_native', 'idle', NULL, NULL, NULL, '{}');
            CREATE TABLE orchestration_v2_projection_runtime_requests (thread_id TEXT, status TEXT, created_at TEXT);
            CREATE TABLE orchestration_v2_projection_provider_threads (thread_id TEXT, status TEXT, updated_at TEXT, payload_json TEXT);
            CREATE TABLE orchestration_v2_projection_turn_items (thread_id TEXT, run_id TEXT, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT);
        "#).unwrap();
        let done = (Utc::now() - chrono::Duration::minutes(5)).to_rfc3339();
        let start = (Utc::now() - chrono::Duration::minutes(6)).to_rfc3339();
        conn.execute("INSERT INTO orchestration_v2_projection_runs VALUES ('p1','parent',1,'completed',?1,?2), ('c1','child',1,'running',?1,NULL)", [&start, &done]).unwrap();
        conn.execute(
            r#"INSERT INTO orchestration_v2_projection_subagents VALUES
            ('parent','child','app_owned','running',?1,NULL,?1,'{"title":"  Review  "}')
        "#,
            [&start],
        )
        .unwrap();
        (start, done)
    }

    #[test]
    fn test_floating_ball_aggregates_live_subagents_and_suppresses_false_completion() {
        let conn = Connection::open_in_memory().unwrap();
        let (start, done) = seed_t3_subagents(&conn);
        conn.execute_batch(r#"
            INSERT INTO orchestration_v2_projection_provider_threads VALUES
                ('child','idle','2000-01-01T00:00:00Z','{"nativeThreadRef":{"nativeId":"Native-ID"}}');
            INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('child','pending','2000-01-01T00:00:00Z');
        "#).unwrap();
        let snapshot = |online| {
            query_t3_floating_ball_snapshot_from_conn(&conn, online, "", &HashMap::new()).unwrap()
        };
        let snap = snapshot(true);
        assert_eq!(
            (snap.live_count, snap.working_count, snap.unread_count),
            (1, 1, 0)
        );
        assert_eq!(snap.sessions.len(), 1);
        let parent = &snap.sessions[0];
        assert_eq!(parent.thread_id, "parent");
        assert_eq!(parent.state, "working");
        assert!(parent.is_live && !parent.is_unread && !parent.needs_reply);
        assert_eq!(parent.active_subagent_count, 1);
        assert_eq!(parent.active_subagent_title.as_deref(), Some("Review"));
        assert_eq!(parent.started_at.as_ref(), Some(&start));
        assert_eq!(parent.hosted_native_ids, ["Native-ID"]);
        assert_eq!(snap.hosted_native_ids, ["native-id"]);
        assert_eq!(snapshot(false).live_count, 0);

        conn.execute(
            "UPDATE orchestration_v2_projection_runtime_requests SET created_at=?1",
            [&start],
        )
        .unwrap();
        assert_eq!(snapshot(true).sessions[0].state, "blocked");
        conn.execute(
            "UPDATE orchestration_v2_projection_threads SET updated_at=?1 WHERE thread_id='parent'",
            [&done],
        )
        .unwrap();
        // A terminal projection wins over a stale child run. Native idle rows stay silent.
        conn.execute("UPDATE orchestration_v2_projection_subagents SET status='completed' WHERE child_thread_id='child'", []).unwrap();
        let finished = snapshot(true);
        assert_eq!(finished.live_count, 0);
        assert_eq!(finished.sessions[0].state, "completed");
        assert!(finished.sessions[0].is_unread);
    }

    #[test]
    fn test_floating_ball_bubbles_failed_and_rate_limited_app_owned_subagent_to_parent() {
        let conn = Connection::open_in_memory().unwrap();
        let (_, done) = seed_t3_subagents(&conn);
        let failed = (Utc::now() - chrono::Duration::minutes(2)).to_rfc3339();
        conn.execute("UPDATE orchestration_v2_projection_subagents SET status='failed', completed_at=?1 WHERE child_thread_id='child'", [&failed]).unwrap();
        conn.execute("UPDATE orchestration_v2_projection_runs SET status='failed', completed_at=?1 WHERE thread_id='child'", [&failed]).unwrap();
        let snapshot = |wm: &HashMap<_, _>| {
            query_t3_floating_ball_snapshot_from_conn(&conn, true, &done, wm).unwrap()
        };
        let mut wm = HashMap::new();
        assert_eq!(snapshot(&wm).sessions[0].state, "failed");
        // Missing run ID exercises the child thread fallback.
        conn.execute(r#"INSERT INTO orchestration_v2_projection_turn_items VALUES
            ('child',NULL,'error','failed',?1,'{"failure":{"class":"usage_limit","message":"Out of credits","resetAt":"2026-12-17T07:14:28Z"}}')"#, [&failed]).unwrap();
        let snap = snapshot(&wm);
        assert_eq!(snap.sessions.len(), 1);
        let parent = &snap.sessions[0];
        assert_eq!(parent.thread_id, "parent");
        assert_eq!(parent.state, "rate_limited");
        assert!(parent.is_unread && parent.is_sticky_issue);
        assert_eq!(parent.updated_at, failed);
        assert_eq!(parent.failed_subagent_title.as_deref(), Some("Review"));
        assert_eq!(parent.failure_class.as_deref(), Some("usage_limit"));
        assert_eq!(parent.failure_message.as_deref(), Some("Out of credits"));
        assert_eq!(parent.reset_at.as_deref(), Some("2026-12-17T07:14:28Z"));
        wm.insert("t3:parent".into(), failed.clone());
        let read = snapshot(&wm);
        assert!(!read.sessions[0].is_unread && read.sessions[0].is_sticky_issue);
        wm.insert("t3-dismiss:parent".into(), failed);
        assert!(snapshot(&wm).sessions.is_empty());
        wm.clear();
        let newer = Utc::now().to_rfc3339();
        conn.execute("INSERT INTO orchestration_v2_projection_runs VALUES ('p2','parent',2,'completed',?1,?1)", [&newer]).unwrap();
        conn.execute(
            "UPDATE orchestration_v2_projection_threads SET updated_at=?1 WHERE thread_id='parent'",
            [&newer],
        )
        .unwrap();
        let retried = snapshot(&wm);
        assert_eq!(retried.sessions[0].state, "completed");
        assert!(retried.sessions[0].failed_subagent_title.is_none());
    }

    #[test]
    fn test_t3_subagent_interruption_windows_and_live_sibling() {
        let conn = Connection::open_in_memory().unwrap();
        let (_, done) = seed_t3_subagents(&conn);
        let now = Utc::now().to_rfc3339();
        conn.execute("UPDATE orchestration_v2_projection_subagents SET status='interrupted', updated_at=?1, payload_json='{}' WHERE child_thread_id='child'", [&now]).unwrap();
        let snapshot = || {
            query_t3_floating_ball_snapshot_from_conn(&conn, true, &done, &HashMap::new()).unwrap()
        };
        let snap = snapshot();
        assert_eq!(snap.sessions[0].state, "interrupted");
        assert_eq!(
            snap.sessions[0].failed_subagent_title.as_deref(),
            Some("Child title")
        );
        assert!(!snap.sessions[0].is_sticky_issue);
        conn.execute("INSERT INTO orchestration_v2_projection_subagents VALUES ('parent',NULL,'provider_native','waiting',?1,NULL,?1,'{}')", [&now]).unwrap();
        let working = snapshot();
        assert_eq!(working.sessions[0].state, "working");
        assert!(working.sessions[0].failed_subagent_title.is_none());
        conn.execute_batch("UPDATE orchestration_v2_projection_subagents SET status='idle' WHERE origin='provider_native';
            UPDATE orchestration_v2_projection_runs SET requested_at='',completed_at='' WHERE thread_id='parent';").unwrap();
        let older = (Utc::now() - chrono::Duration::hours(25)).to_rfc3339();
        conn.execute(
            "UPDATE orchestration_v2_projection_subagents SET updated_at=?1",
            [&older],
        )
        .unwrap();
        assert!(snapshot().sessions.is_empty());
        conn.execute(
            "UPDATE orchestration_v2_projection_subagents SET status='failed'",
            [],
        )
        .unwrap();
        let sticky = snapshot();
        assert!(sticky.sessions[0].is_sticky_issue && !sticky.sessions[0].is_unread);
        conn.execute(
            "UPDATE orchestration_v2_projection_subagents SET origin='provider_native'",
            [],
        )
        .unwrap();
        assert!(snapshot().sessions.is_empty());
    }

    #[test]
    fn test_t3_overview_marks_parent_running_with_live_subagent_without_double_counting() {
        let home = TempDir::new().unwrap();
        let userdata = home.path().join("userdata");
        fs::create_dir_all(&userdata).unwrap();
        let conn = Connection::open(userdata.join("statev2.sqlite")).unwrap();
        seed_t3_subagents(&conn);
        conn.execute_batch("INSERT INTO orchestration_v2_projection_runs VALUES ('c2','second',1,'queued',NULL,NULL);
            INSERT INTO orchestration_v2_projection_subagents VALUES ('parent','second','app_owned','pending',NULL,NULL,NULL,'{}');").unwrap();
        conn.execute_batch("ALTER TABLE orchestration_v2_projection_threads ADD COLUMN provider_instance_id TEXT;
            CREATE TABLE orchestration_v2_projection_thread_item_counts (thread_id TEXT, item_count INTEGER);").unwrap();
        let strip = query_project_threads(&conn, "p").unwrap();
        assert_eq!(strip.len(), 1);
        assert_eq!(strip[0].thread_id, "parent");
        assert_eq!(strip[0].status, "running");
        drop(conn);
        let overview = get_t3_overview(home.path().to_str(), &[]).unwrap();
        let parent = overview
            .threads
            .iter()
            .find(|t| t.thread_id == "parent")
            .unwrap();
        assert!(parent.is_running && !parent.is_subagent);
        assert_eq!(parent.active_subagent_count, 2);
        assert_eq!(
            overview
                .threads
                .iter()
                .filter(|t| t.is_subagent && t.is_running)
                .count(),
            2
        );
        assert_eq!(overview.running_threads, 1);
        assert_eq!(overview.projects[0].running_thread_count, 1);

        let report = run_t3_thread_batch(
            None,
            &T3ThreadBatchRequest {
                home_override: Some(home.path().to_string_lossy().into_owned()),
                thread_ids: vec!["parent".into()],
                action: "archive".into(),
                skip_running: true,
                skip_pinned: true,
                dry_run: true,
                text_arg: None,
                replace_with: None,
            },
            &[],
        ).unwrap();
        assert_eq!((report.skipped, report.succeeded, report.failed), (1, 0, 0));
    }

    #[test]
    fn test_sticky_rate_limited_session_persists_after_read_until_dismissed() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE projection_projects (project_id TEXT, title TEXT, workspace_root TEXT, archived_at TEXT);
             CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, title TEXT, default_provider TEXT, updated_at TEXT, deleted_at TEXT, archived_at TEXT, payload_json TEXT);
             CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, ordinal INTEGER, status TEXT, requested_at TEXT, completed_at TEXT, payload_json TEXT);
             CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT, thread_id TEXT, run_id TEXT, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT);",
        )
        .unwrap();
        let recent = (Utc::now() - chrono::Duration::minutes(5)).to_rfc3339();
        let after_read = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO projection_projects VALUES ('p1', 'Game', 'E:\\code\\game', NULL)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES ('t_lim', 'p1', 'Rate Limited Thread', 'codex', ?1, NULL, NULL, '{}')",
            rusqlite::params![&recent],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_runs VALUES ('run_21', 't_lim', 21, 'failed', ?1, ?1, '{}')",
            rusqlite::params![&recent],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_turn_items VALUES ('item_1', 't_lim', 'run_21', 'error', 'failed', ?1, ?2)",
            rusqlite::params![
                &recent,
                r#"{"title":"Usage limit reached","failure":{"class":"usage_limit","code":"usageLimitExceeded","message":"Out of credits","resetAt":"2026-12-17T07:14:28.000Z"}}"#
            ],
        )
        .unwrap();

        // Even after marking read / advancing baseline_at past run_completed_at, sticky rate_limited persists!
        let mut wms = HashMap::new();
        wms.insert("t3:t_lim".to_string(), after_read.clone());
        let snap = query_t3_floating_ball_snapshot_from_conn(&conn, true, &after_read, &wms).unwrap();
        assert_eq!(snap.sessions.len(), 1);
        assert_eq!(snap.sessions[0].state, "rate_limited");
        assert!(!snap.sessions[0].is_unread);
        assert!(snap.sessions[0].is_sticky_issue);
        assert_eq!(
            snap.sessions[0].reset_at.as_deref(),
            Some("2026-12-17T07:14:28.000Z")
        );

        // Once explicitly dismissed via t3-dismiss:<tid>, it clears cleanly
        wms.insert("t3-dismiss:t_lim".to_string(), after_read.clone());
        let snap2 = query_t3_floating_ball_snapshot_from_conn(&conn, true, &after_read, &wms).unwrap();
        assert!(snap2.sessions.is_empty());
    }

    #[test]
    fn test_question_detector_filters_polite_offers_and_keeps_real_decisions() {
        assert!(!assistant_reply_looks_like_question(
            "已完成全部修复并打包。\n还有什么我可以帮你的吗？"
        ));
        assert!(!assistant_reply_looks_like_question(
            "测试全部通过。需要我顺手提交一个 master commit 吗？"
        ));
        assert!(!assistant_reply_looks_like_question(
            "All checks passed. Let me know if you need anything else!"
        ));
        assert!(assistant_reply_looks_like_question(
            "❓ **Q1** - 是否保留方案 A？\n请确认你的选择。"
        ));
        assert!(assistant_reply_looks_like_question(
            "这两套方案各有取舍，你更倾向方案 A 还是方案 B？"
        ));
    }

    #[test]
    fn test_pull_t3_archive_preserves_maintained_and_paused_stages() {
        let tmp = TempDir::new().unwrap();
        let userdata = tmp.path().join("userdata");
        fs::create_dir_all(&userdata).unwrap();
        let t3_db_path = userdata.join("statev2.sqlite");

        let conn = Connection::open(&t3_db_path).unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE projection_projects (
                project_id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                workspace_root TEXT NOT NULL,
                scripts_json TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                deleted_at TEXT,
                default_model_selection_json TEXT,
                default_thread_env_mode TEXT,
                auto_pull INTEGER NOT NULL DEFAULT 0,
                pinned_at TEXT,
                archived_at TEXT,
                tracked_folders_json TEXT NOT NULL DEFAULT '[]'
            );
            CREATE TABLE orchestration_v2_projection_threads (
                thread_id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                title TEXT NOT NULL,
                default_provider TEXT NOT NULL,
                runtime_mode TEXT NOT NULL,
                interaction_mode TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                archived_at TEXT,
                deleted_at TEXT,
                payload_json TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_runs (
                run_id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                ordinal INTEGER NOT NULL,
                status TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_thread_item_counts (
                thread_id TEXT PRIMARY KEY,
                item_count INTEGER NOT NULL
            );
            INSERT INTO projection_projects VALUES
                ('tp_m1', 'MaintArchived', 'E:\code\maint_arch', '[]', '2026-12-01T00:00:00Z', '2026-12-17T12:00:00Z', NULL, NULL, NULL, 0, NULL, '2026-12-17T12:00:00Z', '[]'),
                ('tp_m2', 'MaintPinnedArch', 'E:\code\maint_pin_arch', '[]', '2026-12-01T00:00:00Z', '2026-12-17T12:00:00Z', NULL, NULL, NULL, 0, NULL, '2026-12-17T12:00:00Z', '[]'),
                ('tp_m3', 'MaintUnarch', 'E:\code\maint_unarch', '[]', '2026-12-01T00:00:00Z', '2026-12-17T12:00:00Z', NULL, NULL, NULL, 0, NULL, NULL, '[]'),
                ('tp_m4', 'MaintHiddenUnarch', 'E:\code\maint_hidden_unarch', '[]', '2026-12-01T00:00:00Z', '2026-12-17T12:00:00Z', NULL, NULL, NULL, 0, NULL, NULL, '[]'),
                ('tp_p1', 'PausedArch', 'E:\code\paused_arch', '[]', '2026-12-01T00:00:00Z', '2026-12-17T12:00:00Z', NULL, NULL, NULL, 0, NULL, '2026-12-17T12:00:00Z', '[]'),
                ('tp_a1', 'ActiveArch', 'E:\code\active_arch', '[]', '2026-12-01T00:00:00Z', '2026-12-17T12:00:00Z', NULL, NULL, NULL, 0, NULL, '2026-12-17T12:00:00Z', '[]');
            "#,
        )
        .unwrap();
        drop(conn);

        let db = crate::db::Database::open_in_memory().unwrap();
        let make_proj = |path: &str, stage: crate::models::LifecycleStage, pinned: bool, hidden: bool| {
            let p = db.upsert_discovered_project(path, false).unwrap();
            db.update_project(crate::models::UpdateProjectInput {
                id: p.id.clone(),
                display_name: None,
                stage: Some(stage),
                project_kind: None,
                priority: None,
                tags: None,
                group_name: None,
                is_pinned: Some(pinned),
                is_hidden: Some(hidden),
                current_focus: None,
                skip_github_check: None,
                skip_version_check: None,
                skip_review_check: None,
                custom_commands: None,
                preferred_ai_engine: None,
            })
            .unwrap()
        };

        let p_m1 = make_proj(r"E:\code\maint_arch", crate::models::LifecycleStage::Standby, false, false);
        let p_m2 = make_proj(r"E:\code\maint_pin_arch", crate::models::LifecycleStage::Standby, true, false);
        let p_m3 = make_proj(r"E:\code\maint_unarch", crate::models::LifecycleStage::Standby, false, false);
        let p_m4 = make_proj(r"E:\code\maint_hidden_unarch", crate::models::LifecycleStage::Standby, false, true);
        let p_p1 = make_proj(r"E:\code\paused_arch", crate::models::LifecycleStage::Standby, false, false);
        let p_a1 = make_proj(r"E:\code\active_arch", crate::models::LifecycleStage::Active, false, false);

        let mut baselines = HashMap::new();
        baselines.insert(path_key(&p_m1.path), crate::models::T3SyncBaseline { pinned: false, archived: false });
        baselines.insert(path_key(&p_m2.path), crate::models::T3SyncBaseline { pinned: true, archived: false });
        baselines.insert(path_key(&p_m3.path), crate::models::T3SyncBaseline { pinned: false, archived: true });
        baselines.insert(path_key(&p_m4.path), crate::models::T3SyncBaseline { pinned: false, archived: true });
        baselines.insert(path_key(&p_p1.path), crate::models::T3SyncBaseline { pinned: false, archived: false });
        baselines.insert(path_key(&p_a1.path), crate::models::T3SyncBaseline { pinned: false, archived: false });
        db.save_t3_sync_baselines(&baselines).unwrap();

        let home_str = tmp.path().to_string_lossy().to_string();
        let all_before = db.list_projects().unwrap();
        let rep = pull_t3_state_to_ai_pm(&db, &all_before, Some(&home_str), false).unwrap();
        assert!(rep.errors.is_empty());

        let after: HashMap<String, ProjectRecord> = db
            .list_projects()
            .unwrap()
            .into_iter()
            .map(|p| (p.id.clone(), p))
            .collect();

        // 1. Standby archived in T3: stage stays `standby`, no unnecessary DB update
        assert_eq!(after[&p_m1.id].stage.as_str(), "standby");
        assert!(!rep.ai_pm_updated_ids.contains(&p_m1.id));

        // 2. Standby + pinned archived in T3: stage stays `standby`, only unpinned
        assert_eq!(after[&p_m2.id].stage.as_str(), "standby");
        assert!(!after[&p_m2.id].is_pinned);
        assert!(rep.ai_pm_updated_ids.contains(&p_m2.id));

        // 3. Standby unarchived in T3: stage stays `standby` (not promoted to `active`)
        assert_eq!(after[&p_m3.id].stage.as_str(), "standby");
        assert!(!rep.ai_pm_updated_ids.contains(&p_m3.id));

        // 4. Hidden standby unarchived in T3: unhidden, stage stays `standby`
        assert_eq!(after[&p_m4.id].stage.as_str(), "standby");
        assert!(!after[&p_m4.id].is_hidden);
        assert!(rep.ai_pm_updated_ids.contains(&p_m4.id));

        // 5. Another standby archived in T3: stage stays `standby`
        assert_eq!(after[&p_p1.id].stage.as_str(), "standby");

        // 6. Active archived in T3: still transitions to `archived`
        assert_eq!(after[&p_a1.id].stage.as_str(), "archived");
        assert!(rep.ai_pm_updated_ids.contains(&p_a1.id));

        // Baselines converged: second pull is a clean no-op
        let saved_baselines = db.get_t3_sync_baselines().unwrap();
        assert_eq!(
            saved_baselines.get(&path_key(&p_m1.path)),
            Some(&crate::models::T3SyncBaseline { pinned: false, archived: true })
        );
        assert_eq!(
            saved_baselines.get(&path_key(&p_m3.path)),
            Some(&crate::models::T3SyncBaseline { pinned: false, archived: false })
        );
        let all_after = db.list_projects().unwrap();
        let rep2 = pull_t3_state_to_ai_pm(&db, &all_after, Some(&home_str), false).unwrap();
        assert_eq!(rep2.ai_pm_updated, 0);
    }

    #[test]
    fn test_sync_projects_to_sessions_dry_run_treats_maintained_archive_independently() {
        let tmp = TempDir::new().unwrap();
        let userdata = tmp.path().join("userdata");
        fs::create_dir_all(&userdata).unwrap();
        let t3_db_path = userdata.join("statev2.sqlite");

        let conn = Connection::open(&t3_db_path).unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE projection_projects (
                project_id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                workspace_root TEXT NOT NULL,
                scripts_json TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                deleted_at TEXT,
                default_model_selection_json TEXT,
                default_thread_env_mode TEXT,
                auto_pull INTEGER NOT NULL DEFAULT 0,
                pinned_at TEXT,
                archived_at TEXT,
                tracked_folders_json TEXT NOT NULL DEFAULT '[]'
            );
            CREATE TABLE orchestration_v2_projection_threads (
                thread_id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                title TEXT NOT NULL,
                default_provider TEXT NOT NULL,
                runtime_mode TEXT NOT NULL,
                interaction_mode TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                archived_at TEXT,
                deleted_at TEXT,
                payload_json TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_runs (
                run_id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                ordinal INTEGER NOT NULL,
                status TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_thread_item_counts (
                thread_id TEXT PRIMARY KEY,
                item_count INTEGER NOT NULL
            );
            INSERT INTO projection_projects VALUES
                ('tp_m_arch', 'MaintArchivedInT3', 'E:\code\m_arch', '[]', '2026-12-01T00:00:00Z', '2026-12-17T12:00:00Z', NULL, NULL, NULL, 0, NULL, '2026-12-17T12:00:00Z', '[]'),
                ('tp_m_vis', 'MaintVisibleInT3', 'E:\code\m_vis', '[]', '2026-12-01T00:00:00Z', '2026-12-17T12:00:00Z', NULL, NULL, NULL, 0, NULL, NULL, '[]'),
                ('tp_m_hid', 'MaintHiddenInAiPm', 'E:\code\m_hid', '[]', '2026-12-01T00:00:00Z', '2026-12-17T12:00:00Z', NULL, NULL, NULL, 0, NULL, NULL, '[]');
            INSERT INTO orchestration_v2_projection_threads VALUES
                ('th_old', 'tp_m_arch', 'Old Archived Thread', 'claudeAgent', 'full-access', 'default', '2026-12-01T00:00:00Z', '2026-12-10T00:00:00Z', '2026-12-17T12:00:00Z', NULL, '{}');
            "#,
        )
        .unwrap();
        drop(conn);

        let db = crate::db::Database::open_in_memory().unwrap();
        let make_maint = |path: &str, hidden: bool| {
            let p = db.upsert_discovered_project(path, false).unwrap();
            db.update_project(crate::models::UpdateProjectInput {
                id: p.id.clone(),
                display_name: None,
                stage: Some(crate::models::LifecycleStage::Standby),
                project_kind: None,
                priority: None,
                tags: None,
                group_name: None,
                is_pinned: Some(false),
                is_hidden: Some(hidden),
                current_focus: None,
                skip_github_check: None,
                skip_version_check: None,
                skip_review_check: None,
                custom_commands: None,
                preferred_ai_engine: None,
            })
            .unwrap()
        };

        let _p1 = make_maint(r"E:\code\m_arch", false);
        let _p2 = make_maint(r"E:\code\m_vis", false);
        let _p3 = make_maint(r"E:\code\m_hid", true);

        let home_str = tmp.path().to_string_lossy().to_string();
        let all = db.list_projects().unwrap();
        let rep = sync_projects_to_sessions(&db, None, &all, None, false, Some(&home_str), true).unwrap();

        // Visible maintained projects neither unarchive archived T3 projects/threads nor archive active ones
        assert_eq!(rep.t3_unarchived, 0);
        assert_eq!(rep.t3_threads_unarchived, 0);
        // Only hidden maintained project is scheduled for T3 archive
        assert_eq!(rep.t3_archived, 1);
        assert_eq!(rep.t3_archived_ids, vec!["tp_m_hid".to_string()]);
    }

    fn make_fb_session(
        thread_id: &str,
        project_title: &str,
        workspace_root: &str,
        title: &str,
        is_unread: bool,
        updated_at: &str,
    ) -> T3FloatingBallSession {
        T3FloatingBallSession {
            thread_id: thread_id.to_string(),
            project_id: "proj_1".to_string(),
            project_title: project_title.to_string(),
            workspace_root: workspace_root.to_string(),
            title: title.to_string(),
            provider: "claudeAgent".to_string(),
            state: "completed".to_string(),
            is_live: false,
            active_subagent_count: 0,
            active_subagent_title: None,
            failed_subagent_title: None,
            waiting_task_count: 0,
            waiting_task_title: None,
            is_unread,
            marked_unread_at: None,
            is_sticky_issue: false,
            needs_reply: false,
            updated_at: updated_at.to_string(),
            started_at: None,
            latest_run_id: Some("run_1".to_string()),
            failure_class: None,
            failure_message: None,
            reset_at: None,
            hosted_native_ids: Vec::new(),
            active_provider_thread_id: None,
            context_used_tokens: None,
            context_max_tokens: None,
        }
    }

    #[test]
    fn strip_t3_window_title_handles_status_prefixes_badges_and_suffixes() {
        assert_eq!(
            strip_t3_window_title_decorations("工作中: 用 Neon 指挥 Helium 执行任务 - MAGE"),
            "用 Neon 指挥 Helium 执行任务 - MAGE"
        );
        assert_eq!(
            strip_t3_window_title_decorations("已完成：修复悬浮窗自动已读 - AI项目管理器 - T3 Code (Beta)"),
            "修复悬浮窗自动已读 - AI项目管理器"
        );
        assert_eq!(
            strip_t3_window_title_decorations("(2) ● Working: Fix auth - my-app - T3 Code"),
            "Fix auth - my-app"
        );
        assert_eq!(
            strip_t3_window_title_decorations("普通标题 - MAGE"),
            "普通标题 - MAGE"
        );
    }

    #[test]
    fn resolve_unique_unread_t3_session_is_conservative_and_accurate() {
        let s1 = make_fb_session(
            "th_1",
            "MAGE",
            r"D:\MAGE\MAGE",
            "用 Neon 指挥 Helium 执行任务",
            true,
            "2026-12-19T04:00:00Z",
        );
        let s2 = make_fb_session(
            "th_2",
            "AI项目管理器",
            r"E:\code\AI项目管理器",
            "fix(ui) - header alignment",
            true,
            "2026-12-19T04:01:00Z",
        );
        let s3 = make_fb_session(
            "th_3",
            "MAGE",
            r"D:\MAGE\MAGE",
            "重复标题测试会话",
            true,
            "2026-12-19T04:02:00Z",
        );
        let s4 = make_fb_session(
            "th_4",
            "MAGE",
            r"D:\MAGE\MAGE",
            "重复标题测试会话",
            true,
            "2026-12-19T04:03:00Z",
        );
        let s5 = make_fb_session(
            "th_5",
            "MAGE",
            r"D:\MAGE\MAGE",
            "New thread",
            true,
            "2026-12-19T04:04:00Z",
        );
        let s6 = make_fb_session(
            "th_6",
            "MAGE",
            r"D:\MAGE\MAGE",
            "已读会话不重复命中",
            false,
            "2026-12-19T04:05:00Z",
        );
        let sessions = vec![s1, s2, s3, s4, s5, s6];

        // Exact match with status prefix
        let m1 = resolve_unique_unread_t3_session_for_window_title(
            "已完成: 用 Neon 指挥 Helium 执行任务 - MAGE",
            &sessions,
        );
        assert_eq!(m1.map(|s| s.thread_id.as_str()), Some("th_1"));

        // Truncated title match with ellipsis
        let m1_trunc = resolve_unique_unread_t3_session_for_window_title(
            "用 Neon 指挥 Helium… - MAGE",
            &sessions,
        );
        assert_eq!(m1_trunc.map(|s| s.thread_id.as_str()), Some("th_1"));

        // Thread title itself contains ` - `
        let m2 = resolve_unique_unread_t3_session_for_window_title(
            "fix(ui) - header alignment - AI项目管理器",
            &sessions,
        );
        assert_eq!(m2.map(|s| s.thread_id.as_str()), Some("th_2"));

        // Duplicate titles in same project -> conservative skip
        assert!(
            resolve_unique_unread_t3_session_for_window_title("重复标题测试会话 - MAGE", &sessions)
                .is_none()
        );

        // Generic placeholder title -> conservative skip
        assert!(
            resolve_unique_unread_t3_session_for_window_title("New thread - MAGE", &sessions)
                .is_none()
        );

        // Already-read session -> returns None
        assert!(
            resolve_unique_unread_t3_session_for_window_title(
                "已读会话不重复命中 - MAGE",
                &sessions
            )
            .is_none()
        );
    }

    #[test]
    fn t3_foreground_read_tracker_enforces_dwell_anti_afk_and_fast_completion_flip() {
        let mut tracker = T3ForegroundReadTracker::new();
        let t0 = Instant::now();

        // Brief Alt+Tab glance (<1.5s) then leave -> never triggers
        assert!(tracker.observe(Some("任务A - MAGE"), 100, t0).is_none());
        assert!(tracker
            .observe(Some("任务A - MAGE"), 500, t0 + Duration::from_millis(900))
            .is_none());
        assert!(tracker
            .observe(None, 0, t0 + Duration::from_millis(1200))
            .is_none());

        // Dwell >= 1.5s while active -> triggers once, throttles for 3s, then rechecks
        let t1 = t0 + Duration::from_secs(2);
        assert!(tracker.observe(Some("工作中: 任务B - MAGE"), 100, t1).is_none());
        let hit = tracker.observe(
            Some("工作中: 任务B - MAGE"),
            1600,
            t1 + Duration::from_millis(1600),
        );
        assert_eq!(hit.as_deref(), Some("工作中: 任务B - MAGE"));
        // Throttled within 3s when raw title unchanged
        assert!(tracker
            .observe(
                Some("工作中: 任务B - MAGE"),
                2000,
                t1 + Duration::from_millis(2100)
            )
            .is_none());
        // Status prefix drops (`工作中: ` -> none) while user watches it finish -> immediate check!
        let flip_hit = tracker.observe(
            Some("任务B - MAGE"),
            2500,
            t1 + Duration::from_millis(2600),
        );
        assert_eq!(flip_hit.as_deref(), Some("任务B - MAGE"));

        // AFK guard: user idle >= 15s pauses dwell; returning requires a fresh 1.5s dwell
        let t2 = t1 + Duration::from_secs(10);
        assert!(tracker
            .observe(Some("任务B - MAGE"), 20_000, t2)
            .is_none());
        assert!(tracker
            .observe(Some("任务B - MAGE"), 200, t2 + Duration::from_millis(500))
            .is_none());
        let resumed_hit = tracker.observe(
            Some("任务B - MAGE"),
            1700,
            t2 + Duration::from_millis(2100),
        );
        assert_eq!(resumed_hit.as_deref(), Some("任务B - MAGE"));

        // Per-run mark deduplication allows re-marking when a newer run completes
        assert!(tracker.should_mark("th_b", "2026-12-19T04:00:00Z"));
        tracker.record_marked("th_b", "2026-12-19T04:00:00Z");
        assert!(!tracker.should_mark("th_b", "2026-12-19T04:00:00Z"));
        assert!(tracker.should_mark("th_b", "2026-12-19T04:05:00Z"));
    }

    #[test]
    fn test_manual_marked_unread_event_surfaces_read_and_older_threads_and_clears_properly() {
        let tmp = TempDir::new().unwrap();
        let db_path = tmp.path().join("statev2.sqlite");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE projection_projects (project_id TEXT, title TEXT, workspace_root TEXT, archived_at TEXT);
             CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, title TEXT, default_provider TEXT, updated_at TEXT, deleted_at TEXT, archived_at TEXT, payload_json TEXT);
             CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, ordinal INTEGER, status TEXT, requested_at TEXT, completed_at TEXT, payload_json TEXT);
             CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_type TEXT NOT NULL, occurred_at TEXT NOT NULL, stream_id TEXT NOT NULL);",
        )
        .unwrap();

        let now = Utc::now();
        let iso_ago = |mins: i64| (now - chrono::Duration::minutes(mins)).to_rfc3339();
        let baseline = iso_ago(60);

        conn.execute(
            "INSERT INTO projection_projects VALUES ('p1', 'Proj', 'E:\\code\\proj', NULL)",
            [],
        )
        .unwrap();

        // Thread 1: recently completed & already read locally, then manually marked unread in T3
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES ('th_recent_read', 'p1', '已读再标未读', 'antigravity', ?1, NULL, NULL, '{}')",
            [iso_ago(20)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_runs VALUES ('r1', 'th_recent_read', 1, 'completed', ?1, ?2, '{}')",
            [iso_ago(25), iso_ago(20)],
        )
        .unwrap();

        // Thread 2: 5 days old (outside 72h updated_at window), manually marked unread in T3
        let old_5d = (now - chrono::Duration::days(5)).to_rfc3339();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES ('th_old_5d', 'p1', '五天前老会话标未读', 'codex', ?1, NULL, NULL, '{}')",
            [&old_5d],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_runs VALUES ('r2', 'th_old_5d', 1, 'completed', ?1, ?1, '{}')",
            [&old_5d],
        )
        .unwrap();

        // Thread 3: marked unread in T3, then visited in T3 -> must NOT remain unread
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES ('th_visited', 'p1', '标未读后已点开', 'antigravity', ?1, NULL, NULL, '{}')",
            [iso_ago(30)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_runs VALUES ('r3', 'th_visited', 1, 'completed', ?1, ?2, '{}')",
            [iso_ago(35), iso_ago(30)],
        )
        .unwrap();

        let t_mark_1 = iso_ago(3);
        let t_mark_2 = iso_ago(2);
        conn.execute(
            "INSERT INTO orchestration_events (sequence, event_type, occurred_at, stream_id) VALUES
             (10, 'thread.marked-unread', ?1, 'th_recent_read'),
             (11, 'thread.marked-unread', ?2, 'th_old_5d'),
             (12, 'thread.marked-unread', ?3, 'th_visited'),
             (13, 'thread.visit-recorded', ?4, 'th_visited')",
            rusqlite::params![&t_mark_1, &t_mark_2, iso_ago(5), iso_ago(4)],
        )
        .unwrap();

        let mut wms: HashMap<String, String> = HashMap::new();
        wms.insert("t3:th_recent_read".to_string(), iso_ago(10));
        wms.insert("t3:th_visited".to_string(), iso_ago(10));

        // 1. Cold scan picks up both th_recent_read and th_old_5d, excludes th_visited
        let snap1 =
            query_t3_floating_ball_snapshot_from_conn(&conn, true, &baseline, &wms).unwrap();
        assert_eq!(snap1.unread_count, 2);
        let s1 = snap1
            .sessions
            .iter()
            .find(|s| s.thread_id == "th_recent_read")
            .expect("th_recent_read should appear");
        assert!(s1.is_unread);
        assert_eq!(s1.marked_unread_at.as_deref(), Some(t_mark_1.as_str()));
        assert_eq!(s1.updated_at, t_mark_1);

        let s2 = snap1
            .sessions
            .iter()
            .find(|s| s.thread_id == "th_old_5d")
            .expect("old thread manually marked unread should still appear");
        assert!(s2.is_unread);
        assert_eq!(s2.marked_unread_at.as_deref(), Some(t_mark_2.as_str()));
        assert!(snap1.sessions.iter().all(|s| s.thread_id != "th_visited"));

        // 2. Incremental delta: user opens th_recent_read in T3 -> clears immediately on next query
        conn.execute(
            "INSERT INTO orchestration_events (sequence, event_type, occurred_at, stream_id) VALUES
             (14, 'thread.visit-recorded', ?1, 'th_recent_read')",
            [iso_ago(1)],
        )
        .unwrap();
        let snap2 =
            query_t3_floating_ball_snapshot_from_conn(&conn, true, &baseline, &wms).unwrap();
        assert_eq!(snap2.unread_count, 1);
        assert_eq!(snap2.sessions[0].thread_id, "th_old_5d");

        // 3. Marking read in AI-PM clears th_old_5d; marking unread again in T3 re-surfaces it
        let read_ts = (now - chrono::Duration::seconds(30)).to_rfc3339();
        wms.insert("t3:th_old_5d".to_string(), read_ts);
        let snap3 =
            query_t3_floating_ball_snapshot_from_conn(&conn, true, &baseline, &wms).unwrap();
        assert_eq!(snap3.unread_count, 0);

        let remark_ts = (now - chrono::Duration::seconds(10)).to_rfc3339();
        conn.execute(
            "INSERT INTO orchestration_events (sequence, event_type, occurred_at, stream_id) VALUES
             (15, 'thread.marked-unread', ?1, 'th_old_5d')",
            [&remark_ts],
        )
        .unwrap();
        let snap4 =
            query_t3_floating_ball_snapshot_from_conn(&conn, true, &baseline, &wms).unwrap();
        assert_eq!(snap4.unread_count, 1);
        assert_eq!(
            snap4.sessions[0].marked_unread_at.as_deref(),
            Some(remark_ts.as_str())
        );

        // 4. "Mark all read" (advancing baseline_at past remark_ts) clears it cleanly
        let after_all_read = now.to_rfc3339();
        let snap5 =
            query_t3_floating_ball_snapshot_from_conn(&conn, true, &after_all_read, &wms).unwrap();
        assert_eq!(snap5.unread_count, 0);
    }

    #[test]
    fn test_manual_unread_foreground_grace_window() {
        let now_ms = parse_rfc3339_epoch_ms("2026-12-20T08:30:10.000Z").unwrap();
        assert!(!is_within_manual_unread_grace(None, now_ms));
        // 2s ago -> inside 5s grace window
        assert!(is_within_manual_unread_grace(
            Some("2026-12-20T08:30:08.000Z"),
            now_ms
        ));
        // 6s ago -> outside grace window, foreground watcher may mark read
        assert!(!is_within_manual_unread_grace(
            Some("2026-12-20T08:30:04.000Z"),
            now_ms
        ));
        // Small clock skew (+2s in future) still respected; huge future skew ignored
        assert!(is_within_manual_unread_grace(
            Some("2026-12-20T08:30:12.000Z"),
            now_ms
        ));
        assert!(!is_within_manual_unread_grace(
            Some("2026-12-20T08:35:00.000Z"),
            now_ms
        ));
    }

    #[test]
    fn test_pending_background_tasks_waiting_suppresses_unread_and_protects_overview_archive() {
        let home = TempDir::new().unwrap();
        let userdata = home.path().join("userdata");
        fs::create_dir_all(&userdata).unwrap();
        let conn = Connection::open(userdata.join("statev2.sqlite")).unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE projection_projects (
                project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT,
                scripts_json TEXT, created_at TEXT, updated_at TEXT,
                default_model_selection_json TEXT, default_thread_env_mode TEXT,
                auto_pull INTEGER, pinned_at TEXT, archived_at TEXT, tracked_folders_json TEXT,
                deleted_at TEXT
            );
            CREATE TABLE orchestration_v2_projection_threads (
                thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, default_provider TEXT,
                provider_instance_id TEXT, runtime_mode TEXT, interaction_mode TEXT,
                created_at TEXT, updated_at TEXT, deleted_at TEXT, archived_at TEXT, payload_json TEXT
            );
            CREATE TABLE orchestration_v2_projection_thread_item_counts (thread_id TEXT, item_count INTEGER);
            CREATE TABLE orchestration_v2_projection_runs (
                run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, status TEXT,
                requested_at TEXT, completed_at TEXT
            );
            CREATE TABLE orchestration_v2_projection_provider_threads (
                provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, status TEXT, updated_at TEXT, payload_json TEXT
            );
            CREATE TABLE orchestration_v2_projection_messages (
                thread_id TEXT, run_id TEXT, role TEXT, search_text TEXT, payload_json TEXT, created_at TEXT
            );
            CREATE TABLE orchestration_events (
                sequence INTEGER PRIMARY KEY, event_type TEXT, occurred_at TEXT, stream_id TEXT
            );
            CREATE TABLE workflow_runs (
                run_id TEXT PRIMARY KEY, subject_kind TEXT, subject_key TEXT, ended_at TEXT
            );
            CREATE TABLE workflow_waits (
                run_id TEXT, name TEXT, signalled_at TEXT, deadline TEXT
            );
        "#,
        )
        .unwrap();

        let now = Utc::now();
        let baseline = (now - chrono::Duration::minutes(30)).to_rfc3339();
        let req_at = (now - chrono::Duration::minutes(6)).to_rfc3339();
        let done_at = (now - chrono::Duration::minutes(4)).to_rfc3339();
        let mark_at = (now - chrono::Duration::minutes(3)).to_rfc3339();

        conn.execute(
            "INSERT INTO projection_projects VALUES ('p1','AI-PM','E:/code/demo','[]',?1,?1,NULL,'local',0,NULL,NULL,'[]',NULL)",
            [&req_at],
        )
        .unwrap();
        // Thread 1: run completed, assistant reply ends with a question, manual unread also exists,
        // BUT active provider thread has awaited=true background command -> must be `waiting` (no red dot!).
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES ('th_wait','p1','构建任务','antigravity','antigravity','full-access','default',?1,?2,NULL,NULL,'{\"activeProviderThreadId\":\"pt_wait\"}')",
            [&req_at, &done_at],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_runs VALUES ('r_wait','th_wait',1,'completed',?1,?2)",
            [&req_at, &done_at],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_messages VALUES ('th_wait','r_wait','assistant','后台构建已启动，完成后要顺便打包吗？','{}',?1)",
            [&done_at],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_events VALUES (1,'thread.marked-unread',?1,'th_wait')",
            [&mark_at],
        )
        .unwrap();
        conn.execute(
            r#"INSERT INTO orchestration_v2_projection_provider_threads VALUES (
                'pt_wait','th_wait','idle',?1,
                '{"pendingBackgroundTasks":[{"taskId":"bg1","kind":"command","awaited":true,"description":"pnpm build:installer\nsecond line"}]}'
            )"#,
            [&done_at],
        )
        .unwrap();

        // Thread 2: non-awaited daemon background task (`awaited: false`) -> must NOT suppress unread red dot.
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES ('th_daemon','p1','开发服务','antigravity','antigravity','full-access','default',?1,?2,NULL,NULL,'{\"activeProviderThreadId\":\"pt_daemon\"}')",
            [&req_at, &done_at],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_runs VALUES ('r_daemon','th_daemon',1,'completed',?1,?2)",
            [&req_at, &done_at],
        )
        .unwrap();
        conn.execute(
            r#"INSERT INTO orchestration_v2_projection_provider_threads VALUES (
                'pt_daemon','th_daemon','idle',?1,
                '{"pendingBackgroundTasks":[{"taskId":"bg2","kind":"command","awaited":false,"description":"pnpm dev"}]}'
            )"#,
            [&done_at],
        )
        .unwrap();

        // Thread 3: active workflow_waits record -> must also be treated as `waiting`.
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES ('th_wf','p1','工作流等待','antigravity','antigravity','full-access','default',?1,?2,NULL,NULL,'{}')",
            [&req_at, &done_at],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_runs VALUES ('r_wf','th_wf',1,'completed',?1,?2)",
            [&req_at, &done_at],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO workflow_runs VALUES ('wf_1','thread','th_wf',NULL)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO workflow_waits VALUES ('wf_1','ci-check',NULL,NULL)",
            [],
        )
        .unwrap();

        let snap =
            query_t3_floating_ball_snapshot_from_conn(&conn, true, &baseline, &HashMap::new())
                .unwrap();
        assert_eq!(
            (snap.live_count, snap.working_count, snap.waiting_count, snap.unread_count),
            (2, 0, 2, 1)
        );
        let s_wait = snap
            .sessions
            .iter()
            .find(|s| s.thread_id == "th_wait")
            .unwrap();
        assert_eq!(s_wait.state, "waiting");
        assert!(s_wait.is_live);
        assert!(!s_wait.is_unread);
        assert!(!s_wait.needs_reply);
        assert!(!s_wait.is_sticky_issue);
        assert_eq!(s_wait.waiting_task_count, 1);
        assert_eq!(
            s_wait.waiting_task_title.as_deref(),
            Some("pnpm build:installer")
        );

        let s_daemon = snap
            .sessions
            .iter()
            .find(|s| s.thread_id == "th_daemon")
            .unwrap();
        assert_eq!(s_daemon.state, "completed");
        assert!(!s_daemon.is_live);
        assert!(s_daemon.is_unread);

        let s_wf = snap
            .sessions
            .iter()
            .find(|s| s.thread_id == "th_wf")
            .unwrap();
        assert_eq!(s_wf.state, "waiting");
        assert!(s_wf.is_live && !s_wf.is_unread);
        assert_eq!(s_wf.waiting_task_title.as_deref(), Some("ci-check"));

        // Offline T3 must not keep stale waiting sessions live.
        let offline =
            query_t3_floating_ball_snapshot_from_conn(&conn, false, &baseline, &HashMap::new())
                .unwrap();
        assert_eq!((offline.live_count, offline.waiting_count), (0, 0));

        // Project strip reflects `waiting` status for awaited threads.
        let strip = query_project_threads(&conn, "p1").unwrap();
        assert_eq!(
            strip
                .iter()
                .find(|t| t.thread_id == "th_wait")
                .unwrap()
                .status,
            "waiting"
        );
        assert_eq!(
            strip
                .iter()
                .find(|t| t.thread_id == "th_daemon")
                .unwrap()
                .status,
            "idle"
        );

        // Once the background task finishes and pendingBackgroundTasks clears, unread red dot appears normally.
        conn.execute(
            "UPDATE orchestration_v2_projection_provider_threads SET payload_json = '{\"pendingBackgroundTasks\":[]}' WHERE provider_thread_id = 'pt_wait'",
            [],
        )
        .unwrap();
        let after_clear =
            query_t3_floating_ball_snapshot_from_conn(&conn, true, &baseline, &HashMap::new())
                .unwrap();
        let s_wait_done = after_clear
            .sessions
            .iter()
            .find(|s| s.thread_id == "th_wait")
            .unwrap();
        assert_eq!(s_wait_done.state, "completed");
        assert!(!s_wait_done.is_live && s_wait_done.is_unread && s_wait_done.needs_reply);

        // Re-arm waiting on th_wait to verify overview + skip_running archive protection.
        conn.execute(
            r#"UPDATE orchestration_v2_projection_provider_threads SET payload_json = '{"pendingBackgroundTasks":[{"taskId":"bg1","kind":"command","awaited":true,"description":"pnpm build:installer"}]}' WHERE provider_thread_id = 'pt_wait'"#,
            [],
        )
        .unwrap();
        drop(conn);

        let overview = get_t3_overview(home.path().to_str(), &[]).unwrap();
        let ov_wait = overview
            .threads
            .iter()
            .find(|t| t.thread_id == "th_wait")
            .unwrap();
        assert!(ov_wait.is_running);
        assert_eq!(ov_wait.waiting_task_count, 1);
        assert_eq!(
            ov_wait.waiting_task_title.as_deref(),
            Some("pnpm build:installer")
        );

        let report = run_t3_thread_batch(
            None,
            &T3ThreadBatchRequest {
                home_override: Some(home.path().to_string_lossy().into_owned()),
                thread_ids: vec!["th_wait".into(), "th_daemon".into()],
                action: "archive".into(),
                skip_running: true,
                skip_pinned: true,
                dry_run: true,
                text_arg: None,
                replace_with: None,
            },
            &[],
        )
        .unwrap();
        assert_eq!((report.skipped, report.succeeded, report.failed), (1, 1, 0));
    }

    #[test]
    fn test_parse_t3_cmd_launcher_extracts_electron_exe_and_entry() {
        let sample = r#"@echo off
set "T3CODE_CLI_PATH=C:\Users\demo\.t3\bin\t3.cmd"
if not defined T3CODE_HOME set "T3CODE_HOME=C:\Users\demo\.t3"
set "ELECTRON_RUN_AS_NODE=1"
"C:\Users\demo\AppData\Local\Programs\t3code\T3 Code (Beta).exe" "C:\Users\demo\AppData\Local\Programs\t3code\resources\server.asar\apps\server\dist\bin.mjs" %*
"#;
        let (exe, entry, home) = parse_t3_cmd_launcher(sample).expect("should parse t3.cmd");
        assert!(exe.to_string_lossy().ends_with("T3 Code (Beta).exe"));
        assert!(entry.to_string_lossy().ends_with("bin.mjs"));
        assert_eq!(home.as_deref(), Some(r"C:\Users\demo\.t3"));
    }

    #[test]
    fn test_parse_t3_thread_list_json() {
        let sample = r#"[{"threadId":"t-1","title":"重构认证","status":"running","providerInstanceId":"antigravity","model":"gemini-4-neon","settled":false,"pinned":true,"itemCount":42,"updatedAt":"2026-12-08T00:00:00Z","link":"https://app.t3.codes/threads/e/t-1"}]"#;
        let items = parse_t3_thread_list_json(sample).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].thread_id, "t-1");
        assert_eq!(items[0].status, "running");
        assert!(items[0].pinned);
        assert_eq!(items[0].item_count, 42);
    }

    #[test]
    fn test_build_t3_thread_start_args_handles_provider_model_and_worktree() {
        let settings = AppSettings {
            t3_default_provider: "antigravity".to_string(),
            t3_default_model: "gemini-4-neon".to_string(),
            ..Default::default()
        };
        let args = build_t3_thread_start_args(
            r"E:\code\AI项目管理器",
            Some("修复登录"),
            Some("main"),
            &settings,
        );
        assert!(args.contains(&"--title".to_string()));
        assert!(args.contains(&"--provider".to_string()));
        assert!(args.contains(&"--model".to_string()));
        assert!(args.contains(&"--worktree".to_string()));
        assert_eq!(args.last().map(String::as_str), Some("-"));
    }

    #[test]
    fn test_parse_t3_thread_start_json() {
        let sample = r#"{"threadId":"abc-123","title":"测试任务","status":"starting","link":"https://app.t3.codes/threads/e/abc-123"}"#;
        let rep = parse_t3_thread_start_json(sample, None);
        assert_eq!(rep.thread_id, "abc-123");
        assert_eq!(rep.title, "测试任务");
        assert!(rep.link.is_some());
    }
}
