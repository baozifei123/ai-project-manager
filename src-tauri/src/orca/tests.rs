use super::actions::{
    build_focus_orca_plan, build_mark_read_args, build_repo_visibility_args,
    is_folder_workspace_kind, normalize_worktree_activate_selector, parse_agent_read_result,
    parse_cleanup_preview_result, parse_cleanup_rules_result, parse_orca_windows_result,
    parse_rate_limits_result, parse_search_result, resolve_orca_target_window, should_hide_in_orca,
    validate_cleanup_rule_name, workspace_keys_match, OrcaFocusPlan,
};
use super::uia::{
    extract_orca_chat_tab_title, is_generic_tab_title, match_orca_tab_index, TabMatchOutcome,
};
use super::cli::{
    format_orca_session_address, normalize_orca_session_id, parse_orca_envelope,
    validate_cli_token, validate_surface, validate_worktree_selector,
};
use super::overview::{
    canonical_sub_agent, parse_repos_result, parse_worktree_ps_result,
};
use crate::models::{LifecycleStage, Priority, ProjectRecord};
use serde_json::json;

#[test]
fn floating_ball_counts_only_active_sessions_and_honors_local_marks() {
    use super::floating_ball::snapshot_from_overview_at;
    use super::types::{OrcaAgentSession, OrcaOverview};
    let sessions = ["working", "waiting", "blocked", "done", "done", "working"]
        .into_iter()
        .enumerate()
        .map(|(i, state)| OrcaAgentSession {
            orca_session_id: i.to_string(),
            state: state.into(),
            is_archived: i == 5,
            unread: i == 3 || i == 4,
            outcome: (i == 4).then(|| "error".into()),
            updated_ts: 100,
            ..Default::default()
        })
        .collect();
    let ov = OrcaOverview {
        online: true,
        sessions,
        ..Default::default()
    };
    let snap = snapshot_from_overview_at(ov.clone(), "", &Default::default(), 200);
    assert_eq!(
        (
            snap.live_count,
            snap.working_count,
            snap.blocked_count,
            snap.waiting_count
        ),
        (3, 1, 2, 1)
    );
    assert_eq!((snap.sessions.len(), snap.unread_count), (5, 2));
    let marks = ["orca:3", "orca:4"].map(|k| (k.to_string(), "1970-01-01T00:01:40Z".into()));
    let snap = snapshot_from_overview_at(ov, "", &marks.into(), 200);
    assert_eq!((snap.sessions.len(), snap.unread_count), (3, 0));
}

#[test]
fn rejects_cli_flag_injection_in_session_and_tokens() {
    assert!(normalize_orca_session_id("--help").is_err());
    assert!(normalize_orca_session_id("-x").is_err());
    assert!(normalize_orca_session_id("abc def").is_err());
    assert!(normalize_orca_session_id("").is_err());
    assert_eq!(
        format_orca_session_address("4904e12e-a8f1-42c0-8a72-85121364132d").unwrap(),
        "orca_session_id:4904e12e-a8f1-42c0-8a72-85121364132d"
    );
    assert_eq!(
        normalize_orca_session_id("orca_session_id:4904e12e-a8f1-42c0-8a72-85121364132d").unwrap(),
        "4904e12e-a8f1-42c0-8a72-85121364132d"
    );

    assert!(validate_cli_token("agent", "--exec").is_err());
    assert!(validate_cli_token("model", "bad\nline").is_err());
    assert_eq!(validate_cli_token("agent", "antigravity").unwrap(), "antigravity");

    assert!(validate_surface("gui").is_err());
    assert_eq!(validate_surface("CHAT").unwrap(), "chat");
    assert_eq!(validate_surface("terminal").unwrap(), "terminal");

    assert!(validate_worktree_selector("--force").is_err());
    assert_eq!(
        validate_worktree_selector("path:E:/code/AI项目管理器").unwrap(),
        "path:E:/code/AI项目管理器"
    );
}

#[test]
fn parses_orca_envelope_success_and_error() {
    let ok_raw = r#"{"id":"1","ok":true,"result":{"app":{"running":true}},"_meta":{"runtimeId":"rt-1"}}"#;
    let env = parse_orca_envelope(ok_raw).unwrap();
    assert!(env.ok);
    assert_eq!(env.runtime_id.as_deref(), Some("rt-1"));

    let err_raw = r#"{"id":"2","ok":false,"error":{"code":"runtime_unavailable","message":"Orca not running"}}"#;
    let err_env = parse_orca_envelope(err_raw).unwrap();
    assert!(!err_env.ok);
    assert_eq!(err_env.error_code.as_deref(), Some("runtime_unavailable"));
    assert_eq!(err_env.error_message.as_deref(), Some("Orca not running"));
}

#[test]
fn parses_worktree_ps_filters_remote_hosts_and_maps_repo_paths() {
    let repos_val = json!({
        "repos": [
            { "id": "repo-1", "path": "E:/code/AI项目管理器", "displayName": "AI项目管理器", "kind": "git" }
        ]
    });
    let repos = parse_repos_result(&repos_val).unwrap();
    assert_eq!(repos.len(), 1);

    let ps_val = json!({
        "worktrees": [
            {
                "workspaceKind": "git",
                "worktreeId": "repo-1::C:/Users/baozi/orca/workspaces/AI项目管理器/orca",
                "repoId": "repo-1",
                "hostId": "local",
                "repo": "AI项目管理器",
                "path": "C:/Users/baozi/orca/workspaces/AI项目管理器/orca",
                "branch": "refs/heads/baozifei123/feat-orca-integration",
                "isArchived": false,
                "isMainWorktree": false,
                "displayName": "Feat orca integration",
                "isPinned": true,
                "isActive": true,
                "unread": true,
                "lastActivityAt": 1798330667977_i64,
                "agents": [
                    {
                        "paneKey": "structured-agent-session-abc-123:pane",
                        "orcaSessionId": "abc-123",
                        "agentType": "antigravity",
                        "state": "waiting",
                        "prompt": "hello",
                        "conversationName": "开发适配orca",
                        "lastAssistantMessage": "等待确认",
                        "mainAgent": { "state": "waiting", "outcome": "success" },
                        "updatedAt": 1798330667935_i64,
                        "activity": { "unread": true, "sortAt": 1798330667930_i64 }
                    }
                ]
            },
            {
                "workspaceKind": "git",
                "worktreeId": "remote-wt",
                "repoId": "repo-2",
                "hostId": "vps-1",
                "repo": "RemoteRepo",
                "path": "/srv/remote",
                "agents": [
                    { "orcaSessionId": "remote-sess", "agentType": "claude", "state": "working" }
                ]
            }
        ]
    });

    let (wts, sessions) = parse_worktree_ps_result(&ps_val, &repos, 1_798_330_700);
    assert_eq!(wts.len(), 1);
    assert_eq!(sessions.len(), 1);
    let s = &sessions[0];
    assert_eq!(s.orca_session_id, "abc-123");
    assert_eq!(s.kind, "chat");
    assert_eq!(s.sub_agent, "antigravity");
    assert_eq!(s.state, "waiting");
    assert_eq!(s.branch.as_deref(), Some("baozifei123/feat-orca-integration"));
    assert_eq!(s.repo_path.as_deref(), Some("E:/code/AI项目管理器"));
    assert!(!s.is_main_worktree);
    assert!(s.unread);
    assert_eq!(s.updated_ts, 1_798_330_667);
}

