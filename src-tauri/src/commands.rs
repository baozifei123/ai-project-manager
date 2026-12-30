use crate::actions;
use crate::agent_stealth::{
    self, AgentStealthOverview, CleanTmpReport, DiscoveredAgentDir, HibernateReport, JobsTmpStats,
    RecoverableAgentSession, RestoreDeletedReport, StealthActionReport, UpdateStealthConfigInput,
};
use crate::ai_discovery;
use crate::antigravity;
use crate::claude_config;
use crate::db::Database;
use crate::git_ops;
use crate::models::{
    AgyCliStatus, AgySyncReport, AgyTrustOverview, AgyUsageReport,
    AiConfigPreset, AppSettings, ArchiveReleaseInput, BackupPayload, BatchActionReport,
    ChangeItem, ClaudeTrustFixReport, ClaudeTrustOverview, CreateChangeItemInput,
    CreateProjectScaffoldInput, ExternalLocalSkillItem, GitMergeResult, GitWorkflowSnapshot,
    GithubRepoVisibilityInfo, GlobalChangeItem, IgnoredDirectory, LifecycleStage,
    MarketplacePluginItem, OnlineSkillItem, PeriodReport, PluginInstallResult, PresetApplyPreview,
    Priority, ProgressEntry, ProjectAgyProfile, ProjectAiProfile, ProjectDetail,
    ProjectDocsAndMemory, ProjectMcpServerInput, ProjectView, SaveAiPresetInput, ScanRoot,
    SessionSummaryExtract, SkillOverrideUpdate, T3CliStatus, T3ThreadItem, T3ThreadLaunchReport,
    UpdateBehaviorSettingsInput, UpdateChangeItemInput, UpdateProjectInput,
};
use crate::scanner;
use crate::session_search::{SessionIndexStats, SessionSearchResponse};
use crate::skill_security::SkillSecurityReport;
use crate::AppPaths;
use std::fs;
use std::path::Path;
use tauri::{AppHandle, Emitter, State};

async fn run_blocking<F, T>(f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("后台任务执行异常: {e}"))?
}

#[tauri::command]
pub async fn list_projects_fast(db: State<'_, Database>) -> Result<Vec<ProjectView>, String> {
    let db = db.inner().clone();
    run_blocking(move || scanner::load_projects_snapshot(&db)).await
}

#[tauri::command]
pub async fn inspect_project_dirs(
    db: State<'_, Database>,
) -> Result<crate::project_dirs::DirectoryReport, String> {
    let db = db.inner().clone();
    run_blocking(move || crate::project_dirs::inspect(&db)).await
}

#[tauri::command]
pub async fn clean_project_residue(
    db: State<'_, Database>,
    preview: crate::project_dirs::Residue,
    recycle: bool,
) -> Result<(), String> {
    let db = db.inner().clone();
    run_blocking(move || crate::project_dirs::clean(&db, preview, recycle)).await
}

#[tauri::command]
pub async fn scan_active_projects(
    app: AppHandle,
    db: State<'_, Database>,
    run_discovery: Option<bool>,
) -> Result<Vec<ProjectView>, String> {
    let db = db.inner().clone();
    let do_discovery = run_discovery.unwrap_or(false);
    let (views, discovered) =
        run_blocking(move || scanner::sync_and_scan_active(&db, do_discovery)).await?;
    if !discovered.is_empty() {
        let _ = app.emit("projects-auto-discovered", &discovered);
    }
    Ok(views)
}

#[tauri::command]
pub async fn scan_all_projects(
    app: AppHandle,
    db: State<'_, Database>,
) -> Result<Vec<ProjectView>, String> {
    scanner::reset_scan_cancel_flag();
    let db = db.inner().clone();
    let app_for_progress = app.clone();
    let (views, discovered) = run_blocking(move || {
        let cancel = scanner::global_scan_cancel_flag();
        scanner::sync_and_scan_all_with_progress(&db, cancel, &|ev| {
            let _ = app_for_progress.emit("scan-projects-progress", &ev);
        })
    })
    .await?;
    if !discovered.is_empty() {
        let _ = app.emit("projects-auto-discovered", &discovered);
    }
    Ok(views)
}

#[tauri::command]
pub fn cancel_scan_all_projects() -> Result<(), String> {
    scanner::request_cancel_scan_all();
    Ok(())
}

#[tauri::command]
pub async fn refresh_project_view(
    db: State<'_, Database>,
    project_id: String,
) -> Result<ProjectView, String> {
    let db = db.inner().clone();
    run_blocking(move || scanner::build_single_project_view(&db, &project_id)).await
}

#[tauri::command]
pub async fn get_project_detail(
    db: State<'_, Database>,
    project_id: String,
) -> Result<ProjectDetail, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let view = scanner::build_single_project_view(&db, &project_id)?;
        let progress_entries = db.list_progress_entries(&project_id)?;
        let change_items = db.list_change_items(&project_id)?;
        let detected_commands = if view.project.is_missing {
            Vec::new()
        } else {
            scanner::detect_runbook_commands(Path::new(&view.project.path))
        };
        Ok(ProjectDetail {
            worktrees: crate::project_dirs::linked_to(Path::new(&view.project.path)),
            view,
            progress_entries,
            change_items,
            detected_commands,
        })
    })
    .await
}

#[tauri::command]
pub fn create_project_scaffold(
    db: State<'_, Database>,
    input: CreateProjectScaffoldInput,
) -> Result<ProjectView, String> {
    let settings = db.get_settings()?;
    let created_path = actions::create_project_scaffold(&input, settings.release_keep_versions)?;
    if settings.auto_trust_managed_projects {
        claude_config::ensure_claude_directory_trusted_quietly(&created_path);
        antigravity::ensure_agy_directory_trusted_quietly(&created_path);
    }
    let rec = db.upsert_discovered_project(&created_path, true)?;
    let has_meta = input
        .display_name
        .as_deref()
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
        || input.stage.is_some();
    if has_meta {
        let _ = db.update_project(UpdateProjectInput {
            id: rec.id.clone(),
            display_name: input.display_name,
            stage: input.stage,
            project_kind: None,
            priority: None,
            group_name: None,
            current_focus: None,
            tags: None,
            is_pinned: None,
            is_hidden: None,
            skip_github_check: None,
            skip_version_check: None,
            skip_review_check: None,
            custom_commands: None,
            preferred_ai_engine: None,
        })?;
    }
    if let Some(preset_id) = input
        .ai_preset_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let scope = input
            .ai_preset_scope
            .as_deref()
            .filter(|s| *s == "local" || *s == "shared")
            .unwrap_or("local");
        let _ = ai_discovery::apply_ai_preset_with_home(
            db.inner(),
            &created_path,
            preset_id,
            scope,
            "merge",
            None,
        );
    }
    scanner::build_single_project_view(&db, &rec.id)
}

#[tauri::command]
pub fn add_manual_project(db: State<'_, Database>, path: String) -> Result<ProjectView, String> {
    if !Path::new(&path).is_dir() {
        return Err("所选目录不存在".to_string());
    }
    let _ = db.unignore_path(&path);
    let rec = db.upsert_discovered_project(&path, true)?;
    if db
        .get_settings()
        .map(|s| s.auto_trust_managed_projects)
        .unwrap_or(true)
    {
        claude_config::ensure_claude_directory_trusted_quietly(&rec.path);
        antigravity::ensure_agy_directory_trusted_quietly(&rec.path);
        crate::codex::ensure_codex_directory_trusted_quietly(&rec.path);
    }
    scanner::build_single_project_view(&db, &rec.id)
}

#[tauri::command]
pub fn batch_add_manual_projects(
    db: State<'_, Database>,
    paths: Vec<String>,
) -> Result<BatchActionReport, String> {
    use crate::models::path_key;
    use std::collections::HashSet;

    let existing: HashSet<String> = db
        .list_projects()?
        .into_iter()
        .map(|p| path_key(&p.path))
        .collect();
    let mut seen = HashSet::new();
    let mut report = BatchActionReport {
        succeeded: 0,
        skipped: 0,
        failed: 0,
        errors: Vec::new(),
    };

    for raw in paths {
        let trimmed = raw.trim().to_string();
        if trimmed.is_empty() {
            continue;
        }
        let key = path_key(&trimmed);
        if !seen.insert(key.clone()) {
            continue;
        }
        if !Path::new(&trimmed).is_dir() {
            report.failed += 1;
            report.errors.push(format!("{trimmed}: 目录不存在"));
            continue;
        }
        if existing.contains(&key) {
            report.skipped += 1;
            continue;
        }
        let _ = db.unignore_path(&trimmed);
        match db.upsert_discovered_project(&trimmed, true) {
            Ok(_) => report.succeeded += 1,
            Err(e) => {
                report.failed += 1;
                report.errors.push(format!("{trimmed}: {e}"));
            }
        }
    }

    Ok(report)
}

#[tauri::command]
pub fn list_child_directories(parent_path: String) -> Result<Vec<String>, String> {
    let parent = Path::new(&parent_path);
    if !parent.is_dir() {
        return Err("父目录不存在".to_string());
    }
    let mut dirs = Vec::new();
    let entries = fs::read_dir(parent).map_err(|e| format!("读取目录失败: {e}"))?;
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(|s| s.to_string()) else {
            continue;
        };
        if name.starts_with('.') || name.eq_ignore_ascii_case("node_modules") {
            continue;
        }
        dirs.push(p.to_string_lossy().to_string());
    }
    dirs.sort_by_key(|a| a.to_lowercase());
    Ok(dirs)
}

#[tauri::command]
pub async fn list_unmanaged_agent_view_dirs(
    db: State<'_, Database>,
) -> Result<Vec<DiscoveredAgentDir>, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let managed: Vec<String> = db.list_projects()?.into_iter().map(|p| p.path).collect();
        agent_stealth::list_unmanaged_agent_view_dirs(&managed)
    })
    .await
}

#[tauri::command]
pub async fn list_unmanaged_session_dirs(
    db: State<'_, Database>,
) -> Result<Vec<crate::models::DiscoveryCandidateItem>, String> {
    let db = db.inner().clone();
    run_blocking(move || crate::discovery::list_unmanaged_session_dirs(&db)).await
}

#[tauri::command]
pub async fn get_global_digest(
    db: State<'_, Database>,
    refresh_updates: Option<bool>,
) -> Result<crate::digest::GlobalDigestReport, String> {
    let db = db.inner().clone();
    let refresh = refresh_updates.unwrap_or(false);
    run_blocking(move || crate::digest::build_global_digest(&db, refresh)).await
}

#[tauri::command]
pub async fn run_batch_command_on_projects(
    db: State<'_, Database>,
    project_ids: Vec<String>,
    command: String,
    dry_run: Option<bool>,
    max_concurrency: Option<usize>,
    timeout_secs: Option<u64>,
) -> Result<crate::batch_ops::BatchCommandReport, String> {
    let db = db.inner().clone();
    let dry = dry_run.unwrap_or(false);
    let conc = max_concurrency.unwrap_or(3);
    let timeout = timeout_secs.unwrap_or(30);
    run_blocking(move || {
        crate::batch_ops::run_batch_command_on_projects(
            &db,
            &project_ids,
            &command,
            dry,
            conc,
            timeout,
        )
    })
    .await
}

#[tauri::command]
pub async fn update_project(
    app: AppHandle,
    db: State<'_, Database>,
    input: UpdateProjectInput,
) -> Result<ProjectView, String> {
    let db = db.inner().clone();
    let kind_changed = input.project_kind.is_some();
    let check_orca_stage = input.stage.is_some() || input.is_hidden.is_some();
    let sync_db = db.clone();
    let (view, id) = run_blocking(move || {
        let rec = db.update_project(input)?;
        let view = if kind_changed {
            scanner::build_single_project_view(&db, &rec.id)?
        } else {
            scanner::build_project_view_fast(&db, &rec.id)?
        };
        Ok::<_, String>((view, rec.id))
    })
    .await?;

    if check_orca_stage {
        tauri::async_runtime::spawn_blocking(move || {
            if crate::orca::flush_stage_changes(&sync_db, Some(&id)) {
                let _ = app.emit("orca-state-changed", ());
            }
        });
    }

    Ok(view)
}

#[tauri::command]
pub fn relocate_project(
    db: State<'_, Database>,
    project_id: String,
    new_path: String,
) -> Result<ProjectView, String> {
    let rec = db.relocate_project(&project_id, &new_path)?;
    scanner::build_single_project_view(&db, &rec.id)
}

#[tauri::command]
pub fn delete_project(
    app: AppHandle,
    db: State<'_, Database>,
    project_id: String,
) -> Result<(), String> {
    db.delete_project(&project_id)?;
    let _ = app.emit("bookmarks-changed", ());
    Ok(())
}

#[tauri::command]
pub fn remove_project_from_manager(
    app: AppHandle,
    db: State<'_, Database>,
    project_id: String,
) -> Result<bool, String> {
    let removed = db.remove_project_from_manager(&project_id)?;
    if removed {
        let _ = app.emit("bookmarks-changed", ());
    }
    Ok(removed)
}

// --- Scan roots & ignored directories ---

#[tauri::command]
pub fn list_scan_roots(db: State<'_, Database>) -> Result<Vec<ScanRoot>, String> {
    db.list_scan_roots()
}

#[tauri::command]
pub fn add_scan_root(db: State<'_, Database>, path: String) -> Result<ScanRoot, String> {
    if !Path::new(&path).is_dir() {
        return Err("扫描根目录不存在".to_string());
    }
    let root = db.add_scan_root(&path)?;
    crate::discovery::notify_scan_roots_changed();
    Ok(root)
}

#[tauri::command]
pub fn toggle_scan_root(
    db: State<'_, Database>,
    id: String,
    enabled: bool,
) -> Result<(), String> {
    db.toggle_scan_root(&id, enabled)?;
    crate::discovery::notify_scan_roots_changed();
    Ok(())
}

#[tauri::command]
pub fn delete_scan_root(db: State<'_, Database>, id: String) -> Result<(), String> {
    db.delete_scan_root(&id)?;
    crate::discovery::notify_scan_roots_changed();
    Ok(())
}

#[tauri::command]
pub fn list_ignored_directories(db: State<'_, Database>) -> Result<Vec<IgnoredDirectory>, String> {
    db.list_ignored_directories()
}

#[tauri::command]
pub fn unignore_directory(db: State<'_, Database>, id: String) -> Result<(), String> {
    db.unignore_directory(&id)
}

// --- Progress entries ---

#[tauri::command]
pub fn add_progress_entry(
    db: State<'_, Database>,
    project_id: String,
    content: String,
) -> Result<ProgressEntry, String> {
    db.add_progress_entry(&project_id, &content)
}

#[tauri::command]
pub fn update_progress_entry(
    db: State<'_, Database>,
    id: String,
    content: String,
) -> Result<ProgressEntry, String> {
    db.update_progress_entry(&id, &content)
}

#[tauri::command]
pub fn delete_progress_entry(db: State<'_, Database>, id: String) -> Result<(), String> {
    db.delete_progress_entry(&id)
}

// --- Change items ---

#[tauri::command]
pub fn list_global_change_items(
    db: State<'_, Database>,
    include_closed: bool,
) -> Result<Vec<GlobalChangeItem>, String> {
    db.list_global_change_items(include_closed)
}

#[tauri::command]
pub fn create_change_item(
    db: State<'_, Database>,
    input: CreateChangeItemInput,
) -> Result<ChangeItem, String> {
    db.create_change_item(input)
}

#[tauri::command]
pub fn update_change_item(
    db: State<'_, Database>,
    input: UpdateChangeItemInput,
) -> Result<ChangeItem, String> {
    db.update_change_item(input)
}

#[tauri::command]
pub fn batch_mark_in_progress(db: State<'_, Database>, ids: Vec<String>) -> Result<(), String> {
    db.batch_mark_in_progress(&ids)
}

#[tauri::command]
pub fn batch_mark_done(db: State<'_, Database>, ids: Vec<String>) -> Result<u32, String> {
    db.batch_mark_done(&ids)
}

#[tauri::command]
pub fn reorder_projects(db: State<'_, Database>, ordered_ids: Vec<String>) -> Result<(), String> {
    db.reorder_projects(&ordered_ids)
}

#[tauri::command]
pub fn delete_change_item(db: State<'_, Database>, id: String) -> Result<(), String> {
    db.delete_change_item(&id)
}

#[tauri::command]
pub fn restore_change_item(
    db: State<'_, Database>,
    item: ChangeItem,
) -> Result<ChangeItem, String> {
    db.restore_change_item(item)
}

#[tauri::command]
pub fn reorder_change_items(
    db: State<'_, Database>,
    project_id: String,
    ordered_ids: Vec<String>,
) -> Result<Vec<ChangeItem>, String> {
    db.reorder_change_items(&project_id, &ordered_ids)
}

#[tauri::command]
pub fn promote_change_item_to_next(
    db: State<'_, Database>,
    id: String,
) -> Result<ChangeItem, String> {
    db.promote_change_item_to_next(&id)
}

#[tauri::command]
pub fn list_project_open_changes(
    db: State<'_, Database>,
    project_id: String,
) -> Result<Vec<ChangeItem>, String> {
    db.list_project_open_changes(&project_id)
}

// --- Planning artifacts ---

