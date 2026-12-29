use rusqlite::{params, Connection};
use serde_json::Value;
use std::fs;
use std::path::Path;
use std::process::{Command, Output};
use tempfile::TempDir;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn run_aipm(args: &[&str], cwd: Option<&Path>, env_pairs: &[(&str, &str)]) -> Output {
    let bin = env!("CARGO_BIN_EXE_aipm");
    let mut cmd = Command::new(bin);
    cmd.args(args);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    for (k, v) in env_pairs {
        cmd.env(k, v);
    }
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.output().expect("aipm binary should execute")
}

fn parse_stdout_json(out: &Output) -> Value {
    let text = String::from_utf8_lossy(&out.stdout);
    serde_json::from_str(&text).unwrap_or_else(|e| {
        panic!(
            "expected valid JSON on stdout, got error: {e}\nstdout:\n{text}\nstderr:\n{}",
            String::from_utf8_lossy(&out.stderr)
        )
    })
}

fn seed_isolated_t3_home(t3_home: &Path, project_path: &str) {
    let userdata = t3_home.join("userdata");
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
        CREATE TABLE orchestration_v2_projection_messages (
            message_id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            role TEXT NOT NULL,
            created_at TEXT NOT NULL,
            payload_json TEXT NOT NULL
        );
        "#,
    )
    .unwrap();
    conn.execute(
        "INSERT INTO projection_projects VALUES (
            't3_p1', 'Contract Repo', ?1, '[]',
            '2026-01-01T00:00:00Z', '2099-01-01T00:00:00Z', NULL,
            NULL, 'local', 0, '2099-01-01T00:00:00Z', NULL, '[]'
        )",
        params![project_path],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO orchestration_v2_projection_threads VALUES (
            't3_th1', 't3_p1', 'Active Contract Thread', 'claudeAgent', 'full-access', 'default',
            '2026-01-01T00:00:00Z', '2026-06-01T00:00:00Z', NULL, NULL, '{}'
        )",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO orchestration_v2_projection_messages VALUES (
            't3_m1', 't3_th1', 'assistant', '2026-06-01T00:00:00Z',
            '{\"text\":\"Implemented QuantumPhoenixToken caching layer cleanly\"}'
        )",
        [],
    )
    .unwrap();
}

#[test]
fn help_and_version_flags_exit_zero() {
    for args in [
        vec!["--help"],
        vec!["--version"],
        vec!["project", "--help"],
        vec!["todo", "--help"],
        vec!["t3", "--help"],
        vec!["cli", "--help"],
        vec!["search", "--help"],
        vec!["ai", "--help"],
        vec!["doctor", "--help"],
        vec!["backup", "--help"],
        vec!["report", "--help"],
    ] {
        let out = run_aipm(&args, None, &[]);
        assert!(
            out.status.success(),
            "aipm {:?} failed: stderr={}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        assert!(
            !String::from_utf8_lossy(&out.stdout).trim().is_empty(),
            "aipm {:?} should print non-empty help/version",
            args
        );
    }
}

