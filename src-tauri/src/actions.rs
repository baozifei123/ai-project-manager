use crate::models::{ActionJobEvent, ArchiveReleaseInput, CreateProjectScaffoldInput};
use crate::scanner::normalize_semver_str;
use serde_json::{Map, Value};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;
use tauri::{AppHandle, Emitter};
use uuid::Uuid;
use zip::write::SimpleFileOptions;
use zip::CompressionMethod;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(windows)]
const RUN_REG_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(windows)]
const RUN_REG_VALUE: &str = "AIProjectManager";
const AUTOSTART_TASK_NAME: &str = "AIProjectManager";

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutostartStatus {
    pub enabled: bool,
    pub silent_launch: bool,
    pub battery_safe: bool,
    pub points_to_current_exe: bool,
    pub task_name: String,
}

impl Default for AutostartStatus {
    fn default() -> Self {
        Self {
            enabled: false,
            silent_launch: false,
            battery_safe: false,
            points_to_current_exe: false,
            task_name: AUTOSTART_TASK_NAME.to_string(),
        }
    }
}

#[cfg(windows)]
fn has_legacy_reg_autostart() -> bool {
    Command::new("reg")
        .args(["query", RUN_REG_KEY, "/v", RUN_REG_VALUE])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

#[cfg(windows)]
fn delete_legacy_reg_autostart() {
    let _ = Command::new("reg")
        .args(["delete", RUN_REG_KEY, "/v", RUN_REG_VALUE, "/f"])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
}

#[cfg(windows)]
fn xml_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

#[cfg(windows)]
fn current_user_sid() -> Option<String> {
    let out = Command::new("whoami")
        .args(["/user", "/fo", "csv", "/nh"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    text.split(|c: char| c == '"' || c == ',' || c.is_whitespace())
        .find(|token| token.starts_with("S-1-5-") && token.len() > 10)
        .map(|token| token.to_string())
}

/// Task XML is generated explicitly instead of using `schtasks /Create` defaults:
/// schtasks defaults block startup on battery and kill tasks after 72 hours, which
/// silently breaks login autostart on laptops and long-running tray apps.
#[cfg(windows)]
fn build_autostart_task_xml(exe: &Path, user_sid: &str, silent_launch: bool) -> String {
    let arguments = if silent_launch {
        "      <Arguments>--silent</Arguments>\n"
    } else {
        ""
    };
    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>AI 项目管理器 · 登录时自动启动（电池供电可用、无执行时限）</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>{sid}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>{exe}</Command>
{arguments}    </Exec>
  </Actions>
</Task>
"#,
        sid = xml_escape(user_sid),
        exe = xml_escape(&exe.to_string_lossy()),
        arguments = arguments,
    )
}

#[cfg(windows)]
fn query_autostart_task_xml() -> Option<String> {
    let out = Command::new("schtasks")
        .args(["/Query", "/TN", AUTOSTART_TASK_NAME, "/XML"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).to_string())
}

pub fn is_launch_at_login_enabled() -> bool {
    #[cfg(windows)]
    {
        Command::new("schtasks")
            .args(["/Query", "/TN", AUTOSTART_TASK_NAME])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }
    #[cfg(not(windows))]
    {
        false
    }
}

pub fn autostart_status() -> AutostartStatus {
    #[cfg(windows)]
    {
        let Some(xml) = query_autostart_task_xml() else {
            return AutostartStatus::default();
        };
        let exe_name = std::env::current_exe()
            .ok()
            .and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_lowercase()))
            .unwrap_or_else(|| "ai-project-manager.exe".to_string());
        AutostartStatus {
            enabled: true,
            silent_launch: xml.contains("<Arguments>--silent</Arguments>"),
            battery_safe: xml.contains("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>")
                && xml.contains("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>"),
            points_to_current_exe: xml.to_lowercase().contains(&exe_name),
            task_name: AUTOSTART_TASK_NAME.to_string(),
        }
    }
    #[cfg(not(windows))]
    {
        AutostartStatus::default()
    }
}

pub fn set_autostart(enabled: bool, silent_launch: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        if !enabled {
            let _ = Command::new("schtasks")
                .args(["/Delete", "/TN", AUTOSTART_TASK_NAME, "/F"])
                .creation_flags(CREATE_NO_WINDOW)
                .output();
            delete_legacy_reg_autostart();
            return Ok(());
        }

        let exe = std::env::current_exe()
            .map_err(|e| format!("无法获取当前程序路径: {e}"))?;
        let user_sid = current_user_sid().unwrap_or_else(|| {
            let domain = std::env::var("USERDOMAIN").unwrap_or_default();
            let user = std::env::var("USERNAME").unwrap_or_default();
            format!("{domain}\\{user}")
        });
        let xml = build_autostart_task_xml(&exe, &user_sid, silent_launch);

        let temp_path =
            std::env::temp_dir().join(format!("ai-pm-autostart-{}.xml", Uuid::new_v4()));
        let mut bytes = Vec::with_capacity(xml.len() * 2 + 2);
        bytes.extend_from_slice(&[0xFF, 0xFE]);
        for unit in xml.encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        fs::write(&temp_path, bytes)
            .map_err(|e| format!("写入自启任务定义失败: {e}"))?;

        let temp_arg = temp_path.to_string_lossy().to_string();
        let out = Command::new("schtasks")
            .args(["/Create", "/TN", AUTOSTART_TASK_NAME, "/XML", &temp_arg, "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("创建开机自启任务失败: {e}"))?;
        let _ = fs::remove_file(&temp_path);

        if out.status.success() {
            delete_legacy_reg_autostart();
            Ok(())
        } else {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
            Err(if !err.is_empty() { err } else { stdout })
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (enabled, silent_launch);
        Err("当前仅支持 Windows 平台".to_string())
    }
}

/// Idempotently rebuild the scheduled task on every startup when autostart is enabled,
/// so stale exe paths, legacy battery policies, and missing `--silent` args self-heal.
pub fn repair_autostart_if_enabled(silent_launch: bool) {
    #[cfg(windows)]
    {
        if has_legacy_reg_autostart() || is_launch_at_login_enabled() {
            let _ = set_autostart(true, silent_launch);
        }
    }
    #[cfg(not(windows))]
    {
        let _ = silent_launch;
    }
}

/// Normalize a filesystem path for Windows `explorer.exe`:
/// - Converts forward slashes `/` to backslashes `\` (Explorer silently falls back to
///   "Documents / Home" when given mixed slashes even though `Path::exists()` returns true).
/// - Strips `\\?\` / `\\?\UNC\` extended verbatim prefixes produced by `fs::canonicalize`,
///   which `explorer.exe` also rejects silently.
pub fn normalize_windows_explorer_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let replaced = trimmed.replace('/', "\\");
    let stripped = if let Some(unc) = replaced.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(rest) = replaced.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        replaced
    };
    // Preserve drive root like `C:\`, strip redundant trailing backslashes elsewhere
    if stripped.len() > 3 && stripped.ends_with('\\') {
        stripped.trim_end_matches('\\').to_string()
    } else {
        stripped
    }
}

pub fn open_in_explorer(path: &str) -> Result<(), String> {
    let raw_trimmed = path.trim();
    if raw_trimmed.is_empty() {
        return Err("路径为空".to_string());
    }
    let p = Path::new(raw_trimmed);
    if !p.exists() {
        return Err(format!("路径不存在: {raw_trimmed}"));
    }
    #[cfg(windows)]
    {
        let resolved = fs::canonicalize(p)
            .map(|c| normalize_windows_explorer_path(&c.to_string_lossy()))
            .unwrap_or_else(|_| normalize_windows_explorer_path(raw_trimmed));
        if p.is_file() {
            let safe = resolved.replace('"', "");
            Command::new("explorer.exe")
                .raw_arg(format!("/select,\"{safe}\""))
                .spawn()
                .map_err(|e| format!("打开资源管理器定位文件失败: {e}"))?;
        } else {
            Command::new("explorer.exe")
                .arg(&resolved)
                .spawn()
                .map_err(|e| format!("打开资源管理器失败: {e}"))?;
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        Err("当前仅支持 Windows 平台".to_string())
    }
}

pub fn run_command_template(template: &str, path: &str) -> Result<(), String> {
    if !Path::new(path).exists() {
        return Err("目标路径不存在".to_string());
    }
    let rendered = template.replace("{path}", path);
    #[cfg(windows)]
    {
        // Use cmd /C so .CMD shims like `code` and GUI launchers like `wt.exe` both work cleanly
        Command::new("cmd")
            .raw_arg("/C")
            .raw_arg(&rendered)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("执行命令失败 ({rendered}): {e}"))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = rendered;
        Err("当前仅支持 Windows 平台".to_string())
    }
}

pub fn open_claude_init_terminal(project_path: &str) -> Result<(), String> {
    open_claude_terminal(project_path, &[])
}

pub fn open_claude_continue_terminal(project_path: &str) -> Result<(), String> {
    open_claude_terminal(project_path, &["--continue"])
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct ClaudeNotifyState {
    #[serde(default)]
    pub hwnd: Option<i64>,
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub proc: Option<String>,
}

fn is_safe_claude_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Locate a ClaudeCodeNotify JSON state file for a session by exact `session_id`, exact `job_id`,
/// or newest `<job_id>-*.json` prefix match.
pub fn resolve_claude_notify_state_in_dir(
    notify_dir: &Path,
    job_id: &str,
    session_id: Option<&str>,
) -> Option<ClaudeNotifyState> {
    if !notify_dir.is_dir() {
        return None;
    }
    if let Some(sid) = session_id.map(str::trim).filter(|s| is_safe_claude_id(s)) {
        let exact = notify_dir.join(format!("{sid}.json"));
        if let Ok(raw) = fs::read_to_string(&exact) {
            if let Ok(parsed) = serde_json::from_str::<ClaudeNotifyState>(&raw) {
                return Some(parsed);
            }
        }
    }
    let jid = job_id.trim();
    if !is_safe_claude_id(jid) {
        return None;
    }
    let exact_job = notify_dir.join(format!("{jid}.json"));
    if let Ok(raw) = fs::read_to_string(&exact_job) {
        if let Ok(parsed) = serde_json::from_str::<ClaudeNotifyState>(&raw) {
            return Some(parsed);
        }
    }

    let prefix_lower = format!("{}-", jid.to_lowercase());
    let mut best: Option<(std::time::SystemTime, ClaudeNotifyState)> = None;
    if let Ok(entries) = fs::read_dir(notify_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let lower = name.to_lowercase();
            if !lower.ends_with(".json") || !lower.starts_with(&prefix_lower) {
                continue;
            }
            let Ok(raw) = fs::read_to_string(&path) else {
                continue;
            };
            let Ok(parsed) = serde_json::from_str::<ClaudeNotifyState>(&raw) else {
                continue;
            };
            let mtime = entry
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
            if best.as_ref().map(|(t, _)| mtime > *t).unwrap_or(true) {
                best = Some((mtime, parsed));
            }
        }
    }
    best.map(|(_, state)| state)
}

