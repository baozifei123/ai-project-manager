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
    OrcaAgentTranscript, OrcaCleanupPreview, OrcaCleanupPreviewRow, OrcaCleanupRules,
    OrcaCleanupRunResult, OrcaCliStatus, OrcaFocusRequest, OrcaFocusResult, OrcaInstalledAgent,
    OrcaLaunchRequest, OrcaLaunchResult, OrcaProviderRateLimit, OrcaRateLimitBucket,
    OrcaRateLimitWindow, OrcaRateLimitsSnapshot, OrcaSearchHit, OrcaSearchResult, OrcaSendResult,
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum OrcaFocusPlan {
    BotChat { args: Vec<String> },
    Terminal { args: Vec<String> },
    Worktree { selector: String, args: Vec<String> },
    FolderWorkspace { detail: String },
    WindowOnly { detail: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct OrcaWindowInfo {
    pub window_key: String,
    pub kind: String,
    pub title: String,
    pub live: bool,
    pub active_workspace_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct OrcaWindowsSnapshot {
    pub windows: Vec<OrcaWindowInfo>,
    pub owner_by_workspace: std::collections::HashMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OrcaWindowTarget {
    pub window_key: String,
    pub window_title: Option<String>,
    pub is_already_active_workspace: bool,
}

fn normalize_workspace_key_for_match(raw: &str) -> String {
    let trimmed = raw.trim();
    let bare = trimmed
        .strip_prefix("id:")
        .or_else(|| trimmed.strip_prefix("path:"))
        .unwrap_or(trimmed)
        .trim();
    if let Some((prefix, path_part)) = bare.split_once("::") {
        format!("{}::{}", prefix.to_ascii_lowercase(), path_key(path_part))
    } else if bare.starts_with("folder:") || bare.starts_with("identity:") {
        bare.to_ascii_lowercase()
    } else {
        path_key(bare)
    }
}

pub(crate) fn workspace_keys_match(
    candidate_key: &str,
    worktree_id: Option<&str>,
    worktree_path: Option<&str>,
) -> bool {
    let cand_norm = normalize_workspace_key_for_match(candidate_key);
    if cand_norm.is_empty() {
        return false;
    }
    if let Some(wid) = worktree_id.map(str::trim).filter(|s| !s.is_empty()) {
        if cand_norm == normalize_workspace_key_for_match(wid) {
            return true;
        }
    }
    if let Some(wp) = worktree_path.map(str::trim).filter(|s| !s.is_empty()) {
        let target_path = path_key(wp);
        if !target_path.is_empty() {
            if cand_norm == target_path {
                return true;
            }
            if let Some((_, cand_path)) = cand_norm.split_once("::") {
                if cand_path == target_path {
                    return true;
                }
            }
        }
    }
    false
}

pub(crate) fn parse_orca_windows_result(val: &Value) -> OrcaWindowsSnapshot {
    let mut windows = Vec::new();
    if let Some(arr) = val.get("windows").and_then(Value::as_array) {
        for item in arr {
            let Some(window_key) = item
                .get("windowKey")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let kind = item
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let title = item
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let live = item.get("live").and_then(Value::as_bool).unwrap_or(true);
            let active_workspace_key = item
                .get("view")
                .and_then(|v| v.get("activeWorkspace"))
                .and_then(|aw| aw.get("workspaceKey"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            windows.push(OrcaWindowInfo {
                window_key: window_key.to_string(),
                kind,
                title,
                live,
                active_workspace_key,
            });
        }
    }
    let mut owner_by_workspace = std::collections::HashMap::new();
    if let Some(map) = val.get("ownerByWorkspace").and_then(Value::as_object) {
        for (ws_key, win_val) in map {
            if let Some(win_key) = win_val.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                owner_by_workspace.insert(ws_key.clone(), win_key.to_string());
            }
        }
    }
    OrcaWindowsSnapshot {
        windows,
        owner_by_workspace,
    }
}

pub(crate) fn resolve_orca_target_window(
    snap: &OrcaWindowsSnapshot,
    worktree_id: Option<&str>,
    worktree_path: Option<&str>,
) -> Option<OrcaWindowTarget> {
    let live_windows: Vec<&OrcaWindowInfo> = snap.windows.iter().filter(|w| w.live).collect();
    if live_windows.is_empty() {
        return None;
    }

    // 1. Direct match: a live window whose active workspace IS the target workspace.
    if let Some(w) = live_windows.iter().find(|w| {
        w.active_workspace_key
            .as_deref()
            .is_some_and(|k| workspace_keys_match(k, worktree_id, worktree_path))
    }) {
        return Some(OrcaWindowTarget {
            window_key: w.window_key.clone(),
            window_title: (!w.title.is_empty()).then(|| w.title.clone()),
            is_already_active_workspace: true,
        });
    }

    // 2. Owner map: workspace is claimed by a dedicated secondary window.
    if let Some(owner_win_key) = snap.owner_by_workspace.iter().find_map(|(ws_key, win_key)| {
        workspace_keys_match(ws_key, worktree_id, worktree_path).then_some(win_key.as_str())
    }) {
        if let Some(w) = live_windows.iter().find(|w| w.window_key == owner_win_key) {
            return Some(OrcaWindowTarget {
                window_key: w.window_key.clone(),
                window_title: (!w.title.is_empty()).then(|| w.title.clone()),
                is_already_active_workspace: false,
            });
        }
    }

    // 3. Fallback to main window (or first live window).
    let fallback = live_windows
        .iter()
        .find(|w| w.kind == "main" || w.window_key == "main")
        .or_else(|| live_windows.first())?;
    Some(OrcaWindowTarget {
        window_key: fallback.window_key.clone(),
        window_title: (!fallback.title.is_empty()).then(|| fallback.title.clone()),
        is_already_active_workspace: false,
    })
}

fn fetch_orca_windows(cli_path_override: Option<&str>) -> Option<OrcaWindowsSnapshot> {
    let args = vec!["window".into(), "list".into(), "--json".into()];
    run_orca_read_json(cli_path_override, &args)
        .ok()
        .map(|env| parse_orca_windows_result(&env.result))
}

fn focus_orca_window_by_key(cli_path_override: Option<&str>, window_key: &str) -> bool {
    let Ok(valid) = validate_cli_token("window_key", window_key) else {
        return false;
    };
    let args = vec!["window".into(), "focus".into(), valid, "--json".into()];
    run_orca_action_json(cli_path_override, &args).is_ok()
}

fn resolve_orca_session_title(
    cli_path_override: Option<&str>,
    req: &OrcaFocusRequest,
) -> Option<String> {
    if let Some(t) = req
        .session_title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(t.to_string());
    }
    let sid = req
        .orca_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let addr = format_orca_session_address(sid).ok()?;
    let args = vec!["agent".into(), "show".into(), addr, "--json".into()];
    let env = run_orca_read_json(cli_path_override, &args).ok()?;
    env.result
        .get("places")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|p| p.get("title"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn count_worktree_chat_sessions(
    cli_path_override: Option<&str>,
    worktree_selector: &str,
) -> Option<usize> {
    let valid = validate_worktree_selector(worktree_selector).ok()?;
    let args = vec![
        "agent".into(),
        "list".into(),
        "--worktree".into(),
        valid,
        "--json".into(),
    ];
    let env = run_orca_read_json(cli_path_override, &args).ok()?;
    let arr = env.result.get("agents").and_then(Value::as_array)?;
    Some(
        arr.iter()
            .filter(|a| a.get("kind").and_then(Value::as_str).unwrap_or("chat") == "chat")
            .count(),
    )
}

fn validate_bot_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed.starts_with('-')
        || trimmed.chars().any(|c| c.is_control())
    {
        return Err("无效的 Orca Bot 名称".into());
    }
    Ok(trimmed.to_string())
}

pub(crate) fn is_folder_workspace_kind(
    workspace_kind: Option<&str>,
    worktree_id: Option<&str>,
) -> bool {
    if workspace_kind.is_some_and(|k| {
        let low = k.trim().to_ascii_lowercase();
        low == "folder" || low == "folder-workspace"
    }) {
        return true;
    }
    worktree_id
        .map(str::trim)
        .is_some_and(|id| id.starts_with("folder:"))
}

pub(crate) fn normalize_worktree_activate_selector(
    worktree_id: Option<&str>,
    worktree_path: Option<&str>,
) -> Option<String> {
    if let Some(id) = worktree_id.map(str::trim).filter(|s| !s.is_empty()) {
        let has_known_prefix = [
            "id:",
            "identity:",
            "folder:",
            "path:",
            "name:",
            "branch:",
            "issue:",
        ]
        .iter()
        .any(|p| id.starts_with(p));
        let sel = if has_known_prefix {
            id.to_string()
        } else {
            format!("id:{id}")
        };
        if let Ok(valid) = validate_worktree_selector(&sel) {
            return Some(valid);
        }
    }
    if let Some(path) = worktree_path.map(str::trim).filter(|s| !s.is_empty()) {
        let sel = format!("path:{path}");
        if let Ok(valid) = validate_worktree_selector(&sel) {
            return Some(valid);
        }
    }
    None
}

pub(crate) fn build_focus_orca_plan(req: &OrcaFocusRequest) -> OrcaFocusPlan {
    // 1. Orca Bot chats: official `orca bot chats open <bare-id> --bot <name> --focus --json`
    //    switches directly to that bot's specific chat tab inside the current Orca window.
    if let (Some(raw_bot), Some(raw_sid)) = (
        req.bot_name.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        req.orca_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        if let (Ok(bot_name), Ok(bare_id)) = (
            validate_bot_name(raw_bot),
            normalize_orca_session_id(raw_sid),
        ) {
            return OrcaFocusPlan::BotChat {
                args: vec![
                    "bot".into(),
                    "chats".into(),
                    "open".into(),
                    bare_id,
                    "--bot".into(),
                    bot_name,
                    "--focus".into(),
                    "--json".into(),
                ],
            };
        }
    }

    // 2. Terminal sessions: `orca terminal switch --terminal <handle> --json`.
    let kind = req.kind.as_deref().unwrap_or("chat");
    if kind == "terminal" {
        if let Some(handle) = req
            .terminal_handle
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if let Ok(valid) = validate_cli_token("terminal_handle", handle) {
                return OrcaFocusPlan::Terminal {
                    args: vec![
                        "terminal".into(),
                        "switch".into(),
                        "--terminal".into(),
                        valid,
                        "--json".into(),
                    ],
                };
            }
        }
        return OrcaFocusPlan::WindowOnly {
            detail: "缺少终端句柄，已置前 Orca 窗口".into(),
        };
    }

    // 3. Non-bot folder workspaces: `worktree activate` does not support folder workspaces yet.
    //    If Orca is already showing that folder workspace we still switch its Chat tab via UIA;
    //    otherwise we keep it restrained (no popup window) and show a clear notice.
    if is_folder_workspace_kind(
        req.workspace_kind.as_deref(),
        req.worktree_id.as_deref(),
    ) {
        let title_hint = req
            .session_title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|t| format!("，请手动切到「{t}」"))
            .unwrap_or_default();
        return OrcaFocusPlan::FolderWorkspace {
            detail: format!("已置前 Orca，文件夹工作区暂不支持 CLI 直切{title_hint}"),
        };
    }

    // 4. Git worktree chat sessions: `orca worktree activate --worktree <selector> --json`
    //    followed by native Win32 UIA chat-tab switch when multiple tabs exist.
    if let Some(valid) = normalize_worktree_activate_selector(
        req.worktree_id.as_deref(),
        req.worktree_path.as_deref(),
    ) {
        return OrcaFocusPlan::Worktree {
            selector: valid.clone(),
            args: vec![
                "worktree".into(),
                "activate".into(),
                "--worktree".into(),
                valid,
                "--json".into(),
            ],
        };
    }

    OrcaFocusPlan::WindowOnly {
        detail: "缺少工作区定位信息，已置前 Orca 窗口".into(),
    }
}

fn focus_orca_chat_tab_after_window(
    cli_path_override: Option<&str>,
    req: &OrcaFocusRequest,
    worktree_selector: Option<&str>,
    preferred_window_title: Option<&str>,
) -> (bool, Option<String>) {
    let target_title = resolve_orca_session_title(cli_path_override, req);
    let Some(title) = target_title else {
        if let Some(sel) = worktree_selector {
            if count_worktree_chat_sessions(cli_path_override, sel).is_some_and(|n| n <= 1) {
                return (true, None);
            }
        }
        return (
            false,
            Some("已切到工作区，缺少会话标题无法确认目标标签，请在 Orca 标签栏点选".into()),
        );
    };

    match super::uia::switch_orca_chat_tab(&title, preferred_window_title) {
        super::uia::TabSwitchResult::Switched => (true, None),
        super::uia::TabSwitchResult::Ambiguous(n) => (
            false,
            Some(format!(
                "已切到目标工作区，但检测到 {n} 个同名标签「{title}」，请手动点选"
            )),
        ),
        super::uia::TabSwitchResult::NotFound { seen_tabs } => {
            // If Orca hides the tab bar when a worktree only has a single open chat,
            // confirm via `orca agent list --worktree` before calling it a degradation.
            if seen_tabs == 0 {
                if let Some(sel) = worktree_selector {
                    if count_worktree_chat_sessions(cli_path_override, sel).is_some_and(|n| n <= 1)
                    {
                        return (true, None);
                    }
                }
            }
            (
                false,
                Some(format!(
                    "已切到目标工作区，但未在标签栏定位到「{title}」，请手动点选"
                )),
            )
        }
        super::uia::TabSwitchResult::Unavailable(_) => {
            if let Some(sel) = worktree_selector {
                if count_worktree_chat_sessions(cli_path_override, sel).is_some_and(|n| n <= 1) {
                    return (true, None);
                }
            }
            (
                false,
                Some(format!(
                    "已切到目标工作区，请手动在标签栏点选「{title}」"
                )),
            )
        }
    }
}

pub fn focus_orca_session(
    cli_path_override: Option<&str>,
    req: &OrcaFocusRequest,
) -> Result<OrcaFocusResult, String> {
    let mut navigated = false;
    let mut detail: Option<String> = None;
    let mut preferred_window_title: Option<String> = None;
    let mut focused_by_cli_window = false;

    match build_focus_orca_plan(req) {
        OrcaFocusPlan::BotChat { args } => match run_orca_action_json(cli_path_override, &args) {
            Ok(env) => {
                navigated = env
                    .result
                    .get("focused")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                if !navigated {
                    detail = Some("已在 Orca 中打开该 Bot 会话，已置前主窗口".into());
                }
            }
            Err(e) => {
                detail = Some(format!("Bot 会话跳转降级为置前窗口: {e}"));
            }
        },
        OrcaFocusPlan::Terminal { args } => match run_orca_action_json(cli_path_override, &args) {
            Ok(env) => {
                navigated = env
                    .result
                    .get("focus")
                    .and_then(|f| f.get("navigated"))
                    .or_else(|| env.result.get("navigated"))
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                if !navigated {
                    detail = Some("已置前 Orca 窗口，但未确认切到目标终端标签页".into());
                }
            }
            Err(e) => {
                detail = Some(format!("终端切换失败，已尝试置前窗口: {e}"));
            }
        },
        OrcaFocusPlan::Worktree { selector, args } => {
            match run_orca_action_json(cli_path_override, &args) {
                Ok(_) => {
                    // Multi-window precision: focus the exact Orca window hosting this workspace.
                    if let Some(win_snap) = fetch_orca_windows(cli_path_override) {
                        if let Some(target_win) = resolve_orca_target_window(
                            &win_snap,
                            req.worktree_id.as_deref(),
                            req.worktree_path.as_deref(),
                        ) {
                            preferred_window_title = target_win.window_title.clone();
                            if win_snap.windows.len() > 1 {
                                focused_by_cli_window = focus_orca_window_by_key(
                                    cli_path_override,
                                    &target_win.window_key,
                                );
                            }
                        }
                    }
                    let window_focused = focus_orca_app_window_preferred(
                        preferred_window_title.as_deref(),
                        focused_by_cli_window,
                    );
                    let (tab_ok, tab_detail) = focus_orca_chat_tab_after_window(
                        cli_path_override,
                        req,
                        Some(&selector),
                        preferred_window_title.as_deref(),
                    );
                    navigated = tab_ok;
                    detail = tab_detail;
                    return Ok(OrcaFocusResult {
                        ok: navigated || window_focused,
                        window_focused,
                        navigated,
                        detail,
                    });
                }
                Err(e) => {
                    detail = Some(format!("Worktree 激活降级为置前窗口: {e}"));
                }
            }
        }
        OrcaFocusPlan::FolderWorkspace { detail: fallback_msg } => {
            let mut already_active_here = false;
            if let Some(win_snap) = fetch_orca_windows(cli_path_override) {
                if let Some(target_win) = resolve_orca_target_window(
                    &win_snap,
                    req.worktree_id.as_deref(),
                    req.worktree_path.as_deref(),
                ) {
                    preferred_window_title = target_win.window_title.clone();
                    already_active_here = target_win.is_already_active_workspace;
                    if already_active_here && win_snap.windows.len() > 1 {
                        focused_by_cli_window =
                            focus_orca_window_by_key(cli_path_override, &target_win.window_key);
                    }
                }
            }
            let window_focused = focus_orca_app_window_preferred(
                preferred_window_title.as_deref(),
                focused_by_cli_window,
            );
            if already_active_here {
                let (tab_ok, tab_detail) = focus_orca_chat_tab_after_window(
                    cli_path_override,
                    req,
                    None,
                    preferred_window_title.as_deref(),
                );
                navigated = tab_ok;
                detail = tab_detail;
            } else {
                detail = Some(fallback_msg);
            }
            return Ok(OrcaFocusResult {
                ok: navigated || window_focused,
                window_focused,
                navigated,
                detail,
            });
        }
        OrcaFocusPlan::WindowOnly { detail: msg } => {
            detail = Some(msg);
        }
    }

    let window_focused =
        focus_orca_app_window_preferred(preferred_window_title.as_deref(), focused_by_cli_window);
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

/// Returns true when the project should be hidden from Orca's sidebar.
/// Only visible `Active` projects stay shown; `Standby` / `Archived` / `Inbox` / hidden projects hide.
pub fn should_hide_in_orca(project: &ProjectRecord) -> bool {
    project.is_hidden || project.stage.as_str() != "active"
}

pub(crate) fn build_repo_visibility_args(selector: &str, hide: bool) -> Result<Vec<String>, String> {
    let trimmed = selector.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.chars().any(|c| c.is_control())
    {
        return Err(format!("非法 Orca repo 选择器: {selector:?}"));
    }
    Ok(vec![
        "repo".into(),
        if hide { "hide" } else { "unhide" }.into(),
        "--repo".into(),
        trimmed.to_string(),
        "--json".into(),
    ])
}

fn project_label(p: &ProjectRecord) -> String {
    p.display_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&p.folder_name)
        .to_string()
}

fn matches_stage_filter(p: &ProjectRecord, stage_filter: &str) -> bool {
    let st = p.stage.as_str();
    match stage_filter {
        "all" => true,
        "active" => !p.is_hidden && st == "active",
        "active_and_standby" | "active+standby" => {
            !p.is_hidden && (st == "active" || st == "standby")
        }
        other => st == other,
    }
}

/// Idempotently register selected (or stage/group-filtered) AI-PM projects into Orca via
/// `orca repo add --path <path> [--kind folder] --json`, and optionally align sidebar visibility
/// via `orca repo hide` / `orca repo unhide`. Never deletes repos or touches Orca's internal DB.
pub fn sync_projects_to_orca(
    cli_path_override: Option<&str>,
    projects: &[ProjectRecord],
    req: &OrcaSyncProjectsRequest,
) -> Result<OrcaSyncProjectsReport, String> {
    let existing_repos = fetch_orca_repos(cli_path_override, true).map_err(|e| e.to_string())?;
    // Map normalized path_key -> (repo_id, is_hidden)
    let mut existing_map: std::collections::HashMap<String, (String, bool)> = existing_repos
        .iter()
        .map(|r| (path_key(&r.path), (r.id.clone(), r.is_hidden)))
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
            if !matches_stage_filter(p, &stage_filter) {
                return false;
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
    let mut hidden = Vec::new();
    let mut unhidden = Vec::new();
    let mut skipped_existing = Vec::new();
    let mut skipped_missing = Vec::new();
    let mut failed = Vec::new();
    let mut processed_keys: std::collections::HashSet<String> = std::collections::HashSet::new();

    for p in &candidates {
        let label = project_label(p);
        if p.is_missing || !std::path::Path::new(&p.path).is_dir() {
            skipped_missing.push(label);
            continue;
        }
        let pk = path_key(&p.path);
        processed_keys.insert(pk.clone());

        let (repo_selector, currently_hidden) = if let Some((repo_id, is_hidden)) =
            existing_map.get(&pk)
        {
            skipped_existing.push(label.clone());
            (Some(format!("id:{repo_id}")), *is_hidden)
        } else if req.dry_run {
            added.push(label.clone());
            existing_map.insert(pk.clone(), (String::new(), false));
            (Some(format!("path:{}", p.path)), false)
        } else {
            let add_args = build_repo_add_args(&p.path);
            match run_orca_action_json(cli_path_override, &add_args) {
                Ok(env) => {
                    added.push(label.clone());
                    let new_id = env
                        .result
                        .get("repo")
                        .and_then(|r| r.get("id"))
                        .and_then(Value::as_str)
                        .or_else(|| env.result.get("id").and_then(Value::as_str))
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let sel = if new_id.is_empty() {
                        Some(format!("path:{}", p.path))
                    } else {
                        Some(format!("id:{new_id}"))
                    };
                    existing_map.insert(pk.clone(), (new_id, false));
                    (sel, false)
                }
                Err(e) => {
                    failed.push(format!("{label}: {e}"));
                    continue;
                }
            }
        };

        if req.sync_visibility {
            let want_hide = should_hide_in_orca(p);
            if want_hide != currently_hidden {
                if let Some(sel) = repo_selector {
                    if req.dry_run {
                        if want_hide {
                            hidden.push(label);
                        } else {
                            unhidden.push(label);
                        }
                    } else {
                        match build_repo_visibility_args(&sel, want_hide)
                            .and_then(|args| {
                                run_orca_action_json(cli_path_override, &args)
                                    .map_err(|e| e.to_string())
                            }) {
                            Ok(_) => {
                                if want_hide {
                                    hidden.push(label);
                                } else {
                                    unhidden.push(label);
                                }
                            }
                            Err(e) => {
                                failed.push(format!(
                                    "{label} ({}): {e}",
                                    if want_hide { "hide" } else { "unhide" }
                                ));
                            }
                        }
                    }
                }
            }
        }
    }

    // When aligning visibility broadly (not restricted to explicit project_ids), also hide any
    // non-candidate projects that are ALREADY registered in Orca and currently visible (e.g. an
    // old Active project later moved to Archived/Inbox), without importing new archived repos.
    if req.sync_visibility && id_set.is_empty() && group_set.is_empty() {
        for p in projects {
            let pk = path_key(&p.path);
            if processed_keys.contains(&pk) {
                continue;
            }
            if !should_hide_in_orca(p) {
                continue;
            }
            let Some((repo_id, currently_hidden)) = existing_map.get(&pk) else {
                continue;
            };
            if *currently_hidden || repo_id.is_empty() {
                continue;
            }
            let label = project_label(p);
            let sel = format!("id:{repo_id}");
            if req.dry_run {
                hidden.push(label);
            } else {
                match build_repo_visibility_args(&sel, true).and_then(|args| {
                    run_orca_action_json(cli_path_override, &args).map_err(|e| e.to_string())
                }) {
                    Ok(_) => hidden.push(label),
                    Err(e) => failed.push(format!("{label} (hide): {e}")),
                }
            }
        }
    }

    let mutated = !added.is_empty() || !hidden.is_empty() || !unhidden.is_empty();
    if !req.dry_run && mutated {
        invalidate_orca_caches();
    }

    let prefix = if req.dry_run { "[预演] " } else { "" };
    let vis_part = if req.sync_visibility {
        format!("，隐藏 {}，展开 {}", hidden.len(), unhidden.len())
    } else {
        String::new()
    };
    let message = format!(
        "{prefix}Orca 项目同步完成：新增 {}{vis_part}（已存在 {}，缺失跳过 {}，失败 {}）",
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
        hidden,
        unhidden,
        skipped_existing,
        skipped_missing,
        failed,
        message,
    })
}

/// Aligns a single project's Orca sidebar visibility after its stage or hidden flag changes.
///
/// - Promoted to visible `Active`: `unhide` if already registered & hidden, or `repo add` if missing.
/// - Demoted to `Standby`/`Archived`/`Inbox` or hidden: `hide` if already registered & visible.
///
/// Silently returns `Ok(false)` when no mutation is needed; never wakes a closed Orca instance.
pub fn sync_single_project_stage_to_orca(
    cli_path_override: Option<&str>,
    project: &ProjectRecord,
) -> Result<bool, String> {
    if project.is_missing || project.path.trim().is_empty() {
        return Ok(false);
    }
    let repos = fetch_orca_repos(cli_path_override, true).map_err(|e| e.to_string())?;
    let pk = path_key(&project.path);
    let existing = repos.iter().find(|r| path_key(&r.path) == pk);
    let want_hide = should_hide_in_orca(project);

    let mutated = match existing {
        Some(repo) => {
            if repo.is_hidden == want_hide {
                false
            } else {
                let sel = format!("id:{}", repo.id);
                let args = build_repo_visibility_args(&sel, want_hide)?;
                run_orca_action_json(cli_path_override, &args).map_err(|e| e.to_string())?;
                true
            }
        }
        None => {
            if !want_hide && std::path::Path::new(&project.path).is_dir() {
                let add_args = build_repo_add_args(&project.path);
                run_orca_action_json(cli_path_override, &add_args).map_err(|e| e.to_string())?;
                true
            } else {
                false
            }
        }
    };

    if mutated {
        invalidate_orca_caches();
    }
    Ok(mutated)
}

// ---------------------------------------------------------------------------
// Phase 2 P0: Read-state sync, native workspace cleanup, and live rate-limits
// ---------------------------------------------------------------------------

const ORCA_RATE_LIMITS_CACHE_TTL_MS: u64 = 60_000;

static RATE_LIMITS_CACHE: std::sync::Mutex<Option<(std::time::Instant, OrcaRateLimitsSnapshot)>> =
    std::sync::Mutex::new(None);

pub(crate) fn build_mark_read_args(worktree_selector: &str) -> Result<Vec<String>, String> {
    let sel = validate_worktree_selector(worktree_selector).map_err(|e| e.to_string())?;
    Ok(vec![
        "worktree".into(),
        "set".into(),
        "--worktree".into(),
        sel,
        "--read".into(),
        "--json".into(),
    ])
}

/// Clears the Orca sidebar unread indicator on a worktree via `orca worktree set --read`.
/// Safe & idempotent; never wakes a closed Orca instance.
pub fn mark_orca_worktree_read(
    cli_path_override: Option<&str>,
    worktree_selector: &str,
) -> Result<bool, String> {
    let args = build_mark_read_args(worktree_selector)?;
    run_orca_action_json(cli_path_override, &args).map_err(|e| e.to_string())?;
    invalidate_orca_overview_cache();
    Ok(true)
}

pub(crate) fn validate_cleanup_rule_name(rule: &str) -> Result<&'static str, String> {
    match rule.trim().to_ascii_lowercase().as_str() {
        "bot-workspaces" | "bot_workspaces" => Ok("bot-workspaces"),
        "merged" => Ok("merged"),
        "unchanged" => Ok("unchanged"),
        "inactive" => Ok("inactive"),
        "automation-runs" | "automation_runs" => Ok("automation-runs"),
        "orchestration-workers" | "orchestration_workers" => Ok("orchestration-workers"),
        other => Err(format!(
            "未知 Orca 清理规则：{other}（可选：bot-workspaces, merged, unchanged, inactive, automation-runs, orchestration-workers）"
        )),
    }
}

pub(crate) fn parse_cleanup_rules_result(val: &Value) -> OrcaCleanupRules {
    let root = val.get("rules").unwrap_or(val);
    let enabled_of = |key: &str| {
        root.get(key)
            .and_then(|v| v.get("enabled"))
            .and_then(Value::as_bool)
            .unwrap_or(false)
    };
    let after_days = |key: &str, default: u32| {
        root.get(key)
            .and_then(|v| v.get("afterDays"))
            .and_then(Value::as_u64)
            .map(|n| n as u32)
            .unwrap_or(default)
    };
    OrcaCleanupRules {
        bot_workspaces: enabled_of("botWorkspaces"),
        merged: enabled_of("merged"),
        unchanged: enabled_of("unchanged"),
        unchanged_after_days: after_days("unchanged", 1),
        inactive: enabled_of("inactive"),
        inactive_after_days: after_days("inactive", 30),
        automation_runs: enabled_of("automationRuns"),
        orchestration_workers: enabled_of("orchestrationWorkers"),
        keep_when: root
            .get("keepWhen")
            .and_then(Value::as_str)
            .unwrap_or("any-local-files")
            .to_string(),
    }
}

pub fn get_orca_cleanup_rules(cli_path_override: Option<&str>) -> Result<OrcaCleanupRules, String> {
    let args = vec![
        "workspace".into(),
        "cleanup".into(),
        "rules".into(),
        "--json".into(),
    ];
    let env = run_orca_read_json(cli_path_override, &args).map_err(|e| e.to_string())?;
    Ok(parse_cleanup_rules_result(&env.result))
}

pub fn set_orca_cleanup_rule(
    cli_path_override: Option<&str>,
    rule: &str,
    enabled: bool,
) -> Result<OrcaCleanupRules, String> {
    let canon = validate_cleanup_rule_name(rule)?;
    let args = vec![
        "workspace".into(),
        "cleanup".into(),
        "rules".into(),
        "set".into(),
        "--rule".into(),
        canon.to_string(),
        if enabled { "--on" } else { "--off" }.into(),
        "--json".into(),
    ];
    let env = run_orca_action_json(cli_path_override, &args).map_err(|e| e.to_string())?;
    Ok(parse_cleanup_rules_result(&env.result))
}

pub(crate) fn parse_cleanup_preview_result(val: &Value) -> OrcaCleanupPreview {
    let evaluated_at = val
        .get("evaluatedAt")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let mut rows = Vec::new();
    let mut removable_count = 0usize;
    let mut kept_count = 0usize;
    if let Some(arr) = val.get("rows").and_then(Value::as_array) {
        for item in arr {
            let action = item
                .get("evaluation")
                .and_then(|e| e.get("action"))
                .and_then(Value::as_str)
                .unwrap_or("keep")
                .to_string();
            let cause = item
                .get("evaluation")
                .and_then(|e| e.get("cause"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if action == "keep" {
                kept_count += 1;
            } else {
                removable_count += 1;
            }
            // Only keep non-trivial rows (removable or linked worktrees with a real rule evaluation)
            // so the preview list stays concise when 70+ main repos are registered.
            if action != "keep" || cause != "not-removable" {
                rows.push(OrcaCleanupPreviewRow {
                    worktree_id: item
                        .get("worktreeId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    repo_name: item
                        .get("repoName")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    display_name: item
                        .get("displayName")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    branch: item
                        .get("branch")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    path: item
                        .get("path")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    action,
                    cause,
                });
            }
        }
    }
    OrcaCleanupPreview {
        online: true,
        evaluated_at,
        removable_count,
        kept_count,
        rows,
        error: None,
    }
}

pub fn preview_orca_workspace_cleanup(cli_path_override: Option<&str>) -> OrcaCleanupPreview {
    let args = vec![
        "workspace".into(),
        "cleanup".into(),
        "preview".into(),
        "--json".into(),
    ];
    match run_orca_read_json(cli_path_override, &args) {
        Ok(env) => parse_cleanup_preview_result(&env.result),
        Err(e) => OrcaCleanupPreview {
            online: false,
            error: Some(e.to_string()),
            ..Default::default()
        },
    }
}

pub fn run_orca_workspace_cleanup(
    cli_path_override: Option<&str>,
) -> Result<OrcaCleanupRunResult, String> {
    let args = vec![
        "workspace".into(),
        "cleanup".into(),
        "run".into(),
        "--json".into(),
    ];
    let env = run_orca_action_json(cli_path_override, &args).map_err(|e| e.to_string())?;
    let extract_names = |key: &str| -> Vec<String> {
        env.result
            .get(key)
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| {
                        v.as_str()
                            .map(str::to_string)
                            .or_else(|| {
                                v.get("displayName")
                                    .or_else(|| v.get("path"))
                                    .or_else(|| v.get("worktreeId"))
                                    .and_then(Value::as_str)
                                    .map(str::to_string)
                            })
                    })
                    .collect()
            })
            .unwrap_or_default()
    };
    let removed = extract_names("removed");
    let kept = extract_names("kept");
    let failed = extract_names("failed");
    if !removed.is_empty() {
        invalidate_orca_caches();
    }
    let message = format!(
        "Orca 安全清理完成：已清理 {} 个，保留 {} 个，失败 {} 个",
        removed.len(),
        kept.len(),
        failed.len()
    );
    Ok(OrcaCleanupRunResult {
        ok: failed.is_empty(),
        removed,
        kept,
        failed,
        message,
    })
}

fn parse_rate_limit_window(v: Option<&Value>) -> Option<OrcaRateLimitWindow> {
    let obj = v?.as_object()?;
    let used_percent = obj.get("usedPercent").and_then(Value::as_f64)?;
    let window_minutes = obj
        .get("windowMinutes")
        .and_then(Value::as_u64)
        .unwrap_or(0) as u32;
    let resets_at = obj.get("resetsAt").and_then(Value::as_i64);
    let reset_description = obj
        .get("resetDescription")
        .and_then(Value::as_str)
        .map(str::to_string);
    Some(OrcaRateLimitWindow {
        used_percent,
        window_minutes,
        resets_at,
        reset_description,
    })
}

pub(crate) fn parse_rate_limits_result(val: &Value, now_ts: i64) -> OrcaRateLimitsSnapshot {
    let Some(rl) = val.get("rateLimits").and_then(Value::as_object) else {
        return OrcaRateLimitsSnapshot {
            online: true,
            from_cache: false,
            updated_ts: now_ts,
            providers: Vec::new(),
            error: None,
        };
    };
    let mut providers = Vec::new();
    for key in ["antigravity", "codex", "claude", "gemini"] {
        let Some(entry) = rl.get(key).and_then(Value::as_object) else {
            continue;
        };
        let status = entry
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("unavailable")
            .to_string();
        let session = parse_rate_limit_window(entry.get("session"));
        let weekly = parse_rate_limit_window(entry.get("weekly"));
        let buckets: Vec<OrcaRateLimitBucket> = entry
            .get("buckets")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|b| {
                        let id = b.get("id").and_then(Value::as_str)?.to_string();
                        let name = b
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or(&id)
                            .to_string();
                        let group = b
                            .get("group")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let used_percent = b.get("usedPercent").and_then(Value::as_f64)?;
                        let window_minutes = b
                            .get("windowMinutes")
                            .and_then(Value::as_u64)
                            .unwrap_or(0) as u32;
                        let resets_at = b.get("resetsAt").and_then(Value::as_i64);
                        Some(OrcaRateLimitBucket {
                            id,
                            name,
                            group,
                            used_percent,
                            window_minutes,
                            resets_at,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        // Skip providers that are simply unconfigured / unavailable without any readings.
        if status == "unavailable" && session.is_none() && weekly.is_none() && buckets.is_empty() {
            continue;
        }
        let account_email = entry
            .get("usageMetadata")
            .and_then(|m| m.get("account"))
            .and_then(|a| a.get("email"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| {
                val.get(key)
                    .and_then(|p| p.get("systemDefault").or_else(|| p.get("currentAccount")))
                    .and_then(|a| a.get("email"))
                    .and_then(Value::as_str)
                    .map(str::to_string)
            });
        providers.push(OrcaProviderRateLimit {
            provider: key.to_string(),
            status,
            plan_type: entry
                .get("planType")
                .and_then(Value::as_str)
                .map(str::to_string),
            account_email,
            session,
            weekly,
            buckets,
            error: entry
                .get("error")
                .and_then(Value::as_str)
                .map(str::to_string),
        });
    }
    OrcaRateLimitsSnapshot {
        online: true,
        from_cache: false,
        updated_ts: now_ts,
        providers,
        error: None,
    }
}

pub fn get_orca_rate_limits(
    cli_path_override: Option<&str>,
    force_refresh: bool,
) -> OrcaRateLimitsSnapshot {
    if !force_refresh {
        if let Ok(guard) = RATE_LIMITS_CACHE.lock() {
            if let Some((fetched, snap)) = guard.as_ref() {
                if fetched.elapsed()
                    < std::time::Duration::from_millis(ORCA_RATE_LIMITS_CACHE_TTL_MS)
                {
                    let mut cached = snap.clone();
                    cached.from_cache = true;
                    return cached;
                }
            }
        }
    }
    let args = vec!["account".into(), "list".into(), "--json".into()];
    let now_ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    match run_orca_read_json(cli_path_override, &args) {
        Ok(env) => {
            let snap = parse_rate_limits_result(&env.result, now_ts);
            if let Ok(mut guard) = RATE_LIMITS_CACHE.lock() {
                *guard = Some((std::time::Instant::now(), snap.clone()));
            }
            snap
        }
        Err(e) => OrcaRateLimitsSnapshot {
            online: false,
            from_cache: false,
            updated_ts: now_ts,
            providers: Vec::new(),
            error: Some(e.to_string()),
        },
    }
}

#[cfg(windows)]
pub fn focus_orca_app_window() -> bool {
    focus_orca_app_window_preferred(None, false)
}

#[cfg(windows)]
pub(crate) fn focus_orca_app_window_preferred(
    preferred_title: Option<&str>,
    prefer_current_foreground_orca: bool,
) -> bool {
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
        fn GetWindowTextLengthW(hwnd: *mut c_void) -> i32;
        fn GetWindowTextW(hwnd: *mut c_void, buf: *mut u16, max_count: i32) -> i32;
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

    struct SearchState {
        windows: Vec<(*mut c_void, String)>,
    }

    extern "system" fn enum_cb(hwnd: *mut c_void, lparam: isize) -> i32 {
        unsafe {
            if IsWindowVisible(hwnd) == 0 || GetWindowTextLengthW(hwnd) <= 0 {
                return 1;
            }
            let mut pid: u32 = 0;
            GetWindowThreadProcessId(hwnd, &mut pid);
            if is_orca_desktop_pid(pid) {
                let mut buf = [0u16; 256];
                let len = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
                let title = if len > 0 {
                    String::from_utf16_lossy(&buf[..len as usize])
                        .trim()
                        .to_string()
                } else {
                    String::new()
                };
                let state = &mut *(lparam as *mut SearchState);
                state.windows.push((hwnd, title));
            }
        }
        1
    }

    unsafe {
        let mut state = SearchState {
            windows: Vec::new(),
        };
        EnumWindows(enum_cb, (&mut state as *mut SearchState) as isize);
        if state.windows.is_empty() {
            return false;
        }
        let fg = GetForegroundWindow();
        let pref = preferred_title
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_lowercase());

        let found = if prefer_current_foreground_orca
            && !fg.is_null()
            && state.windows.iter().any(|(h, _)| *h == fg)
        {
            fg
        } else if let Some(p) = pref.as_deref() {
            state
                .windows
                .iter()
                .find(|(_, t)| t.to_lowercase().contains(p))
                .map(|(h, _)| *h)
                .unwrap_or(state.windows[0].0)
        } else {
            state.windows[0].0
        };

        if IsIconic(found) != 0 {
            ShowWindow(found, SW_RESTORE);
        } else {
            ShowWindow(found, SW_SHOW);
        }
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

#[cfg(not(windows))]
pub(crate) fn focus_orca_app_window_preferred(
    _preferred_title: Option<&str>,
    _prefer_current_foreground_orca: bool,
) -> bool {
    false
}
