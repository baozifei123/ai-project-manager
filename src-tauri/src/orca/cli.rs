use super::{ORCA_ACTION_TIMEOUT_MS, ORCA_READ_TIMEOUT_MS};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone)]
pub struct ResolvedOrcaCli {
    pub path: PathBuf,
    pub source: &'static str, // "env" | "override" | "path" | "default_install"
}

#[derive(Debug, Clone)]
pub struct OrcaCliEnvelope {
    pub ok: bool,
    pub result: Value,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub runtime_id: Option<String>,
}

#[derive(Debug, Clone)]
pub enum OrcaCliError {
    NotFound,
    RuntimeUnavailable(String),
    Timeout(u64),
    CommandFailed(String),
    InvalidJson(String),
    Validation(String),
}

impl std::fmt::Display for OrcaCliError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotFound => write!(f, "未检测到 orca CLI"),
            Self::RuntimeUnavailable(msg) => write!(f, "Orca 运行时离线或暂不可用: {msg}"),
            Self::Timeout(ms) => write!(f, "orca CLI 执行超时 ({ms}ms)"),
            Self::CommandFailed(msg) => write!(f, "orca CLI 执行失败: {msg}"),
            Self::InvalidJson(msg) => write!(f, "orca CLI 返回非法 JSON: {msg}"),
            Self::Validation(msg) => write!(f, "参数校验失败: {msg}"),
        }
    }
}

impl OrcaCliError {
    pub fn is_runtime_unavailable(&self) -> bool {
        matches!(self, Self::RuntimeUnavailable(_) | Self::Timeout(_))
    }
}

#[derive(Default)]
struct BackoffState {
    consecutive_failures: u32,
    until: Option<Instant>,
    until_unix_ts: Option<i64>,
    last_error: Option<String>,
}

static BACKOFF_STATE: Mutex<BackoffState> = Mutex::new(BackoffState {
    consecutive_failures: 0,
    until: None,
    until_unix_ts: None,
    last_error: None,
});

pub fn current_backoff_status() -> Option<(i64, String)> {
    let guard = BACKOFF_STATE.lock().ok()?;
    let until = guard.until?;
    if Instant::now() < until {
        return Some((
            guard.until_unix_ts.unwrap_or(0),
            guard
                .last_error
                .clone()
                .unwrap_or_else(|| "Orca 运行时暂不可用（退避中）".to_string()),
        ));
    }
    None
}

pub fn record_cli_success() {
    if let Ok(mut guard) = BACKOFF_STATE.lock() {
        guard.consecutive_failures = 0;
        guard.until = None;
        guard.until_unix_ts = None;
        guard.last_error = None;
    }
}

pub fn record_runtime_unavailable(err: &str) {
    if let Ok(mut guard) = BACKOFF_STATE.lock() {
        guard.consecutive_failures = guard.consecutive_failures.saturating_add(1);
        let secs = match guard.consecutive_failures {
            1 => 10u64,
            2 => 20u64,
            3 => 40u64,
            _ => 60u64,
        };
        guard.until = Some(Instant::now() + Duration::from_secs(secs));
        let now_unix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        guard.until_unix_ts = Some(now_unix + secs as i64);
        guard.last_error = Some(err.to_string());
    }
}

/// Records a transient CLI read timeout.
/// A single timeout (e.g. Orca momentarily busy with many concurrent workers) does NOT
/// engage global backoff so the next floating-ball poll can retry immediately instead of
/// short-circuiting and punching through the grace window.
pub fn record_read_timeout(err: &str) {
    if let Ok(mut guard) = BACKOFF_STATE.lock() {
        guard.consecutive_failures = guard.consecutive_failures.saturating_add(1);
        guard.last_error = Some(err.to_string());
        if guard.consecutive_failures < 2 {
            return;
        }
        let secs = match guard.consecutive_failures {
            2 => 10u64,
            3 => 20u64,
            4 => 40u64,
            _ => 60u64,
        };
        guard.until = Some(Instant::now() + Duration::from_secs(secs));
        let now_unix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        guard.until_unix_ts = Some(now_unix + secs as i64);
    }
}

pub fn reset_backoff() {
    record_cli_success();
}

