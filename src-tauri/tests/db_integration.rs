use ai_project_manager_lib::db::Database;
use ai_project_manager_lib::models::{
    path_key, AiPresetPayload, BackupPayload, ChangeKind, ChangeStatus, CompanionCliConfig,
    CreateChangeItemInput, LifecycleStage, Priority, SaveAiPresetInput,
    T3SyncBaseline, UpdateProjectInput,
};
use rusqlite::Connection;
use std::collections::HashMap;
use std::fs;
use tempfile::TempDir;

#[test]
fn legacy_schema_migration_is_idempotent_and_backfills_sort_order() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("legacy_data.db");

    // Create a minimal v1-era database missing all 17 ALTER TABLE migrated columns.
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE projects (
                id TEXT PRIMARY KEY,
                path TEXT NOT NULL,
                path_key TEXT NOT NULL UNIQUE,
                folder_name TEXT NOT NULL,
                display_name TEXT,
                stage TEXT NOT NULL DEFAULT 'inbox',
                current_focus TEXT NOT NULL DEFAULT '',
                tags_json TEXT NOT NULL DEFAULT '[]',
                is_manual INTEGER NOT NULL DEFAULT 0,
                is_missing INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE change_items (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                title TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                kind TEXT NOT NULL DEFAULT 'polish',
                priority TEXT NOT NULL DEFAULT 'medium',
                status TEXT NOT NULL DEFAULT 'open',
                tags_json TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                completed_at TEXT
            );
            INSERT INTO projects VALUES (
                'p-legacy', 'E:\code\legacy-app', 'e:\code\legacy-app', 'legacy-app',
                'Legacy App', 'active', 'ship v1', '["rust"]', 1, 0,
                '2025-01-01T00:00:00Z', '2025-06-01T00:00:00Z'
            );
            INSERT INTO change_items VALUES (
                'c-done', 'p-legacy', 'Old done', '', 'chore', 'high', 'done', '[]',
                '2025-01-01T00:00:00Z', '2025-05-01T00:00:00Z', '2025-05-01T00:00:00Z'
            );
            INSERT INTO change_items VALUES (
                'c-open-low', 'p-legacy', 'Open low', '', 'polish', 'low', 'open', '[]',
                '2025-01-02T00:00:00Z', '2025-05-02T00:00:00Z', NULL
            );
            INSERT INTO change_items VALUES (
                'c-inprog', 'p-legacy', 'Active task', '', 'bug', 'medium', 'in_progress', '[]',
                '2025-01-03T00:00:00Z', '2025-05-03T00:00:00Z', NULL
            );
            INSERT INTO change_items VALUES (
                'c-open-high', 'p-legacy', 'Open high', '', 'feature', 'high', 'open', '[]',
                '2025-01-04T00:00:00Z', '2025-05-04T00:00:00Z', NULL
            );
            "#,
        )
        .unwrap();
    }

    // First open: runs idempotent ALTER TABLE migrations + sort_order backfill.
    let db = Database::open(&db_path).expect("legacy db should migrate cleanly");
    let proj = db
        .get_project("p-legacy")
        .unwrap()
        .expect("legacy project must survive migration");
    assert_eq!(proj.display_name.as_deref(), Some("Legacy App"));
    assert_eq!(proj.stage, LifecycleStage::Active);
    assert_eq!(proj.priority, Priority::Medium);
    assert!(!proj.is_pinned);
    assert!(!proj.is_hidden);
    assert!(proj.companion_cli.is_none());

    let items = db.list_change_items("p-legacy").unwrap();
    let ordered_ids: Vec<&str> = items.iter().map(|i| i.id.as_str()).collect();
    assert_eq!(
        ordered_ids,
        vec!["c-inprog", "c-open-high", "c-open-low", "c-done"],
        "backfill must preserve status -> priority -> updated_at ordering"
    );
    assert_eq!(
        items.iter().map(|i| i.sort_order).collect::<Vec<_>>(),
        vec![0, 1, 2, 3],
        "backfill must assign consecutive sort_order values"
    );

    drop(db);

    // Second open: must remain 100% idempotent without errors or reordering.
    let db2 = Database::open(&db_path).expect("re-opening migrated db must succeed");
    let items2 = db2.list_change_items("p-legacy").unwrap();
    let ordered_ids2: Vec<&str> = items2.iter().map(|i| i.id.as_str()).collect();
    assert_eq!(ordered_ids2, ordered_ids);
}

