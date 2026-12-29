use super::*;
use crate::orca::{sync_with_repos, OrcaSyncProjectsReport, OrcaSyncProjectsRequest};
use serde_json::{json, Value};

fn fixture() -> Database {
    let db = Database::open_in_memory().unwrap();
    db.set_setting("primary_workbench", "orca").unwrap();
    db.set_setting("enabled_ai_engines", r#"["orca"]"#).unwrap();
    db
}

fn project(db: &Database, stage: &str, hidden: bool) -> ProjectRecord {
    let p = db
        .upsert_discovered_project("E:/Code/Fixture", true)
        .unwrap();
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE projects SET stage=?1, is_hidden=?2 WHERE id=?3",
            params![stage, hidden, p.id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })
    .unwrap();
    db.get_project(&p.id).unwrap().unwrap()
}

fn repo(hidden: bool) -> OrcaRepoEntry {
    OrcaRepoEntry {
        id: "r1".into(),
        path: r"\\?\e:\CODE\fixture\".into(),
        is_hidden: hidden,
        ..Default::default()
    }
}

fn update(db: &Database, p: &ProjectRecord, stage: &str) {
    db.update_project(serde_json::from_value(json!({"id":p.id,"stage":stage})).unwrap())
        .unwrap();
}

fn pull(db: &Database, hidden: bool) -> usize {
    pull_orca_visibility_to_ai_pm(db, &[repo(hidden)], false, |_| true)
        .unwrap()
        .updated
}

fn setting(db: &Database, key: &str) -> Value {
    db.get_setting(key)
        .unwrap()
        .map(|s| serde_json::from_str(&s).unwrap())
        .unwrap_or_default()
}

fn full_sync(dry_run: bool) -> OrcaSyncProjectsRequest {
    OrcaSyncProjectsRequest {
        sync_visibility: true,
        dry_run,
        ..Default::default()
    }
}

#[test]
fn first_observation_is_silent_and_ignores_unmanaged_and_missing_paths() {
    let db = fixture();
    let p = project(&db, "archived", true);
    let missing = db.upsert_discovered_project("E:/missing", true).unwrap();
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE projects SET is_missing=1 WHERE id=?1",
            [&missing.id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })
    .unwrap();
    let repos = [
        repo(false),
        OrcaRepoEntry {
            path: missing.path,
            id: "missing".into(),
            ..Default::default()
        },
        OrcaRepoEntry {
            path: r"C:\Users\baozi".into(),
            id: "home".into(),
            ..Default::default()
        },
    ];
    assert_eq!(
        pull_orca_visibility_to_ai_pm(&db, &repos, false, |_| true)
            .unwrap()
            .updated,
        0
    );
    assert_eq!(pull(&db, false), 0);
    assert_eq!(
        setting(&db, BASELINES),
        json!({path_key(&p.path):{"hidden":false}})
    );
    let current = db.get_project(&p.id).unwrap().unwrap();
    assert!(current.is_hidden && current.stage == LifecycleStage::Archived);
    assert_eq!(current.updated_at, p.updated_at);
    let report = sync_with_repos(&db, &full_sync(false), &repos, |args| {
        assert_eq!(args[3], "id:r1");
        Ok(())
    })
    .unwrap();
    assert_eq!(report.hidden.len(), 1);
    assert_eq!(db.list_projects().unwrap().len(), 2);
    assert_eq!(
        setting(&db, BASELINES),
        json!({path_key(&p.path):{"hidden":true}})
    );
}

#[test]
fn transitions_only_change_cards_and_never_requeue_or_restore_sessions() {
    for (stage, hidden) in [
        ("active", false),
        ("active", true),
        ("inbox", false),
        ("standby", false),
        ("archived", false),
        ("archived", true),
    ] {
        let db = fixture();
        let p = project(&db, stage, hidden);
        let archive = r#"{"sentinel":{"archived":true}}"#;
        db.set_setting("archive_state_v1", archive).unwrap();
        assert_eq!(pull(&db, false), 0);
        let demote = stage == "active" && !hidden;
        assert_eq!(pull(&db, true), usize::from(demote));
        let current = db.get_project(&p.id).unwrap().unwrap();
        assert_eq!(
            current.stage.as_str(),
            if demote { "standby" } else { stage }
        );
        assert_eq!(current.is_hidden, hidden);
        assert_eq!(setting(&db, BASELINES)[path_key(&p.path)]["hidden"], true);
        assert_eq!(pull(&db, true), 0);
        assert_eq!(pull(&db, false), 1);
        let current = db.get_project(&p.id).unwrap().unwrap();
        assert_eq!(current.stage, LifecycleStage::Active);
        assert!(!current.is_hidden);
        assert_eq!(pull(&db, false), 0);
        assert_eq!(setting(&db, BASELINES)[path_key(&p.path)]["hidden"], false);
        assert_eq!(
            db.get_setting("archive_state_v1").unwrap().as_deref(),
            Some(archive)
        );
        assert!(db.get_setting(PENDING).unwrap().is_none());
    }
}

