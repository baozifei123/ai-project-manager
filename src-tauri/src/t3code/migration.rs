use super::*;
use crate::antigravity;
use crate::models::{normalize_display_path, path_key, ProjectRecord};
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use uuid::Uuid;
// ============================================================================
// 5. Cross-Tool Session Scanner & Smart Hybrid Migration
// ============================================================================

fn collect_existing_t3_provider_sessions(t3_home: &Path) -> HashSet<String> {
    let mut set = HashSet::new();
    let Ok(conn) = open_state_db_readonly(t3_home) else {
        return set;
    };
    if table_exists(&conn, "orchestration_v2_projection_provider_sessions") {
        if let Ok(mut stmt) =
            conn.prepare("SELECT provider_session_id FROM orchestration_v2_projection_provider_sessions")
        {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                for id in rows.flatten() {
                    set.insert(id);
                }
            }
        }
    }
    if table_exists(&conn, "projection_thread_sessions") {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT provider_session_id FROM projection_thread_sessions WHERE provider_session_id IS NOT NULL",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                for id in rows.flatten() {
                    set.insert(id);
                }
            }
        }
    }
    set
}

pub(super) fn extract_text_from_content(val: &Value) -> String {
    if let Some(s) = val.as_str() {
        return s.trim().to_string();
    }
    if let Some(arr) = val.as_array() {
        let mut parts = Vec::new();
        for item in arr {
            if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                let trimmed = t.trim();
                if !trimmed.is_empty() {
                    parts.push(trimmed.to_string());
                }
            } else if let Some(t) = item.get("input_text").and_then(|v| v.as_str()) {
                let trimmed = t.trim();
                if !trimmed.is_empty() {
                    parts.push(trimmed.to_string());
                }
            }
        }
        return parts.join("\n");
    }
    String::new()
}

pub(super) fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (i, ch) in s.chars().enumerate() {
        if i >= max_chars {
            out.push_str("...");
            break;
        }
        out.push(ch);
    }
    out
}

fn scan_claude_jsonl_sessions(
    home: &Path,
    existing_t3_sids: &HashSet<String>,
    t3_proj_by_key: &HashMap<String, (String, String)>,
) -> Vec<ExternalSessionItem> {
    let root = home.join(".claude").join("projects");
    if !root.is_dir() {
        return Vec::new();
    }

    let mut files: Vec<(PathBuf, i64)> = Vec::new();
    if let Ok(proj_dirs) = fs::read_dir(&root) {
        for pd in proj_dirs.flatten() {
            let p = pd.path();
            if !p.is_dir() {
                continue;
            }
            if let Ok(entries) = fs::read_dir(&p) {
                for entry in entries.flatten() {
                    let fp = entry.path();
                    if fp.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                        let mtime = entry
                            .metadata()
                            .and_then(|m| m.modified())
                            .ok()
                            .and_then(|st| st.duration_since(UNIX_EPOCH).ok())
                            .map(|d| d.as_secs() as i64)
                            .unwrap_or(0);
                        files.push((fp, mtime));
                    }
                }
            }
        }
    }

    files.sort_by_key(|f| std::cmp::Reverse(f.1));
    files.truncate(120);

    let mut out = Vec::new();
    for (fp, mtime) in files {
        let Ok(file) = File::open(&fp) else {
            continue;
        };
        let reader = BufReader::new(file);
        let mut session_id = fp
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();
        let mut cwd: Option<String> = None;
        let mut first_user: Option<String> = None;
        let mut last_msg: Option<String> = None;
        let mut turn_count = 0usize;

        for line in reader.lines().take(500).map_while(Result::ok) {
            let Ok(v) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if cwd.is_none() {
                if let Some(c) = v.get("cwd").and_then(|x| x.as_str()) {
                    if !c.trim().is_empty() {
                        cwd = Some(normalize_display_path(c));
                    }
                }
            }
            if let Some(sid) = v.get("sessionId").and_then(|x| x.as_str()) {
                if !sid.is_empty() {
                    session_id = sid.to_string();
                }
            }
            let kind = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
            if kind == "user" || kind == "assistant" {
                let text = v
                    .get("message")
                    .and_then(|m| m.get("content"))
                    .map(extract_text_from_content)
                    .unwrap_or_default();
                if !text.is_empty() {
                    turn_count += 1;
                    if kind == "user" && first_user.is_none() {
                        first_user = Some(truncate_chars(text.lines().next().unwrap_or(&text), 80));
                    }
                    last_msg = Some(truncate_chars(&text, 140));
                }
            }
        }

        if turn_count == 0 {
            continue;
        }
        let matched = cwd
            .as_deref()
            .and_then(|c| t3_proj_by_key.get(&path_key(c)));
        let updated_at = DateTime::<Utc>::from_timestamp(mtime, 0).map(|dt| dt.to_rfc3339());
        let title = first_user.unwrap_or_else(|| format!("Claude 会话 {}", &session_id[..session_id.len().min(8)]));

        out.push(ExternalSessionItem {
            uid: format!("claude:{session_id}"),
            source: "claude".to_string(),
            session_id: session_id.clone(),
            title,
            preview: last_msg.unwrap_or_default(),
            cwd,
            file_path: Some(normalize_display_path(&fp.to_string_lossy())),
            turn_count,
            updated_at,
            updated_ts: Some(mtime),
            already_in_t3: existing_t3_sids.contains(&session_id),
            matched_t3_project_id: matched.map(|(id, _)| id.clone()),
            matched_t3_project_title: matched.map(|(_, t)| t.clone()),
            native_resume_candidate: true,
        });
    }
    out
}

