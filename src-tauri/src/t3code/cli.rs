use super::*;
use crate::models::{path_key, AppSettings, T3CliStatus, T3ThreadItem, T3ThreadLaunchReport};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::fs;
use std::io::Write;
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tungstenite::client::IntoClientRequest;
use tungstenite::http::HeaderValue;
use tungstenite::Message;
use uuid::Uuid;

#[cfg(windows)]
use std::os::windows::process::CommandExt;
// ============================================================================
// Official `t3` CLI Runner & Scoped Bearer Token + Effect-RPC Client
// ============================================================================

/// Extract `(electron_exe, bin_mjs, t3_home_opt)` from `t3.cmd` so Windows launches
/// directly via Win32 Unicode argv without `cmd.exe` codepage mangling of Chinese paths.
pub fn parse_t3_cmd_launcher(raw: &str) -> Option<(PathBuf, PathBuf, Option<String>)> {
    let mut t3_home: Option<String> = None;
    for line in raw.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("if not defined T3CODE_HOME set \"T3CODE_HOME=") {
            if let Some(val) = rest.strip_suffix('"') {
                t3_home = Some(val.to_string());
            }
        }
        if trimmed.starts_with('"') && trimmed.contains("bin.mjs") {
            let mut quoted: Vec<&str> = Vec::new();
            let mut in_q = false;
            let mut start = 0usize;
            for (idx, ch) in trimmed.char_indices() {
                if ch == '"' {
                    if in_q {
                        quoted.push(&trimmed[start..idx]);
                        in_q = false;
                    } else {
                        in_q = true;
                        start = idx + 1;
                    }
                }
            }
            if quoted.len() >= 2 {
                return Some((PathBuf::from(quoted[0]), PathBuf::from(quoted[1]), t3_home));
            }
        }
    }
    None
}

pub(super) fn build_t3_cli_command(cli_path: &Path, t3_home: &Path) -> Command {
    #[cfg(windows)]
    {
        let cli_str = cli_path.to_string_lossy();
        if cli_str.to_lowercase().ends_with(".cmd") {
            if let Ok(raw) = fs::read_to_string(cli_path) {
                if let Some((exe, entry, _)) = parse_t3_cmd_launcher(&raw) {
                    if exe.is_file() {
                        let mut cmd = Command::new(exe);
                        cmd.arg(entry);
                        cmd.env("ELECTRON_RUN_AS_NODE", "1");
                        cmd.env("T3CODE_DESKTOP_CLI_LAUNCHER", "1");
                        cmd.env("T3CODE_CLI_PATH", cli_path);
                        cmd.env("T3CODE_HOME", t3_home);
                        cmd.creation_flags(CREATE_NO_WINDOW);
                        return cmd;
                    }
                }
            }
            let mut cmd = Command::new("cmd");
            cmd.args(["/C", &cli_str]);
            cmd.env("T3CODE_HOME", t3_home);
            cmd.creation_flags(CREATE_NO_WINDOW);
            return cmd;
        }
        let mut cmd = Command::new(cli_path);
        cmd.env("T3CODE_HOME", t3_home);
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    }

    #[cfg(not(windows))]
    {
        let mut cmd = Command::new(cli_path);
        cmd.env("T3CODE_HOME", t3_home);
        cmd
    }
}

pub(super) fn run_t3_cli_raw(
    cli_path: &Path,
    t3_home: &Path,
    args: &[&str],
    stdin_text: Option<&str>,
) -> Result<std::process::Output, String> {
    let mut cmd = build_t3_cli_command(cli_path, t3_home);
    cmd.args(args);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    if stdin_text.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("执行 t3 CLI 失败 ({}): {e}", cli_path.display()))?;

    if let Some(input) = stdin_text {
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(input.as_bytes())
                .map_err(|e| format!("向 T3 Code CLI 写入提示词失败: {e}"))?;
        }
    }

    child
        .wait_with_output()
        .map_err(|e| format!("等待 t3 CLI 执行失败: {e}"))
}

fn run_t3_cli_args(
    home_override: Option<&str>,
    args: &[String],
    stdin_text: Option<&str>,
) -> Result<(bool, String, String), String> {
    let t3_home = resolve_t3_home(home_override);
    let cli_path = require_t3_cli(&t3_home)?;
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let output = run_t3_cli_raw(&cli_path, &t3_home, &arg_refs, stdin_text)?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    Ok((output.status.success(), stdout, stderr))
}

