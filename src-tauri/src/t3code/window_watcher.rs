use super::*;
use chrono::Utc;
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};
use tauri::Emitter;

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
fn activate_hwnd_to_foreground(hwnd: *mut std::ffi::c_void) {
    use std::ffi::c_void;
    const SW_RESTORE: i32 = 9;
    const SW_SHOW: i32 = 5;

    #[link(name = "user32")]
    extern "system" {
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

    unsafe {
        if IsIconic(hwnd) != 0 {
            ShowWindow(hwnd, SW_RESTORE);
        } else {
            ShowWindow(hwnd, SW_SHOW);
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
            BringWindowToTop(hwnd);
            SetForegroundWindow(hwnd);
            AttachThreadInput(cur_thread, fg_thread, 0);
        } else {
            BringWindowToTop(hwnd);
            SetForegroundWindow(hwnd);
        }
    }
}

#[cfg(windows)]
fn is_t3_desktop_process(pid: u32) -> bool {
    use std::ffi::c_void;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;

    #[link(name = "kernel32")]
    extern "system" {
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
        let full = String::from_utf16_lossy(&buf[..size as usize]);
        let exe_lower = Path::new(&full)
            .file_name()
            .map(|n| n.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        (exe_lower.contains("t3 code") || exe_lower.contains("t3code"))
            && !exe_lower.contains("resource-monitor")
    }
}

#[cfg(windows)]
fn bring_t3_desktop_window_to_front() -> bool {
    use std::ffi::c_void;

    #[link(name = "user32")]
    extern "system" {
        fn EnumWindows(
            cb: extern "system" fn(*mut c_void, isize) -> i32,
            lparam: isize,
        ) -> i32;
        fn IsWindowVisible(hwnd: *mut c_void) -> i32;
        fn GetWindowTextLengthW(hwnd: *mut c_void) -> i32;
        fn GetWindowTextW(hwnd: *mut c_void, lp_string: *mut u16, n_max_count: i32) -> i32;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, lpdw_process_id: *mut u32) -> u32;
    }

    struct SearchState {
        by_process: *mut c_void,
        by_title: *mut c_void,
    }

    extern "system" fn enum_proc(hwnd: *mut c_void, lparam: isize) -> i32 {
        unsafe {
            if IsWindowVisible(hwnd) == 0 || GetWindowTextLengthW(hwnd) <= 0 {
                return 1;
            }
            let state = &mut *(lparam as *mut SearchState);
            let mut pid: u32 = 0;
            GetWindowThreadProcessId(hwnd, &mut pid);
            if state.by_process.is_null() && is_t3_desktop_process(pid) {
                state.by_process = hwnd;
                return 0;
            }
            if state.by_title.is_null() {
                let mut buf = [0u16; 256];
                let len = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
                if len > 0 {
                    let title = String::from_utf16_lossy(&buf[..len as usize]);
                    if title.contains("T3 Code") {
                        state.by_title = hwnd;
                    }
                }
            }
            1
        }
    }

    let mut state = SearchState {
        by_process: std::ptr::null_mut(),
        by_title: std::ptr::null_mut(),
    };
    unsafe {
        EnumWindows(enum_proc, &mut state as *mut SearchState as isize);
        let target = if !state.by_process.is_null() {
            state.by_process
        } else {
            state.by_title
        };
        if !target.is_null() {
            activate_hwnd_to_foreground(target);
            return true;
        }
    }
    false
}

#[cfg(not(windows))]
fn bring_t3_desktop_window_to_front() -> bool {
    false
}

// ============================================================================
// 8b. T3 Code Desktop Foreground Window Auto-Read Watcher
// ============================================================================

const T3_FG_DWELL_REQUIRED: Duration = Duration::from_millis(1500);
const T3_FG_RECHECK_INTERVAL: Duration = Duration::from_secs(3);
const T3_FG_MAX_USER_IDLE_MS: u32 = 15_000;

pub(super) fn normalize_ws_single(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Strip localized/English status prefixes, leading status symbols/counters, and trailing app
/// names from a T3 Code desktop window title so it can be matched reliably against thread titles
/// (e.g. `"工作中: 用 Neon 指挥 Helium 执行任务 - MAGE"` -> `"用 Neon 指挥 Helium 执行任务 - MAGE"`).
pub fn strip_t3_window_title_decorations(raw: &str) -> String {
    let mut s = normalize_ws_single(raw);
    if s.is_empty() {
        return s;
    }

    // Strip optional trailing app suffix (case-insensitive)
    for suffix in [
        " - t3 code (beta)",
        " — t3 code (beta)",
        " | t3 code (beta)",
        " - t3 code",
        " — t3 code",
        " | t3 code",
    ] {
        let lower = s.to_lowercase();
        if lower.ends_with(suffix) && s.len() > suffix.len() {
            let cut = s.len() - suffix.len();
            if s.is_char_boundary(cut) {
                s = s[..cut].trim().to_string();
            }
        }
    }

    // Strip optional leading unread counter like `(2) ` or `[2] `
    let strip_leading_counter = |input: &str| -> Option<String> {
        let trimmed = input.trim_start();
        let (open, close) = if trimmed.starts_with('(') {
            ('(', ')')
        } else if trimmed.starts_with('[') {
            ('[', ']')
        } else {
            return None;
        };
        let end_idx = trimmed.find(close)?;
        let inner = &trimmed[open.len_utf8()..end_idx];
        if !inner.is_empty() && inner.chars().all(|c| c.is_ascii_digit()) {
            Some(trimmed[end_idx + close.len_utf8()..].trim_start().to_string())
        } else {
            None
        }
    };
    if let Some(rest) = strip_leading_counter(&s) {
        s = rest;
    }

    // Strip leading status glyphs / dots / emojis
    let trimmed_glyphs = s.trim_start_matches(|c: char| {
        matches!(
            c,
            '●' | '•' | '◉' | '○' | '✓' | '✔' | '✕' | '✗' | '⏳' | '⚡' | '🔴' | '🟡' | '🟢'
                | '🔵' | '🟠' | '🟣' | '⚠' | '⏸' | '▶' | '✨' | '🤖' | '💬' | '🔔' | '\u{fe0f}'
        ) || c.is_whitespace()
    });
    if trimmed_glyphs.len() != s.len() {
        s = trimmed_glyphs.to_string();
    }

    // Strip known leading status prefix (`<status>:` or `<status>：`)
    const STATUS_PREFIXES: &[&str] = &[
        "工作中",
        "运行中",
        "已完成",
        "完成",
        "失败",
        "出错",
        "错误",
        "已中断",
        "中断",
        "等待中",
        "待确认",
        "等待确认",
        "需要输入",
        "待回复",
        "待拍板",
        "额度受限",
        "受限",
        "working",
        "running",
        "done",
        "completed",
        "failed",
        "error",
        "interrupted",
        "waiting",
        "blocked",
        "needs input",
        "needs reply",
        "pending",
        "rate limited",
        "idle",
    ];
    let lower = s.to_lowercase();
    for prefix in STATUS_PREFIXES {
        if let Some(rest_lower) = lower.strip_prefix(prefix) {
            let trimmed_rest_lower = rest_lower.trim_start();
            if trimmed_rest_lower.starts_with(':') || trimmed_rest_lower.starts_with('：') {
                let colon_byte = s
                    .find(':')
                    .or_else(|| s.find('：'))
                    .map(|idx| {
                        let ch_len = if s[idx..].starts_with('：') {
                            '：'.len_utf8()
                        } else {
                            1
                        };
                        idx + ch_len
                    });
                if let Some(after) = colon_byte {
                    s = s[after..].trim().to_string();
                    break;
                }
            }
        }
    }

    normalize_ws_single(&s)
}

fn is_generic_t3_thread_title(clean_lower: &str) -> bool {
    matches!(
        clean_lower.trim(),
        "" | "new thread"
            | "untitled"
            | "untitled thread"
            | "新对话"
            | "新线程"
            | "未命名"
            | "未命名对话"
            | "未命名线程"
            | "t3 code"
            | "t3 code (beta)"
    )
}

fn titles_match_with_truncation(left: &str, target: &str) -> bool {
    if left.is_empty() || target.is_empty() {
        return false;
    }
    if left == target {
        return true;
    }
    let left_trimmed = left.trim_end_matches(['…', '.', ' ']);
    if left_trimmed.chars().count() >= 6 && target.starts_with(left_trimmed) {
        return true;
    }
    let target_trimmed = target.trim_end_matches(['…', '.', ' ']);
    if target_trimmed.chars().count() >= 6 && left.starts_with(target_trimmed) {
        return true;
    }
    false
}

fn t3_session_matches_clean_title(clean_lower: &str, session: &T3FloatingBallSession) -> bool {
    let sess_title = normalize_ws_single(&session.title).to_lowercase();
    if is_generic_t3_thread_title(&sess_title) {
        return false;
    }

    let mut proj_candidates: Vec<String> = Vec::new();
    let pt = normalize_ws_single(&session.project_title).to_lowercase();
    if !pt.is_empty() && pt != "未知项目" {
        proj_candidates.push(pt);
    }
    if !session.workspace_root.trim().is_empty() {
        if let Some(folder) = Path::new(session.workspace_root.trim())
            .file_name()
            .and_then(|n| n.to_str())
        {
            let folder_l = normalize_ws_single(folder).to_lowercase();
            if !folder_l.is_empty() && !proj_candidates.iter().any(|p| p == &folder_l) {
                proj_candidates.push(folder_l);
            }
        }
    }

    let mut matched_project_suffix = false;
    for proj in &proj_candidates {
        for sep in [" - ", " — ", " – ", " | "] {
            let suffix = format!("{sep}{proj}");
            if let Some(left) = clean_lower.strip_suffix(&suffix) {
                matched_project_suffix = true;
                if titles_match_with_truncation(left.trim(), &sess_title) {
                    return true;
                }
            }
        }
    }

    // Conservative fallback only when the window title carries no project separator at all
    if !matched_project_suffix
        && !clean_lower.contains(" - ")
        && !clean_lower.contains(" — ")
        && !clean_lower.contains(" | ")
        && sess_title.chars().count() >= 6
        && clean_lower == sess_title
    {
        return true;
    }

    false
}

/// Conservatively resolves a T3 Code foreground window title to a single unambiguous unread
/// session. Returns `None` if zero or multiple sessions in the snapshot match (never guesses on
/// duplicate titles or generic placeholder titles).
pub fn resolve_unique_unread_t3_session_for_window_title<'a>(
    raw_window_title: &str,
    sessions: &'a [T3FloatingBallSession],
) -> Option<&'a T3FloatingBallSession> {
    let clean_lower = strip_t3_window_title_decorations(raw_window_title).to_lowercase();
    if is_generic_t3_thread_title(&clean_lower) {
        return None;
    }

    let matches: Vec<&T3FloatingBallSession> = sessions
        .iter()
        .filter(|s| t3_session_matches_clean_title(&clean_lower, s))
        .collect();

    if matches.len() != 1 {
        return None;
    }

    let candidate = matches[0];
    if candidate.is_unread {
        Some(candidate)
    } else {
        None
    }
}