fn scan_codex_jsonl_sessions(
    home: &Path,
    existing_t3_sids: &HashSet<String>,
    t3_proj_by_key: &HashMap<String, (String, String)>,
) -> Vec<ExternalSessionItem> {
    let codex_home = std::env::var("CODEX_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| home.join(".codex"));
    let root = codex_home.join("sessions");
    if !root.is_dir() {
        return Vec::new();
    }

    let mut files: Vec<(PathBuf, i64)> = Vec::new();
    let mut stack = vec![root];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                stack.push(p);
            } else if p.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                let mtime = entry
                    .metadata()
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|st| st.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_secs() as i64)
                    .unwrap_or(0);
                files.push((p, mtime));
            }
        }
    }

    files.sort_by_key(|f| std::cmp::Reverse(f.1));
    files.truncate(120);

    let mut out = Vec::new();
    for (fp, mtime) in files {
        let Ok(file) = File::open(&fp) else {
            continue;
        };
        let reader = BufReader::new(file);
        let mut session_id = fp
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();
        let mut cwd: Option<String> = None;
        let mut first_user: Option<String> = None;
        let mut last_msg: Option<String> = None;
        let mut turn_count = 0usize;

        for line in reader.lines().take(500).map_while(Result::ok) {
            let Ok(v) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let kind = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
            if kind == "session_meta" {
                if let Some(payload) = v.get("payload") {
                    if let Some(id) = payload.get("id").and_then(|x| x.as_str()) {
                        session_id = id.to_string();
                    }
                    if let Some(c) = payload.get("cwd").and_then(|x| x.as_str()) {
                        if !c.trim().is_empty() {
                            cwd = Some(normalize_display_path(c));
                        }
                    }
                }
            } else if kind == "response_item" || kind == "event_msg" {
                let payload = v.get("payload").unwrap_or(&Value::Null);
                let role = payload.get("role").and_then(|x| x.as_str()).unwrap_or("");
                let text = payload
                    .get("content")
                    .map(extract_text_from_content)
                    .or_else(|| {
                        payload
                            .get("message")
                            .and_then(|m| m.as_str())
                            .map(|s| s.to_string())
                    })
                    .unwrap_or_default();
                if !text.is_empty() && (role == "user" || role == "assistant" || kind == "event_msg")
                {
                    turn_count += 1;
                    if first_user.is_none() {
                        first_user = Some(truncate_chars(text.lines().next().unwrap_or(&text), 80));
                    }
                    last_msg = Some(truncate_chars(&text, 140));
                }
            }
        }

        if turn_count == 0 {
            continue;
        }
        let matched = cwd
            .as_deref()
            .and_then(|c| t3_proj_by_key.get(&path_key(c)));
        let updated_at = DateTime::<Utc>::from_timestamp(mtime, 0).map(|dt| dt.to_rfc3339());
        let title = first_user
            .unwrap_or_else(|| format!("Codex 会话 {}", &session_id[..session_id.len().min(8)]));

        out.push(ExternalSessionItem {
            uid: format!("codex:{session_id}"),
            source: "codex".to_string(),
            session_id: session_id.clone(),
            title,
            preview: last_msg.unwrap_or_default(),
            cwd,
            file_path: Some(normalize_display_path(&fp.to_string_lossy())),
            turn_count,
            updated_at,
            updated_ts: Some(mtime),
            already_in_t3: existing_t3_sids.contains(&session_id),
            matched_t3_project_id: matched.map(|(id, _)| id.clone()),
            matched_t3_project_title: matched.map(|(_, t)| t.clone()),
            native_resume_candidate: true,
        });
    }
    out
}