fn find_t3_project_id_in_sqlite(t3_home: &Path, project_path: &str) -> Option<String> {
    let target_key = path_key(project_path);
    let conn = open_state_db_readonly(t3_home).ok()?;
    let mut stmt = conn
        .prepare("SELECT project_id, workspace_root FROM projection_projects WHERE deleted_at IS NULL")
        .ok()?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .ok()?;
    for row in rows.flatten() {
        if path_key(&row.1) == target_key {
            return Some(row.0);
        }
    }
    None
}

pub(crate) fn query_project_threads(conn: &Connection, project_id: &str) -> Option<Vec<T3ThreadItem>> {
    let (running, waiting, children) = t3_project_thread_activity(conn);
    let active: Vec<&String> = running.iter().chain(waiting.iter()).collect();
    let mut stmt = conn
        .prepare(
            "SELECT t.thread_id, t.title, t.default_provider, t.provider_instance_id,
                    t.updated_at, t.archived_at, t.payload_json,
                    COALESCE(c.item_count, 0)
             FROM orchestration_v2_projection_threads t
             LEFT JOIN orchestration_v2_projection_thread_item_counts c ON c.thread_id = t.thread_id
             WHERE t.project_id = ?1 AND t.deleted_at IS NULL
               AND t.thread_id NOT IN (SELECT value FROM json_each(?2))
             ORDER BY (t.archived_at IS NOT NULL) ASC,
                      t.thread_id IN (SELECT value FROM json_each(?3)) DESC,
                      t.updated_at DESC
             LIMIT 60",
        )
        .ok()?;
    let rows = stmt
        .query_map(
            rusqlite::params![
                project_id,
                serde_json::json!(children).to_string(),
                serde_json::json!(active).to_string()
            ],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, i64>(7)?,
                ))
            },
        )
        .ok()?;

    let mut out = Vec::new();
    for (
        thread_id,
        title,
        default_provider,
        provider_instance_id,
        updated_at,
        archived_at_col,
        payload_json,
        item_count,
    ) in rows.flatten()
    {
        let payload: Value = serde_json::from_str(&payload_json).unwrap_or(Value::Null);
        let status = if running.contains(&thread_id) {
            "running".to_owned()
        } else if waiting.contains(&thread_id) {
            "waiting".to_owned()
        } else {
            payload
                .get("status")
                .or_else(|| payload.get("state"))
                .and_then(Value::as_str)
                .unwrap_or("idle")
                .to_string()
        };
        let model = payload
            .get("modelSelection")
            .and_then(|m| m.get("model"))
            .or_else(|| payload.get("model"))
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let pinned = payload.get("pinnedAt").map(|v| !v.is_null()).unwrap_or(false)
            || payload.get("pinned").and_then(Value::as_bool).unwrap_or(false);
        let settled_at = payload
            .get("settledAt")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let unsettled_at = payload
            .get("unsettledAt")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let settled = match (settled_at, unsettled_at) {
            (Some(s), Some(u)) => s > u,
            (Some(_), None) => true,
            _ => payload.get("settled").and_then(Value::as_bool).unwrap_or(false),
        };
        let archived = archived_at_col.as_deref().is_some_and(|s| !s.is_empty())
            || payload
                .get("archivedAt")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty());
        out.push(T3ThreadItem {
            thread_id,
            title,
            status,
            provider: provider_instance_id.or(Some(default_provider)),
            model,
            link: None,
            updated_at: Some(updated_at),
            archived,
            settled,
            pinned,
            item_count: item_count.max(0) as u32,
        });
    }
    Some(out)
}