#[test]
fn parses_agent_read_and_search_results() {
    let read_val = json!({
        "orcaSessionId": "sess-1",
        "kind": "chat",
        "agent": "antigravity",
        "state": "done",
        "limited": false,
        "entries": [
            { "kind": "message", "role": "user", "text": "你好" },
            { "kind": "message", "role": "assistant", "text": "你好！" }
        ]
    });
    let tr = parse_agent_read_result("sess-1", &read_val);
    assert_eq!(tr.messages.len(), 2);
    assert_eq!(tr.messages[0].role, "user");
    assert_eq!(tr.messages[1].text, "你好！");

    let search_val = json!({
        "hits": [
            {
                "agent": "antigravity",
                "sessionId": "native-1",
                "title": "Orca 适配",
                "cwd": "C:/Users/baozi/orca/workspaces/AI项目管理器/orca",
                "updatedAt": "2026-12-27T00:17:36.000Z",
                "score": 17.3,
                "evidence": { "snippet": "命中 [[Orca]]", "role": "assistant" },
                "structuredSession": { "sessionId": "orca-1", "workspaceId": "wt-1" }
            }
        ]
    });
    let hits = parse_search_result(&search_val);
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].orca_session_id.as_deref(), Some("orca-1"));
    assert_eq!(hits[0].worktree_id.as_deref(), Some("wt-1"));
    assert_eq!(canonical_sub_agent("Antigravity"), "agy");
    assert_eq!(canonical_sub_agent("claude-code"), "claude");
}

#[test]
fn parses_repo_hidden_state_and_validates_visibility_args() {
    let repos_val = json!({
        "repos": [
            { "id": "r1", "path": "E:/code/a", "displayName": "A", "kind": "git" },
            { "id": "r2", "path": "E:/code/b", "displayName": "B", "kind": "folder", "hiddenAt": 1798350000000_i64 },
            { "id": "r3", "path": "E:/code/c", "displayName": "C", "kind": "git", "hiddenAt": "2026-12-27T06:00:00Z" }
        ]
    });
    let repos = parse_repos_result(&repos_val).unwrap();
    assert_eq!(repos.len(), 3);
    assert!(!repos[0].is_hidden);
    assert!(repos[0].hidden_at.is_none());
    assert!(repos[1].is_hidden);
    assert_eq!(repos[1].hidden_at, Some(1798350000000));
    assert!(repos[2].is_hidden);
    assert!(repos[2].hidden_at.is_some());

    assert!(build_repo_visibility_args("--force", true).is_err());
    assert!(build_repo_visibility_args("", false).is_err());
    assert!(build_repo_visibility_args("id:r1\n--rm", true).is_err());
    assert_eq!(
        build_repo_visibility_args("id:r1", true).unwrap(),
        vec!["repo", "hide", "--repo", "id:r1", "--json"]
    );
    assert_eq!(
        build_repo_visibility_args("id:r1", false).unwrap(),
        vec!["repo", "unhide", "--repo", "id:r1", "--json"]
    );

    let mut proj = ProjectRecord {
        id: "p1".into(),
        path: "E:/code/a".into(),
        folder_name: "a".into(),
        display_name: None,
        stage: LifecycleStage::Active,
        project_kind: None,
        priority: Priority::Medium,
        group_name: None,
        current_focus: String::new(),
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
    };
    assert!(!should_hide_in_orca(&proj));
    proj.stage = LifecycleStage::Inbox;
    assert!(should_hide_in_orca(&proj));
    assert_eq!(
        super::stage_command(&proj, &repos).unwrap(),
        Some(build_repo_visibility_args("id:r1", true).unwrap())
    );
    // Other visible repositories never substitute for a missing managed project.
    assert!(super::stage_command(&proj, &repos[1..]).unwrap().is_none());
    let mut other = proj.clone();
    other.path = "E:/code/b".into();
    other.stage = LifecycleStage::Active;
    assert_eq!(
        super::stage_command(&other, &repos).unwrap(),
        Some(build_repo_visibility_args("id:r2", false).unwrap())
    );
    let tmp = tempfile::tempdir().unwrap();
    other.path = tmp.path().to_string_lossy().into_owned();
    assert_eq!(
        super::stage_command(&other, &repos).unwrap().unwrap()[1],
        "add"
    );
    proj.stage = LifecycleStage::Standby;
    assert!(should_hide_in_orca(&proj));
    proj.stage = LifecycleStage::Archived;
    assert!(should_hide_in_orca(&proj));
    proj.stage = LifecycleStage::Active;
    proj.is_hidden = true;
    assert!(should_hide_in_orca(&proj));
}