/// Resolve the `orca` executable strictly following ADR-0006 priority:
/// 1. `ORCA_CLI_COMMAND` env var
/// 2. Settings override (`cli_path_override`)
/// 3. `PATH` lookup (`orca.exe` / `orca`)
/// 4. Windows default install `%LOCALAPPDATA%\Programs\orca\resources\bin\orca.exe`
pub fn resolve_orca_cli(cli_path_override: Option<&str>) -> Option<ResolvedOrcaCli> {
    if let Ok(env_val) = std::env::var("ORCA_CLI_COMMAND") {
        let trimmed = env_val.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_file() {
                return Some(ResolvedOrcaCli {
                    path: p,
                    source: "env",
                });
            }
            if let Some(found) = find_in_path(trimmed) {
                return Some(ResolvedOrcaCli {
                    path: found,
                    source: "env",
                });
            }
        }
    }

    if let Some(ov) = cli_path_override.map(str::trim).filter(|s| !s.is_empty()) {
        let p = PathBuf::from(ov);
        if p.is_file() {
            return Some(ResolvedOrcaCli {
                path: p,
                source: "override",
            });
        }
    }

    #[cfg(windows)]
    let candidates = ["orca.exe", "orca.cmd", "orca"];
    #[cfg(not(windows))]
    let candidates = ["orca-ide", "orca"];

    for name in candidates {
        if let Some(found) = find_in_path(name) {
            return Some(ResolvedOrcaCli {
                path: found,
                source: "path",
            });
        }
    }

    #[cfg(windows)]
    {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let default_bin = PathBuf::from(local_app_data)
                .join("Programs")
                .join("orca")
                .join("resources")
                .join("bin")
                .join("orca.exe");
            if default_bin.is_file() {
                return Some(ResolvedOrcaCli {
                    path: default_bin,
                    source: "default_install",
                });
            }
        }
    }

    None
}

pub fn is_orca_cli_installed(cli_path_override: Option<&str>) -> bool {
    resolve_orca_cli(cli_path_override).is_some()
}

fn find_in_path(name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Input validators (prevent CLI flag injection)
// ---------------------------------------------------------------------------

pub fn normalize_orca_session_id(raw: &str) -> Result<String, OrcaCliError> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix("orca_session_id:")
        .unwrap_or(trimmed)
        .trim();
    if stripped.is_empty() || stripped.len() > 128 || stripped.starts_with('-') {
        return Err(OrcaCliError::Validation("无效的 Orca Session ID".into()));
    }
    if !stripped
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':'))
    {
        return Err(OrcaCliError::Validation(
            "Orca Session ID 包含非法字符".into(),
        ));
    }
    Ok(stripped.to_string())
}

pub fn format_orca_session_address(raw: &str) -> Result<String, OrcaCliError> {
    let id = normalize_orca_session_id(raw)?;
    Ok(format!("orca_session_id:{id}"))
}

pub fn validate_cli_token(label: &str, raw: &str) -> Result<String, OrcaCliError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 160 || trimmed.starts_with('-') {
        return Err(OrcaCliError::Validation(format!("无效的 {label}")));
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || matches!(c, '\0' | '\r' | '\n'))
    {
        return Err(OrcaCliError::Validation(format!("{label} 包含非法控制字符")));
    }
    Ok(trimmed.to_string())
}

pub fn validate_surface(raw: &str) -> Result<String, OrcaCliError> {
    let trimmed = raw.trim().to_ascii_lowercase();
    match trimmed.as_str() {
        "chat" | "terminal" => Ok(trimmed),
        _ => Err(OrcaCliError::Validation(
            "surface 仅支持 chat 或 terminal".into(),
        )),
    }
}

pub fn validate_worktree_selector(raw: &str) -> Result<String, OrcaCliError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 512 || trimmed.starts_with('-') {
        return Err(OrcaCliError::Validation("无效的 worktree 选择器".into()));
    }
    if trimmed
        .chars()
        .any(|c| matches!(c, '\0' | '\r' | '\n'))
    {
        return Err(OrcaCliError::Validation("worktree 选择器包含换行符".into()));
    }
    Ok(trimmed.to_string())
}

// ---------------------------------------------------------------------------
// Subprocess execution with timeout & JSON envelope parsing
// ---------------------------------------------------------------------------

pub fn run_orca_read_json(
    cli_path_override: Option<&str>,
    args: &[String],
) -> Result<OrcaCliEnvelope, OrcaCliError> {
    run_orca_json_with_timeout(cli_path_override, args, ORCA_READ_TIMEOUT_MS, false)
}

pub fn run_orca_action_json(
    cli_path_override: Option<&str>,
    args: &[String],
) -> Result<OrcaCliEnvelope, OrcaCliError> {
    run_orca_json_with_timeout(cli_path_override, args, ORCA_ACTION_TIMEOUT_MS, true)
}

pub fn run_orca_json_with_timeout(
    cli_path_override: Option<&str>,
    args: &[String],
    timeout_ms: u64,
    bypass_backoff: bool,
) -> Result<OrcaCliEnvelope, OrcaCliError> {
    let resolved = resolve_orca_cli(cli_path_override).ok_or(OrcaCliError::NotFound)?;

    if !bypass_backoff {
        if let Some((_, msg)) = current_backoff_status() {
            return Err(OrcaCliError::RuntimeUnavailable(msg));
        }
    }

    let raw_out = exec_cli_capture(&resolved.path, args, timeout_ms)?;
    let env = parse_command_envelope(args, &raw_out)?;

    if !env.ok {
        let code = env.error_code.as_deref().unwrap_or("");
        let msg = env
            .error_message
            .clone()
            .unwrap_or_else(|| "Orca 命令返回 ok=false".to_string());
        if is_unavailable_error(code, &msg) {
            record_runtime_unavailable(&msg);
            return Err(OrcaCliError::RuntimeUnavailable(msg));
        }
        return Err(OrcaCliError::CommandFailed(if code.is_empty() {
            msg
        } else {
            format!("[{code}] {msg}")
        }));
    }

    record_cli_success();
    Ok(env)
}

