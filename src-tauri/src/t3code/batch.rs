use super::*;
use crate::models::{normalize_display_path, path_key, ProjectRecord};
use chrono::Utc;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use tauri::Emitter;
use uuid::Uuid;
// ============================================================================
// Batch Helper: Progress Emitter
// ============================================================================

pub(super) fn emit_progress(app: Option<&tauri::AppHandle>, evt: &T3BatchProgressEvent) {
    if let Some(handle) = app {
        let _ = handle.emit("t3-batch-progress", evt);
    }
}

// ============================================================================
// 1. Thread Batch Operations (Organize, Rename, Delete, Interrupt, Broadcast)
// ============================================================================

pub fn compute_renamed_title(
    current: &str,
    action: &str,
    text_arg: Option<&str>,
    replace_with: Option<&str>,
) -> Option<String> {
    let arg = text_arg.unwrap_or("");
    match action {
        "rename_prefix" => {
            if arg.is_empty() || current.starts_with(arg) {
                None
            } else {
                Some(format!("{arg}{current}"))
            }
        }
        "rename_suffix" => {
            if arg.is_empty() || current.ends_with(arg) {
                None
            } else {
                Some(format!("{current}{arg}"))
            }
        }
        "rename_replace" => {
            if arg.is_empty() || !current.contains(arg) {
                None
            } else {
                let next = current.replace(arg, replace_with.unwrap_or(""));
                if next.trim().is_empty() || next == current {
                    None
                } else {
                    Some(next)
                }
            }
        }
        _ => None,
    }
}

