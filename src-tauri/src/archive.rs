//! Reversible desktop actions. Only successful transitions enter the snapshot.
use crate::{
    agent_stealth, antigravity, codex,
    db::Database,
    models::{path_key, AgySessionEntry, LifecycleStage, ProjectRecord, T3SyncBaseline},
    t3code::{self, T3Overview, T3ProjectBatchRequest, T3ThreadBatchRequest},
};
use chrono::Utc;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    sync::Mutex,
};

const STATE: &str = "archive_state_v1";
static LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgyArchive {
    pub session_id: String,
    pub cwd: Option<String>,
    pub archived_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrcaArchive {
    pub session_id: String,
    pub worktree_path: Option<String>,
    pub archived_at: String,
}

pub fn orca_rows(conn: &Connection) -> Result<Vec<OrcaArchive>, String> {
    let mut stmt = conn
        .prepare("SELECT session_id,worktree_path,archived_at FROM orca_archived_sessions")
        .map_err(|e| e.to_string())?;
    stmt.query_map([], |r| {
        Ok(OrcaArchive {
            session_id: r.get(0)?,
            worktree_path: r.get(1)?,
            archived_at: r.get(2)?,
        })
    })
    .and_then(|rows| rows.collect())
    .map_err(|e| e.to_string())
}

pub fn agy_rows(conn: &Connection) -> Result<Vec<AgyArchive>, String> {
    let mut stmt = conn
        .prepare("SELECT session_id,cwd,archived_at FROM agy_archived_sessions")
        .map_err(|e| e.to_string())?;
    stmt.query_map([], |r| {
        Ok(AgyArchive {
            session_id: r.get(0)?,
            cwd: r.get(1)?,
            archived_at: r.get(2)?,
        })
    })
    .and_then(|rows| rows.collect())
    .map_err(|e| e.to_string())
}

pub fn decorate_agy(db: &Database, rows: &mut [AgySessionEntry]) {
    let ids: HashSet<_> = db
        .with_read_conn(agy_rows)
        .unwrap_or_default()
        .into_iter()
        .map(|r| r.session_id)
        .collect();
    for row in rows {
        row.is_archived = ids.contains(&row.id);
    }
}

pub fn decorate_hits(
    db: &Database,
    hits: &mut [crate::session_search::SessionSearchHit],
) -> Result<(), String> {
    let has_agy = hits.iter().any(|h| h.engine == "agy");
    let has_orca = hits.iter().any(|h| h.engine == "orca");
    if !has_agy && !has_orca {
        return Ok(());
    }
    db.with_read_conn(|conn| {
        if has_agy {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT EXISTS(SELECT 1 FROM agy_archived_sessions WHERE session_id=?1)",
                )
                .map_err(|e| e.to_string())?;
            for h in hits.iter_mut().filter(|h| h.engine == "agy") {
                if stmt
                    .query_row([&h.session_id], |r| r.get::<_, bool>(0))
                    .map_err(|e| e.to_string())?
                {
                    h.card_state = "hidden".into();
                }
            }
        }
        if has_orca {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT EXISTS(SELECT 1 FROM orca_archived_sessions WHERE session_id=?1)",
                )
                .map_err(|e| e.to_string())?;
            for h in hits.iter_mut().filter(|h| h.engine == "orca") {
                if stmt
                    .query_row([&h.session_id], |r| r.get::<_, bool>(0))
                    .map_err(|e| e.to_string())?
                {
                    h.card_state = "hidden".into();
                }
            }
        }
        Ok(())
    })
}

#[derive(Default, Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(default, rename_all = "camelCase")]
pub struct SessionKey {
    pub engine: String,
    pub id: String,
}

#[derive(Default, Clone, Debug, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ArchiveRequest {
    pub archive: bool,
    pub project_ids: Vec<String>,
    pub sessions: Vec<SessionKey>,
    pub exact: bool,
    pub stale_days: Option<u32>,
    pub sessions_only: bool,
    pub dry_run: bool,
    pub restore_stage: Option<LifecycleStage>,
}

#[derive(Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveActionReport {
    pub archive: bool,
    pub project_ids: Vec<String>,
    pub sessions: Vec<SessionKey>,
    pub t3_project_ids: Vec<String>,
    pub skipped_running: usize,
    pub skipped_protected: usize,
    pub t3_offline_pending: bool,
    pub errors: Vec<String>,
}

#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Snapshot {
    previous_stage: Option<LifecycleStage>,
    sessions: HashSet<SessionKey>,
    pending_t3_sync: Option<bool>,
    pending_threads: Option<HashSet<String>>,
}
type State = HashMap<String, Snapshot>;
fn load(db: &Database) -> Result<State, String> {
    db.get_setting(STATE)?
        .map(|s| serde_json::from_str(&s).map_err(|e| e.to_string()))
        .transpose()
        .map(Option::unwrap_or_default)
}
fn save(db: &Database, state: &State) -> Result<(), String> {
    db.set_setting(
        STATE,
        &serde_json::to_string(state).map_err(|e| e.to_string())?,
    )
}
pub fn pending_ids(db: &Database) -> Result<HashSet<String>, String> {
    Ok(load(db)?
        .into_iter()
        .filter_map(|(id, s)| s.pending_t3_sync.map(|_| id))
        .collect())
}
fn key(engine: &str, id: &str) -> SessionKey {
    SessionKey {
        engine: engine.into(),
        id: id.into(),
    }
}
fn timestamp(s: Option<&str>) -> Option<i64> {
    s?.parse::<chrono::DateTime<chrono::FixedOffset>>()
        .ok()
        .map(|d| d.timestamp())
}