#[tauri::command]
pub fn read_planning_artifact(
    db: State<'_, Database>,
    project_id: String,
    relative_path: String,
) -> Result<String, String> {
    let proj = db
        .get_project(&project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    scanner::read_planning_artifact_content(Path::new(&proj.path), &relative_path)
}

// --- Quick Actions ---

#[tauri::command]
pub fn open_in_explorer(path: String) -> Result<(), String> {
    actions::open_in_explorer(&path)
}

#[tauri::command]
pub fn open_in_editor(db: State<'_, Database>, path: String) -> Result<(), String> {
    let settings = db.get_settings()?;
    actions::run_command_template(&settings.editor_command, &path)
}

#[tauri::command]
pub fn open_in_terminal(db: State<'_, Database>, path: String) -> Result<(), String> {
    let settings = db.get_settings()?;
    actions::run_command_template(&settings.terminal_command, &path)
}

fn maybe_auto_trust_managed_path(db: &Database, project_path: &str) {
    let trimmed = project_path.trim();
    if trimmed.is_empty() {
        return;
    }
    if !db
        .get_settings()
        .map(|s| s.auto_trust_managed_projects)
        .unwrap_or(true)
    {
        return;
    }
    let target_key = crate::models::path_key(trimmed);
    if target_key.is_empty() {
        return;
    }
    let is_managed = db
        .list_projects()
        .map(|projs| {
            projs.iter().any(|p| {
                let pk = crate::models::path_key(&p.path);
                pk == target_key
                    || (target_key.len() > pk.len()
                        && target_key.starts_with(&pk)
                        && target_key.as_bytes()[pk.len()] == b'/')
            })
        })
        .unwrap_or(false)
        || db
            .list_scan_roots()
            .map(|roots| roots.iter().any(|r| crate::models::path_key(&r.path) == target_key))
            .unwrap_or(false);
    if is_managed {
        claude_config::ensure_claude_directory_trusted_quietly(trimmed);
        antigravity::ensure_agy_directory_trusted_quietly(trimmed);
    }
}

#[tauri::command]
pub fn open_claude_init_terminal(
    db: State<'_, Database>,
    project_path: String,
) -> Result<(), String> {
    maybe_auto_trust_managed_path(db.inner(), &project_path);
    actions::open_claude_init_terminal(&project_path)
}

#[tauri::command]
pub fn open_claude_continue_terminal(
    app: AppHandle,
    db: State<'_, Database>,
    project_path: String,
) -> Result<(), String> {
    maybe_auto_trust_managed_path(db.inner(), &project_path);
    actions::open_claude_continue_terminal(&project_path)?;
    if let Ok(ov) = agent_stealth::inspect_agent_stealth_state() {
        let target_key = crate::models::path_key(&project_path);
        let ids: Vec<String> = ov
            .visible_agents
            .into_iter()
            .filter(|a| a.state == "done")
            .filter(|a| {
                a.cwd
                    .as_deref()
                    .is_some_and(|c| crate::models::path_key(c) == target_key)
            })
            .map(|a| a.id)
            .collect();
        if !ids.is_empty() {
            let now = chrono::Utc::now().to_rfc3339();
            let _ = db.mark_agent_sessions_read(&ids, &now);
            agent_stealth::invalidate_stealth_cache();
            let _ = app.emit("agent-stealth-changed", ());
        }
    }
    Ok(())
}

#[tauri::command]
pub fn run_git_init(
    db: State<'_, Database>,
    project_id: String,
) -> Result<(String, ProjectView), String> {
    let proj = db
        .get_project(&project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    let msg = actions::run_git_init(&proj.path)?;
    let view = scanner::build_single_project_view(&db, &project_id)?;
    Ok((msg, view))
}

#[tauri::command]
pub fn open_url_in_browser(url: String) -> Result<(), String> {
    actions::open_url_in_browser(&url)
}

#[tauri::command]
pub fn run_git_push(
    db: State<'_, Database>,
    project_id: String,
) -> Result<(String, ProjectView), String> {
    let proj = db
        .get_project(&project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    let msg = actions::run_git_push(&proj.path)?;
    let view = scanner::build_single_project_view(&db, &project_id)?;
    Ok((msg, view))
}

#[tauri::command]
pub fn create_github_repo(
    db: State<'_, Database>,
    project_id: String,
    repo_name: String,
    is_private: bool,
) -> Result<(String, ProjectView), String> {
    let proj = db
        .get_project(&project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    let msg = actions::create_github_repo_and_push(&proj.path, &repo_name, is_private)?;
    let view = scanner::build_single_project_view(&db, &project_id)?;
    Ok((msg, view))
}

#[tauri::command]
pub fn create_git_tag(
    db: State<'_, Database>,
    project_id: String,
    tag_name: String,
    message: Option<String>,
    push_to_remote: bool,
) -> Result<(String, ProjectView), String> {
    let proj = db
        .get_project(&project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    let msg = actions::create_git_tag(&proj.path, &tag_name, message.as_deref(), push_to_remote)?;
    let view = scanner::build_single_project_view(&db, &project_id)?;
    Ok((msg, view))
}

#[tauri::command]
pub fn archive_release_artifact(
    db: State<'_, Database>,
    input: ArchiveReleaseInput,
) -> Result<(String, ProjectView), String> {
    let proj = db
        .get_project(&input.project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    let msg = actions::archive_release_artifact(&proj.path, &input)?;
    let view = scanner::build_single_project_view(&db, &input.project_id)?;
    Ok((msg, view))
}

#[tauri::command]
pub fn trash_release_artifacts(
    db: State<'_, Database>,
    project_id: String,
    file_paths: Vec<String>,
) -> Result<(String, ProjectView), String> {
    let proj = db
        .get_project(&project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    let msg = actions::trash_release_artifacts(&proj.path, &file_paths)?;
    let view = scanner::build_single_project_view(&db, &project_id)?;
    Ok((msg, view))
}

#[tauri::command]
pub fn ensure_release_gitignore(
    db: State<'_, Database>,
    project_id: String,
) -> Result<(String, ProjectView), String> {
    let proj = db
        .get_project(&project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    let msg = actions::ensure_release_gitignore(&proj.path)?;
    let view = scanner::build_single_project_view(&db, &project_id)?;
    Ok((msg, view))
}

#[tauri::command]
pub fn sync_release_policy_to_project_claude_md(
    db: State<'_, Database>,
    project_id: String,
) -> Result<(String, ProjectView), String> {
    let proj = db
        .get_project(&project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    let settings = db.get_settings()?;
    let msg = actions::sync_release_policy_to_project_claude_md(
        &proj.path,
        settings.release_keep_versions,
    )?;
    let view = scanner::build_single_project_view(&db, &project_id)?;
    Ok((msg, view))
}

#[tauri::command]
pub fn remove_release_policy_from_project_claude_md(
    db: State<'_, Database>,
    project_id: String,
) -> Result<(String, ProjectView), String> {
    let proj = db
        .get_project(&project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    let msg = actions::remove_release_policy_from_project_claude_md(&proj.path)?;
    let view = scanner::build_single_project_view(&db, &project_id)?;
    Ok((msg, view))
}

#[tauri::command]
pub fn migrate_claude_md_to_agents_md(
    db: State<'_, Database>,
    project_id: String,
) -> Result<(String, ProjectView), String> {
    let proj = db
        .get_project(&project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    let msg = actions::migrate_claude_md_to_agents_md(&proj.path)?;
    let view = scanner::build_single_project_view(&db, &project_id)?;
    Ok((msg, view))
}

#[tauri::command]
pub fn remove_worktree_bg_isolation(
    db: State<'_, Database>,
    project_id: String,
) -> Result<(String, ProjectView), String> {
    let proj = db
        .get_project(&project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    let msg = actions::remove_worktree_bg_isolation(&proj.path)?;
    let view = scanner::build_single_project_view(&db, &project_id)?;
    Ok((msg, view))
}

#[tauri::command]
pub fn run_command_in_terminal(
    db: State<'_, Database>,
    project_id: String,
    command: String,
) -> Result<(), String> {
    let proj = db
        .get_project(&project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    actions::run_command_in_terminal(&proj.path, &command)
}

#[tauri::command]
pub fn delete_merged_branches(
    db: State<'_, Database>,
    project_id: String,
    branches: Vec<String>,
) -> Result<(String, ProjectView), String> {
    let proj = db
        .get_project(&project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    let msg = actions::delete_merged_branches(&proj.path, &branches)?;
    let view = scanner::build_single_project_view(&db, &project_id)?;
    Ok((msg, view))
}

#[tauri::command]
pub fn mark_project_reviewed(
    db: State<'_, Database>,
    project_id: String,
) -> Result<ProjectView, String> {
    let view_before = scanner::build_single_project_view(&db, &project_id)?;
    let sha = view_before
        .delivery
        .head_commit
        .ok_or_else(|| "当前项目尚无 Git commit，无法记录 Review 基准".to_string())?;
    let _ = db.mark_project_reviewed(&project_id, &sha)?;
    scanner::build_single_project_view(&db, &project_id)
}

#[tauri::command]
pub fn mark_project_init_checked(
    db: State<'_, Database>,
    project_id: String,
) -> Result<ProjectView, String> {
    let view_before = scanner::build_single_project_view(&db, &project_id)?;
    let sha = view_before
        .delivery
        .head_commit
        .ok_or_else(|| "当前项目尚无 Git commit，无法记录 Init 同步基准".to_string())?;
    let _ = db.mark_project_init_checked(&project_id, &sha)?;
    scanner::build_single_project_view(&db, &project_id)
}

#[tauri::command]
pub fn set_worktree_bg_isolation_none(
    db: State<'_, Database>,
    project_id: String,
    scope: Option<String>,
) -> Result<(String, ProjectView), String> {
    let proj = db
        .get_project(&project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    let msg = actions::set_worktree_bg_isolation_none(&proj.path, scope.as_deref())?;
    let view = scanner::build_single_project_view(&db, &project_id)?;
    Ok((msg, view))
}

#[tauri::command]
pub fn start_codegraph_job(
    app: AppHandle,
    db: State<'_, Database>,
    project_id: String,
    mode: String,
) -> Result<String, String> {
    let proj = db
        .get_project(&project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    let display = proj.display_name.unwrap_or(proj.folder_name);
    actions::spawn_codegraph_job(app, project_id, display, proj.path, mode)
}

// --- Batch Actions ---

#[tauri::command]
pub fn batch_update_stage(
    db: State<'_, Database>,
    project_ids: Vec<String>,
    stage: LifecycleStage,
) -> Result<BatchActionReport, String> {
    let mut report = BatchActionReport {
        succeeded: 0,
        skipped: 0,
        failed: 0,
        errors: Vec::new(),
    };
    for id in project_ids {
        match db.update_project(UpdateProjectInput {
            id: id.clone(),
            display_name: None,
            stage: Some(stage.clone()),
            project_kind: None,
            priority: None,
            group_name: None,
            current_focus: None,
            tags: None,
            is_pinned: None,
            is_hidden: None,
            skip_github_check: None,
            skip_version_check: None,
            skip_review_check: None,
            custom_commands: None,
            preferred_ai_engine: None,
        }) {
            Ok(_) => report.succeeded += 1,
            Err(e) => {
                report.failed += 1;
                report.errors.push(e);
            }
        }
    }
    let sync_db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || crate::orca::flush_stage_changes(&sync_db, None));
    Ok(report)
}

#[tauri::command]
pub async fn batch_update_priority(
    db: State<'_, Database>,
    project_ids: Vec<String>,
    priority: Priority,
) -> Result<u32, String> {
    let db = db.inner().clone();
    run_blocking(move || db.batch_update_project_priority(&project_ids, priority)).await
}

#[tauri::command]
pub async fn batch_update_group(
    db: State<'_, Database>,
    project_ids: Vec<String>,
    group_name: Option<String>,
) -> Result<u32, String> {
    let db = db.inner().clone();
    run_blocking(move || db.batch_update_project_group(&project_ids, group_name.as_deref())).await
}

#[tauri::command]
pub async fn rename_project_group(
    db: State<'_, Database>,
    old_name: String,
    new_name: String,
) -> Result<u32, String> {
    let db = db.inner().clone();
    run_blocking(move || db.rename_project_group(&old_name, &new_name)).await
}

#[tauri::command]
pub fn batch_set_bg_isolation_none(
    db: State<'_, Database>,
    project_ids: Vec<String>,
    scope: Option<String>,
) -> Result<BatchActionReport, String> {
    let mut report = BatchActionReport {
        succeeded: 0,
        skipped: 0,
        failed: 0,
        errors: Vec::new(),
    };
    for id in project_ids {
        let Ok(Some(proj)) = db.get_project(&id) else {
            report.skipped += 1;
            continue;
        };
        if proj.is_missing || !Path::new(&proj.path).is_dir() {
            report.skipped += 1;
            continue;
        }
        match actions::set_worktree_bg_isolation_none(&proj.path, scope.as_deref()) {
            Ok(_) => report.succeeded += 1,
            Err(e) => {
                report.failed += 1;
                report
                    .errors
                    .push(format!("{}: {e}", proj.display_name.unwrap_or(proj.folder_name)));
            }
        }
    }
    Ok(report)
}

#[tauri::command]
pub fn start_batch_codegraph_job(
    app: AppHandle,
    db: State<'_, Database>,
    project_ids: Vec<String>,
) -> Result<String, String> {
    let mut targets = Vec::new();
    for id in project_ids {
        if let Ok(Some(proj)) = db.get_project(&id) {
            let p = Path::new(&proj.path);
            if !proj.is_missing && p.is_dir() && !p.join(".codegraph").is_dir() {
                let name = proj.display_name.unwrap_or(proj.folder_name);
                targets.push((proj.id, name, proj.path));
            }
        }
    }
    actions::spawn_batch_codegraph_job(app, targets)
}

// --- Claude Config: Skills, MCP, Docs & Memory ---

#[tauri::command]
pub async fn get_project_ai_profile(
    db: State<'_, Database>,
    project_id: String,
) -> Result<ProjectAiProfile, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let proj = db
            .get_project(&project_id)?
            .ok_or_else(|| "项目不存在".to_string())?;
        let profile = claude_config::inspect_project_ai_profile(&proj.path)?;
        Ok(ai_discovery::enrich_project_ai_profile_with_db(
            &db, &proj.path, profile,
        ))
    })
    .await
}

#[tauri::command]
pub fn set_project_disabled_mcp_servers(
    db: State<'_, Database>,
    project_id: String,
    disabled_names: Vec<String>,
) -> Result<(), String> {
    let proj = db
        .get_project(&project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    claude_config::set_project_disabled_mcp_servers(&proj.path, &disabled_names)
}

#[tauri::command]
pub fn upsert_project_mcp_server(
    db: State<'_, Database>,
    project_id: String,
    input: ProjectMcpServerInput,
) -> Result<String, String> {
    let proj = db
        .get_project(&project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    claude_config::upsert_project_mcp_server(&proj.path, input)
}

#[tauri::command]
pub fn remove_project_mcp_server(
    db: State<'_, Database>,
    project_id: String,
    name: String,
) -> Result<String, String> {
    let proj = db
        .get_project(&project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    claude_config::remove_project_mcp_server(&proj.path, &name)
}

#[tauri::command]
pub fn toggle_project_mcpjson_server(
    db: State<'_, Database>,
    project_id: String,
    server_name: String,
    enabled: bool,
    scope: String,
) -> Result<String, String> {
    let proj = db
        .get_project(&project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    claude_config::toggle_project_mcpjson_server(&proj.path, &server_name, enabled, &scope)
}

#[tauri::command]
pub async fn enable_dormant_mcps_for_project(
    db: State<'_, Database>,
    project_id: String,
    names: Vec<String>,
    scope: String,
) -> Result<String, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let path = project_path_for(&db, &project_id)?;
        ai_discovery::enable_dormant_mcps_for_project_with_home(&path, &names, &scope, None)
    })
    .await
}

#[tauri::command]
pub async fn remove_local_project_mcps(
    db: State<'_, Database>,
    project_id: String,
    names: Vec<String>,
) -> Result<String, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let path = project_path_for(&db, &project_id)?;
        ai_discovery::remove_local_project_mcps_with_home(&path, &names, None)
    })
    .await
}

fn project_path_for(db: &Database, project_id: &str) -> Result<String, String> {
    Ok(db
        .get_project(project_id)?
        .ok_or_else(|| "项目不存在".to_string())?
        .path)
}

#[tauri::command]
pub fn set_project_plugin_enabled(
    db: State<'_, Database>,
    project_id: String,
    plugin_id: String,
    enabled: bool,
    scope: String,
) -> Result<String, String> {
    let path = project_path_for(db.inner(), &project_id)?;
    claude_config::set_project_plugin_enabled(&path, &plugin_id, enabled, &scope)
}

#[tauri::command]
pub fn clear_project_plugin_override(
    db: State<'_, Database>,
    project_id: String,
    plugin_id: String,
) -> Result<String, String> {
    let path = project_path_for(db.inner(), &project_id)?;
    claude_config::clear_project_plugin_override(&path, &plugin_id)
}

#[tauri::command]
pub fn update_project_behavior_settings(
    db: State<'_, Database>,
    project_id: String,
    input: UpdateBehaviorSettingsInput,
) -> Result<String, String> {
    let path = project_path_for(db.inner(), &project_id)?;
    claude_config::update_project_behavior_settings(&path, &input)
}

#[tauri::command]
pub fn import_global_item(
    db: State<'_, Database>,
    project_id: String,
    kind: String,
    item_name: String,
) -> Result<String, String> {
    let path = project_path_for(db.inner(), &project_id)?;
    claude_config::import_global_item_to_project(&path, &kind, &item_name)
}

#[tauri::command]
pub fn remove_project_item(
    db: State<'_, Database>,
    project_id: String,
    kind: String,
    item_name: String,
) -> Result<String, String> {
    let path = project_path_for(db.inner(), &project_id)?;
    let res = claude_config::remove_project_item(&path, &kind, &item_name)?;
    if kind == "skill" {
        ai_discovery::cleanup_removed_project_skill(db.inner(), &path, &item_name);
    }
    Ok(res)
}

#[tauri::command]
pub fn set_project_skill_overrides(
    db: State<'_, Database>,
    project_id: String,
    updates: Vec<SkillOverrideUpdate>,
    scope: String,
) -> Result<String, String> {
    let path = project_path_for(db.inner(), &project_id)?;
    claude_config::set_project_skill_overrides(&path, &updates, &scope)
}

#[tauri::command]
pub fn clear_project_skill_override(
    db: State<'_, Database>,
    project_id: String,
    skill_name: String,
) -> Result<String, String> {
    let path = project_path_for(db.inner(), &project_id)?;
    claude_config::clear_project_skill_override(&path, &skill_name)
}

#[tauri::command]
pub fn set_skill_custom_tags(
    db: State<'_, Database>,
    skill_name: String,
    tags: Vec<String>,
) -> Result<Vec<String>, String> {
    db.set_skill_custom_tags(&skill_name, &tags)
}

#[tauri::command]
pub async fn list_marketplace_plugins(
    db: State<'_, Database>,
    project_id: String,
) -> Result<Vec<MarketplacePluginItem>, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let path = project_path_for(&db, &project_id)?;
        ai_discovery::list_marketplace_plugins(&path)
    })
    .await
}

#[tauri::command]
pub async fn install_project_plugin(
    app: AppHandle,
    db: State<'_, Database>,
    project_id: String,
    plugin_id: String,
    scope: String,
    accept_command_sha256: Option<String>,
) -> Result<PluginInstallResult, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let proj = db
            .get_project(&project_id)?
            .ok_or_else(|| "项目不存在".to_string())?;
        let display = proj.display_name.unwrap_or(proj.folder_name);
        ai_discovery::install_project_plugin(
            &app,
            &project_id,
            &display,
            &proj.path,
            &plugin_id,
            &scope,
            accept_command_sha256.as_deref(),
        )
    })
    .await
}

#[tauri::command]
pub async fn add_plugin_marketplace(source: String) -> Result<String, String> {
    run_blocking(move || ai_discovery::add_plugin_marketplace(&source)).await
}

#[tauri::command]
pub async fn update_plugin_marketplaces() -> Result<String, String> {
    run_blocking(ai_discovery::update_plugin_marketplaces).await
}

#[tauri::command]
pub async fn update_project_plugin(
    app: AppHandle,
    db: State<'_, Database>,
    project_id: String,
    plugin_id: String,
) -> Result<String, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let proj = db
            .get_project(&project_id)?
            .ok_or_else(|| "项目不存在".to_string())?;
        let display = proj.display_name.unwrap_or(proj.folder_name);
        ai_discovery::update_project_plugin(&app, &project_id, &display, &proj.path, &plugin_id)
    })
    .await
}

#[tauri::command]
pub async fn uninstall_project_plugin(
    app: AppHandle,
    db: State<'_, Database>,
    project_id: String,
    plugin_id: String,
    scope: String,
) -> Result<String, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let proj = db
            .get_project(&project_id)?
            .ok_or_else(|| "项目不存在".to_string())?;
        let display = proj.display_name.unwrap_or(proj.folder_name);
        ai_discovery::uninstall_project_plugin(
            &app,
            &project_id,
            &display,
            &proj.path,
            &plugin_id,
            &scope,
        )
    })
    .await
}