#[test]
fn project_todo_log_lifecycle_and_cwd_resolution_json_contract() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("isolated.db");
    let db_str = db_path.to_string_lossy().to_string();
    let t3_home = tmp.path().join("empty_t3");
    fs::create_dir_all(&t3_home).unwrap();
    let t3_str = t3_home.to_string_lossy().to_string();

    let repo_dir = tmp.path().join("contract-demo");
    fs::create_dir_all(&repo_dir).unwrap();
    let sentinel = repo_dir.join("keep.txt");
    fs::write(&sentinel, "precious").unwrap();
    let repo_str = repo_dir.to_string_lossy().to_string();

    let envs = [("AI_PM_DB_PATH", db_str.as_str()), ("T3CODE_HOME", t3_str.as_str())];

    // 1. Add project
    let add_out = run_aipm(
        &["project", "add", &repo_str, "--stage", "active", "--json"],
        None,
        &envs,
    );
    assert!(add_out.status.success());
    let add_json = parse_stdout_json(&add_out);
    assert_eq!(add_json["ok"], Value::Bool(true));
    let proj_id = add_json["project"]["id"]
        .as_str()
        .expect("project.id must exist")
        .to_string();

    // 2. List active projects
    let list_out = run_aipm(&["project", "list", "--stage", "active", "--json"], None, &envs);
    assert!(list_out.status.success());
    let list_json = parse_stdout_json(&list_out);
    assert_eq!(list_json["ok"], Value::Bool(true));
    assert_eq!(list_json["total"], Value::from(1));

    // 3. Auto-detect project from cwd without passing project target
    let show_out = run_aipm(&["project", "show", "--json"], Some(&repo_dir), &envs);
    assert!(show_out.status.success());
    let show_json = parse_stdout_json(&show_out);
    assert_eq!(show_json["ok"], Value::Bool(true));
    assert_eq!(show_json["project"]["id"], Value::String(proj_id.clone()));

    // 4. Update project priority, pin & group
    let upd_out = run_aipm(
        &[
            "project", "update", &proj_id, "--priority", "high", "--pin", "--group", "Core",
            "--json",
        ],
        None,
        &envs,
    );
    assert!(upd_out.status.success());
    let upd_json = parse_stdout_json(&upd_out);
    assert_eq!(upd_json["ok"], Value::Bool(true));
    assert_eq!(upd_json["project"]["priority"], Value::String("high".into()));
    assert_eq!(upd_json["project"]["isPinned"], Value::Bool(true));
    assert_eq!(upd_json["project"]["groupName"], Value::String("Core".into()));

    // 5. Todo add -> list -> status -> dry-run delete -> real delete
    let todo_add = run_aipm(
        &[
            "todo",
            "add",
            "Verify CLI contract",
            "--kind",
            "bug",
            "--priority",
            "high",
            "--pin",
            "--json",
        ],
        Some(&repo_dir),
        &envs,
    );
    assert!(todo_add.status.success());
    let todo_add_json = parse_stdout_json(&todo_add);
    assert_eq!(todo_add_json["ok"], Value::Bool(true));
    let change_id = todo_add_json["item"]["id"]
        .as_str()
        .expect("item.id must exist")
        .to_string();

    let todo_done = run_aipm(
        &["todo", "status", &change_id, "done", "--json"],
        None,
        &envs,
    );
    assert!(todo_done.status.success());
    let todo_done_json = parse_stdout_json(&todo_done);
    assert_eq!(todo_done_json["item"]["status"], Value::String("done".into()));

    let todo_del_dry = run_aipm(
        &["todo", "delete", &change_id, "--dry-run", "--json"],
        None,
        &envs,
    );
    assert!(todo_del_dry.status.success());
    let todo_del_dry_json = parse_stdout_json(&todo_del_dry);
    assert_eq!(todo_del_dry_json["dryRun"], Value::Bool(true));

    // Confirm item still exists after dry-run
    let todo_list_after_dry = run_aipm(&["todo", "list", "--all", "--json"], Some(&repo_dir), &envs);
    assert!(todo_list_after_dry.status.success());
    let todo_list_json = parse_stdout_json(&todo_list_after_dry);
    assert_eq!(todo_list_json["total"], Value::from(1));

    let todo_del_real = run_aipm(&["todo", "delete", &change_id, "--json"], None, &envs);
    assert!(todo_del_real.status.success());
    let todo_del_json = parse_stdout_json(&todo_del_real);
    assert_eq!(todo_del_json["deletedId"], Value::String(change_id));

    // 6. Progress log add & list
    let log_add = run_aipm(
        &[
            "log",
            "add",
            "Completed contract test",
            "--focus",
            "Phase 2",
            "--json",
        ],
        Some(&repo_dir),
        &envs,
    );
    assert!(log_add.status.success());
    assert_eq!(parse_stdout_json(&log_add)["ok"], Value::Bool(true));

    let log_list = run_aipm(&["log", "list", "--limit", "5", "--json"], Some(&repo_dir), &envs);
    assert!(log_list.status.success());
    assert_eq!(parse_stdout_json(&log_list)["total"], Value::from(1));

    // 7. Project remove dry-run then real remove (must NEVER delete disk files)
    let rm_dry = run_aipm(
        &["project", "remove", &proj_id, "--dry-run", "--json"],
        None,
        &envs,
    );
    assert!(rm_dry.status.success());
    assert_eq!(parse_stdout_json(&rm_dry)["dryRun"], Value::Bool(true));

    let rm_real = run_aipm(&["project", "remove", &proj_id, "--json"], None, &envs);
    assert!(rm_real.status.success());
    let rm_json = parse_stdout_json(&rm_real);
    assert_eq!(rm_json["ok"], Value::Bool(true));
    assert_eq!(rm_json["ignored"], Value::Bool(true));
    assert!(sentinel.is_file(), "aipm project remove must NEVER delete disk files");
}

#[test]
fn t3_subcommands_and_sync_pull_work_against_isolated_t3_home() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("t3_contract.db");
    let db_str = db_path.to_string_lossy().to_string();
    let t3_home = tmp.path().join("t3_home");
    let repo_dir = tmp.path().join("t3-repo");
    fs::create_dir_all(&repo_dir).unwrap();
    let repo_str = repo_dir.to_string_lossy().to_string();

    seed_isolated_t3_home(&t3_home, &repo_str);
    let t3_str = t3_home.to_string_lossy().to_string();

    // Register project via --db flag directly
    let add_out = run_aipm(
        &[
            "project",
            "add",
            &repo_str,
            "--stage",
            "active",
            "--db",
            &db_str,
            "--json",
        ],
        None,
        &[],
    );
    assert!(add_out.status.success());

    // t3 status / projects / threads using --t3-home
    let status_out = run_aipm(
        &["t3", "status", "--db", &db_str, "--t3-home", &t3_str, "--json"],
        None,
        &[],
    );
    assert!(status_out.status.success());
    let status_json = parse_stdout_json(&status_out);
    assert_eq!(status_json["ok"], Value::Bool(true));
    assert_eq!(status_json["totalProjects"], Value::from(1));
    assert_eq!(status_json["totalThreads"], Value::from(1));

    let threads_out = run_aipm(
        &[
            "t3",
            "threads",
            "--status",
            "active",
            "--db",
            &db_str,
            "--t3-home",
            &t3_str,
            "--json",
        ],
        None,
        &[],
    );
    assert!(threads_out.status.success());
    let threads_json = parse_stdout_json(&threads_out);
    assert_eq!(threads_json["ok"], Value::Bool(true));
    assert_eq!(threads_json["total"], Value::from(1));

    // sync --pull --dry-run must detect pinned change from T3 without mutating DB
    let pull_out = run_aipm(
        &[
            "sync",
            "--pull",
            "--dry-run",
            "--db",
            &db_str,
            "--t3-home",
            &t3_str,
            "--json",
        ],
        None,
        &[],
    );
    assert!(pull_out.status.success());
    let pull_json = parse_stdout_json(&pull_out);
    assert_eq!(pull_json["ok"], Value::Bool(true));
}

