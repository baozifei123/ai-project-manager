use super::cli::{resolve_orca_cli, run_orca_read_json, OrcaCliError};
use super::types::{
    OrcaAgentSession, OrcaMainWorktreeFingerprint, OrcaOverview, OrcaRepoEntry, OrcaSubagentNode,
    OrcaWorktreeEntry, TelemetryOrcaSessionRow,
};
use super::{ORCA_OVERVIEW_CACHE_TTL_MS, ORCA_REPO_CACHE_TTL_MS};
use crate::archive;
use crate::db::Database;
use crate::models::{path_key, ProjectRecord};
use crate::token_usage_range::ProjectCwdMatcher;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

struct CachedRepos {
    fetched_at: Instant,
    repos: Vec<OrcaRepoEntry>,
}

struct CachedOverview {
    fetched_at: Instant,
    overview: OrcaOverview,
}

static REPO_CACHE: Mutex<Option<CachedRepos>> = Mutex::new(None);
static OVERVIEW_CACHE: Mutex<Option<CachedOverview>> = Mutex::new(None);

pub fn invalidate_orca_caches() {
    if let Ok(mut g) = OVERVIEW_CACHE.lock() {
        *g = None;
    }
    if let Ok(mut g) = REPO_CACHE.lock() {
        *g = None;
    }
    super::floating_ball::invalidate_orca_floating_ball_cache();
}

pub fn invalidate_orca_overview_cache() {
    if let Ok(mut g) = OVERVIEW_CACHE.lock() {
        *g = None;
    }
    super::floating_ball::invalidate_orca_floating_ball_cache();
}

pub fn fetch_orca_repos(
    cli_path_override: Option<&str>,
    force_refresh: bool,
) -> Result<Vec<OrcaRepoEntry>, OrcaCliError> {
    if !force_refresh {
        if let Ok(guard) = REPO_CACHE.lock() {
            if let Some(c) = guard.as_ref() {
                if c.fetched_at.elapsed() < Duration::from_millis(ORCA_REPO_CACHE_TTL_MS) {
                    return Ok(c.repos.clone());
                }
            }
        }
    }

    let args = vec!["repo".into(), "list".into(), "--json".into()];
    let env = run_orca_read_json(cli_path_override, &args)?;
    let repos = parse_repos_result(&env.result)?;

    if let Ok(mut guard) = REPO_CACHE.lock() {
        *guard = Some(CachedRepos {
            fetched_at: Instant::now(),
            repos: repos.clone(),
        });
    }
    Ok(repos)
}

