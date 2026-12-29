use super::*;
use crate::models::{path_key, ProjectRecord};
use chrono::Utc;
use std::collections::{HashMap, HashSet};
use std::path::Path;
// ============================================================================
// Workbench <-> Sessions Center Linkage & T3 Auto-Discovery
// ============================================================================

fn parse_iso_to_epoch_secs(iso: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|dt| dt.timestamp())
}

fn is_noise_t3_dir(path: &str) -> bool {
    let norm = path_key(path).replace('\\', "/");
    if norm.is_empty() || crate::discovery::is_engine_scratch_path(path) {
        return true;
    }
    if norm.contains("/.t3/worktrees") || norm.contains("/appdata/local/temp") {
        return true;
    }
    let temp_key = path_key(&std::env::temp_dir().to_string_lossy()).replace('\\', "/");
    if !temp_key.is_empty() && (norm == temp_key || norm.starts_with(&format!("{temp_key}/"))) {
        return true;
    }
    false
}

/// Fast per-project T3 Code live thread activity summary, keyed by normalized path_key.
pub fn list_t3_project_activity_map(
    home_override: Option<&str>,
    ai_pm_projects: &[ProjectRecord],
) -> Result<HashMap<String, crate::models::T3ProjectActivitySummary>, String> {
    let overview = match get_t3_overview(home_override, ai_pm_projects) {
        Ok(ov) => ov,
        Err(_) => return Ok(HashMap::new()),
    };

    let mut out: HashMap<String, crate::models::T3ProjectActivitySummary> = HashMap::new();
    let mut archived_project_ids: HashSet<&str> = HashSet::new();
    for p in &overview.projects {
        if p.is_archived {
            archived_project_ids.insert(p.project_id.as_str());
        }
        let key = path_key(&p.workspace_root);
        if key.is_empty() {
            continue;
        }
        out.entry(key)
            .and_modify(|e| {
                e.is_archived = e.is_archived || p.is_archived;
            })
            .or_insert_with(|| crate::models::T3ProjectActivitySummary {
                workspace_root: p.workspace_root.clone(),
                active_threads: 0,
                running_threads: 0,
                archived_threads: 0,
                last_active_ts: None,
                is_archived: p.is_archived,
            });
    }
    for t in &overview.threads {
        if t.is_subagent {
            continue;
        }
        let key = path_key(&t.workspace_root);
        if key.is_empty() {
            continue;
        }
        let ts = parse_iso_to_epoch_secs(&t.updated_at);
        let entry = out
            .entry(key)
            .or_insert_with(|| crate::models::T3ProjectActivitySummary {
                workspace_root: t.workspace_root.clone(),
                active_threads: 0,
                running_threads: 0,
                archived_threads: 0,
                last_active_ts: None,
                is_archived: false,
            });
        // Retain historical last_active_ts across settled/archived threads so finishing and
        // cleaning up a thread does not make the project's last-active timestamp jump backwards.
        if let Some(t_ts) = ts {
            entry.last_active_ts = Some(entry.last_active_ts.map_or(t_ts, |cur| cur.max(t_ts)));
        }
        if t.is_archived || t.is_settled {
            entry.archived_threads += 1;
            continue;
        }
        // Exclude non-running threads belonging to archived T3 projects so paused/archived
        // projects don't show misleading cyan active badges in the overview table.
        if archived_project_ids.contains(t.project_id.as_str()) && !t.is_running {
            continue;
        }
        entry.active_threads += 1;
        if t.is_running {
            entry.running_threads += 1;
        }
    }
    Ok(out)
}

