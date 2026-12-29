//! Unified Local Telemetry Engine (ULTE).
//!
//! Replaces repeated full-disk walks, 70+ Git subprocess storms, uncached title/tail scans,
//! and multi-pass cross-engine re-fetches with:
//! 1. Immutable Git commit fact store (`telemetry_git_heads` + `telemetry_git_commits`)
//!    with zero-subprocess `.git/HEAD` SHA verification and incremental `old..HEAD` sync.
//! 2. Unified single-pass persistent incremental Claude JSONL indexer
//!    (`telemetry_claude_files` + `telemetry_claude_daily`) with persisted `byte_offset`,
//!    64-byte `head_hash`, 64-ID streaming high-watermark dedup, cached `first_title`,
//!    `first_cwd`, and `last_context_used/max`.
//! 3. Lightweight fingerprint-gated engine sync for T3 Code (zero TCP probe / zero PATH scan),
//!    Codex (no `LIMIT 250` truncation), Antigravity, and `cc-switch` incremental hourly rollups.
//! 4. Desktop `notify = "7"` zero-syscall dirty-flag coordinator + monotonic `telemetry_epoch`.

use crate::antigravity;
use crate::codex::{self, CodexSessionEntry};
use crate::db::Database;
use crate::git_ops::is_lock_or_generated_path;
use crate::models::{normalize_display_path, AgySessionEntry, ProjectRecord};
use crate::token_usage_range::DailyTokenBucket;
use crate::token_usage_range::{clean_claude_prompt_candidate, has_bytes, timezone_key};
use chrono::{DateTime, Local, NaiveDate, TimeZone, Utc};
use rayon::prelude::*;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const TELEMETRY_SCHEMA_VERSION: &str = "ulte-v1";
const TAIL_MSG_WINDOW: usize = 64;

// ============================================================================
// Global Atomic Dirty-Flag Coordinator & Epoch
// ============================================================================

static TELEMETRY_EPOCH: AtomicU64 = AtomicU64::new(1);
static WATCHER_ACTIVE: AtomicBool = AtomicBool::new(false);

// Per-source watched flags so custom / late-appearing dirs never freeze under a global flag
static WATCHED_CLAUDE: AtomicBool = AtomicBool::new(false);
static WATCHED_T3: AtomicBool = AtomicBool::new(false);
static WATCHED_CODEX: AtomicBool = AtomicBool::new(false);
static WATCHED_AGY: AtomicBool = AtomicBool::new(false);
static WATCHED_CC_SWITCH: AtomicBool = AtomicBool::new(false);

static DIRTY_GIT: AtomicBool = AtomicBool::new(true);
static DIRTY_CLAUDE: AtomicBool = AtomicBool::new(true);
static DIRTY_T3: AtomicBool = AtomicBool::new(true);
static DIRTY_CODEX: AtomicBool = AtomicBool::new(true);
static DIRTY_AGY: AtomicBool = AtomicBool::new(true);
static DIRTY_CC_SWITCH: AtomicBool = AtomicBool::new(true);

static SYNCED_GIT_ONCE: AtomicBool = AtomicBool::new(false);
static SYNCED_CLAUDE_ONCE: AtomicBool = AtomicBool::new(false);
static SYNCED_T3_ONCE: AtomicBool = AtomicBool::new(false);
static SYNCED_CODEX_ONCE: AtomicBool = AtomicBool::new(false);
static SYNCED_AGY_ONCE: AtomicBool = AtomicBool::new(false);
static SYNCED_ORCA_ONCE: AtomicBool = AtomicBool::new(false);
static SYNCED_CC_SWITCH_ONCE: AtomicBool = AtomicBool::new(false);

// Per-source internal locks (canonical acquisition order for full clear/rebuild:
// GIT -> CLAUDE -> T3 -> CODEX -> AGY -> ORCA -> CC_SWITCH) to prevent concurrent `+=` double-counting.
static LOCK_GIT: Mutex<()> = Mutex::new(());
static LOCK_CLAUDE: Mutex<()> = Mutex::new(());
static LOCK_T3: Mutex<()> = Mutex::new(());
static LOCK_CODEX: Mutex<()> = Mutex::new(());
static LOCK_AGY: Mutex<()> = Mutex::new(());
static LOCK_ORCA: Mutex<()> = Mutex::new(());
static LOCK_CC_SWITCH: Mutex<()> = Mutex::new(());

fn watched_git_roots() -> &'static Mutex<HashSet<PathBuf>> {
    static ROOTS: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    ROOTS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn watched_t3_dir() -> &'static Mutex<Option<PathBuf>> {
    static DIR: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
    DIR.get_or_init(|| Mutex::new(None))
}

fn last_claude_tz() -> &'static Mutex<String> {
    static TZ: OnceLock<Mutex<String>> = OnceLock::new();
    TZ.get_or_init(|| Mutex::new(String::new()))
}

fn last_cc_switch_tz() -> &'static Mutex<String> {
    static TZ: OnceLock<Mutex<String>> = OnceLock::new();
    TZ.get_or_init(|| Mutex::new(String::new()))
}

static FORCE_FULL_CLAUDE_WALK: AtomicBool = AtomicBool::new(false);
static FORCE_FULL_GIT_WALK: AtomicBool = AtomicBool::new(false);

fn dirty_claude_paths() -> &'static Mutex<Option<HashSet<PathBuf>>> {
    static PATHS: OnceLock<Mutex<Option<HashSet<PathBuf>>>> = OnceLock::new();
    PATHS.get_or_init(|| Mutex::new(None))
}

fn dirty_git_dirs() -> &'static Mutex<Option<HashSet<PathBuf>>> {
    static DIRS: OnceLock<Mutex<Option<HashSet<PathBuf>>>> = OnceLock::new();
    DIRS.get_or_init(|| Mutex::new(None))
}

pub fn current_telemetry_epoch() -> u64 {
    TELEMETRY_EPOCH.load(Ordering::Acquire)
}

static SHOWCASE_EPOCH: AtomicU64 = AtomicU64::new(1);

pub(crate) fn showcase_epoch() -> u64 {
    SHOWCASE_EPOCH.load(Ordering::Acquire)
}

pub fn bump_telemetry_epoch() -> u64 {
    SHOWCASE_EPOCH.fetch_add(1, Ordering::AcqRel);
    TELEMETRY_EPOCH.fetch_add(1, Ordering::AcqRel) + 1
}

pub fn is_watcher_active() -> bool {
    WATCHER_ACTIVE.load(Ordering::Acquire)
}

pub fn mark_all_sources_dirty() {
    DIRTY_GIT.store(true, Ordering::Release);
    DIRTY_CLAUDE.store(true, Ordering::Release);
    DIRTY_T3.store(true, Ordering::Release);
    DIRTY_CODEX.store(true, Ordering::Release);
    DIRTY_AGY.store(true, Ordering::Release);
    DIRTY_CC_SWITCH.store(true, Ordering::Release);
    FORCE_FULL_CLAUDE_WALK.store(true, Ordering::Release);
    FORCE_FULL_GIT_WALK.store(true, Ordering::Release);
    if let Ok(mut g) = dirty_claude_paths().lock() {
        *g = None; // force full dir scan next sync
    }
    if let Ok(mut g) = dirty_git_dirs().lock() {
        *g = None;
    }
}

// ============================================================================
// Public DTOs
// ============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TelemetrySourceReport {
    /// `"ok"` | `"missing"` | `"stale"` | `"failed"`
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stale_since_ts: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryStatus {
    pub epoch: u64,
    pub schema_version: String,
    pub watcher_active: bool,
    pub git_repos_indexed: u64,
    pub git_commits_indexed: u64,
    pub claude_files_indexed: u64,
    pub claude_daily_rows: u64,
    pub t3_threads_indexed: u64,
    pub codex_sessions_indexed: u64,
    pub agy_sessions_indexed: u64,
    #[serde(default)]
    pub orca_sessions_indexed: u64,
    pub cc_switch_hourly_rows: u64,
    pub estimated_bytes: u64,
    #[serde(default)]
    pub source_statuses: BTreeMap<String, TelemetrySourceReport>,
}

#[derive(Debug, Clone, Default)]
pub struct TelemetryFreshResult {
    pub epoch: u64,
    pub git_repos_synced: usize,
    pub claude_files_parsed: usize,
    pub t3_updated: bool,
    pub codex_updated: bool,
    pub agy_updated: bool,
    pub sync_ms: u64,
}

#[derive(Debug, Clone, Default)]
pub struct GitProjectPeriodStats {
    pub commit_subjects: Vec<String>,
    pub commit_count: u32,
    pub lines_added: u64,
    pub lines_deleted: u64,
    pub files_changed: u32,
    pub total_repo_commits: u32,
    pub first_commit_ts: Option<i64>,
    /// date (YYYY-MM-DD) -> (commits, added, deleted)
    pub daily: HashMap<String, (u32, u64, u64)>,
}

#[derive(Debug, Clone, Default)]
pub struct ClaudeSyncStats {
    pub source_exists: bool,
    pub discovered_files: u32,
    pub parsed_files: u32,
    pub cached_files: u32,
    pub failed_files: u32,
    pub changing_files: u32,
    pub malformed_usage_lines: u64,
}

#[derive(Debug, Clone)]
pub struct RawClaudeSessionRow {
    pub file_path: String,
    pub session_id: String,
    pub title: String,
    pub cwd: Option<String>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_creation_tokens: u64,
    pub cache_read_tokens: u64,
    pub messages: u64,
    pub last_active_ts: i64,
}

#[derive(Debug, Clone)]
pub struct TelemetryT3Thread {
    pub thread_id: String,
    pub project_id: String,
    pub project_title: String,
    pub workspace_root: String,
    pub title: String,
    pub provider: String,
    pub model: Option<String>,
    pub latest_run_status: String,
    pub is_running: bool,
    pub is_pinned: bool,
    pub is_archived: bool,
    pub is_settled: bool,
    pub is_subagent: bool,
    pub item_count: i64,
    pub idle_days: i64,
    pub updated_at: String,
    pub updated_ts: i64,
    pub active_provider_thread_id: Option<String>,
    pub context_used_tokens: Option<u64>,
    pub context_max_tokens: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct TelemetryT3AgyTurn {
    pub thread_id: String,
    pub workspace_root: String,
    pub completed_ts: i64,
    /// Non-cached input tokens (`raw_input - cached_input`), matching `DailyTokenBucket` semantics.
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_creation_tokens: u64,
    /// Cached input tokens (`cachedInputTokens`).
    pub cache_read_tokens: u64,
}

impl TelemetryT3AgyTurn {
    pub fn total_tokens(&self) -> u64 {
        self.input_tokens
            .saturating_add(self.output_tokens)
            .saturating_add(self.cache_creation_tokens)
            .saturating_add(self.cache_read_tokens)
    }

