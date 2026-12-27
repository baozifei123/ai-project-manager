use super::cli::{
    current_backoff_status, format_orca_session_address, normalize_orca_session_id,
    resolve_orca_cli, run_orca_action_json, run_orca_read_json, validate_cli_token,
    validate_surface, validate_worktree_selector,
};
use super::overview::{
    fetch_orca_repos, invalidate_orca_caches, invalidate_orca_overview_cache, normalize_ts_secs,
    truncate_chars,
};
use super::types::{
    OrcaAgentTranscript, OrcaCliStatus, OrcaFocusRequest, OrcaFocusResult, OrcaInstalledAgent,
    OrcaLaunchRequest, OrcaLaunchResult, OrcaSearchHit, OrcaSearchResult, OrcaSendResult,
    OrcaSyncProjectsReport, OrcaSyncProjectsRequest, OrcaTranscriptMessage,
};
use crate::db::Database;
use crate::models::{path_key, AppSettings, ProjectRecord, SessionSummaryExtract};
use serde_json::Value;

pub fn get_orca_status(cli_path_override: Option<&str>) -> OrcaCliStatus {
    let Some(resolved) = resolve_orca_cli(cli_path_override) else {
        return OrcaCliStatus {
            available: false,
            online: false,
            resolved_path: None,
            source: "missing".into(),
            runtime_id: None,
            app_running: false,
            graph_state: None,
            error: Some("未检测到 orca CLI".into()),
            backoff_until_ts: None,
        };
    };

    let resolved_str = resolved.path.to_string_lossy().to_string();
    let args = vec!["status".into(), "--json".into()];
    // Explicit status check bypasses backoff so user-triggered health checks report live truth.
    match super::cli::run_orca_json_with_timeout(
        cli_path_override,
        &args,
        super::ORCA_READ_TIMEOUT_MS,
        true,
    ) {
        Ok(env) => {
            let app_running = env
                .result
                .get("app")
                .and_then(|a| a.get("running"))
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let graph_state = env
                .result
                .get("graph")
                .and_then(|g| g.get("state"))
                .and_then(Value::as_str)
                .map(str::to_string);
            OrcaCliStatus {
                available: true,
                online: app_running,
                resolved_path: Some(resolved_str),
                source: resolved.source.into(),
                runtime_id: env.runtime_id,
                app_running,
                graph_state,
                error: None,
                backoff_until_ts: None,
            }
        }
        Err(err) => {
            let backoff_until_ts = current_backoff_status().map(|(ts, _)| ts);
            OrcaCliStatus {
                available: true,
                online: false,
                resolved_path: Some(resolved_str),
                source: resolved.source.into(),
                runtime_id: None,
                app_running: false,
                graph_state: None,
                error: Some(err.to_string()),
                backoff_until_ts,
            }
        }
    }
}

pub fn list_orca_installed_agents(
    cli_path_override: Option<&str>,
) -> Result<Vec<OrcaInstalledAgent>, String> {
    let args = vec!["agent".into(), "installed".into(), "--json".into()];
    let env = run_orca_read_json(cli_path_override, &args).map_err(|e| e.to_string())?;
    let Some(arr) = env.result.get("agents").and_then(Value::as_array) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(id) = item.get("id").and_then(Value::as_str) else {
            continue;
        };
        let name = item
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(id)
            .to_string();
        let is_default = item
            .get("default")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        out.push(OrcaInstalledAgent {
            id: id.to_string(),
            name,
            is_default,
        });
    }
    Ok(out)
}

