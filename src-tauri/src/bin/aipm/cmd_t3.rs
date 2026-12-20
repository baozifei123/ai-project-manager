use crate::common::{find_project, print_output, resolve_t3_home, ParsedArgs};
use crate::help::module_help;
use ai_project_manager_lib::db::Database;
use ai_project_manager_lib::models::path_key;
use ai_project_manager_lib::t3code::{
    self, T3ProjectBatchRequest, T3ThreadBatchRequest, T3WorktreeCleanRequest,
};
use serde_json::json;
pub fn handle_t3(db: &Database, sub: &str, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    let projects = db.list_projects()?;
    let t3_home = resolve_t3_home(db, args.get("t3-home"));

    match sub {
        "status" => {
            let ov = t3code::get_t3_overview(t3_home.as_deref(), &projects)?;
            let val = json!({
                "ok": true,
                "env": ov.env,
                "totalProjects": ov.total_projects,
                "totalThreads": ov.total_threads,
                "activeThreads": ov.active_threads,
                "runningThreads": ov.running_threads,
                "settledThreads": ov.settled_threads,
                "archivedThreads": ov.archived_threads,
                "unregisteredProjects": ov.unregistered_projects.len(),
            });
            print_output(
                as_json,
                &val,
                &format!(
                    "T3 Code：{} 个项目 · {} 条线程（活跃 {} / 运行中 {} / 已结束 {} / 已归档 {}）",
                    ov.total_projects,
                    ov.total_threads,
                    ov.active_threads,
                    ov.running_threads,
                    ov.settled_threads,
                    ov.archived_threads
                ),
            );
            Ok(())
        }

        "projects" => {
            if args.has("unmanaged") {
                let ignored: Vec<String> = db
                    .list_ignored_directories()?
                    .into_iter()
                    .map(|i| i.path)
                    .collect();
                let list = t3code::list_unmanaged_t3_projects(
                    t3_home.as_deref(),
                    &projects,
                    &ignored,
                )?;
                let lines: Vec<String> = list
                    .iter()
                    .map(|c| {
                        format!(
                            "{} | 活跃 {} (运行中 {}) | {}",
                            c.title, c.active_threads, c.running_threads, c.path
                        )
                    })
                    .collect();
                let val = json!({ "ok": true, "total": list.len(), "candidates": list });
                print_output(
                    as_json,
                    &val,
                    &if lines.is_empty() {
                        "暂无未纳管的 T3 活跃项目".to_string()
                    } else {
                        format!("发现 {} 个未纳管 T3 项目：\n{}", lines.len(), lines.join("\n"))
                    },
                );
                return Ok(());
            }
            let ov = t3code::get_t3_overview(t3_home.as_deref(), &projects)?;
            let only_archived = args.has("archived");
            let filtered: Vec<_> = ov
                .projects
                .into_iter()
                .filter(|p| !only_archived || p.is_archived)
                .collect();
            let lines: Vec<String> = filtered
                .iter()
                .map(|p| {
                    format!(
                        "{}{}{} | 活跃 {} (运行中 {}) | id: {} | {}",
                        if p.is_pinned { "★ " } else { "" },
                        p.title,
                        if p.is_archived { " [已归档]" } else { "" },
                        p.active_thread_count,
                        p.running_thread_count,
                        p.project_id,
                        p.workspace_root
                    )
                })
                .collect();
            let val = json!({ "ok": true, "total": filtered.len(), "projects": filtered });
            print_output(
                as_json,
                &val,
                &format!("共 {} 个 T3 项目：\n{}", lines.len(), lines.join("\n")),
            );
            Ok(())
        }

        "threads" => {
            let ov = t3code::get_t3_overview(t3_home.as_deref(), &projects)?;
            let settings = db.get_settings().unwrap_or_default();
            let only_bloated = args.has("bloated");
            let status_filter = args.get("status").unwrap_or("active").to_lowercase();
            let query = args.get("query").map(|s| s.to_lowercase());
            let limit: usize = args
                .get("limit")
                .and_then(|s| s.parse().ok())
                .unwrap_or(30)
                .clamp(1, 500);

            let project_path_key: Option<String> = args
                .get("project")
                .map(|t| {
                    find_project(&projects, Some(t))
                        .map(|p| path_key(&p.path))
                        .unwrap_or_else(|| path_key(t))
                });

            let mut list: Vec<_> = ov
                .threads
                .into_iter()
                .filter(|t| {
                    if t.is_subagent {
                        return false;
                    }
                    if let Some(ref pk) = project_path_key {
                        let wk = path_key(&t.workspace_root);
                        if wk != *pk && t.project_id != *pk {
                            return false;
                        }
                    }
                    match status_filter.as_str() {
                        "active" => !t.is_archived && !t.is_settled,
                        "running" => t.is_running,
                        "settled" => t.is_settled && !t.is_archived,
                        "archived" => t.is_archived,
                        "all" => true,
                        _ => !t.is_archived && !t.is_settled,
                    }
                })
                .filter(|t| {
                    query.as_ref().is_none_or(|q| {
                        t.title.to_lowercase().contains(q)
                            || t.project_title.to_lowercase().contains(q)
                            || t.thread_id.to_lowercase().contains(q)
                    })
                })
                .map(|t| {
                    let ctx_status = t3code::classify_t3_context_status(
                        &t.provider,
                        t.context_used_tokens,
                        t.idle_days,
                        t.is_archived,
                        t.is_settled,
                        &settings,
                    );
                    (t, ctx_status)
                })
                .filter(|(_, ctx_status)| !only_bloated || *ctx_status != "normal")
                .collect();

            if only_bloated {
                list.sort_by(|(a, _), (b, _)| {
                    b.context_used_tokens
                        .unwrap_or(0)
                        .cmp(&a.context_used_tokens.unwrap_or(0))
                        .then_with(|| b.updated_at.cmp(&a.updated_at))
                });
            }

            list.truncate(limit);
            let lines: Vec<String> = list
                .iter()
                .map(|(t, ctx_status)| {
                    let ctx_tag = match t.context_used_tokens {
                        Some(used) => {
                            let sz = t3code::format_context_tokens_compact(used);
                            match *ctx_status {
                                "active_critical" => format!(" · ctx {sz} [超红线]"),
                                "active_warn" => format!(" · ctx {sz} [预警]"),
                                "zombie_bloated" => format!(" · ctx {sz} [僵尸/建议Settle]"),
                                _ => format!(" · ctx {sz}"),
                            }
                        }
                        None => String::new(),
                    };
                    format!(
                        "[{}] {} · {}{}  (id: {})",
                        if t.is_running {
                            "running"
                        } else if t.is_archived {
                            "archived"
                        } else if t.is_settled {
                            "settled"
                        } else {
                            "active"
                        },
                        t.project_title,
                        t.title,
                        ctx_tag,
                        t.thread_id
                    )
                })
                .collect();
            let json_threads: Vec<serde_json::Value> = list
                .iter()
                .map(|(t, ctx_status)| {
                    let mut obj = serde_json::to_value(t).unwrap_or_else(|_| json!({}));
                    if let Some(map) = obj.as_object_mut() {
                        map.insert(
                            "contextStatus".to_string(),
                            serde_json::Value::String((*ctx_status).to_string()),
                        );
                    }
                    obj
                })
                .collect();
            let val = json!({
                "ok": true,
                "total": json_threads.len(),
                "bloatedOnly": only_bloated,
                "threads": json_threads
            });
            print_output(
                as_json,
                &val,
                &if lines.is_empty() {
                    if only_bloated {
                        "暂无超阈值膨胀的 T3 线程".to_string()
                    } else {
                        "暂无匹配的 T3 线程".to_string()
                    }
                } else {
                    format!(
                        "共 {} 条{}T3 线程：\n{}",
                        lines.len(),
                        if only_bloated { "膨胀 " } else { "" },
                        lines.join("\n")
                    )
                },
            );
            Ok(())
        }

        "thread-action" => {
            let action = args
                .positionals
                .first()
                .map(|s| s.as_str())
                .ok_or_else(|| {
                    "请提供操作：archive | unarchive | settle | unsettle | pin | unpin | delete"
                        .to_string()
                })?;
            if !matches!(
                action,
                "archive" | "unarchive" | "settle" | "unsettle" | "pin" | "unpin" | "delete"
            ) {
                return Err(format!("不支持的线程操作：{action}"));
            }
            let ids = args.csv("ids");
            if ids.is_empty() {
                return Err("请通过 --ids id1,id2 指定至少一条线程 ID".to_string());
            }
            let req = T3ThreadBatchRequest {
                home_override: t3_home,
                thread_ids: ids,
                action: action.to_string(),
                skip_running: !args.has("include-running"),
                skip_pinned: !args.has("include-pinned"),
                dry_run: args.has("dry-run"),
                text_arg: None,
                replace_with: None,
            };
            let rep = t3code::run_t3_thread_batch(None, &req, &projects)?;
            let val = json!({ "ok": rep.failed == 0, "report": rep });
            let msg = format!(
                "{}T3 thread {}：成功 {} · 跳过 {} · 失败 {}（共 {}）",
                if rep.dry_run { "[预演] " } else { "" },
                rep.action,
                rep.succeeded,
                rep.skipped,
                rep.failed,
                rep.total
            );
            print_output(as_json, &val, &msg);
            Ok(())
        }

        "project-action" => {
            let action = args
                .positionals
                .first()
                .map(|s| s.as_str())
                .ok_or_else(|| "请提供操作：archive | unarchive | pin | unpin".to_string())?;
            if !matches!(action, "archive" | "unarchive" | "pin" | "unpin") {
                return Err(format!("不支持的项目操作：{action}"));
            }
            let ids = args.csv("ids");
            if ids.is_empty() {
                return Err("请通过 --ids id1,id2 指定至少一个 T3 项目 ID".to_string());
            }
            let req = T3ProjectBatchRequest {
                home_override: t3_home,
                project_ids: ids,
                action: action.to_string(),
                force_remove: false,
                default_provider: None,
                default_model: None,
                default_thread_env_mode: None,
                dry_run: args.has("dry-run"),
            };
            let rep = t3code::run_t3_project_batch(Some(db), None, &req, &projects)?;
            let val = json!({ "ok": rep.failed == 0, "report": rep });
            let msg = format!(
                "{}T3 project {}：成功 {} · 跳过 {} · 失败 {}（共 {}）",
                if rep.dry_run { "[预演] " } else { "" },
                rep.action,
                rep.succeeded,
                rep.skipped,
                rep.failed,
                rep.total
            );
            print_output(as_json, &val, &msg);
            Ok(())
        }

        "summary" => {
            let tid = args
                .positionals
                .first()
                .ok_or_else(|| "请提供线程 ID：aipm t3 summary <thread-id>".to_string())?;
            let ext = t3code::extract_t3_thread_summary(t3_home.as_deref(), tid)?;
            let val = json!({ "ok": true, "summary": ext });
            print_output(as_json, &val, &ext.summary);
            Ok(())
        }

        "worktrees" => {
            let wt_sub = args
                .positionals
                .first()
                .map(|s| s.as_str())
                .unwrap_or("scan");
            match wt_sub {
                "scan" => {
                    let rep = t3code::scan_t3_worktrees(t3_home.as_deref(), &projects)?;
                    let val = json!({ "ok": true, "report": rep });
                    print_output(
                        as_json,
                        &val,
                        &format!(
                            "扫描到 {} 个 Worktree（孤立 {} 个 · 共 {:.2} MB）",
                            rep.entries.len(),
                            rep.orphan_count,
                            rep.total_bytes as f64 / 1024.0 / 1024.0
                        ),
                    );
                    Ok(())
                }
                "clean" => {
                    let paths = args.csv("paths");
                    if paths.is_empty() {
                        return Err("请通过 --paths p1,p2 指定要清理的 Worktree 路径".to_string());
                    }
                    let req = T3WorktreeCleanRequest {
                        home_override: t3_home,
                        paths,
                        use_recycle_bin: true,
                        force_dirty: args.has("force-dirty"),
                        dry_run: args.has("dry-run"),
                    };
                    let rep = t3code::clean_t3_worktrees(None, &req, &projects)?;
                    let val = json!({ "ok": rep.failed == 0, "report": rep });
                    let msg = format!(
                        "{}清理 Worktree：成功 {} · 跳过 {} · 失败 {}（共 {}）",
                        if rep.dry_run { "[预演] " } else { "" },
                        rep.succeeded,
                        rep.skipped,
                        rep.failed,
                        rep.total
                    );
                    print_output(as_json, &val, &msg);
                    Ok(())
                }
                other => Err(format!("未知 worktrees 子命令：{other}（可选：scan, clean）")),
            }
        }

        _ => Err(format!("未知 t3 子命令：{sub}\n\n{}", module_help("t3"))),
    }
}