    pub fn billed_tokens(&self) -> u64 {
        self.input_tokens
            .saturating_add(self.output_tokens)
            .saturating_add(self.cache_creation_tokens)
    }
}

#[derive(Debug, Clone)]
pub struct TelemetryCcSwitchRow {
    pub hour_bucket: String,
    pub date: String,
    pub app_type: String,
    pub session_id: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_creation_tokens: u64,
    pub cache_read_tokens: u64,
    pub cost_usd: f64,
    pub req_count: u64,
}

// ============================================================================
// Schema Initialization & Cache Maintenance
// ============================================================================

pub fn init_telemetry_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS telemetry_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS telemetry_git_heads (
            project_id TEXT PRIMARY KEY,
            repo_path TEXT NOT NULL,
            head_sha TEXT NOT NULL,
            total_commits INTEGER NOT NULL DEFAULT 0,
            synced_at INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS telemetry_git_commits (
            project_id TEXT NOT NULL,
            sha TEXT NOT NULL,
            short_hash TEXT NOT NULL,
            commit_ts INTEGER NOT NULL,
            commit_date TEXT NOT NULL,
            subject TEXT NOT NULL,
            lines_added INTEGER NOT NULL DEFAULT 0,
            lines_deleted INTEGER NOT NULL DEFAULT 0,
            file_hashes_blob BLOB NOT NULL DEFAULT X'',
            PRIMARY KEY (project_id, sha)
        );
        CREATE INDEX IF NOT EXISTS idx_tgc_date_proj
            ON telemetry_git_commits(commit_date, project_id);
        CREATE INDEX IF NOT EXISTS idx_tgc_proj_ts
            ON telemetry_git_commits(project_id, commit_ts DESC);
        CREATE INDEX IF NOT EXISTS idx_tgc_ts
            ON telemetry_git_commits(commit_ts DESC);

        CREATE TABLE IF NOT EXISTS telemetry_claude_files (
            file_path TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            mtime_ns TEXT NOT NULL,
            file_size INTEGER NOT NULL,
            head_hash BLOB NOT NULL DEFAULT X'',
            byte_offset INTEGER NOT NULL DEFAULT 0,
            first_cwd TEXT,
            first_title TEXT,
            last_active_ts INTEGER NOT NULL DEFAULT 0,
            last_context_used INTEGER,
            last_context_max INTEGER,
            model TEXT,
            malformed_lines INTEGER NOT NULL DEFAULT 0,
            tail_msg_states_json TEXT NOT NULL DEFAULT '[]',
            timezone_key TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_tcf_session_id
            ON telemetry_claude_files(session_id);
        CREATE INDEX IF NOT EXISTS idx_tcf_last_active
            ON telemetry_claude_files(last_active_ts DESC);
        CREATE INDEX IF NOT EXISTS idx_tcf_stamps
            ON telemetry_claude_files(file_path, mtime_ns, file_size, timezone_key);
        CREATE INDEX IF NOT EXISTS idx_tcf_ctx
            ON telemetry_claude_files(last_context_used, session_id, last_context_max, last_active_ts);

        CREATE TABLE IF NOT EXISTS telemetry_claude_daily (
            file_path TEXT NOT NULL,
            date TEXT NOT NULL,
            cwd TEXT NOT NULL,
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
            cache_read_tokens INTEGER NOT NULL DEFAULT 0,
            messages INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (file_path, date, cwd)
        );
        CREATE INDEX IF NOT EXISTS idx_tcd_date
            ON telemetry_claude_daily(date);

        CREATE TABLE IF NOT EXISTS telemetry_t3_threads (
            thread_id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            project_title TEXT NOT NULL,
            workspace_root TEXT NOT NULL,
            title TEXT NOT NULL,
            provider TEXT NOT NULL,
            model TEXT,
            latest_run_status TEXT NOT NULL,
            is_running INTEGER NOT NULL DEFAULT 0,
            is_pinned INTEGER NOT NULL DEFAULT 0,
            is_archived INTEGER NOT NULL DEFAULT 0,
            is_settled INTEGER NOT NULL DEFAULT 0,
            is_subagent INTEGER NOT NULL DEFAULT 0,
            item_count INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL,
            updated_ts INTEGER NOT NULL DEFAULT 0,
            active_provider_thread_id TEXT,
            native_claude_uuid TEXT,
            context_used_tokens INTEGER,
            context_max_tokens INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_tt3_updated_ts
            ON telemetry_t3_threads(updated_ts DESC);

        CREATE TABLE IF NOT EXISTS telemetry_codex_sessions (
            session_id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            preview TEXT NOT NULL,
            cwd TEXT,
            model TEXT,
            git_branch TEXT,
            archived INTEGER NOT NULL DEFAULT 0,
            is_pinned INTEGER NOT NULL DEFAULT 0,
            tokens_used INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT,
            updated_ts INTEGER NOT NULL DEFAULT 0,
            rollout_path TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_tcx_updated_ts
            ON telemetry_codex_sessions(updated_ts DESC);

        CREATE TABLE IF NOT EXISTS telemetry_agy_sessions (
            session_id TEXT PRIMARY KEY,
            short_id TEXT NOT NULL,
            name TEXT NOT NULL,
            preview TEXT NOT NULL,
            cwd TEXT,
            workspaces_json TEXT NOT NULL DEFAULT '[]',
            state TEXT NOT NULL,
            step_count INTEGER NOT NULL DEFAULT 0,
            updated_ts INTEGER NOT NULL DEFAULT 0,
            source_app TEXT NOT NULL,
            is_pinned INTEGER NOT NULL DEFAULT 0,
            note TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_tagy_updated_ts
            ON telemetry_agy_sessions(updated_ts DESC);

        CREATE TABLE IF NOT EXISTS telemetry_orca_sessions (
            orca_session_id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            sub_agent TEXT NOT NULL,
            repo_id TEXT,
            repo_name TEXT,
            repo_path TEXT,
            worktree_id TEXT,
            worktree_path TEXT,
            worktree_name TEXT,
            workspace_kind TEXT NOT NULL DEFAULT 'git',
            bot_name TEXT,
            branch TEXT,
            is_main_worktree INTEGER NOT NULL DEFAULT 1,
            is_worktree_archived INTEGER NOT NULL DEFAULT 0,
            title TEXT NOT NULL,
            prompt TEXT NOT NULL DEFAULT '',
            last_assistant_message TEXT NOT NULL DEFAULT '',
            state TEXT NOT NULL,
            outcome TEXT,
            unread INTEGER NOT NULL DEFAULT 0,
            is_pinned INTEGER NOT NULL DEFAULT 0,
            updated_ts INTEGER NOT NULL DEFAULT 0,
            last_seen_ts INTEGER NOT NULL DEFAULT 0,
            cached_excerpt TEXT NOT NULL DEFAULT '',
            parent_worktree_id TEXT,
            pane_key TEXT,
            parent_pane_key TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_torca_updated_ts
            ON telemetry_orca_sessions(updated_ts DESC);
        CREATE INDEX IF NOT EXISTS idx_torca_repo_path
            ON telemetry_orca_sessions(repo_path);

        CREATE TABLE IF NOT EXISTS telemetry_cc_switch_hourly (
            hour_bucket TEXT NOT NULL,
            date TEXT NOT NULL,
            app_type TEXT NOT NULL,
            session_id TEXT NOT NULL,
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
            cache_read_tokens INTEGER NOT NULL DEFAULT 0,
            cost_usd REAL NOT NULL DEFAULT 0.0,
            req_count INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (hour_bucket, app_type, session_id)
        );
        CREATE INDEX IF NOT EXISTS idx_tcc_date
            ON telemetry_cc_switch_hourly(date);

        CREATE TABLE IF NOT EXISTS telemetry_t3_agy_turns (
            turn_id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            workspace_root TEXT NOT NULL DEFAULT '',
            completed_at TEXT NOT NULL DEFAULT '',
            completed_ts INTEGER NOT NULL DEFAULT 0,
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
            cache_read_tokens INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_t3_agy_turns_ts
            ON telemetry_t3_agy_turns(completed_ts);
        CREATE INDEX IF NOT EXISTS idx_t3_agy_turns_thread
            ON telemetry_t3_agy_turns(thread_id);
        "#,
    )
    .map_err(|e| format!("初始化遥测事实库表失败: {e}"))?;

    // Idempotent column migrations for existing data.db files.
    crate::db::migrate_column(conn, "ALTER TABLE telemetry_orca_sessions ADD COLUMN bot_name TEXT")?;
    crate::db::migrate_column(conn, "ALTER TABLE telemetry_orca_sessions ADD COLUMN parent_worktree_id TEXT")?;
    crate::db::migrate_column(conn, "ALTER TABLE telemetry_orca_sessions ADD COLUMN pane_key TEXT")?;
    crate::db::migrate_column(conn, "ALTER TABLE telemetry_orca_sessions ADD COLUMN parent_pane_key TEXT")?;

    // One-time cleanup of superseded legacy token cache tables (keep DDL for backward compat).
    let cleaned_legacy: Option<String> = conn
        .query_row(
            "SELECT value FROM telemetry_meta WHERE key = 'legacy_token_tables_purged'",
            [],
            |r| r.get(0),
        )
        .optional()
        .unwrap_or(None);
    if cleaned_legacy.as_deref() != Some(TELEMETRY_SCHEMA_VERSION) {
        let _ = conn.execute("DROP TABLE IF EXISTS jsonl_token_cache", []);
        let _ = conn.execute("DROP TABLE IF EXISTS jsonl_token_range_cache", []);
        let _ = conn.execute(
            "INSERT INTO telemetry_meta (key, value) VALUES ('legacy_token_tables_purged', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [TELEMETRY_SCHEMA_VERSION],
        );
    }

    Ok(())
}

fn get_meta(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row(
        "SELECT value FROM telemetry_meta WHERE key = ?1",
        [key],
        |r| r.get::<_, String>(0),
    )
    .optional()
    .ok()
    .flatten()
}

fn set_meta(conn: &Connection, key: &str, value: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO telemetry_meta (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn get_telemetry_status(db: &Database) -> Result<TelemetryStatus, String> {
    db.with_read_conn(|conn| {
        let count_of = |tbl: &str| -> u64 {
            conn.query_row(&format!("SELECT COUNT(*) FROM {tbl}"), [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap_or(0)
            .max(0) as u64
        };
        let git_repos_indexed = count_of("telemetry_git_heads");
        let git_commits_indexed = count_of("telemetry_git_commits");
        let claude_files_indexed = count_of("telemetry_claude_files");
        let claude_daily_rows = count_of("telemetry_claude_daily");
        let t3_threads_indexed = count_of("telemetry_t3_threads");
        let codex_sessions_indexed = count_of("telemetry_codex_sessions");
        let agy_sessions_indexed = count_of("telemetry_agy_sessions");
        let orca_sessions_indexed = count_of("telemetry_orca_sessions");
        let cc_switch_hourly_rows = count_of("telemetry_cc_switch_hourly");

        let git_bytes: i64 = conn
            .query_row(
                "SELECT COALESCE(SUM(LENGTH(subject) + LENGTH(file_hashes_blob) + 64), 0) FROM telemetry_git_commits",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        let claude_bytes: i64 = conn
            .query_row(
                "SELECT COALESCE(SUM(LENGTH(file_path) + LENGTH(COALESCE(first_title,'')) + LENGTH(tail_msg_states_json) + 96), 0) FROM telemetry_claude_files",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        let agy_turns_rows = count_of("telemetry_t3_agy_turns");
        let daily_bytes = (claude_daily_rows as i64) * 96 + (agy_turns_rows as i64) * 120;
        let sess_bytes = ((t3_threads_indexed + codex_sessions_indexed + agy_sessions_indexed + orca_sessions_indexed) as i64) * 220;
        let cc_bytes = (cc_switch_hourly_rows as i64) * 110;
        let estimated_bytes = (git_bytes + claude_bytes + daily_bytes + sess_bytes + cc_bytes).max(0) as u64;

        Ok(TelemetryStatus {
            epoch: current_telemetry_epoch(),
            schema_version: TELEMETRY_SCHEMA_VERSION.to_string(),
            watcher_active: is_watcher_active(),
            git_repos_indexed,
            git_commits_indexed,
            claude_files_indexed,
            claude_daily_rows,
            t3_threads_indexed,
            codex_sessions_indexed,
            agy_sessions_indexed,
            orca_sessions_indexed,
            cc_switch_hourly_rows,
            estimated_bytes,
            source_statuses: BTreeMap::new(),
        })
    })
}

fn clear_telemetry_tables_inner(conn: &mut Connection, include_orca: bool) -> Result<u64, String> {
    // Count primary entity rows so return value matches `TokenCacheStats.range_entry_count` 1:1.
    let mut counted_tables = vec![
        "telemetry_git_commits",
        "telemetry_claude_files",
        "telemetry_t3_threads",
        "telemetry_codex_sessions",
        "telemetry_agy_sessions",
        "telemetry_cc_switch_hourly",
    ];
    if include_orca {
        counted_tables.push("telemetry_orca_sessions");
    }
    let aux_tables = [
        "telemetry_git_heads",
        "telemetry_claude_daily",
        "telemetry_t3_agy_turns",
        "telemetry_meta",
    ];
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let mut total = 0u64;
    for tbl in counted_tables {
        let n = tx
            .execute(&format!("DELETE FROM {tbl}"), [])
            .map_err(|e| e.to_string())? as u64;
        total = total.saturating_add(n);
    }
    for tbl in aux_tables {
        tx.execute(&format!("DELETE FROM {tbl}"), [])
            .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;

    SYNCED_GIT_ONCE.store(false, Ordering::Release);
    SYNCED_CLAUDE_ONCE.store(false, Ordering::Release);
    SYNCED_T3_ONCE.store(false, Ordering::Release);
    SYNCED_CODEX_ONCE.store(false, Ordering::Release);
    SYNCED_AGY_ONCE.store(false, Ordering::Release);
    if include_orca {
        SYNCED_ORCA_ONCE.store(false, Ordering::Release);
    }
    SYNCED_CC_SWITCH_ONCE.store(false, Ordering::Release);
    mark_all_sources_dirty();
    bump_telemetry_epoch();
    Ok(total)
}

pub fn clear_telemetry_tables(conn: &mut Connection) -> Result<u64, String> {
    clear_telemetry_tables_inner(conn, true)
}

fn clear_telemetry_locked_inner(db: &Database, include_orca: bool) -> Result<u64, String> {
    let _g1 = LOCK_GIT.lock().map_err(|e| format!("Git 遥测锁失败: {e}"))?;
    let _g2 = LOCK_CLAUDE.lock().map_err(|e| format!("Claude 遥测锁失败: {e}"))?;
    let _g3 = LOCK_T3.lock().map_err(|e| format!("T3 遥测锁失败: {e}"))?;
    let _g4 = LOCK_CODEX.lock().map_err(|e| format!("Codex 遥测锁失败: {e}"))?;
    let _g5 = LOCK_AGY.lock().map_err(|e| format!("AGY 遥测锁失败: {e}"))?;
    let _g5b = LOCK_ORCA.lock().map_err(|e| format!("Orca 遥测锁失败: {e}"))?;
    let _g6 = LOCK_CC_SWITCH.lock().map_err(|e| format!("cc-switch 遥测锁失败: {e}"))?;
    crate::token_usage_series::clear_in_memory_series_caches();
    db.with_conn(|conn| clear_telemetry_tables_inner(conn, include_orca))
}

/// Serializes against all per-source sync locks (canonical order), clears all ULTE tables + legacy
/// caches, and clears in-memory hourly/job-state caches so no background sync can race with a reset.
pub fn clear_telemetry_locked(db: &Database) -> Result<u64, String> {
    clear_telemetry_locked_inner(db, true)
}

/// Atomically replaces `telemetry_orca_sessions` with a fresh online snapshot while preserving
/// `cached_excerpt` for surviving session IDs. Only called after live official `orca` CLI succeeds.
pub fn replace_orca_sessions_snapshot(
    db: &Database,
    rows: &[crate::orca::TelemetryOrcaSessionRow],
) -> Result<usize, String> {
    let _lock = LOCK_ORCA
        .lock()
        .map_err(|e| format!("Orca 遥测锁失败: {e}"))?;
    let prev_excerpts: HashMap<String, String> = read_orca_sessions_snapshot(db)
        .unwrap_or_default()
        .into_iter()
        .filter(|r| !r.cached_excerpt.is_empty())
        .map(|r| (r.orca_session_id, r.cached_excerpt))
        .collect();
    let count = db.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM telemetry_orca_sessions", [])
            .map_err(|e| e.to_string())?;
        let mut stmt = tx
            .prepare(
                "INSERT INTO telemetry_orca_sessions (
                    orca_session_id, kind, sub_agent, repo_id, repo_name, repo_path,
                    worktree_id, worktree_path, worktree_name, workspace_kind, bot_name, branch,
                    is_main_worktree, is_worktree_archived, title, prompt,
                    last_assistant_message, state, outcome, unread, is_pinned,
                    updated_ts, last_seen_ts, cached_excerpt,
                    parent_worktree_id, pane_key, parent_pane_key
                 ) VALUES (
                    ?1, ?2, ?3, ?4, ?5, ?6,
                    ?7, ?8, ?9, ?10, ?11, ?12,
                    ?13, ?14, ?15, ?16,
                    ?17, ?18, ?19, ?20, ?21,
                    ?22, ?23, ?24,
                    ?25, ?26, ?27
                 )",
            )
            .map_err(|e| e.to_string())?;
        for r in rows {
            let excerpt = if !r.cached_excerpt.is_empty() {
                r.cached_excerpt.as_str()
            } else {
                prev_excerpts
                    .get(&r.orca_session_id)
                    .map(String::as_str)
                    .unwrap_or("")
            };
            stmt.execute(params![
                r.orca_session_id,
                r.kind,
                r.sub_agent,
                r.repo_id,
                r.repo_name,
                r.repo_path,
                r.worktree_id,
                r.worktree_path,
                r.worktree_name,
                r.workspace_kind,
                r.bot_name,
                r.branch,
                if r.is_main_worktree { 1 } else { 0 },
                if r.is_worktree_archived { 1 } else { 0 },
                r.title,
                r.prompt,
                r.last_assistant_message,
                r.state,
                r.outcome,
                if r.unread { 1 } else { 0 },
                if r.is_pinned { 1 } else { 0 },
                r.updated_ts,
                r.last_seen_ts,
                excerpt,
                r.parent_worktree_id,
                r.pane_key,
                r.parent_pane_key,
            ])
            .map_err(|e| e.to_string())?;
        }
        drop(stmt);
        tx.commit().map_err(|e| e.to_string())?;
        Ok(rows.len())
    })?;
    SYNCED_ORCA_ONCE.store(true, Ordering::Release);
    bump_telemetry_epoch();
    Ok(count)
}

pub enum OrcaLiveRefreshOutcome {
    Online(Vec<crate::orca::TelemetryOrcaSessionRow>),
    Offline { cli_available: bool, reason: Option<String> },
}

fn refresh_orca_live_via_official_cli(
    db: &Database,
    projects: &[ProjectRecord],
) -> OrcaLiveRefreshOutcome {
    let ov = crate::orca::overview::get_orca_overview(db, None, projects, true);
    if !ov.online {
        return OrcaLiveRefreshOutcome::Offline {
            cli_available: ov.cli_available,
            reason: ov.error,
        };
    }
    let parent_wt_by_id: HashMap<&str, Option<String>> = ov
        .worktrees
        .iter()
        .map(|w| (w.worktree_id.as_str(), w.parent_worktree_id.clone()))
        .collect();
    let now_ts = Utc::now().timestamp();
    let rows = ov
        .sessions
        .iter()
        .map(|s| crate::orca::TelemetryOrcaSessionRow {
            orca_session_id: s.orca_session_id.clone(),
            kind: s.kind.clone(),
            sub_agent: s.sub_agent.clone(),
            repo_id: (!s.repo_id.is_empty()).then(|| s.repo_id.clone()),
            repo_name: (!s.repo_name.is_empty()).then(|| s.repo_name.clone()),
            repo_path: s.repo_path.clone(),
            worktree_id: (!s.worktree_id.is_empty()).then(|| s.worktree_id.clone()),
            worktree_path: (!s.worktree_path.is_empty()).then(|| s.worktree_path.clone()),
            worktree_name: (!s.worktree_name.is_empty()).then(|| s.worktree_name.clone()),
            workspace_kind: s.workspace_kind.clone(),
            bot_name: s.bot_name.clone(),
            branch: s.branch.clone(),
            is_main_worktree: s.is_main_worktree,
            is_worktree_archived: s.is_worktree_archived,
            title: s.title.clone(),
            prompt: s.prompt.clone(),
            last_assistant_message: s.last_assistant_message.clone(),
            state: s.state.clone(),
            outcome: s.outcome.clone(),
            unread: s.unread,
            is_pinned: s.is_pinned,
            updated_ts: s.updated_ts,
            last_seen_ts: now_ts,
            cached_excerpt: s.cached_excerpt.clone().unwrap_or_default(),
            parent_worktree_id: parent_wt_by_id
                .get(s.worktree_id.as_str())
                .cloned()
                .flatten(),
            pane_key: s.pane_key.clone(),
            parent_pane_key: s.parent_pane_key.clone(),
        })
        .collect();
    OrcaLiveRefreshOutcome::Online(rows)
}

pub fn rebuild_telemetry_with_orca_refresh<F>(
    db: &Database,
    t3_home_override: Option<&str>,
    orca_refresh: F,
) -> Result<TelemetryStatus, String>
where
    F: FnOnce(&Database, &[ProjectRecord]) -> OrcaLiveRefreshOutcome,
{
    // Preserve offline `telemetry_orca_sessions` snapshot until live official Orca CLI succeeds.
    let _ = clear_telemetry_locked_inner(db, false)?;
    let mut statuses = BTreeMap::new();

    let eff_t3_override: Option<String> = t3_home_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            db.get_settings()
                .ok()
                .map(|s| s.t3code_home_path.trim().to_string())
                .filter(|s| !s.is_empty())
        });

    let projects = db.list_projects()?;

    match sync_git_commits(db, &projects, true) {
        Ok(_) => {
            statuses.insert(
                "git".to_string(),
                TelemetrySourceReport {
                    status: "ok".to_string(),
                    detail: None,
                    stale_since_ts: None,
                },
            );
        }
        Err(e) => {
            statuses.insert(
                "git".to_string(),
                TelemetrySourceReport {
                    status: "failed".to_string(),
                    detail: Some(e),
                    stale_since_ts: None,
                },
            );
        }
    }

    if let Some(home) = crate::claude_config::home_dir() {
        let claude_dir = home.join(".claude").join("projects");
        match sync_claude_files_at(db, &claude_dir, true) {
            Ok(s) if !s.source_exists => {
                statuses.insert(
                    "claude".to_string(),
                    TelemetrySourceReport {
                        status: "missing".to_string(),
                        detail: Some("未发现 Claude 日志目录".to_string()),
                        stale_since_ts: None,
                    },
                );
            }
            Ok(s) if s.failed_files > 0 => {
                statuses.insert(
                    "claude".to_string(),
                    TelemetrySourceReport {
                        status: "failed".to_string(),
                        detail: Some(format!("{} 个 Claude 日志文件解析失败", s.failed_files)),
                        stale_since_ts: None,
                    },
                );
            }
            Ok(_) => {
                statuses.insert(
                    "claude".to_string(),
                    TelemetrySourceReport {
                        status: "ok".to_string(),
                        detail: None,
                        stale_since_ts: None,
                    },
                );
            }
            Err(e) => {
                statuses.insert(
                    "claude".to_string(),
                    TelemetrySourceReport {
                        status: "failed".to_string(),
                        detail: Some(e),
                        stale_since_ts: None,
                    },
                );
            }
        }
    } else {
        statuses.insert(
            "claude".to_string(),
            TelemetrySourceReport {
                status: "missing".to_string(),
                detail: Some("无法定位用户主目录".to_string()),
                stale_since_ts: None,
            },
        );
    }

    match sync_t3_threads_light(db, eff_t3_override.as_deref(), true) {
        Ok(updated) => {
            let t3_exists = crate::t3code::resolve_t3_home(eff_t3_override.as_deref())
                .join("userdata")
                .join("statev2.sqlite")
                .is_file();
            statuses.insert(
                "t3".to_string(),
                TelemetrySourceReport {
                    status: if updated || t3_exists { "ok" } else { "missing" }.to_string(),
                    detail: (!updated && !t3_exists).then(|| "未检测到 T3 Code 数据库".to_string()),
                    stale_since_ts: None,
                },
            );
        }
        Err(e) => {
            statuses.insert(
                "t3".to_string(),
                TelemetrySourceReport {
                    status: "failed".to_string(),
                    detail: Some(e),
                    stale_since_ts: None,
                },
            );
        }
    }

    match sync_codex_sessions(db, true) {
        Ok(updated) => {
            let codex_exists = codex::codex_home_dir().is_dir();
            statuses.insert(
                "codex".to_string(),
                TelemetrySourceReport {
                    status: if updated || codex_exists { "ok" } else { "missing" }.to_string(),
                    detail: (!updated && !codex_exists).then(|| "未检测到 Codex 目录".to_string()),
                    stale_since_ts: None,
                },
            );
        }
        Err(e) => {
            statuses.insert(
                "codex".to_string(),
                TelemetrySourceReport {
                    status: "failed".to_string(),
                    detail: Some(e),
                    stale_since_ts: None,
                },
            );
        }
    }

    match sync_agy_sessions(db, true) {
        Ok(updated) => {
            let agy_exists = crate::claude_config::home_dir()
                .map(|h| h.join(".gemini").join("antigravity"))
                .is_some_and(|p| p.is_dir());
            statuses.insert(
                "agy".to_string(),
                TelemetrySourceReport {
                    status: if updated || agy_exists { "ok" } else { "missing" }.to_string(),
                    detail: (!updated && !agy_exists).then(|| "未检测到 Antigravity 目录".to_string()),
                    stale_since_ts: None,
                },
            );
        }
        Err(e) => {
            statuses.insert(
                "agy".to_string(),
                TelemetrySourceReport {
                    status: "failed".to_string(),
                    detail: Some(e),
                    stale_since_ts: None,
                },
            );
        }
    }

    match orca_refresh(db, &projects) {
        OrcaLiveRefreshOutcome::Online(rows) => match replace_orca_sessions_snapshot(db, &rows) {
            Ok(_) => {
                statuses.insert(
                    "orca".to_string(),
                    TelemetrySourceReport {
                        status: "ok".to_string(),
                        detail: None,
                        stale_since_ts: None,
                    },
                );
            }
            Err(e) => {
                statuses.insert(
                    "orca".to_string(),
                    TelemetrySourceReport {
                        status: "failed".to_string(),
                        detail: Some(e),
                        stale_since_ts: None,
                    },
                );
            }
        },
        OrcaLiveRefreshOutcome::Offline {
            cli_available,
            reason,
        } => {
            let cached_rows = read_orca_sessions_snapshot(db).unwrap_or_default();
            let stale_since_ts = cached_rows
                .iter()
                .map(|r| r.last_seen_ts)
                .max()
                .filter(|&ts| ts > 0);
            if !cached_rows.is_empty() {
                statuses.insert(
                    "orca".to_string(),
                    TelemetrySourceReport {
                        status: "stale".to_string(),
                        detail: Some(
                            reason.unwrap_or_else(|| "Orca 离线，已保留最后成功快照".to_string()),
                        ),
                        stale_since_ts,
                    },
                );
            } else if !cli_available {
                statuses.insert(
                    "orca".to_string(),
                    TelemetrySourceReport {
                        status: "missing".to_string(),
                        detail: reason.or_else(|| Some("未检测到 orca CLI".to_string())),
                        stale_since_ts: None,
                    },
                );
            } else {
                statuses.insert(
                    "orca".to_string(),
                    TelemetrySourceReport {
                        status: "failed".to_string(),
                        detail: reason.or_else(|| Some("Orca 在线刷新失败且无离线快照".to_string())),
                        stale_since_ts: None,
                    },
                );
            }
        }
    }

    if let Some(home) = crate::claude_config::home_dir() {
        let cc_db = home.join(".cc-switch").join("cc-switch.db");
        if cc_db.is_file() {
            match sync_cc_switch_hourly(db, &cc_db, true) {
                Ok(_) => {
                    statuses.insert(
                        "cc_switch".to_string(),
                        TelemetrySourceReport {
                            status: "ok".to_string(),
                            detail: None,
                            stale_since_ts: None,
                        },
                    );
                }
                Err(e) => {
                    statuses.insert(
                        "cc_switch".to_string(),
                        TelemetrySourceReport {
                            status: "failed".to_string(),
                            detail: Some(e),
                            stale_since_ts: None,
                        },
                    );
                }
            }
        } else {
            statuses.insert(
                "cc_switch".to_string(),
                TelemetrySourceReport {
                    status: "missing".to_string(),
                    detail: Some("未检测到 cc-switch.db".to_string()),
                    stale_since_ts: None,
                },
            );
        }
    }

    let mut status = get_telemetry_status(db)?;
    status.source_statuses = statuses;
    Ok(status)
}

pub fn rebuild_telemetry(
    db: &Database,
    t3_home_override: Option<&str>,
) -> Result<TelemetryStatus, String> {
    rebuild_telemetry_with_orca_refresh(db, t3_home_override, refresh_orca_live_via_official_cli)
}

// ============================================================================
// Pillar 1: Immutable Git Commit Fact Store
// ============================================================================

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

pub(crate) fn resolve_git_dirs_fast(project_dir: &Path) -> Option<(PathBuf, PathBuf)> {
    let dot_git = project_dir.join(".git");
    let git_dir = if dot_git.is_dir() {
        dot_git
    } else if dot_git.is_file() {
        let raw = fs::read_to_string(&dot_git).ok()?;
        let rel = raw.trim().strip_prefix("gitdir:")?.trim();
        let p = Path::new(rel);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            project_dir.join(p)
        }
    } else {
        return None;
    };

    let commondir_file = git_dir.join("commondir");
    let common_dir = if commondir_file.is_file() {
        fs::read_to_string(&commondir_file)
            .ok()
            .map(|raw| {
                let rel = raw.trim();
                let p = Path::new(rel);
                if p.is_absolute() {
                    p.to_path_buf()
                } else {
                    git_dir.join(p)
                }
            })
            .unwrap_or_else(|| git_dir.clone())
    } else {
        git_dir.clone()
    };

    Some((git_dir, common_dir))
}

fn lookup_packed_ref(common_dir: &Path, ref_name: &str) -> Option<String> {
    let packed = common_dir.join("packed-refs");
    let raw = fs::read_to_string(&packed).ok()?;
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('^') {
            continue;
        }
        if let Some((sha, name)) = trimmed.split_once(' ') {
            if name.trim() == ref_name && sha.len() >= 40 {
                return Some(sha.trim().to_string());
            }
        }
    }
    None
}

/// Pure-FS zero-subprocess HEAD SHA resolver (~0.05ms per repo).
/// Returns `Some("UNBORN")` for empty initialized repos with no commits yet,
/// `Some("<40-hex-sha>")` for repos with commits, or `None` if not a valid git repo.
pub fn resolve_git_head_sha_fast(project_dir: &Path) -> Option<String> {
    let (git_dir, common_dir) = resolve_git_dirs_fast(project_dir)?;
    let head_raw = fs::read_to_string(git_dir.join("HEAD")).ok()?;
    let trimmed = head_raw.trim();
    if let Some(ref_name) = trimmed.strip_prefix("ref:") {
        let ref_rel = ref_name.trim();
        // Check git_dir first, then common_dir (for linked worktrees)
        for base in [&git_dir, &common_dir] {
            let mut ref_path = base.clone();
            for seg in ref_rel.split('/') {
                ref_path.push(seg);
            }
            if ref_path.is_file() {
                if let Ok(sha) = fs::read_to_string(&ref_path) {
                    let s = sha.trim();
                    if s.len() >= 40 {
                        return Some(s.to_string());
                    }
                }
            }
        }
        if let Some(sha) = lookup_packed_ref(&common_dir, ref_rel) {
            return Some(sha);
        }
        return Some("UNBORN".to_string());
    }
    if trimmed.len() >= 40 && trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
        return Some(trimmed.to_string());
    }
    None
}

fn run_git_capture(cwd: &str, args: &[&str]) -> Option<(bool, String)> {
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(cwd);
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output().ok()?;
    Some((
        out.status.success(),
        String::from_utf8_lossy(&out.stdout).to_string(),
    ))
}

#[derive(Debug, Clone)]
struct ParsedCommitRow {
    sha: String,
    short_hash: String,
    commit_ts: i64,
    commit_date: String,
    subject: String,
    lines_added: u64,
    lines_deleted: u64,
    file_hashes_blob: Vec<u8>,
}

fn parse_git_numstat_commits(raw: &str) -> Vec<ParsedCommitRow> {
    let mut commits: Vec<ParsedCommitRow> = Vec::new();
    let mut cur_hashes: HashSet<u64> = HashSet::new();
    let mut expect_header = false;

    let flush_hashes = |commits: &mut Vec<ParsedCommitRow>, cur_hashes: &mut HashSet<u64>| {
        if let Some(last) = commits.last_mut() {
            if !cur_hashes.is_empty() {
                let mut blob = Vec::with_capacity(cur_hashes.len() * 8);
                for h in cur_hashes.drain() {
                    blob.extend_from_slice(&h.to_le_bytes());
                }
                last.file_hashes_blob = blob;
            }
        }
    };

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed == "__COMMIT__" {
            flush_hashes(&mut commits, &mut cur_hashes);
            expect_header = true;
            continue;
        }
        if expect_header {
            expect_header = false;
            if trimmed.is_empty() {
                continue;
            }
            let parts: Vec<&str> = line.splitn(5, '\t').collect();
            if parts.len() >= 5 {
                let sha = parts[0].trim().to_string();
                let short_hash = parts[1].trim().to_string();
                let commit_ts = parts[2].trim().parse::<i64>().unwrap_or(0);
                let commit_date = parts[3].trim().to_string();
                let subject = parts[4].trim().to_string();
                if !sha.is_empty() {
                    commits.push(ParsedCommitRow {
                        sha,
                        short_hash,
                        commit_ts,
                        commit_date,
                        subject,
                        lines_added: 0,
                        lines_deleted: 0,
                        file_hashes_blob: Vec::new(),
                    });
                }
            }
            continue;
        }
        if trimmed.is_empty() {
            continue;
        }
        let cols: Vec<&str> = line.splitn(3, '\t').collect();
        if cols.len() == 3 {
            let file_path = cols[2].trim();
            if file_path.is_empty() || is_lock_or_generated_path(file_path) {
                continue;
            }
            cur_hashes.insert(fnv1a_64(file_path.as_bytes()));
            let added = cols[0].trim().parse::<u64>().unwrap_or(0);
            let deleted = cols[1].trim().parse::<u64>().unwrap_or(0);
            if let Some(last) = commits.last_mut() {
                last.lines_added = last.lines_added.saturating_add(added);
                last.lines_deleted = last.lines_deleted.saturating_add(deleted);
            }
        }
    }
    flush_hashes(&mut commits, &mut cur_hashes);
    commits
}

enum GitSyncPlan {
    Incremental {
        project_id: String,
        repo_path: String,
        old_sha: String,
        new_sha: String,
    },
    Full {
        project_id: String,
        repo_path: String,
        new_sha: String,
    },
    Unborn {
        project_id: String,
        repo_path: String,
    },
}

enum GitSyncOutcome {
    Append {
        project_id: String,
        repo_path: String,
        head_sha: String,
        commits: Vec<ParsedCommitRow>,
    },
    Replace {
        project_id: String,
        repo_path: String,
        head_sha: String,
        commits: Vec<ParsedCommitRow>,
    },
}

pub fn sync_git_commits(
    db: &Database,
    projects: &[ProjectRecord],
    force_full: bool,
) -> Result<usize, String> {
    let _lock = LOCK_GIT.lock().map_err(|e| format!("Git 遥测锁失败: {e}"))?;

    let cached_heads: HashMap<String, (String, String)> = db.with_read_conn(|conn| {
        let mut stmt = conn
            .prepare("SELECT project_id, repo_path, head_sha FROM telemetry_git_heads")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
            })
            .map_err(|e| e.to_string())?;
        let mut map = HashMap::new();
        for r in rows.flatten() {
            map.insert(r.0, (r.1, r.2));
        }
        Ok(map)
    })?;

    // Prune orphaned git telemetry rows whose projects were removed/ignored
    let active_ids: HashSet<&str> = projects.iter().map(|p| p.id.as_str()).collect();
    let orphan_ids: Vec<String> = cached_heads
        .keys()
        .filter(|id| !active_ids.contains(id.as_str()))
        .cloned()
        .collect();
    if !orphan_ids.is_empty() {
        let _ = db.with_conn(|conn| {
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            for oid in &orphan_ids {
                let _ = tx.execute("DELETE FROM telemetry_git_commits WHERE project_id = ?1", [oid]);
                let _ = tx.execute("DELETE FROM telemetry_git_heads WHERE project_id = ?1", [oid]);
            }
            tx.commit().map_err(|e| e.to_string())?;
            Ok(())
        });
        bump_telemetry_epoch();
    }

    let watched_roots_snapshot: HashSet<PathBuf> = watched_git_roots()
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();

    // Swap dirty flag & take dirty dir set BEFORE scanning so concurrent commits aren't lost!
    let was_dirty = DIRTY_GIT.swap(false, Ordering::AcqRel);
    let force_full_git = FORCE_FULL_GIT_WALK.swap(false, Ordering::AcqRel);
    let dirty_filter: Option<HashSet<PathBuf>> = if !force_full
        && !force_full_git
        && is_watcher_active()
        && SYNCED_GIT_ONCE.load(Ordering::Acquire)
    {
        dirty_git_dirs().lock().ok().and_then(|mut g| g.take())
    } else {
        if let Ok(mut g) = dirty_git_dirs().lock() {
            *g = None;
        }
        None
    };

    // Zero-syscall fast skip ONLY when every non-missing project is watched, indexed at the same path,
    // and no git dirty event or full-walk request fired. Newly added / relocated / late `git init` projects are always checked!
    if !force_full
        && !force_full_git
        && is_watcher_active()
        && SYNCED_GIT_ONCE.load(Ordering::Acquire)
        && !was_dirty
        && dirty_filter.is_none()
    {
        let all_watched_and_indexed = projects.iter().all(|p| {
            if p.is_missing {
                return true;
            }
            match cached_heads.get(&p.id) {
                Some((cached_path, _)) => {
                    cached_path == &p.path && watched_roots_snapshot.contains(Path::new(&p.path))
                }
                None => false,
            }
        });
        if all_watched_and_indexed {
            return Ok(0);
        }
    }

    let mut plans: Vec<GitSyncPlan> = Vec::new();
    for p in projects {
        if p.is_missing {
            continue;
        }
        let dir = Path::new(&p.path);
        let is_watched = watched_roots_snapshot.contains(dir);
        let cached_same_path = cached_heads
            .get(&p.id)
            .is_some_and(|(cached_path, _)| cached_path == &p.path);
        if let Some(ref dirty_set) = dirty_filter {
            if cached_same_path && is_watched && !dirty_set.contains(dir) {
                continue;
            }
        } else if !force_full
            && is_watcher_active()
            && SYNCED_GIT_ONCE.load(Ordering::Acquire)
            && !was_dirty
            && cached_same_path
            && is_watched
        {
            continue;
        }
        let Some(head_sha) = resolve_git_head_sha_fast(dir) else {
            continue;
        };
        if let Some((cached_path, cached_sha)) = cached_heads.get(&p.id) {
            if !force_full && cached_path == &p.path && cached_sha == &head_sha {
                continue;
            }
            if head_sha == "UNBORN" {
                plans.push(GitSyncPlan::Unborn {
                    project_id: p.id.clone(),
                    repo_path: p.path.clone(),
                });
            } else if !force_full && cached_path == &p.path && cached_sha != "UNBORN" && !cached_sha.is_empty() {
                plans.push(GitSyncPlan::Incremental {
                    project_id: p.id.clone(),
                    repo_path: p.path.clone(),
                    old_sha: cached_sha.clone(),
                    new_sha: head_sha,
                });
            } else {
                plans.push(GitSyncPlan::Full {
                    project_id: p.id.clone(),
                    repo_path: p.path.clone(),
                    new_sha: head_sha,
                });
            }
        } else if head_sha == "UNBORN" {
            plans.push(GitSyncPlan::Unborn {
                project_id: p.id.clone(),
                repo_path: p.path.clone(),
            });
        } else {
            plans.push(GitSyncPlan::Full {
                project_id: p.id.clone(),
                repo_path: p.path.clone(),
                new_sha: head_sha,
            });
        }
    }

    SYNCED_GIT_ONCE.store(true, Ordering::Release);

    if plans.is_empty() {
        return Ok(0);
    }

    const LOG_FMT: &str = "--format=__COMMIT__%n%H%x09%h%x09%ct%x09%ad%x09%s";

    let outcomes: Vec<GitSyncOutcome> = plans
        .into_par_iter()
        .filter_map(|plan| match plan {
            GitSyncPlan::Unborn {
                project_id,
                repo_path,
            } => Some(GitSyncOutcome::Replace {
                project_id,
                repo_path,
                head_sha: "UNBORN".to_string(),
                commits: Vec::new(),
            }),
            GitSyncPlan::Incremental {
                project_id,
                repo_path,
                old_sha,
                new_sha,
            } => {
                // Verify fast-forward ancestry so rebase / amend / branch switch triggers clean replace
                let is_ancestor = run_git_capture(
                    &repo_path,
                    &["merge-base", "--is-ancestor", &old_sha, &new_sha],
                )
                .map(|(ok, _)| ok)
                .unwrap_or(false);
                if is_ancestor {
                    let range = format!("{old_sha}..{new_sha}");
                    if let Some((true, out)) = run_git_capture(
                        &repo_path,
                        &["log", &range, "--no-merges", "--numstat", "--date=short", LOG_FMT],
                    ) {
                        return Some(GitSyncOutcome::Append {
                            project_id,
                            repo_path,
                            head_sha: new_sha,
                            commits: parse_git_numstat_commits(&out),
                        });
                    }
                }
                // Fallback: history rewritten or branch switched — full single-repo refresh
                let (ok, out) = run_git_capture(
                    &repo_path,
                    &["log", "--no-merges", "--numstat", "--date=short", LOG_FMT],
                )?;
                if !ok {
                    return None;
                }
                Some(GitSyncOutcome::Replace {
                    project_id,
                    repo_path,
                    head_sha: new_sha,
                    commits: parse_git_numstat_commits(&out),
                })
            }
            GitSyncPlan::Full {
                project_id,
                repo_path,
                new_sha,
            } => {
                let (ok, out) = run_git_capture(
                    &repo_path,
                    &["log", "--no-merges", "--numstat", "--date=short", LOG_FMT],
                )?;
                if !ok {
                    return None;
                }
                Some(GitSyncOutcome::Replace {
                    project_id,
                    repo_path,
                    head_sha: new_sha,
                    commits: parse_git_numstat_commits(&out),
                })
            }
        })
        .collect();

    if outcomes.is_empty() {
        return Ok(0);
    }

    let now_ts = Utc::now().timestamp();
    let synced_count = outcomes.len();

    db.with_conn(|conn| {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        {
            let mut del_stmt = tx
                .prepare("DELETE FROM telemetry_git_commits WHERE project_id = ?1")
                .map_err(|e| e.to_string())?;
            let mut ins_stmt = tx
                .prepare(
                    "INSERT INTO telemetry_git_commits (
                        project_id, sha, short_hash, commit_ts, commit_date, subject,
                        lines_added, lines_deleted, file_hashes_blob
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                     ON CONFLICT(project_id, sha) DO UPDATE SET
                        short_hash = excluded.short_hash,
                        commit_ts = excluded.commit_ts,
                        commit_date = excluded.commit_date,
                        subject = excluded.subject,
                        lines_added = excluded.lines_added,
                        lines_deleted = excluded.lines_deleted,
                        file_hashes_blob = excluded.file_hashes_blob",
                )
                .map_err(|e| e.to_string())?;
            let mut head_stmt = tx
                .prepare(
                    "INSERT INTO telemetry_git_heads (project_id, repo_path, head_sha, total_commits, synced_at)
                     VALUES (?1, ?2, ?3, (SELECT COUNT(*) FROM telemetry_git_commits WHERE project_id = ?1), ?4)
                     ON CONFLICT(project_id) DO UPDATE SET
                        repo_path = excluded.repo_path,
                        head_sha = excluded.head_sha,
                        total_commits = (SELECT COUNT(*) FROM telemetry_git_commits WHERE project_id = excluded.project_id),
                        synced_at = excluded.synced_at",
                )
                .map_err(|e| e.to_string())?;

            for outcome in outcomes {
                match outcome {
                    GitSyncOutcome::Replace {
                        project_id,
                        repo_path,
                        head_sha,
                        commits,
                    } => {
                        del_stmt.execute([&project_id]).map_err(|e| e.to_string())?;
                        for c in commits {
                            ins_stmt
                                .execute(params![
                                    &project_id,
                                    &c.sha,
                                    &c.short_hash,
                                    c.commit_ts,
                                    &c.commit_date,
                                    &c.subject,
                                    c.lines_added as i64,
                                    c.lines_deleted as i64,
                                    &c.file_hashes_blob,
                                ])
                                .map_err(|e| e.to_string())?;
                        }
                        head_stmt
                            .execute(params![&project_id, &repo_path, &head_sha, now_ts])
                            .map_err(|e| e.to_string())?;
                    }
                    GitSyncOutcome::Append {
                        project_id,
                        repo_path,
                        head_sha,
                        commits,
                    } => {
                        for c in commits {
                            ins_stmt
                                .execute(params![
                                    &project_id,
                                    &c.sha,
                                    &c.short_hash,
                                    c.commit_ts,
                                    &c.commit_date,
                                    &c.subject,
                                    c.lines_added as i64,
                                    c.lines_deleted as i64,
                                    &c.file_hashes_blob,
                                ])
                                .map_err(|e| e.to_string())?;
                        }
                        head_stmt
                            .execute(params![&project_id, &repo_path, &head_sha, now_ts])
                            .map_err(|e| e.to_string())?;
                    }
                }
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    })?;

    bump_telemetry_epoch();
    Ok(synced_count)
}

pub fn query_git_period_stats(
    db: &Database,
    min_sec: i64,
    max_sec_excl: i64,
    is_all_time: bool,
) -> Result<HashMap<String, GitProjectPeriodStats>, String> {
    db.with_read_conn(|conn| {
        // Load per-project total commits + earliest commit timestamp from indexed table
        let mut meta_map: HashMap<String, (u32, Option<i64>)> = HashMap::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT h.project_id, h.total_commits, MIN(c.commit_ts)
                     FROM telemetry_git_heads h
                     LEFT JOIN telemetry_git_commits c ON c.project_id = h.project_id
                     GROUP BY h.project_id",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1).unwrap_or(0).max(0) as u32,
                        r.get::<_, Option<i64>>(2).unwrap_or(None),
                    ))
                })
                .map_err(|e| e.to_string())?;
            for r in rows.flatten() {
                meta_map.insert(r.0, (r.1, r.2));
            }
        }

        let _ = is_all_time;
        let sql = "SELECT project_id, short_hash, commit_ts, commit_date, subject, lines_added, lines_deleted, file_hashes_blob
             FROM telemetry_git_commits
             WHERE commit_ts >= ?1 AND commit_ts < ?2
             ORDER BY commit_ts DESC, rowid ASC";

        let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query(params![min_sec, max_sec_excl])
            .map_err(|e| e.to_string())?;

        let mut out: HashMap<String, GitProjectPeriodStats> = HashMap::new();
        let mut file_sets: HashMap<String, HashSet<u64>> = HashMap::new();

        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let pid: String = row.get(0).map_err(|e| e.to_string())?;
            let short_hash: String = row.get(1).unwrap_or_default();
            let commit_ts: i64 = row.get(2).unwrap_or(0);
            let stored_date: String = row.get(3).unwrap_or_default();
            let commit_date = Local
                .timestamp_opt(commit_ts, 0)
                .single()
                .map(|dt| dt.format("%Y-%m-%d").to_string())
                .unwrap_or(stored_date);
            let subject: String = row.get(4).unwrap_or_default();
            let added = row.get::<_, i64>(5).unwrap_or(0).max(0) as u64;
            let deleted = row.get::<_, i64>(6).unwrap_or(0).max(0) as u64;
            let blob: Vec<u8> = row.get(7).unwrap_or_default();

            let entry = out.entry(pid.clone()).or_insert_with(|| {
                let (tot, first_ts) = meta_map.get(&pid).copied().unwrap_or((0, None));
                GitProjectPeriodStats {
                    total_repo_commits: tot,
                    first_commit_ts: first_ts,
                    ..Default::default()
                }
            });
            entry.commit_count += 1;
            if entry.commit_subjects.len() < 20 {
                entry.commit_subjects.push(format!("{short_hash} {subject}"));
            }
            entry.lines_added = entry.lines_added.saturating_add(added);
            entry.lines_deleted = entry.lines_deleted.saturating_add(deleted);
            if commit_date.len() == 10 {
                let de = entry.daily.entry(commit_date).or_insert((0, 0, 0));
                de.0 += 1;
                de.1 = de.1.saturating_add(added);
                de.2 = de.2.saturating_add(deleted);
            }
            if blob.len() >= 8 {
                let fset = file_sets.entry(pid).or_default();
                for chunk in blob.as_chunks::<8>().0 {
                    fset.insert(u64::from_le_bytes(*chunk));
                }
            }
        }