pub fn scan_external_sessions_for_t3(
    home_override: Option<&str>,
    ai_pm_projects: &[ProjectRecord],
) -> Result<Vec<ExternalSessionItem>, String> {
    let t3_home = resolve_t3_home(home_override);
    let overview = get_t3_overview(home_override, ai_pm_projects)?;
    let existing_t3_sids = collect_existing_t3_provider_sessions(&t3_home);
    let t3_proj_by_key: HashMap<String, (String, String)> = overview
        .projects
        .iter()
        .map(|p| {
            (
                path_key(&p.workspace_root),
                (p.project_id.clone(), p.title.clone()),
            )
        })
        .collect();

    let Some(home) = dirs::home_dir() else {
        return Ok(Vec::new());
    };

    let mut all = Vec::new();
    all.extend(scan_claude_jsonl_sessions(
        &home,
        &existing_t3_sids,
        &t3_proj_by_key,
    ));
    all.extend(scan_codex_jsonl_sessions(
        &home,
        &existing_t3_sids,
        &t3_proj_by_key,
    ));

    // Reuse existing Antigravity session discovery
    for agy in antigravity::list_agy_sessions(true) {
        let cwd = agy
            .cwd
            .clone()
            .or_else(|| agy.workspaces.first().cloned())
            .map(|c| normalize_display_path(&c));
        let matched = cwd
            .as_deref()
            .and_then(|c| t3_proj_by_key.get(&path_key(c)));
        all.push(ExternalSessionItem {
            uid: format!("antigravity:{}", agy.id),
            source: "antigravity".to_string(),
            session_id: agy.id.clone(),
            title: agy.name,
            preview: agy.preview,
            cwd,
            file_path: None,
            turn_count: agy.step_count as usize,
            updated_at: agy.updated_at,
            updated_ts: agy.updated_ts,
            already_in_t3: existing_t3_sids.contains(&agy.id),
            matched_t3_project_id: matched.map(|(id, _)| id.clone()),
            matched_t3_project_title: matched.map(|(_, t)| t.clone()),
            native_resume_candidate: false,
        });
    }

    all.sort_by_key(|a| std::cmp::Reverse(a.updated_ts.unwrap_or(0)));
    Ok(all)
}

