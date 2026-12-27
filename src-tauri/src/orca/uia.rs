//! Native Windows UI Automation (UIA) helper for switching Orca workspace Chat tabs.
//!
//! Orca's official CLI (`orca worktree activate`) switches to a Git worktree but does not
//! expose a subcommand to activate a specific Chat tab inside that worktree. On Windows,
//! Orca's Electron tab bar exposes each workspace tab in the UIA tree as a `Button` whose
//! accessible name follows `[<status> ]<title> 关闭选项卡 <title>` (or `Close tab <title>`),
//! while its child close button starts with `关闭选项卡 ` / `Close tab `.
//!
//! Safety invariants:
//! - Hard-reject any element whose name starts with a close-tab prefix so we NEVER close a tab.
//! - Only invoke a tab when the target title matches a SINGLE unambiguous tab (`Unique(idx)`).
//! - On duplicate titles, missing tabs, or unavailable UIA, return a non-mutating degradation
//!   result so the caller can keep the unread indicator and show a clear notice.

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TabMatchOutcome {
    Unique(usize),
    Ambiguous(usize),
    NotFound,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TabSwitchResult {
    Switched,
    Ambiguous(usize),
    NotFound { seen_tabs: usize },
    Unavailable(String),
}

pub(crate) fn normalize_tab_ws(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn starts_with_close_prefix(norm: &str) -> bool {
    let lower = norm.to_lowercase();
    norm.starts_with("关闭选项卡")
        || norm.starts_with("关闭标签")
        || lower.starts_with("close tab")
}

fn is_new_tab_placeholder(norm: &str) -> bool {
    let lower = norm.to_lowercase();
    matches!(
        lower.as_str(),
        "" | "新标签页" | "新建标签页" | "new tab" | "close tab" | "关闭选项卡"
    )
}

/// Extract the clean chat tab title from an Orca UIA `Button` or `TabItem` accessible name.
/// Returns `None` for close buttons, action buttons, and non-tab chrome controls.
pub(crate) fn extract_orca_chat_tab_title(raw_name: &str, is_tab_item: bool) -> Option<String> {
    let norm = normalize_tab_ws(raw_name);
    if norm.is_empty() || starts_with_close_prefix(&norm) || is_new_tab_placeholder(&norm) {
        return None;
    }

    // Primary invariant: Orca tab buttons wrap their inner close button, producing
    // `[<optional status> ]<title> 关闭选项卡 <title>` or `... Close tab <title>`.
    // Taking the text after the LAST close-tab marker strips any localized status prefix
    // while strictly distinguishing tab headers from sidebar/message buttons.
    for marker in [" 关闭选项卡 ", " 关闭标签页 "] {
        if let Some(pos) = norm.rfind(marker) {
            let prefix = norm[..pos].trim();
            let title = norm[pos + marker.len()..].trim();
            if !prefix.is_empty() && !title.is_empty() && !starts_with_close_prefix(title) {
                return Some(title.to_string());
            }
            return None;
        }
    }

    let lower = norm.to_lowercase();
    if let Some(pos) = lower.rfind(" close tab ") {
        let prefix = norm[..pos].trim();
        let title = norm[pos + " close tab ".len()..].trim();
        if !prefix.is_empty() && !title.is_empty() && !starts_with_close_prefix(title) {
            return Some(title.to_string());
        }
        return None;
    }

    // For `ControlType::TabItem` (future Orca builds that switch from Button to TabItem),
    // accept the normalized label directly after stripping known leading status words.
    if is_tab_item {
        let stripped = strip_known_tab_status_prefix(&norm);
        if !stripped.is_empty()
            && !starts_with_close_prefix(stripped)
            && !is_new_tab_placeholder(stripped)
        {
            return Some(stripped.to_string());
        }
    }

    None
}

fn strip_known_tab_status_prefix(norm: &str) -> &str {
    const PREFIXES: &[&str] = &[
        "工作中 ",
        "运行中 ",
        "等待中 ",
        "待确认 ",
        "未读 ",
        "已中断 ",
        "出错 ",
        "失败 ",
        "working ",
        "running ",
        "waiting ",
        "blocked ",
        "unread ",
        "interrupted ",
        "failed ",
        "error ",
    ];
    let lower = norm.to_lowercase();
    for p in PREFIXES {
        if lower.starts_with(p) && norm.is_char_boundary(p.len()) {
            let rest = norm[p.len()..].trim();
            if !rest.is_empty() {
                return rest;
            }
        }
    }
    norm
}

fn clean_truncation_key(raw: &str) -> String {
    normalize_tab_ws(raw)
        .trim_end_matches(['…', '.', ' '])
        .to_lowercase()
}

/// Conservatively match `target_title` against discovered Orca tab titles.
/// Pass 1 requires exact normalized equality; Pass 2 allows prefix match for truncated labels
/// (>= 6 chars on the shorter side). Ambiguous (>1) matches NEVER guess.
pub(crate) fn match_orca_tab_index(tab_titles: &[String], target_title: &str) -> TabMatchOutcome {
    let target_norm = normalize_tab_ws(target_title).to_lowercase();
    if target_norm.is_empty() {
        return TabMatchOutcome::NotFound;
    }

    let exact: Vec<usize> = tab_titles
        .iter()
        .enumerate()
        .filter(|(_, t)| normalize_tab_ws(t).to_lowercase() == target_norm)
        .map(|(i, _)| i)
        .collect();
    if exact.len() == 1 {
        return TabMatchOutcome::Unique(exact[0]);
    }
    if exact.len() > 1 {
        return TabMatchOutcome::Ambiguous(exact.len());
    }

    let target_trunc = clean_truncation_key(target_title);
    if target_trunc.chars().count() < 6 {
        return TabMatchOutcome::NotFound;
    }

    let prefix_matches: Vec<usize> = tab_titles
        .iter()
        .enumerate()
        .filter(|(_, t)| {
            let cand = clean_truncation_key(t);
            if cand.chars().count() < 6 {
                return false;
            }
            cand.starts_with(&target_trunc) || target_trunc.starts_with(&cand)
        })
        .map(|(i, _)| i)
        .collect();

    if prefix_matches.len() == 1 {
        TabMatchOutcome::Unique(prefix_matches[0])
    } else if prefix_matches.len() > 1 {
        TabMatchOutcome::Ambiguous(prefix_matches.len())
    } else {
        TabMatchOutcome::NotFound
    }
}

#[cfg(windows)]
pub(crate) fn switch_orca_chat_tab(
    target_title: &str,
    preferred_window_title: Option<&str>,
) -> TabSwitchResult {
    use std::ffi::c_void;
    use std::time::Duration;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Variant::VARIANT;
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationInvokePattern,
        IUIAutomationSelectionItemPattern, TreeScope_Descendants, UIA_ButtonControlTypeId,
        UIA_ControlTypePropertyId, UIA_InvokePatternId, UIA_SelectionItemPatternId,
        UIA_TabItemControlTypeId,
    };

    let target = target_title.trim();
    if target.is_empty() {
        return TabSwitchResult::NotFound { seen_tabs: 0 };
    }

    struct ComGuard(bool);
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    let com_hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    // S_OK (0) or S_FALSE (1) mean we initialized COM on this thread and must uninitialize it;
    // RPC_E_CHANGED_MODE (0x80010106) means COM is already initialized on this thread (STA), which is fine.
    const RPC_E_CHANGED_MODE: i32 = -2147417850_i32; // 0x80010106
    let _com_guard = if com_hr.is_ok() {
        ComGuard(true)
    } else if com_hr.0 == RPC_E_CHANGED_MODE {
        ComGuard(false)
    } else {
        return TabSwitchResult::Unavailable(format!("COM 初始化失败: {com_hr:?}"));
    };

    let uia: IUIAutomation =
        match unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) } {
            Ok(inst) => inst,
            Err(e) => return TabSwitchResult::Unavailable(format!("创建 UIA 实例失败: {e}")),
        };

    let cond = unsafe {
        let btn_cond = match uia.CreatePropertyCondition(
            UIA_ControlTypePropertyId,
            &VARIANT::from(UIA_ButtonControlTypeId.0),
        ) {
            Ok(c) => c,
            Err(e) => return TabSwitchResult::Unavailable(format!("创建 UIA 条件失败: {e}")),
        };
        let tab_cond = match uia.CreatePropertyCondition(
            UIA_ControlTypePropertyId,
            &VARIANT::from(UIA_TabItemControlTypeId.0),
        ) {
            Ok(c) => c,
            Err(e) => return TabSwitchResult::Unavailable(format!("创建 UIA 条件失败: {e}")),
        };
        match uia.CreateOrCondition(&btn_cond, &tab_cond) {
            Ok(c) => c,
            Err(e) => return TabSwitchResult::Unavailable(format!("组合 UIA 条件失败: {e}")),
        }
    };

    let hwnds = collect_orca_window_hwnds(preferred_window_title);
    if hwnds.is_empty() {
        return TabSwitchResult::Unavailable("未找到运行中的 Orca 窗口".into());
    }

    // Retry briefly to absorb both worktree switch tab-bar re-render and Chromium's lazy
    // first-time UIA accessibility tree activation (~150-400ms on a fresh Orca process).
    const MAX_ATTEMPTS: usize = 6;
    const RETRY_DELAY_MS: u64 = 150;
    let mut last_seen_tabs = 0usize;

    for attempt in 0..MAX_ATTEMPTS {
        let mut attempt_seen_tabs = 0usize;
        for &raw_hwnd in &hwnds {
            let hwnd = HWND(raw_hwnd as *mut c_void);
            let Ok(root) = (unsafe { uia.ElementFromHandle(hwnd) }) else {
                continue;
            };
            let Ok(arr) = (unsafe { root.FindAll(TreeScope_Descendants, &cond) }) else {
                continue;
            };
            let Ok(len) = (unsafe { arr.Length() }) else {
                continue;
            };

            let mut candidates: Vec<(windows::Win32::UI::Accessibility::IUIAutomationElement, String)> =
                Vec::new();
            for i in 0..len {
                let Ok(el) = (unsafe { arr.GetElement(i) }) else {
                    continue;
                };
                let Ok(name_bstr) = (unsafe { el.CurrentName() }) else {
                    continue;
                };
                let name = name_bstr.to_string();
                let is_tab_item = unsafe { el.CurrentControlType() }
                    .map(|ct| ct == UIA_TabItemControlTypeId)
                    .unwrap_or(false);
                if let Some(clean_title) = extract_orca_chat_tab_title(&name, is_tab_item) {
                    candidates.push((el, clean_title));
                }
            }

            attempt_seen_tabs = attempt_seen_tabs.max(candidates.len());
            let titles: Vec<String> = candidates.iter().map(|(_, t)| t.clone()).collect();
            match match_orca_tab_index(&titles, target) {
                TabMatchOutcome::Unique(idx) => {
                    let (el, _) = &candidates[idx];
                    // Final safety guard: verify element name right before invoking so we never
                    // accidentally trigger a close button even if DOM recycled mid-scan.
                    let current_name = unsafe { el.CurrentName() }
                        .map(|b| b.to_string())
                        .unwrap_or_default();
                    let norm_check = normalize_tab_ws(&current_name);
                    if starts_with_close_prefix(&norm_check) {
                        return TabSwitchResult::Unavailable(
                            "UIA 元素校验拦截：目标为关闭按钮".into(),
                        );
                    }
                    let invoked = unsafe {
                        el.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                            .and_then(|p| p.Invoke())
                            .is_ok()
                            || el
                                .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                                    UIA_SelectionItemPatternId,
                                )
                                .and_then(|p| p.Select())
                                .is_ok()
                    };
                    if invoked {
                        return TabSwitchResult::Switched;
                    }
                    return TabSwitchResult::Unavailable("UIA 触发选项卡切换失败".into());
                }
                TabMatchOutcome::Ambiguous(n) => {
                    return TabSwitchResult::Ambiguous(n);
                }
                TabMatchOutcome::NotFound => {}
            }
        }
        last_seen_tabs = attempt_seen_tabs;
        if attempt + 1 < MAX_ATTEMPTS {
            std::thread::sleep(Duration::from_millis(RETRY_DELAY_MS));
        }
    }

    TabSwitchResult::NotFound {
        seen_tabs: last_seen_tabs,
    }
}