pub fn read_orca_agent_messages(
    db: Option<&Database>,
    cli_path_override: Option<&str>,
    session_id: &str,
    limit: Option<usize>,
) -> Result<OrcaAgentTranscript, String> {
    let norm_id = normalize_orca_session_id(session_id).map_err(|e| e.to_string())?;
    let addr = format_orca_session_address(&norm_id).map_err(|e| e.to_string())?;
    let lim = limit.unwrap_or(20).clamp(1, 100);
    let args = vec![
        "agent".into(),
        "read".into(),
        addr,
        "--limit".into(),
        lim.to_string(),
        "--json".into(),
    ];

    match run_orca_read_json(cli_path_override, &args) {
        Ok(env) => {
            let transcript = parse_agent_read_result(&norm_id, &env.result);
            if let Some(database) = db {
                let excerpt = build_compact_excerpt(&transcript.messages);
                if !excerpt.is_empty() {
                    let _ = crate::telemetry::update_orca_session_cached_excerpt(
                        database, &norm_id, &excerpt,
                    );
                }
            }
            Ok(transcript)
        }
        Err(err) => {
            // Offline graceful fallback to ULTE cached snapshot
            if let Some(database) = db {
                if let Ok(Some(row)) = crate::telemetry::read_orca_session_by_id(database, &norm_id)
                {
                    let mut messages = Vec::new();
                    if !row.prompt.trim().is_empty() {
                        messages.push(OrcaTranscriptMessage {
                            kind: "message".into(),
                            role: "user".into(),
                            text: row.prompt.clone(),
                        });
                    }
                    if !row.last_assistant_message.trim().is_empty() {
                        messages.push(OrcaTranscriptMessage {
                            kind: "message".into(),
                            role: "assistant".into(),
                            text: row.last_assistant_message.clone(),
                        });
                    }
                    let fallback = if !row.cached_excerpt.trim().is_empty() {
                        Some(row.cached_excerpt)
                    } else if !row.last_assistant_message.trim().is_empty() {
                        Some(row.last_assistant_message)
                    } else {
                        None
                    };
                    return Ok(OrcaAgentTranscript {
                        orca_session_id: norm_id,
                        kind: row.kind,
                        sub_agent: row.sub_agent,
                        state: Some(row.state),
                        limited: false,
                        online: false,
                        messages,
                        fallback_excerpt: fallback,
                    });
                }
            }
            Err(err.to_string())
        }
    }
}

