//! T3 Code integration subsystem, decomposed by domain and safety boundary:
//! - `types`: public camelCase IPC DTOs
//! - `env`: read-only path, runtime metadata, TCP probe & launcher discovery
//! - `cli`: official `t3` CLI runner, scoped Bearer token & WebSocket Effect-RPC client
//! - `overview`: read-only SQLite `statev2.sqlite` projection loader
//! - `batch`: thread & project batch RPC mutations
//! - `worktrees`: worktree scanner & safe cleanup (SOLE module containing filesystem deletion / recycle bin)
//! - `migration`: external session scanner, hybrid migration, preview & native import
//! - `search_export`: full-text message search, Markdown export, summary & context telemetry
//! - `floating_ball`: floating ball real-time snapshot, subagent rollup & manual-unread cache
//! - `window_watcher`: Win32 foreground window focus, auto-read watcher & deep-link launcher
//! - `sync`: Workbench <-> Sessions Center bidirectional state sync & restore

mod batch;
mod cli;
mod env;
mod floating_ball;
mod migration;
mod overview;
mod search_export;
mod sync;
mod types;
mod window_watcher;
mod worktrees;

#[cfg(test)]
mod tests;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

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

// Re-export all public APIs so external `crate::t3code::*` callers remain 100% unchanged.
pub use batch::*;
pub use cli::*;
pub use env::*;
pub use floating_ball::*;
pub use migration::*;
pub use overview::*;
pub use search_export::*;
pub use sync::*;
pub use types::*;
pub use window_watcher::*;
pub use worktrees::*;

// Internal cross-submodule helpers shared inside `t3code`.
use batch::{emit_progress, select_t3_threads_to_unarchive};
use cli::{build_t3_cli_command, require_t3_cli, run_t3_cli_raw, T3RpcSession};
use env::{check_tcp_alive, read_runtime_metadata, resolve_t3_cli, RuntimeMetadata};
use floating_ball::{
    is_live_t3_status, is_t3_subagent_thread, load_latest_t3_runs, load_t3_subagents, max_ts,
    ts_gt,
};
use migration::{extract_text_from_content, truncate_chars};
use overview::{open_state_db_readonly, table_exists, table_has_column};
use search_export::{
    collect_t3_waiting_thread_ids, load_t3_active_workflow_waits,
    load_t3_provider_thread_contexts, resolve_t3_awaited_background_tasks,
    resolve_t3_thread_context,
};
use window_watcher::normalize_ws_single;

#[cfg(test)]
use floating_ball::parse_rfc3339_epoch_ms;
#[cfg(test)]
use search_export::{read_claude_jsonl_last_context_from_path, search_t3_conn, MESSAGE_WINDOW};