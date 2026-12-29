//! Unified cross-engine Agent Tree snapshot builder.
//!
//! Aggregates all 5 managed AI engines (`orca`, `t3`, `claude`, `codex`, `agy`) into a
//! read-only project-rooted forest:
//! `Project -> [Worktree (adaptive)] -> Agent -> Subagent / Fork`
//!
//! Design invariants:
//! - Strictly read-only: never mutates external engine files or runs write commands.
//! - Reuses L1/L2 Orca cross-engine deduplication so Orca-hosted Claude/Codex/AGY
//!   sessions never appear twice.
//! - Applies time-window pruning AFTER building full parent-child lineage so active
//!   leaf nodes always pull in their complete ancestor chain.
//! - Orphan subagents whose parent no longer exists fall back cleanly under their
//!   Worktree/Project with `is_orphan = true`.

use crate::agent_stealth::{self, AgentSessionEntry, AgentStealthOverview, ClaudeSubagentNode};
use crate::antigravity;
use crate::codex::{self, CodexLineageData, CodexSessionEntry};
use crate::db::Database;
use crate::models::{path_key, AgySessionEntry, ProjectRecord};
use crate::orca::{
    self, canonical_sub_agent, OrcaAgentSession, OrcaMainWorktreeFingerprint, OrcaOverview,
    OrcaWorktreeEntry,
};
use crate::t3code::{self, T3Overview, T3ThreadEntry, T3TreeSubagentEntry};
use crate::token_usage_range::ProjectCwdMatcher;
use chrono::DateTime;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::{atomic::{AtomicU64, Ordering}, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const UNASSIGNED_PROJECT_ID: &str = "project:__unassigned__";
const SNAPSHOT_CACHE_TTL: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AgentTreeStats {
    pub project_count: usize,
    pub worktree_count: usize,
    pub agent_count: usize,
    pub subagent_count: usize,
    pub total_nodes: usize,
    pub running_count: usize,
    pub blocked_count: usize,
    pub unread_count: usize,
    pub failed_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AgentTreeNode {
    pub id: String,
    /// `"project" | "worktree" | "agent" | "subagent"`
    pub kind: String,
    /// `"claude" | "codex" | "agy" | "t3" | "orca"` (None for project nodes)
    pub engine: Option<String>,
    /// Underlying sub-agent / provider (e.g. Orca's `"claude"/"codex"/"agy"` or T3 provider)
    pub sub_engine: Option<String>,
    pub title: String,
    pub subtitle: Option<String>,
    /// Role / lineage badge such as `"researcher"`, `"fork"`, `"bot"`, `"worker"`
    pub role_label: Option<String>,
    /// `"running" | "blocked" | "live" | "failed" | "idle" | "archived"`
    pub status: String,
    pub unread: bool,
    pub is_pinned: bool,
    pub is_orphan: bool,
    pub updated_ts: i64,
    pub model: Option<String>,
    pub tool_name: Option<String>,
    pub tokens_used: Option<u64>,
    pub context_max_tokens: Option<u64>,
    pub preview: Option<String>,
    // Navigation & drawer metadata
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub project_path: Option<String>,
    pub project_stage: Option<String>,
    pub project_focus: Option<String>,
    pub worktree_id: Option<String>,
    pub worktree_path: Option<String>,
    pub branch: Option<String>,
    pub is_main_worktree: Option<bool>,
    pub bot_name: Option<String>,
    pub raw_session_id: Option<String>,
    pub claude_job_id: Option<String>,
    pub t3_thread_id: Option<String>,
    pub codex_rollout_path: Option<String>,
    pub orca_session_id: Option<String>,
    pub orca_kind: Option<String>,
    pub orca_workspace_kind: Option<String>,
    pub orca_terminal_handle: Option<String>,
    pub orca_online: Option<bool>,
    // Bubbled-up descendant summary counters (for collapsed badges & ancestor highlighting)
    pub descendant_running: usize,
    pub descendant_blocked: usize,
    pub descendant_unread: usize,
    pub descendant_failed: usize,
    pub descendant_total: usize,
    pub children: Vec<AgentTreeNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AgentTreeSnapshot {
    pub generated_at: i64,
    pub window_hours: Option<u32>,
    pub orca_online: bool,
    pub orca_from_cache: bool,
    pub orca_stale_since_ts: Option<i64>,
    pub roots: Vec<AgentTreeNode>,
    pub stats: AgentTreeStats,
}

#[derive(Debug, Default)]
pub struct AgentTreeInput {
    pub now_ts: i64,
    pub window_hours: Option<u32>,
    pub enabled_engines: Vec<String>,
    pub projects: Vec<ProjectRecord>,
    pub orca_overview: Option<OrcaOverview>,
    pub t3_overview: Option<T3Overview>,
    pub t3_subagents: Vec<T3TreeSubagentEntry>,
    pub claude_overview: Option<AgentStealthOverview>,
    pub claude_subagents: Vec<ClaudeSubagentNode>,
    pub codex_sessions: Vec<CodexSessionEntry>,
    pub codex_lineage: CodexLineageData,
    pub agy_sessions: Vec<AgySessionEntry>,
}

type CacheKey = (Vec<String>, Option<String>, Option<String>);

#[derive(Default)]
struct SnapshotCache {
    invalidated_through: u64,
    entries: HashMap<CacheKey, Arc<Scan>>,
}

struct Scan {
    generation: u64,
    force: bool,
    result: OnceLock<(Instant, AgentTreeSnapshot)>,
}

impl SnapshotCache {
    fn reserve(&mut self, key: CacheKey, generation: u64, force: bool) -> Arc<Scan> {
        let fresh = || Arc::new(Scan { generation, force, result: OnceLock::new() });
        if generation <= self.invalidated_through {
            return fresh();
        }
        if let Some(scan) = self.entries.get(&key) {
            if generation <= scan.generation {
                // A queued force may still need a fresh scan, but cannot displace a newer slot.
                return if force && !scan.force { fresh() } else { scan.clone() };
            }
            if !force && scan.result.get()
                .is_none_or(|(at, _)| at.elapsed() < SNAPSHOT_CACHE_TTL) {
                return scan.clone();
            }
        }
        if self.entries.len() >= 8 && !self.entries.contains_key(&key) {
            while self.entries.len() >= 8 {
                let Some(oldest) = self
                    .entries
                    .iter()
                    .filter(|(_, scan)| scan.result.get().is_some())
                    .min_by_key(|(_, scan)| scan.generation)
                    .map(|(key, _)| key.clone())
                else {
                    break;
                };
                self.entries.remove(&oldest);
            }
        }
        let scan = fresh();
        self.entries.insert(key, scan.clone());
        scan
    }

    fn invalidate(&mut self, generation: u64) {
        self.invalidated_through = generation;
        self.entries.clear();
    }
}

static TREE_SNAPSHOT_CACHE: OnceLock<Mutex<SnapshotCache>> = OnceLock::new();

pub(crate) fn next_tree_generation() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

fn tree_cache() -> std::sync::MutexGuard<'static, SnapshotCache> {
    TREE_SNAPSHOT_CACHE.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

pub fn invalidate_agent_tree_cache() {
    tree_cache().invalidate(next_tree_generation());
}

#[cfg(test)]
mod scan_tests {
    use super::*;

    #[test]
    fn delayed_force_cannot_replace_newer_ordinary_scan() {
        let key = (vec!["orca".into()], None, None);
        let finish = |n| (Instant::now(), AgentTreeSnapshot { generated_at: n, ..Default::default() });
        for completed in [true, false] {
            let mut cache = SnapshotCache::default();
            let newer = cache.reserve(key.clone(), 2, false);
            if completed {
                newer.result.set(finish(2)).unwrap();
            }
            let late = cache.reserve(key.clone(), 1, true);
            assert!(late.force);
            assert!(Arc::ptr_eq(&newer, &cache.reserve(key.clone(), 3, false)));
            late.result.set(finish(1)).unwrap();
            assert_eq!(newer.result.get_or_init(|| finish(2)).1.generated_at, 2);
            assert!(Arc::ptr_eq(&newer, &cache.reserve(key.clone(), 4, false)));
            cache.invalidate(5);
            let detached = cache.reserve(key.clone(), 1, true);
            assert!(std::panic::catch_unwind(|| detached.result.get_or_init(|| panic!("failed"))).is_err());
            assert!(cache.entries.is_empty());
            let retry = cache.reserve(key.clone(), 6, false);
            assert_eq!(retry.result.get_or_init(|| finish(6)).1.generated_at, 6);
        }
    }

    #[test]
    fn tree_scan_generation_fences_late_completion_and_invalidation() {
        let mut cache = SnapshotCache::default();
        let key = (vec!["orca".into()], None, None);
        let old = cache.reserve(key.clone(), 1, false);
        let forced = cache.reserve(key.clone(), 2, true);
        assert!(Arc::ptr_eq(&forced, &cache.reserve(key.clone(), 3, false)));
        assert!(Arc::ptr_eq(&forced, &cache.reserve(key.clone(), 1, true)));
        let other = cache.reserve((key.0.clone(), Some("other".into()), None), 4, false);
        assert!(!Arc::ptr_eq(&forced, &other));
        let finish = |n| (Instant::now(), AgentTreeSnapshot { generated_at: n, ..Default::default() });
        forced.result.set(finish(2)).unwrap();
        old.result.set(finish(1)).unwrap();
        assert_eq!(cache.reserve(key.clone(), 5, false).result.get().unwrap().1.generated_at, 2);
        let pending = cache.reserve(key.clone(), 6, true);
        cache.invalidate(7);
        pending.result.set(finish(6)).unwrap();
        cache.reserve(key.clone(), 6, true).result.set(finish(6)).unwrap();
        assert!(cache.entries.is_empty());
        let retry = cache.reserve(key.clone(), 8, true);
        assert!(std::panic::catch_unwind(|| retry.result.get_or_init(|| panic!("scan"))).is_err());
        let recovered = cache.reserve(key, 9, false);
        assert_eq!(recovered.result.get_or_init(|| finish(9)).1.generated_at, 9);
    }

    #[test]
    fn p2_08_stress_over_eight_distinct_keys_restores_capacity_and_isolates_windows() {
        let mut cache = SnapshotCache::default();
        let finish = |n| (Instant::now(), AgentTreeSnapshot { generated_at: n, ..Default::default() });

        // Reserve 12 distinct keys concurrently before any complete
        let mut pending = Vec::new();
        for i in 1..=12u64 {
            let k = (vec!["orca".into()], Some(format!("home-{i}")), None);
            pending.push((i, cache.reserve(k, i, false)));
        }
        assert_eq!(cache.entries.len(), 12);

        // Complete all 12 in-flight slots
        for (i, scan) in pending {
            scan.result.set(finish(i as i64)).unwrap();
        }

        // Next distinct key must restore cache capacity back to <= 8
        let next_key = (vec!["orca".into()], Some("home-13".into()), None);
        let next = cache.reserve(next_key, 13, false);
        next.result.set(finish(13)).unwrap();
        assert!(
            cache.entries.len() <= 8,
            "completed in-flight burst must shrink cache back to <= 8 entries, got {}",
            cache.entries.len()
        );

        // Rapid window switching on the same full snapshot must not bleed across 24h / 7d / all
        let now = 1_765_000_000i64;
        let full = assemble_agent_tree(AgentTreeInput {
            now_ts: now,
            window_hours: None,
            enabled_engines: vec!["orca".into()],
            projects: vec![],
            orca_overview: Some(OrcaOverview {
                online: true,
                sessions: vec![
                    OrcaAgentSession {
                        orca_session_id: "recent-2h".into(),
                        state: "done".into(),
                        title: "Recent".into(),
                        worktree_path: "E:/code/W".into(),
                        updated_ts: now - 2 * 3600,
                        ..Default::default()
                    },
                    OrcaAgentSession {
                        orca_session_id: "mid-3d".into(),
                        state: "done".into(),
                        title: "Mid".into(),
                        worktree_path: "E:/code/W".into(),
                        updated_ts: now - 3 * 86_400,
                        ..Default::default()
                    },
                    OrcaAgentSession {
                        orca_session_id: "old-20d".into(),
                        state: "done".into(),
                        title: "Old".into(),
                        worktree_path: "E:/code/W".into(),
                        updated_ts: now - 20 * 86_400,
                        ..Default::default()
                    },
                ],
                ..Default::default()
            }),
            ..Default::default()
        });
        let w24 = apply_window_to_snapshot(&full, Some(24));
        let w7d = apply_window_to_snapshot(&full, Some(24 * 7));
        let wall = apply_window_to_snapshot(&full, None);
        assert_eq!(w24.stats.agent_count, 1);
        assert_eq!(w7d.stats.agent_count, 2);
        assert_eq!(wall.stats.agent_count, 3);
    }
}

/// Live entry point called by Tauri command `get_agent_tree_snapshot`.
/// Fetches all 5 enabled engines concurrently via `std::thread::scope` and caches the
/// full unarchived snapshot so time-window switches (`24h` / `7d` / `all`) run in <1ms.
pub fn get_agent_tree_snapshot(
    db: &Database,
    window_hours: Option<u32>,
    force_refresh: bool,
    generation: u64,
    t3_home_override: Option<&str>,
    orca_cli_override: Option<&str>,
) -> Result<AgentTreeSnapshot, String> {
    let settings = db.get_settings().unwrap_or_default();
    let mut enabled_engines: Vec<String> = settings
        .enabled_ai_engines
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    if enabled_engines.is_empty() {
        enabled_engines = vec![
            "claude".into(),
            "agy".into(),
            "t3".into(),
            "codex".into(),
            "orca".into(),
        ];
    }
    enabled_engines.sort();
    enabled_engines.dedup();

    let key = (enabled_engines.clone(), t3_home_override.map(path_key), orca_cli_override.map(path_key));
    let scan = tree_cache().reserve(key, generation, force_refresh);
    // A replaced or invalidated scan can only finish into its own detached slot.
    let (_, full) = scan.result.get_or_init(|| {
        let full = scan_tree(db, enabled_engines, scan.force, t3_home_override, orca_cli_override);
        (Instant::now(), full)
    });
    Ok(apply_window_to_snapshot(full, window_hours))
}

fn scan_tree(
    db: &Database,
    enabled_engines: Vec<String>,
    force_refresh: bool,
    t3_home_override: Option<&str>,
    orca_cli_override: Option<&str>,
) -> AgentTreeSnapshot {
    let projects = db.list_projects().unwrap_or_default();
    let now_ts = now_unix_secs();
    let enabled_set: HashSet<&str> = enabled_engines.iter().map(String::as_str).collect();
    let run_orca = enabled_set.contains("orca");
    let run_t3 = enabled_set.contains("t3");
    let run_claude = enabled_set.contains("claude");
    let run_codex = enabled_set.contains("codex");
    let run_agy = enabled_set.contains("agy");

    // Fetch all enabled engines in parallel so wall time = max(engine_i) instead of sum(engine_i)
    let (
        orca_overview,
        (t3_overview, t3_subagents),
        (claude_overview, claude_subagents),
        (codex_sessions, codex_lineage),
        agy_sessions,
    ) = std::thread::scope(|s| {
        let h_orca = s.spawn(|| {
            if run_orca {
                Some(orca::get_orca_overview(
                    db,
                    orca_cli_override,
                    &projects,
                    force_refresh,
                ))
            } else {
                None
            }
        });
        let h_t3 = s.spawn(|| {
            if run_t3 {
                t3code::load_t3_tree_bundle_cached(t3_home_override, &projects, force_refresh)
            } else {
                (None, Vec::new())
            }
        });
        let h_claude = s.spawn(|| {
            if run_claude {
                let ov = agent_stealth::inspect_agent_stealth_state_cached(if force_refresh {
                    Duration::from_secs(0)
                } else {
                    Duration::from_secs(4)
                })
                .ok();
                let subs = if let Some(ref stealth) = ov {
                    let sids: HashSet<String> = stealth
                        .visible_agents
                        .iter()
                        .filter_map(|a| a.session_id.clone())
                        .filter(|sid| !sid.trim().is_empty())
                        .take(120)
                        .collect();
                    agent_stealth::scan_claude_subagents_for_sessions(&sids)
                } else {
                    Vec::new()
                };
                (ov, subs)
            } else {
                (None, Vec::new())
            }
        });
        let h_codex = s.spawn(|| {
            if run_codex {
                codex::list_codex_tree_data(force_refresh)
            } else {
                (Vec::new(), CodexLineageData::default())
            }
        });
        let h_agy = s.spawn(|| {
            if run_agy {
                antigravity::list_agy_sessions(true)
            } else {
                Vec::new()
            }
        });

        (
            h_orca.join().unwrap_or(None),
            h_t3.join().unwrap_or_else(|_| (None, Vec::new())),
            h_claude.join().unwrap_or_else(|_| (None, Vec::new())),
            h_codex
                .join()
                .unwrap_or_else(|_| (Vec::new(), CodexLineageData::default())),
            h_agy.join().unwrap_or_default(),
        )
    });

    // Always assemble & cache the complete unarchived forest (window_hours = None)
    assemble_agent_tree(AgentTreeInput {
        now_ts,
        window_hours: None,
        enabled_engines: enabled_engines.clone(),
        projects,
        orca_overview,
        t3_overview,
        t3_subagents,
        claude_overview,
        claude_subagents,
        codex_sessions,
        codex_lineage,
        agy_sessions,
    })
}

fn apply_window_to_snapshot(
    full_snap: &AgentTreeSnapshot,
    window_hours: Option<u32>,
) -> AgentTreeSnapshot {
    let Some(hours) = window_hours else {
        return full_snap.clone();
    };
    let min_ts = full_snap.generated_at.saturating_sub(i64::from(hours) * 3600);
    let mut roots = Vec::with_capacity(full_snap.roots.len());
    for root in &full_snap.roots {
        let mut cloned = root.clone();
        if !prune_by_window(&mut cloned, min_ts) {
            continue;
        }
        rollup_and_sort(&mut cloned);
        if !cloned.children.is_empty() {
            roots.push(cloned);
        }
    }
    roots.sort_by(compare_tree_nodes);
    let mut stats = AgentTreeStats::default();
    for r in &roots {
        accumulate_stats(r, &mut stats);
    }
    AgentTreeSnapshot {
        generated_at: full_snap.generated_at,
        window_hours: Some(hours),
        orca_online: full_snap.orca_online,
        orca_from_cache: full_snap.orca_from_cache,
        orca_stale_since_ts: full_snap.orca_stale_since_ts,
        roots,
        stats,
    }
}

// ============================================================================
// Pure Assembly Engine (fully unit-testable)
// ============================================================================

#[derive(Debug, Clone)]
struct WorktreeBucket {
    node: AgentTreeNode,
    parent_worktree_id: Option<String>,
    is_main: bool,
    agents: Vec<AgentTreeNode>,
}

#[derive(Debug, Default)]
struct ProjectBucket {
    project: Option<ProjectRecord>,
    worktrees: HashMap<String, WorktreeBucket>,
    direct_agents: Vec<AgentTreeNode>,
}

pub fn assemble_agent_tree(input: AgentTreeInput) -> AgentTreeSnapshot {
    let enabled: HashSet<String> = input
        .enabled_engines
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .collect();
    let allow_engine = |e: &str| enabled.is_empty() || enabled.contains(e);

    let matcher = ProjectCwdMatcher::from_items(input.projects.iter(), |p| p);
    let project_by_id: HashMap<&str, &ProjectRecord> = input
        .projects
        .iter()
        .map(|p| (p.id.as_str(), p))
        .collect();

    let (orca_online, orca_from_cache, orca_stale_since_ts, linked_wt_paths, main_fps) =
        if let Some(ref ov) = input.orca_overview {
            (
                ov.online,
                ov.from_cache,
                ov.stale_since_ts,
                ov.linked_worktree_paths.clone(),
                ov.main_worktree_fingerprints.clone(),
            )
        } else {
            (false, false, None, Vec::new(), Vec::new())
        };

    let mut buckets: HashMap<String, ProjectBucket> = HashMap::new();

    // 1. Orca
    if allow_engine("orca") {
        if let Some(ref ov) = input.orca_overview {
            ingest_orca(ov, &matcher, &project_by_id, &mut buckets);
        }
    }

    // 2. T3 Code
    if allow_engine("t3") {
        if let Some(ref ov) = input.t3_overview {
            ingest_t3(
                ov,
                &input.t3_subagents,
                &matcher,
                &project_by_id,
                &mut buckets,
            );
        }
    }

    // 3. Claude Code
    if allow_engine("claude") {
        if let Some(ref ov) = input.claude_overview {
            ingest_claude(
                ov,
                &input.claude_subagents,
                &matcher,
                &linked_wt_paths,
                &main_fps,
                &mut buckets,
            );
        }
    }

    // 4. Codex
    if allow_engine("codex") {
        ingest_codex(
            &input.codex_sessions,
            &input.codex_lineage,
            &matcher,
            &linked_wt_paths,
            &main_fps,
            &mut buckets,
        );
    }

    // 5. AGY
    if allow_engine("agy") {
        ingest_agy(
            &input.agy_sessions,
            &matcher,
            &linked_wt_paths,
            &main_fps,
            &mut buckets,
        );
    }

    // Build Project roots with adaptive Worktree layer (Q6)
    let cutoff = input
        .window_hours
        .map(|h| input.now_ts.saturating_sub(i64::from(h) * 3600));

    let mut roots: Vec<AgentTreeNode> = Vec::new();
    for (proj_key, bucket) in buckets {
        let mut root = build_project_root(&proj_key, bucket);
        // Apply time-window pruning bottom-up (preserving full ancestor chain of any hot/recent leaf)
        if let Some(min_ts) = cutoff {
            if !prune_by_window(&mut root, min_ts) {
                continue;
            }
        } else if root.children.is_empty() {
            continue;
        }
        rollup_and_sort(&mut root);
        if root.children.is_empty() {
            continue;
        }
        roots.push(root);
    }

    roots.sort_by(compare_tree_nodes);

    let mut stats = AgentTreeStats::default();
    for r in &roots {
        accumulate_stats(r, &mut stats);
    }

    AgentTreeSnapshot {
        generated_at: input.now_ts,
        window_hours: input.window_hours,
        orca_online,
        orca_from_cache,
        orca_stale_since_ts,
        roots,
        stats,
    }
}

// ----------------------------------------------------------------------------
// Engine Ingestors
// ----------------------------------------------------------------------------

fn ingest_orca(
    ov: &OrcaOverview,
    matcher: &ProjectCwdMatcher<'_, ProjectRecord>,
    project_by_id: &HashMap<&str, &ProjectRecord>,
    buckets: &mut HashMap<String, ProjectBucket>,
) {
    let wt_by_id: HashMap<&str, &OrcaWorktreeEntry> = ov
        .worktrees
        .iter()
        .map(|w| (w.worktree_id.as_str(), w))
        .collect();

    // Only keep non-archived sessions (unless needed as parent of a non-archived child)
    let active_sessions: Vec<&OrcaAgentSession> = ov
        .sessions
        .iter()
        .filter(|s| !s.is_archived)
        .collect();
    if active_sessions.is_empty() {
        return;
    }

    // Build lookup for parent resolution by pane_key or session_id
    let mut sid_by_pane: HashMap<String, String> = HashMap::new();
    for s in &active_sessions {
        if let Some(ref pk) = s.pane_key {
            sid_by_pane.insert(pk.clone(), s.orca_session_id.clone());
        }
        sid_by_pane.insert(s.orca_session_id.clone(), s.orca_session_id.clone());
    }

    let mut parent_of: HashMap<String, String> = HashMap::new();
    for s in &active_sessions {
        if let Some(ref ppk) = s.parent_pane_key {
            let resolved = sid_by_pane
                .get(ppk)
                .cloned()
                .or_else(|| {
                    extract_sid_from_pane_key(ppk)
                        .and_then(|sid| sid_by_pane.get(&sid).cloned())
                });
            if let Some(pid) = resolved {
                if pid != s.orca_session_id {
                    parent_of.insert(s.orca_session_id.clone(), pid);
                }
            }
        }
    }

    // Break any cycle defensively
    break_parent_cycles(&mut parent_of);

    // Build AgentTreeNode for every Orca session (including inline `children`)
    let mut nodes_by_sid: HashMap<String, AgentTreeNode> = HashMap::new();
    let mut wt_of_sid: HashMap<String, String> = HashMap::new();
    let mut proj_of_sid: HashMap<String, Option<ProjectRecord>> = HashMap::new();

    for s in &active_sessions {
        let matched_proj = s
            .project_id
            .as_deref()
            .and_then(|pid| project_by_id.get(pid).copied())
            .or_else(|| s.repo_path.as_deref().and_then(|rp| matcher.match_cwd(Some(rp))))
            .or_else(|| {
                if !s.worktree_path.is_empty() {
                    matcher.match_cwd(Some(&s.worktree_path))
                } else {
                    None
                }
            })
            .cloned();

        let is_child = parent_of.contains_key(&s.orca_session_id) || s.folded_child;
        let is_orphan = s.parent_pane_key.is_some() && !parent_of.contains_key(&s.orca_session_id);
        let status = map_orca_tree_status(s);
        let role_label = if let Some(ref b) = s.bot_name {
            Some(format!("bot:{b}"))
        } else if is_child {
            Some("worker".to_string())
        } else if s.kind == "terminal" {
            Some("terminal".to_string())
        } else {
            None
        };

        let preview = non_empty_str(&s.last_assistant_message)
            .or_else(|| s.cached_excerpt.clone().filter(|t| !t.trim().is_empty()))
            .or_else(|| non_empty_str(&s.prompt));

        let mut node = AgentTreeNode {
            id: format!("orca:{}", s.orca_session_id),
            kind: if is_child || is_orphan {
                "subagent".into()
            } else {
                "agent".into()
            },
            engine: Some("orca".into()),
            sub_engine: non_empty_str(&canonical_sub_agent(&s.sub_agent)),
            title: if s.title.trim().is_empty() {
                format!("Orca {} 会话", s.sub_agent)
            } else {
                s.title.clone()
            },
            subtitle: s.branch.clone().or_else(|| non_empty_str(&s.worktree_name)),
            role_label,
            status,
            unread: s.unread,
            is_pinned: s.is_pinned,
            is_orphan,
            updated_ts: s.updated_ts,
            model: None,
            tool_name: s.tool_name.clone(),
            tokens_used: None,
            context_max_tokens: None,
            preview,
            project_id: matched_proj.as_ref().map(|p| p.id.clone()),
            project_name: matched_proj
                .as_ref()
                .map(project_display_name)
                .or_else(|| non_empty_str(&s.repo_name)),
            project_path: matched_proj
                .as_ref()
                .map(|p| p.path.clone())
                .or_else(|| s.repo_path.clone())
                .or_else(|| non_empty_str(&s.worktree_path)),
            project_stage: matched_proj.as_ref().map(|p| p.stage.as_str().to_string()),
            project_focus: matched_proj.as_ref().and_then(|p| non_empty_str(&p.current_focus)),
            worktree_id: non_empty_str(&s.worktree_id),
            worktree_path: non_empty_str(&s.worktree_path),
            branch: s.branch.clone(),
            is_main_worktree: Some(s.is_main_worktree),
            bot_name: s.bot_name.clone(),
            raw_session_id: Some(s.orca_session_id.clone()),
            orca_session_id: Some(s.orca_session_id.clone()),
            orca_kind: Some(s.kind.clone()),
            orca_workspace_kind: Some(s.workspace_kind.clone()),
            orca_terminal_handle: s.terminal_handle.clone(),
            orca_online: Some(ov.online),
            ..Default::default()
        };

        // Attach inline `agents[].children` that aren't already represented as sibling sessions
        for child in &s.children {
            if sid_by_pane.contains_key(&child.id) {
                continue;
            }
            let child_status = match child.state.as_str() {
                "blocked" | "waiting" => "blocked".into(),
                "working" => "running".into(),
                _ => {
                    if child
                        .outcome
                        .as_deref()
                        .is_some_and(|o| matches!(o.to_ascii_lowercase().as_str(), "error" | "failed"))
                    {
                        "failed".into()
                    } else {
                        "idle".into()
                    }
                }
            };
            node.children.push(AgentTreeNode {
                id: format!("orca-sub:{}:{}", s.orca_session_id, child.id),
                kind: "subagent".into(),
                engine: Some("orca".into()),
                sub_engine: child
                    .agent_type
                    .as_deref()
                    .map(canonical_sub_agent)
                    .or_else(|| node.sub_engine.clone()),
                title: child.title.clone(),
                subtitle: child.tool_name.clone(),
                role_label: child.agent_type.clone().or_else(|| Some("subagent".into())),
                status: child_status,
                updated_ts: child.updated_ts.max(s.updated_ts),
                tool_name: child.tool_name.clone(),
                project_id: node.project_id.clone(),
                project_name: node.project_name.clone(),
                project_path: node.project_path.clone(),
                worktree_id: node.worktree_id.clone(),
                worktree_path: node.worktree_path.clone(),
                branch: node.branch.clone(),
                is_main_worktree: node.is_main_worktree,
                orca_session_id: Some(s.orca_session_id.clone()),
                orca_kind: node.orca_kind.clone(),
                orca_workspace_kind: node.orca_workspace_kind.clone(),
                orca_online: Some(ov.online),
                ..Default::default()
            });
        }

        wt_of_sid.insert(s.orca_session_id.clone(), s.worktree_id.clone());
        proj_of_sid.insert(s.orca_session_id.clone(), matched_proj);
        nodes_by_sid.insert(s.orca_session_id.clone(), node);
    }

    // Assemble session parent-child forest
    let top_nodes = assemble_forest_from_parent_map(nodes_by_sid, &parent_of);

    // Mount top-level Orca sessions into Project -> Worktree buckets
    for node in top_nodes {
        let sid = node.orca_session_id.clone().unwrap_or_default();
        let proj = proj_of_sid.get(&sid).cloned().flatten();
        let wt_id = wt_of_sid.get(&sid).cloned().unwrap_or_default();
        let wt_meta = wt_by_id.get(wt_id.as_str()).copied();

        let proj_key = proj
            .as_ref()
            .map(|p| p.id.clone())
            .unwrap_or_else(|| UNASSIGNED_PROJECT_ID.to_string());
        let bucket = buckets
            .entry(proj_key)
            .or_insert_with(|| ProjectBucket {
                project: proj.clone(),
                ..Default::default()
            });

        if !wt_id.is_empty() {
            let wt_key = format!("orca-wt:{wt_id}");
            let is_main = wt_meta
                .map(|w| w.is_main_worktree && w.parent_worktree_id.is_none() && w.bot_name.is_none())
                .unwrap_or_else(|| node.is_main_worktree.unwrap_or(true) && node.bot_name.is_none());
            let parent_wt_key = wt_meta
                .and_then(|w| w.parent_worktree_id.as_ref())
                .map(|pid| format!("orca-wt:{pid}"));

            let wt_bucket = bucket.worktrees.entry(wt_key.clone()).or_insert_with(|| {
                let wt_title = wt_meta
                    .map(|w| {
                        if let Some(ref b) = w.bot_name {
                            format!("Bot · {b}")
                        } else if !w.display_name.trim().is_empty() {
                            w.display_name.clone()
                        } else if let Some(ref br) = w.branch {
                            br.clone()
                        } else {
                            w.repo_name.clone()
                        }
                    })
                    .or_else(|| node.branch.clone())
                    .unwrap_or_else(|| "Worktree".into());
                WorktreeBucket {
                    node: AgentTreeNode {
                        id: wt_key.clone(),
                        kind: "worktree".into(),
                        engine: Some("orca".into()),
                        title: wt_title,
                        subtitle: wt_meta.and_then(|w| w.branch.clone()).or_else(|| node.branch.clone()),
                        role_label: if wt_meta.and_then(|w| w.bot_name.as_ref()).is_some() {
                            Some("bot".into())
                        } else if !is_main {
                            Some("linked".into())
                        } else {
                            Some("main".into())
                        },
                        status: "idle".into(),
                        updated_ts: wt_meta.map(|w| w.last_activity_ts).unwrap_or(node.updated_ts),
                        project_id: proj.as_ref().map(|p| p.id.clone()),
                        project_name: proj.as_ref().map(project_display_name),
                        project_path: proj.as_ref().map(|p| p.path.clone()),
                        worktree_id: Some(wt_id.clone()),
                        worktree_path: wt_meta
                            .map(|w| w.path.clone())
                            .or_else(|| node.worktree_path.clone()),
                        branch: wt_meta.and_then(|w| w.branch.clone()).or_else(|| node.branch.clone()),
                        is_main_worktree: Some(is_main),
                        bot_name: wt_meta.and_then(|w| w.bot_name.clone()),
                        orca_workspace_kind: wt_meta.map(|w| w.workspace_kind.clone()),
                        orca_online: Some(ov.online),
                        ..Default::default()
                    },
                    parent_worktree_id: parent_wt_key,
                    is_main,
                    agents: Vec::new(),
                }
            });
            wt_bucket.agents.push(node);
        } else {
            bucket.direct_agents.push(node);
        }
    }

    // Ensure ancestor worktrees referenced by `parent_worktree_id` exist even if they hold no active agents
    for bucket in buckets.values_mut() {
        let missing_parents: Vec<(String, String)> = bucket
            .worktrees
            .values()
            .filter_map(|wb| {
                let pkey = wb.parent_worktree_id.as_ref()?;
                if bucket.worktrees.contains_key(pkey) {
                    return None;
                }
                let raw_pid = pkey.strip_prefix("orca-wt:")?;
                Some((pkey.clone(), raw_pid.to_string()))
            })
            .collect();

        for (pkey, raw_pid) in missing_parents {
            if let Some(w) = wt_by_id.get(raw_pid.as_str()).copied() {
                let is_main = w.is_main_worktree && w.parent_worktree_id.is_none();
                bucket.worktrees.entry(pkey.clone()).or_insert_with(|| WorktreeBucket {
                    node: AgentTreeNode {
                        id: pkey,
                        kind: "worktree".into(),
                        engine: Some("orca".into()),
                        title: if !w.display_name.trim().is_empty() {
                            w.display_name.clone()
                        } else {
                            w.branch.clone().unwrap_or_else(|| w.repo_name.clone())
                        },
                        subtitle: w.branch.clone(),
                        role_label: Some(if is_main { "main" } else { "linked" }.into()),
                        status: "idle".into(),
                        updated_ts: w.last_activity_ts,
                        project_id: bucket.project.as_ref().map(|p| p.id.clone()),
                        project_name: bucket.project.as_ref().map(project_display_name),
                        project_path: bucket.project.as_ref().map(|p| p.path.clone()),
                        worktree_id: Some(w.worktree_id.clone()),
                        worktree_path: Some(w.path.clone()),
                        branch: w.branch.clone(),
                        is_main_worktree: Some(is_main),
                        bot_name: w.bot_name.clone(),
                        orca_workspace_kind: Some(w.workspace_kind.clone()),
                        orca_online: Some(ov.online),
                        ..Default::default()
                    },
                    parent_worktree_id: w
                        .parent_worktree_id
                        .as_ref()
                        .map(|pid| format!("orca-wt:{pid}")),
                    is_main,
                    agents: Vec::new(),
                });
            }
        }
    }
}

fn ingest_t3(
    ov: &T3Overview,
    subagents: &[T3TreeSubagentEntry],
    matcher: &ProjectCwdMatcher<'_, ProjectRecord>,
    project_by_id: &HashMap<&str, &ProjectRecord>,
    buckets: &mut HashMap<String, ProjectBucket>,
) {
    let active_threads: Vec<&T3ThreadEntry> = ov
        .threads
        .iter()
        .filter(|t| !t.is_archived && !t.is_settled)
        .collect();
    if active_threads.is_empty() && subagents.is_empty() {
        return;
    }

    let t3_proj_link: HashMap<&str, Option<&str>> = ov
        .projects
        .iter()
        .map(|p| (p.project_id.as_str(), p.linked_ai_pm_project_id.as_deref()))
        .collect();

    let thread_id_set: HashSet<&str> = active_threads
        .iter()
        .map(|t| t.thread_id.as_str())
        .collect();

    struct T3ThreadMountMeta {
        project: Option<ProjectRecord>,
        worktree_path: Option<String>,
        branch: Option<String>,
        workspace_root: String,
    }

    let mut parent_of: HashMap<String, String> = HashMap::new();
    let mut nodes_by_tid: HashMap<String, AgentTreeNode> = HashMap::new();
    let mut meta_by_tid: HashMap<String, T3ThreadMountMeta> = HashMap::new();

    for t in &active_threads {
        let matched_proj = t3_proj_link
            .get(t.project_id.as_str())
            .and_then(|opt| *opt)
            .and_then(|pid| project_by_id.get(pid).copied())
            .or_else(|| {
                if !t.workspace_root.is_empty() {
                    matcher.match_cwd(Some(&t.workspace_root))
                } else {
                    None
                }
            })
            .or_else(|| {
                t.worktree_path
                    .as_deref()
                    .and_then(|wp| matcher.match_cwd(Some(wp)))
            })
            .cloned();

        let has_live_parent = t
            .parent_thread_id
            .as_deref()
            .is_some_and(|p| p != t.thread_id && thread_id_set.contains(p));
        if let Some(ref pid) = t.parent_thread_id {
            if has_live_parent {
                parent_of.insert(t.thread_id.clone(), pid.clone());
            }
        }
        let is_orphan = (t.is_subagent || t.parent_thread_id.is_some()) && !has_live_parent;
        let status = map_t3_tree_status(t);
        let updated_ts = parse_iso_ts(Some(&t.updated_at)).unwrap_or(0);

        let node = AgentTreeNode {
            id: format!("t3:{}", t.thread_id),
            kind: if t.is_subagent || has_live_parent || is_orphan {
                "subagent".into()
            } else {
                "agent".into()
            },
            engine: Some("t3".into()),
            sub_engine: non_empty_str(&t.provider),
            title: if t.title.trim().is_empty() {
                format!("T3 会话 {}", t.thread_id.chars().take(8).collect::<String>())
            } else {
                t.title.clone()
            },
            subtitle: t.branch.clone().or_else(|| t.model.clone()),
            role_label: if t.is_subagent {
                Some("subagent".into())
            } else if has_live_parent {
                Some("child".into())
            } else {
                None
            },
            status,
            unread: false,
            is_pinned: t.is_pinned,
            is_orphan,
            updated_ts,
            model: t.model.clone(),
            tool_name: t.active_subagent_title.clone().or_else(|| t.waiting_task_title.clone()),
            tokens_used: t.context_used_tokens,
            context_max_tokens: t.context_max_tokens,
            preview: t.active_subagent_title.clone().or_else(|| t.waiting_task_title.clone()),
            project_id: matched_proj.as_ref().map(|p| p.id.clone()),
            project_name: matched_proj
                .as_ref()
                .map(project_display_name)
                .or_else(|| non_empty_str(&t.project_title)),
            project_path: matched_proj
                .as_ref()
                .map(|p| p.path.clone())
                .or_else(|| non_empty_str(&t.workspace_root)),
            project_stage: matched_proj.as_ref().map(|p| p.stage.as_str().to_string()),
            project_focus: matched_proj.as_ref().and_then(|p| non_empty_str(&p.current_focus)),
            worktree_path: t.worktree_path.clone(),
            branch: t.branch.clone(),
            is_main_worktree: Some(
                t.worktree_path
                    .as_deref()
                    .is_none_or(|wp| path_key(wp) == path_key(&t.workspace_root)),
            ),
            raw_session_id: Some(t.thread_id.clone()),
            t3_thread_id: Some(t.thread_id.clone()),
            ..Default::default()
        };

        meta_by_tid.insert(
            t.thread_id.clone(),
            T3ThreadMountMeta {
                project: matched_proj,
                worktree_path: t.worktree_path.clone(),
                branch: t.branch.clone(),
                workspace_root: t.workspace_root.clone(),
            },
        );
        nodes_by_tid.insert(t.thread_id.clone(), node);
    }

    // Attach projection subagent records that are NOT already represented by a T3ThreadEntry
    for sub in subagents {
        if let Some(ref ctid) = sub.child_thread_id {
            if nodes_by_tid.contains_key(ctid) {
                continue;
            }
        }
        let Some(parent) = nodes_by_tid.get_mut(&sub.parent_thread_id) else {
            continue;
        };
        let status = match sub.status.to_ascii_lowercase().as_str() {
            "running" | "working" | "in_progress" | "queued" | "pending" => "running".into(),
            "waiting" | "blocked" | "needs_input" => "blocked".into(),
            "failed" | "error" => "failed".into(),
            _ => "idle".into(),
        };
        parent.children.push(AgentTreeNode {
            id: format!("t3-sub:{}", sub.subagent_id),
            kind: "subagent".into(),
            engine: Some("t3".into()),
            sub_engine: non_empty_str(&sub.provider).or_else(|| parent.sub_engine.clone()),
            title: sub.title.clone(),
            subtitle: sub.model.clone(),
            role_label: if sub.origin == "provider_native" {
                Some("subagent".into())
            } else {
                non_empty_str(&sub.origin).or_else(|| Some("subagent".into()))
            },
            status,
            updated_ts: sub.updated_ts.max(parent.updated_ts),
            model: sub.model.clone(),
            project_id: parent.project_id.clone(),
            project_name: parent.project_name.clone(),
            project_path: parent.project_path.clone(),
            worktree_path: parent.worktree_path.clone(),
            branch: parent.branch.clone(),
            t3_thread_id: sub
                .child_thread_id
                .clone()
                .or_else(|| Some(sub.parent_thread_id.clone())),
            ..Default::default()
        });
    }

    break_parent_cycles(&mut parent_of);
    let top_nodes = assemble_forest_from_parent_map(nodes_by_tid, &parent_of);

    for node in top_nodes {
        let tid = node.t3_thread_id.clone().unwrap_or_default();
        let (proj, wt_path, branch, ws_root) = meta_by_tid
            .remove(&tid)
            .map(|m| (m.project, m.worktree_path, m.branch, m.workspace_root))
            .unwrap_or((None, None, None, String::new()));

        let proj_key = proj
            .as_ref()
            .map(|p| p.id.clone())
            .unwrap_or_else(|| UNASSIGNED_PROJECT_ID.to_string());
        let bucket = buckets
            .entry(proj_key)
            .or_insert_with(|| ProjectBucket {
                project: proj.clone(),
                ..Default::default()
            });

        let is_linked_wt = wt_path
            .as_deref()
            .is_some_and(|wp| !wp.trim().is_empty() && path_key(wp) != path_key(&ws_root));

        if is_linked_wt {
            let wp = wt_path.unwrap_or_default();
            let wt_key = format!("t3-wt:{}", path_key(&wp));
            let wt_label = branch
                .clone()
                .or_else(|| {
                    std::path::Path::new(&wp)
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                })
                .unwrap_or_else(|| "T3 Worktree".into());
            let wt_bucket = bucket.worktrees.entry(wt_key.clone()).or_insert_with(|| WorktreeBucket {
                node: AgentTreeNode {
                    id: wt_key.clone(),
                    kind: "worktree".into(),
                    engine: Some("t3".into()),
                    title: wt_label,
                    subtitle: branch.clone(),
                    role_label: Some("linked".into()),
                    status: "idle".into(),
                    updated_ts: node.updated_ts,
                    project_id: proj.as_ref().map(|p| p.id.clone()),
                    project_name: proj.as_ref().map(project_display_name),
                    project_path: proj.as_ref().map(|p| p.path.clone()),
                    worktree_path: Some(wp.clone()),
                    branch: branch.clone(),
                    is_main_worktree: Some(false),
                    ..Default::default()
                },
                parent_worktree_id: None,
                is_main: false,
                agents: Vec::new(),
            });
            wt_bucket.agents.push(node);
        } else {
            bucket.direct_agents.push(node);
        }
    }
}

fn ingest_claude(
    ov: &AgentStealthOverview,
    subagents: &[ClaudeSubagentNode],
    matcher: &ProjectCwdMatcher<'_, ProjectRecord>,
    linked_wt_paths: &[String],
    main_fps: &[OrcaMainWorktreeFingerprint],
    buckets: &mut HashMap<String, ProjectBucket>,
) {
    let mut visible: Vec<&AgentSessionEntry> = Vec::new();
    for a in &ov.visible_agents {
        let updated_ts = parse_iso_ts(a.updated_at.as_deref())
            .or_else(|| parse_iso_ts(a.created_at.as_deref()))
            .unwrap_or(0);
        if is_hosted_by_orca(
            "claude",
            a.cwd.as_deref(),
            a.name.as_deref().or(a.detail.as_deref()),
            updated_ts,
            linked_wt_paths,
            main_fps,
        ) {
            continue;
        }
        visible.push(a);
    }
    if visible.is_empty() {
        return;
    }

    // Index job_id and session_id -> canonical job_id for fork parent lookup
    let mut job_by_any_id: HashMap<String, String> = HashMap::new();
    for a in &visible {
        job_by_any_id.insert(a.id.clone(), a.id.clone());
        if let Some(ref sid) = a.session_id {
            job_by_any_id.insert(sid.clone(), a.id.clone());
        }
    }

    let mut subs_by_parent_sid: HashMap<&str, Vec<&ClaudeSubagentNode>> = HashMap::new();
    for sub in subagents {
        subs_by_parent_sid
            .entry(sub.parent_session_id.as_str())
            .or_default()
            .push(sub);
    }

    let mut parent_of: HashMap<String, String> = HashMap::new();
    let mut nodes_by_id: HashMap<String, AgentTreeNode> = HashMap::new();
    let mut proj_by_id: HashMap<String, Option<ProjectRecord>> = HashMap::new();

    for a in &visible {
        let matched_proj = matcher.match_cwd(a.cwd.as_deref()).cloned();
        let updated_ts = parse_iso_ts(a.updated_at.as_deref())
            .or_else(|| parse_iso_ts(a.created_at.as_deref()))
            .unwrap_or(0);

        let parent_job_id = a
            .fork_parent_session_id
            .as_deref()
            .and_then(|pid| job_by_any_id.get(pid).cloned())
            .filter(|pid| pid != &a.id);
        let is_fork = parent_job_id.is_some();
        let is_orphan = a.fork_parent_session_id.is_some() && !is_fork;
        if let Some(pid) = parent_job_id {
            parent_of.insert(a.id.clone(), pid);
        }

        let status = map_claude_tree_status(a);
        let title = a
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                a.detail
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| s.chars().take(64).collect())
            })
            .unwrap_or_else(|| format!("Claude {}", a.id));

        let mut node = AgentTreeNode {
            id: format!("claude:{}", a.id),
            kind: if is_fork { "subagent".into() } else { "agent".into() },
            engine: Some("claude".into()),
            title,
            subtitle: a.tempo.clone(),
            role_label: if is_fork || is_orphan {
                Some("fork".into())
            } else {
                None
            },
            status,
            unread: a.is_unread,
            is_pinned: a.is_pinned,
            is_orphan,
            updated_ts,
            preview: a.detail.clone().or_else(|| a.note.clone()),
            project_id: matched_proj.as_ref().map(|p| p.id.clone()),
            project_name: matched_proj.as_ref().map(project_display_name),
            project_path: matched_proj
                .as_ref()
                .map(|p| p.path.clone())
                .or_else(|| a.cwd.clone()),
            project_stage: matched_proj.as_ref().map(|p| p.stage.as_str().to_string()),
            project_focus: matched_proj.as_ref().and_then(|p| non_empty_str(&p.current_focus)),
            raw_session_id: a.session_id.clone().or_else(|| Some(a.id.clone())),
            claude_job_id: Some(a.id.clone()),
            ..Default::default()
        };

        // Attach Claude subagents scanned from `subagents/agent-*.meta.json`
        if let Some(ref sid) = a.session_id {
            if let Some(sub_list) = subs_by_parent_sid.get(sid.as_str()) {
                for sub in sub_list {
                    node.children.push(AgentTreeNode {
                        id: format!("claude-sub:{}:{}", a.id, sub.agent_id),
                        kind: "subagent".into(),
                        engine: Some("claude".into()),
                        title: sub.name.clone(),
                        subtitle: sub.model.clone(),
                        role_label: sub.agent_type.clone().or_else(|| Some("subagent".into())),
                        status: "idle".into(),
                        updated_ts: sub.updated_ts.max(updated_ts),
                        model: sub.model.clone(),
                        preview: sub.description.clone(),
                        project_id: node.project_id.clone(),
                        project_name: node.project_name.clone(),
                        project_path: node.project_path.clone(),
                        raw_session_id: Some(sid.clone()),
                        claude_job_id: Some(a.id.clone()),
                        ..Default::default()
                    });
                }
            }
        }

        proj_by_id.insert(a.id.clone(), matched_proj);
        nodes_by_id.insert(a.id.clone(), node);
    }

    break_parent_cycles(&mut parent_of);
    let top_nodes = assemble_forest_from_parent_map(nodes_by_id, &parent_of);
    for node in top_nodes {
        let jid = node.claude_job_id.clone().unwrap_or_default();
        let proj = proj_by_id.get(&jid).cloned().flatten();
        insert_direct_agent(buckets, proj, node);
    }
}

