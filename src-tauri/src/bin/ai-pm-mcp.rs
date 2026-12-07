use ai_project_manager_lib::db::Database;
use ai_project_manager_lib::models::{
    path_key, ChangeKind, ChangeStatus, CreateChangeItemInput, LifecycleStage, Priority,
    ProjectRecord, UpdateChangeItemInput, UpdateProjectInput,
};
use ai_project_manager_lib::scanner;
use ai_project_manager_lib::token_usage_range;
use chrono::{Duration, Local};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};

fn resolve_db_path() -> PathBuf {
    if let Ok(custom) = std::env::var("AI_PM_DB_PATH") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom);
        }
    }
    if let Some(roaming) = dirs::data_dir() {
        return roaming.join("com.local.ai-project-manager").join("data.db");
    }
    PathBuf::from("data.db")
}

fn find_project<'a>(
    projects: &'a [ProjectRecord],
    project_id: Option<&str>,
    project_path: Option<&str>,
    project_query: Option<&str>,
) -> Option<&'a ProjectRecord> {
    if let Some(id) = project_id {
        if let Some(p) = projects.iter().find(|p| p.id == id) {
            return Some(p);
        }
    }
    if let Some(raw_path) = project_path {
        let key = path_key(raw_path);
        // Exact match first
        if let Some(p) = projects.iter().find(|p| path_key(&p.path) == key) {
            return Some(p);
        }
        // Fallback: subdirectory inside a tracked project
        let mut best: Option<&ProjectRecord> = None;
        for p in projects {
            let pk = path_key(&p.path);
            let prefix = format!("{pk}\\");
            if key.starts_with(&prefix)
                && best.is_none_or(|b| pk.len() > path_key(&b.path).len()) {
                    best = Some(p);
                }
        }
        if best.is_some() {
            return best;
        }
    }
    if let Some(q) = project_query {
        let ql = q.trim().to_lowercase();
        if !ql.is_empty() {
            if let Some(p) = projects.iter().find(|p| {
                p.folder_name.to_lowercase() == ql
                    || p.display_name
                        .as_deref()
                        .map(|d| d.to_lowercase() == ql)
                        .unwrap_or(false)
            }) {
                return Some(p);
            }
            return projects.iter().find(|p| {
                p.folder_name.to_lowercase().contains(&ql)
                    || p.display_name
                        .as_deref()
                        .map(|d| d.to_lowercase().contains(&ql))
                        .unwrap_or(false)
                    || p.path.to_lowercase().contains(&ql)
            });
        }
    }
    None
}