#[tauri::command]
pub fn read_ai_markdown_preview(
    db: State<'_, Database>,
    full_path: String,
) -> Result<String, String> {
    ai_discovery::read_ai_markdown_preview(db.inner(), &full_path)
}

#[tauri::command]
pub async fn list_global_ai_presets(db: State<'_, Database>) -> Result<Vec<AiConfigPreset>, String> {
    let db = db.inner().clone();
    run_blocking(move || ai_discovery::list_global_ai_presets(&db)).await
}

#[tauri::command]
pub async fn batch_apply_ai_preset(
    db: State<'_, Database>,
    project_ids: Vec<String>,
    preset_id: String,
    write_scope: String,
    align_mode: String,
) -> Result<BatchActionReport, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        ai_discovery::batch_apply_ai_preset(
            &db,
            &project_ids,
            &preset_id,
            &write_scope,
            &align_mode,
        )
    })
    .await
}

#[tauri::command]
pub async fn list_external_local_skills(
    db: State<'_, Database>,
    project_id: String,
) -> Result<Vec<ExternalLocalSkillItem>, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let path = project_path_for(&db, &project_id)?;
        let settings = db.get_settings()?;
        ai_discovery::list_external_local_skills_with_home(&path, &settings.extra_skill_dirs, None)
    })
    .await
}

#[tauri::command]
pub async fn enable_external_skill_for_project(
    db: State<'_, Database>,
    project_id: String,
    source_dir: String,
    skill_dir_name: Option<String>,
    write_scope: String,
) -> Result<String, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let path = project_path_for(&db, &project_id)?;
        ai_discovery::enable_external_skill_for_project(
            &db,
            &path,
            &source_dir,
            skill_dir_name.as_deref(),
            &write_scope,
        )
    })
    .await
}

#[tauri::command]
pub async fn sync_project_skill_from_source(
    db: State<'_, Database>,
    project_id: String,
    skill_dir_name: String,
) -> Result<String, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let path = project_path_for(&db, &project_id)?;
        ai_discovery::sync_project_skill_from_source(&db, &path, &skill_dir_name)
    })
    .await
}

#[tauri::command]
pub async fn search_online_skills(query: String) -> Result<Vec<OnlineSkillItem>, String> {
    run_blocking(move || ai_discovery::search_online_skills(&query)).await
}

#[tauri::command]
pub async fn install_online_skill_to_project(
    db: State<'_, Database>,
    project_id: String,
    package_spec: String,
    skill_name_hint: Option<String>,
    write_scope: String,
) -> Result<String, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let path = project_path_for(&db, &project_id)?;
        ai_discovery::install_online_skill_to_project(
            &db,
            &path,
            &package_spec,
            skill_name_hint.as_deref(),
            &write_scope,
        )
    })
    .await
}

#[tauri::command]
pub async fn list_ai_presets(
    db: State<'_, Database>,
    project_id: String,
) -> Result<Vec<AiConfigPreset>, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let path = project_path_for(&db, &project_id)?;
        ai_discovery::list_all_ai_presets_for_project(&db, &path)
    })
    .await
}

#[tauri::command]
pub fn save_ai_preset(
    db: State<'_, Database>,
    input: SaveAiPresetInput,
) -> Result<AiConfigPreset, String> {
    db.save_ai_preset(input)
}

#[tauri::command]
pub fn delete_ai_preset(db: State<'_, Database>, preset_id: String) -> Result<(), String> {
    db.delete_ai_preset(&preset_id)
}

#[tauri::command]
pub async fn preview_apply_ai_preset(
    db: State<'_, Database>,
    project_id: String,
    preset_id: String,
    write_scope: String,
    align_mode: String,
) -> Result<PresetApplyPreview, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let path = project_path_for(&db, &project_id)?;
        ai_discovery::preview_apply_ai_preset_with_home(
            &db,
            &path,
            &preset_id,
            &write_scope,
            &align_mode,
            None,
        )
    })
    .await
}

#[tauri::command]
pub async fn apply_ai_preset(
    db: State<'_, Database>,
    project_id: String,
    preset_id: String,
    write_scope: String,
    align_mode: String,
) -> Result<String, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let path = project_path_for(&db, &project_id)?;
        ai_discovery::apply_ai_preset_with_home(
            &db,
            &path,
            &preset_id,
            &write_scope,
            &align_mode,
            None,
        )
    })
    .await
}

#[tauri::command]
pub fn create_project_agent(
    db: State<'_, Database>,
    project_id: String,
    name: String,
    template: String,
    description: Option<String>,
) -> Result<String, String> {
    let path = project_path_for(db.inner(), &project_id)?;
    claude_config::create_project_agent(&path, &name, &template, description)
}

#[tauri::command]
pub fn create_project_workflow(
    db: State<'_, Database>,
    project_id: String,
    name: String,
    template: String,
    description: Option<String>,
) -> Result<String, String> {
    let path = project_path_for(db.inner(), &project_id)?;
    claude_config::create_project_workflow(&path, &name, &template, description)
}

#[tauri::command]
pub fn create_project_rule(
    db: State<'_, Database>,
    project_id: String,
    name: String,
    paths_filter: Option<String>,
    description: Option<String>,
) -> Result<String, String> {
    let path = project_path_for(db.inner(), &project_id)?;
    claude_config::create_project_rule(&path, &name, paths_filter, description)
}

#[tauri::command]
pub fn create_project_local_md(
    db: State<'_, Database>,
    project_id: String,
) -> Result<String, String> {
    let path = project_path_for(db.inner(), &project_id)?;
    claude_config::create_project_local_md(&path)
}

#[tauri::command]
pub fn remove_project_rule(
    db: State<'_, Database>,
    project_id: String,
    relative_path: String,
) -> Result<String, String> {
    let path = project_path_for(db.inner(), &project_id)?;
    claude_config::remove_project_rule(&path, &relative_path)
}

#[tauri::command]
pub async fn get_project_docs_and_memory(
    db: State<'_, Database>,
    project_id: String,
) -> Result<ProjectDocsAndMemory, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let proj = db
            .get_project(&project_id)?
            .ok_or_else(|| "项目不存在".to_string())?;
        Ok(claude_config::inspect_project_docs_and_memory(&proj.path))
    })
    .await
}

#[tauri::command]
pub fn read_memory_file(full_path: String) -> Result<String, String> {
    claude_config::read_memory_file_content(&full_path)
}

// --- Settings & Backup ---

#[tauri::command]
pub fn get_settings(db: State<'_, Database>) -> Result<AppSettings, String> {
    let mut settings = db.get_settings()?;
    settings.launch_at_login = actions::is_launch_at_login_enabled();
    Ok(settings)
}

#[tauri::command]
pub fn get_autostart_status() -> actions::AutostartStatus {
    actions::autostart_status()
}

#[tauri::command]
pub fn repair_autostart(silent_launch: bool) -> Result<actions::AutostartStatus, String> {
    actions::set_autostart(true, silent_launch)?;
    Ok(actions::autostart_status())
}

#[tauri::command]
pub fn save_settings(
    app: AppHandle,
    db: State<'_, Database>,
    settings: AppSettings,
) -> Result<AppSettings, String> {
    let status = actions::autostart_status();
    if settings.launch_at_login {
        if !status.enabled
            || status.silent_launch != settings.silent_launch_at_login
            || !status.battery_safe
            || !status.points_to_current_exe
        {
            actions::set_autostart(true, settings.silent_launch_at_login)?;
        }
    } else if status.enabled {
        actions::set_autostart(false, false)?;
    }
    let mut saved = db.save_settings(&settings)?;
    saved.launch_at_login = actions::is_launch_at_login_enabled();
    crate::sync_stealth_shortcut(&app, saved.stealth_shortcut_enabled);
    crate::sync_spotlight_shortcut(
        &app,
        saved.spotlight_shortcut_enabled,
        &saved.spotlight_shortcut,
    );
    crate::sync_floating_ball(&app, saved.floating_ball_enabled);
    let _ = app.emit("floating-ball-mode-changed", &saved.floating_ball_display_mode);
    let _ = app.emit("floating-ball-theme-changed", &saved.floating_ball_theme);
    let _ = app.emit(
        "floating-ball-max-items-changed",
        saved.floating_ball_max_items,
    );
    let _ = app.emit(
        "floating-ball-group-children-changed",
        saved.floating_ball_group_children,
    );
    let _ = app.emit("settings-changed", ());
    Ok(saved)
}

#[tauri::command]
pub async fn list_backup_snapshots(paths: State<'_, AppPaths>) -> Result<Vec<crate::backup_snapshots::BackupSnapshot>, String> {
    let path = paths.db_path.clone();
    run_blocking(move || crate::backup_snapshots::list_backup_snapshots(&path)).await
}

#[tauri::command]
pub async fn create_backup_snapshot(db: State<'_, Database>, paths: State<'_, AppPaths>) -> Result<crate::backup_snapshots::BackupSnapshot, String> {
    let db = db.inner().clone();
    let path = paths.db_path.clone();
    run_blocking(move || crate::backup_snapshots::create_manual_snapshot(&db, &path)).await
}

#[tauri::command]
pub async fn restore_backup_snapshot(app: AppHandle, db: State<'_, Database>, paths: State<'_, AppPaths>, filename: String) -> Result<crate::backup_snapshots::BackupSnapshot, String> {
    let db = db.inner().clone();
    let path = paths.db_path.clone();
    let safety = run_blocking(move || {
        crate::backup_snapshots::restore_backup_snapshot(&db, &path, &filename)
    }).await?;
    let _ = app.emit("settings-changed", ());
    let _ = app.emit("archive-changed", ());
    let _ = app.emit("agent-stealth-changed", ());
    Ok(safety)
}

#[tauri::command]
pub async fn export_backup_to_file(db: State<'_, Database>, file_path: String) -> Result<String, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let payload = db.export_backup()?;
        let json = serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())?;
        fs::write(&file_path, json).map_err(|e| format!("写入备份文件失败: {e}"))?;
        Ok(file_path)
    }).await
}

#[tauri::command]
pub async fn import_backup_from_file(
    app: AppHandle, db: State<'_, Database>, paths: State<'_, AppPaths>, file_path: String,
) -> Result<crate::backup_snapshots::BackupSnapshot, String> {
    let db = db.inner().clone();
    let path = paths.db_path.clone();
    let safety = run_blocking(move || {
        let content = fs::read_to_string(&file_path).map_err(|e| format!("读取备份文件失败: {e}"))?;
        let payload: BackupPayload =
            serde_json::from_str(&content).map_err(|e| format!("备份文件 JSON 格式无效: {e}"))?;
        crate::backup_snapshots::restore_payload(&db, &path, payload)
    }).await?;
    let _ = app.emit("settings-changed", ());
    let _ = app.emit("archive-changed", ());
    let _ = app.emit("agent-stealth-changed", ());
    Ok(safety)
}

// --- Git Workflow, GitHub Visibility, Period Report ---

#[tauri::command]
pub async fn get_git_workflow(
    db: State<'_, Database>,
    project_id: String,
) -> Result<GitWorkflowSnapshot, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let proj = db
            .get_project(&project_id)?
            .ok_or_else(|| "项目不存在".to_string())?;
        git_ops::inspect_git_workflow(&proj.path)
    })
    .await
}

#[tauri::command]
pub async fn git_commit_changes(
    db: State<'_, Database>,
    project_id: String,
    files: Vec<String>,
    message: String,
    push_after: bool,
) -> Result<(String, ProjectView), String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let proj = db
            .get_project(&project_id)?
            .ok_or_else(|| "项目不存在".to_string())?;
        let msg = git_ops::git_commit(&proj.path, &files, &message, push_after)?;
        let view = scanner::build_single_project_view(&db, &project_id)?;
        Ok((msg, view))
    })
    .await
}

#[tauri::command]
pub async fn git_create_branch(
    db: State<'_, Database>,
    project_id: String,
    branch_name: String,
) -> Result<(String, ProjectView), String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let proj = db
            .get_project(&project_id)?
            .ok_or_else(|| "项目不存在".to_string())?;
        let msg = git_ops::git_create_branch(&proj.path, &branch_name)?;
        let view = scanner::build_single_project_view(&db, &project_id)?;
        Ok((msg, view))
    })
    .await
}

#[tauri::command]
pub async fn git_switch_branch(
    db: State<'_, Database>,
    project_id: String,
    branch_name: String,
) -> Result<(String, ProjectView), String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let proj = db
            .get_project(&project_id)?
            .ok_or_else(|| "项目不存在".to_string())?;
        let msg = git_ops::git_switch_branch(&proj.path, &branch_name)?;
        let view = scanner::build_single_project_view(&db, &project_id)?;
        Ok((msg, view))
    })
    .await
}

#[tauri::command]
pub async fn git_merge_branch(
    db: State<'_, Database>,
    project_id: String,
    source_branch: String,
    no_ff: bool,
) -> Result<(GitMergeResult, ProjectView), String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let proj = db
            .get_project(&project_id)?
            .ok_or_else(|| "项目不存在".to_string())?;
        let res = git_ops::git_merge_branch(&proj.path, &source_branch, no_ff)?;
        let view = scanner::build_single_project_view(&db, &project_id)?;
        Ok((res, view))
    })
    .await
}

#[tauri::command]
pub async fn git_abort_merge(
    db: State<'_, Database>,
    project_id: String,
) -> Result<(String, ProjectView), String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let proj = db
            .get_project(&project_id)?
            .ok_or_else(|| "项目不存在".to_string())?;
        let msg = git_ops::git_abort_merge(&proj.path)?;
        let view = scanner::build_single_project_view(&db, &project_id)?;
        Ok((msg, view))
    })
    .await
}

#[tauri::command]
pub async fn git_pull_rebase(
    db: State<'_, Database>,
    project_id: String,
) -> Result<(String, ProjectView), String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let proj = db
            .get_project(&project_id)?
            .ok_or_else(|| "项目不存在".to_string())?;
        let msg = git_ops::git_pull_rebase(&proj.path)?;
        let view = scanner::build_single_project_view(&db, &project_id)?;
        Ok((msg, view))
    })
    .await
}

#[tauri::command]
pub async fn git_stash_push(
    db: State<'_, Database>,
    project_id: String,
    message: Option<String>,
) -> Result<(String, ProjectView), String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let proj = db
            .get_project(&project_id)?
            .ok_or_else(|| "项目不存在".to_string())?;
        let msg = git_ops::git_stash_push(&proj.path, message.as_deref())?;
        let view = scanner::build_single_project_view(&db, &project_id)?;
        Ok((msg, view))
    })
    .await
}

#[tauri::command]
pub async fn git_stash_pop(
    db: State<'_, Database>,
    project_id: String,
    stash_ref: Option<String>,
) -> Result<(String, ProjectView), String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let proj = db
            .get_project(&project_id)?
            .ok_or_else(|| "项目不存在".to_string())?;
        let msg = git_ops::git_stash_pop(&proj.path, stash_ref.as_deref())?;
        let view = scanner::build_single_project_view(&db, &project_id)?;
        Ok((msg, view))
    })
    .await
}

#[tauri::command]
pub fn git_stash_drop(
    db: State<'_, Database>,
    project_id: String,
    stash_ref: String,
) -> Result<String, String> {
    let proj = db
        .get_project(&project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    git_ops::git_stash_drop(&proj.path, &stash_ref)
}

#[tauri::command]
pub async fn get_github_repo_visibility(
    db: State<'_, Database>,
    project_id: String,
) -> Result<GithubRepoVisibilityInfo, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let proj = db
            .get_project(&project_id)?
            .ok_or_else(|| "项目不存在".to_string())?;
        git_ops::get_github_repo_visibility(&proj.path)
    })
    .await
}

#[tauri::command]
pub async fn set_github_repo_visibility(
    db: State<'_, Database>,
    project_id: String,
    is_private: bool,
) -> Result<GithubRepoVisibilityInfo, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let proj = db
            .get_project(&project_id)?
            .ok_or_else(|| "项目不存在".to_string())?;
        git_ops::set_github_repo_visibility(&proj.path, is_private)
    })
    .await
}

