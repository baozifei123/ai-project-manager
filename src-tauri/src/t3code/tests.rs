use super::*;
use crate::models::{path_key, AppSettings, ProjectRecord};
use chrono::Utc;
use rusqlite::Connection;
use std::collections::HashMap;
use std::fs;
use std::time::{Duration, Instant};
use tempfile::TempDir;

#[test]
fn t3_search_metadata_recent_window_and_fts_cap() {
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch(r#"
        CREATE TABLE projection_projects(project_id PRIMARY KEY, title, workspace_root);
        INSERT INTO projection_projects VALUES('p','项目','demo');
        CREATE TABLE orchestration_v2_projection_threads(thread_id PRIMARY KEY, project_id, title,
            updated_at, archived_at, deleted_at, payload_json);
        INSERT INTO orchestration_v2_projection_threads VALUES('t','p','标题','now',NULL,NULL,'{}');
    "#).unwrap();
    let run = |q, deep| search_t3_conn(&c, q, None, 8, deep, Default::default()).unwrap();
    // No messages table exists. Metadata mode must still return the thread.
    assert_eq!(run("项", false).hits.len(), 1);
    assert_eq!(run("标题", false).search_mode, "metadata");
    assert!(run("正文", false).hits.is_empty());
    c.execute_batch(&format!(r#"
        CREATE TABLE orchestration_v2_projection_messages(
            message_id TEXT PRIMARY KEY, thread_id TEXT, role TEXT, created_at TEXT, payload_json TEXT);
        INSERT INTO orchestration_v2_projection_messages VALUES
            ('first','t','user',datetime('now'),'{{"text":"越界"}}');
        WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<={MESSAGE_WINDOW})
        INSERT INTO orchestration_v2_projection_messages
            SELECT x,'t','user',datetime('now'),'{{"text":"const 正文"}}' FROM n;
        INSERT INTO orchestration_v2_projection_messages VALUES
            ('old','t','user','2001-01-01','{{"text":"过期"}}');
        CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(text, tokenize='trigram');
        INSERT INTO orchestration_v2_message_search(rowid,text)
            SELECT rowid,payload_json FROM orchestration_v2_projection_messages;
    "#)).unwrap();
    assert!(run("越界", true).hits.is_empty());
    assert!(run("过期", true).hits.is_empty());
    let deep = run("正文", true);
    assert_eq!(deep.hits.len(), 1);
    assert!(deep.truncated);
    let fts = run("const", false);
    assert_eq!(fts.search_mode, "fts");
    assert!(fts.truncated);
    assert_eq!(fts.hits.len(), 1);
}

#[test]
fn test_compute_renamed_title_variants() {
    assert_eq!(
        compute_renamed_title("修复登录页", "rename_prefix", Some("[WIP] "), None),
        Some("[WIP] 修复登录页".to_string())
    );
    // Idempotent prefix
    assert_eq!(
        compute_renamed_title("[WIP] 修复登录页", "rename_prefix", Some("[WIP] "), None),
        None
    );
    assert_eq!(
        compute_renamed_title("修复登录页", "rename_suffix", Some(" (done)"), None),
        Some("修复登录页 (done)".to_string())
    );
    assert_eq!(
        compute_renamed_title("old-api refactor", "rename_replace", Some("old-api"), Some("v2-api")),
        Some("v2-api refactor".to_string())
    );
    // Never allow empty title after replacement
    assert_eq!(
        compute_renamed_title("hello", "rename_replace", Some("hello"), Some("")),
        None
    );
}

#[test]
fn test_readonly_v2_sqlite_overview_and_dry_run_guards() {
    let tmp = TempDir::new().unwrap();
    let userdata = tmp.path().join("userdata");
    fs::create_dir_all(&userdata).unwrap();
    let db_path = userdata.join("statev2.sqlite");

    let conn = Connection::open(&db_path).unwrap();
    conn.execute_batch(
        r#"
        CREATE TABLE projection_projects (
            project_id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            workspace_root TEXT NOT NULL,
            scripts_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT,
            default_model_selection_json TEXT,
            default_thread_env_mode TEXT,
            auto_pull INTEGER NOT NULL DEFAULT 0,
            pinned_at TEXT,
            archived_at TEXT,
            tracked_folders_json TEXT NOT NULL DEFAULT '[]'
        );
        CREATE TABLE orchestration_v2_projection_threads (
            thread_id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            title TEXT NOT NULL,
            default_provider TEXT NOT NULL,
            runtime_mode TEXT NOT NULL,
            interaction_mode TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            archived_at TEXT,
            deleted_at TEXT,
            payload_json TEXT NOT NULL
        );
        CREATE TABLE orchestration_v2_projection_runs (
            run_id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            status TEXT NOT NULL
        );
        CREATE TABLE orchestration_v2_projection_thread_item_counts (
            thread_id TEXT PRIMARY KEY,
            item_count INTEGER NOT NULL
        );
        INSERT INTO projection_projects VALUES (
            'p1', 'Demo Repo', 'E:\code\demo', '[]',
            '2026-12-01T00:00:00Z', '2026-12-07T00:00:00Z', NULL,
            '{"instanceId":"claudeAgent","model":"claude-opus-5-5"}', 'worktree', 0, NULL, NULL, '[]'
        );
        INSERT INTO orchestration_v2_projection_threads VALUES (
            't_running', 'p1', 'Active Task', 'claudeAgent', 'full-access', 'default',
            '2026-12-07T00:00:00Z', '2026-12-07T10:00:00Z', NULL, NULL,
            '{"modelSelection":{"instanceId":"claudeAgent","model":"claude-opus-5-5"}}'
        );
        INSERT INTO orchestration_v2_projection_threads VALUES (
            't_pinned', 'p1', 'Pinned Task', 'codex', 'full-access', 'default',
            '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z', NULL, NULL,
            '{"pinnedAt":"2026-12-02T00:00:00Z"}'
        );
        INSERT INTO orchestration_v2_projection_threads VALUES (
            't_normal', 'p1', 'Normal Old Task', 'antigravity', 'full-access', 'default',
            '2026-11-01T00:00:00Z', '2026-11-10T00:00:00Z', NULL, NULL,
            '{}'
        );
        INSERT INTO orchestration_v2_projection_runs VALUES ('r1', 't_running', 1, 'running');
        INSERT INTO orchestration_v2_projection_runs VALUES ('r2', 't_normal', 1, 'completed');
        INSERT INTO orchestration_v2_projection_thread_item_counts VALUES ('t_normal', 42);
        "#,
    )
    .unwrap();
    drop(conn);

    let home_str = tmp.path().to_string_lossy().to_string();
    let overview = get_t3_overview(Some(&home_str), &[]).unwrap();
    assert_eq!(overview.total_projects, 1);
    assert_eq!(overview.total_threads, 3);
    assert_eq!(overview.running_threads, 1);

    // Dry-run archive with default safety guards must skip running and pinned threads
    let report = run_t3_thread_batch(
        None,
        &T3ThreadBatchRequest {
            home_override: Some(home_str),
            thread_ids: vec![
                "t_running".into(),
                "t_pinned".into(),
                "t_normal".into(),
            ],
            action: "archive".into(),
            skip_running: true,
            skip_pinned: true,
            dry_run: true,
            text_arg: None,
            replace_with: None,
        },
        &[],
    )
    .unwrap();

    assert_eq!(report.succeeded, 1);
    assert_eq!(report.skipped, 2);
    assert_eq!(report.failed, 0);
}

#[test]
fn test_build_handoff_markdown_contains_metadata_and_turns() {
    let item = ExternalSessionItem {
        uid: "claude:abc".into(),
        source: "claude".into(),
        session_id: "abc".into(),
        title: "重构登录流程".into(),
        preview: "已完成鉴权模块".into(),
        cwd: Some(r"E:\code\demo".into()),
        file_path: None,
        turn_count: 2,
        updated_at: Some("2026-12-07T00:00:00Z".into()),
        updated_ts: Some(1_796_601_600),
        already_in_t3: false,
        matched_t3_project_id: None,
        matched_t3_project_title: None,
        native_resume_candidate: true,
    };
    let md = build_handoff_markdown(
        &item,
        &[
            ("user".into(), "请帮我重构登录流程".into()),
            ("assistant".into(), "好的，已经拆分了鉴权中间件".into()),
        ],
    );
    assert!(md.contains("重构登录流程"));
    assert!(md.contains("原会话 ID"));
    assert!(md.contains("拆分了鉴权中间件"));
}

#[test]
fn test_classify_t3_context_status_engine_aware_and_zombie() {
    let settings = AppSettings::default();
    // Antigravity / Claude thresholds: 150K warn, 250K critical, 3 days zombie
    assert_eq!(
        classify_t3_context_status("antigravity", Some(149_999), 0, false, false, &settings),
        "normal"
    );
    assert_eq!(
        classify_t3_context_status("antigravity", Some(150_000), 1, false, false, &settings),
        "active_warn"
    );
    assert_eq!(
        classify_t3_context_status("claudeAgent", Some(260_000), 2, false, false, &settings),
        "active_critical"
    );
    assert_eq!(
        classify_t3_context_status("antigravity", Some(320_000), 3, false, false, &settings),
        "zombie_bloated"
    );
    // Settled / archived threads are never flagged as bloated
    assert_eq!(
        classify_t3_context_status("antigravity", Some(450_000), 0, false, true, &settings),
        "normal"
    );
    assert_eq!(
        classify_t3_context_status("antigravity", Some(450_000), 0, true, false, &settings),
        "normal"
    );
    // Codex thresholds: 120K warn, 180K critical
    assert_eq!(
        classify_t3_context_status("codex", Some(119_000), 0, false, false, &settings),
        "normal"
    );
    assert_eq!(
        classify_t3_context_status("codex", Some(125_000), 0, false, false, &settings),
        "active_warn"
    );
    assert_eq!(
        classify_t3_context_status("codex", Some(185_000), 1, false, false, &settings),
        "active_critical"
    );
}

#[test]
fn test_t3_context_usage_in_snapshot() {
    let conn = Connection::open_in_memory().unwrap();
    let now = Utc::now();
    let recent = (now - chrono::Duration::minutes(2)).to_rfc3339();
    let baseline = (now - chrono::Duration::minutes(10)).to_rfc3339();
    conn.execute_batch(
        r#"
        CREATE TABLE projection_projects (
            project_id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            workspace_root TEXT NOT NULL,
            archived_at TEXT
        );
        CREATE TABLE orchestration_v2_projection_threads (
            thread_id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            title TEXT NOT NULL,
            default_provider TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            archived_at TEXT,
            deleted_at TEXT,
            payload_json TEXT NOT NULL
        );
        CREATE TABLE orchestration_v2_projection_runs (
            run_id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            status TEXT NOT NULL,
            requested_at TEXT,
            completed_at TEXT,
            payload_json TEXT
        );
        CREATE TABLE orchestration_v2_projection_provider_threads (
            provider_thread_id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            status TEXT,
            updated_at TEXT,
            payload_json TEXT NOT NULL
        );
        "#,
    )
    .unwrap();
    conn.execute(
        "INSERT INTO projection_projects VALUES ('p1', 'Demo', 'E:\\code\\demo', NULL)",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO orchestration_v2_projection_threads VALUES (?1, 'p1', 'Bloated', 'antigravity', ?2, NULL, NULL, ?3)",
        rusqlite::params![
            "t_bloated",
            &recent,
            r#"{"activeProviderThreadId":"pt_1","modelSelection":{"instanceId":"antigravity","model":"gemini-4-neon"}}"#
        ],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO orchestration_v2_projection_runs VALUES ('r1', 't_bloated', 5, 'completed', ?1, ?1, ?2)",
        rusqlite::params![&recent, r#"{"userMessageId":"user-msg-1"}"#],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO orchestration_v2_projection_provider_threads VALUES ('pt_1', 't_bloated', 'active', ?1, ?2)",
        rusqlite::params![&recent, r#"{"contextUsage":{"usedTokens":285000,"maxTokens":1048576}}"#],
    )
    .unwrap();

    let snap =
        query_t3_floating_ball_snapshot_from_conn(&conn, true, &baseline, &HashMap::new())
            .unwrap();
    assert_eq!(snap.sessions.len(), 1);
    assert_eq!(snap.sessions[0].thread_id, "t_bloated");
    assert_eq!(snap.sessions[0].context_used_tokens, Some(285_000));
    assert_eq!(snap.sessions[0].context_max_tokens, Some(1_048_576));
    assert_eq!(
        snap.sessions[0].active_provider_thread_id.as_deref(),
        Some("pt_1")
    );
}

#[test]
fn test_read_claude_jsonl_last_context_from_path() {
    let tmp = tempfile::tempdir().unwrap();
    let fp = tmp.path().join("demo-session.jsonl");
    let content = concat!(
        r#"{"type":"assistant","message":{"model":"claude-sonnet-4-5","usage":{"input_tokens":1000,"cache_creation_input_tokens":500,"cache_read_input_tokens":50000}}}"#,
        "\n",
        r#"{"type":"user","message":{"content":"continue"}}"#,
        "\n",
        r#"{"type":"assistant","message":{"model":"claude-opus-4-6","usage":{"input_tokens":2000,"cache_creation_input_tokens":3000,"cache_read_input_tokens":210000}}}"#,
        "\n"
    );
    fs::write(&fp, content).unwrap();
    let res = read_claude_jsonl_last_context_from_path(&fp);
    assert_eq!(res, Some((215_000, 1_000_000)));
}

#[test]
fn test_is_t3_subagent_thread_distinguishes_fork_from_subagent() {
    let fork_payload = serde_json::json!({
        "createdBy": "user",
        "lineage": {
            "parentThreadId": "parent-1",
            "relationshipToParent": "fork",
            "rootThreadId": "parent-1"
        },
        "forkedFrom": { "type": "run", "threadId": "parent-1" }
    });
    assert!(!is_t3_subagent_thread("5cbf5a9c", &fork_payload, None));

    let subagent_payload = serde_json::json!({
        "createdBy": "agent",
        "lineage": {
            "parentThreadId": "parent-1",
            "relationshipToParent": "subagent",
            "rootThreadId": "parent-1"
        }
    });
    assert!(is_t3_subagent_thread("sub-1", &subagent_payload, None));
    assert!(is_t3_subagent_thread(
        "thread:subagent:abc",
        &serde_json::json!({}),
        None
    ));
}

fn seed_t3_subagents(conn: &Connection) -> (String, String) {
    conn.execute_batch(r#"
        CREATE TABLE projection_projects (
            project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, scripts_json TEXT,
            created_at TEXT, updated_at TEXT, deleted_at TEXT, default_model_selection_json TEXT,
            default_thread_env_mode TEXT, auto_pull INTEGER, pinned_at TEXT, archived_at TEXT,
            tracked_folders_json TEXT
        );
        INSERT INTO projection_projects VALUES ('p', 'Demo', 'E:\demo', '[]', '', '', NULL, NULL, NULL, 0, NULL, NULL, '[]');
        CREATE TABLE orchestration_v2_projection_threads (
            thread_id TEXT PRIMARY KEY, project_id TEXT DEFAULT 'p', title TEXT,
            default_provider TEXT DEFAULT 'codex', runtime_mode TEXT DEFAULT 'default',
            interaction_mode TEXT DEFAULT 'default', created_at TEXT DEFAULT '',
            updated_at TEXT DEFAULT '2000-01-01T00:00:00Z', archived_at TEXT, deleted_at TEXT,
            payload_json TEXT DEFAULT '{}'
        );
        INSERT INTO orchestration_v2_projection_threads (thread_id, title)
            VALUES ('parent', 'Parent'), ('child', 'Child title'), ('second', 'Second');
        CREATE TABLE orchestration_v2_projection_runs (
            run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, status TEXT,
            requested_at TEXT, completed_at TEXT
        );
        CREATE TABLE orchestration_v2_projection_subagents (
            thread_id TEXT, child_thread_id TEXT, origin TEXT, status TEXT, started_at TEXT,
            completed_at TEXT, updated_at TEXT, payload_json TEXT
        );
        INSERT INTO orchestration_v2_projection_subagents VALUES
            ('parent', NULL, 'provider_native', 'idle', NULL, NULL, NULL, '{}');
        CREATE TABLE orchestration_v2_projection_runtime_requests (thread_id TEXT, status TEXT, created_at TEXT);
        CREATE TABLE orchestration_v2_projection_provider_threads (thread_id TEXT, status TEXT, updated_at TEXT, payload_json TEXT);
        CREATE TABLE orchestration_v2_projection_turn_items (thread_id TEXT, run_id TEXT, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT);
    "#).unwrap();
    let done = (Utc::now() - chrono::Duration::minutes(5)).to_rfc3339();
    let start = (Utc::now() - chrono::Duration::minutes(6)).to_rfc3339();
    conn.execute("INSERT INTO orchestration_v2_projection_runs VALUES ('p1','parent',1,'completed',?1,?2), ('c1','child',1,'running',?1,NULL)", [&start, &done]).unwrap();
    conn.execute(
        r#"INSERT INTO orchestration_v2_projection_subagents VALUES
        ('parent','child','app_owned','running',?1,NULL,?1,'{"title":"  Review  "}')
    "#,
        [&start],
    )
    .unwrap();
    (start, done)
}

#[test]
fn test_floating_ball_aggregates_live_subagents_and_suppresses_false_completion() {
    let conn = Connection::open_in_memory().unwrap();
    let (start, done) = seed_t3_subagents(&conn);
    conn.execute_batch(r#"
        INSERT INTO orchestration_v2_projection_provider_threads VALUES
            ('child','idle','2000-01-01T00:00:00Z','{"nativeThreadRef":{"nativeId":"Native-ID"}}');
        INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('child','pending','2000-01-01T00:00:00Z');
    "#).unwrap();
    let snapshot = |online| {
        query_t3_floating_ball_snapshot_from_conn(&conn, online, "", &HashMap::new()).unwrap()
    };
    let snap = snapshot(true);
    assert_eq!(
        (snap.live_count, snap.working_count, snap.unread_count),
        (1, 1, 0)
    );
    assert_eq!(snap.sessions.len(), 1);
    let parent = &snap.sessions[0];
    assert_eq!(parent.thread_id, "parent");
    assert_eq!(parent.state, "working");
    assert!(parent.is_live && !parent.is_unread && !parent.needs_reply);
    assert_eq!(parent.active_subagent_count, 1);
    assert_eq!(parent.active_subagent_title.as_deref(), Some("Review"));
    assert_eq!(parent.started_at.as_ref(), Some(&start));
    assert_eq!(parent.hosted_native_ids, ["Native-ID"]);
    assert_eq!(snap.hosted_native_ids, ["native-id"]);
    let offline_snap = snapshot(false);
    assert_eq!(offline_snap.live_count, 0);
    assert!(offline_snap.sessions.is_empty());

    conn.execute(
        "UPDATE orchestration_v2_projection_runtime_requests SET created_at=?1",
        [&start],
    )
    .unwrap();
    assert_eq!(snapshot(true).sessions[0].state, "blocked");
    conn.execute(
        "UPDATE orchestration_v2_projection_threads SET updated_at=?1 WHERE thread_id='parent'",
        [&done],
    )
    .unwrap();
    // A terminal projection wins over a stale child run. Native idle rows stay silent.
    conn.execute("UPDATE orchestration_v2_projection_subagents SET status='completed' WHERE child_thread_id='child'", []).unwrap();
    let finished = snapshot(true);
    assert_eq!(finished.live_count, 0);
    assert_eq!(finished.sessions[0].state, "completed");
    assert!(finished.sessions[0].is_unread);
}

#[test]
fn test_floating_ball_bubbles_failed_and_rate_limited_app_owned_subagent_to_parent() {
    let conn = Connection::open_in_memory().unwrap();
    let (_, done) = seed_t3_subagents(&conn);
    let failed = (Utc::now() - chrono::Duration::minutes(2)).to_rfc3339();
    conn.execute("UPDATE orchestration_v2_projection_subagents SET status='failed', completed_at=?1 WHERE child_thread_id='child'", [&failed]).unwrap();
    conn.execute("UPDATE orchestration_v2_projection_runs SET status='failed', completed_at=?1 WHERE thread_id='child'", [&failed]).unwrap();
    let snapshot = |wm: &HashMap<_, _>| {
        query_t3_floating_ball_snapshot_from_conn(&conn, true, &done, wm).unwrap()
    };
    let mut wm = HashMap::new();
    assert_eq!(snapshot(&wm).sessions[0].state, "failed");
    // Missing run ID exercises the child thread fallback.
    conn.execute(r#"INSERT INTO orchestration_v2_projection_turn_items VALUES
        ('child',NULL,'error','failed',?1,'{"failure":{"class":"usage_limit","message":"Out of credits","resetAt":"2026-12-17T07:14:28Z"}}')"#, [&failed]).unwrap();
    let snap = snapshot(&wm);
    assert_eq!(snap.sessions.len(), 1);
    let parent = &snap.sessions[0];
    assert_eq!(parent.thread_id, "parent");
    assert_eq!(parent.state, "rate_limited");
    assert!(parent.is_unread && parent.is_sticky_issue);
    assert_eq!(parent.updated_at, failed);
    assert_eq!(parent.failed_subagent_title.as_deref(), Some("Review"));
    assert_eq!(parent.failure_class.as_deref(), Some("usage_limit"));
    assert_eq!(parent.failure_message.as_deref(), Some("Out of credits"));
    assert_eq!(parent.reset_at.as_deref(), Some("2026-12-17T07:14:28Z"));
    wm.insert("t3:parent".into(), failed.clone());
    let read = snapshot(&wm);
    assert!(!read.sessions[0].is_unread && read.sessions[0].is_sticky_issue);
    wm.insert("t3-dismiss:parent".into(), failed);
    assert!(snapshot(&wm).sessions.is_empty());
    wm.clear();
    let newer = Utc::now().to_rfc3339();
    conn.execute("INSERT INTO orchestration_v2_projection_runs VALUES ('p2','parent',2,'completed',?1,?1)", [&newer]).unwrap();
    conn.execute(
        "UPDATE orchestration_v2_projection_threads SET updated_at=?1 WHERE thread_id='parent'",
        [&newer],
    )
    .unwrap();
    let retried = snapshot(&wm);
    assert_eq!(retried.sessions[0].state, "completed");
    assert!(retried.sessions[0].failed_subagent_title.is_none());
}

#[test]
fn test_t3_subagent_interruption_windows_and_live_sibling() {
    let conn = Connection::open_in_memory().unwrap();
    let (_, done) = seed_t3_subagents(&conn);
    let now = Utc::now().to_rfc3339();
    conn.execute("UPDATE orchestration_v2_projection_subagents SET status='interrupted', updated_at=?1, payload_json='{}' WHERE child_thread_id='child'", [&now]).unwrap();
    let snapshot = || {
        query_t3_floating_ball_snapshot_from_conn(&conn, true, &done, &HashMap::new()).unwrap()
    };
    let snap = snapshot();
    assert_eq!(snap.sessions[0].state, "interrupted");
    assert_eq!(
        snap.sessions[0].failed_subagent_title.as_deref(),
        Some("Child title")
    );
    assert!(!snap.sessions[0].is_sticky_issue);
    conn.execute("INSERT INTO orchestration_v2_projection_subagents VALUES ('parent',NULL,'provider_native','waiting',?1,NULL,?1,'{}')", [&now]).unwrap();
    let working = snapshot();
    assert_eq!(working.sessions[0].state, "working");
    assert!(working.sessions[0].failed_subagent_title.is_none());
    conn.execute_batch("UPDATE orchestration_v2_projection_subagents SET status='idle' WHERE origin='provider_native';
        UPDATE orchestration_v2_projection_runs SET requested_at='',completed_at='' WHERE thread_id='parent';").unwrap();
    let older = (Utc::now() - chrono::Duration::hours(25)).to_rfc3339();
    conn.execute(
        "UPDATE orchestration_v2_projection_subagents SET updated_at=?1",
        [&older],
    )
    .unwrap();
    assert!(snapshot().sessions.is_empty());
    conn.execute(
        "UPDATE orchestration_v2_projection_subagents SET status='failed'",
        [],
    )
    .unwrap();
    // Plain failed subagent older than 24h is no longer sticky and expires cleanly.
    assert!(snapshot().sessions.is_empty());
    // Only rate_limited stays sticky past 24h (up to 72h / resetAt + 24h).
    conn.execute(
        r#"INSERT INTO orchestration_v2_projection_turn_items VALUES
            ('child',NULL,'error','failed',?1,'{"failure":{"class":"usage_limit","message":"Out of credits"}}')"#,
        [&older],
    )
    .unwrap();
    let sticky = snapshot();
    assert_eq!(sticky.sessions.len(), 1);
    assert_eq!(sticky.sessions[0].state, "rate_limited");
    assert!(sticky.sessions[0].is_sticky_issue && !sticky.sessions[0].is_unread);
    conn.execute(
        "UPDATE orchestration_v2_projection_subagents SET origin='provider_native'",
        [],
    )
    .unwrap();
    assert!(snapshot().sessions.is_empty());
}

#[test]
fn test_t3_overview_marks_parent_running_with_live_subagent_without_double_counting() {
    let home = TempDir::new().unwrap();
    let userdata = home.path().join("userdata");
    fs::create_dir_all(&userdata).unwrap();
    let conn = Connection::open(userdata.join("statev2.sqlite")).unwrap();
    seed_t3_subagents(&conn);
    conn.execute_batch("INSERT INTO orchestration_v2_projection_runs VALUES ('c2','second',1,'queued',NULL,NULL);
        INSERT INTO orchestration_v2_projection_subagents VALUES ('parent','second','app_owned','pending',NULL,NULL,NULL,'{}');").unwrap();
    conn.execute_batch("ALTER TABLE orchestration_v2_projection_threads ADD COLUMN provider_instance_id TEXT;
        CREATE TABLE orchestration_v2_projection_thread_item_counts (thread_id TEXT, item_count INTEGER);").unwrap();
    let strip = query_project_threads(&conn, "p").unwrap();
    assert_eq!(strip.len(), 1);
    assert_eq!(strip[0].thread_id, "parent");
    assert_eq!(strip[0].status, "running");
    drop(conn);
    let overview = get_t3_overview(home.path().to_str(), &[]).unwrap();
    let parent = overview
        .threads
        .iter()
        .find(|t| t.thread_id == "parent")
        .unwrap();
    assert!(parent.is_running && !parent.is_subagent);
    assert_eq!(parent.active_subagent_count, 2);
    assert_eq!(
        overview
            .threads
            .iter()
            .filter(|t| t.is_subagent && t.is_running)
            .count(),
        2
    );
    assert_eq!(overview.running_threads, 1);
    assert_eq!(overview.projects[0].running_thread_count, 1);

    let report = run_t3_thread_batch(
        None,
        &T3ThreadBatchRequest {
            home_override: Some(home.path().to_string_lossy().into_owned()),
            thread_ids: vec!["parent".into()],
            action: "archive".into(),
            skip_running: true,
            skip_pinned: true,
            dry_run: true,
            text_arg: None,
            replace_with: None,
        },
        &[],
    ).unwrap();
    assert_eq!((report.skipped, report.succeeded, report.failed), (1, 0, 0));
}

#[test]
fn test_sticky_rate_limited_session_persists_after_read_until_dismissed() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE projection_projects (project_id TEXT, title TEXT, workspace_root TEXT, archived_at TEXT);
         CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, title TEXT, default_provider TEXT, updated_at TEXT, deleted_at TEXT, archived_at TEXT, payload_json TEXT);
         CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, ordinal INTEGER, status TEXT, requested_at TEXT, completed_at TEXT, payload_json TEXT);
         CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT, thread_id TEXT, run_id TEXT, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT);",
    )
    .unwrap();
    let recent = (Utc::now() - chrono::Duration::minutes(5)).to_rfc3339();
    let after_read = Utc::now().to_rfc3339();
    conn.execute(
        "INSERT INTO projection_projects VALUES ('p1', 'Game', 'E:\\code\\game', NULL)",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO orchestration_v2_projection_threads VALUES ('t_lim', 'p1', 'Rate Limited Thread', 'codex', ?1, NULL, NULL, '{}')",
        rusqlite::params![&recent],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO orchestration_v2_projection_runs VALUES ('run_21', 't_lim', 21, 'failed', ?1, ?1, '{}')",
        rusqlite::params![&recent],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO orchestration_v2_projection_turn_items VALUES ('item_1', 't_lim', 'run_21', 'error', 'failed', ?1, ?2)",
        rusqlite::params![
            &recent,
            r#"{"title":"Usage limit reached","failure":{"class":"usage_limit","code":"usageLimitExceeded","message":"Out of credits","resetAt":"2026-12-17T07:14:28.000Z"}}"#
        ],
    )
    .unwrap();

    // Even after marking read / advancing baseline_at past run_completed_at, sticky rate_limited persists!
    let mut wms = HashMap::new();
    wms.insert("t3:t_lim".to_string(), after_read.clone());
    let snap = query_t3_floating_ball_snapshot_from_conn(&conn, true, &after_read, &wms).unwrap();
    assert_eq!(snap.sessions.len(), 1);
    assert_eq!(snap.sessions[0].state, "rate_limited");
    assert!(!snap.sessions[0].is_unread);
    assert!(snap.sessions[0].is_sticky_issue);
    assert_eq!(
        snap.sessions[0].reset_at.as_deref(),
        Some("2026-12-17T07:14:28.000Z")
    );

    // Once explicitly dismissed via t3-dismiss:<tid>, it clears cleanly
    wms.insert("t3-dismiss:t_lim".to_string(), after_read.clone());
    let snap2 = query_t3_floating_ball_snapshot_from_conn(&conn, true, &after_read, &wms).unwrap();
    assert!(snap2.sessions.is_empty());
}

#[test]
fn test_question_detector_filters_polite_offers_and_keeps_real_decisions() {
    assert!(!assistant_reply_looks_like_question(
        "已完成全部修复并打包。\n还有什么我可以帮你的吗？"
    ));
    assert!(!assistant_reply_looks_like_question(
        "测试全部通过。需要我顺手提交一个 master commit 吗？"
    ));
    assert!(!assistant_reply_looks_like_question(
        "All checks passed. Let me know if you need anything else!"
    ));
    assert!(assistant_reply_looks_like_question(
        "❓ **Q1** - 是否保留方案 A？\n请确认你的选择。"
    ));
    assert!(assistant_reply_looks_like_question(
        "这两套方案各有取舍，你更倾向方案 A 还是方案 B？"
    ));
}

#[test]
fn test_pull_t3_archive_preserves_maintained_and_paused_stages() {
    let tmp = TempDir::new().unwrap();
    let userdata = tmp.path().join("userdata");
    fs::create_dir_all(&userdata).unwrap();
    let t3_db_path = userdata.join("statev2.sqlite");

    let conn = Connection::open(&t3_db_path).unwrap();
    conn.execute_batch(
        r#"
        CREATE TABLE projection_projects (
            project_id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            workspace_root TEXT NOT NULL,
            scripts_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT,
            default_model_selection_json TEXT,
            default_thread_env_mode TEXT,
            auto_pull INTEGER NOT NULL DEFAULT 0,
            pinned_at TEXT,
            archived_at TEXT,
            tracked_folders_json TEXT NOT NULL DEFAULT '[]'
        );
        CREATE TABLE orchestration_v2_projection_threads (
            thread_id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            title TEXT NOT NULL,
            default_provider TEXT NOT NULL,
            runtime_mode TEXT NOT NULL,
            interaction_mode TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            archived_at TEXT,
            deleted_at TEXT,
            payload_json TEXT NOT NULL
        );
        CREATE TABLE orchestration_v2_projection_runs (
            run_id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            status TEXT NOT NULL
        );
        CREATE TABLE orchestration_v2_projection_thread_item_counts (
            thread_id TEXT PRIMARY KEY,
            item_count INTEGER NOT NULL
        );
        INSERT INTO projection_projects VALUES
            ('tp_m1', 'MaintArchived', 'E:\code\maint_arch', '[]', '2026-12-01T00:00:00Z', '2026-12-17T12:00:00Z', NULL, NULL, NULL, 0, NULL, '2026-12-17T12:00:00Z', '[]'),
            ('tp_m2', 'MaintPinnedArch', 'E:\code\maint_pin_arch', '[]', '2026-12-01T00:00:00Z', '2026-12-17T12:00:00Z', NULL, NULL, NULL, 0, NULL, '2026-12-17T12:00:00Z', '[]'),
            ('tp_m3', 'MaintUnarch', 'E:\code\maint_unarch', '[]', '2026-12-01T00:00:00Z', '2026-12-17T12:00:00Z', NULL, NULL, NULL, 0, NULL, NULL, '[]'),
            ('tp_m4', 'MaintHiddenUnarch', 'E:\code\maint_hidden_unarch', '[]', '2026-12-01T00:00:00Z', '2026-12-17T12:00:00Z', NULL, NULL, NULL, 0, NULL, NULL, '[]'),
            ('tp_p1', 'PausedArch', 'E:\code\paused_arch', '[]', '2026-12-01T00:00:00Z', '2026-12-17T12:00:00Z', NULL, NULL, NULL, 0, NULL, '2026-12-17T12:00:00Z', '[]'),
            ('tp_a1', 'ActiveArch', 'E:\code\active_arch', '[]', '2026-12-01T00:00:00Z', '2026-12-17T12:00:00Z', NULL, NULL, NULL, 0, NULL, '2026-12-17T12:00:00Z', '[]');
        "#,
    )
    .unwrap();
    drop(conn);

    let db = crate::db::Database::open_in_memory().unwrap();
    let make_proj = |path: &str, stage: crate::models::LifecycleStage, pinned: bool, hidden: bool| {
        let p = db.upsert_discovered_project(path, false).unwrap();
        db.update_project(crate::models::UpdateProjectInput {
            id: p.id.clone(),
            display_name: None,
            stage: Some(stage),
            project_kind: None,
            priority: None,
            tags: None,
            group_name: None,
            is_pinned: Some(pinned),
            is_hidden: Some(hidden),
            current_focus: None,
            skip_github_check: None,
            skip_version_check: None,
            skip_review_check: None,
            custom_commands: None,
            preferred_ai_engine: None,
        })
        .unwrap()
    };

    let p_m1 = make_proj(r"E:\code\maint_arch", crate::models::LifecycleStage::Standby, false, false);
    let p_m2 = make_proj(r"E:\code\maint_pin_arch", crate::models::LifecycleStage::Standby, true, false);
    let p_m3 = make_proj(r"E:\code\maint_unarch", crate::models::LifecycleStage::Standby, false, false);
    let p_m4 = make_proj(r"E:\code\maint_hidden_unarch", crate::models::LifecycleStage::Standby, false, true);
    let p_p1 = make_proj(r"E:\code\paused_arch", crate::models::LifecycleStage::Standby, false, false);
    let p_a1 = make_proj(r"E:\code\active_arch", crate::models::LifecycleStage::Active, false, false);

    let mut baselines = HashMap::new();
    baselines.insert(path_key(&p_m1.path), crate::models::T3SyncBaseline { pinned: false, archived: false });
    baselines.insert(path_key(&p_m2.path), crate::models::T3SyncBaseline { pinned: true, archived: false });
    baselines.insert(path_key(&p_m3.path), crate::models::T3SyncBaseline { pinned: false, archived: true });
    baselines.insert(path_key(&p_m4.path), crate::models::T3SyncBaseline { pinned: false, archived: true });
    baselines.insert(path_key(&p_p1.path), crate::models::T3SyncBaseline { pinned: false, archived: false });
    baselines.insert(path_key(&p_a1.path), crate::models::T3SyncBaseline { pinned: false, archived: false });
    db.save_t3_sync_baselines(&baselines).unwrap();

    let home_str = tmp.path().to_string_lossy().to_string();
    let all_before = db.list_projects().unwrap();
    let rep = pull_t3_state_to_ai_pm(&db, &all_before, Some(&home_str), false).unwrap();
    assert!(rep.errors.is_empty());

    let after: HashMap<String, ProjectRecord> = db
        .list_projects()
        .unwrap()
        .into_iter()
        .map(|p| (p.id.clone(), p))
        .collect();

    // 1. Standby archived in T3: stage stays `standby`, no unnecessary DB update
    assert_eq!(after[&p_m1.id].stage.as_str(), "standby");
    assert!(!rep.ai_pm_updated_ids.contains(&p_m1.id));

    // 2. Standby + pinned archived in T3: stage stays `standby`, only unpinned
    assert_eq!(after[&p_m2.id].stage.as_str(), "standby");
    assert!(!after[&p_m2.id].is_pinned);
    assert!(rep.ai_pm_updated_ids.contains(&p_m2.id));

    // 3. Standby unarchived in T3: stage stays `standby` (not promoted to `active`)
    assert_eq!(after[&p_m3.id].stage.as_str(), "standby");
    assert!(!rep.ai_pm_updated_ids.contains(&p_m3.id));

    // 4. Hidden standby unarchived in T3: unhidden, stage stays `standby`
    assert_eq!(after[&p_m4.id].stage.as_str(), "standby");
    assert!(!after[&p_m4.id].is_hidden);
    assert!(rep.ai_pm_updated_ids.contains(&p_m4.id));

    // 5. Another standby archived in T3: stage stays `standby`
    assert_eq!(after[&p_p1.id].stage.as_str(), "standby");

    // 6. Active archived in T3: still transitions to `archived`
    assert_eq!(after[&p_a1.id].stage.as_str(), "archived");
    assert!(rep.ai_pm_updated_ids.contains(&p_a1.id));

    // Baselines converged: second pull is a clean no-op
    let saved_baselines = db.get_t3_sync_baselines().unwrap();
    assert_eq!(
        saved_baselines.get(&path_key(&p_m1.path)),
        Some(&crate::models::T3SyncBaseline { pinned: false, archived: true })
    );
    assert_eq!(
        saved_baselines.get(&path_key(&p_m3.path)),
        Some(&crate::models::T3SyncBaseline { pinned: false, archived: false })
    );
    let all_after = db.list_projects().unwrap();
    let rep2 = pull_t3_state_to_ai_pm(&db, &all_after, Some(&home_str), false).unwrap();
    assert_eq!(rep2.ai_pm_updated, 0);
}

#[test]
fn test_sync_projects_to_sessions_dry_run_treats_maintained_archive_independently() {
    let tmp = TempDir::new().unwrap();
    let userdata = tmp.path().join("userdata");
    fs::create_dir_all(&userdata).unwrap();
    let t3_db_path = userdata.join("statev2.sqlite");

    let conn = Connection::open(&t3_db_path).unwrap();
    conn.execute_batch(
        r#"
        CREATE TABLE projection_projects (
            project_id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            workspace_root TEXT NOT NULL,
            scripts_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT,
            default_model_selection_json TEXT,
            default_thread_env_mode TEXT,
            auto_pull INTEGER NOT NULL DEFAULT 0,
            pinned_at TEXT,
            archived_at TEXT,
            tracked_folders_json TEXT NOT NULL DEFAULT '[]'
        );
        CREATE TABLE orchestration_v2_projection_threads (
            thread_id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            title TEXT NOT NULL,
            default_provider TEXT NOT NULL,
            runtime_mode TEXT NOT NULL,
            interaction_mode TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            archived_at TEXT,
            deleted_at TEXT,
            payload_json TEXT NOT NULL
        );
        CREATE TABLE orchestration_v2_projection_runs (
            run_id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            status TEXT NOT NULL
        );
        CREATE TABLE orchestration_v2_projection_thread_item_counts (
            thread_id TEXT PRIMARY KEY,
            item_count INTEGER NOT NULL
        );
        INSERT INTO projection_projects VALUES
            ('tp_m_arch', 'MaintArchivedInT3', 'E:\code\m_arch', '[]', '2026-12-01T00:00:00Z', '2026-12-17T12:00:00Z', NULL, NULL, NULL, 0, NULL, '2026-12-17T12:00:00Z', '[]'),
            ('tp_m_vis', 'MaintVisibleInT3', 'E:\code\m_vis', '[]', '2026-12-01T00:00:00Z', '2026-12-17T12:00:00Z', NULL, NULL, NULL, 0, NULL, NULL, '[]'),
            ('tp_m_hid', 'MaintHiddenInAiPm', 'E:\code\m_hid', '[]', '2026-12-01T00:00:00Z', '2026-12-17T12:00:00Z', NULL, NULL, NULL, 0, NULL, NULL, '[]');
        INSERT INTO orchestration_v2_projection_threads VALUES
            ('th_old', 'tp_m_arch', 'Old Archived Thread', 'claudeAgent', 'full-access', 'default', '2026-12-01T00:00:00Z', '2026-12-10T00:00:00Z', '2026-12-17T12:00:00Z', NULL, '{}');
        "#,
    )
    .unwrap();
    drop(conn);

    let db = crate::db::Database::open_in_memory().unwrap();
    let make_maint = |path: &str, hidden: bool| {
        let p = db.upsert_discovered_project(path, false).unwrap();
        db.update_project(crate::models::UpdateProjectInput {
            id: p.id.clone(),
            display_name: None,
            stage: Some(crate::models::LifecycleStage::Standby),
            project_kind: None,
            priority: None,
            tags: None,
            group_name: None,
            is_pinned: Some(false),
            is_hidden: Some(hidden),
            current_focus: None,
            skip_github_check: None,
            skip_version_check: None,
            skip_review_check: None,
            custom_commands: None,
            preferred_ai_engine: None,
        })
        .unwrap()
    };

    let _p1 = make_maint(r"E:\code\m_arch", false);
    let _p2 = make_maint(r"E:\code\m_vis", false);
    let _p3 = make_maint(r"E:\code\m_hid", true);

    let home_str = tmp.path().to_string_lossy().to_string();
    let all = db.list_projects().unwrap();
    let rep = sync_projects_to_sessions(&db, None, &all, None, false, Some(&home_str), true).unwrap();

    // Visible maintained projects neither unarchive archived T3 projects/threads nor archive active ones
    assert_eq!(rep.t3_unarchived, 0);
    assert_eq!(rep.t3_threads_unarchived, 0);
    // Only hidden maintained project is scheduled for T3 archive
    assert_eq!(rep.t3_archived, 1);
    assert_eq!(rep.t3_archived_ids, vec!["tp_m_hid".to_string()]);
}

fn make_fb_session(
    thread_id: &str,
    project_title: &str,
    workspace_root: &str,
    title: &str,
    is_unread: bool,
    updated_at: &str,
) -> T3FloatingBallSession {
    T3FloatingBallSession {
        children: vec![],
        inline_parent_id: None,
        thread_id: thread_id.to_string(),
        project_id: "proj_1".to_string(),
        project_title: project_title.to_string(),
        workspace_root: workspace_root.to_string(),
        title: title.to_string(),
        provider: "claudeAgent".to_string(),
        state: "completed".to_string(),
        is_live: false,
        active_subagent_count: 0,
        active_subagent_title: None,
        failed_subagent_title: None,
        waiting_task_count: 0,
        waiting_task_title: None,
        is_unread,
        marked_unread_at: None,
        is_sticky_issue: false,
        needs_reply: false,
        updated_at: updated_at.to_string(),
        started_at: None,
        latest_run_id: Some("run_1".to_string()),
        failure_class: None,
        failure_message: None,
        reset_at: None,
        hosted_native_ids: Vec::new(),
        active_provider_thread_id: None,
        context_used_tokens: None,
        context_max_tokens: None,
    }
}

#[test]
fn strip_t3_window_title_handles_status_prefixes_badges_and_suffixes() {
    assert_eq!(
        strip_t3_window_title_decorations("工作中: 用 Neon 指挥 Helium 执行任务 - MAGE"),
        "用 Neon 指挥 Helium 执行任务 - MAGE"
    );
    assert_eq!(
        strip_t3_window_title_decorations("已完成：修复悬浮窗自动已读 - AI项目管理器 - T3 Code (Beta)"),
        "修复悬浮窗自动已读 - AI项目管理器"
    );
    assert_eq!(
        strip_t3_window_title_decorations("(2) ● Working: Fix auth - my-app - T3 Code"),
        "Fix auth - my-app"
    );
    assert_eq!(
        strip_t3_window_title_decorations("普通标题 - MAGE"),
        "普通标题 - MAGE"
    );
}

#[test]
fn resolve_unique_unread_t3_session_is_conservative_and_accurate() {
    let s1 = make_fb_session(
        "th_1",
        "MAGE",
        r"D:\MAGE\MAGE",
        "用 Neon 指挥 Helium 执行任务",
        true,
        "2026-12-19T04:00:00Z",
    );
    let s2 = make_fb_session(
        "th_2",
        "AI项目管理器",
        r"E:\code\AI项目管理器",
        "fix(ui) - header alignment",
        true,
        "2026-12-19T04:01:00Z",
    );
    let s3 = make_fb_session(
        "th_3",
        "MAGE",
        r"D:\MAGE\MAGE",
        "重复标题测试会话",
        true,
        "2026-12-19T04:02:00Z",
    );
    let s4 = make_fb_session(
        "th_4",
        "MAGE",
        r"D:\MAGE\MAGE",
        "重复标题测试会话",
        true,
        "2026-12-19T04:03:00Z",
    );
    let s5 = make_fb_session(
        "th_5",
        "MAGE",
        r"D:\MAGE\MAGE",
        "New thread",
        true,
        "2026-12-19T04:04:00Z",
    );
    let s6 = make_fb_session(
        "th_6",
        "MAGE",
        r"D:\MAGE\MAGE",
        "已读会话不重复命中",
        false,
        "2026-12-19T04:05:00Z",
    );
    let sessions = vec![s1, s2, s3, s4, s5, s6];

    // Exact match with status prefix
    let m1 = resolve_unique_unread_t3_session_for_window_title(
        "已完成: 用 Neon 指挥 Helium 执行任务 - MAGE",
        &sessions,
    );
    assert_eq!(m1.map(|s| s.thread_id.as_str()), Some("th_1"));

    // Truncated title match with ellipsis
    let m1_trunc = resolve_unique_unread_t3_session_for_window_title(
        "用 Neon 指挥 Helium… - MAGE",
        &sessions,
    );
    assert_eq!(m1_trunc.map(|s| s.thread_id.as_str()), Some("th_1"));

    // Thread title itself contains ` - `
    let m2 = resolve_unique_unread_t3_session_for_window_title(
        "fix(ui) - header alignment - AI项目管理器",
        &sessions,
    );
    assert_eq!(m2.map(|s| s.thread_id.as_str()), Some("th_2"));

    // Duplicate titles in same project -> conservative skip
    assert!(
        resolve_unique_unread_t3_session_for_window_title("重复标题测试会话 - MAGE", &sessions)
            .is_none()
    );

    // Generic placeholder title -> conservative skip
    assert!(
        resolve_unique_unread_t3_session_for_window_title("New thread - MAGE", &sessions)
            .is_none()
    );

    // Already-read session -> returns None
    assert!(
        resolve_unique_unread_t3_session_for_window_title(
            "已读会话不重复命中 - MAGE",
            &sessions
        )
        .is_none()
    );
}

#[test]
fn t3_foreground_read_tracker_enforces_dwell_anti_afk_and_fast_completion_flip() {
    let mut tracker = T3ForegroundReadTracker::new();
    let t0 = Instant::now();

    // Brief Alt+Tab glance (<1.5s) then leave -> never triggers
    assert!(tracker.observe(Some("任务A - MAGE"), 100, t0).is_none());
    assert!(tracker
        .observe(Some("任务A - MAGE"), 500, t0 + Duration::from_millis(900))
        .is_none());
    assert!(tracker
        .observe(None, 0, t0 + Duration::from_millis(1200))
        .is_none());

    // Dwell >= 1.5s while active -> triggers once, throttles for 3s, then rechecks
    let t1 = t0 + Duration::from_secs(2);
    assert!(tracker.observe(Some("工作中: 任务B - MAGE"), 100, t1).is_none());
    let hit = tracker.observe(
        Some("工作中: 任务B - MAGE"),
        1600,
        t1 + Duration::from_millis(1600),
    );
    assert_eq!(hit.as_deref(), Some("工作中: 任务B - MAGE"));
    // Throttled within 3s when raw title unchanged
    assert!(tracker
        .observe(
            Some("工作中: 任务B - MAGE"),
            2000,
            t1 + Duration::from_millis(2100)
        )
        .is_none());
    // Status prefix drops (`工作中: ` -> none) while user watches it finish -> immediate check!
    let flip_hit = tracker.observe(
        Some("任务B - MAGE"),
        2500,
        t1 + Duration::from_millis(2600),
    );
    assert_eq!(flip_hit.as_deref(), Some("任务B - MAGE"));

    // AFK guard: user idle >= 15s pauses dwell; returning requires a fresh 1.5s dwell
    let t2 = t1 + Duration::from_secs(10);
    assert!(tracker
        .observe(Some("任务B - MAGE"), 20_000, t2)
        .is_none());
    assert!(tracker
        .observe(Some("任务B - MAGE"), 200, t2 + Duration::from_millis(500))
        .is_none());
    let resumed_hit = tracker.observe(
        Some("任务B - MAGE"),
        1700,
        t2 + Duration::from_millis(2100),
    );
    assert_eq!(resumed_hit.as_deref(), Some("任务B - MAGE"));

    // Per-run mark deduplication allows re-marking when a newer run completes
    assert!(tracker.should_mark("th_b", "2026-12-19T04:00:00Z"));
    tracker.record_marked("th_b", "2026-12-19T04:00:00Z");
    assert!(!tracker.should_mark("th_b", "2026-12-19T04:00:00Z"));
    assert!(tracker.should_mark("th_b", "2026-12-19T04:05:00Z"));
}

#[test]
fn test_manual_marked_unread_event_surfaces_read_and_older_threads_and_clears_properly() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("statev2.sqlite");
    let conn = Connection::open(&db_path).unwrap();
    conn.execute_batch(
        "CREATE TABLE projection_projects (project_id TEXT, title TEXT, workspace_root TEXT, archived_at TEXT);
         CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, title TEXT, default_provider TEXT, updated_at TEXT, deleted_at TEXT, archived_at TEXT, payload_json TEXT);
         CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, ordinal INTEGER, status TEXT, requested_at TEXT, completed_at TEXT, payload_json TEXT);
         CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_type TEXT NOT NULL, occurred_at TEXT NOT NULL, stream_id TEXT NOT NULL);",
    )
    .unwrap();

    let now = Utc::now();
    let iso_ago = |mins: i64| (now - chrono::Duration::minutes(mins)).to_rfc3339();
    let baseline = iso_ago(60);

    conn.execute(
        "INSERT INTO projection_projects VALUES ('p1', 'Proj', 'E:\\code\\proj', NULL)",
        [],
    )
    .unwrap();

    // Thread 1: recently completed & already read locally, then manually marked unread in T3
    conn.execute(
        "INSERT INTO orchestration_v2_projection_threads VALUES ('th_recent_read', 'p1', '已读再标未读', 'antigravity', ?1, NULL, NULL, '{}')",
        [iso_ago(20)],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO orchestration_v2_projection_runs VALUES ('r1', 'th_recent_read', 1, 'completed', ?1, ?2, '{}')",
        [iso_ago(25), iso_ago(20)],
    )
    .unwrap();

    // Thread 2: 5 days old (outside 72h updated_at window), manually marked unread in T3
    let old_5d = (now - chrono::Duration::days(5)).to_rfc3339();
    conn.execute(
        "INSERT INTO orchestration_v2_projection_threads VALUES ('th_old_5d', 'p1', '五天前老会话标未读', 'codex', ?1, NULL, NULL, '{}')",
        [&old_5d],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO orchestration_v2_projection_runs VALUES ('r2', 'th_old_5d', 1, 'completed', ?1, ?1, '{}')",
        [&old_5d],
    )
    .unwrap();

    // Thread 3: marked unread in T3, then visited in T3 -> must NOT remain unread
    conn.execute(
        "INSERT INTO orchestration_v2_projection_threads VALUES ('th_visited', 'p1', '标未读后已点开', 'antigravity', ?1, NULL, NULL, '{}')",
        [iso_ago(30)],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO orchestration_v2_projection_runs VALUES ('r3', 'th_visited', 1, 'completed', ?1, ?2, '{}')",
        [iso_ago(35), iso_ago(30)],
    )
    .unwrap();

    let t_mark_1 = iso_ago(3);
    let t_mark_2 = iso_ago(2);
    conn.execute(
        "INSERT INTO orchestration_events (sequence, event_type, occurred_at, stream_id) VALUES
         (10, 'thread.marked-unread', ?1, 'th_recent_read'),
         (11, 'thread.marked-unread', ?2, 'th_old_5d'),
         (12, 'thread.marked-unread', ?3, 'th_visited'),
         (13, 'thread.visit-recorded', ?4, 'th_visited')",
        rusqlite::params![&t_mark_1, &t_mark_2, iso_ago(5), iso_ago(4)],
    )
    .unwrap();

    let mut wms: HashMap<String, String> = HashMap::new();
    wms.insert("t3:th_recent_read".to_string(), iso_ago(10));
    wms.insert("t3:th_visited".to_string(), iso_ago(10));

    // 1. Cold scan picks up both th_recent_read and th_old_5d, excludes th_visited
    let snap1 =
        query_t3_floating_ball_snapshot_from_conn(&conn, true, &baseline, &wms).unwrap();
    assert_eq!(snap1.unread_count, 2);
    let s1 = snap1
        .sessions
        .iter()
        .find(|s| s.thread_id == "th_recent_read")
        .expect("th_recent_read should appear");
    assert!(s1.is_unread);
    assert_eq!(s1.marked_unread_at.as_deref(), Some(t_mark_1.as_str()));
    assert_eq!(s1.updated_at, t_mark_1);

    let s2 = snap1
        .sessions
        .iter()
        .find(|s| s.thread_id == "th_old_5d")
        .expect("old thread manually marked unread should still appear");
    assert!(s2.is_unread);
    assert_eq!(s2.marked_unread_at.as_deref(), Some(t_mark_2.as_str()));
    assert!(snap1.sessions.iter().all(|s| s.thread_id != "th_visited"));

    // 2. Incremental delta: user opens th_recent_read in T3 -> clears immediately on next query
    conn.execute(
        "INSERT INTO orchestration_events (sequence, event_type, occurred_at, stream_id) VALUES
         (14, 'thread.visit-recorded', ?1, 'th_recent_read')",
        [iso_ago(1)],
    )
    .unwrap();
    let snap2 =
        query_t3_floating_ball_snapshot_from_conn(&conn, true, &baseline, &wms).unwrap();
    assert_eq!(snap2.unread_count, 1);
    assert_eq!(snap2.sessions[0].thread_id, "th_old_5d");

    // 3. Marking read in AI-PM clears th_old_5d; marking unread again in T3 re-surfaces it
    let read_ts = (now - chrono::Duration::seconds(30)).to_rfc3339();
    wms.insert("t3:th_old_5d".to_string(), read_ts);
    let snap3 =
        query_t3_floating_ball_snapshot_from_conn(&conn, true, &baseline, &wms).unwrap();
    assert_eq!(snap3.unread_count, 0);

    let remark_ts = (now - chrono::Duration::seconds(10)).to_rfc3339();
    conn.execute(
        "INSERT INTO orchestration_events (sequence, event_type, occurred_at, stream_id) VALUES
         (15, 'thread.marked-unread', ?1, 'th_old_5d')",
        [&remark_ts],
    )
    .unwrap();
    let snap4 =
        query_t3_floating_ball_snapshot_from_conn(&conn, true, &baseline, &wms).unwrap();
    assert_eq!(snap4.unread_count, 1);
    assert_eq!(
        snap4.sessions[0].marked_unread_at.as_deref(),
        Some(remark_ts.as_str())
    );

    // 4. "Mark all read" (advancing baseline_at past remark_ts) clears it cleanly
    let after_all_read = now.to_rfc3339();
    let snap5 =
        query_t3_floating_ball_snapshot_from_conn(&conn, true, &after_all_read, &wms).unwrap();
    assert_eq!(snap5.unread_count, 0);
}

#[test]
fn test_manual_unread_foreground_grace_window() {
    let now_ms = parse_rfc3339_epoch_ms("2026-12-20T08:30:10.000Z").unwrap();
    assert!(!is_within_manual_unread_grace(None, now_ms));
    // 2s ago -> inside 5s grace window
    assert!(is_within_manual_unread_grace(
        Some("2026-12-20T08:30:08.000Z"),
        now_ms
    ));
    // 6s ago -> outside grace window, foreground watcher may mark read
    assert!(!is_within_manual_unread_grace(
        Some("2026-12-20T08:30:04.000Z"),
        now_ms
    ));
    // Small clock skew (+2s in future) still respected; huge future skew ignored
    assert!(is_within_manual_unread_grace(
        Some("2026-12-20T08:30:12.000Z"),
        now_ms
    ));
    assert!(!is_within_manual_unread_grace(
        Some("2026-12-20T08:35:00.000Z"),
        now_ms
    ));
}

#[test]
fn test_pending_background_tasks_waiting_suppresses_unread_and_protects_overview_archive() {
    let home = TempDir::new().unwrap();
    let userdata = home.path().join("userdata");
    fs::create_dir_all(&userdata).unwrap();
    let conn = Connection::open(userdata.join("statev2.sqlite")).unwrap();
    conn.execute_batch(
        r#"
        CREATE TABLE projection_projects (
            project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT,
            scripts_json TEXT, created_at TEXT, updated_at TEXT,
            default_model_selection_json TEXT, default_thread_env_mode TEXT,
            auto_pull INTEGER, pinned_at TEXT, archived_at TEXT, tracked_folders_json TEXT,
            deleted_at TEXT
        );
        CREATE TABLE orchestration_v2_projection_threads (
            thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, default_provider TEXT,
            provider_instance_id TEXT, runtime_mode TEXT, interaction_mode TEXT,
            created_at TEXT, updated_at TEXT, deleted_at TEXT, archived_at TEXT, payload_json TEXT
        );
        CREATE TABLE orchestration_v2_projection_thread_item_counts (thread_id TEXT, item_count INTEGER);
        CREATE TABLE orchestration_v2_projection_runs (
            run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, status TEXT,
            requested_at TEXT, completed_at TEXT
        );
        CREATE TABLE orchestration_v2_projection_provider_threads (
            provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, status TEXT, updated_at TEXT, payload_json TEXT
        );
        CREATE TABLE orchestration_v2_projection_messages (
            thread_id TEXT, run_id TEXT, role TEXT, search_text TEXT, payload_json TEXT, created_at TEXT
        );
        CREATE TABLE orchestration_events (
            sequence INTEGER PRIMARY KEY, event_type TEXT, occurred_at TEXT, stream_id TEXT
        );
        CREATE TABLE workflow_runs (
            run_id TEXT PRIMARY KEY, subject_kind TEXT, subject_key TEXT, ended_at TEXT
        );
        CREATE TABLE workflow_waits (
            run_id TEXT, name TEXT, signalled_at TEXT, deadline TEXT
        );
    "#,
    )
    .unwrap();

    let now = Utc::now();
    let baseline = (now - chrono::Duration::minutes(30)).to_rfc3339();
    let req_at = (now - chrono::Duration::minutes(6)).to_rfc3339();
    let done_at = (now - chrono::Duration::minutes(4)).to_rfc3339();
    let mark_at = (now - chrono::Duration::minutes(3)).to_rfc3339();

    conn.execute(
        "INSERT INTO projection_projects VALUES ('p1','AI-PM','E:/code/demo','[]',?1,?1,NULL,'local',0,NULL,NULL,'[]',NULL)",
        [&req_at],
    )
    .unwrap();
    // Thread 1: run completed, assistant reply ends with a question, manual unread also exists,
    // BUT active provider thread has awaited=true background command -> must be `waiting` (no red dot!).
    conn.execute(
        "INSERT INTO orchestration_v2_projection_threads VALUES ('th_wait','p1','构建任务','antigravity','antigravity','full-access','default',?1,?2,NULL,NULL,'{\"activeProviderThreadId\":\"pt_wait\"}')",
        [&req_at, &done_at],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO orchestration_v2_projection_runs VALUES ('r_wait','th_wait',1,'completed',?1,?2)",
        [&req_at, &done_at],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO orchestration_v2_projection_messages VALUES ('th_wait','r_wait','assistant','后台构建已启动，完成后要顺便打包吗？','{}',?1)",
        [&done_at],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO orchestration_events VALUES (1,'thread.marked-unread',?1,'th_wait')",
        [&mark_at],
    )
    .unwrap();
    conn.execute(
        r#"INSERT INTO orchestration_v2_projection_provider_threads VALUES (
            'pt_wait','th_wait','idle',?1,
            '{"pendingBackgroundTasks":[{"taskId":"bg1","kind":"command","awaited":true,"description":"pnpm build:installer\nsecond line"}]}'
        )"#,
        [&done_at],
    )
    .unwrap();

    // Thread 2: non-awaited daemon background task (`awaited: false`) -> must NOT suppress unread red dot.
    conn.execute(
        "INSERT INTO orchestration_v2_projection_threads VALUES ('th_daemon','p1','开发服务','antigravity','antigravity','full-access','default',?1,?2,NULL,NULL,'{\"activeProviderThreadId\":\"pt_daemon\"}')",
        [&req_at, &done_at],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO orchestration_v2_projection_runs VALUES ('r_daemon','th_daemon',1,'completed',?1,?2)",
        [&req_at, &done_at],
    )
    .unwrap();
    conn.execute(
        r#"INSERT INTO orchestration_v2_projection_provider_threads VALUES (
            'pt_daemon','th_daemon','idle',?1,
            '{"pendingBackgroundTasks":[{"taskId":"bg2","kind":"command","awaited":false,"description":"pnpm dev"}]}'
        )"#,
        [&done_at],
    )
    .unwrap();

    // Thread 3: active workflow_waits record -> must also be treated as `waiting`.
    conn.execute(
        "INSERT INTO orchestration_v2_projection_threads VALUES ('th_wf','p1','工作流等待','antigravity','antigravity','full-access','default',?1,?2,NULL,NULL,'{}')",
        [&req_at, &done_at],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO orchestration_v2_projection_runs VALUES ('r_wf','th_wf',1,'completed',?1,?2)",
        [&req_at, &done_at],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO workflow_runs VALUES ('wf_1','thread','th_wf',NULL)",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO workflow_waits VALUES ('wf_1','ci-check',NULL,NULL)",
        [],
    )
    .unwrap();

    let snap =
        query_t3_floating_ball_snapshot_from_conn(&conn, true, &baseline, &HashMap::new())
            .unwrap();
    assert_eq!(
        (snap.live_count, snap.working_count, snap.waiting_count, snap.unread_count),
        (2, 0, 2, 1)
    );
    let s_wait = snap
        .sessions
        .iter()
        .find(|s| s.thread_id == "th_wait")
        .unwrap();
    assert_eq!(s_wait.state, "waiting");
    assert!(s_wait.is_live);
    assert!(!s_wait.is_unread);
    assert!(!s_wait.needs_reply);
    assert!(!s_wait.is_sticky_issue);
    assert_eq!(s_wait.waiting_task_count, 1);
    assert_eq!(
        s_wait.waiting_task_title.as_deref(),
        Some("pnpm build:installer")
    );

    let s_daemon = snap
        .sessions
        .iter()
        .find(|s| s.thread_id == "th_daemon")
        .unwrap();
    assert_eq!(s_daemon.state, "completed");
    assert!(!s_daemon.is_live);
    assert!(s_daemon.is_unread);

    let s_wf = snap
        .sessions
        .iter()
        .find(|s| s.thread_id == "th_wf")
        .unwrap();
    assert_eq!(s_wf.state, "waiting");
    assert!(s_wf.is_live && !s_wf.is_unread);
    assert_eq!(s_wf.waiting_task_title.as_deref(), Some("ci-check"));

    // Offline T3 clears all floating ball sessions cleanly without keeping stale ghosts.
    let offline =
        query_t3_floating_ball_snapshot_from_conn(&conn, false, &baseline, &HashMap::new())
            .unwrap();
    assert_eq!((offline.live_count, offline.waiting_count, offline.unread_count), (0, 0, 0));
    assert!(offline.sessions.is_empty());

    // Project strip reflects `waiting` status for awaited threads.
    let strip = query_project_threads(&conn, "p1").unwrap();
    assert_eq!(
        strip
            .iter()
            .find(|t| t.thread_id == "th_wait")
            .unwrap()
            .status,
        "waiting"
    );
    assert_eq!(
        strip
            .iter()
            .find(|t| t.thread_id == "th_daemon")
            .unwrap()
            .status,
        "idle"
    );

    // Once the background task finishes and pendingBackgroundTasks clears, unread red dot appears normally.
    conn.execute(
        "UPDATE orchestration_v2_projection_provider_threads SET payload_json = '{\"pendingBackgroundTasks\":[]}' WHERE provider_thread_id = 'pt_wait'",
        [],
    )
    .unwrap();
    let after_clear =
        query_t3_floating_ball_snapshot_from_conn(&conn, true, &baseline, &HashMap::new())
            .unwrap();
    let s_wait_done = after_clear
        .sessions
        .iter()
        .find(|s| s.thread_id == "th_wait")
        .unwrap();
    assert_eq!(s_wait_done.state, "completed");
    assert!(!s_wait_done.is_live && s_wait_done.is_unread && s_wait_done.needs_reply);

    // Re-arm waiting on th_wait to verify overview + skip_running archive protection.
    conn.execute(
        r#"UPDATE orchestration_v2_projection_provider_threads SET payload_json = '{"pendingBackgroundTasks":[{"taskId":"bg1","kind":"command","awaited":true,"description":"pnpm build:installer"}]}' WHERE provider_thread_id = 'pt_wait'"#,
        [],
    )
    .unwrap();
    drop(conn);

    let overview = get_t3_overview(home.path().to_str(), &[]).unwrap();
    let ov_wait = overview
        .threads
        .iter()
        .find(|t| t.thread_id == "th_wait")
        .unwrap();
    assert!(ov_wait.is_running);
    assert_eq!(ov_wait.waiting_task_count, 1);
    assert_eq!(
        ov_wait.waiting_task_title.as_deref(),
        Some("pnpm build:installer")
    );

    let report = run_t3_thread_batch(
        None,
        &T3ThreadBatchRequest {
            home_override: Some(home.path().to_string_lossy().into_owned()),
            thread_ids: vec!["th_wait".into(), "th_daemon".into()],
            action: "archive".into(),
            skip_running: true,
            skip_pinned: true,
            dry_run: true,
            text_arg: None,
            replace_with: None,
        },
        &[],
    )
    .unwrap();
    assert_eq!((report.skipped, report.succeeded, report.failed), (1, 1, 0));
}