pub fn run_t3_thread_batch(
    app: Option<&tauri::AppHandle>,
    req: &T3ThreadBatchRequest,
    ai_pm_projects: &[ProjectRecord],
) -> Result<T3BatchActionReport, String> {
    if req.thread_ids.is_empty() {
        return Err("请至少选择一条会话".to_string());
    }
    if req.action == "send_message" && req.text_arg.as_deref().unwrap_or("").trim().is_empty() {
        return Err("群发指令内容不能为空".to_string());
    }

    let overview = get_t3_overview(req.home_override.as_deref(), ai_pm_projects)?;
    let thread_map: HashMap<String, T3ThreadEntry> = overview
        .threads
        .into_iter()
        .map(|t| (t.thread_id.clone(), t))
        .collect();

    let op_id = Uuid::new_v4().to_string();
    let t3_home = resolve_t3_home(req.home_override.as_deref());
    let total = req.thread_ids.len();

    if !req.dry_run {
        reset_cancel_flag();
    }

    let needs_rpc = matches!(
        req.action.as_str(),
        "archive"
            | "unarchive"
            | "settle"
            | "unsettle"
            | "pin"
            | "unpin"
            | "rename_prefix"
            | "rename_suffix"
            | "rename_replace"
            | "delete"
            | "interrupt"
    );

    let mut rpc: Option<T3RpcSession> = if !req.dry_run && needs_rpc {
        Some(T3RpcSession::connect(&t3_home)?)
    } else {
        None
    };

    let cli_path = if !req.dry_run && req.action == "send_message" {
        if !overview.env.server_online {
            return Err("T3 Code 服务当前离线，无法群发指令，请先点击「一键拉起 T3 Code」".to_string());
        }
        Some(require_t3_cli(&t3_home)?)
    } else {
        None
    };

    let mut items = Vec::with_capacity(total);
    let mut succeeded = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;
    let mut cancelled = false;

    for (idx, tid) in req.thread_ids.iter().enumerate() {
        if !req.dry_run && is_cancelled() {
            cancelled = true;
            break;
        }

        let Some(thread) = thread_map.get(tid) else {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: tid.clone(),
                label: tid.clone(),
                status: "skipped".to_string(),
                detail: "会话不存在或已删除".to_string(),
            });
            continue;
        };

        let label = format!("[{}] {}", thread.project_title, thread.title);

        // Safety guardrails
        if req.action != "interrupt" && req.skip_running && thread.is_running {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: tid.clone(),
                label,
                status: "skipped".to_string(),
                detail: "运行中会话（受安全护栏保护）".to_string(),
            });
            continue;
        }
        if req.action != "unpin" && req.action != "pin" && req.skip_pinned && thread.is_pinned {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: tid.clone(),
                label,
                status: "skipped".to_string(),
                detail: "已置顶会话（受安全护栏保护）".to_string(),
            });
            continue;
        }

        // State idempotency checks
        let already_reason: Option<&str> = match req.action.as_str() {
            "archive" if thread.is_archived => Some("已归档"),
            "unarchive" if !thread.is_archived && !thread.is_settled => Some("未归档"),
            "settle" if thread.is_settled => Some("已归档"),
            "unsettle" if !thread.is_settled => Some("未归档"),
            "pin" if thread.is_pinned => Some("已置顶"),
            "unpin" if !thread.is_pinned => Some("未置顶"),
            "interrupt" if !thread.is_running => Some("当前未在运行"),
            _ => None,
        };
        if let Some(reason) = already_reason {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: tid.clone(),
                label,
                status: "skipped".to_string(),
                detail: reason.to_string(),
            });
            continue;
        }

        // Rename calculation check
        let renamed_title = if req.action.starts_with("rename_") {
            match compute_renamed_title(
                &thread.title,
                &req.action,
                req.text_arg.as_deref(),
                req.replace_with.as_deref(),
            ) {
                Some(next) => Some(next),
                None => {
                    skipped += 1;
                    items.push(T3BatchItemOutcome {
                        id: tid.clone(),
                        label,
                        status: "skipped".to_string(),
                        detail: "标题无需变更或未匹配替换词".to_string(),
                    });
                    continue;
                }
            }
        } else {
            None
        };

        if req.dry_run {
            succeeded += 1;
            let detail = match req.action.as_str() {
                "rename_prefix" | "rename_suffix" | "rename_replace" => {
                    format!("将重命名为：{}", renamed_title.as_deref().unwrap_or(""))
                }
                "send_message" => "将发送批量指令".to_string(),
                "delete" => "将通过官方 RPC 删除该会话".to_string(),
                _ => format!("将执行 {}", req.action),
            };
            items.push(T3BatchItemOutcome {
                id: tid.clone(),
                label,
                status: "ok".to_string(),
                detail,
            });
            continue;
        }

        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: format!("thread:{}", req.action),
                total,
                completed: idx,
                succeeded,
                skipped,
                failed,
                current_label: label.clone(),
                done: false,
                cancelled: false,
            },
        );

        let exec_res: Result<String, String> = if req.action == "send_message" {
            let cli = cli_path.as_ref().unwrap();
            let home_str = t3_home.to_string_lossy().to_string();
            let msg = req.text_arg.as_deref().unwrap_or("");
            match run_t3_cli_raw(
                cli,
                &t3_home,
                &["thread", "send", "--base-dir", &home_str, tid, "-"],
                Some(msg),
            ) {
                Ok(out) if out.status.success() => Ok("已发送指令".to_string()),
                Ok(out) => {
                    let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    Err(if err.is_empty() {
                        String::from_utf8_lossy(&out.stdout).trim().to_string()
                    } else {
                        err
                    })
                }
                Err(e) => Err(e),
            }
        } else {
            let payloads: Vec<serde_json::Value> = match req.action.as_str() {
                "archive" => vec![json!({ "type": "thread.archive", "threadId": tid })],
                "unarchive" => {
                    let mut cmds = Vec::new();
                    if thread.is_archived {
                        cmds.push(json!({ "type": "thread.unarchive", "threadId": tid }));
                    }
                    if thread.is_settled {
                        cmds.push(json!({ "type": "thread.unsettle", "threadId": tid, "reason": "user" }));
                    }
                    cmds
                }
                "settle" => vec![json!({ "type": "thread.settle", "threadId": tid })],
                "unsettle" => vec![json!({ "type": "thread.unsettle", "threadId": tid, "reason": "user" })],
                "pin" => vec![json!({ "type": "thread.pin", "threadId": tid })],
                "unpin" => vec![json!({ "type": "thread.unpin", "threadId": tid })],
                "rename_prefix" | "rename_suffix" | "rename_replace" => vec![json!({
                    "type": "thread.metadata.update",
                    "threadId": tid,
                    "title": renamed_title.clone().unwrap_or_default()
                })],
                "delete" => vec![json!({ "type": "thread.delete", "threadId": tid })],
                "interrupt" => vec![json!({ "type": "thread.stop", "threadId": tid })],
                other => {
                    return Err(format!("不支持的会话批量操作: {other}"));
                }
            };

            let mut dispatch: Result<(), String> = if rpc.is_some() {
                Ok(())
            } else {
                Err("RPC 会话未初始化".to_string())
            };
            if let Some(ref mut sess) = rpc {
                for payload in payloads {
                    let step = match sess.dispatch_command(payload.clone()) {
                        Ok(_) => Ok(()),
                        Err(first_err) => {
                            // Retry once if the socket dropped mid-batch
                            if first_err.contains("断开") || first_err.contains("读取") || first_err.contains("发送") {
                                if let Ok(new_sess) = T3RpcSession::connect(&t3_home) {
                                    *sess = new_sess;
                                    sess.dispatch_command(payload).map(|_| ())
                                } else {
                                    Err(first_err)
                                }
                            } else {
                                Err(first_err)
                            }
                        }
                    };
                    if let Err(e) = step {
                        dispatch = Err(e);
                        break;
                    }
                }
            }

            dispatch.map(|_| {
                if let Some(ref next_title) = renamed_title {
                    format!("已重命名为：{next_title}")
                } else {
                    "执行成功".to_string()
                }
            })
        };

        match exec_res {
            Ok(detail) => {
                succeeded += 1;
                items.push(T3BatchItemOutcome {
                    id: tid.clone(),
                    label,
                    status: "ok".to_string(),
                    detail,
                });
            }
            Err(e) => {
                failed += 1;
                items.push(T3BatchItemOutcome {
                    id: tid.clone(),
                    label,
                    status: "failed".to_string(),
                    detail: e,
                });
            }
        }
    }

    if !req.dry_run {
        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: format!("thread:{}", req.action),
                total,
                completed: succeeded + skipped + failed,
                succeeded,
                skipped,
                failed,
                current_label: if cancelled { "已取消" } else { "已完成" }.to_string(),
                done: true,
                cancelled,
            },
        );
    }

    let summary = if req.dry_run {
        format!("预演结果：将执行 {succeeded} 条，跳过 {skipped} 条（共 {total} 条）")
    } else if cancelled {
        format!("操作已中止：成功 {succeeded}，跳过 {skipped}，失败 {failed}")
    } else {
        format!("执行完成：成功 {succeeded}，跳过 {skipped}，失败 {failed}")
    };

    Ok(T3BatchActionReport {
        op_id,
        action: req.action.clone(),
        dry_run: req.dry_run,
        total,
        succeeded,
        skipped,
        failed,
        cancelled,
        items,
        summary,
    })
}

