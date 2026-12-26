use serde::{Deserialize, Serialize};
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
    /// Parent thread ID when this thread represents a delegated subagent or native child agent.
    #[serde(default)]
    pub parent_thread_id: Option<String>,
    /// Subagent provenance (`"app_owned"` for interactive delegated threads, `"native"` for read-only built-in subagents).
    #[serde(default)]
    pub subagent_origin: Option<String>,
    /// Optional role or agent type label (e.g. `"review"`, `"research"`, `"implementation"`).
    #[serde(default)]
    pub subagent_role: Option<String>,
    /// Raw status from `orchestration_v2_projection_subagents` when available.
    #[serde(default)]
    pub subagent_status: Option<String>,
    /// Start timestamp of the latest run / subagent execution (for live elapsed timers).
    #[serde(default)]
    pub run_started_at: Option<String>,
    /// Completion timestamp of the latest run / subagent execution.
    #[serde(default)]
    pub run_completed_at: Option<String>,
    /// True when the thread has a pending approval/input request, active failure, or blocked child.
    #[serde(default)]
    pub needs_attention: bool,
    /// Human-readable reason explaining why this thread needs attention.
    #[serde(default)]
    pub attention_reason: Option<String>,
    /// Compact one-line summary of the latest message or activity for fast scanning.
    #[serde(default)]
    pub latest_summary: Option<String>,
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

/// User-curated group of related T3 threads for batch monitoring, broadcasting, and settling.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3DispatchGroup {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub thread_ids: Vec<String>,
    #[serde(default)]
    pub note: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// Reusable launch preset for quickly starting one or more T3 threads from the dispatch console.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3LaunchPreset {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub worktree_base: Option<String>,
    #[serde(default)]
    pub branch_prefix: Option<String>,
    #[serde(default)]
    pub title_prefix: Option<String>,
    #[serde(default)]
    pub prompt: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3DispatchState {
    #[serde(default)]
    pub groups: Vec<T3DispatchGroup>,
    #[serde(default)]
    pub presets: Vec<T3LaunchPreset>,
}