#[cfg(windows)]
pub fn try_focus_claude_notify_window(job_id: &str, session_id: Option<&str>) -> bool {
    use std::ffi::c_void;
    const SW_RESTORE: i32 = 9;
    const SW_SHOW: i32 = 5;

    #[link(name = "user32")]
    extern "system" {
        fn EnumWindows(
            cb: extern "system" fn(*mut c_void, isize) -> i32,
            lparam: isize,
        ) -> i32;
        fn IsWindow(hwnd: *mut c_void) -> i32;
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
    }

    let Ok(local_app_data) = std::env::var("LOCALAPPDATA") else {
        return false;
    };
    let notify_dir = Path::new(&local_app_data).join("ClaudeCodeNotify");
    let Some(state) = resolve_claude_notify_state_in_dir(&notify_dir, job_id, session_id) else {
        return false;
    };

    let recorded_hwnd = state
        .hwnd
        .filter(|&h| h > 0)
        .map(|h| h as isize as *mut c_void)
        .unwrap_or(std::ptr::null_mut());
    let recorded_pid = state.pid.unwrap_or(0);

    unsafe {
        let mut target: *mut c_void = std::ptr::null_mut();

        // 1) Prefer recorded hwnd when it is still a live visible window (and matches recorded_pid if present).
        if !recorded_hwnd.is_null()
            && IsWindow(recorded_hwnd) != 0
            && IsWindowVisible(recorded_hwnd) != 0
        {
            if recorded_pid == 0 {
                target = recorded_hwnd;
            } else {
                let mut h_pid: u32 = 0;
                GetWindowThreadProcessId(recorded_hwnd, &mut h_pid);
                if h_pid == recorded_pid {
                    target = recorded_hwnd;
                }
            }
        }

        // 2) If hwnd went stale but the recorded terminal PID still owns a visible top-level window, find it.
        if target.is_null() && recorded_pid > 0 {
            struct PidSearch {
                want_pid: u32,
                found: *mut c_void,
            }
            extern "system" fn find_by_pid(hwnd: *mut c_void, lparam: isize) -> i32 {
                unsafe {
                    if IsWindowVisible(hwnd) == 0 {
                        return 1;
                    }
                    let s = &mut *(lparam as *mut PidSearch);
                    let mut pid: u32 = 0;
                    GetWindowThreadProcessId(hwnd, &mut pid);
                    if pid == s.want_pid {
                        s.found = hwnd;
                        return 0;
                    }
                    1
                }
            }
            let mut search = PidSearch {
                want_pid: recorded_pid,
                found: std::ptr::null_mut(),
            };
            EnumWindows(find_by_pid, &mut search as *mut PidSearch as isize);
            if !search.found.is_null() {
                target = search.found;
            }
        }

        if target.is_null() {
            return false;
        }

        if IsIconic(target) != 0 {
            ShowWindow(target, SW_RESTORE);
        } else {
            ShowWindow(target, SW_SHOW);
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
            BringWindowToTop(target);
            SetForegroundWindow(target);
            AttachThreadInput(cur_thread, fg_thread, 0);
        } else {
            BringWindowToTop(target);
            SetForegroundWindow(target);
        }
        true
    }
}

#[cfg(not(windows))]
pub fn try_focus_claude_notify_window(_job_id: &str, _session_id: Option<&str>) -> bool {
    false
}

pub fn open_claude_resume_terminal(project_path: &str, session_id: &str) -> Result<(), String> {
    let sid = session_id.trim();
    if !is_safe_claude_id(sid) {
        return Err("无效的 Claude 会话 ID".to_string());
    }
    if try_focus_claude_notify_window(sid, Some(sid)) {
        return Ok(());
    }
    open_claude_terminal(project_path, &["--resume", sid])
}

/// Attach directly to a live or stopped Claude Agent View background job (`claude attach <job_id>`).
/// First tries to activate the exact live terminal window recorded in `%LOCALAPPDATA%\ClaudeCodeNotify`;
/// falls back to spawning `claude attach <job_id>` only when no live window is found.
pub fn open_claude_attach_terminal(
    project_path: &str,
    job_id: &str,
    session_id: Option<&str>,
) -> Result<(), String> {
    let jid = job_id.trim();
    if !is_safe_claude_id(jid) {
        return Err("无效的 Claude 任务 ID".to_string());
    }
    if try_focus_claude_notify_window(jid, session_id) {
        return Ok(());
    }
    let work_dir = if !project_path.trim().is_empty() && Path::new(project_path).is_dir() {
        project_path.to_string()
    } else {
        dirs::home_dir()
            .map(|p| p.to_string_lossy().to_string())
            .ok_or_else(|| "无法定位工作目录".to_string())?
    };
    open_claude_terminal(&work_dir, &["attach", jid])
}

/// Smart session launcher:
/// 1. If `~/.claude/jobs/<short_id>` exists (live OR stopped card in Agent View) -> focus live terminal or `claude attach <short_id>`
/// 2. Else if `~/.claude/jobs-stealth/<short_id>` exists -> restore from vault first, then `claude attach <short_id>`
/// 3. Else (card deleted, only `.jsonl` remains) -> focus live terminal or `claude --resume <session_id>`
pub fn open_claude_session_smart(
    project_path: &str,
    session_id: &str,
    job_id: Option<&str>,
) -> Result<String, String> {
    let sid = session_id.trim();
    let short = job_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| sid.chars().take(8).collect());

    if let Ok(paths) = crate::agent_stealth::StealthPaths::default_user() {
        if !short.is_empty() && paths.jobs_dir.join(&short).is_dir() {
            open_claude_attach_terminal(project_path, &short, Some(sid))?;
            return Ok("attached".to_string());
        }
        if !short.is_empty() && paths.vault_dir.join(&short).is_dir() {
            let rep = crate::agent_stealth::restore_agent_sessions(std::slice::from_ref(&short), None)?;
            if !rep.failed.is_empty() && !paths.jobs_dir.join(&short).is_dir() {
                return Err(rep.failed.join("；"));
            }
            open_claude_attach_terminal(project_path, &short, Some(sid))?;
            return Ok("restored_and_attached".to_string());
        }
    }

    open_claude_resume_terminal(project_path, sid)?;
    Ok("resumed".to_string())
}

pub fn open_claude_resume_picker_terminal(project_path: &str) -> Result<(), String> {
    open_claude_terminal(project_path, &["--resume"])
}

/// Send a non-blocking Windows toast notification without flashing any console window.
pub fn send_desktop_notification(title: &str, body: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        let clean_title = title.replace(['\r', '\n'], " ");
        let clean_body = body.replace(['\r', '\n'], " ");
        let safe_title = ps_single_quote(&clean_title);
        let safe_body = ps_single_quote(&clean_body);
        let script = format!(
            "$ErrorActionPreference='SilentlyContinue'; \
             [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null; \
             [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null; \
             $t = [System.Security.SecurityElement]::Escape('{safe_title}'); \
             $b = [System.Security.SecurityElement]::Escape('{safe_body}'); \
             $xml = New-Object Windows.Data.Xml.Dom.XmlDocument; \
             $xml.LoadXml('<toast><visual><binding template=\"ToastText02\"><text id=\"1\">' + $t + '</text><text id=\"2\">' + $b + '</text></binding></visual></toast>'); \
             $toast = [Windows.UI.Notifications.ToastNotification]::new($xml); \
             [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('com.local.ai-project-manager').Show($toast)"
        );
        let mut cmd = Command::new("powershell");
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            &script,
        ]);
        cmd.creation_flags(CREATE_NO_WINDOW);
        let _ = cmd.spawn();
    }
    #[cfg(not(windows))]
    {
        let _ = (title, body);
    }
    Ok(())
}

pub fn open_claude_with_prompt_terminal(project_path: &str, prompt: &str) -> Result<(), String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let clean = prompt.trim();
    if clean.is_empty() {
        return open_claude_terminal(project_path, &[]);
    }
    #[cfg(windows)]
    {
        let dir = std::env::temp_dir().join("ai-project-manager-launchers");
        fs::create_dir_all(&dir).map_err(|e| format!("创建临时启动目录失败: {e}"))?;
        let prompt_path = dir.join("claude-task-prompt.txt");
        fs::write(&prompt_path, clean.as_bytes())
            .map_err(|e| format!("写入临时任务清单失败: {e}"))?;
        let safe_prompt_path = ps_single_quote(&prompt_path.to_string_lossy());
        let claude_bin = ps_single_quote(&resolve_claude_windows_exe());
        let cmd_block = format!(
            "$taskPrompt = Get-Content -LiteralPath '{safe_prompt_path}' -Raw -Encoding UTF8\r\n& '{claude_bin}' $taskPrompt"
        );
        let script_path = write_ps_launcher_script("claude-task.ps1", project_path, &cmd_block)?;
        launch_powershell_script(project_path, &script_path)
    }
    #[cfg(not(windows))]
    {
        let _ = (project_path, clean);
        Err("当前仅支持 Windows 平台".to_string())
    }
}

/// Launch a Claude Code task silently in the background (`claude --bg [--worktree] [--name ...] <prompt>`).
/// Uses a unique UTF-8 temp file per invocation so concurrent dispatches never clobber each other,
/// and sets `CREATE_NO_WINDOW` so no console window flashes.
pub fn launch_claude_background_task(
    project_path: &str,
    prompt: &str,
    use_worktree: bool,
    name: Option<&str>,
) -> Result<String, String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let clean = prompt.trim();
    if clean.is_empty() {
        return Err("任务指令不能为空".to_string());
    }
    if use_worktree && !Path::new(project_path).join(".git").exists() {
        return Err("当前目录不是 Git 仓库，无法启用独立 Worktree (-w)".to_string());
    }

    #[cfg(windows)]
    {
        let dir = std::env::temp_dir().join("ai-project-manager-launchers");
        fs::create_dir_all(&dir).map_err(|e| format!("创建临时启动目录失败: {e}"))?;
        let token = uuid::Uuid::new_v4().to_string();
        let prompt_path = dir.join(format!("claude-bg-prompt-{token}.txt"));
        fs::write(&prompt_path, clean.as_bytes())
            .map_err(|e| format!("写入后台任务指令失败: {e}"))?;

        let safe_cwd = ps_single_quote(project_path);
        let safe_prompt = ps_single_quote(&prompt_path.to_string_lossy());
        let mut extra_args = String::from("'--bg'");
        if use_worktree {
            extra_args.push_str(", '--worktree'");
        }
        if let Some(n) = name.map(str::trim).filter(|s| !s.is_empty()) {
            let short_name: String = n.chars().take(48).collect();
            let safe_name = ps_single_quote(&short_name.replace(['\r', '\n'], " "));
            extra_args.push_str(&format!(", '--name', '{safe_name}'"));
        }

        let claude_bin = ps_single_quote(&resolve_claude_windows_exe());
        let script = format!(
            "$ErrorActionPreference='Stop'; \
             Set-Location -LiteralPath '{safe_cwd}'; \
             $taskPrompt = Get-Content -LiteralPath '{safe_prompt}' -Raw -Encoding UTF8; \
             Remove-Item -LiteralPath '{safe_prompt}' -ErrorAction SilentlyContinue; \
             & '{claude_bin}' @({extra_args}, $taskPrompt)"
        );

        let mut cmd = Command::new("powershell");
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            &script,
        ]);
        cmd.creation_flags(CREATE_NO_WINDOW);
        let output = cmd
            .output()
            .map_err(|e| format!("启动 Claude 后台任务失败: {e}"))?;
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if !output.status.success() {
            let detail = if !stderr.is_empty() { stderr } else { stdout };
            return Err(format!("Claude 后台派发失败: {detail}"));
        }
        Ok(if !stdout.is_empty() {
            stdout
        } else {
            "后台任务已启动".to_string()
        })
    }
    #[cfg(not(windows))]
    {
        let _ = (project_path, clean, use_worktree, name);
        Err("当前仅支持 Windows 平台".to_string())
    }
}

