use super::*;
use crate::models::normalize_display_path;
use serde_json::Value;
use std::fs;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;
// ============================================================================
// Path, Runtime & Launcher Discovery
// ============================================================================

pub fn resolve_t3_home(override_path: Option<&str>) -> PathBuf {
    if let Some(raw) = override_path {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(env_home) = std::env::var("T3CODE_HOME") {
        let trimmed = env_home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".t3")
}

pub(super) fn resolve_t3_cli(t3_home: &Path) -> Option<PathBuf> {
    #[cfg(windows)]
    let candidates = [
        t3_home.join("bin").join("t3.cmd"),
        t3_home.join("bin").join("t3.exe"),
    ];
    #[cfg(not(windows))]
    let candidates = [t3_home.join("bin").join("t3")];

    for c in candidates {
        if c.is_file() {
            return Some(c);
        }
    }

    if let Some(path_os) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_os) {
            #[cfg(windows)]
            let names = ["t3.cmd", "t3.exe"];
            #[cfg(not(windows))]
            let names = ["t3"];
            for name in names {
                let p = dir.join(name);
                if p.is_file() {
                    return Some(p);
                }
            }
        }
    }
    None
}

fn resolve_t3_desktop_exe(t3_home: &Path, cli_path: Option<&Path>) -> Option<PathBuf> {
    // 1. Parse t3.cmd wrapper if present (most accurate on Windows)
    if let Some(cli) = cli_path {
        if let Ok(content) = fs::read_to_string(cli) {
            for line in content.lines() {
                if let Some(start) = line.find('"') {
                    let rest = &line[start + 1..];
                    if let Some(end) = rest.find('"') {
                        let candidate = &rest[..end];
                        if candidate.to_lowercase().ends_with(".exe")
                            && candidate.to_lowercase().contains("t3")
                        {
                            let p = PathBuf::from(candidate);
                            if p.is_file() {
                                return Some(p);
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. Fallback: %LOCALAPPDATA%\Programs\t3code\*.exe
    #[cfg(windows)]
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let dir = PathBuf::from(local_app_data).join("Programs").join("t3code");
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_file() {
                    if let Some(name) = p.file_name().and_then(|s| s.to_str()) {
                        let lower = name.to_lowercase();
                        if lower.starts_with("t3 code") && lower.ends_with(".exe") {
                            return Some(p);
                        }
                    }
                }
            }
        }
    }

    let _ = t3_home;
    None
}

#[derive(Debug, Clone)]
pub(super) struct RuntimeMetadata {
    pub(super) host: String,
    pub(super) port: u16,
    pub(super) origin: String,
    pub(super) pid: Option<u32>,
    pub(super) server_version: Option<String>,
    pub(super) started_at: Option<String>,
}

pub(super) fn read_runtime_metadata(t3_home: &Path) -> Option<RuntimeMetadata> {
    let path = t3_home.join("userdata").join("server-runtime.json");
    let raw = fs::read_to_string(path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let host = val
        .get("host")
        .and_then(|v| v.as_str())
        .unwrap_or("127.0.0.1")
        .to_string();
    let port = val.get("port").and_then(|v| v.as_u64())? as u16;
    let origin = val
        .get("origin")
        .and_then(|v| v.as_str())
        .map(|s| s.trim_end_matches('/').to_string())
        .unwrap_or_else(|| format!("http://{host}:{port}"));
    let pid = val.get("pid").and_then(|v| v.as_u64()).map(|n| n as u32);
    let server_version = val
        .get("serverVersion")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let started_at = val
        .get("startedAt")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    Some(RuntimeMetadata {
        host,
        port,
        origin,
        pid,
        server_version,
        started_at,
    })
}

pub(super) fn check_tcp_alive(host: &str, port: u16) -> bool {
    let addr_str = format!("{host}:{port}");
    if let Ok(sock) = addr_str.parse::<SocketAddr>() {
        return TcpStream::connect_timeout(&sock, Duration::from_millis(500)).is_ok();
    }
    // Fallback for hostnames like localhost
    use std::net::ToSocketAddrs;
    if let Ok(addrs) = addr_str.to_socket_addrs() {
        for sock in addrs {
            if TcpStream::connect_timeout(&sock, Duration::from_millis(500)).is_ok() {
                return true;
            }
        }
    }
    false
}

pub fn get_t3_environment_status(home_override: Option<&str>) -> T3EnvironmentStatus {
    let t3_home = resolve_t3_home(home_override);
    let state_db_path = t3_home.join("userdata").join("statev2.sqlite");
    let state_db_exists = state_db_path.is_file();
    let state_db_bytes = fs::metadata(&state_db_path).map(|m| m.len()).unwrap_or(0);
    let worktrees_dir = t3_home.join("worktrees");
    let cli_path = resolve_t3_cli(&t3_home);
    let desktop_exe_path = resolve_t3_desktop_exe(&t3_home, cli_path.as_deref());

    let runtime = read_runtime_metadata(&t3_home);
    let (server_online, server_origin, server_pid, server_version, server_started_at) =
        if let Some(rt) = runtime {
            let alive = check_tcp_alive(&rt.host, rt.port);
            (
                alive,
                Some(rt.origin),
                rt.pid,
                rt.server_version,
                rt.started_at,
            )
        } else {
            (false, None, None, None, None)
        };

    T3EnvironmentStatus {
        t3_home: normalize_display_path(&t3_home.to_string_lossy()),
        state_db_path: normalize_display_path(&state_db_path.to_string_lossy()),
        state_db_exists,
        state_db_bytes,
        worktrees_dir: normalize_display_path(&worktrees_dir.to_string_lossy()),
        cli_path: cli_path.map(|p| normalize_display_path(&p.to_string_lossy())),
        desktop_exe_path: desktop_exe_path.map(|p| normalize_display_path(&p.to_string_lossy())),
        server_online,
        server_origin,
        server_pid,
        server_version,
        server_started_at,
    }
}

pub fn launch_t3_app(
    home_override: Option<&str>,
    project_path: Option<&str>,
) -> Result<String, String> {
    let env = get_t3_environment_status(home_override);
    if env.server_online {
        if let (Some(cli), Some(proj)) = (env.cli_path.as_deref(), project_path) {
            let output = run_t3_cli_raw(
                Path::new(cli),
                Path::new(&env.t3_home),
                &["app", proj],
                None,
            )?;
            if output.status.success() {
                return Ok(format!("已在 T3 Code 中打开项目：{proj}"));
            }
        }
    }

    if let Some(exe) = env.desktop_exe_path {
        let mut cmd = Command::new(&exe);
        if let Some(proj) = project_path {
            cmd.arg(proj);
        }
        cmd.spawn()
            .map_err(|e| format!("启动 T3 Code 桌面端失败 ({exe}): {e}"))?;
        return Ok("已拉起 T3 Code 桌面端，请等待几秒后点击刷新".to_string());
    }

    if let Some(cli) = env.cli_path {
        let mut cmd = build_t3_cli_command(Path::new(&cli), Path::new(&env.t3_home));
        cmd.arg("--base-dir").arg(&env.t3_home);
        if let Some(proj) = project_path {
            cmd.arg("app").arg(proj);
        }
        cmd.spawn()
            .map_err(|e| format!("通过 t3 CLI 拉起失败: {e}"))?;
        return Ok("已通过 t3 CLI 拉起 T3 Code".to_string());
    }

    Err("未在本机找到 T3 Code 桌面端或 t3 CLI，请检查 T3CODE_HOME 设置或先安装 T3 Code".to_string())
}

