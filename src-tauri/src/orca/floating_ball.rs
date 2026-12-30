use super::cli::{resolve_orca_cli, run_orca_read_json};
use super::overview::{
    decorate_overview_archive_and_projects, now_unix_secs, parse_worktree_ps_result, truncate_chars,
};
use super::types::{
    OrcaAgentSession, OrcaFloatingBallSession, OrcaFloatingBallSnapshot, OrcaMainWorktreeFingerprint,
    OrcaOverview,
};
use crate::db::Database;
use crate::models::ProjectRecord;
use crate::t3code::assistant_reply_looks_like_question;
use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const ORCA_FB_FRESH_TTL: Duration = Duration::from_millis(2_000);
const ORCA_FB_GRACE_WINDOW: Duration = Duration::from_secs(25);

struct OrcaFbCache {
    fetched_at: Instant,
    overview: OrcaOverview,
    consecutive_misses: u8,
    last_linked_paths: Vec<String>,
    last_main_fingerprints: Vec<OrcaMainWorktreeFingerprint>,
}

static ORCA_FB_CACHE: OnceLock<Mutex<Option<OrcaFbCache>>> = OnceLock::new();

pub(super) fn invalidate_orca_floating_ball_cache() {
    if let Some(lock) = ORCA_FB_CACHE.get() {
        if let Ok(mut guard) = lock.lock() {
            if let Some(entry) = guard.as_mut() {
                // Expire freshness immediately while keeping dedup fingerprints for grace absorption.
                entry.fetched_at = Instant::now()
                    .checked_sub(ORCA_FB_FRESH_TTL + Duration::from_secs(1))
                    .unwrap_or_else(Instant::now);
            }
        }
    }
}

#[cfg(windows)]
fn is_orca_process_running() -> bool {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
        System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        },
    };
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE || snap.is_null() {
            return true;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut found = false;
        if Process32FirstW(snap, &mut entry) != 0 {
            loop {
                let len = entry
                    .szExeFile
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szExeFile.len());
                let name = String::from_utf16_lossy(&entry.szExeFile[..len]);
                if name.eq_ignore_ascii_case("orca.exe") {
                    found = true;
                    break;
                }
                if Process32NextW(snap, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snap);
        found
    }
}

#[cfg(not(windows))]
fn is_orca_process_running() -> bool {
    true
}

/// Lightweight, floating-ball-dedicated Orca collector:
/// - Fast-checks whether `orca.exe` is alive before spawning any CLI process.
/// - Queries `orca worktree ps --since 25h --json` directly without fetching `repo list`
///   or writing to ULTE SQLite.
/// - Absorbs a single transient CLI timeout within 15s using the previous snapshot so the
///   floating ball never flickers offline, and keeps deduplication fingerprints warm while
///   `orca.exe` is alive.
fn fetch_lightweight_orca_fb_overview(
    db: &Database,
    cli_path_override: Option<&str>,
    projects: &[ProjectRecord],
) -> OrcaOverview {
    let cache_lock = ORCA_FB_CACHE.get_or_init(|| Mutex::new(None));

    if !is_orca_process_running() {
        if let Ok(mut guard) = cache_lock.lock() {
            *guard = None;
        }
        return OrcaOverview {
            online: false,
            ..Default::default()
        };
    }

    if resolve_orca_cli(cli_path_override).is_none() {
        return OrcaOverview {
            online: false,
            ..Default::default()
        };
    }

    if let Ok(guard) = cache_lock.lock() {
        if let Some(c) = guard.as_ref() {
            if c.consecutive_misses == 0 && c.fetched_at.elapsed() < ORCA_FB_FRESH_TTL {
                return decorate_overview_archive_and_projects(db, c.overview.clone(), projects);
            }
        }
    }

    let ps_args = vec![
        "worktree".into(),
        "ps".into(),
        "--since".into(),
        "25h".into(),
        "--json".into(),
    ];
    match run_orca_read_json(cli_path_override, &ps_args) {
        Ok(ps_env) => {
            let now_ts = now_unix_secs();
            let (worktrees, sessions) = parse_worktree_ps_result(&ps_env.result, &[], now_ts);
            let mut ov = OrcaOverview {
                cli_available: true,
                online: true,
                from_cache: false,
                worktrees,
                sessions,
                ..Default::default()
            };
            ov = decorate_overview_archive_and_projects(db, ov, projects);
            if let Ok(mut guard) = cache_lock.lock() {
                *guard = Some(OrcaFbCache {
                    fetched_at: Instant::now(),
                    last_linked_paths: ov.linked_worktree_paths.clone(),
                    last_main_fingerprints: ov.main_worktree_fingerprints.clone(),
                    overview: ov.clone(),
                    consecutive_misses: 0,
                });
            }
            ov
        }
        Err(_) => {
            if let Ok(mut guard) = cache_lock.lock() {
                if let Some(c) = guard.as_mut() {
                    if c.fetched_at.elapsed() <= ORCA_FB_GRACE_WINDOW && c.consecutive_misses < 1 {
                        c.consecutive_misses = c.consecutive_misses.saturating_add(1);
                        return decorate_overview_archive_and_projects(
                            db,
                            c.overview.clone(),
                            projects,
                        );
                    }
                    c.consecutive_misses = c.consecutive_misses.saturating_add(1);
                    return OrcaOverview {
                        cli_available: true,
                        online: false,
                        linked_worktree_paths: c.last_linked_paths.clone(),
                        main_worktree_fingerprints: c.last_main_fingerprints.clone(),
                        ..Default::default()
                    };
                }
            }
            OrcaOverview {
                cli_available: true,
                online: false,
                ..Default::default()
            }
        }
    }
}

