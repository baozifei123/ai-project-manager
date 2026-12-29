use crate::common::{
    parse_priority, parse_stage, print_output, project_label, require_project, resolve_t3_home,
    ParsedArgs,
};
use crate::help::module_help;
use ai_project_manager_lib::agent_stealth;
use ai_project_manager_lib::db::Database;
use ai_project_manager_lib::discovery;
use ai_project_manager_lib::models::{
    path_key, ChangeStatus, LifecycleStage, UpdateProjectInput, UpsertBookmarkInput,
};
use ai_project_manager_lib::t3code;
use serde_json::json;
use std::collections::HashSet;
use std::path::Path;
pub fn handle_project(db: &Database, sub: &str, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    match sub {
        "residues" => {
            let report = ai_project_manager_lib::project_dirs::inspect(db)?;
            let mut lines = vec![format!("只读检测 · {} 个候选目录 · {} 个关联工作树", report.residues.len(), report.worktrees.len())];
            for r in &report.residues {
                let detail = r.main_path.as_ref().map(|m| format!("工作树归属 {m}"))
                    .unwrap_or_else(|| r.entries.join(", "));
                let reason = r.protected_reason.as_ref().or(r.recycle_blocked.as_ref());
                lines.push(format!("{} · {} · {}", r.path, detail, reason.map(String::as_str).unwrap_or("可在设置中清理")));
            }
            for root in &report.unavailable_roots {
                lines.push(format!("根目录读取不完整 · {root}"));
            }
            print_output(as_json, &json!(report), &lines.join("\n"));
            Ok(())
        }
        "list" | "ls" => {
            let projects = db.list_projects()?;
            let counts = db.project_counts()?;
            let starred_ids = db.list_starred_project_ids().unwrap_or_default();
            let stage_filters: HashSet<String> = args
                .csv("stage")
                .into_iter()
                .map(|s| s.to_lowercase())
                .collect();
            let group_filter = args.get("group").map(|s| s.to_lowercase());
            let priority_filter = args.get("priority").map(|s| s.to_lowercase());
            let query_filter = args.get("query").map(|s| s.to_lowercase());
            let include_hidden = args.has("hidden") || args.has("all");
            let starred_only = args.has("starred");

            let mut items = Vec::new();
            let mut lines = Vec::new();
            for p in projects {
                let is_starred = starred_ids.contains(&p.id);
                if starred_only {
                    if !is_starred {
                        continue;
                    }
                    if !include_hidden && p.is_hidden {
                        continue;
                    }
                } else if !include_hidden && !stage_filters.contains("archived") && p.is_archived() {
                    continue;
                }
                if !stage_filters.is_empty() && !stage_filters.contains(p.stage.as_str()) {
                    continue;
                }
                if let Some(ref g) = group_filter {
                    if p.group_name.as_deref().unwrap_or("").to_lowercase() != *g {
                        continue;
                    }
                }
                if let Some(ref pr) = priority_filter {
                    if p.priority.as_str() != pr.as_str() {
                        continue;
                    }
                }
                if let Some(ref q) = query_filter {
                    let hit = project_label(&p).to_lowercase().contains(q)
                        || p.folder_name.to_lowercase().contains(q)
                        || p.path.to_lowercase().contains(q)
                        || p.current_focus.to_lowercase().contains(q);
                    if !hit {
                        continue;
                    }
                }
                let c = counts.get(&p.id).cloned().unwrap_or_default();
                let label = project_label(&p);
                lines.push(format!(
                    "[{}] {}{}{}{} | 待改 {} (进行中 {}) | {}",
                    p.stage.as_str(),
                    if p.is_pinned { "[置顶] " } else { "" },
                    if is_starred { "★ " } else { "" },
                    label,
                    if p.is_archived() { " [已收纳]" } else { "" },
                    c.open_changes + c.in_progress_changes,
                    c.in_progress_changes,
                    p.path
                ));
                items.push(json!({
                    "id": p.id,
                    "name": label,
                    "folderName": p.folder_name,
                    "path": p.path,
                    "stage": p.stage.as_str(),
                    "priority": p.priority.as_str(),
                    "groupName": p.group_name,
                    "isPinned": p.is_pinned,
                    "isStarred": is_starred,
                    "isHidden": p.is_hidden,
                    "currentFocus": p.current_focus,
                    "openChanges": c.open_changes,
                    "inProgressChanges": c.in_progress_changes,
                    "highPriorityChanges": c.high_priority_changes,
                    "updatedAt": p.updated_at,
                }));
            }
            let total = items.len();
            let val = json!({ "ok": true, "total": total, "projects": items });
            let human = if lines.is_empty() {
                "暂无匹配项目".to_string()
            } else {
                format!("共 {total} 个项目：\n{}", lines.join("\n"))
            };
            print_output(as_json, &val, &human);
            Ok(())
        }

        "show" | "status" => {
            let projects = db.list_projects()?;
            let target = args.get("project").or_else(|| args.positionals.first().map(|s| s.as_str()));
            let p = require_project(&projects, target)?;
            let changes = db.list_change_items(&p.id)?;
            let progress = db.list_progress_entries(&p.id)?;
            let active_changes: Vec<_> = changes
                .into_iter()
                .filter(|c| matches!(c.status, ChangeStatus::Open | ChangeStatus::InProgress))
                .collect();
            let recent_progress: Vec<_> = progress.into_iter().take(10).collect();

            let t3_home = resolve_t3_home(db, args.get("t3-home"));
            let t3_map = t3code::list_t3_project_activity_map(t3_home.as_deref(), &projects)
                .unwrap_or_default();
            let t3_act = t3_map.get(&path_key(&p.path));

            let pk = path_key(&p.path);
            let prefix = format!("{pk}\\");
            let stealth_summary = agent_stealth::inspect_agent_stealth_state().ok().map(|ov| {
                let mut vis = 0usize;
                let mut live = 0usize;
                let mut hid = 0usize;
                for a in &ov.visible_agents {
                    if a.cwd.as_deref().is_some_and(|c| {
                        let ck = path_key(c);
                        ck == pk || ck.starts_with(&prefix)
                    }) {
                        vis += 1;
                        if a.is_live {
                            live += 1;
                        }
                    }
                }
                for h in &ov.hidden_agents {
                    if h.record.cwd.as_deref().is_some_and(|c| {
                        let ck = path_key(c);
                        ck == pk || ck.starts_with(&prefix)
                    }) {
                        hid += 1;
                    }
                }
                json!({ "visible": vis, "live": live, "hidden": hid })
            });
            let codex_active_count = ai_project_manager_lib::codex::list_codex_sessions(false)
                .ok()
                .map(|rows| {
                    rows.into_iter()
                        .filter(|s| {
                            s.cwd.as_deref().is_some_and(|c| {
                                let ck = path_key(c);
                                ck == pk || ck.starts_with(&prefix)
                            })
                        })
                        .count()
                })
                .unwrap_or(0);

            let is_starred = db
                .list_starred_project_ids()
                .unwrap_or_default()
                .contains(&p.id);
            let label = project_label(p);
            let val = json!({
                "ok": true,
                "project": {
                    "id": p.id,
                    "name": label,
                    "folderName": p.folder_name,
                    "path": p.path,
                    "stage": p.stage.as_str(),
                    "priority": p.priority.as_str(),
                    "groupName": p.group_name,
                    "isPinned": p.is_pinned,
                    "isStarred": is_starred,
                    "isHidden": p.is_hidden,
                    "currentFocus": p.current_focus,
                    "tags": p.tags,
                    "updatedAt": p.updated_at,
                },
                "activeChanges": active_changes,
                "recentProgress": recent_progress,
                "claudeStealth": stealth_summary,
                "t3Activity": t3_act,
                "codexSessions": codex_active_count,
            });
            let focus_display = if p.current_focus.trim().is_empty() {
                "未填写"
            } else {
                p.current_focus.as_str()
            };
            let human = format!(
                "{} [{}] ({})\n路径: {}\n目标: {}\n未完成待改: {} 条 · 近期进展: {} 条",
                label,
                p.stage.as_str(),
                p.priority.as_str(),
                p.path,
                focus_display,
                active_changes.len(),
                recent_progress.len(),
            );
            print_output(as_json, &val, &human);
            Ok(())
        }

        "update" | "set-stage" | "hide" | "unhide" => {
            let projects = db.list_projects()?;
            let target = args.get("project").or_else(|| args.positionals.first().map(|s| s.as_str()));
            let p = require_project(&projects, target)?;

            let stage = if sub == "set-stage" {
                Some(parse_stage(
                    args.get("stage")
                        .or_else(|| {
                            args.positionals
                                .get(usize::from(!args.has("project")))
                                .map(String::as_str)
                        })
                        .ok_or("请指定阶段")?,
                )?)
            } else {
                args.get("stage").map(parse_stage).transpose()?
            };
            let priority = args.get("priority").map(parse_priority).transpose()?;
            let group_name = args.get("group").map(|s| s.to_string());
            let display_name = args.get("name").map(|s| s.to_string());
            let current_focus = args.get("focus").map(|s| s.to_string());
            let is_pinned = if args.has("pin") {
                Some(true)
            } else if args.has("unpin") {
                Some(false)
            } else {
                None
            };
            let is_starred = if args.has("star") {
                Some(true)
            } else if args.has("unstar") {
                Some(false)
            } else {
                None
            };
            let is_hidden = if sub == "hide" || args.has("hide") {
                Some(true)
            } else if sub == "unhide" || args.has("unhide") {
                Some(false)
            } else {
                None
            };

            let has_project_field_change = stage.is_some()
                || priority.is_some()
                || group_name.is_some()
                || display_name.is_some()
                || current_focus.is_some()
                || is_pinned.is_some()
                || is_hidden.is_some();

            if !has_project_field_change && is_starred.is_none() {
                return Err(
                    "请至少指定一项更新参数（--stage / --priority / --group / --name / --focus / --pin / --unpin / --star / --unstar / --hide / --unhide）"
                        .to_string(),
                );
            }

            let was_hidden = p.is_archived();
            if args.has("dry-run") {
                print_output(
                    as_json,
                    &json!({"ok":true,"dryRun":true,"projectId":p.id,"isStarred":is_starred}),
                    &format!("[预演] 将更新项目「{}」", project_label(p)),
                );
                return Ok(());
            }
            let visibility = is_hidden.or_else(||stage.as_ref().map(|s|s == &LifecycleStage::Archived));
            let mut archive_report = None;
            let mut stage = stage;
            let mut is_hidden = is_hidden;
            if let Some(archive) = visibility.filter(|v| *v != was_hidden) {
                if args.has("sync") {
                    let home = resolve_t3_home(db,args.get("t3-home"));
                    archive_report = Some(ai_project_manager_lib::archive::apply(db,home.as_deref(),
                        ai_project_manager_lib::archive::ArchiveRequest {
                            archive, project_ids: vec![p.id.clone()], ..Default::default()
                        })?);
                    if archive {stage=None;}
                    is_hidden=None;
                } else if !archive {
                    is_hidden=Some(false);
                    if stage.is_none() && p.stage == LifecycleStage::Archived {
                        stage=Some(ai_project_manager_lib::archive::previous_stage(db,&p.id)?);
                    }
                }
            }
            let updated = if has_project_field_change {
                db.update_project(UpdateProjectInput {
                    id: p.id.clone(),
                    display_name,
                    stage: stage.clone(),
                    project_kind: None,
                    priority,
                    group_name,
                    current_focus,
                    tags: None,
                    is_pinned,
                    is_hidden,
                    skip_github_check: None,
                    skip_version_check: None,
                    skip_review_check: None,
                    custom_commands: None,
                    preferred_ai_engine: None,
                })?
            } else {
                p.clone()
            };

            if updated.stage != p.stage || updated.is_hidden != p.is_hidden {
                ai_project_manager_lib::orca::flush_stage_changes(db, Some(&updated.id));
            }
            let label = project_label(&updated);
            if let Some(star_val) = is_starred {
                if star_val {
                    db.upsert_bookmark(UpsertBookmarkInput {
                        entity_kind: "project".to_string(),
                        entity_key: updated.id.clone(),
                        engine: Some(None),
                        raw_id: Some(Some(updated.id.clone())),
                        title_snapshot: Some(label.clone()),
                        subtitle_snapshot: if updated.current_focus.trim().is_empty() {
                            None
                        } else {
                            Some(Some(updated.current_focus.clone()))
                        },
                        project_id: Some(Some(updated.id.clone())),
                        project_name: Some(Some(label.clone())),
                        project_path: Some(Some(updated.path.clone())),
                        source_updated_at: Some(Some(updated.updated_at.clone())),
                        note: None,
                        tags: None,
                    })?;
                } else {
                    db.remove_bookmark("project", &updated.id)?;
                }
            }
            let final_starred = match is_starred {
                Some(v) => v,
                None => db
                    .list_starred_project_ids()
                    .unwrap_or_default()
                    .contains(&updated.id),
            };

            let mut sync_report = None;
            if args.has("sync") && has_project_field_change {
                let refreshed = db.list_projects()?;
                let t3_home = resolve_t3_home(db, args.get("t3-home"));
                let restore_claude = updated.stage == LifecycleStage::Active
                    && !updated.is_archived() && was_hidden;
                let ids = vec![updated.id.clone()];
                sync_report = Some(t3code::sync_projects_to_sessions(
                    db,
                    None,
                    &refreshed,
                    Some(&ids),
                    restore_claude,
                    t3_home.as_deref(),
                    false,
                )?);
            }

            let val = json!({
                "ok": true,
                "project": {
                    "id": updated.id,
                    "name": label,
                    "stage": updated.stage.as_str(),
                    "priority": updated.priority.as_str(),
                    "groupName": updated.group_name,
                    "isPinned": updated.is_pinned,
                    "isStarred": final_starred,
                    "isHidden": updated.is_hidden,
                    "currentFocus": updated.current_focus,
                },
                "syncReport": sync_report,
                "archiveReport": archive_report,
            });
            let star_suffix = match is_starred {
                Some(true) => " · ★ 已收藏",
                Some(false) => " · 已取消收藏",
                None => "",
            };
            let human = match &sync_report {
                Some(sr) => format!(
                    "已更新项目「{}」（阶段: {} · 优先级: {}{}）\n{}",
                    label,
                    updated.stage.as_str(),
                    updated.priority.as_str(),
                    star_suffix,
                    sr.message
                ),
                None => format!(
                    "已更新项目「{}」（阶段: {} · 优先级: {}{}）",
                    label,
                    updated.stage.as_str(),
                    updated.priority.as_str(),
                    star_suffix
                ),
            };
            print_output(as_json, &val, &human);
            Ok(())
        }

        "add" => {
            let raw_path = args
                .positionals
                .first()
                .map(|s| s.as_str())
                .ok_or_else(|| "请提供要纳管的目录路径：aipm project add <path>".to_string())?;
            if !Path::new(raw_path).is_dir() {
                return Err(format!("目录不存在：{raw_path}"));
            }
            let _ = db.unignore_path(raw_path);
            let mut rec = db.upsert_discovered_project(raw_path, true)?;
            if let Some(st_raw) = args.get("stage") {
                let st = parse_stage(st_raw)?;
                rec = db.update_project(UpdateProjectInput {
                    id: rec.id.clone(),
                    display_name: None,
                    stage: Some(st),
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
            ai_project_manager_lib::orca::flush_stage_changes(db, Some(&rec.id));
            let val = json!({
                "ok": true,
                "project": {
                    "id": rec.id,
                    "name": project_label(&rec),
                    "path": rec.path,
                    "stage": rec.stage.as_str(),
                }
            });
            print_output(
                as_json,
                &val,
                &format!("已纳管项目「{}」({})", project_label(&rec), rec.path),
            );
            Ok(())
        }

        "remove" => {
            let projects = db.list_projects()?;
            let target = args.get("project").or_else(|| args.positionals.first().map(|s| s.as_str()));
            let raw = target.map(str::trim).filter(|s| !s.is_empty()).ok_or("请提供项目 ID、完整路径或唯一名称")?;
            let id = crate::cmd_archive::resolve_project(&projects, raw)?;
            let p = projects.iter().find(|p| p.id == id).ok_or("项目不存在")?;
            let label = project_label(p);
            if args.has("dry-run") {
                let changes = db.list_change_items(&p.id)?.len();
                let progress = db.list_progress_entries(&p.id)?.len();
                let val = json!({
                    "ok": true,
                    "dryRun": true,
                    "action": "remove_project_from_manager",
                    "changeItems": changes, "progressEntries": progress,
                    "project": { "id": p.id, "name": label, "path": p.path },
                    "note": "仅从管理器移除并加入忽略名单，不会删除任何磁盘文件"
                });
                print_output(
                    as_json,
                    &val,
                    &format!("[预演] 将从管理器移除「{label}」({}) 并加入忽略名单（含 {changes} 条待改、{progress} 条进展，不删磁盘文件）", p.path),
                );
                return Ok(());
            }
            db.remove_project_from_manager(&p.id)?;
            let val = json!({
                "ok": true,
                "removed": { "id": p.id, "name": label, "path": p.path },
                "ignored": true,
            });
            print_output(
                as_json,
                &val,
                &format!("已从管理器移除「{label}」并加入忽略名单（磁盘文件未改动）"),
            );
            Ok(())
        }

        "scan" => {
            let dry_run = args.has("dry-run");
            let report = discovery::discover_and_ingest_projects(db, dry_run, None)?;
            let total = db.list_projects()?.len();
            let val = json!({
                "ok": true,
                "dryRun": report.dry_run,
                "autoDiscoverEnabled": report.auto_discover_enabled,
                "lookbackDays": report.lookback_days,
                "total": total,
                "ingested": report.ingested,
                "wouldIngest": report.would_ingest,
                "skipped": report.skipped,
                "message": report.message,
            });
            let mut lines: Vec<String> = Vec::new();
            if dry_run {
                lines.push(format!(
                    "[预演] 自动发现={} · 会话回溯 {} 天 · 待新增 {} 个 · 跳过 {} 个（当前在库 {} 个）",
                    if report.auto_discover_enabled { "开启" } else { "关闭" },
                    report.lookback_days,
                    report.would_ingest.len(),
                    report.skipped.len(),
                    total
                ));
                for c in &report.would_ingest {
                    let rollup = c
                        .rolled_up_from
                        .as_deref()
                        .map(|r| format!(" (由 {r} 归并)"))
                        .unwrap_or_default();
                    lines.push(format!(
                        "  + [{}] {} [{}] -> {}{}",
                        c.initial_stage.as_str(),
                        c.folder_name,
                        c.sources.join("+"),
                        c.path,
                        rollup
                    ));
                }
                for s in report.skipped.iter().take(20) {
                    lines.push(format!(
                        "  - [跳过:{}] [{}] {}",
                        s.reason,
                        s.sources.join("+"),
                        s.path
                    ));
                }
                if report.skipped.len() > 20 {
                    lines.push(format!("  ... 其余 {} 个跳过项已省略（--json 可查看全量）", report.skipped.len() - 20));
                }
            } else {
                lines.push(format!(
                    "扫描完成：新增纳管 {} 个项目，跳过 {} 个候选目录，当前共管理 {} 个项目",
                    report.ingested.len(),
                    report.skipped.len(),
                    total
                ));
                for p in &report.ingested {
                    lines.push(format!(
                        "  + [{}] {} [{}] -> {}",
                        p.stage.as_str(),
                        p.folder_name,
                        p.sources.join("+"),
                        p.path
                    ));
                }
            }
            print_output(as_json, &val, &lines.join("\n"));
            Ok(())
        }

        _ => Err(format!(
            "未知 project 子命令：{sub}\n\n{}",
            module_help("project")
        )),
    }
}