pub fn get_t3_cli_status(home_override: Option<&str>) -> T3CliStatus {
    static T3_CLI_CACHE: OnceLock<Mutex<Option<(String, u128, T3CliStatus)>>> = OnceLock::new();

    let t3_home = resolve_t3_home(home_override);
    let Some(bin_path) = resolve_t3_cli(&t3_home) else {
        return T3CliStatus {
            available: false,
            binary_path: None,
            version: None,
        };
    };
    let bin = bin_path.to_string_lossy().to_string();
    let mtime_ns = fs::metadata(&bin_path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);

    let cache = T3_CLI_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some((cached_bin, cached_mtime, status)) = guard.as_ref() {
            if cached_bin == &bin && *cached_mtime == mtime_ns {
                return status.clone();
            }
        }
    }

    let version = run_t3_cli_raw(&bin_path, &t3_home, &["--version"], None)
        .ok()
        .filter(|out| out.status.success())
        .map(|out| {
            String::from_utf8_lossy(&out.stdout)
                .lines()
                .next()
                .unwrap_or("")
                .trim()
                .to_string()
        })
        .filter(|s| !s.is_empty());

    let status = T3CliStatus {
        available: true,
        binary_path: Some(bin.clone()),
        version,
    };
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((bin, mtime_ns, status.clone()));
    }
    status
}

/// Idempotently register a workspace root in T3 Code (`t3 project add <path> [--title ...]`).
/// Fast-paths via read-only `statev2.sqlite` lookup (<1ms) to skip spawning Electron when already registered.
pub fn ensure_t3_project_registered(
    home_override: Option<&str>,
    project_path: &str,
    title: Option<&str>,
) -> Result<String, String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let t3_home = resolve_t3_home(home_override);
    if find_t3_project_id_in_sqlite(&t3_home, project_path).is_some() {
        return Ok("项目已在 T3 Code 中注册".to_string());
    }
    let mut args = vec!["project".to_string(), "add".to_string()];
    if let Some(t) = title.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--title".to_string());
        args.push(t.to_string());
    }
    args.push(project_path.to_string());

    let (ok, stdout, stderr) = run_t3_cli_args(home_override, &args, None)?;
    if ok {
        return Ok(if !stdout.is_empty() {
            stdout
        } else {
            "已注册到 T3 Code".to_string()
        });
    }
    let combined = format!("{stdout}\n{stderr}").to_lowercase();
    if combined.contains("already")
        || combined.contains("exists")
        || combined.contains("registered")
    {
        return Ok("项目已在 T3 Code 中注册".to_string());
    }
    Err(if !stderr.is_empty() {
        stderr
    } else if !stdout.is_empty() {
        stdout
    } else {
        "注册项目到 T3 Code 失败".to_string()
    })
}

/// Open and focus a project inside the running T3 Code desktop app (`t3 app <path>`).
pub fn open_t3_app_project(
    home_override: Option<&str>,
    project_path: &str,
    title: Option<&str>,
) -> Result<(), String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let _ = ensure_t3_project_registered(home_override, project_path, title);

    let t3_home = resolve_t3_home(home_override);
    let cli_path = require_t3_cli(&t3_home)?;
    let mut cmd = build_t3_cli_command(&cli_path, &t3_home);
    cmd.args(["app", project_path])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd.spawn()
        .map_err(|e| format!("唤起 T3 Code 打开项目失败: {e}"))?;
    Ok(())
}

pub fn parse_t3_thread_list_json(raw: &str) -> Result<Vec<T3ThreadItem>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let val: Value =
        serde_json::from_str(trimmed).map_err(|e| format!("解析 T3 线程列表 JSON 失败: {e}"))?;
    let arr = val
        .as_array()
        .or_else(|| val.get("threads").and_then(Value::as_array))
        .ok_or_else(|| "T3 线程列表返回格式不是数组".to_string())?;

    let mut out = Vec::new();
    for item in arr {
        let Some(thread_id) = item
            .get("threadId")
            .or_else(|| item.get("id"))
            .and_then(Value::as_str)
            .map(ToString::to_string)
        else {
            continue;
        };
        let title = item
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("未命名线程")
            .to_string();
        let status = item
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("idle")
            .to_string();
        let provider = item
            .get("providerInstanceId")
            .or_else(|| item.get("provider"))
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let model = item
            .get("model")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let link = item
            .get("link")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let updated_at = item
            .get("updatedAt")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let archived = item
            .get("archived")
            .and_then(Value::as_bool)
            .unwrap_or_else(|| {
                item.get("archivedAt")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
            });
        let settled = item
            .get("settled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let pinned = item
            .get("pinned")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let item_count = item
            .get("itemCount")
            .and_then(Value::as_u64)
            .unwrap_or(0) as u32;

        out.push(T3ThreadItem {
            thread_id,
            title,
            status,
            provider,
            model,
            link,
            updated_at,
            archived,
            settled,
            pinned,
            item_count,
        });
    }
    Ok(out)
}

