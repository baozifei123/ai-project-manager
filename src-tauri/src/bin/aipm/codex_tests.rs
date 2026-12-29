#[cfg(test)]
mod codex_adversarial_tests {
    use ai_project_manager_lib::codex;
    use ai_project_manager_lib::db::Database;
    use ai_project_manager_lib::models::AppSettings;
    use rusqlite::Connection;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::{Mutex, OnceLock};

    static ENV_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

    struct Sandbox {
        dir: PathBuf,
        prev_codex_home: Option<String>,
    }

    impl Sandbox {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "aipm-adv-{tag}-{}-{}",
                std::process::id(),
                chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
            ));
            fs::create_dir_all(&dir).unwrap();
            let prev_codex_home = std::env::var("CODEX_HOME").ok();
            unsafe {
                std::env::set_var("CODEX_HOME", &dir);
            }
            Self {
                dir,
                prev_codex_home,
            }
        }
    }

    impl Drop for Sandbox {
        fn drop(&mut self) {
            match &self.prev_codex_home {
                Some(v) => unsafe { std::env::set_var("CODEX_HOME", v) },
                None => unsafe { std::env::remove_var("CODEX_HOME") },
            }
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn adv_1_cli_flag_injection_and_exec_arg_invariants() {
        // 1. Session ID flag injection attacks MUST be rejected
        for bad in [
            "",
            "   ",
            "--help",
            "-V",
            "--dangerously-bypass-approvals-and-sandbox",
            "abc; calc.exe",
            "abc\ndef",
            "../../etc/passwd",
            &"a".repeat(101),
        ] {
            assert!(
                codex::validate_codex_session_id(bad).is_err(),
                "must reject malicious session_id: {bad:?}"
            );
        }
        assert_eq!(
            codex::validate_codex_session_id("01a27350-8077-75c3-a08c-57a23c993fbb").unwrap(),
            "01a27350-8077-75c3-a08c-57a23c993fbb"
        );

        // 2. Malicious model values starting with '-' or containing whitespace MUST be dropped
        let mut s = AppSettings {
            codex_default_model: "--dangerously-bypass-approvals-and-sandbox".to_string(),
            codex_default_sandbox: "workspace-write".to_string(),
            codex_default_approval: "never".to_string(),
            ..AppSettings::default()
        };

        let interactive = codex::build_codex_interactive_args(&s);
        assert!(!interactive.iter().any(|a| a == "--model"));
        assert!(interactive.windows(2).any(|w| w == ["--sandbox", "workspace-write"]));
        assert!(interactive.windows(2).any(|w| w == ["--ask-for-approval", "never"]));

        // 3. `codex exec` MUST NEVER receive `--ask-for-approval` (codex-cli exits with code 2!)
        s.codex_default_model = "gpt-5.4".to_string();
        let non_git = std::env::temp_dir();
        let exec_args = codex::build_codex_exec_args(&s, &non_git.to_string_lossy());
        assert!(
            !exec_args.iter().any(|a| a.contains("approval") || a == "-a"),
            "codex exec must never receive --ask-for-approval: {exec_args:?}"
        );
        assert!(exec_args.windows(2).any(|w| w == ["--model", "gpt-5.4"]));
        assert!(exec_args.windows(2).any(|w| w == ["--sandbox", "workspace-write"]));
        assert!(exec_args.iter().any(|a| a == "--skip-git-repo-check"));
    }

    #[test]
    fn adv_2_real_config_toml_lossless_roundtrip_and_hooks_count() {
        let _lock = ENV_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
        let sb = Sandbox::new("real-cfg");

        // Copy real user ~/.codex/config.toml if present, otherwise use complex synthetic replica
        let real_cfg = dirs::home_dir().map(|h| h.join(".codex").join("config.toml"));
        let sample = if let Some(ref p) = real_cfg {
            if p.is_file() {
                fs::read_to_string(p).unwrap()
            } else {
                String::new()
            }
        } else {
            String::new()
        };
        let initial = if sample.is_empty() {
            r#"# Top comment must survive
model = "gpt-5.4"

[projects.'E:\code\demo']
trust_level = "trusted"

[mcp_servers.demo]
command = "npx"
args = ["-y", "demo-mcp"]

[[hooks.SessionStart]]
command = "echo hi"

[[hooks.PostToolUse]]
command = "echo done"

[hooks.state.'C:\Users\me\.codex\hooks.json:stop:0:0']
approved = true

[plugins."plan@openai-bundled"]
enabled = true
"#
            .to_string()
        } else if sample.contains("[[hooks.") {
            format!("# adversarial-canary-comment-999\n{sample}")
        } else {
            format!(
                "# adversarial-canary-comment-999\n{sample}\n\n[[hooks.SessionStart]]\ncommand = \"echo hi\"\n\n[[hooks.PostToolUse]]\ncommand = \"echo done\"\n"
            )
        };

        let cfg_path = sb.dir.join("config.toml");
        fs::write(&cfg_path, &initial).unwrap();

        // 1. Trust a new project + re-trust existing
        let rep = codex::trust_codex_directories(&[r"E:\code\adv-test-proj".to_string()]).unwrap();
        assert_eq!(rep.added_count, 1);
        assert!(sb.dir.join("config.toml.ai-pm.bak").is_file());

        // 2. Update behavior & verify invalid model/sandbox rejected without modifying file
        assert!(codex::update_codex_behavior(Some("--evil"), None, None).is_err());
        assert!(codex::update_codex_behavior(None, Some("invalid-mode"), None).is_err());
        codex::update_codex_behavior(Some("gpt-5.4-codex"), Some("workspace-write"), Some("on-request"))
            .unwrap();

        // 3. Read back profile & verify hooks from [[hooks.*]] are counted, trust detected, and canary intact
        let proj_dir = sb.dir.join("proj");
        fs::create_dir_all(&proj_dir).unwrap();
        let profile = codex::get_project_codex_profile(r"E:\code\adv-test-proj").unwrap();
        assert!(profile.behavior.is_trusted_workspace);
        assert_eq!(profile.behavior.model, "gpt-5.4-codex");
        assert_eq!(profile.behavior.sandbox_mode, "workspace-write");
        assert_eq!(profile.behavior.approval_policy, "on-request");
        assert!(
            profile.hooks_count >= 2,
            "expected hooks from [[hooks.*]] in config.toml to be counted, got {}",
            profile.hooks_count
        );

        let after = fs::read_to_string(&cfg_path).unwrap();
        assert!(
            after.contains("# Top comment must survive")
                || after.contains("# adversarial-canary-comment-999"),
            "lossless comment preservation failed!"
        );
        if initial.contains("[[hooks.SessionStart]]") {
            assert!(after.contains("[[hooks.SessionStart]]"));
        }
        if initial.contains("[plugins.\"plan@openai-bundled\"]") {
            assert!(after.contains("[plugins.\"plan@openai-bundled\"]"));
        }
    }

    #[test]
    fn project_mcp_merges_without_sse_and_restores_global_inheritance() {
        let _lock = ENV_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
        let sb = Sandbox::new("project-mcp");
        let proj=sb.dir.join("repo");
        let path=proj.to_str().unwrap();
        fs::create_dir_all(proj.join(".git")).unwrap();
        fs::create_dir_all(proj.join(".codex")).unwrap();
        let config=proj.join(".codex/config.toml");
        let global=sb.dir.join("config.toml");
        fs::write(&global,"# global\n[mcp_servers.shared]\ncommand='shared'\n").unwrap();
        fs::write(&config,"# keep\n[mcp_servers.local]\ncommand='original'\n").unwrap();
        fs::write(proj.join(".mcp.json"),r#"{"mcpServers":{"local":{"command":"new"},"legacy":{"type":"SsE","url":"https://example.org"},"extra":{"command":"node"}}}"#).unwrap();
        let selections=["local","legacy","extra"].map(|n|ai_project_manager_lib::models::AgyMcpSyncSelection{name:n.into(),source_scope:"project_mcp_json".into()});
        let report=codex::sync_selected_claude_mcps_to_codex(path,&selections,"project",false).unwrap();
        assert_eq!((report.synced_count,report.skipped_count,report.sse_skipped),(1,2,1));
        let text=fs::read_to_string(&config).unwrap();
        assert!(text.contains("# keep") && text.contains("original") && !text.contains("legacy"));
        assert!(config.with_file_name("config.toml.ai-pm.bak").is_file());
        let trusted=fs::read_to_string(&global).unwrap();
        assert!(trusted.contains("trusted") && trusted.contains("# global"));
        assert!(fs::read_to_string(proj.join(".git/info/exclude")).unwrap().contains(".codex/config.toml"));
        codex::change_codex_mcp(Some(path),"shared",Some(false)).unwrap();
        assert!(fs::read_to_string(&config).unwrap().contains("enabled = false"));
        codex::change_codex_mcp(Some(path),"shared",Some(true)).unwrap();
        assert!(!fs::read_to_string(&config).unwrap().contains("shared"));
        assert_eq!(trusted,fs::read_to_string(&global).unwrap());
    }

    #[test]
    fn adv_3_toml_bom_corrupt_inline_table_and_root_drive_trust() {
        let _lock = ENV_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
        let sb = Sandbox::new("toml-edge");
        let cfg_path = sb.dir.join("config.toml");

        // 1. UTF-8 BOM + inline tables + root drive trust
        let bom_toml = "\u{feff}model = \"o3\"\nprojects = { 'E:\\' = { trust_level = \"trusted\" }, 'D:\\untrusted-app' = { trust_level = \"untrusted\" } }\nmcp_servers = { inline_srv = { command = \"node\", args = [\"s.js\"] } }\n";
        fs::write(&cfg_path, bom_toml).unwrap();

        let p_root_child = codex::get_project_codex_profile(r"E:\code\any-child").unwrap();
        assert!(
            p_root_child.behavior.is_trusted_workspace,
            "root drive E:\\ trust must cover E:\\code\\any-child"
        );

        // Upgrade inline table trust_level from untrusted -> trusted
        let rep = codex::trust_codex_directories(&[r"D:\untrusted-app".to_string()]).unwrap();
        assert_eq!(rep.added_count, 1);
        let p_upgraded = codex::get_project_codex_profile(r"D:\untrusted-app").unwrap();
        assert!(p_upgraded.behavior.is_trusted_workspace);

        // Toggle & remove inline MCP table
        codex::toggle_codex_mcp_server("inline_srv", false).unwrap();
        let p_off = codex::get_project_codex_profile(r"D:\untrusted-app").unwrap();
        assert_eq!(p_off.mcp_servers.len(), 1);
        assert!(!p_off.mcp_servers[0].enabled);
        codex::remove_codex_mcp_server("inline_srv").unwrap();
        let p_rm = codex::get_project_codex_profile(r"D:\untrusted-app").unwrap();
        assert!(p_rm.mcp_servers.is_empty());

        // 2. Corrupt config.toml MUST abort write and NEVER overwrite original
        let corrupt = "model = [broken toml {{{";
        fs::write(&cfg_path, corrupt).unwrap();
        assert!(codex::update_codex_behavior(Some("gpt-5.4"), None, None).is_err());
        assert_eq!(fs::read_to_string(&cfg_path).unwrap(), corrupt);
    }

    #[test]
    fn adv_4_rollout_summary_path_traversal_100mb_line_boilerplate_and_long_tail() {
        let _lock = ENV_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
        let sb = Sandbox::new("rollout-adv");

        // 1. Path traversal attack: file outside CODEX_HOME MUST NOT be read
        let outside = std::env::temp_dir().join(format!("aipm-secret-{}.jsonl", std::process::id()));
        fs::write(
            &outside,
            "{\"type\":\"response_item\",\"payload\":{\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"TOP_SECRET_LEAK\"}]}}\n",
        )
        .unwrap();
        let res = codex::extract_codex_session_summary(
            "nonexistent-sid",
            Some(&outside.to_string_lossy()),
        )
        .unwrap();
        let _ = fs::remove_file(&outside);
        assert!(
            !res.summary.contains("TOP_SECRET_LEAK"),
            "path traversal leaked external file: {}",
            res.summary
        );
        assert!(res.transcript_path.is_none());

        // 2. Giant base64 line (>300KB) + AGENTS.md boilerplate + 2,500 intermediate lines + final conclusion
        let sess_dir = sb.dir.join("sessions").join("2026");
        fs::create_dir_all(&sess_dir).unwrap();
        let rollout = sess_dir.join("rollout-test.jsonl");
        let mut buf = String::new();
        buf.push_str("{\"type\":\"session_meta\",\"payload\":{\"id\":\"sid-big-1\",\"cwd\":\"\\\\\\\\?\\\\E:\\\\code\\\\demo\"}}\n");
        buf.push_str("{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"# AGENTS.md instructions for E:\\\\code\\\\demo\\n<INSTRUCTIONS>ignore me\"}]}}\n");
        buf.push_str("{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"<environment_context>win32</environment_context>\"}]}}\n");
        buf.push_str("{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"请帮我修复支付模块的幂等性漏洞\"}]}}\n");
        // Huge 400KB base64 tool output line
        let big_b64 = "A".repeat(400 * 1024);
        buf.push_str(&format!(
            "{{\"type\":\"response_item\",\"payload\":{{\"type\":\"custom_tool_call_output\",\"output\":\"{big_b64}\"}}}}\n"
        ));
        // 2,500 intermediate filler lines (past old 2,000-line cutoff!)
        for i in 0..2500 {
            buf.push_str(&format!(
                "{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"token_count\",\"step\":{i}}}}}\n"
            ));
        }
        buf.push_str("{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"已完成幂等键唯一索引与重试拦截，28 项集成测试全绿。\"}]}}\n");
        fs::write(&rollout, &buf).unwrap();

        let extracted =
            codex::extract_codex_session_summary("sid-big-1", Some(&rollout.to_string_lossy()))
                .unwrap();
        assert!(
            extracted.summary.contains("请帮我修复支付模块的幂等性漏洞"),
            "failed to skip AGENTS.md/environment_context boilerplate: {}",
            extracted.summary
        );
        assert!(
            !extracted.summary.contains("# AGENTS.md instructions"),
            "boilerplate leaked into summary: {}",
            extracted.summary
        );
        assert!(
            extracted
                .summary
                .contains("已完成幂等键唯一索引与重试拦截，28 项集成测试全绿。"),
            "failed to read past 2000-line mark: {}",
            extracted.summary
        );
    }

    #[test]
    fn adv_5_sqlite_schema_drift_and_real_db_read_only_copy() {
        let _lock = ENV_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
        let sb = Sandbox::new("sqlite-adv");

        // 1. Minimal older schema (missing is_pinned, agent_role, tokens_used, git_branch)
        let db_path = sb.dir.join("state_4.sqlite");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE threads (
                    id TEXT PRIMARY KEY,
                    title TEXT,
                    cwd TEXT,
                    archived INTEGER DEFAULT 0,
                    updated_at INTEGER
                );
                INSERT INTO threads VALUES ('t-old-1', '旧版表结构会话', '\\\\?\\E:\\code\\legacy', 0, 1770000000);
                INSERT INTO threads VALUES ('t-old-2', '已归档会话', '\\\\?\\E:\\code\\legacy', 1, 1770000001);",
            )
            .unwrap();
        }
        let active = codex::list_codex_sessions(false).unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].id, "t-old-1");
        assert_eq!(active[0].cwd.as_deref(), Some(r"E:\code\legacy"));

        let all = codex::list_codex_sessions(true).unwrap();
        assert_eq!(all.len(), 2);

        // 2. Copy real state_5.sqlite if present and verify zero panics & verbatim stripped
        if let Some(real_db) = dirs::home_dir().map(|h| h.join(".codex").join("state_5.sqlite")) {
            if real_db.is_file() {
                let copy_dst = sb.dir.join("state_5.sqlite");
                fs::copy(&real_db, &copy_dst).unwrap();
                let real_rows = codex::list_codex_sessions(true).unwrap();
                for r in &real_rows {
                    if let Some(ref c) = r.cwd {
                        assert!(
                            !c.starts_with(r"\\?\"),
                            "verbatim prefix leaked in cwd: {c}"
                        );
                    }
                    if let Some(ref rp) = r.rollout_path {
                        assert!(
                            !rp.starts_with(r"\\?\"),
                            "verbatim prefix leaked in rollout_path: {rp}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn adv_6_auto_enable_codex_once_never_re_enables_after_user_unchecks() {
        let dir = std::env::temp_dir().join(format!(
            "aipm-db-adv-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("test.db");
        let db = Database::open(&db_path).unwrap();

        // Simulate existing pre-Codex user with only claude + t3 enabled
        let mut s = db.get_settings().unwrap();
        s.enabled_ai_engines = vec!["claude".to_string(), "t3".to_string()];
        db.save_settings(&s).unwrap();

        // First boot with codex detected -> auto-enables codex
        assert!(db.auto_enable_codex_once_if_detected(true).unwrap());
        let s2 = db.get_settings().unwrap();
        assert!(s2.enabled_ai_engines.iter().any(|e| e == "codex"));

        // User manually unchecks codex
        let mut s3 = s2.clone();
        s3.enabled_ai_engines.retain(|e| e != "codex");
        db.save_settings(&s3).unwrap();

        // Subsequent boot with codex detected -> MUST NOT re-enable!
        assert!(!db.auto_enable_codex_once_if_detected(true).unwrap());
        let s4 = db.get_settings().unwrap();
        assert!(
            !s4.enabled_ai_engines.iter().any(|e| e == "codex"),
            "codex was unexpectedly re-enabled after user manually unchecked it!"
        );

        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn adv_7_codex_cli_status_respects_dynamic_codex_home() {
        let _lock = ENV_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
        let sb1 = Sandbox::new("home-a");
        let st1 = codex::get_codex_cli_status();
        assert!(
            Path::new(&st1.codex_home)
                .to_string_lossy()
                .to_lowercase()
                .contains("home-a"),
            "expected home-a in {}",
            st1.codex_home
        );
        drop(sb1);

        let sb2 = Sandbox::new("home-b");
        let st2 = codex::get_codex_cli_status();
        assert!(
            Path::new(&st2.codex_home)
                .to_string_lossy()
                .to_lowercase()
                .contains("home-b"),
            "stale cached codex_home returned: {}",
            st2.codex_home
        );
        drop(sb2);
    }

    #[test]
    fn adv_8_t3_archive_snapshot_and_half_archived_project_sync_invariants() {
        use ai_project_manager_lib::models::{LifecycleStage, ProjectRecord, UpdateProjectInput};
        use ai_project_manager_lib::t3code;

        let dir = std::env::temp_dir().join(format!(
            "aipm-t3-link-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let userdata = dir.join("userdata");
        let proj_dir = dir.join("proj-paused");
        let active_dir = dir.join("proj-active");
        fs::create_dir_all(&userdata).unwrap();
        fs::create_dir_all(&proj_dir).unwrap();
        fs::create_dir_all(&active_dir).unwrap();

        let db = Database::open(&dir.join("aipm.db")).unwrap();

        // 1. Test snapshot merge, peek (non-consuming), and take (consuming)
        db.add_project_t3_archive_snapshot(
            &proj_dir.to_string_lossy(),
            &["th-1".to_string(), "th-2".to_string()],
        )
        .unwrap();
        db.add_project_t3_archive_snapshot(
            &proj_dir.to_string_lossy(),
            &["th-2".to_string(), "th-3".to_string()],
        )
        .unwrap();
        assert_eq!(
            db.peek_project_t3_archive_snapshot(&proj_dir.to_string_lossy())
                .unwrap(),
            vec!["th-1", "th-2", "th-3"]
        );
        // Peek does not consume
        assert_eq!(
            db.take_project_t3_archive_snapshot(&proj_dir.to_string_lossy())
                .unwrap(),
            vec!["th-1", "th-2", "th-3"]
        );
        assert!(db
            .peek_project_t3_archive_snapshot(&proj_dir.to_string_lossy())
            .unwrap()
            .is_empty());

        // 2. Build synthetic T3 statev2.sqlite with:
        //    - paused project whose T3 project shell is ALREADY archived,
        //      but has 1 normal active thread, 1 pinned active thread, 1 running thread, 1 already archived thread
        //    - active project with 1 settled thread and 1 active thread
        let t3_db_path = userdata.join("statev2.sqlite");
        {
            let conn = Connection::open(&t3_db_path).unwrap();
            conn.execute_batch(
                r#"
                CREATE TABLE projection_projects (
                    project_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    workspace_root TEXT NOT NULL,
                    scripts_json TEXT NOT NULL DEFAULT '[]',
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
                    runtime_mode TEXT NOT NULL DEFAULT 'full-access',
                    interaction_mode TEXT NOT NULL DEFAULT 'default',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    archived_at TEXT,
                    deleted_at TEXT,
                    payload_json TEXT NOT NULL DEFAULT '{}'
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
                "#,
            )
            .unwrap();
            conn.execute(
                "INSERT INTO projection_projects (project_id, title, workspace_root, archived_at, created_at, updated_at)
                 VALUES ('p-paused', '采购分析', ?1, '2026-12-09T08:00:00Z', '2026-12-01T00:00:00Z', '2026-12-09T08:00:00Z')",
                [proj_dir.to_string_lossy().to_string()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO projection_projects (project_id, title, workspace_root, archived_at, created_at, updated_at)
                 VALUES ('p-active', '活跃项目', ?1, NULL, '2026-12-01T00:00:00Z', '2026-12-10T00:00:00Z')",
                [active_dir.to_string_lossy().to_string()],
            )
            .unwrap();
            conn.execute_batch(
                r#"
                INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, created_at, updated_at, payload_json)
                VALUES ('th-norm', 'p-paused', '普通残留线程', 'claudeAgent', '2026-12-01T00:00:00Z', '2026-12-08T00:00:00Z', '{}');
                INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, created_at, updated_at, payload_json)
                VALUES ('th-pin', 'p-paused', '置顶残留线程', 'claudeAgent', '2026-12-01T00:00:00Z', '2026-12-08T01:00:00Z', '{"pinnedAt":"2026-12-02T00:00:00Z"}');
                INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, created_at, updated_at, payload_json)
                VALUES ('th-run', 'p-paused', '运行中线程', 'claudeAgent', '2026-12-01T00:00:00Z', '2026-12-08T02:00:00Z', '{}');
                INSERT INTO orchestration_v2_projection_runs VALUES ('r1', 'th-run', 1, 'running');
                INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, archived_at, created_at, updated_at, payload_json)
                VALUES ('th-old', 'p-paused', '老归档线程', 'claudeAgent', '2026-12-05T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12-05T00:00:00Z', '{}');

                INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, created_at, updated_at, payload_json)
                VALUES ('th-act-settled', 'p-active', '已结束线程', 'claudeAgent', '2026-12-01T00:00:00Z', '2026-12-12T00:00:00Z', '{"settledAt":"2026-12-12T00:00:00Z"}');
                INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, created_at, updated_at, payload_json)
                VALUES ('th-act-open', 'p-active', '进行中线程', 'claudeAgent', '2026-12-01T00:00:00Z', '2026-12-11T00:00:00Z', '{}');
                "#,
            )
            .unwrap();
        }

        let rec_paused = db
            .upsert_discovered_project(&proj_dir.to_string_lossy(), true)
            .unwrap();
        let rec_paused: ProjectRecord = db
            .update_project(UpdateProjectInput {
                id: rec_paused.id,
                display_name: None,
                stage: Some(LifecycleStage::Standby),
                project_kind: None,
                priority: None,
                tags: None,
                group_name: None,
                is_pinned: None,
                is_hidden: Some(true),
                current_focus: None,
                skip_github_check: None,
                skip_version_check: None,
                skip_review_check: None,
                custom_commands: None,
                preferred_ai_engine: None,
            })
            .unwrap();
        let rec_active = db
            .upsert_discovered_project(&active_dir.to_string_lossy(), true)
            .unwrap();
        let projects = vec![rec_paused, rec_active];

        // Dry-run sync must catch residual non-running threads (including pinned!) on already-archived shell,
        // while safely skipping the running thread!
        let rep = t3code::sync_projects_to_sessions(
            &db,
            None,
            &projects,
            None,
            false,
            Some(&dir.to_string_lossy()),
            true,
        )
        .unwrap();
        assert_eq!(rep.t3_archived, 0, "project shell already archived");
        assert_eq!(
            rep.t3_threads_archived, 2,
            "must archive both normal and pinned residual threads: {rep:?}"
        );
        assert!(rep.t3_threads_archived_ids.contains(&"th-norm".to_string()));
        assert!(rep.t3_threads_archived_ids.contains(&"th-pin".to_string()));
        assert!(!rep.t3_threads_archived_ids.contains(&"th-run".to_string()));
        assert_eq!(rep.skipped_running, 1);

        // Activity map must exclude settled threads AND non-running threads of archived projects
        let act_map = t3code::list_t3_project_activity_map(
            Some(&dir.to_string_lossy()),
            &projects,
        )
        .unwrap();
        let active_key = ai_project_manager_lib::models::path_key(&active_dir.to_string_lossy());
        let paused_key = ai_project_manager_lib::models::path_key(&proj_dir.to_string_lossy());
        assert_eq!(
            act_map.get(&active_key).unwrap().active_threads,
            1,
            "settled thread must not count as active badge"
        );
        let settled_ts = chrono::DateTime::parse_from_rfc3339("2026-12-12T00:00:00Z")
            .unwrap()
            .timestamp();
        assert_eq!(
            act_map.get(&active_key).unwrap().last_active_ts,
            Some(settled_ts),
            "settled thread timestamp must still be retained in last_active_ts"
        );
        assert_eq!(
            act_map.get(&paused_key).unwrap().active_threads,
            1,
            "archived project should only count its 1 still-running thread, not non-running residuals"
        );

        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn adv_9_bidirectional_t3_3way_sync_no_pingpong() {
        use ai_project_manager_lib::models::{
            LifecycleStage, T3SyncBaseline, UpdateProjectInput,
        };
        use ai_project_manager_lib::t3code;

        let dir = std::env::temp_dir().join(format!(
            "aipm-t3-bidir-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let userdata = dir.join("userdata");
        let p1_dir = dir.join("ai-test-area");
        let p2_dir = dir.join("paused-hidden");
        let p3_dir = dir.join("inflight-unpin");
        fs::create_dir_all(&userdata).unwrap();
        fs::create_dir_all(&p1_dir).unwrap();
        fs::create_dir_all(&p2_dir).unwrap();
        fs::create_dir_all(&p3_dir).unwrap();

        let db = Database::open(&dir.join("aipm.db")).unwrap();
        let t3_db_path = userdata.join("statev2.sqlite");

        // Setup AI-PM projects
        let p1 = db.upsert_discovered_project(&p1_dir.to_string_lossy(), true).unwrap();
        let p1 = db
            .update_project(UpdateProjectInput {
                id: p1.id,
                display_name: None,
                stage: Some(LifecycleStage::Active),
                project_kind: None,
                priority: None,
                tags: None,
                group_name: None,
                is_pinned: Some(true),
                is_hidden: Some(false),
                current_focus: None,
                skip_github_check: None,
                skip_version_check: None,
                skip_review_check: None,
                custom_commands: None,
                preferred_ai_engine: None,
            })
            .unwrap();
        let p2 = db.upsert_discovered_project(&p2_dir.to_string_lossy(), true).unwrap();
        let p2 = db
            .update_project(UpdateProjectInput {
                id: p2.id,
                display_name: None,
                stage: Some(LifecycleStage::Archived),
                project_kind: None,
                priority: None,
                tags: None,
                group_name: None,
                is_pinned: Some(false),
                is_hidden: Some(true),
                current_focus: None,
                skip_github_check: None,
                skip_version_check: None,
                skip_review_check: None,
                custom_commands: None,
                preferred_ai_engine: None,
            })
            .unwrap();
        let p3 = db.upsert_discovered_project(&p3_dir.to_string_lossy(), true).unwrap();
        // User JUST unpinned p3 in AI-PM while baseline still thinks it was pinned
        let p3 = db
            .update_project(UpdateProjectInput {
                id: p3.id,
                display_name: None,
                stage: Some(LifecycleStage::Active),
                project_kind: None,
                priority: None,
                tags: None,
                group_name: None,
                is_pinned: Some(false),
                is_hidden: Some(false),
                current_focus: None,
                skip_github_check: None,
                skip_version_check: None,
                skip_review_check: None,
                custom_commands: None,
                preferred_ai_engine: None,
            })
            .unwrap();

        // Record baselines for p2 (archived=true) and p3 (pinned=true); leave p1 WITHOUT baseline
        let mut init_base = std::collections::HashMap::new();
        init_base.insert(
            ai_project_manager_lib::models::path_key(&p2.path),
            T3SyncBaseline {
                pinned: false,
                archived: true,
            },
        );
        init_base.insert(
            ai_project_manager_lib::models::path_key(&p3.path),
            T3SyncBaseline {
                pinned: true,
                archived: false,
            },
        );
        db.save_t3_sync_baselines(&init_base).unwrap();

        // Setup T3 SQLite:
        // - p1: unpinned in T3 with future timestamp (strictly newer than p1.updated_at, like AI测试区!)
        // - p2: unarchived in T3 (flipped from baseline archived=true -> false!)
        // - p3: still pinned in T3 (baseline pinned=true, AI-PM just changed to false -> MUST NOT revert AI-PM!)
        {
            let conn = Connection::open(&t3_db_path).unwrap();
            conn.execute_batch(
                r#"
                CREATE TABLE projection_projects (
                    project_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    workspace_root TEXT NOT NULL,
                    scripts_json TEXT NOT NULL DEFAULT '[]',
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
                    runtime_mode TEXT NOT NULL DEFAULT 'full-access',
                    interaction_mode TEXT NOT NULL DEFAULT 'default',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    archived_at TEXT,
                    deleted_at TEXT,
                    payload_json TEXT NOT NULL DEFAULT '{}'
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
                "#,
            )
            .unwrap();
            conn.execute(
                "INSERT INTO projection_projects (project_id, title, workspace_root, pinned_at, archived_at, created_at, updated_at)
                 VALUES ('t3-p1', 'AI测试区', ?1, NULL, NULL, '2026-12-01T00:00:00Z', '2099-01-01T00:00:00Z')",
                [p1_dir.to_string_lossy().to_string()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO projection_projects (project_id, title, workspace_root, pinned_at, archived_at, created_at, updated_at)
                 VALUES ('t3-p2', '恢复项目', ?1, NULL, NULL, '2026-12-01T00:00:00Z', '2099-01-01T00:00:00Z')",
                [p2_dir.to_string_lossy().to_string()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO projection_projects (project_id, title, workspace_root, pinned_at, archived_at, created_at, updated_at)
                 VALUES ('t3-p3', '防乒乓项目', ?1, '2026-12-01T00:00:00Z', NULL, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')",
                [p3_dir.to_string_lossy().to_string()],
            )
            .unwrap();
        }

        let projects = db.list_projects().unwrap();

        // 1. Full sync dry-run must report pulling p1 & p2 from T3, and pushing unpin on p3 (NOT re-pinning p1!)
        let dry_rep = t3code::sync_projects_to_sessions(
            &db,
            None,
            &projects,
            None,
            false,
            Some(&dir.to_string_lossy()),
            true,
        )
        .unwrap();
        assert_eq!(dry_rep.ai_pm_updated, 2, "dry run should plan pulling p1 & p2: {dry_rep:?}");
        assert_eq!(dry_rep.t3_pinned, 0, "must NOT plan re-pinning p1 in T3: {dry_rep:?}");
        assert_eq!(dry_rep.t3_unpinned, 1, "should plan unpinning p3 in T3: {dry_rep:?}");

        // 2. Real reverse pull updates p1 (unpinned) & p2 (active + unhidden), leaves p3 unpinned!
        let pull_rep = t3code::pull_t3_state_to_ai_pm(
            &db,
            &projects,
            Some(&dir.to_string_lossy()),
            false,
        )
        .unwrap();
        assert_eq!(pull_rep.ai_pm_updated, 2);

        let after = db.list_projects().unwrap();
        let a1 = after.iter().find(|x| x.id == p1.id).unwrap();
        let a2 = after.iter().find(|x| x.id == p2.id).unwrap();
        let a3 = after.iter().find(|x| x.id == p3.id).unwrap();
        assert!(!a1.is_pinned, "p1 must be unpinned from T3");
        assert_eq!(a2.stage, LifecycleStage::Active, "p2 must be unarchived to Active from T3");
        assert!(!a2.is_hidden, "p2 must be unhidden when unarchived from T3");
        assert!(!a3.is_pinned, "p3 in-flight AI-PM unpin MUST NOT be reverted by T3 pull");

        // 3. Re-running pull immediately MUST be a strict 0-op (no ping-pong!)
        let pull_rep_2 = t3code::pull_t3_state_to_ai_pm(
            &db,
            &after,
            Some(&dir.to_string_lossy()),
            false,
        )
        .unwrap();
        assert_eq!(pull_rep_2.ai_pm_updated, 0);

        // 4. Now T3 archives p1 -> pull transitions AI-PM p1 to Archived
        {
            let conn = Connection::open(&t3_db_path).unwrap();
            conn.execute(
                "UPDATE projection_projects SET archived_at = '2099-02-01T00:00:00Z' WHERE project_id = 't3-p1'",
                [],
            )
            .unwrap();
        }
        let pull_rep_3 = t3code::pull_t3_state_to_ai_pm(
            &db,
            &after,
            Some(&dir.to_string_lossy()),
            false,
        )
        .unwrap();
        assert_eq!(pull_rep_3.ai_pm_updated, 1);
        let after3 = db.list_projects().unwrap();
        let a1_arch = after3.iter().find(|x| x.id == p1.id).unwrap();
        assert_eq!(a1_arch.stage, LifecycleStage::Archived);

        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn adv_10_codex_legacy_mcp_removal_and_trust_overview_invariants() {
        let _lock = ENV_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
        let sb = Sandbox::new("legacy-mcp-trust");
        let cfg_path = sb.dir.join("config.toml");
        let sample = r#"# Top comment must survive
model = "gpt-5.4"

[plugins.custom]
enabled = true

[mcp_servers.existing_tool]
command = "node"
args = ["server.js"]

[mcp_servers.ai-project-manager]
command = "ai-pm-mcp.exe"
args = ["--db", "data.db"]

[projects.'E:\code\trusted-root']
trust_level = "trusted"
"#;
        fs::write(&cfg_path, sample).unwrap();

        // 1. Removing legacy ai-project-manager MCP preserves comments, plugins, other MCP servers, and writes .ai-pm.bak
        codex::remove_codex_mcp_server("ai-project-manager").unwrap();
        assert!(sb.dir.join("config.toml.ai-pm.bak").is_file());

        let raw_after = fs::read_to_string(&cfg_path).unwrap();
        assert!(raw_after.contains("# Top comment must survive"));
        assert!(raw_after.contains("[plugins.custom]"));
        assert!(raw_after.contains("[mcp_servers.existing_tool]"));
        assert!(!raw_after.contains("ai-project-manager"));

        // 2. Removing again returns clean error
        assert!(codex::remove_codex_mcp_server("ai-project-manager").is_err());

        // 3. Trust overview deduplicates paths case-insensitively and honors parent directory inheritance
        let overview = codex::get_codex_trust_overview(&[
            r"E:\code\trusted-root".to_string(),
            r"e:/code/trusted-root/".to_string(), // duplicate
            r"E:\code\trusted-root\child-repo".to_string(), // inherited trust
            r"E:\code\untrusted-repo".to_string(), // untrusted
        ]);
        assert_eq!(overview.managed_total, 3);
        assert_eq!(overview.managed_trusted_count, 2);
        assert_eq!(overview.managed_untrusted_count, 1);
    }

    #[test]
    fn adv_11_t3_3way_sync_neutral_and_standby_preservation() {
        use ai_project_manager_lib::models::{LifecycleStage, UpdateProjectInput};
        use ai_project_manager_lib::t3code;
        use rusqlite::Connection;

        let dir = std::env::temp_dir().join(format!(
            "ai-pm-t3-neutral-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let userdata = dir.join("userdata");
        let p_inbox_dir = dir.join("proj-inbox");
        let p_standby_dir = dir.join("proj-standby");
        fs::create_dir_all(&userdata).unwrap();
        fs::create_dir_all(&p_inbox_dir).unwrap();
        fs::create_dir_all(&p_standby_dir).unwrap();

        let db = Database::open(&dir.join("ai-pm.db")).unwrap();
        let t3_db_path = userdata.join("statev2.sqlite");

        let p_inbox_raw = db
            .upsert_discovered_project(&p_inbox_dir.to_string_lossy(), true)
            .unwrap();
        let p_inbox = db
            .update_project(UpdateProjectInput {
                id: p_inbox_raw.id,
                display_name: None,
                stage: Some(LifecycleStage::Inbox),
                project_kind: None,
                priority: None,
                tags: None,
                group_name: None,
                is_pinned: Some(false),
                is_hidden: Some(false),
                current_focus: None,
                skip_github_check: None,
                skip_version_check: None,
                skip_review_check: None,
                custom_commands: None,
                preferred_ai_engine: None,
            })
            .unwrap();

        let p_standby_raw = db
            .upsert_discovered_project(&p_standby_dir.to_string_lossy(), true)
            .unwrap();
        let p_standby = db
            .update_project(UpdateProjectInput {
                id: p_standby_raw.id,
                display_name: None,
                stage: Some(LifecycleStage::Standby),
                project_kind: None,
                priority: None,
                tags: None,
                group_name: None,
                is_pinned: Some(false),
                is_hidden: Some(false),
                current_focus: None,
                skip_github_check: None,
                skip_version_check: None,
                skip_review_check: None,
                custom_commands: None,
                preferred_ai_engine: None,
            })
            .unwrap();

        {
            let conn = Connection::open(&t3_db_path).unwrap();
            conn.execute_batch(
                r#"
                CREATE TABLE projection_projects (
                    project_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    workspace_root TEXT NOT NULL,
                    scripts_json TEXT NOT NULL DEFAULT '[]',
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
                    runtime_mode TEXT NOT NULL DEFAULT 'full-access',
                    interaction_mode TEXT NOT NULL DEFAULT 'default',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    archived_at TEXT,
                    deleted_at TEXT,
                    payload_json TEXT NOT NULL DEFAULT '{}'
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
                "#,
            )
            .unwrap();
            // proj-inbox is active in T3 (not archived) -> MUST stay Inbox in AI-PM!
            conn.execute(
                "INSERT INTO projection_projects (project_id, title, workspace_root, pinned_at, archived_at, created_at, updated_at)
                 VALUES ('t3-inbox', 'proj-inbox', ?1, NULL, NULL, '2026-12-01T00:00:00Z', '2099-01-01T00:00:00Z')",
                [p_inbox_dir.to_string_lossy().to_string()],
            )
            .unwrap();
            // proj-standby is archived in T3 -> archive-independent, MUST stay visible Standby!
            conn.execute(
                "INSERT INTO projection_projects (project_id, title, workspace_root, pinned_at, archived_at, created_at, updated_at)
                 VALUES ('t3-standby', 'proj-standby', ?1, NULL, '2026-12-02T00:00:00Z', '2026-12-01T00:00:00Z', '2099-01-01T00:00:00Z')",
                [p_standby_dir.to_string_lossy().to_string()],
            )
            .unwrap();
        }

        let projects = db.list_projects().unwrap();
        let pull_1 = t3code::pull_t3_state_to_ai_pm(
            &db,
            &projects,
            Some(&dir.to_string_lossy()),
            false,
        )
        .unwrap();
        assert_eq!(pull_1.ai_pm_updated, 0, "Inbox stays neutral and visible Standby accepts T3 archive independently: {pull_1:?}");

        let after_1 = db.list_projects().unwrap();
        assert_eq!(
            after_1.iter().find(|x| x.id == p_inbox.id).unwrap().stage,
            LifecycleStage::Inbox
        );
        assert_eq!(
            after_1.iter().find(|x| x.id == p_standby.id).unwrap().stage,
            LifecycleStage::Standby
        );

        // Now user explicitly archives proj-inbox in T3 -> pull should archive it in AI-PM
        // And user unarchives proj-standby in T3 -> Standby remains Standby (not promoted to Active)
        {
            let conn = Connection::open(&t3_db_path).unwrap();
            conn.execute(
                "UPDATE projection_projects SET archived_at = '2099-02-01T00:00:00Z' WHERE project_id = 't3-inbox'",
                [],
            )
            .unwrap();
            conn.execute(
                "UPDATE projection_projects SET archived_at = NULL WHERE project_id = 't3-standby'",
                [],
            )
            .unwrap();
        }

        let pull_2 = t3code::pull_t3_state_to_ai_pm(
            &db,
            &after_1,
            Some(&dir.to_string_lossy()),
            false,
        )
        .unwrap();
        assert_eq!(pull_2.ai_pm_updated, 1, "only inbox transitions to archived: {pull_2:?}");
        let after_2 = db.list_projects().unwrap();
        assert_eq!(
            after_2.iter().find(|x| x.id == p_inbox.id).unwrap().stage,
            LifecycleStage::Archived
        );
        assert_eq!(
            after_2.iter().find(|x| x.id == p_standby.id).unwrap().stage,
            LifecycleStage::Standby
        );

        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn adv_12_codex_and_long_tail_fts5_session_search() {
        use ai_project_manager_lib::agent_stealth::StealthPaths;
        use ai_project_manager_lib::session_search;

        let dir = std::env::temp_dir().join(format!(
            "ai-pm-fts-codex-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let claude_dir = dir.join(".claude");
        let codex_dir = dir.join(".codex");
        let paths = StealthPaths::from_claude_dir(&claude_dir);
        let claude_proj = paths.projects_dir.join("E--code-Audit");
        let codex_active = codex_dir.join("sessions").join("2026").join("12").join("15");
        let codex_arch = codex_dir.join("archived_sessions");
        fs::create_dir_all(&claude_proj).unwrap();
        fs::create_dir_all(&codex_active).unwrap();
        fs::create_dir_all(&codex_arch).unwrap();

        // 1. Long Claude session with >50k filler + >1.2MB garbage line + unique tail conclusion
        let mut long_claude = String::new();
        long_claude.push_str(
            r#"{"type":"user","sessionId":"cccc1111-0000-4000-8000-000000000001","cwd":"E:\\code\\Audit","message":{"content":"开始核对长期应收款账龄表"}}"#,
        );
        long_claude.push('\n');
        let filler_msg = "x".repeat(1100);
        for _ in 0..55 {
            long_claude.push_str(&format!(
                r#"{{"type":"assistant","sessionId":"cccc1111-0000-4000-8000-000000000001","message":{{"content":"{filler_msg}"}}}}"#
            ));
            long_claude.push('\n');
        }
        // Oversized > 1MB single line must be skipped cleanly without OOM or crash
        let huge_blob = "B".repeat(1_150_000);
        long_claude.push_str(&format!(
            r#"{{"type":"assistant","sessionId":"cccc1111-0000-4000-8000-000000000001","message":{{"content":"HUGE_SKIP_TOKEN {huge_blob}"}}}}"#
        ));
        long_claude.push('\n');
        // Late tail conclusion must STILL be indexed via tail rolling buffer!
        long_claude.push_str(
            r#"{"type":"assistant","sessionId":"cccc1111-0000-4000-8000-000000000001","message":{"content":"最终审计结论：已完成重分类调整 UNIQUE_TAIL_VERDICT_987"}}"#,
        );
        long_claude.push('\n');
        fs::write(
            claude_proj.join("cccc1111-0000-4000-8000-000000000001.jsonl"),
            long_claude,
        )
        .unwrap();

        // 2. Active Codex rollout with injected boilerplate + real user/assistant turns
        let codex_active_jsonl = concat!(
            r#"{"type":"session_meta","payload":{"id":"dddd2222-0000-4000-8000-000000000002","cwd":"\\\\?\\E:\\code\\DemoCodex"}}"#,
            "\n",
            r##"{"type":"response_item","payload":{"role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions for E:\\code\\DemoCodex BOILERPLATE_SECRET_XYZ"}]}}"##,
            "\n",
            r#"{"type":"response_item","payload":{"role":"user","content":[{"type":"input_text","text":"<environment_context>ENV_BOILERPLATE_999</environment_context>"}]}}"#,
            "\n",
            r#"{"type":"response_item","payload":{"role":"user","content":[{"type":"input_text","text":"帮我排查 Codex 增量索引的账龄算法"}]}}"#,
            "\n",
            r#"{"type":"event_msg","payload":{"type":"agent_message","message":"已定位到 FIFO 核销边界并修复 CODEX_ACTIVE_FIX_456"}}"#,
            "\n"
        );
        fs::write(
            codex_active.join("rollout-2026-12-15T10-00-00-dddd2222-0000-4000-8000-000000000002.jsonl"),
            codex_active_jsonl,
        )
        .unwrap();

        // 3. Archived Codex rollout
        let codex_arch_jsonl = concat!(
            r#"{"type":"session_meta","payload":{"id":"eeee3333-0000-4000-8000-000000000003","cwd":"E:\\code\\OldCodex"}}"#,
            "\n",
            r#"{"type":"event_msg","payload":{"type":"user_message","message":"归档会话测试 ARCHIVED_CODEX_KEYWORD_777"}}"#,
            "\n"
        );
        fs::write(
            codex_arch.join("rollout-2026-12-10T10-00-00-eeee3333-0000-4000-8000-000000000003.jsonl"),
            codex_arch_jsonl,
        )
        .unwrap();

        let db = Database::open(&dir.join("search.db")).unwrap();

        // A. Tail conclusion in ultra-long Claude session MUST be found
        let tail_res = session_search::search_sessions_at(
            &db,
            &paths,
            Some(&codex_dir),
            "UNIQUE_TAIL_VERDICT_987",
            10,
            false,
            None,
        )
        .unwrap();
        assert_eq!(tail_res.total_indexed, 3);
        assert_eq!(tail_res.hits.len(), 1);
        assert_eq!(tail_res.hits[0].engine, "claude");
        assert!(tail_res.hits[0].snippet.contains("UNIQUE_TAIL_VERDICT_987"));

        // B. Oversized >1MB line MUST be skipped
        let huge_res = session_search::search_sessions_at(
            &db,
            &paths,
            Some(&codex_dir),
            "HUGE_SKIP_TOKEN",
            10,
            false,
            None,
        )
        .unwrap();
        assert!(huge_res.hits.is_empty(), ">1MB line must not be indexed");

        // C. Codex injected boilerplate MUST NOT produce false hits
        for noise in ["BOILERPLATE_SECRET_XYZ", "ENV_BOILERPLATE_999"] {
            let r = session_search::search_sessions_at(
                &db,
                &paths,
                Some(&codex_dir),
                noise,
                10,
                false,
                Some("codex"),
            )
            .unwrap();
            assert!(r.hits.is_empty(), "boilerplate {noise} must never match");
        }

        // D. Active Codex hit has engine="codex", card_state="visible", stripped verbatim cwd
        let codex_res = session_search::search_sessions_at(
            &db,
            &paths,
            Some(&codex_dir),
            "CODEX_ACTIVE_FIX_456",
            10,
            false,
            Some("codex"),
        )
        .unwrap();
        assert_eq!(codex_res.hits.len(), 1);
        assert_eq!(codex_res.hits[0].engine, "codex");
        assert_eq!(codex_res.hits[0].card_state, "visible");
        assert_eq!(codex_res.hits[0].cwd.as_deref(), Some(r"E:\code\DemoCodex"));

        // E. Archived Codex hit has card_state="hidden"
        let arch_res = session_search::search_sessions_at(
            &db,
            &paths,
            Some(&codex_dir),
            "ARCHIVED_CODEX_KEYWORD_777",
            10,
            false,
            Some("codex"),
        )
        .unwrap();
        assert_eq!(arch_res.hits.len(), 1);
        assert_eq!(arch_res.hits[0].card_state, "hidden");

        // F. 2-char CJK query matches BOTH Claude and Codex when unfiltered, and isolates per engine_filter
        let cjk_all = session_search::search_sessions_at(
            &db,
            &paths,
            Some(&codex_dir),
            "账龄",
            10,
            false,
            None,
        )
        .unwrap();
        assert_eq!(cjk_all.hits.len(), 2);
        let cjk_codex_only = session_search::search_sessions_at(
            &db,
            &paths,
            Some(&codex_dir),
            "账龄",
            10,
            false,
            Some("codex"),
        )
        .unwrap();
        assert_eq!(cjk_codex_only.hits.len(), 1);
        assert_eq!(cjk_codex_only.hits[0].engine, "codex");

        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn adv_13_cli_toolbox_discovery_staleness_and_db_roundtrip() {
        use ai_project_manager_lib::cli_toolbox;
        use ai_project_manager_lib::models::CompanionCliConfig;

        let dir = std::env::temp_dir().join(format!(
            "ai-pm-cli-tb-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let local_bin = dir.join("local_bin");
        let skills_dir = dir.join("skills");
        let proj_a_dir = dir.join("proj-a");
        let proj_b_dir = dir.join("proj-b");
        fs::create_dir_all(&local_bin).unwrap();
        fs::create_dir_all(&skills_dir).unwrap();
        fs::create_dir_all(&proj_a_dir).unwrap();
        fs::create_dir_all(&proj_b_dir).unwrap();

        // Populate synthetic ~/.local/bin
        fs::write(local_bin.join("mycli.cmd"), "@echo off\necho mycli 1.2.3\n").unwrap();
        fs::write(local_bin.join("mycli"), "bare-wrapper").unwrap();
        fs::write(local_bin.join("xocr.cmd"), "@echo off\n").unwrap();
        fs::write(local_bin.join("xiaomi_ocr.py"), "# ignored").unwrap();
        fs::write(local_bin.join("python3.12.exe"), b"sys").unwrap();
        fs::write(local_bin.join("uv.exe"), b"sys").unwrap();
        fs::write(local_bin.join("rg.exe"), b"sys").unwrap();
        fs::write(local_bin.join("claude"), b"sys").unwrap();
        fs::write(local_bin.join("mycli.cmd.bak"), b"ignored").unwrap();

        // Populate synthetic skills
        fs::create_dir_all(skills_dir.join("mycli-cli")).unwrap();
        fs::write(skills_dir.join("mycli-cli").join("SKILL.md"), "# mycli").unwrap();
        fs::create_dir_all(skills_dir.join("officecli")).unwrap();
        fs::write(skills_dir.join("officecli").join("SKILL.md"), "# officecli").unwrap();
        fs::create_dir_all(skills_dir.join("cli-hub-meta-skill")).unwrap();
        fs::write(skills_dir.join("cli-hub-meta-skill").join("SKILL.md"), "# meta").unwrap();

        // 1. DB roundtrip for companion_cli
        let db = Database::open(&dir.join("cli.db")).unwrap();
        let pa = db
            .upsert_discovered_project(&proj_a_dir.to_string_lossy(), true)
            .unwrap();
        let pb = db
            .upsert_discovered_project(&proj_b_dir.to_string_lossy(), true)
            .unwrap();

        let saved_a = db
            .set_project_companion_cli(
                &pa.id,
                Some(CompanionCliConfig {
                    command: " mycli ".to_string(),
                    install_command: Some("pnpm build:cli".to_string()),
                    skill_name: None,
                    version_args: None,
                }),
            )
            .unwrap();
        assert_eq!(saved_a.companion_cli.as_ref().unwrap().command, "mycli");

        db.set_project_companion_cli(
            &pb.id,
            Some(CompanionCliConfig {
                command: "nonexistent_tool_xyz_999".to_string(),
                install_command: None,
                skill_name: None,
                version_args: None,
            }),
        )
        .unwrap();

        // 2. Path traversal / injection rejection
        assert!(cli_toolbox::resolve_command_binary("../evil", &local_bin).is_none());
        assert!(cli_toolbox::resolve_command_binary("mycli; calc.exe", &local_bin).is_none());
        assert!(cli_toolbox::resolve_command_binary("mycli", &local_bin).is_some());

        // 3. Fast zero-subprocess inspect
        let projects = db.list_projects().unwrap();
        let ov = cli_toolbox::inspect_cli_toolbox_at(
            &projects,
            &local_bin,
            std::slice::from_ref(&skills_dir),
            false,
        );
        assert_eq!(ov.project_clis.len(), 2);
        // Sorted missing first, then ready
        assert_eq!(ov.project_clis[0].config.command, "nonexistent_tool_xyz_999");
        assert_eq!(ov.project_clis[0].status, "missing");
        assert!(!ov.project_clis[0].skill_found);

        assert_eq!(ov.project_clis[1].config.command, "mycli");
        assert_eq!(ov.project_clis[1].status, "ready");
        assert!(ov.project_clis[1].skill_found, "must auto-match mycli-cli skill");
        assert!(ov.project_clis[1].binary_path.as_deref().unwrap().ends_with("mycli.cmd"));

        // Unbound custom bins should ONLY contain xocr (mycli is bound, python/uv/rg/claude are system, .py/.bak ignored)
        let unbound_cmds: Vec<&str> = ov
            .unbound_custom_bins
            .iter()
            .map(|b| b.command.as_str())
            .collect();
        assert_eq!(unbound_cmds, vec!["xocr"]);
        assert_eq!(ov.system_bins.len(), 4);

        // Third-party CLI skills should contain officecli, NOT cli-hub-meta-skill and NOT paired mycli-cli
        let tp_names: Vec<&str> = ov
            .third_party_cli_skills
            .iter()
            .map(|s| s.skill_name.as_str())
            .collect();
        assert_eq!(tp_names, vec!["officecli"]);

        // 4. Clearing binding removes it cleanly
        let cleared = db.set_project_companion_cli(&pb.id, None).unwrap();
        assert!(cleared.companion_cli.is_none());

        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn adv_14_cli_auto_discovery_skill_inference_and_doc_security() {
        use ai_project_manager_lib::cli_toolbox;

        let dir = std::env::temp_dir().join(format!(
            "ai-pm-cli-adv14-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let local_bin = dir.join("local_bin");
        let skills_dir = dir.join("skills");
        let rust_proj = dir.join("rust-app");
        let py_proj = dir.join("py-app");
        let node_proj = dir.join("node-app");
        fs::create_dir_all(&local_bin).unwrap();
        fs::create_dir_all(&skills_dir).unwrap();
        fs::create_dir_all(rust_proj.join("desktop").join("src-tauri")).unwrap();
        fs::create_dir_all(&py_proj).unwrap();
        fs::create_dir_all(&node_proj).unwrap();

        // Synthetic installed binaries
        fs::write(local_bin.join("tb-cli.exe"), b"bin").unwrap();
        fs::write(local_bin.join("dreamina-canvas.exe"), b"bin").unwrap();
        fs::write(local_bin.join("inv-tool.cmd"), "@echo off\n").unwrap();
        fs::write(local_bin.join("node-helper.cmd"), "@echo off\n").unwrap();

        // Synthetic manifests
        fs::write(
            rust_proj.join("desktop").join("src-tauri").join("Cargo.toml"),
            "[package]\nname = \"tb-app\"\n[[bin]]\nname = \"tb-cli\"\npath = \"src/cli.rs\"\n",
        )
        .unwrap();
        fs::write(
            py_proj.join("pyproject.toml"),
            "[project]\nname = \"inv\"\n[project.scripts]\ninv-tool = \"inv.cli:main\"\ninv-mcp = \"inv.mcp:main\"\n",
        )
        .unwrap();
        fs::write(
            node_proj.join("package.json"),
            "{\"name\":\"@scope/node-helper\",\"bin\":{\"node-helper\":\"./bin/cli.js\"}}",
        )
        .unwrap();

        // Synthetic skills with backticks & multi-word names
        fs::create_dir_all(skills_dir.join("tb-cli")).unwrap();
        let tb_skill = skills_dir.join("tb-cli").join("SKILL.md");
        fs::write(
            &tb_skill,
            "---\nname: tb-cli\ndescription: 通过无头命令行 `tb-cli` 操作工作台\n---\n# TB CLI\n",
        )
        .unwrap();
        fs::create_dir_all(skills_dir.join("dreamina-canvas-cli")).unwrap();
        fs::write(
            skills_dir.join("dreamina-canvas-cli").join("SKILL.md"),
            "---\nname: dreamina-canvas-cli\ndescription: 通过即梦（dreamina-canvas）完成创作\n---\n",
        )
        .unwrap();

        // Outside file to test path security boundary
        let secret_file = dir.join("SKILL.md");
        fs::write(&secret_file, "SECRET OUTSIDE ROOT").unwrap();
        let non_skill_file = skills_dir.join("tb-cli").join("README.md");
        fs::write(&non_skill_file, "NOT SKILL").unwrap();

        let db = Database::open(&dir.join("adv14.db")).unwrap();
        db.upsert_discovered_project(&rust_proj.to_string_lossy(), true)
            .unwrap();
        db.upsert_discovered_project(&py_proj.to_string_lossy(), true)
            .unwrap();
        db.upsert_discovered_project(&node_proj.to_string_lossy(), true)
            .unwrap();

        let projects = db.list_projects().unwrap();
        let ov = cli_toolbox::inspect_cli_toolbox_at(
            &projects,
            &local_bin,
            std::slice::from_ref(&skills_dir),
            false,
        );

        // 1. All 3 projects must be auto-discovered with accurate commands & manifests
        let discovered_cmds: Vec<&str> = ov
            .discovery_candidates
            .iter()
            .map(|c| c.command.as_str())
            .collect();
        assert!(discovered_cmds.contains(&"tb-cli"), "got {discovered_cmds:?}");
        assert!(discovered_cmds.contains(&"inv-tool"), "got {discovered_cmds:?}");
        assert!(discovered_cmds.contains(&"node-helper"), "got {discovered_cmds:?}");

        let tb_cand = ov
            .discovery_candidates
            .iter()
            .find(|c| c.command == "tb-cli")
            .unwrap();
        assert_eq!(tb_cand.manifest_source, "desktop/src-tauri/Cargo.toml");
        assert_eq!(tb_cand.skill_name.as_deref(), Some("tb-cli"));
        assert!(tb_cand.binary_path.is_some());

        // 2. Skill command inference must resolve `dreamina-canvas` & `tb-cli` accurately (NOT truncated `dreamina`/`tb`)
        let dreamina_skill = skills_dir.join("dreamina-canvas-cli").join("SKILL.md");
        let (inferred_d, resolved_d) = cli_toolbox::resolve_command_for_cli_skill(
            "dreamina-canvas-cli",
            &dreamina_skill.to_string_lossy(),
            &local_bin,
        )
        .expect("dreamina-canvas-cli should resolve");
        assert_eq!(inferred_d, "dreamina-canvas");
        assert!(resolved_d.is_some(), "dreamina-canvas.exe must resolve as available");

        let (inferred_tb, resolved_tb) = cli_toolbox::resolve_command_for_cli_skill(
            "tb-cli",
            &tb_skill.to_string_lossy(),
            &local_bin,
        )
        .expect("tb-cli should resolve");
        assert_eq!(inferred_tb, "tb-cli");
        assert!(resolved_tb.is_some(), "tb-cli.exe must resolve as available");

        // And because dreamina-canvas.exe sits in local_bin, it appears in unbound_custom_bins (deduped from third_party)
        let unbound_d = ov
            .unbound_custom_bins
            .iter()
            .find(|b| b.command == "dreamina-canvas")
            .expect("dreamina-canvas should appear in unbound_custom_bins");
        assert_eq!(
            unbound_d.matched_skill_name.as_deref(),
            Some("dreamina-canvas-cli")
        );

        // 3. SKILL.md doc reader security boundary
        let allowed = vec![skills_dir.clone()];
        let ok_doc = cli_toolbox::read_cli_skill_doc_in(&tb_skill.to_string_lossy(), &allowed).unwrap();
        assert!(ok_doc.contains("# TB CLI"));
        assert!(cli_toolbox::read_cli_skill_doc_in(&secret_file.to_string_lossy(), &allowed).is_err());
        assert!(cli_toolbox::read_cli_skill_doc_in(&non_skill_file.to_string_lossy(), &allowed).is_err());

        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn adv_15_cli_engine_visibility_sync_command_parser_and_runner() {
        use ai_project_manager_lib::cli_toolbox;
        use ai_project_manager_lib::models::CompanionCliConfig;

        let dir = std::env::temp_dir().join(format!(
            "ai-pm-cli-adv15-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let fake_home = dir.join("home");
        let cc_skills = fake_home.join(".cc-switch").join("skills");
        let local_bin = dir.join("local_bin");
        let proj_dir = dir.join("sample-proj");
        fs::create_dir_all(&cc_skills).unwrap();
        fs::create_dir_all(&local_bin).unwrap();
        fs::create_dir_all(&proj_dir).unwrap();
        fs::create_dir_all(fake_home.join(".gemini").join("config")).unwrap();
        fs::write(
            fake_home.join(".gemini").join("config").join("skills.json"),
            serde_json::json!({
                "entries": [{ "path": cc_skills.to_string_lossy() }]
            })
            .to_string(),
        )
        .unwrap();

        // Create a real runnable .cmd tool that supports --help and --json
        fs::write(
            local_bin.join("demo-cli.cmd"),
            "@echo off\r\nif \"%1\"==\"--help\" (\r\n  echo demo-cli - Sample CLI\r\n  echo.\r\n  echo Commands:\r\n  echo   list      List all records\r\n  echo   status    Show health status\r\n  echo   delete    Remove a record\r\n  echo.\r\n  echo Options:\r\n  echo   --json     Output JSON\r\n  echo   --dry-run  Preview changes\r\n  exit /b 0\r\n)\r\nif \"%1\"==\"status\" (\r\n  echo {\"ok\":true,\"items\":3}\r\n  exit /b 0\r\n)\r\necho hello %*\r\n",
        )
        .unwrap();

        // Create skill ONLY in ~/.cc-switch/skills (missing in ~/.claude/skills & ~/.codex/skills)
        fs::create_dir_all(cc_skills.join("demo-cli")).unwrap();
        fs::write(
            cc_skills.join("demo-cli").join("SKILL.md"),
            "---\nname: demo-cli\ndescription: 通过无头命令行 `demo-cli` 管理示例数据，支持 --json 与 --dry-run。TRIGGER when: 用户测试\n---\n# demo-cli\n",
        )
        .unwrap();

        let db = Database::open(&dir.join("adv15.db")).unwrap();
        let proj = db
            .upsert_discovered_project(&proj_dir.to_string_lossy(), true)
            .unwrap();
        db.set_project_companion_cli(
            &proj.id,
            Some(CompanionCliConfig {
                command: "demo-cli".to_string(),
                install_command: Some("echo reinstall".to_string()),
                skill_name: Some("demo-cli".to_string()),
                version_args: None,
            }),
        )
        .unwrap();

        // 1. Before sync: claude & codex are missing, agy is visible, summary extracted & cleaned
        let projects = db.list_projects().unwrap();
        let ov1 = cli_toolbox::inspect_cli_toolbox_with_home(
            &projects,
            &local_bin,
            std::slice::from_ref(&cc_skills),
            &fake_home,
            false,
        );
        assert_eq!(ov1.project_clis.len(), 1);
        let entry1 = &ov1.project_clis[0];
        assert!(entry1
            .summary
            .as_deref()
            .unwrap_or("")
            .contains("管理示例数据"));
        assert!(
            !entry1
                .summary
                .as_deref()
                .unwrap_or("")
                .contains("TRIGGER when"),
            "summary should strip TRIGGER tail"
        );
        assert!(entry1.missing_engines.contains(&"claude".to_string()));
        assert!(entry1.missing_engines.contains(&"codex".to_string()));
        assert!(!entry1.missing_engines.contains(&"agy".to_string()));
        assert_eq!(entry1.supports_json, Some(true));
        assert_eq!(entry1.supports_dry_run, Some(true));
        assert_eq!(entry1.maturity_score, 4, "4/5 before cross-engine sync");

        // 2. Sync skill to claude & codex -> maturity climbs to 5/5!
        let sync_rep = cli_toolbox::sync_cli_skill_to_engines_at(
            "demo-cli",
            &["claude".to_string(), "codex".to_string()],
            &fake_home,
            std::slice::from_ref(&cc_skills),
        )
        .unwrap();
        assert_eq!(sync_rep.synced.len(), 2);
        assert!(sync_rep.errors.is_empty());

        let ov2 = cli_toolbox::inspect_cli_toolbox_with_home(
            &projects,
            &local_bin,
            std::slice::from_ref(&cc_skills),
            &fake_home,
            false,
        );
        assert!(ov2.project_clis[0].missing_engines.is_empty());
        assert_eq!(ov2.project_clis[0].maturity_score, 5);

        // 3. Inspect CLI commands parser
        let tree = cli_toolbox::inspect_cli_commands_in("demo-cli", &local_bin).unwrap();
        let names: Vec<&str> = tree.subcommands.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, vec!["list", "status", "delete"]);
        assert!(tree.supports_json);
        assert!(tree.supports_dry_run);

        // 4. Safe CLI runner: JSON detection + injection rejection on .cmd wrapper
        let run_ok = cli_toolbox::run_cli_command_in(
            "demo-cli",
            &["status".to_string()],
            Some(&proj_dir.to_string_lossy()),
            Some(5),
            &local_bin,
        )
        .unwrap();
        assert!(run_ok.ok);
        assert!(run_ok.is_json);
        assert!(run_ok.stdout.contains("\"items\":3"));

        let run_blocked = cli_toolbox::run_cli_command_in(
            "demo-cli",
            &["status & calc.exe".to_string()],
            None,
            Some(5),
            &local_bin,
        );
        assert!(run_blocked.is_err(), "shell metacharacters must be rejected on .cmd wrappers");

        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn adv_16_snapshot_driven_unarchive_and_rpc_failure_preservation() {
        use ai_project_manager_lib::models::{LifecycleStage, UpdateProjectInput};
        use ai_project_manager_lib::t3code;
        use rusqlite::Connection;

        let dir = std::env::temp_dir().join(format!(
            "ai-pm-t3-adv16-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let proj_dir = dir.join("cfa-workpaper");
        let t3_home = dir.join("t3_home");
        let t3_user = t3_home.join("userdata");
        fs::create_dir_all(&proj_dir).unwrap();
        fs::create_dir_all(&t3_user).unwrap();

        let db = Database::open(&dir.join("adv16.db")).unwrap();
        let raw_p = db
            .upsert_discovered_project(&proj_dir.to_string_lossy(), true)
            .unwrap();
        let proj = db
            .update_project(UpdateProjectInput {
                id: raw_p.id,
                display_name: None,
                stage: Some(LifecycleStage::Active),
                project_kind: None,
                priority: None,
                tags: None,
                group_name: None,
                is_pinned: Some(true),
                is_hidden: Some(false),
                current_focus: None,
                skip_github_check: None,
                skip_version_check: None,
                skip_review_check: None,
                custom_commands: None,
                preferred_ai_engine: None,
            })
            .unwrap();

        // Populate T3 statev2.sqlite mirroring the exact crime scene:
        // project shell is NOT archived (archived_at = NULL), while all 4 threads ARE archived!
        let t3_db_path = t3_user.join("statev2.sqlite");
        {
            let conn = Connection::open(&t3_db_path).unwrap();
            conn.execute_batch(
                r#"
                CREATE TABLE projection_projects (
                    project_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    workspace_root TEXT NOT NULL,
                    scripts_json TEXT NOT NULL DEFAULT '[]',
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
                    runtime_mode TEXT NOT NULL DEFAULT 'full-access',
                    interaction_mode TEXT NOT NULL DEFAULT 'default',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    archived_at TEXT,
                    deleted_at TEXT,
                    payload_json TEXT NOT NULL DEFAULT '{}'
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
                "#,
            )
            .unwrap();
            conn.execute(
                "INSERT INTO projection_projects (project_id, title, workspace_root, pinned_at, archived_at, created_at, updated_at)
                 VALUES ('t3-cfa', 'cfa-workpaper', ?1, '2026-12-15T16:22:12Z', NULL, '2026-12-01T00:00:00Z', '2026-12-15T16:22:12Z')",
                [proj_dir.to_string_lossy().to_string()],
            )
            .unwrap();
            for (tid, title) in [
                ("th-1", "Thread 1"),
                ("th-2", "Thread 2"),
                ("th-3", "Thread 3"),
                ("th-old-manual", "Manually archived earlier"),
            ] {
                conn.execute(
                    "INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, created_at, updated_at, archived_at)
                     VALUES (?1, 't3-cfa', ?2, 'claudeAgent', '2026-12-01T00:00:00Z', '2026-12-14T17:18:00Z', '2026-12-14T17:18:30Z')",
                    [tid, title],
                )
                .unwrap();
            }
        }

        // Save 3 snapshotted threads (excluding th-old-manual)
        db.add_project_t3_archive_snapshot(
            &proj.path,
            &["th-1".to_string(), "th-2".to_string(), "th-3".to_string()],
        )
        .unwrap();

        let projects = db.list_projects().unwrap();
        let home_str = t3_home.to_string_lossy().to_string();

        // 1. Even with `was_archived == false` AND `restore_claude_on_active == false`,
        //    sync_projects_to_sessions MUST restore the 3 snapshotted threads (never th-old-manual)!
        let dry_rep = t3code::sync_projects_to_sessions(
            &db,
            None,
            &projects,
            Some(std::slice::from_ref(&proj.id)),
            false,
            Some(home_str.as_str()),
            true,
        )
        .unwrap();
        assert_eq!(
            dry_rep.t3_threads_unarchived, 3,
            "snapshot must trigger unarchive even when project shell is not archived and restore_claude_on_active=false"
        );
        assert!(!dry_rep
            .t3_threads_unarchived_ids
            .contains(&"th-old-manual".to_string()));

        // 2. When T3 RPC fails (no live server in synthetic t3_home), snapshot MUST NOT be lost!
        let _fail_rep = t3code::sync_projects_to_sessions(
            &db,
            None,
            &projects,
            Some(std::slice::from_ref(&proj.id)),
            false,
            Some(home_str.as_str()),
            false,
        )
        .unwrap();
        let still_saved = db.peek_project_t3_archive_snapshot(&proj.path).unwrap();
        assert_eq!(
            still_saved.len(),
            3,
            "failed T3 RPC must preserve snapshot for retry instead of consuming it prematurely"
        );

        // 3. Partial & full consumption helpers for both T3 and Claude stealth snapshots
        db.consume_project_t3_archive_snapshot_ids(
            &proj.path,
            &["th-1".to_string(), "th-2".to_string()],
        )
        .unwrap();
        assert_eq!(
            db.peek_project_t3_archive_snapshot(&proj.path).unwrap(),
            vec!["th-3".to_string()]
        );
        db.consume_project_t3_archive_snapshot_ids(&proj.path, &["th-3".to_string()])
            .unwrap();
        assert!(db
            .peek_project_t3_archive_snapshot(&proj.path)
            .unwrap()
            .is_empty());

        db.set_project_archive_stealth_snapshot(
            &proj.path,
            &["cl-1".to_string(), "cl-2".to_string()],
        )
        .unwrap();
        assert_eq!(
            db.peek_project_archive_stealth_snapshot(&proj.path).unwrap(),
            vec!["cl-1".to_string(), "cl-2".to_string()]
        );
        db.consume_project_archive_stealth_snapshot_ids(&proj.path, &["cl-1".to_string()])
            .unwrap();
        assert_eq!(
            db.peek_project_archive_stealth_snapshot(&proj.path).unwrap(),
            vec!["cl-2".to_string()]
        );

        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn adv_17_t3_thread_deep_link_and_claude_notify_resolution() {
        use ai_project_manager_lib::actions::resolve_claude_notify_state_in_dir;
        use ai_project_manager_lib::t3code::{build_t3_thread_deep_link, percent_encode_uri_segment};

        let dir = std::env::temp_dir().join(format!(
            "ai-pm-adv17-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let t3_home = dir.join("t3");
        let userdata = t3_home.join("userdata");
        let notify_dir = dir.join("ClaudeCodeNotify");
        fs::create_dir_all(&userdata).unwrap();
        fs::create_dir_all(&notify_dir).unwrap();

        // 1. Missing environment-id -> None
        assert_eq!(
            build_t3_thread_deep_link(&t3_home, "5e58283e-88f2-4300-b738-13e87ac70c48"),
            None
        );

        // 2. Valid environment-id + UUID & colon-containing imported thread ID
        fs::write(
            userdata.join("environment-id"),
            "d931411d-1cc0-43e5-8fc1-323405828249\n",
        )
        .unwrap();
        assert_eq!(
            build_t3_thread_deep_link(&t3_home, "5e58283e-88f2-4300-b738-13e87ac70c48").as_deref(),
            Some("t3code://threads/d931411d-1cc0-43e5-8fc1-323405828249/5e58283e-88f2-4300-b738-13e87ac70c48")
        );
        assert_eq!(
            percent_encode_uri_segment("import:claudeAgent:abc-123"),
            "import%3AclaudeAgent%3Aabc-123"
        );
        assert_eq!(
            build_t3_thread_deep_link(&t3_home, "import:claudeAgent:abc-123").as_deref(),
            Some("t3code://threads/d931411d-1cc0-43e5-8fc1-323405828249/import%3AclaudeAgent%3Aabc-123")
        );

        // 3. Reject shell / URL / path traversal injection attempts
        for bad in [
            "",
            "   ",
            "../other",
            "id?prompt=inject",
            "id#frag",
            "id & calc.exe",
            "id/sub",
            "id%20space",
        ] {
            assert_eq!(
                build_t3_thread_deep_link(&t3_home, bad),
                None,
                "must reject unsafe thread_id: {bad:?}"
            );
        }

        // 4. Reject corrupted environment-id
        fs::write(userdata.join("environment-id"), "env/bad?x=1").unwrap();
        assert_eq!(
            build_t3_thread_deep_link(&t3_home, "5e58283e-88f2-4300-b738-13e87ac70c48"),
            None
        );

        // 5. ClaudeCodeNotify resolution: exact session_id > exact job_id > prefix match
        let full_sid = "a38a1fb9-986a-4c60-97eb-ac588f769489";
        fs::write(
            notify_dir.join(format!("{full_sid}.json")),
            r#"{"hwnd":33625248,"session_id":"a38a1fb9-986a-4c60-97eb-ac588f769489","pid":46272,"proc":"WindowsTerminal"}"#,
        )
        .unwrap();
        fs::write(
            notify_dir.join("a38a1fb9-broken.json"),
            "not-valid-json",
        )
        .unwrap();

        let exact = resolve_claude_notify_state_in_dir(&notify_dir, "a38a1fb9", Some(full_sid))
            .expect("exact session_id match");
        assert_eq!(exact.hwnd, Some(33625248));
        assert_eq!(exact.pid, Some(46272));

        let by_prefix = resolve_claude_notify_state_in_dir(&notify_dir, "a38a1fb9", None)
            .expect("short job_id prefix match");
        assert_eq!(by_prefix.hwnd, Some(33625248));
        assert_eq!(by_prefix.session_id.as_deref(), Some(full_sid));

        // Reject unsafe job_id / session_id traversal
        assert!(resolve_claude_notify_state_in_dir(&notify_dir, "../escape", None).is_none());
        assert!(resolve_claude_notify_state_in_dir(&notify_dir, "a38a/1fb9", None).is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn adv_18_floating_ball_blocked_and_unarchive_unread_invariants() {
        use ai_project_manager_lib::agent_stealth::resolve_effective_job_state;
        use ai_project_manager_lib::t3code::{
            assistant_reply_looks_like_question, query_t3_floating_ball_snapshot_from_conn,
        };
        use chrono::{Duration, Utc};
        use rusqlite::Connection;
        use std::collections::HashMap;

        // 0. Zero-token question/reply heuristic invariants
        assert!(assistant_reply_looks_like_question("还需要您补充 2025 年明细账，是否现在发给我？"));
        assert!(assistant_reply_looks_like_question("请确认按方案 A 还是方案 B 推进。"));
        assert!(assistant_reply_looks_like_question("❓ **Q1** - 请直接回复各题选择"));
        assert!(assistant_reply_looks_like_question("Would you like me to apply this patch?"));
        assert!(!assistant_reply_looks_like_question("已完成全部改动并通过 54 项测试，见 [文档](https://example.com/doc?tab=1)。"));
        assert!(!assistant_reply_looks_like_question("已输出配置：\n```json\n{\"ok\": true}\n```"));
        assert!(!assistant_reply_looks_like_question("ok"));

        // 1. Dead Claude `blocked` job must downgrade to `stopped`; live `blocked` stays `blocked`
        assert_eq!(resolve_effective_job_state("blocked", None, false, None), "stopped");
        assert_eq!(resolve_effective_job_state("working", None, false, None), "stopped");
        assert_eq!(resolve_effective_job_state("blocked", None, true, None), "blocked");
        assert_eq!(resolve_effective_job_state("blocked", None, true, Some("busy")), "working");

        // 2. Build synthetic T3 statev2.sqlite covering restore/blocked/unread/failed/interrupted/needsReply edge cases
        let conn = Connection::open_in_memory().unwrap();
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
                payload_json TEXT NOT NULL DEFAULT '{}'
            );
            CREATE TABLE orchestration_v2_projection_runs (
                run_id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                ordinal INTEGER NOT NULL,
                status TEXT NOT NULL,
                requested_at TEXT,
                completed_at TEXT
            );
            CREATE TABLE orchestration_v2_projection_runtime_requests (
                runtime_request_id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                status TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_messages (
                message_id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                run_id TEXT,
                role TEXT NOT NULL,
                created_at TEXT NOT NULL,
                payload_json TEXT NOT NULL DEFAULT '{}',
                search_text TEXT NOT NULL DEFAULT ''
            );
            "#,
        )
        .unwrap();

        let now = Utc::now();
        let iso = |mins_ago: i64| (now - Duration::minutes(mins_ago)).to_rfc3339();
        let baseline = iso(120);

        conn.execute(
            "INSERT INTO projection_projects (project_id, title, workspace_root, archived_at)
             VALUES ('p1', '恢复项目', 'E:\\code\\demo', NULL)",
            [],
        )
        .unwrap();

        // Thread A: restored historical thread with stale pending request & old interrupted run (< baseline) -> MUST NOT be blocked or unread!
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES
             ('th-stale-pending', 'p1', '旧归档残留pending', 'claudeAgent', ?1, NULL, NULL, '{}')",
            [iso(1)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_runs VALUES
             ('r-a1', 'th-stale-pending', 1, 'interrupted', ?1, ?2)",
            [iso(600), iso(595)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_runtime_requests VALUES
             ('req-a1', 'th-stale-pending', 'pending', ?1)",
            [iso(596)],
        )
        .unwrap();

        // Thread B: restored imported thread (no runs at all) whose updated_at was bumped to NOW by thread.unarchive -> MUST NOT be unread!
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES
             ('th-unarchived-import', 'p1', '11月老导入会话', 'claudeAgent', ?1, NULL, NULL, '{}')",
            [iso(1)],
        )
        .unwrap();

        // Thread C: previously read thread (in local watermark) whose updated_at was bumped by pin/unarchive -> MUST NOT re-light unread!
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES
             ('th-watermarked-bumped', 'p1', '已读被置顶刷时间', 'codex', ?1, NULL, NULL, '{}')",
            [iso(1)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_runs VALUES
             ('r-c1', 'th-watermarked-bumped', 1, 'completed', ?1, ?2)",
            [iso(50), iso(40)],
        )
        .unwrap();

        // Thread D: genuinely live running thread with an OLD stale pending request (before current run) -> working, NOT blocked!
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES
             ('th-live-old-req', 'p1', '新一轮运行中', 'codex', ?1, NULL, NULL, '{}')",
            [iso(1)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_runs VALUES
             ('r-d1', 'th-live-old-req', 2, 'running', ?1, NULL)",
            [iso(5)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_runtime_requests VALUES
             ('req-d-old', 'th-live-old-req', 'pending', ?1)",
            [iso(60)],
        )
        .unwrap();

        // Thread E: genuinely live running thread with a FRESH pending request -> MUST be blocked!
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES
             ('th-live-blocked', 'p1', '真实待确认', 'antigravity', ?1, NULL, NULL, '{}')",
            [iso(1)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_runs VALUES
             ('r-e1', 'th-live-blocked', 1, 'running', ?1, NULL)",
            [iso(5)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_runtime_requests VALUES
             ('req-e-fresh', 'th-live-blocked', 'pending', ?1)",
            [iso(2)],
        )
        .unwrap();

        // Thread F: newly completed thread whose `lastVisitedAt` was auto-bumped by T3 +120s AFTER completion -> MUST STILL be unread!
        let payload_f = format!(r#"{{"lastVisitedAt":"{}"}}"#, iso(1));
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES
             ('th-fresh-done', 'p1', '后台跑完被T3自动刷lastVisitedAt', 'antigravity', ?1, NULL, NULL, ?2)",
            [iso(1), payload_f],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_runs VALUES
             ('r-f1', 'th-fresh-done', 1, 'completed', ?1, ?2)",
            [iso(10), iso(3)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_messages VALUES
             ('m-f1', 'th-fresh-done', 'r-f1', 'assistant', ?1, '{}', '已完成附注底稿生成，所有勾稽均已通过。')",
            [iso(3)],
        )
        .unwrap();

        // Thread G: newly completed thread asking user a question -> unread + needs_reply=true!
        let payload_g = format!(r#"{{"lastVisitedAt":"{}"}}"#, iso(4));
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES
             ('th-needs-reply', 'p1', '铸金试算附注填报与资料需求', 'antigravity', ?1, NULL, NULL, ?2)",
            [iso(4), payload_g],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_runs VALUES
             ('r-g1', 'th-needs-reply', 1, 'completed', ?1, ?2)",
            [iso(12), iso(4)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_messages VALUES
             ('m-g1', 'th-needs-reply', 'r-g1', 'assistant', ?1, '{}', '已整理完初稿，请确认是否需要先补充关联方资料清单？')",
            [iso(4)],
        )
        .unwrap();

        // Thread H: newly failed run -> unread with state="failed"
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES
             ('th-fresh-failed', 'p1', '执行报错会话', 'codex', ?1, NULL, NULL, '{}')",
            [iso(2)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_runs VALUES
             ('r-h1', 'th-fresh-failed', 1, 'failed', ?1, ?2)",
            [iso(6), iso(2)],
        )
        .unwrap();

        // Thread I: newly interrupted run -> unread with state="interrupted"
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES
             ('th-fresh-interrupted', 'p1', '中途中断会话', 'antigravity', ?1, NULL, NULL, '{}')",
            [iso(5)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_runs VALUES
             ('r-i1', 'th-fresh-interrupted', 1, 'interrupted', ?1, ?2)",
            [iso(8), iso(5)],
        )
        .unwrap();

        // Thread J: user-cancelled run -> MUST stay quiet
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES
             ('th-cancelled', 'p1', '手动取消会话', 'codex', ?1, NULL, NULL, '{}')",
            [iso(2)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_v2_projection_runs VALUES
             ('r-j1', 'th-cancelled', 1, 'cancelled', ?1, ?2)",
            [iso(5), iso(2)],
        )
        .unwrap();

        let mut base_wm: HashMap<String, String> = HashMap::new();
        base_wm.insert("t3:th-watermarked-bumped".to_string(), iso(30));

        let snap = query_t3_floating_ball_snapshot_from_conn(&conn, true, &baseline, &base_wm)
            .unwrap();

        assert_eq!(snap.blocked_count, 1, "only live fresh pending thread may be blocked: {snap:?}");
        assert_eq!(snap.working_count, 1, "live running thread with stale req stays working: {snap:?}");
        assert_eq!(snap.unread_count, 4, "failed + interrupted + needs_reply + done must all be unread: {snap:?}");

        // Verify strict priority order: blocked -> failed/interrupted -> needs_reply -> completed -> working
        let ordered_ids: Vec<&str> = snap.sessions.iter().map(|s| s.thread_id.as_str()).collect();
        assert_eq!(
            ordered_ids,
            vec![
                "th-live-blocked",
                "th-fresh-failed",
                "th-fresh-interrupted",
                "th-needs-reply",
                "th-fresh-done",
                "th-live-old-req",
            ]
        );

        let by_id = |id: &str| snap.sessions.iter().find(|s| s.thread_id == id).unwrap();
        assert_eq!(by_id("th-fresh-failed").state, "failed");
        assert!(by_id("th-fresh-failed").is_unread);
        assert!(!by_id("th-fresh-failed").needs_reply);
        assert_eq!(by_id("th-fresh-interrupted").state, "interrupted");
        assert!(by_id("th-fresh-interrupted").is_unread);
        assert!(by_id("th-needs-reply").needs_reply);
        assert!(!by_id("th-fresh-done").needs_reply);

        assert!(!ordered_ids.contains(&"th-stale-pending"));
        assert!(!ordered_ids.contains(&"th-unarchived-import"));
        assert!(!ordered_ids.contains(&"th-watermarked-bumped"));
        assert!(!ordered_ids.contains(&"th-cancelled"));

        // 3. Watermark written on click/restore suppresses Thread F; newer run re-lights it!
        let mut wm = base_wm.clone();
        wm.insert("t3:th-fresh-done".to_string(), iso(2));
        wm.insert("t3:th-needs-reply".to_string(), iso(2));
        wm.insert("t3:th-fresh-failed".to_string(), iso(1));
        wm.insert("t3:th-fresh-interrupted".to_string(), iso(1));
        let snap2 = query_t3_floating_ball_snapshot_from_conn(&conn, true, &baseline, &wm).unwrap();
        assert_eq!(snap2.unread_count, 0, "watermarks must suppress read threads");

        conn.execute(
            "INSERT INTO orchestration_v2_projection_runs VALUES
             ('r-f2', 'th-fresh-done', 2, 'completed', ?1, ?2)",
            [iso(1), iso(0)],
        )
        .unwrap();
        let snap3 = query_t3_floating_ball_snapshot_from_conn(&conn, true, &baseline, &wm).unwrap();
        assert_eq!(snap3.unread_count, 1, "new run after watermark must notify normally");
    }

    #[test]
    fn adv_19_ai_update_radar_version_parsing_security_and_cache() {
        use ai_project_manager_lib::ai_updates::{
            extract_npm_package_dir, get_cached_ai_update_radar, invalidate_ai_update_radar_cache,
            is_safe_plugin_identifier, is_version_newer, parse_github_repo_from_remote,
            parse_python_metadata_name_version, AiUpdateRadarReport,
        };

        // 1. Version comparison invariants (semver, v-prefix, PEP 440 pre-releases, multi-digit)
        assert!(is_version_newer("1.5.0", "1.6.0"));
        assert!(is_version_newer("0.9.9", "0.10.0"));
        assert!(!is_version_newer("0.10.0", "0.9.9"));
        assert!(!is_version_newer("v1.12.1", "1.12.1"));
        assert!(is_version_newer("0.0.1a4", "0.0.1"));
        assert!(is_version_newer("0.0.1a4", "0.0.1a5"));
        assert!(!is_version_newer("0.0.1", "0.0.1a4"));
        assert!(!is_version_newer("1.2.3", "1.2.3"));

        // 2. CLI flag & shell injection guard for plugin / marketplace IDs
        assert!(is_safe_plugin_identifier("claude-hud@claude-hud"));
        assert!(is_safe_plugin_identifier("feature-dev@claude-plugins-official"));
        for bad in ["", "   ", "--evil", "foo; calc", "a & b", "../bad", "a/b"] {
            assert!(
                !is_safe_plugin_identifier(bad),
                "must reject unsafe plugin id: {bad:?}"
            );
        }

        // 3. Git remote URL -> GitHub slug parser
        assert_eq!(
            parse_github_repo_from_remote("https://github.com/anthropics/claude-plugins-official.git").as_deref(),
            Some("anthropics/claude-plugins-official")
        );
        assert_eq!(
            parse_github_repo_from_remote("git@github.com:kepano/obsidian-skills.git").as_deref(),
            Some("kepano/obsidian-skills")
        );
        assert_eq!(parse_github_repo_from_remote("https://gitlab.com/a/b.git"), None);

        // 4. Scoped npm package dir extraction & Python METADATA parsing
        let dir = std::env::temp_dir().join(format!(
            "ai-pm-adv19-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let scoped = dir.join("node_modules").join("@scope").join("my-mcp");
        fs::create_dir_all(scoped.join("bin")).unwrap();
        fs::write(scoped.join("package.json"), r#"{"name":"@scope/my-mcp","version":"1.2.0"}"#).unwrap();
        let nested_bin = scoped.join("bin").join("cli.js");
        assert_eq!(
            extract_npm_package_dir(&nested_bin.to_string_lossy()),
            Some(scoped.clone())
        );

        let meta = "Metadata-Version: 2.3\nName: comfy-mcp\nVersion: 0.10.0\nSummary: test\n\nBody";
        assert_eq!(
            parse_python_metadata_name_version(meta),
            Some(("comfy-mcp".to_string(), "0.10.0".to_string()))
        );

        // 5. SQLite 24h update radar cache roundtrip & invalidation
        let db = Database::open_in_memory().unwrap();
        assert!(get_cached_ai_update_radar(&db).is_none());
        let sample = AiUpdateRadarReport {
            checked_at: chrono::Utc::now().to_rfc3339(),
            from_cache: false,
            duration_ms: 420,
            total_outdated: 2,
            plugins_outdated: 1,
            mcps_outdated: 1,
            skills_outdated: 0,
            marketplaces: vec![],
            plugins: vec![],
            mcps: vec![],
            skills: vec![],
            local_only_skills_count: 78,
            warnings: vec![],
        };
        db.set_setting(
            "ai_update_radar_cache",
            &serde_json::to_string(&sample).unwrap(),
        )
        .unwrap();
        let loaded = get_cached_ai_update_radar(&db).expect("cached report must load");
        assert!(loaded.from_cache);
        assert_eq!(loaded.total_outdated, 2);
        assert_eq!(loaded.local_only_skills_count, 78);

        invalidate_ai_update_radar_cache(&db);
        assert!(get_cached_ai_update_radar(&db).is_none());

        // 6. Zero-network local GlobalAiAssetsInventory across Claude/AGY MCPs + CC-Switch skills DB
        use ai_project_manager_lib::ai_updates::get_global_ai_assets_inventory_at;
        use rusqlite::Connection;
        let fake_home = dir.join("home");
        fs::create_dir_all(fake_home.join(".gemini").join("config")).unwrap();
        fs::create_dir_all(fake_home.join(".cc-switch")).unwrap();
        fs::write(
            fake_home.join(".claude.json"),
            r#"{"mcpServers":{"context7":{"type":"http","url":"https://mcp.context7.com/mcp"},"blender":{"command":"uvx","args":["mcp-for-blender"]}}}"#,
        )
        .unwrap();
        fs::write(
            fake_home.join(".gemini").join("config").join("mcp_config.json"),
            r#"{"mcpServers":{"context7":{"serverUrl":"https://mcp.context7.com/mcp"}}}"#,
        )
        .unwrap();
        {
            let cc_db = Connection::open(fake_home.join(".cc-switch").join("cc-switch.db")).unwrap();
            cc_db
                .execute_batch(
                    "CREATE TABLE skills (
                        name TEXT, description TEXT, directory TEXT,
                        repo_owner TEXT, repo_name TEXT, repo_branch TEXT,
                        installed_at INTEGER, updated_at INTEGER,
                        enabled_claude INTEGER, enabled_codex INTEGER, enabled_agy INTEGER, enabled_gemini INTEGER
                    );
                    INSERT INTO skills VALUES ('obsidian-cli','Obsidian CLI','obsidian-cli','kepano','obsidian-skills','main',1795000000,0,1,1,1,0);
                    INSERT INTO skills VALUES ('my-local-skill','Custom','my-local-skill','','','',1795000000,0,1,0,1,0);",
                )
                .unwrap();
        }
        let inv = get_global_ai_assets_inventory_at(&fake_home, None);
        assert_eq!(inv.total_skills, 2);
        assert_eq!(inv.repo_backed_skills_count, 1);
        assert_eq!(inv.local_only_skills_count, 1);
        assert_eq!(inv.engine_skill_counts.get("Claude").copied(), Some(2));
        assert_eq!(inv.engine_skill_counts.get("Codex").copied(), Some(1));
        let ctx7 = inv.mcps.iter().find(|m| m.name == "context7").expect("context7 deduplicated");
        assert!(ctx7.engines.contains(&"Claude".to_string()));
        assert!(ctx7.engines.contains(&"AGY".to_string()));
        assert_eq!(ctx7.status, "remote_managed");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_t3_thread_action_delete_dry_run_respects_safety_guards() {
        use crate::cmd_t3::handle_t3;
        use crate::common::ParsedArgs;
        use ai_project_manager_lib::t3code::{self, T3ThreadBatchRequest};
        use rusqlite::Connection;
        use std::fs;

        let dir = std::env::temp_dir().join(format!(
            "aipm_t3_delete_test_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let userdata = dir.join("userdata");
        fs::create_dir_all(&userdata).unwrap();
        let proj_dir = dir.join("demo_repo");
        fs::create_dir_all(&proj_dir).unwrap();

        let state_db = userdata.join("statev2.sqlite");
        {
            let conn = Connection::open(&state_db).unwrap();
            conn.execute_batch(
                r#"
                CREATE TABLE projection_projects (
                    project_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    workspace_root TEXT NOT NULL,
                    scripts_json TEXT NOT NULL DEFAULT '[]',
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
                    runtime_mode TEXT NOT NULL DEFAULT 'full-access',
                    interaction_mode TEXT NOT NULL DEFAULT 'default',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    archived_at TEXT,
                    deleted_at TEXT,
                    payload_json TEXT NOT NULL DEFAULT '{}'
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
                "#,
            )
            .unwrap();
            conn.execute(
                "INSERT INTO projection_projects (project_id, title, workspace_root, created_at, updated_at)
                 VALUES ('p1', 'Demo', ?1, '2026-12-01T00:00:00Z', '2026-12-20T00:00:00Z')",
                [proj_dir.to_string_lossy().to_string()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO orchestration_v2_projection_threads
                 (thread_id, project_id, title, default_provider, created_at, updated_at, payload_json)
                 VALUES
                 ('th-normal', 'p1', '一次性杂问', 'antigravity', '2026-12-19T00:00:00Z', '2026-12-19T01:00:00Z', '{}'),
                 ('th-running', 'p1', '正在运行', 'antigravity', '2026-12-20T00:00:00Z', '2026-12-20T01:00:00Z', '{}'),
                 ('th-pinned', 'p1', '已置顶', 'antigravity', '2026-12-18T00:00:00Z', '2026-12-18T01:00:00Z', '{\"pinnedAt\":\"2026-12-18T02:00:00Z\"}')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status)
                 VALUES ('r1', 'th-normal', 1, 'completed'), ('r2', 'th-running', 1, 'running')",
                [],
            )
            .unwrap();
        }

        let db = Database::open_in_memory().unwrap();
        let projects = db.list_projects().unwrap();
        let home_str = dir.to_string_lossy().to_string();

        // 1. CLI handler accepts `delete --dry-run` without error
        let raw_args: Vec<String> = vec![
            "delete".into(),
            "--ids".into(),
            "th-normal,th-running,th-pinned".into(),
            "--dry-run".into(),
            "--t3-home".into(),
            home_str.clone(),
        ];
        let parsed = ParsedArgs::parse(&raw_args);
        handle_t3(&db, "thread-action", &parsed, true).expect("CLI must accept thread-action delete");

        // 2. Direct batch report asserts running & pinned are skipped and normal is planned
        let req = T3ThreadBatchRequest {
            home_override: Some(home_str),
            thread_ids: vec![
                "th-normal".into(),
                "th-running".into(),
                "th-pinned".into(),
            ],
            action: "delete".into(),
            skip_running: true,
            skip_pinned: true,
            dry_run: true,
            text_arg: None,
            replace_with: None,
        };
        let rep = t3code::run_t3_thread_batch(None, &req, &projects).unwrap();
        assert_eq!(rep.succeeded, 1);
        assert_eq!(rep.skipped, 2);
        assert_eq!(rep.failed, 0);

        let _ = fs::remove_dir_all(&dir);
    }
}
