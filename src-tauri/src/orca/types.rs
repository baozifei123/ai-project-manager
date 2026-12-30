use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaCliStatus {
    pub available: bool,
    pub online: bool,
    pub resolved_path: Option<String>,
    pub source: String, // "env" | "override" | "path" | "default_install" | "missing"
    pub runtime_id: Option<String>,
    pub app_running: bool,
    pub graph_state: Option<String>,
    pub error: Option<String>,
    pub backoff_until_ts: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaInstalledAgent {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaRepoEntry {
    pub id: String,
    pub path: String,
    pub display_name: String,
    pub kind: String, // "git" | "folder"
    #[serde(default)]
    pub is_hidden: bool,
    #[serde(default)]
    pub hidden_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaSubagentNode {
    #[serde(default)]
    pub unread: bool,
    pub id: String,
    pub title: String,
    pub state: String, // "working" | "blocked" | "waiting" | "done"
    #[serde(default)]
    pub outcome: Option<String>,
    #[serde(default)]
    pub agent_type: Option<String>,
    #[serde(default)]
    pub tool_name: Option<String>,
    #[serde(default)]
    pub updated_ts: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaWorktreeEntry {
    pub worktree_id: String,
    pub repo_id: String,
    pub repo_name: String,
    pub repo_path: Option<String>,
    pub path: String,
    pub display_name: String,
    pub branch: Option<String>,
    pub workspace_kind: String, // "git" | "folder" | "folder-workspace"
    #[serde(default)]
    pub bot_name: Option<String>,
    #[serde(default)]
    pub is_bot_home: bool,
    #[serde(default)]
    pub parent_worktree_id: Option<String>,
    #[serde(default)]
    pub child_worktree_ids: Vec<String>,
    pub is_main_worktree: bool,
    pub is_archived: bool,
    pub is_pinned: bool,
    pub is_active: bool,
    pub unread: bool,
    pub workspace_status: Option<String>,
    pub live_terminal_count: usize,
    pub last_activity_ts: i64,
    pub agent_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaAgentSession {
    pub orca_session_id: String,
    pub kind: String, // "chat" | "terminal"
    pub sub_agent: String,
    pub state: String, // "working" | "blocked" | "waiting" | "done"
    pub outcome: Option<String>,
    pub unread: bool,
    pub is_pinned: bool,
    pub is_archived: bool,
    pub is_worktree_archived: bool,
    pub is_local_archived: bool,
    pub title: String,
    pub prompt: String,
    pub last_assistant_message: String,
    pub worktree_id: String,
    pub worktree_path: String,
    pub worktree_name: String,
    pub workspace_kind: String,
    #[serde(default)]
    pub bot_name: Option<String>,
    #[serde(default)]
    pub is_bot_home: bool,
    pub is_main_worktree: bool,
    pub repo_id: String,
    pub repo_name: String,
    pub repo_path: Option<String>,
    pub branch: Option<String>,
    pub pane_key: Option<String>,
    #[serde(default)]
    pub parent_pane_key: Option<String>,
    #[serde(default)]
    pub folded_child: bool,
    #[serde(default)]
    pub unlisted: bool,
    #[serde(default)]
    pub interrupted: bool,
    #[serde(default)]
    pub state_started_at: Option<String>,
    #[serde(default)]
    pub tool_name: Option<String>,
    #[serde(default)]
    pub bot_latest_request: Option<String>,
    #[serde(default)]
    pub task_title: Option<String>,
    pub terminal_handle: Option<String>,
    pub host_id: String,
    pub updated_ts: i64,
    pub last_seen_ts: i64,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub project_path: Option<String>,
    pub cached_excerpt: Option<String>,
    #[serde(default)]
    pub children: Vec<OrcaSubagentNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaMainWorktreeFingerprint {
    pub orca_session_id: String,
    pub normalized_cwd: String,
    pub sub_agent: String,
    pub title: String,
    pub prompt: String,
    pub updated_ts: i64,
    #[serde(default)]
    pub is_working: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaOverview {
    pub cli_available: bool,
    pub resolved_cli_path: Option<String>,
    pub online: bool,
    pub from_cache: bool,
    pub stale_since_ts: Option<i64>,
    pub error: Option<String>,
    pub repos: Vec<OrcaRepoEntry>,
    pub worktrees: Vec<OrcaWorktreeEntry>,
    pub sessions: Vec<OrcaAgentSession>,
    /// Normalized paths of non-main (linked) Orca worktrees for L1 cross-engine deduplication.
    pub linked_worktree_paths: Vec<String>,
    /// Main-worktree session fingerprints for L2 conservative cross-engine deduplication.
    pub main_worktree_fingerprints: Vec<OrcaMainWorktreeFingerprint>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaFloatingBallSession {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<Self>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inline_parent_id: Option<String>,
    pub orca_session_id: String,
    pub kind: String,
    pub sub_agent: String,
    pub state: String,
    pub outcome: Option<String>,
    pub unread: bool,
    pub title: String,
    pub preview: String,
    pub worktree_id: String,
    pub worktree_path: String,
    pub workspace_kind: String,
    #[serde(default)]
    pub bot_name: Option<String>,
    pub is_main_worktree: bool,
    pub repo_name: String,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub project_path: Option<String>,
    pub branch: Option<String>,
    pub terminal_handle: Option<String>,
    pub updated_ts: i64,
    #[serde(default)]
    pub started_at: Option<String>,
    #[serde(default)]
    pub is_sticky_issue: bool,
    #[serde(default)]
    pub needs_reply: bool,
    #[serde(default)]
    pub active_subagent_count: usize,
    #[serde(default)]
    pub active_subagent_title: Option<String>,
    #[serde(default)]
    pub failed_subagent_title: Option<String>,
    #[serde(default)]
    pub tool_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaFloatingBallSnapshot {
    pub online: bool,
    pub from_cache: bool,
    pub live_count: usize,
    pub working_count: usize,
    pub waiting_count: usize,
    pub blocked_count: usize,
    pub unread_count: usize,
    pub sessions: Vec<OrcaFloatingBallSession>,
    pub linked_worktree_paths: Vec<String>,
    pub main_worktree_fingerprints: Vec<OrcaMainWorktreeFingerprint>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaTranscriptMessage {
    pub kind: String,
    pub role: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaAgentTranscript {
    pub orca_session_id: String,
    pub kind: String,
    pub sub_agent: String,
    pub state: Option<String>,
    pub limited: bool,
    pub online: bool,
    pub messages: Vec<OrcaTranscriptMessage>,
    pub fallback_excerpt: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaSendResult {
    pub ok: bool,
    pub orca_session_id: String,
    pub request_id: Option<String>,
    pub status: Option<String>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct OrcaLaunchRequest {
    pub project_path: String,
    pub prompt: Option<String>,
    pub agent: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub surface: Option<String>, // "" | "chat" | "terminal"
    pub worktree_selector: Option<String>,
    pub focus: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaLaunchResult {
    pub ok: bool,
    pub repo_added: bool,
    pub outcome_kind: Option<String>,
    pub handle: Option<String>,
    pub orca_session_id: Option<String>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct OrcaFocusRequest {
    pub orca_session_id: Option<String>,
    pub kind: Option<String>, // "chat" | "terminal"
    pub worktree_id: Option<String>,
    pub worktree_path: Option<String>,
    pub workspace_kind: Option<String>, // "git" | "folder" | "folder-workspace"
    #[serde(default)]
    pub bot_name: Option<String>,
    pub terminal_handle: Option<String>,
    #[serde(default)]
    pub session_title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaFocusResult {
    pub ok: bool,
    pub window_focused: bool,
    pub navigated: bool,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaSearchHit {
    pub orca_session_id: Option<String>,
    pub native_session_id: String,
    pub sub_agent: String,
    pub title: String,
    pub cwd: Option<String>,
    pub branch: Option<String>,
    pub snippet: String,
    pub role: Option<String>,
    pub updated_ts: i64,
    pub score: f64,
    pub worktree_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaSearchResult {
    pub online: bool,
    pub index_enabled: bool,
    pub phase: Option<String>,
    pub hits: Vec<OrcaSearchHit>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct OrcaSyncProjectsRequest {
    pub project_ids: Vec<String>,
    pub stage: Option<String>,
    pub groups: Vec<String>,
    /// When true, also align Orca sidebar visibility (`orca repo hide` / `unhide`) with project stage.
    pub sync_visibility: bool,
    pub dry_run: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaSyncProjectsReport {
    #[serde(default)]
    pub ai_pm_updated: usize,
    pub ok: bool,
    pub dry_run: bool,
    pub online: bool,
    pub total_candidates: usize,
    pub added: Vec<String>,
    #[serde(default)]
    pub hidden: Vec<String>,
    #[serde(default)]
    pub unhidden: Vec<String>,
    pub skipped_existing: Vec<String>,
    pub skipped_missing: Vec<String>,
    pub failed: Vec<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaCleanupRules {
    pub bot_workspaces: bool,
    pub merged: bool,
    pub unchanged: bool,
    pub unchanged_after_days: u32,
    pub inactive: bool,
    pub inactive_after_days: u32,
    pub automation_runs: bool,
    pub orchestration_workers: bool,
    pub keep_when: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaCleanupPreviewRow {
    pub worktree_id: String,
    pub repo_name: String,
    pub display_name: String,
    pub branch: Option<String>,
    pub path: String,
    pub action: String, // "keep" | "delete" | "archive" | ...
    pub cause: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaCleanupPreview {
    pub online: bool,
    pub evaluated_at: i64,
    pub removable_count: usize,
    pub kept_count: usize,
    pub rows: Vec<OrcaCleanupPreviewRow>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaCleanupRunResult {
    pub ok: bool,
    pub removed: Vec<String>,
    pub kept: Vec<String>,
    pub failed: Vec<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaRateLimitWindow {
    pub used_percent: f64,
    pub window_minutes: u32,
    pub resets_at: Option<i64>,
    pub reset_description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaRateLimitBucket {
    pub id: String,
    pub name: String,
    pub group: String,
    pub used_percent: f64,
    pub window_minutes: u32,
    pub resets_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaProviderRateLimit {
    pub provider: String,
    pub status: String, // "ok" | "error" | "unavailable"
    pub plan_type: Option<String>,
    pub account_email: Option<String>,
    pub session: Option<OrcaRateLimitWindow>,
    pub weekly: Option<OrcaRateLimitWindow>,
    pub buckets: Vec<OrcaRateLimitBucket>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrcaRateLimitsSnapshot {
    pub online: bool,
    pub from_cache: bool,
    pub updated_ts: i64,
    pub providers: Vec<OrcaProviderRateLimit>,
    pub error: Option<String>,
}

// ---------------------------------------------------------------------------
// Internal persisted ULTE row shared between `orca` and `telemetry`
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Hash, PartialEq, Eq)]
pub struct TelemetryOrcaSessionRow {
    pub orca_session_id: String,
    pub kind: String,
    pub sub_agent: String,
    pub repo_id: Option<String>,
    pub repo_name: Option<String>,
    pub repo_path: Option<String>,
    pub worktree_id: Option<String>,
    pub worktree_path: Option<String>,
    pub worktree_name: Option<String>,
    pub workspace_kind: String,
    pub bot_name: Option<String>,
    pub branch: Option<String>,
    pub is_main_worktree: bool,
    pub is_worktree_archived: bool,
    pub title: String,
    pub prompt: String,
    pub last_assistant_message: String,
    pub state: String,
    pub outcome: Option<String>,
    pub unread: bool,
    pub is_pinned: bool,
    pub updated_ts: i64,
    pub last_seen_ts: i64,
    pub cached_excerpt: String,
    pub parent_worktree_id: Option<String>,
    pub pane_key: Option<String>,
    pub parent_pane_key: Option<String>,
}