pub fn list_t3_project_threads(
    home_override: Option<&str>,
    project_path: &str,
) -> Result<Vec<T3ThreadItem>, String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let t3_home = resolve_t3_home(home_override);
    if let Ok(conn) = open_state_db_readonly(&t3_home) {
        let target_key = path_key(project_path);
        let mut pid: Option<String> = None;
        if let Ok(mut stmt) = conn.prepare(
            "SELECT project_id, workspace_root FROM projection_projects WHERE deleted_at IS NULL",
        ) {
            if let Ok(rows) =
                stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            {
                for row in rows.flatten() {
                    if path_key(&row.1) == target_key {
                        pid = Some(row.0);
                        break;
                    }
                }
            }
        }
        match pid {
            None => return Ok(Vec::new()),
            Some(project_id) => {
                if let Some(threads) = query_project_threads(&conn, &project_id) {
                    return Ok(threads);
                }
            }
        }
    }
    let args = vec![
        "thread".to_string(),
        "list".to_string(),
        "--project".to_string(),
        project_path.to_string(),
        "--json".to_string(),
    ];
    let (ok, stdout, stderr) = run_t3_cli_args(home_override, &args, None)?;
    if !ok {
        let combined = format!("{stdout}\n{stderr}").to_lowercase();
        if combined.contains("not found") || combined.contains("no project") {
            return Ok(Vec::new());
        }
        return Err(if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            "查询 T3 Code 项目线程失败（请确认 T3 Code 正在运行）".to_string()
        });
    }
    parse_t3_thread_list_json(&stdout)
}

pub fn build_t3_thread_start_args(
    project_path: &str,
    title: Option<&str>,
    worktree_base: Option<&str>,
    settings: &AppSettings,
) -> Vec<String> {
    let mut args = vec!["thread".to_string(), "start".to_string()];
    if let Some(t) = title.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--title".to_string());
        args.push(t.to_string());
    } else {
        args.push("--generate-title".to_string());
    }
    let provider = settings.t3_default_provider.trim();
    let model = settings.t3_default_model.trim();
    if !provider.is_empty() && !model.is_empty() {
        args.push("--provider".to_string());
        args.push(provider.to_string());
        args.push("--model".to_string());
        args.push(model.to_string());
    } else if !model.is_empty() {
        args.push("--model".to_string());
        args.push(model.to_string());
    }
    if let Some(base) = worktree_base.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--worktree".to_string());
        args.push(base.to_string());
    }
    args.push("--json".to_string());
    args.push(project_path.to_string());
    args.push("-".to_string());
    args
}

pub fn parse_t3_thread_start_json(raw: &str, fallback_title: Option<&str>) -> T3ThreadLaunchReport {
    let trimmed = raw.trim();
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        let thread_id = val
            .get("threadId")
            .or_else(|| val.get("id"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let title = val
            .get("title")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .or_else(|| fallback_title.map(ToString::to_string))
            .unwrap_or_else(|| "T3 新线程".to_string());
        let link = val
            .get("link")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let status = val
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("starting")
            .to_string();
        return T3ThreadLaunchReport {
            thread_id,
            title,
            link,
            status,
            message: "已在 T3 Code 启动新线程".to_string(),
        };
    }
    T3ThreadLaunchReport {
        thread_id: trimmed.lines().next().unwrap_or("").trim().to_string(),
        title: fallback_title.unwrap_or("T3 新线程").to_string(),
        link: None,
        status: "starting".to_string(),
        message: if trimmed.is_empty() {
            "已在 T3 Code 启动新线程".to_string()
        } else {
            trimmed.to_string()
        },
    }
}

/// Start a new T3 Code thread in `project_path` with prompt passed losslessly via stdin.
pub fn start_t3_thread(
    home_override: Option<&str>,
    project_path: &str,
    prompt: &str,
    title: Option<&str>,
    worktree_base: Option<&str>,
    settings: &AppSettings,
) -> Result<T3ThreadLaunchReport, String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let clean_prompt = prompt.trim();
    if clean_prompt.is_empty() {
        return Err("任务提示词不能为空".to_string());
    }
    let _ = ensure_t3_project_registered(home_override, project_path, None);

    let args = build_t3_thread_start_args(project_path, title, worktree_base, settings);
    let (ok, stdout, stderr) = run_t3_cli_args(home_override, &args, Some(clean_prompt))?;
    if !ok {
        return Err(if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            "启动 T3 Code 线程失败（请确认 T3 Code 桌面端正在运行）".to_string()
        });
    }
    Ok(parse_t3_thread_start_json(&stdout, title))
}

