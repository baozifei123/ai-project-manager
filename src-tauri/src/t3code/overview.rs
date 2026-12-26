use super::*;
use crate::models::{normalize_display_path, path_key, ProjectRecord};
use chrono::{DateTime, Utc};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
// ============================================================================
// Read-Only SQLite Overview Loader
// ============================================================================

pub(super) fn open_state_db_readonly(t3_home: &Path) -> Result<Connection, String> {
    let db_path = t3_home.join("userdata").join("statev2.sqlite");
    if !db_path.is_file() {
        return Err(format!("未找到 T3 Code 数据库：{}", db_path.display()));
    }
    let conn = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("只读打开 statev2.sqlite 失败: {e}"))?;
    let _ = conn.execute_batch("PRAGMA busy_timeout = 3000; PRAGMA query_only = ON;");
    Ok(conn)
}

pub(super) fn table_exists(conn: &Connection, table_name: &str) -> bool {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1 LIMIT 1",
        [table_name],
        |_| Ok(()),
    )
    .is_ok()
}

pub(super) fn table_has_column(conn: &Connection, table_name: &str, col_name: &str) -> bool {
    let sql = format!("PRAGMA table_info({table_name})");
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return false;
    };
    let Ok(mut rows) = stmt.query_map([], |r| r.get::<_, String>(1)) else {
        return false;
    };
    rows.any(|r| r.is_ok_and(|c| c.eq_ignore_ascii_case(col_name)))
}

fn parse_iso_days_ago(iso: &str, now: DateTime<Utc>) -> i64 {
    if let Ok(dt) = DateTime::parse_from_rfc3339(iso) {
        let secs = (now - dt.with_timezone(&Utc)).num_seconds();
        return (secs / 86_400).max(0);
    }
    0
}

fn extract_t3_parent_thread_id(payload: &Value) -> Option<String> {
    for key in ["parentThreadId", "originThreadId", "delegatedByThreadId"] {
        if let Some(s) = payload
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s.to_string());
        }
    }
    for container in ["relationship", "subagent", "delegation", "spawnedFrom"] {
        if let Some(obj) = payload.get(container) {
            for key in ["parentThreadId", "threadId", "originThreadId"] {
                if let Some(s) = obj
                    .get(key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    return Some(s.to_string());
                }
            }
        }
    }
    None
}

fn compact_summary_line(raw: &str, max_chars: usize) -> Option<String> {
    let mut collapsed = String::new();
    let mut last_space = true;
    for ch in raw.chars() {
        if ch.is_whitespace() {
            if !last_space {
                collapsed.push(' ');
                last_space = true;
            }
        } else {
            collapsed.push(ch);
            last_space = false;
        }
    }
    let trimmed = collapsed.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.chars().count() > max_chars {
        let mut out: String = trimmed.chars().take(max_chars).collect();
        out.push('…');
        Some(out)
    } else {
        Some(trimmed.to_string())
    }
}

fn load_latest_thread_summaries(conn: &Connection, cutoff_iso: &str) -> HashMap<String, String> {
    let mut out: HashMap<String, String> = HashMap::new();
    if !table_exists(conn, "orchestration_v2_projection_messages") {
        return out;
    }
    let has_search_text =
        table_has_column(conn, "orchestration_v2_projection_messages", "search_text");
    let text_expr = if has_search_text {
        "COALESCE(NULLIF(search_text, ''), json_extract(payload_json, '$.text'), '')"
    } else {
        "COALESCE(json_extract(payload_json, '$.text'), '')"
    };
    let sql = format!(
        "SELECT thread_id, role, {text_expr}
         FROM orchestration_v2_projection_messages
         WHERE created_at >= ?1 AND role IN ('assistant', 'user')
         ORDER BY created_at DESC
         LIMIT 6000"
    );
    if let Ok(mut stmt) = conn.prepare(&sql) {
        if let Ok(rows) = stmt.query_map([cutoff_iso], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2).unwrap_or(None).unwrap_or_default(),
            ))
        }) {
            for (tid, role, text) in rows.flatten() {
                if out.contains_key(&tid) {
                    continue;
                }
                if let Some(line) = compact_summary_line(&text, 140) {
                    let formatted = if role == "user" {
                        format!("指令：{line}")
                    } else {
                        line
                    };
                    out.insert(tid, formatted);
                }
            }
        }
    }
    out
}