#[tauri::command]
pub async fn generate_period_report(
    db: State<'_, Database>,
    days: Option<i64>,
    start_date: Option<String>,
    end_date: Option<String>,
) -> Result<PeriodReport, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        git_ops::generate_period_report_range(
            &db,
            days.unwrap_or(7),
            start_date.as_deref(),
            end_date.as_deref(),
        )
    })
    .await
}

#[tauri::command]
pub async fn get_token_usage_range(
    db: State<'_, Database>,
    start_date: String,
    end_date: String,
) -> Result<crate::token_usage_range::TokenRangeOverview, String> {
    let db = db.inner().clone();
    run_blocking(move || crate::token_usage_range::get_token_usage_range(&db, &start_date, &end_date)).await
}

#[tauri::command]
pub async fn get_token_usage_series(
    db: State<'_, Database>,
    query: crate::token_usage_series::TokenUsageSeriesQuery,
) -> Result<crate::token_usage_series::TokenUsageSeriesOverview, String> {
    let db = db.inner().clone();
    run_blocking(move || crate::token_usage_series::get_token_usage_series(&db, query)).await
}

#[tauri::command]
pub async fn get_token_session_leaderboard(
    db: State<'_, Database>,
    days: Option<u32>,
    limit: Option<usize>,
    start_date: Option<String>,
    end_date: Option<String>,
) -> Result<crate::token_usage_range::TokenSessionLeaderboard, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        crate::token_usage_range::get_token_session_leaderboard_range(
            &db,
            days.unwrap_or(14),
            limit.unwrap_or(20),
            start_date.as_deref(),
            end_date.as_deref(),
        )
    })
    .await
}

#[tauri::command]
pub fn get_token_cache_stats(db: State<'_, Database>) -> Result<crate::db::TokenCacheStats, String> {
    db.get_token_cache_stats()
}

#[tauri::command]
pub async fn clear_token_usage_cache(db: State<'_, Database>) -> Result<u64, String> {
    let db = db.inner().clone();
    run_blocking(move || db.clear_token_usage_cache()).await
}

#[tauri::command]
pub fn open_app_data_dir(paths: State<'_, AppPaths>) -> Result<(), String> {
    let dir = paths
        .db_path
        .parent()
        .ok_or_else(|| "无法定位应用数据目录".to_string())?;
    actions::open_in_explorer(&dir.to_string_lossy())
}

#[tauri::command]
pub fn write_text_file(file_path: String, content: String) -> Result<String, String> {
    fs::write(&file_path, content).map_err(|e| format!("写入文件失败: {e}"))?;
    Ok(file_path)
}

// --- Agent View Stealth ---

fn apply_db_unread_marks(db: &Database, ov: &mut AgentStealthOverview) {
    let unread_data = db.get_unread_watermarks().ok();
    if let Some((ref baseline, ref watermarks)) = unread_data {
        agent_stealth::apply_unread_watermarks(ov, baseline, watermarks);
    }
    let include_desktop = db
        .get_settings()
        .map(|s| s.include_agy_desktop_sessions)
        .unwrap_or(false);
    let meta_map = db.get_agy_session_meta_map().unwrap_or_default();
    let mut agy_list = antigravity::list_agy_sessions(include_desktop);
    crate::archive::decorate_agy(db, &mut agy_list);
    for s in &mut agy_list {
        if let Some((pinned, note)) = meta_map.get(&s.id) {
            s.is_pinned = *pinned;
            s.note = note.clone();
        }
        if !s.is_live && !s.is_archived {
            if let (Some((ref baseline, ref watermarks)), Some(ref upd)) =
                (&unread_data, &s.updated_at)
            {
                let key = format!("agy:{}", s.id);
                let seen = watermarks
                    .get(&key)
                    .map(|s| s.as_str())
                    .unwrap_or(baseline.as_str());
                if upd.as_str() > seen {
                    s.is_unread = true;
                }
            }
        }
    }
    ov.agy_sessions = agy_list;
}

#[tauri::command]
pub async fn get_agent_stealth_overview(
    app: AppHandle,
    db: State<'_, Database>,
) -> Result<AgentStealthOverview, String> {
    let db = db.inner().clone();
    let ov = run_blocking(move || {
        let mut ov = agent_stealth::inspect_agent_stealth_state_cached(
            std::time::Duration::from_secs(3),
        )?;
        apply_db_unread_marks(&db, &mut ov);
        Ok(ov)
    })
    .await?;
    crate::refresh_tray_stealth_label(&app, ov.global_hidden_count);
    Ok(ov)
}

#[tauri::command]
pub async fn mark_agent_sessions_read(
    app: AppHandle,
    db: State<'_, Database>,
    ids: Vec<String>,
) -> Result<AgentStealthOverview, String> {
    let touches_orca = ids.iter().any(|id| {
        let low = id.trim().to_ascii_lowercase();
        low.starts_with("orca:") || low.starts_with("orca-dismiss:")
    });
    let touches_t3 = ids.iter().any(|id| {
        let low = id.trim().to_ascii_lowercase();
        low.starts_with("t3:") || low.starts_with("t3-dismiss:")
    });
    let db = db.inner().clone();
    let ov = run_blocking(move || {
        let now = chrono::Utc::now().to_rfc3339();
        db.mark_agent_sessions_read(&ids, &now)?;
        agent_stealth::invalidate_stealth_cache();
        let mut ov = agent_stealth::inspect_agent_stealth_state()?;
        apply_db_unread_marks(&db, &mut ov);
        Ok(ov)
    })
    .await?;
    let _ = app.emit("unread-watermarks-changed", ());
    let _ = app.emit("agent-stealth-changed", ());
    if touches_t3 {
        let _ = app.emit("t3-state-changed", ());
    }
    if touches_orca {
        let _ = app.emit("orca-state-changed", ());
    }
    Ok(ov)
}

#[tauri::command]
pub async fn mark_all_agent_sessions_read(
    app: AppHandle,
    db: State<'_, Database>,
) -> Result<AgentStealthOverview, String> {
    let db = db.inner().clone();
    let ov = run_blocking(move || {
        let now = chrono::Utc::now().to_rfc3339();
        db.mark_all_agent_sessions_read(&now)?;
        agent_stealth::invalidate_stealth_cache();
        let mut ov = agent_stealth::inspect_agent_stealth_state()?;
        apply_db_unread_marks(&db, &mut ov);
        Ok(ov)
    })
    .await?;
    let _ = app.emit("unread-watermarks-changed", ());
    let _ = app.emit("agent-stealth-changed", ());
    let _ = app.emit("t3-state-changed", ());
    let _ = app.emit("orca-state-changed", ());
    Ok(ov)
}

#[tauri::command]
pub async fn update_agent_stealth_config(
    app: AppHandle,
    db: State<'_, Database>,
    input: UpdateStealthConfigInput,
) -> Result<AgentStealthOverview, String> {
    let db = db.inner().clone();
    let ov = run_blocking(move || {
        let mut ov = agent_stealth::update_stealth_config(input)?;
        apply_db_unread_marks(&db, &mut ov);
        Ok(ov)
    })
    .await?;
    crate::refresh_tray_stealth_label(&app, ov.global_hidden_count);
    Ok(ov)
}

#[tauri::command]
pub async fn hide_agent_sessions(
    app: AppHandle,
    db: State<'_, Database>,
    ids: Vec<String>,
    force_working: bool,
) -> Result<StealthActionReport, String> {
    let db = db.inner().clone();
    let rep = run_blocking(move || {
        let rep = agent_stealth::hide_agent_sessions(&ids, force_working)?;
        agent_stealth::invalidate_stealth_cache();
        if !rep.succeeded.is_empty() {
            let now = chrono::Utc::now().to_rfc3339();
            let _ = db.mark_agent_sessions_read(&rep.succeeded, &now);
        }
        Ok(rep)
    })
    .await?;
    crate::refresh_tray_stealth_label(&app, rep.global_hidden_count);
    let _ = app.emit("agent-stealth-changed", ());
    Ok(rep)
}

#[tauri::command]
pub async fn restore_agent_sessions(
    app: AppHandle,
    ids: Vec<String>,
    pin_after: Option<bool>,
) -> Result<StealthActionReport, String> {
    let rep = run_blocking(move || {
        let rep = agent_stealth::restore_agent_sessions(&ids, pin_after)?;
        agent_stealth::invalidate_stealth_cache();
        Ok(rep)
    })
    .await?;
    crate::refresh_tray_stealth_label(&app, rep.global_hidden_count);
    Ok(rep)
}

#[tauri::command]
pub async fn hide_project_agent_sessions(
    app: AppHandle,
    project_path: String,
    force_working: bool,
) -> Result<StealthActionReport, String> {
    let rep =
        run_blocking(move || agent_stealth::hide_project_agent_sessions(&project_path, force_working))
            .await?;
    crate::refresh_tray_stealth_label(&app, rep.global_hidden_count);
    Ok(rep)
}

#[tauri::command]
pub async fn restore_project_agent_sessions(
    app: AppHandle,
    project_path: String,
    pin_after: Option<bool>,
) -> Result<StealthActionReport, String> {
    let rep =
        run_blocking(move || agent_stealth::restore_project_agent_sessions(&project_path, pin_after))
            .await?;
    crate::refresh_tray_stealth_label(&app, rep.global_hidden_count);
    Ok(rep)
}

#[tauri::command]
pub async fn batch_add_protected_projects(
    app: AppHandle,
    project_paths: Vec<String>,
) -> Result<(usize, AgentStealthOverview), String> {
    let (added, ov) =
        run_blocking(move || agent_stealth::batch_add_protected_projects(&project_paths)).await?;
    crate::refresh_tray_stealth_label(&app, ov.global_hidden_count);
    Ok((added, ov))
}

#[tauri::command]
pub async fn set_agent_session_pins(ids: Vec<String>, pinned: bool) -> Result<usize, String> {
    run_blocking(move || agent_stealth::set_agent_session_pins(&ids, pinned)).await
}

#[tauri::command]
pub async fn unpin_stopped_agent_sessions() -> Result<usize, String> {
    run_blocking(agent_stealth::unpin_stopped_agent_sessions).await
}

#[tauri::command]
pub async fn prune_orphan_agent_pins() -> Result<usize, String> {
    run_blocking(agent_stealth::prune_orphan_agent_pins).await
}

#[tauri::command]
pub async fn set_agent_session_protection(
    ids: Vec<String>,
    protect: bool,
) -> Result<AgentStealthOverview, String> {
    run_blocking(move || agent_stealth::set_agent_session_protection(&ids, protect)).await
}

#[tauri::command]
pub async fn toggle_global_agent_stealth(app: AppHandle) -> Result<StealthActionReport, String> {
    let rep = run_blocking(agent_stealth::toggle_global_stealth).await?;
    crate::refresh_tray_stealth_label(&app, rep.global_hidden_count);
    Ok(rep)
}

#[tauri::command]
pub async fn preview_smart_hide_stale_sessions(
    db: State<'_, Database>,
    older_than_hours: u32,
    skip_pinned: bool,
    skip_live: Option<bool>,
    keep_per_project: Option<u32>,
) -> Result<Vec<agent_stealth::AgentSessionEntry>, String> {
    let skip_live = skip_live.unwrap_or(true);
    let keep_per_project = keep_per_project.unwrap_or(1);
    let db = db.inner().clone();
    run_blocking(move || {
        let stage_map = agent_stealth::build_project_stage_map(&db);
        agent_stealth::preview_smart_hide_stale_sessions_with_stages(
            older_than_hours,
            skip_pinned,
            skip_live,
            keep_per_project,
            &stage_map,
        )
    })
    .await
}

#[tauri::command]
pub async fn smart_hide_stale_agent_sessions(
    app: AppHandle,
    db: State<'_, Database>,
    older_than_hours: u32,
    skip_pinned: bool,
    skip_live: Option<bool>,
    keep_per_project: Option<u32>,
) -> Result<StealthActionReport, String> {
    let skip_live = skip_live.unwrap_or(true);
    let keep_per_project = keep_per_project.unwrap_or(1);
    let db = db.inner().clone();
    let rep = run_blocking(move || {
        let stage_map = agent_stealth::build_project_stage_map(&db);
        agent_stealth::smart_hide_stale_sessions_with_stages(
            older_than_hours,
            skip_pinned,
            skip_live,
            keep_per_project,
            &stage_map,
        )
    })
    .await?;
    crate::refresh_tray_stealth_label(&app, rep.global_hidden_count);
    Ok(rep)
}

#[tauri::command]
pub async fn set_agent_session_note(
    app: AppHandle,
    id: String,
    note: String,
) -> Result<AgentStealthOverview, String> {
    let ov = run_blocking(move || agent_stealth::set_session_note(&id, &note)).await?;
    crate::refresh_tray_stealth_label(&app, ov.global_hidden_count);
    Ok(ov)
}

#[tauri::command]
pub async fn prune_hidden_agent_vault(
    app: AppHandle,
    older_than_days: u32,
) -> Result<(usize, AgentStealthOverview), String> {
    let (pruned, ov) =
        run_blocking(move || agent_stealth::prune_hidden_vault(older_than_days)).await?;
    crate::refresh_tray_stealth_label(&app, ov.global_hidden_count);
    Ok((pruned, ov))
}