pub(super) fn require_t3_cli(t3_home: &Path) -> Result<PathBuf, String> {
    resolve_t3_cli(t3_home).ok_or_else(|| {
        format!(
            "未检测到 t3 CLI（已查找 {}\\bin\\t3.cmd 及 PATH），请确认 T3 Code 已安装",
            t3_home.display()
        )
    })
}

fn issue_scoped_bearer_token(t3_home: &Path, force_refresh: bool) -> Result<String, String> {
    let home_key = path_key(&t3_home.to_string_lossy());
    if !force_refresh {
        if let Ok(guard) = token_cache().lock() {
            if let Some(cached) = guard.as_ref() {
                if cached.home_key == home_key && cached.issued_at.elapsed() < Duration::from_secs(45 * 60) {
                    return Ok(cached.token.clone());
                }
            }
        }
    }

    let token = request_t3_token(t3_home, "orchestration:operate", "2h")?;
    if let Ok(mut guard) = token_cache().lock() {
        *guard = Some(CachedBearerToken {
            home_key,
            token: token.clone(),
            issued_at: Instant::now(),
        });
    }
    Ok(token)
}

fn request_t3_token(t3_home: &Path, scope: &str, ttl: &str) -> Result<String, String> {
    let cli = require_t3_cli(t3_home)?;
    let home_str = t3_home.to_string_lossy().to_string();
    let out = run_t3_cli_raw(
        &cli,
        t3_home,
        &[
            "auth",
            "session",
            "issue",
            "--base-dir",
            &home_str,
            "--scope",
            "orchestration:read",
            "--scope",
            scope,
            "--ttl",
            ttl,
            "--label",
            "AI Project Manager",
            "--token-only",
        ],
        None,
    )?;

    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        return Err(format!(
            "申请 T3 Code 本地授权令牌失败（请确认 T3 Code 已启动）: {}",
            if !stderr.is_empty() { stderr } else { stdout }
        ));
    }

    let token = String::from_utf8_lossy(&out.stdout)
        .lines()
        .rev()
        .map(|l| l.trim())
        .find(|l| !l.is_empty())
        .unwrap_or("")
        .to_string();

    if token.is_empty() {
        return Err("t3 auth session issue 未返回有效令牌".to_string());
    }

    Ok(token)
}

/// Only remove the retired binary, never an unrelated server with the same name.
/// T3 owns its settings. Use a short-lived, uncached token and a one-key RPC patch.
pub fn remove_legacy_mcp(home: &Path) -> Result<bool, String> {
    let Some(path) = crate::mcp_health::t3_legacy_path(home)? else { return Ok(false) };
    let rt = read_runtime_metadata(home).ok_or("请启动 T3 Code 后重试")?;
    let url = url::Url::parse(&rt.origin).map_err(|_| "T3 本地地址无效")?;
    if !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")) {
        return Err("仅支持清理本机 T3 Code".into());
    }
    let token = request_t3_token(home, "settings:write", "5m")
        .map_err(|_| "无法申请 T3 配置权限，请检查 T3 Code 版本和运行状态")?;
    let mut rpc = T3RpcSession::connect_with_token(&rt, &token)
        .map_err(|_| "无法连接 T3 Code，请确认服务在线")?;
    let settings = rpc.call_raw("server.getSettings", json!({})).map_err(|_| "读取 T3 配置失败")?;
    if !crate::mcp_health::is_legacy(&settings["mcpServers"]["ai-project-manager"]) {
        return Err("T3 在线配置与本地不一致，已取消清理".into());
    }
    fs::copy(&path, path.with_file_name("settings.json.ai-pm.bak"))
        .map_err(|_| "无法备份 T3 配置，已取消清理")?;
    let updated = rpc.call_raw("server.updateSettings", json!({
        "patch": { "mcpServers": { "ai-project-manager": null } }
    })).map_err(|_| "T3 未确认移除旧版 MCP，请重新检查")?;
    if updated["mcpServers"].get("ai-project-manager").is_some()
        || crate::mcp_health::t3_legacy_path(home)?.is_some() {
        return Err("T3 旧版 MCP 仍存在，请重新检查".into());
    }
    Ok(true)
}