/// Pure dwell + anti-AFK state machine for T3 foreground window auto-read detection.
#[derive(Debug, Default)]
pub struct T3ForegroundReadTracker {
    current_key: Option<String>,
    last_raw_title: Option<String>,
    entered_at: Option<Instant>,
    last_checked_at: Option<Instant>,
    last_marked: HashMap<String, String>,
}

impl T3ForegroundReadTracker {
    pub fn new() -> Self {
        Self::default()
    }

    /// Observe the current foreground T3 window title (`None` when T3 is not focused or is
    /// minimized) along with system input idle time in ms. Returns `Some(raw_title)` when the
    /// user has actively dwelled on the same thread for >= 1.5s and a snapshot check is due.
    pub fn observe(
        &mut self,
        fg_title: Option<&str>,
        idle_ms: u32,
        now: Instant,
    ) -> Option<String> {
        let Some(raw) = fg_title else {
            self.reset_focus();
            return None;
        };

        let key = strip_t3_window_title_decorations(raw).to_lowercase();
        if is_generic_t3_thread_title(&key) {
            self.reset_focus();
            return None;
        }

        // Anti-AFK guard: if the user left T3 open in the foreground and walked away, pause
        // dwell accumulation until they interact again (and then require a fresh 1.5s dwell).
        if idle_ms >= T3_FG_MAX_USER_IDLE_MS {
            self.entered_at = None;
            self.last_checked_at = None;
            return None;
        }

        let same_key = self.current_key.as_deref() == Some(key.as_str());
        if !same_key {
            self.current_key = Some(key);
            self.last_raw_title = Some(raw.to_string());
            self.entered_at = Some(now);
            self.last_checked_at = None;
            return None;
        }

        // Same thread stayed focused; if raw status prefix changed (e.g. `工作中: ...` -> `...`),
        // clear the recheck throttle so completion clears the unread dot on the very next tick.
        if self.last_raw_title.as_deref() != Some(raw) {
            self.last_raw_title = Some(raw.to_string());
            self.last_checked_at = None;
        }

        let entered = *self.entered_at.get_or_insert(now);
        if now.saturating_duration_since(entered) < T3_FG_DWELL_REQUIRED {
            return None;
        }

        if self
            .last_checked_at
            .is_some_and(|t| now.saturating_duration_since(t) < T3_FG_RECHECK_INTERVAL)
        {
            return None;
        }

        self.last_checked_at = Some(now);
        Some(raw.to_string())
    }

