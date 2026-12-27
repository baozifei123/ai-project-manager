use super::actions::{
    build_mark_read_args, build_repo_visibility_args, parse_agent_read_result,
    parse_cleanup_preview_result, parse_cleanup_rules_result, parse_rate_limits_result,
    parse_search_result, should_hide_in_orca, validate_cleanup_rule_name,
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
    let repos = parse_repos_result(&repos_val);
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
    let repos = parse_repos_result(&repos_val);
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