/// Continue an existing Claude Code session in the background with a follow-up prompt.
/// If `stop_job_id` is provided (e.g. a live idle/blocked background job), gracefully runs
/// `claude stop <job_id>` first so `--bg --resume <session_id>` reuses the same job ID
/// without spawning a duplicate card. Strictly preserves the user's local permission policy.
pub fn resume_claude_session_in_background(
    project_path: &str,
    session_id: &str,
    prompt: &str,
    stop_job_id: Option<&str>,
) -> Result<String, String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let clean_sid = session_id.trim();
    if clean_sid.is_empty()
        || clean_sid.len() > 80
        || !clean_sid
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("无效的 Claude 会话 ID".to_string());
    }
    let clean_prompt = prompt.trim();
    if clean_prompt.is_empty() {
        return Err("回复内容不能为空".to_string());
    }

    #[cfg(windows)]
    {
        let claude_exe = resolve_claude_windows_exe();
        if let Some(jid) = stop_job_id
            .map(str::trim)
            .filter(|s| {
                !s.is_empty()
                    && s.len() <= 80
                    && s.chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            })
        {
            let mut stop_cmd = Command::new(&claude_exe);
            stop_cmd.args(["stop", jid]).current_dir(project_path);
            stop_cmd.creation_flags(CREATE_NO_WINDOW);
            let _ = stop_cmd.output();
            std::thread::sleep(std::time::Duration::from_millis(450));
        }

        let dir = std::env::temp_dir().join("ai-project-manager-launchers");
        fs::create_dir_all(&dir).map_err(|e| format!("创建临时启动目录失败: {e}"))?;
        let token = uuid::Uuid::new_v4().to_string();
        let prompt_path = dir.join(format!("claude-bg-resume-{token}.txt"));
        fs::write(&prompt_path, clean_prompt.as_bytes())
            .map_err(|e| format!("写入续聊内容失败: {e}"))?;

        let safe_cwd = ps_single_quote(project_path);
        let safe_sid = ps_single_quote(clean_sid);
        let safe_prompt = ps_single_quote(&prompt_path.to_string_lossy());
        let claude_bin = ps_single_quote(&claude_exe);

        let script = format!(
            "$ErrorActionPreference='Stop'; \
             Set-Location -LiteralPath '{safe_cwd}'; \
             $taskPrompt = Get-Content -LiteralPath '{safe_prompt}' -Raw -Encoding UTF8; \
             Remove-Item -LiteralPath '{safe_prompt}' -ErrorAction SilentlyContinue; \
             & '{claude_bin}' @('--bg', '--resume', '{safe_sid}', $taskPrompt)"
        );

        let mut cmd = Command::new("powershell");
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            &script,
        ]);
        cmd.creation_flags(CREATE_NO_WINDOW);
        let output = cmd
            .output()
            .map_err(|e| format!("后台续聊启动失败: {e}"))?;
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if !output.status.success() {
            let detail = if !stderr.is_empty() { stderr } else { stdout };
            return Err(format!("Claude 后台续聊失败: {detail}"));
        }
        Ok(if !stdout.is_empty() {
            stdout
        } else {
            "已在原会话继续执行".to_string()
        })
    }
    #[cfg(not(windows))]
    {
        let _ = (project_path, clean_sid, clean_prompt, stop_job_id);
        Err("当前仅支持 Windows 平台".to_string())
    }
}

/// Gracefully hibernate a running Claude Agent View background job (`claude stop <id>`).
/// Releases the Claude worker process and all of its stdio MCP children while preserving
/// the full conversation history so `claude attach <id>` resumes seamlessly later.
pub(crate) fn stop_claude_job_quietly(job_id: &str, cwd: Option<&str>) -> Result<(), String> {
    let jid = job_id.trim();
    if jid.is_empty()
        || jid.len() > 80
        || !jid
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("无效的 Claude 任务 ID".to_string());
    }
    #[cfg(windows)]
    {
        let claude_exe = resolve_claude_windows_exe();
        let mut cmd = Command::new(&claude_exe);
        cmd.args(["stop", jid]);
        if let Some(dir) = cwd.map(str::trim).filter(|d| !d.is_empty() && Path::new(d).is_dir()) {
            cmd.current_dir(dir);
        }
        cmd.creation_flags(CREATE_NO_WINDOW);
        let output = cmd
            .output()
            .map_err(|e| format!("执行 claude stop {jid} 失败: {e}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let detail = if !stderr.is_empty() { stderr } else { stdout };
            return Err(format!("停止会话 {jid} 失败: {detail}"));
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (jid, cwd);
        Err("当前仅支持 Windows 平台".to_string())
    }
}

pub fn run_command_in_terminal(project_path: &str, command_str: &str) -> Result<(), String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let clean_cmd = command_str.trim();
    if clean_cmd.is_empty() {
        return Err("命令不能为空".to_string());
    }
    #[cfg(windows)]
    {
        let script_path = write_ps_launcher_script(
            "runbook-exec.ps1",
            project_path,
            &format!(
                "Write-Host '> {}' -ForegroundColor Cyan\r\n{clean_cmd}",
                ps_single_quote(clean_cmd)
            ),
        )?;
        launch_powershell_script(project_path, &script_path)
    }
    #[cfg(not(windows))]
    {
        let _ = (project_path, clean_cmd);
        Err("当前仅支持 Windows 平台".to_string())
    }
}

pub(crate) fn ps_single_quote(s: &str) -> String {
    s.replace('\'', "''")
}

/// Write a UTF-8-with-BOM PowerShell 5.1 launcher script that explicitly switches to
/// `project_path` via `Set-Location -LiteralPath` (handling Chinese characters & spaces cleanly).
pub(crate) fn write_ps_launcher_script(
    file_name: &str,
    project_path: &str,
    command_block: &str,
) -> Result<std::path::PathBuf, String> {
    let dir = std::env::temp_dir().join("ai-project-manager-launchers");
    fs::create_dir_all(&dir).map_err(|e| format!("创建临时启动目录失败: {e}"))?;
    let script_path = dir.join(file_name);
    let safe_dir = ps_single_quote(project_path.trim());
    // UTF-8 BOM (\u{FEFF}) is required so Windows PowerShell 5.1 does not misread Chinese paths as GBK
    let body = format!(
        "\u{FEFF}[Console]::InputEncoding = [System.Text.UTF8Encoding]::new()\r\n\
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()\r\n\
Set-Location -LiteralPath '{safe_dir}'\r\n\
{command_block}\r\n"
    );
    fs::write(&script_path, body.as_bytes()).map_err(|e| format!("写入启动脚本失败: {e}"))?;
    Ok(script_path)
}

/// Resolve the real runnable Windows Claude CLI binary from PATH directories,
/// intentionally skipping extensionless Unix shell shims (e.g. `~/.local/bin/claude`)
/// which cause PowerShell/ShellExecute to pop up Windows' "How do you want to open this file?" dialog.
fn resolve_claude_exe_in_dirs(dirs: &[std::path::PathBuf]) -> Option<String> {
    // Pass 1: native claude.exe directly on PATH or alongside npm's claude.cmd shim
    for dir in dirs {
        let exe = dir.join("claude.exe");
        if exe.is_file() {
            return Some(exe.to_string_lossy().to_string());
        }
        let npm_native = dir
            .join("node_modules")
            .join("@anthropic-ai")
            .join("claude-code")
            .join("bin")
            .join("claude.exe");
        if npm_native.is_file() {
            return Some(npm_native.to_string_lossy().to_string());
        }
    }
    // Pass 2: claude.cmd / claude.ps1
    for ext in ["claude.cmd", "claude.ps1"] {
        for dir in dirs {
            let candidate = dir.join(ext);
            if candidate.is_file() {
                return Some(candidate.to_string_lossy().to_string());
            }
        }
    }
    None
}

pub(crate) fn resolve_claude_windows_exe() -> String {
    #[cfg(windows)]
    {
        if let Some(path_os) = std::env::var_os("PATH") {
            let dirs: Vec<std::path::PathBuf> = std::env::split_paths(&path_os).collect();
            if let Some(found) = resolve_claude_exe_in_dirs(&dirs) {
                return found;
            }
        }
        "claude.cmd".to_string()
    }
    #[cfg(not(windows))]
    {
        "claude".to_string()
    }
}

fn write_claude_ps_launcher(
    project_path: &str,
    claude_args: &[&str],
) -> Result<std::path::PathBuf, String> {
    let name = if claude_args.is_empty() {
        "claude-open.ps1"
    } else if claude_args == ["--continue"] {
        "claude-continue.ps1"
    } else {
        "claude-custom.ps1"
    };
    let claude_bin = ps_single_quote(&resolve_claude_windows_exe());
    let mut cmd_line = format!("& '{claude_bin}'");
    for a in claude_args {
        cmd_line.push(' ');
        cmd_line.push_str(a);
    }
    write_ps_launcher_script(name, project_path, &cmd_line)
}

fn build_powershell_file_params(script_path: &Path) -> String {
    format!(
        "-NoExit -NoProfile -ExecutionPolicy Bypass -File \"{}\"",
        script_path.to_string_lossy()
    )
}

#[cfg(windows)]
fn powershell_exe_path() -> &'static str {
    const SYSTEM_PS: &str = r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe";
    if Path::new(SYSTEM_PS).is_file() {
        SYSTEM_PS
    } else {
        "powershell.exe"
    }
}

#[cfg(windows)]
fn find_windows_terminal_exe() -> Option<std::path::PathBuf> {
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let p = Path::new(&local_app_data)
            .join("Microsoft")
            .join("WindowsApps")
            .join("wt.exe");
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(path_os) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_os) {
            let p = dir.join("wt.exe");
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

#[cfg(windows)]
pub(crate) fn launch_powershell_script(project_path: &str, script_path: &Path) -> Result<(), String> {
    // Prefer Windows Terminal (`wt.exe -w 0 new-tab`) so sessions open cleanly as a new tab
    // inside the existing Windows Terminal window. Because the .ps1 script itself performs
    // `Set-Location -LiteralPath '<project_path>'` with UTF-8 BOM and `script_path` is pure ASCII,
    // we avoid wt.exe's CLI11 argument re-quoting bugs entirely.
    if let Some(wt_exe) = find_windows_terminal_exe() {
        let mut cmd = Command::new(&wt_exe);
        cmd.args([
            "-w",
            "0",
            "new-tab",
            "--",
            powershell_exe_path(),
            "-NoExit",
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(script_path);
        if cmd.spawn().is_ok() {
            return Ok(());
        }
    }
    let ps_params = build_powershell_file_params(script_path);
    shell_execute_open(powershell_exe_path(), &ps_params, Some(project_path))
}

#[cfg(windows)]
fn shell_execute_open(file: &str, params: &str, dir: Option<&str>) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    const SW_SHOWNORMAL: i32 = 1;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut std::ffi::c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    let to_wide = |s: &str| -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    };

    let op_w = to_wide("open");
    let file_w = to_wide(file);
    let params_w = to_wide(params);
    let dir_w = dir.map(to_wide);

    let res = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            op_w.as_ptr(),
            file_w.as_ptr(),
            params_w.as_ptr(),
            dir_w.as_ref().map_or(std::ptr::null(), |v| v.as_ptr()),
            SW_SHOWNORMAL,
        )
    };
    // Win32 ShellExecuteW returns > 32 on success
    if res > 32 {
        Ok(())
    } else {
        Err(format!("ShellExecuteW({file}) 失败，返回码: {res}"))
    }
}