fn extract_model_from_json(raw: Option<&str>) -> (Option<String>, Option<String>) {
    let Some(text) = raw else {
        return (None, None);
    };
    let Ok(val) = serde_json::from_str::<Value>(text) else {
        return (None, None);
    };
    let provider = val
        .get("instanceId")
        .or_else(|| val.get("provider"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let model = val
        .get("model")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    (provider, model)
}

fn load_model_manifest_options(t3_home: &Path) -> Vec<T3ModelOption> {
    let mut list: Vec<T3ModelOption> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let manifest_path = t3_home.join("userdata").join("model-manifest.json");
    if let Ok(raw) = fs::read_to_string(&manifest_path) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            let providers_opt = val
                .get("manifest")
                .and_then(|m| m.get("providers"))
                .or_else(|| val.get("providers"))
                .and_then(|v| v.as_object());
            if let Some(providers) = providers_opt {
                for (prov_key, prov_val) in providers {
                    if let Some(models) = prov_val.get("models").and_then(|m| m.as_array()) {
                        for m in models {
                            let slug = m
                                .get("slug")
                                .or_else(|| m.get("id"))
                                .or_else(|| m.get("model"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim();
                            if slug.is_empty() {
                                continue;
                            }
                            let key = format!("{prov_key}::{slug}");
                            if seen.insert(key) {
                                let name = m
                                    .get("name")
                                    .or_else(|| m.get("displayName"))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or(slug);
                                list.push(T3ModelOption {
                                    provider: prov_key.clone(),
                                    model: slug.to_string(),
                                    label: format!("{prov_key} / {name}"),
                                });
                            }
                        }
                    }
                }
            }
        }
    }
    list
}

pub fn get_t3_overview(
    home_override: Option<&str>,
    ai_pm_projects: &[ProjectRecord],
) -> Result<T3Overview, String> {
    let env = get_t3_environment_status(home_override);
    let t3_home = PathBuf::from(&env.t3_home);
    let now = Utc::now();

    let ai_pm_by_key: HashMap<String, &ProjectRecord> = ai_pm_projects
        .iter()
        .map(|p| (path_key(&p.path), p))
        .collect();

    if !env.state_db_exists {
        let unregistered = ai_pm_projects
            .iter()
            .map(|p| T3UnregisteredProject {
                ai_pm_project_id: p.id.clone(),
                name: p.display_name.clone().unwrap_or_else(|| p.folder_name.clone()),
                path: p.path.clone(),
                stage: p.stage.as_str().to_string(),
                path_exists: Path::new(&p.path).is_dir(),
            })
            .collect();
        return Ok(T3Overview {
            env,
            projects: Vec::new(),
            threads: Vec::new(),
            unregistered_projects: unregistered,
            available_models: load_model_manifest_options(&t3_home),
            total_projects: 0,
            total_threads: 0,
            active_threads: 0,
            archived_threads: 0,
            settled_threads: 0,
            running_threads: 0,
            soft_deleted_threads: 0,
            fetched_at: now.to_rfc3339(),
        });
    }

    let conn = open_state_db_readonly(&t3_home)?;

    // 1. Load projects from projection_projects
    let mut projects: Vec<T3ProjectEntry> = Vec::new();
    let mut project_map: HashMap<String, (String, String)> = HashMap::new(); // id -> (title, workspace_root)
    let mut registered_path_keys: HashSet<String> = HashSet::new();

    if table_exists(&conn, "projection_projects") {
        let mut stmt = conn
            .prepare(
                "SELECT project_id, title, workspace_root, scripts_json, created_at, updated_at,
                        default_model_selection_json, default_thread_env_mode, auto_pull,
                        pinned_at, archived_at, tracked_folders_json
                 FROM projection_projects
                 WHERE deleted_at IS NULL
                 ORDER BY CASE WHEN pinned_at IS NOT NULL THEN 0 ELSE 1 END, updated_at DESC",
            )
            .map_err(|e| format!("查询 T3 项目失败: {e}"))?;

        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3).unwrap_or_default(),
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, Option<String>>(6).unwrap_or(None),
                    r.get::<_, Option<String>>(7).unwrap_or(None),
                    r.get::<_, i64>(8).unwrap_or(0),
                    r.get::<_, Option<String>>(9).unwrap_or(None),
                    r.get::<_, Option<String>>(10).unwrap_or(None),
                    r.get::<_, Option<String>>(11).unwrap_or(None),
                ))
            })
            .map_err(|e| format!("读取 T3 项目行失败: {e}"))?;

        for row in rows.flatten() {
            let (
                project_id,
                title,
                workspace_root_raw,
                scripts_json,
                created_at,
                updated_at,
                default_model_json,
                default_thread_env_mode,
                auto_pull,
                pinned_at,
                archived_at,
                tracked_folders_json,
            ) = row;
            let workspace_root = normalize_display_path(&workspace_root_raw);
            let pkey = path_key(&workspace_root);
            registered_path_keys.insert(pkey.clone());
            let linked = ai_pm_by_key.get(&pkey).copied();
            let (default_provider, default_model) =
                extract_model_from_json(default_model_json.as_deref());
            let scripts_count = serde_json::from_str::<Vec<Value>>(&scripts_json)
                .map(|v| v.len())
                .unwrap_or(0);
            let tracked_folders_count = tracked_folders_json
                .as_deref()
                .and_then(|s| serde_json::from_str::<Vec<Value>>(s).ok())
                .map(|v| v.len())
                .unwrap_or(0);

            project_map.insert(project_id.clone(), (title.clone(), workspace_root.clone()));

            projects.push(T3ProjectEntry {
                project_id,
                title,
                workspace_root: workspace_root.clone(),
                path_exists: Path::new(&workspace_root).is_dir(),
                default_provider,
                default_model,
                default_thread_env_mode,
                scripts_count,
                tracked_folders_count,
                auto_pull: auto_pull != 0,
                is_pinned: pinned_at.as_deref().map(|s| !s.is_empty()).unwrap_or(false),
                pinned_at,
                is_archived: archived_at
                    .as_deref()
                    .map(|s| !s.is_empty())
                    .unwrap_or(false),
                archived_at,
                created_at,
                updated_at,
                thread_count: 0,
                active_thread_count: 0,
                archived_thread_count: 0,
                running_thread_count: 0,
                linked_ai_pm_project_id: linked.map(|p| p.id.clone()),
                linked_ai_pm_project_name: linked
                    .map(|p| p.display_name.clone().unwrap_or_else(|| p.folder_name.clone())),
            });
        }
    }

    // 2. Load latest run statuses, item counts, pending requests, failure details, summaries, and subagent ids
    let cutoff_24h = (now - chrono::Duration::hours(24)).to_rfc3339();
    let cutoff_72h = (now - chrono::Duration::hours(72)).to_rfc3339();
    let latest_runs = load_latest_t3_runs(&conn);
    let pending_request_at = load_t3_pending_requests(&conn, env.server_online);
    let (failure_by_run_id, failure_by_thread_id) = load_t3_failure_details(&conn, &cutoff_72h);
    let latest_summaries = load_latest_thread_summaries(&conn, &cutoff_72h);

    let mut item_count_map: HashMap<String, i64> = HashMap::new();
    if table_exists(&conn, "orchestration_v2_projection_thread_item_counts") {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT thread_id, item_count FROM orchestration_v2_projection_thread_item_counts",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            }) {
                for (tid, cnt) in rows.flatten() {
                    item_count_map.insert(tid, cnt);
                }
            }
        }
    }

    let (pt_ctx_by_id, pt_ctx_latest_by_thread) = load_t3_provider_thread_contexts(&conn);
    let active_workflow_waits = load_t3_active_workflow_waits(&conn, &now.to_rfc3339());
    let waiting_thread_ids = collect_t3_waiting_thread_ids(
        &pt_ctx_latest_by_thread,
        &active_workflow_waits,
    );
    let empty_watermarks: HashMap<String, String> = HashMap::new();
    let subagents = load_t3_subagents(
        &conn,
        &latest_runs,
        &waiting_thread_ids,
        true,
        Some(SubagentSnapshotContext {
            pending: &pending_request_at,
            cutoff_24h: &cutoff_24h,
            cutoff_72h: &cutoff_72h,
            watermarks: &empty_watermarks,
        }),
    );

    // 3. Load threads (prefer V2, fallback to V1 projection_threads)
    let mut threads: Vec<T3ThreadEntry> = Vec::new();
    let mut soft_deleted_threads: usize = 0;
    let mut observed_models: HashSet<(String, String)> = HashSet::new();

    let v2_has_rows = table_exists(&conn, "orchestration_v2_projection_threads")
        && conn
            .query_row(
                "SELECT COUNT(*) FROM orchestration_v2_projection_threads",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0)
            > 0;

    if v2_has_rows {
        soft_deleted_threads = conn
            .query_row(
                "SELECT COUNT(*) FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0) as usize;

        let mut stmt = conn
            .prepare(
                "SELECT thread_id, project_id, title, default_provider, runtime_mode,
                        interaction_mode, created_at, updated_at, archived_at, payload_json
                 FROM orchestration_v2_projection_threads
                 WHERE deleted_at IS NULL
                 ORDER BY updated_at DESC",
            )
            .map_err(|e| format!("查询 T3 V2 会话失败: {e}"))?;

        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, Option<String>>(8).unwrap_or(None),
                    r.get::<_, String>(9).unwrap_or_default(),
                ))
            })
            .map_err(|e| format!("读取 T3 V2 会话行失败: {e}"))?;

        for row in rows.flatten() {
            let (
                thread_id,
                project_id,
                title,
                default_provider,
                runtime_mode,
                interaction_mode,
                created_at,
                updated_at,
                archived_at_col,
                payload_json,
            ) = row;
            let payload: Value = serde_json::from_str(&payload_json).unwrap_or(Value::Null);
            let branch = payload
                .get("branch")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let worktree_path = payload
                .get("worktreePath")
                .and_then(|v| v.as_str())
                .map(normalize_display_path);
            let pinned_at = payload
                .get("pinnedAt")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let settled_at = payload
                .get("settledAt")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let unsettled_at = payload
                .get("unsettledAt")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let archived_at = archived_at_col.or_else(|| {
                payload
                    .get("archivedAt")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            });
            let snoozed_until = payload
                .get("snoozedUntil")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let linked_pr_url = payload
                .get("linkedPullRequest")
                .and_then(|v| v.get("url"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());

            let model_sel = payload.get("modelSelection");
            let provider = model_sel
                .and_then(|m| m.get("instanceId").or_else(|| m.get("provider")))
                .and_then(|v| v.as_str())
                .unwrap_or(&default_provider)
                .to_string();
            let model = model_sel
                .and_then(|m| m.get("model"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            if let Some(ref m) = model {
                observed_models.insert((provider.clone(), m.clone()));
            }

            let latest_run = latest_runs.get(&thread_id);
            let latest_run_status = latest_run
                .map(|r| r.status.clone())
                .unwrap_or_else(|| "idle".to_string());
            let run_requested_at = latest_run.map(|r| r.requested_at.as_str()).unwrap_or("");
            let run_completed_at_raw = latest_run.map(|r| r.completed_at.as_str()).unwrap_or("");
            let is_settled = match (&settled_at, &unsettled_at) {
                (Some(s), Some(u)) if !s.is_empty() && !u.is_empty() => s > u,
                (Some(s), _) => !s.is_empty(),
                _ => false,
            };
            let is_snoozed = snoozed_until
                .as_deref()
                .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                .map(|dt| dt.with_timezone(&Utc) > now)
                .unwrap_or(false);
            let is_subagent =
                is_t3_subagent_thread(&thread_id, &payload, Some(&subagents.parents));
            let subagent_meta = subagents.by_child.get(&thread_id);
            let parent_thread_id = subagent_meta
                .map(|m| m.parent_thread_id.clone())
                .or_else(|| subagents.parents.get(&thread_id).cloned())
                .or_else(|| extract_t3_parent_thread_id(&payload));
            let subagent_origin = subagent_meta
                .and_then(|m| m.origin.clone())
                .or_else(|| {
                    if is_subagent && thread_id.starts_with("thread:delegated-task:") {
                        Some("app_owned".to_string())
                    } else if is_subagent {
                        Some("native".to_string())
                    } else {
                        None
                    }
                });
            let subagent_role = subagent_meta.and_then(|m| m.role.clone());
            let subagent_status = subagent_meta
                .map(|m| m.status.clone())
                .filter(|s| !s.is_empty());
            let summary = subagents.by_parent.get(&thread_id).filter(|_| !is_subagent);
            let active_subagent_count = summary.map_or(0, |s| s.active_subagent_count);
            let active_subagent_title =
                summary.and_then(|s| s.active_subagent_titles.first().cloned());
            let active_pt_hint = payload
                .get("activeProviderThreadId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty());
            let (pt_wait_count, pt_wait_title) = resolve_t3_awaited_background_tasks(
                &thread_id,
                active_pt_hint,
                &pt_ctx_by_id,
                &pt_ctx_latest_by_thread,
            );
            let (wf_wait_count, wf_wait_title) = active_workflow_waits
                .get(&thread_id)
                .cloned()
                .unwrap_or((0, None));
            let waiting_task_count = pt_wait_count + wf_wait_count;
            let waiting_task_title = pt_wait_title.or(wf_wait_title);
            let subagent_is_live = subagent_meta.is_some_and(|m| m.is_live);
            let is_running = is_live_t3_status(&latest_run_status)
                || subagent_is_live
                || active_subagent_count > 0
                || waiting_task_count > 0;

            let run_started_at = if !run_requested_at.is_empty() {
                Some(run_requested_at.to_string())
            } else {
                subagent_meta
                    .and_then(|m| m.started_at.clone())
                    .or_else(|| summary.and_then(|s| s.earliest_active_started_at.clone()))
            };
            let run_completed_at = if !run_completed_at_raw.is_empty() {
                Some(run_completed_at_raw.to_string())
            } else {
                subagent_meta.and_then(|m| m.completed_at.clone())
            };

            let has_pending_req = env.server_online
                && is_live_t3_status(&latest_run_status)
                && has_current_request(&pending_request_at, &thread_id, run_requested_at);
            let child_blocked = summary.is_some_and(|s| s.has_blocked_subagent);
            let failure_detail = latest_run
                .and_then(|r| failure_by_run_id.get(&r.run_id))
                .or_else(|| failure_by_thread_id.get(&thread_id));
            let is_archived_bool = archived_at.as_deref().map(|s| !s.is_empty()).unwrap_or(false);
            let (needs_attention, attention_reason) = if is_archived_bool || is_settled {
                (false, None)
            } else if has_pending_req {
                (true, Some("等待审批或回复".to_string()))
            } else if child_blocked {
                (true, Some("子智能体等待确认".to_string()))
            } else if latest_run_status == "failed" {
                let reason = failure_detail
                    .and_then(|d| {
                        if d.is_rate_limited {
                            Some(
                                d.message
                                    .clone()
                                    .unwrap_or_else(|| "触发限流或配额上限".to_string()),
                            )
                        } else {
                            d.message.clone()
                        }
                    })
                    .unwrap_or_else(|| "执行失败".to_string());
                (true, Some(reason))
            } else if let Some(child_fail) = summary.and_then(|s| s.failure.as_ref()) {
                let who = child_fail.title.as_deref().unwrap_or("子智能体");
                (true, Some(format!("{who} 执行异常（{}）", child_fail.status)))
            } else if latest_run_status == "interrupted" && updated_at >= cutoff_24h {
                (true, Some("运行已中断".to_string()))
            } else {
                (false, None)
            };

            let latest_summary = latest_summaries.get(&thread_id).cloned();

            let (project_title, workspace_root) = project_map
                .get(&project_id)
                .cloned()
                .unwrap_or_else(|| ("未知项目".to_string(), String::new()));

            let item_count = item_count_map.get(&thread_id).copied().unwrap_or(0);
            let idle_days = parse_iso_days_ago(&updated_at, now);
            let (active_provider_thread_id, context_used_tokens, context_max_tokens) =
                resolve_t3_thread_context(
                    &thread_id,
                    &provider,
                    active_pt_hint,
                    &pt_ctx_by_id,
                    &pt_ctx_latest_by_thread,
                );

            threads.push(T3ThreadEntry {
                thread_id,
                project_id,
                project_title,
                workspace_root,
                title,
                provider,
                model,
                runtime_mode,
                interaction_mode,
                latest_run_status,
                is_running,
                active_subagent_count,
                active_subagent_title,
                waiting_task_count,
                waiting_task_title,
                is_pinned: pinned_at.as_deref().map(|s| !s.is_empty()).unwrap_or(false),
                pinned_at,
                is_archived: is_archived_bool,
                archived_at,
                is_settled,
                settled_at,
                is_snoozed,
                snoozed_until,
                is_subagent,
                branch,
                worktree_path,
                item_count,
                idle_days,
                created_at,
                updated_at,
                linked_pr_url,
                active_provider_thread_id,
                context_used_tokens,
                context_max_tokens,
                parent_thread_id,
                subagent_origin,
                subagent_role,
                subagent_status,
                run_started_at,
                run_completed_at,
                needs_attention,
                attention_reason,
                latest_summary,
            });
        }

        // Synthesize read-only native subagent entries that exist only in
        // `orchestration_v2_projection_subagents` (no dedicated thread row), keeping live
        // or recent (24h) executions visible under their parent in the dispatch tree.
        let existing_ids: HashSet<String> = threads.iter().map(|t| t.thread_id.clone()).collect();
        #[allow(clippy::type_complexity)]
        let parent_lookup: HashMap<String, (String, String, String, String, Option<String>, Option<String>, Option<String>)> = threads
            .iter()
            .map(|t| {
                (
                    t.thread_id.clone(),
                    (
                        t.project_id.clone(),
                        t.project_title.clone(),
                        t.workspace_root.clone(),
                        t.provider.clone(),
                        t.model.clone(),
                        t.branch.clone(),
                        t.worktree_path.clone(),
                    ),
                )
            })
            .collect();
        let mut synthetic_seen: HashSet<String> = HashSet::new();
        for rec in &subagents.records {
            let tid = rec.synthetic_id.clone();
            if existing_ids.contains(&tid) || !synthetic_seen.insert(tid.clone()) {
                continue;
            }
            let recent_ts = rec
                .updated_at
                .as_deref()
                .or(rec.completed_at.as_deref())
                .or(rec.started_at.as_deref())
                .unwrap_or("");
            if !rec.is_live && recent_ts < cutoff_24h.as_str() {
                continue;
            }
            let Some((proj_id, proj_title, ws_root, prov, model, branch, wt_path)) =
                parent_lookup.get(&rec.parent_thread_id).cloned()
            else {
                continue;
            };
            let updated_at = if recent_ts.is_empty() {
                now.to_rfc3339()
            } else {
                recent_ts.to_string()
            };
            let created_at = rec
                .started_at
                .clone()
                .unwrap_or_else(|| updated_at.clone());
            let raw_status = if rec.status.trim().is_empty() {
                if rec.is_live {
                    "running".to_string()
                } else {
                    "completed".to_string()
                }
            } else {
                rec.status.clone()
            };
            let needs_attention = matches!(raw_status.as_str(), "failed" | "interrupted");
            let attention_reason = match raw_status.as_str() {
                "failed" => Some("子智能体执行失败".to_string()),
                "interrupted" => Some("子智能体已中断".to_string()),
                _ => None,
            };
            let origin = rec
                .origin
                .clone()
                .filter(|o| !o.is_empty())
                .unwrap_or_else(|| "native".to_string());
            let title = rec
                .title
                .clone()
                .or_else(|| rec.role.clone().map(|r| format!("子代理 · {r}")))
                .unwrap_or_else(|| "原生子智能体".to_string());
            threads.push(T3ThreadEntry {
                thread_id: tid,
                project_id: proj_id,
                project_title: proj_title,
                workspace_root: ws_root,
                title,
                provider: prov,
                model,
                runtime_mode: "read-only".to_string(),
                interaction_mode: "subagent".to_string(),
                latest_run_status: raw_status.clone(),
                is_running: rec.is_live,
                active_subagent_count: 0,
                active_subagent_title: None,
                waiting_task_count: 0,
                waiting_task_title: None,
                is_pinned: false,
                pinned_at: None,
                is_archived: false,
                archived_at: None,
                is_settled: false,
                settled_at: None,
                is_snoozed: false,
                snoozed_until: None,
                is_subagent: true,
                branch,
                worktree_path: wt_path,
                item_count: 0,
                idle_days: parse_iso_days_ago(&updated_at, now),
                created_at,
                updated_at,
                linked_pr_url: None,
                active_provider_thread_id: None,
                context_used_tokens: None,
                context_max_tokens: None,
                parent_thread_id: Some(rec.parent_thread_id.clone()),
                subagent_origin: Some(origin),
                subagent_role: rec.role.clone(),
                subagent_status: Some(raw_status),
                run_started_at: rec.started_at.clone(),
                run_completed_at: rec.completed_at.clone(),
                needs_attention,
                attention_reason,
                latest_summary: None,
            });
        }
    } else if table_exists(&conn, "projection_threads") {
        // Legacy V1 fallback
        soft_deleted_threads = conn
            .query_row(
                "SELECT COUNT(*) FROM projection_threads WHERE deleted_at IS NOT NULL",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0) as usize;

        if let Ok(mut stmt) = conn.prepare(
            "SELECT t.thread_id, t.project_id, t.title, t.branch, t.worktree_path,
                    t.created_at, t.updated_at, t.runtime_mode, t.interaction_mode,
                    t.model_selection_json, t.archived_at, t.settled_at, t.snoozed_until,
                    t.pinned_at, s.status, s.provider_name
             FROM projection_threads t
             LEFT JOIN projection_thread_sessions s ON s.thread_id = t.thread_id
             WHERE t.deleted_at IS NULL
             ORDER BY t.updated_at DESC",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3).unwrap_or(None),
                    r.get::<_, Option<String>>(4).unwrap_or(None),
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7).unwrap_or_else(|_| "full-access".to_string()),
                    r.get::<_, String>(8).unwrap_or_else(|_| "default".to_string()),
                    r.get::<_, Option<String>>(9).unwrap_or(None),
                    r.get::<_, Option<String>>(10).unwrap_or(None),
                    r.get::<_, Option<String>>(11).unwrap_or(None),
                    r.get::<_, Option<String>>(12).unwrap_or(None),
                    r.get::<_, Option<String>>(13).unwrap_or(None),
                    r.get::<_, Option<String>>(14).unwrap_or(None),
                    r.get::<_, Option<String>>(15).unwrap_or(None),
                ))
            }) {
                for row in rows.flatten() {
                    let (
                        thread_id,
                        project_id,
                        title,
                        branch,
                        worktree_path,
                        created_at,
                        updated_at,
                        runtime_mode,
                        interaction_mode,
                        model_json,
                        archived_at,
                        settled_at,
                        snoozed_until,
                        pinned_at,
                        sess_status,
                        sess_prov,
                    ) = row;
                    let (p_from_json, model) = extract_model_from_json(model_json.as_deref());
                    let provider = p_from_json
                        .or(sess_prov)
                        .unwrap_or_else(|| "unknown".to_string());
                    let latest_run_status = sess_status.unwrap_or_else(|| "idle".to_string());
                    let is_running = matches!(
                        latest_run_status.as_str(),
                        "running" | "preparing" | "starting" | "queued" | "waiting"
                    );
                    let (project_title, workspace_root) = project_map
                        .get(&project_id)
                        .cloned()
                        .unwrap_or_else(|| ("未知项目".to_string(), String::new()));
                    let idle_days = parse_iso_days_ago(&updated_at, now);

                    threads.push(T3ThreadEntry {
                        thread_id,
                        project_id,
                        project_title,
                        workspace_root,
                        title,
                        provider,
                        model,
                        runtime_mode,
                        interaction_mode,
                        latest_run_status,
                        is_running,
                        active_subagent_count: 0,
                        active_subagent_title: None,
                        waiting_task_count: 0,
                        waiting_task_title: None,
                        is_pinned: pinned_at.as_deref().map(|s| !s.is_empty()).unwrap_or(false),
                        pinned_at,
                        is_archived: archived_at
                            .as_deref()
                            .map(|s| !s.is_empty())
                            .unwrap_or(false),
                        archived_at,
                        is_settled: settled_at.as_deref().map(|s| !s.is_empty()).unwrap_or(false),
                        settled_at,
                        is_snoozed: snoozed_until.as_deref().map(|s| !s.is_empty()).unwrap_or(false),
                        snoozed_until,
                        is_subagent: false,
                        branch,
                        worktree_path: worktree_path.map(|w| normalize_display_path(&w)),
                        item_count: 0,
                        idle_days,
                        created_at,
                        updated_at,
                        linked_pr_url: None,
                        active_provider_thread_id: None,
                        context_used_tokens: None,
                        context_max_tokens: None,
                        parent_thread_id: None,
                        subagent_origin: None,
                        subagent_role: None,
                        subagent_status: None,
                        run_started_at: None,
                        run_completed_at: None,
                        needs_attention: false,
                        attention_reason: None,
                        latest_summary: None,
                    });
                }
            }
        }
    }

    // 4. Aggregate per-project thread counts
    let mut stats_by_proj: HashMap<String, (usize, usize, usize, usize)> = HashMap::new();
    let mut active_threads = 0usize;
    let mut archived_threads = 0usize;
    let mut settled_threads = 0usize;
    let mut running_threads = 0usize;
    let thread_ids: HashSet<_> = threads.iter().map(|t| t.thread_id.as_str()).collect();

    for t in &threads {
        if t.thread_id.starts_with("native-subagent:") {
            continue;
        }
        let entry = stats_by_proj.entry(t.project_id.clone()).or_insert((0, 0, 0, 0));
        entry.0 += 1;
        if t.is_archived {
            entry.2 += 1;
            archived_threads += 1;
        } else if t.is_settled {
            settled_threads += 1;
        } else {
            entry.1 += 1;
            active_threads += 1;
        }
        let represented_by_parent = t.is_subagent
            && subagents.parents.get(&t.thread_id)
                .is_some_and(|parent| thread_ids.contains(parent.as_str()));
        if t.is_running && !represented_by_parent {
            entry.3 += 1;
            running_threads += 1;
        }
    }

    for p in &mut projects {
        if let Some((total, active, arch, running)) = stats_by_proj.get(&p.project_id) {
            p.thread_count = *total;
            p.active_thread_count = *active;
            p.archived_thread_count = *arch;
            p.running_thread_count = *running;
        }
    }

    // 5. Compute unregistered AI PM projects
    let unregistered_projects: Vec<T3UnregisteredProject> = ai_pm_projects
        .iter()
        .filter(|p| !registered_path_keys.contains(&path_key(&p.path)))
        .map(|p| T3UnregisteredProject {
            ai_pm_project_id: p.id.clone(),
            name: p.display_name.clone().unwrap_or_else(|| p.folder_name.clone()),
            path: p.path.clone(),
            stage: p.stage.as_str().to_string(),
            path_exists: Path::new(&p.path).is_dir(),
        })
        .collect();

    // 6. Merge available models
    let mut available_models = load_model_manifest_options(&t3_home);
    let mut seen_models: HashSet<String> = available_models
        .iter()
        .map(|m| format!("{}::{}", m.provider, m.model))
        .collect();
    for (prov, model) in observed_models {
        let key = format!("{prov}::{model}");
        if seen_models.insert(key) {
            available_models.push(T3ModelOption {
                label: format!("{prov} / {model}"),
                provider: prov,
                model,
            });
        }
    }
    available_models.sort_by(|a, b| a.label.cmp(&b.label));

    let total_projects = projects.len();
    let total_threads = threads.len();

    Ok(T3Overview {
        env,
        projects,
        threads,
        unregistered_projects,
        available_models,
        total_projects,
        total_threads,
        active_threads,
        archived_threads,
        settled_threads,
        running_threads,
        soft_deleted_threads,
        fetched_at: now.to_rfc3339(),
    })
}