fn tool_definitions() -> Value {
    json!([
        {
            "name": "list_projects",
            "description": "列出本地 AI 项目管理器中追踪的项目，含阶段、当前焦点、待改项数量与工程基建概览。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "stage": {
                        "type": "string",
                        "enum": ["inbox", "idea", "active", "maintained", "paused", "archived"],
                        "description": "可选，按项目阶段筛选"
                    },
                    "query": {
                        "type": "string",
                        "description": "可选，按项目名、别名、路径或标签模糊搜索"
                    },
                    "include_archived": {
                        "type": "boolean",
                        "description": "是否包含已归档项目，默认 false"
                    }
                }
            }
        },
        {
            "name": "get_project_context",
            "description": "获取单个项目的完整工作上下文：工程基建健康度（Git/Init/CodeGraph/bgIsolation）、当前焦点、未完成待改项清单以及近期进度日志。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project_id": { "type": "string", "description": "项目 ID（可选）" },
                    "project_path": { "type": "string", "description": "项目本地路径或当前工作目录（推荐传入 cwd）" },
                    "project_query": { "type": "string", "description": "项目名称或别名（可选）" },
                    "include_closed_changes": { "type": "boolean", "description": "是否同时返回已完成/已取消待改项，默认 false" }
                }
            }
        },
        {
            "name": "create_change_item",
            "description": "在指定项目下创建一条新的待改项（需求、缺陷修复或体验优化）。",
            "inputSchema": {
                "type": "object",
                "required": ["title"],
                "properties": {
                    "project_id": { "type": "string" },
                    "project_path": { "type": "string", "description": "项目路径（若未传 project_id 则必填其一）" },
                    "project_query": { "type": "string" },
                    "title": { "type": "string", "description": "待改项标题" },
                    "description": { "type": "string", "description": "详细背景或复现步骤（Markdown）" },
                    "kind": { "type": "string", "enum": ["feature", "bug", "polish", "chore"] },
                    "priority": { "type": "string", "enum": ["high", "medium", "low"] },
                    "tags": { "type": "array", "items": { "type": "string" } }
                }
            }
        },
        {
            "name": "update_change_item_status",
            "description": "更新指定待改项的状态（open / in_progress / done / dropped），标记 done 时自动记录完成时间。",
            "inputSchema": {
                "type": "object",
                "required": ["item_id", "status"],
                "properties": {
                    "item_id": { "type": "string", "description": "待改项 ID（可从 get_project_context 获取）" },
                    "status": { "type": "string", "enum": ["open", "in_progress", "done", "dropped"] }
                }
            }
        },
        {
            "name": "add_progress_entry",
            "description": "向指定项目追加一条进度日志，并可选同时更新该项目的项目目标（Project Goal，历史字段名 Current Focus）。",
            "inputSchema": {
                "type": "object",
                "required": ["content"],
                "properties": {
                    "project_id": { "type": "string" },
                    "project_path": { "type": "string" },
                    "project_query": { "type": "string" },
                    "content": { "type": "string", "description": "进度日志内容" },
                    "update_current_focus": { "type": "string", "description": "可选，顺带更新项目的项目目标（Project Goal，历史字段名 Current Focus）" }
                }
            }
        },
        {
            "name": "get_token_usage_summary",
            "description": "统计指定本地日期范围或最近 N 天内 Claude Code 的本地 Token 消耗汇总与 Top 项目排行（数据来自 ~/.claude/projects/**/*.jsonl）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "days": { "type": "integer", "description": "统计最近 N 天（含今天，默认 7，范围 1..=365）；如传入 start_date/end_date 则优先按显式日期" },
                    "start_date": { "type": "string", "description": "可选开始日期 YYYY-MM-DD（本地时区）" },
                    "end_date": { "type": "string", "description": "可选结束日期 YYYY-MM-DD（本地时区）" },
                    "project_id": { "type": "string", "description": "可选，仅筛选某个已管项目" },
                    "project_path": { "type": "string", "description": "可选，按项目路径匹配筛选" },
                    "project_query": { "type": "string", "description": "可选，按项目名称模糊匹配筛选" }
                }
            }
        },
        {
            "name": "get_project_ai_profile",
            "description": "只读诊断指定项目的 Claude Code AI 配置全景（脱敏 MCP 启停、全局 Skill 的 skillOverrides 生效与分类统计、项目专属 Skills、插件启停及常驻上下文 token 预算估算），便于给出上下文瘦身与预设建议。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project_id": { "type": "string", "description": "项目 ID" },
                    "project_path": { "type": "string", "description": "项目本地路径" },
                    "project_query": { "type": "string", "description": "项目名称模糊匹配" }
                }
            }
        }
    ])
}