#[tauri::command]
pub async fn list_deleted_agent_sessions(
    days: Option<u32>,
    project_path: Option<String>,
) -> Result<Vec<RecoverableAgentSession>, String> {
    run_blocking(move || {
        agent_stealth::list_deleted_agent_sessions(days, project_path.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn restore_deleted_agent_sessions(
    jsonl_paths: Vec<String>,
    pin: bool,
) -> Result<RestoreDeletedReport, String> {
    run_blocking(move || agent_stealth::restore_deleted_agent_sessions(&jsonl_paths, pin)).await
}

#[tauri::command]
pub async fn inspect_jobs_tmp_cache() -> Result<JobsTmpStats, String> {
    run_blocking(agent_stealth::inspect_jobs_tmp_cache).await
}

#[tauri::command]
pub async fn clean_jobs_tmp_cache() -> Result<CleanTmpReport, String> {
    run_blocking(agent_stealth::clean_jobs_tmp_cache).await
}

#[tauri::command]
pub async fn hibernate_idle_agent_sessions(
    app: AppHandle,
    min_idle_minutes: Option<u32>,
) -> Result<HibernateReport, String> {
    let mins = min_idle_minutes.unwrap_or(0);
    let rep = run_blocking(move || agent_stealth::hibernate_idle_agent_sessions(mins)).await?;
    if !rep.stopped.is_empty() {
        let _ = app.emit("agent-stealth-changed", ());
    }
    Ok(rep)
}

#[tauri::command]
pub async fn hibernate_project_idle_agent_sessions(
    app: AppHandle,
    project_path: String,
) -> Result<HibernateReport, String> {
    let rep = run_blocking(move || {
        agent_stealth::hibernate_project_idle_sessions(&project_path)
    })
    .await?;
    if !rep.stopped.is_empty() {
        let _ = app.emit("agent-stealth-changed", ());
    }
    Ok(rep)
}

#[tauri::command]
pub async fn hibernate_agent_session(
    app: AppHandle,
    job_id: String,
) -> Result<HibernateReport, String> {
    let rep = run_blocking(move || agent_stealth::hibernate_single_agent_session(&job_id)).await?;
    if !rep.stopped.is_empty() {
        let _ = app.emit("agent-stealth-changed", ());
    }
    Ok(rep)
}

#[tauri::command]
pub fn cancel_session_search(search_scope: String) {
    for t3 in [false, true] {
        crate::search_control::SearchToken::start(Some(&search_scope), t3);
    }
}

#[tauri::command]
pub async fn search_claude_sessions(
    db: State<'_, Database>,
    query: String,
    limit: Option<usize>,
    engine_filter: Option<String>,
    search_scope: Option<String>,
    deep_body: Option<bool>,
) -> Result<SessionSearchResponse, String> {
    let token = crate::search_control::SearchToken::start(search_scope.as_deref(), false);
    let db = db.inner().clone();
    run_blocking(move || {
        crate::session_search::search_desktop(
            &db,
            &query,
            limit.unwrap_or(18),
            engine_filter.as_deref(),
            deep_body.unwrap_or(false),
            token,
        )
    })
    .await
}

#[tauri::command]
pub async fn rebuild_session_search_index(
    db: State<'_, Database>,
    full_history: bool,
) -> Result<SessionIndexStats, String> {
    let db = db.inner().clone();
    run_blocking(move || crate::session_search::rebuild_session_search_index(&db, full_history))
        .await
}

#[tauri::command]
pub async fn scan_skill_security(target_path: String) -> Result<SkillSecurityReport, String> {
    run_blocking(move || crate::skill_security::scan_skill_security(&target_path)).await
}

#[tauri::command]
pub fn open_claude_resume_terminal(
    app: AppHandle,
    db: State<'_, Database>,
    project_path: String,
    session_id: String,
) -> Result<(), String> {
    maybe_auto_trust_managed_path(db.inner(), &project_path);
    actions::open_claude_resume_terminal(&project_path, &session_id)?;
    let short: String = session_id.trim().chars().take(8).collect();
    if !short.is_empty() {
        let now = chrono::Utc::now().to_rfc3339();
        let _ = db.mark_agent_sessions_read(&[short], &now);
        agent_stealth::invalidate_stealth_cache();
        let _ = app.emit("agent-stealth-changed", ());
    }
    Ok(())
}

#[tauri::command]
pub fn open_claude_attach_terminal(
    app: AppHandle,
    db: State<'_, Database>,
    project_path: String,
    job_id: String,
    session_id: Option<String>,
) -> Result<(), String> {
    maybe_auto_trust_managed_path(db.inner(), &project_path);
    actions::open_claude_attach_terminal(&project_path, &job_id, session_id.as_deref())?;
    let now = chrono::Utc::now().to_rfc3339();
    let _ = db.mark_agent_sessions_read(&[job_id], &now);
    agent_stealth::invalidate_stealth_cache();
    let _ = app.emit("agent-stealth-changed", ());
    Ok(())
}

#[tauri::command]
pub async fn open_claude_session_smart(
    app: AppHandle,
    db: State<'_, Database>,
    project_path: String,
    session_id: String,
    job_id: Option<String>,
) -> Result<String, String> {
    let short = job_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| session_id.trim().chars().take(8).collect());
    let db = db.inner().clone();
    let mode = run_blocking(move || {
        maybe_auto_trust_managed_path(&db, &project_path);
        let mode = actions::open_claude_session_smart(&project_path, &session_id, job_id.as_deref())?;
        if !short.is_empty() {
            let now = chrono::Utc::now().to_rfc3339();
            let _ = db.mark_agent_sessions_read(&[short], &now);
        }
        agent_stealth::invalidate_stealth_cache();
        Ok(mode)
    })
    .await?;
    let _ = app.emit("agent-stealth-changed", ());
    Ok(mode)
}

#[tauri::command]
pub fn open_claude_resume_picker_terminal(
    db: State<'_, Database>,
    project_path: String,
) -> Result<(), String> {
    maybe_auto_trust_managed_path(db.inner(), &project_path);
    actions::open_claude_resume_picker_terminal(&project_path)
}

#[tauri::command]
pub fn open_claude_with_prompt_terminal(
    db: State<'_, Database>,
    project_path: String,
    prompt: String,
) -> Result<(), String> {
    maybe_auto_trust_managed_path(db.inner(), &project_path);
    actions::open_claude_with_prompt_terminal(&project_path, &prompt)
}

#[tauri::command]
pub async fn launch_claude_background_task(
    app: AppHandle,
    db: State<'_, Database>,
    project_path: String,
    prompt: String,
    use_worktree: bool,
    name: Option<String>,
) -> Result<String, String> {
    let db = db.inner().clone();
    let out = run_blocking(move || {
        maybe_auto_trust_managed_path(&db, &project_path);
        actions::launch_claude_background_task(
            &project_path,
            &prompt,
            use_worktree,
            name.as_deref(),
        )
    })
    .await?;
    let _ = app.emit("agent-stealth-changed", ());
    Ok(out)
}

#[tauri::command]
pub fn toggle_main_window_cmd(app: AppHandle) {
    crate::toggle_main_window(&app);
}

#[tauri::command]
pub fn is_main_window_visible(app: AppHandle) -> bool {
    crate::main_window_is_open(&app)
}

#[tauri::command]
pub fn is_orca_foreground() -> bool {
    crate::desktop_events::is_orca_foreground()
}

#[tauri::command]
pub fn get_spotlight_shortcut_status(app: AppHandle) -> crate::models::SpotlightShortcutStatus {
    crate::current_spotlight_shortcut_status(&app)
}

#[tauri::command]
pub async fn open_spotlight_window(app: AppHandle, initial_query: Option<String>) {
    crate::open_spotlight_window(&app, initial_query);
}

#[tauri::command]
pub fn hide_spotlight_window(app: AppHandle) {
    crate::hide_spotlight_window(&app);
}

#[tauri::command]
pub fn spotlight_dispatch_main_action(app: AppHandle, payload: serde_json::Value) {
    crate::focus_main_for_spotlight_action(&app, payload);
}

#[tauri::command]
pub fn begin_floating_ball_drag(app: AppHandle) -> Result<(), String> {
    crate::begin_floating_ball_drag_op(&app)
}

#[tauri::command]
pub fn move_floating_ball_by(app: AppHandle, dx_px: i32, dy_px: i32) -> Result<(), String> {
    crate::move_floating_ball_by_op(&app, dx_px, dy_px)
}

#[tauri::command]
pub fn end_floating_ball_drag(app: AppHandle) -> Result<String, String> {
    crate::end_floating_ball_drag_op(&app)
}

#[tauri::command]
pub fn set_floating_ball_expanded(
    app: AppHandle,
    expanded: bool,
    extra_rows: Option<u32>,
    extra_height_px: Option<u32>,
) -> Result<String, String> {
    crate::set_floating_ball_expanded_state(
        &app,
        expanded,
        extra_rows.unwrap_or(0),
        extra_height_px.unwrap_or(0),
    )
}

#[tauri::command]
pub fn send_desktop_notification(title: String, body: String) -> Result<(), String> {
    actions::send_desktop_notification(&title, &body)
}

#[tauri::command]
pub fn get_floating_ball_edge(app: AppHandle) -> String {
    crate::current_floating_ball_edge(&app)
}

#[tauri::command]
pub fn show_floating_ball_menu(app: AppHandle) -> Result<(), String> {
    crate::popup_floating_ball_menu(&app)
}

#[tauri::command]
pub fn get_floating_ball_display_mode(app: AppHandle) -> String {
    crate::current_floating_ball_display_mode(&app)
}

#[tauri::command]
pub fn get_floating_ball_two_line(app: AppHandle) -> bool {
    crate::current_floating_ball_two_line(&app)
}

#[tauri::command]
pub fn get_floating_ball_max_items(app: AppHandle) -> u32 {
    crate::current_floating_ball_max_items(&app)
}

#[tauri::command]
pub async fn extract_session_summary(
    session_id: Option<String>,
    job_id: Option<String>,
) -> Result<SessionSummaryExtract, String> {
    run_blocking(move || {
        crate::session_search::extract_session_summary(
            session_id.as_deref(),
            job_id.as_deref(),
        )
    })
    .await
}

// --- Claude Folder Trust Governance ---

#[tauri::command]
pub async fn get_claude_trust_overview(
    db: State<'_, Database>,
) -> Result<ClaudeTrustOverview, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let cj = claude_config::claude_json_path()
            .ok_or_else(|| "无法定位 ~/.claude.json".to_string())?;
        let managed: Vec<(String, String)> = db
            .list_projects()?
            .into_iter()
            .map(|p| {
                let label = p
                    .display_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or(p.folder_name);
                (p.path, label)
            })
            .collect();
        let roots: Vec<String> = db
            .list_scan_roots()?
            .into_iter()
            .map(|r| r.path)
            .collect();
        let mut cwd_counts: std::collections::HashMap<String, (String, usize)> =
            std::collections::HashMap::new();
        if let Ok(ov) = agent_stealth::inspect_agent_stealth_state_cached(
            std::time::Duration::from_secs(3),
        ) {
            for a in ov.visible_agents {
                if let Some(cwd) = a.cwd {
                    let k = crate::models::path_key(&cwd);
                    if !k.is_empty() {
                        let entry = cwd_counts.entry(k).or_insert((cwd, 0));
                        entry.1 += 1;
                    }
                }
            }
        }
        let agent_cwds: Vec<(String, usize)> = cwd_counts.into_values().collect();
        Ok(claude_config::inspect_claude_trust_at(
            &cj,
            &managed,
            &roots,
            &agent_cwds,
        ))
    })
    .await
}

#[tauri::command]
pub async fn trust_claude_directories(
    paths: Vec<String>,
) -> Result<ClaudeTrustFixReport, String> {
    run_blocking(move || claude_config::trust_claude_directories(&paths)).await
}

#[tauri::command]
pub async fn trust_all_managed_claude_directories(
    db: State<'_, Database>,
    extra_external_paths: Option<Vec<String>>,
) -> Result<ClaudeTrustFixReport, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let mut targets: Vec<String> = db
            .list_projects()?
            .into_iter()
            .map(|p| p.path)
            .collect();
        for r in db.list_scan_roots()? {
            targets.push(r.path);
        }
        if let Some(ext) = extra_external_paths {
            targets.extend(ext);
        }
        claude_config::trust_claude_directories(&targets)
    })
    .await
}

// --- Antigravity CLI (agy) Dual-Engine Commands ---

#[tauri::command]
pub async fn get_agy_cli_status() -> Result<AgyCliStatus, String> {
    run_blocking(|| Ok(antigravity::get_agy_cli_status())).await
}

#[tauri::command]
pub fn open_agy_init_terminal(
    db: State<'_, Database>,
    project_path: String,
) -> Result<(), String> {
    maybe_auto_trust_managed_path(db.inner(), &project_path);
    let settings = db.get_settings()?;
    antigravity::open_agy_init_terminal(&project_path, &settings)
}

#[tauri::command]
pub fn open_agy_continue_terminal(
    db: State<'_, Database>,
    project_path: String,
) -> Result<(), String> {
    maybe_auto_trust_managed_path(db.inner(), &project_path);
    let settings = db.get_settings()?;
    antigravity::open_agy_continue_terminal(&project_path, &settings)
}

#[tauri::command]
pub fn open_agy_resume_terminal(
    app: AppHandle,
    db: State<'_, Database>,
    project_path: String,
    conversation_id: String,
) -> Result<(), String> {
    maybe_auto_trust_managed_path(db.inner(), &project_path);
    let settings = db.get_settings()?;
    antigravity::open_agy_resume_terminal(&project_path, &conversation_id, &settings)?;
    let key = format!("agy:{}", conversation_id.trim());
    let now = chrono::Utc::now().to_rfc3339();
    let _ = db.mark_agent_sessions_read(&[key], &now);
    let _ = app.emit("agent-stealth-changed", ());
    Ok(())
}

#[tauri::command]
pub fn open_agy_with_prompt_terminal(
    db: State<'_, Database>,
    project_path: String,
    prompt: String,
) -> Result<(), String> {
    maybe_auto_trust_managed_path(db.inner(), &project_path);
    let settings = db.get_settings()?;
    antigravity::open_agy_with_prompt_terminal(&project_path, &prompt, &settings)
}

#[tauri::command]
pub fn open_agy_login_terminal() -> Result<(), String> {
    antigravity::open_agy_login_terminal()
}

#[tauri::command]
pub async fn launch_agy_background_task(
    db: State<'_, Database>,
    project_path: String,
    prompt: String,
    conversation_id: Option<String>,
) -> Result<String, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        maybe_auto_trust_managed_path(&db, &project_path);
        let settings = db.get_settings()?;
        antigravity::spawn_agy_background_task(
            &project_path,
            &prompt,
            conversation_id.as_deref(),
            &settings,
        )
    })
    .await
}

#[tauri::command]
pub async fn get_agy_trust_overview(
    db: State<'_, Database>,
) -> Result<AgyTrustOverview, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let home = antigravity::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
        let settings = db.get_settings().unwrap_or_default();
        let mut managed_dirs: Vec<(String, String, &'static str)> = db
            .list_projects()?
            .into_iter()
            .map(|p| {
                let label = p
                    .display_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or(p.folder_name);
                (p.path, label, "managed_project")
            })
            .collect();
        for r in db.list_scan_roots()? {
            managed_dirs.push((r.path.clone(), r.path, "scan_root"));
        }
        let mut cwd_counts: std::collections::HashMap<String, (String, usize)> =
            std::collections::HashMap::new();
        for s in antigravity::list_agy_sessions(settings.include_agy_desktop_sessions) {
            if let Some(cwd) = s.cwd {
                let k = crate::models::path_key(&cwd);
                if !k.is_empty() {
                    let entry = cwd_counts.entry(k).or_insert((cwd, 0));
                    entry.1 += 1;
                }
            }
        }
        let extra: Vec<(String, usize)> = cwd_counts.into_values().collect();
        Ok(antigravity::inspect_agy_trust_at(&home, &managed_dirs, &extra))
    })
    .await
}

#[tauri::command]
pub async fn trust_agy_directories(
    paths: Vec<String>,
) -> Result<ClaudeTrustFixReport, String> {
    run_blocking(move || {
        let home = antigravity::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
        antigravity::trust_agy_directories_at(&home, &paths)
    })
    .await
}

#[tauri::command]
pub async fn trust_all_managed_agy_directories(
    db: State<'_, Database>,
    extra_external_paths: Option<Vec<String>>,
) -> Result<ClaudeTrustFixReport, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let home = antigravity::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
        let mut targets: Vec<String> = db
            .list_projects()?
            .into_iter()
            .map(|p| p.path)
            .collect();
        for r in db.list_scan_roots()? {
            targets.push(r.path);
        }
        if let Some(ext) = extra_external_paths {
            targets.extend(ext);
        }
        antigravity::trust_agy_directories_at(&home, &targets)
    })
    .await
}

#[tauri::command]
pub async fn set_agy_session_pin(
    app: AppHandle,
    db: State<'_, Database>,
    conversation_id: String,
    pinned: bool,
) -> Result<(), String> {
    db.set_agy_session_pin(&conversation_id, pinned)?;
    let _ = app.emit("agent-stealth-changed", ());
    Ok(())
}

#[tauri::command]
pub async fn set_agy_session_note(
    app: AppHandle,
    db: State<'_, Database>,
    conversation_id: String,
    note: String,
) -> Result<(), String> {
    db.set_agy_session_note(&conversation_id, Some(&note))?;
    let _ = app.emit("agent-stealth-changed", ());
    Ok(())
}

#[tauri::command]
pub async fn compact_agy_conversation(
    app: AppHandle,
    conversation_id: String,
) -> Result<String, String> {
    let out = run_blocking(move || antigravity::compact_agy_conversation(&conversation_id)).await?;
    let _ = app.emit("agent-stealth-changed", ());
    Ok(out)
}

#[tauri::command]
pub async fn clean_agy_conversations(
    app: AppHandle,
    conversation_ids: Vec<String>,
) -> Result<String, String> {
    let out = run_blocking(move || antigravity::clean_agy_conversations(&conversation_ids)).await?;
    let _ = app.emit("agent-stealth-changed", ());
    Ok(out)
}

#[tauri::command]
pub async fn get_project_agy_profile(
    db: State<'_, Database>,
    project_path: String,
) -> Result<ProjectAgyProfile, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let home = antigravity::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
        let settings = db.get_settings().ok();
        Ok(antigravity::inspect_project_agy_profile_with_settings_at(
            &home,
            &project_path,
            settings.as_ref(),
        ))
    })
    .await
}

#[tauri::command]
pub fn create_agy_rule_file(
    project_path: String,
    target: String,
    name: Option<String>,
    content: Option<String>,
) -> Result<String, String> {
    antigravity::create_agy_rule_file(
        &project_path,
        &target,
        name.as_deref(),
        content.as_deref(),
    )
}

#[tauri::command]
pub fn remove_agy_rule_file(project_path: String, full_path: String) -> Result<(), String> {
    antigravity::remove_agy_rule_file(&project_path, &full_path)
}

#[tauri::command]
pub fn import_skill_to_agy_project(
    project_path: String,
    source_path: String,
) -> Result<String, String> {
    antigravity::import_skill_to_agy_project(&project_path, &source_path)
}

#[tauri::command]
pub fn remove_agy_project_skill(
    project_path: String,
    skill_dir_name: String,
) -> Result<(), String> {
    antigravity::remove_agy_project_skill(&project_path, &skill_dir_name)
}

#[tauri::command]
pub async fn upsert_agy_mcp_server(
    project_path: String,
    scope: String,
    name: String,
    config_json: serde_json::Value,
) -> Result<(), String> {
    let home = antigravity::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    run_blocking(move || {
        antigravity::upsert_agy_mcp_server_at(&home, &project_path, &scope, &name, &config_json)
    })
    .await
}

#[tauri::command]
pub async fn remove_agy_mcp_server(
    project_path: String,
    scope: String,
    name: String,
) -> Result<(), String> {
    let home = antigravity::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    run_blocking(move || antigravity::remove_agy_mcp_server_at(&home, &project_path, &scope, &name))
        .await
}

#[tauri::command]
pub async fn toggle_agy_mcp_server(
    project_path: String,
    scope: String,
    name: String,
    enabled: bool,
) -> Result<(), String> {
    let home = antigravity::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    run_blocking(move || {
        antigravity::toggle_agy_mcp_server_at(&home, &project_path, &scope, &name, enabled)
    })
    .await
}

#[tauri::command]
pub async fn sync_claude_skills_to_agy(project_path: String) -> Result<AgySyncReport, String> {
    run_blocking(move || antigravity::sync_claude_skills_to_agy(&project_path)).await
}

#[tauri::command]
pub async fn run_agy_plugin_action(
    action: String,
    target: Option<String>,
) -> Result<String, String> {
    run_blocking(move || antigravity::run_agy_plugin_action(&action, target.as_deref())).await
}

#[tauri::command]
pub async fn migrate_legacy_agy_project_mcps(
    project_path: String,
) -> Result<AgySyncReport, String> {
    let home = antigravity::home_dir().ok_or("无法定位用户主目录")?;
    run_blocking(move || antigravity::migrate_legacy_agy_project_mcps_at(&home, &project_path))
        .await
}

#[tauri::command]
pub async fn clean_agy_disabled(project_path: String) -> Result<(), String> {
    let home = antigravity::home_dir().ok_or("无法定位用户主目录")?;
    run_blocking(move || antigravity::clean_legacy_disabled_at(&home, &project_path)).await
}