#[test]
fn backup_roundtrip_preserves_entities_and_excludes_remote_bot_secrets() {
    let db = Database::open_in_memory().unwrap();
    let tmp = TempDir::new().unwrap();
    let repo_dir = tmp.path().join("alpha-repo");
    fs::create_dir_all(&repo_dir).unwrap();
    let repo_str = repo_dir.to_string_lossy().to_string();

    db.add_scan_root(&tmp.path().to_string_lossy()).unwrap();
    let proj = db.upsert_discovered_project(&repo_str, true).unwrap();
    db.update_project(UpdateProjectInput {
        id: proj.id.clone(),
        display_name: Some("Alpha".into()),
        stage: Some(LifecycleStage::Active),
        project_kind: None,
        priority: Some(Priority::High),
        tags: Some(vec!["rust".into(), "cli".into()]),
        group_name: Some("Core".into()),
        is_pinned: Some(true),
        is_hidden: Some(false),
        current_focus: Some("finish phase 1".into()),
        skip_github_check: Some(true),
        skip_version_check: None,
        skip_review_check: None,
        custom_commands: None,
        preferred_ai_engine: Some("codex".into()),
    })
    .unwrap();

    db.set_project_companion_cli(
        &proj.id,
        Some(CompanionCliConfig {
            command: "alpha-cli".into(),
            install_command: Some("cargo install --path .".into()),
            skill_name: Some("alpha-cli".into()),
            version_args: Some("--version".into()),
        }),
    )
    .unwrap();

    db.add_progress_entry(&proj.id, "completed integration scaffolding")
        .unwrap();
    let ci = db
        .create_change_item(CreateChangeItemInput {
            project_id: proj.id.clone(),
            title: "Add regression tests".into(),
            description: Some("cover backup roundtrip".into()),
            kind: Some(ChangeKind::Feature),
            priority: Some(Priority::High),
            tags: Some(vec!["test".into()]),
            pin_to_top: Some(true),
        })
        .unwrap();

    db.set_skill_custom_tags("aipm", &["ops".into(), "cli".into()])
        .unwrap();
    db.upsert_project_skill_provenance(
        &repo_str,
        "aipm",
        "local",
        "C:\\skills\\aipm",
        "project",
        Some(1_700_000_000),
    )
    .unwrap();
    let preset = db
        .save_ai_preset(SaveAiPresetInput {
            id: None,
            name: "Rust Standard".into(),
            description: "Default rust workspace preset".into(),
            payload: AiPresetPayload::default(),
        })
        .unwrap();

    // Legacy sensitive remote_bot_config_json rows (if present from older versions)
    // must still never be leaked into exported JSON backups.
    let secret_sentinel = "SUPER_SECRET_FEISHU_TOKEN_999";
    let webhook_sentinel = "https://open.feishu.cn/open-apis/bot/v2/hook/secret-hook-xyz";
    db.set_setting(
        "remote_bot_config_json",
        &format!(r#"{{"feishuAppSecret":"{secret_sentinel}","webhookUrl":"{webhook_sentinel}"}}"#),
    )
    .unwrap();

    let exported = db.export_backup().unwrap();
    let serialized = serde_json::to_string(&exported).unwrap();
    assert!(
        !serialized.contains(secret_sentinel),
        "exported backup JSON must NEVER contain Feishu app secrets"
    );
    assert!(
        !serialized.contains(webhook_sentinel),
        "exported backup JSON must NEVER contain Feishu webhook URLs"
    );

    // Import into a brand new in-memory DB and verify every entity round-trips.
    let parsed: BackupPayload = serde_json::from_str(&serialized).unwrap();
    let restored_db = Database::open_in_memory().unwrap();
    restored_db.import_backup(parsed).unwrap();

    let restored_proj = restored_db
        .get_project(&proj.id)
        .unwrap()
        .expect("project should be restored");
    assert_eq!(restored_proj.display_name.as_deref(), Some("Alpha"));
    assert_eq!(restored_proj.stage, LifecycleStage::Active);
    assert_eq!(restored_proj.priority, Priority::High);
    assert!(restored_proj.is_pinned);
    assert_eq!(restored_proj.group_name.as_deref(), Some("Core"));
    assert_eq!(restored_proj.preferred_ai_engine.as_deref(), Some("codex"));
    assert_eq!(
        restored_proj
            .companion_cli
            .as_ref()
            .map(|c| c.command.as_str()),
        Some("alpha-cli")
    );

    let restored_changes = restored_db.list_change_items(&proj.id).unwrap();
    assert_eq!(restored_changes.len(), 1);
    assert_eq!(restored_changes[0].id, ci.id);
    assert_eq!(restored_changes[0].title, "Add regression tests");

    let restored_progress = restored_db.list_progress_entries(&proj.id).unwrap();
    assert_eq!(restored_progress.len(), 1);
    assert!(restored_progress[0]
        .content
        .contains("integration scaffolding"));

    let tags = restored_db.list_skill_custom_tags().unwrap();
    assert_eq!(
        tags.get("aipm").cloned().unwrap_or_default(),
        vec!["ops".to_string(), "cli".to_string()]
    );
    let prov = restored_db.list_project_skill_provenance(&repo_str).unwrap();
    assert!(prov.contains_key("aipm"));
    assert!(restored_db.get_ai_preset(&preset.id).unwrap().is_some());
    assert!(restored_db
        .get_setting("remote_bot_config_json")
        .unwrap()
        .is_none());
}

#[test]
fn remove_project_adds_ignore_entry_and_never_deletes_disk() {
    let db = Database::open_in_memory().unwrap();
    let tmp = TempDir::new().unwrap();
    let repo_dir = tmp.path().join("keep-on-disk");
    fs::create_dir_all(&repo_dir).unwrap();
    let sentinel = repo_dir.join("README.md");
    fs::write(&sentinel, "do not delete").unwrap();

    let repo_str = repo_dir.to_string_lossy().to_string();
    let proj = db.upsert_discovered_project(&repo_str, true).unwrap();

    let removed = db.remove_project_from_manager(&proj.id).unwrap();
    assert!(removed);
    assert!(db.get_project(&proj.id).unwrap().is_none());

    let ignored = db.list_ignored_directories().unwrap();
    assert!(
        ignored.iter().any(|d| path_key(&d.path) == path_key(&repo_str)),
        "removed project path must be recorded in ignored_directories"
    );
    assert!(
        sentinel.is_file(),
        "removing a project from manager must NEVER delete files on disk"
    );
    assert_eq!(fs::read_to_string(&sentinel).unwrap(), "do not delete");
}

#[test]
fn t3_snapshots_baselines_and_companion_cli_lifecycle() {
    let db = Database::open_in_memory().unwrap();
    let tmp = TempDir::new().unwrap();
    let repo_dir = tmp.path().join("SyncRepo");
    fs::create_dir_all(&repo_dir).unwrap();
    let repo_str = repo_dir.to_string_lossy().to_string();

    // T3 archive snapshots: add merges & deduplicates, peek is non-destructive, take consumes.
    db.add_project_t3_archive_snapshot(&repo_str, &["t1".into(), "t2".into()])
        .unwrap();
    db.add_project_t3_archive_snapshot(&repo_str.to_uppercase(), &["t2".into(), "t3".into()])
        .unwrap();

    let peeked = db.peek_project_t3_archive_snapshot(&repo_str).unwrap();
    assert_eq!(peeked, vec!["t1", "t2", "t3"]);
    let taken = db.take_project_t3_archive_snapshot(&repo_str).unwrap();
    assert_eq!(taken, vec!["t1", "t2", "t3"]);
    assert!(db
        .peek_project_t3_archive_snapshot(&repo_str)
        .unwrap()
        .is_empty());

    // 3-way sync baselines round-trip
    let mut baselines = HashMap::new();
    baselines.insert(
        path_key(&repo_str),
        T3SyncBaseline {
            pinned: true,
            archived: false,
        },
    );
    db.save_t3_sync_baselines(&baselines).unwrap();
    let loaded = db.get_t3_sync_baselines().unwrap();
    assert_eq!(
        loaded.get(&path_key(&repo_str)),
        Some(&T3SyncBaseline {
            pinned: true,
            archived: false,
        })
    );

    // Companion CLI trimming + clearing on whitespace command
    let proj = db.upsert_discovered_project(&repo_str, true).unwrap();
    let updated = db
        .set_project_companion_cli(
            &proj.id,
            Some(CompanionCliConfig {
                command: "  demo-cli  ".into(),
                install_command: Some("   ".into()),
                skill_name: Some(" demo-skill ".into()),
                version_args: None,
            }),
        )
        .unwrap();
    let cfg = updated.companion_cli.expect("companion_cli should be saved");
    assert_eq!(cfg.command, "demo-cli");
    assert!(cfg.install_command.is_none());
    assert_eq!(cfg.skill_name.as_deref(), Some("demo-skill"));

    let cleared = db
        .set_project_companion_cli(
            &proj.id,
            Some(CompanionCliConfig {
                command: "   ".into(),
                install_command: None,
                skill_name: None,
                version_args: None,
            }),
        )
        .unwrap();
    assert!(cleared.companion_cli.is_none());
}

#[test]
fn change_item_promote_batch_and_restore_work_consistently() {
    let db = Database::open_in_memory().unwrap();
    let proj = db
        .upsert_discovered_project(r"E:\code\order-test", true)
        .unwrap();

    let c1 = db
        .create_change_item(CreateChangeItemInput {
            project_id: proj.id.clone(),
            title: "First".into(),
            description: None,
            kind: Some(ChangeKind::Feature),
            priority: Some(Priority::Medium),
            tags: None,
            pin_to_top: None,
        })
        .unwrap();
    let c2 = db
        .create_change_item(CreateChangeItemInput {
            project_id: proj.id.clone(),
            title: "Second".into(),
            description: None,
            kind: Some(ChangeKind::Bug),
            priority: Some(Priority::High),
            tags: None,
            pin_to_top: None,
        })
        .unwrap();

    db.promote_change_item_to_next(&c2.id).unwrap();
    let next = db
        .next_change_for_project(&proj.id)
        .unwrap()
        .expect("should have a next change");
    assert_eq!(next.id, c2.id);

    db.batch_mark_in_progress(std::slice::from_ref(&c1.id))
        .unwrap();
    let done_count = db.batch_mark_done(std::slice::from_ref(&c1.id)).unwrap();
    assert_eq!(done_count, 1);

    let items = db.list_change_items(&proj.id).unwrap();
    let c1_after = items.iter().find(|i| i.id == c1.id).unwrap();
    assert_eq!(c1_after.status, ChangeStatus::Done);
    assert!(c1_after.completed_at.is_some());

    // Delete & restore round-trip
    db.delete_change_item(&c2.id).unwrap();
    assert_eq!(db.list_change_items(&proj.id).unwrap().len(), 1);
    db.restore_change_item(c2.clone()).unwrap();
    assert_eq!(db.list_change_items(&proj.id).unwrap().len(), 2);
}

#[test]
fn p0_02_backup_exports_all_retro_archives_199_200_201_1001_and_preserves_safety_snapshot() {
    use ai_project_manager_lib::backup_snapshots;
    use ai_project_manager_lib::models::{RetroFlagItem, SaveRetroArchiveInput};

    for count in [199usize, 200, 201, 1001] {
        let tmp = TempDir::new().unwrap();
        let db_path = tmp.path().join(format!("retro_{count}.db"));
        let db = Database::open(&db_path).unwrap();

        let mut expected = Vec::with_capacity(count);
        for i in 0..count {
            let rec = db
                .save_retro_archive(SaveRetroArchiveInput {
                    id: Some(format!("retro-{i:04}")),
                    title: format!("复盘 #{i}"),
                    start_date: "2026-01-01".into(),
                    end_date: "2026-01-07".into(),
                    mode: "workload".into(),
                    markdown: format!("# 复盘正文 {i}\n- 完整保留第 {i} 条"),
                    flags: vec![RetroFlagItem {
                        id: format!("flag-{i:04}"),
                        project_id: None,
                        project_name: Some(format!("P{i}")),
                        text: format!("Flag {i}"),
                        done: i % 2 == 0,
                        done_at: (i % 2 == 0).then(|| "2026-01-08T00:00:00Z".into()),
                    }],
                })
                .unwrap();
            expected.push(rec);
        }

        // UI list stays capped at 200
        assert_eq!(db.list_retro_archives(500).unwrap().len(), count.min(200));

        // Export MUST include ALL rows without 200-row truncation
        let exported = db.export_backup().unwrap();
        assert_eq!(
            exported.retro_archives.len(),
            count,
            "export_backup must retain all {count} retro_archives"
        );

        // Restore into target DB via restore_payload (creates pre-restore safety snapshot first!)
        let target_path = tmp.path().join(format!("target_{count}.db"));
        let target_db = Database::open(&target_path).unwrap();
        // Seed target with all `count` rows as well on the 1001 run so safety snapshot is verified for >200
        if count == 1001 {
            target_db.import_backup(exported.clone()).unwrap();
        }
        let safety = backup_snapshots::restore_payload(&target_db, &target_path, exported.clone())
            .expect("restore_payload must succeed");

        let re_exported = target_db.export_backup().unwrap();
        assert_eq!(re_exported.retro_archives.len(), count);
        let by_id: HashMap<&str, _> = re_exported
            .retro_archives
            .iter()
            .map(|r| (r.id.as_str(), r))
            .collect();
        for exp in &expected {
            let got = by_id
                .get(exp.id.as_str())
                .unwrap_or_else(|| panic!("missing retro {} after {count}-row roundtrip", exp.id));
            assert_eq!(got.markdown, exp.markdown);
            assert_eq!(got.flags.len(), exp.flags.len());
            assert_eq!(got.flags[0].text, exp.flags[0].text);
            assert_eq!(got.flags[0].done, exp.flags[0].done);
            assert_eq!(got.created_at, exp.created_at);
            assert_eq!(got.updated_at, exp.updated_at);
        }

        if count == 1001 {
            let safety_raw = fs::read_to_string(&safety.path).unwrap();
            let safety_payload: BackupPayload = serde_json::from_str(&safety_raw).unwrap();
            assert_eq!(
                safety_payload.retro_archives.len(),
                1001,
                "pre-restore safety snapshot must also retain all 1,001 retro_archives"
            );
        }
    }
}

#[test]
fn p1_06_p1_07_p2_04_orca_archives_auto_enable_sentinels_and_schema_validation() {
    use ai_project_manager_lib::backup_snapshots;

    let tmp = TempDir::new().unwrap();
    let src_path = tmp.path().join("src.db");
    let dst_path = tmp.path().join("dst.db");
    let src_db = Database::open(&src_path).unwrap();
    let dst_db = Database::open(&dst_path).unwrap();

    // Source DB: manually disable codex & orca after auto-enable sentinel was recorded,
    // and add an Orca soft archive row.
    src_db.auto_enable_codex_once_if_detected(true).unwrap();
    src_db.auto_enable_orca_once_if_detected(true).unwrap();
    let mut s = src_db.get_settings().unwrap();
    s.enabled_ai_engines = vec!["claude".into()];
    src_db.save_settings(&s).unwrap();
    {
        let conn = Connection::open(&src_path).unwrap();
        conn.execute(
            "INSERT INTO orca_archived_sessions(session_id, worktree_path, archived_at) VALUES ('source-orca', 'E:\\\\code\\\\A', '2026-06-01T00:00:00Z')",
            [],
        )
        .unwrap();
    }

    // Target DB has a conflicting Orca soft archive row that must be cleanly replaced (no bleed!)
    {
        let conn = Connection::open(&dst_path).unwrap();
        conn.execute(
            "INSERT INTO orca_archived_sessions(session_id, worktree_path, archived_at) VALUES ('target-orca', 'E:\\\\code\\\\B', '2026-06-02T00:00:00Z')",
            [],
        )
        .unwrap();
    }

    let exported = src_db.export_backup().unwrap();
    assert_eq!(exported.orca_archived_sessions.len(), 1);
    assert_eq!(exported.orca_archived_sessions[0].session_id, "source-orca");

    backup_snapshots::restore_payload(&dst_db, &dst_path, exported.clone()).unwrap();

    let restored_orca: Vec<String> = {
        let conn = Connection::open(&dst_path).unwrap();
        let mut stmt = conn
            .prepare("SELECT session_id FROM orca_archived_sessions ORDER BY session_id")
            .unwrap();
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
        rows.collect::<Result<Vec<_>, _>>().unwrap()
    };
    assert_eq!(restored_orca, vec!["source-orca".to_string()]);

    // Auto-enable sentinels survived restore, so next startup will NOT re-enable codex or orca!
    assert!(!dst_db.auto_enable_codex_once_if_detected(true).unwrap());
    assert!(!dst_db.auto_enable_orca_once_if_detected(true).unwrap());
    assert_eq!(
        dst_db.get_settings().unwrap().enabled_ai_engines,
        vec!["claude".to_string()]
    );

    // Legacy backup JSON lacking `orcaArchivedSessions` cleanly clears target rows (no stale bleed)
    let mut legacy_val = serde_json::to_value(&exported).unwrap();
    legacy_val.as_object_mut().unwrap().remove("orcaArchivedSessions");
    let legacy_payload: BackupPayload = serde_json::from_value(legacy_val).unwrap();
    assert!(legacy_payload.orca_archived_sessions.is_empty());
    dst_db.import_backup(legacy_payload).unwrap();
    let after_legacy: i64 = {
        let conn = Connection::open(&dst_path).unwrap();
        conn.query_row("SELECT COUNT(*) FROM orca_archived_sessions", [], |r| r.get(0))
            .unwrap()
    };
    assert_eq!(after_legacy, 0);

    // P1-07: Future schema version 999 rejected identically before touching target DB
    let mut future = exported.clone();
    future.version = 999;
    assert!(future.validate().is_err());
    assert!(dst_db.import_backup(future.clone()).is_err());
    assert!(backup_snapshots::restore_payload(&dst_db, &dst_path, future).is_err());

    // P2-04: Duplicate canonical paths (plain vs `\\?\` extended) rejected
    let p1 = src_db.upsert_discovered_project(r"E:\code\DupProj", true).unwrap();
    let mut dup_payload = src_db.export_backup().unwrap();
    let mut p2 = p1.clone();
    p2.id = "dup-id-2".into();
    p2.path = r"\\?\e:\code\dupproj\".into();
    dup_payload.projects.push(p2);
    assert!(dup_payload.validate().is_err());

    // P2-04: Referential integrity rejects progress/change referencing nonexistent project
    let mut orphan_payload = src_db.export_backup().unwrap();
    orphan_payload.projects.clear();
    let progress_proj = src_db.upsert_discovered_project(r"E:\code\HasChild", true).unwrap();
    src_db.add_progress_entry(&progress_proj.id, "child row").unwrap();
    let mut broken_ref = src_db.export_backup().unwrap();
    broken_ref.projects.retain(|p| p.id != progress_proj.id);
    assert!(broken_ref.validate().is_err());
    let _ = orphan_payload;
}

#[test]
fn p2_03_concurrent_migration_busy_timeout_and_foreign_keys() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("concurrent_migrate.db");

    // Seed a legacy schema missing migrated columns
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE projects (
                id TEXT PRIMARY KEY,
                path TEXT NOT NULL,
                path_key TEXT NOT NULL UNIQUE,
                folder_name TEXT NOT NULL,
                display_name TEXT,
                stage TEXT NOT NULL DEFAULT 'inbox',
                current_focus TEXT NOT NULL DEFAULT '',
                tags_json TEXT NOT NULL DEFAULT '[]',
                is_manual INTEGER NOT NULL DEFAULT 0,
                is_missing INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            INSERT INTO projects VALUES (
                'p-conc', 'E:\code\conc', 'e:\code\conc', 'conc',
                'Conc', 'active', '', '[]', 1, 0,
                '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z'
            );
            "#,
        )
        .unwrap();
    }

    // Open concurrently from two threads (simulating GUI + CLI opening an old DB simultaneously)
    let p_a = db_path.clone();
    let p_b = db_path.clone();
    let h1 = std::thread::spawn(move || Database::open(&p_a));
    let h2 = std::thread::spawn(move || Database::open(&p_b));
    let db1 = h1.join().unwrap().expect("thread 1 open/migrate should succeed");
    let db2 = h2.join().unwrap().expect("thread 2 open/migrate should succeed");

    // Verify WAL journal mode, migrated columns, and surviving row
    assert!(db1.get_project("p-conc").unwrap().is_some());
    assert!(db2.get_project("p-conc").unwrap().is_some());
    let conn = Connection::open(&db_path).unwrap();
    let jm: String = conn
        .query_row("PRAGMA journal_mode", [], |r| r.get(0))
        .unwrap();
    assert_eq!(jm.to_ascii_lowercase(), "wal");
    let mut stmt = conn.prepare("PRAGMA table_info(projects)").unwrap();
    let cols: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert!(cols.iter().any(|c| c == "companion_cli"));
    assert!(cols.iter().any(|c| c == "preferred_ai_engine"));
    // Verify foreign key cascade works through Database::open's write connection
    db1.add_progress_entry("p-conc", "progress under FK").unwrap();
    assert!(db1.remove_project_from_manager("p-conc").unwrap());
    let remaining_prog: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM progress_entries WHERE project_id = 'p-conc'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(remaining_prog, 0, "ON DELETE CASCADE must remove child rows");
}