pub fn get_orca_floating_ball_snapshot(
    db: &Database,
    cli_path_override: Option<&str>,
    projects: &[ProjectRecord],
    group_children: bool,
) -> OrcaFloatingBallSnapshot {
    let ov = fetch_lightweight_orca_fb_overview(db, cli_path_override, projects);
    let (baseline, marks) = db.get_unread_watermarks().unwrap_or_default();
    project_orca_snapshot(ov, &baseline, &marks, now_unix_secs(), group_children)
}

#[derive(Default)]
struct ChildFailureBubble {
    is_error: bool,
    updated_ts: i64,
    title: String,
}

#[derive(Default)]
struct ParentChildSummary {
    active_subagent_count: usize,
    active_subagent_titles: Vec<String>,
    earliest_active_started_at: Option<String>,
    has_blocked_subagent: bool,
    active_tool_name: Option<String>,
    latest_child_ts: i64,
    failure: Option<ChildFailureBubble>,
}

fn parse_rfc3339_ts(value: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(value.trim())
        .map(|t| t.timestamp())
        .unwrap_or_default()
}

fn earlier_rfc3339(existing: Option<&str>, candidate: &str) -> bool {
    let Some(prev) = existing else {
        return true;
    };
    let prev_ts = parse_rfc3339_ts(prev);
    let cand_ts = parse_rfc3339_ts(candidate);
    if prev_ts > 0 && cand_ts > 0 {
        cand_ts < prev_ts
    } else {
        candidate < prev
    }
}

fn extract_session_id_from_pane_key(pane_key: &str) -> Option<&str> {
    let rest = pane_key.trim().strip_prefix("structured-agent-session-")?;
    let sid = rest.split(':').next()?.trim();
    if sid.is_empty() { None } else { Some(sid) }
}

fn is_error_outcome(outcome: Option<&str>) -> bool {
    outcome.is_some_and(|o| o.eq_ignore_ascii_case("error") || o.eq_ignore_ascii_case("failed"))
}

fn is_internal_orca_prompt(prompt: &str) -> bool {
    let trimmed = prompt.trim();
    trimmed.starts_with("──── From:")
        || trimmed.starts_with("You are working inside Orca")
        || trimmed.starts_with("[Agent mail.")
}

fn clean_orca_preview(s: &OrcaAgentSession) -> String {
    if !s.last_assistant_message.trim().is_empty() {
        return truncate_chars(s.last_assistant_message.trim(), 140);
    }
    if let Some(req) = s.bot_latest_request.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
        return truncate_chars(req, 140);
    }
    if !s.prompt.trim().is_empty() && !is_internal_orca_prompt(&s.prompt) {
        return truncate_chars(s.prompt.trim(), 140);
    }
    String::new()
}

