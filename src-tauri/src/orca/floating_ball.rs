use super::overview::{now_unix_secs, get_orca_overview, truncate_chars};
use super::types::{OrcaAgentSession, OrcaFloatingBallSession, OrcaFloatingBallSnapshot, OrcaOverview};
use crate::db::Database;
use crate::models::ProjectRecord;
use crate::t3code::assistant_reply_looks_like_question;
use std::collections::{HashMap, HashSet};

pub fn get_orca_floating_ball_snapshot(
    db: &Database,
    cli_path_override: Option<&str>,
    projects: &[ProjectRecord],
) -> OrcaFloatingBallSnapshot {
    let ov = get_orca_overview(db, cli_path_override, projects, false);
    let (baseline, marks) = db.get_unread_watermarks().unwrap_or_default();
    snapshot_from_overview_at(ov, &baseline, &marks, now_unix_secs())
}

#[cfg(test)]
pub(super) fn snapshot_from_overview(
    ov: OrcaOverview,
    baseline: &str,
    marks: &HashMap<String, String>,
) -> OrcaFloatingBallSnapshot {
    snapshot_from_overview_at(ov, baseline, marks, now_unix_secs())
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

pub(super) fn snapshot_from_overview_at(
    ov: OrcaOverview,
    baseline: &str,
    marks: &HashMap<String, String>,
    now_ts: i64,
) -> OrcaFloatingBallSnapshot {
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

    let mut live_count = 0usize;
    let mut working_count = 0usize;
    let mut waiting_count = 0usize;
    let mut blocked_count = 0usize;
    let mut unread_count = 0usize;
    let mut sessions = Vec::new();

    for (idx, s) in ov.sessions.iter().enumerate() {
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

        // Drop hidden/unlisted sessions or orphan folded children once they are idle.
        if !is_live && (s.unlisted || s.folded_child) {
            continue;
        }

        let own_is_error = !is_live && is_error_outcome(s.outcome.as_deref());
        let own_is_interrupted = !is_live && !own_is_error && s.interrupted;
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
        let unread = !is_live
            && !is_dismissed
            && (s.unread || bubbled_failure.is_some())
            && effective_updated_ts > effective_seen;

        if !is_live && is_error && is_dismissed {
            continue;
        }

        // Question / decision detection (`needs_reply` -> "待回复" / "待拍板") within 24h,
        // matching T3 Code's zero-token heuristic over `lastAssistantMessage`.
        let within_24h = effective_updated_ts > 0
            && (now_ts <= 0 || now_ts.saturating_sub(effective_updated_ts) <= 24 * 3600);
        let needs_reply = !is_live
            && !is_error
            && !is_interrupted
            && !is_dismissed
            && within_24h
            && !s.last_assistant_message.trim().is_empty()
            && assistant_reply_looks_like_question(&s.last_assistant_message);
        let is_sticky_issue = (!is_live && is_error && !is_dismissed) || needs_reply;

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

        let effective_state = if is_blocked {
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
            title: s.title.clone(),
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