fn extract_recent_turns_from_jsonl(file_path: &Path, source: &str, max_turns: usize) -> Vec<(String, String)> {
    let Ok(file) = File::open(file_path) else {
        return Vec::new();
    };
    let reader = BufReader::new(file);
    let mut turns: Vec<(String, String)> = Vec::new();

    for line in reader.lines().map_while(Result::ok) {
        let Ok(v) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if source == "claude" {
            let kind = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
            if kind == "user" || kind == "assistant" {
                let text = v
                    .get("message")
                    .and_then(|m| m.get("content"))
                    .map(extract_text_from_content)
                    .unwrap_or_default();
                if !text.is_empty() {
                    turns.push((kind.to_string(), truncate_chars(&text, 600)));
                }
            }
        } else if source == "codex" {
            let kind = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
            if kind == "response_item" {
                let payload = v.get("payload").unwrap_or(&Value::Null);
                let role = payload.get("role").and_then(|x| x.as_str()).unwrap_or("");
                if role == "user" || role == "assistant" {
                    let text = payload
                        .get("content")
                        .map(extract_text_from_content)
                        .unwrap_or_default();
                    if !text.is_empty() {
                        turns.push((role.to_string(), truncate_chars(&text, 600)));
                    }
                }
            }
        }
    }

    let keep = max_turns.clamp(1, 30);
    if turns.len() > keep {
        turns.split_off(turns.len() - keep)
    } else {
        turns
    }
}

pub fn build_handoff_markdown(
    item: &ExternalSessionItem,
    recent_turns: &[(String, String)],
) -> String {
    let mut md = String::new();
    md.push_str("# 历史会话交接上下文（由 AI 项目管理器导入）\n\n");
    md.push_str(&format!("- **来源工具**：`{}`\n", item.source));
    md.push_str(&format!("- **原会话 ID**：`{}`\n", item.session_id));
    md.push_str(&format!("- **原会话标题**：{}\n", item.title));
    if let Some(ref cwd) = item.cwd {
        md.push_str(&format!("- **原工作目录**：`{cwd}`\n"));
    }
    if let Some(ref ts) = item.updated_at {
        md.push_str(&format!("- **最后活跃时间**：{ts}\n"));
    }
    md.push_str("\n## 最近核心对话摘录\n\n");
    if recent_turns.is_empty() {
        if !item.preview.trim().is_empty() {
            md.push_str(&format!("> {}\n\n", item.preview.trim()));
        } else {
            md.push_str("_（无详细消息摘录，请基于工作目录继续）_\n\n");
        }
    } else {
        for (idx, (role, content)) in recent_turns.iter().enumerate() {
            let role_label = if role == "user" { "用户" } else { "助手" };
            md.push_str(&format!("### {}. {}\n{}\n\n", idx + 1, role_label, content));
        }
    }
    md.push_str("---\n请先确认已理解上述交接背景，简要总结当前进度，然后等待我发出下一步指令。\n");
    md
}

pub fn plan_t3_session_migration(
    req: &T3MigrationPlanRequest,
    ai_pm_projects: &[ProjectRecord],
) -> Result<Vec<T3MigrationPlanItem>, String> {
    if req.session_uids.is_empty() {
        return Err("请至少选择一条外部会话进行迁移规划".to_string());
    }
    let all = scan_external_sessions_for_t3(req.home_override.as_deref(), ai_pm_projects)?;
    let by_uid: HashMap<String, ExternalSessionItem> =
        all.into_iter().map(|s| (s.uid.clone(), s)).collect();

    let mut plan = Vec::new();
    for uid in &req.session_uids {
        let Some(item) = by_uid.get(uid) else {
            continue;
        };
        let turns = item
            .file_path
            .as_deref()
            .map(|fp| extract_recent_turns_from_jsonl(Path::new(fp), &item.source, req.max_turns))
            .unwrap_or_default();
        let handoff_markdown = build_handoff_markdown(item, &turns);
        let char_count = handoff_markdown.chars().count();

        let (strategy, strategy_reason) = if !req.prefer_handoff_only && item.native_resume_candidate
        {
            (
                "native_resume_or_handoff".to_string(),
                format!(
                    "优先尝试通过 T3 RPC 关联原 {} 会话；若当前 T3 版本不支持直挂，则自动降级为结构化交接上下文导入",
                    item.source
                ),
            )
        } else {
            (
                "structured_handoff".to_string(),
                "通过官方通道在目标 T3 项目新建会话并注入精简交接上下文（零 SQLite 风险）".to_string(),
            )
        };

        let target_project_title = item
            .matched_t3_project_title
            .clone()
            .unwrap_or_else(|| {
                item.cwd
                    .as_deref()
                    .and_then(|c| Path::new(c).file_name().and_then(|s| s.to_str()))
                    .map(|s| format!("{s}（将自动创建项目）"))
                    .unwrap_or_else(|| "无工作目录（无法自动匹配）".to_string())
            });

        plan.push(T3MigrationPlanItem {
            uid: item.uid.clone(),
            source: item.source.clone(),
            session_id: item.session_id.clone(),
            title: item.title.clone(),
            cwd: item.cwd.clone(),
            target_project_id: item.matched_t3_project_id.clone(),
            target_project_title,
            will_create_project: item.matched_t3_project_id.is_none()
                && item.cwd.as_deref().map(|c| Path::new(c).is_dir()).unwrap_or(false),
            already_in_t3: item.already_in_t3,
            strategy,
            strategy_reason,
            handoff_markdown,
            char_count,
        });
    }
    Ok(plan)
}