#[test]
fn gates_suppress_both_queue_and_reverse_pull() {
    for (key, value) in [
        ("primary_workbench", "t3"),
        ("enabled_ai_engines", r#"["claude"]"#),
        ("orca_auto_sync_stage", "false"),
    ] {
        let db = fixture();
        let p = project(&db, "active", false);
        db.set_setting(key, value).unwrap();
        update(&db, &p, "standby");
        assert_eq!(pull(&db, true), 0);
        assert_eq!(pull(&db, false), 0);
        assert!(db.get_setting(BASELINES).unwrap().is_none());
        assert!(db.get_setting(PENDING).unwrap().is_none());
    }
}

#[test]
fn queue_retries_only_changed_projects_and_acknowledges_without_echo() {
    let db = fixture();
    let p = project(&db, "active", false);
    db.upsert_discovered_project("E:/untouched", true).unwrap();
    pull(&db, true);
    update(&db, &p, "standby");
    update(&db, &p, "archived");
    let mut repos = [repo(false)];
    let ids = std::slice::from_ref(&p.id);
    assert!(!drain(&db, ids, &mut repos, |_| Err("offline".into())).unwrap());
    assert_eq!(setting(&db, PENDING), json!([p.id]));
    assert_eq!(pull(&db, false), 0);
    assert_eq!(
        db.get_project(&p.id).unwrap().unwrap().stage,
        LifecycleStage::Archived
    );
    assert_eq!(setting(&db, BASELINES)[path_key(&p.path)]["hidden"], true);
    assert!(drain(&db, ids, &mut repos, |args| {
        assert_eq!(args, ["repo", "hide", "--repo", "id:r1", "--json"]);
        Ok(())
    })
    .unwrap());
    assert!(repos[0].is_hidden);
    assert_eq!(setting(&db, PENDING), json!([]));
    assert_eq!(pull(&db, repos[0].is_hidden), 0);
    assert_eq!(pull(&db, false), 1);
}

#[test]
fn edit_during_push_remains_pending_until_latest_intent_is_confirmed() {
    let db = fixture();
    let p = project(&db, "active", false);
    pull(&db, false);
    update(&db, &p, "standby");
    let mut repos = [repo(false)];
    let ids = std::slice::from_ref(&p.id);
    assert!(drain(&db, ids, &mut repos, |_| {
        update(&db, &p, "active");
        Ok(())
    })
    .unwrap());
    assert_eq!(setting(&db, PENDING), json!([p.id]));
    assert_eq!(setting(&db, BASELINES)[path_key(&p.path)]["hidden"], true);
    assert_eq!(pull(&db, true), 0);
    assert!(drain(&db, ids, &mut repos, |args| {
        assert_eq!(args[1], "unhide");
        Ok(())
    })
    .unwrap());
    assert_eq!(setting(&db, PENDING), json!([]));
    assert_eq!(setting(&db, BASELINES)[path_key(&p.path)]["hidden"], false);
    assert_eq!(pull(&db, false), 0);
}

#[test]
fn already_aligned_pending_card_updates_baseline_without_sending_a_command() {
    let db = fixture();
    let p = project(&db, "active", false);
    pull(&db, false);
    db.batch_update_project_hidden(std::slice::from_ref(&p.id), true)
        .unwrap();
    assert_eq!(setting(&db, PENDING), json!([p.id]));
    assert!(!drain(&db, &[p.id], &mut [repo(true)], |_| panic!(
        "already hidden"
    ))
    .unwrap());
    assert_eq!(setting(&db, PENDING), json!([]));
    assert_eq!(setting(&db, BASELINES)[path_key(&p.path)]["hidden"], true);
    assert_eq!(pull(&db, false), 1);
}

#[test]
fn unregistered_non_active_project_never_gets_a_synthetic_baseline() {
    let db = fixture();
    let p = project(&db, "active", false);
    update(&db, &p, "standby");
    assert!(!drain(&db, &[p.id], &mut [], |_| panic!("unexpected push")).unwrap());
    assert!(db.get_setting(BASELINES).unwrap().is_none());
    assert_eq!(pull(&db, false), 0);
}

#[test]
fn full_sync_and_preview_pull_first_and_preserve_legacy_reports() {
    let db = fixture();
    let p = project(&db, "archived", true);
    pull(&db, true);
    for dry_run in [true, false] {
        let report = sync_with_repos(&db, &full_sync(dry_run), &[repo(false)], |_| {
            panic!("must not re-hide")
        })
        .unwrap();
        assert!(report.ok && report.hidden.is_empty() && report.unhidden.is_empty());
        assert_eq!(report.total_candidates, 1);
        assert_eq!(report.ai_pm_updated, 1);
        let mut json = serde_json::to_value(&report).unwrap();
        assert_eq!(json["aiPmUpdated"], 1);
        json.as_object_mut().unwrap().remove("aiPmUpdated");
        assert_eq!(
            serde_json::from_value::<OrcaSyncProjectsReport>(json)
                .unwrap()
                .ai_pm_updated,
            0
        );
        assert_eq!(db.get_project(&p.id).unwrap().unwrap().is_hidden, dry_run);
        assert_eq!(
            setting(&db, BASELINES)[path_key(&p.path)]["hidden"],
            dry_run
        );
    }
    assert_eq!(pull(&db, false), 0);
    assert!(db.get_setting(PENDING).unwrap().is_none());
}

#[test]
fn full_sync_respects_scope_and_only_acknowledges_successful_actions() {
    let db = fixture();
    let p = project(&db, "standby", false);
    pull(&db, true);
    let mut req = full_sync(false);
    req.project_ids.push("other".into());
    let report = sync_with_repos(&db, &req, &[repo(false)], |_| panic!("outside scope")).unwrap();
    assert_eq!(report.ai_pm_updated, 0);
    assert_eq!(setting(&db, BASELINES)[path_key(&p.path)]["hidden"], true);
    update(&db, &p, "active");
    let failed = sync_with_repos(&db, &full_sync(false), &[repo(true)], |_| {
        Err("offline".into())
    })
    .unwrap();
    assert!(!failed.ok);
    assert_eq!(setting(&db, PENDING), json!([p.id]));
    let report = sync_with_repos(&db, &full_sync(false), &[repo(true)], |args| {
        assert_eq!(args[1], "unhide");
        Ok(())
    })
    .unwrap();
    assert_eq!(report.unhidden.len(), 1);
    assert_eq!(setting(&db, PENDING), json!([]));
    assert_eq!(setting(&db, BASELINES)[path_key(&p.path)]["hidden"], false);
    assert_eq!(pull(&db, true), 1);
}

#[test]
fn baseline_write_failure_rolls_back_card() {
    let db = fixture();
    let p = project(&db, "active", false);
    pull(&db, false);
    db.with_conn(|conn| conn.execute_batch(
        "CREATE TRIGGER deny_baseline BEFORE UPDATE ON settings WHEN NEW.key='project_orca_sync_baselines'
         BEGIN SELECT RAISE(ABORT,'test'); END;"
    ).map_err(|e|e.to_string())).unwrap();
    assert!(pull_orca_visibility_to_ai_pm(&db, &[repo(true)], false, |_| true).is_err());
    assert_eq!(
        db.get_project(&p.id).unwrap().unwrap().stage,
        LifecycleStage::Active
    );
    assert_eq!(setting(&db, BASELINES)[path_key(&p.path)]["hidden"], false);
}

#[test]
fn backup_preserves_baselines_together_with_pending_local_intent() {
    let db = fixture();
    let p = project(&db, "active", false);
    pull(&db, false);
    update(&db, &p, "archived");
    let restored = Database::open_in_memory().unwrap();
    restored.import_backup(db.export_backup().unwrap()).unwrap();
    assert_eq!(setting(&restored, PENDING), json!([p.id]));
    assert_eq!(setting(&restored, BASELINES), setting(&db, BASELINES));
}

#[test]
fn invalid_repo_list_cannot_be_mistaken_for_an_empty_snapshot() {
    use crate::orca::parse_repos_result;
    assert!(parse_repos_result(&json!({})).is_err());
    assert!(parse_repos_result(&json!({"repos":[]})).unwrap().is_empty());
}

#[test]
fn desktop_and_cli_share_an_exclusive_lock_without_blocking_sqlite() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.db");
    let db = Database::open(&path).unwrap();
    let other = Database::open(&path).unwrap();
    let first = lock_for_manual_sync(&db).unwrap().unwrap();
    let second = sync_lock(&other).unwrap().unwrap();
    assert!(matches!(second.try_lock(), Err(TryLockError::WouldBlock)));
    other.set_setting("test", "changed").unwrap();
    drop(first);
    second.try_lock().unwrap();
}