#[test]
fn test_parse_t3_cmd_launcher_extracts_electron_exe_and_entry() {
    let sample = r#"@echo off
set "T3CODE_CLI_PATH=C:\Users\demo\.t3\bin\t3.cmd"
if not defined T3CODE_HOME set "T3CODE_HOME=C:\Users\demo\.t3"
set "ELECTRON_RUN_AS_NODE=1"
"C:\Users\demo\AppData\Local\Programs\t3code\T3 Code (Beta).exe" "C:\Users\demo\AppData\Local\Programs\t3code\resources\server.asar\apps\server\dist\bin.mjs" %*
"#;
    let (exe, entry, home) = parse_t3_cmd_launcher(sample).expect("should parse t3.cmd");
    assert!(exe.to_string_lossy().ends_with("T3 Code (Beta).exe"));
    assert!(entry.to_string_lossy().ends_with("bin.mjs"));
    assert_eq!(home.as_deref(), Some(r"C:\Users\demo\.t3"));
}

#[test]
fn test_parse_t3_thread_list_json() {
    let sample = r#"[{"threadId":"t-1","title":"重构认证","status":"running","providerInstanceId":"antigravity","model":"gemini-4-neon","settled":false,"pinned":true,"itemCount":42,"updatedAt":"2026-12-08T00:00:00Z","link":"https://app.t3.codes/threads/e/t-1"}]"#;
    let items = parse_t3_thread_list_json(sample).unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].thread_id, "t-1");
    assert_eq!(items[0].status, "running");
    assert!(items[0].pinned);
    assert_eq!(items[0].item_count, 42);
}