pub(super) struct T3RpcSession {
    socket: tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<TcpStream>>,
    next_id: u64,
}

impl T3RpcSession {
    pub(super) fn connect(t3_home: &Path) -> Result<Self, String> {
        let rt = read_runtime_metadata(t3_home)
            .ok_or_else(|| "T3 Code 当前未运行（未找到 server-runtime.json），请先点击「一键拉起 T3 Code」".to_string())?;
        if !check_tcp_alive(&rt.host, rt.port) {
            return Err(format!(
                "T3 Code 服务当前离线（{} 无响应），请先点击「一键拉起 T3 Code」",
                rt.origin
            ));
        }

        // Try cached token first, retry once with fresh token on auth failure
        for attempt in 0..2 {
            let token = issue_scoped_bearer_token(t3_home, attempt == 1)?;
            match Self::connect_with_token(&rt, &token) {
                Ok(session) => return Ok(session),
                Err(e) if attempt == 0 && (e.contains("401") || e.contains("403") || e.contains("Unauthorized")) => {
                    continue;
                }
                Err(e) => return Err(e),
            }
        }
        Err("无法建立 T3 Code WebSocket RPC 连接".to_string())
    }

    fn connect_with_token(rt: &RuntimeMetadata, token: &str) -> Result<Self, String> {
        let http = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(6))
            .build()
            .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;

        let mut ws_ticket: Option<String> = None;
        for endpoint in ["/api/auth/websocket-ticket/rpc", "/api/auth/websocket-ticket"] {
            let url = format!("{}{endpoint}", rt.origin);
            let resp = http
                .post(&url)
                .header("Authorization", format!("Bearer {token}"))
                .header("x-t3-orchestration-protocol", "2")
                .json(&json!({}))
                .send();
            if let Ok(r) = resp {
                let status = r.status();
                if status.is_success() {
                    if let Ok(body) = r.json::<Value>() {
                        if let Some(t) = body
                            .get("ticket")
                            .or_else(|| body.get("token"))
                            .and_then(|v| v.as_str())
                        {
                            ws_ticket = Some(t.to_string());
                            break;
                        }
                    }
                } else if status.as_u16() == 401 || status.as_u16() == 403 {
                    return Err(format!("T3 Code 授权失败 ({status})"));
                }
            }
        }

        let ws_base = if let Some(rest) = rt.origin.strip_prefix("https://") {
            format!("wss://{rest}")
        } else if let Some(rest) = rt.origin.strip_prefix("http://") {
            format!("ws://{rest}")
        } else {
            format!("ws://{}:{}", rt.host, rt.port)
        };

        let ws_url = if let Some(ticket) = ws_ticket {
            format!("{ws_base}/ws?ticket={ticket}&orchestrationProtocol=2")
        } else {
            format!("{ws_base}/ws?orchestrationProtocol=2")
        };

        let mut req = ws_url
            .into_client_request()
            .map_err(|e| format!("构造 WebSocket 请求失败: {e}"))?;
        req.headers_mut().insert(
            "x-t3-orchestration-protocol",
            HeaderValue::from_static("2"),
        );
        if let Ok(auth_val) = HeaderValue::from_str(&format!("Bearer {token}")) {
            req.headers_mut().insert("Authorization", auth_val);
        }

        let (mut socket, _) = tungstenite::connect(req)
            .map_err(|e| format!("连接 T3 Code WebSocket RPC 失败: {e}"))?;

        if let tungstenite::stream::MaybeTlsStream::Plain(ref tcp) = socket.get_mut() {
            let _ = tcp.set_read_timeout(Some(Duration::from_secs(12)));
            let _ = tcp.set_write_timeout(Some(Duration::from_secs(8)));
        }