        for (pid, fset) in file_sets {
            if let Some(entry) = out.get_mut(&pid) {
                entry.files_changed = fset.len() as u32;
            }
        }

        Ok(out)
    })
}

/// Ultra-lean per-project commit count query for `rankings` (skips subjects & file-hash FNV dedup).
pub fn query_git_commit_counts_by_project(
    db: &Database,
    min_sec: i64,
    max_sec_excl: i64,
) -> Result<HashMap<String, u32>, String> {
    db.with_read_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT project_id, COUNT(*)
                 FROM telemetry_git_commits
                 WHERE commit_ts >= ?1 AND commit_ts < ?2
                 GROUP BY project_id",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![min_sec, max_sec_excl], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1).unwrap_or(0).max(0) as u32,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut map = HashMap::new();
        for r in rows.flatten() {
            map.insert(r.0, r.1);
        }
        Ok(map)
    })
}

// ============================================================================
// Pillar 2: Unified Single-Pass Persistent Incremental Claude JSONL Indexer
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedTailMsg {
    id: String,
    date: String,
    cwd: Option<String>,
    usage: DailyTokenBucket,
}

#[derive(Debug, Clone)]
struct CachedClaudeFileRow {
    file_path: String,
    mtime_ns: String,
    file_size: i64,
    head_hash: Vec<u8>,
    byte_offset: u64,
    first_cwd: Option<String>,
    first_title: Option<String>,
    last_context_used: Option<u64>,
    last_context_max: Option<u64>,
    model: Option<String>,
    malformed_lines: u64,
    tail_msg_states_json: String,
    timezone_key: String,
}

#[derive(Debug, Deserialize)]
struct RawClaudeLine {
    #[serde(rename = "type")]
    line_type: Option<String>,
    timestamp: Option<String>,
    cwd: Option<String>,
    content: Option<Value>,
    message: Option<RawClaudeMessage>,
}

#[derive(Debug, Deserialize)]
struct RawClaudeMessage {
    id: Option<String>,
    role: Option<String>,
    model: Option<String>,
    content: Option<Value>,
    usage: Option<RawClaudeUsage>,
}

#[derive(Debug, Deserialize)]
struct RawClaudeUsage {
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
    cache_read_input_tokens: Option<u64>,
}

#[derive(Clone, Hash, PartialEq, Eq)]
enum ClaudeMsgKey {
    Id(String),
    Anonymous(u64),
}

#[derive(Clone)]
struct ClaudeMsgUsage {
    date: String,
    cwd: Option<String>,
    usage: DailyTokenBucket,
}

fn local_date_from_ts(timestamp: &str) -> Option<String> {
    if let Ok(date) = DateTime::parse_from_rfc3339(timestamp) {
        return Some(date.with_timezone(&Local).format("%Y-%m-%d").to_string());
    }
    let date = timestamp.get(..10)?;
    NaiveDate::parse_from_str(date, "%Y-%m-%d").ok()?;
    Some(date.to_string())
}

fn context_max_from_model(model: &str) -> u64 {
    let lower = model.to_ascii_lowercase();
    if lower.contains("1m")
        || lower.contains("4-5")
        || lower.contains("4-6")
        || lower.contains("4.5")
        || lower.contains("4.6")
        || lower.contains("opus-4")
        || lower.contains("sonnet-4")
        || lower.contains("opus-5")
        || lower.contains("sonnet-5")
    {
        1_000_000
    } else {
        200_000
    }
}

/// Computes a V2 file fingerprint covering BOTH the first 64 bytes AND an FNV-1a 64-bit hash
/// of up to 1,024 bytes immediately preceding `boundary_offset`. Detects in-place rewrites
/// (including mid-line token edits), truncation-and-regrowth, and header mutations without
/// requiring a DB schema migration.
fn compute_file_fingerprint(file: &mut File, boundary_offset: u64) -> Result<Vec<u8>, String> {
    let mut head = [0u8; 64];
    file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    let head_n = file.read(&mut head).map_err(|e| e.to_string())?;

    let tail_start = boundary_offset.saturating_sub(1024);
    let tail_want = (boundary_offset - tail_start) as usize;
    let mut tail = vec![0u8; tail_want];
    let mut tail_read = 0usize;
    if tail_want > 0 {
        file.seek(SeekFrom::Start(tail_start))
            .map_err(|e| e.to_string())?;
        while tail_read < tail_want {
            let n = file
                .read(&mut tail[tail_read..])
                .map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            tail_read += n;
        }
        if tail_read != tail_want {
            return Err("无法校验文件边界指纹".to_string());
        }
    }

    let tail_hash = fnv1a_64(&tail[..tail_read]);
    let mut out = Vec::with_capacity(3 + 1 + head_n + 2 + 8);
    out.extend_from_slice(b"V2:");
    out.push(head_n as u8);
    out.extend_from_slice(&head[..head_n]);
    out.extend_from_slice(&(tail_read as u16).to_le_bytes());
    out.extend_from_slice(&tail_hash.to_le_bytes());
    Ok(out)
}

fn extract_user_text_from_parsed(parsed: &RawClaudeLine) -> Option<String> {
    let is_user = parsed.line_type.as_deref() == Some("user")
        || parsed
            .message
            .as_ref()
            .and_then(|m| m.role.as_deref())
            == Some("user");
    if !is_user {
        return None;
    }
    let content = parsed
        .message
        .as_ref()
        .and_then(|m| m.content.as_ref())
        .or(parsed.content.as_ref())?;
    match content {
        Value::String(s) => Some(s.clone()),
        Value::Array(arr) => arr.iter().find_map(|item| {
            if item.get("type").and_then(|v| v.as_str()) == Some("text") {
                item.get("text")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string)
            } else {
                None
            }
        }),
        _ => None,
    }
}

// Both mutation paths compare the same persisted identity, including the resume boundary.
type ClaudeCheckpoint = (String, i64, Vec<u8>, u64, String);

impl CachedClaudeFileRow {
    fn checkpoint(&self) -> ClaudeCheckpoint {
        (self.mtime_ns.clone(), self.file_size, self.head_hash.clone(), self.byte_offset, self.timezone_key.clone())
    }
}

struct ClaudeFileParseOutcome {
    file_path: String,
    session_id: String,
    mtime_ns: String,
    file_size: i64,
    last_active_ts: i64,
    head_hash: Vec<u8>,
    byte_offset: u64,
    first_cwd: Option<String>,
    first_title: Option<String>,
    last_context_used: Option<u64>,
    last_context_max: Option<u64>,
    model: Option<String>,
    malformed_lines: u64,
    tail_msg_states_json: String,
    is_incremental: bool,
    daily_buckets: HashMap<(String, String), DailyTokenBucket>,
    changed_during_read: bool,
    /// Checkpoint observed prior to parsing for cross-process CAS verification inside BEGIN IMMEDIATE.
    expected_prev: Option<ClaudeCheckpoint>,
}

fn parse_claude_file_unified(
    input: DiscoveredJsonl,
    prev: Option<&CachedClaudeFileRow>,
    zone: &str,
    force_full: bool,
) -> Result<ClaudeFileParseOutcome, String> {
    let DiscoveredJsonl { ref path, key, mtime_ns, file_size, mtime_secs } = input;
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let actual_len = file.metadata().map_err(|e| e.to_string())?.len();
    let expected_prev = prev.map(CachedClaudeFileRow::checkpoint);

    let session_id = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("unknown")
        .to_string();

    // Incremental resume requires:
    // 1. Not a forced full reparse.
    // 2. Strictly larger file length than the previous file (including a partial tail) so in-place
    //    rewrites with changed mtime ALWAYS fall back to a full reparse.
    // 3. Matching V2 boundary fingerprint covering both file head and bytes immediately before `p.byte_offset`.
    let can_resume = !force_full
        && prev.is_some_and(|p| {
            p.timezone_key == zone
                && p.head_hash.starts_with(b"V2:")
                && p.byte_offset > 0
                && p.tail_msg_states_json != "PRUNED"
                && actual_len > p.byte_offset
                && actual_len > p.file_size.max(0) as u64
                && compute_file_fingerprint(&mut file, p.byte_offset)
                    .is_ok_and(|fp| fp == p.head_hash)
        });

    if can_resume {
        let p = prev.unwrap();
        let mut first_cwd = p.first_cwd.clone();
        let mut first_title = p.first_title.clone();
        let mut seen_skill: Option<String> = None;
        let mut fallback_title: Option<String> = None;
        let mut last_context_used = p.last_context_used;
        let mut last_context_max = p.last_context_max;
        let mut model = p.model.clone();
        let mut malformed = p.malformed_lines;

        let mut tail_vec: Vec<PersistedTailMsg> =
            serde_json::from_str(&p.tail_msg_states_json).unwrap_or_default();
        let mut tail_idx: HashMap<String, usize> = HashMap::with_capacity(tail_vec.len());
        for (i, item) in tail_vec.iter().enumerate() {
            tail_idx.insert(item.id.clone(), i);
        }

        let mut daily_deltas: HashMap<(String, String), DailyTokenBucket> = HashMap::new();
        let mut cursor = p.byte_offset;

        file.seek(SeekFrom::Start(p.byte_offset))
            .map_err(|e| e.to_string())?;
        let mut reader = BufReader::with_capacity(64 * 1024, file);
        let mut line = Vec::new();
        let mut anon_seq = 0u64;

        loop {
            line.clear();
            let n = reader.read_until(b'\n', &mut line).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            let ends_with_newline = line.last() == Some(&b'\n');
            if ends_with_newline {
                cursor = cursor.saturating_add(n as u64);
            }
                let has_usage = has_bytes(&line, b"\"usage\"");
                let need_title = first_title.is_none() && has_bytes(&line, b"\"user\"");
                let need_cwd = first_cwd.is_none() && has_bytes(&line, b"\"cwd\"");
                if !has_usage && !need_title && !need_cwd {
                    continue;
                }
                let parsed: RawClaudeLine = match serde_json::from_slice(&line) {
                    Ok(v) => v,
                    Err(_) => {
                        if has_usage && ends_with_newline {
                            malformed = malformed.saturating_add(1);
                        }
                        continue;
                    }
                };
                let cwd = parsed
                    .cwd
                    .as_deref()
                    .map(str::trim)
                    .filter(|c| !c.is_empty())
                    .map(ToString::to_string);
                if first_cwd.is_none() && cwd.is_some() {
                    first_cwd = cwd.clone();
                }
                if need_title {
                    if let Some(text) = extract_user_text_from_parsed(&parsed) {
                        let (candidate, skill, is_fallback) = clean_claude_prompt_candidate(&text);
                        if let Some(sk) = skill {
                            if seen_skill.is_none() {
                                seen_skill = Some(sk);
                            }
                        }
                        if let Some(t) = candidate {
                            if is_fallback {
                                if fallback_title.is_none() {
                                    fallback_title = Some(t);
                                }
                            } else {
                                let final_t = if let Some(ref sk) = seen_skill {
                                    if !t.contains(sk.as_str()) {
                                        format!("[{sk}] {t}").chars().take(72).collect()
                                    } else {
                                        t
                                    }
                                } else {
                                    t
                                };
                                first_title = Some(final_t);
                            }
                        }
                    }
                }
                let Some(message) = parsed.message else { continue };
                if let Some(ref m) = message.model {
                    if !m.trim().is_empty() {
                        model = Some(m.clone());
                    }
                }
                let Some(usage) = message.usage else { continue };
                let Some(date) = parsed.timestamp.as_deref().and_then(local_date_from_ts) else {
                    if ends_with_newline {
                        malformed = malformed.saturating_add(1);
                    }
                    continue;
                };

                // Count a complete final JSON value immediately, as in the full parser.
                // A later append must reparse it, never add it again as a delta.
                if !ends_with_newline {
                    cursor = 0;
                }
                let inp = usage.input_tokens.unwrap_or(0);
                let outp = usage.output_tokens.unwrap_or(0);
                let cc = usage.cache_creation_input_tokens.unwrap_or(0);
                let cr = usage.cache_read_input_tokens.unwrap_or(0);
                let ctx_used = inp.saturating_add(cc).saturating_add(cr);
                if ctx_used > 0 {
                    last_context_used = Some(ctx_used);
                    if let Some(ref m) = model {
                        last_context_max = Some(context_max_from_model(m));
                    } else if last_context_max.is_none() {
                        last_context_max = Some(200_000);
                    }
                }

                if let Some(msg_id) = message.id.filter(|id| !id.trim().is_empty()) {
                    if let Some(&idx) = tail_idx.get(&msg_id) {
                        let prev_entry = &mut tail_vec[idx];
                        let eff_cwd = prev_entry
                            .cwd
                            .clone()
                            .or_else(|| cwd.clone())
                            .or_else(|| first_cwd.clone())
                            .unwrap_or_default();
                        if prev_entry.cwd.is_none() && cwd.is_some() {
                            prev_entry.cwd = cwd;
                        }
                        let new_in = prev_entry.usage.input_tokens.max(inp);
                        let new_out = prev_entry.usage.output_tokens.max(outp);
                        let new_cc = prev_entry.usage.cache_creation_tokens.max(cc);
                        let new_cr = prev_entry.usage.cache_read_tokens.max(cr);
                        let delta = DailyTokenBucket {
                            input_tokens: new_in - prev_entry.usage.input_tokens,
                            output_tokens: new_out - prev_entry.usage.output_tokens,
                            cache_creation_tokens: new_cc - prev_entry.usage.cache_creation_tokens,
                            cache_read_tokens: new_cr - prev_entry.usage.cache_read_tokens,
                            messages: 0,
                            cost_usd: 0.0,
                        };
                        prev_entry.usage.input_tokens = new_in;
                        prev_entry.usage.output_tokens = new_out;
                        prev_entry.usage.cache_creation_tokens = new_cc;
                        prev_entry.usage.cache_read_tokens = new_cr;
                        if delta.total_tokens() > 0 {
                            daily_deltas
                                .entry((prev_entry.date.clone(), eff_cwd))
                                .or_default()
                                .merge_from(&delta);
                        }
                    } else {
                        let eff_cwd = cwd
                            .clone()
                            .or_else(|| first_cwd.clone())
                            .unwrap_or_default();
                        let bucket = DailyTokenBucket {
                            input_tokens: inp,
                            output_tokens: outp,
                            cache_creation_tokens: cc,
                            cache_read_tokens: cr,
                            messages: 1,
                            cost_usd: 0.0,
                        };
                        daily_deltas
                            .entry((date.clone(), eff_cwd))
                            .or_default()
                            .merge_from(&bucket);
                        let idx = tail_vec.len();
                        tail_idx.insert(msg_id.clone(), idx);
                        tail_vec.push(PersistedTailMsg {
                            id: msg_id,
                            date,
                            cwd,
                            usage: bucket,
                        });
                    }
                } else {
                    anon_seq += 1;
                    let _ = anon_seq;
                    let eff_cwd = cwd.or_else(|| first_cwd.clone()).unwrap_or_default();
                    daily_deltas
                        .entry((date, eff_cwd))
                        .or_default()
                        .merge_from(&DailyTokenBucket {
                            input_tokens: inp,
                            output_tokens: outp,
                            cache_creation_tokens: cc,
                            cache_read_tokens: cr,
                            messages: 1,
                            cost_usd: 0.0,
                        });
                }
            }
        let mut file_for_fp = reader.into_inner();
        let new_head_hash = compute_file_fingerprint(&mut file_for_fp, cursor)?;

        if first_title.is_none() {
            first_title = fallback_title.or_else(|| seen_skill.map(|sk| format!("[{sk}] 技能会话")));
        }
        if tail_vec.len() > TAIL_MSG_WINDOW {
            let drain_n = tail_vec.len() - TAIL_MSG_WINDOW;
            tail_vec.drain(0..drain_n);
        }

        let after = fs::metadata(path).map_err(|e| e.to_string())?;
        let after_mtime = after
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos().to_string())
            .unwrap_or_default();
        let changed = mtime_ns.is_empty()
            || after_mtime != mtime_ns
            || i64::try_from(after.len()).unwrap_or(i64::MAX) != file_size;

        return Ok(ClaudeFileParseOutcome {
            file_path: key,
            session_id,
            mtime_ns,
            file_size,
            last_active_ts: mtime_secs,
            head_hash: new_head_hash,
            byte_offset: cursor,
            first_cwd,
            first_title,
            last_context_used,
            last_context_max,
            model,
            malformed_lines: malformed,
            tail_msg_states_json: serde_json::to_string(&tail_vec).unwrap_or_else(|_| "[]".to_string()),
            is_incremental: true,
            daily_buckets: daily_deltas,
            changed_during_read: changed,
            expected_prev,
        });
    }

    // Full single-pass parse from byte 0 (collects daily tokens + title + cwd + last context!)
    file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut line = Vec::new();
    let mut cursor = 0u64;
    let mut line_idx = 0usize;
    let mut parsed_non_newline_tail = false;

    let mut first_cwd: Option<String> = None;
    let mut first_title: Option<String> = None;
    let mut seen_skill: Option<String> = None;
    let mut fallback_title: Option<String> = None;
    let mut last_context_used: Option<u64> = None;
    let mut last_context_max: Option<u64> = None;
    let mut model: Option<String> = None;
    let mut malformed = 0u64;

    let mut messages: HashMap<ClaudeMsgKey, ClaudeMsgUsage> = HashMap::new();
    let mut id_order: Vec<String> = Vec::new();
    let mut anon_seq = 0u64;

    loop {
        line.clear();
        let n = reader.read_until(b'\n', &mut line).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        let ends_with_newline = line.last() == Some(&b'\n');
        if ends_with_newline {
            cursor = cursor.saturating_add(n as u64);
        }
        let check_title = line_idx < 160 && first_title.is_none();
        line_idx += 1;

        let has_usage = has_bytes(&line, b"\"usage\"");
        let need_title = check_title && has_bytes(&line, b"\"user\"");
        let need_cwd = first_cwd.is_none() && has_bytes(&line, b"\"cwd\"");
        if !has_usage && !need_title && !need_cwd {
            continue;
        }

        let parsed: RawClaudeLine = match serde_json::from_slice(&line) {
            Ok(v) => v,
            Err(_) => {
                if has_usage && ends_with_newline {
                    malformed = malformed.saturating_add(1);
                }
                continue;
            }
        };

        let cwd = parsed.cwd.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(ToString::to_string);
        if first_cwd.is_none() && cwd.is_some() {
            first_cwd = cwd.clone();
        }

        if need_title {
            if let Some(text) = extract_user_text_from_parsed(&parsed) {
                let (candidate, skill, is_fallback) = clean_claude_prompt_candidate(&text);
                if let Some(sk) = skill {
                    if seen_skill.is_none() {
                        seen_skill = Some(sk);
                    }
                }
                if let Some(t) = candidate {
                    if is_fallback {
                        if fallback_title.is_none() {
                            fallback_title = Some(t);
                        }
                    } else {
                        let final_t = if let Some(ref sk) = seen_skill {
                            if !t.contains(sk.as_str()) {
                                format!("[{sk}] {t}").chars().take(72).collect()
                            } else {
                                t
                            }
                        } else {
                            t
                        };
                        first_title = Some(final_t);
                    }
                }
            }
        }

        let Some(message) = parsed.message else { continue };
        if let Some(ref m) = message.model {
            if !m.trim().is_empty() {
                model = Some(m.clone());
            }
        }
        let Some(usage) = message.usage else { continue };
        let Some(date) = parsed.timestamp.as_deref().and_then(local_date_from_ts) else {
            if ends_with_newline {
                malformed = malformed.saturating_add(1);
            }
            continue;
        };
        if !ends_with_newline {
            parsed_non_newline_tail = true;
        }

        let inp = usage.input_tokens.unwrap_or(0);
        let outp = usage.output_tokens.unwrap_or(0);
        let cc = usage.cache_creation_input_tokens.unwrap_or(0);
        let cr = usage.cache_read_input_tokens.unwrap_or(0);
        let ctx_used = inp.saturating_add(cc).saturating_add(cr);
        if ctx_used > 0 {
            last_context_used = Some(ctx_used);
            if let Some(ref m) = model {
                last_context_max = Some(context_max_from_model(m));
            } else if last_context_max.is_none() {
                last_context_max = Some(200_000);
            }
        }

        let msg_key = match message.id.filter(|id| !id.trim().is_empty()) {
            Some(id) => {
                if !messages.contains_key(&ClaudeMsgKey::Id(id.clone())) {
                    id_order.push(id.clone());
                }
                ClaudeMsgKey::Id(id)
            }
            None => {
                anon_seq += 1;
                ClaudeMsgKey::Anonymous(anon_seq)
            }
        };

        let entry = messages.entry(msg_key).or_insert_with(|| ClaudeMsgUsage {
            date,
            cwd: cwd.clone(),
            usage: DailyTokenBucket {
                messages: 1,
                ..Default::default()
            },
        });
        if entry.cwd.is_none() {
            entry.cwd = cwd;
        }
        entry.usage.input_tokens = entry.usage.input_tokens.max(inp);
        entry.usage.output_tokens = entry.usage.output_tokens.max(outp);
        entry.usage.cache_creation_tokens = entry.usage.cache_creation_tokens.max(cc);
        entry.usage.cache_read_tokens = entry.usage.cache_read_tokens.max(cr);
    }

    if first_title.is_none() {
        first_title = fallback_title.or_else(|| seen_skill.map(|sk| format!("[{sk}] 技能会话")));
    }

    // Keep 64-ID tail checkpoint ONLY for recently active files (<= 7d old) to avoid storing megabytes
    // of dead JSON for cold historical files.
    let now_secs = Utc::now().timestamp();
    let is_warm_file = mtime_secs == 0 || now_secs.saturating_sub(mtime_secs) <= 7 * 86_400;
    let tail_msg_states_json = if is_warm_file {
        let start_tail = id_order.len().saturating_sub(TAIL_MSG_WINDOW);
        let mut tail_vec = Vec::with_capacity(id_order.len() - start_tail);
        for id in &id_order[start_tail..] {
            if let Some(m) = messages.get(&ClaudeMsgKey::Id(id.clone())) {
                tail_vec.push(PersistedTailMsg {
                    id: id.clone(),
                    date: m.date.clone(),
                    cwd: m.cwd.clone(),
                    usage: m.usage.clone(),
                });
            }
        }
        serde_json::to_string(&tail_vec).unwrap_or_else(|_| "[]".to_string())
    } else {
        // Sentinel: forces a clean full re-parse if this >7d cold file is ever resumed in the future,
        // preventing streaming-message double-counting while keeping cold DB footprint minimal.
        "PRUNED".to_string()
    };

    let mut daily_buckets: HashMap<(String, String), DailyTokenBucket> = HashMap::new();
    for msg in messages.into_values() {
        let eff_cwd = msg.cwd.or_else(|| first_cwd.clone()).unwrap_or_default();
        daily_buckets
            .entry((msg.date, eff_cwd))
            .or_default()
            .merge_from(&msg.usage);
    }

    // If a valid JSON usage line had no trailing `\n`, force cursor = 0 so any future append
    // performs a full re-parse rather than double-counting that trailing line.
    if parsed_non_newline_tail {
        cursor = 0;
    }

    let mut file_for_fp = reader.into_inner();
    let head_hash = compute_file_fingerprint(&mut file_for_fp, cursor)?;

    let after = fs::metadata(path).map_err(|e| e.to_string())?;
    let after_mtime = after
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos().to_string())
        .unwrap_or_default();
    let changed = mtime_ns.is_empty()
        || after_mtime != mtime_ns
        || i64::try_from(after.len()).unwrap_or(i64::MAX) != file_size;

    Ok(ClaudeFileParseOutcome {
        file_path: key,
        session_id,
        mtime_ns,
        file_size,
        last_active_ts: mtime_secs,
        head_hash,
        byte_offset: cursor,
        first_cwd,
        first_title,
        last_context_used,
        last_context_max,
        model,
        malformed_lines: malformed,
        tail_msg_states_json,
        is_incremental: false,
        daily_buckets,
        changed_during_read: changed,
        expected_prev,
    })
}

struct DiscoveredJsonl {
    path: PathBuf,
    key: String,
    mtime_ns: String,
    file_size: i64,
    mtime_secs: i64,
}

/// Parallel top-level single-stat directory walker: fans out across project subdirectories with rayon
/// and reads `DirEntry::metadata()` directly (WIN32_FIND_DATA, zero extra `stat()` syscalls).
fn collect_jsonl_entries_par(
    root: &Path,
    out: &mut Vec<DiscoveredJsonl>,
    failures: &mut u32,
) {
    let entries = match fs::read_dir(root) {
        Ok(e) => e,
        Err(_) => {
            *failures = failures.saturating_add(1);
            return;
        }
    };
    let mut subdirs: Vec<PathBuf> = Vec::new();
    for entry in entries {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => {
                *failures = failures.saturating_add(1);
                continue;
            }
        };
        let file_type = match entry.file_type() {
            Ok(ft) => ft,
            Err(_) => {
                *failures = failures.saturating_add(1);
                continue;
            }
        };
        if file_type.is_symlink() {
            continue;
        }
        let path = entry.path();
        if file_type.is_dir() {
            subdirs.push(path);
        } else if file_type.is_file()
            && path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("jsonl"))
        {
            if let Ok(meta) = entry.metadata() {
                if meta.len() > 0 {
                    let file_size = i64::try_from(meta.len()).unwrap_or(i64::MAX);
                    let (mtime_ns, mtime_secs) = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| (d.as_nanos().to_string(), d.as_secs() as i64))
                        .unwrap_or_else(|| (String::new(), 0));
                    let key = path.to_string_lossy().to_string();
                    out.push(DiscoveredJsonl {
                        path,
                        key,
                        mtime_ns,
                        file_size,
                        mtime_secs,
                    });
                }
            }
        }
    }

    let chunks: Vec<(Vec<DiscoveredJsonl>, u32)> = subdirs
        .into_par_iter()
        .map(|sub| {
            let mut local_out = Vec::new();
            let mut local_fail = 0u32;
            collect_jsonl_entries(&sub, &mut local_out, &mut local_fail);
            (local_out, local_fail)
        })
        .collect();

    for (mut chunk, f) in chunks {
        out.append(&mut chunk);
        *failures = failures.saturating_add(f);
    }
}