#[test]
fn test_build_t3_thread_start_args_handles_provider_model_and_worktree() {
    let settings = AppSettings {
        t3_default_provider: "antigravity".to_string(),
        t3_default_model: "gemini-4-neon".to_string(),
        ..Default::default()
    };
    let args = build_t3_thread_start_args(
        r"E:\code\AI项目管理器",
        Some("修复登录"),
        Some("main"),
        &settings,
    );
    assert!(args.contains(&"--title".to_string()));
    assert!(args.contains(&"--provider".to_string()));
    assert!(args.contains(&"--model".to_string()));
    assert!(args.contains(&"--worktree".to_string()));
    assert_eq!(args.last().map(String::as_str), Some("-"));
}

#[test]
fn test_parse_t3_thread_start_json() {
    let sample = r#"{"threadId":"abc-123","title":"测试任务","status":"starting","link":"https://app.t3.codes/threads/e/abc-123"}"#;
    let rep = parse_t3_thread_start_json(sample, None);
    assert_eq!(rep.thread_id, "abc-123");
    assert_eq!(rep.title, "测试任务");
    assert!(rep.link.is_some());
}

#[test]
fn floating_ball_grouped_t3_projection_forks_and_orphans() {
    use super::floating_ball::project_t3_snapshot;
    let conn = Connection::open_in_memory().unwrap();
    let (start, done) = seed_t3_subagents(&conn);
    conn.execute(
        r#"INSERT INTO orchestration_v2_projection_subagents VALUES
        ('parent',NULL,'provider_native','waiting',?1,NULL,?1,'{"title":"Inline"}'),
        ('parent',NULL,'provider_native','completed',?1,?1,?1,'{}'),
        ('child',NULL,'provider_native','blocked',?1,NULL,?1,'{"role":"Approval"}')"#,
        [&start],
    )
    .unwrap();
    conn.execute(
        r#"UPDATE orchestration_v2_projection_threads SET updated_at=?1,
        payload_json='{"lineage":{"relationshipToParent":"fork","parentThreadId":"parent"}}'
        WHERE thread_id='second'"#,
        [&done],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO orchestration_v2_projection_runs VALUES ('f1','second',1,'running',?1,NULL)",
        [&start],
    )
    .unwrap();
    let snapshot = || project_t3_snapshot(&conn, true, &done, &HashMap::new(), true).unwrap();
    let snap = snapshot();
    assert_eq!(
        (snap.sessions.len(), snap.live_count, snap.blocked_count),
        (2, 2, 1)
    );
    assert!(snap.sessions.iter().any(|s| s.thread_id == "second"));
    let parent = snap
        .sessions
        .iter()
        .find(|s| s.thread_id == "parent")
        .unwrap();
    assert_eq!(parent.children.len(), 2);
    let child = parent
        .children
        .iter()
        .find(|c| c.thread_id == "child")
        .unwrap();
    assert!(child.inline_parent_id.is_none());
    assert_eq!(child.title, "Review");
    assert_eq!(child.children[0].state, "blocked");
    assert!(parent
        .children
        .iter()
        .any(|c| c.inline_parent_id.as_deref() == Some("parent") && c.state == "waiting"));
    conn.execute(
        r#"UPDATE orchestration_v2_projection_threads
        SET payload_json='{"settledAt":"2026-01-01T00:00:00Z"}' WHERE thread_id='parent'"#,
        [],
    )
    .unwrap();
    let settled = snapshot();
    assert!(settled.sessions.iter().any(|s| s.thread_id == "child"));
    assert!(settled.sessions.iter().all(|s| s.thread_id != "parent"));
    conn.execute("UPDATE orchestration_v2_projection_threads SET archived_at=?1, payload_json='{}' WHERE thread_id='parent'", [&done]).unwrap();
    assert!(snapshot().sessions.iter().any(|s| s.thread_id == "child"));
}