pub(crate) fn parse_agent_read_result(session_id: &str, result: &Value) -> OrcaAgentTranscript {
    let kind = result
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("chat")
        .to_string();
    let sub_agent = result
        .get("agent")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_string();
    let state = result
        .get("state")
        .and_then(Value::as_str)
        .map(str::to_string);
    let limited = result
        .get("limited")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut messages = Vec::new();
    if let Some(entries) = result.get("entries").and_then(Value::as_array) {
        for entry in entries {
            let text = entry
                .get("text")
                .or_else(|| entry.get("content"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if text.is_empty() {
                continue;
            }
            let role = entry
                .get("role")
                .and_then(Value::as_str)
                .unwrap_or("assistant")
                .to_string();
            let ekind = entry
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("message")
                .to_string();
            messages.push(OrcaTranscriptMessage {
                kind: ekind,
                role,
                text: text.to_string(),
            });
        }
    }
    OrcaAgentTranscript {
        orca_session_id: session_id.to_string(),
        kind,
        sub_agent,
        state,
        limited,
        online: true,
        messages,
        fallback_excerpt: None,
    }
}

fn build_compact_excerpt(messages: &[OrcaTranscriptMessage]) -> String {
    let mut parts = Vec::new();
    let start = messages.len().saturating_sub(6);
    for m in &messages[start..] {
        let prefix = if m.role == "user" { "U" } else { "A" };
        parts.push(format!("{prefix}: {}", truncate_chars(&m.text, 280)));
    }
    truncate_chars(&parts.join("\n"), 1800)
}

pub fn send_orca_agent_message(
    cli_path_override: Option<&str>,
    session_id: &str,
    text: &str,
    now: bool,
) -> Result<OrcaSendResult, String> {
    let norm_id = normalize_orca_session_id(session_id).map_err(|e| e.to_string())?;
    let addr = format_orca_session_address(&norm_id).map_err(|e| e.to_string())?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("发送内容不能为空".into());
    }

    let mut args = vec![
        "agent".into(),
        "send".into(),
        "--id".into(),
        addr,
        "--text".into(),
        trimmed.to_string(),
        "--json".into(),
    ];
    if now {
        args.push("--now".into());
    }

    let env = run_orca_action_json(cli_path_override, &args).map_err(|e| e.to_string())?;
    invalidate_orca_overview_cache();

    let request_id = env
        .result
        .get("requestId")
        .or_else(|| env.result.get("id"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let status = env
        .result
        .get("status")
        .and_then(Value::as_str)
        .map(str::to_string);
    let detail = env
        .result
        .get("detail")
        .or_else(|| env.result.get("message"))
        .and_then(Value::as_str)
        .map(str::to_string);

    Ok(OrcaSendResult {
        ok: true,
        orca_session_id: norm_id,
        request_id,
        status,
        detail,
    })
}

fn build_repo_add_args(project_path: &str) -> Vec<String> {
    let mut args = vec![
        "repo".into(),
        "add".into(),
        "--path".into(),
        project_path.to_string(),
    ];
    if !std::path::Path::new(project_path).join(".git").exists() {
        args.push("--kind".into());
        args.push("folder".into());
    }
    args.push("--json".into());
    args
}

pub fn launch_orca_agent(
    cli_path_override: Option<&str>,
    settings: &AppSettings,
    req: &OrcaLaunchRequest,
) -> Result<OrcaLaunchResult, String> {
    let project_path = req.project_path.trim();
    if project_path.is_empty() {
        return Err("项目路径不能为空".into());
    }

    let mut repo_added = false;
    let worktree_selector = if let Some(sel) = req
        .worktree_selector
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        validate_worktree_selector(sel).map_err(|e| e.to_string())?
    } else {
        // Auto-register missing repo via `orca repo add <path>` (Q6).
        let target_key = path_key(project_path);
        let repos = fetch_orca_repos(cli_path_override, false).unwrap_or_default();
        let exists = repos.iter().any(|r| path_key(&r.path) == target_key);
        if !exists {
            let add_args = build_repo_add_args(project_path);
            run_orca_action_json(cli_path_override, &add_args).map_err(|e| e.to_string())?;
            repo_added = true;
            invalidate_orca_caches();
        }
        format!("path:{project_path}")
    };

    // Resolve agent: explicit req.agent > settings.orca_default_agent > Orca installed default
    let agent_id = if let Some(a) = req
        .agent
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        validate_cli_token("agent", a).map_err(|e| e.to_string())?
    } else if !settings.orca_default_agent.trim().is_empty() {
        validate_cli_token("orca_default_agent", &settings.orca_default_agent)
            .map_err(|e| e.to_string())?
    } else {
        let installed = list_orca_installed_agents(cli_path_override)?;
        installed
            .iter()
            .find(|a| a.is_default)
            .or_else(|| installed.first())
            .map(|a| a.id.clone())
            .ok_or_else(|| "Orca 未检测到可用的 Agent CLI".to_string())?
    };

    let mut args = vec![
        "agent".into(),
        "launch".into(),
        "--agent".into(),
        agent_id,
        "--worktree".into(),
        worktree_selector,
        "--json".into(),
    ];

    if let Some(prompt) = req
        .prompt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args.push("--prompt".into());
        args.push(prompt.to_string());
    }

    if let Some(model) = req
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let valid_model = validate_cli_token("model", model).map_err(|e| e.to_string())?;
        args.push("--model".into());
        args.push(valid_model);
        if let Some(effort) = req
            .effort
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let valid_effort = validate_cli_token("effort", effort).map_err(|e| e.to_string())?;
            args.push("--effort".into());
            args.push(valid_effort);
        }
    }

    let eff_surface = req
        .surface
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            let s = settings.orca_default_surface.trim();
            if s.is_empty() { None } else { Some(s) }
        });
    if let Some(surface) = eff_surface {
        let valid_surface = validate_surface(surface).map_err(|e| e.to_string())?;
        args.push("--surface".into());
        args.push(valid_surface);
    }

    if req.focus {
        args.push("--focus".into());
    }

    let env = run_orca_action_json(cli_path_override, &args).map_err(|e| e.to_string())?;
    invalidate_orca_overview_cache();

    let launch_obj = env.result.get("launch").unwrap_or(&env.result);
    let outcome_kind = launch_obj
        .get("outcome")
        .and_then(|o| o.get("kind"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let handle = launch_obj
        .get("outcome")
        .and_then(|o| o.get("handle"))
        .and_then(Value::as_str)
        .or_else(|| {
            env.result
                .get("agentTerminalHandle")
                .and_then(Value::as_str)
        })
        .map(str::to_string);
    let orca_session_id = handle
        .as_deref()
        .and_then(|h| h.strip_prefix("orca_session_id:"))
        .map(str::to_string);
    let detail = launch_obj
        .get("receipt")
        .and_then(|r| r.get("detail"))
        .and_then(Value::as_str)
        .map(str::to_string);

    if req.focus {
        let _ = focus_orca_app_window();
    }

    Ok(OrcaLaunchResult {
        ok: true,
        repo_added,
        outcome_kind,
        handle,
        orca_session_id,
        detail,
    })
}

pub fn focus_orca_session(
    cli_path_override: Option<&str>,
    req: &OrcaFocusRequest,
) -> Result<OrcaFocusResult, String> {
    let mut navigated = false;
    let mut detail: Option<String> = None;

    let kind = req.kind.as_deref().unwrap_or("chat");
    if kind == "terminal" {
        if let Some(handle) = req
            .terminal_handle
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if let Ok(valid) = validate_cli_token("terminal_handle", handle) {
                let args = vec!["terminal".into(), "switch".into(), valid, "--json".into()];
                match run_orca_action_json(cli_path_override, &args) {
                    Ok(env) => {
                        navigated = env
                            .result
                            .get("navigated")
                            .and_then(Value::as_bool)
                            .unwrap_or(true);
                    }
                    Err(e) => {
                        detail = Some(format!("终端切换失败，已尝试置前窗口: {e}"));
                    }
                }
            }
        }
    } else {
        // Chat session: activate git worktree when supported; folder workspaces cannot be activated via CLI yet.
        let is_folder = req
            .workspace_kind
            .as_deref()
            .is_some_and(|k| k.eq_ignore_ascii_case("folder"));
        if !is_folder {
            let selector = req
                .worktree_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|id| format!("id:{id}"))
                .or_else(|| {
                    req.worktree_path
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|p| format!("path:{p}"))
                });
            if let Some(sel) = selector {
                if let Ok(valid) = validate_worktree_selector(&sel) {
                    let args = vec![
                        "worktree".into(),
                        "activate".into(),
                        "--worktree".into(),
                        valid,
                        "--json".into(),
                    ];
                    match run_orca_action_json(cli_path_override, &args) {
                        Ok(_) => navigated = true,
                        Err(e) => {
                            detail = Some(format!("Worktree 激活降级为置前窗口: {e}"));
                        }
                    }
                }
            }
        } else {
            detail = Some("Orca 文件夹工作区暂不支持 CLI 激活，已置前 Orca 窗口".into());
        }
    }

    let window_focused = focus_orca_app_window();
    Ok(OrcaFocusResult {
        ok: navigated || window_focused,
        window_focused,
        navigated,
        detail,
    })
}