#[tauri::command]
pub async fn set_mcp_git_excluded(
    project_path: String,
    engine: String,
    excluded: bool,
) -> Result<(), String> {
    run_blocking(move || {
        let rule = match engine.as_str() {
            "agy" => antigravity::plugin_rule(&project_path),
            "codex" => ".codex/config.toml".into(),
            _ => return Err("不支持的引擎".into()),
        };
        let dir = std::path::Path::new(&project_path);
        if !antigravity::set_git_exclude_rule(dir, &rule, excluded)? {
            return Err("未找到 Git 仓库".into());
        }
        if antigravity::is_agy_git_excluded(dir, &rule) != excluded {
            return Err("请检查手动添加的 Git 排除规则".into());
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn sync_selected_claude_mcps_to_agy(
    project_path: String,
    target_scope: String,
    selections: Vec<crate::models::AgyMcpSyncSelection>,
    overwrite_existing: bool,
) -> Result<AgySyncReport, String> {
    run_blocking(move || {
        let home = antigravity::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
        antigravity::sync_selected_claude_mcps_to_agy_at(
            &home,
            &project_path,
            &target_scope,
            &selections,
            overwrite_existing,
        )
    })
    .await
}

#[tauri::command]
pub fn toggle_agy_global_skill_exclude(
    dir_name: String,
    exclude_it: bool,
) -> Result<String, String> {
    let home = antigravity::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    antigravity::toggle_agy_global_skill_exclude_at(&home, &dir_name, exclude_it)
}

#[tauri::command]
pub fn add_agy_skills_manifest_entry(
    project_path: String,
    scope: String,
    dir_path: String,
) -> Result<String, String> {
    let home = antigravity::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    antigravity::add_agy_skills_manifest_entry_at(&home, &project_path, &scope, &dir_path)
}

#[tauri::command]
pub fn remove_agy_skills_manifest_entry(
    project_path: String,
    scope: String,
    dir_path: String,
) -> Result<(), String> {
    let home = antigravity::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    antigravity::remove_agy_skills_manifest_entry_at(&home, &project_path, &scope, &dir_path)
}

#[tauri::command]
pub fn toggle_agy_plugin_config(plugin_name: String, enabled: bool) -> Result<String, String> {
    let home = antigravity::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    antigravity::toggle_agy_plugin_config_at(&home, &plugin_name, enabled)
}

#[tauri::command]
pub fn toggle_agy_hook(
    project_path: String,
    scope: String,
    hook_name: String,
    enabled: bool,
) -> Result<(), String> {
    let home = antigravity::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    antigravity::toggle_agy_hook_at(&home, &project_path, &scope, &hook_name, enabled)
}

#[tauri::command]
pub fn create_agy_hook_template(
    project_path: String,
    scope: String,
    hook_name: String,
    template: String,
) -> Result<String, String> {
    let home = antigravity::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    antigravity::create_agy_hook_template_at(&home, &project_path, &scope, &hook_name, &template)
}

#[tauri::command]
pub fn remove_agy_hook(
    project_path: String,
    scope: String,
    hook_name: String,
) -> Result<(), String> {
    let home = antigravity::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    antigravity::remove_agy_hook_at(&home, &project_path, &scope, &hook_name)
}

#[tauri::command]
pub async fn enable_cc_switch_mcps_for_agy(
    project_path: String,
    target_scope: String,
    names: Vec<String>,
) -> Result<AgySyncReport, String> {
    run_blocking(move || {
        let home = antigravity::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
        antigravity::enable_cc_switch_mcps_for_agy_at(&home, &project_path, &target_scope, &names)
    })
    .await
}

#[tauri::command]
pub async fn list_agy_external_local_skills(
    db: State<'_, Database>,
    project_path: String,
) -> Result<Vec<ExternalLocalSkillItem>, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let home = antigravity::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
        let extra_dirs = db
            .get_settings()
            .map(|s| s.extra_skill_dirs)
            .unwrap_or_default();
        Ok(antigravity::list_agy_external_local_skills_at(
            &home,
            &project_path,
            &extra_dirs,
        ))
    })
    .await
}

#[tauri::command]
pub async fn list_cc_switch_curated_skills(
    query: Option<String>,
    repo_filter: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<crate::ai_registry::CuratedSkillItem>, String> {
    run_blocking(move || {
        let home = antigravity::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
        Ok(antigravity::list_cc_switch_curated_skills_at(
            &home,
            query.as_deref(),
            repo_filter.as_deref(),
            limit.unwrap_or(150),
        ))
    })
    .await
}

#[tauri::command]
pub async fn install_local_skill_for_agy(
    project_path: String,
    source_dir: String,
    target_scope: String,
    git_exclude: bool,
) -> Result<String, String> {
    run_blocking(move || {
        let home = antigravity::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
        antigravity::install_local_skill_for_agy_at(
            &home,
            &project_path,
            &source_dir,
            &target_scope,
            git_exclude,
        )
    })
    .await
}

#[tauri::command]
pub async fn install_online_skill_for_agy(
    project_path: String,
    package_spec: String,
    skill_name_hint: Option<String>,
    target_scope: String,
    git_exclude: bool,
) -> Result<String, String> {
    run_blocking(move || {
        let home = antigravity::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
        antigravity::install_online_skill_for_agy_at(
            &home,
            &project_path,
            &package_spec,
            skill_name_hint.as_deref(),
            &target_scope,
            git_exclude,
        )
    })
    .await
}

#[tauri::command]
pub async fn list_agy_marketplace_plugins() -> Result<Vec<crate::models::AgyMarketplacePluginItem>, String> {
    run_blocking(move || {
        let home = antigravity::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
        Ok(antigravity::list_agy_marketplace_plugins_at(&home))
    })
    .await
}

#[tauri::command]
pub async fn install_agy_marketplace_plugin(
    marketplace: String,
    plugin_name: String,
) -> Result<String, String> {
    run_blocking(move || {
        let home = antigravity::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
        antigravity::install_agy_marketplace_plugin_at(&home, &marketplace, &plugin_name)
    })
    .await
}

#[tauri::command]
pub async fn get_agy_usage() -> Result<AgyUsageReport, String> {
    run_blocking(|| Ok(antigravity::get_agy_usage())).await
}

// --- T3 Code Third Execution Engine Commands ---

#[tauri::command]
pub async fn get_t3_cli_status(db: State<'_, Database>) -> Result<T3CliStatus, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let eff = resolve_effective_t3_home(&db, None);
        Ok(crate::t3code::get_t3_cli_status(eff.as_deref()))
    })
    .await
}

#[tauri::command]
pub async fn open_t3_project(
    db: State<'_, Database>,
    project_path: String,
    title: Option<String>,
) -> Result<(), String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let eff = resolve_effective_t3_home(&db, None);
        crate::t3code::open_t3_app_project(eff.as_deref(), &project_path, title.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn list_t3_project_threads(
    db: State<'_, Database>,
    project_path: String,
) -> Result<Vec<T3ThreadItem>, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let eff = resolve_effective_t3_home(&db, None);
        crate::t3code::list_t3_project_threads(eff.as_deref(), &project_path)
    })
    .await
}

#[tauri::command]
pub async fn start_t3_thread(
    db: State<'_, Database>,
    project_path: String,
    prompt: String,
    title: Option<String>,
    worktree_base: Option<String>,
) -> Result<T3ThreadLaunchReport, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let settings = db.get_settings()?;
        let eff = resolve_effective_t3_home(&db, None);
        crate::t3code::start_t3_thread(
            eff.as_deref(),
            &project_path,
            &prompt,
            title.as_deref(),
            worktree_base.as_deref(),
            &settings,
        )
    })
    .await
}

// ============================================================================
// T3 Code Batch Management Commands
// ============================================================================

fn resolve_effective_t3_home(db: &Database, home_override: Option<String>) -> Option<String> {
    if let Some(raw) = home_override {
        let trimmed = raw.trim().to_string();
        if !trimmed.is_empty() {
            return Some(trimmed);
        }
    }
    if let Ok(settings) = db.get_settings() {
        let trimmed = settings.t3code_home_path.trim().to_string();
        if !trimmed.is_empty() {
            return Some(trimmed);
        }
    }
    None
}

#[tauri::command]
pub async fn get_t3_overview(
    db: State<'_, Database>,
    home_override: Option<String>,
) -> Result<crate::t3code::T3Overview, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let eff = resolve_effective_t3_home(&db, home_override);
        let projects = db.list_projects()?;
        crate::t3code::get_t3_overview(eff.as_deref(), &projects)
    })
    .await
}

#[tauri::command]
pub async fn launch_t3_app(
    db: State<'_, Database>,
    home_override: Option<String>,
    project_path: Option<String>,
) -> Result<String, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let eff = resolve_effective_t3_home(&db, home_override);
        crate::t3code::launch_t3_app(eff.as_deref(), project_path.as_deref())
    })
    .await
}

#[tauri::command]
pub fn cancel_t3_batch_operation() -> Result<(), String> {
    crate::t3code::request_cancel_t3_batch();
    Ok(())
}

#[tauri::command]
pub async fn run_t3_thread_batch(
    app: AppHandle,
    db: State<'_, Database>,
    mut req: crate::t3code::T3ThreadBatchRequest,
) -> Result<crate::t3code::T3BatchActionReport, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        req.home_override = resolve_effective_t3_home(&db, req.home_override.take());
        let projects = db.list_projects()?;
        crate::t3code::run_t3_thread_batch(Some(&app), &req, &projects)
    })
    .await
}

#[tauri::command]
pub async fn run_t3_batch_start_threads(
    app: AppHandle,
    db: State<'_, Database>,
    mut req: crate::t3code::T3BatchStartThreadsRequest,
) -> Result<crate::t3code::T3BatchActionReport, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        req.home_override = resolve_effective_t3_home(&db, req.home_override.take());
        let projects = db.list_projects()?;
        crate::t3code::run_t3_batch_start_threads(Some(&app), &req, &projects)
    })
    .await
}

#[tauri::command]
pub async fn run_t3_project_batch(
    app: AppHandle,
    db: State<'_, Database>,
    mut req: crate::t3code::T3ProjectBatchRequest,
) -> Result<crate::t3code::T3BatchActionReport, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        req.home_override = resolve_effective_t3_home(&db, req.home_override.take());
        let projects = db.list_projects()?;
        crate::t3code::run_t3_project_batch(Some(&db), Some(&app), &req, &projects)
    })
    .await
}

#[tauri::command]
pub async fn run_t3_import_projects(
    app: AppHandle,
    db: State<'_, Database>,
    mut req: crate::t3code::T3ImportProjectsRequest,
) -> Result<crate::t3code::T3BatchActionReport, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        req.home_override = resolve_effective_t3_home(&db, req.home_override.take());
        let projects = db.list_projects()?;
        crate::t3code::run_t3_import_projects(Some(&app), &req, &projects)
    })
    .await
}

#[tauri::command]
pub async fn scan_t3_worktrees(
    db: State<'_, Database>,
    home_override: Option<String>,
) -> Result<crate::t3code::T3WorktreeScanReport, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let eff = resolve_effective_t3_home(&db, home_override);
        let projects = db.list_projects()?;
        crate::t3code::scan_t3_worktrees(eff.as_deref(), &projects)
    })
    .await
}

#[tauri::command]
pub async fn clean_t3_worktrees(
    app: AppHandle,
    db: State<'_, Database>,
    mut req: crate::t3code::T3WorktreeCleanRequest,
) -> Result<crate::t3code::T3BatchActionReport, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        req.home_override = resolve_effective_t3_home(&db, req.home_override.take());
        let projects = db.list_projects()?;
        crate::t3code::clean_t3_worktrees(Some(&app), &req, &projects)
    })
    .await
}

#[tauri::command]
pub async fn scan_external_sessions_for_t3(
    db: State<'_, Database>,
    home_override: Option<String>,
) -> Result<Vec<crate::t3code::ExternalSessionItem>, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let eff = resolve_effective_t3_home(&db, home_override);
        let projects = db.list_projects()?;
        crate::t3code::scan_external_sessions_for_t3(eff.as_deref(), &projects)
    })
    .await
}

#[tauri::command]
pub async fn plan_t3_session_migration(
    db: State<'_, Database>,
    mut req: crate::t3code::T3MigrationPlanRequest,
) -> Result<Vec<crate::t3code::T3MigrationPlanItem>, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        req.home_override = resolve_effective_t3_home(&db, req.home_override.take());
        let projects = db.list_projects()?;
        crate::t3code::plan_t3_session_migration(&req, &projects)
    })
    .await
}

#[tauri::command]
pub async fn execute_t3_session_migration(
    app: AppHandle,
    db: State<'_, Database>,
    mut req: crate::t3code::T3MigrationExecuteRequest,
) -> Result<crate::t3code::T3BatchActionReport, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        req.home_override = resolve_effective_t3_home(&db, req.home_override.take());
        let projects = db.list_projects()?;
        crate::t3code::execute_t3_session_migration(Some(&app), &req, &projects)
    })
    .await
}

#[tauri::command]
pub async fn get_t3_thread_preview(
    db: State<'_, Database>,
    home_override: Option<String>,
    thread_id: String,
    limit: Option<usize>,
) -> Result<crate::t3code::T3ThreadPreview, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let eff = resolve_effective_t3_home(&db, home_override);
        crate::t3code::get_t3_thread_preview(eff.as_deref(), &thread_id, limit.unwrap_or(14))
    })
    .await
}

#[tauri::command]
pub async fn scan_t3_native_import_candidates(
    db: State<'_, Database>,
    home_override: Option<String>,
) -> Result<Vec<crate::t3code::T3NativeImportCandidate>, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let eff = resolve_effective_t3_home(&db, home_override);
        crate::t3code::scan_t3_native_import_candidates(eff.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn run_t3_native_project_import(
    app: AppHandle,
    db: State<'_, Database>,
    mut req: crate::t3code::T3NativeImportRequest,
) -> Result<crate::t3code::T3BatchActionReport, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        req.home_override = resolve_effective_t3_home(&db, req.home_override.take());
        let projects = db.list_projects()?;
        crate::t3code::run_t3_native_project_import(Some(&app), &req, &projects)
    })
    .await
}

#[tauri::command]
pub async fn search_t3_messages(
    db: State<'_, Database>,
    home_override: Option<String>,
    query: String,
    project_id: Option<String>,
    limit: Option<usize>,
    search_scope: Option<String>,
    deep_body: Option<bool>,
) -> Result<crate::t3code::T3SearchResponse, String> {
    let token = crate::search_control::SearchToken::start(search_scope.as_deref(), true);
    let db = db.inner().clone();
    run_blocking(move || {
        let eff = resolve_effective_t3_home(&db, home_override);
        crate::t3code::search_t3_scoped(
            eff.as_deref(),
            &query,
            project_id.as_deref(),
            limit.unwrap_or(30),
            deep_body.unwrap_or(false),
            token,
        )
    })
    .await
}

#[tauri::command]
pub async fn export_t3_threads_markdown(
    db: State<'_, Database>,
    mut req: crate::t3code::T3ExportMarkdownRequest,
) -> Result<crate::t3code::T3ExportMarkdownReport, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        req.home_override = resolve_effective_t3_home(&db, req.home_override.take());
        crate::t3code::export_t3_threads_markdown(&req)
    })
    .await
}

#[tauri::command]
pub async fn extract_t3_thread_summary(
    db: State<'_, Database>,
    home_override: Option<String>,
    thread_id: String,
) -> Result<SessionSummaryExtract, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let eff = resolve_effective_t3_home(&db, home_override);
        crate::t3code::extract_t3_thread_summary(eff.as_deref(), &thread_id)
    })
    .await
}

#[tauri::command]
pub async fn get_t3_context_alert_watermarks(
    db: State<'_, Database>,
) -> Result<std::collections::HashMap<String, u64>, String> {
    let db = db.inner().clone();
    run_blocking(move || db.get_t3_context_alert_watermarks()).await
}

#[tauri::command]
pub async fn save_t3_context_alert_watermarks(
    db: State<'_, Database>,
    watermarks: std::collections::HashMap<String, u64>,
) -> Result<(), String> {
    let db = db.inner().clone();
    run_blocking(move || db.save_t3_context_alert_watermarks(&watermarks)).await
}

#[tauri::command]
pub async fn get_codex_floating_ball_snapshot(
    db: State<'_, Database>,
) -> Result<crate::codex::CodexFloatingBallSnapshot, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let (baseline_at, watermarks) = db.get_unread_watermarks()?;
        Ok(crate::codex::get_codex_floating_ball_snapshot(&baseline_at, &watermarks))
    })
    .await
}

#[tauri::command]
pub async fn get_t3_floating_ball_snapshot(
    db: State<'_, Database>,
    home_override: Option<String>,
) -> Result<crate::t3code::T3FloatingBallSnapshot, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let eff = resolve_effective_t3_home(&db, home_override);
        let (baseline_at, watermarks) = db.get_unread_watermarks()?;
        crate::t3code::get_t3_floating_ball_snapshot(
            eff.as_deref(),
            &baseline_at,
            &watermarks,
            db.get_settings()?.floating_ball_group_children,
        )
    })
    .await
}

#[tauri::command]
pub async fn focus_t3_app_window(
    db: State<'_, Database>,
    home_override: Option<String>,
    project_path: Option<String>,
    thread_id: Option<String>,
) -> Result<String, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let eff = resolve_effective_t3_home(&db, home_override);
        crate::t3code::focus_t3_app_window(
            eff.as_deref(),
            project_path.as_deref(),
            thread_id.as_deref(),
        )
    })
    .await
}

#[tauri::command]
pub fn floating_ball_open_t3_thread_preview(app: AppHandle, thread_id: String) {
    crate::trigger_floating_ball_open_t3_thread(&app, &thread_id);
}

#[tauri::command]
pub fn floating_ball_open_session_progress(app: AppHandle, payload: serde_json::Value) {
    crate::trigger_floating_ball_open_session_progress(&app, payload);
}

#[tauri::command]
pub fn get_floating_ball_show_t3(app: AppHandle) -> bool {
    crate::current_floating_ball_show_t3(&app)
}

#[tauri::command]
pub async fn list_t3_project_activity_map(
    db: State<'_, Database>,
    home_override: Option<String>,
) -> Result<std::collections::HashMap<String, crate::models::T3ProjectActivitySummary>, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let eff = resolve_effective_t3_home(&db, home_override);
        let projects = db.list_projects()?;
        crate::t3code::list_t3_project_activity_map(eff.as_deref(), &projects)
    })
    .await
}

#[tauri::command]
pub async fn list_unmanaged_t3_projects(
    db: State<'_, Database>,
    home_override: Option<String>,
) -> Result<Vec<crate::models::UnmanagedT3ProjectCandidate>, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let eff = resolve_effective_t3_home(&db, home_override);
        let projects = db.list_projects()?;
        let ignored: Vec<String> = db
            .list_ignored_directories()?
            .into_iter()
            .map(|d| d.path)
            .collect();
        crate::t3code::list_unmanaged_t3_projects(eff.as_deref(), &projects, &ignored)
    })
    .await
}

#[tauri::command]
pub fn adopt_t3_projects_as_active(
    db: State<'_, Database>,
    paths: Vec<String>,
) -> Result<BatchActionReport, String> {
    use crate::models::{path_key, LifecycleStage, UpdateProjectInput};
    use std::collections::HashSet;

    let existing: HashSet<String> = db
        .list_projects()?
        .into_iter()
        .map(|p| path_key(&p.path))
        .collect();
    let mut seen = HashSet::new();
    let mut report = BatchActionReport {
        succeeded: 0,
        skipped: 0,
        failed: 0,
        errors: Vec::new(),
    };

    for raw in paths {
        let trimmed = raw.trim().to_string();
        if trimmed.is_empty() {
            continue;
        }
        let key = path_key(&trimmed);
        if !seen.insert(key.clone()) {
            continue;
        }
        if !Path::new(&trimmed).is_dir() {
            report.failed += 1;
            report.errors.push(format!("{trimmed}: 目录不存在"));
            continue;
        }
        if existing.contains(&key) {
            report.skipped += 1;
            continue;
        }
        let _ = db.unignore_path(&trimmed);
        match db.upsert_discovered_project(&trimmed, true) {
            Ok(rec) => {
                let _ = db.update_project(UpdateProjectInput {
                    id: rec.id,
                    display_name: None,
                    stage: Some(LifecycleStage::Active),
                    project_kind: None,
                    priority: None,
                    group_name: None,
                    current_focus: None,
                    tags: None,
                    is_pinned: None,
                    is_hidden: None,
                    skip_github_check: None,
                    skip_version_check: None,
                    skip_review_check: None,
                    custom_commands: None,
                    preferred_ai_engine: None,
                });
                report.succeeded += 1;
            }
            Err(e) => {
                report.failed += 1;
                report.errors.push(format!("{trimmed}: {e}"));
            }
        }
    }

    Ok(report)
}