/// Discover T3 Code projects whose workspace directories are not yet managed by AI Project Manager.
pub fn list_unmanaged_t3_projects(
    home_override: Option<&str>,
    ai_pm_projects: &[ProjectRecord],
    ignored_paths: &[String],
) -> Result<Vec<crate::models::UnmanagedT3ProjectCandidate>, String> {
    let overview = match get_t3_overview(home_override, ai_pm_projects) {
        Ok(ov) => ov,
        Err(_) => return Ok(Vec::new()),
    };

    let managed_map: HashMap<String, String> = ai_pm_projects
        .iter()
        .map(|p| (path_key(&p.path), p.path.clone()))
        .collect();
    let ignored_set: HashSet<String> = ignored_paths.iter().map(|p| path_key(p)).collect();
    let home_key = dirs::home_dir()
        .map(|h| path_key(&h.to_string_lossy()))
        .unwrap_or_default();

    // Precompute latest thread timestamp per T3 project
    let mut latest_ts_by_proj: HashMap<String, i64> = HashMap::new();
    for t in &overview.threads {
        if let Some(ts) = parse_iso_to_epoch_secs(&t.updated_at) {
            let cur = latest_ts_by_proj.entry(t.project_id.clone()).or_insert(ts);
            if ts > *cur {
                *cur = ts;
            }
        }
    }

    let mut seen_keys: HashSet<String> = HashSet::new();
    let mut results: Vec<crate::models::UnmanagedT3ProjectCandidate> = Vec::new();

    for proj in &overview.projects {
        if proj.is_archived || !proj.path_exists {
            continue;
        }
        let key = path_key(&proj.workspace_root);
        if key.is_empty()
            || !seen_keys.insert(key.clone())
            || managed_map.contains_key(&key)
            || ignored_set.contains(&key)
            || is_noise_t3_dir(&proj.workspace_root)
            || crate::project_dirs::skip_discovery(Path::new(&proj.workspace_root))
        {
            continue;
        }
        // Only surface T3 projects that actually have at least 1 thread (or active session)
        let total_threads = proj.active_thread_count + proj.archived_thread_count;
        if total_threads == 0 {
            continue;
        }

        let is_user_home = !home_key.is_empty() && key == home_key;
        let slash_key = key.replace('\\', "/");
        let mut managed_parent: Option<String> = None;
        let mut best_len = 0usize;
        for (pk, orig) in &managed_map {
            let slash_pk = pk.replace('\\', "/");
            if !slash_pk.is_empty()
                && slash_key.starts_with(&format!("{slash_pk}/"))
                && slash_pk.len() > best_len
            {
                best_len = slash_pk.len();
                managed_parent = Some(orig.clone());
            }
        }

        let folder_name = Path::new(&proj.workspace_root)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&proj.title)
            .to_string();

        results.push(crate::models::UnmanagedT3ProjectCandidate {
            path: proj.workspace_root.clone(),
            folder_name,
            title: proj.title.clone(),
            active_threads: proj.active_thread_count,
            running_threads: proj.running_thread_count,
            total_threads,
            last_active_ts: latest_ts_by_proj.get(&proj.project_id).copied(),
            is_user_home,
            managed_parent,
        });
    }

    results.sort_by(|a, b| {
        b.last_active_ts
            .unwrap_or(0)
            .cmp(&a.last_active_ts.unwrap_or(0))
            .then_with(|| b.active_threads.cmp(&a.active_threads))
    });
    Ok(results)
}

struct AiPmT3SyncState {
    archived: bool,
    pinned: bool,
    neutral: bool,
    /// `standby` (when visible): preserves stage across T3 archive/unarchive and lets T3 own
    /// archive visibility without push-side unarchive/archive ping-pong.
    archive_independent: bool,
}

fn compute_ai_pm_t3_state(proj: &ProjectRecord) -> AiPmT3SyncState {
    let stage = proj.stage.as_str();
    let archived = proj.is_archived();
    let neutral = !archived && stage == "inbox";
    let archive_independent = !archived && stage == "standby";
    let pinned = !archived && proj.is_pinned;
    AiPmT3SyncState {
        archived,
        pinned,
        neutral,
        archive_independent,
    }
}

fn apply_t3_state_to_ai_pm_project(
    db: &crate::db::Database,
    proj: &ProjectRecord,
    t3_archived: bool,
    t3_pinned: bool,
    apply_archived: bool,
    apply_pinned: bool,
    dry_run: bool,
) -> Result<bool, String> {
    let state = compute_ai_pm_t3_state(proj);
    let stage = proj.stage.as_str();
    let mut new_stage: Option<crate::models::LifecycleStage> = None;
    let mut new_hidden: Option<bool> = None;
    let mut new_pinned: Option<bool> = None;

    if apply_archived {
        if t3_archived {
            // Preserve existing `standby` / `is_hidden` / `archived` as-is;
            // only transition `active` / `inbox` projects into `archived`.
            if !state.archived && !state.archive_independent {
                new_hidden = Some(true);
                new_stage = Some(crate::models::LifecycleStage::Archived);
            }
            if proj.is_pinned {
                new_pinned = Some(false);
            }
        } else if state.archived {
            // Unarchiving in T3 restores hidden `standby` projects back to visible `standby`
            // without promoting them to `active`; `archived`/other hidden projects restore previous stage.
            if stage != "standby" {
                new_stage = Some(crate::archive::previous_stage(db,&proj.id)?);
            }
            if proj.is_hidden {
                new_hidden = Some(false);
            }
        }
    }

    if apply_pinned {
        let eff_archived = if apply_archived || state.archive_independent {
            t3_archived
        } else {
            state.archived
        };
        let target_pin = if eff_archived { false } else { t3_pinned };
        if target_pin != proj.is_pinned {
            new_pinned = Some(target_pin);
        }
    }

    if new_stage.is_none() && new_hidden.is_none() && new_pinned.is_none() {
        return Ok(false);
    }
    if dry_run {
        return Ok(true);
    }

    db.update_project(crate::models::UpdateProjectInput {
        id: proj.id.clone(),
        display_name: None,
        stage: new_stage,
        project_kind: None,
        priority: None,
        tags: None,
        group_name: None,
        is_pinned: new_pinned,
        is_hidden: new_hidden,
        current_focus: None,
        skip_github_check: None,
        skip_version_check: None,
        skip_review_check: None,
        custom_commands: None,
        preferred_ai_engine: None,
    })?;
    Ok(true)
}