#[test]
fn invalid_inputs_return_nonzero_and_structured_json_errors() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("err_contract.db");
    let db_str = db_path.to_string_lossy().to_string();

    let bogus_repo = tmp.path().join("bogus-stage-repo");
    fs::create_dir_all(&bogus_repo).unwrap();
    let bogus_str = bogus_repo.to_string_lossy().to_string();

    for args in [
        vec!["nonexistent-module", "--db", &db_str, "--json"],
        vec!["project", "show", "definitely-no-such-project-999", "--db", &db_str, "--json"],
        vec!["project", "add", &bogus_str, "--stage", "bogus_stage", "--db", &db_str, "--json"],
    ] {
        let out = run_aipm(&args, None, &[]);
        assert!(
            !out.status.success(),
            "aipm {:?} should exit non-zero",
            args
        );
        let j = parse_stdout_json(&out);
        assert_eq!(j["ok"], Value::Bool(false));
        assert!(
            j["error"].as_str().map(|s| !s.is_empty()).unwrap_or(false),
            "error payload must include non-empty error string: {j}"
        );
    }
}

#[test]
fn phase2_search_ai_doctor_cli_backup_and_report_contracts() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("phase2.db");
    let db_str = db_path.to_string_lossy().to_string();
    let db2_path = tmp.path().join("phase2_restored.db");
    let db2_str = db2_path.to_string_lossy().to_string();
    let t3_home = tmp.path().join("t3_home");
    let codex_home = tmp.path().join("codex_home");
    fs::create_dir_all(&codex_home).unwrap();
    fs::write(
        codex_home.join("config.toml"),
        "[mcp_servers.ai-project-manager]\ncommand = \"ai-pm-mcp.exe\"\n",
    )
    .unwrap();

    let repo_dir = tmp.path().join("phase2-repo");
    let skill_dir = repo_dir.join(".claude").join("skills").join("demo-skill");
    fs::create_dir_all(&skill_dir).unwrap();
    fs::write(repo_dir.join("AGENTS.md"), "# Agent Rules\n").unwrap();
    fs::write(
        skill_dir.join("SKILL.md"),
        "---\nname: demo-skill\ndescription: demo\n---\n# Demo\n",
    )
    .unwrap();
    let repo_str = repo_dir.to_string_lossy().to_string();

    seed_isolated_t3_home(&t3_home, &repo_str);
    let t3_str = t3_home.to_string_lossy().to_string();
    let codex_str = codex_home.to_string_lossy().to_string();
    let envs = [
        ("AI_PM_DB_PATH", db_str.as_str()),
        ("T3CODE_HOME", t3_str.as_str()),
        ("CODEX_HOME", codex_str.as_str()),
    ];

    // Seed project + progress + completed todo
    let add_out = run_aipm(
        &["project", "add", &repo_str, "--stage", "active", "--json"],
        None,
        &envs,
    );
    assert!(add_out.status.success());

    let log_out = run_aipm(
        &["log", "add", "Shipped Phase 2 CLI commands", "--json"],
        Some(&repo_dir),
        &envs,
    );
    assert!(log_out.status.success());

    // 1. aipm search (T3 engine isolated)
    let search_out = run_aipm(
        &[
            "search",
            "QuantumPhoenixToken",
            "--engine",
            "t3",
            "--project",
            &repo_str,
            "--json",
        ],
        None,
        &envs,
    );
    assert!(search_out.status.success());
    let search_json = parse_stdout_json(&search_out);
    assert_eq!(search_json["ok"], Value::Bool(true));
    assert_eq!(search_json["totalHits"], Value::from(1));
    assert_eq!(search_json["t3Hits"][0]["threadId"], Value::String("t3_th1".into()));

    // The CLI has no watcher or Enter step. A short, body-only term must work directly.
    let conn = Connection::open(t3_home.join("userdata/statev2.sqlite")).unwrap();
    conn.execute("UPDATE orchestration_v2_projection_messages SET created_at=datetime('now')", []).unwrap();
    drop(conn);
    let short = run_aipm(&["search", "Qu", "--engine", "t3", "--json"], None, &envs);
    assert!(short.status.success());
    let short = parse_stdout_json(&short);
    assert_eq!(short["t3Hits"][0]["threadId"], "t3_th1");
    assert_eq!(short["totalHits"], 1);
    assert_eq!(short["totalIndexed"], 0);
    assert_eq!(short["newlyIndexed"], 0);

    let bad_engine = run_aipm(&["search", "foo", "--engine", "invalid", "--json"], None, &envs);
    assert!(!bad_engine.status.success());
    assert_eq!(parse_stdout_json(&bad_engine)["ok"], Value::Bool(false));

    // 2. aipm ai profile (Claude + Codex)
    let ai_claude = run_aipm(
        &["ai", "profile", "--engine", "claude", "--json"],
        Some(&repo_dir),
        &envs,
    );
    assert!(ai_claude.status.success());
    let ai_claude_json = parse_stdout_json(&ai_claude);
    assert_eq!(ai_claude_json["ok"], Value::Bool(true));
    let proj_skills = ai_claude_json["claude"]["projectSkills"]
        .as_array()
        .expect("projectSkills array");
    assert!(proj_skills.iter().any(|s| s["name"] == "demo-skill"));

    let ai_codex = run_aipm(
        &["ai", "profile", "--engine", "codex", "--json"],
        Some(&repo_dir),
        &envs,
    );
    assert!(ai_codex.status.success());
    let ai_codex_json = parse_stdout_json(&ai_codex);
    assert_eq!(ai_codex_json["ok"], Value::Bool(true));
    assert_eq!(ai_codex_json["codex"]["hasAgentsMd"], Value::Bool(true));

    // 3. aipm cli bind -> list -> unbind
    let bind_out = run_aipm(
        &[
            "cli",
            "bind",
            "phase2-tool",
            "--install",
            "cargo install --path .",
            "--skill",
            "demo-skill",
            "--json",
        ],
        Some(&repo_dir),
        &envs,
    );
    assert!(bind_out.status.success());
    let bind_json = parse_stdout_json(&bind_out);
    assert_eq!(bind_json["ok"], Value::Bool(true));
    assert_eq!(
        bind_json["companionCli"]["command"],
        Value::String("phase2-tool".into())
    );

    let cli_list = run_aipm(&["cli", "list", "--json"], None, &envs);
    assert!(cli_list.status.success());
    let cli_list_json = parse_stdout_json(&cli_list);
    assert_eq!(
        cli_list_json["overview"]["projectClis"][0]["config"]["command"],
        Value::String("phase2-tool".into())
    );

    let unbind_out = run_aipm(&["cli", "unbind", "--json"], Some(&repo_dir), &envs);
    assert!(unbind_out.status.success());
    assert!(parse_stdout_json(&unbind_out)["companionCli"].is_null());

    // 4. aipm doctor detects legacy Codex MCP entry in isolated CODEX_HOME
    let doc_out = run_aipm(&["doctor", "--json"], None, &envs);
    assert!(doc_out.status.success());
    let doc_json = parse_stdout_json(&doc_out);
    assert_eq!(doc_json["ok"], Value::Bool(true));
    assert_eq!(doc_json["database"]["projectCount"], Value::from(1));
    assert_eq!(
        doc_json["engines"]["codex"]["legacyMcpRegistered"],
        Value::Bool(true)
    );
    assert!(doc_json["legacyMcp"]["engines"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v == "codex"));

    // 5. aipm backup export -> dry-run import -> real import into fresh DB
    let backup_file = tmp.path().join("export").join("snapshot.json");
    let backup_str = backup_file.to_string_lossy().to_string();
    let exp_out = run_aipm(&["backup", "export", &backup_str, "--json"], None, &envs);
    assert!(exp_out.status.success());
    let exp_json = parse_stdout_json(&exp_out);
    assert_eq!(exp_json["ok"], Value::Bool(true));
    assert_eq!(exp_json["counts"]["projects"], Value::from(1));
    assert!(backup_file.is_file());

    let imp_dry = run_aipm(
        &["backup", "import", &backup_str, "--dry-run", "--db", &db2_str, "--json"],
        None,
        &[],
    );
    assert!(imp_dry.status.success());
    assert_eq!(parse_stdout_json(&imp_dry)["dryRun"], Value::Bool(true));
    let list_before_imp = run_aipm(&["project", "list", "--db", &db2_str, "--json"], None, &[]);
    assert_eq!(parse_stdout_json(&list_before_imp)["total"], Value::from(0));

    let imp_real = run_aipm(
        &["backup", "import", &backup_str, "--db", &db2_str, "--json"],
        None,
        &[],
    );
    assert!(imp_real.status.success());
    let list_after_imp = run_aipm(&["project", "list", "--db", &db2_str, "--json"], None, &[]);
    assert_eq!(parse_stdout_json(&list_after_imp)["total"], Value::from(1));

    // 6. aipm report -> markdown output file
    let report_file = tmp.path().join("weekly.md");
    let report_str = report_file.to_string_lossy().to_string();
    let rep_out = run_aipm(
        &["report", "--days", "7", "--output", &report_str, "--json"],
        None,
        &envs,
    );
    assert!(rep_out.status.success());
    let rep_json = parse_stdout_json(&rep_out);
    assert_eq!(rep_json["ok"], Value::Bool(true));
    assert_eq!(rep_json["report"]["totalProgressEntries"], Value::from(1));
    let md_disk = fs::read_to_string(&report_file).unwrap();
    assert!(md_disk.contains("工作量复盘") || md_disk.contains("阶段工作复盘"));
    assert!(md_disk.contains("Shipped Phase 2 CLI commands"));
}