pub fn search_orca_sessions(
    cli_path_override: Option<&str>,
    query: &str,
    path_filter: Option<&str>,
    limit: Option<usize>,
) -> OrcaSearchResult {
    let q = query.trim();
    if q.is_empty() {
        return OrcaSearchResult {
            online: true,
            index_enabled: true,
            phase: None,
            hits: Vec::new(),
            error: None,
        };
    }

    let status_args = vec![
        "search".into(),
        "--index-status".into(),
        "--json".into(),
    ];
    let status_env = match run_orca_read_json(cli_path_override, &status_args) {
        Ok(env) => env,
        Err(err) => {
            return OrcaSearchResult {
                online: !err.is_runtime_unavailable(),
                index_enabled: false,
                phase: None,
                hits: Vec::new(),
                error: Some(err.to_string()),
            };
        }
    };

    let enabled = status_env
        .result
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let phase = status_env
        .result
        .get("phase")
        .and_then(Value::as_str)
        .map(str::to_string);
    if !enabled {
        return OrcaSearchResult {
            online: true,
            index_enabled: false,
            phase,
            hits: Vec::new(),
            error: Some("Orca 会话全文索引未开启（需在 Orca Settings → Agent Session History 开启）".into()),
        };
    }

    let lim = limit.unwrap_or(20).clamp(1, 100);
    let mut args = vec![
        "search".into(),
        "--query".into(),
        q.to_string(),
        "--limit".into(),
        lim.to_string(),
        "--json".into(),
    ];
    if let Some(p) = path_filter.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--path".into());
        args.push(p.to_string());
    }

    match run_orca_read_json(cli_path_override, &args) {
        Ok(env) => {
            let hits = parse_search_result(&env.result);
            OrcaSearchResult {
                online: true,
                index_enabled: true,
                phase,
                hits,
                error: None,
            }
        }
        Err(err) => OrcaSearchResult {
            online: !err.is_runtime_unavailable(),
            index_enabled: true,
            phase,
            hits: Vec::new(),
            error: Some(err.to_string()),
        },
    }
}