fn open_claude_terminal(project_path: &str, claude_args: &[&str]) -> Result<(), String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    #[cfg(windows)]
    {
        let script_path = write_claude_ps_launcher(project_path, claude_args)?;
        launch_powershell_script(project_path, &script_path)
    }
    #[cfg(not(windows))]
    {
        let _ = (project_path, claude_args);
        Err("当前仅支持 Windows 平台".to_string())
    }
}

pub fn run_git_init(project_path: &str) -> Result<String, String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let mut cmd = Command::new("git");
    cmd.arg("init").current_dir(project_path);
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = cmd.output().map_err(|e| format!("执行 git init 失败: {e}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if output.status.success() {
        Ok(if stdout.is_empty() {
            "Git 仓库初始化成功".to_string()
        } else {
            stdout
        })
    } else {
        Err(if stderr.is_empty() {
            format!("git init 退出码: {:?}", output.status.code())
        } else {
            stderr
        })
    }
}

pub fn open_url_in_browser(url: &str) -> Result<(), String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("仅允许打开 http(s) 网页链接".to_string());
    }
    #[cfg(windows)]
    {
        Command::new("cmd")
            .args(["/C", "start", "", trimmed])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("打开浏览器失败: {e}"))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = trimmed;
        Err("当前仅支持 Windows 平台".to_string())
    }
}

fn run_hidden_program(program: &str, args: &[&str], cwd: &str) -> Result<String, String> {
    if !Path::new(cwd).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let mut cmd = Command::new(program);
    cmd.args(args).current_dir(cwd);
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output().map_err(|e| format!("执行 {program} 失败: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if out.status.success() {
        Ok(if !stdout.is_empty() { stdout } else { stderr })
    } else {
        Err(if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("{program} 退出码: {:?}", out.status.code())
        })
    }
}

pub fn run_git_push(project_path: &str) -> Result<String, String> {
    // Check if upstream exists; if not, push -u origin <current-branch>
    let has_upstream = run_hidden_program(
        "git",
        &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
        project_path,
    )
    .is_ok();
    let out = if has_upstream {
        run_hidden_program("git", &["push"], project_path)?
    } else {
        let branch =
            run_hidden_program("git", &["rev-parse", "--abbrev-ref", "HEAD"], project_path)?;
        if branch.is_empty() || branch == "HEAD" {
            return Err("当前处于游离 HEAD 或尚无提交，无法推送".to_string());
        }
        run_hidden_program("git", &["push", "-u", "origin", &branch], project_path)?
    };
    Ok(if out.is_empty() {
        "推送到远程仓库成功".to_string()
    } else {
        out
    })
}

pub fn create_github_repo_and_push(
    project_path: &str,
    repo_name: &str,
    is_private: bool,
) -> Result<String, String> {
    let clean_name = repo_name.trim();
    if clean_name.is_empty()
        || clean_name.contains(' ')
        || clean_name.contains('/')
        || clean_name.contains('\\')
    {
        return Err("仓库名称不能为空且不能包含空格或斜杠".to_string());
    }
    // Must have at least one commit before pushing
    if run_hidden_program("git", &["rev-parse", "HEAD"], project_path).is_err() {
        return Err("当前仓库尚无任何 commit，请先完成首次提交后再创建并推送到 GitHub".to_string());
    }
    let visibility = if is_private { "--private" } else { "--public" };
    let out = run_hidden_program(
        "gh",
        &[
            "repo",
            "create",
            clean_name,
            visibility,
            "--source=.",
            "--remote=origin",
            "--push",
        ],
        project_path,
    )?;
    Ok(if out.is_empty() {
        format!("已创建 GitHub 仓库 {clean_name} 并推送")
    } else {
        out
    })
}

pub fn create_git_tag(
    project_path: &str,
    tag_name: &str,
    message: Option<&str>,
    push_to_remote: bool,
) -> Result<String, String> {
    let tag = tag_name.trim();
    if tag.is_empty() || tag.contains(char::is_whitespace) {
        return Err("Tag 名称不能为空或包含空白字符".to_string());
    }
    if run_hidden_program("git", &["rev-parse", "HEAD"], project_path).is_err() {
        return Err("当前仓库尚无提交，无法打 Tag".to_string());
    }
    let msg = message.unwrap_or("").trim();
    if msg.is_empty() {
        run_hidden_program("git", &["tag", tag], project_path)?;
    } else {
        run_hidden_program("git", &["tag", "-a", tag, "-m", msg], project_path)?;
    }
    if push_to_remote {
        run_hidden_program("git", &["push", "origin", tag], project_path)?;
        return Ok(format!("已创建并推送 Tag：{tag}"));
    }
    Ok(format!("已创建本地 Tag：{tag}"))
}

pub fn delete_merged_branches(
    project_path: &str,
    branches: &[String],
) -> Result<String, String> {
    if branches.is_empty() {
        return Err("没有可清理的已合并分支".to_string());
    }
    let mut deleted = 0usize;
    let mut errors = Vec::new();
    for raw in branches {
        let name = raw.trim();
        let lower = name.to_lowercase();
        if name.is_empty()
            || matches!(lower.as_str(), "main" | "master" | "develop" | "dev")
        {
            continue;
        }
        // Strictly use `-d` (safe delete only if merged), NEVER `-D`!
        match run_hidden_program("git", &["branch", "-d", name], project_path) {
            Ok(_) => deleted += 1,
            Err(e) => errors.push(format!("{name}: {e}")),
        }
    }
    if errors.is_empty() {
        Ok(format!("已安全清理 {deleted} 个已合并本地分支"))
    } else {
        Err(format!(
            "已清理 {deleted} 个分支，部分失败：{}",
            errors.join("; ")
        ))
    }
}

fn update_toml_package_version(path: &Path, new_version: &str) -> Result<bool, String> {
    if !path.is_file() {
        return Ok(false);
    }
    let raw = fs::read_to_string(path).map_err(|e| format!("读取 {} 失败: {e}", path.display()))?;
    let line_ending = if raw.contains("\r\n") { "\r\n" } else { "\n" };
    let mut in_pkg = false;
    let mut updated = false;
    let mut out_lines: Vec<String> = Vec::new();

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            in_pkg = trimmed == "[package]" || trimmed == "[project]";
            out_lines.push(line.to_string());
            continue;
        }
        if in_pkg && !updated {
            if let Some(rest) = trimmed.strip_prefix("version") {
                if rest.trim_start().starts_with('=') && !rest.contains('{') {
                    let indent_len = line.len() - line.trim_start().len();
                    let indent = &line[..indent_len];
                    out_lines.push(format!("{indent}version = \"{new_version}\""));
                    updated = true;
                    continue;
                }
            }
        }
        out_lines.push(line.to_string());
    }

    if updated {
        let mut next = out_lines.join(line_ending);
        if raw.ends_with('\n') {
            next.push_str(line_ending);
        }
        fs::write(path, next).map_err(|e| format!("写入 {} 失败: {e}", path.display()))?;
    }
    Ok(updated)
}

fn update_json_version(path: &Path, new_version: &str) -> Result<bool, String> {
    if !path.is_file() {
        return Ok(false);
    }
    let raw = fs::read_to_string(path).map_err(|e| format!("读取 {} 失败: {e}", path.display()))?;
    let mut val: Value =
        serde_json::from_str(&raw).map_err(|e| format!("解析 {} 失败: {e}", path.display()))?;
    let Some(obj) = val.as_object_mut() else {
        return Ok(false);
    };
    if !obj.contains_key("version") {
        return Ok(false);
    }
    obj.insert("version".to_string(), Value::String(new_version.to_string()));
    let mut pretty = serde_json::to_string_pretty(&val).map_err(|e| e.to_string())?;
    pretty.push('\n');
    fs::write(path, pretty).map_err(|e| format!("写入 {} 失败: {e}", path.display()))?;
    Ok(true)
}

pub fn sync_manifest_versions(project_path: &str, raw_version: &str) -> Result<Vec<String>, String> {
    let ver = normalize_semver_str(raw_version)
        .ok_or_else(|| format!("版本号格式无效（需为 X.Y.Z，例如 1.1.0）：{raw_version}"))?;
    let dir = Path::new(project_path);
    if !dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let mut updated_files = Vec::new();
    for rel in ["package.json", "src-tauri/tauri.conf.json"] {
        if update_json_version(&dir.join(rel), &ver)? {
            updated_files.push(rel.to_string());
        }
    }
    for rel in ["Cargo.toml", "src-tauri/Cargo.toml", "pyproject.toml"] {
        if update_toml_package_version(&dir.join(rel), &ver)? {
            updated_files.push(rel.to_string());
        }
    }
    Ok(updated_files)
}

