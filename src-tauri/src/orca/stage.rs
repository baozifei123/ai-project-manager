use super::{
    current_backoff_status, fetch_orca_repos, invalidate_orca_caches, run_orca_action_json,
    should_hide_in_orca, stage_command, OrcaRepoEntry,
};
use crate::{
    db::Database,
    models::{path_key, AppSettings, LifecycleStage, ProjectRecord},
};
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use std::{
    collections::{HashMap, HashSet},
    fs::{File, TryLockError},
    path::Path,
};

const PENDING: &str = "orca_pending_stage_sync_ids";
const BASELINES: &str = "project_orca_sync_baselines";

#[derive(Clone, Copy, serde::Serialize, serde::Deserialize)]
struct Baseline {
    hidden: bool,
}

fn enabled(settings: &AppSettings) -> bool {
    settings.primary_workbench != "t3"
        && settings.orca_auto_sync_stage
        && settings
            .enabled_ai_engines
            .iter()
            .any(|e| e.eq_ignore_ascii_case("orca"))
}

// Protect the whole fetch -> action -> acknowledgement sequence across desktop and CLI.
// A separate OS lock releases on process exit. Never hold SQLite locks over CLI I/O.
fn sync_lock(db: &Database) -> Result<Option<File>, String> {
    let path = db.with_read_conn(|conn| {
        Ok(conn
            .path()
            .filter(|p| !p.is_empty())
            .map(|p| Path::new(p).with_extension("orca-sync.lock")))
    })?;
    path.map(|path| {
        File::options()
            .create(true)
            .truncate(false)
            .write(true)
            .open(path)
            .map_err(|e| format!("打开 Orca 同步锁失败: {e}"))
    })
    .transpose()
}

pub(super) fn lock_for_manual_sync(db: &Database) -> Result<Option<File>, String> {
    let file = sync_lock(db)?;
    if let Some(lock) = &file {
        lock.lock().map_err(|e| e.to_string())?;
    }
    Ok(file)
}

// Persist the intent in the same transaction as the new stage.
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

fn read_json<T: serde::de::DeserializeOwned + Default>(
    tx: &Transaction<'_>,
    key: &str,
) -> Result<T, String> {
    let raw = tx
        .query_row("SELECT value FROM settings WHERE key=?1", [key], |row| {
            row.get::<_, String>(0)
        })
        .optional()
        .map_err(|e| e.to_string())?;
    match raw {
        Some(raw) => serde_json::from_str(&raw).map_err(|e| format!("{key}: {e}")),
        None => Ok(T::default()),
    }
}

fn save_baselines(tx: &Transaction<'_>, map: &HashMap<String, Baseline>) -> Result<(), String> {
    tx.execute(
        "INSERT INTO settings(key,value) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![BASELINES, serde_json::to_string(map).map_err(|e| e.to_string())?],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

// Only acknowledge the intent we actually fulfilled. A newer edit during CLI I/O must win.
// None means there was no registered repo, so there is no observed visibility to remember.
pub(super) fn acknowledge(
    db: &Database,
    p: &ProjectRecord,
    hidden: Option<bool>,
) -> Result<(), String> {
    db.with_conn(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|e| e.to_string())?;
        if let Some(hidden) = hidden {
            let mut map: HashMap<String, Baseline> = read_json(&tx, BASELINES)?;
            let old = map.insert(path_key(&p.path), Baseline { hidden });
            if old.is_none_or(|b| b.hidden != hidden) {
                save_baselines(&tx, &map)?;
            }
        }
        if hidden.is_none_or(|h| h == should_hide_in_orca(p)) {
            tx.execute(
                "UPDATE settings SET value=(SELECT json_group_array(value) FROM json_each(settings.value) WHERE value<>?2)
                 WHERE key=?1 AND EXISTS(SELECT 1 FROM json_each(settings.value) WHERE value=?2)
                 AND EXISTS(SELECT 1 FROM projects WHERE id=?2 AND path=?3 AND stage=?4 AND is_hidden=?5)",
                params![PENDING, p.id, p.path, p.stage.as_str(), p.is_hidden],
            ).map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())
    })
}

#[derive(Default)]
pub(super) struct PullResult {
    pub projects: Vec<ProjectRecord>,
    pub pending: HashSet<String>,
    pub updated: usize,
}