/// 3-way baseline pull from T3 Code (`statev2.sqlite`) into AI Project Manager.
/// Only updates AI-PM projects when T3 Code changed `pinned` or `archived` relative to
/// `project_t3_sync_baselines` (or on first-ever run without baseline, when T3's `updated_at`
/// is strictly newer than AI-PM's `updated_at`). Never touches Claude/Codex sessions and
/// guarantees zero ping-pong loops.
pub fn pull_t3_state_to_ai_pm(
    db: &crate::db::Database,
    ai_pm_projects: &[ProjectRecord],
    home_override: Option<&str>,
    dry_run: bool,
) -> Result<crate::models::SessionLinkageSyncReport, String> {
    let mut rep = crate::models::SessionLinkageSyncReport::default();
    let Ok(overview) = get_t3_overview(home_override, ai_pm_projects) else {
        rep.message = "T3 Code 状态库不可用，跳过反向同步".to_string();
        return Ok(rep);
    };

    let mut t3_by_path: HashMap<String, &T3ProjectEntry> = HashMap::new();
    for tp in &overview.projects {
        t3_by_path.insert(path_key(&tp.workspace_root), tp);
    }

    let mut baselines = db.get_t3_sync_baselines().unwrap_or_default();
    let mut baselines_dirty = false;
    let mut updated_labels: Vec<String> = Vec::new();

    let pending = crate::archive::pending_ids(db)?;
    for proj in ai_pm_projects {
        if pending.contains(&proj.id) { continue; }
        let pk = path_key(&proj.path);
        let Some(tp) = t3_by_path.get(&pk) else {
            continue;
        };
        let state = compute_ai_pm_t3_state(proj);
        let ai_arch = state.archived;
        let ai_pin = state.pinned;
        let ai_neutral = state.neutral;
        let t3_arch = tp.is_archived;
        let t3_pin = !tp.is_archived && tp.is_pinned;

        let (pull_arch, pull_pin) = if state.archive_independent {
            // Visible `maintained` projects accept T3's archive state without changing stage;
            // only unpin when archived in T3 or sync pin changes when unarchived in T3.
            if let Some(base) = baselines.get(&pk) {
                let p_arch = t3_arch != base.archived;
                let p_pin =
                    !t3_arch && t3_pin != base.pinned && ai_pin == base.pinned && t3_pin != ai_pin;
                (p_arch, p_pin)
            } else {
                let t3_ts = parse_iso_to_epoch_secs(&tp.updated_at).unwrap_or(0);
                let ai_ts = parse_iso_to_epoch_secs(&proj.updated_at).unwrap_or(0);
                if t3_arch && ai_pin && t3_ts > ai_ts {
                    (true, false)
                } else if !t3_arch && t3_pin != ai_pin && t3_ts > ai_ts {
                    (false, true)
                } else {
                    let desired = crate::models::T3SyncBaseline {
                        pinned: if t3_arch { false } else { ai_pin },
                        archived: t3_arch,
                    };
                    if baselines.get(&pk) != Some(&desired) {
                        baselines.insert(pk.clone(), desired);
                        baselines_dirty = true;
                    }
                    (false, false)
                }
            }
        } else if let Some(base) = baselines.get(&pk) {
            let p_arch = t3_arch != base.archived && ai_arch == base.archived && t3_arch != ai_arch;
            let eff_arch = if p_arch { t3_arch } else { ai_arch };
            let p_pin =
                !eff_arch && t3_pin != base.pinned && ai_pin == base.pinned && t3_pin != ai_pin;
            (p_arch, p_pin)
        } else if ai_arch == t3_arch && ai_pin == t3_pin {
            baselines.insert(
                pk.clone(),
                crate::models::T3SyncBaseline {
                    pinned: ai_pin,
                    archived: ai_arch,
                },
            );
            baselines_dirty = true;
            (false, false)
        } else {
            let t3_ts = parse_iso_to_epoch_secs(&tp.updated_at).unwrap_or(0);
            let ai_ts = parse_iso_to_epoch_secs(&proj.updated_at).unwrap_or(0);
            if t3_ts > ai_ts {
                let p_arch = t3_arch != ai_arch && (!ai_neutral || t3_arch);
                let eff_arch = if p_arch { t3_arch } else { ai_arch };
                let p_pin = !eff_arch && t3_pin != ai_pin;
                (p_arch, p_pin)
            } else {
                (false, false)
            }
        };

        if pull_arch || pull_pin {
            match apply_t3_state_to_ai_pm_project(
                db, proj, t3_arch, t3_pin, pull_arch, pull_pin, dry_run,
            ) {
                Ok(true) => {
                    rep.ai_pm_updated += 1;
                    rep.ai_pm_updated_ids.push(proj.id.clone());
                    updated_labels.push(
                        proj.display_name
                            .clone()
                            .unwrap_or_else(|| proj.folder_name.clone()),
                    );
                    let final_arch = if pull_arch || state.archive_independent {
                        t3_arch
                    } else {
                        ai_arch
                    };
                    let final_pin = if final_arch {
                        false
                    } else if pull_pin {
                        t3_pin
                    } else {
                        ai_pin
                    };
                    baselines.insert(
                        pk,
                        crate::models::T3SyncBaseline {
                            pinned: final_pin,
                            archived: final_arch,
                        },
                    );
                    baselines_dirty = true;
                }
                Ok(false) => {
                    if state.archive_independent {
                        let desired = crate::models::T3SyncBaseline {
                            pinned: if t3_arch { false } else { ai_pin },
                            archived: t3_arch,
                        };
                        if baselines.get(&pk) != Some(&desired) {
                            baselines.insert(pk, desired);
                            baselines_dirty = true;
                        }
                    }
                }
                Err(e) => rep.errors.push(format!("反向更新项目失败: {e}")),
            }
        } else if (state.archive_independent && (t3_arch || ai_pin == t3_pin))
            || (!state.archive_independent && ai_arch == t3_arch && ai_pin == t3_pin)
        {
            let desired = crate::models::T3SyncBaseline {
                pinned: if state.archive_independent && t3_arch {
                    false
                } else {
                    ai_pin
                },
                archived: if state.archive_independent {
                    t3_arch
                } else {
                    ai_arch
                },
            };
            if baselines.get(&pk) != Some(&desired) {
                baselines.insert(pk, desired);
                baselines_dirty = true;
            }
        }
    }

    if !dry_run && baselines_dirty {
        let _ = db.save_t3_sync_baselines(&baselines);
    }

    rep.message = if rep.ai_pm_updated == 0 {
        "T3 Code 与工作台状态已一致".to_string()
    } else {
        let preview: String = updated_labels
            .iter()
            .take(3)
            .cloned()
            .collect::<Vec<_>>()
            .join("、");
        let suffix = if updated_labels.len() > 3 {
            format!(" 等 {} 个项目", rep.ai_pm_updated)
        } else {
            String::new()
        };
        if dry_run {
            format!("[预演] 将从 T3 Code 反向同步：{preview}{suffix}")
        } else {
            format!("已从 T3 Code 反向同步：{preview}{suffix}")
        }
    };

    Ok(rep)
}