#[test]
fn doctor_clean_legacy_mcp_supports_dry_run_and_atomic_backup_across_three_engines() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("legacy_clean.db");
    let db_str = db_path.to_string_lossy().to_string();

    let claude_json = tmp.path().join("claude.json");
    let agy_json = tmp.path().join("mcp_config.json");
    let codex_home = tmp.path().join("codex_home");
    fs::create_dir_all(&codex_home).unwrap();
    let codex_toml = codex_home.join("config.toml");

    fs::write(
        &claude_json,
        r#"{
  "mcpServers": {
    "ai-project-manager": { "command": "ai-pm-mcp.exe", "args": [] },
    "keep-me": { "command": "node", "args": ["keep.js"] }
  },
  "projects": {}
}"#,
    )
    .unwrap();

    fs::write(
        &agy_json,
        r#"{
  "mcpServers": {
    "ai-project-manager": { "command": "ai-pm-mcp.exe", "args": [] },
    "context7": { "command": "npx", "args": ["-y", "@upstash/context7-mcp"] }
  }
}"#,
    )
    .unwrap();

    fs::write(
        &codex_toml,
        r#"# Preserve this comment
model = "gpt-5.4"

[mcp_servers.keep_codex]
command = "node"

[mcp_servers.ai-project-manager]
command = "ai-pm-mcp.exe"
"#,
    )
    .unwrap();

    let claude_str = claude_json.to_string_lossy().to_string();
    let agy_str = agy_json.to_string_lossy().to_string();
    let codex_str = codex_home.to_string_lossy().to_string();
    let t3_home = tmp.path().join("isolated-t3");
    let t3_settings = t3_home.join("userdata/settings.json");
    fs::create_dir_all(t3_settings.parent().unwrap()).unwrap();
    let legacy = r#"{"mcpServers":{"ai-project-manager":{"transport":{"command":"ai-pm-mcp.exe"}}}}"#;
    fs::write(&t3_settings, legacy).unwrap();
    let envs = [
        ("AI_PM_DB_PATH", db_str.as_str()),
        ("CODEX_HOME", codex_str.as_str()),
        ("T3CODE_HOME", t3_home.to_str().unwrap()),
    ];

    // 1. Dry-run reports all four engines without contacting T3 or creating a backup.
    let dry_out = run_aipm(
        &[
            "doctor",
            "--clean-legacy-mcp",
            "--dry-run",
            "--claude-json",
            &claude_str,
            "--agy-mcp-json",
            &agy_str,
            "--json",
        ],
        None,
        &envs,
    );
    assert!(dry_out.status.success());
    let dry_json = parse_stdout_json(&dry_out);
    assert_eq!(dry_json["ok"], Value::Bool(true));
    assert_eq!(dry_json["dryRun"], Value::Bool(true));
    assert_eq!(dry_json["pendingCount"], Value::from(4));
    assert_eq!(fs::read_to_string(&t3_settings).unwrap(), legacy);
    assert!(!t3_settings.with_file_name("settings.json.ai-pm.bak").exists());
    // A custom server with the same name must survive the real cleanup.
    let custom = r#"{"mcpServers":{"ai-project-manager":{"transport":{"command":"node"}}}}"#;
    fs::write(&t3_settings, custom).unwrap();
    assert!(!tmp.path().join("claude.json.ai-pm.bak").exists());
    assert!(!tmp.path().join("mcp_config.json.ai-pm.bak").exists());
    assert!(!codex_home.join("config.toml.ai-pm.bak").exists());

    // 2. Real cleanup removes ai-project-manager across all 3 engines, preserves sibling MCPs & comments, and creates backups
    let clean_out = run_aipm(
        &[
            "doctor",
            "--clean-legacy-mcp",
            "--claude-json",
            &claude_str,
            "--agy-mcp-json",
            &agy_str,
            "--json",
        ],
        None,
        &envs,
    );
    assert!(clean_out.status.success());
    let clean_json = parse_stdout_json(&clean_out);
    assert_eq!(clean_json["ok"], Value::Bool(true));
    assert_eq!(clean_json["cleanedCount"], Value::from(3));
    assert_eq!(fs::read_to_string(&t3_settings).unwrap(), custom);

    assert!(tmp.path().join("claude.json.ai-pm.bak").is_file());
    assert!(tmp.path().join("mcp_config.json.ai-pm.bak").is_file());
    assert!(codex_home.join("config.toml.ai-pm.bak").is_file());

    let claude_after: Value = serde_json::from_str(&fs::read_to_string(&claude_json).unwrap()).unwrap();
    assert!(claude_after["mcpServers"].get("ai-project-manager").is_none());
    assert!(claude_after["mcpServers"].get("keep-me").is_some());

    let agy_after: Value = serde_json::from_str(&fs::read_to_string(&agy_json).unwrap()).unwrap();
    assert!(agy_after["mcpServers"].get("ai-project-manager").is_none());
    assert!(agy_after["mcpServers"].get("context7").is_some());

    let codex_after = fs::read_to_string(&codex_toml).unwrap();
    assert!(codex_after.contains("# Preserve this comment"));
    assert!(codex_after.contains("[mcp_servers.keep_codex]"));
    assert!(!codex_after.contains("ai-project-manager"));

    // 3. Re-running cleanup is an idempotent no-op
    let second_out = run_aipm(
        &[
            "doctor",
            "--clean-legacy-mcp",
            "--claude-json",
            &claude_str,
            "--agy-mcp-json",
            &agy_str,
            "--json",
        ],
        None,
        &envs,
    );
    assert!(second_out.status.success());
    assert_eq!(parse_stdout_json(&second_out)["cleanedCount"], Value::from(0));
}