fn ingest_codex(
    sessions: &[CodexSessionEntry],
    lineage: &CodexLineageData,
    matcher: &ProjectCwdMatcher<'_, ProjectRecord>,
    linked_wt_paths: &[String],
    main_fps: &[OrcaMainWorktreeFingerprint],
    buckets: &mut HashMap<String, ProjectBucket>,
) {
    let mut nodes_by_id: HashMap<String, AgentTreeNode> = HashMap::new();
    let mut proj_by_id: HashMap<String, Option<ProjectRecord>> = HashMap::new();
    let mut parent_of: HashMap<String, String> = HashMap::new();

    for s in sessions {
        if s.archived {
            continue;
        }
        let updated_ts = s.updated_ts.unwrap_or(0);
        if is_hosted_by_orca(
            "codex",
            s.cwd.as_deref(),
            Some(&s.name),
            updated_ts,
            linked_wt_paths,
            main_fps,
        ) {
            continue;
        }
        let matched_proj = matcher.match_cwd(s.cwd.as_deref()).cloned();
        let status = if s.is_running { "running" } else { "idle" }.to_string();
        let node = AgentTreeNode {
            id: format!("codex:{}", s.id),
            kind: "agent".into(),
            engine: Some("codex".into()),
            title: s.name.clone(),
            subtitle: s.git_branch.clone().or_else(|| s.model.clone()),
            status,
            is_pinned: s.is_pinned,
            updated_ts,
            model: s.model.clone(),
            tokens_used: if s.tokens_used > 0 {
                Some(s.tokens_used)
            } else {
                None
            },
            preview: non_empty_str(&s.preview),
            project_id: matched_proj.as_ref().map(|p| p.id.clone()),
            project_name: matched_proj.as_ref().map(project_display_name),
            project_path: matched_proj
                .as_ref()
                .map(|p| p.path.clone())
                .or_else(|| s.cwd.clone()),
            project_stage: matched_proj.as_ref().map(|p| p.stage.as_str().to_string()),
            project_focus: matched_proj.as_ref().and_then(|p| non_empty_str(&p.current_focus)),
            branch: s.git_branch.clone(),
            raw_session_id: Some(s.id.clone()),
            codex_rollout_path: s.rollout_path.clone(),
            ..Default::default()
        };
        proj_by_id.insert(s.id.clone(), matched_proj);
        nodes_by_id.insert(s.id.clone(), node);
    }

    // Add Codex subagents (skip archived unless their parent is active? Keep non-archived)
    for sub in &lineage.subagents {
        if sub.archived || nodes_by_id.contains_key(&sub.id) {
            continue;
        }
        if is_hosted_by_orca(
            "codex",
            sub.cwd.as_deref(),
            Some(&sub.name),
            sub.updated_ts,
            linked_wt_paths,
            main_fps,
        ) {
            continue;
        }
        let matched_proj = matcher.match_cwd(sub.cwd.as_deref()).cloned();
        let node = AgentTreeNode {
            id: format!("codex:{}", sub.id),
            kind: "subagent".into(),
            engine: Some("codex".into()),
            title: sub.name.clone(),
            subtitle: sub.model.clone().or_else(|| sub.git_branch.clone()),
            role_label: sub
                .agent_role
                .clone()
                .or_else(|| sub.agent_nickname.clone())
                .or_else(|| Some("subagent".into())),
            status: "idle".into(),
            updated_ts: sub.updated_ts,
            model: sub.model.clone(),
            tokens_used: if sub.tokens_used > 0 {
                Some(sub.tokens_used)
            } else {
                None
            },
            preview: non_empty_str(&sub.preview),
            project_id: matched_proj.as_ref().map(|p| p.id.clone()),
            project_name: matched_proj.as_ref().map(project_display_name),
            project_path: matched_proj
                .as_ref()
                .map(|p| p.path.clone())
                .or_else(|| sub.cwd.clone()),
            project_stage: matched_proj.as_ref().map(|p| p.stage.as_str().to_string()),
            project_focus: matched_proj.as_ref().and_then(|p| non_empty_str(&p.current_focus)),
            branch: sub.git_branch.clone(),
            raw_session_id: Some(sub.id.clone()),
            codex_rollout_path: sub.rollout_path.clone(),
            ..Default::default()
        };
        if let Some(ref pid) = sub.parent_thread_id {
            if pid != &sub.id {
                parent_of.insert(sub.id.clone(), pid.clone());
            }
        }
        proj_by_id.insert(sub.id.clone(), matched_proj);
        nodes_by_id.insert(sub.id.clone(), node);
    }

    // Apply explicit `thread_spawn_edges`
    for (p, c) in &lineage.edges {
        if p != c && nodes_by_id.contains_key(p) && nodes_by_id.contains_key(c) {
            parent_of.entry(c.clone()).or_insert_with(|| p.clone());
            if let Some(child_node) = nodes_by_id.get_mut(c) {
                child_node.kind = "subagent".into();
            }
        }
    }

    // Filter parent_of to existing nodes; mark missing-parent subagents as orphan
    let existing_ids: HashSet<String> = nodes_by_id.keys().cloned().collect();
    parent_of.retain(|child_id, parent_id| {
        if existing_ids.contains(parent_id) {
            true
        } else {
            if let Some(n) = nodes_by_id.get_mut(child_id) {
                n.is_orphan = true;
            }
            false
        }
    });

    break_parent_cycles(&mut parent_of);
    let top_nodes = assemble_forest_from_parent_map(nodes_by_id, &parent_of);
    for node in top_nodes {
        let cid = node.raw_session_id.clone().unwrap_or_default();
        let proj = proj_by_id.get(&cid).cloned().flatten();
        insert_direct_agent(buckets, proj, node);
    }
}