fn child_display_label(s: &OrcaAgentSession) -> String {
    if let Some(t) = s.task_title.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
        return t.to_string();
    }
    let raw = s.title.trim();
    if let Some(bot) = s.bot_name.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
        if let Some(rest) = raw.strip_prefix(&format!("{bot} · ")) {
            if !rest.trim().is_empty() {
                return rest.trim().to_string();
            }
        }
    }
    raw.to_string()
}

fn same_worktree(a: &OrcaAgentSession, b: &OrcaAgentSession) -> bool {
    let a_id = a.worktree_id.trim();
    let b_id = b.worktree_id.trim();
    if !a_id.is_empty() && !b_id.is_empty() {
        return a_id.eq_ignore_ascii_case(b_id);
    }
    let a_path = crate::models::path_key(&a.worktree_path);
    let b_path = crate::models::path_key(&b.worktree_path);
    if !a_path.is_empty() && !b_path.is_empty() {
        return a_path == b_path;
    }
    a_id.is_empty() && b_id.is_empty() && a_path.is_empty() && b_path.is_empty()
}

fn should_fold_child_into_parent(child: &OrcaAgentSession, parent: &OrcaAgentSession) -> bool {
    // Only fold internal subagents that belong to the same worktree (e.g. Bot workspace
    // sub-workers) or are explicitly hidden/folded by Orca. Cross-worktree standalone
    // orchestration sessions with `activity.listed == true` stay independent rows so
    // users can monitor and jump into each repository/worktree directly.
    if child.folded_child || child.unlisted {
        return true;
    }
    same_worktree(child, parent)
}

fn is_untouched_bot_bootstrap_session(s: &OrcaAgentSession) -> bool {
    let Some(bot) = s
        .bot_name
        .as_deref()
        .map(str::trim)
        .filter(|b| !b.is_empty())
    else {
        return false;
    };
    if s.bot_latest_request
        .as_deref()
        .map(str::trim)
        .is_some_and(|t| !t.is_empty())
    {
        return false;
    }
    let prompt = s.prompt.trim();
    if prompt.eq_ignore_ascii_case("getting set up") {
        return true;
    }
    s.is_bot_home && prompt.is_empty() && s.title.trim().eq_ignore_ascii_case(bot)
}

#[cfg(test)]
pub(super) fn snapshot_from_overview_at(
    ov: OrcaOverview,
    baseline: &str,
    marks: &HashMap<String, String>,
    now_ts: i64,
) -> OrcaFloatingBallSnapshot {
    project_orca_snapshot(ov, baseline, marks, now_ts, false)
}