fn collect_jsonl_entries(
    directory: &Path,
    out: &mut Vec<DiscoveredJsonl>,
    failures: &mut u32,
) {
    let entries = match fs::read_dir(directory) {
        Ok(e) => e,
        Err(_) => {
            *failures = failures.saturating_add(1);
            return;
        }
    };
    for entry in entries {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => {
                *failures = failures.saturating_add(1);
                continue;
            }
        };
        let file_type = match entry.file_type() {
            Ok(ft) => ft,
            Err(_) => {
                *failures = failures.saturating_add(1);
                continue;
            }
        };
        if file_type.is_symlink() {
            continue;
        }
        let path = entry.path();
        if file_type.is_dir() {
            collect_jsonl_entries(&path, out, failures);
        } else if file_type.is_file()
            && path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("jsonl"))
        {
            let Ok(meta) = entry.metadata() else {
                *failures = failures.saturating_add(1);
                continue;
            };
            if meta.len() == 0 {
                continue;
            }
            let file_size = i64::try_from(meta.len()).unwrap_or(i64::MAX);
            let (mtime_ns, mtime_secs) = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| (d.as_nanos().to_string(), d.as_secs() as i64))
                .unwrap_or_else(|| (String::new(), 0));
            let key = path.to_string_lossy().to_string();
            out.push(DiscoveredJsonl {
                path,
                key,
                mtime_ns,
                file_size,
                mtime_secs,
            });
        }
    }
}

fn read_claude_checkpoint(row: &rusqlite::Row<'_>) -> rusqlite::Result<ClaudeCheckpoint> {
    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get::<_, i64>(3)?.max(0) as u64, row.get(4)?))
}

/// Ultra-light covering-index stamp read (~0.4 ms vs ~25 ms full table scan over JSON payloads).
fn load_cached_claude_stamps(db: &Database) -> Result<HashMap<String, (String, i64, String)>, String> {
    db.with_read_conn(|conn| {
        let mut stmt = conn
            .prepare("SELECT file_path, mtime_ns, file_size, timezone_key FROM telemetry_claude_files")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut map = HashMap::with_capacity(1024);
        for r in rows.flatten() {
            map.insert(r.0, (r.1, r.2, r.3));
        }
        Ok(map)
    })
}

fn load_cached_claude_rows_for_keys(
    db: &Database,
    keys: &[String],
) -> Result<HashMap<String, CachedClaudeFileRow>, String> {
    if keys.is_empty() {
        return Ok(HashMap::new());
    }
    db.with_read_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT file_path, mtime_ns, file_size, head_hash, byte_offset, first_cwd,
                        first_title, last_context_used, last_context_max, model,
                        malformed_lines, tail_msg_states_json, timezone_key
                 FROM telemetry_claude_files
                 WHERE file_path = ?1",
            )
            .map_err(|e| e.to_string())?;
        let mut map = HashMap::with_capacity(keys.len());
        for k in keys {
            if let Ok(Some(row)) = stmt
                .query_row([k], |r| {
                    Ok(CachedClaudeFileRow {
                        file_path: r.get(0)?,
                        mtime_ns: r.get(1).unwrap_or_default(),
                        file_size: r.get::<_, i64>(2).unwrap_or(0),
                        head_hash: r.get(3).unwrap_or_default(),
                        byte_offset: r.get::<_, i64>(4).unwrap_or(0).max(0) as u64,
                        first_cwd: r.get(5).unwrap_or(None),
                        first_title: r.get(6).unwrap_or(None),
                        last_context_used: r.get::<_, Option<i64>>(7).unwrap_or(None).map(|v| v.max(0) as u64),
                        last_context_max: r.get::<_, Option<i64>>(8).unwrap_or(None).map(|v| v.max(0) as u64),
                        model: r.get(9).unwrap_or(None),
                        malformed_lines: r.get::<_, i64>(10).unwrap_or(0).max(0) as u64,
                        tail_msg_states_json: r.get(11).unwrap_or_else(|_| "[]".to_string()),
                        timezone_key: r.get(12).unwrap_or_default(),
                    })
                })
                .optional()
            {
                map.insert(row.file_path.clone(), row);
            }
        }
        Ok(map)
    })
}

pub fn sync_claude_files_at(
    db: &Database,
    directory: &Path,
    force_full: bool,
) -> Result<ClaudeSyncStats, String> {
    let _lock = LOCK_CLAUDE
        .lock()
        .map_err(|e| format!("Claude 遥测锁失败: {e}"))?;
    let zone = timezone_key();
    let is_default_claude_dir = crate::claude_config::home_dir()
        .map(|h| h.join(".claude").join("projects") == directory)
        .unwrap_or(false);
    let claude_watched = is_default_claude_dir && WATCHED_CLAUDE.load(Ordering::Acquire);
    let tz_unchanged = last_claude_tz()
        .lock()
        .map(|g| g.as_str() == zone.as_str())
        .unwrap_or(false);

    // Zero-syscall fast path when desktop watcher is watching ~/.claude/projects, TZ unchanged, and clean
    if !force_full
        && claude_watched
        && tz_unchanged
        && SYNCED_CLAUDE_ONCE.load(Ordering::Acquire)
        && !DIRTY_CLAUDE.load(Ordering::Acquire)
    {
        let (cnt, malformed) = db.with_read_conn(|conn| {
            let c: i64 = conn
                .query_row("SELECT COUNT(*) FROM telemetry_claude_files", [], |r| r.get(0))
                .unwrap_or(0);
            let m: i64 = conn
                .query_row(
                    "SELECT COALESCE(SUM(malformed_lines), 0) FROM telemetry_claude_files",
                    [],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            Ok((c.max(0) as u32, m.max(0) as u64))
        })?;
        return Ok(ClaudeSyncStats {
            source_exists: true,
            discovered_files: cnt,
            parsed_files: 0,
            cached_files: cnt,
            failed_files: 0,
            changing_files: 0,
            malformed_usage_lines: malformed,
        });
    }

    // Swap dirty flag & take dirty paths BEFORE scanning so mid-sync appends are never dropped!
    let force_full_claude =
        is_default_claude_dir && FORCE_FULL_CLAUDE_WALK.swap(false, Ordering::AcqRel);
    if is_default_claude_dir {
        DIRTY_CLAUDE.swap(false, Ordering::AcqRel);
    }

    let mut stats = ClaudeSyncStats::default();
    let existing_stamps = load_cached_claude_stamps(db)?;

    // Targeted dirty-path fast path: only inspect the 1-3 files that `notify` reported changed!
    let dirty_subset: Option<HashSet<PathBuf>> = if !force_full
        && !force_full_claude
        && claude_watched
        && tz_unchanged
        && SYNCED_CLAUDE_ONCE.load(Ordering::Acquire)
    {
        dirty_claude_paths().lock().ok().and_then(|mut g| {
            let set = g.take();
            if set.as_ref().is_some_and(|s| !s.is_empty() && s.len() <= 64) {
                set
            } else {
                None
            }
        })
    } else {
        if is_default_claude_dir {
            if let Ok(mut g) = dirty_claude_paths().lock() {
                *g = None;
            }
        }
        None
    };

    let mut discovered: Vec<DiscoveredJsonl> = Vec::new();
    let mut dirty_deleted_keys: Vec<String> = Vec::new();
    let mut full_walk = false;

    if let Some(subset) = dirty_subset {
        stats.source_exists = true;
        stats.discovered_files = existing_stamps.len() as u32;
        for path in subset {
            let key = path.to_string_lossy().to_string();
            if !path.is_file() {
                if existing_stamps.contains_key(&key) {
                    dirty_deleted_keys.push(key);
                }
                continue;
            }
            if let Ok(meta) = fs::metadata(&path) {
                if meta.len() == 0 {
                    continue;
                }
                let file_size = i64::try_from(meta.len()).unwrap_or(i64::MAX);
                let (mtime_ns, mtime_secs) = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| (d.as_nanos().to_string(), d.as_secs() as i64))
                    .unwrap_or_else(|| (String::new(), 0));
                discovered.push(DiscoveredJsonl {
                    key,
                    path,
                    mtime_ns,
                    file_size,
                    mtime_secs,
                });
            }
        }
    } else {
        full_walk = true;
        match fs::metadata(directory) {
            Ok(meta) if meta.is_dir() => {
                stats.source_exists = true;
                collect_jsonl_entries_par(directory, &mut discovered, &mut stats.failed_files);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            _ => stats.failed_files = stats.failed_files.saturating_add(1),
        }
        stats.discovered_files = discovered.len().min(u32::MAX as usize) as u32;
    }

    let mut discovered_keys: HashSet<String> = HashSet::with_capacity(discovered.len());
    let mut dirty_items: Vec<DiscoveredJsonl> = Vec::new();

    for item in discovered {
        if full_walk {
            discovered_keys.insert(item.key.clone());
        }
        if !force_full && !item.mtime_ns.is_empty() {
            if let Some((c_mtime, c_size, c_tz)) = existing_stamps.get(&item.key) {
                if c_mtime == &item.mtime_ns && *c_size == item.file_size && c_tz == &zone {
                    stats.cached_files = stats.cached_files.saturating_add(1);
                    continue;
                }
            }
        }
        dirty_items.push(item);
    }

    let dirty_keys: Vec<String> = dirty_items.iter().map(|i| i.key.clone()).collect();
    let prev_full_map = if dirty_keys.is_empty() {
        HashMap::new()
    } else {
        load_cached_claude_rows_for_keys(db, &dirty_keys).unwrap_or_default()
    };
    let to_parse: Vec<(DiscoveredJsonl, Option<CachedClaudeFileRow>)> = dirty_items
        .into_iter()
        .map(|item| {
            let prev = prev_full_map.get(&item.key).cloned();
            (item, prev)
        })
        .collect();

    if !full_walk {
        stats.cached_files = existing_stamps.len().saturating_sub(to_parse.len()) as u32;
    }

    let mut failed_paths: Vec<PathBuf> = Vec::new();
    let mut changing_paths: Vec<PathBuf> = Vec::new();

    // Prune deleted files on clean full walk OR explicit watcher delete events in dirty_subset
    let mut pending_stale_paths: Vec<String> = if full_walk && stats.source_exists && stats.failed_files == 0 {
        existing_stamps
            .keys()
            .filter(|k| !discovered_keys.contains(*k))
            .cloned()
            .collect()
    } else {
        dirty_deleted_keys
    };

    // Keep the indexed stamp scan cheap. Fetch full identities only for deletion candidates,
    // and discard any candidate whose stamp already changed during discovery.
    let stale_checkpoints = load_cached_claude_rows_for_keys(db, &pending_stale_paths)?;
    let mut round_inputs = to_parse;
    let mut any_db_written = false;

    for attempt in 0..4usize {
        let parsed: Vec<(PathBuf, Result<ClaudeFileParseOutcome, String>)> = round_inputs
            .into_par_iter()
            .map(|(item, prev)| {
                let p = item.path.clone();
                let res = parse_claude_file_unified(
                    item,
                    prev.as_ref(),
                    &zone,
                    force_full,
                );
                (p, res)
            })
            .collect();

        let mut ok_outcomes: Vec<ClaudeFileParseOutcome> = Vec::new();
        for (p, res) in parsed {
            match res {
                Ok(out) => {
                    if attempt == 0 {
                        stats.parsed_files = stats.parsed_files.saturating_add(1);
                    }
                    if out.changed_during_read {
                        if attempt == 0 {
                            stats.changing_files = stats.changing_files.saturating_add(1);
                        }
                        changing_paths.push(PathBuf::from(&out.file_path));
                    }
                    ok_outcomes.push(out);
                }
                Err(_) => {
                    stats.failed_files = stats.failed_files.saturating_add(1);
                    failed_paths.push(p);
                }
            }
        }

        let stale_for_round = if attempt == 0 {
            std::mem::take(&mut pending_stale_paths)
        } else {
            Vec::new()
        };

        if ok_outcomes.is_empty() && stale_for_round.is_empty() {
            break;
        }

        // Cross-process CAS commit inside `BEGIN IMMEDIATE` prevents dual-process delta double-counting
        // and prevents late stale full-writes or deletes from clobbering newer snapshots.
        let (conflict_paths, wrote_rows) = db.with_conn(|conn| {
            let tx = conn
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(|e| e.to_string())?;
            let mut conflicts: Vec<String> = Vec::new();
            let mut wrote = false;
            {
                let mut check_cur = tx
                    .prepare(
                        "SELECT mtime_ns, file_size, head_hash, byte_offset, timezone_key
                         FROM telemetry_claude_files WHERE file_path = ?1",
                    )
                    .map_err(|e| e.to_string())?;
                let mut del_file = tx
                    .prepare("DELETE FROM telemetry_claude_files WHERE file_path = ?1")
                    .map_err(|e| e.to_string())?;
                let mut del_daily = tx
                    .prepare("DELETE FROM telemetry_claude_daily WHERE file_path = ?1")
                    .map_err(|e| e.to_string())?;
                for sp in &stale_for_round {
                    let Some(prev) = stale_checkpoints.get(sp) else { continue };
                    let Some((mtime, size, tz)) = existing_stamps.get(sp) else { continue };
                    if mtime != &prev.mtime_ns || *size != prev.file_size || tz != &prev.timezone_key {
                        continue;
                    }
                    let live = check_cur.query_row([sp], read_claude_checkpoint)
                        .optional().map_err(|e| e.to_string())?;
                    if live != Some(prev.checkpoint()) {
                        continue;
                    }
                    // A transient metadata error does not establish deletion.
                    if matches!(fs::metadata(sp), Err(e) if e.kind() == std::io::ErrorKind::NotFound) {
                        del_daily.execute([sp]).map_err(|e| e.to_string())?;
                        del_file.execute([sp]).map_err(|e| e.to_string())?;
                        wrote = true;
                    }
                }

                let mut upsert_file = tx
                    .prepare(
                        "INSERT INTO telemetry_claude_files (
                            file_path, session_id, mtime_ns, file_size, head_hash, byte_offset,
                            first_cwd, first_title, last_active_ts, last_context_used, last_context_max,
                            model, malformed_lines, tail_msg_states_json, timezone_key
                         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
                         ON CONFLICT(file_path) DO UPDATE SET
                            session_id = excluded.session_id,
                            mtime_ns = excluded.mtime_ns,
                            file_size = excluded.file_size,
                            head_hash = excluded.head_hash,
                            byte_offset = excluded.byte_offset,
                            first_cwd = excluded.first_cwd,
                            first_title = excluded.first_title,
                            last_active_ts = excluded.last_active_ts,
                            last_context_used = excluded.last_context_used,
                            last_context_max = excluded.last_context_max,
                            model = excluded.model,
                            malformed_lines = excluded.malformed_lines,
                            tail_msg_states_json = excluded.tail_msg_states_json,
                            timezone_key = excluded.timezone_key",
                    )
                    .map_err(|e| e.to_string())?;

                let mut ins_daily_replace = tx
                    .prepare(
                        "INSERT INTO telemetry_claude_daily (
                            file_path, date, cwd, input_tokens, output_tokens,
                            cache_creation_tokens, cache_read_tokens, messages
                         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                         ON CONFLICT(file_path, date, cwd) DO UPDATE SET
                            input_tokens = excluded.input_tokens,
                            output_tokens = excluded.output_tokens,
                            cache_creation_tokens = excluded.cache_creation_tokens,
                            cache_read_tokens = excluded.cache_read_tokens,
                            messages = excluded.messages",
                    )
                    .map_err(|e| e.to_string())?;

                let mut ins_daily_delta = tx
                    .prepare(
                        "INSERT INTO telemetry_claude_daily (
                            file_path, date, cwd, input_tokens, output_tokens,
                            cache_creation_tokens, cache_read_tokens, messages
                         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                         ON CONFLICT(file_path, date, cwd) DO UPDATE SET
                            input_tokens = telemetry_claude_daily.input_tokens + excluded.input_tokens,
                            output_tokens = telemetry_claude_daily.output_tokens + excluded.output_tokens,
                            cache_creation_tokens = telemetry_claude_daily.cache_creation_tokens + excluded.cache_creation_tokens,
                            cache_read_tokens = telemetry_claude_daily.cache_read_tokens + excluded.cache_read_tokens,
                            messages = telemetry_claude_daily.messages + excluded.messages",
                    )
                    .map_err(|e| e.to_string())?;

                for out in ok_outcomes {
                    let live_row = check_cur.query_row([&out.file_path], read_claude_checkpoint)
                        .optional().map_err(|e| e.to_string())?;
                    // force_full bypasses incremental parsing, never the write precondition.
                    if live_row != out.expected_prev {
                        conflicts.push(out.file_path);
                        continue;
                    }

                    // If file was actively changing mid-read, store empty mtime_ns so next read catches final bytes
                    // while still committing complete newline-terminated lines up to byte_offset.
                    let saved_mtime = if out.changed_during_read {
                        String::new()
                    } else {
                        out.mtime_ns
                    };
                    if !out.is_incremental {
                        del_daily.execute([&out.file_path]).map_err(|e| e.to_string())?;
                        for ((date, cwd), bucket) in out.daily_buckets {
                            ins_daily_replace
                                .execute(params![
                                    &out.file_path,
                                    &date,
                                    &cwd,
                                    bucket.input_tokens as i64,
                                    bucket.output_tokens as i64,
                                    bucket.cache_creation_tokens as i64,
                                    bucket.cache_read_tokens as i64,
                                    bucket.messages as i64,
                                ])
                                .map_err(|e| e.to_string())?;
                        }
                    } else {
                        for ((date, cwd), bucket) in out.daily_buckets {
                            ins_daily_delta
                                .execute(params![
                                    &out.file_path,
                                    &date,
                                    &cwd,
                                    bucket.input_tokens as i64,
                                    bucket.output_tokens as i64,
                                    bucket.cache_creation_tokens as i64,
                                    bucket.cache_read_tokens as i64,
                                    bucket.messages as i64,
                                ])
                                .map_err(|e| e.to_string())?;
                        }
                    }
                    upsert_file
                        .execute(params![
                            &out.file_path,
                            &out.session_id,
                            &saved_mtime,
                            out.file_size,
                            &out.head_hash,
                            out.byte_offset as i64,
                            out.first_cwd.as_deref(),
                            out.first_title.as_deref(),
                            out.last_active_ts,
                            out.last_context_used.map(|v| v as i64),
                            out.last_context_max.map(|v| v as i64),
                            out.model.as_deref(),
                            out.malformed_lines as i64,
                            &out.tail_msg_states_json,
                            &zone,
                        ])
                        .map_err(|e| e.to_string())?;
                    wrote = true;
                }
            }
            tx.commit().map_err(|e| e.to_string())?;
            Ok((conflicts, wrote))
        })?;

        if wrote_rows {
            any_db_written = true;
        }
        if conflict_paths.is_empty() {
            break;
        }

        // Re-read freshly committed checkpoints and re-parse only conflicted files.
        let fresh_prev = load_cached_claude_rows_for_keys(db, &conflict_paths).unwrap_or_default();
        let mut next_inputs = Vec::new();
        for key in conflict_paths {
            let path = PathBuf::from(&key);
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            if meta.len() == 0 {
                continue;
            }
            let file_size = i64::try_from(meta.len()).unwrap_or(i64::MAX);
            let (mtime_ns, mtime_secs) = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| (d.as_nanos().to_string(), d.as_secs() as i64))
                .unwrap_or_else(|| (String::new(), 0));
            if let Some(prev) = fresh_prev.get(&key) {
                if !mtime_ns.is_empty()
                    && prev.mtime_ns == mtime_ns
                    && prev.file_size == file_size
                    && prev.timezone_key == zone
                {
                    continue;
                }
                next_inputs.push((
                    DiscoveredJsonl {
                        path,
                        key,
                        mtime_ns,
                        file_size,
                        mtime_secs,
                    },
                    Some(prev.clone()),
                ));
            } else {
                next_inputs.push((
                    DiscoveredJsonl {
                        path,
                        key,
                        mtime_ns,
                        file_size,
                        mtime_secs,
                    },
                    None,
                ));
            }
        }
        if next_inputs.is_empty() {
            break;
        }
        round_inputs = next_inputs;
    }

    if any_db_written {
        bump_telemetry_epoch();
    }

    if is_default_claude_dir {
        if let Ok(mut tz) = last_claude_tz().lock() {
            *tz = zone;
        }
        if !changing_paths.is_empty() || !failed_paths.is_empty() {
            if let Ok(mut g) = dirty_claude_paths().lock() {
                let set = g.get_or_insert_with(HashSet::new);
                for p in changing_paths.into_iter().chain(failed_paths) {
                    set.insert(p);
                }
            }
            DIRTY_CLAUDE.store(true, Ordering::Release);
        } else if stats.failed_files > 0 {
            FORCE_FULL_CLAUDE_WALK.store(true, Ordering::Release);
            DIRTY_CLAUDE.store(true, Ordering::Release);
        }
        SYNCED_CLAUDE_ONCE.store(true, Ordering::Release);
    }

    stats.malformed_usage_lines = db
        .with_read_conn(|conn| {
            let m: i64 = conn
                .query_row(
                    "SELECT COALESCE(SUM(malformed_lines), 0) FROM telemetry_claude_files",
                    [],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            Ok(m.max(0) as u64)
        })
        .unwrap_or(0);

    Ok(stats)
}

pub fn query_claude_daily_rows(
    db: &Database,
    start_date: &str,
    end_date: &str,
) -> Result<Vec<(String, String, DailyTokenBucket)>, String> {
    db.with_read_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT date, cwd,
                        SUM(input_tokens), SUM(output_tokens),
                        SUM(cache_creation_tokens), SUM(cache_read_tokens), SUM(messages)
                 FROM telemetry_claude_daily
                 WHERE date >= ?1 AND date <= ?2
                 GROUP BY date, cwd",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![start_date, end_date], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    DailyTokenBucket {
                        input_tokens: r.get::<_, i64>(2).unwrap_or(0).max(0) as u64,
                        output_tokens: r.get::<_, i64>(3).unwrap_or(0).max(0) as u64,
                        cache_creation_tokens: r.get::<_, i64>(4).unwrap_or(0).max(0) as u64,
                        cache_read_tokens: r.get::<_, i64>(5).unwrap_or(0).max(0) as u64,
                        messages: r.get::<_, i64>(6).unwrap_or(0).max(0) as u64,
                        cost_usd: 0.0,
                    },
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows.flatten() {
            out.push(r);
        }
        Ok(out)
    })
}

pub fn query_claude_session_ranks(
    db: &Database,
    start_date: Option<&str>,
    end_date: &str,
    limit: usize,
) -> Result<(Vec<RawClaudeSessionRow>, u32, Option<String>), String> {
    db.with_read_conn(|conn| {
        // Single-pass index scan on telemetry_claude_daily (ZERO correlated subqueries!)
        let sql = if start_date.is_some() {
            "SELECT d.file_path, d.cwd,
                    MIN(d.date),
                    SUM(d.input_tokens), SUM(d.output_tokens),
                    SUM(d.cache_creation_tokens), SUM(d.cache_read_tokens), SUM(d.messages)
             FROM telemetry_claude_daily d
             WHERE d.date >= ?1 AND d.date <= ?2
             GROUP BY d.file_path, d.cwd"
        } else {
            "SELECT d.file_path, d.cwd,
                    MIN(d.date),
                    SUM(d.input_tokens), SUM(d.output_tokens),
                    SUM(d.cache_creation_tokens), SUM(d.cache_read_tokens), SUM(d.messages)
             FROM telemetry_claude_daily d
             WHERE d.date <= ?1
             GROUP BY d.file_path, d.cwd"
        };

        struct FileAgg {
            inp: u64,
            outp: u64,
            cc: u64,
            cr: u64,
            msgs: u64,
            best_cwd: Option<(u64, String)>,
        }
        let mut by_file: HashMap<String, FileAgg> = HashMap::new();
        let mut earliest_seen: Option<String> = None;

        let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
        let mut process_row = |fp: String, cwd: String, min_d: Option<String>, inp: u64, outp: u64, cc: u64, cr: u64, msgs: u64| {
            if let Some(d) = min_d {
                if earliest_seen.as_ref().map(|e| d < *e).unwrap_or(true) {
                    earliest_seen = Some(d);
                }
            }
            let tok = inp.saturating_add(outp).saturating_add(cc).saturating_add(cr);
            let entry = by_file.entry(fp).or_insert(FileAgg {
                inp: 0,
                outp: 0,
                cc: 0,
                cr: 0,
                msgs: 0,
                best_cwd: None,
            });
            entry.inp = entry.inp.saturating_add(inp);
            entry.outp = entry.outp.saturating_add(outp);
            entry.cc = entry.cc.saturating_add(cc);
            entry.cr = entry.cr.saturating_add(cr);
            entry.msgs = entry.msgs.saturating_add(msgs);
            if !cwd.is_empty() && entry.best_cwd.as_ref().map(|(v, _)| tok > *v).unwrap_or(true) {
                entry.best_cwd = Some((tok, cwd));
            }
        };

        if let Some(s) = start_date {
            let iter = stmt
                .query_map(params![s, end_date], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1).unwrap_or_default(),
                        r.get::<_, Option<String>>(2).unwrap_or(None),
                        r.get::<_, i64>(3).unwrap_or(0).max(0) as u64,
                        r.get::<_, i64>(4).unwrap_or(0).max(0) as u64,
                        r.get::<_, i64>(5).unwrap_or(0).max(0) as u64,
                        r.get::<_, i64>(6).unwrap_or(0).max(0) as u64,
                        r.get::<_, i64>(7).unwrap_or(0).max(0) as u64,
                    ))
                })
                .map_err(|e| e.to_string())?;
            for r in iter.flatten() {
                process_row(r.0, r.1, r.2, r.3, r.4, r.5, r.6, r.7);
            }
        } else {
            let iter = stmt
                .query_map(params![end_date], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1).unwrap_or_default(),
                        r.get::<_, Option<String>>(2).unwrap_or(None),
                        r.get::<_, i64>(3).unwrap_or(0).max(0) as u64,
                        r.get::<_, i64>(4).unwrap_or(0).max(0) as u64,
                        r.get::<_, i64>(5).unwrap_or(0).max(0) as u64,
                        r.get::<_, i64>(6).unwrap_or(0).max(0) as u64,
                        r.get::<_, i64>(7).unwrap_or(0).max(0) as u64,
                    ))
                })
                .map_err(|e| e.to_string())?;
            for r in iter.flatten() {
                process_row(r.0, r.1, r.2, r.3, r.4, r.5, r.6, r.7);
            }
        }

        // Load lightweight file metadata (session_id, first_title, first_cwd, last_active_ts) in 1 pass
        let mut meta_map: HashMap<String, (String, String, Option<String>, i64)> =
            HashMap::with_capacity(by_file.len());
        {
            let mut mstmt = conn
                .prepare(
                    "SELECT file_path, session_id, COALESCE(first_title, ''), first_cwd, last_active_ts
                     FROM telemetry_claude_files",
                )
                .map_err(|e| e.to_string())?;
            let iter = mstmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2).unwrap_or_default(),
                        r.get::<_, Option<String>>(3).unwrap_or(None),
                        r.get::<_, i64>(4).unwrap_or(0),
                    ))
                })
                .map_err(|e| e.to_string())?;
            for r in iter.flatten() {
                if by_file.contains_key(&r.0) {
                    meta_map.insert(r.0, (r.1, r.2, r.3, r.4));
                }
            }
        }

        let mut all_rows: Vec<RawClaudeSessionRow> = Vec::with_capacity(by_file.len());
        for (fp, agg) in by_file {
            let tot = agg
                .inp
                .saturating_add(agg.outp)
                .saturating_add(agg.cc)
                .saturating_add(agg.cr);
            if tot == 0 {
                continue;
            }
            let Some((sid, raw_title, first_cwd, last_active_ts)) = meta_map.remove(&fp) else {
                continue;
            };
            let title = if raw_title.trim().is_empty() {
                format!("Claude 会话 {}", &sid[..sid.len().min(8)])
            } else {
                raw_title
            };
            let cwd = agg
                .best_cwd
                .map(|(_, c)| c)
                .or(first_cwd)
                .filter(|s| !s.trim().is_empty());
            all_rows.push(RawClaudeSessionRow {
                file_path: fp,
                session_id: sid,
                title,
                cwd,
                input_tokens: agg.inp,
                output_tokens: agg.outp,
                cache_creation_tokens: agg.cc,
                cache_read_tokens: agg.cr,
                messages: agg.msgs,
                last_active_ts,
            });
        }

        let total_scanned = all_rows.len().min(u32::MAX as usize) as u32;
        all_rows.sort_by(|a, b| {
            let ta = a.input_tokens + a.output_tokens + a.cache_creation_tokens + a.cache_read_tokens;
            let tb = b.input_tokens + b.output_tokens + b.cache_creation_tokens + b.cache_read_tokens;
            tb.cmp(&ta).then_with(|| b.last_active_ts.cmp(&a.last_active_ts))
        });
        if limit > 0 {
            all_rows.truncate(limit);
        }
        Ok((all_rows, total_scanned, earliest_seen))
    })
}