fn ingest_agy(
    sessions: &[AgySessionEntry],
    matcher: &ProjectCwdMatcher<'_, ProjectRecord>,
    linked_wt_paths: &[String],
    main_fps: &[OrcaMainWorktreeFingerprint],
    buckets: &mut HashMap<String, ProjectBucket>,
) {
    let mut nodes_by_id: HashMap<String, AgentTreeNode> = HashMap::new();
    let mut proj_by_id: HashMap<String, Option<ProjectRecord>> = HashMap::new();
    let mut raw_parent_of: HashMap<String, String> = HashMap::new();

    for s in sessions {
        if s.is_archived {
            continue;
        }
        let updated_ts = s.updated_ts.unwrap_or(0);
        // Check L1/L2 Orca dedup against primary cwd or any workspace URI
        let hosted = is_hosted_by_orca(
            "agy",
            s.cwd.as_deref(),
            Some(&s.name),
            updated_ts,
            linked_wt_paths,
            main_fps,
        ) || s.workspaces.iter().any(|w| {
            is_hosted_by_orca(
                "agy",
                Some(w.as_str()),
                Some(&s.name),
                updated_ts,
                linked_wt_paths,
                main_fps,
            )
        });
        if hosted {
            continue;
        }

        let matched_proj = matcher
            .match_cwd(s.cwd.as_deref())
            .or_else(|| {
                s.workspaces
                    .iter()
                    .find_map(|w| matcher.match_cwd(Some(w.as_str())))
            })
            .cloned();

        let parent_id = s
            .parent_conversation_id
            .clone()
            .or_else(|| s.spawner_conversation_id.clone())
            .filter(|p| p != &s.id);
        let is_sub = parent_id.is_some() || s.nesting_depth > 0 || s.agent_name.is_some();
        if let Some(pid) = parent_id {
            raw_parent_of.insert(s.id.clone(), pid);
        }

        let status = match s.state.as_str() {
            "working" => "running".into(),
            "blocked" => "blocked".into(),
            _ => {
                if s.is_unread {
                    "live".into()
                } else {
                    "idle".into()
                }
            }
        };

        let node = AgentTreeNode {
            id: format!("agy:{}", s.id),
            kind: if is_sub { "subagent".into() } else { "agent".into() },
            engine: Some("agy".into()),
            sub_engine: non_empty_str(&s.source_app),
            title: s.name.clone(),
            subtitle: if s.step_count > 0 {
                Some(format!("{} 步", s.step_count))
            } else {
                None
            },
            role_label: s
                .agent_name
                .clone()
                .or_else(|| if is_sub { Some("subagent".into()) } else { None }),
            status,
            unread: s.is_unread,
            is_pinned: s.is_pinned,
            is_orphan: false,
            updated_ts,
            preview: non_empty_str(&s.preview).or_else(|| s.note.clone()),
            project_id: matched_proj.as_ref().map(|p| p.id.clone()),
            project_name: matched_proj.as_ref().map(project_display_name),
            project_path: matched_proj
                .as_ref()
                .map(|p| p.path.clone())
                .or_else(|| s.cwd.clone()),
            project_stage: matched_proj.as_ref().map(|p| p.stage.as_str().to_string()),
            project_focus: matched_proj.as_ref().and_then(|p| non_empty_str(&p.current_focus)),
            raw_session_id: Some(s.id.clone()),
            ..Default::default()
        };

        proj_by_id.insert(s.id.clone(), matched_proj);
        nodes_by_id.insert(s.id.clone(), node);
    }

    let existing_ids: HashSet<String> = nodes_by_id.keys().cloned().collect();
    let mut parent_of: HashMap<String, String> = HashMap::new();
    for (cid, pid) in raw_parent_of {
        if existing_ids.contains(&pid) {
            parent_of.insert(cid, pid);
        } else if let Some(n) = nodes_by_id.get_mut(&cid) {
            n.is_orphan = true;
        }
    }

    break_parent_cycles(&mut parent_of);
    let top_nodes = assemble_forest_from_parent_map(nodes_by_id, &parent_of);
    for node in top_nodes {
        let aid = node.raw_session_id.clone().unwrap_or_default();
        let proj = proj_by_id.get(&aid).cloned().flatten();
        insert_direct_agent(buckets, proj, node);
    }
}