/// Losslessly align workbench project stage/hide/pin state with T3 Code & Claude Agent Stealth.
/// When `target_project_ids` is `None` (full sync), performs 3-way bidirectional reconciliation
/// first so newer T3 Code pin/archive changes are pulled into AI Project Manager instead of
/// being overwritten. Always updates `project_t3_sync_baselines` after convergence to prevent
/// ping-pong loops.
pub fn sync_projects_to_sessions(
    db: &crate::db::Database,
    app: Option<&tauri::AppHandle>,
    ai_pm_projects: &[ProjectRecord],
    target_project_ids: Option<&[String]>,
    restore_claude_on_active: bool,
    home_override: Option<&str>,
    dry_run: bool,
) -> Result<crate::models::SessionLinkageSyncReport, String> {
    let mut rep = crate::models::SessionLinkageSyncReport::default();

    // Full sync runs 3-way T3 -> AI-PM pull first so recent T3 changes win instead of getting overwritten.
    let mut pulled_id_set: HashSet<String> = HashSet::new();
    let refreshed_projects: Vec<ProjectRecord>;
    let effective_projects: &[ProjectRecord] = if target_project_ids.is_none() {
        let pull_rep = pull_t3_state_to_ai_pm(db, ai_pm_projects, home_override, dry_run)?;
        rep.ai_pm_updated = pull_rep.ai_pm_updated;
        rep.ai_pm_updated_ids = pull_rep.ai_pm_updated_ids;
        rep.errors.extend(pull_rep.errors);
        for id in &rep.ai_pm_updated_ids {
            pulled_id_set.insert(id.clone());
        }
        if !dry_run && rep.ai_pm_updated > 0 {
            refreshed_projects = db.list_projects().unwrap_or_else(|_| ai_pm_projects.to_vec());
            &refreshed_projects
        } else {
            ai_pm_projects
        }
    } else {
        ai_pm_projects
    };

    if !dry_run && crate::archive::retry_selected(db, home_override, target_project_ids)? {
        if let Some(app) = app { let _ = tauri::Emitter::emit(app, "t3-state-changed", ()); }
    }
    let pending = crate::archive::pending_ids(db)?;
    let managed = crate::archive::managed_ids(db)?;
    let target_set: Option<HashSet<&str>> = target_project_ids
        .map(|ids| ids.iter().map(|s| s.as_str()).collect());
    let targets: Vec<&ProjectRecord> = effective_projects
        .iter()
        .filter(|p| {
            !pending.contains(&p.id) && target_set
                .as_ref()
                .is_none_or(|set| set.contains(p.id.as_str()))
        })
        .collect();

    if targets.is_empty() {
        rep.message = "没有需要同步的项目".to_string();
        return Ok(rep);
    }

    // 1. Inspect T3 Code overview if available
    let t3_overview = get_t3_overview(home_override, effective_projects).ok();
    let mut t3_by_path: HashMap<String, &T3ProjectEntry> = HashMap::new();
    if let Some(ref ov) = t3_overview {
        for tp in &ov.projects {
            t3_by_path.insert(path_key(&tp.workspace_root), tp);
        }
    }

    let mut to_archive_t3: Vec<String> = Vec::new();
    let mut to_unarchive_t3: Vec<String> = Vec::new();
    let mut to_pin_t3: Vec<String> = Vec::new();
    let mut to_unpin_t3: Vec<String> = Vec::new();
    let mut to_archive_t3_threads: Vec<String> = Vec::new();
    let mut t3_archive_tid_to_path: HashMap<String, String> = HashMap::new();
    let mut to_unarchive_t3_threads: Vec<String> = Vec::new();
    let mut t3_unarchive_tid_to_path: HashMap<String, String> = HashMap::new();
    let mut claude_hide_paths: Vec<String> = Vec::new();
    let mut claude_restore_paths: Vec<String> = Vec::new();

    for proj in &targets {
        // In dry-run full sync, skip pushing projects that Step A just decided to pull from T3.
        if dry_run && pulled_id_set.contains(&proj.id) {
            continue;
        }
        let stage = proj.stage.as_str();
        // Check is_hidden BEFORE skipping inbox so hiding an inbox project
        // still archives its T3 project & threads and hides its Claude sessions.
        let should_archive = proj.is_archived();
        if !should_archive && stage == "inbox" {
            continue;
        }
        let pk = path_key(&proj.path);

        if should_archive {
            if managed.contains(&proj.id) { continue; }
            claude_hide_paths.push(proj.path.clone());
            if let Some(tp) = t3_by_path.get(&pk) {
                if !tp.is_archived {
                    to_archive_t3.push(tp.project_id.clone());
                }
                if tp.is_pinned {
                    to_unpin_t3.push(tp.project_id.clone());
                }
                // Archive all non-running, non-subagent unarchived threads (including pinned)
                // even when the project shell was already archived, so paused/archived projects
                // truly vanish from T3 Code's sidebar while staying 100% snapshot-restorable.
                if let Some(ref ov) = t3_overview {
                    for t in &ov.threads {
                        if t.project_id != tp.project_id || t.is_archived || t.is_subagent {
                            continue;
                        }
                        if t.is_running {
                            rep.skipped_running += 1;
                            continue;
                        }
                        to_archive_t3_threads.push(t.thread_id.clone());
                        t3_archive_tid_to_path.insert(t.thread_id.clone(), proj.path.clone());
                    }
                }
            }
        } else if stage == "standby" {
            // Visible `standby` projects respect T3's current archive state (never force-unarchive
            // or resurrect archived threads) and only sync pin/unpin when currently unarchived in T3.
            if let Some(tp) = t3_by_path.get(&pk) {
                if !tp.is_archived {
                    if proj.is_pinned && !tp.is_pinned {
                        to_pin_t3.push(tp.project_id.clone());
                    } else if !proj.is_pinned && tp.is_pinned {
                        to_unpin_t3.push(tp.project_id.clone());
                    }
                }
            }
        } else {
            // active & visible
            if let Some(tp) = t3_by_path.get(&pk) {
                let was_archived = tp.is_archived;
                if was_archived {
                    to_unarchive_t3.push(tp.project_id.clone());
                }
                if proj.is_pinned && !tp.is_pinned {
                    to_pin_t3.push(tp.project_id.clone());
                } else if !proj.is_pinned && tp.is_pinned {
                    to_unpin_t3.push(tp.project_id.clone());
                }
                // Snapshot-driven T3 thread restoration:
                // Always restore snapshotted T3 threads when a project is visible & active/maintained
                // (even if the T3 project shell wasn't archived or pin/full-sync triggered first),
                // with no fallback to unrelated archived history.
                // Peek first; consume snapshot IDs ONLY after T3 RPC unarchive succeeds!
                let snap = db
                    .peek_project_t3_archive_snapshot(&proj.path)
                    .unwrap_or_default();
                let has_snap = !snap.is_empty();
                if has_snap || was_archived || (restore_claude_on_active && stage == "active") {
                    if let Some(ref ov) = t3_overview {
                        let chosen = select_t3_threads_to_unarchive(ov, tp, &snap);
                        for tid in chosen {
                            t3_unarchive_tid_to_path.insert(tid.clone(), proj.path.clone());
                            to_unarchive_t3_threads.push(tid);
                        }
                    }
                }
            }
            // Restore Claude sessions for visible `active` projects when explicitly reactivated
            // OR when an unconsumed Claude archive snapshot is pending.
            if stage == "active" {
                let has_claude_snap = !db
                    .peek_project_archive_stealth_snapshot(&proj.path)
                    .unwrap_or_default()
                    .is_empty();
                if restore_claude_on_active || has_claude_snap {
                    claude_restore_paths.push(proj.path.clone());
                }
            }
        }
    }

    let home_opt = home_override.map(|s| s.to_string());

    // Execute T3 project actions (surface any RPC / item errors instead of swallowing!)
    let mut run_proj_action = |ids: &[String], action: &str| -> Vec<String> {
        if ids.is_empty() {
            return Vec::new();
        }
        if dry_run {
            return ids.to_vec();
        }
        let req = T3ProjectBatchRequest {
            home_override: home_opt.clone(),
            project_ids: ids.to_vec(),
            action: action.to_string(),
            force_remove: false,
            default_provider: None,
            default_model: None,
            default_thread_env_mode: None,
            dry_run: false,
        };
        match run_t3_project_batch_core(app, &req, ai_pm_projects) {
            Ok(batch_rep) => {
                let mut ok_ids = Vec::new();
                for it in batch_rep.items {
                    if it.status == "ok" {
                        ok_ids.push(it.id);
                    } else if it.status == "failed" {
                        rep.errors.push(format!("T3 {action}「{}」失败: {}", it.label, it.detail));
                    }
                }
                ok_ids
            }
            Err(e) => {
                rep.errors.push(format!("T3 {action} 失败: {e}"));
                Vec::new()
            }
        }
    };

    rep.t3_archived_ids = run_proj_action(&to_archive_t3, "archive");
    rep.t3_archived = rep.t3_archived_ids.len();

    rep.t3_unarchived_ids = run_proj_action(&to_unarchive_t3, "unarchive");
    rep.t3_unarchived = rep.t3_unarchived_ids.len();

    rep.t3_pinned_ids = run_proj_action(&to_pin_t3, "pin");
    rep.t3_pinned = rep.t3_pinned_ids.len();

    rep.t3_unpinned_ids = run_proj_action(&to_unpin_t3, "unpin");
    rep.t3_unpinned = rep.t3_unpinned_ids.len();

    // Execute T3 thread archive / unarchive (lossless via per-project snapshot)
    if !to_archive_t3_threads.is_empty() {
        if dry_run {
            rep.t3_threads_archived = to_archive_t3_threads.len();
            rep.t3_threads_archived_ids = to_archive_t3_threads;
        } else {
            let t_req = T3ThreadBatchRequest {
                home_override: home_opt.clone(),
                thread_ids: to_archive_t3_threads,
                action: "archive".to_string(),
                skip_running: true,
                skip_pinned: false,
                dry_run: false,
                text_arg: None,
                replace_with: None,
            };
            match run_t3_thread_batch(app, &t_req, ai_pm_projects) {
                Ok(t_rep) => {
                    let mut ok_by_path: HashMap<String, Vec<String>> = HashMap::new();
                    for it in t_rep.items {
                        if it.status == "ok" {
                            if let Some(p_path) = t3_archive_tid_to_path.get(&it.id) {
                                ok_by_path.entry(p_path.clone()).or_default().push(it.id.clone());
                            }
                            rep.t3_threads_archived_ids.push(it.id);
                        } else if it.status == "failed" {
                            rep.errors.push(format!("T3 归档线程「{}」失败: {}", it.label, it.detail));
                        }
                    }
                    rep.t3_threads_archived = rep.t3_threads_archived_ids.len();
                    for (p_path, ids) in &ok_by_path {
                        let _ = db.add_project_t3_archive_snapshot(p_path, ids);
                    }
                }
                Err(e) => rep.errors.push(format!("T3 归档线程失败: {e}")),
            }
        }
    }

    if !to_unarchive_t3_threads.is_empty() {
        if dry_run {
            rep.t3_threads_unarchived = to_unarchive_t3_threads.len();
            rep.t3_threads_unarchived_ids = to_unarchive_t3_threads;
        } else {
            let t_req = T3ThreadBatchRequest {
                home_override: home_opt.clone(),
                thread_ids: to_unarchive_t3_threads,
                action: "unarchive".to_string(),
                skip_running: true,
                skip_pinned: false,
                dry_run: false,
                text_arg: None,
                replace_with: None,
            };
            match run_t3_thread_batch(app, &t_req, ai_pm_projects) {
                Ok(t_rep) => {
                    let mut consumed_by_path: HashMap<String, Vec<String>> = HashMap::new();
                    for it in t_rep.items {
                        if it.status == "ok" {
                            if let Some(p_path) = t3_unarchive_tid_to_path.get(&it.id) {
                                consumed_by_path
                                    .entry(p_path.clone())
                                    .or_default()
                                    .push(it.id.clone());
                            }
                            rep.t3_threads_unarchived_ids.push(it.id);
                        } else if it.status == "skipped" {
                            if let Some(p_path) = t3_unarchive_tid_to_path.get(&it.id) {
                                consumed_by_path
                                    .entry(p_path.clone())
                                    .or_default()
                                    .push(it.id.clone());
                            }
                        } else if it.status == "failed" {
                            rep.errors.push(format!("T3 恢复线程「{}」失败: {}", it.label, it.detail));
                        }
                    }
                    for (p_path, ids) in &consumed_by_path {
                        let _ = db.consume_project_t3_archive_snapshot_ids(p_path, ids);
                    }
                    // Silently mark reactivated historical T3 threads as read so restoring a
                    // project to `active` never bursts stale red dots or toast notifications.
                    if !rep.t3_threads_unarchived_ids.is_empty() {
                        let wm_keys: Vec<String> = rep
                            .t3_threads_unarchived_ids
                            .iter()
                            .map(|tid| format!("t3:{tid}"))
                            .collect();
                        let now_iso = Utc::now().to_rfc3339();
                        let _ = db.mark_agent_sessions_read(&wm_keys, &now_iso);
                    }
                    rep.t3_threads_unarchived = rep.t3_threads_unarchived_ids.len();
                }
                Err(e) => rep.errors.push(format!("T3 恢复线程失败: {e}")),
            }
        }
    }

    if dry_run {
        if let Ok(ov) = crate::agent_stealth::inspect_agent_stealth_state() {
            for p_path in &claude_hide_paths {
                let pk = path_key(p_path);
                let prefix = format!("{pk}\\");
                for a in &ov.visible_agents {
                    if a.is_protected {
                        continue;
                    }
                    let Some(cwd) = a.cwd.as_deref() else { continue };
                    let ck = path_key(cwd);
                    if ck == pk || ck.starts_with(&prefix) {
                        if a.is_live && (a.state == "working" || a.state == "blocked") {
                            rep.skipped_running += 1;
                        } else {
                            rep.claude_hidden += 1;
                            rep.claude_hidden_ids.push(a.id.clone());
                        }
                    }
                }
            }
            for p_path in &claude_restore_paths {
                let pk = path_key(p_path);
                let prefix = format!("{pk}\\");
                let mut matching: Vec<&crate::agent_stealth::HiddenAgentEntry> = ov
                    .hidden_agents
                    .iter()
                    .filter(|h| {
                        h.record.cwd.as_deref().is_some_and(|cwd| {
                            let ck = path_key(cwd);
                            ck == pk || ck.starts_with(&prefix)
                        })
                    })
                    .collect();
                matching.sort_by(|a, b| b.record.hidden_at.cmp(&a.record.hidden_at));
                if let Some(first) = matching.first() {
                    rep.claude_restored += 1;
                    rep.claude_restored_ids.push(first.record.id.clone());
                }
            }
        }
    } else {
        // Execute Claude Agent Stealth hide (strictly non-running sessions only!)
        // Snapshot all newly hidden session IDs per project for precise restore later.
        for p_path in claude_hide_paths {
            match crate::agent_stealth::hide_project_agent_sessions(&p_path, false) {
                Ok(stealth_rep) => {
                    if !stealth_rep.succeeded.is_empty() {
                        let _ = db.set_project_archive_stealth_snapshot(&p_path, &stealth_rep.succeeded);
                        rep.claude_hidden += stealth_rep.succeeded.len();
                        rep.claude_hidden_ids.extend(stealth_rep.succeeded);
                    }
                    rep.skipped_running += stealth_rep.skipped_working.len();
                    for f in stealth_rep.failed {
                        rep.errors.push(format!("Claude 隐身失败: {f}"));
                    }
                }
                Err(e) => {
                    rep.errors.push(format!("Claude 隐身失败: {e}"));
                }
            }
        }

        // Execute Claude Agent Stealth bounded restore for reactivated `active` projects:
        // peek snapshot first, and consume IDs ONLY after restore succeeds so transient failures never lose snapshots.
        for p_path in claude_restore_paths {
            let snap = db
                .peek_project_archive_stealth_snapshot(&p_path)
                .unwrap_or_default();
            if snap.is_empty() { continue; }
            match crate::agent_stealth::restore_agent_sessions(&snap, Some(false)) {
                Ok(stealth_rep) => {
                    let had_failures = !stealth_rep.failed.is_empty();
                    if !stealth_rep.succeeded.is_empty() {
                        let _ = db.consume_project_archive_stealth_snapshot_ids(
                            &p_path,
                            &stealth_rep.succeeded,
                        );
                        // Silently mark restored historical Claude sessions as read so project
                        // reactivation never bursts stale red dots on the floating ball.
                        let now_iso = Utc::now().to_rfc3339();
                        let _ = db.mark_agent_sessions_read(&stealth_rep.succeeded, &now_iso);
                        rep.claude_restored += stealth_rep.succeeded.len();
                        rep.claude_restored_ids.extend(stealth_rep.succeeded);
                    } else if !had_failures && !snap.is_empty() {
                        // Snapshotted sessions are already visible or no longer in vault; clear stale snapshot.
                        let _ = db.take_project_archive_stealth_snapshot(&p_path);
                    }
                    for f in stealth_rep.failed {
                        rep.errors.push(format!("Claude 恢复失败: {f}"));
                    }
                }
                Err(e) => {
                    rep.errors.push(format!("Claude 恢复失败: {e}"));
                }
            }
        }
    }

    // Update 3-way sync baselines for every target project present in T3 (when T3 RPC succeeded)
    // so the subsequent `statev2.sqlite-wal` watcher event never bounces changes back.
    let has_t3_error = rep.errors.iter().any(|e| e.starts_with("T3 "));
    if !dry_run && !has_t3_error {
        let mut baselines = db.get_t3_sync_baselines().unwrap_or_default();
        let mut dirty = false;
        for proj in &targets {
            let pk = path_key(&proj.path);
            if !t3_by_path.contains_key(&pk) {
                continue;
            }
            let state = compute_ai_pm_t3_state(proj);
            if state.neutral {
                continue;
            }
            let desired = if state.archive_independent {
                let tp_arch = t3_by_path.get(&pk).map(|tp| tp.is_archived).unwrap_or(false);
                crate::models::T3SyncBaseline {
                    pinned: if tp_arch { false } else { state.pinned },
                    archived: tp_arch,
                }
            } else {
                crate::models::T3SyncBaseline {
                    pinned: state.pinned,
                    archived: state.archived,
                }
            };
            if baselines.get(&pk) != Some(&desired) {
                baselines.insert(pk, desired);
                dirty = true;
            }
        }
        if dirty {
            let _ = db.save_t3_sync_baselines(&baselines);
        }
    }

    let mut parts: Vec<String> = Vec::new();
    if rep.ai_pm_updated > 0 {
        parts.push(format!("从 T3 同步更新 {} 个项目", rep.ai_pm_updated));
    }
    if rep.t3_archived > 0 {
        parts.push(format!("T3 归档 {} 个项目", rep.t3_archived));
    }
    if rep.t3_threads_archived > 0 {
        parts.push(format!("T3 归档 {} 条线程", rep.t3_threads_archived));
    }
    if rep.t3_unarchived > 0 {
        parts.push(format!("T3 恢复 {} 个项目", rep.t3_unarchived));
    }
    if rep.t3_threads_unarchived > 0 {
        parts.push(format!("T3 恢复 {} 条线程", rep.t3_threads_unarchived));
    }
    if rep.t3_pinned > 0 {
        parts.push(format!("T3 置顶 {} 个", rep.t3_pinned));
    }
    if rep.t3_unpinned > 0 {
        parts.push(format!("T3 取消置顶 {} 个", rep.t3_unpinned));
    }
    if rep.claude_hidden > 0 {
        parts.push(format!("隐身 {} 条 Claude 会话", rep.claude_hidden));
    }
    if rep.claude_restored > 0 {
        parts.push(format!("恢复 {} 条 Claude 会话", rep.claude_restored));
    }
    if rep.skipped_running > 0 {
        parts.push(format!("跳过 {} 条运行中", rep.skipped_running));
    }

    rep.message = if !rep.errors.is_empty() && parts.is_empty() {
        format!("会话中心同步失败：{}", rep.errors[0])
    } else if !rep.errors.is_empty() {
        format!(
            "部分同步成功（{}），另有 {} 项失败：{}",
            parts.join(" · "),
            rep.errors.len(),
            rep.errors[0]
        )
    } else if parts.is_empty() {
        "会话中心已与工作台状态保持一致，无需变更".to_string()
    } else if dry_run {
        format!("[预演] 将同步会话中心：{}", parts.join(" · "))
    } else {
        format!("已同步会话中心：{}", parts.join(" · "))
    };

    Ok(rep)
}