pub fn execute_t3_session_migration(
    app: Option<&tauri::AppHandle>,
    req: &T3MigrationExecuteRequest,
    ai_pm_projects: &[ProjectRecord],
) -> Result<T3BatchActionReport, String> {
    if req.items.is_empty() {
        return Err("迁移清单为空".to_string());
    }

    let t3_home = resolve_t3_home(req.home_override.as_deref());
    let overview = get_t3_overview(req.home_override.as_deref(), ai_pm_projects)?;
    let existing_sids = collect_existing_t3_provider_sessions(&t3_home);

    let mut proj_id_by_key: HashMap<String, String> = overview
        .projects
        .iter()
        .map(|p| (path_key(&p.workspace_root), p.project_id.clone()))
        .collect();

    let op_id = Uuid::new_v4().to_string();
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
        let label = format!("[{}] {}", item.source, item.title);

        if req.skip_already_in_t3 && existing_sids.contains(&item.session_id) {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: item.uid.clone(),
                label,
                status: "skipped".to_string(),
                detail: "该会话已存在于 T3 Code 中".to_string(),
            });
            continue;
        }

        // Resolve target project
        let mut target_pid = item.target_project_id.clone();
        if target_pid.is_none() {
            if let Some(ref cwd) = item.cwd {
                if let Some(existing_pid) = proj_id_by_key.get(&path_key(cwd)) {
                    target_pid = Some(existing_pid.clone());
                }
            }
        }

        let needs_create_proj = target_pid.is_none();
        if needs_create_proj {
            let can_create = req.auto_create_missing_projects
                && item
                    .cwd
                    .as_deref()
                    .map(|c| Path::new(c).is_dir())
                    .unwrap_or(false);
            if !can_create {
                skipped += 1;
                items.push(T3BatchItemOutcome {
                    id: item.uid.clone(),
                    label,
                    status: "skipped".to_string(),
                    detail: "未匹配到 T3 项目且无法自动创建（目录缺失或未开启自动创建）".to_string(),
                });
                continue;
            }
        }

        if req.dry_run {
            succeeded += 1;
            items.push(T3BatchItemOutcome {
                id: item.uid.clone(),
                label,
                status: "ok".to_string(),
                detail: if needs_create_proj {
                    "将自动注册项目并导入会话".to_string()
                } else {
                    format!("将按 {} 策略导入到目标 T3 项目", item.strategy)
                },
            });
            continue;
        }

        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: "migration:import".to_string(),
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

        let cli_ref = cli.as_ref().unwrap();
        let project_target_arg: String = if let Some(pid) = target_pid {
            pid
        } else {
            let cwd = item.cwd.as_deref().unwrap();
            let add_out = run_t3_cli_raw(
                cli_ref,
                &t3_home,
                &["project", "add", "--base-dir", &home_str, cwd],
                None,
            );
            match add_out {
                Ok(out) if out.status.success() => {
                    // Refresh mapping by using cwd directly (t3 thread start accepts project id or path!)
                    proj_id_by_key.insert(path_key(cwd), cwd.to_string());
                    cwd.to_string()
                }
                Ok(out) => {
                    failed += 1;
                    items.push(T3BatchItemOutcome {
                        id: item.uid.clone(),
                        label,
                        status: "failed".to_string(),
                        detail: format!(
                            "自动创建 T3 项目失败：{}",
                            String::from_utf8_lossy(&out.stderr).trim()
                        ),
                    });
                    continue;
                }
                Err(e) => {
                    failed += 1;
                    items.push(T3BatchItemOutcome {
                        id: item.uid.clone(),
                        label,
                        status: "failed".to_string(),
                        detail: format!("自动创建 T3 项目失败：{e}"),
                    });
                    continue;
                }
            }
        };

        // Start T3 thread via official CLI with structured handoff context (and note native resume attempt if chosen)
        let thread_title = format!("[迁移:{}] {}", item.source, truncate_chars(&item.title, 64));
        let mut args: Vec<String> = vec![
            "thread".into(),
            "start".into(),
            "--base-dir".into(),
            home_str.clone(),
            "--title".into(),
            thread_title,
            "--json".into(),
        ];
        if let (Some(prov), Some(model)) = (
            req.provider.as_deref().map(str::trim).filter(|s| !s.is_empty()),
            req.model.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        ) {
            args.push("--provider".into());
            args.push(prov.to_string());
            args.push("--model".into());
            args.push(model.to_string());
        }
        args.push(project_target_arg);
        args.push("-".into());

        let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
        match run_t3_cli_raw(cli_ref, &t3_home, &arg_refs, Some(&item.handoff_markdown)) {
            Ok(out) if out.status.success() => {
                let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
                let new_tid = serde_json::from_str::<Value>(&stdout)
                    .ok()
                    .and_then(|v| {
                        v.get("threadId")
                            .or_else(|| v.get("id"))
                            .and_then(|x| x.as_str())
                            .map(|s| s.to_string())
                    })
                    .unwrap_or_else(|| "已创建".to_string());
                succeeded += 1;
                items.push(T3BatchItemOutcome {
                    id: item.uid.clone(),
                    label,
                    status: "ok".to_string(),
                    detail: format!("已通过结构化交接上下文导入（新会话 {new_tid}）"),
                });
            }
            Ok(out) => {
                failed += 1;
                let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                items.push(T3BatchItemOutcome {
                    id: item.uid.clone(),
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
                    id: item.uid.clone(),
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
                kind: "migration:import".to_string(),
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
        format!("预演结果：将迁移 {succeeded} 条会话，跳过 {skipped} 条")
    } else if cancelled {
        format!("迁移已中止：成功 {succeeded}，跳过 {skipped}，失败 {failed}")
    } else {
        format!("迁移完成：成功 {succeeded}，跳过 {skipped}，失败 {failed}")
    };

    Ok(T3BatchActionReport {
        op_id,
        action: "migrate_sessions".to_string(),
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
// 6. Read-Only Thread Preview & Native Official `agentSessions.import`
// ============================================================================

pub fn get_t3_thread_preview(
    home_override: Option<&str>,
    thread_id: &str,
    limit: usize,
) -> Result<T3ThreadPreview, String> {
    let t3_home = resolve_t3_home(home_override);
    let conn = open_state_db_readonly(&t3_home)?;
    let max_rows = limit.clamp(2, 40) as i64;

    let (title, project_id): (String, String) = if table_exists(&conn, "orchestration_v2_projection_threads") {
        conn.query_row(
            "SELECT title, project_id FROM orchestration_v2_projection_threads WHERE thread_id = ?1",
            [thread_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap_or_else(|_| ("未知会话".to_string(), String::new()))
    } else {
        ("未知会话".to_string(), String::new())
    };

    let (project_title, workspace_root): (String, String) = if !project_id.is_empty()
        && table_exists(&conn, "projection_projects")
    {
        conn.query_row(
            "SELECT title, workspace_root FROM projection_projects WHERE project_id = ?1",
            [&project_id],
            |r| Ok((r.get(0)?, normalize_display_path(&r.get::<_, String>(1)?))),
        )
        .unwrap_or_else(|_| ("未知项目".to_string(), String::new()))
    } else {
        ("未知项目".to_string(), String::new())
    };

    let mut messages: Vec<T3ThreadMessagePreview> = Vec::new();
    let mut total_messages: usize = 0;

    if table_exists(&conn, "orchestration_v2_projection_messages") {
        total_messages = conn
            .query_row(
                "SELECT COUNT(*) FROM orchestration_v2_projection_messages WHERE thread_id = ?1",
                [thread_id],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0) as usize;

        if let Ok(mut stmt) = conn.prepare(
            "SELECT message_id, role, created_at, payload_json
             FROM orchestration_v2_projection_messages
             WHERE thread_id = ?1
             ORDER BY created_at DESC
             LIMIT ?2",
        ) {
            if let Ok(rows) = stmt.query_map(rusqlite::params![thread_id, max_rows], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3).unwrap_or_default(),
                ))
            }) {
                for (mid, role, created_at, pj) in rows.flatten() {
                    let text = serde_json::from_str::<Value>(&pj)
                        .ok()
                        .and_then(|v| {
                            v.get("text")
                                .and_then(|t| t.as_str())
                                .map(|s| s.to_string())
                                .or_else(|| v.get("content").map(extract_text_from_content))
                        })
                        .unwrap_or_default();
                    if !text.trim().is_empty() {
                        messages.push(T3ThreadMessagePreview {
                            message_id: mid,
                            role,
                            text: truncate_chars(text.trim(), 1200),
                            created_at,
                        });
                    }
                }
            }
        }
    } else if table_exists(&conn, "projection_thread_messages") {
        total_messages = conn
            .query_row(
                "SELECT COUNT(*) FROM projection_thread_messages WHERE thread_id = ?1",
                [thread_id],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0) as usize;

        if let Ok(mut stmt) = conn.prepare(
            "SELECT message_id, role, text, created_at
             FROM projection_thread_messages
             WHERE thread_id = ?1
             ORDER BY created_at DESC
             LIMIT ?2",
        ) {
            if let Ok(rows) = stmt.query_map(rusqlite::params![thread_id, max_rows], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            }) {
                for (mid, role, text, created_at) in rows.flatten() {
                    if !text.trim().is_empty() {
                        messages.push(T3ThreadMessagePreview {
                            message_id: mid,
                            role,
                            text: truncate_chars(text.trim(), 1200),
                            created_at,
                        });
                    }
                }
            }
        }
    }

    messages.reverse();

    Ok(T3ThreadPreview {
        thread_id: thread_id.to_string(),
        title,
        project_title,
        workspace_root,
        total_messages,
        messages,
    })
}

pub fn scan_t3_native_import_candidates(
    home_override: Option<&str>,
) -> Result<Vec<T3NativeImportCandidate>, String> {
    let t3_home = resolve_t3_home(home_override);
    let mut rpc = T3RpcSession::connect(&t3_home)?;
    let val = rpc.call_raw("agentSessions.scan", json!({}))?;
    let arr = val
        .get("candidates")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(path) = item.get("path").and_then(|v| v.as_str()) else {
            continue;
        };
        let title = item
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or(path)
            .to_string();
        let project_id = item
            .get("projectId")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let sources = item
            .get("sources")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        let thread_count = item
            .get("threadCount")
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as usize;
        let last_active_at = item
            .get("lastActiveAt")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let already_imported = item
            .get("alreadyImported")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        out.push(T3NativeImportCandidate {
            path: normalize_display_path(path),
            title,
            project_id,
            sources,
            thread_count,
            last_active_at,
            already_imported,
        });
    }
    Ok(out)
}

pub fn run_t3_native_project_import(
    app: Option<&tauri::AppHandle>,
    req: &T3NativeImportRequest,
    ai_pm_projects: &[ProjectRecord],
) -> Result<T3BatchActionReport, String> {
    if req.targets.is_empty() {
        return Err("请至少选择一个待原生导入的项目".to_string());
    }
    let t3_home = resolve_t3_home(req.home_override.as_deref());
    let overview = get_t3_overview(req.home_override.as_deref(), ai_pm_projects)?;
    let mut proj_id_by_key: HashMap<String, String> = overview
        .projects
        .iter()
        .map(|p| (path_key(&p.workspace_root), p.project_id.clone()))
        .collect();

    let op_id = Uuid::new_v4().to_string();
    let total = req.targets.len();

    let mut rpc = if !req.dry_run {
        reset_cancel_flag();
        Some(T3RpcSession::connect(&t3_home)?)
    } else {
        None
    };

    let mut items = Vec::with_capacity(total);
    let mut succeeded = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;
    let mut cancelled = false;

    for (idx, target) in req.targets.iter().enumerate() {
        if !req.dry_run && is_cancelled() {
            cancelled = true;
            break;
        }
        let norm_path = normalize_display_path(&target.path);
        let label = target
            .title
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| norm_path.clone());

        let mut pid = target
            .project_id
            .clone()
            .or_else(|| proj_id_by_key.get(&path_key(&norm_path)).cloned());

        if pid.is_none() && (!req.auto_create_missing_projects || !Path::new(&norm_path).is_dir()) {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: norm_path,
                label,
                status: "skipped".to_string(),
                detail: "尚未在 T3 Code 注册且未启用自动创建或目录不存在".to_string(),
            });
            continue;
        }

        if req.dry_run {
            succeeded += 1;
            items.push(T3BatchItemOutcome {
                id: norm_path,
                label,
                status: "ok".to_string(),
                detail: if pid.is_some() {
                    "将调用 T3 官方 agentSessions.import 原生导入该项目外部会话（零 Token）".to_string()
                } else {
                    "将先自动注册 T3 项目，再调用官方 agentSessions.import 原生导入".to_string()
                },
            });
            continue;
        }

        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: "migration:native_import".to_string(),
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

        let sess = rpc.as_mut().unwrap();
        if pid.is_none() {
            let new_pid = Uuid::new_v4().to_string();
            let create_payload = json!({
                "type": "project.create",
                "projectId": new_pid,
                "title": label,
                "workspaceRoot": norm_path
            });
            match sess.mutate_project(create_payload) {
                Ok(created_val) => {
                    let resolved_id = created_val
                        .get("id")
                        .or_else(|| created_val.get("projectId"))
                        .and_then(|v| v.as_str())
                        .unwrap_or(&new_pid)
                        .to_string();
                    proj_id_by_key.insert(path_key(&norm_path), resolved_id.clone());
                    pid = Some(resolved_id);
                }
                Err(e) => {
                    failed += 1;
                    items.push(T3BatchItemOutcome {
                        id: norm_path,
                        label,
                        status: "failed".to_string(),
                        detail: format!("自动创建 T3 项目失败：{e}"),
                    });
                    continue;
                }
            }
        }

        let target_pid = pid.unwrap();
        let import_payload = json!({
            "projectId": target_pid,
            "expectedWorkspaceRoot": norm_path
        });
        match sess.call_raw("agentSessions.import", import_payload) {
            Ok(res_val) => {
                let imported = res_val
                    .get("importedCount")
                    .or_else(|| res_val.get("imported"))
                    .and_then(|v| v.as_u64());
                let detail = if let Some(n) = imported {
                    format!("原生导入成功（导入 {n} 条会话）")
                } else {
                    "官方原生导入成功".to_string()
                };
                succeeded += 1;
                items.push(T3BatchItemOutcome {
                    id: target_pid,
                    label,
                    status: "ok".to_string(),
                    detail,
                });
            }
            Err(e) => {
                failed += 1;
                items.push(T3BatchItemOutcome {
                    id: target_pid,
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
                kind: "migration:native_import".to_string(),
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
        format!("预演结果：将原生导入 {succeeded} 个项目的外部会话，跳过 {skipped} 个")
    } else {
        format!("官方原生导入完成：成功 {succeeded}，跳过 {skipped}，失败 {failed}")
    };

    Ok(T3BatchActionReport {
        op_id,
        action: "native_import".to_string(),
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