// ----------------------------------------------------------------------------
// Tree Structural Helpers (Adaptive Worktrees, Pruning, Rollup, Sorting)
// ----------------------------------------------------------------------------

fn insert_direct_agent(
    buckets: &mut HashMap<String, ProjectBucket>,
    proj: Option<ProjectRecord>,
    node: AgentTreeNode,
) {
    let proj_key = proj
        .as_ref()
        .map(|p| p.id.clone())
        .unwrap_or_else(|| UNASSIGNED_PROJECT_ID.to_string());
    let bucket = buckets
        .entry(proj_key)
        .or_insert_with(|| ProjectBucket {
            project: proj,
            ..Default::default()
        });
    bucket.direct_agents.push(node);
}

fn build_project_root(proj_key: &str, mut bucket: ProjectBucket) -> AgentTreeNode {
    let is_unassigned = proj_key == UNASSIGNED_PROJECT_ID || bucket.project.is_none();
    let mut root = if let Some(ref p) = bucket.project {
        AgentTreeNode {
            id: format!("project:{}", p.id),
            kind: "project".into(),
            title: project_display_name(p),
            subtitle: p.group_name.clone(),
            status: "idle".into(),
            is_pinned: p.is_pinned,
            project_id: Some(p.id.clone()),
            project_name: Some(project_display_name(p)),
            project_path: Some(p.path.clone()),
            project_stage: Some(p.stage.as_str().to_string()),
            project_focus: non_empty_str(&p.current_focus),
            ..Default::default()
        }
    } else {
        AgentTreeNode {
            id: UNASSIGNED_PROJECT_ID.to_string(),
            kind: "project".into(),
            title: "未归属 / Bots 空间".into(),
            subtitle: Some("独立目录与 Bot 工作区".into()),
            status: "idle".into(),
            ..Default::default()
        }
    };

    // Adaptive Worktree layer (Q6):
    // Show Worktree nodes only when the project has >1 worktrees OR at least one non-main/linked/bot worktree.
    let show_worktree_layer = bucket.worktrees.len() > 1
        || bucket.worktrees.values().any(|w| !w.is_main)
        || (is_unassigned && !bucket.worktrees.is_empty());

    if !show_worktree_layer {
        for (_, mut wb) in bucket.worktrees {
            root.children.append(&mut wb.agents);
        }
        root.children.append(&mut bucket.direct_agents);
        return root;
    }

    // Assemble Worktree parent-child hierarchy (e.g. Orca parentWorktreeId)
    let mut wt_parent_of: HashMap<String, String> = HashMap::new();
    let wt_ids: HashSet<String> = bucket.worktrees.keys().cloned().collect();
    for (wid, wb) in &bucket.worktrees {
        if let Some(ref pid) = wb.parent_worktree_id {
            if pid != wid && wt_ids.contains(pid) {
                wt_parent_of.insert(wid.clone(), pid.clone());
            }
        }
    }
    break_parent_cycles(&mut wt_parent_of);

    // Put agents into each Worktree node first
    let mut wt_nodes: HashMap<String, AgentTreeNode> = HashMap::new();
    let mut main_wt_key: Option<String> = None;
    for (wid, mut wb) in bucket.worktrees {
        if wb.is_main && main_wt_key.is_none() {
            main_wt_key = Some(wid.clone());
        }
        wb.node.children.append(&mut wb.agents);
        wt_nodes.insert(wid, wb.node);
    }

    // If there are also direct (main-dir) agents alongside linked worktrees, attach them to
    // the existing main worktree node or a lightweight synthetic main worktree node so
    // sibling depth stays clean.
    if !bucket.direct_agents.is_empty() {
        if let Some(ref mkey) = main_wt_key {
            if let Some(main_node) = wt_nodes.get_mut(mkey) {
                main_node.children.append(&mut bucket.direct_agents);
            }
        } else if !is_unassigned {
            let main_id = format!("main-wt:{proj_key}");
            let mut main_node = AgentTreeNode {
                id: main_id.clone(),
                kind: "worktree".into(),
                title: "主工作区".into(),
                role_label: Some("main".into()),
                status: "idle".into(),
                project_id: root.project_id.clone(),
                project_name: root.project_name.clone(),
                project_path: root.project_path.clone(),
                worktree_path: root.project_path.clone(),
                is_main_worktree: Some(true),
                ..Default::default()
            };
            main_node.children.append(&mut bucket.direct_agents);
            wt_nodes.insert(main_id, main_node);
        } else {
            root.children.append(&mut bucket.direct_agents);
        }
    }

    let mut top_wts = assemble_forest_from_parent_map(wt_nodes, &wt_parent_of);
    root.children.append(&mut top_wts);
    root
}