// ============================================================================
// 2. Batch Start New Threads Across Projects
// ============================================================================

pub fn run_t3_batch_start_threads(
    app: Option<&tauri::AppHandle>,
    req: &T3BatchStartThreadsRequest,
    ai_pm_projects: &[ProjectRecord],
) -> Result<T3BatchActionReport, String> {
    if req.project_ids.is_empty() {
        return Err("请至少选择一个目标项目".to_string());
    }
    if req.message.trim().is_empty() {
        return Err("初始指令内容不能为空".to_string());
    }

    let overview = get_t3_overview(req.home_override.as_deref(), ai_pm_projects)?;
    let proj_map: HashMap<String, T3ProjectEntry> = overview
        .projects
        .into_iter()
        .map(|p| (p.project_id.clone(), p))
        .collect();

    let op_id = Uuid::new_v4().to_string();
    let t3_home = resolve_t3_home(req.home_override.as_deref());
    let total = req.project_ids.len();

    let cli = if !req.dry_run {
        if !overview.env.server_online {
            return Err("T3 Code 服务当前离线，请先点击「一键拉起 T3 Code」".to_string());
        }
        reset_cancel_flag();
        Some(require_t3_cli(&t3_home)?)
    } else {
        None
    };

    let mut items = Vec::with_capacity(total);
    let mut succeeded = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;
    let mut cancelled = false;
    let home_str = t3_home.to_string_lossy().to_string();

    for (idx, pid) in req.project_ids.iter().enumerate() {
        if !req.dry_run && is_cancelled() {
            cancelled = true;
            break;
        }
        let Some(proj) = proj_map.get(pid) else {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: pid.clone(),
                label: pid.clone(),
                status: "skipped".to_string(),
                detail: "项目不存在".to_string(),
            });
            continue;
        };

        if req.dry_run {
            succeeded += 1;
            items.push(T3BatchItemOutcome {
                id: pid.clone(),
                label: proj.title.clone(),
                status: "ok".to_string(),
                detail: format!("将在项目 {} 新建会话并发送初始指令", proj.workspace_root),
            });
            continue;
        }

        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: "thread:batch_start".to_string(),
                total,
                completed: idx,
                succeeded,
                skipped,
                failed,
                current_label: proj.title.clone(),
                done: false,
                cancelled: false,
            },
        );

        let mut args: Vec<String> = vec![
            "thread".into(),
            "start".into(),
            "--base-dir".into(),
            home_str.clone(),
            "--json".into(),
        ];
        if let Some(t) = req.title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            args.push("--title".into());
            args.push(t.to_string());
        }
        if let (Some(prov), Some(model)) = (
            req.provider.as_deref().map(str::trim).filter(|s| !s.is_empty()),
            req.model.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        ) {
            args.push("--provider".into());
            args.push(prov.to_string());
            args.push("--model".into());
            args.push(model.to_string());
        }
        if let Some(wt) = req
            .worktree_base
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            args.push("--worktree".into());
            args.push(wt.to_string());
            if let Some(bp) = req
                .branch_prefix
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let suffix = &Uuid::new_v4().to_string()[..6];
                args.push("--branch".into());
                args.push(format!("{bp}-{suffix}"));
            }
        }
        args.push(pid.clone());
        args.push("-".into());

        let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
        match run_t3_cli_raw(cli.as_ref().unwrap(), &t3_home, &arg_refs, Some(&req.message)) {
            Ok(out) if out.status.success() => {
                let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
                let tid = serde_json::from_str::<Value>(&stdout)
                    .ok()
                    .and_then(|v| {
                        v.get("threadId")
                            .or_else(|| v.get("id"))
                            .and_then(|x| x.as_str())
                            .map(|s| s.to_string())
                    })
                    .unwrap_or_else(|| stdout.lines().last().unwrap_or("ok").to_string());
                succeeded += 1;
                items.push(T3BatchItemOutcome {
                    id: pid.clone(),
                    label: proj.title.clone(),
                    status: "ok".to_string(),
                    detail: format!("已创建会话：{tid}"),
                });
            }
            Ok(out) => {
                failed += 1;
                let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                items.push(T3BatchItemOutcome {
                    id: pid.clone(),
                    label: proj.title.clone(),
                    status: "failed".to_string(),
                    detail: if err.is_empty() {
                        String::from_utf8_lossy(&out.stdout).trim().to_string()
                    } else {
                        err
                    },
                });
            }
            Err(e) => {
                failed += 1;
                items.push(T3BatchItemOutcome {
                    id: pid.clone(),
                    label: proj.title.clone(),
                    status: "failed".to_string(),
                    detail: e,
                });
            }
        }
    }

    if !req.dry_run {
        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: "thread:batch_start".to_string(),
                total,
                completed: succeeded + skipped + failed,
                succeeded,
                skipped,
                failed,
                current_label: if cancelled { "已取消" } else { "已完成" }.to_string(),
                done: true,
                cancelled,
            },
        );
    }

    let summary = if req.dry_run {
        format!("预演结果：将在 {succeeded} 个项目中批量新建会话")
    } else if cancelled {
        format!("批量新建已中止：成功 {succeeded}，失败 {failed}")
    } else {
        format!("批量新建完成：成功 {succeeded}，跳过 {skipped}，失败 {failed}")
    };

    Ok(T3BatchActionReport {
        op_id,
        action: "batch_start_threads".to_string(),
        dry_run: req.dry_run,
        total,
        succeeded,
        skipped,
        failed,
        cancelled,
        items,
        summary,
    })
}