pub fn handle_tool_call(db: &Database, name: &str, args: &Value) -> Result<Value, String> {
    match name {
        "list_projects" => {
            let stage_filter = args.get("stage").and_then(|v| v.as_str());
            let query = args
                .get("query")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_lowercase());
            let include_archived = args
                .get("include_archived")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);

            let projects = db.list_projects()?;
            let counts = db.project_counts()?;
            let next_changes = db.next_changes_map()?;
            let items: Vec<Value> = projects
                .into_iter()
                .filter(|p| {
                    if let Some(st) = stage_filter {
                        if p.stage.as_str() != st {
                            return false;
                        }
                    } else if !include_archived && p.stage == LifecycleStage::Archived {
                        return false;
                    }
                    if let Some(ref q) = query {
                        if !q.is_empty() {
                            let hay = format!(
                                "{} {} {} {}",
                                p.display_name.as_deref().unwrap_or(""),
                                p.folder_name,
                                p.path,
                                p.tags.join(" ")
                            )
                            .to_lowercase();
                            if !hay.contains(q) {
                                return false;
                            }
                        }
                    }
                    true
                })
                .map(|p| {
                    let c = counts.get(&p.id).cloned().unwrap_or_default();
                    json!({
                        "id": p.id,
                        "name": p.display_name.as_deref().unwrap_or(&p.folder_name),
                        "path": p.path,
                        "stage": p.stage.as_str(),
                        "projectKind": p.project_kind.map(|k| k.as_str()),
                        "priority": p.priority.as_str(),
                        "groupName": p.group_name,
                        "currentFocus": p.current_focus,
                        "tags": p.tags,
                        "isMissing": p.is_missing,
                        "openChanges": c.open_changes,
                        "inProgressChanges": c.in_progress_changes,
                        "highPriorityChanges": c.high_priority_changes,
                        "progressCount": c.progress_entries,
                        "nextChange": next_changes.get(&p.id),
                    })
                })
                .collect();
            Ok(json!({ "total": items.len(), "projects": items }))
        }

        "get_project_context" => {
            let projects = db.list_projects()?;
            let proj = find_project(
                &projects,
                args.get("project_id").and_then(|v| v.as_str()),
                args.get("project_path").and_then(|v| v.as_str()),
                args.get("project_query").and_then(|v| v.as_str()),
            )
            .ok_or_else(|| "未找到匹配的项目，请确认项目路径或先在 AI 项目管理器中扫描收录".to_string())?;

            let settings = db.get_settings().unwrap_or_default();
            let health = scanner::probe_project_health(
                Path::new(&proj.path),
                settings.stale_threshold_minutes,
            );
            let delivery = scanner::probe_delivery_status(
                Path::new(&proj.path),
                &health.git,
                proj,
                settings.release_keep_versions,
            );
            let include_closed = args
                .get("include_closed_changes")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let changes: Vec<_> = db
                .list_change_items(&proj.id)?
                .into_iter()
                .filter(|c| {
                    include_closed
                        || c.status == ChangeStatus::Open
                        || c.status == ChangeStatus::InProgress
                })
                .collect();
            let mut progress = db.list_progress_entries(&proj.id)?;
            progress.truncate(10);

            Ok(json!({
                "project": {
                    "id": proj.id,
                    "name": proj.display_name.as_deref().unwrap_or(&proj.folder_name),
                    "path": proj.path,
                    "stage": proj.stage.as_str(),
                    "projectKind": proj.project_kind.map(|k| k.as_str()),
                    "priority": proj.priority.as_str(),
                    "groupName": proj.group_name,
                    "currentFocus": proj.current_focus,
                    "tags": proj.tags,
                    "nextChange": db.next_change_for_project(&proj.id)?,
                },
                "health": health,
                "delivery": delivery,
                "releasePolicy": {
                    "archiveDir": "release/",
                    "namingPattern": "<工具名>-v<X.Y.Z>[-形态].<扩展名>",
                    "keepVersions": settings.release_keep_versions,
                    "gitignoreRule": "release/*.exe, release/*.msi, release/*.zip, release/*.7z 不提交进 Git",
                    "threeSourceRule": "保持清单版本、release/ 产物文件名版本与 Git Tag (vX.Y.Z) 三源一致"
                },
                "changeItems": changes,
                "recentProgress": progress,
            }))
        }

        "create_change_item" => {
            let projects = db.list_projects()?;
            let proj = find_project(
                &projects,
                args.get("project_id").and_then(|v| v.as_str()),
                args.get("project_path").and_then(|v| v.as_str()),
                args.get("project_query").and_then(|v| v.as_str()),
            )
            .ok_or_else(|| "未找到目标项目，请传入 project_path 或 project_id".to_string())?;

            let title = args
                .get("title")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "缺少必填参数 title".to_string())?
                .to_string();
            let description = args
                .get("description")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let kind = args
                .get("kind")
                .and_then(|v| v.as_str())
                .map(ChangeKind::from_str);
            let priority = args
                .get("priority")
                .and_then(|v| v.as_str())
                .map(Priority::from_str);
            let tags = args.get("tags").and_then(|v| v.as_array()).map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect()
            });

            let created = db.create_change_item(CreateChangeItemInput {
                project_id: proj.id.clone(),
                title,
                description,
                kind,
                priority,
                tags,
                pin_to_top: None,
            })?;
            Ok(json!({ "created": created }))
        }

        "update_change_item_status" => {
            let item_id = args
                .get("item_id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "缺少必填参数 item_id".to_string())?
                .to_string();
            let status_str = args
                .get("status")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "缺少必填参数 status".to_string())?;
            let status = ChangeStatus::try_from_str(status_str)?;
            let updated = db.update_change_item(UpdateChangeItemInput {
                id: item_id,
                title: None,
                description: None,
                kind: None,
                priority: None,
                status: Some(status),
                tags: None,
            })?;
            Ok(json!({ "updated": updated }))
        }

        "add_progress_entry" => {
            let projects = db.list_projects()?;
            let proj = find_project(
                &projects,
                args.get("project_id").and_then(|v| v.as_str()),
                args.get("project_path").and_then(|v| v.as_str()),
                args.get("project_query").and_then(|v| v.as_str()),
            )
            .ok_or_else(|| "未找到目标项目，请传入 project_path 或 project_id".to_string())?;

            let content = args
                .get("content")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "缺少必填参数 content".to_string())?;
            let entry = db.add_progress_entry(&proj.id, content)?;

            if let Some(focus) = args.get("update_current_focus").and_then(|v| v.as_str()) {
                let _ = db.update_project(UpdateProjectInput {
                    id: proj.id.clone(),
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
            Ok(json!({ "entry": entry }))
        }

        "get_token_usage_summary" => {
            let today = Local::now().date_naive();
            let (start_date, end_date) = match (
                args.get("start_date").and_then(|v| v.as_str()),
                args.get("end_date").and_then(|v| v.as_str()),
            ) {
                (Some(s), Some(e)) => (s.to_string(), e.to_string()),
                _ => {
                    let days = args
                        .get("days")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(7)
                        .clamp(1, 365);
                    let start = today - Duration::days(days - 1);
                    (
                        start.format("%Y-%m-%d").to_string(),
                        today.format("%Y-%m-%d").to_string(),
                    )
                }
            };

            let target_project_id = if args.get("project_id").is_some()
                || args.get("project_path").is_some()
                || args.get("project_query").is_some()
            {
                let projects = db.list_projects()?;
                let proj = find_project(
                    &projects,
                    args.get("project_id").and_then(|v| v.as_str()),
                    args.get("project_path").and_then(|v| v.as_str()),
                    args.get("project_query").and_then(|v| v.as_str()),
                )
                .ok_or_else(|| "未找到匹配的筛选项目".to_string())?;
                Some(proj.id.clone())
            } else {
                None
            };

            let overview = token_usage_range::get_token_usage_range(db, &start_date, &end_date)?;
            let mut input_tokens = 0u64;
            let mut output_tokens = 0u64;
            let mut cache_creation_tokens = 0u64;
            let mut cache_read_tokens = 0u64;
            let mut messages = 0u64;
            let mut active_dates = std::collections::HashSet::new();
            let mut by_project: HashMap<String, (Option<String>, String, u64, u64, u64)> =
                HashMap::new();

            for row in overview.rows {
                if row.date < overview.start_date || row.date > overview.end_date {
                    continue;
                }
                if let Some(ref pid) = target_project_id {
                    if row.project_id.as_deref() != Some(pid.as_str()) {
                        continue;
                    }
                }
                active_dates.insert(row.date.clone());
                input_tokens = input_tokens.saturating_add(row.usage.input_tokens);
                output_tokens = output_tokens.saturating_add(row.usage.output_tokens);
                cache_creation_tokens =
                    cache_creation_tokens.saturating_add(row.usage.cache_creation_tokens);
                cache_read_tokens = cache_read_tokens.saturating_add(row.usage.cache_read_tokens);
                messages = messages.saturating_add(row.usage.messages);

                let key = row
                    .project_id
                    .clone()
                    .unwrap_or_else(|| "__unassigned__".to_string());
                let entry = by_project
                    .entry(key)
                    .or_insert_with(|| (row.project_id.clone(), row.project_name.clone(), 0, 0, 0));
                entry.2 = entry.2.saturating_add(row.usage.total_tokens());
                entry.3 = entry.3.saturating_add(row.usage.billed_tokens());
                entry.4 = entry.4.saturating_add(row.usage.messages);
            }

            let billed_tokens = input_tokens
                .saturating_add(output_tokens)
                .saturating_add(cache_creation_tokens);
            let total_tokens = billed_tokens.saturating_add(cache_read_tokens);
            let mut top_projects: Vec<Value> = by_project
                .into_values()
                .map(|(project_id, project_name, total, billed, msgs)| {
                    json!({
                        "projectId": project_id,
                        "projectName": project_name,
                        "totalTokens": total,
                        "billedTokens": billed,
                        "messages": msgs,
                    })
                })
                .collect();
            top_projects.sort_by_key(|v| std::cmp::Reverse(v["totalTokens"].as_u64().unwrap_or(0)));
            top_projects.truncate(10);

            Ok(json!({
                "startDate": overview.start_date,
                "endDate": overview.end_date,
                "activeDays": active_dates.len(),
                "totalTokens": total_tokens,
                "billedTokens": billed_tokens,
                "inputTokens": input_tokens,
                "outputTokens": output_tokens,
                "cacheCreationTokens": cache_creation_tokens,
                "cacheReadTokens": cache_read_tokens,
                "messages": messages,
                "topProjects": top_projects,
                "coverage": overview.coverage,
            }))
        }

        "get_project_ai_profile" => {
            let projects = db.list_projects()?;
            let proj = find_project(
                &projects,
                args.get("project_id").and_then(|v| v.as_str()),
                args.get("project_path").and_then(|v| v.as_str()),
                args.get("project_query").and_then(|v| v.as_str()),
            )
            .ok_or_else(|| "未找到匹配的项目，请确认项目路径或先在 AI 项目管理器中收录".to_string())?;

            let profile = ai_project_manager_lib::claude_config::inspect_project_ai_profile(&proj.path)?;
            let profile = ai_project_manager_lib::ai_discovery::enrich_project_ai_profile_with_db(
                db, &proj.path, profile,
            );
            let enabled_mcps: Vec<&str> = profile
                .global_mcps
                .iter()
                .filter(|m| m.enabled)
                .map(|m| m.name.as_str())
                .collect();
            let disabled_mcps: Vec<&str> = profile
                .global_mcps
                .iter()
                .filter(|m| !m.enabled)
                .map(|m| m.name.as_str())
                .collect();
            let mut skills_by_mode: HashMap<&str, usize> = HashMap::new();
            let mut skills_by_category: HashMap<&str, usize> = HashMap::new();
            let mut overridden_skills: Vec<Value> = Vec::new();
            for s in &profile.global_skills {
                *skills_by_mode.entry(s.effective_mode.as_str()).or_insert(0) += 1;
                *skills_by_category.entry(s.auto_category.as_str()).or_insert(0) += 1;
                if s.effective_source == "local" || s.effective_source == "shared" {
                    overridden_skills.push(json!({
                        "name": s.name,
                        "mode": s.effective_mode,
                        "source": s.effective_source,
                        "category": s.auto_category,
                    }));
                }
            }
            let enabled_plugins: Vec<Value> = profile
                .plugins
                .iter()
                .filter(|p| p.effective_enabled)
                .map(|p| {
                    json!({
                        "id": p.id,
                        "source": p.effective_source,
                        "alwaysOnTokens": p.always_on_tokens,
                        "skills": p.skill_names,
                    })
                })
                .collect();
            let project_skills: Vec<Value> = profile
                .project_skills
                .iter()
                .map(|s| {
                    json!({
                        "name": s.name,
                        "dirName": s.dir_name,
                        "localGitExcluded": s.local_git_excluded,
                        "sourceKind": s.provenance.as_ref().map(|p| p.source_kind.as_str()),
                    })
                })
                .collect();
            Ok(json!({
                "project": {
                    "id": proj.id,
                    "name": proj.display_name.as_deref().unwrap_or(&proj.folder_name),
                    "path": proj.path,
                },
                "contextBudget": profile.context_budget,
                "globalMcps": {
                    "enabledCount": enabled_mcps.len(),
                    "disabledCount": disabled_mcps.len(),
                    "enabled": enabled_mcps,
                    "disabled": disabled_mcps,
                },
                "localProjectMcps": profile.local_project_mcps,
                "projectMcps": profile.project_mcps,
                "dormantMcpsCount": profile.dormant_mcps.len(),
                "dormantMcps": profile.dormant_mcps.iter().map(|m| m.name.as_str()).collect::<Vec<_>>(),
                "globalSkills": {
                    "total": profile.global_skills.len(),
                    "byMode": skills_by_mode,
                    "byCategory": skills_by_category,
                    "overridden": overridden_skills,
                },
                "projectSkills": project_skills,
                "enabledPlugins": enabled_plugins,
                "behavior": {
                    "effectiveModel": profile.behavior.effective_model,
                    "effectiveDefaultMode": profile.behavior.effective_default_mode,
                    "effectiveOutputStyle": profile.behavior.effective_output_style,
                }
            }))
        }

        _ => Err(format!("未知工具: {name}")),
    }
}