#[derive(Default)]
struct Row {
    key: SessionKey,
    alias: Option<String>,
    cwd: Option<String>,
    owner: Option<String>,
    archived: bool,
    running: bool,
    protected: bool,
    pinned: bool,
    bookmarked: bool,
    updated: Option<i64>,
    rollout: Option<String>,
}
fn running(state: &str) -> bool {
    matches!(state, "working" | "running" | "in_progress")
}
// Use the closest managed ancestor. A nested repository must never be
// archived just because its parent was selected.
fn project_roots(projects: &[ProjectRecord]) -> HashMap<String, &ProjectRecord> {
    projects.iter().map(|p| (path_key(&p.path), p)).collect()
}
fn owner<'a>(roots: &HashMap<String, &'a ProjectRecord>, cwd: &str) -> Option<&'a ProjectRecord> {
    let key = path_key(cwd);
    let mut candidate = key.as_str();
    loop {
        if let Some(project) = roots.get(candidate) {
            return Some(*project);
        }
        let sep = candidate.rfind('\\')?;
        if sep == 2 && candidate.as_bytes()[1] == b':' {
            return roots.get(&candidate[..3]).copied();
        }
        candidate = &candidate[..sep];
    }
}
fn inventory(
    db: &Database,
    req: &ArchiveRequest,
    report: &mut ArchiveActionReport,
    enabled: &[String],
) -> Result<(Vec<Row>, HashSet<String>), String> {
    let needed = |engine: &str| {
        !req.project_ids.is_empty()
            || (req.stale_days.is_some() && enabled.iter().any(|e| e == engine))
            || req.sessions.iter().any(|k| k.engine == engine)
    };
    let mut rows = Vec::new();
    let mut protected = HashSet::new();
    if needed("claude") {
        agent_stealth::invalidate_stealth_cache();
        match agent_stealth::inspect_agent_stealth_state() {
            Ok(ov) => {
                protected.extend(ov.protected_project_paths.iter().map(|p| path_key(p)));
                rows.extend(ov.visible_agents.into_iter().map(|a| Row {
                    key: key("claude", &a.id),
                    alias: a.session_id,
                    cwd: a.cwd,
                    running: running(&a.state),
                    pinned: a.is_pinned,
                    protected: a.is_protected,
                    updated: timestamp(a.updated_at.as_deref()),
                    ..Default::default()
                }));
                rows.extend(ov.hidden_agents.into_iter().map(|a| Row {
                    key: key("claude", &a.record.id),
                    alias: a.record.session_id,
                    cwd: a.record.cwd,
                    archived: true,
                    ..Default::default()
                }));
            }
            Err(e) if req.stale_days.is_some() => return Err(e),
            Err(e) => report.errors.push(e),
        }
    }
    if needed("agy") {
        let mut agy =
            antigravity::list_agy_sessions(db.get_settings()?.include_agy_desktop_sessions);
        decorate_agy(db, &mut agy);
        let meta = db.get_agy_session_meta_map()?;
        rows.extend(agy.into_iter().map(|a| Row {
            key: key("agy", &a.id),
            cwd: a.cwd.or_else(|| a.workspaces.first().cloned()),
            archived: a.is_archived,
            running: running(&a.state),
            pinned: meta.get(&a.id).is_some_and(|m| m.0),
            updated: a.updated_ts,
            ..Default::default()
        }));
    }
    if needed("codex") {
        match codex::list_codex_sessions(true) {
            Ok(list) => rows.extend(list.into_iter().map(|a| Row {
                key: key("codex", &a.id),
                cwd: a.cwd,
                archived: a.archived,
                pinned: a.is_pinned,
                updated: a.updated_ts,
                rollout: a.rollout_path,
                ..Default::default()
            })),
            Err(e) => report.errors.push(e),
        }
    }
    if needed("orca") {
        let local_archived: HashSet<String> = db
            .with_read_conn(orca_rows)
            .unwrap_or_default()
            .into_iter()
            .map(|r| r.session_id)
            .collect();
        let cached = crate::telemetry::read_orca_sessions_snapshot(db).unwrap_or_default();
        let mut seen_ids: HashSet<String> = HashSet::new();
        for o in cached {
            seen_ids.insert(o.orca_session_id.clone());
            let cwd = o.repo_path.clone().or(o.worktree_path.clone());
            rows.push(Row {
                key: key("orca", &o.orca_session_id),
                cwd,
                archived: local_archived.contains(&o.orca_session_id) || o.is_worktree_archived,
                running: running(&o.state),
                pinned: o.is_pinned,
                updated: (o.updated_ts > 0).then_some(o.updated_ts),
                ..Default::default()
            });
        }
        // Also allow explicit unarchive/archive of session IDs present only in request or local table
        for k in req.sessions.iter().filter(|k| k.engine == "orca") {
            if seen_ids.insert(k.id.clone()) {
                rows.push(Row {
                    key: k.clone(),
                    archived: local_archived.contains(&k.id),
                    ..Default::default()
                });
            }
        }
    }
    Ok((rows, protected))
}

fn prepare_transition(
    db: &Database,
    targets: &[&ProjectRecord],
    archive: bool,
    exact: bool,
    state: &mut State,
) -> Result<(), String> {
    for p in targets {
        let snap = state.entry(p.id.clone()).or_default();
        if archive {
            // A completed prior rollback may leave missing or independently
            // re-archived IDs. Never carry those into a new archive cycle,
            // EXCEPT during an exact rollback/undo (`exact == true`) where
            // remaining still-archived sessions must stay in the snapshot.
            if !exact {
                if snap.pending_t3_sync == Some(false) {
                    snap.sessions.retain(|k| k.engine == "t3");
                } else {
                    snap.sessions.clear();
                }
            }
            snap.previous_stage = Some(p.stage.clone());
        } else {
            for id in db.peek_project_t3_archive_snapshot(&p.path)? {
                snap.sessions.insert(key("t3", &id));
            }
            for id in db.peek_project_archive_stealth_snapshot(&p.path)? {
                snap.sessions.insert(key("claude", &id));
            }
        }
        snap.pending_t3_sync = Some(archive);
        snap.pending_threads = None;
    }
    Ok(())
}

#[cfg(test)]
fn transition(
    db: &Database,
    targets: &[&ProjectRecord],
    archive: bool,
    restore_stage: Option<&LifecycleStage>,
    state: &mut State,
) -> Result<(), String> {
    transition_with_mode(db, targets, archive, restore_stage, false, state)
}