pub fn query_claude_session_cwd_map(db: &Database) -> Result<HashMap<String, String>, String> {
    db.with_read_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT session_id, first_cwd FROM telemetry_claude_files
                 WHERE first_cwd IS NOT NULL AND first_cwd != ''",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        let mut map = HashMap::new();
        for r in rows.flatten() {
            map.entry(r.0).or_insert(r.1);
        }
        Ok(map)
    })
}

pub fn lookup_claude_context_by_uuid(db: &Database, uuid: &str) -> Option<(u64, u64)> {
    let key = uuid.trim().to_ascii_lowercase();
    if key.is_empty() {
        return None;
    }
    db.with_read_conn(|conn| {
        let res = conn
            .query_row(
                "SELECT last_context_used, COALESCE(last_context_max, 200000)
                 FROM telemetry_claude_files
                 WHERE lower(session_id) = ?1 AND last_context_used IS NOT NULL
                 ORDER BY last_active_ts DESC
                 LIMIT 1",
                [&key],
                |r| Ok((r.get::<_, i64>(0)?.max(0) as u64, r.get::<_, i64>(1)?.max(0) as u64)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        Ok(res)
    })
    .ok()
    .flatten()
}

// ============================================================================
// Pillar 3: Lightweight Incremental Engine Sync (T3, Codex, AGY, cc-switch)
// ============================================================================

fn file_stamp_str(path: &Path) -> String {
    let meta_pair = |p: &Path| -> (u128, u64) {
        fs::metadata(p)
            .ok()
            .map(|m| {
                let ns = m
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                (ns, m.len())
            })
            .unwrap_or((0, 0))
    };
    let (m1, s1) = meta_pair(path);
    let wal = PathBuf::from(format!("{}-wal", path.to_string_lossy()));
    let (m2, s2) = meta_pair(&wal);
    format!("{m1}:{s1}:{m2}:{s2}")
}

fn table_exists_ro(conn: &Connection, table: &str) -> bool {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1 LIMIT 1",
        [table],
        |_| Ok(()),
    )
    .is_ok()
}

fn table_has_col_ro(conn: &Connection, table: &str, col: &str) -> bool {
    let sql = format!("PRAGMA table_info({table})");
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return false;
    };
    let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(1)) else {
        return false;
    };
    #[allow(clippy::let_and_return)]
    let found = rows.flatten().any(|c| c.eq_ignore_ascii_case(col));
    found
}

fn is_t3_subagent(thread_id: &str, payload: &Value, subagent_ids: &HashSet<String>) -> bool {
    if thread_id.starts_with("thread:subagent:") || subagent_ids.contains(thread_id) {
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
    {
        return !rel.eq_ignore_ascii_case("fork") && !rel.eq_ignore_ascii_case("branch");
    }
    true
}

/// Lightweight T3 sync: ZERO TCP probe, ZERO PATH scan, ZERO Claude JSONL tail disk reads!
pub fn sync_t3_threads_light(
    db: &Database,
    t3_home_override: Option<&str>,
    force_full: bool,
) -> Result<bool, String> {
    let _lock = LOCK_T3
        .lock()
        .map_err(|e| format!("T3 遥测锁失败: {e}"))?;

    let eff_override: Option<String> = t3_home_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            db.get_settings()
                .ok()
                .map(|s| s.t3code_home_path.trim().to_string())
                .filter(|s| !s.is_empty())
        });

    let t3_home = crate::t3code::resolve_t3_home(eff_override.as_deref());
    let t3_userdata = t3_home.join("userdata");
    let state_db = t3_userdata.join("statev2.sqlite");
    let home_key = t3_home.to_string_lossy().to_ascii_lowercase();
    let meta_key = format!("t3_fp:{home_key}");

    let t3_watched = WATCHED_T3.load(Ordering::Acquire)
        && watched_t3_dir()
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .as_ref()
            .is_some_and(|w| w == &t3_userdata);

    if !force_full
        && t3_watched
        && SYNCED_T3_ONCE.load(Ordering::Acquire)
        && !DIRTY_T3.load(Ordering::Acquire)
    {
        return Ok(false);
    }

    // Swap dirty flag BEFORE reading so concurrent T3 turns aren't swallowed!
    DIRTY_T3.swap(false, Ordering::AcqRel);

    if !state_db.is_file() {
        SYNCED_T3_ONCE.store(true, Ordering::Release);
        return Ok(false);
    }

    let fp = file_stamp_str(&state_db);
    let (prev_fp, prev_home, prev_deleted, prev_aux_wm) = db.with_read_conn(|conn| {
        Ok((
            get_meta(conn, &meta_key),
            get_meta(conn, "t3_active_home"),
            get_meta(conn, "t3_deleted_count")
                .and_then(|s| s.parse::<i64>().ok())
                .unwrap_or(-1),
            get_meta(conn, "t3_aux_wm").unwrap_or_default(),
        ))
    })?;
    let home_changed = prev_home.as_deref() != Some(home_key.as_str());
    let native_uuid_migrated = prev_aux_wm.split('|').any(|part| part == "nu:2");
    if !force_full
        && !home_changed
        && native_uuid_migrated
        && prev_fp.as_deref() == Some(fp.as_str())
    {
        SYNCED_T3_ONCE.store(true, Ordering::Release);
        return Ok(false);
    }

    let conn = Connection::open_with_flags(
        &state_db,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("只读打开 T3 statev2.sqlite 失败: {e}"))?;
    let _ = conn.execute_batch("PRAGMA busy_timeout = 3000; PRAGMA query_only = ON;");

    let v2_has_rows = table_exists_ro(&conn, "orchestration_v2_projection_threads")
        && conn
            .query_row(
                "SELECT COUNT(*) FROM orchestration_v2_projection_threads",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0)
            > 0;

    if !v2_has_rows {
        SYNCED_T3_ONCE.store(true, Ordering::Release);
        return Ok(false);
    }

    // Complete watermark check: catches soft-deletes (even paired with creates), archived/pinned/settled
    // flips, run status transitions, and provider_threads contextUsage changes!
    let (live_count, deleted_count, live_max_updated): (i64, i64, String) = conn
        .query_row(
            "SELECT
                SUM(CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END),
                SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END),
                COALESCE(MAX(CASE WHEN deleted_at IS NULL THEN updated_at END), '')
             FROM orchestration_v2_projection_threads",
            [],
            |r| {
                Ok((
                    r.get::<_, Option<i64>>(0)?.unwrap_or(0),
                    r.get::<_, Option<i64>>(1)?.unwrap_or(0),
                    r.get::<_, String>(2).unwrap_or_default(),
                ))
            },
        )
        .unwrap_or((0, 0, String::new()));

    let mut aux_parts: Vec<String> = Vec::with_capacity(4);
    if table_has_col_ro(&conn, "orchestration_v2_projection_threads", "archived_at") {
        let arch_cnt: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL AND archived_at IS NOT NULL",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        aux_parts.push(format!("a:{arch_cnt}"));
    }
    if table_exists_ro(&conn, "orchestration_v2_projection_runs") {
        let (rc, rm): (i64, String) = conn
            .query_row(
                "SELECT COUNT(*), COALESCE(MAX(COALESCE(updated_at, created_at)), '') FROM orchestration_v2_projection_runs",
                [],
                |r| Ok((r.get::<_, i64>(0).unwrap_or(0), r.get::<_, String>(1).unwrap_or_default())),
            )
            .unwrap_or((0, String::new()));
        aux_parts.push(format!("r:{rc}:{rm}"));
    }
    if table_exists_ro(&conn, "orchestration_v2_projection_provider_threads") {
        let (pc, pm): (i64, String) = conn
            .query_row(
                "SELECT COUNT(*), COALESCE(MAX(COALESCE(updated_at, '')), '') FROM orchestration_v2_projection_provider_threads",
                [],
                |r| Ok((r.get::<_, i64>(0).unwrap_or(0), r.get::<_, String>(1).unwrap_or_default())),
            )
            .unwrap_or((0, String::new()));
        aux_parts.push(format!("p:{pc}:{pm}"));
    }
    if table_exists_ro(&conn, "projection_projects") {
        let proj_cnt: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM projection_projects WHERE deleted_at IS NULL",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        aux_parts.push(format!("j:{proj_cnt}"));
    }
    let mut live_agy_turns_count: i64 = 0;
    if table_exists_ro(&conn, "orchestration_v2_projection_provider_turns") {
        let (tc, tm): (i64, String) = conn
            .query_row(
                "SELECT COUNT(*), COALESCE(MAX(COALESCE(completed_at, started_at, '')), '')
                 FROM orchestration_v2_projection_provider_turns
                 WHERE provider_turn_id LIKE '%antigravity%'",
                [],
                |r| Ok((r.get::<_, i64>(0).unwrap_or(0), r.get::<_, String>(1).unwrap_or_default())),
            )
            .unwrap_or((0, String::new()));
        live_agy_turns_count = tc;
        aux_parts.push(format!("t:{tc}:{tm}"));
    }
    aux_parts.push("nu:2".to_string());
    let live_aux_wm = aux_parts.join("|");

    let (cached_count, cached_max_updated, cached_agy_turns_count, cached_agy_max_completed) =
        db.with_read_conn(|rconn| {
            let c: i64 = rconn
                .query_row("SELECT COUNT(*) FROM telemetry_t3_threads", [], |r| r.get(0))
                .unwrap_or(0);
            let m: String = rconn
                .query_row(
                    "SELECT COALESCE(MAX(updated_at), '') FROM telemetry_t3_threads",
                    [],
                    |r| r.get(0),
                )
                .unwrap_or_default();
            let tc: i64 = rconn
                .query_row("SELECT COUNT(*) FROM telemetry_t3_agy_turns", [], |r| r.get(0))
                .unwrap_or(0);
            let tm: String = rconn
                .query_row(
                    "SELECT COALESCE(MAX(completed_at), '') FROM telemetry_t3_agy_turns",
                    [],
                    |r| r.get(0),
                )
                .unwrap_or_default();
            Ok((c, m, tc, tm))
        })?;

    let agy_turns_need_backfill = cached_agy_turns_count == 0 && live_agy_turns_count > 0;

    // Skip ONLY when home, live_count, deleted_count, max_updated, aux watermarks all match,
    // AND Antigravity turns table is already populated!
    if !force_full
        && !home_changed
        && !agy_turns_need_backfill
        && cached_count == live_count
        && prev_deleted == deleted_count
        && !cached_max_updated.is_empty()
        && cached_max_updated == live_max_updated
        && prev_aux_wm == live_aux_wm
    {
        let _ = db.with_conn(|wconn| set_meta(wconn, &meta_key, &fp));
        SYNCED_T3_ONCE.store(true, Ordering::Release);
        return Ok(false);
    }

    // Incremental mode ONLY when same T3 home, zero new soft-deletes, count non-decreasing,
    // and auxiliary thread metadata (`archived_at`, `runs`, `provider_threads`, `items`, `projects`)
    // did not mutate older threads behind `cached_max_updated`.
    let non_turn_wm = |wm: &str| -> String {
        wm.split('|')
            .filter(|part| !part.starts_with("t:"))
            .collect::<Vec<_>>()
            .join("|")
    };
    let prev_thread_aux = non_turn_wm(&prev_aux_wm);
    let live_thread_aux = non_turn_wm(&live_aux_wm);
    let incremental_since: Option<String> = if !force_full
        && !home_changed
        && cached_count > 0
        && live_count >= cached_count
        && prev_deleted == deleted_count
        && prev_thread_aux == live_thread_aux
        && !cached_max_updated.is_empty()
    {
        Some(cached_max_updated)
    } else {
        None
    };

    let mut project_map: HashMap<String, (String, String)> = HashMap::new();
    if table_exists_ro(&conn, "projection_projects") {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT project_id, title, workspace_root FROM projection_projects WHERE deleted_at IS NULL",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1).unwrap_or_default(),
                    r.get::<_, String>(2).unwrap_or_default(),
                ))
            }) {
                for (pid, title, ws) in rows.flatten() {
                    project_map.insert(pid, (title, normalize_display_path(&ws)));
                }
            }
        }
    }

    let mut latest_run_status: HashMap<String, String> = HashMap::new();
    if table_exists_ro(&conn, "orchestration_v2_projection_runs") {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT r.thread_id, r.status
             FROM orchestration_v2_projection_runs r
             INNER JOIN (
                 SELECT thread_id, MAX(ordinal) AS max_ord
                 FROM orchestration_v2_projection_runs
                 GROUP BY thread_id
             ) m ON r.thread_id = m.thread_id AND r.ordinal = m.max_ord",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            }) {
                for (tid, st) in rows.flatten() {
                    latest_run_status.insert(tid, st);
                }
            }
        }
    }

    let mut item_counts: HashMap<String, i64> = HashMap::new();
    if table_exists_ro(&conn, "orchestration_v2_projection_thread_item_counts") {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT thread_id, item_count FROM orchestration_v2_projection_thread_item_counts",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            }) {
                for (tid, cnt) in rows.flatten() {
                    item_counts.insert(tid, cnt);
                }
            }
        }
    }

    let mut subagents: HashSet<String> = HashSet::new();
    if table_exists_ro(&conn, "orchestration_v2_projection_subagents") {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT child_thread_id FROM orchestration_v2_projection_subagents WHERE child_thread_id IS NOT NULL",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                for tid in rows.flatten() {
                    subagents.insert(tid);
                }
            }
        }
    }

    #[derive(Clone)]
    struct PtCtx {
        pt_id: String,
        used: Option<u64>,
        max: Option<u64>,
        native_id: Option<String>,
        updated_at: String,
    }
    let mut pt_by_id: HashMap<String, PtCtx> = HashMap::new();
    let mut pt_latest: HashMap<String, PtCtx> = HashMap::new();
    if table_exists_ro(&conn, "orchestration_v2_projection_provider_threads") {
        let has_upd = table_has_col_ro(&conn, "orchestration_v2_projection_provider_threads", "updated_at");
        let sql = if has_upd {
            "SELECT provider_thread_id, thread_id, COALESCE(updated_at, ''), payload_json
             FROM orchestration_v2_projection_provider_threads WHERE thread_id IS NOT NULL"
        } else {
            "SELECT provider_thread_id, thread_id, '', payload_json
             FROM orchestration_v2_projection_provider_threads WHERE thread_id IS NOT NULL"
        };
        if let Ok(mut stmt) = conn.prepare(sql) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2).unwrap_or_default(),
                    r.get::<_, String>(3).unwrap_or_default(),
                ))
            }) {
                for (pt_id, tid, upd, pj) in rows.flatten() {
                    let v: Value = serde_json::from_str(&pj).unwrap_or(Value::Null);
                    let ctx = v.get("contextUsage");
                    let used = ctx.and_then(|c| c.get("usedTokens")).and_then(|x| x.as_u64());
                    let max = ctx.and_then(|c| c.get("maxTokens")).and_then(|x| x.as_u64());
                    let native_id = v
                        .get("nativeThreadRef")
                        .and_then(|n| n.get("nativeId"))
                        .and_then(|x| x.as_str())
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    let info = PtCtx {
                        pt_id: pt_id.clone(),
                        used,
                        max,
                        native_id,
                        updated_at: upd.clone(),
                    };
                    pt_by_id.insert(pt_id, info.clone());
                    let replace = match pt_latest.get(&tid) {
                        None => true,
                        Some(prev) => {
                            if !upd.is_empty() && !prev.updated_at.is_empty() {
                                upd > prev.updated_at
                                    || (upd == prev.updated_at && info.used.is_some() && prev.used.is_none())
                            } else {
                                info.used.is_some() && prev.used.is_none()
                            }
                        }
                    };
                    if replace {
                        pt_latest.insert(tid, info);
                    }
                }
            }
        }
    }

    struct RawT3Row {
        thread_id: String,
        project_id: String,
        project_title: String,
        workspace_root: String,
        title: String,
        provider: String,
        model: Option<String>,
        latest_run_status: String,
        is_running: bool,
        is_pinned: bool,
        is_archived: bool,
        is_settled: bool,
        is_subagent: bool,
        item_count: i64,
        updated_at: String,
        updated_ts: i64,
        active_pt: Option<String>,
        native_claude_uuid: Option<String>,
        ctx_used: Option<u64>,
        ctx_max: Option<u64>,
    }

    let mut rows_out: Vec<RawT3Row> = Vec::new();
    let thread_sql = if incremental_since.is_some() {
        "SELECT thread_id, project_id, title, default_provider, updated_at, archived_at, payload_json
         FROM orchestration_v2_projection_threads
         WHERE deleted_at IS NULL AND updated_at >= ?1"
    } else {
        "SELECT thread_id, project_id, title, default_provider, updated_at, archived_at, payload_json
         FROM orchestration_v2_projection_threads
         WHERE deleted_at IS NULL"
    };

    let mut stmt = conn.prepare(thread_sql).map_err(|e| e.to_string())?;
    #[allow(clippy::type_complexity)]
    let raw_tuples: Vec<(String, String, String, String, String, Option<String>, String)> =
        if let Some(ref since) = incremental_since {
            stmt.query_map([since], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2).unwrap_or_default(),
                    r.get::<_, String>(3).unwrap_or_default(),
                    r.get::<_, String>(4).unwrap_or_default(),
                    r.get::<_, Option<String>>(5).unwrap_or(None),
                    r.get::<_, String>(6).unwrap_or_default(),
                ))
            })
            .map_err(|e| e.to_string())?
            .flatten()
            .collect()
        } else {
            stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2).unwrap_or_default(),
                    r.get::<_, String>(3).unwrap_or_default(),
                    r.get::<_, String>(4).unwrap_or_default(),
                    r.get::<_, Option<String>>(5).unwrap_or(None),
                    r.get::<_, String>(6).unwrap_or_default(),
                ))
            })
            .map_err(|e| e.to_string())?
            .flatten()
            .collect()
        };

    for (tid, pid, title, def_prov, updated_at, archived_col, pj) in raw_tuples {
        let payload: Value = serde_json::from_str(&pj).unwrap_or(Value::Null);
        let pinned_at = payload.get("pinnedAt").and_then(|v| v.as_str());
        let settled_at = payload.get("settledAt").and_then(|v| v.as_str());
        let unsettled_at = payload.get("unsettledAt").and_then(|v| v.as_str());
        let archived_at = archived_col.as_deref().or_else(|| {
            payload.get("archivedAt").and_then(|v| v.as_str())
        });
        let model_sel = payload.get("modelSelection");
        let provider = model_sel
            .and_then(|m| m.get("instanceId").or_else(|| m.get("provider")))
            .and_then(|v| v.as_str())
            .unwrap_or(&def_prov)
            .to_string();
        let model = model_sel
            .and_then(|m| m.get("model"))
            .and_then(|v| v.as_str())
            .map(ToString::to_string);
        let run_st = latest_run_status
            .get(&tid)
            .cloned()
            .unwrap_or_else(|| "idle".to_string());
        let is_running = matches!(
            run_st.as_str(),
            "running" | "preparing" | "starting" | "queued" | "waiting"
        );
        let is_settled = match (settled_at, unsettled_at) {
            (Some(s), Some(u)) if !s.is_empty() && !u.is_empty() => s > u,
            (Some(s), _) => !s.is_empty(),
            _ => false,
        };
        let is_pinned = pinned_at.is_some_and(|s| !s.is_empty());
        let is_archived = archived_at.is_some_and(|s| !s.is_empty());
        let subagent = is_t3_subagent(&tid, &payload, &subagents);
        let (project_title, workspace_root) = project_map
            .get(&pid)
            .cloned()
            .unwrap_or_else(|| ("未知项目".to_string(), String::new()));
        let item_count = item_counts.get(&tid).copied().unwrap_or(0);
        let updated_ts = DateTime::parse_from_rfc3339(&updated_at)
            .map(|dt| dt.timestamp())
            .unwrap_or(0);
        let active_pt_hint = payload
            .get("activeProviderThreadId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty());
        let matched_pt = active_pt_hint
            .and_then(|pt| pt_by_id.get(pt))
            .or_else(|| pt_latest.get(&tid));
        let active_pt = active_pt_hint
            .map(ToString::to_string)
            .or_else(|| matched_pt.map(|m| m.pt_id.clone()));
        let ctx_used = matched_pt.and_then(|m| m.used);
        let ctx_max = matched_pt.and_then(|m| m.max);
        let is_claude = provider == "claudeAgent"
            || provider == "claude"
            || tid.starts_with("import:claudeAgent:");
        // Always persist `native_claude_uuid` for Claude threads even when `contextUsage.usedTokens`
        // is already present, so `cc-switch.db` session_id -> workspace_root backfill still resolves.
        let native_claude_uuid = if is_claude {
            tid.strip_prefix("import:claudeAgent:")
                .map(|s| s.to_ascii_lowercase())
                .or_else(|| {
                    matched_pt
                        .and_then(|m| m.native_id.as_ref())
                        .map(|s| s.to_ascii_lowercase())
                })
        } else {
            None
        };

        rows_out.push(RawT3Row {
            thread_id: tid,
            project_id: pid,
            project_title,
            workspace_root,
            title,
            provider,
            model,
            latest_run_status: run_st,
            is_running,
            is_pinned,
            is_archived,
            is_settled,
            is_subagent: subagent,
            item_count,
            updated_at,
            updated_ts,
            active_pt,
            native_claude_uuid,
            ctx_used,
            ctx_max,
        });
    }

    // Also extract per-turn exact Antigravity token usage from `orchestration_v2_projection_provider_turns`
    // (driver == 'antigravity' ONLY — claudeAgent and codex are already tracked via their native sources!).
    struct RawT3AgyTurn {
        turn_id: String,
        thread_id: String,
        workspace_root: String,
        completed_at: String,
        completed_ts: i64,
        input_tokens: u64,
        output_tokens: u64,
        cache_creation_tokens: u64,
        cache_read_tokens: u64,
    }
    let agy_turns_incremental_since: Option<String> = if !force_full
        && !home_changed
        && !agy_turns_need_backfill
        && prev_deleted == deleted_count
        && cached_agy_turns_count > 0
        && live_agy_turns_count >= cached_agy_turns_count
        && !cached_agy_max_completed.is_empty()
    {
        Some(cached_agy_max_completed)
    } else {
        None
    };

    let mut agy_turns_out: Vec<RawT3AgyTurn> = Vec::new();
    if table_exists_ro(&conn, "orchestration_v2_projection_provider_turns") && live_agy_turns_count > 0 {
        let mut active_thread_ids: HashSet<String> = HashSet::new();
        let mut thread_ws_map: HashMap<String, String> = HashMap::new();
        if let Ok(mut tstmt) = conn.prepare(
            "SELECT thread_id, project_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL",
        ) {
            if let Ok(trows) = tstmt.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1).unwrap_or_default()))
            }) {
                for (tid, pid) in trows.flatten() {
                    active_thread_ids.insert(tid.clone());
                    if let Some((_, ws)) = project_map.get(&pid) {
                        thread_ws_map.insert(tid, ws.clone());
                    }
                }
            }
        }

        let turns_sql = if agy_turns_incremental_since.is_some() {
            "SELECT provider_turn_id, thread_id, COALESCE(completed_at, started_at, ''), payload_json
             FROM orchestration_v2_projection_provider_turns
             WHERE provider_turn_id LIKE '%antigravity%'
               AND COALESCE(completed_at, started_at, '') >= ?1"
        } else {
            "SELECT provider_turn_id, thread_id, COALESCE(completed_at, started_at, ''), payload_json
             FROM orchestration_v2_projection_provider_turns
             WHERE provider_turn_id LIKE '%antigravity%'"
        };
        if let Ok(mut stmt) = conn.prepare(turns_sql) {
            let map_turn = |r: &rusqlite::Row<'_>| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2).unwrap_or_default(),
                    r.get::<_, String>(3).unwrap_or_default(),
                ))
            };
            let turn_tuples: Vec<(String, String, String, String)> =
                if let Some(ref since) = agy_turns_incremental_since {
                    stmt.query_map([since], map_turn)
                        .ok()
                        .map(|it| it.flatten().collect())
                        .unwrap_or_default()
                } else {
                    stmt.query_map([], map_turn)
                        .ok()
                        .map(|it| it.flatten().collect())
                        .unwrap_or_default()
                };
            for (turn_id, thread_id, completed_at, pj) in turn_tuples {
                if !active_thread_ids.is_empty() && !active_thread_ids.contains(&thread_id) {
                    continue;
                }
                if !has_bytes(pj.as_bytes(), b"\"turnTokenUsage\"") {
                    continue;
                }
                let Ok(v) = serde_json::from_str::<Value>(&pj) else {
                    continue;
                };
                // Double-check driver to guarantee zero double-counting with Claude/Codex
                let drv = v
                    .get("nativeTurnRef")
                    .and_then(|n| n.get("driver"))
                    .and_then(|d| d.as_str())
                    .unwrap_or("antigravity");
                if !drv.eq_ignore_ascii_case("antigravity") {
                    continue;
                }
                let Some(usage) = v.get("turnTokenUsage").and_then(|u| u.as_object()) else {
                    continue;
                };
                let raw_in = usage.get("inputTokens").and_then(|n| n.as_u64()).unwrap_or(0);
                let cached_in = usage
                    .get("cachedInputTokens")
                    .and_then(|n| n.as_u64())
                    .unwrap_or(0);
                let cache_create = usage
                    .get("cacheCreationTokens")
                    .and_then(|n| n.as_u64())
                    .unwrap_or(0);
                let out_tok = usage.get("outputTokens").and_then(|n| n.as_u64()).unwrap_or(0);
                if raw_in == 0 && out_tok == 0 && cache_create == 0 && cached_in == 0 {
                    continue;
                }
                // `inputTokens` already includes `cachedInputTokens`; decompose into non-cached + cache_read
                // so total = input + output + cache_creation + cache_read == raw_in + out_tok + cache_create!
                let non_cached_in = raw_in.saturating_sub(cached_in);
                let completed_ts = DateTime::parse_from_rfc3339(&completed_at)
                    .map(|d| d.timestamp())
                    .unwrap_or(0);
                let workspace_root = thread_ws_map.get(&thread_id).cloned().unwrap_or_default();
                agy_turns_out.push(RawT3AgyTurn {
                    turn_id,
                    thread_id,
                    workspace_root,
                    completed_at,
                    completed_ts,
                    input_tokens: non_cached_in,
                    output_tokens: out_tok,
                    cache_creation_tokens: cache_create,
                    cache_read_tokens: cached_in,
                });
            }
        }
    }

    db.with_conn(|wconn| {
        let tx = wconn.transaction().map_err(|e| e.to_string())?;
        if incremental_since.is_none() {
            tx.execute("DELETE FROM telemetry_t3_threads", [])
                .map_err(|e| e.to_string())?;
        }
        if agy_turns_incremental_since.is_none() {
            tx.execute("DELETE FROM telemetry_t3_agy_turns", [])
                .map_err(|e| e.to_string())?;
        }
        if !agy_turns_out.is_empty() {
            let mut tstmt = tx
                .prepare(
                    "INSERT INTO telemetry_t3_agy_turns (
                        turn_id, thread_id, workspace_root, completed_at, completed_ts,
                        input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens
                     ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
                     ON CONFLICT(turn_id) DO UPDATE SET
                        thread_id = excluded.thread_id,
                        workspace_root = excluded.workspace_root,
                        completed_at = excluded.completed_at,
                        completed_ts = excluded.completed_ts,
                        input_tokens = excluded.input_tokens,
                        output_tokens = excluded.output_tokens,
                        cache_creation_tokens = excluded.cache_creation_tokens,
                        cache_read_tokens = excluded.cache_read_tokens",
                )
                .map_err(|e| e.to_string())?;
            for t in agy_turns_out {
                tstmt
                    .execute(params![
                        &t.turn_id,
                        &t.thread_id,
                        &t.workspace_root,
                        &t.completed_at,
                        t.completed_ts,
                        t.input_tokens as i64,
                        t.output_tokens as i64,
                        t.cache_creation_tokens as i64,
                        t.cache_read_tokens as i64,
                    ])
                    .map_err(|e| e.to_string())?;
            }
        }
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO telemetry_t3_threads (
                        thread_id, project_id, project_title, workspace_root, title, provider, model,
                        latest_run_status, is_running, is_pinned, is_archived, is_settled, is_subagent,
                        item_count, updated_at, updated_ts, active_provider_thread_id,
                        native_claude_uuid, context_used_tokens, context_max_tokens
                     ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20)
                     ON CONFLICT(thread_id) DO UPDATE SET
                        project_id = excluded.project_id,
                        project_title = excluded.project_title,
                        workspace_root = excluded.workspace_root,
                        title = excluded.title,
                        provider = excluded.provider,
                        model = excluded.model,
                        latest_run_status = excluded.latest_run_status,
                        is_running = excluded.is_running,
                        is_pinned = excluded.is_pinned,
                        is_archived = excluded.is_archived,
                        is_settled = excluded.is_settled,
                        is_subagent = excluded.is_subagent,
                        item_count = excluded.item_count,
                        updated_at = excluded.updated_at,
                        updated_ts = excluded.updated_ts,
                        active_provider_thread_id = excluded.active_provider_thread_id,
                        native_claude_uuid = excluded.native_claude_uuid,
                        context_used_tokens = excluded.context_used_tokens,
                        context_max_tokens = excluded.context_max_tokens",
                )
                .map_err(|e| e.to_string())?;
            for r in rows_out {
                stmt.execute(params![
                    &r.thread_id,
                    &r.project_id,
                    &r.project_title,
                    &r.workspace_root,
                    &r.title,
                    &r.provider,
                    r.model.as_deref(),
                    &r.latest_run_status,
                    if r.is_running { 1i64 } else { 0i64 },
                    if r.is_pinned { 1i64 } else { 0i64 },
                    if r.is_archived { 1i64 } else { 0i64 },
                    if r.is_settled { 1i64 } else { 0i64 },
                    if r.is_subagent { 1i64 } else { 0i64 },
                    r.item_count,
                    &r.updated_at,
                    r.updated_ts,
                    r.active_pt.as_deref(),
                    r.native_claude_uuid.as_deref(),
                    r.ctx_used.map(|v| v as i64),
                    r.ctx_max.map(|v| v as i64),
                ])
                .map_err(|e| e.to_string())?;
            }
        }
        set_meta(&tx, &meta_key, &fp)?;
        set_meta(&tx, "t3_active_home", &home_key)?;
        set_meta(&tx, "t3_deleted_count", &deleted_count.to_string())?;
        set_meta(&tx, "t3_aux_wm", &live_aux_wm)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    })?;

    SYNCED_T3_ONCE.store(true, Ordering::Release);
    bump_telemetry_epoch();
    Ok(true)
}