#[test]
fn validates_p0_mark_read_cleanup_and_rate_limits_parsers() {
    assert!(build_mark_read_args("--force").is_err());
    assert_eq!(
        build_mark_read_args("id:repo-1::E:/code/a").unwrap(),
        vec!["worktree", "set", "--worktree", "id:repo-1::E:/code/a", "--read", "--json"]
    );

    assert_eq!(validate_cleanup_rule_name("merged").unwrap(), "merged");
    assert_eq!(validate_cleanup_rule_name("bot_workspaces").unwrap(), "bot-workspaces");
    assert!(validate_cleanup_rule_name("--all").is_err());

    let rules_val = json!({
        "rules": {
            "botWorkspaces": { "enabled": true },
            "merged": { "enabled": true },
            "unchanged": { "enabled": true, "afterDays": 2 },
            "inactive": { "enabled": false, "afterDays": 30 },
            "keepWhen": "any-local-files"
        }
    });
    let rules = parse_cleanup_rules_result(&rules_val);
    assert!(rules.merged && rules.unchanged && !rules.inactive);
    assert_eq!(rules.unchanged_after_days, 2);
    assert_eq!(rules.keep_when, "any-local-files");

    let preview_val = json!({
        "evaluatedAt": 1798358499582_i64,
        "rows": [
            { "worktreeId": "w1", "repoName": "A", "displayName": "main", "path": "E:/a", "evaluation": { "action": "keep", "cause": "not-removable" } },
            { "worktreeId": "w2", "repoName": "A", "displayName": "feat", "branch": "feat/x", "path": "C:/orca/a/feat", "evaluation": { "action": "delete", "cause": "merged" } }
        ]
    });
    let prev = parse_cleanup_preview_result(&preview_val);
    assert_eq!(prev.removable_count, 1);
    assert_eq!(prev.kept_count, 1);
    assert_eq!(prev.rows.len(), 1);
    assert_eq!(prev.rows[0].action, "delete");

    let rl_val = json!({
        "rateLimits": {
            "antigravity": {
                "status": "ok",
                "session": { "usedPercent": 5.0, "windowMinutes": 300, "resetsAt": 1798362297000_i64 },
                "weekly": { "usedPercent": 41.0, "windowMinutes": 10080, "resetsAt": 1798428327000_i64 },
                "buckets": [{ "id": "gemini-weekly", "name": "Gemini Weekly", "group": "Gemini", "usedPercent": 41.0, "windowMinutes": 10080 }],
                "usageMetadata": { "account": { "email": "test@example.com" } }
            },
            "codex": {
                "status": "ok",
                "planType": "team",
                "session": { "usedPercent": 0.0, "windowMinutes": 300, "resetDescription": "19:56" },
                "weekly": { "usedPercent": 12.0, "windowMinutes": 10080 }
            },
            "gemini": { "status": "unavailable" }
        }
    });
    let rl = parse_rate_limits_result(&rl_val, 1_798_358_500);
    assert!(rl.online);
    assert_eq!(rl.providers.len(), 2);
    assert_eq!(rl.providers[0].provider, "antigravity");
    assert_eq!(rl.providers[0].account_email.as_deref(), Some("test@example.com"));
    assert_eq!(rl.providers[0].buckets.len(), 1);
    assert_eq!(rl.providers[1].provider, "codex");
    assert_eq!(rl.providers[1].plan_type.as_deref(), Some("team"));
}

#[test]
fn parses_bot_workspaces_and_builds_distinct_bot_chat_titles() {
    let ps_val = json!({
        "worktrees": [
            {
                "workspaceKind": "folder-workspace",
                "worktreeId": "folder:8b1ec278-fe94-4239-96b9-28affad4b828",
                "repoId": "folder-workspace:6e7dcbca",
                "hostId": "local",
                "repo": "Bots",
                "path": "C:\\Users\\baozi\\.orca\\bots\\bot-4",
                "bot": "仓库清道夫",
                "botHome": true,
                "displayName": "仓库清道夫",
                "agents": [
                    {
                        "orcaSessionId": "82cb99fd-f988-4a04-b199-f7b8cb68b03f",
                        "agentType": "antigravity",
                        "state": "working",
                        "conversationName": "仓库清道夫",
                        "activity": { "title": "检查所有项目", "unread": false }
                    },
                    {
                        "orcaSessionId": "68b9fb21-061a-4348-9256-744ca287291a",
                        "agentType": "antigravity",
                        "state": "done",
                        "conversationName": "仓库清道夫",
                        "activity": { "title": "Home", "unread": false }
                    }
                ]
            }
        ]
    });

    let (wts, sessions) = parse_worktree_ps_result(&ps_val, &[], 1_798_368_705);
    assert_eq!(wts.len(), 1);
    assert_eq!(wts[0].bot_name.as_deref(), Some("仓库清道夫"));
    assert_eq!(sessions.len(), 2);
    assert_eq!(sessions[0].bot_name.as_deref(), Some("仓库清道夫"));
    assert_eq!(sessions[0].title, "仓库清道夫 · 检查所有项目");
    assert_eq!(sessions[1].title, "仓库清道夫 · Home");
}

#[test]
fn builds_focus_plan_for_bot_terminal_folder_and_git_worktree() {
    use super::types::OrcaFocusRequest;

    // 1. Bot chat uses bare UUID + --bot + --focus (strips orca_session_id: prefix)
    let bot_plan = build_focus_orca_plan(&OrcaFocusRequest {
        orca_session_id: Some("orca_session_id:82cb99fd-f988-4a04-b199-f7b8cb68b03f".into()),
        kind: Some("chat".into()),
        worktree_id: Some("folder:8b1ec278-fe94-4239-96b9-28affad4b828".into()),
        workspace_kind: Some("folder-workspace".into()),
        bot_name: Some("仓库清道夫".into()),
        ..Default::default()
    });
    assert_eq!(
        bot_plan,
        OrcaFocusPlan::BotChat {
            args: vec![
                "bot".into(),
                "chats".into(),
                "open".into(),
                "82cb99fd-f988-4a04-b199-f7b8cb68b03f".into(),
                "--bot".into(),
                "仓库清道夫".into(),
                "--focus".into(),
                "--json".into(),
            ]
        }
    );

    // 2. Terminal session passes explicit --terminal flag
    let term_plan = build_focus_orca_plan(&OrcaFocusRequest {
        kind: Some("terminal".into()),
        terminal_handle: Some("term_abc123".into()),
        ..Default::default()
    });
    assert_eq!(
        term_plan,
        OrcaFocusPlan::Terminal {
            args: vec![
                "terminal".into(),
                "switch".into(),
                "--terminal".into(),
                "term_abc123".into(),
                "--json".into(),
            ]
        }
    );

    // 3. Non-bot folder-workspace uses restrained FolderWorkspace plan (no popup window)
    assert!(is_folder_workspace_kind(Some("folder-workspace"), None));
    assert!(is_folder_workspace_kind(Some("folder"), None));
    assert!(is_folder_workspace_kind(None, Some("folder:a360aa81")));
    let folder_plan = build_focus_orca_plan(&OrcaFocusRequest {
        orca_session_id: Some("b5c05fe2-9bbe-4934-949b-d2a8038c4b64".into()),
        kind: Some("chat".into()),
        worktree_id: Some("folder:a360aa81-0993-4bbe-b988-910cd947ca90".into()),
        workspace_kind: Some("folder-workspace".into()),
        session_title: Some("Explain game-tuning skill".into()),
        ..Default::default()
    });
    match folder_plan {
        OrcaFocusPlan::FolderWorkspace { detail } => {
            assert!(detail.contains("Explain game-tuning skill"));
        }
        other => panic!("expected FolderWorkspace plan, got {other:?}"),
    }

    // 4. Git worktree preserves existing selector prefix and adds id: when bare
    assert_eq!(
        normalize_worktree_activate_selector(Some("identity:wt2:local:123"), None).as_deref(),
        Some("identity:wt2:local:123")
    );
    assert_eq!(
        normalize_worktree_activate_selector(Some("repo-1::C:/work/a"), None).as_deref(),
        Some("id:repo-1::C:/work/a")
    );
    assert_eq!(
        normalize_worktree_activate_selector(None, Some("C:/work/a")).as_deref(),
        Some("path:C:/work/a")
    );
    let git_plan = build_focus_orca_plan(&OrcaFocusRequest {
        kind: Some("chat".into()),
        worktree_id: Some("repo-1::C:/work/a".into()),
        workspace_kind: Some("git".into()),
        ..Default::default()
    });
    assert_eq!(
        git_plan,
        OrcaFocusPlan::Worktree {
            selector: "id:repo-1::C:/work/a".into(),
            args: vec![
                "worktree".into(),
                "activate".into(),
                "--worktree".into(),
                "id:repo-1::C:/work/a".into(),
                "--json".into(),
            ]
        }
    );
}

