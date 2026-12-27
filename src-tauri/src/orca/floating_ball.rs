use super::overview::{get_orca_overview, truncate_chars};
use super::types::{OrcaFloatingBallSession, OrcaFloatingBallSnapshot};
use crate::db::Database;
use crate::models::ProjectRecord;

pub fn get_orca_floating_ball_snapshot(
    db: &Database,
    cli_path_override: Option<&str>,
    projects: &[ProjectRecord],
) -> OrcaFloatingBallSnapshot {
    let ov = get_orca_overview(db, cli_path_override, projects, false);

    let mut live_count = 0usize;
    let mut working_count = 0usize;
    let mut waiting_count = 0usize;
    let mut blocked_count = 0usize;
    let mut unread_count = 0usize;
    let mut sessions = Vec::new();

    for s in &ov.sessions {
        if s.is_archived {
            continue;
        }
        let is_blocked = s.state == "blocked" || s.state == "waiting";
        let is_working = s.state == "working";
        let is_error = s
            .outcome
            .as_deref()
            .is_some_and(|o| o.eq_ignore_ascii_case("error") || o.eq_ignore_ascii_case("failed"));
        let is_live = is_working || is_blocked || s.unread || is_error;

        if is_live {
            live_count += 1;
        }
        if is_working {
            working_count += 1;
        }
        if s.state == "waiting" {
            waiting_count += 1;
        }
        if is_blocked {
            blocked_count += 1;
        }
        if s.unread {
            unread_count += 1;
        }

        let preview = if !s.last_assistant_message.is_empty() {
            truncate_chars(&s.last_assistant_message, 140)
        } else if !s.prompt.is_empty() {
            truncate_chars(&s.prompt, 140)
        } else {
            String::new()
        };

        sessions.push(OrcaFloatingBallSession {
            orca_session_id: s.orca_session_id.clone(),
            kind: s.kind.clone(),
            sub_agent: s.sub_agent.clone(),
            state: s.state.clone(),
            outcome: s.outcome.clone(),
            unread: s.unread,
            title: s.title.clone(),
            preview,
            worktree_id: s.worktree_id.clone(),
            worktree_path: s.worktree_path.clone(),
            workspace_kind: s.workspace_kind.clone(),
            is_main_worktree: s.is_main_worktree,
            repo_name: s.repo_name.clone(),
            project_id: s.project_id.clone(),
            project_name: s.project_name.clone(),
            project_path: s.project_path.clone(),
            branch: s.branch.clone(),
            terminal_handle: s.terminal_handle.clone(),
            updated_ts: s.updated_ts,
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