fn sanitize_filename_segment(raw: &str) -> String {
    raw.trim()
        .chars()
        .filter(|c| !matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'))
        .collect::<String>()
        .trim()
        .to_string()
}

pub fn archive_release_artifact(
    project_path: &str,
    input: &ArchiveReleaseInput,
) -> Result<String, String> {
    let ver = normalize_semver_str(&input.version)
        .ok_or_else(|| format!("版本号格式无效（需为 X.Y.Z，例如 1.1.0）：{}", input.version))?;
    let proj_dir = Path::new(project_path);
    if !proj_dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let mut notes: Vec<String> = Vec::new();

    if input.sync_manifests {
        let synced = sync_manifest_versions(project_path, &ver)?;
        if !synced.is_empty() {
            notes.push(format!("已同步清单版本 ({})", synced.join(", ")));
        }
    }

    if let Some(ref src_str) = input.source_path {
        let src_trimmed = src_str.trim();
        if !src_trimmed.is_empty() {
            let src = Path::new(src_trimmed);
            if !src.is_file() {
                return Err(format!("源产物文件不存在：{src_trimmed}"));
            }
            let tool = sanitize_filename_segment(&input.tool_name);
            if tool.is_empty() {
                return Err("工具名称不能为空".to_string());
            }
            let suffix = input
                .suffix
                .as_deref()
                .map(sanitize_filename_segment)
                .filter(|s| !s.is_empty());
            let ext = src
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("exe");
            let base_name = match suffix {
                Some(ref sfx) => format!("{tool}-v{ver}-{sfx}"),
                None => format!("{tool}-v{ver}"),
            };
            let target_file_name = format!("{base_name}.{ext}");
            let release_dir = proj_dir.join("release");
            fs::create_dir_all(&release_dir)
                .map_err(|e| format!("创建 release 目录失败: {e}"))?;
            let target_path = release_dir.join(&target_file_name);
            fs::copy(src, &target_path)
                .map_err(|e| format!("复制产物到 release/ 失败: {e}"))?;
            notes.push(format!("已归档 release\\{target_file_name}"));

            if input.also_zip && !ext.eq_ignore_ascii_case("zip") {
                let zip_name = format!("{base_name}.zip");
                let zip_path = release_dir.join(&zip_name);
                let zip_file = fs::File::create(&zip_path)
                    .map_err(|e| format!("创建 zip 失败: {e}"))?;
                let mut writer = zip::ZipWriter::new(zip_file);
                let opts = SimpleFileOptions::default()
                    .compression_method(CompressionMethod::Deflated);

                let bytes = fs::read(&target_path).map_err(|e| e.to_string())?;
                writer
                    .start_file(&target_file_name, opts)
                    .map_err(|e| e.to_string())?;
                writer.write_all(&bytes).map_err(|e| e.to_string())?;

                // If bundling AI Project Manager alongside sibling aipm.exe, include the CLI binary too
                if let Some(src_parent) = src.parent() {
                    let cli_sibling = src_parent.join("aipm.exe");
                    if cli_sibling.is_file() && src != cli_sibling {
                        if let Ok(cli_bytes) = fs::read(&cli_sibling) {
                            writer
                                .start_file("aipm.exe", opts)
                                .map_err(|e| e.to_string())?;
                            writer.write_all(&cli_bytes).map_err(|e| e.to_string())?;
                        }
                    }
                }
                writer.finish().map_err(|e| format!("完成 zip 写入失败: {e}"))?;
                notes.push(format!("已打包 release\\{zip_name}"));
            }
        }
    }

    if input.create_tag {
        let tag = format!("v{ver}");
        let tag_msg = create_git_tag(project_path, &tag, Some(&format!("Release {tag}")), input.push_tag)?;
        notes.push(tag_msg);
    }

    if notes.is_empty() {
        return Err("请至少选择一项操作（选择源产物归档、同步清单版本或打 Tag）".to_string());
    }
    Ok(notes.join("；"))
}

// --- Release Artifact Recycle Bin Cleanup, .gitignore Rule & Global CLAUDE.md Policy Sync ---

#[cfg(windows)]
fn send_file_to_recycle_bin(path: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    const FO_DELETE: u32 = 3;
    const FOF_SILENT: u16 = 0x0004;
    const FOF_NOCONFIRMATION: u16 = 0x0010;
    const FOF_ALLOWUNDO: u16 = 0x0040;
    const FOF_NOERRORUI: u16 = 0x0400;

    #[repr(C)]
    struct ShFileOpStructW {
        hwnd: *mut std::ffi::c_void,
        w_func: u32,
        p_from: *const u16,
        p_to: *const u16,
        f_flags: u16,
        f_any_operations_aborted: i32,
        h_name_mappings: *mut std::ffi::c_void,
        lpsz_progress_title: *const u16,
    }

    #[link(name = "shell32")]
    extern "system" {
        fn SHFileOperationW(lp_file_op: *mut ShFileOpStructW) -> i32;
    }

    // SHFileOperationW requires double-NUL terminated UTF-16 path without extended `\\?\` prefix
    let path_str = path.to_string_lossy();
    let clean = path_str.strip_prefix(r"\\?\").unwrap_or(&path_str);
    let wide: Vec<u16> = std::ffi::OsStr::new(clean)
        .encode_wide()
        .chain(std::iter::once(0))
        .chain(std::iter::once(0))
        .collect();

    let mut op = ShFileOpStructW {
        hwnd: std::ptr::null_mut(),
        w_func: FO_DELETE,
        p_from: wide.as_ptr(),
        p_to: std::ptr::null(),
        f_flags: FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI,
        f_any_operations_aborted: 0,
        h_name_mappings: std::ptr::null_mut(),
        lpsz_progress_title: std::ptr::null(),
    };

    let code = unsafe { SHFileOperationW(&mut op) };
    if code == 0 && op.f_any_operations_aborted == 0 {
        Ok(())
    } else {
        Err(format!("移入回收站失败（错误码: {code}）"))
    }
}

#[cfg(not(windows))]
fn send_file_to_recycle_bin(path: &Path) -> Result<(), String> {
    fs::remove_file(path).map_err(|e| format!("删除文件失败: {e}"))
}

pub fn trash_release_artifacts(project_path: &str, file_paths: &[String]) -> Result<String, String> {
    if file_paths.is_empty() {
        return Err("没有选择要清理的产物文件".to_string());
    }
    let proj_dir = Path::new(project_path);
    let allowed_roots: Vec<std::path::PathBuf> = ["release", "releases"]
        .iter()
        .filter_map(|sub| fs::canonicalize(proj_dir.join(sub)).ok())
        .collect();
    if allowed_roots.is_empty() {
        return Err("项目下不存在 release/ 目录".to_string());
    }

    let mut trashed = 0usize;
    let mut errors = Vec::new();
    for raw in file_paths {
        let Ok(canon) = fs::canonicalize(raw) else {
            continue;
        };
        if !canon.is_file() {
            errors.push(format!("拒绝删除非文件目标: {raw}"));
            continue;
        }
        let inside_release = allowed_roots.iter().any(|root| canon.starts_with(root));
        if !inside_release {
            errors.push(format!("安全拦截：拒绝删除 release/ 之外的文件 ({raw})"));
            continue;
        }
        match send_file_to_recycle_bin(&canon) {
            Ok(()) => trashed += 1,
            Err(e) => errors.push(format!("{}: {e}", canon.display())),
        }
    }

    if errors.is_empty() {
        Ok(format!("已将 {trashed} 个旧产物移入 Windows 回收站（可随时还原）"))
    } else {
        Err(format!(
            "已移入回收站 {trashed} 个，部分失败：{}",
            errors.join("; ")
        ))
    }
}

pub fn ensure_release_gitignore(project_path: &str) -> Result<String, String> {
    let dir = Path::new(project_path);
    if !dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    if crate::scanner::check_release_gitignore(dir) {
        return Ok(".gitignore 已包含 release/ 二进制忽略规则".to_string());
    }
    let gi_path = dir.join(".gitignore");
    let existing = fs::read_to_string(&gi_path).unwrap_or_default();
    let mut next = existing;
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    if !next.is_empty() {
        next.push('\n');
    }
    next.push_str(
        "# Release binary archives (AI Project Manager)\nrelease/*.exe\nrelease/*.msi\nrelease/*.zip\nrelease/*.7z\n",
    );
    fs::write(&gi_path, next).map_err(|e| format!("写入 .gitignore 失败: {e}"))?;
    Ok("已向 .gitignore 追加 release/ 二进制忽略规则".to_string())
}

const POLICY_START: &str = "<!-- ai-pm-release-policy:start -->";
const POLICY_END: &str = "<!-- ai-pm-release-policy:end -->";

pub fn render_release_policy_markdown(keep_versions: u32) -> String {
    format!(
        "{POLICY_START}\n## 版本与交付产物规范（由 AI 项目管理器维护）\n\n- **归档目录**：所有安装包、单文件工具与便携压缩包统一输出到项目根目录 `release/`（不与 `dist/`、`releases/` 混用）。\n- **规范命名**：`<工具名>-v<X.Y.Z>[-形态].<扩展名>`（如 `<工具名>-v1.2.0-安装程序.exe`、`<工具名>-v1.2.0-Windows便携版.zip`）。\n- **SemVer 递增**：修 Bug 升 Patch（`+0.0.1`），加功能升 Minor（`+0.1.0`），大改升 Major（`+1.0.0`）。\n- **三源对齐**：发版时同步保持项目清单（`package.json` / `Cargo.toml` / `tauri.conf.json` / `pyproject.toml`）、`release/` 产物文件名版本与 Git Tag (`vX.Y.Z`) 一致。\n- **留存与忽略**：本地 `release/` 建议保留最近 **{keep_versions}** 个版本，旧包移入回收站；二进制包（`release/*.exe`、`*.msi`、`*.zip`、`*.7z`）列入 `.gitignore` 不提交进 Git。\n{POLICY_END}"
    )
}

pub fn upsert_policy_block_in_markdown(existing: &str, block: &str) -> String {
    if let (Some(s_idx), Some(e_idx)) = (existing.find(POLICY_START), existing.find(POLICY_END)) {
        if e_idx >= s_idx {
            let after_end = e_idx + POLICY_END.len();
            return format!("{}{}{}", &existing[..s_idx], block, &existing[after_end..]);
        }
    }
    let mut out = existing.to_string();
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
    if !out.is_empty() {
        out.push('\n');
    }
    out.push_str(block);
    out.push('\n');
    out
}

pub fn remove_policy_block_in_markdown(existing: &str) -> String {
    if let (Some(s_idx), Some(e_idx)) = (existing.find(POLICY_START), existing.find(POLICY_END)) {
        if e_idx >= s_idx {
            let after_end = e_idx + POLICY_END.len();
            let before = existing[..s_idx].trim_end();
            let after = existing[after_end..].trim_start();
            return match (before.is_empty(), after.is_empty()) {
                (true, true) => String::new(),
                (false, true) => format!("{before}\n"),
                (true, false) => format!("{after}\n"),
                (false, false) => format!("{before}\n\n{after}\n"),
            };
        }
    }
    existing.to_string()
}

pub fn sync_release_policy_to_project_claude_md(
    project_path: &str,
    keep_versions: u32,
) -> Result<String, String> {
    let dir = Path::new(project_path);
    if !dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let agents_path = dir.join("AGENTS.md");
    let claude_path = dir.join("CLAUDE.md");
    // Prefer AGENTS.md as the universal single source of truth; fall back to existing
    // legacy CLAUDE.md if AGENTS.md does not exist yet.
    let (target_name, target_path, create_claude_pointer) = if agents_path.is_file() {
        ("AGENTS.md", agents_path, false)
    } else if claude_path.is_file() {
        ("CLAUDE.md", claude_path.clone(), false)
    } else {
        ("AGENTS.md", agents_path, true)
    };

    let existing = if target_path.is_file() {
        fs::read_to_string(&target_path).map_err(|e| format!("读取 {target_name} 失败: {e}"))?
    } else {
        String::new()
    };
    let block = render_release_policy_markdown(keep_versions.clamp(1, 20));
    let updated = upsert_policy_block_in_markdown(&existing, &block);
    fs::write(&target_path, updated).map_err(|e| format!("写入项目 {target_name} 失败: {e}"))?;
    if create_claude_pointer && !claude_path.exists() {
        let _ = fs::write(&claude_path, "@AGENTS.md\n");
    }
    Ok(format!("已将发布规范写入本项目 {target_name}"))
}

pub fn remove_release_policy_from_project_claude_md(project_path: &str) -> Result<String, String> {
    let dir = Path::new(project_path);
    let mut removed_from: Vec<&str> = Vec::new();
    for name in ["AGENTS.md", "CLAUDE.md"] {
        let path = dir.join(name);
        if !path.is_file() {
            continue;
        }
        let existing = fs::read_to_string(&path).map_err(|e| format!("读取 {name} 失败: {e}"))?;
        if existing.contains("<!-- ai-pm-release-policy:start -->") {
            let updated = remove_policy_block_in_markdown(&existing);
            fs::write(&path, updated).map_err(|e| format!("写入项目 {name} 失败: {e}"))?;
            removed_from.push(name);
        }
    }
    if removed_from.is_empty() {
        Ok("项目根目录未找到发布规范区块".to_string())
    } else {
        Ok(format!(
            "已从本项目 {} 移除发布规范区块",
            removed_from.join(" / ")
        ))
    }
}

/// Losslessly migrate a legacy CLAUDE.md-only repository to the universal AGENTS.md
/// single-source-of-truth layout: copies CLAUDE.md verbatim to AGENTS.md and rewrites
/// CLAUDE.md to a 1-line `@AGENTS.md` pointer so Claude Code still loads it automatically.
pub fn migrate_claude_md_to_agents_md(project_path: &str) -> Result<String, String> {
    let dir = Path::new(project_path);
    if !dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let claude_path = dir.join("CLAUDE.md");
    let agents_path = dir.join("AGENTS.md");
    if !claude_path.is_file() {
        return Err("项目根目录不存在 CLAUDE.md，无需迁移".to_string());
    }
    if agents_path.exists() {
        return Err("项目已存在 AGENTS.md，为避免覆盖已中止迁移".to_string());
    }
    let content = fs::read_to_string(&claude_path).map_err(|e| format!("读取 CLAUDE.md 失败: {e}"))?;
    if content.trim().eq_ignore_ascii_case("@AGENTS.md")
        || content.trim().eq_ignore_ascii_case("@./AGENTS.md")
    {
        return Err("CLAUDE.md 已是 @AGENTS.md 指针，无需迁移".to_string());
    }
    fs::write(&agents_path, &content).map_err(|e| format!("写入 AGENTS.md 失败: {e}"))?;
    fs::write(&claude_path, "@AGENTS.md\n").map_err(|e| format!("更新 CLAUDE.md 指针失败: {e}"))?;
    Ok("已将 CLAUDE.md 原文无损迁移至 AGENTS.md，并将 CLAUDE.md 更新为 @AGENTS.md 指针".to_string())
}

pub fn create_project_scaffold(
    input: &CreateProjectScaffoldInput,
    keep_versions: u32,
) -> Result<String, String> {
    let parent = Path::new(input.parent_dir.trim());
    if !parent.is_dir() {
        return Err("所选存放根目录不存在".to_string());
    }
    let clean_folder = sanitize_filename_segment(&input.folder_name);
    if clean_folder.is_empty() || clean_folder == "." || clean_folder == ".." {
        return Err("项目文件夹名称无效".to_string());
    }
    let target = parent.join(&clean_folder);
    if target.exists() {
        return Err(format!("目标目录已存在：{}", target.display()));
    }
    fs::create_dir_all(&target).map_err(|e| format!("创建项目目录失败: {e}"))?;
    let target_str = target.to_string_lossy().to_string();

    if input.init_git {
        run_git_init(&target_str)?;
    }
    if input.add_gitignore {
        let base_gi = "node_modules/\ndist/\ntarget/\n.env\n.env.*\n.DS_Store\nThumbs.db\n\n# Release binary archives (AI Project Manager)\nrelease/*.exe\nrelease/*.msi\nrelease/*.zip\nrelease/*.7z\n";
        fs::write(target.join(".gitignore"), base_gi)
            .map_err(|e| format!("写入 .gitignore 失败: {e}"))?;
    }
    if input.set_bg_isolation_none {
        let _ = set_worktree_bg_isolation_none(&target_str, Some("shared"))?;
    }
    if input.write_release_policy {
        let title = input
            .display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&clean_folder);
        let initial_md = format!("# {title}\n");
        fs::write(target.join("AGENTS.md"), initial_md)
            .map_err(|e| format!("创建 AGENTS.md 失败: {e}"))?;
        fs::write(target.join("CLAUDE.md"), "@AGENTS.md\n")
            .map_err(|e| format!("创建 CLAUDE.md 指针失败: {e}"))?;
        let _ = sync_release_policy_to_project_claude_md(&target_str, keep_versions)?;
    }

    Ok(target_str)
}

pub fn set_worktree_bg_isolation_none(
    project_path: &str,
    scope: Option<&str>, // Some("shared") | Some("local") | None (auto)
) -> Result<String, String> {
    let proj_dir = Path::new(project_path);
    if !proj_dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let claude_dir = proj_dir.join(".claude");
    fs::create_dir_all(&claude_dir).map_err(|e| format!("创建 .claude 目录失败: {e}"))?;

    let local_path = claude_dir.join("settings.local.json");
    let shared_path = claude_dir.join("settings.json");

    let local_bg_value: Option<String> = fs::read_to_string(&local_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| {
            v.get("worktree")?
                .get("bgIsolation")?
                .as_str()
                .map(|s| s.to_string())
        });

    if scope == Some("shared") {
        if let Some(ref existing_local) = local_bg_value {
            if existing_local != "none" {
                return Err(format!(
                    ".claude/settings.local.json 已将 worktree.bgIsolation 设为 \"{existing_local}\"，会覆盖 .claude/settings.json；请改选写入 settings.local.json"
                ));
            }
        }
    }

    let (target_path, rel_label) = match scope {
        Some("local") => (local_path, ".claude/settings.local.json"),
        Some("shared") => (shared_path, ".claude/settings.json"),
        _ => {
            if local_bg_value.is_some() {
                (local_path, ".claude/settings.local.json")
            } else {
                (shared_path, ".claude/settings.json")
            }
        }
    };

    let mut root_obj: Map<String, Value> = if target_path.exists() {
        let raw = fs::read_to_string(&target_path)
            .map_err(|e| format!("读取 {rel_label} 失败: {e}"))?;
        if raw.trim().is_empty() {
            Map::new()
        } else {
            let parsed: Value = serde_json::from_str(&raw)
                .map_err(|e| format!("{rel_label} JSON 格式无效，已中止写入以防覆盖: {e}"))?;
            parsed
                .as_object()
                .cloned()
                .ok_or_else(|| format!("{rel_label} 根节点不是 JSON 对象，已中止写入"))?
        }
    } else {
        Map::new()
    };

    let worktree_val = root_obj
        .entry("worktree".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let worktree_obj = worktree_val
        .as_object_mut()
        .ok_or_else(|| format!("{rel_label} 中的 worktree 字段不是对象，已中止写入"))?;
    worktree_obj.insert("bgIsolation".to_string(), Value::String("none".to_string()));

    let mut pretty = serde_json::to_string_pretty(&Value::Object(root_obj))
        .map_err(|e| format!("序列化 JSON 失败: {e}"))?;
    pretty.push('\n');
    fs::write(&target_path, pretty).map_err(|e| format!("写入 {rel_label} 失败: {e}"))?;

    Ok(format!("已将 worktree.bgIsolation = \"none\" 写入 {rel_label}"))
}

fn strip_bg_isolation_from_file(path: &Path, rel_label: &str) -> Result<bool, String> {
    if !path.is_file() {
        return Ok(false);
    }
    let raw = fs::read_to_string(path).map_err(|e| format!("读取 {rel_label} 失败: {e}"))?;
    if raw.trim().is_empty() {
        return Ok(false);
    }
    let mut parsed: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("{rel_label} JSON 格式无效，已中止修改: {e}"))?;
    let Some(root_obj) = parsed.as_object_mut() else {
        return Ok(false);
    };
    let mut changed = false;
    let mut remove_empty_worktree = false;
    if let Some(wt_obj) = root_obj.get_mut("worktree").and_then(|v| v.as_object_mut()) {
        if wt_obj.remove("bgIsolation").is_some() {
            changed = true;
            if wt_obj.is_empty() {
                remove_empty_worktree = true;
            }
        }
    }
    if remove_empty_worktree {
        root_obj.remove("worktree");
    }
    if changed {
        let mut pretty =
            serde_json::to_string_pretty(&parsed).map_err(|e| format!("序列化 JSON 失败: {e}"))?;
        pretty.push('\n');
        fs::write(path, pretty).map_err(|e| format!("写入 {rel_label} 失败: {e}"))?;
    }
    Ok(changed)
}

pub fn remove_worktree_bg_isolation(project_path: &str) -> Result<String, String> {
    let proj_dir = Path::new(project_path);
    if !proj_dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let claude_dir = proj_dir.join(".claude");
    let mut touched = Vec::new();
    if strip_bg_isolation_from_file(
        &claude_dir.join("settings.local.json"),
        ".claude/settings.local.json",
    )? {
        touched.push(".claude/settings.local.json");
    }
    if strip_bg_isolation_from_file(
        &claude_dir.join("settings.json"),
        ".claude/settings.json",
    )? {
        touched.push(".claude/settings.json");
    }
    if touched.is_empty() {
        Ok("项目中未配置 worktree.bgIsolation".to_string())
    } else {
        Ok(format!(
            "已从 {} 移除 worktree.bgIsolation（保留其他配置）",
            touched.join("、")
        ))
    }
}

pub fn spawn_codegraph_job(
    app: AppHandle,
    project_id: String,
    project_name: String,
    project_path: String,
    mode: String, // "init" or "index"
) -> Result<String, String> {
    if !Path::new(&project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let subcommand = match mode.as_str() {
        "init" => "init",
        "index" => "index",
        _ => return Err("不支持的 CodeGraph 操作".to_string()),
    };
    let job_id = Uuid::new_v4().to_string();
    let action_label = format!("codegraph {subcommand}");
    let job_id_ret = job_id.clone();

    let _ = app.emit(
        "action-job-event",
        ActionJobEvent {
            job_id: job_id.clone(),
            project_id: project_id.clone(),
            project_name: project_name.clone(),
            action: action_label.clone(),
            status: "running".to_string(),
            line: Some(format!("> {action_label} ({project_path})")),
            message: None,
        },
    );

    thread::spawn(move || {
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", "codegraph", subcommand])
            .current_dir(&project_path)
            .env("NO_COLOR", "1")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let _ = app.emit(
                    "action-job-event",
                    ActionJobEvent {
                        job_id,
                        project_id,
                        project_name,
                        action: action_label,
                        status: "failed".to_string(),
                        line: None,
                        message: Some(format!("无法启动 codegraph: {e}")),
                    },
                );
                return;
            }
        };

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        fn spawn_stream_forwarder<R: std::io::Read + Send + 'static>(
            stream: Option<R>,
            app: AppHandle,
            job_id: String,
            project_id: String,
            project_name: String,
            action: String,
        ) -> thread::JoinHandle<()> {
            thread::spawn(move || {
                if let Some(s) = stream {
                    let mut reader = BufReader::new(s);
                    let mut buf = Vec::new();
                    while reader.read_until(b'\n', &mut buf).unwrap_or(0) > 0 {
                        let line = String::from_utf8_lossy(&buf).trim_end().to_string();
                        buf.clear();
                        if !line.is_empty() {
                            let _ = app.emit(
                                "action-job-event",
                                ActionJobEvent {
                                    job_id: job_id.clone(),
                                    project_id: project_id.clone(),
                                    project_name: project_name.clone(),
                                    action: action.clone(),
                                    status: "running".to_string(),
                                    line: Some(line),
                                    message: None,
                                },
                            );
                        }
                    }
                }
            })
        }

        let t_out = spawn_stream_forwarder(
            stdout,
            app.clone(),
            job_id.clone(),
            project_id.clone(),
            project_name.clone(),
            action_label.clone(),
        );
        let t_err = spawn_stream_forwarder(
            stderr,
            app.clone(),
            job_id.clone(),
            project_id.clone(),
            project_name.clone(),
            action_label.clone(),
        );

        let status = child.wait();
        let _ = t_out.join();
        let _ = t_err.join();

        match status {
            Ok(s) if s.success() => {
                let _ = app.emit(
                    "action-job-event",
                    ActionJobEvent {
                        job_id,
                        project_id,
                        project_name,
                        action: action_label,
                        status: "succeeded".to_string(),
                        line: None,
                        message: Some("CodeGraph 索引执行完成".to_string()),
                    },
                );
            }
            Ok(s) => {
                let _ = app.emit(
                    "action-job-event",
                    ActionJobEvent {
                        job_id,
                        project_id,
                        project_name,
                        action: action_label,
                        status: "failed".to_string(),
                        line: None,
                        message: Some(format!("命令执行失败，退出码: {:?}", s.code())),
                    },
                );
            }
            Err(e) => {
                let _ = app.emit(
                    "action-job-event",
                    ActionJobEvent {
                        job_id,
                        project_id,
                        project_name,
                        action: action_label,
                        status: "failed".to_string(),
                        line: None,
                        message: Some(format!("等待进程失败: {e}")),
                    },
                );
            }
        }
    });

    Ok(job_id_ret)
}