/// Bottom-up time-window pruning: keeps a node if it directly matches the active window
/// OR if any of its descendants match (preserving complete ancestor chains).
fn prune_by_window(node: &mut AgentTreeNode, min_ts: i64) -> bool {
    let mut kept_children = Vec::with_capacity(node.children.len());
    for mut child in std::mem::take(&mut node.children) {
        if prune_by_window(&mut child, min_ts) {
            kept_children.push(child);
        }
    }
    node.children = kept_children;

    if !node.children.is_empty() {
        return true;
    }

    // Empty project/worktree containers with no matching agents are dropped
    if matches!(node.kind.as_str(), "project" | "worktree") {
        return false;
    }

    // Only actively running, blocked, or unread sessions bypass the time window;
    // historical `failed` sessions obey `min_ts` so old failures decay naturally.
    let hot = matches!(node.status.as_str(), "running" | "blocked") || node.unread;
    hot || node.updated_ts >= min_ts
}

fn rollup_and_sort(node: &mut AgentTreeNode) {
    let mut d_running = 0usize;
    let mut d_blocked = 0usize;
    let mut d_unread = 0usize;
    let mut d_failed = 0usize;
    let mut d_total = 0usize;
    let mut max_ts = node.updated_ts;

    for child in &mut node.children {
        rollup_and_sort(child);
        let is_agent_like = matches!(child.kind.as_str(), "agent" | "subagent");
        d_running += child.descendant_running
            + usize::from(is_agent_like && child.status == "running");
        d_blocked += child.descendant_blocked
            + usize::from(is_agent_like && child.status == "blocked");
        d_unread += child.descendant_unread + usize::from(is_agent_like && child.unread);
        d_failed += child.descendant_failed
            + usize::from(is_agent_like && child.status == "failed");
        d_total += child.descendant_total + usize::from(is_agent_like);
        if child.updated_ts > max_ts {
            max_ts = child.updated_ts;
        }
    }

    node.children.sort_by(compare_tree_nodes);
    node.descendant_running = d_running;
    node.descendant_blocked = d_blocked;
    node.descendant_unread = d_unread;
    node.descendant_failed = d_failed;
    node.descendant_total = d_total;
    node.updated_ts = max_ts;

    // Container nodes reflect only live/actionable child status (never bubble historical failures)
    if matches!(node.kind.as_str(), "project" | "worktree") {
        node.status = if d_blocked > 0 {
            "blocked".into()
        } else if d_running > 0 {
            "running".into()
        } else if d_unread > 0 {
            "live".into()
        } else {
            "idle".into()
        };
    }
}