fn transition_with_mode(
    db: &Database,
    targets: &[&ProjectRecord],
    archive: bool,
    restore_stage: Option<&LifecycleStage>,
    exact: bool,
    state: &mut State,
) -> Result<(), String> {
    prepare_transition(db, targets, archive, exact, state)?;
    db.with_conn(|c| {
        let tx = c.transaction().map_err(|e| e.to_string())?;
        for p in targets {
            if !archive && !p.is_archived() {
                continue;
            }
            let stage = if archive {
                LifecycleStage::Archived
            } else if let Some(explicit_stage) = restore_stage.filter(|s| **s != LifecycleStage::Archived) {
                explicit_stage.clone()
            } else if p.stage == LifecycleStage::Archived {
                state[&p.id]
                    .previous_stage
                    .clone()
                    .filter(|s| *s != LifecycleStage::Archived)
                    .unwrap_or(LifecycleStage::Active)
            } else {
                p.stage.clone()
            };
            if p.stage != stage || p.is_hidden != archive {
                crate::orca::queue_stage_change(&tx, &p.id)?;
            }
            tx.execute(
                "UPDATE projects SET stage=?1,is_hidden=?2,updated_at=?3 WHERE id=?4",
                params![stage.as_str(), archive, Utc::now().to_rfc3339(), p.id],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO settings(key,value) VALUES (?1,?2)",
            params![
                STATE,
                serde_json::to_string(state).map_err(|e| e.to_string())?
            ],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())
    })?;
    crate::telemetry::bump_telemetry_epoch();
    crate::orca::flush_stage_changes(db, None);
    Ok(())
}

fn set_agy(db: &Database, row: &Row, archive: bool) -> Result<bool, String> {
    db.with_conn(|conn|{
        let n=if archive{
            conn.execute("INSERT OR IGNORE INTO agy_archived_sessions(session_id,cwd,archived_at) VALUES (?1,?2,?3)",params![row.key.id,row.cwd,Utc::now().to_rfc3339()])
        }else{conn.execute("DELETE FROM agy_archived_sessions WHERE session_id=?1",[&row.key.id])};
        n.map(|n|n>0).map_err(|e|e.to_string())
    })
}

fn set_orca(db: &Database, row: &Row, archive: bool) -> Result<bool, String> {
    db.with_conn(|conn| {
        let n = if archive {
            conn.execute(
                "INSERT OR IGNORE INTO orca_archived_sessions(session_id,worktree_path,archived_at) VALUES (?1,?2,?3)",
                params![row.key.id, row.cwd, Utc::now().to_rfc3339()],
            )
        } else {
            conn.execute(
                "DELETE FROM orca_archived_sessions WHERE session_id=?1",
                [&row.key.id],
            )
        };
        n.map(|n| n > 0).map_err(|e| e.to_string())
    })
}

fn local_actions(
    db: &Database,
    chosen: &[&Row],
    report: &mut ArchiveActionReport,
    mut codex_action: impl FnMut(&str, bool) -> Result<String, String>,
) {
    let archive = report.archive;
    let mut claude = Vec::new();
    for row in chosen {
        let result = match row.key.engine.as_str() {
            "claude" => {
                claude.push(row.key.id.clone());
                continue;
            }
            "agy" => set_agy(db, row, archive),
            "orca" => {
                let r = set_orca(db, row, archive);
                if matches!(r, Ok(true)) {
                    crate::orca::invalidate_orca_overview_cache();
                }
                r
            }
            "codex" => {
                // Earlier operations in a batch may have taken several seconds.
                if codex::rollout_running(row.rollout.as_deref()) {
                    report.skipped_running += 1;
                    continue;
                }
                codex_action(&row.key.id, archive).map(|_| true)
            }
            _ => continue,
        };
        match result {
            Ok(true) => report.sessions.push(row.key.clone()),
            Err(e) => report.errors.push(e),
            _ => {}
        }
    }
    if !claude.is_empty() {
        let result = if archive {
            agent_stealth::hide_agent_sessions(&claude, false)
        } else {
            agent_stealth::restore_agent_sessions(&claude, Some(false))
        };
        match result {
            Ok(rep) => {
                report.skipped_running += rep.skipped_working.len();
                report.errors.extend(rep.failed);
                if !archive {
                    let _ = db.mark_agent_sessions_read(&rep.succeeded, &Utc::now().to_rfc3339());
                }
                report
                    .sessions
                    .extend(rep.succeeded.iter().map(|id| key("claude", id)));
            }
            Err(e) => report.errors.push(e),
        }
        agent_stealth::invalidate_stealth_cache();
    }
}

fn t3_rows(ov: &T3Overview) -> impl Iterator<Item = Row> + '_ {
    ov.threads.iter().filter(|t| !t.is_subagent).map(|t| Row {
        key: key("t3", &t.thread_id),
        cwd: Some(t.workspace_root.clone()),
        running: t.is_running || running(&t.latest_run_status),
        pinned: t.is_pinned,
        archived: t.is_archived || t.is_settled,
        updated: timestamp(Some(&t.updated_at)),
        ..Default::default()
    })
}
fn collect_t3_shells_to_sync(
    ov: &T3Overview,
    projects: &[ProjectRecord],
    report_project_ids: &[String],
    threads: &[String],
    archive: bool,
) -> (Vec<String>, Vec<(String, bool)>) {
    let mut shells = Vec::new();
    let mut mapped = Vec::new();
    let mut shell_seen: HashSet<String> = HashSet::new();
    for p in projects
        .iter()
        .filter(|p| report_project_ids.contains(&p.id))
    {
        let pk = path_key(&p.path);
        if let Some(tp) = ov
            .projects
            .iter()
            .find(|t| path_key(&t.workspace_root) == pk)
        {
            if tp.is_archived != archive && shell_seen.insert(tp.project_id.clone()) {
                shells.push(tp.project_id.clone());
            }
            mapped.push((pk, tp.is_pinned));
        }
    }
    // Unarchiving any T3 thread must also unarchive its archived parent T3 project shell,
    // otherwise the thread remains hidden inside an archived project in T3 and excluded from
    // active overview counts.
    if !archive && !threads.is_empty() {
        let tid_set: HashSet<&str> = threads.iter().map(String::as_str).collect();
        let parent_project_ids: HashSet<&str> = ov
            .threads
            .iter()
            .filter(|th| tid_set.contains(th.thread_id.as_str()))
            .map(|th| th.project_id.as_str())
            .collect();
        for tp in &ov.projects {
            if tp.is_archived
                && parent_project_ids.contains(tp.project_id.as_str())
                && shell_seen.insert(tp.project_id.clone())
            {
                shells.push(tp.project_id.clone());
                let pk = path_key(&tp.workspace_root);
                if !pk.is_empty() && !mapped.iter().any(|(existing, _)| existing == &pk) {
                    mapped.push((pk, tp.is_pinned));
                }
            }
        }
    }
    (shells, mapped)
}

fn t3_apply(
    db: &Database,
    home: Option<&str>,
    projects: &[ProjectRecord],
    ov: Option<&T3Overview>,
    state: &mut State,
    threads: &[String],
    report: &mut ArchiveActionReport,
) -> Result<(), String> {
    let Some(ov) = ov.filter(|o| o.env.server_online) else {
        report.t3_offline_pending = !report.project_ids.is_empty();
        if !threads.is_empty() && report.project_ids.is_empty() {
            report.errors.push("T3 离线，未变更线程".into());
        }
        return Ok(());
    };
    let archive = report.archive;
    let action = if archive { "archive" } else { "unarchive" };
    let start = report.errors.len();
    let mut baselines = db.get_t3_sync_baselines()?;
    let (shells, mapped) =
        collect_t3_shells_to_sync(ov, projects, &report.project_ids, threads, archive);
    if !shells.is_empty() {
        let req = T3ProjectBatchRequest {
            project_ids: shells,
            home_override: home.map(str::to_owned),
            action: action.into(),
            force_remove: false,
            default_provider: None,
            default_model: None,
            default_thread_env_mode: None,
            dry_run: false,
        };
        match t3code::run_t3_project_batch_core(None, &req, projects) {
            Ok(rep) => {
                if rep.items.len() != req.project_ids.len() {
                    report.errors.push("T3 项目操作未完成".into());
                }
                report.t3_project_ids.extend(
                    rep.items
                        .iter()
                        .filter(|i| i.status == "ok")
                        .map(|i| i.id.clone()),
                );
                report.errors.extend(
                    rep.items
                        .into_iter()
                        .filter(|i| i.status == "failed")
                        .map(|i| i.detail),
                );
            }
            Err(e) => report.errors.push(e),
        }
    }
    if !threads.is_empty() {
        let req = T3ThreadBatchRequest {
            thread_ids: threads.to_vec(),
            home_override: home.map(str::to_owned),
            action: action.into(),
            skip_running: true,
            skip_pinned: false,
            dry_run: false,
            text_arg: None,
            replace_with: None,
        };
        match t3code::run_t3_thread_batch(None, &req, projects) {
            Ok(rep) => {
                if rep.items.len() != threads.len() {
                    report.errors.push("T3 线程操作未完成".into());
                }
                for item in rep.items {
                    match item.status.as_str() {
                        "ok" => report.sessions.push(key("t3", &item.id)),
                        "failed" => report.errors.push(item.detail),
                        _ if item.detail.contains("运行") => report.skipped_running += 1,
                        _ => {}
                    }
                }
            }
            Err(e) => report.errors.push(e),
        }
    }
    if report.errors.len() == start && report.skipped_running == 0 {
        let has_mapped = !mapped.is_empty();
        for (pk, pinned) in mapped {
            baselines.insert(
                pk,
                T3SyncBaseline {
                    archived: archive,
                    pinned: !archive && pinned,
                },
            );
        }
        if has_mapped {
            db.save_t3_sync_baselines(&baselines)?;
        }
        for id in &report.project_ids {
            if let Some(s) = state.get_mut(id) {
                s.pending_t3_sync = None;
                s.pending_threads = None;
            }
        }
    } else {
        report.t3_offline_pending = !report.project_ids.is_empty();
    }
    Ok(())
}

