use crate::common::{
    find_project, parse_change_status, parse_kind, parse_priority, print_output, project_label,
    require_project, ParsedArgs,
};
use crate::help::module_help;
use ai_project_manager_lib::db::Database;
use ai_project_manager_lib::models::{ChangeStatus, CreateChangeItemInput, UpdateChangeItemInput};
use serde_json::json;
pub fn handle_todo(db: &Database, sub: &str, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    match sub {
        "list" | "ls" => {
            let projects = db.list_projects()?;
            let include_all = args.has("all");
            let status_filter = args.get("status").map(parse_change_status).transpose()?;
            let priority_filter = args.get("priority").map(parse_priority).transpose()?;
            let target_arg = args.get("project").or_else(|| args.positionals.first().map(|s| s.as_str()));

            if !args.has("global") {
                if let Some(p) = find_project(&projects, target_arg) {
                    let mut items = db.list_change_items(&p.id)?;
                    items.retain(|c| {
                        if let Some(ref st) = status_filter {
                            if &c.status != st {
                                return false;
                            }
                        } else if !include_all
                            && !matches!(c.status, ChangeStatus::Open | ChangeStatus::InProgress)
                        {
                            return false;
                        }
                        if let Some(ref pr) = priority_filter {
                            if &c.priority != pr {
                                return false;
                            }
                        }
                        true
                    });
                    let lines: Vec<String> = items
                        .iter()
                        .map(|c| {
                            format!(
                                "[{}|{}] {}  (id: {})",
                                c.status.as_str(),
                                c.priority.as_str(),
                                c.title,
                                c.id
                            )
                        })
                        .collect();
                    let val = json!({
                        "ok": true,
                        "scope": "project",
                        "projectId": p.id,
                        "projectName": project_label(p),
                        "total": items.len(),
                        "items": items,
                    });
                    let human = if lines.is_empty() {
                        format!("项目「{}」暂无匹配待改项", project_label(p))
                    } else {
                        format!(
                            "项目「{}」共 {} 条待改项：\n{}",
                            project_label(p),
                            lines.len(),
                            lines.join("\n")
                        )
                    };
                    print_output(as_json, &val, &human);
                    return Ok(());
                } else if let Some(t) = target_arg {
                    return Err(format!("未找到匹配的项目：{t}"));
                }
            }

            let mut items = db.list_global_change_items(include_all || status_filter.is_some())?;
            items.retain(|g| {
                if let Some(ref st) = status_filter {
                    if &g.item.status != st {
                        return false;
                    }
                }
                if let Some(ref pr) = priority_filter {
                    if &g.item.priority != pr {
                        return false;
                    }
                }
                true
            });
            let lines: Vec<String> = items
                .iter()
                .map(|g| {
                    format!(
                        "[{}|{}] {} · {}  (id: {})",
                        g.item.status.as_str(),
                        g.item.priority.as_str(),
                        g.project_name,
                        g.item.title,
                        g.item.id
                    )
                })
                .collect();
            let val = json!({
                "ok": true,
                "scope": "global",
                "total": items.len(),
                "items": items,
            });
            let human = if lines.is_empty() {
                "全局暂无匹配待改项".to_string()
            } else {
                format!("全局共 {} 条待改项：\n{}", lines.len(), lines.join("\n"))
            };
            print_output(as_json, &val, &human);
            Ok(())
        }

        "add" => {
            let title = args
                .positionals
                .first()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "请提供待改项标题：aipm todo add \"标题\" [--project <target>]".to_string())?;
            let projects = db.list_projects()?;
            let p = require_project(&projects, args.get("project"))?;
            let kind = args.get("kind").map(parse_kind).transpose()?;
            let priority = args.get("priority").map(parse_priority).transpose()?;
            let created = db.create_change_item(CreateChangeItemInput {
                project_id: p.id.clone(),
                title: title.to_string(),
                description: args.get("desc").map(|s| s.to_string()),
                kind,
                priority,
                tags: None,
                pin_to_top: if args.has("pin") { Some(true) } else { None },
            })?;
            let val = json!({
                "ok": true,
                "projectName": project_label(p),
                "item": created,
            });
            print_output(
                as_json,
                &val,
                &format!(
                    "已在「{}」创建待改项「{}」(id: {})",
                    project_label(p),
                    created.title,
                    created.id
                ),
            );
            Ok(())
        }

        "status" => {
            let id = args
                .positionals
                .first()
                .ok_or_else(|| "请提供待改项 ID 与目标状态：aipm todo status <id> <open|in_progress|done|dropped>".to_string())?;
            let st_str = args
                .positionals
                .get(1)
                .ok_or_else(|| "请提供目标状态：open | in_progress | done | dropped".to_string())?;
            let status = parse_change_status(st_str)?;
            let updated = db.update_change_item(UpdateChangeItemInput {
                id: id.clone(),
                title: None,
                description: None,
                kind: None,
                priority: None,
                status: Some(status),
                tags: None,
            })?;
            let val = json!({ "ok": true, "item": updated });
            print_output(
                as_json,
                &val,
                &format!("已将待改项「{}」更新为 {}", updated.title, updated.status.as_str()),
            );
            Ok(())
        }

        "delete" | "rm" => {
            let id = args
                .positionals
                .first()
                .ok_or_else(|| "请提供待改项 ID：aipm todo delete <id> [--dry-run]".to_string())?;
            if args.has("dry-run") {
                let val = json!({
                    "ok": true,
                    "dryRun": true,
                    "action": "delete_change_item",
                    "id": id,
                });
                print_output(as_json, &val, &format!("[预演] 将删除待改项 {id}"));
                return Ok(());
            }
            db.delete_change_item(id)?;
            let val = json!({ "ok": true, "deletedId": id });
            print_output(as_json, &val, &format!("已删除待改项 {id}"));
            Ok(())
        }

        _ => Err(format!("未知 todo 子命令：{sub}\n\n{}", module_help("todo"))),
    }
}