#[tauri::command]
pub async fn sync_project_to_sessions(
    app: AppHandle,
    db: State<'_, Database>,
    project_id: String,
    home_override: Option<String>,
    restore_claude_on_active: Option<bool>,
) -> Result<crate::models::SessionLinkageSyncReport, String> {
    let db = db.inner().clone();
    let app_clone = app.clone();
    let restore_claude = restore_claude_on_active.unwrap_or(false);
    let rep = run_blocking(move || {
        let eff = resolve_effective_t3_home(&db, home_override);
        let projects = db.list_projects()?;
        let ids = vec![project_id];
        crate::t3code::sync_projects_to_sessions(
            &db,
            Some(&app_clone),
            &projects,
            Some(&ids),
            restore_claude,
            eff.as_deref(),
            false,
        )
    })
    .await?;
    if rep.claude_hidden > 0 || rep.claude_restored > 0 {
        agent_stealth::invalidate_stealth_cache();
        let _ = app.emit("agent-stealth-changed", ());
    }
    if rep.t3_archived > 0
        || rep.t3_unarchived > 0
        || rep.t3_pinned > 0
        || rep.t3_unpinned > 0
        || rep.t3_threads_archived > 0
        || rep.t3_threads_unarchived > 0
    {
        let _ = app.emit("t3-state-changed", ());
    }
    Ok(rep)
}

#[tauri::command]
pub async fn sync_projects_batch_to_sessions(
    app: AppHandle,
    db: State<'_, Database>,
    project_ids: Vec<String>,
    home_override: Option<String>,
    restore_claude_on_active: Option<bool>,
) -> Result<crate::models::SessionLinkageSyncReport, String> {
    let db = db.inner().clone();
    let app_clone = app.clone();
    let restore_claude = restore_claude_on_active.unwrap_or(false);
    let rep = run_blocking(move || {
        let eff = resolve_effective_t3_home(&db, home_override);
        let projects = db.list_projects()?;
        crate::t3code::sync_projects_to_sessions(
            &db,
            Some(&app_clone),
            &projects,
            Some(&project_ids),
            restore_claude,
            eff.as_deref(),
            false,
        )
    })
    .await?;
    if rep.claude_hidden > 0 || rep.claude_restored > 0 {
        agent_stealth::invalidate_stealth_cache();
        let _ = app.emit("agent-stealth-changed", ());
    }
    if rep.t3_archived > 0
        || rep.t3_unarchived > 0
        || rep.t3_pinned > 0
        || rep.t3_unpinned > 0
        || rep.t3_threads_archived > 0
        || rep.t3_threads_unarchived > 0
    {
        let _ = app.emit("t3-state-changed", ());
    }
    Ok(rep)
}

#[tauri::command]
pub async fn sync_all_projects_to_sessions(
    app: AppHandle,
    db: State<'_, Database>,
    home_override: Option<String>,
) -> Result<crate::models::SessionLinkageSyncReport, String> {
    let db = db.inner().clone();
    let app_clone = app.clone();
    let rep = run_blocking(move || {
        let eff = resolve_effective_t3_home(&db, home_override);
        let projects = db.list_projects()?;
        crate::t3code::sync_projects_to_sessions(
            &db,
            Some(&app_clone),
            &projects,
            None,
            false,
            eff.as_deref(),
            false,
        )
    })
    .await?;
    if rep.claude_hidden > 0 || rep.claude_restored > 0 {
        agent_stealth::invalidate_stealth_cache();
        let _ = app.emit("agent-stealth-changed", ());
    }
    if rep.t3_archived > 0
        || rep.t3_unarchived > 0
        || rep.t3_pinned > 0
        || rep.t3_unpinned > 0
        || rep.t3_threads_archived > 0
        || rep.t3_threads_unarchived > 0
    {
        let _ = app.emit("t3-state-changed", ());
    }
    if rep.ai_pm_updated > 0 {
        let _ = app.emit("db-external-changed", ());
    }
    Ok(rep)
}

#[tauri::command]
pub async fn pull_t3_state_to_projects(
    app: AppHandle,
    db: State<'_, Database>,
    home_override: Option<String>,
) -> Result<crate::models::SessionLinkageSyncReport, String> {
    let db = db.inner().clone();
    let rep = run_blocking(move || {
        let eff = resolve_effective_t3_home(&db, home_override);
        let projects = db.list_projects()?;
        crate::t3code::pull_t3_state_to_ai_pm(&db, &projects, eff.as_deref(), false)
    })
    .await?;
    if rep.ai_pm_updated > 0 {
        let _ = app.emit("db-external-changed", ());
    }
    Ok(rep)
}

// ============================================================================
// Codex CLI & Config Integration Commands
// ============================================================================

#[tauri::command]
pub async fn get_codex_cli_status() -> Result<crate::codex::CodexCliStatus, String> {
    run_blocking(move || Ok(crate::codex::get_codex_cli_status())).await
}

#[tauri::command]
pub fn open_codex_init_terminal(db: State<'_, Database>, path: String) -> Result<(), String> {
    let settings = db.get_settings().unwrap_or_default();
    crate::codex::open_codex_init_terminal(&path, &settings)
}

#[tauri::command]
pub fn open_codex_continue_terminal(db: State<'_, Database>, path: String) -> Result<(), String> {
    let settings = db.get_settings().unwrap_or_default();
    crate::codex::open_codex_continue_terminal(&path, &settings)
}

#[tauri::command]
pub fn open_codex_resume_terminal(
    db: State<'_, Database>,
    path: String,
    session_id: String,
) -> Result<(), String> {
    let settings = db.get_settings().unwrap_or_default();
    crate::codex::open_codex_resume_terminal(&path, &session_id, &settings)
}

#[tauri::command]
pub fn open_codex_with_prompt_terminal(
    db: State<'_, Database>,
    path: String,
    prompt: String,
) -> Result<(), String> {
    let settings = db.get_settings().unwrap_or_default();
    crate::codex::open_codex_with_prompt_terminal(&path, &prompt, &settings)
}

#[tauri::command]
pub async fn launch_codex_background_task(
    db: State<'_, Database>,
    path: String,
    prompt: String,
) -> Result<String, String> {
    let settings = db.get_settings().unwrap_or_default();
    run_blocking(move || crate::codex::spawn_codex_background_task(&path, &prompt, &settings)).await
}

#[tauri::command]
pub fn open_codex_app(path: Option<String>) -> Result<String, String> {
    crate::codex::open_codex_app(path.as_deref())
}

#[tauri::command]
pub async fn list_codex_sessions_cmd(
    include_archived: Option<bool>,
) -> Result<Vec<crate::codex::CodexSessionEntry>, String> {
    let inc = include_archived.unwrap_or(false);
    run_blocking(move || {
        let mut rows = crate::codex::list_codex_sessions(inc)?;
        let recent = chrono::Utc::now().timestamp() - 86400;
        for row in &mut rows {
            if !row.archived && row.updated_ts.is_some_and(|ts|ts>recent) {
                row.is_running=crate::codex::rollout_running(row.rollout_path.as_deref());
            }
        }
        Ok(rows)
    }).await
}

#[tauri::command]
pub async fn archive_codex_session_cmd(
    db: State<'_,Database>,
    session_id: String,
    archive: bool,
) -> Result<String, String> {
    let db=db.inner().clone();
    run_blocking(move || {
        let req=crate::archive::ArchiveRequest{archive,sessions:vec![crate::archive::SessionKey{engine:"codex".into(),id:session_id}],..Default::default()};
        let rep=crate::archive::apply(&db,None,req)?;
        if let Some(e)=rep.errors.first(){return Err(e.clone())}
        if rep.skipped_running>0{return Err("已跳过运行中的 Codex 会话".into())}
        Ok(format!("已{} {} 条 Codex 会话",if archive{"收纳"}else{"恢复"},rep.sessions.len()))
    }).await
}

#[tauri::command]
pub async fn extract_codex_session_summary(
    session_id: String,
    rollout_path: Option<String>,
) -> Result<SessionSummaryExtract, String> {
    run_blocking(move || {
        crate::codex::extract_codex_session_summary(&session_id, rollout_path.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn get_project_codex_profile(
    project_path: String,
) -> Result<crate::codex::ProjectCodexProfile, String> {
    run_blocking(move || crate::codex::get_project_codex_profile(&project_path)).await
}

#[tauri::command]
pub async fn trust_codex_directories(
    paths: Vec<String>,
) -> Result<crate::codex::CodexTrustReport, String> {
    run_blocking(move || crate::codex::trust_codex_directories(&paths)).await
}

#[tauri::command]
pub async fn get_codex_trust_overview(
    db: State<'_, Database>,
) -> Result<crate::codex::CodexTrustOverview, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let mut paths: Vec<String> = db
            .list_projects()?
            .into_iter()
            .filter(|p| !p.is_hidden)
            .map(|p| p.path)
            .collect();
        if let Ok(roots) = db.list_scan_roots() {
            for r in roots {
                if r.enabled {
                    paths.push(r.path);
                }
            }
        }
        Ok(crate::codex::get_codex_trust_overview(&paths))
    })
    .await
}

#[tauri::command]
pub async fn trust_all_managed_codex_directories(
    db: State<'_, Database>,
) -> Result<crate::codex::CodexTrustReport, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let mut paths: Vec<String> = db
            .list_projects()?
            .into_iter()
            .filter(|p| !p.is_hidden)
            .map(|p| p.path)
            .collect();
        if let Ok(roots) = db.list_scan_roots() {
            for r in roots {
                if r.enabled {
                    paths.push(r.path);
                }
            }
        }
        crate::codex::trust_codex_directories(&paths)
    })
    .await
}

#[tauri::command]
pub async fn update_codex_behavior(
    model: Option<String>,
    sandbox_mode: Option<String>,
    approval_policy: Option<String>,
) -> Result<String, String> {
    run_blocking(move || {
        crate::codex::update_codex_behavior(
            model.as_deref(),
            sandbox_mode.as_deref(),
            approval_policy.as_deref(),
        )
    })
    .await
}

#[tauri::command]
pub fn mcp_monitor_status() -> Option<crate::mcp_health::Notice> {
    crate::mcp_health::latest()
}

#[tauri::command]
pub async fn probe_codex_mcps(db: State<'_, Database>) -> Result<crate::mcp_health::probe::Results, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let home = resolve_effective_t3_home(&db, None);
        crate::mcp_health::probe::desktop(home.as_deref())
    }).await
}

#[tauri::command]
pub async fn codex_mcp_health(
    db: State<'_, Database>,
    action: Option<crate::mcp_health::Action>,
) -> Result<crate::mcp_health::Report, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let home = resolve_effective_t3_home(&db, None);
        crate::mcp_health::check(home.as_deref(), action)
    }).await
}

#[tauri::command]
pub async fn toggle_codex_mcp_server(
    name: String,
    enabled: bool,
    project_path: Option<String>,
) -> Result<String, String> {
    run_blocking(move || {
        crate::codex::change_codex_mcp(project_path.as_deref(), &name, Some(enabled))
    })
    .await
}

#[tauri::command]
pub async fn remove_codex_mcp_server(
    name: String,
    project_path: Option<String>,
) -> Result<String, String> {
    run_blocking(move || crate::codex::change_codex_mcp(project_path.as_deref(), &name, None)).await
}

#[tauri::command]
pub async fn sync_selected_claude_mcps_to_codex(
    project_path: String,
    selections: Vec<crate::models::AgyMcpSyncSelection>,
    target_scope: Option<String>,
    overwrite_existing: Option<bool>,
) -> Result<crate::codex::CodexSyncReport, String> {
    run_blocking(move || {
        crate::codex::sync_selected_claude_mcps_to_codex(
            &project_path,
            &selections,
            target_scope.as_deref().unwrap_or("project"),
            overwrite_existing.unwrap_or(false),
        )
    })
    .await
}

// ============================================================================
// Companion CLI Toolbox Commands
// ============================================================================

#[tauri::command]
pub async fn get_cli_toolbox_overview(
    db: State<'_, Database>,
    probe_versions: Option<bool>,
) -> Result<crate::models::CliToolboxOverview, String> {
    let db = db.inner().clone();
    let probe = probe_versions.unwrap_or(false);
    run_blocking(move || crate::cli_toolbox::get_cli_toolbox_overview(&db, probe)).await
}

#[tauri::command]
pub async fn set_project_companion_cli(
    db: State<'_, Database>,
    project_id: String,
    companion_cli: Option<crate::models::CompanionCliConfig>,
) -> Result<ProjectView, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let rec = db.set_project_companion_cli(&project_id, companion_cli)?;
        scanner::build_project_view_fast(&db, &rec.id)
    })
    .await
}

#[tauri::command]
pub async fn probe_cli_help(command: String) -> Result<String, String> {
    run_blocking(move || crate::cli_toolbox::probe_cli_help(&command)).await
}

#[tauri::command]
pub async fn read_cli_skill_doc(
    db: State<'_, Database>,
    skill_path: String,
) -> Result<String, String> {
    let db = db.inner().clone();
    run_blocking(move || crate::cli_toolbox::read_cli_skill_doc(&db, &skill_path)).await
}

#[tauri::command]
pub async fn batch_reinstall_companion_clis(
    app: AppHandle,
    db: State<'_, Database>,
    project_ids: Vec<String>,
) -> Result<String, String> {
    let db = db.inner().clone();
    let targets = run_blocking(move || {
        let mut out = Vec::new();
        for pid in project_ids {
            if let Some(proj) = db.get_project(&pid)? {
                if let Some(cfg) = proj.companion_cli {
                    let install_cmd = cfg.install_command.unwrap_or_default().trim().to_string();
                    if !install_cmd.is_empty() {
                        let name = proj
                            .display_name
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or(&proj.folder_name)
                            .to_string();
                        out.push((proj.id, name, proj.path, cfg.command, install_cmd));
                    }
                }
            }
        }
        Ok::<_, String>(out)
    })
    .await?;
    actions::spawn_batch_cli_reinstall_job(app, targets)
}

#[tauri::command]
pub async fn sync_cli_skill_to_engines(
    skill_name: String,
    target_engines: Vec<String>,
) -> Result<crate::models::SkillSyncReport, String> {
    run_blocking(move || crate::cli_toolbox::sync_cli_skill_to_engines(&skill_name, &target_engines))
        .await
}

#[tauri::command]
pub async fn get_global_ai_assets_inventory(
    db: State<'_, Database>,
) -> Result<crate::ai_updates::GlobalAiAssetsInventory, String> {
    let db = db.inner().clone();
    run_blocking(move || crate::ai_updates::get_global_ai_assets_inventory(&db)).await
}

#[tauri::command]
pub async fn get_cached_ai_update_radar(
    db: State<'_, Database>,
) -> Result<Option<crate::ai_updates::AiUpdateRadarReport>, String> {
    let db = db.inner().clone();
    run_blocking(move || Ok(crate::ai_updates::get_cached_ai_update_radar(&db))).await
}

#[tauri::command]
pub async fn check_ai_asset_updates(
    db: State<'_, Database>,
    force_refresh: bool,
) -> Result<crate::ai_updates::AiUpdateRadarReport, String> {
    let db = db.inner().clone();
    run_blocking(move || crate::ai_updates::check_ai_asset_updates(&db, force_refresh)).await
}

#[tauri::command]
pub async fn update_claude_plugin_marketplace(
    db: State<'_, Database>,
    marketplace: Option<String>,
) -> Result<crate::ai_updates::PluginUpdateExecResult, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        crate::ai_updates::update_claude_plugin_marketplace(&db, marketplace.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn update_claude_plugin(
    db: State<'_, Database>,
    plugin_id: String,
) -> Result<crate::ai_updates::PluginUpdateExecResult, String> {
    let db = db.inner().clone();
    run_blocking(move || crate::ai_updates::update_claude_plugin(&db, &plugin_id)).await
}

#[tauri::command]
pub async fn get_asset_governance_snapshot(
    db: State<'_, Database>,
) -> Result<crate::asset_governance::AssetGovernanceSnapshot, String> {
    let db = db.inner().clone();
    run_blocking(move || crate::asset_governance::get_asset_governance_snapshot(&db)).await
}

#[tauri::command]
pub async fn refresh_asset_usage_stats(
    db: State<'_, Database>,
) -> Result<crate::asset_governance::AssetGovernanceSnapshot, String> {
    let db = db.inner().clone();
    run_blocking(move || crate::asset_governance::refresh_asset_usage_stats(&db)).await
}

#[tauri::command]
pub async fn set_asset_governance_meta(
    db: State<'_, Database>,
    asset_kind: String,
    asset_id: String,
    category: Option<String>,
    custom_tags: Option<Vec<String>>,
) -> Result<(), String> {
    let db = db.inner().clone();
    run_blocking(move || {
        crate::asset_governance::set_asset_governance_meta(
            &db,
            &asset_kind,
            &asset_id,
            category,
            custom_tags,
        )
    })
    .await
}

#[tauri::command]
pub async fn set_global_skill_engines(
    skill_dirs: Vec<String>,
    patch: crate::asset_governance::AssetEnginePatch,
) -> Result<crate::asset_governance::AssetActionReport, String> {
    run_blocking(move || crate::asset_governance::set_global_skill_engines(&skill_dirs, &patch))
        .await
}

#[tauri::command]
pub async fn set_global_mcp_engines(
    mcp_names: Vec<String>,
    patch: crate::asset_governance::AssetEnginePatch,
) -> Result<crate::asset_governance::AssetActionReport, String> {
    run_blocking(move || crate::asset_governance::set_global_mcp_engines(&mcp_names, &patch)).await
}

#[tauri::command]
pub async fn trash_global_skills(
    db: State<'_, Database>,
    skill_dirs: Vec<String>,
) -> Result<crate::asset_governance::AssetActionReport, String> {
    let db = db.inner().clone();
    run_blocking(move || crate::asset_governance::trash_global_skills(&db, &skill_dirs)).await
}

#[tauri::command]
pub async fn trash_global_mcps(
    db: State<'_, Database>,
    mcp_names: Vec<String>,
) -> Result<crate::asset_governance::AssetActionReport, String> {
    let db = db.inner().clone();
    run_blocking(move || crate::asset_governance::trash_global_mcps(&db, &mcp_names)).await
}

#[tauri::command]
pub async fn restore_trashed_asset(
    db: State<'_, Database>,
    trash_id: String,
) -> Result<crate::asset_governance::AssetActionReport, String> {
    let db = db.inner().clone();
    run_blocking(move || crate::asset_governance::restore_trashed_asset(&db, &trash_id)).await
}

#[tauri::command]
pub async fn purge_trashed_assets(
    db: State<'_, Database>,
    trash_ids: Vec<String>,
) -> Result<crate::asset_governance::AssetActionReport, String> {
    let db = db.inner().clone();
    run_blocking(move || crate::asset_governance::purge_trashed_assets(&db, &trash_ids)).await
}

#[tauri::command]
pub async fn get_rankings_snapshot(
    db: State<'_, Database>,
    request: Option<crate::rankings::RankingsRequest>,
) -> Result<crate::rankings::RankingsSnapshot, String> {
    let db = db.inner().clone();
    let req = request.unwrap_or_default();
    run_blocking(move || crate::rankings::compute_rankings_snapshot(&db, &req)).await
}

#[tauri::command]
pub async fn set_project_value_tier(
    db: State<'_, Database>,
    project_id: String,
    value_tier: Option<String>,
) -> Result<ProjectView, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let rec = db.set_project_value_tier(&project_id, value_tier)?;
        scanner::build_single_project_view(&db, &rec.id)
    })
    .await
}