    pub fn should_mark(&self, thread_id: &str, completed_at: &str) -> bool {
        let key = thread_id.to_lowercase();
        match self.last_marked.get(&key) {
            Some(prev) => prev != completed_at,
            None => true,
        }
    }

    pub fn record_marked(&mut self, thread_id: &str, completed_at: &str) {
        if self.last_marked.len() >= 256 {
            self.last_marked.clear();
        }
        self.last_marked
            .insert(thread_id.to_lowercase(), completed_at.to_string());
    }

    fn reset_focus(&mut self) {
        self.current_key = None;
        self.last_raw_title = None;
        self.entered_at = None;
        self.last_checked_at = None;
    }
}

#[cfg(windows)]
fn get_foreground_t3_window_title_and_idle(
    pid_cache: &mut Option<(u32, bool)>,
) -> Option<(String, u32)> {
    use std::ffi::c_void;

    #[repr(C)]
    struct LastInputInfo {
        cb_size: u32,
        dw_time: u32,
    }

    #[link(name = "user32")]
    extern "system" {
        fn GetForegroundWindow() -> *mut c_void;
        fn IsIconic(hwnd: *mut c_void) -> i32;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, lpdw_process_id: *mut u32) -> u32;
        fn GetWindowTextW(hwnd: *mut c_void, buf: *mut u16, max_count: i32) -> i32;
        fn GetLastInputInfo(plii: *mut LastInputInfo) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetTickCount() -> u32;
    }

    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_null() || IsIconic(hwnd) != 0 {
            return None;
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 {
            return None;
        }
        let is_t3 = match *pid_cache {
            Some((cached_pid, cached_res)) if cached_pid == pid => cached_res,
            _ => {
                let res = is_t3_desktop_process(pid);
                *pid_cache = Some((pid, res));
                res
            }
        };
        if !is_t3 {
            return None;
        }

        let mut buf = [0u16; 512];
        let len = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        if len <= 0 {
            return None;
        }
        let title = String::from_utf16_lossy(&buf[..len as usize])
            .trim()
            .to_string();
        if title.is_empty() {
            return None;
        }

        let mut lii = LastInputInfo {
            cb_size: std::mem::size_of::<LastInputInfo>() as u32,
            dw_time: 0,
        };
        let idle_ms = if GetLastInputInfo(&mut lii) != 0 {
            GetTickCount().wrapping_sub(lii.dw_time)
        } else {
            0
        };

        Some((title, idle_ms))
    }
}