fn node_urgency_rank(n: &AgentTreeNode) -> u8 {
    if n.status == "blocked" || n.descendant_blocked > 0 {
        0
    } else if n.status == "running" || n.descendant_running > 0 {
        1
    } else if n.unread || n.descendant_unread > 0 || n.status == "live" {
        2
    } else if n.status == "failed" {
        3
    } else {
        4
    }
}

fn compare_tree_nodes(a: &AgentTreeNode, b: &AgentTreeNode) -> std::cmp::Ordering {
    // Keep unassigned virtual root at the bottom unless it has urgent blocked/running nodes
    let a_unassigned = a.id == UNASSIGNED_PROJECT_ID;
    let b_unassigned = b.id == UNASSIGNED_PROJECT_ID;
    let a_rank = node_urgency_rank(a);
    let b_rank = node_urgency_rank(b);

    a_rank
        .cmp(&b_rank)
        .then_with(|| a_unassigned.cmp(&b_unassigned))
        .then_with(|| b.is_pinned.cmp(&a.is_pinned))
        .then_with(|| b.updated_ts.cmp(&a.updated_ts))
        .then_with(|| a.title.cmp(&b.title))
}

fn accumulate_stats(node: &AgentTreeNode, stats: &mut AgentTreeStats) {
    stats.total_nodes += 1;
    match node.kind.as_str() {
        "project" => stats.project_count += 1,
        "worktree" => stats.worktree_count += 1,
        "agent" => {
            stats.agent_count += 1;
            if node.status == "running" {
                stats.running_count += 1;
            } else if node.status == "blocked" {
                stats.blocked_count += 1;
            } else if node.status == "failed" {
                stats.failed_count += 1;
            }
            if node.unread {
                stats.unread_count += 1;
            }
        }
        "subagent" => {
            stats.subagent_count += 1;
            if node.status == "running" {
                stats.running_count += 1;
            } else if node.status == "blocked" {
                stats.blocked_count += 1;
            } else if node.status == "failed" {
                stats.failed_count += 1;
            }
            if node.unread {
                stats.unread_count += 1;
            }
        }
        _ => {}
    }
    for c in &node.children {
        accumulate_stats(c, stats);
    }
}