#[test]
fn resolves_orca_multi_window_targets_and_folder_workspace_activity() {
    let val = json!({
        "windows": [
            {
                "windowKey": "main",
                "kind": "main",
                "title": "主窗口",
                "live": true,
                "view": {
                    "activeWorkspace": {
                        "hostId": "local",
                        "workspaceKey": "68a449a1::E:/code/AI项目管理器"
                    }
                }
            },
            {
                "windowKey": "win-2",
                "kind": "workspace",
                "title": "Home Window",
                "live": true,
                "view": {
                    "activeWorkspace": {
                        "hostId": "local",
                        "workspaceKey": "folder:a360aa81-0993-4bbe-b988-910cd947ca90"
                    }
                }
            }
        ],
        "ownerByWorkspace": {
            "5fc6970d::E:\\code": "win-2"
        }
    });
    let snap = parse_orca_windows_result(&val);
    assert_eq!(snap.windows.len(), 2);

    // Path slash & case normalization matches active workspace in main window
    assert!(workspace_keys_match(
        "68a449a1::E:/code/AI项目管理器",
        Some("id:68a449a1::e:\\code\\AI项目管理器"),
        None
    ));
    let t1 = resolve_orca_target_window(&snap, Some("68a449a1::E:\\code\\AI项目管理器"), None)
        .expect("target win 1");
    assert_eq!(t1.window_key, "main");
    assert!(t1.is_already_active_workspace);

    // Active folder workspace in secondary window is detected as already active
    let t_folder = resolve_orca_target_window(
        &snap,
        Some("folder:a360aa81-0993-4bbe-b988-910cd947ca90"),
        None,
    )
    .expect("target folder win");
    assert_eq!(t_folder.window_key, "win-2");
    assert_eq!(t_folder.window_title.as_deref(), Some("Home Window"));
    assert!(t_folder.is_already_active_workspace);

    // Owner map routes non-active workspace to its owning secondary window
    let t_owner = resolve_orca_target_window(&snap, None, Some("E:/code")).expect("owner win");
    assert_eq!(t_owner.window_key, "win-2");
    assert!(!t_owner.is_already_active_workspace);

    // Unclaimed folder workspace falls back to main with is_already_active_workspace = false
    let t_other = resolve_orca_target_window(&snap, Some("folder:other-id"), None).expect("main");
    assert_eq!(t_other.window_key, "main");
    assert!(!t_other.is_already_active_workspace);
}