pub(crate) fn parse_search_result(result: &Value) -> Vec<OrcaSearchHit> {
    let Some(arr) = result.get("hits").and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            let native_session_id = item
                .get("sessionId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let structured_id = item
                .get("structuredSession")
                .and_then(|s| s.get("sessionId"))
                .and_then(Value::as_str)
                .map(str::to_string);
            let worktree_id = item
                .get("structuredSession")
                .and_then(|s| s.get("workspaceId"))
                .and_then(Value::as_str)
                .map(str::to_string);
            if native_session_id.is_empty() && structured_id.is_none() {
                return None;
            }
            let sub_agent = item
                .get("agent")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_string();
            let title = item
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let cwd = item
                .get("cwd")
                .and_then(Value::as_str)
                .map(str::to_string);
            let branch = item
                .get("branch")
                .and_then(Value::as_str)
                .map(str::to_string);
            let snippet = item
                .get("evidence")
                .and_then(|e| e.get("snippet"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let role = item
                .get("evidence")
                .and_then(|e| e.get("role"))
                .and_then(Value::as_str)
                .map(str::to_string);
            let updated_ts = normalize_ts_secs(item.get("updatedAt"));
            let score = item
                .get("score")
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            Some(OrcaSearchHit {
                orca_session_id: structured_id,
                native_session_id,
                sub_agent,
                title,
                cwd,
                branch,
                snippet,
                role,
                updated_ts,
                score,
                worktree_id,
            })
        })
        .collect()
}

pub fn extract_orca_session_summary(
    db: &Database,
    cli_path_override: Option<&str>,
    session_id: &str,
) -> Result<SessionSummaryExtract, String> {
    let transcript = read_orca_agent_messages(Some(db), cli_path_override, session_id, Some(20))?;
    let row = crate::telemetry::read_orca_session_by_id(db, &transcript.orca_session_id)
        .ok()
        .flatten();
    let title = row
        .as_ref()
        .map(|r| r.title.clone())
        .filter(|t| !t.trim().is_empty())
        .unwrap_or_else(|| format!("Orca {} 会话", transcript.sub_agent));

    let user_msgs: Vec<&str> = transcript
        .messages
        .iter()
        .filter(|m| m.role == "user")
        .map(|m| m.text.as_str())
        .collect();
    let assistant_msgs: Vec<&str> = transcript
        .messages
        .iter()
        .filter(|m| m.role != "user")
        .map(|m| m.text.as_str())
        .collect();

    let mut summary_lines = Vec::new();
    if let Some(first_u) = user_msgs.first() {
        summary_lines.push(format!("目标：{}", truncate_chars(first_u, 180)));
    }
    if let Some(last_a) = assistant_msgs.last() {
        summary_lines.push(format!("最新进展：{}", truncate_chars(last_a, 280)));
    }
    if summary_lines.is_empty() {
        if let Some(fb) = transcript.fallback_excerpt.as_deref() {
            summary_lines.push(truncate_chars(fb, 320));
        }
    }
    let summary = if summary_lines.is_empty() {
        title.clone()
    } else {
        summary_lines.join("\n")
    };

    let suggested_focus = user_msgs
        .last()
        .map(|u| truncate_chars(u, 120))
        .unwrap_or_else(|| truncate_chars(&title, 120));
    let project_path = row
        .as_ref()
        .and_then(|r| r.repo_path.clone().or_else(|| r.worktree_path.clone()));
    let assistant_message_at = row
        .as_ref()
        .filter(|r| r.updated_ts > 0)
        .and_then(|r| chrono::DateTime::from_timestamp(r.updated_ts, 0))
        .map(|dt| dt.to_rfc3339());

    Ok(SessionSummaryExtract {
        session_id: Some(transcript.orca_session_id),
        job_id: None,
        project_path,
        session_name: Some(title),
        summary,
        suggested_focus,
        assistant_message_at,
        transcript_path: None,
    })
}

/// Idempotently register selected (or stage/group-filtered) AI-PM projects into Orca via
/// `orca repo add <path> --json`. Add-only: never removes or hides existing Orca repos.
pub fn sync_projects_to_orca(
    cli_path_override: Option<&str>,
    projects: &[ProjectRecord],
    req: &OrcaSyncProjectsRequest,
) -> Result<OrcaSyncProjectsReport, String> {
    let existing_repos = fetch_orca_repos(cli_path_override, true).map_err(|e| e.to_string())?;
    let mut existing_keys: std::collections::HashSet<String> = existing_repos
        .iter()
        .map(|r| path_key(&r.path))
        .collect();

    let id_set: std::collections::HashSet<&str> =
        req.project_ids.iter().map(String::as_str).collect();
    let group_set: std::collections::HashSet<String> = req
        .groups
        .iter()
        .map(|g| g.trim().to_lowercase())
        .filter(|g| !g.is_empty())
        .collect();
    let stage_filter = req
        .stage
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "active".to_string());

    let candidates: Vec<&ProjectRecord> = projects
        .iter()
        .filter(|p| {
            if !id_set.is_empty() {
                return id_set.contains(p.id.as_str());
            }
            if stage_filter != "all" {
                let st = p.stage.as_str();
                if stage_filter == "active" {
                    if p.is_hidden || st != "active" {
                        return false;
                    }
                } else if st != stage_filter {
                    return false;
                }
            }
            if !group_set.is_empty() {
                let g = p
                    .group_name
                    .as_deref()
                    .map(|x| x.trim().to_lowercase())
                    .unwrap_or_default();
                if !group_set.contains(&g) {
                    return false;
                }
            }
            true
        })
        .collect();

    let mut added = Vec::new();
    let mut skipped_existing = Vec::new();
    let mut skipped_missing = Vec::new();
    let mut failed = Vec::new();

    for p in &candidates {
        let label = p
            .display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&p.folder_name)
            .to_string();
        if p.is_missing || !std::path::Path::new(&p.path).is_dir() {
            skipped_missing.push(label);
            continue;
        }
        let pk = path_key(&p.path);
        if existing_keys.contains(&pk) {
            skipped_existing.push(label);
            continue;
        }
        if req.dry_run {
            added.push(label);
            existing_keys.insert(pk);
            continue;
        }
        let add_args = build_repo_add_args(&p.path);
        match run_orca_action_json(cli_path_override, &add_args) {
            Ok(_) => {
                added.push(label);
                existing_keys.insert(pk);
            }
            Err(e) => {
                failed.push(format!("{label}: {e}"));
            }
        }
    }

    if !req.dry_run && !added.is_empty() {
        invalidate_orca_caches();
    }

    let verb = if req.dry_run { "[预演] 将新增" } else { "已同步新增" };
    let message = format!(
        "{verb} {} 个项目到 Orca（已存在跳过 {}，缺失跳过 {}，失败 {}）",
        added.len(),
        skipped_existing.len(),
        skipped_missing.len(),
        failed.len()
    );

    Ok(OrcaSyncProjectsReport {
        ok: failed.is_empty(),
        dry_run: req.dry_run,
        online: true,
        total_candidates: candidates.len(),
        added,
        skipped_existing,
        skipped_missing,
        failed,
        message,
    })
}