fn handle_jsonrpc(db: &Database, req: &Value) -> Option<Value> {
    let id = req.get("id").cloned();
    let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");

    // Notifications (no id) require no response
    id.as_ref()?;
    let id_val = id.unwrap();

    match method {
        "initialize" => {
            let protocol = req
                .get("params")
                .and_then(|p| p.get("protocolVersion"))
                .and_then(|v| v.as_str())
                .unwrap_or("2024-11-05");
            Some(json!({
                "jsonrpc": "2.0",
                "id": id_val,
                "result": {
                    "protocolVersion": protocol,
                    "capabilities": {
                        "tools": {}
                    },
                    "serverInfo": {
                        "name": "ai-project-manager",
                        "version": env!("CARGO_PKG_VERSION")
                    }
                }
            }))
        }
        "ping" => Some(json!({
            "jsonrpc": "2.0",
            "id": id_val,
            "result": {}
        })),
        "tools/list" => Some(json!({
            "jsonrpc": "2.0",
            "id": id_val,
            "result": {
                "tools": tool_definitions()
            }
        })),
        "tools/call" => {
            let params = req.get("params").cloned().unwrap_or(Value::Null);
            let tool_name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let tool_args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));

            match handle_tool_call(db, tool_name, &tool_args) {
                Ok(data) => Some(json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "result": {
                        "content": [
                            {
                                "type": "text",
                                "text": serde_json::to_string_pretty(&data).unwrap_or_default()
                            }
                        ]
                    }
                })),
                Err(msg) => Some(json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "result": {
                        "isError": true,
                        "content": [
                            { "type": "text", "text": msg }
                        ]
                    }
                })),
            }
        }
        _ => Some(json!({
            "jsonrpc": "2.0",
            "id": id_val,
            "error": {
                "code": -32601,
                "message": format!("Method not found: {method}")
            }
        })),
    }
}