#[cfg(windows)]
fn collect_orca_window_hwnds(preferred_window_title: Option<&str>) -> Vec<isize> {
    use std::ffi::c_void;
    use std::path::Path;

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
        fn GetWindowThreadProcessId(hwnd: *mut c_void, lpdw_process_id: *mut u32) -> u32;
        fn GetForegroundWindow() -> *mut c_void;
    }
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

    fn is_orca_pid(pid: u32) -> bool {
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
            Path::new(&full)
                .file_name()
                .map(|n| n.to_string_lossy().eq_ignore_ascii_case("orca.exe"))
                .unwrap_or(false)
        }
    }

    struct CollectState {
        windows: Vec<(isize, String)>,
    }

    extern "system" fn enum_cb(hwnd: *mut c_void, lparam: isize) -> i32 {
        unsafe {
            if IsWindowVisible(hwnd) == 0 || GetWindowTextLengthW(hwnd) <= 0 {
                return 1;
            }
            let mut pid: u32 = 0;
            GetWindowThreadProcessId(hwnd, &mut pid);
            if !is_orca_pid(pid) {
                return 1;
            }
            let mut buf = [0u16; 256];
            let len = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
            let title = if len > 0 {
                String::from_utf16_lossy(&buf[..len as usize])
                    .trim()
                    .to_string()
            } else {
                String::new()
            };
            let state = &mut *(lparam as *mut CollectState);
            state.windows.push((hwnd as isize, title));
        }
        1
    }

    let mut state = CollectState {
        windows: Vec::new(),
    };
    let fg_hwnd = unsafe {
        EnumWindows(enum_cb, (&mut state as *mut CollectState) as isize);
        GetForegroundWindow() as isize
    };

    let pref = preferred_window_title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_lowercase());

    state.windows.sort_by_key(|(hwnd, title)| {
        let title_match = pref
            .as_deref()
            .is_some_and(|p| title.to_lowercase().contains(p));
        let is_fg = *hwnd == fg_hwnd;
        (if title_match { 0 } else { 1 }, if is_fg { 0 } else { 1 })
    });

    state.windows.into_iter().map(|(h, _)| h).collect()
}

#[cfg(not(windows))]
pub(crate) fn switch_orca_chat_tab(
    _target_title: &str,
    _preferred_window_title: Option<&str>,
) -> TabSwitchResult {
    TabSwitchResult::Unavailable("当前平台不支持 Windows UIA 选项卡切换".into())
}
