use ai_project_manager_lib::db::Database;
use ai_project_manager_lib::models::{
    path_key, AiPresetPayload, BackupPayload, ChangeKind, ChangeStatus, CompanionCliConfig,
    CreateChangeItemInput, LifecycleStage, Priority, RemoteBotConfig, SaveAiPresetInput,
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

    // Save sensitive Feishu credentials into remote_bot_config_json.
    let secret_sentinel = "SUPER_SECRET_FEISHU_TOKEN_999";
    let webhook_sentinel = "https://open.feishu.cn/open-apis/bot/v2/hook/secret-hook-xyz";
    db.save_remote_bot_config(&RemoteBotConfig {
        feishu_enabled: true,
        feishu_app_id: "cli_test_app".into(),
        feishu_app_secret: secret_sentinel.into(),
        feishu_domain: "feishu".into(),
        webhook_url: webhook_sentinel.into(),
        ..Default::default()
    })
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
        .get_remote_bot_config()
        .unwrap()
        .feishu_app_secret
        .is_empty());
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