#[test]
fn folds_orca_orchestration_children_and_surfaces_timer_interrupted_and_needs_reply() {
    use super::floating_ball::snapshot_from_overview_at;
    use super::types::OrcaOverview;

    let now_ts: i64 = 1_798_369_600;
    let ps_val = json!({
        "worktrees": [
            {
                "workspaceKind": "folder-workspace",
                "worktreeId": "folder:bot-4",
                "repoId": "folder-workspace:bots",
                "hostId": "local",
                "repo": "Bots",
                "path": "C:\\Users\\baozi\\.orca\\bots\\bot-4",
                "bot": "仓库清道夫",
                "botHome": true,
                "displayName": "仓库清道夫",
                "agents": [
                    {
                        "paneKey": "structured-agent-session-parent-1:pane-a",
                        "orcaSessionId": "parent-1",
                        "agentType": "antigravity",
                        "state": "done",
                        "conversationName": "仓库清道夫",
                        "prompt": "──── From: structworker_abc (worker_done) ────",
                        "botLatestRequest": { "from": "person", "text": "清理多余仓库" },
                        "mainAgent": { "state": "done", "outcome": "success", "stateStartedAt": 1_798_369_500_000_i64 },
                        "updatedAt": 1_798_369_500_000_i64,
                        "activity": { "listed": true, "status": "done", "unread": true, "title": "检查所有项目" }
                    },
                    {
                        "paneKey": "structured-agent-session-child-run:pane-b",
                        "parentPaneKey": "structured-agent-session-parent-1:pane-a",
                        "orcaSessionId": "child-run",
                        "agentType": "antigravity",
                        "state": "working",
                        "conversationName": "仓库清道夫",
                        "taskTitle": "执行批次2基建手术",
                        "displayName": "执行批次2基建手术",
                        "toolName": "Diff",
                        "mainAgent": { "state": "working", "stateStartedAt": 1_798_369_400_000_i64 },
                        "updatedAt": 1_798_369_520_000_i64,
                        "activity": {
                            "listed": true,
                            "status": "working",
                            "unread": true,
                            "title": "只读体检批次2(4仓)",
                            "childOf": "structured-agent-session-parent-1:pane-a"
                        }
                    },
                    {
                        "paneKey": "structured-agent-session-child-done:pane-c",
                        "parentPaneKey": "structured-agent-session-parent-1:pane-a",
                        "orcaSessionId": "child-done",
                        "agentType": "antigravity",
                        "state": "done",
                        "conversationName": "仓库清道夫",
                        "taskTitle": "执行批次1基建手术",
                        "mainAgent": { "state": "done", "outcome": "success", "stateStartedAt": 1_798_369_450_000_i64 },
                        "updatedAt": 1_798_369_510_000_i64,
                        "activity": {
                            "listed": true,
                            "status": "done",
                            "unread": true,
                            "foldedChild": true,
                            "title": "只读体检批次1(4仓)",
                            "childOf": "structured-agent-session-parent-1:pane-a"
                        }
                    },
                    {
                        "paneKey": "structured-agent-session-grill-1:pane-d",
                        "orcaSessionId": "grill-1",
                        "agentType": "antigravity",
                        "state": "done",
                        "conversationName": "仓库清道夫",
                        "prompt": "盘点并确认要清理的目录",
                        "lastAssistantMessage": "第一轮决策：\n❓ **Q1** - 请确认是否保留该目录？",
                        "mainAgent": { "state": "done", "outcome": "success", "stateStartedAt": 1_798_369_480_000_i64 },
                        "updatedAt": 1_798_369_480_000_i64,
                        "activity": { "listed": true, "status": "done", "unread": true, "title": "盘点待确认" }
                    },
                    {
                        "paneKey": "structured-agent-session-int-1:pane-e",
                        "orcaSessionId": "int-1",
                        "agentType": "antigravity",
                        "state": "done",
                        "interrupted": true,
                        "conversationName": "仓库清道夫",
                        "mainAgent": { "state": "done", "outcome": "cancellation", "stateStartedAt": 1_798_369_490_000_i64 },
                        "updatedAt": 1_798_369_490_000_i64,
                        "activity": { "listed": true, "status": "interrupted", "unread": true, "title": "已取消任务" }
                    }
                ]
            }
        ]
    });

    let (_, sessions) = parse_worktree_ps_result(&ps_val, &[], now_ts);
    let ov = OrcaOverview {
        online: true,
        sessions,
        ..Default::default()
    };
    let snap = snapshot_from_overview_at(ov.clone(), "", &Default::default(), now_ts);

    // Child workers fold into parent-1: only 3 top-level rows remain (parent-1, grill-1, int-1).
    assert_eq!(snap.sessions.len(), 3);
    assert_eq!(snap.live_count, 1);
    assert_eq!(snap.working_count, 1);
    assert_eq!(snap.unread_count, 2);

    let parent = snap
        .sessions
        .iter()
        .find(|s| s.orca_session_id == "parent-1")
        .expect("parent present");
    assert_eq!(parent.title, "仓库清道夫 · 检查所有项目");
    assert_eq!(parent.state, "working");
    assert!(!parent.unread);
    assert_eq!(parent.active_subagent_count, 1);
    assert_eq!(parent.active_subagent_title.as_deref(), Some("执行批次2基建手术"));
    assert_eq!(parent.tool_name.as_deref(), Some("Diff"));
    assert!(parent.started_at.is_some());
    assert_eq!(parent.preview, "清理多余仓库");

    let grill = snap
        .sessions
        .iter()
        .find(|s| s.orca_session_id == "grill-1")
        .expect("grill present");
    assert_eq!(grill.title, "仓库清道夫 · 盘点待确认");
    assert!(grill.needs_reply);
    assert!(!grill.is_sticky_issue);
    assert!(grill.unread);

    let interrupted = snap
        .sessions
        .iter()
        .find(|s| s.orca_session_id == "int-1")
        .expect("interrupted present");
    assert_eq!(interrupted.state, "interrupted");
    assert!(interrupted.unread);

    // Marking grill-1 read removes it completely (no sticky pending_decision lingering).
    let read_ts = chrono::DateTime::from_timestamp(now_ts, 0)
        .unwrap()
        .to_rfc3339();
    let marks = [("orca:grill-1".to_string(), read_ts)].into();
    let snap_after = snapshot_from_overview_at(ov, "", &marks, now_ts);
    assert!(
        snap_after
            .sessions
            .iter()
            .all(|s| s.orca_session_id != "grill-1"),
        "read needs_reply session must clear completely"
    );
}

#[test]
fn filters_bot_home_bootstrap_decouples_worktree_ts_and_drops_offline_ghosts() {
    use super::floating_ball::snapshot_from_overview_at;
    use super::types::OrcaOverview;

    let now_ts: i64 = 1_798_419_000;
    let ten_hours_ago_ms = (now_ts - 10 * 3600) * 1000;
    let two_days_ago_ms = (now_ts - 48 * 3600) * 1000;
    let one_min_ago_ms = (now_ts - 60) * 1000;

    let ps_val = json!({
        "worktrees": [
            {
                "workspaceKind": "folder-workspace",
                "worktreeId": "folder:bot-home-1",
                "repoId": "folder-workspace:bots",
                "hostId": "local",
                "repo": "Bots",
                "path": "C:\\Users\\baozi\\.orca\\bots\\bot-1",
                "bot": "代码磨刀匠",
                "botHome": true,
                "displayName": "代码磨刀匠",
                "unread": true,
                "lastActivityAt": one_min_ago_ms,
                "agents": [
                    {
                        "paneKey": "structured-agent-session-welcome-1:p1",
                        "orcaSessionId": "welcome-1",
                        "agentType": "codex",
                        "state": "done",
                        "prompt": "Getting set up",
                        "conversationName": "代码磨刀匠",
                        "lastAssistantMessage": "你好，先从哪个项目开始打磨？",
                        "mainAgent": { "state": "done", "outcome": "success", "stateStartedAt": ten_hours_ago_ms },
                        "updatedAt": ten_hours_ago_ms,
                        "activity": { "listed": true, "status": "done", "unread": false, "sortAt": ten_hours_ago_ms, "title": "代码磨刀匠" }
                    },
                    {
                        "paneKey": "structured-agent-session-old-err:p2",
                        "orcaSessionId": "old-err",
                        "agentType": "codex",
                        "state": "done",
                        "prompt": "修复旧问题",
                        "conversationName": "代码磨刀匠",
                        "lastAssistantMessage": "执行失败",
                        "mainAgent": { "state": "done", "outcome": "error", "stateStartedAt": two_days_ago_ms },
                        "updatedAt": two_days_ago_ms,
                        "activity": { "listed": true, "status": "done", "unread": true, "sortAt": two_days_ago_ms, "title": "48小时前出错" }
                    }
                ]
            }
        ]
    });

    let (_, sessions) = parse_worktree_ps_result(&ps_val, &[], now_ts);
    let welcome = sessions.iter().find(|s| s.orca_session_id == "welcome-1").unwrap();
    assert!(welcome.is_bot_home);
    assert_eq!(
        welcome.updated_ts,
        ten_hours_ago_ms / 1000,
        "agent updated_ts must not be polluted by newer worktree lastActivityAt"
    );

    let old_err = sessions.iter().find(|s| s.orca_session_id == "old-err").unwrap();
    assert_eq!(old_err.updated_ts, two_days_ago_ms / 1000);

    let ov = OrcaOverview {
        online: true,
        sessions: sessions.clone(),
        linked_worktree_paths: vec!["c:/repo/wt".into()],
        ..Default::default()
    };
    let snap = snapshot_from_overview_at(ov, "", &Default::default(), now_ts);
    assert!(
        snap.sessions.is_empty(),
        "untouched bot home welcome and >24h old failed sessions must not surface: {:?}",
        snap.sessions
    );

    // Offline Orca returns zero floating ball rows while preserving deduplication paths.
    let offline_ov = OrcaOverview {
        online: false,
        from_cache: true,
        sessions,
        linked_worktree_paths: vec!["c:/repo/wt".into()],
        ..Default::default()
    };
    let offline_snap = snapshot_from_overview_at(offline_ov, "", &Default::default(), now_ts);
    assert!(!offline_snap.online);
    assert!(offline_snap.sessions.is_empty());
    assert_eq!(offline_snap.linked_worktree_paths, vec!["c:/repo/wt".to_string()]);
}