#[test]
fn p1_07_p1_08_p1_09_p1_12_p2_08_cli_safety_contracts_and_binary_health() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("safety_contract.db");
    let db_str = db_path.to_string_lossy().to_string();
    let envs = [("AI_PM_DB_PATH", db_str.as_str())];

    // P2-08: Built debug CLI binary must never be clobbered by a 0-byte release placeholder
    let bin_path = Path::new(env!("CARGO_BIN_EXE_aipm"));
    let bin_len = fs::metadata(bin_path).expect("aipm bin must exist").len();
    assert!(
        bin_len > 100_000,
        "debug aipm binary unexpectedly small ({bin_len} bytes); build.rs must never clobber it"
    );
    let ver_out = run_aipm(&["--version"], None, &[]);
    assert!(ver_out.status.success());
    assert!(String::from_utf8_lossy(&ver_out.stdout).contains(env!("CARGO_PKG_VERSION")));

    // P1-12: Help reflects 5 engines (including orca) and writable orca commands
    let archive_help = run_aipm(&["archive", "--help"], None, &[]);
    assert!(archive_help.status.success());
    assert!(String::from_utf8_lossy(&archive_help.stdout).contains("orca"));

    let orca_help = run_aipm(&["orca", "--help"], None, &[]);
    assert!(orca_help.status.success());
    let orca_help_text = String::from_utf8_lossy(&orca_help.stdout);
    assert!(orca_help_text.contains("sync") && orca_help_text.contains("cleanup"));

    // Seed two active projects sharing folder name `alpha` + one `alpha-beta`
    let dir_a1 = tmp.path().join("one").join("alpha");
    let dir_a2 = tmp.path().join("two").join("alpha");
    let dir_ab = tmp.path().join("three").join("alpha-beta");
    fs::create_dir_all(&dir_a1).unwrap();
    fs::create_dir_all(&dir_a2).unwrap();
    fs::create_dir_all(&dir_ab).unwrap();

    let mut ids = Vec::new();
    for d in [&dir_a1, &dir_a2, &dir_ab] {
        let out = run_aipm(
            &["project", "add", &d.to_string_lossy(), "--stage", "active", "--json"],
            None,
            &envs,
        );
        assert!(out.status.success());
        ids.push(parse_stdout_json(&out)["project"]["id"].as_str().unwrap().to_string());
    }
    let add_todo = run_aipm(
        &["todo", "add", "Keep count", "--project", &ids[0], "--json"],
        None,
        &envs,
    );
    assert!(add_todo.status.success());

    // P1-08: Missing/empty batch filter flags and unknown flags MUST fail instead of expanding to all active projects
    for bad_args in [
        vec!["batch", "run", "--projects", "--cmd", "echo ok", "--dry-run", "--json"],
        vec!["batch", "run", "--projects", "", "--cmd", "echo ok", "--dry-run", "--json"],
        vec!["batch", "run", "--projects", ",", "--cmd", "echo ok", "--dry-run", "--json"],
        vec!["batch", "run", "--stage", "--cmd", "echo ok", "--dry-run", "--json"],
        vec!["batch", "run", "--group", "", "--cmd", "echo ok", "--dry-run", "--json"],
        vec!["batch", "run", "-projects", "missing", "--cmd", "echo ok", "--dry-run", "--json"],
        vec!["batch", "run", "--command", "echo ok", "extra", "--dry-run", "--json"],
        vec!["batch", "run", "--bogus-flag", "x", "--cmd", "echo ok", "--dry-run", "--json"],
    ] {
        let out = run_aipm(&bad_args, None, &envs);
        assert!(
            !out.status.success(),
            "batch run with invalid filter {:?} MUST fail instead of expanding to all projects",
            bad_args
        );
        let j = parse_stdout_json(&out);
        assert_eq!(j["ok"], Value::Bool(false));
    }

    // Valid unfiltered batch run still targets all 3 active projects in dry-run
    let ok_batch = run_aipm(
        &["batch", "run", "--cmd", "echo ok", "--dry-run", "--json"],
        None,
        &envs,
    );
    assert!(ok_batch.status.success());
    assert_eq!(parse_stdout_json(&ok_batch)["report"]["total"], Value::from(3));

    // P1-09: `project remove` rejects ambiguous duplicate names (listing candidates) and rejects substrings
    let ambig = run_aipm(&["project", "remove", "alpha", "--dry-run", "--json"], None, &envs);
    assert!(!ambig.status.success(), "ambiguous duplicate name must be rejected");
    let ambig_err = parse_stdout_json(&ambig)["error"].as_str().unwrap_or("").to_string();
    assert!(
        ambig_err.contains(&ids[0]) && ambig_err.contains(&ids[1]),
        "ambiguous remove error must list candidate IDs: {ambig_err}"
    );

    let substr = run_aipm(&["project", "remove", "alpha-b", "--dry-run", "--json"], None, &envs);
    assert!(!substr.status.success(), "substring match must be rejected in project remove");

    // Exact ID works and dry-run reports cascade counts
    let exact = run_aipm(&["project", "remove", &ids[0], "--dry-run", "--json"], None, &envs);
    assert!(exact.status.success());
    let exact_j = parse_stdout_json(&exact);
    assert_eq!(exact_j["changeItems"], Value::from(1));

    // P1-07: Future backup version 999 rejected identically in both dry-run and real import
    let export_file = tmp.path().join("export_v999.json");
    let exp_out = run_aipm(
        &["backup", "export", &export_file.to_string_lossy(), "--json"],
        None,
        &envs,
    );
    assert!(exp_out.status.success());
    let mut payload: Value =
        serde_json::from_str(&fs::read_to_string(&export_file).unwrap()).unwrap();
    let mut duplicate = payload.clone();
    duplicate["orcaArchivedSessions"] = serde_json::json!([
        {"sessionId":"dup", "archivedAt":"2026-12-29"},
        {"sessionId":"dup", "archivedAt":"2026-12-28"}
    ]);
    fs::write(&export_file, duplicate.to_string()).unwrap();
    let mut errors = Vec::new();
    for dry in [true, false] {
        let path = export_file.to_string_lossy();
        let mut args = vec!["backup", "import", path.as_ref(), "--json"];
        if dry {
            args.push("--dry-run");
        }
        let out = run_aipm(&args, None, &envs);
        assert!(!out.status.success());
        errors.push(parse_stdout_json(&out)["error"].as_str().unwrap().to_owned());
    }
    assert!(errors[0].contains("sessionId"));
    assert_eq!(errors[0], errors[1]);

    payload["version"] = Value::from(999);
    fs::write(&export_file, serde_json::to_string_pretty(&payload).unwrap()).unwrap();

    let dry_imp = run_aipm(
        &["backup", "import", &export_file.to_string_lossy(), "--dry-run", "--json"],
        None,
        &envs,
    );
    let real_imp = run_aipm(
        &["backup", "import", &export_file.to_string_lossy(), "--json"],
        None,
        &envs,
    );
    assert!(!dry_imp.status.success(), "dry-run must reject version 999");
    assert!(!real_imp.status.success(), "real import must reject version 999");
    assert_eq!(
        parse_stdout_json(&dry_imp)["error"],
        parse_stdout_json(&real_imp)["error"],
        "dry-run and real import must return identical schema validation errors"
    );
}