pub fn query_t3_threads(
    db: &Database,
    min_sec: i64,
    max_sec_excl: i64,
    is_all_time: bool,
) -> Result<Vec<TelemetryT3Thread>, String> {
    let now_ts = Utc::now().timestamp();
    db.with_read_conn(|conn| {
        // Hash-join Claude context usage in Rust (~0.5 ms vs 2,138 ms correlated subquery!)
        let mut claude_ctx_map: HashMap<String, (u64, u64)> = HashMap::new();
        {
            let mut cstmt = conn
                .prepare(
                    "SELECT session_id, last_context_used, COALESCE(last_context_max, 200000)
                     FROM telemetry_claude_files
                     WHERE last_context_used IS NOT NULL
                     ORDER BY last_active_ts ASC",
                )
                .map_err(|e| e.to_string())?;
            let iter = cstmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1).unwrap_or(0).max(0) as u64,
                        r.get::<_, i64>(2).unwrap_or(200_000).max(0) as u64,
                    ))
                })
                .map_err(|e| e.to_string())?;
            for (sid, u, m) in iter.flatten() {
                claude_ctx_map.insert(sid.to_ascii_lowercase(), (u, m));
            }
        }

        let sql = if is_all_time {
            "SELECT thread_id, project_id, project_title, workspace_root, title,
                    provider, model, latest_run_status, is_running, is_pinned,
                    is_archived, is_settled, is_subagent, item_count,
                    updated_at, updated_ts, active_provider_thread_id,
                    native_claude_uuid, context_used_tokens, context_max_tokens
             FROM telemetry_t3_threads
             WHERE is_subagent = 0
             ORDER BY updated_ts DESC"
        } else {
            "SELECT thread_id, project_id, project_title, workspace_root, title,
                    provider, model, latest_run_status, is_running, is_pinned,
                    is_archived, is_settled, is_subagent, item_count,
                    updated_at, updated_ts, active_provider_thread_id,
                    native_claude_uuid, context_used_tokens, context_max_tokens
             FROM telemetry_t3_threads
             WHERE is_subagent = 0 AND updated_ts >= ?1 AND updated_ts < ?2
             ORDER BY updated_ts DESC"
        };

        let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
        let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<TelemetryT3Thread> {
            let updated_ts = r.get::<_, i64>(15).unwrap_or(0);
            let idle_days = if updated_ts > 0 {
                ((now_ts - updated_ts).max(0)) / 86_400
            } else {
                0
            };
            let native_uuid: Option<String> = r.get(17)?;
            let mut ctx_used = r.get::<_, Option<i64>>(18).unwrap_or(None).map(|v| v.max(0) as u64);
            let mut ctx_max = r.get::<_, Option<i64>>(19).unwrap_or(None).map(|v| v.max(0) as u64);
            if ctx_used.is_none() {
                if let Some(ref uuid) = native_uuid {
                    if let Some(&(u, m)) = claude_ctx_map.get(uuid) {
                        ctx_used = Some(u);
                        if ctx_max.is_none() {
                            ctx_max = Some(m);
                        }
                    }
                }
            }
            Ok(TelemetryT3Thread {
                thread_id: r.get(0)?,
                project_id: r.get(1)?,
                project_title: r.get(2)?,
                workspace_root: r.get(3)?,
                title: r.get(4)?,
                provider: r.get(5)?,
                model: r.get(6)?,
                latest_run_status: r.get(7)?,
                is_running: r.get::<_, i64>(8).unwrap_or(0) != 0,
                is_pinned: r.get::<_, i64>(9).unwrap_or(0) != 0,
                is_archived: r.get::<_, i64>(10).unwrap_or(0) != 0,
                is_settled: r.get::<_, i64>(11).unwrap_or(0) != 0,
                is_subagent: r.get::<_, i64>(12).unwrap_or(0) != 0,
                item_count: r.get::<_, i64>(13).unwrap_or(0),
                idle_days,
                updated_at: r.get(14)?,
                updated_ts,
                active_provider_thread_id: r.get(16)?,
                context_used_tokens: ctx_used,
                context_max_tokens: ctx_max,
            })
        };

        let mut out = Vec::new();
        if is_all_time {
            let iter = stmt.query_map([], map_row).map_err(|e| e.to_string())?;
            for r in iter.flatten() {
                out.push(r);
            }
        } else {
            let iter = stmt
                .query_map(params![min_sec, max_sec_excl], map_row)
                .map_err(|e| e.to_string())?;
            for r in iter.flatten() {
                out.push(r);
            }
        }
        Ok(out)
    })
}

pub fn query_t3_agy_turns(
    db: &Database,
    min_sec: i64,
    max_sec_excl: i64,
    is_all_time: bool,
) -> Result<Vec<TelemetryT3AgyTurn>, String> {
    db.with_read_conn(|conn| {
        let sql = if is_all_time {
            "SELECT thread_id, workspace_root, completed_ts,
                    input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens
             FROM telemetry_t3_agy_turns"
        } else {
            "SELECT thread_id, workspace_root, completed_ts,
                    input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens
             FROM telemetry_t3_agy_turns
             WHERE completed_ts >= ?1 AND completed_ts < ?2"
        };
        let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
        let map_row = |r: &rusqlite::Row<'_>| {
            Ok(TelemetryT3AgyTurn {
                thread_id: r.get(0)?,
                workspace_root: r.get::<_, String>(1).unwrap_or_default(),
                completed_ts: r.get::<_, i64>(2).unwrap_or(0),
                input_tokens: r.get::<_, i64>(3).unwrap_or(0).max(0) as u64,
                output_tokens: r.get::<_, i64>(4).unwrap_or(0).max(0) as u64,
                cache_creation_tokens: r.get::<_, i64>(5).unwrap_or(0).max(0) as u64,
                cache_read_tokens: r.get::<_, i64>(6).unwrap_or(0).max(0) as u64,
            })
        };
        let mut out = Vec::new();
        if is_all_time {
            let iter = stmt.query_map([], map_row).map_err(|e| e.to_string())?;
            for r in iter.flatten() {
                out.push(r);
            }
        } else {
            let iter = stmt
                .query_map(params![min_sec, max_sec_excl], map_row)
                .map_err(|e| e.to_string())?;
            for r in iter.flatten() {
                out.push(r);
            }
        }
        Ok(out)
    })
}

/// Pure read-only mapping from T3 session identifiers (`native_claude_uuid`,
/// `active_provider_thread_id`, `thread_id`) to `workspace_root` from `telemetry_t3_threads`.
pub fn query_t3_session_cwd_map(db: &Database) -> Result<HashMap<String, String>, String> {
    db.with_read_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT thread_id, active_provider_thread_id, native_claude_uuid, workspace_root
                 FROM telemetry_t3_threads
                 WHERE workspace_root != ''
                 ORDER BY updated_ts DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut out = HashMap::new();
        for (tid, active_pt, native_id, ws) in rows.flatten() {
            let ws = ws.trim();
            if ws.is_empty() {
                continue;
            }
            if let Some(nid) = native_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                out.entry(nid.to_string()).or_insert_with(|| ws.to_string());
            }
            if let Some(pt) = active_pt
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                out.entry(pt.to_string()).or_insert_with(|| ws.to_string());
            }
            let tid = tid.trim();
            if !tid.is_empty() {
                out.entry(tid.to_string()).or_insert_with(|| ws.to_string());
            }
        }
        Ok(out)
    })
}

pub fn sync_codex_sessions(db: &Database, force_full: bool) -> Result<bool, String> {
    let _lock = LOCK_CODEX
        .lock()
        .map_err(|e| format!("Codex 遥测锁失败: {e}"))?;
    if !force_full
        && WATCHED_CODEX.load(Ordering::Acquire)
        && SYNCED_CODEX_ONCE.load(Ordering::Acquire)
        && !DIRTY_CODEX.load(Ordering::Acquire)
    {
        return Ok(false);
    }

    DIRTY_CODEX.swap(false, Ordering::AcqRel);

    let codex_home = codex::codex_home_dir();
    if !codex_home.is_dir() {
        SYNCED_CODEX_ONCE.store(true, Ordering::Release);
        return Ok(false);
    }

    let idx_fp = file_stamp_str(&codex_home.join("session_index.jsonl"));
    let state_fp = codex::find_latest_codex_state_db_pub(&codex_home)
        .map(|p| format!("{}:{}", p.to_string_lossy(), file_stamp_str(&p)))
        .unwrap_or_default();
    let sessions_dir_fp = file_stamp_str(&codex_home.join("sessions"));
    let fp = format!("{state_fp}|{idx_fp}|{sessions_dir_fp}");
    let prev_fp = db.with_read_conn(|conn| Ok(get_meta(conn, "codex_fp")))?;
    if !force_full && prev_fp.as_deref() == Some(fp.as_str()) {
        SYNCED_CODEX_ONCE.store(true, Ordering::Release);
        return Ok(false);
    }

    // Do NOT wipe cached Codex rows on transient SQLite lock/read error!
    let sessions = match codex::list_codex_sessions(true) {
        Ok(s) => s,
        Err(_) => {
            DIRTY_CODEX.store(true, Ordering::Release);
            return Ok(false);
        }
    };
    db.with_conn(|conn| {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM telemetry_codex_sessions", [])
            .map_err(|e| e.to_string())?;
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO telemetry_codex_sessions (
                        session_id, name, preview, cwd, model, git_branch,
                        archived, is_pinned, tokens_used, updated_at, updated_ts, rollout_path
                     ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
                )
                .map_err(|e| e.to_string())?;
            for s in sessions {
                stmt.execute(params![
                    &s.id,
                    &s.name,
                    &s.preview,
                    s.cwd.as_deref(),
                    s.model.as_deref(),
                    s.git_branch.as_deref(),
                    if s.archived { 1i64 } else { 0i64 },
                    if s.is_pinned { 1i64 } else { 0i64 },
                    s.tokens_used as i64,
                    s.updated_at.as_deref(),
                    s.updated_ts.unwrap_or(0),
                    s.rollout_path.as_deref(),
                ])
                .map_err(|e| e.to_string())?;
            }
        }
        set_meta(&tx, "codex_fp", &fp)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    })?;

    SYNCED_CODEX_ONCE.store(true, Ordering::Release);
    bump_telemetry_epoch();
    Ok(true)
}

pub fn query_codex_sessions(
    db: &Database,
    include_archived: bool,
) -> Result<Vec<CodexSessionEntry>, String> {
    db.with_read_conn(|conn| {
        let sql = if include_archived {
            "SELECT session_id, name, preview, cwd, model, git_branch,
                    archived, is_pinned, tokens_used, updated_at, updated_ts, rollout_path
             FROM telemetry_codex_sessions
             ORDER BY is_pinned DESC, updated_ts DESC"
        } else {
            "SELECT session_id, name, preview, cwd, model, git_branch,
                    archived, is_pinned, tokens_used, updated_at, updated_ts, rollout_path
             FROM telemetry_codex_sessions
             WHERE archived = 0
             ORDER BY is_pinned DESC, updated_ts DESC"
        };
        let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                let ts = r.get::<_, i64>(10).unwrap_or(0);
                Ok(CodexSessionEntry {
            is_running: false,
                    id: r.get(0)?,
                    name: r.get(1)?,
                    preview: r.get(2)?,
                    cwd: r.get(3)?,
                    model: r.get(4)?,
                    git_branch: r.get(5)?,
                    archived: r.get::<_, i64>(6).unwrap_or(0) != 0,
                    is_pinned: r.get::<_, i64>(7).unwrap_or(0) != 0,
                    tokens_used: r.get::<_, i64>(8).unwrap_or(0).max(0) as u64,
                    updated_at: r.get(9)?,
                    updated_ts: if ts > 0 { Some(ts) } else { None },
                    rollout_path: r.get(11)?,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows.flatten() {
            out.push(r);
        }
        Ok(out)
    })
}

pub fn sync_agy_sessions(db: &Database, force_full: bool) -> Result<bool, String> {
    let _lock = LOCK_AGY
        .lock()
        .map_err(|e| format!("AGY 遥测锁失败: {e}"))?;
    if !force_full
        && WATCHED_AGY.load(Ordering::Acquire)
        && SYNCED_AGY_ONCE.load(Ordering::Acquire)
        && !DIRTY_AGY.load(Ordering::Acquire)
    {
        return Ok(false);
    }

    DIRTY_AGY.swap(false, Ordering::AcqRel);

    let Some(home) = crate::claude_config::home_dir() else {
        return Ok(false);
    };
    let cli_db = home
        .join(".gemini")
        .join("antigravity-cli")
        .join("conversation_summaries.db");
    let desk_db = home
        .join(".gemini")
        .join("antigravity")
        .join("conversation_summaries.db");
    let fp = format!("{}|{}", file_stamp_str(&cli_db), file_stamp_str(&desk_db));
    let prev_fp = db.with_read_conn(|conn| Ok(get_meta(conn, "agy_fp")))?;
    if !force_full && prev_fp.as_deref() == Some(fp.as_str()) {
        SYNCED_AGY_ONCE.store(true, Ordering::Release);
        return Ok(false);
    }

    let sessions = antigravity::list_agy_sessions(true);
    db.with_conn(|conn| {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM telemetry_agy_sessions", [])
            .map_err(|e| e.to_string())?;
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO telemetry_agy_sessions (
                        session_id, short_id, name, preview, cwd, workspaces_json,
                        state, step_count, updated_ts, source_app, is_pinned, note
                     ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
                )
                .map_err(|e| e.to_string())?;
            for s in sessions {
                let ws_json =
                    serde_json::to_string(&s.workspaces).unwrap_or_else(|_| "[]".to_string());
                stmt.execute(params![
                    &s.id,
                    &s.short_id,
                    &s.name,
                    &s.preview,
                    s.cwd.as_deref(),
                    &ws_json,
                    &s.state,
                    s.step_count as i64,
                    s.updated_ts.unwrap_or(0),
                    &s.source_app,
                    if s.is_pinned { 1i64 } else { 0i64 },
                    s.note.as_deref(),
                ])
                .map_err(|e| e.to_string())?;
            }
        }
        set_meta(&tx, "agy_fp", &fp)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    })?;

    SYNCED_AGY_ONCE.store(true, Ordering::Release);
    bump_telemetry_epoch();
    Ok(true)
}

pub fn query_agy_sessions(db: &Database) -> Result<Vec<AgySessionEntry>, String> {
    db.with_read_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT s.session_id, s.short_id, s.name, s.preview, s.cwd, s.workspaces_json,
                        s.state, s.step_count, s.updated_ts, s.source_app,
                        COALESCE(m.pinned, s.is_pinned),
                        COALESCE(m.note, s.note)
                 FROM telemetry_agy_sessions s
                 LEFT JOIN agy_session_meta m ON m.conversation_id = s.session_id
                 ORDER BY s.updated_ts DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                let ws_raw: String = r.get(5).unwrap_or_else(|_| "[]".to_string());
                let workspaces: Vec<String> = serde_json::from_str(&ws_raw).unwrap_or_default();
                let ts = r.get::<_, i64>(8).unwrap_or(0);
                let updated_at = if ts > 0 {
                    DateTime::<Utc>::from_timestamp(ts, 0).map(|d| d.to_rfc3339())
                } else {
                    None
                };
                let state: String = r.get(6).unwrap_or_else(|_| "idle".to_string());
                let is_live = matches!(state.as_str(), "working" | "blocked");
                Ok(AgySessionEntry {
            is_archived: false,
                    id: r.get(0)?,
                    short_id: r.get(1)?,
                    name: r.get(2)?,
                    preview: r.get(3)?,
                    cwd: r.get(4)?,
                    workspaces,
                    raw_status: state.clone(),
                    state,
                    is_live,
                    step_count: r.get::<_, i64>(7).unwrap_or(0).max(0) as u32,
                    updated_ts: if ts > 0 { Some(ts) } else { None },
                    updated_at,
                    source_app: r.get(9)?,
                    is_pinned: r.get::<_, i64>(10).unwrap_or(0) != 0,
                    note: r.get(11)?,
                    is_unread: false,
                    parent_conversation_id: None,
                    spawner_conversation_id: None,
                    nesting_depth: 0,
                    agent_name: None,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows.flatten() {
            out.push(r);
        }
        Ok(out)
    })
}

/// Upsert an online snapshot of Orca sessions into ULTE `telemetry_orca_sessions`,
/// preserving any previously cached `cached_excerpt` when incoming excerpt is empty.
pub fn upsert_orca_sessions_snapshot(
    db: &Database,
    rows: &[crate::orca::TelemetryOrcaSessionRow],
) -> Result<usize, String> {
    let _lock = LOCK_ORCA
        .lock()
        .map_err(|e| format!("Orca 遥测锁失败: {e}"))?;
    use std::hash::{DefaultHasher, Hash, Hasher};
    let fingerprint = |row: &crate::orca::TelemetryOrcaSessionRow| {
        let mut h = DefaultHasher::new();
        row.hash(&mut h);
        h.finish()
    };
    // Compare against persisted rows so a new CLI process, a restore or an ULTE reset
    // cannot invalidate the gate. Normalize fields preserved by the UPSERT first.
    let mut persisted: HashMap<_, _> = read_orca_sessions_snapshot(db)?
        .into_iter().map(|r| (r.orca_session_id.clone(), r)).collect();
    let mut changed = Vec::new();
    let mut heartbeat = Vec::new();
    for row in rows {
        if let Some(old) = persisted.get_mut(&row.orca_session_id) {
            let mut next = row.clone();
            next.repo_path = next.repo_path.or_else(|| old.repo_path.clone());
            next.parent_worktree_id = next
                .parent_worktree_id
                .or_else(|| old.parent_worktree_id.clone());
            next.pane_key = next.pane_key.or_else(|| old.pane_key.clone());
            next.parent_pane_key = next.parent_pane_key.or_else(|| old.parent_pane_key.clone());
            if next.cached_excerpt.is_empty() {
                next.cached_excerpt.clone_from(&old.cached_excerpt);
            }
            next.updated_ts = next.updated_ts.max(old.updated_ts);
            next.last_seen_ts = old.last_seen_ts;
            if fingerprint(&next) == fingerprint(old) && &next == old {
                if row.last_seen_ts.saturating_sub(old.last_seen_ts) >= 600 {
                    heartbeat.push(row);
                }
                continue;
            }
        }
        changed.push(row);
    }
    if changed.is_empty() && heartbeat.is_empty() {
        SYNCED_ORCA_ONCE.store(true, Ordering::Release);
        return Ok(0);
    }
    let count = db.with_conn(|conn| {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let mut upserted = 0usize;
        for r in heartbeat {
            tx.execute("UPDATE telemetry_orca_sessions SET last_seen_ts=?1 WHERE orca_session_id=?2",
                params![r.last_seen_ts, r.orca_session_id]).map_err(|e| e.to_string())?;
        }
        for r in changed {
            tx.execute(
                "INSERT INTO telemetry_orca_sessions (
                    orca_session_id, kind, sub_agent, repo_id, repo_name, repo_path,
                    worktree_id, worktree_path, worktree_name, workspace_kind, bot_name, branch,
                    is_main_worktree, is_worktree_archived, title, prompt,
                    last_assistant_message, state, outcome, unread, is_pinned,
                    updated_ts, last_seen_ts, cached_excerpt,
                    parent_worktree_id, pane_key, parent_pane_key
                 ) VALUES (
                    ?1, ?2, ?3, ?4, ?5, ?6,
                    ?7, ?8, ?9, ?10, ?11, ?12,
                    ?13, ?14, ?15, ?16,
                    ?17, ?18, ?19, ?20, ?21,
                    ?22, ?23, ?24,
                    ?25, ?26, ?27
                 )
                 ON CONFLICT(orca_session_id) DO UPDATE SET
                    kind = excluded.kind,
                    sub_agent = excluded.sub_agent,
                    repo_id = excluded.repo_id,
                    repo_name = excluded.repo_name,
                    repo_path = COALESCE(excluded.repo_path, telemetry_orca_sessions.repo_path),
                    worktree_id = excluded.worktree_id,
                    worktree_path = excluded.worktree_path,
                    worktree_name = excluded.worktree_name,
                    workspace_kind = excluded.workspace_kind,
                    bot_name = excluded.bot_name,
                    branch = excluded.branch,
                    is_main_worktree = excluded.is_main_worktree,
                    is_worktree_archived = excluded.is_worktree_archived,
                    title = excluded.title,
                    prompt = excluded.prompt,
                    last_assistant_message = excluded.last_assistant_message,
                    state = excluded.state,
                    outcome = excluded.outcome,
                    unread = excluded.unread,
                    is_pinned = excluded.is_pinned,
                    updated_ts = MAX(excluded.updated_ts, telemetry_orca_sessions.updated_ts),
                    last_seen_ts = excluded.last_seen_ts,
                    cached_excerpt = CASE
                        WHEN excluded.cached_excerpt != '' THEN excluded.cached_excerpt
                        ELSE telemetry_orca_sessions.cached_excerpt
                    END,
                    parent_worktree_id = COALESCE(excluded.parent_worktree_id, telemetry_orca_sessions.parent_worktree_id),
                    pane_key = COALESCE(excluded.pane_key, telemetry_orca_sessions.pane_key),
                    parent_pane_key = COALESCE(excluded.parent_pane_key, telemetry_orca_sessions.parent_pane_key)",
                params![
                    r.orca_session_id,
                    r.kind,
                    r.sub_agent,
                    r.repo_id,
                    r.repo_name,
                    r.repo_path,
                    r.worktree_id,
                    r.worktree_path,
                    r.worktree_name,
                    r.workspace_kind,
                    r.bot_name,
                    r.branch,
                    if r.is_main_worktree { 1 } else { 0 },
                    if r.is_worktree_archived { 1 } else { 0 },
                    r.title,
                    r.prompt,
                    r.last_assistant_message,
                    r.state,
                    r.outcome,
                    if r.unread { 1 } else { 0 },
                    if r.is_pinned { 1 } else { 0 },
                    r.updated_ts,
                    r.last_seen_ts,
                    r.cached_excerpt,
                    r.parent_worktree_id,
                    r.pane_key,
                    r.parent_pane_key,
                ],
            )
            .map_err(|e| e.to_string())?;
            upserted += 1;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(upserted)
    })?;
    SYNCED_ORCA_ONCE.store(true, Ordering::Release);
    if count > 0 {
        TELEMETRY_EPOCH.fetch_add(1, Ordering::AcqRel);
    }
    Ok(count)
}

pub fn update_orca_session_cached_excerpt(
    db: &Database,
    orca_session_id: &str,
    excerpt: &str,
) -> Result<(), String> {
    let _lock = LOCK_ORCA
        .lock()
        .map_err(|e| format!("Orca 遥测锁失败: {e}"))?;
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE telemetry_orca_sessions SET cached_excerpt = ?1 WHERE orca_session_id = ?2",
            params![excerpt, orca_session_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })
}

pub fn read_orca_cached_excerpts(db: &Database) -> Result<HashMap<String, String>, String> {
    db.with_read_conn(|conn| {
        let mut stmt = conn
            .prepare("SELECT orca_session_id, cached_excerpt FROM telemetry_orca_sessions WHERE cached_excerpt != ''")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        let mut map = HashMap::new();
        for row in rows.flatten() {
            map.insert(row.0, row.1);
        }
        Ok(map)
    })
}

fn map_orca_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<crate::orca::TelemetryOrcaSessionRow> {
    Ok(crate::orca::TelemetryOrcaSessionRow {
        orca_session_id: r.get(0)?,
        kind: r.get(1)?,
        sub_agent: r.get(2)?,
        repo_id: r.get(3)?,
        repo_name: r.get(4)?,
        repo_path: r.get(5)?,
        worktree_id: r.get(6)?,
        worktree_path: r.get(7)?,
        worktree_name: r.get(8)?,
        workspace_kind: r.get::<_, Option<String>>(9)?.unwrap_or_else(|| "git".into()),
        bot_name: r.get(10)?,
        branch: r.get(11)?,
        is_main_worktree: r.get::<_, i64>(12).unwrap_or(1) != 0,
        is_worktree_archived: r.get::<_, i64>(13).unwrap_or(0) != 0,
        title: r.get(14)?,
        prompt: r.get(15)?,
        last_assistant_message: r.get(16)?,
        state: r.get(17)?,
        outcome: r.get(18)?,
        unread: r.get::<_, i64>(19).unwrap_or(0) != 0,
        is_pinned: r.get::<_, i64>(20).unwrap_or(0) != 0,
        updated_ts: r.get(21)?,
        last_seen_ts: r.get(22)?,
        cached_excerpt: r.get(23)?,
        parent_worktree_id: r.get(24).unwrap_or(None),
        pane_key: r.get(25).unwrap_or(None),
        parent_pane_key: r.get(26).unwrap_or(None),
    })
}

pub fn read_orca_sessions_snapshot(
    db: &Database,
) -> Result<Vec<crate::orca::TelemetryOrcaSessionRow>, String> {
    db.with_read_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT orca_session_id, kind, sub_agent, repo_id, repo_name, repo_path,
                        worktree_id, worktree_path, worktree_name, workspace_kind, bot_name, branch,
                        is_main_worktree, is_worktree_archived, title, prompt,
                        last_assistant_message, state, outcome, unread, is_pinned,
                        updated_ts, last_seen_ts, cached_excerpt,
                        parent_worktree_id, pane_key, parent_pane_key
                 FROM telemetry_orca_sessions
                 ORDER BY updated_ts DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], map_orca_row)
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows.flatten() {
            out.push(r);
        }
        Ok(out)
    })
}

pub fn read_orca_session_by_id(
    db: &Database,
    orca_session_id: &str,
) -> Result<Option<crate::orca::TelemetryOrcaSessionRow>, String> {
    db.with_read_conn(|conn| {
        conn.query_row(
            "SELECT orca_session_id, kind, sub_agent, repo_id, repo_name, repo_path,
                    worktree_id, worktree_path, worktree_name, workspace_kind, bot_name, branch,
                    is_main_worktree, is_worktree_archived, title, prompt,
                    last_assistant_message, state, outcome, unread, is_pinned,
                    updated_ts, last_seen_ts, cached_excerpt,
                    parent_worktree_id, pane_key, parent_pane_key
             FROM telemetry_orca_sessions
             WHERE orca_session_id = ?1",
            [orca_session_id],
            map_orca_row,
        )
        .optional()
        .map_err(|e| e.to_string())
    })
}

