//! Orca multi-agent desktop workbench integration (Phase 1).
//!
//! Strictly follows ADR-0006:
//! - Online authoritative reads and all write actions go exclusively through the official
//!   `orca --json` CLI (`worktree ps`, `repo list/add`, `agent read/send/launch/installed`,
//!   `worktree activate`, `terminal switch`, `search`).
//! - NEVER reads or writes any private SQLite database or state file under `%APPDATA%\orca\`.
//! - Offline reads gracefully fall back to the ULTE `telemetry_orca_sessions` snapshot in `data.db`.
//! - NEVER calls `orca open` automatically to wake a closed Orca desktop app.

mod stage;
pub use stage::*;
pub mod actions;
pub mod cli;
pub mod floating_ball;
pub mod overview;
pub mod types;
pub mod uia;

#[cfg(test)]
mod tests;

pub use actions::*;
pub use cli::*;
pub use floating_ball::*;
pub use overview::*;
pub use types::*;

/// Default timeout for read-only `orca --json` CLI invocations.
pub(crate) const ORCA_READ_TIMEOUT_MS: u64 = 10_000;
/// Default timeout for mutating / launch `orca --json` CLI invocations.
pub(crate) const ORCA_ACTION_TIMEOUT_MS: u64 = 12_000;
/// Short in-memory TTL cache to deduplicate concurrent main-window + floating-ball + tree polls.
/// Event-driven mutations/file-watchers call `invalidate_orca_overview_cache()` explicitly.
pub(crate) const ORCA_OVERVIEW_CACHE_TTL_MS: u64 = 4_500;
/// Cache TTL for `orca repo list --json` primary path lookup.
pub(crate) const ORCA_REPO_CACHE_TTL_MS: u64 = 300_000;