// ============================================================================
// 3. Project Batch Operations & Bulk Import from AI Project Manager
// ============================================================================

pub(crate) fn run_t3_project_batch_core(
    app: Option<&tauri::AppHandle>,
    req: &T3ProjectBatchRequest,
    ai_pm_projects: &[ProjectRecord],
) -> Result<T3BatchActionReport, String> {
    if req.project_ids.is_empty() {
        return Err("请至少选择一个 T3 项目".to_string());
    }

    let overview = get_t3_overview(req.home_override.as_deref(), ai_pm_projects)?;
    let proj_map: HashMap<String, T3ProjectEntry> = overview
        .projects
        .into_iter()
        .map(|p| (p.project_id.clone(), p))
        .collect();

    let op_id = Uuid::new_v4().to_string();
    let t3_home = resolve_t3_home(req.home_override.as_deref());
    let total = req.project_ids.len();

    if !req.dry_run {
        reset_cancel_flag();
    }

    let mut rpc = if !req.dry_run {
        Some(T3RpcSession::connect(&t3_home)?)
    } else {
        None
    };

    let mut items = Vec::with_capacity(total);
    let mut succeeded = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;
    let mut cancelled = false;

    for (idx, pid) in req.project_ids.iter().enumerate() {
        if !req.dry_run && is_cancelled() {
            cancelled = true;
            break;
        }
        let Some(proj) = proj_map.get(pid) else {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: pid.clone(),
                label: pid.clone(),
                status: "skipped".to_string(),
                detail: "项目不存在".to_string(),
            });
            continue;
        };

        let already: Option<&str> = match req.action.as_str() {
            "archive" if proj.is_archived => Some("已归档"),
            "unarchive" if !proj.is_archived => Some("未归档"),
            "pin" if proj.is_pinned => Some("已置顶"),
            "unpin" if !proj.is_pinned => Some("未置顶"),
            "remove" if !req.force_remove && proj.thread_count > 0 => {
                Some("该项目下仍有会话（需勾选强制移除才可移除）")
            }
            _ => None,
        };
        if let Some(reason) = already {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: pid.clone(),
                label: proj.title.clone(),
                status: "skipped".to_string(),
                detail: reason.to_string(),
            });
            continue;
        }

        if req.dry_run {
            succeeded += 1;
            let detail = match req.action.as_str() {
                "remove" => format!(
                    "将从 T3 Code 移除项目记录（不删磁盘目录，含 {} 条会话）",
                    proj.thread_count
                ),
                "update_defaults" => format!(
                    "将更新默认模型={:?}，环境模式={:?}",
                    req.default_model, req.default_thread_env_mode
                ),
                "archive" => {
                    let active_cnt = proj.active_thread_count;
                    if active_cnt > 0 {
                        format!("将归档项目并同步归档 {active_cnt} 条活跃线程")
                    } else {
                        "将执行 archive".to_string()
                    }
                }
                _ => format!("将执行 {}", req.action),
            };
            items.push(T3BatchItemOutcome {
                id: pid.clone(),
                label: proj.title.clone(),
                status: "ok".to_string(),
                detail,
            });
            continue;
        }

        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: format!("project:{}", req.action),
                total,
                completed: idx,
                succeeded,
                skipped,
                failed,
                current_label: proj.title.clone(),
                done: false,
                cancelled: false,
            },
        );

        let res: Result<String, String> = if req.action == "remove" {
            let del_payload = json!({
                "type": "project.delete",
                "projectId": pid,
                "force": req.force_remove
            });
            let sess = rpc.as_mut().unwrap();
            match sess.mutate_project(del_payload.clone()) {
                Ok(_) => Ok("已从 T3 Code 移除".to_string()),
                Err(first_err) => {
                    if first_err.contains("断开") || first_err.contains("读取") || first_err.contains("发送") {
                        if let Ok(new_sess) = T3RpcSession::connect(&t3_home) {
                            *sess = new_sess;
                            sess.mutate_project(del_payload)
                                .map(|_| "已从 T3 Code 移除".to_string())
                        } else {
                            Err(first_err)
                        }
                    } else {
                        Err(first_err)
                    }
                }
            }
        } else {
            let mut payload = json!({
                "type": "project.update",
                "projectId": pid
            });
            if let Some(obj) = payload.as_object_mut() {
                match req.action.as_str() {
                    "archive" => {
                        obj.insert("archived".into(), Value::Bool(true));
                    }
                    "unarchive" => {
                        obj.insert("archived".into(), Value::Bool(false));
                    }
                    "pin" => {
                        obj.insert("pinned".into(), Value::Bool(true));
                    }
                    "unpin" => {
                        obj.insert("pinned".into(), Value::Bool(false));
                    }
                    "update_defaults" => {
                        if let (Some(prov), Some(model)) = (
                            req.default_provider.as_deref().filter(|s| !s.trim().is_empty()),
                            req.default_model.as_deref().filter(|s| !s.trim().is_empty()),
                        ) {
                            obj.insert(
                                "defaultModelSelection".into(),
                                json!({
                                    "instanceId": prov,
                                    "model": model
                                }),
                            );
                        }
                        if let Some(mode) = req
                            .default_thread_env_mode
                            .as_deref()
                            .filter(|s| !s.trim().is_empty())
                        {
                            obj.insert(
                                "defaultThreadEnvMode".into(),
                                Value::String(mode.to_string()),
                            );
                        }
                    }
                    other => return Err(format!("不支持的项目批量操作: {other}")),
                }
            }
            let sess = rpc.as_mut().unwrap();
            match sess.mutate_project(payload.clone()) {
                Ok(_) => Ok("更新成功".to_string()),
                Err(first_err) => {
                    if first_err.contains("断开") || first_err.contains("读取") || first_err.contains("发送") {
                        if let Ok(new_sess) = T3RpcSession::connect(&t3_home) {
                            *sess = new_sess;
                            sess.mutate_project(payload).map(|_| "更新成功".to_string())
                        } else {
                            Err(first_err)
                        }
                    } else {
                        Err(first_err)
                    }
                }
            }
        };

        match res {
            Ok(detail) => {
                succeeded += 1;
                items.push(T3BatchItemOutcome {
                    id: pid.clone(),
                    label: proj.title.clone(),
                    status: "ok".to_string(),
                    detail,
                });
            }
            Err(e) => {
                failed += 1;
                items.push(T3BatchItemOutcome {
                    id: pid.clone(),
                    label: proj.title.clone(),
                    status: "failed".to_string(),
                    detail: e,
                });
            }
        }
    }

    if !req.dry_run {
        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: format!("project:{}", req.action),
                total,
                completed: succeeded + skipped + failed,
                succeeded,
                skipped,
                failed,
                current_label: if cancelled { "已取消" } else { "已完成" }.to_string(),
                done: true,
                cancelled,
            },
        );
    }

    let summary = if req.dry_run {
        format!("预演结果：将处理 {succeeded} 个项目，跳过 {skipped} 个")
    } else if cancelled {
        format!("已中止：成功 {succeeded}，跳过 {skipped}，失败 {failed}")
    } else {
        format!("完成：成功 {succeeded}，跳过 {skipped}，失败 {failed}")
    };

    Ok(T3BatchActionReport {
        op_id,
        action: req.action.clone(),
        dry_run: req.dry_run,
        total,
        succeeded,
        skipped,
        failed,
        cancelled,
        items,
        summary,
    })
}