#[cfg(not(windows))]
fn get_foreground_t3_window_title_and_idle(
    _pid_cache: &mut Option<(u32, bool)>,
) -> Option<(String, u32)> {
    None
}

/// Lightweight background watcher that detects when the user actively views a T3 Code thread
/// directly inside the T3 Code desktop window (foreground focus + >=1.5s dwell + anti-AFK input
/// check) and stamps `t3:<thread_id>` in `session_read_watermarks` so the floating ball clears
/// automatically without requiring a click inside the floating ball.
pub fn start_t3_foreground_read_watcher(app: tauri::AppHandle, db: crate::db::Database) {
    let _ = std::thread::Builder::new()
        .name("t3-foreground-read-watcher".to_string())
        .spawn(move || {
            let mut tracker = T3ForegroundReadTracker::new();
            let mut pid_cache: Option<(u32, bool)> = None;
            loop {
                std::thread::sleep(Duration::from_millis(500));
                let fg = get_foreground_t3_window_title_and_idle(&mut pid_cache);
                let now = Instant::now();
                let maybe_title = match fg.as_ref() {
                    Some((title, idle_ms)) => tracker.observe(Some(title.as_str()), *idle_ms, now),
                    None => tracker.observe(None, 0, now),
                };
                let Some(raw_title) = maybe_title else {
                    continue;
                };

                let home_override = db
                    .get_settings()
                    .ok()
                    .map(|s| s.t3code_home_path.trim().to_string())
                    .filter(|s| !s.is_empty());
                let Ok((baseline_at, watermarks)) = db.get_unread_watermarks() else {
                    continue;
                };
                let Ok(snap) = get_t3_floating_ball_snapshot(
                    home_override.as_deref(),
                    &baseline_at,
                    &watermarks,
                ) else {
                    continue;
                };
                if snap.unread_count == 0 {
                    continue;
                }

                let Some(matched) =
                    resolve_unique_unread_t3_session_for_window_title(&raw_title, &snap.sessions)
                else {
                    continue;
                };
                if is_within_manual_unread_grace(
                    matched.marked_unread_at.as_deref(),
                    Utc::now().timestamp_millis(),
                ) {
                    continue;
                }
                if !tracker.should_mark(&matched.thread_id, &matched.updated_at) {
                    continue;
                }

                let wm_key = format!("t3:{}", matched.thread_id.to_lowercase());
                let now_iso = Utc::now().to_rfc3339();
                let mark_ts = max_ts(&now_iso, &matched.updated_at).to_string();
                if db.mark_agent_sessions_read(&[wm_key], &mark_ts).is_ok() {
                    tracker.record_marked(&matched.thread_id, &matched.updated_at);
                    let _ = app.emit("t3-state-changed", ());
                }
            }
        });
}