pub(super) fn project_orca_snapshot(
    ov: OrcaOverview,
    baseline: &str,
    marks: &HashMap<String, String>,
    now_ts: i64,
    group_children: bool,
) -> OrcaFloatingBallSnapshot {
    if !ov.online {
        return OrcaFloatingBallSnapshot {
            online: false,
            from_cache: ov.from_cache,
            live_count: 0,
            working_count: 0,
            waiting_count: 0,
            blocked_count: 0,
            unread_count: 0,
            sessions: Vec::new(),
            linked_worktree_paths: ov.linked_worktree_paths,
            main_worktree_fingerprints: ov.main_worktree_fingerprints,
        };
    }

    let baseline_ts = parse_rfc3339_ts(baseline);

    // 1. Index visible, non-archived candidate sessions by paneKey and sessionId so
    //    orchestration child workers (`parentPaneKey` / `activity.childOf`) fold back into
    //    their parent session cleanly (matching T3 Code's subagent folding semantics).
    let mut parent_by_pane: HashMap<String, usize> = HashMap::new();
    let mut parent_by_sid: HashMap<String, usize> = HashMap::new();
    for (idx, s) in ov.sessions.iter().enumerate() {
        if s.is_archived {
            continue;
        }
        if let Some(pk) = s.pane_key.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
            parent_by_pane.insert(pk.to_string(), idx);
        }
        if !s.orca_session_id.trim().is_empty() {
            parent_by_sid.insert(s.orca_session_id.to_lowercase(), idx);
        }
    }

    let mut parents = HashMap::new();
    let mut folded_indices: HashSet<usize> = HashSet::new();
    let mut children_by_parent: HashMap<usize, ParentChildSummary> = HashMap::new();

    for (idx, s) in ov.sessions.iter().enumerate() {
        if s.is_archived {
            continue;
        }
        let Some(parent_key) = s
            .parent_pane_key
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
        else {
            continue;
        };
        let parent_idx = parent_by_pane
            .get(parent_key)
            .copied()
            .or_else(|| {
                extract_session_id_from_pane_key(parent_key)
                    .and_then(|sid| parent_by_sid.get(&sid.to_lowercase()).copied())
            });
        let Some(p_idx) = parent_idx.filter(|&p| p != idx) else {
            continue;
        };
        if group_children {
            parents.insert(
                s.orca_session_id.clone(),
                ov.sessions[p_idx].orca_session_id.clone(),
            );
            continue;
        }
        if !should_fold_child_into_parent(s, &ov.sessions[p_idx]) {
            continue;
        }

        folded_indices.insert(idx);
        let summary = children_by_parent.entry(p_idx).or_default();
        if s.updated_ts > summary.latest_child_ts {
            summary.latest_child_ts = s.updated_ts;
        }

        let child_blocked = s.state == "blocked" || s.state == "waiting";
        let child_working = s.state == "working";
        let label = child_display_label(s);

        if child_blocked || child_working {
            summary.active_subagent_count += 1;
            if child_blocked {
                summary.has_blocked_subagent = true;
            }
            if !label.is_empty() {
                summary.active_subagent_titles.push(label);
            }
            if let Some(started) = s.state_started_at.as_deref().filter(|v| !v.is_empty()) {
                if earlier_rfc3339(summary.earliest_active_started_at.as_deref(), started) {
                    summary.earliest_active_started_at = Some(started.to_string());
                }
            }
            if summary.active_tool_name.is_none() {
                summary.active_tool_name = s.tool_name.clone();
            }
            summary.failure = None;
            continue;
        }

        let child_err = is_error_outcome(s.outcome.as_deref());
        let child_int = !child_err && s.interrupted;
        if (child_err || child_int) && summary.active_subagent_count == 0 {
            let parent = &ov.sessions[p_idx];
            if s.updated_ts > parent.updated_ts
                && summary
                    .failure
                    .as_ref()
                    .is_none_or(|prev| s.updated_ts > prev.updated_ts)
            {
                summary.failure = Some(ChildFailureBubble {
                    is_error: child_err,
                    updated_ts: s.updated_ts,
                    title: label,
                });
            }
        }
    }

    let mut inline = Vec::new();
    // 1b. Fold inline subagents (`ag.children`, e.g. `invoke_subagent` / Claude Agent / Codex
    //     subagent nodes) into their owning parent session so live background subtasks never let
    //     the parent appear idle and collapse the floating ball.
    for (idx, s) in ov.sessions.iter().enumerate() {
        if (s.is_archived && !group_children)
            || folded_indices.contains(&idx)
            || s.children.is_empty()
        {
            continue;
        }
        if group_children {
            for child in &s.children {
                if child.state == "done"
                    && !child.unread
                    && !is_error_outcome(child.outcome.as_deref())
                {
                    continue;
                }
                let id = format!("inline:{}:{}", s.orca_session_id, child.id);
                parents.insert(id.clone(), s.orca_session_id.clone());
                inline.push(OrcaAgentSession {
                    orca_session_id: id,
                    kind: s.kind.clone(),
                    worktree_id: s.worktree_id.clone(),
                    worktree_path: s.worktree_path.clone(),
                    workspace_kind: s.workspace_kind.clone(),
                    terminal_handle: s.terminal_handle.clone(),
                    state: child.state.clone(),
                    outcome: child.outcome.clone(),
                    interrupted: child.state == "interrupted",
                    unread: child.unread,
                    title: child.title.clone(),
                    updated_ts: child.updated_ts,
                    state_started_at: chrono::DateTime::from_timestamp(child.updated_ts, 0)
                        .map(|dt| dt.to_rfc3339()),
                    tool_name: child.tool_name.clone(),
                    sub_agent: child.agent_type.clone().unwrap_or_default(),
                    ..Default::default()
                });
            }
            continue;
        }
        let summary = children_by_parent.entry(idx).or_default();
        for child in &s.children {
            if child.updated_ts > summary.latest_child_ts {
                summary.latest_child_ts = child.updated_ts;
            }
            let child_blocked = child.state == "blocked" || child.state == "waiting";
            let child_working = child.state == "working";
            let label = child.title.trim().to_string();
            if child_blocked || child_working {
                summary.active_subagent_count += 1;
                if child_blocked {
                    summary.has_blocked_subagent = true;
                }
                if !label.is_empty() {
                    summary.active_subagent_titles.push(label);
                }
                if child.updated_ts > 0 {
                    if let Some(started) =
                        chrono::DateTime::from_timestamp(child.updated_ts, 0).map(|dt| dt.to_rfc3339())
                    {
                        if earlier_rfc3339(summary.earliest_active_started_at.as_deref(), &started) {
                            summary.earliest_active_started_at = Some(started);
                        }
                    }
                }
                if summary.active_tool_name.is_none() {
                    summary.active_tool_name = child.tool_name.clone();
                }
                summary.failure = None;
                continue;
            }
            let child_err = is_error_outcome(child.outcome.as_deref());
            if child_err
                && summary.active_subagent_count == 0
                && child.updated_ts > s.updated_ts
                && summary
                    .failure
                    .as_ref()
                    .is_none_or(|prev| child.updated_ts > prev.updated_ts)
            {
                summary.failure = Some(ChildFailureBubble {
                    is_error: true,
                    updated_ts: child.updated_ts,
                    title: label,
                });
            }
        }
    }

    let mut live_count = 0usize;
    let mut working_count = 0usize;
    let mut waiting_count = 0usize;
    let mut blocked_count = 0usize;
    let mut unread_count = 0usize;
    let mut sessions = Vec::new();

    let owners: HashSet<_> = parents.values().collect();
    for (idx, s) in ov.sessions.iter().chain(&inline).enumerate() {
        if s.is_archived || folded_indices.contains(&idx) {
            continue;
        }
        let summary = children_by_parent.get(&idx);
        let active_subagent_count = summary.map_or(0, |c| c.active_subagent_count);
        let has_blocked_subagent = summary.is_some_and(|c| c.has_blocked_subagent);

        let own_blocked = s.state == "blocked" || s.state == "waiting";
        let own_working = s.state == "working";
        let is_blocked = own_blocked || has_blocked_subagent;
        let is_working = !is_blocked && (own_working || active_subagent_count > 0);
        let is_live = is_blocked || is_working;

        // Drop hidden/unlisted sessions, orphan folded children, and untouched Bot Home
        // bootstrap welcome sessions once they are idle.
        let is_inline = idx >= ov.sessions.len();
        let is_owner = owners.contains(&s.orca_session_id);
        let is_worker = s.parent_pane_key.is_some() || s.folded_child || is_inline;
        if !is_live
            && !(group_children && (is_worker || is_owner))
            && (s.unlisted || s.folded_child || is_untouched_bot_bootstrap_session(s))
        {
            continue;
        }

        let own_is_error = !is_live
            && (is_error_outcome(s.outcome.as_deref())
                || (group_children && matches!(s.state.as_str(), "failed" | "rate_limited")));
        let own_is_interrupted = !is_live
            && !own_is_error
            && (s.interrupted || (group_children && s.state == "interrupted"));
        let bubbled_failure = if !is_live && !own_is_error && !own_is_interrupted {
            summary.and_then(|c| c.failure.as_ref())
        } else {
            None
        };
        let is_error = own_is_error || bubbled_failure.is_some_and(|f| f.is_error);
        let is_interrupted = own_is_interrupted || bubbled_failure.is_some_and(|f| !f.is_error);

        let effective_updated_ts = s
            .updated_ts
            .max(bubbled_failure.map_or(0, |f| f.updated_ts))
            .max(if is_live {
                summary.map_or(0, |c| c.latest_child_ts)
            } else {
                0
            });

        // Local read and dismiss actions never mutate Orca. A later run can alert again.
        let id = s.orca_session_id.to_lowercase();
        let seen_ts = |prefix: &str| {
            marks
                .get(&format!("{prefix}:{id}"))
                .map(|v| parse_rfc3339_ts(v))
                .unwrap_or_default()
        };
        let dismissed = seen_ts("orca-dismiss");
        let is_dismissed = dismissed > 0 && dismissed >= effective_updated_ts;
        let effective_seen = baseline_ts.max(seen_ts("orca"));
        let within_24h = effective_updated_ts > 0
            && (now_ts <= 0 || now_ts.saturating_sub(effective_updated_ts) <= 24 * 3600);
        let has_unseen_failure = is_error || is_interrupted;
        let unread = !is_live
            && !is_dismissed
            && within_24h
            && (s.unread || has_unseen_failure)
            && effective_updated_ts > effective_seen;

        if !is_live && !unread && !is_owner {
            continue;
        }

        // Question / decision detection (`needs_reply` -> "待回复") only elevates active unread
        // completions; once seen or marked read, the session clears cleanly without sticking.
        let needs_reply = unread
            && !is_error
            && !is_interrupted
            && !s.last_assistant_message.trim().is_empty()
            && assistant_reply_looks_like_question(&s.last_assistant_message);
        let is_sticky_issue = false;

        if is_live {
            live_count += 1;
        }
        if is_working {
            working_count += 1;
        }
        if s.state == "waiting" && !has_blocked_subagent {
            waiting_count += 1;
        }
        if is_blocked {
            blocked_count += 1;
        }
        if unread {
            unread_count += 1;
        }

        let effective_state = if !is_live && !unread {
            "idle".to_string()
        } else if group_children && s.state == "rate_limited" {
            "rate_limited".to_string()
        } else if is_blocked {
            if s.state == "waiting" && !has_blocked_subagent {
                "waiting".to_string()
            } else {
                "blocked".to_string()
            }
        } else if is_working {
            "working".to_string()
        } else if is_error {
            "failed".to_string()
        } else if is_interrupted {
            "interrupted".to_string()
        } else {
            s.state.clone()
        };

        let started_at = if own_working || own_blocked {
            s.state_started_at.clone()
        } else if active_subagent_count > 0 {
            summary.and_then(|c| c.earliest_active_started_at.clone())
        } else {
            None
        };

        let active_subagent_title = summary
            .and_then(|c| c.active_subagent_titles.first())
            .cloned();
        let failed_subagent_title = bubbled_failure
            .map(|f| f.title.clone())
            .filter(|t| !t.is_empty());
        let tool_name = if is_live {
            s.tool_name
                .clone()
                .or_else(|| summary.and_then(|c| c.active_tool_name.clone()))
        } else {
            None
        };

        sessions.push(OrcaFloatingBallSession {
            children: Vec::new(),
            inline_parent_id: parents
                .get(&s.orca_session_id)
                .filter(|_| is_inline)
                .cloned(),
            orca_session_id: s.orca_session_id.clone(),
            kind: s.kind.clone(),
            sub_agent: s.sub_agent.clone(),
            state: effective_state,
            outcome: if is_error {
                s.outcome.clone().or_else(|| Some("error".into()))
            } else {
                s.outcome.clone()
            },
            unread,
            title: if group_children && is_worker {
                child_display_label(s)
            } else {
                s.title.clone()
            },
            preview: clean_orca_preview(s),
            worktree_id: s.worktree_id.clone(),
            worktree_path: s.worktree_path.clone(),
            workspace_kind: s.workspace_kind.clone(),
            bot_name: s.bot_name.clone(),
            is_main_worktree: s.is_main_worktree,
            repo_name: s.repo_name.clone(),
            project_id: s.project_id.clone(),
            project_name: s.project_name.clone(),
            project_path: s.project_path.clone(),
            branch: s.branch.clone(),
            terminal_handle: s.terminal_handle.clone(),
            updated_ts: effective_updated_ts,
            started_at,
            is_sticky_issue,
            needs_reply,
            active_subagent_count,
            active_subagent_title,
            failed_subagent_title,
            tool_name,
        });
    }

    if group_children {
        let (grouped, counts) = crate::floating_ball_groups::group_rows(sessions, &parents);
        sessions = grouped;
        live_count = counts.live;
        working_count = counts.working;
        waiting_count = counts.waiting;
        blocked_count = counts.blocked;
        unread_count = counts.unread;
    }
    OrcaFloatingBallSnapshot {
        online: ov.online,
        from_cache: ov.from_cache,
        live_count,
        working_count,
        waiting_count,
        blocked_count,
        unread_count,
        sessions,
        linked_worktree_paths: ov.linked_worktree_paths,
        main_worktree_fingerprints: ov.main_worktree_fingerprints,
    }
}