#[test]
fn folds_inline_children_subagents_and_activity_working_state() {
    use super::floating_ball::snapshot_from_overview_at;
    use super::types::OrcaOverview;

    let now_ts: i64 = 1_798_420_000;
    let started_ms = (now_ts - 120) * 1000;

    let ps_val = json!({
        "worktrees": [
            {
                "workspaceKind": "git",
                "worktreeId": "repo-1::E:\\code\\app",
                "repoId": "repo-1",
                "hostId": "local",
                "repo": "app",
                "path": "E:\\code\\app",
                "displayName": "master",
                "agents": [
                    {
                        "paneKey": "structured-agent-session-parent-inline:p1",
                        "orcaSessionId": "parent-inline",
                        "agentType": "antigravity",
                        "state": "done",
                        "conversationName": "分析架构",
                        "mainAgent": { "state": "done", "outcome": "success", "stateStartedAt": started_ms },
                        "updatedAt": started_ms,
                        "activity": { "listed": true, "status": "done", "unread": false, "title": "分析架构" },
                        "children": [
                            {
                                "id": "sub-1",
                                "title": "Codebase Researcher",
                                "state": "working",
                                "toolName": "grep",
                                "updatedAt": started_ms
                            }
                        ]
                    },
                    {
                        "paneKey": "structured-agent-session-parent-blocked:p2",
                        "orcaSessionId": "parent-blocked",
                        "agentType": "claude",
                        "state": "done",
                        "conversationName": "审批子任务",
                        "mainAgent": { "state": "done", "stateStartedAt": started_ms },
                        "updatedAt": started_ms,
                        "activity": { "listed": true, "status": "done", "unread": false, "title": "审批子任务" },
                        "children": [
                            {
                                "id": "sub-2",
                                "title": "Deploy Runner",
                                "state": "blocked",
                                "updatedAt": started_ms
                            }
                        ]
                    },
                    {
                        "paneKey": "structured-agent-session-act-live:p3",
                        "orcaSessionId": "act-live",
                        "agentType": "codex",
                        "state": "done",
                        "conversationName": "后台活动中",
                        "mainAgent": { "state": "done", "stateStartedAt": started_ms },
                        "updatedAt": started_ms,
                        "activity": { "listed": true, "status": "working", "unread": false, "title": "后台活动中" },
                        "children": []
                    }
                ]
            }
        ]
    });

    let (_, sessions) = parse_worktree_ps_result(&ps_val, &[], now_ts);
    let ov = OrcaOverview {
        online: true,
        sessions,
        ..Default::default()
    };
    let snap = snapshot_from_overview_at(ov, "", &Default::default(), now_ts);
    assert_eq!(snap.live_count, 3);
    assert_eq!(snap.working_count, 2);
    assert_eq!(snap.blocked_count, 1);

    let p_inline = snap
        .sessions
        .iter()
        .find(|s| s.orca_session_id == "parent-inline")
        .expect("parent with live inline child must stay visible");
    assert_eq!(p_inline.state, "working");
    assert_eq!(p_inline.active_subagent_count, 1);
    assert_eq!(
        p_inline.active_subagent_title.as_deref(),
        Some("Codebase Researcher")
    );
    assert_eq!(p_inline.tool_name.as_deref(), Some("grep"));
    assert!(p_inline.started_at.is_some());

    let p_blocked = snap
        .sessions
        .iter()
        .find(|s| s.orca_session_id == "parent-blocked")
        .expect("parent with blocked inline child must surface as blocked");
    assert_eq!(p_blocked.state, "blocked");

    let p_act = snap
        .sessions
        .iter()
        .find(|s| s.orca_session_id == "act-live")
        .expect("activity.status=working must keep session live");
    assert_eq!(p_act.state, "working");
}

#[test]
fn fast_path_uia_tab_parser_guards_close_buttons_and_generic_titles() {
    assert!(is_generic_tab_title("New Chat"));
    assert!(is_generic_tab_title("新对话"));
    assert!(is_generic_tab_title("a"));
    assert!(!is_generic_tab_title("悬浮窗点击会话错乱排查"));

    assert_eq!(
        extract_orca_chat_tab_title(
            "工作中 悬浮窗点击会话错乱排查 关闭选项卡 悬浮窗点击会话错乱排查",
            false
        )
        .as_deref(),
        Some("悬浮窗点击会话错乱排查")
    );
    assert_eq!(
        extract_orca_chat_tab_title("关闭选项卡 悬浮窗点击会话错乱排查", false),
        None
    );

    let tabs = vec![
        "确认是否可清理分支".to_string(),
        "悬浮窗点击会话错乱排查".to_string(),
    ];
    assert_eq!(
        match_orca_tab_index(&tabs, "悬浮窗点击会话错乱…"),
        TabMatchOutcome::Unique(1)
    );
    let dup = vec!["同名标签".to_string(), "同名标签".to_string()];
    assert_eq!(
        match_orca_tab_index(&dup, "同名标签"),
        TabMatchOutcome::Ambiguous(2)
    );
}