        Ok(Self { socket, next_id: 1 })
    }

    fn call_rpc_inner(
        &mut self,
        rpc_tag: &str,
        mut payload: Value,
        inject_command_id: bool,
    ) -> Result<Value, String> {
        let req_id = self.next_id.to_string();
        self.next_id += 1;

        if inject_command_id {
            if let Some(obj) = payload.as_object_mut() {
                obj.entry("commandId".to_string())
                    .or_insert_with(|| Value::String(Uuid::new_v4().to_string()));
            }
        }

        let frame = json!({
            "_tag": "Request",
            "id": req_id,
            "tag": rpc_tag,
            "payload": payload,
            "headers": []
        });

        self.socket
            .send(Message::Text(frame.to_string()))
            .map_err(|e| format!("发送 RPC 指令失败: {e}"))?;

        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            let msg = self
                .socket
                .read()
                .map_err(|e| format!("读取 T3 Code RPC 响应失败: {e}"))?;
            match msg {
                Message::Text(txt) => {
                    let parsed: Value = match serde_json::from_str(&txt) {
                        Ok(v) => v,
                        Err(_) => continue,
                    };
                    let tag = parsed.get("_tag").and_then(|v| v.as_str()).unwrap_or("");
                    let resp_id = parsed
                        .get("requestId")
                        .or_else(|| parsed.get("id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if resp_id != req_id {
                        continue;
                    }
                    if tag == "Exit" {
                        let exit = parsed.get("exit").unwrap_or(&Value::Null);
                        let exit_tag = exit.get("_tag").and_then(|v| v.as_str()).unwrap_or("");
                        if exit_tag == "Success" {
                            return Ok(exit.get("value").cloned().unwrap_or(Value::Null));
                        }
                        let err_msg = extract_rpc_error(exit);
                        return Err(err_msg);
                    }
                    if tag == "Defect" {
                        return Err(extract_rpc_error(&parsed));
                    }
                }
                Message::Ping(data) => {
                    let _ = self.socket.send(Message::Pong(data));
                }
                Message::Close(frame) => {
                    let reason = frame
                        .map(|f| f.reason.to_string())
                        .unwrap_or_else(|| "连接已关闭".to_string());
                    return Err(format!("T3 Code RPC 连接断开: {reason}"));
                }
                _ => {}
            }
        }
        Err("等待 T3 Code RPC 响应超时".to_string())
    }

    pub(super) fn dispatch_command(&mut self, payload: Value) -> Result<Value, String> {
        self.call_rpc_inner("orchestration.dispatchCommand", payload, true)
    }

    pub(super) fn mutate_project(&mut self, payload: Value) -> Result<Value, String> {
        self.call_rpc_inner("projects.mutate", payload, true)
    }

    pub(super) fn call_raw(&mut self, rpc_tag: &str, payload: Value) -> Result<Value, String> {
        self.call_rpc_inner(rpc_tag, payload, false)
    }
}

fn extract_rpc_error(v: &Value) -> String {
    if let Some(s) = v.as_str() {
        return s.to_string();
    }
    for key in ["message", "error", "detail", "defect"] {
        if let Some(val) = v.get(key) {
            if let Some(s) = val.as_str() {
                if !s.trim().is_empty() {
                    return s.to_string();
                }
            } else if val.is_object() {
                let nested = extract_rpc_error(val);
                if !nested.is_empty() && nested != "null" {
                    return nested;
                }
            }
        }
    }
    if let Some(cause) = v.get("cause") {
        if let Some(arr) = cause.as_array() {
            for item in arr {
                let nested = extract_rpc_error(item);
                if !nested.is_empty() && nested != "null" {
                    return nested;
                }
            }
        }
        if let Some(fail) = cause.get("error").or_else(|| cause.get("defect")) {
            let nested = extract_rpc_error(fail);
            if !nested.is_empty() && nested != "null" {
                return nested;
            }
        }
        if let Some(failures) = cause.get("failures").and_then(|f| f.as_array()) {
            for item in failures {
                if let Some(err) = item.get("error").or_else(|| item.get("defect")) {
                    let nested = extract_rpc_error(err);
                    if !nested.is_empty() && nested != "null" {
                        return nested;
                    }
                }
            }
        }
    }
    let raw = v.to_string();
    if raw.len() > 420 {
        format!("{}...", truncate_chars(&raw, 420))
    } else {
        raw
    }
}

