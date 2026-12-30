use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LifecycleStage {
    #[serde(alias = "idea")]
    Inbox,
    Active,
    #[serde(alias = "maintained", alias = "paused")]
    Standby,
    Archived,
}

impl LifecycleStage {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Inbox => "inbox",
            Self::Active => "active",
            Self::Standby => "standby",
            Self::Archived => "archived",
        }
    }

    #[allow(clippy::should_implement_trait)]
    pub fn from_str(s: &str) -> Self {
        match s {
            "active" => Self::Active,
            "standby" | "maintained" | "paused" => Self::Standby,
            "archived" => Self::Archived,
            _ => Self::Inbox,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProjectKind {
    Dev,
    General,
}

impl ProjectKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Dev => "dev",
            Self::General => "general",
        }
    }

    #[allow(clippy::should_implement_trait)]
    pub fn from_str(s: &str) -> Option<Self> {
        match s {
            "dev" => Some(Self::Dev),
            "general" => Some(Self::General),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ChangeKind {
    Feature,
    Bug,
    Polish,
    Chore,
}

impl ChangeKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Feature => "feature",
            Self::Bug => "bug",
            Self::Polish => "polish",
            Self::Chore => "chore",
        }
    }

    #[allow(clippy::should_implement_trait)]
    pub fn from_str(s: &str) -> Self {
        match s {
            "feature" => Self::Feature,
            "bug" => Self::Bug,
            "chore" => Self::Chore,
            _ => Self::Polish,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Priority {
    High,
    #[default]
    Medium,
    Low,
}


impl Priority {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::High => "high",
            Self::Medium => "medium",
            Self::Low => "low",
        }
    }

    #[allow(clippy::should_implement_trait)]
    pub fn from_str(s: &str) -> Self {
        match s {
            "high" => Self::High,
            "low" => Self::Low,
            _ => Self::Medium,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ChangeStatus {
    Open,
    InProgress,
    Done,
    Dropped,
}

impl ChangeStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::InProgress => "in_progress",
            Self::Done => "done",
            Self::Dropped => "dropped",
        }
    }

    #[allow(clippy::should_implement_trait)]
    pub fn from_str(s: &str) -> Self {
        match s {
            "in_progress" => Self::InProgress,
            "done" => Self::Done,
            "dropped" => Self::Dropped,
            _ => Self::Open,
        }
    }

    pub fn try_from_str(s: &str) -> Result<Self, String> {
        match s {
            "open" => Ok(Self::Open),
            "in_progress" => Ok(Self::InProgress),
            "done" => Ok(Self::Done),
            "dropped" => Ok(Self::Dropped),
            other => Err(format!(
                "无效的状态值 \"{other}\"，允许值为: open, in_progress, done, dropped"
            )),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanRoot {
    pub id: String,
    pub path: String,
    pub enabled: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IgnoredDirectory {
    pub id: String,
    pub path: String,
    pub reason: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunbookCommand {
    pub id: String,
    pub label: String,
    pub command: String,
    #[serde(default = "default_custom_source")]
    pub source: String, // "detected" | "custom"
}

fn default_custom_source() -> String {
    "custom".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CompanionCliConfig {
    pub command: String,
    #[serde(default)]
    pub install_command: Option<String>,
    #[serde(default)]
    pub skill_name: Option<String>,
    #[serde(default)]
    pub version_args: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillEngineVisibility {
    pub engine: String, // "claude" | "codex" | "agy"
    pub visible: bool,
    pub target_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliMaturityCheck {
    pub key: String,
    pub label: String,
    pub passed: bool,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CliRecipe {
    pub id: String,
    pub command: String,
    pub label: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub dry_run_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliSubcommandInfo {
    pub name: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliCommandTree {
    pub command: String,
    pub binary_path: String,
    pub raw_help: String,
    pub subcommands: Vec<CliSubcommandInfo>,
    pub supports_json: bool,
    pub supports_dry_run: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliRunResult {
    pub ok: bool,
    pub exit_code: Option<i32>,
    pub duration_ms: u64,
    pub stdout: String,
    pub stderr: String,
    pub is_json: bool,
    pub resolved_binary: String,
    pub executed_preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillSyncReport {
    pub skill_name: String,
    pub source_dir: String,
    pub synced: Vec<String>,
    pub skipped: Vec<String>,
    pub errors: Vec<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCliEntry {
    pub project_id: String,
    pub project_name: String,
    pub project_path: String,
    pub config: CompanionCliConfig,
    /// `"ready"` | `"stale"` | `"missing"`
    pub status: String,
    pub binary_path: Option<String>,
    pub binary_mtime_ts: Option<i64>,
    pub last_commit_ts: Option<i64>,
    pub stale_seconds: Option<i64>,
    pub version: Option<String>,
    pub probe_error: Option<String>,
    pub skill_found: bool,
    #[serde(default)]
    pub skill_name: Option<String>,
    pub skill_path: Option<String>,
    #[serde(default)]
    pub skill_mtime_ts: Option<i64>,
    #[serde(default)]
    pub skill_stale: bool,
    #[serde(default)]
    pub skill_stale_seconds: Option<i64>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub engine_visibility: Vec<SkillEngineVisibility>,
    #[serde(default)]
    pub missing_engines: Vec<String>,
    #[serde(default)]
    pub supports_json: Option<bool>,
    #[serde(default)]
    pub supports_dry_run: Option<bool>,
    #[serde(default)]
    pub maturity_score: u8,
    #[serde(default)]
    pub maturity_checks: Vec<CliMaturityCheck>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliDiscoveryCandidate {
    pub project_id: String,
    pub project_name: String,
    pub project_path: String,
    pub command: String,
    pub install_command: Option<String>,
    pub skill_name: Option<String>,
    pub skill_path: Option<String>,
    pub binary_path: Option<String>,
    pub manifest_source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredLocalBinEntry {
    pub name: String,
    pub command: String,
    pub path: String,
    pub size_bytes: u64,
    pub mtime_ts: Option<i64>,
    pub is_system_tool: bool,
    pub matched_skill_name: Option<String>,
    pub matched_skill_path: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub engine_visibility: Vec<SkillEngineVisibility>,
    #[serde(default)]
    pub missing_engines: Vec<String>,
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThirdPartyCliSkillEntry {
    pub skill_name: String,
    pub skill_path: String,
    pub inferred_command: String,
    pub available: bool,
    pub binary_path: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub engine_visibility: Vec<SkillEngineVisibility>,
    #[serde(default)]
    pub missing_engines: Vec<String>,
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliToolboxOverview {
    pub local_bin_dir: String,
    pub project_clis: Vec<ProjectCliEntry>,
    #[serde(default)]
    pub discovery_candidates: Vec<CliDiscoveryCandidate>,
    pub unbound_custom_bins: Vec<DiscoveredLocalBinEntry>,
    pub system_bins: Vec<DiscoveredLocalBinEntry>,
    pub third_party_cli_skills: Vec<ThirdPartyCliSkillEntry>,
    pub probed_versions: bool,
    pub checked_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRecord {
    pub id: String,
    pub path: String,
    pub folder_name: String,
    pub display_name: Option<String>,
    pub stage: LifecycleStage,
    /// `None` means "not inferred yet"; once set (auto or manual) it is never
    /// re-inferred, so a manual override survives later scans.
    #[serde(default)]
    pub project_kind: Option<ProjectKind>,
    #[serde(default)]
    pub priority: Priority,
    #[serde(default)]
    pub group_name: Option<String>,
    pub current_focus: String,
    pub tags: Vec<String>,
    pub is_manual: bool,
    pub is_missing: bool,
    #[serde(default)]
    pub is_pinned: bool,
    #[serde(default)]
    pub is_hidden: bool,
    #[serde(default)]
    pub sort_order: Option<i64>,
    #[serde(default)]
    pub last_reviewed_commit: Option<String>,
    #[serde(default)]
    pub last_reviewed_at: Option<String>,
    #[serde(default)]
    pub last_init_checked_commit: Option<String>,
    #[serde(default)]
    pub last_init_checked_at: Option<String>,
    #[serde(default)]
    pub skip_github_check: bool,
    #[serde(default)]
    pub skip_version_check: bool,
    #[serde(default)]
    pub skip_review_check: bool,
    #[serde(default)]
    pub custom_commands: Vec<RunbookCommand>,
    /// Optional per-project CLI override: None = follow global default, Some("claude") | Some("agy").
    #[serde(default)]
    pub preferred_ai_engine: Option<String>,
    /// Optional companion CLI binding for this project (command, install command, paired skill).
    #[serde(default)]
    pub companion_cli: Option<CompanionCliConfig>,
    /// Optional lightweight subjective value tier for the Value ranking lens:
    /// "core" | "utility" | "milestone" | "experimental" (None = auto objective-only).
    #[serde(default)]
    pub value_tier: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

pub fn normalize_value_tier(raw: &str) -> Option<String> {
    match raw.trim().to_lowercase().as_str() {
        "core" | "核心高频" => Some("core".to_string()),
        "utility" | "实用工具" => Some("utility".to_string()),
        "milestone" | "阶段产出" => Some("milestone".to_string()),
        "experimental" | "实验探索" => Some("experimental".to_string()),
        _ => None,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum GitState {
    None,
    Clean,
    Dirty,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    pub initialized: bool,
    pub state: GitState,
    pub branch: Option<String>,
    pub dirty_count: u32,
    pub has_remote: bool,
    pub last_commit_ts: Option<i64>,
    pub last_commit_subject: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiInitStatus {
    pub initialized: bool,
    pub has_claude_md: bool,
    pub has_agents_md: bool,
    pub has_claude_dir: bool,
    #[serde(default)]
    pub has_gemini_md: bool,
    #[serde(default)]
    pub has_agents_dir: bool,
    pub bg_isolation: Option<String>,
    pub bg_isolation_source: Option<String>,
    pub bg_isolation_none: bool,
    #[serde(default)]
    pub stale: bool,
    #[serde(default)]
    pub stale_reason: Option<String>,
    #[serde(default)]
    pub commits_since_init: Option<u32>,
    #[serde(default)]
    pub changed_files_since_init: Option<u32>,
    #[serde(default)]
    pub manifest_changed_since_init: bool,
    #[serde(default)]
    pub init_doc_updated_ts: Option<i64>,
    #[serde(default)]
    pub agents_md_updated_ts: Option<i64>,
    #[serde(default)]
    pub claude_md_updated_ts: Option<i64>,
    #[serde(default)]
    pub gemini_md_updated_ts: Option<i64>,
    #[serde(default)]
    pub claude_md_points_to_agents: bool,
    #[serde(default)]
    pub init_base_commit: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CodeGraphState {
    Missing,
    Indexed,
    Stale,
    IndexedNoGit,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeGraphStatus {
    pub exists: bool,
    pub state: CodeGraphState,
    pub last_indexed_ts: Option<i64>,
    pub lag_seconds: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningArtifactInfo {
    pub name: String,
    pub relative_path: String,
    pub full_path: String,
    pub modified_ts: Option<i64>,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineeringHealth {
    pub git: GitStatus,
    pub ai_init: AiInitStatus,
    pub codegraph: CodeGraphStatus,
    pub planning_artifacts: Vec<PlanningArtifactInfo>,
    pub checked_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum GitHubSyncState {
    NoGit,
    NoRemote,
    Synced,
    Ahead,
    NonGithubRemote,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseArtifactInfo {
    pub name: String,
    pub relative_path: String,
    pub full_path: String,
    pub parsed_version: Option<String>,
    pub modified_ts: Option<i64>,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryStatus {
    pub github_state: GitHubSyncState,
    pub remote_url: Option<String>,
    pub github_web_url: Option<String>,
    pub ahead_count: u32,
    pub behind_count: u32,
    pub has_upstream: bool,
    pub head_commit: Option<String>,
    pub total_commits: u32,
    pub latest_tag: Option<String>,
    pub commits_since_tag: Option<u32>,
    pub declared_version: Option<String>,
    pub manifest_files: Vec<String>,
    pub artifacts: Vec<ReleaseArtifactInfo>,
    pub release_dir_artifacts: Vec<ReleaseArtifactInfo>,
    pub prunable_artifacts: Vec<ReleaseArtifactInfo>,
    pub release_version_count: u32,
    pub release_ignored_in_gitignore: bool,
    pub needs_gitignore_release_rule: bool,
    pub release_policy_in_claude_md: bool,
    pub latest_artifact_version: Option<String>,
    pub has_unversioned_artifact: bool,
    pub version_consistent: bool,
    pub version_mismatch_detail: Option<String>,
    pub branch_count: u32,
    pub merged_branches: Vec<String>,
    pub commits_since_review: Option<u32>,
    pub needs_review: bool,
    pub review_reason: Option<String>,
    pub alerts_active: bool,
}

impl Default for DeliveryStatus {
    fn default() -> Self {
        Self {
            github_state: GitHubSyncState::NoGit,
            remote_url: None,
            github_web_url: None,
            ahead_count: 0,
            behind_count: 0,
            has_upstream: false,
            head_commit: None,
            total_commits: 0,
            latest_tag: None,
            commits_since_tag: None,
            declared_version: None,
            manifest_files: Vec::new(),
            artifacts: Vec::new(),
            release_dir_artifacts: Vec::new(),
            prunable_artifacts: Vec::new(),
            release_version_count: 0,
            release_ignored_in_gitignore: false,
            needs_gitignore_release_rule: false,
            release_policy_in_claude_md: false,
            latest_artifact_version: None,
            has_unversioned_artifact: false,
            version_consistent: true,
            version_mismatch_detail: None,
            branch_count: 0,
            merged_branches: Vec::new(),
            commits_since_review: None,
            needs_review: false,
            review_reason: None,
            alerts_active: false,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveReleaseInput {
    pub project_id: String,
    pub source_path: Option<String>,
    pub tool_name: String,
    pub version: String,
    pub suffix: Option<String>,
    pub also_zip: bool,
    pub sync_manifests: bool,
    pub create_tag: bool,
    pub push_tag: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitChangedFile {
    pub path: String,
    pub index_status: String,
    pub worktree_status: String,
    pub status_label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStashItem {
    pub reference: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitItem {
    pub short_hash: String,
    pub subject: String,
    pub author: String,
    pub timestamp: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWorkflowSnapshot {
    pub current_branch: Option<String>,
    pub branches: Vec<String>,
    pub changed_files: Vec<GitChangedFile>,
    pub merging_in_progress: bool,
    pub conflicted_files: Vec<String>,
    pub stashes: Vec<GitStashItem>,
    pub recent_commits: Vec<GitCommitItem>,
    pub ahead_count: u32,
    pub behind_count: u32,
    pub has_upstream: bool,
    pub remote_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitMergeResult {
    pub ok: bool,
    pub has_conflicts: bool,
    pub conflicted_files: Vec<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubRepoVisibilityInfo {
    pub name_with_owner: String,
    pub visibility: String, // "PUBLIC" | "PRIVATE" | "INTERNAL"
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeriodReportProjectItem {
    pub project_id: String,
    pub project_name: String,
    #[serde(default)]
    pub group_name: Option<String>,
    #[serde(default)]
    pub stage: String,
    pub completed_changes: Vec<String>,
    pub progress_entries: Vec<String>,
    pub commit_count: u32,
    pub commit_subjects: Vec<String>,
    #[serde(default)]
    pub lines_added: u64,
    #[serde(default)]
    pub lines_deleted: u64,
    #[serde(default)]
    pub files_changed: u32,
    #[serde(default)]
    pub new_changes_count: u32,
    #[serde(default)]
    pub token_total: u64,
    #[serde(default)]
    pub token_billed: u64,
    #[serde(default)]
    pub token_messages: u64,
    #[serde(default)]
    pub codex_tokens: u64,
    #[serde(default)]
    pub agy_tokens: u64,
    #[serde(default)]
    pub claude_sessions: u32,
    #[serde(default)]
    pub codex_sessions: u32,
    #[serde(default)]
    pub t3_sessions: u32,
    #[serde(default)]
    pub agy_sessions: u32,
    #[serde(default)]
    pub total_sessions: u32,
    #[serde(default)]
    pub session_turns: u64,
    #[serde(default)]
    pub is_new_project: bool,
    #[serde(default)]
    pub new_project_reason: Option<String>,
    #[serde(default)]
    pub is_archived_in_period: bool,
    #[serde(default)]
    pub session_only: bool,
    #[serde(default)]
    pub workload_score: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeriodNewProjectSummary {
    pub project_id: String,
    pub project_name: String,
    pub group_name: Option<String>,
    pub stage: String,
    pub reason: String,
    pub commit_count: u32,
    pub lines_added: u64,
    pub total_sessions: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeriodDailyBucket {
    pub date: String,
    pub commit_count: u32,
    pub lines_added: u64,
    pub lines_deleted: u64,
    pub session_count: u32,
    pub tokens: u64,
    pub active_projects: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeriodReport {
    pub days: i64,
    pub since_date: String,
    pub until_date: String,
    pub active_project_count: u32,
    pub total_completed_changes: u32,
    pub total_progress_entries: u32,
    pub total_commits: u32,
    #[serde(default)]
    pub total_lines_added: u64,
    #[serde(default)]
    pub total_lines_deleted: u64,
    #[serde(default)]
    pub total_files_changed: u32,
    #[serde(default)]
    pub total_new_changes: u32,
    #[serde(default)]
    pub total_tokens: u64,
    #[serde(default)]
    pub total_billed_tokens: u64,
    #[serde(default)]
    pub total_token_messages: u64,
    #[serde(default)]
    pub total_codex_tokens: u64,
    #[serde(default)]
    pub total_agy_tokens: u64,
    #[serde(default)]
    pub total_sessions: u32,
    #[serde(default)]
    pub session_only_project_count: u32,
    #[serde(default)]
    pub token_cache_hit_rate: Option<f64>,
    #[serde(default)]
    pub new_projects: Vec<PeriodNewProjectSummary>,
    #[serde(default)]
    pub archived_in_period: Vec<String>,
    #[serde(default)]
    pub daily_activity: Vec<PeriodDailyBucket>,
    #[serde(default)]
    pub telemetry_epoch: u64,
    #[serde(default)]
    pub elapsed_ms: u64,
    pub projects: Vec<PeriodReportProjectItem>,
    pub markdown: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NextChange {
    pub id: String,
    pub title: String,
    pub status: ChangeStatus,
    pub priority: Priority,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectView {
    #[serde(flatten)]
    pub project: ProjectRecord,
    pub health: EngineeringHealth,
    pub delivery: DeliveryStatus,
    pub open_change_count: u32,
    pub in_progress_change_count: u32,
    pub high_priority_count: u32,
    pub progress_count: u32,
    /// Best "what to do next" derived from open change items:
    /// in_progress first, then high priority, then latest updated.
    pub next_change: Option<NextChange>,
    pub claude_activity: ClaudeActivitySummary,
    #[serde(default)]
    pub agy_activity: AgyActivitySummary,
    #[serde(default)]
    pub codex_activity: CodexActivitySummary,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexActivitySummary {
    pub last_active_ts: Option<i64>,
    pub last_session_id: Option<String>,
    pub last_title: Option<String>,
    pub session_count: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgyActivitySummary {
    pub last_active_ts: Option<i64>,
    pub last_session_id: Option<String>,
    pub last_title: Option<String>,
    pub session_count: u32,
    pub live_count: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeActivitySummary {
    pub last_active_ts: Option<i64>,
    pub last_prompt_preview: Option<String>,
    pub session_count: u32,
    pub memory_count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSkillProvenance {
    pub project_key: String,
    pub skill_name: String,
    pub source_kind: String, // "global" | "local_vault" | "online"
    pub source_ref: String,
    pub write_scope: String, // "local" | "shared"
    #[serde(default)]
    pub source_mtime: Option<i64>,
    pub installed_at: String,
    #[serde(default)]
    pub has_source_update: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillItemInfo {
    pub name: String,
    pub dir_name: String,
    pub description: String,
    pub kind: String, // "skill" | "command" | "agent"
    pub entry_path: String,
    #[serde(default)]
    pub scope: String, // "project" | "global"
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub tools: Option<String>,
    #[serde(default)]
    pub auto_category: String,
    #[serde(default)]
    pub custom_tags: Vec<String>,
    #[serde(default)]
    pub estimated_always_on_tokens: u64,
    #[serde(default)]
    pub global_override: Option<String>, // "on" | "name-only" | "user-invocable-only" | "off"
    #[serde(default)]
    pub shared_override: Option<String>,
    #[serde(default)]
    pub local_override: Option<String>,
    #[serde(default = "default_skill_mode")]
    pub effective_mode: String, // "on" | "name-only" | "user-invocable-only" | "off"
    #[serde(default = "default_source_default")]
    pub effective_source: String, // "local" | "shared" | "global" | "default"
    #[serde(default)]
    pub provenance: Option<ProjectSkillProvenance>,
    #[serde(default)]
    pub local_git_excluded: bool,
}

fn default_skill_mode() -> String {
    "on".to_string()
}

fn default_source_default() -> String {
    "default".to_string()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillOverrideUpdate {
    pub skill_name: String,
    /// None or Some("") clears override in target scope; otherwise "on" | "name-only" | "user-invocable-only" | "off"
    #[serde(default)]
    pub mode: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginItemView {
    pub id: String,
    pub name: String,
    pub marketplace: Option<String>,
    pub version: Option<String>,
    pub description: Option<String>,
    pub installed: bool,
    pub global_enabled: Option<bool>,
    pub shared_enabled: Option<bool>,
    pub local_enabled: Option<bool>,
    pub effective_enabled: bool,
    pub effective_source: String, // "local" | "shared" | "global" | "default"
    #[serde(default)]
    pub always_on_tokens: Option<u64>,
    #[serde(default)]
    pub on_invoke_tokens: Option<u64>,
    #[serde(default)]
    pub skills_count: usize,
    #[serde(default)]
    pub commands_count: usize,
    #[serde(default)]
    pub agents_count: usize,
    #[serde(default)]
    pub skill_names: Vec<String>,
    #[serde(default)]
    pub command_names: Vec<String>,
    #[serde(default)]
    pub agent_names: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketplacePluginItem {
    pub id: String,
    pub name: String,
    pub marketplace: String,
    pub description: String,
    pub author: Option<String>,
    pub version: Option<String>,
    pub installed: bool,
    pub effective_enabled: bool,
    pub is_official: bool,
    pub always_on_tokens: Option<u64>,
    pub on_invoke_tokens: Option<u64>,
    pub skills_count: usize,
    pub commands_count: usize,
    pub agents_count: usize,
    #[serde(default)]
    pub skill_names: Vec<String>,
    #[serde(default)]
    pub command_names: Vec<String>,
    #[serde(default)]
    pub agent_names: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInstallResult {
    pub ok: bool,
    pub plugin_id: String,
    pub scope: String,
    pub message: String,
    pub needs_command_confirm: bool,
    pub shown_command: Option<String>,
    pub shown_command_sha256: Option<String>,
    pub job_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalLocalSkillItem {
    pub name: String,
    pub dir_name: String,
    pub description: String,
    pub source_root: String,
    pub source_label: String,
    pub source_dir: String,
    pub entry_path: String,
    pub auto_category: String,
    pub estimated_always_on_tokens: u64,
    pub in_global: bool,
    pub installed_in_project: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineSkillItem {
    pub id: String,
    pub name: String,
    pub repo: String,
    pub package_spec: String,
    pub description: String,
    pub installs: Option<String>,
    pub url: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextBudgetSummary {
    pub skills_tokens: u64,
    pub plugins_tokens: u64,
    pub mcp_tokens: u64,
    pub total_tokens: u64,
    pub baseline_total_tokens: u64,
    pub saved_tokens: u64,
    pub overridden_global_skill_count: usize,
    pub disabled_global_mcp_count: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiPresetPayload {
    #[serde(default)]
    pub include_mcp: bool,
    #[serde(default)]
    pub disabled_global_mcps: Vec<String>,
    #[serde(default)]
    pub enabled_local_mcps: Vec<String>,
    #[serde(default)]
    pub agy_mcps: Vec<String>,
    #[serde(default)]
    pub codex_mcps: Vec<String>,
    #[serde(default)]
    pub include_skills: bool,
    #[serde(default)]
    pub skill_overrides: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    pub include_plugins: bool,
    #[serde(default)]
    pub plugin_overrides: std::collections::BTreeMap<String, bool>,
    #[serde(default)]
    pub include_behavior: bool,
    #[serde(default)]
    pub default_mode: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub output_style: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiConfigPreset {
    pub id: String,
    pub name: String,
    pub description: String,
    #[serde(default)]
    pub is_builtin: bool,
    pub payload: AiPresetPayload,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveAiPresetInput {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub payload: AiPresetPayload,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetDiffItem {
    pub section: String, // "mcp" | "skill" | "plugin" | "behavior"
    pub target: String,
    pub before: String,
    pub after: String,
    pub action: String, // "set" | "clear"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetApplyPreview {
    pub preset_id: String,
    pub preset_name: String,
    pub write_scope: String,
    pub align_mode: String, // "merge" | "align"
    pub diffs: Vec<PresetDiffItem>,
    #[serde(default)]
    pub unchanged_mcps: std::collections::BTreeMap<String, usize>,
    pub estimated_token_delta: i64,
    pub current_total_tokens: u64,
    pub projected_total_tokens: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowItemView {
    pub file_name: String,
    pub name: String,
    pub description: String,
    pub phases: Vec<String>,
    pub scope: String, // "project" | "global"
    pub entry_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookRuleView {
    pub event: String,
    pub matcher: Option<String>,
    pub hook_type: String,
    pub summary: String, // sanitized command/url summary; NEVER secrets
    pub scope: String,   // "global" | "shared" | "local"
    pub timeout: Option<u64>,
    pub is_async: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstructionFileView {
    pub label: String,
    pub relative_path: String,
    pub full_path: String,
    pub scope: String, // "global" | "project" | "local" | "rule"
    pub exists: bool,
    pub size_bytes: u64,
    pub line_count: usize,
    pub paths_filter: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BehaviorLayerSnapshot {
    pub exists: bool,
    pub full_path: String,
    pub default_mode: Option<String>,
    pub model: Option<String>,
    pub output_style: Option<String>,
    pub allow_rules: Vec<String>,
    pub deny_rules: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectBehaviorProfile {
    pub global: BehaviorLayerSnapshot,
    pub shared: BehaviorLayerSnapshot,
    pub local: BehaviorLayerSnapshot,
    pub effective_default_mode: Option<String>,
    pub effective_default_mode_source: String, // "local" | "shared" | "global" | "default"
    pub effective_model: Option<String>,
    pub effective_model_source: String,
    pub effective_output_style: Option<String>,
    pub effective_output_style_source: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateBehaviorSettingsInput {
    pub scope: String, // "local" | "shared"
    #[serde(default)]
    pub default_mode: Option<String>, // Some("") clears override
    #[serde(default)]
    pub model: Option<String>, // Some("") clears override
    #[serde(default)]
    pub output_style: Option<String>, // Some("") clears override
    #[serde(default)]
    pub allow_rules: Option<Vec<String>>,
    #[serde(default)]
    pub deny_rules: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerView {
    pub name: String,
    pub transport: String, // "stdio" | "http" | "sse" | "unknown"
    pub target_summary: String, // sanitized command or URL host only; NEVER secrets
    pub group: String, // "qcc" | "finance" | "general" | "project"
    pub scope: String, // "global" | "local" | "project" | "dormant"
    pub enabled: bool,
    #[serde(default)]
    pub estimated_always_on_tokens: u64,
    #[serde(default)]
    pub has_credentials: bool,
    #[serde(default)]
    pub source_label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsFileSummary {
    pub exists: bool,
    pub relative_path: String,
    pub full_path: String,
    pub top_level_keys: Vec<String>,
    pub allow_permission_count: usize,
    pub deny_permission_count: usize,
    pub enabled_plugins: Vec<String>,
    pub disabled_mcpjson_servers: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectAiProfile {
    pub project_skills: Vec<SkillItemInfo>,
    pub project_commands: Vec<SkillItemInfo>,
    pub project_agents: Vec<SkillItemInfo>,
    #[serde(default)]
    pub global_skills: Vec<SkillItemInfo>,
    #[serde(default)]
    pub global_commands: Vec<SkillItemInfo>,
    #[serde(default)]
    pub global_agents: Vec<SkillItemInfo>,
    #[serde(default)]
    pub plugins: Vec<PluginItemView>,
    #[serde(default)]
    pub project_workflows: Vec<WorkflowItemView>,
    #[serde(default)]
    pub global_workflows: Vec<WorkflowItemView>,
    #[serde(default)]
    pub hooks: Vec<HookRuleView>,
    #[serde(default)]
    pub instruction_files: Vec<InstructionFileView>,
    #[serde(default)]
    pub project_rules: Vec<InstructionFileView>,
    #[serde(default)]
    pub global_rules: Vec<InstructionFileView>,
    #[serde(default)]
    pub behavior: ProjectBehaviorProfile,
    pub global_mcps: Vec<McpServerView>,
    #[serde(default)]
    pub local_project_mcps: Vec<McpServerView>,
    pub project_mcps: Vec<McpServerView>,
    #[serde(default)]
    pub dormant_mcps: Vec<McpServerView>,
    pub shared_settings: SettingsFileSummary,
    pub local_settings: SettingsFileSummary,
    pub claude_json_exists: bool,
    #[serde(default)]
    pub context_budget: ContextBudgetSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeSessionInfo {
    pub session_id: String,
    #[serde(default)]
    pub session_name: Option<String>,
    pub modified_ts: i64,
    pub first_prompt: Option<String>,
    pub file_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryFileInfo {
    pub name: String,
    pub full_path: String,
    pub modified_ts: Option<i64>,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDocsAndMemory {
    pub summary: ClaudeActivitySummary,
    pub recent_sessions: Vec<ClaudeSessionInfo>,
    pub memory_files: Vec<MemoryFileInfo>,
    pub memory_dir_shared_warning: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMcpServerInput {
    pub name: String,
    pub transport: String, // "stdio" | "http" | "sse"
    pub command: Option<String>,
    pub args: Option<Vec<String>>,
    pub url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchActionReport {
    pub succeeded: u32,
    pub skipped: u32,
    pub failed: u32,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressEntry {
    pub id: String,
    pub project_id: String,
    pub content: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeItem {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub description: String,
    pub kind: ChangeKind,
    pub priority: Priority,
    pub status: ChangeStatus,
    pub tags: Vec<String>,
    #[serde(default)]
    pub sort_order: i64,
    pub created_at: String,
    pub updated_at: String,
    pub completed_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalChangeItem {
    #[serde(flatten)]
    pub item: ChangeItem,
    pub project_name: String,
    pub project_path: String,
    pub project_stage: LifecycleStage,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDetail {
    #[serde(default)]
    pub worktrees: Vec<crate::project_dirs::Worktree>,
    pub view: ProjectView,
    pub progress_entries: Vec<ProgressEntry>,
    pub change_items: Vec<ChangeItem>,
    pub detected_commands: Vec<RunbookCommand>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptTemplate {
    pub id: String,
    pub name: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub builtin: bool,
    #[serde(default)]
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default)]
    pub auto_archive_idle_sessions: bool,
    #[serde(default)]
    pub prompt_templates: Option<Vec<PromptTemplate>>,
    pub editor_command: String,
    pub terminal_command: String,
    pub theme: String,
    pub stale_threshold_minutes: i64,
    #[serde(default = "default_true")]
    pub close_to_tray: bool,
    #[serde(default)]
    pub launch_at_login: bool,
    #[serde(default = "default_true")]
    pub silent_launch_at_login: bool,
    #[serde(default = "default_keep_versions")]
    pub release_keep_versions: u32,
    #[serde(default = "default_true")]
    pub stealth_shortcut_enabled: bool,
    #[serde(default = "default_true")]
    pub spotlight_shortcut_enabled: bool,
    #[serde(default = "default_spotlight_shortcut")]
    pub spotlight_shortcut: String,
    #[serde(default = "default_true")]
    pub floating_ball_enabled: bool,
    #[serde(default = "default_floating_ball_display_mode")]
    pub floating_ball_display_mode: String,
    #[serde(default = "default_floating_ball_theme")]
    pub floating_ball_theme: String,
    /// Max visible rows before inline expand (`0` means show all; default `4`).
    #[serde(default = "default_floating_ball_max_items")]
    pub floating_ball_max_items: u32,
    #[serde(default = "default_true")]
    pub auto_trust_managed_projects: bool,
    #[serde(default = "default_visual_preset")]
    pub visual_preset: String,
    #[serde(default = "default_ui_density")]
    pub ui_density: String,
    #[serde(default)]
    pub subtle_audio_enabled: bool,
    #[serde(default)]
    pub extra_skill_dirs: Vec<String>,
    /// Global default AI CLI engine: `"claude"` (default), `"agy"`, or `"t3"`.
    #[serde(default = "default_ai_engine_claude")]
    pub default_ai_engine: String,
    /// Optional Antigravity CLI default `--mode` (`""` | `"auto"` | `"accept-edits"` | `"plan"`).
    #[serde(default)]
    pub agy_default_mode: String,
    /// Optional Antigravity CLI default `--model` (empty = follow agy default).
    #[serde(default)]
    pub agy_default_model: String,
    /// Optional Antigravity CLI default `--effort` (`""` | `"low"` | `"medium"` | `"high"` | `"xhigh"` | `"max"`).
    #[serde(default)]
    pub agy_default_effort: String,
    /// Background headless `agy -p` permission policy: `"auto"` (default) | `"skip-permissions"` | `"default"`.
    #[serde(default = "default_agy_bg_permission_mode")]
    pub agy_bg_permission_mode: String,
    /// Whether to merge Antigravity Desktop/IDE conversation DB (`~/.gemini/antigravity`) in addition to CLI DB.
    #[serde(default)]
    pub include_agy_desktop_sessions: bool,
    /// Optional custom `T3CODE_HOME` path (empty = auto-detect env `T3CODE_HOME` or `~/.t3`).
    #[serde(default)]
    pub t3code_home_path: String,
    /// Optional T3 Code default provider instance ID for `t3 thread start` (empty = follow T3 default).
    #[serde(default)]
    pub t3_default_provider: String,
    /// Optional T3 Code default model slug for `t3 thread start` (empty = follow T3 default).
    #[serde(default)]
    pub t3_default_model: String,
    /// Optional Codex CLI default `--model` (empty = follow ~/.codex/config.toml).
    #[serde(default)]
    pub codex_default_model: String,
    /// Optional Codex CLI default `--sandbox` (`""` | `"read-only"` | `"workspace-write"` | `"danger-full-access"`).
    #[serde(default)]
    pub codex_default_sandbox: String,
    /// Optional Codex CLI default `--ask-for-approval` (`""` | `"on-request"` | `"never"`).
    #[serde(default)]
    pub codex_default_approval: String,
    /// Optional custom `orca` CLI executable path (empty = auto-detect ORCA_CLI_COMMAND / PATH / default install).
    #[serde(default)]
    pub orca_cli_path: String,
    /// Optional Orca default `--agent` sub-agent ID (empty = follow Orca default).
    #[serde(default)]
    pub orca_default_agent: String,
    /// Optional Orca default `--surface` (`""` | `"chat"` | `"terminal"`).
    #[serde(default)]
    pub orca_default_surface: String,
    /// Whether the floating ball displays Orca sessions when Orca is enabled.
    #[serde(default = "default_true")]
    pub floating_ball_show_orca: bool,
    #[serde(default = "default_true")]
    pub floating_ball_group_children: bool,
    /// Enable bidirectional project stage / Orca sidebar visibility sync.
    #[serde(default = "default_true")]
    pub orca_auto_sync_stage: bool,
    /// Active primary multi-agent host workbench mode: `"orca"` | `"t3"` | `"dual"` (default `"dual"`).
    /// Derives runtime behavior (default launch, floating ball, radar focus, stage sync, alerts)
    /// without destructively overwriting underlying per-engine settings.
    #[serde(default = "default_primary_workbench")]
    pub primary_workbench: String,
    /// Legacy alias kept for backward compatibility (auto-migrated to `primary_workbench = "orca"`).
    #[serde(default)]
    pub t3_archive_mode: bool,
    /// Active AI engines visible across the UI (`["claude", "agy", "t3", "codex", "orca"]`; always non-empty).
    #[serde(default = "default_enabled_ai_engines")]
    pub enabled_ai_engines: Vec<String>,
    /// Auto-sync workbench project stage/hide/pin changes to T3 Code & Claude Agent Stealth.
    #[serde(default)]
    pub auto_sync_stage_to_sessions: bool,
    /// Auto-discover and ingest projects from enabled AI engines & scan roots (default: true).
    #[serde(default = "default_true")]
    pub auto_discover_projects: bool,
    /// Legacy alias kept for backup/schema compatibility; unified under `auto_discover_projects`.
    #[serde(default)]
    pub auto_import_t3_projects: bool,
    /// Offer a Toast quick action to record project progress when settling/archiving/hiding a session.
    #[serde(default = "default_true")]
    pub prompt_progress_on_session_close: bool,
    /// Unbound CLI command names hidden/ignored by the user in CLI Toolbox.
    #[serde(default)]
    pub ignored_cli_commands: Vec<String>,
    /// Saved favorite CLI command recipes for quick execution in CLI Runner.
    #[serde(default)]
    pub cli_recipes: Vec<CliRecipe>,
    /// T3 Code context warning threshold for Antigravity / Claude (tokens, default 150K).
    #[serde(default = "default_t3_context_warn_tokens")]
    pub t3_context_warn_tokens: u64,
    /// T3 Code context critical threshold for Antigravity / Claude (tokens, default 250K).
    #[serde(default = "default_t3_context_critical_tokens")]
    pub t3_context_critical_tokens: u64,
    /// T3 Code context warning threshold for Codex (tokens, default 120K).
    #[serde(default = "default_t3_codex_context_warn_tokens")]
    pub t3_codex_context_warn_tokens: u64,
    /// T3 Code context critical threshold for Codex (tokens, default 180K).
    #[serde(default = "default_t3_codex_context_critical_tokens")]
    pub t3_codex_context_critical_tokens: u64,
    /// Idle days threshold separating active bloated threads (compact) vs zombie bloated threads (settle).
    #[serde(default = "default_t3_context_zombie_idle_days")]
    pub t3_context_zombie_idle_days: u32,
    /// Enable single-fire debounced desktop notification when an active T3 session crosses critical context threshold.
    #[serde(default = "default_true")]
    pub t3_context_notify_enabled: bool,
    /// Unified stale idle days threshold for archiving inactive projects/sessions across all 4 engines (default 30).
    #[serde(default = "default_stale_archive_days")]
    pub stale_archive_days: u32,
}

fn default_enabled_ai_engines() -> Vec<String> {
    vec!["claude".to_string(), "agy".to_string(), "t3".to_string()]
}

fn default_primary_workbench() -> String {
    "dual".to_string()
}

fn default_ai_engine_claude() -> String {
    "claude".to_string()
}

fn default_agy_bg_permission_mode() -> String {
    "auto".to_string()
}

fn default_true() -> bool {
    true
}

fn default_keep_versions() -> u32 {
    3
}

fn default_visual_preset() -> String {
    "neutral".to_string()
}

fn default_ui_density() -> String {
    "comfortable".to_string()
}

fn default_spotlight_shortcut() -> String {
    "Alt+Space".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpotlightShortcutStatus {
    pub enabled: bool,
    pub shortcut: String,
    pub registered: bool,
    pub conflict_message: Option<String>,
}

fn default_floating_ball_display_mode() -> String {
    "active".to_string()
}

fn default_floating_ball_theme() -> String {
    "obsidian".to_string()
}

fn default_floating_ball_max_items() -> u32 {
    4
}

fn default_t3_context_warn_tokens() -> u64 {
    150_000
}

fn default_t3_context_critical_tokens() -> u64 {
    250_000
}

fn default_t3_codex_context_warn_tokens() -> u64 {
    120_000
}

fn default_t3_codex_context_critical_tokens() -> u64 {
    180_000
}

fn default_t3_context_zombie_idle_days() -> u32 {
    3
}

fn default_stale_archive_days() -> u32 {
    30
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            editor_command: "code \"{path}\"".to_string(),
            terminal_command: "wt.exe -d \"{path}\"".to_string(),
            theme: "system".to_string(),
            stale_threshold_minutes: 10,
            close_to_tray: true,
            launch_at_login: false,
            silent_launch_at_login: true,
            release_keep_versions: 3,
            stealth_shortcut_enabled: true,
            spotlight_shortcut_enabled: true,
            spotlight_shortcut: default_spotlight_shortcut(),
            floating_ball_enabled: true,
            floating_ball_display_mode: default_floating_ball_display_mode(),
            floating_ball_theme: default_floating_ball_theme(),
            floating_ball_max_items: default_floating_ball_max_items(),
            auto_trust_managed_projects: true,
            visual_preset: default_visual_preset(),
            ui_density: default_ui_density(),
            subtle_audio_enabled: false,
            extra_skill_dirs: Vec::new(),
            default_ai_engine: default_ai_engine_claude(),
            agy_default_mode: String::new(),
            agy_default_model: String::new(),
            agy_default_effort: String::new(),
            agy_bg_permission_mode: default_agy_bg_permission_mode(),
            include_agy_desktop_sessions: false,
            t3code_home_path: String::new(),
            t3_default_provider: String::new(),
            t3_default_model: String::new(),
            codex_default_model: String::new(),
            codex_default_sandbox: String::new(),
            codex_default_approval: String::new(),
            orca_cli_path: String::new(),
            orca_default_agent: String::new(),
            orca_default_surface: String::new(),
            floating_ball_show_orca: true,
            floating_ball_group_children: true,
            orca_auto_sync_stage: true,
            primary_workbench: default_primary_workbench(),
            t3_archive_mode: false,
            enabled_ai_engines: default_enabled_ai_engines(),
            auto_sync_stage_to_sessions: false,
            auto_discover_projects: true,
            auto_import_t3_projects: false,
            prompt_progress_on_session_close: true,
            ignored_cli_commands: Vec::new(),
            cli_recipes: Vec::new(),
            t3_context_warn_tokens: default_t3_context_warn_tokens(),
            t3_context_critical_tokens: default_t3_context_critical_tokens(),
            t3_codex_context_warn_tokens: default_t3_codex_context_warn_tokens(),
            t3_codex_context_critical_tokens: default_t3_codex_context_critical_tokens(),
            t3_context_zombie_idle_days: default_t3_context_zombie_idle_days(),
            t3_context_notify_enabled: true,
            stale_archive_days: default_stale_archive_days(),
            auto_archive_idle_sessions: false,
            prompt_templates: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3ProjectActivitySummary {
    pub workspace_root: String,
    pub active_threads: usize,
    pub running_threads: usize,
    #[serde(default)]
    pub archived_threads: usize,
    pub last_active_ts: Option<i64>,
    #[serde(default)]
    pub is_archived: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoDiscoveredProject {
    pub id: String,
    pub path: String,
    pub folder_name: String,
    pub stage: LifecycleStage,
    pub sources: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanProgressEvent {
    pub phase: String,
    pub scanned_count: usize,
    pub total_count: usize,
    pub current_path: Option<String>,
    pub newly_discovered: usize,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveryCandidateItem {
    pub path: String,
    pub folder_name: String,
    pub sources: Vec<String>,
    pub initial_stage: LifecycleStage,
    pub last_active_ts: Option<i64>,
    pub session_count: usize,
    pub live_count: usize,
    #[serde(default)]
    pub rolled_up_from: Option<String>,
    #[serde(default)]
    pub managed_parent: Option<String>,
    #[serde(default)]
    pub is_user_home: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoverySkipItem {
    pub path: String,
    pub sources: Vec<String>,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDiscoveryReport {
    pub auto_discover_enabled: bool,
    pub dry_run: bool,
    pub lookback_days: u32,
    pub ingested: Vec<AutoDiscoveredProject>,
    pub would_ingest: Vec<DiscoveryCandidateItem>,
    pub skipped: Vec<DiscoverySkipItem>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnmanagedT3ProjectCandidate {
    pub path: String,
    pub folder_name: String,
    pub title: String,
    pub active_threads: usize,
    pub running_threads: usize,
    pub total_threads: usize,
    pub last_active_ts: Option<i64>,
    pub is_user_home: bool,
    pub managed_parent: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct T3SyncBaseline {
    pub pinned: bool,
    pub archived: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SessionLinkageSyncReport {
    pub t3_archived: usize,
    pub t3_unarchived: usize,
    pub t3_pinned: usize,
    pub t3_unpinned: usize,
    #[serde(default)]
    pub t3_threads_archived: usize,
    #[serde(default)]
    pub t3_threads_unarchived: usize,
    #[serde(default)]
    pub ai_pm_updated: usize,
    pub claude_hidden: usize,
    pub claude_restored: usize,
    pub skipped_running: usize,
    pub t3_archived_ids: Vec<String>,
    pub t3_unarchived_ids: Vec<String>,
    pub t3_pinned_ids: Vec<String>,
    pub t3_unpinned_ids: Vec<String>,
    #[serde(default)]
    pub t3_threads_archived_ids: Vec<String>,
    #[serde(default)]
    pub t3_threads_unarchived_ids: Vec<String>,
    #[serde(default)]
    pub ai_pm_updated_ids: Vec<String>,
    pub claude_hidden_ids: Vec<String>,
    pub claude_restored_ids: Vec<String>,
    #[serde(default)]
    pub errors: Vec<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummaryExtract {
    pub session_id: Option<String>,
    pub job_id: Option<String>,
    pub project_path: Option<String>,
    pub session_name: Option<String>,
    pub summary: String,
    pub suggested_focus: String,
    pub assistant_message_at: Option<String>,
    pub transcript_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeTrustAuditItem {
    pub path: String,
    pub label: String,
    /// `"managed_project"` | `"scan_root"` | `"external_agent_dir"`
    pub source: String,
    pub trusted: bool,
    pub has_case_conflict: bool,
    pub session_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeTrustOverview {
    pub claude_json_exists: bool,
    pub total_managed: usize,
    pub untrusted_managed_count: usize,
    pub case_conflict_count: usize,
    pub untrusted_external_count: usize,
    pub untrusted_managed_items: Vec<ClaudeTrustAuditItem>,
    pub untrusted_external_items: Vec<ClaudeTrustAuditItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeTrustFixReport {
    pub updated_paths: usize,
    pub fixed_case_conflicts: usize,
    pub message: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateProjectScaffoldInput {
    pub parent_dir: String,
    pub folder_name: String,
    pub display_name: Option<String>,
    pub stage: Option<LifecycleStage>,
    pub init_git: bool,
    pub add_gitignore: bool,
    pub set_bg_isolation_none: bool,
    pub write_release_policy: bool,
    #[serde(default)]
    pub ai_preset_id: Option<String>,
    #[serde(default)]
    pub ai_preset_scope: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowGeometry {
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
    pub maximized: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FloatingBallPosition {
    pub x: i32,
    pub y: i32,
    #[serde(default = "default_edge_right")]
    pub edge: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub monitor_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub monitor_bounds: Option<(i32, i32, u32, u32)>,
}

fn default_edge_right() -> String {
    "right".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RetroFlagItem {
    pub id: String,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub project_name: Option<String>,
    pub text: String,
    #[serde(default)]
    pub done: bool,
    #[serde(default)]
    pub done_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetroArchiveRecord {
    pub id: String,
    pub title: String,
    pub start_date: String,
    pub end_date: String,
    pub mode: String,
    pub markdown: String,
    #[serde(default)]
    pub flags: Vec<RetroFlagItem>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveRetroArchiveInput {
    #[serde(default)]
    pub id: Option<String>,
    pub title: String,
    pub start_date: String,
    pub end_date: String,
    pub mode: String,
    pub markdown: String,
    #[serde(default)]
    pub flags: Vec<RetroFlagItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowcaseOverrideRecord {
    pub item_key: String,
    /// `"project"` | `"cli"` | `"skill"`
    pub item_kind: String,
    /// `"auto"` | `"include"` | `"exclude"`
    pub inclusion: String,
    pub is_flagship: bool,
    /// `"desktop"` | `"cli"` | `"skill"` | `"office"` | `"web"` | `"automation"` | `"knowledge"`
    pub category: Option<String>,
    pub pitch: Option<String>,
    #[serde(default)]
    pub highlights: Vec<String>,
    pub cover_image: Option<String>,
    pub display_name_override: Option<String>,
    pub group_override: Option<String>,
    pub updated_at: String,
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertShowcaseOverrideInput {
    pub item_key: String,
    pub item_kind: String,
    pub inclusion: Option<String>,
    pub is_flagship: Option<bool>,
    /// Outer `Option`: `None` = absent/unchanged; `Some(None)` = explicit `null` (clear to auto); `Some(Some(v))` = set.
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub category: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub pitch: Option<Option<String>>,
    pub highlights: Option<Vec<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub display_name_override: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub group_override: Option<Option<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowcaseMilestoneRecord {
    pub id: String,
    pub item_key: String,
    /// Local date `"YYYY-MM-DD"`
    pub date: String,
    pub version: Option<String>,
    pub title: String,
    pub detail: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddShowcaseMilestoneInput {
    pub item_key: String,
    pub date: String,
    pub version: Option<String>,
    pub title: String,
    pub detail: Option<String>,
}

/// Extensible local bookmark record (`entity_kind` = `"session"` | `"project"` | `"showcase"` | ...).
/// Purely local to AI Project Manager SQLite; decoupled from engine pin/archive state and
/// stores a lightweight metadata snapshot so bookmarks survive source deletion/cleanup.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookmarkRecord {
    pub id: String,
    pub entity_kind: String,
    pub entity_key: String,
    #[serde(default)]
    pub engine: Option<String>,
    #[serde(default)]
    pub raw_id: Option<String>,
    #[serde(default)]
    pub title_snapshot: String,
    #[serde(default)]
    pub subtitle_snapshot: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub project_name: Option<String>,
    #[serde(default)]
    pub project_path: Option<String>,
    #[serde(default)]
    pub source_updated_at: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertBookmarkInput {
    pub entity_kind: String,
    pub entity_key: String,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub engine: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub raw_id: Option<Option<String>>,
    pub title_snapshot: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub subtitle_snapshot: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub project_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub project_name: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub project_path: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub source_updated_at: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub note: Option<Option<String>>,
    pub tags: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupPayload {
    #[serde(default)]
    pub agy_archived_sessions: Vec<crate::archive::AgyArchive>,
    #[serde(default)]
    pub orca_archived_sessions: Vec<crate::archive::OrcaArchive>,
    #[serde(default)]
    pub archive_settings: std::collections::BTreeMap<String, String>,
    pub version: u32,
    pub exported_at: String,
    pub settings: AppSettings,
    pub scan_roots: Vec<ScanRoot>,
    pub ignored_directories: Vec<IgnoredDirectory>,
    pub projects: Vec<ProjectRecord>,
    pub progress_entries: Vec<ProgressEntry>,
    pub change_items: Vec<ChangeItem>,
    #[serde(default)]
    pub skill_custom_tags: std::collections::BTreeMap<String, Vec<String>>,
    #[serde(default)]
    pub ai_config_presets: Vec<AiConfigPreset>,
    #[serde(default)]
    pub project_skill_provenance: Vec<ProjectSkillProvenance>,
    #[serde(default)]
    pub retro_archives: Vec<RetroArchiveRecord>,
    #[serde(default)]
    pub showcase_overrides: Vec<ShowcaseOverrideRecord>,
    #[serde(default)]
    pub showcase_milestones: Vec<ShowcaseMilestoneRecord>,
    #[serde(default)]
    pub bookmarks: Vec<BookmarkRecord>,
}

impl BackupPayload {
    pub fn validate(&self) -> Result<(), String> {
        if self.version != 1 {
            return Err(format!("不支持的备份版本: {}", self.version));
        }
        let mut orca_ids = std::collections::HashSet::new();
        for row in &self.orca_archived_sessions {
            if row.session_id.trim().is_empty() || !orca_ids.insert(&row.session_id) {
                return Err(format!("Orca 归档 sessionId 为空或重复: {}", row.session_id));
            }
        }
        let mut ids = std::collections::HashSet::new();
        let mut paths = std::collections::HashSet::new();
        for p in &self.projects {
            if p.id.trim().is_empty() || p.path.trim().is_empty()
                || !ids.insert(&p.id) || !paths.insert(path_key(&p.path))
            {
                return Err(format!("项目 ID 或路径为空或重复: {}", p.path));
            }
        }
        for id in self.progress_entries.iter().map(|p| &p.project_id)
            .chain(self.change_items.iter().map(|c| &c.project_id))
        {
            if !ids.contains(id) {
                return Err(format!("备份引用了不存在的项目: {id}"));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionJobEvent {
    pub job_id: String,
    pub project_id: String,
    pub project_name: String,
    pub action: String,
    pub status: String, // "running" | "succeeded" | "failed"
    pub line: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProjectInput {
    pub id: String,
    pub display_name: Option<String>,
    pub stage: Option<LifecycleStage>,
    pub project_kind: Option<ProjectKind>,
    pub priority: Option<Priority>,
    pub group_name: Option<String>,
    pub current_focus: Option<String>,
    pub tags: Option<Vec<String>>,
    pub is_pinned: Option<bool>,
    #[serde(default)]
    pub is_hidden: Option<bool>,
    pub skip_github_check: Option<bool>,
    pub skip_version_check: Option<bool>,
    pub skip_review_check: Option<bool>,
    pub custom_commands: Option<Vec<RunbookCommand>>,
    /// Empty string clears override back to inherit global default; `"claude"` or `"agy"` sets override.
    #[serde(default)]
    pub preferred_ai_engine: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgyCliStatus {
    pub available: bool,
    pub binary_path: Option<String>,
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgySessionEntry {
    #[serde(default)]
    pub is_archived: bool,
    pub id: String,
    pub short_id: String,
    pub name: String,
    pub preview: String,
    pub cwd: Option<String>,
    pub workspaces: Vec<String>,
    /// `"working"` | `"blocked"` | `"idle"`
    pub state: String,
    pub raw_status: String,
    pub is_live: bool,
    pub step_count: u32,
    pub updated_ts: Option<i64>,
    pub updated_at: Option<String>,
    /// `"cli"` | `"desktop"`
    pub source_app: String,
    #[serde(default)]
    pub is_pinned: bool,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub is_unread: bool,
    #[serde(default)]
    pub parent_conversation_id: Option<String>,
    #[serde(default)]
    pub spawner_conversation_id: Option<String>,
    #[serde(default)]
    pub nesting_depth: u32,
    #[serde(default)]
    pub agent_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgyTrustOverview {
    pub settings_path: String,
    pub total_trusted_workspaces: usize,
    pub managed_total: usize,
    pub managed_trusted_count: usize,
    pub managed_untrusted_count: usize,
    pub unmanaged_untrusted_count: usize,
    pub managed_items: Vec<ClaudeTrustAuditItem>,
    pub unmanaged_items: Vec<ClaudeTrustAuditItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgyRuleFileInfo {
    pub name: String,
    pub rel_path: String,
    pub full_path: String,
    /// `"project"` | `"project_rule"` | `"global_rule"`
    pub scope: String,
    pub size_bytes: u64,
    #[serde(default)]
    pub estimated_tokens: usize,
    #[serde(default)]
    pub exceeds_per_file_cap: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgyPluginItem {
    pub name: String,
    pub version: Option<String>,
    pub description: String,
    pub enabled: bool,
    pub scope: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub has_mcp: bool,
    #[serde(default)]
    pub has_hooks: bool,
    #[serde(default)]
    pub skills_count: usize,
    #[serde(default)]
    pub has_rules: bool,
    #[serde(default)]
    pub is_managed_mcp_bundle: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgyMcpServerDetail {
    pub name: String,
    pub transport: String,
    pub target_summary: String,
    /// `"project"` | `"global"` | `"plugin"`
    pub scope: String,
    pub enabled: bool,
    pub group: String,
    pub estimated_tokens: usize,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub url: Option<String>,
    pub env_keys: Vec<String>,
    pub header_keys: Vec<String>,
    pub plugin_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgySyncableClaudeMcp {
    pub name: String,
    /// `"project_mcp_json"` | `"project_local"` | `"global"`
    pub source_scope: String,
    pub transport: String,
    pub target_summary: String,
    pub group: String,
    pub supported_by_agy: bool,
    pub unsupported_reason: Option<String>,
    pub exists_in_agy_project: bool,
    pub exists_in_agy_global: bool,
    pub has_secrets: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgyMcpSyncSelection {
    pub name: String,
    /// `"project_mcp_json"` | `"project_local"` | `"global"`
    pub source_scope: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgySkillsManifestEntry {
    /// `"global"` | `"project"`
    pub scope: String,
    /// `"entry"` | `"inherit"`
    pub entry_type: String,
    pub path: String,
    pub resolved_path: String,
    pub exists: bool,
    pub include_only: Vec<String>,
    pub exclude: Vec<String>,
    pub skill_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgyHookEntry {
    pub name: String,
    /// `"global"` | `"project"`
    pub scope: String,
    pub file_path: String,
    pub enabled: bool,
    pub events: Vec<String>,
    pub handler_count: usize,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgyBehaviorSnapshot {
    pub is_trusted_workspace: bool,
    pub global_permission_allows: Vec<String>,
    pub default_model: String,
    pub default_mode: String,
    pub default_effort: String,
    pub config_json_path: String,
    pub cli_settings_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgyContextBudget {
    pub rules_tokens: usize,
    pub rules_budget_limit: usize,
    pub active_skills_count: usize,
    pub excluded_skills_count: usize,
    pub skills_tokens: usize,
    pub active_mcp_count: usize,
    pub mcp_tokens: usize,
    pub total_tokens: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgyMarketplacePluginItem {
    pub id: String,
    pub name: String,
    pub marketplace: String,
    pub description: String,
    pub author: Option<String>,
    pub version: Option<String>,
    pub is_official: bool,
    pub installed_in_agy: bool,
    pub local_install_supported: bool,
    pub always_on_tokens: Option<u64>,
    pub on_invoke_tokens: Option<u64>,
    pub skills_count: usize,
    pub commands_count: usize,
    pub agents_count: usize,
    pub skill_names: Vec<String>,
    pub command_names: Vec<String>,
    pub agent_names: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectAgyProfile {
    pub project_path: String,
    pub cli_status: AgyCliStatus,
    pub has_gemini_md: bool,
    pub has_agents_md: bool,
    pub has_agents_dir: bool,
    pub has_claude_md: bool,
    pub project_skills: Vec<SkillItemInfo>,
    pub global_skills: Vec<SkillItemInfo>,
    pub skills_manifests: Vec<AgySkillsManifestEntry>,
    pub skill_shadow_map: std::collections::HashMap<String, Vec<String>>,
    pub project_mcp_servers: Vec<McpServerView>,
    pub global_mcp_servers: Vec<McpServerView>,
    pub project_mcp_details: Vec<AgyMcpServerDetail>,
    pub global_mcp_details: Vec<AgyMcpServerDetail>,
    pub plugin_mcp_details: Vec<AgyMcpServerDetail>,
    pub dormant_cc_switch_mcps: Vec<AgySyncableClaudeMcp>,
    pub legacy_project_mcp_count: usize,
    pub legacy_project_mcp_path: Option<String>,
    #[serde(default)]
    pub needs_plugin_migration: bool,
    #[serde(default)]
    pub legacy_disabled_count: usize,
    #[serde(default)]
    pub project_mcp_plugin_name: String,
    pub project_mcp_plugin_path: String,
    pub project_mcp_plugin_enabled: bool,
    pub project_mcp_git_excluded: bool,
    pub rules: Vec<AgyRuleFileInfo>,
    pub plugins: Vec<AgyPluginItem>,
    pub hooks: Vec<AgyHookEntry>,
    pub behavior: AgyBehaviorSnapshot,
    pub context_budget: AgyContextBudget,
    pub claude_syncable_skills_count: usize,
    pub claude_syncable_mcp_count: usize,
    pub claude_syncable_mcps: Vec<AgySyncableClaudeMcp>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgySyncReport {
    pub synced_count: usize,
    pub skipped_count: usize,
    pub names: Vec<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgyUsageReport {
    pub available: bool,
    pub signed_in: bool,
    pub binary_version: Option<String>,
    pub summary_text: Option<String>,
    pub raw_json: Option<serde_json::Value>,
    pub error: Option<String>,
    pub fetched_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3CliStatus {
    pub available: bool,
    pub binary_path: Option<String>,
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3ThreadItem {
    pub thread_id: String,
    pub title: String,
    pub status: String,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub link: Option<String>,
    pub updated_at: Option<String>,
    #[serde(default)]
    pub archived: bool,
    pub settled: bool,
    pub pinned: bool,
    pub item_count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct T3ThreadLaunchReport {
    pub thread_id: String,
    pub title: String,
    pub link: Option<String>,
    pub status: String,
    pub message: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateChangeItemInput {
    pub project_id: String,
    pub title: String,
    pub description: Option<String>,
    pub kind: Option<ChangeKind>,
    pub priority: Option<Priority>,
    pub tags: Option<Vec<String>>,
    #[serde(default)]
    pub pin_to_top: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateChangeItemInput {
    pub id: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub kind: Option<ChangeKind>,
    pub priority: Option<Priority>,
    pub status: Option<ChangeStatus>,
    pub tags: Option<Vec<String>>,
}

pub fn normalize_display_path(raw: &str) -> String {
    let replaced = raw.trim().replace('/', "\\");
    let replaced = match replaced.strip_prefix(r"\\?\") {
        Some(rest)
            if rest
                .get(..4)
                .is_some_and(|s| s.eq_ignore_ascii_case(r"UNC\")) =>
        {
            format!(r"\\{}", &rest[4..])
        }
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => rest.to_owned(),
        _ => replaced,
    };
    if replaced.len() == 3 && replaced.ends_with(":\\") {
        return replaced;
    }
    let trimmed = replaced.trim_end_matches('\\');
    if trimmed.len() == 2 && trimmed.ends_with(':') {
        format!("{}\\", trimmed)
    } else {
        trimmed.to_string()
    }
}

pub fn path_key(raw: &str) -> String {
    normalize_display_path(raw).to_lowercase()
}

#[test]
fn verbatim_display_preserves_case_and_roots() {
    assert_eq!(normalize_display_path(r"\\?\C:\"), r"C:\");
    assert_eq!(normalize_display_path(r"\\?\D:\中文\App\"), r"D:\中文\App");
    assert_eq!(
        normalize_display_path(r"\\?\uNc\Server\Share\"),
        r"\\Server\Share"
    );
}

impl ProjectRecord {
    pub fn is_archived(&self) -> bool {
        self.is_hidden || self.stage == LifecycleStage::Archived
    }
}