#[test]
fn cross_worktree_listed_workers_stay_independent_while_folded_and_same_worktree_fold() {
    use super::floating_ball::snapshot_from_overview_at;
    use super::types::OrcaOverview;

    let now_ts: i64 = 1_798_533_600;
    let recent_ms = (now_ts - 60) * 1000;

    let ps_val = json!({
        "worktrees": [
            {
                "workspaceKind": "git",
                "worktreeId": "repo-code::E:/code",
                "repoId": "repo-code",
                "hostId": "local",
                "repo": "code",
                "path": "E:/code",
                "isMainWorktree": true,
                "displayName": "code",
                "agents": [
                    {
                        "paneKey": "structured-agent-session-parent-main:p1",
                        "orcaSessionId": "parent-main",
                        "agentType": "antigravity",
                        "state": "done",
                        "conversationName": "大量 Token 利用方向与项目建议",
                        "mainAgent": { "state": "done", "outcome": "success", "stateStartedAt": recent_ms },
                        "updatedAt": recent_ms,
                        "activity": { "listed": true, "status": "done", "unread": true, "title": "大量 Token 利用方向与项目建议" }
                    },
                    {
                        "paneKey": "structured-agent-session-same-wt-child:p2",
                        "parentPaneKey": "structured-agent-session-parent-main:p1",
                        "orcaSessionId": "same-wt-child",
                        "agentType": "codex",
                        "state": "done",
                        "taskTitle": "同工作区内部子任务",
                        "mainAgent": { "state": "done", "outcome": "success", "stateStartedAt": recent_ms },
                        "updatedAt": recent_ms,
                        "activity": { "listed": true, "status": "done", "unread": true, "childOf": "structured-agent-session-parent-main:p1" }
                    }
                ]
            },
            {
                "workspaceKind": "git",
                "worktreeId": "repo-aipm::C:/Users/baozi/orca/workspaces/AI项目管理器/wave3-quality-202612",
                "repoId": "repo-aipm",
                "hostId": "local",
                "repo": "AI项目管理器",
                "path": "C:/Users/baozi/orca/workspaces/AI项目管理器/wave3-quality-202612",
                "isMainWorktree": false,
                "displayName": "wave3-quality-202612",
                "agents": [
                    {
                        "paneKey": "structured-agent-session-c28f785c:p3",
                        "parentPaneKey": "structured-agent-session-parent-main:p1",
                        "orcaSessionId": "c28f785c-2a23-4657-ab08-f8b63fd5897d",
                        "agentType": "codex",
                        "state": "working",
                        "taskTitle": "Wave 1 Read-Only Deep CR: AI项目管理器 (v2.36.1)",
                        "displayName": "Wave 1 Read-Only Deep CR: AI项目管理器 (v2.36.1)",
                        "conversationName": "Wave 1 Read-Only Deep CR: AI项目管理器 (v2.36.1)",
                        "toolName": "shell",
                        "mainAgent": { "state": "working", "stateStartedAt": recent_ms },
                        "updatedAt": recent_ms,
                        "activity": {
                            "listed": true,
                            "status": "working",
                            "unread": false,
                            "title": "Wave 1 Read-Only Deep CR: AI项目管理器 (v2.36.1)",
                            "childOf": "structured-agent-session-parent-main:p1"
                        }
                    },
                    {
                        "paneKey": "structured-agent-session-explicit-folded:p4",
                        "parentPaneKey": "structured-agent-session-parent-main:p1",
                        "orcaSessionId": "explicit-folded",
                        "agentType": "codex",
                        "state": "done",
                        "taskTitle": "显式折叠子任务",
                        "mainAgent": { "state": "done", "outcome": "success", "stateStartedAt": recent_ms },
                        "updatedAt": recent_ms,
                        "activity": {
                            "listed": true,
                            "status": "done",
                            "unread": true,
                            "foldedChild": true,
                            "childOf": "structured-agent-session-parent-main:p1"
                        }
                    }
                ]
            }
        ]
    });

    let (_, sessions) = parse_worktree_ps_result(&ps_val, &[], now_ts);
    let ov = OrcaOverview {
        online: true,
        sessions,
        ..Default::default()
    };
    let grouped = super::floating_ball::project_orca_snapshot(
        ov.clone(),
        "",
        &Default::default(),
        now_ts,
        true,
    );
    assert_eq!(
        (
            grouped.sessions.len(),
            grouped.live_count,
            grouped.unread_count
        ),
        (1, 1, 1)
    );
    let root = &grouped.sessions[0];
    assert_eq!(root.orca_session_id, "parent-main");
    assert_eq!(root.children.len(), 3);
    assert!(root
        .children
        .iter()
        .any(|c| c.orca_session_id == "same-wt-child" && c.unread));
    assert!(root
        .children
        .iter()
        .any(|c| c.state == "working" && c.worktree_id.contains("repo-aipm")));
    let snap = snapshot_from_overview_at(ov, "", &Default::default(), now_ts);

    // `c28f785c` (cross-worktree listed worker) and `parent-main` (done + unread) both surface
    // independently, while `same-wt-child` and `explicit-folded` remain folded.
    assert_eq!(snap.sessions.len(), 2);
    assert_eq!(snap.live_count, 1);
    assert_eq!(snap.working_count, 1);
    assert_eq!(snap.unread_count, 1);

    let worker = snap
        .sessions
        .iter()
        .find(|s| s.orca_session_id == "c28f785c-2a23-4657-ab08-f8b63fd5897d")
        .expect("cross-worktree listed worker must surface independently");
    assert_eq!(worker.state, "working");
    assert_eq!(
        worker.title,
        "Wave 1 Read-Only Deep CR: AI项目管理器 (v2.36.1)"
    );

    let parent = snap
        .sessions
        .iter()
        .find(|s| s.orca_session_id == "parent-main")
        .expect("parent session must surface its own done + unread state");
    assert_eq!(parent.state, "done");
    assert!(parent.unread);
    assert_eq!(parent.active_subagent_count, 0);
}