/// Percent-encode a single URI path segment per RFC 3986 (preserving unreserved `[A-Za-z0-9._~-]`).
pub fn percent_encode_uri_segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.as_bytes() {
        let ch = *byte as char;
        if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | '~') {
            out.push(ch);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

/// Build a validated `t3code://threads/<environmentId>/<threadId>` deep link for jumping
/// directly to a specific T3 Code thread. Returns `None` if `environment-id` is missing or
/// either identifier fails strict safety validation.
pub fn build_t3_thread_deep_link(t3_home: &Path, thread_id: &str) -> Option<String> {
    let tid = thread_id.trim();
    if tid.is_empty()
        || tid.len() > 256
        || !tid
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':'))
    {
        return None;
    }

    let candidates = [
        t3_home.join("userdata").join("environment-id"),
        t3_home.join("environment-id"),
    ];
    let env_id = candidates
        .iter()
        .find_map(|p| fs::read_to_string(p).ok())
        .map(|s| s.trim().to_string())?;
    if env_id.is_empty()
        || env_id.len() > 128
        || !env_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return None;
    }

    let encoded_tid = percent_encode_uri_segment(tid);
    Some(format!("t3code://threads/{env_id}/{encoded_tid}"))
}

fn open_t3_deep_link(url: &str) -> Result<(), String> {
    if !url.starts_with("t3code://threads/") {
        return Err("无效的 T3 Code 深链地址".to_string());
    }
    #[cfg(windows)]
    {
        // Use rundll32 FileProtocolHandler directly (avoids cmd.exe `%` env expansion for
        // percent-encoded IDs like `import%3AclaudeAgent%3A...`) and strip ELECTRON_RUN_AS_NODE
        // so Electron does not try to run the URL as a Node.js module when inherited.
        let mut cmd = Command::new("rundll32.exe");
        cmd.args(["url.dll,FileProtocolHandler", url]);
        cmd.env_remove("ELECTRON_RUN_AS_NODE");
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd.spawn()
            .map_err(|e| format!("唤起 T3 Code 深链失败: {e}"))?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(url)
            .env_remove("ELECTRON_RUN_AS_NODE")
            .spawn()
            .map_err(|e| format!("唤起 T3 Code 深链失败: {e}"))?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(url)
            .env_remove("ELECTRON_RUN_AS_NODE")
            .spawn()
            .map_err(|e| format!("唤起 T3 Code 深链失败: {e}"))?;
        Ok(())
    }
}

pub fn focus_t3_app_window(
    home_override: Option<&str>,
    project_path: Option<&str>,
    thread_id: Option<&str>,
) -> Result<String, String> {
    let env = get_t3_environment_status(home_override);

    if let Some(tid) = thread_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(deep_link) = build_t3_thread_deep_link(Path::new(&env.t3_home), tid) {
            if open_t3_deep_link(&deep_link).is_ok() {
                let _ = bring_t3_desktop_window_to_front();
                return Ok(format!("已直达 T3 Code 会话：{tid}"));
            }
        }
    }

    let focused = bring_t3_desktop_window_to_front();

    if env.server_online {
        if let (Some(cli), Some(proj)) = (
            env.cli_path.as_deref(),
            project_path.filter(|s| !s.trim().is_empty()),
        ) {
            let mut cmd = Command::new(cli);
            #[cfg(windows)]
            cmd.creation_flags(CREATE_NO_WINDOW);
            cmd.env_remove("ELECTRON_RUN_AS_NODE");
            cmd.env("T3CODE_HOME", &env.t3_home);
            cmd.args(["app", proj]);
            let _ = cmd.spawn();
            return Ok(format!("已前置 T3 Code 并定位项目：{proj}"));
        }
    }

    if focused {
        return Ok("已唤起并前置 T3 Code 窗口".to_string());
    }

    launch_t3_app(home_override, project_path)
}