fn remember(state: &mut State, rows: &[Row], report: &ArchiveActionReport) {
    let changed: HashSet<_> = report.sessions.iter().collect();
    for row in rows.iter().filter(|r| changed.contains(&r.key)) {
        if let Some(id) = &row.owner {
            if let Some(s) = state.get_mut(id) {
                if report.archive && report.project_ids.contains(id) {
                    s.sessions.insert(row.key.clone());
                } else if !report.archive {
                    s.sessions.remove(&row.key);
                }
            }
        }
    }
}
fn choose(
    row: &Row,
    req: &ArchiveRequest,
    snap: Option<&Snapshot>,
    explicit: bool,
    stale: bool,
    report: &mut ArchiveActionReport,
) -> bool {
    if row.archived == req.archive {
        return false;
    }
    let linked = !req.exact
        && snap.is_some_and(|s| {
            if req.archive {
                true
            } else {
                s.sessions.contains(&row.key)
            }
        });
    if !(linked || explicit || stale) {
        return false;
    }
    if row.running {
        report.skipped_running += 1;
        return false;
    }
    if req.archive
        && (row.protected || (req.stale_days.is_some() && (row.pinned || row.bookmarked)))
    {
        report.skipped_protected += 1;
        return false;
    }
    true
}

fn find_auto_promoted_project_ids(
    projects: &[ProjectRecord],
    rows: &[Row],
    explicit: &HashSet<&SessionKey>,
    explicit_project_ids: &HashSet<String>,
    t3_online: bool,
) -> HashSet<String> {
    let mut owner_ids: HashSet<String> = HashSet::new();
    for r in rows {
        if !r.archived || r.running {
            continue;
        }
        if r.key.engine == "t3" && !t3_online {
            continue;
        }
        let selected = explicit.contains(&r.key)
            || r.alias
                .as_ref()
                .is_some_and(|a| explicit.contains(&key(&r.key.engine, a)));
        if selected {
            if let Some(oid) = &r.owner {
                owner_ids.insert(oid.clone());
            }
        }
    }
    projects
        .iter()
        .filter(|p| {
            p.is_archived()
                && owner_ids.contains(&p.id)
                && !explicit_project_ids.contains(&p.id)
        })
        .map(|p| p.id.clone())
        .collect()
}

pub use apply as apply_archive_action;

pub fn apply(
    db: &Database,
    home: Option<&str>,
    req: ArchiveRequest,
) -> Result<ArchiveActionReport, String> {
    apply_inner(db, home, req, false)
}

// Legacy restore callers can request a pending snapshot even after a local-only stage change.
pub(crate) fn restore_linked(
    db: &Database,
    home: Option<&str>,
    id: &str,
) -> Result<ArchiveActionReport, String> {
    apply_inner(
        db,
        home,
        ArchiveRequest {
            project_ids: vec![id.to_string()],
            ..Default::default()
        },
        true,
    )
}