#[test]
fn recent_failed_and_interrupted_sessions_surface_even_when_orca_unread_is_false() {
    use super::floating_ball::snapshot_from_overview_at;
    use super::types::OrcaOverview;

    let now_ts: i64 = 1_798_533_600;
    let recent_ms = (now_ts - 120) * 1000;

    let ps_val = json!({
        "worktrees": [
            {
                "workspaceKind": "git",
                "worktreeId": "repo-1::E:/code/demo",
                "repoId": "repo-1",
                "hostId": "local",
                "repo": "demo",
                "path": "E:/code/demo",
                "displayName": "master",
                "agents": [
                    {
                        "paneKey": "structured-agent-session-err-1:p1",
                        "orcaSessionId": "err-1",
                        "agentType": "antigravity",
                        "state": "done",
                        "conversationName": "接口报错任务",
                        "mainAgent": { "state": "done", "outcome": "error", "stateStartedAt": recent_ms },
                        "updatedAt": recent_ms,
                        "activity": { "listed": true, "status": "done", "unread": false, "title": "接口报错任务" }
                    },
                    {
                        "paneKey": "structured-agent-session-int-2:p2",
                        "orcaSessionId": "int-2",
                        "agentType": "antigravity",
                        "state": "done",
                        "interrupted": true,
                        "conversationName": "400中断任务",
                        "mainAgent": { "state": "done", "outcome": "cancellation", "stateStartedAt": recent_ms },
                        "updatedAt": recent_ms,
                        "activity": { "listed": true, "status": "interrupted", "unread": false, "title": "400中断任务" }
                    },
                    {
                        "paneKey": "structured-agent-session-ok-read:p3",
                        "orcaSessionId": "ok-read",
                        "agentType": "antigravity",
                        "state": "done",
                        "conversationName": "正常已读完成",
                        "mainAgent": { "state": "done", "outcome": "success", "stateStartedAt": recent_ms },
                        "updatedAt": recent_ms,
                        "activity": { "listed": true, "status": "done", "unread": false, "title": "正常已读完成" }
                    }
                ]
            }
        ]
    });

    let (_, sessions) = parse_worktree_ps_result(&ps_val, &[], now_ts);
    let ov = OrcaOverview {
        online: true,
        sessions,
        ..Default::default()
    };

    let snap = snapshot_from_overview_at(ov.clone(), "", &Default::default(), now_ts);
    assert_eq!(snap.sessions.len(), 2);
    assert_eq!(snap.unread_count, 2);
    assert!(snap
        .sessions
        .iter()
        .any(|s| s.orca_session_id == "err-1" && s.state == "failed" && s.unread));
    assert!(snap
        .sessions
        .iter()
        .any(|s| s.orca_session_id == "int-2" && s.state == "interrupted" && s.unread));
    assert!(
        snap.sessions.iter().all(|s| s.orca_session_id != "ok-read"),
        "normal completed read session must stay quiet"
    );

    // Local watermark cleanly clears both once user marks them read.
    let read_at = chrono::DateTime::from_timestamp(now_ts, 0)
        .unwrap()
        .to_rfc3339();
    let marks = [
        ("orca:err-1".to_string(), read_at.clone()),
        ("orca:int-2".to_string(), read_at),
    ]
    .into();
    let cleared = snapshot_from_overview_at(ov, "", &marks, now_ts);
    assert!(cleared.sessions.is_empty());
}

#[test]
fn single_read_timeout_does_not_engage_global_backoff_until_consecutive() {
    use super::cli::{
        current_backoff_status, record_cli_success, record_read_timeout, reset_backoff,
    };

    reset_backoff();
    assert!(current_backoff_status().is_none());

    // First transient timeout leaves backoff clear so the next poll can retry immediately.
    record_read_timeout("timeout-1");
    assert!(current_backoff_status().is_none());

    // Second consecutive timeout engages backoff.
    record_read_timeout("timeout-2");
    assert!(current_backoff_status().is_some());

    // Any subsequent success resets backoff cleanly.
    record_cli_success();
    assert!(current_backoff_status().is_none());
}

#[test]
fn floating_ball_grouped_orca_keeps_alerts_and_independent_marks() {
    use super::floating_ball::project_orca_snapshot;
    use super::types::{OrcaAgentSession, OrcaOverview, OrcaSubagentNode};
    let worker = OrcaAgentSession {
        orca_session_id: "child".into(),
        parent_pane_key: Some("main-pane".into()),
        folded_child: true,
        state: "done".into(),
        unread: true,
        updated_ts: 150,
        ..Default::default()
    };
    let main = OrcaAgentSession {
        orca_session_id: "main".into(),
        pane_key: Some("main-pane".into()),
        state: "working".into(),
        updated_ts: 190,
        children: ["blocked", "failed", "done"]
            .into_iter()
            .map(|state| OrcaSubagentNode {
                id: state.into(),
                state: state.into(),
                updated_ts: 160,
                ..Default::default()
            })
            .collect(),
        ..Default::default()
    };
    let mut ov = OrcaOverview {
        online: true,
        sessions: vec![worker, main],
        ..Default::default()
    };
    let snapshot =
        |ov: &OrcaOverview, marks: &_| project_orca_snapshot(ov.clone(), "", marks, 200, true);
    let mut marks = std::collections::HashMap::new();
    let snap = snapshot(&ov, &marks);
    assert_eq!(
        (snap.sessions.len(), snap.live_count, snap.blocked_count),
        (1, 1, 1)
    );
    let main = &snap.sessions[0];
    assert_eq!(main.state, "working");
    assert_eq!(main.children.len(), 3);
    assert!(main
        .children
        .iter()
        .any(|s| s.state == "failed" && s.inline_parent_id.as_deref() == Some("main")));
    let seen = "1970-01-01T00:03:20Z".to_string();
    marks.insert("orca:child".into(), seen.clone());
    let read = snapshot(&ov, &marks);
    assert_eq!(read.sessions[0].children.len(), 2);
    assert_eq!(read.unread_count, 1);
    marks.insert("orca:main".into(), seen.clone());
    marks.insert("orca:inline:main:failed".into(), seen);
    let cleared = snapshot(&ov, &marks);
    assert_eq!(cleared.unread_count, 0);
    assert_eq!(cleared.sessions[0].children[0].state, "blocked");
    ov.sessions[1].is_archived = true;
    let orphan = snapshot(&ov, &Default::default());
    assert_eq!(orphan.sessions[0].orca_session_id, "child");
    assert!(orphan.sessions[0].unread);
    assert!(orphan
        .sessions
        .iter()
        .any(|s| s.inline_parent_id.as_deref() == Some("main") && s.state == "blocked"));
    ov.sessions.pop();
    ov.sessions[0].state = "working".into();
    assert_eq!(snapshot(&ov, &marks).working_count, 1);
}