#[cfg(windows)]
pub fn focus_orca_app_window() -> bool {
    use std::ffi::c_void;
    const SW_RESTORE: i32 = 9;
    const SW_SHOW: i32 = 5;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;

    #[link(name = "user32")]
    extern "system" {
        fn EnumWindows(
            cb: extern "system" fn(*mut c_void, isize) -> i32,
            lparam: isize,
        ) -> i32;
        fn IsWindowVisible(hwnd: *mut c_void) -> i32;
        fn IsIconic(hwnd: *mut c_void) -> i32;
        fn ShowWindow(hwnd: *mut c_void, n_cmd_show: i32) -> i32;
        fn GetForegroundWindow() -> *mut c_void;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, lpdw_process_id: *mut u32) -> u32;
        fn AttachThreadInput(id_attach: u32, id_attach_to: u32, f_attach: i32) -> i32;
        fn BringWindowToTop(hwnd: *mut c_void) -> i32;
        fn SetForegroundWindow(hwnd: *mut c_void) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentThreadId() -> u32;
        fn OpenProcess(
            dw_desired_access: u32,
            b_inherit_handle: i32,
            dw_process_id: u32,
        ) -> *mut c_void;
        fn QueryFullProcessImageNameW(
            h_process: *mut c_void,
            dw_flags: u32,
            lp_exe_name: *mut u16,
            lpdw_size: *mut u32,
        ) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    fn is_orca_desktop_pid(pid: u32) -> bool {
        if pid == 0 {
            return false;
        }
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return false;
            }
            let mut buf = [0u16; 512];
            let mut size = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut size);
            CloseHandle(handle);
            if ok == 0 || size == 0 {
                return false;
            }
            let exe = String::from_utf16_lossy(&buf[..size as usize]).to_ascii_lowercase();
            exe.ends_with("\\orca.exe")
        }
    }

    extern "system" fn enum_cb(hwnd: *mut c_void, lparam: isize) -> i32 {
        unsafe {
            if IsWindowVisible(hwnd) == 0 {
                return 1;
            }
            let mut pid: u32 = 0;
            GetWindowThreadProcessId(hwnd, &mut pid);
            if is_orca_desktop_pid(pid) {
                let target = &mut *(lparam as *mut *mut c_void);
                *target = hwnd;
                return 0;
            }
        }
        1
    }

    unsafe {
        let mut found: *mut c_void = std::ptr::null_mut();
        EnumWindows(enum_cb, (&mut found as *mut *mut c_void) as isize);
        if found.is_null() {
            return false;
        }
        if IsIconic(found) != 0 {
            ShowWindow(found, SW_RESTORE);
        } else {
            ShowWindow(found, SW_SHOW);
        }
        let fg = GetForegroundWindow();
        let mut fg_pid: u32 = 0;
        let fg_thread = if !fg.is_null() {
            GetWindowThreadProcessId(fg, &mut fg_pid)
        } else {
            0
        };
        let cur_thread = GetCurrentThreadId();
        if fg_thread != 0 && fg_thread != cur_thread {
            AttachThreadInput(cur_thread, fg_thread, 1);
            BringWindowToTop(found);
            SetForegroundWindow(found);
            AttachThreadInput(cur_thread, fg_thread, 0);
        } else {
            BringWindowToTop(found);
            SetForegroundWindow(found);
        }
        true
    }
}

#[cfg(not(windows))]
pub fn focus_orca_app_window() -> bool {
    false
}