fn apply_inner(
    db: &Database,
    home: Option<&str>,
    req: ArchiveRequest,
    restore_visible: bool,
) -> Result<ArchiveActionReport, String> {
    let _guard = LOCK.lock().map_err(|e| e.to_string())?;
    let mut state = load(db)?;
    let projects = db.list_projects()?;
    let mut report = ArchiveActionReport {
        archive: req.archive,
        ..Default::default()
    };
    let deadline = req
        .stale_days
        .map(|days| Utc::now().timestamp() - i64::from(days.max(1)) * 86400);
    if deadline.is_some() && !req.archive {
        return Err("超期筛选仅支持归档".into());
    }
    let enabled = db.get_settings()?.enabled_ai_engines;
    if req.project_ids.is_empty() && req.sessions.is_empty() && deadline.is_none() {
        return Ok(report);
    }
    let mut targets: Vec<_> = projects
        .iter()
        .filter(|p| {
            !req.sessions_only
                && (p.is_archived() != req.archive || restore_visible)
                && req.project_ids.contains(&p.id)
        })
        .collect();
    let explicit_project_ids: HashSet<String> = targets.iter().map(|p| p.id.clone()).collect();
    let (mut rows, protected) = inventory(db, &req, &mut report, &enabled)?;
    let mut ov = if !targets.is_empty()
        || (deadline.is_some() && enabled.iter().any(|e| e == "t3"))
        || req.sessions.iter().any(|k| k.engine == "t3")
    {
        t3code::get_t3_overview(home, &projects).ok()
    } else {
        None
    };
    if ov.is_none() && req.sessions.iter().any(|k| k.engine == "t3") && targets.is_empty() {
        report
            .errors
            .push("无法读取 T3 会话，请检查服务状态".into());
    }
    if let Some(o) = &ov {
        rows.extend(t3_rows(o));
    }
    let bookmarked_keys = db.list_bookmarked_session_keys().unwrap_or_default();
    let roots = project_roots(&projects);
    for row in &mut rows {
        let primary_key = format!("{}:{}", row.key.engine, row.key.id);
        row.bookmarked = bookmarked_keys.contains(&primary_key)
            || row
                .alias
                .as_deref()
                .is_some_and(|a| bookmarked_keys.contains(&format!("{}:{}", row.key.engine, a)));
        if let Some(p) = row.cwd.as_deref().and_then(|cwd| owner(&roots, cwd)) {
            row.owner = Some(p.id.clone());
            if let Some(cut) = deadline {
                if row.key.engine == "codex"
                    && !row.archived
                    && row.updated.is_some_and(|ts| ts < cut)
                {
                    row.running = codex::rollout_running(row.rollout.as_deref());
                }
                row.protected |= p.is_pinned || protected.contains(&path_key(&p.path));
            }
        }
    }
    let explicit: HashSet<_> = req.sessions.iter().collect();
    // Restoring any session owned by an archived project automatically restores that
    // owner project too (keeping AI-PM stage and T3 project shell consistent), while
    // restoring ONLY the explicitly requested session(s) rather than expanding the
    // project's full archive snapshot.
    let mut auto_promoted_ids: HashSet<String> = HashSet::new();
    if !req.archive && !explicit.is_empty() {
        let t3_online = ov.as_ref().is_some_and(|o| o.env.server_online);
        auto_promoted_ids = find_auto_promoted_project_ids(
            &projects,
            &rows,
            &explicit,
            &explicit_project_ids,
            t3_online,
        );
        for p in &projects {
            if auto_promoted_ids.contains(&p.id) {
                targets.push(p);
            }
        }
        if !auto_promoted_ids.is_empty() && ov.is_none() && enabled.iter().any(|e| e == "t3") {
            ov = t3code::get_t3_overview(home, &projects).ok();
        }
    }
    if deadline.is_none() && !targets.is_empty() && !req.dry_run {
        transition_with_mode(
            db,
            &targets,
            req.archive,
            req.restore_stage.as_ref(),
            req.exact,
            &mut state,
        )?;
    }
    if let Some(cut) = deadline {
        targets.retain(|p| {
            !req.sessions_only
                && !p.is_pinned
                && !protected.contains(&path_key(&p.path))
                && timestamp(Some(&p.updated_at)).is_some_and(|t| t < cut)
                && !rows.iter().any(|r| {
                    r.owner.as_ref() == Some(&p.id)
                        && !r.archived
                        && (r.running
                            || r.pinned
                            || r.protected
                            || r.updated.is_none_or(|t| t >= cut))
                })
        });
        if !targets.is_empty() && !req.dry_run {
            transition_with_mode(db, &targets, true, None, req.exact, &mut state)?;
        }
    }
    if req.dry_run {
        // Simulate the same linked-session selection without persisting snapshots or stages.
        prepare_transition(db, &targets, req.archive, req.exact, &mut state)?;
    }
    report.project_ids = targets.iter().map(|p| p.id.clone()).collect();
    let ids: HashSet<_> = report.project_ids.clone().into_iter().collect();
    let chosen: Vec<_> = rows
        .iter()
        .filter(|r| {
            let snap = r
                .owner
                .as_ref()
                .filter(|id| ids.contains(*id) && !auto_promoted_ids.contains(*id))
                .and_then(|id| state.get(id));
            let selected = explicit.contains(&r.key)
                || r.alias
                    .as_ref()
                    .is_some_and(|a| explicit.contains(&key(&r.key.engine, a)));
            let stale = deadline.is_some_and(|cut| r.updated.is_some_and(|t| t < cut))
                && enabled.contains(&r.key.engine)
                && (req.project_ids.is_empty() || r.owner.as_ref().is_some_and(|id| req.project_ids.contains(id)));
            choose(r, &req, snap, selected, stale, &mut report)
        })
        .collect();
    if req.dry_run {
        report.sessions = chosen.iter().map(|r| r.key.clone()).collect();
        return Ok(report);
    }
    if chosen.is_empty() && targets.is_empty() {
        return Ok(report);
    }
    let tids: Vec<_> = chosen
        .iter()
        .filter(|r| r.key.engine == "t3")
        .map(|r| r.key.id.clone())
        .collect();
    if req.archive && (ov.as_ref().is_some_and(|o| o.env.state_db_exists) || req.exact) {
        for p in &targets {
            state.get_mut(&p.id).unwrap().pending_threads = Some(
                chosen
                    .iter()
                    .filter(|r| r.key.engine == "t3" && r.owner.as_ref() == Some(&p.id))
                    .map(|r| r.key.id.clone())
                    .collect(),
            );
        }
    } else if !req.archive && (req.exact || !auto_promoted_ids.is_empty()) {
        for p in &targets {
            if req.exact || auto_promoted_ids.contains(&p.id) {
                state.get_mut(&p.id).unwrap().pending_threads = Some(
                    chosen
                        .iter()
                        .filter(|r| r.key.engine == "t3" && r.owner.as_ref() == Some(&p.id))
                        .map(|r| r.key.id.clone())
                        .collect(),
                );
            }
        }
    }
    local_actions(db, &chosen, &mut report, codex::archive_codex_session);
    remember(&mut state, &rows, &report);
    save(db, &state)?;
    // Keep the short-query metadata path current without rebuilding the index.
    db.with_conn(|c| {
        for k in report.sessions.iter().filter(|k| k.engine == "codex") {
            c.execute(
                "UPDATE session_search_meta SET archived=?1 WHERE engine='codex' AND session_id=?2",
                params![req.archive, k.id],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    })?;
    t3_apply(
        db,
        home,
        &projects,
        ov.as_ref(),
        &mut state,
        &tids,
        &mut report,
    )?;
    remember(&mut state, &rows, &report);
    save(db, &state)?;
    if !req.archive {
        for p in targets {
            let restored = |engine: &str| {
                report
                    .sessions
                    .iter()
                    .filter(|s| s.engine == engine)
                    .map(|s| s.id.clone())
                    .collect::<Vec<_>>()
            };
            db.consume_project_t3_archive_snapshot_ids(&p.path, &restored("t3"))?;
            db.consume_project_archive_stealth_snapshot_ids(&p.path, &restored("claude"))?;
        }
    }
    Ok(report)
}

pub fn retry(db: &Database, home: Option<&str>) -> Result<bool, String> {
    retry_selected(db, home, None)
}

pub(crate) fn retry_selected(db: &Database, home: Option<&str>, targets: Option<&[String]>) -> Result<bool, String> {
    let selected = |id: &String| targets.is_none_or(|ids| ids.contains(id));
    let _guard = LOCK.lock().map_err(|e| e.to_string())?;
    let mut state = load(db)?;
    if !state.iter().any(|(id, s)| selected(id) && s.pending_t3_sync.is_some()) {
        return Ok(false);
    }
    let projects = db.list_projects()?;
    // A newer local-only CLI change supersedes any older disconnected intent.
    let old_len = state.len();
    state.retain(|id, _| !selected(id) || projects.iter().any(|p| p.id == *id));
    let mut obsolete = state.len() != old_len;
    for p in projects.iter().filter(|p| selected(&p.id)) {
        if let Some(s) = state.get_mut(&p.id) {
            if s.pending_t3_sync.is_some_and(|v| v != p.is_archived()) {
                s.pending_t3_sync = None;
                s.pending_threads = None;
                obsolete = true;
            }
        }
    }
    if obsolete {
        save(db, &state)?;
    }
    let Ok(ov) = t3code::get_t3_overview(home, &projects) else {
        return Ok(false);
    };
    if !ov.env.server_online {
        return Ok(false);
    }
    let mut rows: Vec<_> = t3_rows(&ov).collect();
    let roots = project_roots(&projects);
    for row in &mut rows {
        row.owner = row
            .cwd
            .as_deref()
            .and_then(|path| owner(&roots, path))
            .map(|p| p.id.clone());
    }
    let mut changed = false;
    for archive in [true, false] {
        let project_ids: Vec<_> = projects
            .iter()
            .filter(|p| {
                selected(&p.id) && p.is_archived() == archive
                    && state
                        .get(&p.id)
                        .is_some_and(|s| s.pending_t3_sync == Some(archive))
            })
            .map(|p| p.id.clone())
            .collect();
        if project_ids.is_empty() {
            continue;
        }
        let mut report = ArchiveActionReport {
            archive,
            project_ids,
            ..Default::default()
        };
        let tids: Vec<_> = rows
            .iter()
            .filter(|r| {
                r.archived != archive
                    && r.owner.as_ref().is_some_and(|id| {
                        if !report.project_ids.contains(id) {
                            return false;
                        }
                        let s = &state[id];
                        if archive {
                            s.pending_threads
                                .as_ref()
                                .is_none_or(|ids| ids.contains(&r.key.id))
                        } else {
                            s.pending_threads.as_ref().map_or_else(
                                || s.sessions.contains(&r.key),
                                |ids| ids.contains(&r.key.id),
                            )
                        }
                    })
            })
            .filter(|r| {
                if r.running { report.skipped_running += 1; }
                !r.running
            })
            .map(|r| r.key.id.clone())
            .collect();
        t3_apply(
            db,
            home,
            &projects,
            Some(&ov),
            &mut state,
            &tids,
            &mut report,
        )?;
        remember(&mut state, &rows, &report);
        save(db, &state)?;
        changed |= !report.t3_offline_pending;
    }
    Ok(changed)
}

pub fn previous_stage(db: &Database, id: &str) -> Result<LifecycleStage, String> {
    Ok(load(db)?
        .get(id)
        .and_then(|s| s.previous_stage.clone())
        .filter(|s| *s != LifecycleStage::Archived)
        .unwrap_or(LifecycleStage::Active))
}

pub fn managed_ids(db: &Database) -> Result<HashSet<String>, String> {
    Ok(load(db)?.into_keys().collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(engine: &str, id: &str, owner: &str) -> Row {
        Row {
            key: key(engine, id),
            owner: Some(owner.into()),
            cwd: Some("E:/demo".into()),
            ..Default::default()
        }
    }

    #[test]
    fn nested_repository_has_its_own_archive_boundary() {
        let db = Database::open_in_memory().unwrap();
        let parent = db.upsert_discovered_project("E:/Demo", true).unwrap();
        let nested = db
            .upsert_discovered_project("E:/demo/Nested", true)
            .unwrap();
        let projects = db.list_projects().unwrap();
        let roots = project_roots(&projects);
        assert_eq!(owner(&roots, "e:/demo/nested/src").unwrap().id, nested.id);
        assert_eq!(owner(&roots, "E:/demo/other").unwrap().id, parent.id);
        assert!(owner(&roots, "E:/demo-other").is_none());
    }

    #[test]
    fn project_archive_round_trip_only_reverses_successful_changes() {
        let db = Database::open_in_memory().unwrap();
        db.set_setting("primary_workbench", "orca").unwrap();
        db.set_setting("enabled_ai_engines", r#"["orca"]"#).unwrap();
        let project = db.upsert_discovered_project("E:/demo", true).unwrap();
        let mut state = State::new();
        let mut rows = vec![
            row("agy", "new", &project.id),
            row("codex", "codex-1", &project.id),
            row("agy", "old", &project.id),
            row("t3", "running", &project.id),
            row("claude", "running", &project.id),
            row("codex", "failed", &project.id),
        ];
        rows[2].archived = true;
        rows[3].running = true;
        rows[4].running = true;
        assert!(set_agy(&db, &rows[2], true).unwrap());
        transition(&db, &[&project], true, None, &mut state).unwrap();
        let stored = db.get_project(&project.id).unwrap().unwrap();
        assert!(stored.is_hidden && stored.stage == LifecycleStage::Archived);
        assert_eq!(
            db.get_setting("orca_pending_stage_sync_ids")
                .unwrap()
                .unwrap(),
            serde_json::json!([project.id]).to_string()
        );
        let mut report = ArchiveActionReport {
            archive: true,
            project_ids: vec![project.id.clone()],
            ..Default::default()
        };
        let req = ArchiveRequest {
            archive: true,
            ..Default::default()
        };
        let chosen: Vec<_> = rows
            .iter()
            .filter(|r| choose(r, &req, state.get(&project.id), false, false, &mut report))
            .collect();
        local_actions(&db, &chosen, &mut report, |id, archive| {
            assert!(archive);
            if id == "failed" {
                Err("mock failure".into())
            } else {
                Ok(id.to_string())
            }
        });
        assert_eq!(report.skipped_running, 2);
        assert_eq!(report.errors.len(), 1);
        assert_eq!(report.sessions.len(), 2);
        remember(&mut state, &rows, &report);
        save(&db, &state).unwrap();
        let mut state = load(&db).unwrap();
        transition(&db, &[&stored], false, None, &mut state).unwrap();
        let after = db.get_project(&project.id).unwrap().unwrap();
        assert_eq!(after.stage, project.stage);
        assert!(!after.is_archived());
        rows[0].archived = true;
        rows[1].archived = true;
        let mut restore = ArchiveActionReport::default();
        let selected: Vec<_> = rows
            .iter()
            .filter(|r| {
                choose(
                    r,
                    &ArchiveRequest::default(),
                    state.get(&project.id),
                    false,
                    false,
                    &mut restore,
                )
            })
            .collect();
        local_actions(&db, &selected, &mut restore, |id, archive| {
            assert_eq!(id, "codex-1");
            assert!(!archive);
            Ok(id.into())
        });
        assert_eq!(restore.sessions, report.sessions);
        let left = db.with_read_conn(agy_rows).unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].session_id, "old");
        assert!(!choose(
            &rows[2],
            &ArchiveRequest::default(),
            None,
            false,
            false,
            &mut restore
        ));
        assert!(!choose(
            &row("agy", "created-after-restore", &project.id),
            &ArchiveRequest {
                archive: true,
                exact: true,
                ..Default::default()
            },
            state.get(&project.id),
            false,
            false,
            &mut report
        ));
    }

    #[test]
    fn soft_archive_and_pending_intent_survive_backups_and_legacy_import() {
        let db = Database::open_in_memory().unwrap();
        let p = db.upsert_discovered_project("E:/demo", true).unwrap();
        let r = row("agy", "soft", &p.id);
        assert!(set_agy(&db, &r, true).unwrap());
        assert!(!set_agy(&db, &r, true).unwrap());
        transition(&db, &[&p], true, None, &mut State::new()).unwrap();
        let json = serde_json::to_value(db.export_backup().unwrap()).unwrap();
        let dest = Database::open_in_memory().unwrap();
        dest.import_backup(serde_json::from_value(json.clone()).unwrap())
            .unwrap();
        assert_eq!(dest.with_read_conn(agy_rows).unwrap().len(), 1);
        assert!(pending_ids(&dest).unwrap().contains(&p.id));
        let mut hit = crate::session_search::SessionSearchHit {
            engine: "agy".into(),
            session_id: "soft".into(),
            short_id: String::new(),
            jsonl_path: String::new(),
            cwd: None,
            name: String::new(),
            snippet: String::new(),
            updated_ts: 0,
            card_state: "visible".into(),
        };
        decorate_hits(&dest, std::slice::from_mut(&mut hit)).unwrap();
        assert_eq!(hit.card_state, "hidden");
        let mut old = json;
        old.as_object_mut().unwrap().remove("agyArchivedSessions");
        old.as_object_mut().unwrap().remove("archiveSettings");
        dest.import_backup(serde_json::from_value(old).unwrap())
            .unwrap();
        assert!(dest.with_read_conn(agy_rows).unwrap().is_empty());
        assert!(pending_ids(&dest).unwrap().is_empty());
    }

    #[test]
    fn offline_latest_intent_wins_and_online_convergence_is_idempotent() {
        let db = Database::open_in_memory().unwrap();
        let p = db.upsert_discovered_project("E:/demo", true).unwrap();
        let mut state = State::new();
        transition(&db, &[&p], true, None, &mut state).unwrap();
        let mut report = ArchiveActionReport {
            archive: true,
            project_ids: vec![p.id.clone()],
            ..Default::default()
        };
        t3_apply(
            &db,
            None,
            std::slice::from_ref(&p),
            None,
            &mut state,
            &[],
            &mut report,
        )
        .unwrap();
        assert!(report.t3_offline_pending);
        assert_eq!(load(&db).unwrap()[&p.id].pending_t3_sync, Some(true));
        let archived = db.get_project(&p.id).unwrap().unwrap();
        transition(&db, &[&archived], false, None, &mut state).unwrap();
        assert_eq!(load(&db).unwrap()[&p.id].pending_t3_sync, Some(false));
        let mut online = t3code::get_t3_overview(Some("Z:/ai-pm-fixture-missing"), &[]).unwrap();
        online.env.server_online = true;
        online.projects.push(t3code::T3ProjectEntry {
            project_id: "tp".into(),
            workspace_root: p.path.clone(),
            title: String::new(),
            path_exists: true,
            default_provider: None,
            default_model: None,
            default_thread_env_mode: None,
            scripts_count: 0,
            tracked_folders_count: 0,
            auto_pull: false,
            is_pinned: false,
            pinned_at: None,
            is_archived: false,
            archived_at: None,
            created_at: String::new(),
            updated_at: String::new(),
            thread_count: 0,
            active_thread_count: 0,
            archived_thread_count: 0,
            running_thread_count: 0,
            linked_ai_pm_project_id: None,
            linked_ai_pm_project_name: None,
        });
        let mut rep = ArchiveActionReport {
            project_ids: vec![p.id.clone()],
            ..Default::default()
        };
        t3_apply(
            &db,
            None,
            std::slice::from_ref(&p),
            Some(&online),
            &mut state,
            &[],
            &mut rep,
        )
        .unwrap();
        save(&db, &state).unwrap();
        assert!(!db.get_t3_sync_baselines().unwrap()[&path_key(&p.path)].archived);
        assert!(pending_ids(&db).unwrap().is_empty());
        assert!(!retry(&db, None).unwrap());
    }

    #[test]
    fn standby_visibility_and_stale_safety() {
        let db = Database::open_in_memory().unwrap();
        let mut p = db.upsert_discovered_project("E:/demo", true).unwrap();
        p.stage = LifecycleStage::Standby;
        assert!(!p.is_archived());
        let mut state = State::new();
        transition(&db, &[&p], true, None, &mut state).unwrap();
        let stored = db.get_project(&p.id).unwrap().unwrap();
        transition(&db, &[&stored], false, None, &mut state).unwrap();
        assert_eq!(
            db.get_project(&p.id).unwrap().unwrap().stage,
            LifecycleStage::Standby
        );
        let req = ArchiveRequest {
            archive: true,
            stale_days: Some(30),
            ..Default::default()
        };
        let mut rep = ArchiveActionReport::default();
        let mut r = row("agy", "busy", &p.id);
        r.running = true;
        assert!(!choose(&r, &req, None, false, true, &mut rep));
        r.running = false;
        r.pinned = true;
        assert!(!choose(&r, &req, None, false, true, &mut rep));
        r.pinned = false;
        r.bookmarked = true;
        assert!(!choose(&r, &req, None, false, true, &mut rep));
        // Manual explicit archive (no stale_days) still allows archiving a bookmarked session
        let manual_req = ArchiveRequest {
            archive: true,
            exact: true,
            ..Default::default()
        };
        assert!(choose(&r, &manual_req, None, true, false, &mut rep));
        r.bookmarked = false;
        r.protected = true;
        assert!(!choose(&r, &req, None, false, true, &mut rep));
        assert_eq!((rep.skipped_running, rep.skipped_protected), (1, 3));
    }

    #[test]
    fn restore_stage_override_and_dry_run_and_settled_t3_unification() {
        let db = Database::open_in_memory().unwrap();
        let p = db.upsert_discovered_project("E:/demo", true).unwrap();
        let mut state = State::new();
        transition(&db, &[&p], true, None, &mut state).unwrap();
        let archived = db.get_project(&p.id).unwrap().unwrap();
        assert!(archived.is_archived());

        // Restoring with explicit target stage honors Standby instead of reverting to Active/Inbox
        transition(
            &db,
            &[&archived],
            false,
            Some(&LifecycleStage::Standby),
            &mut state,
        )
        .unwrap();
        let restored = db.get_project(&p.id).unwrap().unwrap();
        assert_eq!(restored.stage, LifecycleStage::Standby);
        assert!(!restored.is_hidden);

        // Dry-run archive must not mutate project state
        let dry_rep = apply(
            &db,
            Some("Z:/ai-pm-fixture-missing"),
            ArchiveRequest {
                archive: true,
                project_ids: vec![p.id.clone()],
                dry_run: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(dry_rep.project_ids, vec![p.id.clone()]);
        assert!(!db.get_project(&p.id).unwrap().unwrap().is_archived());

        // Settled T3 threads are unified as archived in t3_rows
        let mut ov = t3code::get_t3_overview(Some("Z:/ai-pm-fixture-missing"), &[]).unwrap();
        ov.threads.push(t3code::T3ThreadEntry {
            thread_id: "settled-1".into(),
            project_id: "tp".into(),
            project_title: "Demo".into(),
            workspace_root: p.path.clone(),
            title: "Done thread".into(),
            provider: "claudeAgent".into(),
            model: None,
            runtime_mode: "full-access".into(),
            interaction_mode: "default".into(),
            latest_run_status: "idle".into(),
            is_running: false,
            is_pinned: false,
            pinned_at: None,
            is_archived: false,
            is_settled: true,
            is_snoozed: false,
            is_subagent: false,
            parent_thread_id: None,
            branch: None,
            worktree_path: None,
            item_count: 2,
            idle_days: 5,
            created_at: String::new(),
            updated_at: "2026-12-01T00:00:00Z".into(),
            archived_at: None,
            settled_at: Some("2026-12-02T00:00:00Z".into()),
            snoozed_until: None,
            linked_pr_url: None,
            context_used_tokens: None,
            context_max_tokens: None,
            active_provider_thread_id: None,
            active_subagent_count: 0,
            active_subagent_title: None,
            waiting_task_count: 0,
            waiting_task_title: None,
        });
        let rows: Vec<_> = t3_rows(&ov).collect();
        assert_eq!(rows.len(), 1);
        assert!(rows[0].archived);
    }

    #[test]
    fn restoring_single_session_auto_promotes_archived_owner_without_expanding_snapshot() {
        let db = Database::open_in_memory().unwrap();
        let p = db.upsert_discovered_project("E:/demo", true).unwrap();
        let mut state = State::new();
        transition(&db, &[&p], true, None, &mut state).unwrap();
        state
            .get_mut(&p.id)
            .unwrap()
            .sessions
            .extend([key("agy", "s1"), key("agy", "s2")]);
        save(&db, &state).unwrap();

        let archived = db.get_project(&p.id).unwrap().unwrap();
        assert!(archived.is_archived());

        let mut r1 = row("agy", "s1", &p.id);
        r1.archived = true;
        let mut r2 = row("agy", "s2", &p.id);
        r2.archived = true;
        let mut r_t3 = row("t3", "th-1", &p.id);
        r_t3.archived = true;

        // Restoring s1 auto-promotes archived owner project
        let k1 = key("agy", "s1");
        let explicit = HashSet::from([&k1]);
        let promoted = find_auto_promoted_project_ids(
            std::slice::from_ref(&archived),
            &[r1, r2],
            &explicit,
            &HashSet::new(),
            false,
        );
        assert!(promoted.contains(&p.id));

        // Offline T3-only restore must NOT auto-promote archived owner project
        let kt3 = key("t3", "th-1");
        let explicit_t3 = HashSet::from([&kt3]);
        let promoted_offline = find_auto_promoted_project_ids(
            std::slice::from_ref(&archived),
            std::slice::from_ref(&r_t3),
            &explicit_t3,
            &HashSet::new(),
            false,
        );
        assert!(promoted_offline.is_empty());
        let promoted_online = find_auto_promoted_project_ids(
            std::slice::from_ref(&archived),
            std::slice::from_ref(&r_t3),
            &explicit_t3,
            &HashSet::new(),
            true,
        );
        assert!(promoted_online.contains(&p.id));

        // Exact restore chooses ONLY explicit session, not sibling snapshotted session
        let exact_restore = ArchiveRequest {
            archive: false,
            exact: true,
            ..Default::default()
        };
        let mut rep = ArchiveActionReport::default();
        let mut sibling = row("agy", "s2", &p.id);
        sibling.archived = true;
        assert!(!choose(
            &sibling,
            &exact_restore,
            state.get(&p.id),
            false,
            false,
            &mut rep
        ));

        // Exact undo re-archive preserves remaining snapshotted session s2
        transition_with_mode(&db, &[&archived], false, None, true, &mut state).unwrap();
        state.get_mut(&p.id).unwrap().sessions.remove(&key("agy", "s1"));
        let restored = db.get_project(&p.id).unwrap().unwrap();
        assert!(!restored.is_archived());
        transition_with_mode(&db, &[&restored], true, None, true, &mut state).unwrap();
        assert!(state[&p.id].sessions.contains(&key("agy", "s2")));
    }

    #[test]
    fn unarchiving_t3_thread_also_collects_archived_parent_t3_project_shell() {
        let db = Database::open_in_memory().unwrap();
        let p = db.upsert_discovered_project("E:/demo", true).unwrap();
        let mut ov = t3code::get_t3_overview(Some("Z:/ai-pm-fixture-missing"), &[]).unwrap();
        ov.projects.push(t3code::T3ProjectEntry {
            project_id: "tp-archived".into(),
            workspace_root: p.path.clone(),
            title: "Demo".into(),
            path_exists: true,
            default_provider: None,
            default_model: None,
            default_thread_env_mode: None,
            scripts_count: 0,
            tracked_folders_count: 0,
            auto_pull: false,
            is_pinned: false,
            pinned_at: None,
            is_archived: true,
            archived_at: Some("2026-12-01T00:00:00Z".into()),
            created_at: String::new(),
            updated_at: String::new(),
            thread_count: 1,
            active_thread_count: 0,
            archived_thread_count: 1,
            running_thread_count: 0,
            linked_ai_pm_project_id: Some(p.id.clone()),
            linked_ai_pm_project_name: Some("demo".into()),
        });
        ov.threads.push(t3code::T3ThreadEntry {
            thread_id: "th-archived".into(),
            project_id: "tp-archived".into(),
            project_title: "Demo".into(),
            workspace_root: p.path.clone(),
            title: "Old thread".into(),
            provider: "claudeAgent".into(),
            model: None,
            runtime_mode: "full-access".into(),
            interaction_mode: "default".into(),
            latest_run_status: "idle".into(),
            is_running: false,
            is_pinned: false,
            pinned_at: None,
            is_archived: true,
            is_settled: false,
            is_snoozed: false,
            is_subagent: false,
            parent_thread_id: None,
            branch: None,
            worktree_path: None,
            item_count: 2,
            idle_days: 5,
            created_at: String::new(),
            updated_at: "2026-12-01T00:00:00Z".into(),
            archived_at: Some("2026-12-01T00:00:00Z".into()),
            settled_at: None,
            snoozed_until: None,
            linked_pr_url: None,
            context_used_tokens: None,
            context_max_tokens: None,
            active_provider_thread_id: None,
            active_subagent_count: 0,
            active_subagent_title: None,
            waiting_task_count: 0,
            waiting_task_title: None,
        });

        let (shells, mapped) = collect_t3_shells_to_sync(
            &ov,
            std::slice::from_ref(&p),
            &[],
            &["th-archived".to_string()],
            false,
        );
        assert_eq!(shells, vec!["tp-archived".to_string()]);
        assert_eq!(mapped.len(), 1);
    }

    #[test]
    fn p2_05_retry_selected_does_not_expand_to_other_projects_and_keeps_pending_when_running_skipped() {
        let db = Database::open_in_memory().unwrap();
        let proj_a = db.upsert_discovered_project("E:/code/retry-a", true).unwrap();
        let proj_b = db.upsert_discovered_project("E:/code/retry-b", true).unwrap();

        // Give BOTH A and B offline pending_t3_sync intents while archived
        let mut state = State::new();
        transition(&db, &[&proj_a, &proj_b], true, None, &mut state).unwrap();
        state.get_mut(&proj_a.id).unwrap().pending_t3_sync = Some(true);
        state.get_mut(&proj_b.id).unwrap().pending_t3_sync = Some(true);
        save(&db, &state).unwrap();

        // Simulate A locally restored (so A's old pending archive intent is now obsolete), while B remains archived with pending intent
        let proj_a_archived = db.get_project(&proj_a.id).unwrap().unwrap();
        assert!(proj_a_archived.is_archived());
        transition(&db, &[&proj_a_archived], false, None, &mut state).unwrap();
        assert!(!db.get_project(&proj_a.id).unwrap().unwrap().is_archived());
        // Re-set A's obsolete pending_t3_sync = Some(true) explicitly to prove retry_selected processes ONLY A
        state.get_mut(&proj_a.id).unwrap().pending_t3_sync = Some(true);
        save(&db, &state).unwrap();

        let touched = retry_selected(
            &db,
            Some("Z:/ai-pm-fixture-missing"),
            Some(std::slice::from_ref(&proj_a.id)),
        )
        .unwrap();
        assert!(!touched);
        let after = load(&db).unwrap();
        assert_eq!(
            after.get(&proj_a.id).and_then(|s| s.pending_t3_sync),
            None,
            "selected target A's obsolete intent should be reconciled"
        );
        assert_eq!(
            after.get(&proj_b.id).and_then(|s| s.pending_t3_sync),
            Some(true),
            "unselected project B's pending offline intent must NOT be touched when retrying only A"
        );
    }
}
