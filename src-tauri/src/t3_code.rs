use crate::models::{path_key, AppSettings, T3CliStatus, T3ThreadItem, T3ThreadLaunchReport};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Resolve the local `t3` CLI shim (`~/.t3/bin/t3.cmd` on Windows, or PATH).
pub fn resolve_t3_cli() -> Option<String> {
    if let Some(home) = dirs::home_dir() {
        #[cfg(windows)]
        let candidate = home.join(".t3").join("bin").join("t3.cmd");
        #[cfg(not(windows))]
        let candidate = home.join(".t3").join("bin").join("t3");
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().to_string());
        }
    }
    if let Some(path_os) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_os) {
            #[cfg(windows)]
            let names = ["t3.cmd", "t3.exe", "t3.ps1"];
            #[cfg(not(windows))]
            let names = ["t3"];
            for name in names {
                let p = dir.join(name);
                if p.is_file() {
                    return Some(p.to_string_lossy().to_string());
                }
            }
        }
    }
    None
}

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

fn build_t3_command() -> Result<Command, String> {
    let cli_path = resolve_t3_cli()
        .ok_or_else(|| "未检测到本机 T3 Code CLI（~/.t3/bin/t3.cmd），请先启动一次 T3 Code".to_string())?;

    #[cfg(windows)]
    {
        if cli_path.to_lowercase().ends_with(".cmd") {
            if let Ok(raw) = fs::read_to_string(&cli_path) {
                if let Some((exe, entry, home_opt)) = parse_t3_cmd_launcher(&raw) {
                    if exe.is_file() {
                        let mut cmd = Command::new(exe);
                        cmd.arg(entry);
                        cmd.env("ELECTRON_RUN_AS_NODE", "1");
                        cmd.env("T3CODE_DESKTOP_CLI_LAUNCHER", "1");
                        cmd.env("T3CODE_CLI_PATH", &cli_path);
                        if std::env::var_os("T3CODE_HOME").is_none() {
                            if let Some(h) = home_opt {
                                cmd.env("T3CODE_HOME", h);
                            } else if let Some(hd) = dirs::home_dir() {
                                cmd.env("T3CODE_HOME", hd.join(".t3"));
                            }
                        }
                        cmd.creation_flags(CREATE_NO_WINDOW);
                        return Ok(cmd);
                    }
                }
            }
            let mut cmd = Command::new("cmd");
            cmd.args(["/C", &cli_path]);
            cmd.creation_flags(CREATE_NO_WINDOW);
            return Ok(cmd);
        }
        let mut cmd = Command::new(cli_path);
        cmd.creation_flags(CREATE_NO_WINDOW);
        Ok(cmd)
    }

    #[cfg(not(windows))]
    {
        Ok(Command::new(cli_path))
    }
}