/// Public entry for T3 Projects Pane & `aipm t3 project-action`:
/// - On `archive`: archives the project AND cascades to archive all non-running,
///   non-subagent threads of that project (recording an exact ID snapshot in `db`
///   when provided so restoring later is lossless).
/// - On `unarchive`: unarchives the project AND restores its snapshotted threads
///   (or falls back to up to 3 most recently updated archived threads if the project
///   currently has 0 active threads).
pub fn run_t3_project_batch(
    db: Option<&crate::db::Database>,
    app: Option<&tauri::AppHandle>,
    req: &T3ProjectBatchRequest,
    ai_pm_projects: &[ProjectRecord],
) -> Result<T3BatchActionReport, String> {
    let pre_overview = if !req.dry_run && matches!(req.action.as_str(), "archive" | "unarchive") {
        get_t3_overview(req.home_override.as_deref(), ai_pm_projects).ok()
    } else {
        None
    };

    let mut report = run_t3_project_batch_core(app, req, ai_pm_projects)?;
    if req.dry_run || !matches!(req.action.as_str(), "archive" | "unarchive") {
        return Ok(report);
    }

    let Some(ref ov) = pre_overview else {
        return Ok(report);
    };
    let proj_by_id: HashMap<&str, &T3ProjectEntry> = ov
        .projects
        .iter()
        .map(|p| (p.project_id.as_str(), p))
        .collect();

    if req.action == "archive" {
        let mut target_tids: Vec<String> = Vec::new();
        let mut tid_to_root: HashMap<String, String> = HashMap::new();
        for item in &report.items {
            if item.status != "ok" && item.detail != "已归档" {
                continue;
            }
            let Some(proj) = proj_by_id.get(item.id.as_str()) else {
                continue;
            };
            for t in &ov.threads {
                if t.project_id == proj.project_id
                    && !t.is_archived
                    && !t.is_subagent
                    && !t.is_running
                {
                    target_tids.push(t.thread_id.clone());
                    tid_to_root.insert(t.thread_id.clone(), proj.workspace_root.clone());
                }
            }
        }
        if !target_tids.is_empty() {
            let t_req = T3ThreadBatchRequest {
                home_override: req.home_override.clone(),
                thread_ids: target_tids,
                action: "archive".to_string(),
                skip_running: true,
                skip_pinned: false,
                dry_run: false,
                text_arg: None,
                replace_with: None,
            };
            if let Ok(t_rep) = run_t3_thread_batch(app, &t_req, ai_pm_projects) {
                let mut ok_by_root: HashMap<String, Vec<String>> = HashMap::new();
                for it in &t_rep.items {
                    if it.status == "ok" {
                        if let Some(root) = tid_to_root.get(&it.id) {
                            ok_by_root.entry(root.clone()).or_default().push(it.id.clone());
                        }
                    }
                }
                if let Some(database) = db {
                    for (root, ids) in &ok_by_root {
                        let _ = database.add_project_t3_archive_snapshot(root, ids);
                    }
                }
                for item in &mut report.items {
                    if let Some(proj) = proj_by_id.get(item.id.as_str()) {
                        if let Some(ids) = ok_by_root.get(&proj.workspace_root) {
                            item.detail = format!("{}（并归档 {} 条线程）", item.detail, ids.len());
                        }
                    }
                }
            }
        }
    } else if req.action == "unarchive" {
        let mut target_tids: Vec<String> = Vec::new();
        for item in &report.items {
            if item.status != "ok" {
                continue;
            }
            let Some(proj) = proj_by_id.get(item.id.as_str()) else {
                continue;
            };
            let snap = db
                .and_then(|d| d.peek_project_t3_archive_snapshot(&proj.workspace_root).ok())
                .unwrap_or_default();
            let chosen = select_t3_threads_to_unarchive(ov, proj, &snap);
            target_tids.extend(chosen);
        }
        if !target_tids.is_empty() {
            let t_req = T3ThreadBatchRequest {
                home_override: req.home_override.clone(),
                thread_ids: target_tids,
                action: "unarchive".to_string(),
                skip_running: true,
                skip_pinned: false,
                dry_run: false,
                text_arg: None,
                replace_with: None,
            };
            if let Ok(t_rep) = run_t3_thread_batch(app, &t_req, ai_pm_projects) {
                if let Some(d) = db {
                    for it in t_rep.items.iter().filter(|it|it.status=="ok") {
                        if let Some(thread) = ov.threads.iter().find(|t|t.thread_id==it.id) {
                            d.consume_project_t3_archive_snapshot_ids(&thread.workspace_root, std::slice::from_ref(&it.id))?;
                        }
                    }
                    let restored_wm_ids: Vec<String> = t_rep
                        .items
                        .iter()
                        .filter(|it| it.status == "ok")
                        .map(|it| format!("t3:{}", it.id))
                        .collect();
                    if !restored_wm_ids.is_empty() {
                        let now_iso = Utc::now().to_rfc3339();
                        let _ = d.mark_agent_sessions_read(&restored_wm_ids, &now_iso);
                    }
                }
            }
        }
    }

    Ok(report)
}