/// Assembles a forest from an arbitrary `id -> node` map and cycle-free `child_id -> parent_id` map.
fn assemble_forest_from_parent_map(
    mut nodes: HashMap<String, AgentTreeNode>,
    parent_of: &HashMap<String, String>,
) -> Vec<AgentTreeNode> {
    let mut children_map: HashMap<String, Vec<String>> = HashMap::new();
    let mut roots: Vec<String> = Vec::new();

    for id in nodes.keys() {
        if let Some(pid) = parent_of.get(id) {
            if nodes.contains_key(pid) {
                children_map.entry(pid.clone()).or_default().push(id.clone());
                continue;
            }
        }
        roots.push(id.clone());
    }

    fn build_subtree(
        id: &str,
        nodes: &mut HashMap<String, AgentTreeNode>,
        children_map: &HashMap<String, Vec<String>>,
    ) -> Option<AgentTreeNode> {
        let mut node = nodes.remove(id)?;
        if let Some(cids) = children_map.get(id) {
            for cid in cids {
                if let Some(child) = build_subtree(cid, nodes, children_map) {
                    node.children.push(child);
                }
            }
        }
        Some(node)
    }

    let mut out = Vec::with_capacity(roots.len());
    for rid in roots {
        if let Some(n) = build_subtree(&rid, &mut nodes, &children_map) {
            out.push(n);
        }
    }
    // Safety net: any leftover nodes (should not happen after cycle breaking)
    for (_, leftover) in nodes {
        out.push(leftover);
    }
    out
}

fn break_parent_cycles(parent_of: &mut HashMap<String, String>) {
    let keys: Vec<String> = parent_of.keys().cloned().collect();
    let mut to_remove: Vec<String> = Vec::new();
    for start in keys {
        let mut visited: HashSet<String> = HashSet::new();
        visited.insert(start.clone());
        let mut cur = start.clone();
        while let Some(next) = parent_of.get(&cur) {
            if !visited.insert(next.clone()) {
                to_remove.push(cur);
                break;
            }
            cur = next.clone();
        }
    }
    for k in to_remove {
        parent_of.remove(&k);
    }
}

// ----------------------------------------------------------------------------
// Deduplication & Status Helpers
// ----------------------------------------------------------------------------

fn is_hosted_by_orca(
    native_engine: &str,
    cwd: Option<&str>,
    title: Option<&str>,
    updated_ts: i64,
    linked_wt_paths: &[String],
    main_fps: &[OrcaMainWorktreeFingerprint],
) -> bool {
    let Some(cwd_raw) = cwd else {
        return false;
    };
    let cwd_key = path_key(cwd_raw);
    if cwd_key.is_empty() {
        return false;
    }

    // L1: Linked Orca worktree strong ownership
    for wt in linked_wt_paths {
        if wt.is_empty() {
            continue;
        }
        let wt_key = path_key(wt);
        if cwd_key == wt_key || cwd_key.starts_with(&format!("{wt_key}/")) {
            return true;
        }
    }

    // L2: Conservative main-worktree fingerprint match
    let norm_title = normalize_snippet(title.unwrap_or(""));
    if updated_ts <= 0 || norm_title.chars().count() < 4 || main_fps.is_empty() {
        return false;
    }
    let canon = canonical_sub_agent(native_engine);
    let t_prefix: String = norm_title.chars().take(24).collect();
    for fp in main_fps {
        if fp.sub_agent != canon {
            continue;
        }
        if path_key(&fp.normalized_cwd) != cwd_key {
            continue;
        }
        if (fp.updated_ts - updated_ts).abs() > 120 {
            continue;
        }
        let ot = normalize_snippet(&fp.title);
        let op = normalize_snippet(&fp.prompt);
        let ot_prefix: String = ot.chars().take(24).collect();
        let op_prefix: String = op.chars().take(24).collect();
        let title_hit = ot.chars().count() >= 4
            && (norm_title.contains(&ot_prefix) || ot.contains(&t_prefix));
        let prompt_hit = op.chars().count() >= 4
            && (norm_title.contains(&op_prefix) || op.contains(&t_prefix));
        if title_hit || prompt_hit {
            return true;
        }
    }
    false
}

fn normalize_snippet(s: &str) -> String {
    s.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase()
}

fn extract_sid_from_pane_key(pane_key: &str) -> Option<String> {
    let rest = pane_key.strip_prefix("structured-agent-session-")?;
    let sid = rest.split(':').next()?.trim();
    if sid.is_empty() {
        None
    } else {
        Some(sid.to_string())
    }
}

fn map_orca_tree_status(s: &OrcaAgentSession) -> String {
    let st = s.state.to_ascii_lowercase();
    if st == "blocked" || st == "waiting" {
        return "blocked".into();
    }
    if st == "working" || st == "running" {
        return "running".into();
    }
    if let Some(ref o) = s.outcome {
        let ol = o.to_ascii_lowercase();
        if ol == "error" || ol == "failed" {
            return "failed".into();
        }
    }
    if s.unread {
        return "live".into();
    }
    "idle".into()
}

fn map_t3_tree_status(t: &T3ThreadEntry) -> String {
    if t.waiting_task_count > 0 {
        return "blocked".into();
    }
    if t.is_running || t.active_subagent_count > 0 {
        return "running".into();
    }
    let st = t.latest_run_status.to_ascii_lowercase();
    if matches!(st.as_str(), "failed" | "error") {
        return "failed".into();
    }
    if matches!(st.as_str(), "running" | "in_progress" | "queued") {
        return "running".into();
    }
    if matches!(st.as_str(), "waiting" | "blocked") {
        return "blocked".into();
    }
    "idle".into()
}

fn map_claude_tree_status(a: &AgentSessionEntry) -> String {
    match a.state.to_ascii_lowercase().as_str() {
        "blocked" => "blocked".into(),
        "working" if a.is_live => "running".into(),
        "failed" | "error" => "failed".into(),
        _ if a.is_live || a.is_unread => "live".into(),
        _ => "idle".into(),
    }
}

fn project_display_name(p: &ProjectRecord) -> String {
    p.display_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&p.folder_name)
        .to_string()
}

fn non_empty_str(s: &str) -> Option<String> {
    let t = s.trim();
    if t.is_empty() {
        None
    } else {
        Some(t.to_string())
    }
}