/// Explicitly restore a single project's associated sessions on user request:
/// unarchives its T3 Code project if archived, and restores only snapshotted sessions.
pub fn restore_project_sessions(
    db: &crate::db::Database,
    app: Option<&tauri::AppHandle>,
    ai_pm_projects: &[ProjectRecord],
    project_id: &str,
    home_override: Option<&str>,
) -> Result<crate::models::SessionLinkageSyncReport, String> {
    let proj = ai_pm_projects.iter().find(|p|p.id == project_id)
        .ok_or_else(|| "项目不存在".to_string())?;
    let result = crate::archive::restore_linked(db,home_override,project_id)?;
    let restored = |engine:&str| result.sessions.iter()
        .filter(|s|s.engine==engine).map(|s|s.id.clone()).collect::<Vec<_>>();
    let t3_threads_unarchived_ids = restored("t3");
    let claude_restored_ids = restored("claude");
    let mut message = format!("已恢复 {} 条关联会话，跳过 {} 条运行中会话",result.sessions.len(),result.skipped_running);
    if result.t3_offline_pending { message.push_str("，T3 待上线同步"); }
    if let Some(error)=result.errors.first() {message.push_str(&format!("，{error}"));}
    if let Some(app)=app { let _=tauri::Emitter::emit(app,"archive-changed",()); }
    Ok(crate::models::SessionLinkageSyncReport {
        ai_pm_updated: usize::from(proj.is_archived()),
        ai_pm_updated_ids: if proj.is_archived() { vec![proj.id.clone()] } else { vec![] },
        t3_unarchived: result.t3_project_ids.len(),
        t3_unarchived_ids: result.t3_project_ids,
        t3_threads_unarchived: t3_threads_unarchived_ids.len(),
        t3_threads_unarchived_ids,
        claude_restored: claude_restored_ids.len(),
        claude_restored_ids,
        skipped_running: result.skipped_running,
        errors: result.errors,
        message,
        ..Default::default()
    })
}

