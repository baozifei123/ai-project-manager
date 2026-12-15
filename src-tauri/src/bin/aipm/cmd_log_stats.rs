use crate::common::{print_output, project_label, require_project, ParsedArgs};
use crate::help::module_help;
use ai_project_manager_lib::db::Database;
use ai_project_manager_lib::models::UpdateProjectInput;
use ai_project_manager_lib::token_usage_range;
use chrono::{Duration, Local};
use serde_json::{json, Value};
use std::collections::HashMap;
pub fn handle_log(db: &Database, sub: &str, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    let projects = db.list_projects()?;
    match sub {
        "add" => {
            let content = args
                .positionals
                .first()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "请提供进展内容：aipm log add \"内容\" [--project <target>]".to_string())?;
            let p = require_project(&projects, args.get("project"))?;
            let entry = db.add_progress_entry(&p.id, content)?;
            if let Some(focus) = args.get("focus") {
                let _ = db.update_project(UpdateProjectInput {
                    id: p.id.clone(),
                    display_name: None,
                    stage: None,
                    project_kind: None,
                    priority: None,
                    group_name: None,
                    current_focus: Some(focus.to_string()),
                    tags: None,
                    is_pinned: None,
                    is_hidden: None,
                    skip_github_check: None,
                    skip_version_check: None,
                    skip_review_check: None,
                    custom_commands: None,
                    preferred_ai_engine: None,
                });
            }
            let val = json!({
                "ok": true,
                "projectName": project_label(p),
                "entry": entry,
            });
            print_output(
                as_json,
                &val,
                &format!("已在「{}」记录进展：{}", project_label(p), entry.content),
            );
            Ok(())
        }

        "list" | "ls" => {
            let target = args.get("project").or_else(|| args.positionals.first().map(|s| s.as_str()));
            let p = require_project(&projects, target)?;
            let limit: usize = args
                .get("limit")
                .and_then(|s| s.parse().ok())
                .unwrap_or(10)
                .clamp(1, 200);
            let entries: Vec<_> = db
                .list_progress_entries(&p.id)?
                .into_iter()
                .take(limit)
                .collect();
            let lines: Vec<String> = entries
                .iter()
                .map(|e| format!("[{}] {}", &e.created_at[..e.created_at.len().min(19)], e.content))
                .collect();
            let val = json!({
                "ok": true,
                "projectId": p.id,
                "projectName": project_label(p),
                "total": entries.len(),
                "entries": entries,
            });
            let human = if lines.is_empty() {
                format!("项目「{}」暂无进展记录", project_label(p))
            } else {
                format!("项目「{}」最近 {} 条进展：\n{}", project_label(p), lines.len(), lines.join("\n"))
            };
            print_output(as_json, &val, &human);
            Ok(())
        }

        _ => Err(format!("未知 log 子命令：{sub}\n\n{}", module_help("log"))),
    }
}

pub fn handle_stats(db: &Database, sub: &str, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    match sub {
        "tokens" => {
            let today = Local::now().date_naive();
            let days: i64 = args
                .get("days")
                .and_then(|s| s.parse().ok())
                .unwrap_or(7)
                .clamp(1, 365);
            let from = args
                .get("from")
                .map(|s| s.to_string())
                .unwrap_or_else(|| (today - Duration::days(days - 1)).format("%Y-%m-%d").to_string());
            let to = args
                .get("to")
                .map(|s| s.to_string())
                .unwrap_or_else(|| today.format("%Y-%m-%d").to_string());
            let report = token_usage_range::get_token_usage_range(db, &from, &to)?;
            let mut total_tokens: u64 = 0;
            let mut total_messages: u64 = 0;
            let mut total_cost: f64 = 0.0;
            let mut by_project: HashMap<String, (u64, f64)> = HashMap::new();
            for row in &report.rows {
                if row.date.as_str() >= from.as_str() && row.date.as_str() <= to.as_str() {
                    let row_tokens = row.usage.total_tokens();
                    total_tokens += row_tokens;
                    total_messages += row.usage.messages;
                    total_cost += row.usage.cost_usd;
                    let entry = by_project
                        .entry(row.project_name.clone())
                        .or_insert((0, 0.0));
                    entry.0 += row_tokens;
                    entry.1 += row.usage.cost_usd;
                }
            }
            let mut top_projects: Vec<_> = by_project.into_iter().collect();
            top_projects.sort_by_key(|a| std::cmp::Reverse(a.1 .0));
            top_projects.truncate(10);
            let top_json: Vec<Value> = top_projects
                .iter()
                .map(|(name, (toks, cost))| {
                    json!({ "project": name, "totalTokens": toks, "estimatedCostUsd": cost })
                })
                .collect();
            let val = json!({
                "ok": true,
                "startDate": from,
                "endDate": to,
                "totalTokens": total_tokens,
                "totalMessages": total_messages,
                "estimatedCostUsd": total_cost,
                "topProjects": top_json,
                "coverage": report.coverage,
            });
            let human = format!(
                "Token 统计 ({} ~ {})：总计 {} tokens · {} 条消息 · 预估费用 ${:.2}",
                from, to, total_tokens, total_messages, total_cost
            );
            print_output(as_json, &val, &human);
            Ok(())
        }
        _ => Err(format!("未知 stats 子命令：{sub}\n\n{}", module_help("stats"))),
    }
}