pub fn get_orca_overview(
    db: &Database,
    cli_path_override: Option<&str>,
    projects: &[ProjectRecord],
    force_refresh: bool,
) -> OrcaOverview {
    if !force_refresh {
        if let Ok(guard) = OVERVIEW_CACHE.lock() {
            if let Some(c) = guard.as_ref() {
                if c.fetched_at.elapsed() < Duration::from_millis(ORCA_OVERVIEW_CACHE_TTL_MS) {
                    return decorate_overview_archive_and_projects(db, c.overview.clone(), projects);
                }
            }
        }
    }

    let resolved = resolve_orca_cli(cli_path_override);
    let cli_available = resolved.is_some();
    let resolved_cli_path = resolved.as_ref().map(|r| r.path.to_string_lossy().to_string());

    if !cli_available {
        return build_offline_overview(
            db,
            projects,
            false,
            None,
            Some("未检测到 orca CLI".into()),
        );
    }

    let ps_args = vec!["worktree".into(), "ps".into(), "--json".into()];
    let ps_env = match run_orca_read_json(cli_path_override, &ps_args) {
        Ok(env) => env,
        Err(err) => {
            return build_offline_overview(
                db,
                projects,
                cli_available,
                resolved_cli_path,
                Some(err.to_string()),
            );
        }
    };

    super::flush_stage_changes(db, None);
    let repos = fetch_orca_repos(cli_path_override, force_refresh).unwrap_or_default();
    let now_ts = now_unix_secs();
    let (worktrees, sessions) = parse_worktree_ps_result(&ps_env.result, &repos, now_ts);

    // Persist collected snapshot to ULTE `telemetry_orca_sessions` for offline view & analytics.
    let parent_wt_by_id: HashMap<&str, Option<String>> = worktrees
        .iter()
        .map(|w| (w.worktree_id.as_str(), w.parent_worktree_id.clone()))
        .collect();
    let ulte_rows: Vec<TelemetryOrcaSessionRow> = sessions
        .iter()
        .map(|s| TelemetryOrcaSessionRow {
            orca_session_id: s.orca_session_id.clone(),
            kind: s.kind.clone(),
            sub_agent: s.sub_agent.clone(),
            repo_id: non_empty(&s.repo_id),
            repo_name: non_empty(&s.repo_name),
            repo_path: s.repo_path.clone(),
            worktree_id: non_empty(&s.worktree_id),
            worktree_path: non_empty(&s.worktree_path),
            worktree_name: non_empty(&s.worktree_name),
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
    let _ = crate::telemetry::upsert_orca_sessions_snapshot(db, &ulte_rows);

    let mut overview = OrcaOverview {
        cli_available,
        resolved_cli_path,
        online: true,
        from_cache: false,
        stale_since_ts: None,
        error: None,
        repos,
        worktrees,
        sessions,
        linked_worktree_paths: Vec::new(),
        main_worktree_fingerprints: Vec::new(),
    };
    overview = decorate_overview_archive_and_projects(db, overview, projects);

    if let Ok(mut guard) = OVERVIEW_CACHE.lock() {
        *guard = Some(CachedOverview {
            fetched_at: Instant::now(),
            overview: overview.clone(),
        });
    }
    overview
}

fn build_offline_overview(
    db: &Database,
    projects: &[ProjectRecord],
    cli_available: bool,
    resolved_cli_path: Option<String>,
    error: Option<String>,
) -> OrcaOverview {
    let rows = crate::telemetry::read_orca_sessions_snapshot(db).unwrap_or_default();
    let stale_since_ts = rows.iter().map(|r| r.last_seen_ts).max().filter(|&ts| ts > 0);
    let mut worktree_map: HashMap<String, OrcaWorktreeEntry> = HashMap::new();
    let mut sessions = Vec::with_capacity(rows.len());

    for r in rows {
        let wt_id = r.worktree_id.clone().unwrap_or_default();
        let wt_path = r.worktree_path.clone().unwrap_or_default();
        let wt_name = r.worktree_name.clone().unwrap_or_default();
        let repo_id = r.repo_id.clone().unwrap_or_default();
        let repo_name = r.repo_name.clone().unwrap_or_default();
        if !wt_id.is_empty() {
            let entry = worktree_map
                .entry(wt_id.clone())
                .or_insert_with(|| OrcaWorktreeEntry {
                    worktree_id: wt_id.clone(),
                    repo_id: repo_id.clone(),
                    repo_name: repo_name.clone(),
                    repo_path: r.repo_path.clone(),
                    path: wt_path.clone(),
                    display_name: wt_name.clone(),
                    branch: r.branch.clone(),
                    workspace_kind: r.workspace_kind.clone(),
                    bot_name: r.bot_name.clone(),
                    is_bot_home: false,
                    parent_worktree_id: r.parent_worktree_id.clone(),
                    child_worktree_ids: Vec::new(),
                    is_main_worktree: r.is_main_worktree,
                    is_archived: r.is_worktree_archived,
                    is_pinned: r.is_pinned,
                    is_active: false,
                    unread: r.unread,
                    workspace_status: None,
                    live_terminal_count: 0,
                    last_activity_ts: r.updated_ts,
                    agent_count: 0,
                });
            entry.agent_count += 1;
            if entry.parent_worktree_id.is_none() && r.parent_worktree_id.is_some() {
                entry.parent_worktree_id = r.parent_worktree_id.clone();
            }
            if r.updated_ts > entry.last_activity_ts {
                entry.last_activity_ts = r.updated_ts;
            }
        }
        // When offline, do not claim a session is actively running or blocked.
        let offline_state = if matches!(r.state.as_str(), "working" | "blocked" | "waiting") {
            "done".to_string()
        } else {
            r.state
        };
        sessions.push(OrcaAgentSession {
            orca_session_id: r.orca_session_id,
            kind: r.kind,
            sub_agent: r.sub_agent,
            state: offline_state,
            outcome: r.outcome,
            unread: r.unread,
            is_pinned: r.is_pinned,
            is_archived: r.is_worktree_archived,
            is_worktree_archived: r.is_worktree_archived,
            is_local_archived: false,
            title: r.title,
            prompt: r.prompt,
            last_assistant_message: r.last_assistant_message,
            worktree_id: wt_id,
            worktree_path: wt_path,
            worktree_name: wt_name,
            workspace_kind: r.workspace_kind,
            bot_name: r.bot_name,
            is_bot_home: false,
            is_main_worktree: r.is_main_worktree,
            repo_id,
            repo_name,
            repo_path: r.repo_path,
            branch: r.branch,
            pane_key: r.pane_key,
            parent_pane_key: r.parent_pane_key,
            folded_child: false,
            unlisted: false,
            interrupted: false,
            state_started_at: None,
            tool_name: None,
            bot_latest_request: None,
            task_title: None,
            terminal_handle: None,
            host_id: "local".into(),
            updated_ts: r.updated_ts,
            last_seen_ts: r.last_seen_ts,
            project_id: None,
            project_name: None,
            project_path: None,
            cached_excerpt: non_empty(&r.cached_excerpt),
            children: Vec::new(),
        });
    }

    let mut children_by_parent_wt: HashMap<String, Vec<String>> = HashMap::new();
    for wt in worktree_map.values() {
        if let Some(ref pid) = wt.parent_worktree_id {
            children_by_parent_wt
                .entry(pid.clone())
                .or_default()
                .push(wt.worktree_id.clone());
        }
    }
    let worktrees: Vec<OrcaWorktreeEntry> = worktree_map
        .into_values()
        .map(|mut wt| {
            if let Some(mut cids) = children_by_parent_wt.remove(&wt.worktree_id) {
                cids.sort();
                cids.dedup();
                wt.child_worktree_ids = cids;
            }
            wt
        })
        .collect();
    let overview = OrcaOverview {
        cli_available,
        resolved_cli_path,
        online: false,
        from_cache: true,
        stale_since_ts,
        error,
        repos: Vec::new(),
        worktrees,
        sessions,
        linked_worktree_paths: Vec::new(),
        main_worktree_fingerprints: Vec::new(),
    };
    decorate_overview_archive_and_projects(db, overview, projects)
}

pub(super) fn decorate_overview_archive_and_projects(
    db: &Database,
    mut overview: OrcaOverview,
    projects: &[ProjectRecord],
) -> OrcaOverview {
    let local_archived: HashSet<String> = db
        .with_read_conn(archive::orca_rows)
        .unwrap_or_default()
        .into_iter()
        .map(|r| r.session_id)
        .collect();

    let cached_excerpts: HashMap<String, String> = crate::telemetry::read_orca_cached_excerpts(db)
        .unwrap_or_default();

    let matcher = ProjectCwdMatcher::from_items(projects.iter(), |p| p);

    let mut linked_paths: HashSet<String> = HashSet::new();
    for wt in &overview.worktrees {
        if !wt.is_main_worktree && !wt.path.trim().is_empty() {
            linked_paths.insert(path_key(&wt.path));
        }
    }

    let mut main_fingerprints = Vec::new();
    for s in &mut overview.sessions {
        let local_arch = local_archived.contains(&s.orca_session_id);
        s.is_local_archived = local_arch;
        s.is_archived = s.is_worktree_archived || local_arch;

        if s.cached_excerpt.is_none() {
            if let Some(ex) = cached_excerpts.get(&s.orca_session_id) {
                if !ex.is_empty() {
                    s.cached_excerpt = Some(ex.clone());
                }
            }
        }

        if !s.is_main_worktree && !s.worktree_path.trim().is_empty() {
            linked_paths.insert(path_key(&s.worktree_path));
        }

        // Project attribution priority:
        // 1. repo.path (primary repository registered in Orca)
        // 2. worktree.path (with `.git` linked worktree rollup & Orca workspace fallback in ProjectCwdMatcher)
        let matched = s
            .repo_path
            .as_deref()
            .and_then(|rp| matcher.match_cwd(Some(rp)))
            .or_else(|| {
                if !s.worktree_path.is_empty() {
                    matcher.match_cwd(Some(&s.worktree_path))
                } else {
                    None
                }
            });

        if let Some(p) = matched {
            s.project_id = Some(p.id.clone());
            s.project_name = Some(
                p.display_name
                    .as_deref()
                    .filter(|n| !n.trim().is_empty())
                    .unwrap_or(&p.folder_name)
                    .to_string(),
            );
            s.project_path = Some(p.path.clone());
        } else if let Some(rp) = s.repo_path.as_deref().filter(|p| !p.trim().is_empty()) {
            s.project_path = Some(rp.to_string());
            s.project_name = non_empty(&s.repo_name);
        } else if !s.worktree_path.trim().is_empty() {
            s.project_path = Some(s.worktree_path.clone());
            s.project_name = non_empty(&s.repo_name).or_else(|| non_empty(&s.worktree_name));
        }

        if s.is_main_worktree && !s.worktree_path.trim().is_empty() && !s.is_archived {
            main_fingerprints.push(OrcaMainWorktreeFingerprint {
                orca_session_id: s.orca_session_id.clone(),
                normalized_cwd: path_key(&s.worktree_path),
                sub_agent: canonical_sub_agent(&s.sub_agent),
                title: s.title.clone(),
                prompt: s.prompt.clone(),
                updated_ts: s.updated_ts,
                is_working: s.state == "working",
            });
        }
    }

    overview
        .sessions
        .sort_by_key(|a| std::cmp::Reverse(a.updated_ts));
    let mut linked_vec: Vec<String> = linked_paths.into_iter().collect();
    linked_vec.sort();
    overview.linked_worktree_paths = linked_vec;
    overview.main_worktree_fingerprints = main_fingerprints;
    overview
}

pub fn canonical_sub_agent(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    match lower.as_str() {
        "antigravity" | "agy" => "agy".to_string(),
        "claude" | "claude-code" | "claude_code" => "claude".to_string(),
        "codex" | "openai-codex" => "codex".to_string(),
        other => other.to_string(),
    }
}

pub(crate) fn parse_repos_result(result: &Value) -> Result<Vec<OrcaRepoEntry>, OrcaCliError> {
    // An invalid snapshot must never trigger repo adds or acknowledge pending changes.
    let Some(arr) = result.get("repos").and_then(Value::as_array) else {
        return Err(OrcaCliError::InvalidJson("repo list 缺少有效的 result.repos 数组".into()));
    };
    Ok(arr.iter()
        .filter_map(|item| {
            let id = item.get("id").and_then(Value::as_str)?.trim().to_string();
            let path = item.get("path").and_then(Value::as_str)?.trim().to_string();
            if id.is_empty() || path.is_empty() {
                return None;
            }
            let display_name = item
                .get("displayName")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let kind = item
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("git")
                .to_string();
            let hidden_at = item.get("hiddenAt").and_then(|v| {
                if let Some(n) = v.as_i64() {
                    if n > 0 { Some(n) } else { None }
                } else {
                    v.as_str()
                        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                        .map(|dt| dt.timestamp_millis())
                }
            });
            let is_hidden = hidden_at.is_some()
                || item.get("hidden").and_then(Value::as_bool).unwrap_or(false)
                || item.get("isHidden").and_then(Value::as_bool).unwrap_or(false);
            Some(OrcaRepoEntry {
                id,
                path,
                display_name,
                kind,
                is_hidden,
                hidden_at,
            })
        })
        .collect())
}

pub(crate) fn parse_worktree_ps_result(
    result: &Value,
    repos: &[OrcaRepoEntry],
    now_ts: i64,
) -> (Vec<OrcaWorktreeEntry>, Vec<OrcaAgentSession>) {
    let repo_path_by_id: HashMap<&str, &str> = repos
        .iter()
        .map(|r| (r.id.as_str(), r.path.as_str()))
        .collect();

    let Some(wt_arr) = result.get("worktrees").and_then(Value::as_array) else {
        return (Vec::new(), Vec::new());
    };

    let mut worktrees = Vec::with_capacity(wt_arr.len());
    let mut sessions = Vec::new();

    for wt in wt_arr {
        let host_id = wt
            .get("hostId")
            .and_then(Value::as_str)
            .unwrap_or("local")
            .to_string();
        // Phase 1 strictly manages local Orca host only.
        if host_id != "local" {
            continue;
        }

        let worktree_id = wt
            .get("worktreeId")
            .or_else(|| wt.get("id"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let repo_id = wt
            .get("repoId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let repo_name = wt
            .get("repo")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let path = wt
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let display_name = wt
            .get("displayName")
            .and_then(Value::as_str)
            .unwrap_or(&repo_name)
            .to_string();
        let branch = wt
            .get("branch")
            .and_then(Value::as_str)
            .map(clean_branch_ref)
            .filter(|b| !b.is_empty());
        let workspace_kind = wt
            .get("workspaceKind")
            .and_then(Value::as_str)
            .unwrap_or("git")
            .to_string();
        let bot_name = wt
            .get("bot")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let is_bot_home = wt
            .get("botHome")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let parent_worktree_id = wt
            .get("parentWorktreeId")
            .and_then(Value::as_str)
            .or_else(|| {
                wt.get("parent")
                    .and_then(|p| p.get("worktreeId").or_else(|| p.get("id")))
                    .and_then(Value::as_str)
            })
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let child_worktree_ids = wt
            .get("childWorktreeIds")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let is_main_worktree = wt
            .get("isMainWorktree")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let is_archived = wt
            .get("isArchived")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let is_pinned = wt
            .get("isPinned")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let is_active = wt
            .get("isActive")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let wt_unread = wt
            .get("unread")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let workspace_status = wt
            .get("workspaceStatus")
            .and_then(Value::as_str)
            .map(str::to_string);
        let live_terminal_count = wt
            .get("liveTerminalCount")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize;
        let last_activity_ts = normalize_ts_secs(wt.get("lastActivityAt"));
        let repo_path = repo_path_by_id
            .get(repo_id.as_str())
            .map(|s| (*s).to_string())
            .or_else(|| {
                if is_main_worktree && !path.is_empty() {
                    Some(path.clone())
                } else {
                    None
                }
            });

        let agents_arr = wt.get("agents").and_then(Value::as_array);
        let agents_len = agents_arr.map_or(0, Vec::len);
        let mut agent_count = 0usize;

        if let Some(agents) = agents_arr {
            for ag in agents {
                let raw_id = ag
                    .get("orcaSessionId")
                    .and_then(Value::as_str)
                    .or_else(|| {
                        ag.get("address")
                            .and_then(Value::as_str)
                            .and_then(|a| a.strip_prefix("orca_session_id:"))
                    })
                    .unwrap_or("")
                    .trim();
                if raw_id.is_empty() {
                    continue;
                }
                agent_count += 1;

                let pane_key = ag
                    .get("paneKey")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let parent_pane_key = ag
                    .get("parentPaneKey")
                    .and_then(Value::as_str)
                    .or_else(|| {
                        ag.get("activity")
                            .and_then(|a| a.get("childOf"))
                            .and_then(Value::as_str)
                    })
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let folded_child = ag
                    .get("activity")
                    .and_then(|a| a.get("foldedChild"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let unlisted = ag
                    .get("activity")
                    .and_then(|a| a.get("listed"))
                    .and_then(Value::as_bool)
                    .is_some_and(|listed| !listed);
                let terminal_handle = ag
                    .get("terminalHandle")
                    .or_else(|| ag.get("handle"))
                    .and_then(Value::as_str)
                    .filter(|h| !h.starts_with("orca_session_id:"))
                    .map(str::to_string);
                let kind = ag
                    .get("kind")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| {
                        if pane_key
                            .as_deref()
                            .is_some_and(|pk| pk.starts_with("structured-agent-session-"))
                        {
                            "chat".to_string()
                        } else if terminal_handle.is_some() {
                            "terminal".to_string()
                        } else {
                            "chat".to_string()
                        }
                    });
                let sub_agent = ag
                    .get("agentType")
                    .or_else(|| ag.get("agent"))
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_string();

                let activity_status = ag
                    .get("activity")
                    .and_then(|a| a.get("status"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_ascii_lowercase();
                let main_state = ag
                    .get("mainAgent")
                    .and_then(|m| m.get("state"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_ascii_lowercase();
                let top_state = ag
                    .get("state")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_ascii_lowercase();
                let state_sources = [main_state.as_str(), top_state.as_str(), activity_status.as_str()];
                let state = if state_sources.contains(&"blocked") {
                    "blocked".to_string()
                } else if state_sources
                    .iter()
                    .any(|s| matches!(*s, "waiting" | "awaiting_input" | "needs_input"))
                {
                    "waiting".to_string()
                } else if state_sources
                    .iter()
                    .any(|s| matches!(*s, "working" | "running" | "in_progress"))
                {
                    "working".to_string()
                } else if state_sources.contains(&"rate_limited") {
                    "rate_limited".to_string()
                } else if state_sources.contains(&"failed") {
                    "failed".to_string()
                } else {
                    "done".to_string()
                };
                let outcome = ag
                    .get("mainAgent")
                    .and_then(|m| m.get("outcome"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let interrupted = ag
                    .get("interrupted")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                    || activity_status == "interrupted";
                let state_started_at = normalize_ts_rfc3339(
                    ag.get("mainAgent")
                        .and_then(|m| m.get("stateStartedAt"))
                        .or_else(|| ag.get("stateStartedAt")),
                );
                let tool_name = ag
                    .get("toolName")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let bot_latest_request = ag
                    .get("botLatestRequest")
                    .and_then(|r| r.get("text"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let task_title = ag
                    .get("taskTitle")
                    .and_then(Value::as_str)
                    .or_else(|| ag.get("displayName").and_then(Value::as_str))
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let unread = ag
                    .get("activity")
                    .and_then(|a| a.get("unread"))
                    .and_then(Value::as_bool)
                    .unwrap_or_else(|| {
                        if ag.get("activity").is_none() && agents_len <= 1 {
                            wt_unread
                        } else {
                            false
                        }
                    });

                let prompt = ag
                    .get("prompt")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let last_assistant_message = ag
                    .get("lastAssistantMessage")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let title = resolve_orca_session_title(
                    bot_name.as_deref(),
                    parent_pane_key.is_some(),
                    ag,
                    bot_latest_request.as_deref(),
                    &prompt,
                    &sub_agent,
                );

                let ag_ts = normalize_ts_secs(ag.get("updatedAt")).max(normalize_ts_secs(
                    ag.get("activity").and_then(|a| a.get("sortAt")),
                ));
                let updated_ts = if ag_ts > 0 { ag_ts } else { last_activity_ts };

                let children = parse_orca_inline_children(ag.get("children"), updated_ts);

                sessions.push(OrcaAgentSession {
                    orca_session_id: raw_id.to_string(),
                    kind,
                    sub_agent,
                    state,
                    outcome,
                    unread,
                    is_pinned,
                    is_archived,
                    is_worktree_archived: is_archived,
                    is_local_archived: false,
                    title,
                    prompt,
                    last_assistant_message,
                    worktree_id: worktree_id.clone(),
                    worktree_path: path.clone(),
                    worktree_name: display_name.clone(),
                    workspace_kind: workspace_kind.clone(),
                    bot_name: bot_name.clone(),
                    is_bot_home,
                    is_main_worktree,
                    repo_id: repo_id.clone(),
                    repo_name: repo_name.clone(),
                    repo_path: repo_path.clone(),
                    branch: branch.clone(),
                    pane_key,
                    parent_pane_key,
                    folded_child,
                    unlisted,
                    interrupted,
                    state_started_at,
                    tool_name,
                    bot_latest_request,
                    task_title,
                    terminal_handle,
                    host_id: host_id.clone(),
                    updated_ts,
                    last_seen_ts: now_ts,
                    project_id: None,
                    project_name: None,
                    project_path: None,
                    cached_excerpt: None,
                    children,
                });
            }
        }

        worktrees.push(OrcaWorktreeEntry {
            worktree_id,
            repo_id,
            repo_name,
            repo_path,
            path,
            display_name,
            branch,
            workspace_kind,
            bot_name,
            is_bot_home,
            parent_worktree_id,
            child_worktree_ids,
            is_main_worktree,
            is_archived,
            is_pinned,
            is_active,
            unread: wt_unread,
            workspace_status,
            live_terminal_count,
            last_activity_ts,
            agent_count,
        });
    }

    (worktrees, sessions)
}

fn parse_orca_inline_children(val: Option<&Value>, fallback_ts: i64) -> Vec<OrcaSubagentNode> {
    let Some(arr) = val.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(arr.len());
    for (idx, item) in arr.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let id = obj
            .get("id")
            .or_else(|| obj.get("orcaSessionId"))
            .or_else(|| obj.get("paneKey"))
            .or_else(|| obj.get("agentId"))
            .or_else(|| obj.get("toolUseId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("child-{idx}"));
        let agent_type = obj
            .get("agentType")
            .or_else(|| obj.get("role"))
            .or_else(|| obj.get("subagentType"))
            .or_else(|| obj.get("type"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let title = obj
            .get("taskTitle")
            .or_else(|| obj.get("title"))
            .or_else(|| obj.get("displayName"))
            .or_else(|| obj.get("name"))
            .or_else(|| obj.get("description"))
            .or_else(|| obj.get("prompt"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| truncate_chars(s, 72))
            .or_else(|| agent_type.clone())
            .unwrap_or_else(|| format!("Subagent {}", idx + 1));
        let raw_state = obj
            .get("state")
            .or_else(|| obj.get("status"))
            .and_then(Value::as_str)
            .unwrap_or("done")
            .to_ascii_lowercase();
        let state = match raw_state.as_str() {
            "working" | "running" | "in_progress" => "working".to_string(),
            "blocked" | "interrupted" | "rate_limited" => raw_state.clone(),
            "waiting" | "awaiting_input" | "needs_input" => "waiting".to_string(),
            _ => "done".to_string(),
        };
        let outcome = obj
            .get("outcome")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                if matches!(raw_state.as_str(), "error" | "failed") {
                    Some("error".to_string())
                } else {
                    None
                }
            });
        let tool_name = obj
            .get("toolName")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let updated_ts = normalize_ts_secs(
            obj.get("updatedAt")
                .or_else(|| obj.get("stateStartedAt"))
                .or_else(|| obj.get("startedAt")),
        );
        out.push(OrcaSubagentNode {
            unread: obj.get("unread").and_then(Value::as_bool).unwrap_or(false),
            id,
            title,
            state,
            outcome,
            agent_type,
            tool_name,
            updated_ts: if updated_ts > 0 { updated_ts } else { fallback_ts },
        });
    }
    out
}

pub(crate) fn clean_branch_ref(raw: &str) -> String {
    raw.trim()
        .strip_prefix("refs/heads/")
        .unwrap_or(raw.trim())
        .to_string()
}

fn resolve_orca_session_title(
    bot_name: Option<&str>,
    is_worker: bool,
    ag: &Value,
    bot_latest_request: Option<&str>,
    prompt: &str,
    sub_agent: &str,
) -> String {
    fn pick(val: Option<&str>) -> Option<&str> {
        val.map(str::trim).filter(|s| !s.is_empty())
    }
    let conv_name = pick(ag.get("conversationName").and_then(Value::as_str));
    let raw_title = pick(ag.get("title").and_then(Value::as_str));
    let task_title = pick(ag.get("taskTitle").and_then(Value::as_str));
    let disp_name = pick(ag.get("displayName").and_then(Value::as_str));
    let activity_title = pick(
        ag.get("activity")
            .and_then(|a| a.get("title"))
            .and_then(Value::as_str),
    );
    let bot = bot_name.map(str::trim).filter(|s| !s.is_empty());

    if is_worker {
        // Orchestration workers update `taskTitle` / `displayName` on follow-up rounds while
        // `activity.title` often retains the initial creation title.
        let worker_label = [task_title, disp_name, raw_title, activity_title, conv_name]
            .into_iter()
            .flatten()
            .find(|t| bot.is_none_or(|b| !t.eq_ignore_ascii_case(b)));
        if let Some(label) = worker_label {
            if let Some(b) = bot {
                if !label.starts_with(b) {
                    return format!("{b} · {label}");
                }
            }
            return label.to_string();
        }
    }

    if let Some(b) = bot {
        // Orca Bot parent chats report `conversationName == bot_name` for every chat tab,
        // while the distinguishing topic lives in `activity.title` (or `taskTitle` / `title`).
        let specific = [activity_title, task_title, raw_title, disp_name, conv_name]
            .into_iter()
            .flatten()
            .find(|t| !t.eq_ignore_ascii_case(b));
        if let Some(chat_title) = specific {
            if chat_title.starts_with(b) {
                return chat_title.to_string();
            }
            return format!("{b} · {chat_title}");
        }
        if let Some(req) = bot_latest_request.map(str::trim).filter(|s| !s.is_empty()) {
            return format!("{b} · {}", truncate_chars(req, 36));
        }
        return b.to_string();
    }

    [conv_name, raw_title, task_title, disp_name, activity_title]
        .into_iter()
        .flatten()
        .next()
        .map(str::to_string)
        .unwrap_or_else(|| {
            if !prompt.is_empty() {
                truncate_chars(prompt, 80)
            } else {
                format!("Orca {} 会话", sub_agent)
            }
        })
}

pub(crate) fn normalize_ts_rfc3339(val: Option<&Value>) -> Option<String> {
    let v = val?;
    if let Some(n) = v.as_i64() {
        let secs = if n > 10_000_000_000 { n / 1000 } else { n };
        if secs <= 0 {
            return None;
        }
        return chrono::DateTime::from_timestamp(secs, 0).map(|dt| dt.to_rfc3339());
    }
    if let Some(s) = v.as_str() {
        let trimmed = s.trim();
        if !trimmed.is_empty() && chrono::DateTime::parse_from_rfc3339(trimmed).is_ok() {
            return Some(trimmed.to_string());
        }
    }
    None
}

pub(crate) fn normalize_ts_secs(val: Option<&Value>) -> i64 {
    let Some(v) = val else { return 0 };
    if let Some(n) = v.as_i64() {
        if n > 10_000_000_000 {
            n / 1000
        } else {
            n.max(0)
        }
    } else if let Some(s) = v.as_str() {
        chrono::DateTime::parse_from_rfc3339(s)
            .map(|dt| dt.timestamp())
            .unwrap_or(0)
    } else {
        0
    }
}

pub(crate) fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (i, ch) in s.chars().enumerate() {
        if i >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

fn non_empty(s: &str) -> Option<String> {
    let t = s.trim();
    if t.is_empty() {
        None
    } else {
        Some(t.to_string())
    }
}

pub(crate) fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}