fn is_unavailable_error(code: &str, msg: &str) -> bool {
    let c = code.to_ascii_lowercase();
    let m = msg.to_ascii_lowercase();
    c.contains("runtime_unavailable")
        || c.contains("not_running")
        || c.contains("connection_refused")
        || m.contains("runtime_unavailable")
        || m.contains("not running")
        || m.contains("cannot connect")
        || m.contains("econnrefused")
        || m.contains("enoent")
}

fn exec_cli_capture(
    exe: &Path,
    args: &[String],
    timeout_ms: u64,
) -> Result<String, OrcaCliError> {
    let mut cmd = Command::new(exe);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| OrcaCliError::CommandFailed(format!("拉起 orca 进程失败: {e}")))?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let out_handle = std::thread::spawn(move || -> Vec<u8> {
        let mut buf = Vec::new();
        if let Some(mut s) = stdout_pipe {
            let _ = std::io::Read::read_to_end(&mut s, &mut buf);
        }
        buf
    });
    let err_handle = std::thread::spawn(move || -> Vec<u8> {
        let mut buf = Vec::new();
        if let Some(mut s) = stderr_pipe {
            let _ = std::io::Read::read_to_end(&mut s, &mut buf);
        }
        buf
    });

    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    record_read_timeout(&format!("orca CLI 超时 ({timeout_ms}ms)"));
                    return Err(OrcaCliError::Timeout(timeout_ms));
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(e) => {
                let _ = child.kill();
                return Err(OrcaCliError::CommandFailed(format!("等待 orca 失败: {e}")));
            }
        }
    };

    let stdout_bytes = out_handle.join().unwrap_or_default();
    let stderr_bytes = err_handle.join().unwrap_or_default();
    let stdout = String::from_utf8_lossy(&stdout_bytes).trim().to_string();
    let stderr = String::from_utf8_lossy(&stderr_bytes).trim().to_string();

    if !stdout.is_empty() && stdout.starts_with('{') {
        return Ok(stdout);
    }
    if !stderr.is_empty() && stderr.starts_with('{') {
        return Ok(stderr);
    }

    if !status.success() {
        let combined = if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("退出码 {:?}", status.code())
        };
        if is_unavailable_error("", &combined) {
            record_runtime_unavailable(&combined);
            return Err(OrcaCliError::RuntimeUnavailable(combined));
        }
        return Err(OrcaCliError::CommandFailed(combined));
    }

    Ok(stdout)
}

// An absent collection is a protocol error, never an authoritative empty snapshot.
pub(crate) fn parse_command_envelope(
    args: &[String],
    raw: &str,
) -> Result<OrcaCliEnvelope, OrcaCliError> {
    let env = parse_orca_envelope(raw)?;
    if env.ok
        && matches!(args, [module, action, ..] if module == "worktree" && action == "ps")
        && !env.result.get("worktrees").is_some_and(Value::is_array)
    {
        return Err(OrcaCliError::InvalidJson("worktree ps 缺少有效的 result.worktrees 数组".into()));
    }
    Ok(env)
}

pub(crate) fn parse_orca_envelope(raw: &str) -> Result<OrcaCliEnvelope, OrcaCliError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(OrcaCliError::InvalidJson("空输出".into()));
    }
    let val: Value = serde_json::from_str(trimmed)
        .or_else(|_| {
            // Some CLI builds may print a prefix line before the JSON envelope.
            if let Some(idx) = trimmed.find('{') {
                serde_json::from_str(&trimmed[idx..])
            } else {
                Err(serde_json::Error::io(std::io::Error::other("missing json")))
            }
        })
        .map_err(|e| OrcaCliError::InvalidJson(e.to_string()))?;

    let ok = val.get("ok").and_then(Value::as_bool).unwrap_or(true);
    let result = val.get("result").cloned().unwrap_or(Value::Null);
    let runtime_id = val
        .get("_meta")
        .and_then(|m| m.get("runtimeId"))
        .and_then(Value::as_str)
        .map(str::to_string);

    let (error_code, error_message) = if let Some(err) = val.get("error") {
        if let Some(obj) = err.as_object() {
            let code = obj
                .get("code")
                .and_then(Value::as_str)
                .map(str::to_string);
            let msg = obj
                .get("message")
                .and_then(Value::as_str)
                .or_else(|| obj.get("detail").and_then(Value::as_str))
                .map(str::to_string);
            (code, msg)
        } else if let Some(s) = err.as_str() {
            (None, Some(s.to_string()))
        } else {
            (None, None)
        }
    } else {
        (None, None)
    };

    Ok(OrcaCliEnvelope {
        ok,
        result,
        error_code,
        error_message,
        runtime_id,
    })
}
