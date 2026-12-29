use super::{apply_stage_to_repos, current_backoff_status, fetch_orca_repos};
use crate::{
    db::Database,
    models::{AppSettings, ProjectRecord},
};
use rusqlite::{params, Transaction};
use std::sync::Mutex;

const PENDING: &str = "orca_pending_stage_sync_ids";
static DRAIN: Mutex<()> = Mutex::new(());

fn enabled(settings: &AppSettings) -> bool {
    settings.primary_workbench != "t3"
        && settings.orca_auto_sync_stage
        && settings
            .enabled_ai_engines
            .iter()
            .any(|e| e.eq_ignore_ascii_case("orca"))
}

// Persist the intent in the same transaction as the new stage. Never hold a DB lock over CLI IO.
pub(crate) fn queue_stage_change(tx: &Transaction<'_>, id: &str) -> Result<(), String> {
    if enabled(&Database::get_settings_on(tx)?) {
        tx.execute(
            "INSERT INTO settings(key,value) VALUES (?1,json_array(?2))
            ON CONFLICT(key) DO UPDATE SET value=json_insert(value,'$[#]',?2)
            WHERE NOT EXISTS(SELECT 1 FROM json_each(settings.value) WHERE value=?2)",
            params![PENDING, id],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn flush_stage_changes(db: &Database, only: Option<&str>) -> bool {
    // Unit tests exercise the drain with a fake backend, never a user's Orca.
    if cfg!(test) || current_backoff_status().is_some() {
        return false;
    }
    let Ok(_guard) = DRAIN.try_lock() else {
        return false;
    };
    // Resolve one fresh repo list for the pending IDs, even after a long offline period.
    let mut repos = None;
    drain(db, only, |cli, project| {
        let result =
            repos.get_or_insert_with(|| fetch_orca_repos(cli, true).map_err(|e| e.to_string()));
        let snapshot = result.as_ref().map_err(Clone::clone)?;
        apply_stage_to_repos(cli, project, snapshot)
    })
    .unwrap_or(false)
}

fn drain(
    db: &Database,
    only: Option<&str>,
    mut send: impl FnMut(Option<&str>, &ProjectRecord) -> Result<bool, String>,
) -> Result<bool, String> {
    let Some(raw) = db.get_setting(PENDING)? else {
        return Ok(false);
    };
    let ids: Vec<String> = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    if ids.is_empty() {
        return Ok(false);
    }
    let settings = db.get_settings()?;
    if !enabled(&settings) {
        return Ok(false);
    }
    let cli = Some(settings.orca_cli_path.trim()).filter(|s| !s.is_empty());
    let mut changed = false;
    for id in ids
        .into_iter()
        .filter(|id| only.is_none_or(|one| id == one))
    {
        let project = db.get_project(&id)?;
        if let Some(p) = &project {
            match send(cli, p) {
                Ok(mutated) => changed |= mutated,
                Err(_) if current_backoff_status().is_some() => break,
                Err(_) => continue,
            }
        }
        // If the user changed the project while the command ran, leave its latest intent pending.
        db.with_conn(|conn| {
            conn.execute("UPDATE settings SET value=(SELECT json_group_array(value) FROM json_each(settings.value) WHERE value<>?2)
                WHERE key=?1 AND (SELECT updated_at FROM projects WHERE id=?2) IS ?3",
                params![PENDING,id,project.as_ref().map(|p| &p.updated_at)]).map_err(|e|e.to_string())?;
            Ok(())
        })?;
    }
    Ok(changed)
}

#[test]
fn queue_retries_only_changed_projects_and_respects_gates() {
    let db = Database::open_in_memory().unwrap();
    db.set_setting("primary_workbench", "orca").unwrap();
    db.set_setting("enabled_ai_engines", r#"["orca"]"#).unwrap();
    let p = db.upsert_discovered_project("E:/fixture", true).unwrap();
    db.upsert_discovered_project("E:/untouched", true).unwrap();
    let update = |stage: &str| {
        db.update_project(
            serde_json::from_value(serde_json::json!({"id":p.id,"stage":stage})).unwrap(),
        )
        .unwrap()
    };
    update("standby");
    update("active");
    assert!(!drain(&db, None, |_, _| Err("offline".into())).unwrap());
    assert_eq!(
        db.get_setting(PENDING).unwrap().unwrap(),
        serde_json::json!([p.id]).to_string()
    );
    let mut seen = Vec::new();
    assert!(drain(&db, None, |_, current| {
        seen.push(current.id.clone());
        assert!(!super::should_hide_in_orca(current));
        Ok(true)
    })
    .unwrap());
    assert_eq!(seen, std::slice::from_ref(&p.id));
    db.set_setting("primary_workbench", "t3").unwrap();
    update("standby");
    assert_eq!(db.get_setting(PENDING).unwrap().unwrap(), "[]");
}