/// Run a serial queue of CodeGraph init jobs in a single worker thread so CPU stays responsive.
pub fn spawn_batch_codegraph_job(
    app: AppHandle,
    targets: Vec<(String, String, String)>, // (project_id, project_name, project_path)
) -> Result<String, String> {
    if targets.is_empty() {
        return Err("没有需要初始化 CodeGraph 的项目".to_string());
    }
    let job_id = Uuid::new_v4().to_string();
    let total = targets.len();
    let action_label = format!("批量 codegraph init ({total} 项)");
    let job_id_ret = job_id.clone();

    let _ = app.emit(
        "action-job-event",
        ActionJobEvent {
            job_id: job_id.clone(),
            project_id: "batch".to_string(),
            project_name: format!("批量任务 ({total} 个项目)"),
            action: action_label.clone(),
            status: "running".to_string(),
            line: Some(format!("开始串行执行 {total} 个项目的 codegraph init...")),
            message: None,
        },
    );

    thread::spawn(move || {
        let mut ok_count = 0usize;
        let mut fail_count = 0usize;

        for (idx, (_pid, pname, ppath)) in targets.into_iter().enumerate() {
            let step = idx + 1;
            let _ = app.emit(
                "action-job-event",
                ActionJobEvent {
                    job_id: job_id.clone(),
                    project_id: "batch".to_string(),
                    project_name: format!("批量任务 ({total} 个项目)"),
                    action: action_label.clone(),
                    status: "running".to_string(),
                    line: Some(format!("[{step}/{total}] > codegraph init: {pname} ({ppath})")),
                    message: None,
                },
            );

            let mut cmd = Command::new("cmd");
            cmd.args(["/C", "codegraph", "init"])
                .current_dir(&ppath)
                .env("NO_COLOR", "1");
            #[cfg(windows)]
            {
                cmd.creation_flags(CREATE_NO_WINDOW);
            }

            match cmd.output() {
                Ok(out) if out.status.success() => {
                    ok_count += 1;
                    let _ = app.emit(
                        "action-job-event",
                        ActionJobEvent {
                            job_id: job_id.clone(),
                            project_id: "batch".to_string(),
                            project_name: format!("批量任务 ({total} 个项目)"),
                            action: action_label.clone(),
                            status: "running".to_string(),
                            line: Some(format!("[{step}/{total}] ✓ {pname} 完成")),
                            message: None,
                        },
                    );
                }
                Ok(out) => {
                    fail_count += 1;
                    let err_txt = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    let _ = app.emit(
                        "action-job-event",
                        ActionJobEvent {
                            job_id: job_id.clone(),
                            project_id: "batch".to_string(),
                            project_name: format!("批量任务 ({total} 个项目)"),
                            action: action_label.clone(),
                            status: "running".to_string(),
                            line: Some(format!(
                                "[{step}/{total}] ✗ {pname} 失败: {}",
                                if err_txt.is_empty() {
                                    format!("退出码 {:?}", out.status.code())
                                } else {
                                    err_txt.lines().next().unwrap_or("").to_string()
                                }
                            )),
                            message: None,
                        },
                    );
                }
                Err(e) => {
                    fail_count += 1;
                    let _ = app.emit(
                        "action-job-event",
                        ActionJobEvent {
                            job_id: job_id.clone(),
                            project_id: "batch".to_string(),
                            project_name: format!("批量任务 ({total} 个项目)"),
                            action: action_label.clone(),
                            status: "running".to_string(),
                            line: Some(format!("[{step}/{total}] ✗ {pname} 启动失败: {e}")),
                            message: None,
                        },
                    );
                }
            }
        }

        let _ = app.emit(
            "action-job-event",
            ActionJobEvent {
                job_id,
                project_id: "batch".to_string(),
                project_name: format!("批量任务 ({total} 个项目)"),
                action: action_label,
                status: if fail_count == 0 {
                    "succeeded".to_string()
                } else {
                    "failed".to_string()
                },
                line: None,
                message: Some(format!("批量执行结束：成功 {ok_count}，失败 {fail_count}")),
            },
        );
    });

    Ok(job_id_ret)
}