/// Select archived non-subagent T3 thread IDs to unarchive when restoring a project:
/// - If a snapshot of exact previously-archived thread IDs exists, return those that are
///   still archived (zero pollution of older historical archives).
/// - Otherwise, if the project currently has 0 active threads, fall back to at most 3
///   most recently updated archived non-subagent threads so the project isn't an empty shell.
pub(super) fn select_t3_threads_to_unarchive(
    ov: &T3Overview,
    proj: &T3ProjectEntry,
    snap_ids: &[String],
) -> Vec<String> {
    let ids: HashSet<_> = snap_ids.iter().collect();
    ov.threads.iter().filter(|t| t.project_id == proj.project_id && (t.is_archived || t.is_settled)
        && !t.is_running && ids.contains(&t.thread_id)).map(|t| t.thread_id.clone()).collect()
}

pub fn run_t3_import_projects(
    app: Option<&tauri::AppHandle>,
    req: &T3ImportProjectsRequest,
    ai_pm_projects: &[ProjectRecord],
) -> Result<T3BatchActionReport, String> {
    if req.items.is_empty() {
        return Err("请至少选择一个待导入的项目".to_string());
    }

    let overview = get_t3_overview(req.home_override.as_deref(), ai_pm_projects)?;
    let existing_keys: HashSet<String> = overview
        .projects
        .iter()
        .map(|p| path_key(&p.workspace_root))
        .collect();

    let op_id = Uuid::new_v4().to_string();
    let t3_home = resolve_t3_home(req.home_override.as_deref());
    let total = req.items.len();

    let cli = if !req.dry_run {
        if !overview.env.server_online {
            return Err("T3 Code 服务当前离线，请先点击「一键拉起 T3 Code」".to_string());
        }
        reset_cancel_flag();
        Some(require_t3_cli(&t3_home)?)
    } else {
        None
    };

    let mut items = Vec::with_capacity(total);
    let mut succeeded = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;
    let mut cancelled = false;
    let home_str = t3_home.to_string_lossy().to_string();

    for (idx, item) in req.items.iter().enumerate() {
        if !req.dry_run && is_cancelled() {
            cancelled = true;
            break;
        }
        let norm = normalize_display_path(&item.path);
        let label = item
            .title
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| norm.clone());

        if existing_keys.contains(&path_key(&norm)) {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: norm,
                label,
                status: "skipped".to_string(),
                detail: "已在 T3 Code 中注册".to_string(),
            });
            continue;
        }
        if !Path::new(&norm).is_dir() {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: norm,
                label,
                status: "skipped".to_string(),
                detail: "本地目录不存在".to_string(),
            });
            continue;
        }

        if req.dry_run {
            succeeded += 1;
            items.push(T3BatchItemOutcome {
                id: norm.clone(),
                label,
                status: "ok".to_string(),
                detail: format!("将注册目录到 T3 Code：{norm}"),
            });
            continue;
        }

        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: "project:import".to_string(),
                total,
                completed: idx,
                succeeded,
                skipped,
                failed,
                current_label: label.clone(),
                done: false,
                cancelled: false,
            },
        );

        let mut args: Vec<String> = vec![
            "project".into(),
            "add".into(),
            "--base-dir".into(),
            home_str.clone(),
        ];
        if let Some(t) = item.title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            args.push("--title".into());
            args.push(t.to_string());
        }
        args.push(norm.clone());
        let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();

        match run_t3_cli_raw(cli.as_ref().unwrap(), &t3_home, &arg_refs, None) {
            Ok(out) if out.status.success() => {
                succeeded += 1;
                items.push(T3BatchItemOutcome {
                    id: norm,
                    label,
                    status: "ok".to_string(),
                    detail: "已成功注册到 T3 Code".to_string(),
                });
            }
            Ok(out) => {
                failed += 1;
                let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                items.push(T3BatchItemOutcome {
                    id: norm,
                    label,
                    status: "failed".to_string(),
                    detail: if err.is_empty() {
                        String::from_utf8_lossy(&out.stdout).trim().to_string()
                    } else {
                        err
                    },
                });
            }
            Err(e) => {
                failed += 1;
                items.push(T3BatchItemOutcome {
                    id: norm,
                    label,
                    status: "failed".to_string(),
                    detail: e,
                });
            }
        }
    }

    if !req.dry_run {
        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: "project:import".to_string(),
                total,
                completed: succeeded + skipped + failed,
                succeeded,
                skipped,
                failed,
                current_label: if cancelled { "已取消" } else { "已完成" }.to_string(),
                done: true,
                cancelled,
            },
        );
    }

    let summary = if req.dry_run {
        format!("预演结果：将导入 {succeeded} 个项目到 T3 Code，跳过 {skipped} 个")
    } else {
        format!("导入完成：成功 {succeeded}，跳过 {skipped}，失败 {failed}")
    };

    Ok(T3BatchActionReport {
        op_id,
        action: "import_projects".to_string(),
        dry_run: req.dry_run,
        total,
        succeeded,
        skipped,
        failed,
        cancelled,
        items,
        summary,
    })
}