fn parse_iso_ts(raw: Option<&str>) -> Option<i64> {
    let s = raw?.trim();
    if s.is_empty() {
        return None;
    }
    DateTime::parse_from_rfc3339(s).ok().map(|dt| dt.timestamp())
}

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::orca::OrcaSubagentNode;

    fn mock_project(id: &str, name: &str, path: &str) -> ProjectRecord {
        ProjectRecord {
            id: id.into(),
            path: path.into(),
            folder_name: name.into(),
            display_name: Some(name.into()),
            stage: crate::models::LifecycleStage::Active,
            project_kind: None,
            priority: crate::models::Priority::High,
            group_name: Some("核心".into()),
            current_focus: "打磨 Agent Tree".into(),
            tags: vec![],
            is_manual: false,
            is_missing: false,
            is_pinned: false,
            is_hidden: false,
            sort_order: None,
            last_reviewed_commit: None,
            last_reviewed_at: None,
            last_init_checked_commit: None,
            last_init_checked_at: None,
            skip_github_check: false,
            skip_version_check: false,
            skip_review_check: false,
            custom_commands: vec![],
            preferred_ai_engine: None,
            companion_cli: None,
            value_tier: None,
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    #[test]
    fn adaptive_worktree_omits_single_main_and_shows_linked_hierarchy() {
        let now = 1_765_000_000;
        let p_single = mock_project("p1", "SingleProj", "E:/code/SingleProj");
        let p_multi = mock_project("p2", "MultiProj", "E:/code/MultiProj");

        let orca = OrcaOverview {
            online: true,
            worktrees: vec![
                OrcaWorktreeEntry {
                    worktree_id: "wt-s-main".into(),
                    repo_name: "SingleProj".into(),
                    repo_path: Some("E:/code/SingleProj".into()),
                    path: "E:/code/SingleProj".into(),
                    display_name: "main".into(),
                    is_main_worktree: true,
                    last_activity_ts: now - 60,
                    ..Default::default()
                },
                OrcaWorktreeEntry {
                    worktree_id: "wt-m-main".into(),
                    repo_name: "MultiProj".into(),
                    repo_path: Some("E:/code/MultiProj".into()),
                    path: "E:/code/MultiProj".into(),
                    display_name: "main".into(),
                    branch: Some("main".into()),
                    is_main_worktree: true,
                    last_activity_ts: now - 120,
                    ..Default::default()
                },
                OrcaWorktreeEntry {
                    worktree_id: "wt-m-child".into(),
                    repo_name: "MultiProj".into(),
                    repo_path: Some("E:/code/MultiProj".into()),
                    path: "C:/Users/baozi/orca/workspaces/MultiProj/feat-tree".into(),
                    display_name: "feat-tree".into(),
                    branch: Some("feat/tree".into()),
                    parent_worktree_id: Some("wt-m-main".into()),
                    child_worktree_ids: vec![],
                    is_main_worktree: false,
                    last_activity_ts: now - 30,
                    ..Default::default()
                },
            ],
            sessions: vec![
                OrcaAgentSession {
                    orca_session_id: "s-single".into(),
                    sub_agent: "codex".into(),
                    state: "done".into(),
                    title: "Single Main Chat".into(),
                    worktree_id: "wt-s-main".into(),
                    worktree_path: "E:/code/SingleProj".into(),
                    repo_path: Some("E:/code/SingleProj".into()),
                    is_main_worktree: true,
                    updated_ts: now - 60,
                    project_id: Some("p1".into()),
                    ..Default::default()
                },
                OrcaAgentSession {
                    orca_session_id: "s-multi-child".into(),
                    sub_agent: "claude".into(),
                    state: "working".into(),
                    title: "Child WT Worker".into(),
                    worktree_id: "wt-m-child".into(),
                    worktree_path: "C:/Users/baozi/orca/workspaces/MultiProj/feat-tree".into(),
                    repo_path: Some("E:/code/MultiProj".into()),
                    is_main_worktree: false,
                    updated_ts: now - 30,
                    project_id: Some("p2".into()),
                    children: vec![OrcaSubagentNode {
                        id: "inline-1".into(),
                        title: "Research Helper".into(),
                        state: "working".into(),
                        agent_type: Some("research".into()),
                        updated_ts: now - 10,
                        ..Default::default()
                    }],
                    ..Default::default()
                },
            ],
            linked_worktree_paths: vec!["c:/users/baozi/orca/workspaces/multiproj/feat-tree".into()],
            ..Default::default()
        };

        let snap = assemble_agent_tree(AgentTreeInput {
            now_ts: now,
            window_hours: Some(24),
            enabled_engines: vec!["orca".into()],
            projects: vec![p_single, p_multi],
            orca_overview: Some(orca),
            ..Default::default()
        });

        assert_eq!(snap.roots.len(), 2);
        // MultiProj has running status, so it sorts BEFORE SingleProj!
        let multi = &snap.roots[0];
        assert_eq!(multi.title, "MultiProj");
        assert_eq!(multi.status, "running");
        assert_eq!(multi.descendant_running, 2); // agent + inline subagent
        assert_eq!(multi.children.len(), 1);
        assert_eq!(multi.children[0].kind, "worktree"); // wt-m-main ancestor preserved!
        assert_eq!(multi.children[0].children[0].kind, "worktree"); // wt-m-child nested under wt-m-main!
        assert_eq!(multi.children[0].children[0].children[0].kind, "agent");
        assert_eq!(multi.children[0].children[0].children[0].children[0].kind, "subagent");

        // SingleProj only has main worktree -> adaptive omits worktree layer!
        let single = &snap.roots[1];
        assert_eq!(single.title, "SingleProj");
        assert_eq!(single.children.len(), 1);
        assert_eq!(single.children[0].kind, "agent");
    }

    #[test]
    fn window_pruning_preserves_stale_parent_of_active_subagent_and_marks_orphans() {
        let now = 1_765_000_000;
        let stale_ts = now - 10 * 86_400; // 10 days ago (outside 24h window)
        let proj = mock_project("p1", "Alpha", "E:/code/Alpha");

        let agy_sessions = vec![
            AgySessionEntry {
                is_archived: false,
                id: "agy-root".into(),
                short_id: "agy-root".into(),
                name: "Old Parent".into(),
                preview: String::new(),
                cwd: Some("E:/code/Alpha".into()),
                workspaces: vec![],
                state: "idle".into(),
                raw_status: "idle".into(),
                is_live: false,
                step_count: 5,
                updated_ts: Some(stale_ts),
                updated_at: None,
                source_app: "cli".into(),
                is_pinned: false,
                note: None,
                is_unread: false,
                parent_conversation_id: None,
                spawner_conversation_id: None,
                nesting_depth: 0,
                agent_name: None,
            },
            AgySessionEntry {
                is_archived: false,
                id: "agy-child".into(),
                short_id: "agy-chil".into(),
                name: "Active Subagent".into(),
                preview: String::new(),
                cwd: Some("E:/code/Alpha".into()),
                workspaces: vec![],
                state: "blocked".into(),
                raw_status: "waiting".into(),
                is_live: true,
                step_count: 3,
                updated_ts: Some(now - 20),
                updated_at: None,
                source_app: "cli".into(),
                is_pinned: false,
                note: None,
                is_unread: false,
                parent_conversation_id: Some("agy-root".into()),
                spawner_conversation_id: None,
                nesting_depth: 1,
                agent_name: Some("verifier".into()),
            },
            AgySessionEntry {
                is_archived: false,
                id: "agy-orphan".into(),
                short_id: "agy-orph".into(),
                name: "Orphan Sub".into(),
                preview: String::new(),
                cwd: Some("E:/code/Alpha".into()),
                workspaces: vec![],
                state: "idle".into(),
                raw_status: "idle".into(),
                is_live: false,
                step_count: 1,
                updated_ts: Some(now - 100),
                updated_at: None,
                source_app: "cli".into(),
                is_pinned: false,
                note: None,
                is_unread: false,
                parent_conversation_id: Some("deleted-parent-id".into()),
                spawner_conversation_id: None,
                nesting_depth: 1,
                agent_name: Some("research".into()),
            },
        ];

        let snap = assemble_agent_tree(AgentTreeInput {
            now_ts: now,
            window_hours: Some(24),
            enabled_engines: vec!["agy".into()],
            projects: vec![proj],
            agy_sessions,
            ..Default::default()
        });

        assert_eq!(snap.roots.len(), 1);
        let root = &snap.roots[0];
        assert_eq!(root.status, "blocked");
        assert_eq!(root.descendant_blocked, 1);
        assert_eq!(root.children.len(), 2);
        // First child is stale parent preserved because its child is blocked
        assert_eq!(root.children[0].id, "agy:agy-root");
        assert_eq!(root.children[0].children.len(), 1);
        assert_eq!(root.children[0].children[0].id, "agy:agy-child");
        assert_eq!(
            root.children[0].children[0].role_label.as_deref(),
            Some("verifier")
        );
        // Second child is orphan subagent mounted directly under project
        assert_eq!(root.children[1].id, "agy:agy-orphan");
        assert!(root.children[1].is_orphan);
    }

    #[test]
    fn codex_lineage_edges_and_l1_orca_dedup_work_together() {
        let now = 1_765_000_000;
        let proj = mock_project("p1", "Beta", "E:/code/Beta");

        let codex_sessions = vec![
            CodexSessionEntry {
                id: "cx-main".into(),
                name: "Main Codex".into(),
                preview: String::new(),
                cwd: Some("E:/code/Beta".into()),
                model: Some("gpt-5".into()),
                git_branch: Some("main".into()),
                archived: false,
                is_pinned: false,
                tokens_used: 12000,
                updated_at: None,
                updated_ts: Some(now - 50),
                rollout_path: None,
                is_running: false,
            },
            // Hosted inside an Orca linked worktree -> must be deduplicated out
            CodexSessionEntry {
                id: "cx-dup".into(),
                name: "Orca Hosted".into(),
                preview: String::new(),
                cwd: Some("C:/Users/baozi/orca/workspaces/Beta/wt-1".into()),
                model: None,
                git_branch: None,
                archived: false,
                is_pinned: false,
                tokens_used: 0,
                updated_at: None,
                updated_ts: Some(now - 10),
                rollout_path: None,
                is_running: true,
            },
        ];

        let codex_lineage = CodexLineageData {
            edges: vec![("cx-main".into(), "cx-sub-1".into())],
            subagents: vec![codex::CodexSubagentNode {
                id: "cx-sub-1".into(),
                parent_thread_id: Some("cx-main".into()),
                name: "Code Reviewer".into(),
                cwd: Some("E:/code/Beta".into()),
                agent_role: Some("reviewer".into()),
                updated_ts: now - 40,
                ..Default::default()
            }],
        };

        let orca = OrcaOverview {
            online: true,
            linked_worktree_paths: vec!["c:/users/baozi/orca/workspaces/beta/wt-1".into()],
            ..Default::default()
        };

        let snap = assemble_agent_tree(AgentTreeInput {
            now_ts: now,
            window_hours: Some(24),
            enabled_engines: vec!["codex".into(), "orca".into()],
            projects: vec![proj],
            orca_overview: Some(orca),
            codex_sessions,
            codex_lineage,
            ..Default::default()
        });

        assert_eq!(snap.roots.len(), 1);
        assert_eq!(snap.roots[0].children.len(), 1);
        assert_eq!(snap.roots[0].children[0].id, "codex:cx-main");
        assert_eq!(snap.roots[0].children[0].children.len(), 1);
        assert_eq!(snap.roots[0].children[0].children[0].id, "codex:cx-sub-1");
        assert_eq!(snap.stats.agent_count, 1);
        assert_eq!(snap.stats.subagent_count, 1);
    }

    #[test]
    fn old_failed_nodes_obey_window_and_never_dye_ancestor_containers_red() {
        let now = 1_765_000_000;
        let proj = mock_project("p1", "Gamma", "E:/code/Gamma");

        let orca = OrcaOverview {
            online: true,
            sessions: vec![
                // Old failed session (5 days ago) -> must be pruned under 24h window
                OrcaAgentSession {
                    orca_session_id: "sid-old-fail".into(),
                    kind: "chat".into(),
                    sub_agent: "codex".into(),
                    state: "done".into(),
                    outcome: Some("failed".into()),
                    title: "Old Failed Task".into(),
                    project_id: Some("p1".into()),
                    repo_path: Some("E:/code/Gamma".into()),
                    worktree_path: "E:/code/Gamma".into(),
                    is_main_worktree: true,
                    updated_ts: now - 5 * 86_400,
                    ..Default::default()
                },
                // Recent failed session (1 hour ago) -> kept under 24h, but container stays idle
                OrcaAgentSession {
                    orca_session_id: "sid-recent-fail".into(),
                    kind: "chat".into(),
                    sub_agent: "codex".into(),
                    state: "done".into(),
                    outcome: Some("failed".into()),
                    title: "Recent Failed Task".into(),
                    project_id: Some("p1".into()),
                    repo_path: Some("E:/code/Gamma".into()),
                    worktree_path: "E:/code/Gamma".into(),
                    is_main_worktree: true,
                    updated_ts: now - 3600,
                    ..Default::default()
                },
            ],
            ..Default::default()
        };

        let snap_24h = assemble_agent_tree(AgentTreeInput {
            now_ts: now,
            window_hours: Some(24),
            enabled_engines: vec!["orca".into()],
            projects: vec![proj],
            orca_overview: Some(orca),
            ..Default::default()
        });

        assert_eq!(snap_24h.roots.len(), 1);
        let root = &snap_24h.roots[0];
        // Old failure is pruned, only recent failure survives
        assert_eq!(root.children.len(), 1);
        assert_eq!(root.children[0].id, "orca:sid-recent-fail");
        assert_eq!(root.children[0].status, "failed");
        // Project container stays calm idle instead of bubbling failed status
        assert_eq!(root.status, "idle");
        assert_eq!(root.descendant_failed, 1);
    }
}