fn main() {
    let db_path = resolve_db_path();
    let db = match Database::open(&db_path) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("ai-pm-mcp failed to open database at {}: {e}", db_path.display());
            std::process::exit(1);
        }
    };

    let stdin = io::stdin();
    let mut stdout = io::stdout();

    for line_res in stdin.lock().lines() {
        let Ok(line) = line_res else {
            break;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(req) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if let Some(resp) = handle_jsonrpc(&db, &req) {
            if let Ok(serialized) = serde_json::to_string(&resp) {
                let _ = writeln!(stdout, "{serialized}");
                let _ = stdout.flush();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn test_mcp_full_tool_flow() {
        let dir = tempdir().unwrap();
        let db_file = dir.path().join("test.db");
        let proj_dir = dir.path().join("demo-app");
        std::fs::create_dir(&proj_dir).unwrap();

        let db = Database::open(&db_file).unwrap();
        let proj = db
            .upsert_discovered_project(&proj_dir.to_string_lossy(), true)
            .unwrap();

        // 1. list_projects
        let list_res = handle_tool_call(&db, "list_projects", &json!({})).unwrap();
        assert_eq!(list_res["total"], 1);

        // 2. create_change_item by project_path
        let created = handle_tool_call(
            &db,
            "create_change_item",
            &json!({
                "project_path": proj.path,
                "title": "接入本地 MCP 桥接",
                "kind": "feature",
                "priority": "high"
            }),
        )
        .unwrap();
        let item_id = created["created"]["id"].as_str().unwrap().to_string();

        // 3. update_change_item_status rejects invalid value, accepts valid value
        let bad = handle_tool_call(
            &db,
            "update_change_item_status",
            &json!({ "item_id": item_id, "status": "completed" }),
        );
        assert!(bad.is_err());

        let updated = handle_tool_call(
            &db,
            "update_change_item_status",
            &json!({ "item_id": item_id, "status": "done" }),
        )
        .unwrap();
        assert_eq!(updated["updated"]["status"], "done");

        // 4. add_progress_entry + update_current_focus
        handle_tool_call(
            &db,
            "add_progress_entry",
            &json!({
                "project_path": proj.path,
                "content": "完成 MCP 桥接测试",
                "update_current_focus": "发布 v2"
            }),
        )
        .unwrap();

        // 5. get_project_context
        let ctx = handle_tool_call(
            &db,
            "get_project_context",
            &json!({ "project_path": proj.path, "include_closed_changes": true }),
        )
        .unwrap();

        // 5b. get_project_ai_profile (read-only sanitized diagnostic)
        let ai_prof = handle_tool_call(
            &db,
            "get_project_ai_profile",
            &json!({ "project_path": proj.path }),
        )
        .unwrap();
        assert_eq!(ai_prof["project"]["id"], proj.id);
        assert!(ai_prof["contextBudget"].is_object());
        assert_eq!(ctx["project"]["currentFocus"], "发布 v2");
        assert_eq!(ctx["changeItems"].as_array().unwrap().len(), 1);
        assert_eq!(ctx["recentProgress"].as_array().unwrap().len(), 1);
    }
}