/// Incremental `cc-switch.db` proxy_request_logs hourly rollup sync (`WHERE rowid > last_rowid`),
/// serialized by `LOCK_CC_SWITCH` and guarded against rolling retention (`MIN(rowid)` advancement).
pub fn sync_cc_switch_hourly(
    db: &Database,
    cc_switch_db: &Path,
    force_full: bool,
) -> Result<bool, String> {
    if !cc_switch_db.is_file() {
        return Ok(false);
    }
    let _lock = LOCK_CC_SWITCH
        .lock()
        .map_err(|e| format!("cc-switch 遥测锁失败: {e}"))?;
    let zone = timezone_key();
    let tz_unchanged = last_cc_switch_tz()
        .lock()
        .map(|g| g.as_str() == zone.as_str())
        .unwrap_or(false);

    if !force_full
        && WATCHED_CC_SWITCH.load(Ordering::Acquire)
        && tz_unchanged
        && SYNCED_CC_SWITCH_ONCE.load(Ordering::Acquire)
        && !DIRTY_CC_SWITCH.load(Ordering::Acquire)
    {
        return Ok(false);
    }

    DIRTY_CC_SWITCH.swap(false, Ordering::AcqRel);

    let fp = file_stamp_str(cc_switch_db);
    const CC_SWITCH_HOURLY_SCHEMA_VERSION: &str = "v3-semantics-fix";
    let (prev_fp, prev_rowid, prev_min_rowid, prev_zone, prev_ver) = db.with_read_conn(|conn| {
        Ok((
            get_meta(conn, "cc_switch_fp"),
            get_meta(conn, "cc_switch_last_rowid")
                .and_then(|s| s.parse::<i64>().ok())
                .unwrap_or(0),
            get_meta(conn, "cc_switch_min_rowid")
                .and_then(|s| s.parse::<i64>().ok())
                .unwrap_or(0),
            get_meta(conn, "cc_switch_tz"),
            get_meta(conn, "cc_switch_hourly_ver"),
        ))
    })?;

    let ver_matches = prev_ver.as_deref() == Some(CC_SWITCH_HOURLY_SCHEMA_VERSION);
    if !force_full
        && ver_matches
        && prev_fp.as_deref() == Some(fp.as_str())
        && prev_zone.as_deref() == Some(zone.as_str())
    {
        if let Ok(mut tz) = last_cc_switch_tz().lock() {
            *tz = zone;
        }
        SYNCED_CC_SWITCH_ONCE.store(true, Ordering::Release);
        return Ok(false);
    }

    let conn = Connection::open_with_flags(
        cc_switch_db,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("只读打开 cc-switch.db 失败: {e}"))?;
    let _ = conn.busy_timeout(Duration::from_millis(2000));

    let (min_rowid, max_rowid): (i64, i64) = conn
        .query_row(
            "SELECT COALESCE(MIN(rowid), 0), COALESCE(MAX(rowid), 0) FROM proxy_request_logs",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap_or((0, 0));

    // Rolling retention deletes old rows into `usage_daily_rollups`, advancing `MIN(rowid)` without
    // lowering `MAX(rowid)`. Trigger full reset whenever `min_rowid > prev_min_rowid` or schema
    // version changes (e.g. backfilling real `cost_usd` from TEXT columns) to keep cache exact.
    let full_reset = force_full
        || !ver_matches
        || prev_zone.as_deref() != Some(zone.as_str())
        || max_rowid < prev_rowid
        || (prev_min_rowid > 0 && min_rowid > prev_min_rowid);
    let since_rowid = if full_reset { 0 } else { prev_rowid };

    if !full_reset && max_rowid == prev_rowid {
        db.with_conn(|wconn| {
            set_meta(wconn, "cc_switch_fp", &fp)?;
            set_meta(wconn, "cc_switch_hourly_ver", CC_SWITCH_HOURLY_SCHEMA_VERSION)?;
            if prev_min_rowid == 0 && min_rowid > 0 {
                set_meta(wconn, "cc_switch_min_rowid", &min_rowid.to_string())?;
            }
            Ok(())
        })?;
        if let Ok(mut tz) = last_cc_switch_tz().lock() {
            *tz = zone;
        }
        SYNCED_CC_SWITCH_ONCE.store(true, Ordering::Release);
        return Ok(false);
    }

    let has_cost = table_has_col_ro(&conn, "proxy_request_logs", "total_cost_usd");
    let has_sem = table_has_col_ro(&conn, "proxy_request_logs", "input_token_semantics");
    let cost_expr = if has_cost {
        "CAST(COALESCE(total_cost_usd, 0.0) AS REAL)"
    } else {
        "0.0"
    };
    let sem_expr = if has_sem {
        "COALESCE(input_token_semantics, 0)"
    } else {
        "0"
    };
    let sql = format!(
        "SELECT rowid, created_at, app_type, COALESCE(session_id, ''),
                COALESCE(input_tokens, 0), COALESCE(output_tokens, 0),
                COALESCE(cache_creation_tokens, 0), COALESCE(cache_read_tokens, 0),
                {cost_expr}, {sem_expr}
         FROM proxy_request_logs
         WHERE rowid > ?1
           AND ((COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)
                 + COALESCE(cache_creation_tokens, 0) + COALESCE(cache_read_tokens, 0)) > 0
                OR (status_code >= 200 AND status_code < 300))"
    );

    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let mut rows = stmt.query([since_rowid]).map_err(|e| e.to_string())?;

    // Aggregate delta rows in memory before a single SQLite write transaction
    #[allow(clippy::type_complexity)]
    let mut agg: BTreeMap<(String, String, String), (String, u64, u64, u64, u64, f64, u64)> =
        BTreeMap::new();
    let mut highest_seen = since_rowid;

    while let Some(r) = rows.next().map_err(|e| e.to_string())? {
        let rid: i64 = r.get(0).unwrap_or(0);
        if rid > highest_seen {
            highest_seen = rid;
        }
        let ts: i64 = r.get(1).unwrap_or(0);
        let raw_app: String = r.get(2).unwrap_or_default();
        let sid: String = r.get(3).unwrap_or_default();
        let raw_inp = r.get::<_, i64>(4).unwrap_or(0).max(0) as u64;
        let outp = r.get::<_, i64>(5).unwrap_or(0).max(0) as u64;
        let cc = r.get::<_, i64>(6).unwrap_or(0).max(0) as u64;
        let cr = r.get::<_, i64>(7).unwrap_or(0).max(0) as u64;
        let raw_cost = r.get::<_, f64>(8).unwrap_or(0.0);
        let sem = r.get::<_, i64>(9).unwrap_or(0);
        let inp = crate::token_usage_series::normalize_cc_switch_input_tokens(
            &raw_app, raw_inp, cc, cr, sem,
        );
        let cost = if raw_cost.is_finite() {
            raw_cost.max(0.0)
        } else {
            0.0
        };

        let Some(dt) = Local.timestamp_opt(ts, 0).single() else {
            continue;
        };
        let date = dt.format("%Y-%m-%d").to_string();
        let hour_bucket = dt.format("%Y-%m-%d %H:00").to_string();
        let app_bucket = crate::token_usage_series::normalize_app_bucket(&raw_app).to_string();

        let e = agg
            .entry((hour_bucket, app_bucket, sid))
            .or_insert_with(|| (date, 0, 0, 0, 0, 0.0, 0));
        e.1 = e.1.saturating_add(inp);
        e.2 = e.2.saturating_add(outp);
        e.3 = e.3.saturating_add(cc);
        e.4 = e.4.saturating_add(cr);
        e.5 += cost;
        e.6 += 1;
    }

    let final_rowid = max_rowid.max(highest_seen);
    db.with_conn(|wconn| {
        let tx = wconn.transaction().map_err(|e| e.to_string())?;
        if full_reset {
            tx.execute("DELETE FROM telemetry_cc_switch_hourly", [])
                .map_err(|e| e.to_string())?;
        }
        {
            let mut ins = tx
                .prepare(
                    "INSERT INTO telemetry_cc_switch_hourly (
                        hour_bucket, date, app_type, session_id,
                        input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens,
                        cost_usd, req_count
                     ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
                     ON CONFLICT(hour_bucket, app_type, session_id) DO UPDATE SET
                        input_tokens = telemetry_cc_switch_hourly.input_tokens + excluded.input_tokens,
                        output_tokens = telemetry_cc_switch_hourly.output_tokens + excluded.output_tokens,
                        cache_creation_tokens = telemetry_cc_switch_hourly.cache_creation_tokens + excluded.cache_creation_tokens,
                        cache_read_tokens = telemetry_cc_switch_hourly.cache_read_tokens + excluded.cache_read_tokens,
                        cost_usd = telemetry_cc_switch_hourly.cost_usd + excluded.cost_usd,
                        req_count = telemetry_cc_switch_hourly.req_count + excluded.req_count",
                )
                .map_err(|e| e.to_string())?;
            for ((hour_bucket, app_type, session_id), (date, inp, outp, cc, cr, cost, cnt)) in agg {
                ins.execute(params![
                    &hour_bucket,
                    &date,
                    &app_type,
                    &session_id,
                    inp as i64,
                    outp as i64,
                    cc as i64,
                    cr as i64,
                    cost,
                    cnt as i64,
                ])
                .map_err(|e| e.to_string())?;
            }
        }
        set_meta(&tx, "cc_switch_fp", &fp)?;
        set_meta(&tx, "cc_switch_last_rowid", &final_rowid.to_string())?;
        set_meta(&tx, "cc_switch_min_rowid", &min_rowid.to_string())?;
        set_meta(&tx, "cc_switch_tz", &zone)?;
        set_meta(&tx, "cc_switch_hourly_ver", CC_SWITCH_HOURLY_SCHEMA_VERSION)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    })?;

    if let Ok(mut tz) = last_cc_switch_tz().lock() {
        *tz = zone;
    }
    SYNCED_CC_SWITCH_ONCE.store(true, Ordering::Release);
    bump_telemetry_epoch();
    Ok(true)
}

pub fn query_cc_switch_daily_rows(
    db: &Database,
    start_date: &str,
    end_date: &str,
) -> Result<Vec<TelemetryCcSwitchRow>, String> {
    db.with_read_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT date, app_type, session_id,
                        SUM(input_tokens), SUM(output_tokens),
                        SUM(cache_creation_tokens), SUM(cache_read_tokens),
                        SUM(cost_usd), SUM(req_count)
                 FROM telemetry_cc_switch_hourly
                 WHERE date >= ?1 AND date <= ?2
                 GROUP BY date, app_type, session_id",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![start_date, end_date], |r| {
                let d: String = r.get(0)?;
                Ok(TelemetryCcSwitchRow {
                    hour_bucket: d.clone(),
                    date: d,
                    app_type: r.get(1)?,
                    session_id: r.get(2)?,
                    input_tokens: r.get::<_, i64>(3).unwrap_or(0).max(0) as u64,
                    output_tokens: r.get::<_, i64>(4).unwrap_or(0).max(0) as u64,
                    cache_creation_tokens: r.get::<_, i64>(5).unwrap_or(0).max(0) as u64,
                    cache_read_tokens: r.get::<_, i64>(6).unwrap_or(0).max(0) as u64,
                    cost_usd: r.get::<_, f64>(7).unwrap_or(0.0).max(0.0),
                    req_count: r.get::<_, i64>(8).unwrap_or(0).max(0) as u64,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows.flatten() {
            out.push(r);
        }
        Ok(out)
    })
}

// ============================================================================
// Pillar 4: Unified Coordinator, Desktop Watcher & Startup Prewarm
// ============================================================================

/// Ensures all 5 telemetry sources are up to date with minimal O(Δ) work.
/// Warm steady-state: ~0.05 ms with desktop watcher, ~10-20 ms in stateless CLI.
pub fn ensure_analytics_fresh(
    db: &Database,
    t3_home_override: Option<&str>,
    force_full: bool,
) -> Result<TelemetryFreshResult, String> {
    let started = Instant::now();

    let eff_t3_override: Option<String> = t3_home_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            db.get_settings()
                .ok()
                .map(|s| s.t3code_home_path.trim().to_string())
                .filter(|s| !s.is_empty())
        });

    let projects = db.list_projects()?;
    let git_repos_synced = sync_git_commits(db, &projects, force_full).unwrap_or(0);

    let claude_files_parsed = if let Some(home) = crate::claude_config::home_dir() {
        let claude_dir = home.join(".claude").join("projects");
        sync_claude_files_at(db, &claude_dir, force_full)
            .map(|s| s.parsed_files as usize)
            .unwrap_or(0)
    } else {
        0
    };

    let t3_updated =
        sync_t3_threads_light(db, eff_t3_override.as_deref(), force_full).unwrap_or(false);
    let codex_updated = sync_codex_sessions(db, force_full).unwrap_or(false);
    let agy_updated = sync_agy_sessions(db, force_full).unwrap_or(false);

    Ok(TelemetryFreshResult {
        epoch: current_telemetry_epoch(),
        git_repos_synced,
        claude_files_parsed,
        t3_updated,
        codex_updated,
        agy_updated,
        sync_ms: started.elapsed().as_millis() as u64,
    })
}