#[test]
fn floating_ball_grouped_t3_unread_and_quota_lifecycle() {
    use super::floating_ball::project_t3_snapshot;
    let conn = Connection::open_in_memory().unwrap();
    let (_, done) = seed_t3_subagents(&conn);
    let at = Utc::now().to_rfc3339();
    conn.execute("UPDATE orchestration_v2_projection_subagents SET status='completed', completed_at=?1 WHERE child_thread_id='child'", [&at]).unwrap();
    let snapshot = |marks: &_| project_t3_snapshot(&conn, true, &done, marks, true).unwrap();
    let mut marks = HashMap::new();
    let snap = snapshot(&marks);
    assert_eq!(snap.sessions.len(), 1);
    assert_eq!(snap.sessions[0].children[0].state, "completed");
    conn.execute("UPDATE orchestration_v2_projection_subagents SET completed_at=NULL WHERE child_thread_id='child'", []).unwrap();
    assert!(
        snapshot(&marks).sessions.is_empty(),
        "silent terminal wins over stale running child"
    );
    conn.execute("UPDATE orchestration_v2_projection_subagents SET completed_at=?1 WHERE child_thread_id='child'", [&at]).unwrap();
    assert_eq!((snap.unread_count, snap.live_count), (1, 0));
    marks.insert("t3:child".into(), at.clone());
    assert!(snapshot(&marks).sessions.is_empty());
    conn.execute("UPDATE orchestration_v2_projection_subagents SET status='failed' WHERE child_thread_id='child'", []).unwrap();
    conn.execute(r#"INSERT INTO orchestration_v2_projection_turn_items VALUES
        ('child',NULL,'error','failed',?1,'{"failure":{"class":"usage_limit","message":"Quota"}}')"#, [&at]).unwrap();
    let quota = snapshot(&marks);
    let child = &quota.sessions[0].children[0];
    assert_eq!(child.state, "rate_limited");
    assert!(child.is_sticky_issue && !child.is_unread);
    marks.insert("t3-dismiss:child".into(), at);
    assert!(snapshot(&marks).sessions.is_empty());
}