/// Run a serial queue of project companion CLI reinstall commands and stream progress to ActionJobDrawer.
pub fn spawn_batch_cli_reinstall_job(
    app: AppHandle,
    targets: Vec<(String, String, String, String, String)>, // (project_id, project_name, project_path, cli_cmd, install_cmd)
) -> Result<String, String> {
    if targets.is_empty() {
        return Err("没有可批量重装的伴生 CLI（请先配置重装命令）".to_string());
    }
    let job_id = Uuid::new_v4().to_string();
    let total = targets.len();
    let action_label = format!("批量重装伴生 CLI ({total} 项)");
    let job_id_ret = job_id.clone();

    let _ = app.emit(
        "action-job-event",
        ActionJobEvent {
            job_id: job_id.clone(),
            project_id: "batch".to_string(),
            project_name: format!("CLI 工具箱 ({total} 项)"),
            action: action_label.clone(),
            status: "running".to_string(),
            line: Some(format!("开始顺序重装 {total} 个落后/缺失的伴生 CLI...")),
            message: None,
        },
    );

    thread::spawn(move || {
        let mut ok_count = 0usize;
        let mut fail_count = 0usize;

        for (idx, (_pid, pname, ppath, cli_cmd, install_cmd)) in targets.into_iter().enumerate() {
            let step = idx + 1;
            let _ = app.emit(
                "action-job-event",
                ActionJobEvent {
                    job_id: job_id.clone(),
                    project_id: "batch".to_string(),
                    project_name: format!("CLI 工具箱 ({total} 项)"),
                    action: action_label.clone(),
                    status: "running".to_string(),
                    line: Some(format!(
                        "[{step}/{total}] > {pname} ({cli_cmd}): {install_cmd}"
                    )),
                    message: None,
                },
            );

            if !Path::new(&ppath).is_dir() {
                fail_count += 1;
                let _ = app.emit(
                    "action-job-event",
                    ActionJobEvent {
                        job_id: job_id.clone(),
                        project_id: "batch".to_string(),
                        project_name: format!("CLI 工具箱 ({total} 项)"),
                        action: action_label.clone(),
                        status: "running".to_string(),
                        line: Some(format!("[{step}/{total}] ✗ {pname} 目录不存在: {ppath}")),
                        message: None,
                    },
                );
                continue;
            }

            let mut cmd = Command::new("cmd");
            cmd.args(["/C", &install_cmd])
                .current_dir(&ppath)
                .env("NO_COLOR", "1")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            #[cfg(windows)]
            {
                cmd.creation_flags(CREATE_NO_WINDOW);
            }

            match cmd.output() {
                Ok(out) => {
                    let stdout_text = String::from_utf8_lossy(&out.stdout);
                    let stderr_text = String::from_utf8_lossy(&out.stderr);
                    let tail_lines: Vec<String> = stdout_text
                        .lines()
                        .chain(stderr_text.lines())
                        .map(str::trim)
                        .filter(|l| !l.is_empty())
                        .rev()
                        .take(6)
                        .collect::<Vec<_>>()
                        .into_iter()
                        .rev()
                        .map(|s| s.chars().take(180).collect())
                        .collect();
                    for l in tail_lines {
                        let _ = app.emit(
                            "action-job-event",
                            ActionJobEvent {
                                job_id: job_id.clone(),
                                project_id: "batch".to_string(),
                                project_name: format!("CLI 工具箱 ({total} 项)"),
                                action: action_label.clone(),
                                status: "running".to_string(),
                                line: Some(format!("  {l}")),
                                message: None,
                            },
                        );
                    }
                    if out.status.success() {
                        ok_count += 1;
                        let _ = app.emit(
                            "action-job-event",
                            ActionJobEvent {
                                job_id: job_id.clone(),
                                project_id: "batch".to_string(),
                                project_name: format!("CLI 工具箱 ({total} 项)"),
                                action: action_label.clone(),
                                status: "running".to_string(),
                                line: Some(format!("[{step}/{total}] ✓ {pname} ({cli_cmd}) 重装完成")),
                                message: None,
                            },
                        );
                    } else {
                        fail_count += 1;
                        let _ = app.emit(
                            "action-job-event",
                            ActionJobEvent {
                                job_id: job_id.clone(),
                                project_id: "batch".to_string(),
                                project_name: format!("CLI 工具箱 ({total} 项)"),
                                action: action_label.clone(),
                                status: "running".to_string(),
                                line: Some(format!(
                                    "[{step}/{total}] ✗ {pname} ({cli_cmd}) 失败（退出码 {:?}）",
                                    out.status.code()
                                )),
                                message: None,
                            },
                        );
                    }
                }
                Err(e) => {
                    fail_count += 1;
                    let _ = app.emit(
                        "action-job-event",
                        ActionJobEvent {
                            job_id: job_id.clone(),
                            project_id: "batch".to_string(),
                            project_name: format!("CLI 工具箱 ({total} 项)"),
                            action: action_label.clone(),
                            status: "running".to_string(),
                            line: Some(format!("[{step}/{total}] ✗ {pname} 启动失败: {e}")),
                            message: None,
                        },
                    );
                }
            }
        }

        let _ = app.emit(
            "action-job-event",
            ActionJobEvent {
                job_id,
                project_id: "batch".to_string(),
                project_name: format!("CLI 工具箱 ({total} 项)"),
                action: action_label,
                status: if fail_count == 0 {
                    "succeeded".to_string()
                } else {
                    "failed".to_string()
                },
                line: None,
                message: Some(format!("批量重装完成：成功 {ok_count}，失败 {fail_count}")),
            },
        );
    });

    Ok(job_id_ret)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[cfg(windows)]
    #[test]
    fn test_autostart_task_xml_is_battery_safe_unlimited_and_supports_silent() {
        let xml = build_autostart_task_xml(
            Path::new(r"C:\Program Files\AI & Co\ai-project-manager.exe"),
            "S-1-5-21-1001",
            true,
        );
        assert!(xml.contains("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>"));
        assert!(xml.contains("<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>"));
        assert!(xml.contains("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>"));
        assert!(xml.contains("<RunLevel>HighestAvailable</RunLevel>"));
        assert!(xml.contains("<Arguments>--silent</Arguments>"));
        assert!(xml.contains("<Command>C:\\Program Files\\AI &amp; Co\\ai-project-manager.exe</Command>"));
        assert!(xml.contains("<UserId>S-1-5-21-1001</UserId>"));

        let plain = build_autostart_task_xml(
            Path::new(r"C:\Tools\ai-project-manager.exe"),
            "S-1-5-21-1001",
            false,
        );
        assert!(!plain.contains("<Arguments>"));
    }

    #[test]
    fn test_set_worktree_bg_isolation_merges_without_clobbering() {
        let dir = tempdir().unwrap();
        let claude_dir = dir.path().join(".claude");
        fs::create_dir(&claude_dir).unwrap();
        let settings_path = claude_dir.join("settings.json");
        fs::write(
            &settings_path,
            r#"{"permissions":{"allow":["Bash(git status)"]},"worktree":{"baseRef":"fresh"}}"#,
        )
        .unwrap();

        let msg = set_worktree_bg_isolation_none(&dir.path().to_string_lossy(), None).unwrap();
        assert!(msg.contains(".claude/settings.json"));

        let parsed: Value =
            serde_json::from_str(&fs::read_to_string(&settings_path).unwrap()).unwrap();
        assert_eq!(parsed["worktree"]["bgIsolation"], "none");
        assert_eq!(parsed["worktree"]["baseRef"], "fresh");
        assert_eq!(parsed["permissions"]["allow"][0], "Bash(git status)");
    }

    #[test]
    fn test_set_worktree_bg_isolation_refuses_corrupt_json() {
        let dir = tempdir().unwrap();
        let claude_dir = dir.path().join(".claude");
        fs::create_dir(&claude_dir).unwrap();
        fs::write(claude_dir.join("settings.json"), "{ invalid json").unwrap();

        let res = set_worktree_bg_isolation_none(&dir.path().to_string_lossy(), Some("shared"));
        assert!(res.is_err());
    }

    #[test]
    fn test_set_worktree_bg_isolation_rejects_shared_when_local_overrides() {
        let dir = tempdir().unwrap();
        let claude_dir = dir.path().join(".claude");
        fs::create_dir(&claude_dir).unwrap();
        fs::write(
            claude_dir.join("settings.local.json"),
            r#"{"worktree":{"bgIsolation":"worktree"}}"#,
        )
        .unwrap();

        let err = set_worktree_bg_isolation_none(&dir.path().to_string_lossy(), Some("shared"))
            .unwrap_err();
        assert!(err.contains("settings.local.json"));

        // Explicit local succeeds and overrides to none
        set_worktree_bg_isolation_none(&dir.path().to_string_lossy(), Some("local")).unwrap();
        let parsed: Value = serde_json::from_str(
            &fs::read_to_string(claude_dir.join("settings.local.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(parsed["worktree"]["bgIsolation"], "none");
    }

    #[test]
    fn test_powershell_launcher_writes_utf8_bom_and_set_location() {
        let script =
            write_claude_ps_launcher("E:\\code\\AI项目管理器", &["--continue"]).unwrap();
        let bytes = fs::read(&script).unwrap();
        assert!(bytes.starts_with(&[0xEF, 0xBB, 0xBF]), "must include UTF-8 BOM for PS 5.1");
        let body = String::from_utf8(bytes[3..].to_vec()).unwrap();
        assert!(body.contains("Set-Location -LiteralPath 'E:\\code\\AI项目管理器'"));
        assert!(body.contains("--continue"));
        assert!(body.contains("& '"));

        // Verify extensionless Unix shim is skipped in favor of real Windows binary
        let tmp = tempdir().unwrap();
        let shim_dir = tmp.path().join("local_bin");
        let npm_dir = tmp.path().join("npm_global");
        let native_bin = npm_dir
            .join("node_modules")
            .join("@anthropic-ai")
            .join("claude-code")
            .join("bin");
        fs::create_dir_all(&shim_dir).unwrap();
        fs::create_dir_all(&native_bin).unwrap();
        fs::write(shim_dir.join("claude"), "#!/bin/sh\nexec claude\n").unwrap();
        fs::write(npm_dir.join("claude.cmd"), "@echo off\n").unwrap();
        fs::write(native_bin.join("claude.exe"), b"MZ").unwrap();

        let resolved = resolve_claude_exe_in_dirs(&[shim_dir, npm_dir]).unwrap();
        assert!(resolved.ends_with("claude.exe"));

        let params = build_powershell_file_params(&script);
        assert!(params.starts_with("-NoExit -NoProfile -ExecutionPolicy Bypass -File \""));
        assert!(params.contains("claude-continue.ps1"));
    }

    #[test]
    fn test_sync_manifest_versions_and_archive_artifact_with_zip() {
        let dir = tempdir().unwrap();
        let dist = dir.path().join("dist");
        fs::create_dir(&dist).unwrap();
        let src_exe = dist.join("tool.exe");
        fs::write(&src_exe, b"fake-exe-payload").unwrap();
        fs::write(
            dir.path().join("package.json"),
            "{\n  \"name\": \"demo\",\n  \"version\": \"0.1.0\"\n}\n",
        )
        .unwrap();
        fs::write(
            dir.path().join("Cargo.toml"),
            "[package]\nname = \"demo\"\nversion = \"0.1.0\"\n\n[dependencies]\nserde = { version = \"1\" }\n",
        )
        .unwrap();

        let input = ArchiveReleaseInput {
            project_id: "p1".to_string(),
            source_path: Some(src_exe.to_string_lossy().to_string()),
            tool_name: "审计助手".to_string(),
            version: "v1.1.0".to_string(),
            suffix: Some("便携版".to_string()),
            also_zip: true,
            sync_manifests: true,
            create_tag: false,
            push_tag: false,
        };

        let msg = archive_release_artifact(&dir.path().to_string_lossy(), &input).unwrap();
        assert!(msg.contains("审计助手-v1.1.0-便携版.exe"));
        assert!(msg.contains("审计助手-v1.1.0-便携版.zip"));
        assert!(dir.path().join("release\\审计助手-v1.1.0-便携版.exe").is_file());
        assert!(dir.path().join("release\\审计助手-v1.1.0-便携版.zip").is_file());
        // Original dist file untouched
        assert!(src_exe.is_file());
        // Manifest versions synced while preserving dependency version
        let cargo = fs::read_to_string(dir.path().join("Cargo.toml")).unwrap();
        assert!(cargo.contains("version = \"1.1.0\""));
        assert!(cargo.contains("serde = { version = \"1\" }"));
    }

    #[test]
    fn test_ensure_release_gitignore_and_policy_markdown_upsert() {
        let dir = tempdir().unwrap();
        let p = dir.path().to_string_lossy().to_string();
        fs::write(dir.path().join(".gitignore"), "node_modules/\n").unwrap();

        ensure_release_gitignore(&p).unwrap();
        let gi1 = fs::read_to_string(dir.path().join(".gitignore")).unwrap();
        assert!(gi1.contains("release/*.exe"));
        // Idempotent second call does not duplicate
        ensure_release_gitignore(&p).unwrap();
        let gi2 = fs::read_to_string(dir.path().join(".gitignore")).unwrap();
        assert_eq!(gi1, gi2);

        let block1 = render_release_policy_markdown(3);
        let md1 = upsert_policy_block_in_markdown("# Rules\n", &block1);
        assert!(md1.contains("保留最近 **3** 个版本"));
        let block2 = render_release_policy_markdown(5);
        let md2 = upsert_policy_block_in_markdown(&md1, &block2);
        assert!(md2.contains("保留最近 **5** 个版本"));
        assert!(!md2.contains("保留最近 **3** 个版本"));
        assert_eq!(md2.matches(POLICY_START).count(), 1);

        let md3 = remove_policy_block_in_markdown(&md2);
        assert!(!md3.contains(POLICY_START));
        assert!(md3.contains("# Rules"));
    }

    #[test]
    fn test_remove_bg_isolation_and_create_project_scaffold() {
        let dir = tempdir().unwrap();
        let scaffold_input = CreateProjectScaffoldInput {
            parent_dir: dir.path().to_string_lossy().to_string(),
            folder_name: "new-ai-tool".to_string(),
            display_name: Some("新工具".to_string()),
            stage: None,
            init_git: true,
            add_gitignore: true,
            set_bg_isolation_none: true,
            write_release_policy: true,
            ai_preset_id: None,
            ai_preset_scope: None,
        };
        let created = create_project_scaffold(&scaffold_input, 3).unwrap();
        let created_path = Path::new(&created);
        assert!(created_path.join(".git").exists());
        assert!(created_path.join(".gitignore").is_file());
        assert!(created_path.join(".claude/settings.json").is_file());
        assert!(created_path.join("AGENTS.md").is_file());
        assert!(created_path.join("CLAUDE.md").is_file());
        assert_eq!(
            fs::read_to_string(created_path.join("CLAUDE.md")).unwrap().trim(),
            "@AGENTS.md"
        );

        // Add another key alongside worktree.bgIsolation, then remove bgIsolation and verify other key survives
        fs::write(
            created_path.join(".claude/settings.json"),
            r#"{"permissions":{"allow":["Read"]},"worktree":{"bgIsolation":"none"}}"#,
        )
        .unwrap();
        let msg = remove_worktree_bg_isolation(&created).unwrap();
        assert!(msg.contains("settings.json"));
        let parsed: Value = serde_json::from_str(
            &fs::read_to_string(created_path.join(".claude/settings.json")).unwrap(),
        )
        .unwrap();
        assert!(parsed.get("worktree").is_none());
        assert_eq!(parsed["permissions"]["allow"][0], "Read");
    }

    #[test]
    fn test_normalize_windows_explorer_path() {
        assert_eq!(
            normalize_windows_explorer_path(
                r"E:\code\AI项目管理器\src-tauri/target/release/bundle/nsis\"
            ),
            r"E:\code\AI项目管理器\src-tauri\target\release\bundle\nsis"
        );
        assert_eq!(
            normalize_windows_explorer_path(r"\\?\E:\code\demo/release\app.exe"),
            r"E:\code\demo\release\app.exe"
        );
        assert_eq!(
            normalize_windows_explorer_path(r"\\?\UNC\server\share\dir/"),
            r"\\server\share\dir"
        );
        assert_eq!(normalize_windows_explorer_path(r"C:\"), r"C:\");
    }
}