/// Starts a lightweight OS-level file watcher (`notify = "7"`) that ONLY flips atomic dirty flags,
/// records changed `.jsonl` / `.git` paths, emits throttled `"telemetry-dirty"` desktop events,
/// and kicks off a one-time non-blocking background prewarm on desktop startup.
pub fn start_telemetry_watcher_and_prewarm(db: Database, app_handle: Option<tauri::AppHandle>) {
    // 1. Non-blocking background prewarm so first click into ReportPage is already 3-12 ms
    let prewarm_db = db.clone();
    std::thread::spawn(move || {
        let _ = ensure_analytics_fresh(&prewarm_db, None, false);
        if let Some(home) = crate::claude_config::home_dir() {
            let cc_db = home.join(".cc-switch").join("cc-switch.db");
            if cc_db.is_file() {
                let _ = sync_cc_switch_hourly(&prewarm_db, &cc_db, false);
            }
        }
    });

    // Bound the queue by unique paths, not by the number of WAL/JSONL events.
    let (index_dirty,changes)=std::sync::mpsc::sync_channel(1);
    let pending=std::sync::Arc::new(Mutex::new(HashSet::new()));
    let queue=pending.clone();
    let index_db=db.clone();
    std::thread::spawn(move || {
        let mut full=true;
        loop {
            let paths=std::mem::take(&mut *queue.lock().unwrap_or_else(|e|e.into_inner()));
            let result=if full {
                crate::session_search::rebuild_session_search_index(&index_db,false)
            } else {
                crate::session_search::update_streams(&index_db,paths)
            };
            full=result.is_err();
            if let Err(err)=result {eprintln!("会话索引同步失败: {err}");}
            if full || index_db.active_sessions.pending() {
                match changes.recv_timeout(Duration::from_secs(60)) {
                    Ok(()) => {},
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(_) => break,
                }
            } else if changes.recv().is_err(){break;}
        }
    });

    // 2. Event-driven OS file watcher for zero-syscall desktop queries
    std::thread::spawn(move || {
        use notify::{Event, RecursiveMode};
        use std::sync::mpsc;
        use tauri::Emitter;

        let (tx, rx) = mpsc::channel::<notify::Result<Event>>();
        let Ok(mut watcher) = crate::fs_event_hub::Subscription::new(tx) else {
            return;
        };

        let Some(home) = crate::claude_config::home_dir() else {
            return;
        };
        let t3_override = db
            .get_settings()
            .ok()
            .map(|s| s.t3code_home_path.trim().to_string())
            .filter(|s| !s.is_empty());
        let claude_projects = home.join(".claude").join("projects");
        let t3_userdata = crate::t3code::resolve_t3_home(t3_override.as_deref()).join("userdata");
        let codex_home = codex::codex_home_dir();
        let codex_sessions_dir = codex_home.join("sessions");
        let codex_archive = codex_home.join("archived_sessions");
        let agy_cli = home.join(".gemini").join("antigravity-cli");
        let agy_desk = home.join(".gemini").join("antigravity");
        let cc_switch_dir = home.join(".cc-switch");

        let mut watched_any = false;
        if claude_projects.is_dir() && watcher.watch(&claude_projects, RecursiveMode::Recursive).is_ok() {
            WATCHED_CLAUDE.store(true, Ordering::Release);
            watched_any = true;
        }
        if t3_userdata.is_dir() && watcher.watch(&t3_userdata, RecursiveMode::NonRecursive).is_ok() {
            WATCHED_T3.store(true, Ordering::Release);
            if let Ok(mut g) = watched_t3_dir().lock() {
                *g = Some(t3_userdata.clone());
            }
            watched_any = true;
        }
        if codex_home.is_dir() && watcher.watch(&codex_home, RecursiveMode::NonRecursive).is_ok() {
            let _ = if codex_sessions_dir.is_dir() {
                watcher.watch(&codex_sessions_dir, RecursiveMode::Recursive)
            } else {
                Ok(())
            };
            if codex_archive.is_dir() {
                let _ = watcher.watch(&codex_archive, RecursiveMode::Recursive);
            }
            WATCHED_CODEX.store(true, Ordering::Release);
            watched_any = true;
        }
        let mut agy_ok = false;
        if agy_cli.is_dir() && watcher.watch(&agy_cli, RecursiveMode::NonRecursive).is_ok() {
            agy_ok = true;
        }
        if agy_desk.is_dir() && watcher.watch(&agy_desk, RecursiveMode::NonRecursive).is_ok() {
            agy_ok = true;
        }
        if agy_ok {
            WATCHED_AGY.store(true, Ordering::Release);
            watched_any = true;
        }
        if cc_switch_dir.is_dir() && watcher.watch(&cc_switch_dir, RecursiveMode::NonRecursive).is_ok() {
            WATCHED_CC_SWITCH.store(true, Ordering::Release);
            watched_any = true;
        }

        // Watch ONLY `.git` (non-recursive, filtered to HEAD & packed-refs) and `.git/refs/heads` (recursive)
        // so build outputs AND `.git/index` / `git status` generate ZERO watcher noise!
        let mut git_root_by_watched: Vec<(PathBuf, PathBuf, bool)> = Vec::new();
        let mut registered_roots: HashSet<PathBuf> = HashSet::new();
        if let Ok(projects) = db.list_projects() {
            for p in projects {
                if p.is_missing {
                    continue;
                }
                let repo_dir = PathBuf::from(&p.path);
                if let Some((git_dir, common_dir)) = resolve_git_dirs_fast(&repo_dir) {
                    let mut repo_watched = false;
                    if git_dir.is_dir() && watcher.watch(&git_dir, RecursiveMode::NonRecursive).is_ok() {
                        git_root_by_watched.push((git_dir.clone(), repo_dir.clone(), false));
                        repo_watched = true;
                        watched_any = true;
                    }
                    if common_dir != git_dir
                        && common_dir.is_dir()
                        && watcher.watch(&common_dir, RecursiveMode::NonRecursive).is_ok()
                    {
                        git_root_by_watched.push((common_dir.clone(), repo_dir.clone(), false));
                        repo_watched = true;
                        watched_any = true;
                    }
                    let heads_dir = common_dir.join("refs").join("heads");
                    if heads_dir.is_dir() && watcher.watch(&heads_dir, RecursiveMode::Recursive).is_ok() {
                        git_root_by_watched.push((heads_dir, repo_dir.clone(), true));
                        repo_watched = true;
                        watched_any = true;
                    }
                    if repo_watched {
                        registered_roots.insert(repo_dir);
                    }
                }
            }
        }
        if let Ok(mut g) = watched_git_roots().lock() {
            *g = registered_roots;
        }

        if !watched_any {
            return;
        }
        WATCHER_ACTIVE.store(true, Ordering::Release);

        let mut last_emit = Instant::now() - Duration::from_secs(10);

        while let Ok(res) = rx.recv() {
            let Ok(ev) = res else { continue };
            if matches!(ev.kind, notify::EventKind::Access(_)) {
                continue;
            }
            let mut dirty_source: Option<&'static str> = None;
            for p in ev.paths {
                if (p.starts_with(&claude_projects) || p.starts_with(&codex_sessions_dir) || p.starts_with(&codex_archive))
                    && p.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("jsonl"))
                {
                    pending.lock().unwrap_or_else(|e|e.into_inner()).insert(p.clone());
                    let _ = index_dirty.try_send(());
                }
                if p.starts_with(&claude_projects) {
                    if p.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("jsonl")) {
                        if let Ok(mut g) = dirty_claude_paths().lock() {
                            let set = g.get_or_insert_with(HashSet::new);
                            if set.len() < 128 {
                                set.insert(p.clone());
                            } else {
                                *g = None; // overflow -> full walk
                                FORCE_FULL_CLAUDE_WALK.store(true, Ordering::Release);
                            }
                        }
                        DIRTY_CLAUDE.store(true, Ordering::Release);
                        dirty_source = Some("claude");
                    }
                } else if p.starts_with(&t3_userdata) {
                    DIRTY_T3.store(true, Ordering::Release);
                    dirty_source = Some("t3");
                } else if p.starts_with(&codex_home) {
                    DIRTY_CODEX.store(true, Ordering::Release);
                    dirty_source = Some("codex");
                } else if p.starts_with(&agy_cli) || p.starts_with(&agy_desk) {
                    DIRTY_AGY.store(true, Ordering::Release);
                    dirty_source = Some("agy");
                } else if p.starts_with(&cc_switch_dir) {
                    DIRTY_CC_SWITCH.store(true, Ordering::Release);
                    dirty_source = Some("cc-switch");
                } else {
                    for (watched, repo_root, is_heads_dir) in &git_root_by_watched {
                        if p.starts_with(watched) {
                            let relevant = if *is_heads_dir {
                                true
                            } else {
                                p.file_name()
                                    .and_then(|n| n.to_str())
                                    .is_some_and(|n| {
                                        n.eq_ignore_ascii_case("HEAD")
                                            || n.eq_ignore_ascii_case("packed-refs")
                                    })
                            };
                            if relevant {
                                if let Ok(mut g) = dirty_git_dirs().lock() {
                                    g.get_or_insert_with(HashSet::new).insert(repo_root.clone());
                                }
                                DIRTY_GIT.store(true, Ordering::Release);
                                dirty_source = Some("git");
                            }
                            break;
                        }
                    }
                }
            }

            if let (Some(src), Some(ref handle)) = (dirty_source, &app_handle) {
                if last_emit.elapsed() >= Duration::from_millis(1500) {
                    last_emit = Instant::now();
                    let _ = handle.emit(
                        "telemetry-dirty",
                        serde_json::json!({
                            "source": src,
                            "ts": Utc::now().timestamp(),
                        }),
                    );
                }
            }
        }
    });
}

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use tempfile::tempdir;

    fn make_claude_line(date: &str, cwd: &str, msg_id: &str, inp: u64, outp: u64, cr: u64) -> String {
        serde_json::json!({
            "timestamp": format!("{date}T10:00:00+00:00"),
            "cwd": cwd,
            "message": {
                "id": msg_id,
                "model": "claude-opus-4-6",
                "usage": {
                    "input_tokens": inp,
                    "output_tokens": outp,
                    "cache_creation_input_tokens": 100,
                    "cache_read_input_tokens": cr
                }
            }
        })
        .to_string()
            + "\n"
    }

    #[test]
    fn slow_full_scan_cannot_replace_or_delete_a_newer_checkpoint() {
        use rusqlite::hooks::{AuthAction, AuthContext, Authorization, TransactionOperation};
        let tmp = tempdir().unwrap();
        let db_path = tmp.path().join("cas.db");
        let db = Database::open(&db_path).unwrap();
        let logs = tmp.path().join("logs");
        fs::create_dir(&logs).unwrap();
        let updated = logs.join("updated.jsonl");
        let missing = logs.join("missing.jsonl");
        let first = make_claude_line("2026-12-29", "demo", "one", 1, 10, 0);
        let both = first.clone() + &make_claude_line("2026-12-29", "demo", "two", 1, 40, 0);
        for file in [&updated, &missing] {
            fs::write(file, &both).unwrap();
        }
        sync_claude_files_at(&db, &logs, true).unwrap();
        let other = Connection::open(db_path).unwrap();
        other.execute_batch(
            "CREATE TEMP TABLE newer AS SELECT * FROM telemetry_claude_files;
             CREATE TEMP TABLE daily AS SELECT * FROM telemetry_claude_daily;"
        ).unwrap();
        for file in [&updated, &missing] {
            fs::write(file, &first).unwrap();
        }
        sync_claude_files_at(&db, &logs, true).unwrap();
        fs::rename(missing, tmp.path().join("moved.jsonl")).unwrap();

        // Publish both newer rows on a separate connection after parsing, just before
        // the slow writer acquires BEGIN IMMEDIATE. No timing or scheduler assumptions.
        db.with_conn(|conn| {
            let mut pending = true;
            conn.authorizer(Some(move |ctx: AuthContext<'_>| {
                if pending && matches!(ctx.action, AuthAction::Transaction { operation: TransactionOperation::Begin }) {
                    pending = false;
                    fs::write(&updated, &both).unwrap();
                    other.execute_batch(
                        "BEGIN IMMEDIATE;
                         INSERT OR REPLACE INTO telemetry_claude_files SELECT * FROM newer;
                         INSERT OR REPLACE INTO telemetry_claude_daily SELECT * FROM daily;
                         COMMIT;"
                    ).unwrap();
                }
                Authorization::Allow
            }));
            Ok(())
        }).unwrap();
        sync_claude_files_at(&db, &logs, true).unwrap();
        let totals: (i64, i64, i64) = db.with_read_conn(|conn| {
            conn.query_row(
                "SELECT COUNT(DISTINCT file_path), SUM(messages), SUM(output_tokens) FROM telemetry_claude_daily",
                [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            ).map_err(|e| e.to_string())
        }).unwrap();
        assert_eq!(totals, (2, 4, 100));
    }

    #[test]
    fn claude_persistent_checkpoint_handles_streaming_dedup_and_truncation() {
        let temp = tempdir().unwrap();
        let db = Database::open(&temp.path().join("db.sqlite")).unwrap();
        let logs = temp.path().join("claude_proj");
        fs::create_dir_all(&logs).unwrap();
        let file = logs.join("sess-1234.jsonl");

        let user_line = serde_json::json!({
            "type": "user",
            "cwd": "E:/code/demo",
            "message": { "role": "user", "content": "帮我优化统计性能 100 倍" }
        })
        .to_string()
            + "\n";
        let mut initial = user_line;
        initial += &make_claude_line("2026-12-17", "E:/code/demo", "msg-1", 500, 10, 2000);
        fs::write(&file, &initial).unwrap();

        let s1 = sync_claude_files_at(&db, &logs, false).unwrap();
        assert_eq!(s1.parsed_files, 1);

        let rows1 = query_claude_daily_rows(&db, "2026-12-17", "2026-12-18").unwrap();
        assert_eq!(rows1.len(), 1);
        assert_eq!(rows1[0].2.output_tokens, 10);
        assert_eq!(rows1[0].2.messages, 1);

        // Verify title & last context captured in single pass!
        let (ranks1, _, _) = query_claude_session_ranks(&db, Some("2026-12-17"), "2026-12-18", 10).unwrap();
        assert_eq!(ranks1.len(), 1);
        assert_eq!(ranks1[0].title, "帮我优化统计性能 100 倍");
        assert_eq!(lookup_claude_context_by_uuid(&db, "sess-1234"), Some((2600, 1_000_000)));

        // Append streaming update for SAME msg-1 (output grows 10 -> 250) + brand new msg-2
        std::thread::sleep(Duration::from_millis(20));
        {
            let mut fh = fs::OpenOptions::new().append(true).open(&file).unwrap();
            fh.write_all(make_claude_line("2026-12-17", "E:/code/demo", "msg-1", 500, 250, 2000).as_bytes()).unwrap();
            fh.write_all(make_claude_line("2026-12-18", "E:/code/demo", "msg-2", 800, 400, 5000).as_bytes()).unwrap();
        }

        let s2 = sync_claude_files_at(&db, &logs, false).unwrap();
        assert_eq!(s2.parsed_files, 1);

        let rows2 = query_claude_daily_rows(&db, "2026-12-17", "2026-12-18").unwrap();
        let d17 = rows2.iter().find(|r| r.0 == "2026-12-17").unwrap();
        let d18 = rows2.iter().find(|r| r.0 == "2026-12-18").unwrap();
        // Exact dedup across persistent byte_offset boundary!
        assert_eq!(d17.2.output_tokens, 250);
        assert_eq!(d17.2.messages, 1);
        assert_eq!(d18.2.input_tokens, 800);
        assert_eq!(d18.2.messages, 1);
        assert_eq!(lookup_claude_context_by_uuid(&db, "sess-1234"), Some((5900, 1_000_000)));

        // File replacement / truncation (shorter length & different head) resets safely to byte 0
        std::thread::sleep(Duration::from_millis(20));
        let replaced = make_claude_line("2026-12-18", "E:/code/demo", "msg-fresh", 100, 50, 0);
        fs::write(&file, &replaced).unwrap();
        let s3 = sync_claude_files_at(&db, &logs, false).unwrap();
        assert_eq!(s3.parsed_files, 1);
        let rows3 = query_claude_daily_rows(&db, "2026-12-17", "2026-12-18").unwrap();
        assert_eq!(rows3.len(), 1);
        assert_eq!(rows3[0].0, "2026-12-18");
        assert_eq!(rows3[0].2.input_tokens, 100);
        assert_eq!(rows3[0].2.messages, 1);
    }

    #[test]
    fn git_immutable_commit_store_supports_incremental_and_rebase_and_dedups_files() {
        let temp = tempdir().unwrap();
        let db = Database::open(&temp.path().join("db.sqlite")).unwrap();
        let repo = temp.path().join("demo-repo");
        fs::create_dir_all(&repo).unwrap();
        let repo_str = repo.to_string_lossy().to_string();

        let run_g = |args: &[&str]| {
            let (ok, _) = run_git_capture(&repo_str, args).unwrap();
            assert!(ok, "git {:?} failed", args);
        };
        run_g(&["init"]);
        run_g(&["config", "user.email", "test@local"]);
        run_g(&["config", "user.name", "Tester"]);

        let proj = db.upsert_discovered_project(&repo_str, true).unwrap();
        assert_eq!(resolve_git_head_sha_fast(&repo).as_deref(), Some("UNBORN"));

        // Commit 1: touches src/a.rs + Cargo.lock (lockfile must be excluded)
        fs::create_dir_all(repo.join("src")).unwrap();
        fs::write(repo.join("src/a.rs"), "fn a() {}\nfn b() {}\n").unwrap();
        fs::write(repo.join("Cargo.lock"), "huge lockfile\nline2\nline3\n").unwrap();
        run_g(&["add", "."]);
        run_g(&["commit", "-m", "feat: init a"]);

        let synced1 = sync_git_commits(&db, std::slice::from_ref(&proj), false).unwrap();
        assert_eq!(synced1, 1);
        // Second sync with unchanged HEAD must sync 0 repos (zero git spawns!)
        let synced_noop = sync_git_commits(&db, std::slice::from_ref(&proj), false).unwrap();
        assert_eq!(synced_noop, 0);

        // Commit 2: modifies src/a.rs again + adds src/b.rs -> unique files_changed across both commits = 2!
        fs::write(repo.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\nfn c() {}\n").unwrap();
        fs::write(repo.join("src/b.rs"), "pub const X: i32 = 1;\n").unwrap();
        run_g(&["add", "."]);
        run_g(&["commit", "-m", "feat: add b"]);

        let synced2 = sync_git_commits(&db, std::slice::from_ref(&proj), false).unwrap();
        assert_eq!(synced2, 1);

        let stats = query_git_period_stats(&db, 0, i64::MAX, true).unwrap();
        let st = stats.get(&proj.id).unwrap();
        assert_eq!(st.commit_count, 2);
        assert_eq!(st.total_repo_commits, 2);
        assert_eq!(st.files_changed, 2); // src/a.rs + src/b.rs (Cargo.lock excluded, src/a.rs deduped!)
        assert_eq!(st.lines_added, 5);   // 2 + 2 + 1
        assert_eq!(st.lines_deleted, 1);

        // Amend commit 2 (non-fast-forward history rewrite) -> must auto-detect and replace cleanly!
        run_g(&["commit", "--amend", "-m", "feat: add b amended"]);
        let synced3 = sync_git_commits(&db, std::slice::from_ref(&proj), false).unwrap();
        assert_eq!(synced3, 1);
        let stats2 = query_git_period_stats(&db, 0, i64::MAX, true).unwrap();
        let st2 = stats2.get(&proj.id).unwrap();
        assert_eq!(st2.commit_count, 2);
        assert!(st2.commit_subjects[0].contains("add b amended"));
    }

    #[test]
    #[ignore = "Manual real-machine in-process benchmark against live %APPDATA% data.db"]
    fn bench_desktop_in_process_warm() {
        let appdata = match std::env::var("APPDATA") {
            Ok(v) if !v.is_empty() => PathBuf::from(v),
            _ => return,
        };
        let db_path = appdata.join("com.local.ai-project-manager").join("data.db");
        if !db_path.exists() {
            println!("No live DB at {}", db_path.display());
            return;
        }
        let db = Database::open(&db_path).expect("open live db");
        let now = chrono::Local::now();
        let today = now.format("%Y-%m-%d").to_string();
        let d30 = (now - chrono::Duration::days(29)).format("%Y-%m-%d").to_string();

        // Warmup once
        let _ = ensure_analytics_fresh(&db, None, true);

        let run_suite = |label: &str, watcher_on: bool| {
            WATCHER_ACTIVE.store(watcher_on, Ordering::Relaxed);
            WATCHED_CLAUDE.store(watcher_on, Ordering::Relaxed);
            WATCHED_T3.store(watcher_on, Ordering::Relaxed);
            WATCHED_CODEX.store(watcher_on, Ordering::Relaxed);
            WATCHED_AGY.store(watcher_on, Ordering::Relaxed);
            WATCHED_CC_SWITCH.store(watcher_on, Ordering::Relaxed);
            if watcher_on {
                if let Ok(projs) = db.list_projects() {
                    if let Ok(mut g) = watched_git_roots().lock() {
                        *g = projs
                            .into_iter()
                            .filter(|p| !p.is_missing)
                            .map(|p| PathBuf::from(p.path))
                            .collect();
                    }
                }
                let t3_dir = crate::t3code::resolve_t3_home(None).join("userdata");
                if let Ok(mut g) = watched_t3_dir().lock() {
                    *g = Some(t3_dir);
                }
                DIRTY_GIT.store(false, Ordering::Relaxed);
                DIRTY_CLAUDE.store(false, Ordering::Relaxed);
                DIRTY_T3.store(false, Ordering::Relaxed);
                DIRTY_CODEX.store(false, Ordering::Relaxed);
                DIRTY_AGY.store(false, Ordering::Relaxed);
                DIRTY_CC_SWITCH.store(false, Ordering::Relaxed);
            } else {
                if let Ok(mut g) = watched_git_roots().lock() {
                    g.clear();
                }
                if let Ok(mut g) = watched_t3_dir().lock() {
                    *g = None;
                }
            }
            println!("\n=== IN-PROCESS BENCH: {label} (watcher={watcher_on}) ===");
            let bench = |name: &str, f: &dyn Fn()| {
                let mut samples = Vec::new();
                for _ in 0..5 {
                    let t0 = Instant::now();
                    f();
                    samples.push((t0.elapsed().as_secs_f64() * 10000.0).round() / 10.0);
                }
                samples.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
                let med = samples[samples.len() / 2];
                println!("{name:22} median={med:7.2} ms  samples={samples:?}");
            };

            bench("report_2d", &|| {
                let _ = crate::git_ops::generate_period_report_range(&db, 2, None, None).unwrap();
            });
            bench("report_7d", &|| {
                let _ = crate::git_ops::generate_period_report_range(&db, 7, None, None).unwrap();
            });
            bench("report_30d", &|| {
                let _ = crate::git_ops::generate_period_report_range(&db, 30, None, None).unwrap();
            });
            bench("report_all", &|| {
                let _ = crate::git_ops::generate_period_report_range(&db, 0, Some("all"), None).unwrap();
            });
            bench("rank_7d (full)", &|| {
                let _ = crate::rankings::compute_rankings_snapshot(&db, &crate::rankings::RankingsRequest {
                    days: Some(7),
                    ..Default::default()
                }).unwrap();
            });
            bench("rank_30d (full)", &|| {
                let _ = crate::rankings::compute_rankings_snapshot(&db, &crate::rankings::RankingsRequest {
                    days: Some(30),
                    ..Default::default()
                }).unwrap();
            });
            bench("rank_all (full)", &|| {
                let _ = crate::rankings::compute_rankings_snapshot(&db, &crate::rankings::RankingsRequest {
                    days: Some(0),
                    start_date: Some("all".into()),
                    ..Default::default()
                }).unwrap();
            });
            bench("tokens_30d", &|| {
                let _ = crate::token_usage_range::get_token_usage_range(&db, &d30, &today).unwrap();
            });
        };

        run_suite("Desktop Warm (Watcher Clean)", true);
        run_suite("In-Process Full Check (No Watcher)", false);
        WATCHER_ACTIVE.store(false, Ordering::Relaxed);
    }

    #[test]
    fn t3_agy_turns_extract_excludes_other_drivers_and_decomposes_cache() {
        let db = Database::open_in_memory().expect("in-memory db");
        let tmp = tempfile::tempdir().expect("tempdir");
        let userdata = tmp.path().join("userdata");
        std::fs::create_dir_all(&userdata).unwrap();
        let state_db = userdata.join("statev2.sqlite");

        {
            let conn = rusqlite::Connection::open(&state_db).unwrap();
            conn.execute_batch(
                "CREATE TABLE projection_projects (
                    project_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    workspace_root TEXT NOT NULL,
                    deleted_at TEXT
                );
                CREATE TABLE orchestration_v2_projection_threads (
                    thread_id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL,
                    title TEXT NOT NULL,
                    default_provider TEXT,
                    updated_at TEXT NOT NULL,
                    archived_at TEXT,
                    deleted_at TEXT,
                    payload_json TEXT
                );
                CREATE TABLE orchestration_v2_projection_thread_activities (
                    activity_id TEXT PRIMARY KEY,
                    thread_id TEXT NOT NULL
                );
                CREATE TABLE orchestration_v2_projection_provider_turns (
                    provider_turn_id TEXT PRIMARY KEY,
                    thread_id TEXT NOT NULL,
                    started_at TEXT,
                    completed_at TEXT,
                    payload_json TEXT NOT NULL
                );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO projection_projects VALUES ('p1', 'DemoAgy', 'E:\\code\\DemoAgy', NULL)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO orchestration_v2_projection_threads VALUES (
                    't1', 'p1', 'AGY thread', 'antigravity',
                    '2026-12-18T11:00:00Z', NULL, NULL,
                    '{\"modelSelection\":{\"provider\":\"antigravity\",\"model\":\"gemini-3\"}}'
                )",
                [],
            )
            .unwrap();
            // Antigravity turn: raw inputTokens=100_000 includes cachedInputTokens=80_000; outputTokens=5_000
            conn.execute(
                "INSERT INTO orchestration_v2_projection_provider_turns VALUES (
                    'antigravity:turn-1', 't1', '2026-12-18T10:29:00Z', '2026-12-18T10:30:00Z',
                    '{\"nativeTurnRef\":{\"driver\":\"antigravity\"},\"turnTokenUsage\":{\"inputTokens\":100000,\"cachedInputTokens\":80000,\"outputTokens\":5000,\"reasoningTokens\":1200}}'
                )",
                [],
            )
            .unwrap();
            // Non-antigravity turns MUST be excluded to avoid double-counting Claude/Codex!
            conn.execute(
                "INSERT INTO orchestration_v2_projection_provider_turns VALUES (
                    'claudeAgent:turn-1', 't1', '2026-12-18T10:30:00Z', '2026-12-18T10:31:00Z',
                    '{\"nativeTurnRef\":{\"driver\":\"claudeAgent\"},\"turnTokenUsage\":{\"inputTokens\":999999,\"cachedInputTokens\":0,\"outputTokens\":5000}}'
                )",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO orchestration_v2_projection_provider_turns VALUES (
                    'antigravity:spoofed-codex', 't1', '2026-12-18T10:31:00Z', '2026-12-18T10:32:00Z',
                    '{\"nativeTurnRef\":{\"driver\":\"codex\"},\"turnTokenUsage\":{\"inputTokens\":888888,\"cachedInputTokens\":0,\"outputTokens\":5000}}'
                )",
                [],
            )
            .unwrap();
        }

        let t3_home = tmp.path().to_string_lossy().to_string();
        sync_t3_threads_light(&db, Some(&t3_home), true).expect("sync_t3_threads_light");

        let turns = query_t3_agy_turns(&db, 0, i64::MAX, true).expect("query_t3_agy_turns");
        assert_eq!(turns.len(), 1, "only antigravity driver turns should be stored");
        let t = &turns[0];
        assert_eq!(t.thread_id, "t1");
        assert_eq!(t.workspace_root, "E:\\code\\DemoAgy");
        assert_eq!(t.input_tokens, 20_000, "non-cached input = raw_in - cached_in");
        assert_eq!(t.cache_read_tokens, 80_000);
        assert_eq!(t.output_tokens, 5_000);
        assert_eq!(t.total_tokens(), 105_000, "total must equal raw_in + output (zero double-count)");
        assert_eq!(t.billed_tokens(), 25_000, "billed = non_cached_in + output + cache_creation");
    }

    #[test]
    fn t3_sync_persists_native_claude_uuid_with_context_usage_for_cc_switch_backfill() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Database::open(&tmp.path().join("app.db")).unwrap();
        let proj_dir = tmp.path().join("repos").join("claude-hosted");
        fs::create_dir_all(&proj_dir).unwrap();
        let proj = db
            .upsert_discovered_project(&proj_dir.to_string_lossy(), true)
            .unwrap();

        let t3_home = tmp.path().join("t3_home");
        let userdata = t3_home.join("userdata");
        fs::create_dir_all(&userdata).unwrap();
        let state_db = userdata.join("statev2.sqlite");
        {
            let conn = Connection::open(&state_db).unwrap();
            conn.execute_batch(
                "CREATE TABLE projection_projects (
                    project_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    workspace_root TEXT NOT NULL,
                    deleted_at TEXT
                );
                CREATE TABLE orchestration_v2_projection_threads (
                    thread_id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL,
                    title TEXT NOT NULL,
                    default_provider TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    archived_at TEXT,
                    deleted_at TEXT,
                    payload_json TEXT
                );
                CREATE TABLE orchestration_v2_projection_provider_threads (
                    provider_thread_id TEXT PRIMARY KEY,
                    thread_id TEXT NOT NULL,
                    updated_at TEXT,
                    payload_json TEXT NOT NULL
                );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO projection_projects VALUES ('p1', 'ClaudeHosted', ?1, NULL)",
                params![proj.path.as_str()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO orchestration_v2_projection_threads VALUES (
                    'th-live-1', 'p1', 'Live Claude Thread', 'claudeAgent',
                    '2026-12-24T10:00:00Z', NULL, NULL,
                    '{\"activeProviderThreadId\":\"pt-claude-1\",\"modelSelection\":{\"provider\":\"claudeAgent\",\"model\":\"claude-sonnet-4\"}}'
                )",
                [],
            )
            .unwrap();
            // Thread ALREADY has contextUsage.usedTokens populated alongside nativeThreadRef.nativeId
            conn.execute(
                "INSERT INTO orchestration_v2_projection_provider_threads VALUES (
                    'pt-claude-1', 'th-live-1', '2026-12-24T10:00:00Z',
                    '{\"contextUsage\":{\"usedTokens\":42000,\"maxTokens\":200000},\"nativeThreadRef\":{\"nativeId\":\"uuid-claude-live-123\"}}'
                )",
                [],
            )
            .unwrap();
        }

        // Run real sync_t3_threads_light (no manual DB insert!)
        let t3_home_str = t3_home.to_string_lossy().to_string();
        let updated = sync_t3_threads_light(&db, Some(&t3_home_str), true)
            .expect("sync_t3_threads_light should succeed");
        assert!(updated);

        let t3_map = query_t3_session_cwd_map(&db).expect("query_t3_session_cwd_map");
        assert_eq!(
            t3_map.get("uuid-claude-live-123").map(String::as_str),
            Some(proj.path.as_str()),
            "native_claude_uuid must be stored even when contextUsage.usedTokens is already populated"
        );

        // End-to-end verification against cc-switch.db attribution via token_usage_series
        let cc_db_path = tmp.path().join("cc-switch.db");
        {
            let cc = Connection::open(&cc_db_path).unwrap();
            cc.execute_batch(
                "CREATE TABLE proxy_request_logs (
                    request_id TEXT PRIMARY KEY,
                    app_type TEXT NOT NULL,
                    input_tokens INTEGER NOT NULL DEFAULT 0,
                    output_tokens INTEGER NOT NULL DEFAULT 0,
                    cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
                    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
                    status_code INTEGER NOT NULL DEFAULT 200,
                    session_id TEXT,
                    created_at INTEGER NOT NULL
                 );
                 CREATE TABLE usage_daily_rollups (
                    date TEXT NOT NULL,
                    app_type TEXT NOT NULL,
                    request_count INTEGER NOT NULL DEFAULT 0,
                    input_tokens INTEGER NOT NULL DEFAULT 0,
                    output_tokens INTEGER NOT NULL DEFAULT 0,
                    cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
                    cache_read_tokens INTEGER NOT NULL DEFAULT 0
                 );",
            )
            .unwrap();
            let req_ts = Local
                .with_ymd_and_hms(2026, 12, 24, 11, 0, 0)
                .unwrap()
                .timestamp();
            cc.execute(
                "INSERT INTO proxy_request_logs VALUES ('r1','claude',1500,500,0,0,200,'uuid-claude-live-123',?1)",
                params![req_ts],
            )
            .unwrap();
        }

        let now = Local.with_ymd_and_hms(2026, 12, 24, 12, 0, 0).unwrap();
        let series = crate::token_usage_series::get_token_usage_series_at(
            &db,
            &tmp.path().join("empty-claude-root"),
            &cc_db_path,
            crate::token_usage_series::TokenUsageSeriesQuery {
                preset: "today".to_string(),
                start_date: None,
                end_date: None,
                source: Some("cc_switch".to_string()),
                app_filter: Some("claude".to_string()),
            },
            now,
        )
        .expect("get_token_usage_series_at should succeed");

        assert!(
            series.rows.iter().any(|r| {
                r.project_id.as_deref() == Some(proj.id.as_str())
                    && r.usage.total_tokens() == 2000
            }),
            "cc-switch request with native_claude_uuid from live T3 thread must attribute to managed project"
        );
    }
}

#[test]
fn orca_stream_unchanged_writes_nothing() {
    let db = Database::open_in_memory().unwrap();
    let mut rows = [crate::orca::TelemetryOrcaSessionRow {
        orca_session_id: "probe".into(), last_seen_ts: 1000, ..Default::default()
    }];
    let changes = || db.with_conn(|c| Ok(c.total_changes())).unwrap();
    assert_eq!(upsert_orca_sessions_snapshot(&db, &rows).unwrap(), 1);
    let baseline = changes();
    for _ in 0..99 {
        rows[0].last_seen_ts += 6;
        assert_eq!(upsert_orca_sessions_snapshot(&db, &rows).unwrap(), 0);
    }
    assert_eq!(changes(), baseline);
    rows[0].last_seen_ts += 6;
    assert_eq!(upsert_orca_sessions_snapshot(&db, &rows).unwrap(), 0);
    assert_eq!(changes(), baseline + 1);
    rows[0].unread = true;
    assert_eq!(upsert_orca_sessions_snapshot(&db, &rows).unwrap(), 1);
}

#[test]
fn claude_sync_detects_same_length_in_place_rewrite_boundary_mutation_and_partial_lines() {
    let tmp = tempfile::tempdir().unwrap();
    let db = Database::open(&tmp.path().join("ulte_p103.db")).unwrap();
    let logs = tmp.path().join("claude_logs");
    fs::create_dir_all(&logs).unwrap();
    let jsonl = logs.join("rewrite-test.jsonl");
    let day = Local::now().date_naive().format("%Y-%m-%d").to_string();

    let make_line = |id: &str, out_tok: u64| {
        format!(
            "{{\"type\":\"assistant\",\"timestamp\":\"{day}T10:00:00Z\",\"cwd\":\"E:\\\\code\\\\Demo\",\"message\":{{\"id\":\"{id}\",\"model\":\"claude-sonnet-4\",\"usage\":{{\"input_tokens\":100,\"output_tokens\":{out_tok},\"cache_creation_input_tokens\":0,\"cache_read_input_tokens\":0}}}}}}\n"
        )
    };

    let sum_output = |db: &Database| -> (i64, i64) {
        db.with_read_conn(|conn| {
            conn.query_row(
                "SELECT COALESCE(SUM(messages),0), COALESCE(SUM(output_tokens),0) FROM telemetry_claude_daily",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|e| e.to_string())
        })
        .unwrap()
    };

    // 1. Initial sync: 1 message, output_tokens = 10
    let line10 = make_line("m1", 10);
    fs::write(&jsonl, &line10).unwrap();
    let s1 = sync_claude_files_at(&db, &logs, false).unwrap();
    assert_eq!(s1.parsed_files, 1);
    assert_eq!(sum_output(&db), (1, 10));

    // 2. P1-03: Same-length in-place rewrite (10 -> 90, exact same byte len & first 64 bytes) with newer mtime
    std::thread::sleep(Duration::from_millis(30));
    let line90 = make_line("m1", 90);
    assert_eq!(line10.len(), line90.len());
    assert_eq!(&line10.as_bytes()[..64], &line90.as_bytes()[..64]);
    fs::write(&jsonl, &line90).unwrap();
    let s2 = sync_claude_files_at(&db, &logs, false).unwrap();
    assert_eq!(s2.parsed_files, 1);
    assert_eq!(
        sum_output(&db),
        (1, 90),
        "same-length in-place rewrite with updated mtime must fully reparse and replace old bucket"
    );

    // 3. Rewrite line1 (90 -> 25) AND append line2 (40) while keeping first 64 bytes identical:
    //    V2 tail-boundary fingerprint at previous offset catches the rewrite!
    std::thread::sleep(Duration::from_millis(30));
    let combined = format!("{}{}", make_line("m1", 25), make_line("m2", 40));
    fs::write(&jsonl, &combined).unwrap();
    sync_claude_files_at(&db, &logs, false).unwrap();
    assert_eq!(
        sum_output(&db),
        (2, 65),
        "boundary fingerprint must catch pre-offset mutation even when file grew"
    );

    // 4. Half-written trailing line without newline -> sync -> complete line -> sync (no double count)
    std::thread::sleep(Duration::from_millis(30));
    let line3 = make_line("m3", 35);
    let half = &line3[..line3.len() / 2];
    fs::write(&jsonl, format!("{combined}{half}")).unwrap();
    sync_claude_files_at(&db, &logs, false).unwrap();
    assert_eq!(sum_output(&db), (2, 65));

    std::thread::sleep(Duration::from_millis(30));
    fs::write(&jsonl, format!("{combined}{}", line3.trim_end())).unwrap();
    for force in [false, false, true] {
        sync_claude_files_at(&db, &logs, force).unwrap();
        assert_eq!(sum_output(&db), (3, 100));
    }
    fs::write(&jsonl, format!("{combined}{line3}")).unwrap();
    sync_claude_files_at(&db, &logs, false).unwrap();
    assert_eq!(sum_output(&db), (3, 100));

    // 5. force_full skips checkpoint and matches fresh from-scratch parse
    let s_force = sync_claude_files_at(&db, &logs, true).unwrap();
    assert_eq!(s_force.parsed_files, 1);
    assert_eq!(sum_output(&db), (3, 100));
}

#[test]
fn claude_sync_cross_process_cas_prevents_duplicate_delta_accumulation() {
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("ulte_cas.db");
    let db_a = Database::open(&db_path).unwrap();
    let db_b = Database::open(&db_path).unwrap();
    let logs = tmp.path().join("claude_logs");
    fs::create_dir_all(&logs).unwrap();
    let jsonl = logs.join("cas-race.jsonl");
    let day = Local::now().date_naive().format("%Y-%m-%d").to_string();

    let l1 = format!(
        "{{\"type\":\"assistant\",\"timestamp\":\"{day}T10:00:00Z\",\"cwd\":\"E:\\\\code\\\\Cas\",\"message\":{{\"id\":\"m1\",\"model\":\"claude-sonnet-4\",\"usage\":{{\"input_tokens\":50,\"output_tokens\":10}}}}}}\n"
    );
    let l2 = format!(
        "{{\"type\":\"assistant\",\"timestamp\":\"{day}T10:01:00Z\",\"cwd\":\"E:\\\\code\\\\Cas\",\"message\":{{\"id\":\"m2\",\"model\":\"claude-sonnet-4\",\"usage\":{{\"input_tokens\":50,\"output_tokens\":40}}}}}}\n"
    );

    // Seed initial line into shared DB
    fs::write(&jsonl, &l1).unwrap();
    sync_claude_files_at(&db_a, &logs, false).unwrap();

    // Capture old checkpoint as Process B would observe before Process A commits
    let key = jsonl.to_string_lossy().to_string();
    let stale_prev = load_cached_claude_rows_for_keys(&db_b, std::slice::from_ref(&key))
        .unwrap()
        .remove(&key)
        .unwrap();

    // Append line 2 on disk
    std::thread::sleep(Duration::from_millis(30));
    fs::write(&jsonl, format!("{l1}{l2}")).unwrap();

    // Process A syncs line 2 -> commits offset2 and 2 msgs / 50 output_tokens
    sync_claude_files_at(&db_a, &logs, false).unwrap();

    // Verify a stale incremental outcome computed against `stale_prev` detects CAS mismatch
    // (would have double-counted to 3 msgs / 90 without CAS) and Process B's sync converges to (2, 50)
    let meta = fs::metadata(&jsonl).unwrap();
    let mtime_ns = meta
        .modified()
        .unwrap()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos()
        .to_string();
    let stale_out = parse_claude_file_unified(
        DiscoveredJsonl {
            path: jsonl.clone(),
            key: key.clone(),
            mtime_ns,
            file_size: meta.len() as i64,
            mtime_secs: Utc::now().timestamp(),
        },
        Some(&stale_prev),
        &timezone_key(),
        false,
    )
    .unwrap();
    assert!(stale_out.is_incremental);
    let live = load_cached_claude_rows_for_keys(&db_b, std::slice::from_ref(&key))
        .unwrap()
        .remove(&key)
        .unwrap();
    assert_ne!(
        Some((live.mtime_ns, live.file_size, live.head_hash, live.byte_offset, live.timezone_key)),
        stale_out.expected_prev,
        "CAS baseline must detect that another process already advanced the checkpoint"
    );

    // Syncing again from db_b converges to exact (2, 50), never (3, 90)
    sync_claude_files_at(&db_b, &logs, false).unwrap();
    let (msgs, out_tok): (i64, i64) = db_a
        .with_read_conn(|conn| {
            conn.query_row(
                "SELECT COALESCE(SUM(messages),0), COALESCE(SUM(output_tokens),0) FROM telemetry_claude_daily",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|e| e.to_string())
        })
        .unwrap();
    assert_eq!((msgs, out_tok), (2, 50));
}

#[test]
fn orca_worktree_refresh_distinguishes_invalid_payload_from_empty_snapshot() {
    use crate::orca::cli::parse_command_envelope;
    let args = ["worktree".into(), "ps".into(), "--json".into()];
    for raw in [
        r#"{"ok":true,"result":{}}"#,
        r#"{"ok":true,"result":{"worktrees":null}}"#,
        r#"{"ok":true,"result":{"worktrees":{}}}"#,
    ] {
        assert!(parse_command_envelope(&args, raw).is_err());
    }
    assert!(parse_command_envelope(&args, r#"{"ok":true,"result":{"worktrees":[]}}"#).is_ok());
    assert!(parse_command_envelope(&["repo".into(), "list".into()], r#"{"ok":true,"result":{}}"#).is_ok());
}

#[test]
fn rebuild_telemetry_preserves_orca_offline_snapshot_and_reports_per_source_status() {
    let db = Database::open_in_memory().unwrap();
    let seeded = vec![
        crate::orca::TelemetryOrcaSessionRow {
            orca_session_id: "orca-1".into(),
            title: "Offline Session 1".into(),
            last_seen_ts: 1_700_000_111,
            cached_excerpt: "preserved excerpt".into(),
            ..Default::default()
        },
        crate::orca::TelemetryOrcaSessionRow {
            orca_session_id: "orca-2".into(),
            title: "Offline Session 2".into(),
            last_seen_ts: 1_700_000_222,
            ..Default::default()
        },
    ];
    upsert_orca_sessions_snapshot(&db, &seeded).unwrap();

    // 1. Offline rebuild MUST preserve cached Orca rows and report status="stale" with stale_since_ts
    let offline_status = rebuild_telemetry_with_orca_refresh(
        &db,
        Some("Z:/ai-pm-nonexistent-t3-home"),
        |_db, _projects| OrcaLiveRefreshOutcome::Offline {
            cli_available: false,
            reason: Some("未检测到 orca CLI".into()),
        },
    )
    .unwrap();
    assert_eq!(offline_status.orca_sessions_indexed, 2);
    let orca_rep = offline_status
        .source_statuses
        .get("orca")
        .expect("orca source status must be present");
    assert_eq!(orca_rep.status, "stale");
    assert_eq!(orca_rep.stale_since_ts, Some(1_700_000_222));
    assert_eq!(read_orca_sessions_snapshot(&db).unwrap().len(), 2);

    // 2. Online rebuild replaces Orca rows cleanly once official CLI succeeds and preserves surviving excerpt
    let online_status = rebuild_telemetry_with_orca_refresh(
        &db,
        Some("Z:/ai-pm-nonexistent-t3-home"),
        |_db, _projects| {
            OrcaLiveRefreshOutcome::Online(vec![crate::orca::TelemetryOrcaSessionRow {
                orca_session_id: "orca-1".into(),
                title: "Refreshed Session 1".into(),
                last_seen_ts: 1_700_009_999,
                cached_excerpt: String::new(),
                ..Default::default()
            }])
        },
    )
    .unwrap();
    assert_eq!(online_status.orca_sessions_indexed, 1);
    assert_eq!(online_status.source_statuses["orca"].status, "ok");
    let after = read_orca_sessions_snapshot(&db).unwrap();
    assert_eq!(after.len(), 1);
    assert_eq!(after[0].orca_session_id, "orca-1");
    assert_eq!(after[0].cached_excerpt, "preserved excerpt");
}