// Project the same post-pull stages for previews and real pushes. Only the card changes,
// never the session archive or the outbound queue. Both sides use the same repo snapshot.
pub(super) fn pull_orca_visibility_to_ai_pm(
    db: &Database,
    repos: &[OrcaRepoEntry],
    dry_run: bool,
    in_scope: impl Fn(&ProjectRecord) -> bool,
) -> Result<PullResult, String> {
    let visibility: HashMap<_, _> = repos
        .iter()
        .map(|r| (path_key(&r.path), r.is_hidden))
        .collect();
    let result = db.with_conn(|conn| {
        let behavior = if dry_run {
            TransactionBehavior::Deferred
        } else {
            TransactionBehavior::Immediate
        };
        let tx = conn
            .transaction_with_behavior(behavior)
            .map_err(|e| e.to_string())?;
        let mut result = PullResult {
            projects: Database::list_projects_on(&tx)?,
            pending: read_json(&tx, PENDING)?,
            updated: 0,
        };
        if !enabled(&Database::get_settings_on(&tx)?) {
            return Ok(result);
        }
        let mut map: HashMap<String, Baseline> = read_json(&tx, BASELINES)?;
        let mut dirty = false;
        for p in &mut result.projects {
            if p.is_missing || result.pending.contains(&p.id) || !in_scope(p) {
                continue;
            }
            let key = path_key(&p.path);
            let Some(&hidden) = visibility.get(&key) else {
                continue;
            };
            let previous = map.insert(key, Baseline { hidden });
            if previous.is_some_and(|b| b.hidden == hidden) {
                continue;
            }
            dirty = true;
            // First observation only seeds the baseline. Already aligned cards keep their
            // exact stage, including Inbox, Archived and independently hidden Active.
            if previous.is_none() || hidden == should_hide_in_orca(p) {
                continue;
            }
            p.stage = if hidden {
                LifecycleStage::Standby
            } else {
                LifecycleStage::Active
            };
            p.is_hidden = false;
            result.updated += 1;
            if !dry_run {
                p.updated_at = chrono::Utc::now().to_rfc3339();
                tx.execute(
                    "UPDATE projects SET stage=?1, is_hidden=0, updated_at=?2 WHERE id=?3",
                    params![p.stage.as_str(), p.updated_at, p.id],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        if dirty && !dry_run {
            save_baselines(&tx, &map)?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(result)
    })?;
    if result.updated > 0 && !dry_run {
        crate::telemetry::bump_telemetry_epoch();
        super::invalidate_orca_overview_cache();
    }
    Ok(result)
}

pub(super) fn push_one(
    db: &Database,
    p: &ProjectRecord,
    repos: &mut [OrcaRepoEntry],
    send: &mut impl FnMut(&[String]) -> Result<(), String>,
) -> Result<bool, String> {
    let command = stage_command(p, repos)?;
    if let Some(args) = &command {
        send(args)?;
        invalidate_orca_caches();
    }
    let key = path_key(&p.path);
    let repo = repos.iter_mut().find(|r| path_key(&r.path) == key);
    let registered = command.is_some() || repo.is_some();
    let hidden = should_hide_in_orca(p);
    if !registered && !hidden {
        // The local directory may be temporarily unavailable. Retry the add later.
        return Ok(false);
    }
    if let Some(repo) = repo {
        // The following pull must never see the pre-push value as an external edit.
        repo.is_hidden = hidden;
    }
    acknowledge(db, p, registered.then_some(hidden))?;
    Ok(command.is_some())
}

fn drain(
    db: &Database,
    ids: &[String],
    repos: &mut [OrcaRepoEntry],
    mut send: impl FnMut(&[String]) -> Result<(), String>,
) -> Result<bool, String> {
    let mut changed = false;
    for id in ids {
        let Some(p) = db.get_project(id)? else {
            db.with_conn(|conn| {
                conn.execute("UPDATE settings SET value=(SELECT json_group_array(value) FROM json_each(settings.value) WHERE value<>?2)
                    WHERE key=?1 AND NOT EXISTS(SELECT 1 FROM projects WHERE id=?2)", params![PENDING, id])
                    .map_err(|e| e.to_string())?;
                Ok(())
            })?;
            continue;
        };
        if p.is_missing || p.path.trim().is_empty() {
            continue;
        }
        match push_one(db, &p, repos, &mut send) {
            Ok(mutated) => changed |= mutated,
            Err(_) if current_backoff_status().is_some() => break,
            Err(_) => continue, // Keep failed intents queued for the next online pass.
        }
    }
    Ok(changed)
}

pub fn flush_stage_changes(db: &Database, only: Option<&str>) -> bool {
    run_stage_sync(db, only, false).is_ok_and(|(changed, _)| changed)
}

pub fn reconcile_orca_stage_sync(db: &Database) -> Result<(bool, usize), String> {
    run_stage_sync(db, None, true)
}

fn run_stage_sync(db: &Database, only: Option<&str>, pull: bool) -> Result<(bool, usize), String> {
    // Unit tests use injected snapshots/actions, never the user's Orca.
    if cfg!(test) || current_backoff_status().is_some() {
        return Ok((false, 0));
    }
    if !pull && db.get_setting(PENDING)?.is_none_or(|raw| raw == "[]") {
        return Ok((false, 0));
    }
    let settings = db.get_settings()?;
    if !enabled(&settings) {
        return Ok((false, 0));
    }
    let cli = Some(settings.orca_cli_path.trim()).filter(|s| !s.is_empty());
    #[cfg(windows)]
    if std::env::var_os("ORCA_CLI_COMMAND").is_none()
        && !crate::desktop_events::process_running("orca.exe")
    {
        return Ok((false, 0));
    }
    let file = sync_lock(db)?;
    if let Some(lock) = &file {
        match lock.try_lock() {
            Ok(()) => {}
            Err(TryLockError::WouldBlock) => return Ok((false, 0)),
            Err(e) => return Err(e.to_string()),
        }
    }
    // An overlapping manual sync may already have acknowledged some IDs.
    let mut ids: Vec<String> = match db.get_setting(PENDING)? {
        Some(raw) => serde_json::from_str(&raw).map_err(|e| e.to_string())?,
        None => Vec::new(),
    };
    ids.retain(|id| only.is_none_or(|one| one == id));
    if !pull && ids.is_empty() {
        return Ok((false, 0));
    }
    let Ok(mut repos) = fetch_orca_repos(cli, true) else {
        return Ok((false, 0));
    };
    let changed = drain(db, &ids, &mut repos, |args| {
        run_orca_action_json(cli, args)
            .map(|_| ())
            .map_err(|e| e.to_string())
    })?;
    let updated = if pull && current_backoff_status().is_none() {
        pull_orca_visibility_to_ai_pm(db, &repos, false, |_| true)?.updated
    } else {
        0
    };
    Ok((changed, updated))
}

#[cfg(test)]
mod tests;