#[test]
fn preset_listing_and_dry_run_are_isolated_and_explain_skips() {
    use ai_project_manager_lib::{db::Database, models::SaveAiPresetInput};
    let tmp = TempDir::new().unwrap();
    let home = tmp.path();
    let repo = home.join("repo");
    let db_path = home.join("test.db");
    let codex = home.join(".codex");
    fs::create_dir_all(&repo).unwrap();
    fs::write(repo.join(".mcp.json"),r#"{"mcpServers":{"ok":{"command":"node","env":{"KEY":"secret-fixture"}},"sse":{"type":"SSE","url":"https://example.org"}}}"#).unwrap();
    let db = Database::open(&db_path).unwrap();
    let project = db
        .upsert_discovered_project(repo.to_str().unwrap(), true)
        .unwrap();
    let preset=db.save_ai_preset(serde_json::from_value::<SaveAiPresetInput>(serde_json::json!({
        "name":"Test","payload":{"includeMcp":true,"enabledLocalMcps":["ok"],"agyMcps":["ok","sse","missing"],"codexMcps":["ok","sse","missing"]}
    })).unwrap()).unwrap();
    assert!(!serde_json::to_string(&db.list_ai_presets().unwrap())
        .unwrap()
        .contains("secret-fixture"));
    drop(db);
    let envs = [
        ("AI_PM_CONFIG_HOME", home.to_str().unwrap()),
        ("CODEX_HOME", codex.to_str().unwrap()),
        ("AI_PM_DB_PATH", db_path.to_str().unwrap()),
    ];
    let output = run_aipm(&["ai", "presets", "--json"], None, &envs);
    assert!(output.status.success());
    let list = parse_stdout_json(&output);
    assert_eq!(list["presets"].as_array().unwrap().len(), 4);
    assert_eq!(list["presets"][3]["mcpCounts"]["codex"], 3);
    let before = fs::read(&db_path).unwrap();
    let output = run_aipm(
        &[
            "ai",
            "apply-preset",
            &project.id,
            "--preset",
            "Test",
            "--dry-run",
            "--json",
        ],
        None,
        &envs,
    );
    let report = parse_stdout_json(&output);
    assert!(output.status.success(), "{report}");
    assert_eq!(report["dryRun"], true);
    assert_eq!(report["mode"], "merge");
    assert_eq!(report["presetId"], preset.id);
    assert_eq!(report["engines"]["codex"]["unsupportedSse"], 1);
    assert_eq!(report["engines"]["agy"]["missingSource"], 1);
    assert_eq!(report["engines"]["claude"]["applied"], 1);
    assert!(!report.to_string().contains("secret-fixture"));
    assert_eq!(fs::read(&db_path).unwrap(), before);
    assert!(
        !home.join(".claude.json").exists() && !home.join(".gemini").exists() && !codex.exists()
    );
    assert_eq!(fs::read_dir(&repo).unwrap().count(), 1);
    let output = run_aipm(
        &[
            "ai",
            "apply-preset",
            &project.id,
            "--preset",
            &preset.id,
            "--engine",
            "agy,codex",
            "--json",
        ],
        None,
        &envs,
    );
    assert!(output.status.success(), "{:?}", parse_stdout_json(&output));
    assert!(repo.join(".codex/config.toml").exists() && repo.join(".agents/plugins").exists());
    assert!(!home.join(".claude.json").exists());
}

#[test]
#[cfg(windows)]
fn orca_sync_previews_and_applies_an_unhide_before_planning_pushes() {
    use ai_project_manager_lib::{db::Database, models::LifecycleStage};
    let tmp = TempDir::new().unwrap();
    let path = tmp.path().join("test.db");
    let db = Database::open(&path).unwrap();
    db.set_setting("enabled_ai_engines", r#"["orca"]"#).unwrap();
    db.set_setting("primary_workbench", "orca").unwrap();
    let p = db.upsert_discovered_project("E:/fixture", true).unwrap();
    let key = "project_orca_sync_baselines";
    let baseline = r#"{"e:\\fixture":{"hidden":true}}"#;
    db.set_setting(key, baseline).unwrap();
    let fake = tmp.path().join("fake.cmd");
    fs::write(
        &fake,
        concat!(
            "@echo off\r\n",
            "if not \"%2\"==\"list\" exit /b 1\r\n",
            "echo {\"ok\":true,\"result\":{\"repos\":[{\"id\":\"r1\",\"path\":\"E:/fixture\",\"isHidden\":false}]}}\r\n"
        ),
    ).unwrap();
    let envs = [
        ("AI_PM_DB_PATH", path.to_str().unwrap()),
        ("ORCA_CLI_COMMAND", fake.to_str().unwrap()),
        ("AI_PM_CONFIG_HOME", tmp.path().to_str().unwrap()),
    ];
    for preview in [true, false] {
        let mut args = vec!["orca", "sync", "--sync-visibility", "--json"];
        if preview {
            args.push("--dry-run");
        }
        let out = run_aipm(&args, Some(tmp.path()), &envs);
        let json = parse_stdout_json(&out);
        assert!(out.status.success() && json["ok"] == true, "{json}");
        assert_eq!(json["report"]["aiPmUpdated"], 1);
        assert_eq!(json["report"]["dryRun"], preview);
        assert!(json["report"]["hidden"].as_array().unwrap().is_empty());
        let current = db.get_project(&p.id).unwrap().unwrap();
        if preview {
            assert_eq!(current.stage, LifecycleStage::Inbox);
            assert_eq!(db.get_setting(key).unwrap().as_deref(), Some(baseline));
        } else {
            assert_eq!(current.stage, LifecycleStage::Active);
        }
    }
}

#[test]
fn project_cli_stage_changes_enqueue_offline_without_touching_orca() {
    use ai_project_manager_lib::db::Database;
    let tmp = TempDir::new().unwrap();
    let path = tmp.path().join("test.db");
    let db = Database::open(&path).unwrap();
    db.set_setting("enabled_ai_engines", r#"["orca"]"#).unwrap();
    db.set_setting("primary_workbench", "orca").unwrap();
    let p = db
        .upsert_discovered_project(tmp.path().to_str().unwrap(), true)
        .unwrap();
    // The fake CLI is an isolated test executable, never an installed Orca.
    let fake = std::env::current_exe().unwrap();
    let envs = [
        ("AI_PM_DB_PATH", path.to_str().unwrap()),
        ("ORCA_CLI_COMMAND", fake.to_str().unwrap()),
        ("AI_PM_CONFIG_HOME", tmp.path().to_str().unwrap()),
    ];
    for args in [
        vec!["project", "set-stage", &p.id, "standby", "--json"],
        vec!["project", "hide", &p.id, "--json"],
        vec!["project", "unhide", &p.id, "--json"],
        vec!["project", "update", &p.id, "--stage", "active", "--json"],
    ] {
        db.set_setting("orca_pending_stage_sync_ids", "[]").unwrap();
        let out = run_aipm(&args, None, &envs);
        assert!(out.status.success(), "{:?}", parse_stdout_json(&out));
        assert_eq!(
            db.get_setting("orca_pending_stage_sync_ids")
                .unwrap()
                .unwrap(),
            serde_json::json!([p.id]).to_string()
        );
    }
}

#[test]
fn doctor_reports_historical_paths_without_repairing_them() {
    let tmp = TempDir::new().unwrap();
    let home = tmp.path();
    let file = home.join("doctor.db");
    let db = ai_project_manager_lib::db::Database::open(&file).unwrap();
    let p = db.upsert_discovered_project("Z:/repo", true).unwrap();
    db.upsert_discovered_project("Z:/other", true).unwrap();
    db.upsert_discovered_project("Z:/Documents/Codex/test", false)
        .unwrap();
    let conn = Connection::open(&file).unwrap();
    conn.execute(
        "UPDATE projects SET path=?1 WHERE id<>?2 AND folder_name='other'",
        params![r"\\?\Z:\repo", p.id],
    )
    .unwrap();
    let before = db
        .list_projects()
        .unwrap()
        .into_iter()
        .map(|p| p.path)
        .collect::<Vec<_>>();
    let fake = std::env::current_exe().unwrap();
    let envs = [
        ("AI_PM_CONFIG_HOME", home.to_str().unwrap()),
        ("AI_PM_DB_PATH", file.to_str().unwrap()),
        ("CODEX_HOME", home.to_str().unwrap()),
        ("ORCA_CLI_COMMAND", fake.to_str().unwrap()),
    ];
    let result = run_aipm(&["doctor", "--json"], None, &envs);
    let report = parse_stdout_json(&result);
    assert!(result.status.success(), "{report}");
    assert_eq!(report["projectPathHygiene"].as_array().unwrap().len(), 3);
    assert_eq!(
        before,
        db.list_projects()
            .unwrap()
            .into_iter()
            .map(|p| p.path)
            .collect::<Vec<_>>()
    );
}