#[tauri::command]
pub async fn get_telemetry_status(
    db: State<'_, Database>,
) -> Result<crate::telemetry::TelemetryStatus, String> {
    let db = db.inner().clone();
    run_blocking(move || crate::telemetry::get_telemetry_status(&db)).await
}

#[tauri::command]
pub async fn rebuild_telemetry(
    db: State<'_, Database>,
    t3_home_override: Option<String>,
) -> Result<crate::telemetry::TelemetryStatus, String> {
    let db = db.inner().clone();
    run_blocking(move || crate::telemetry::rebuild_telemetry(&db, t3_home_override.as_deref()))
        .await
}

#[tauri::command]
pub async fn ensure_telemetry_fresh(
    db: State<'_, Database>,
    t3_home_override: Option<String>,
    force_full: Option<bool>,
) -> Result<u64, String> {
    let db = db.inner().clone();
    let force = force_full.unwrap_or(false);
    run_blocking(move || {
        let res = crate::telemetry::ensure_analytics_fresh(
            &db,
            t3_home_override.as_deref(),
            force,
        )?;
        Ok(res.epoch)
    })
    .await
}

#[tauri::command]
pub async fn list_retro_archives(
    db: State<'_, Database>,
    limit: Option<usize>,
) -> Result<Vec<crate::models::RetroArchiveRecord>, String> {
    let db = db.inner().clone();
    let cap = limit.unwrap_or(50);
    run_blocking(move || db.list_retro_archives(cap)).await
}

#[tauri::command]
pub async fn save_retro_archive(
    db: State<'_, Database>,
    input: crate::models::SaveRetroArchiveInput,
) -> Result<crate::models::RetroArchiveRecord, String> {
    let db = db.inner().clone();
    run_blocking(move || db.save_retro_archive(input)).await
}

#[tauri::command]
pub async fn toggle_retro_flag(
    db: State<'_, Database>,
    archive_id: String,
    flag_id: String,
    done: bool,
) -> Result<crate::models::RetroArchiveRecord, String> {
    let db = db.inner().clone();
    run_blocking(move || db.toggle_retro_flag(&archive_id, &flag_id, done)).await
}

#[tauri::command]
pub async fn delete_retro_archive(
    db: State<'_, Database>,
    id: String,
) -> Result<(), String> {
    let db = db.inner().clone();
    run_blocking(move || db.delete_retro_archive(&id)).await
}

#[tauri::command]
pub async fn get_showcase_snapshot(
    db: State<'_, Database>,
    request: Option<crate::showcase::ShowcaseRequest>,
) -> Result<crate::showcase::ShowcaseSnapshot, String> {
    let db = db.inner().clone();
    let req = request.unwrap_or_default();
    run_blocking(move || crate::showcase::compute_showcase_snapshot(&db, &req)).await
}

#[tauri::command]
pub async fn upsert_showcase_override(
    db: State<'_, Database>,
    input: crate::models::UpsertShowcaseOverrideInput,
) -> Result<crate::models::ShowcaseOverrideRecord, String> {
    let db = db.inner().clone();
    run_blocking(move || db.upsert_showcase_override(input)).await
}

#[tauri::command]
pub async fn set_showcase_cover(
    db: State<'_, Database>,
    item_key: String,
    item_kind: String,
    data_url: Option<String>,
) -> Result<crate::models::ShowcaseOverrideRecord, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        crate::showcase::save_showcase_cover(&db, &item_key, &item_kind, data_url.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn add_showcase_milestone(
    db: State<'_, Database>,
    input: crate::models::AddShowcaseMilestoneInput,
) -> Result<crate::models::ShowcaseMilestoneRecord, String> {
    let db = db.inner().clone();
    run_blocking(move || db.add_showcase_milestone(input)).await
}

#[tauri::command]
pub async fn delete_showcase_milestone(
    db: State<'_, Database>,
    id: String,
) -> Result<(), String> {
    let db = db.inner().clone();
    run_blocking(move || db.delete_showcase_milestone(&id)).await
}

#[tauri::command]
pub async fn list_bookmarks(
    db: State<'_, Database>,
    entity_kind: Option<String>,
) -> Result<Vec<crate::models::BookmarkRecord>, String> {
    let db = db.inner().clone();
    run_blocking(move || db.list_bookmarks(entity_kind.as_deref())).await
}

#[tauri::command]
pub async fn upsert_bookmark(
    app: AppHandle,
    db: State<'_, Database>,
    input: crate::models::UpsertBookmarkInput,
) -> Result<crate::models::BookmarkRecord, String> {
    let db = db.inner().clone();
    let rec = run_blocking(move || db.upsert_bookmark(input)).await?;
    let _ = app.emit("bookmarks-changed", ());
    Ok(rec)
}

#[tauri::command]
pub async fn remove_bookmark(
    app: AppHandle,
    db: State<'_, Database>,
    entity_kind: String,
    entity_key: String,
) -> Result<bool, String> {
    let db = db.inner().clone();
    let removed = run_blocking(move || db.remove_bookmark(&entity_kind, &entity_key)).await?;
    if removed {
        let _ = app.emit("bookmarks-changed", ());
    }
    Ok(removed)
}

#[tauri::command]
pub async fn apply_archive_action(app: AppHandle, db: State<'_, Database>, request: crate::archive::ArchiveRequest) -> Result<crate::archive::ArchiveActionReport,String> {
    let db=db.inner().clone();
    let is_dry_run = request.dry_run;
    let report=run_blocking(move || {
        let home=resolve_effective_t3_home(&db,None);
        crate::archive::apply(&db,home.as_deref(),request)
    }).await?;
    if !is_dry_run && (!report.project_ids.is_empty() || !report.sessions.is_empty()) {
        let _=app.emit("agent-stealth-changed", ());
        if !report.t3_offline_pending && (!report.project_ids.is_empty() || report.sessions.iter().any(|s|s.engine=="t3")) {
            let _=app.emit("t3-state-changed", ());
        }
        let _=app.emit("archive-changed", ());
    }
    Ok(report)
}

#[tauri::command]
pub async fn retry_pending_archives(app:AppHandle, db: State<'_,Database>)->Result<bool,String>{
    let db=db.inner().clone();
    let changed=run_blocking(move||{
        let home=resolve_effective_t3_home(&db,None);
        crate::archive::retry(&db,home.as_deref())
    }).await?;
    if changed {let _=app.emit("t3-state-changed", ());}
    Ok(changed)
}

// ============================================================================
// Orca Multi-Agent Workbench Integration (Phase 1 — ADR-0006 Official CLI Only)
// ============================================================================

fn resolve_effective_orca_cli_path(db: &Database, explicit: Option<&str>) -> Option<String> {
    if let Some(p) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(p.to_string());
    }
    db.get_settings()
        .ok()
        .map(|s| s.orca_cli_path.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[tauri::command]
pub async fn get_orca_status(
    db: State<'_, Database>,
    cli_path_override: Option<String>,
) -> Result<crate::orca::OrcaCliStatus, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let override_path = resolve_effective_orca_cli_path(&db, cli_path_override.as_deref());
        let status = crate::orca::get_orca_status(override_path.as_deref());
        if status.online {
            crate::orca::flush_stage_changes(&db, None);
        }
        Ok(status)
    })
    .await
}

#[tauri::command]
pub async fn get_orca_overview(
    db: State<'_, Database>,
    force_refresh: Option<bool>,
) -> Result<crate::orca::OrcaOverview, String> {
    let db = db.inner().clone();
    let force = force_refresh.unwrap_or(false);
    run_blocking(move || {
        let override_path = resolve_effective_orca_cli_path(&db, None);
        let projects = db.list_projects().unwrap_or_default();
        Ok(crate::orca::get_orca_overview(
            &db,
            override_path.as_deref(),
            &projects,
            force,
        ))
    })
    .await
}

#[tauri::command]
pub async fn get_orca_floating_ball_snapshot(
    db: State<'_, Database>,
) -> Result<crate::orca::OrcaFloatingBallSnapshot, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let override_path = resolve_effective_orca_cli_path(&db, None);
        let projects = db.list_projects().unwrap_or_default();
        Ok(crate::orca::get_orca_floating_ball_snapshot(
            &db,
            override_path.as_deref(),
            &projects,
            db.get_settings()?.floating_ball_group_children,
        ))
    })
    .await
}

#[tauri::command]
pub async fn list_orca_installed_agents(
    db: State<'_, Database>,
) -> Result<Vec<crate::orca::OrcaInstalledAgent>, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let override_path = resolve_effective_orca_cli_path(&db, None);
        crate::orca::list_orca_installed_agents(override_path.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn read_orca_agent_messages(
    db: State<'_, Database>,
    session_id: String,
    limit: Option<usize>,
) -> Result<crate::orca::OrcaAgentTranscript, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let override_path = resolve_effective_orca_cli_path(&db, None);
        crate::orca::read_orca_agent_messages(
            Some(&db),
            override_path.as_deref(),
            &session_id,
            limit,
        )
    })
    .await
}

#[tauri::command]
pub async fn send_orca_agent_message(
    app: AppHandle,
    db: State<'_, Database>,
    session_id: String,
    text: String,
    now: Option<bool>,
) -> Result<crate::orca::OrcaSendResult, String> {
    let db = db.inner().clone();
    let res = run_blocking(move || {
        let override_path = resolve_effective_orca_cli_path(&db, None);
        crate::orca::send_orca_agent_message(
            override_path.as_deref(),
            &session_id,
            &text,
            now.unwrap_or(false),
        )
    })
    .await?;
    let _ = app.emit("orca-state-changed", ());
    Ok(res)
}

#[tauri::command]
pub async fn launch_orca_agent(
    app: AppHandle,
    db: State<'_, Database>,
    request: crate::orca::OrcaLaunchRequest,
) -> Result<crate::orca::OrcaLaunchResult, String> {
    let db = db.inner().clone();
    let res = run_blocking(move || {
        let settings = db.get_settings().unwrap_or_default();
        let override_path = if settings.orca_cli_path.trim().is_empty() {
            None
        } else {
            Some(settings.orca_cli_path.clone())
        };
        crate::orca::launch_orca_agent(override_path.as_deref(), &settings, &request)
    })
    .await?;
    let _ = app.emit("orca-state-changed", ());
    Ok(res)
}

#[tauri::command]
pub async fn focus_orca_session(
    db: State<'_, Database>,
    request: crate::orca::OrcaFocusRequest,
) -> Result<crate::orca::OrcaFocusResult, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let override_path = resolve_effective_orca_cli_path(&db, None);
        crate::orca::focus_orca_session(override_path.as_deref(), &request)
    })
    .await
}

#[tauri::command]
pub async fn search_orca_sessions(
    db: State<'_, Database>,
    query: String,
    path: Option<String>,
    limit: Option<usize>,
) -> Result<crate::orca::OrcaSearchResult, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let override_path = resolve_effective_orca_cli_path(&db, None);
        Ok(crate::orca::search_orca_sessions(
            override_path.as_deref(),
            &query,
            path.as_deref(),
            limit,
        ))
    })
    .await
}

#[tauri::command]
pub async fn extract_orca_session_summary(
    db: State<'_, Database>,
    session_id: String,
) -> Result<SessionSummaryExtract, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let override_path = resolve_effective_orca_cli_path(&db, None);
        crate::orca::extract_orca_session_summary(&db, override_path.as_deref(), &session_id)
    })
    .await
}

#[tauri::command]
pub async fn reconcile_orca_stage_sync(
    app: AppHandle,
    db: State<'_, Database>,
) -> Result<usize, String> {
    let db = db.inner().clone();
    let (pushed, updated) =
        run_blocking(move || crate::orca::reconcile_orca_stage_sync(&db)).await?;
    if pushed {
        let _ = app.emit("orca-state-changed", ());
    }
    if updated > 0 {
        let _ = app.emit("db-external-changed", ());
    }
    Ok(updated)
}

#[tauri::command]
pub async fn sync_projects_to_orca(
    app: AppHandle,
    db: State<'_, Database>,
    request: crate::orca::OrcaSyncProjectsRequest,
) -> Result<crate::orca::OrcaSyncProjectsReport, String> {
    let db = db.inner().clone();
    let report = run_blocking(move || {
        let override_path = resolve_effective_orca_cli_path(&db, None);
        crate::orca::sync_projects_to_orca(override_path.as_deref(), &db, &request)
    })
    .await?;
    if !report.dry_run && report.ai_pm_updated > 0 {
        let _ = app.emit("db-external-changed", ());
    }
    if !report.dry_run
        && (!report.added.is_empty() || !report.hidden.is_empty() || !report.unhidden.is_empty())
    {
        let _ = app.emit("orca-state-changed", ());
    }
    Ok(report)
}

#[tauri::command]
pub async fn mark_orca_worktree_read(
    app: AppHandle,
    db: State<'_, Database>,
    worktree_selector: String,
) -> Result<bool, String> {
    let db = db.inner().clone();
    let ok = run_blocking(move || {
        let override_path = resolve_effective_orca_cli_path(&db, None);
        crate::orca::mark_orca_worktree_read(override_path.as_deref(), &worktree_selector)
    })
    .await?;
    if ok {
        let _ = app.emit("orca-state-changed", ());
    }
    Ok(ok)
}

#[tauri::command]
pub async fn get_orca_cleanup_rules(
    db: State<'_, Database>,
) -> Result<crate::orca::OrcaCleanupRules, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let override_path = resolve_effective_orca_cli_path(&db, None);
        crate::orca::get_orca_cleanup_rules(override_path.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn set_orca_cleanup_rule(
    db: State<'_, Database>,
    rule: String,
    enabled: bool,
) -> Result<crate::orca::OrcaCleanupRules, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let override_path = resolve_effective_orca_cli_path(&db, None);
        crate::orca::set_orca_cleanup_rule(override_path.as_deref(), &rule, enabled)
    })
    .await
}

#[tauri::command]
pub async fn preview_orca_workspace_cleanup(
    db: State<'_, Database>,
) -> Result<crate::orca::OrcaCleanupPreview, String> {
    let db = db.inner().clone();
    run_blocking(move || {
        let override_path = resolve_effective_orca_cli_path(&db, None);
        Ok(crate::orca::preview_orca_workspace_cleanup(
            override_path.as_deref(),
        ))
    })
    .await
}

#[tauri::command]
pub async fn run_orca_workspace_cleanup(
    app: AppHandle,
    db: State<'_, Database>,
) -> Result<crate::orca::OrcaCleanupRunResult, String> {
    let db = db.inner().clone();
    let res = run_blocking(move || {
        let override_path = resolve_effective_orca_cli_path(&db, None);
        crate::orca::run_orca_workspace_cleanup(override_path.as_deref())
    })
    .await?;
    if !res.removed.is_empty() {
        let _ = app.emit("orca-state-changed", ());
    }
    Ok(res)
}

#[tauri::command]
pub async fn get_orca_rate_limits(
    db: State<'_, Database>,
    force_refresh: Option<bool>,
) -> Result<crate::orca::OrcaRateLimitsSnapshot, String> {
    let db = db.inner().clone();
    let force = force_refresh.unwrap_or(false);
    run_blocking(move || {
        let override_path = resolve_effective_orca_cli_path(&db, None);
        Ok(crate::orca::get_orca_rate_limits(
            override_path.as_deref(),
            force,
        ))
    })
    .await
}

#[tauri::command]
pub async fn get_engine_radar(app: AppHandle) -> Result<serde_json::Value, String> {
    run_blocking(move || crate::radar_store::refresh(&app)).await
}

#[tauri::command]
pub async fn get_agent_tree_snapshot(
    db: State<'_, Database>,
    window_hours: Option<u32>,
    force_refresh: Option<bool>,
) -> Result<crate::agent_tree::AgentTreeSnapshot, String> {
    let db = db.inner().clone();
    let force = force_refresh.unwrap_or(false);
    let generation = crate::agent_tree::next_tree_generation();
    run_blocking(move || {
        let t3_home = resolve_effective_t3_home(&db, None);
        let orca_cli = resolve_effective_orca_cli_path(&db, None);
        crate::agent_tree::get_agent_tree_snapshot(
            &db,
            window_hours,
            force,
            generation,
            t3_home.as_deref(),
            orca_cli.as_deref(),
        )
    })
    .await
}