fn run_t3_cli(args: &[String], stdin_text: Option<&str>) -> Result<(bool, String, String), String> {
    let mut cmd = build_t3_command()?;
    cmd.args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if stdin_text.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 T3 Code CLI 失败: {e}"))?;

    if let Some(payload) = stdin_text {
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(payload.as_bytes())
                .map_err(|e| format!("向 T3 Code CLI 写入提示词失败: {e}"))?;
        }
    }

    let output = child
        .wait_with_output()
        .map_err(|e| format!("等待 T3 Code CLI 返回失败: {e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    Ok((output.status.success(), stdout, stderr))
}

fn open_default_t3_state_db_readonly() -> Option<Connection> {
    let home = dirs::home_dir()?;
    let db_path = home.join(".t3").join("userdata").join("statev2.sqlite");
    if !db_path.is_file() {
        return None;
    }
    let conn = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let _ = conn.busy_timeout(std::time::Duration::from_millis(800));
    Some(conn)
}

fn find_t3_project_id_in_sqlite(project_path: &str) -> Option<String> {
    let target_key = path_key(project_path);
    let conn = open_default_t3_state_db_readonly()?;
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

fn try_list_t3_project_threads_from_sqlite(project_path: &str) -> Option<Vec<T3ThreadItem>> {
    let conn = open_default_t3_state_db_readonly()?;
    let target_key = path_key(project_path);
    let mut pid: Option<String> = None;
    {
        let mut stmt = conn
            .prepare("SELECT project_id, workspace_root FROM projection_projects WHERE deleted_at IS NULL")
            .ok()?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .ok()?;
        for row in rows.flatten() {
            if path_key(&row.1) == target_key {
                pid = Some(row.0);
                break;
            }
        }
    }
    let Some(project_id) = pid else {
        return Some(Vec::new());
    };

    query_project_threads(&conn, &project_id)
}

pub(crate) fn query_project_threads(conn: &Connection, project_id: &str) -> Option<Vec<T3ThreadItem>> {
    let (running, waiting, children) = crate::t3code::t3_project_thread_activity(conn);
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

pub fn get_t3_cli_status() -> T3CliStatus {
    static T3_CLI_CACHE: OnceLock<Mutex<Option<(String, u128, T3CliStatus)>>> = OnceLock::new();

    let Some(bin) = resolve_t3_cli() else {
        return T3CliStatus {
            available: false,
            binary_path: None,
            version: None,
        };
    };
    let mtime_ns = fs::metadata(&bin)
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

    let version = run_t3_cli(&["--version".to_string()], None)
        .ok()
        .filter(|(ok, _, _)| *ok)
        .map(|(_, out, _)| out.lines().next().unwrap_or("").trim().to_string())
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
    project_path: &str,
    title: Option<&str>,
) -> Result<String, String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    if find_t3_project_id_in_sqlite(project_path).is_some() {
        return Ok("项目已在 T3 Code 中注册".to_string());
    }
    let mut args = vec!["project".to_string(), "add".to_string()];
    if let Some(t) = title.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--title".to_string());
        args.push(t.to_string());
    }
    args.push(project_path.to_string());

    let (ok, stdout, stderr) = run_t3_cli(&args, None)?;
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
pub fn open_t3_app_project(project_path: &str, title: Option<&str>) -> Result<(), String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    // Best-effort ensure project exists in T3 Code before focusing
    let _ = ensure_t3_project_registered(project_path, title);

    let mut cmd = build_t3_command()?;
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

pub fn list_t3_project_threads(project_path: &str) -> Result<Vec<T3ThreadItem>, String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    // Fast path: read directly from statev2.sqlite (<2ms vs ~440ms cold Electron spawn)
    if let Some(threads) = try_list_t3_project_threads_from_sqlite(project_path) {
        return Ok(threads);
    }
    let args = vec![
        "thread".to_string(),
        "list".to_string(),
        "--project".to_string(),
        project_path.to_string(),
        "--json".to_string(),
    ];
    let (ok, stdout, stderr) = run_t3_cli(&args, None)?;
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
    // Ensure the project is registered in T3 Code before starting a thread
    let _ = ensure_t3_project_registered(project_path, None);

    let args = build_t3_thread_start_args(project_path, title, worktree_base, settings);
    let (ok, stdout, stderr) = run_t3_cli(&args, Some(clean_prompt))?;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_t3_cmd_launcher_extracts_electron_exe_and_entry() {
        let sample = r#"@echo off
set "T3CODE_CLI_PATH=C:\Users\baozi\.t3\bin\t3.cmd"
if not defined T3CODE_HOME set "T3CODE_HOME=C:\Users\baozi\.t3"
set "ELECTRON_RUN_AS_NODE=1"
"C:\Users\baozi\AppData\Local\Programs\t3code\T3 Code (Beta).exe" "C:\Users\baozi\AppData\Local\Programs\t3code\resources\server.asar\apps\server\dist\bin.mjs" %*
"#;
        let (exe, entry, home) = parse_t3_cmd_launcher(sample).expect("should parse t3.cmd");
        assert!(exe.to_string_lossy().ends_with("T3 Code (Beta).exe"));
        assert!(entry.to_string_lossy().ends_with("bin.mjs"));
        assert_eq!(home.as_deref(), Some(r"C:\Users\baozi\.t3"));
    }

    #[test]
    fn test_parse_t3_thread_list_json() {
        let sample = r#"[{"threadId":"t-1","title":"重构认证","status":"running","providerInstanceId":"antigravity","model":"gemini-4-neon","settled":false,"pinned":true,"itemCount":42,"updatedAt":"2026-12-08T00:00:00Z","link":"https://app.t3.codes/threads/e/t-1"}]"#;
        let items = parse_t3_thread_list_json(sample).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].thread_id, "t-1");
        assert_eq!(items[0].status, "running");
        assert!(items[0].pinned);
        assert_eq!(items[0].item_count, 42);
    }

    #[test]
    fn test_build_t3_thread_start_args_handles_provider_model_and_worktree() {
        let settings = AppSettings {
            t3_default_provider: "antigravity".to_string(),
            t3_default_model: "gemini-4-neon".to_string(),
            ..Default::default()
        };
        let args = build_t3_thread_start_args(
            r"E:\code\AI项目管理器",
            Some("修复登录"),
            Some("main"),
            &settings,
        );
        assert!(args.contains(&"--title".to_string()));
        assert!(args.contains(&"--provider".to_string()));
        assert!(args.contains(&"--model".to_string()));
        assert!(args.contains(&"--worktree".to_string()));
        assert_eq!(args.last().map(String::as_str), Some("-"));
    }

    #[test]
    fn test_parse_t3_thread_start_json() {
        let sample = r#"{"threadId":"abc-123","title":"测试任务","status":"starting","link":"https://app.t3.codes/threads/e/abc-123"}"#;
        let rep = parse_t3_thread_start_json(sample, None);
        assert_eq!(rep.thread_id, "abc-123");
        assert_eq!(rep.title, "测试任务");
        assert!(rep.link.is_some());
    }
}
