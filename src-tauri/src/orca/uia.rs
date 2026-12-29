//! Fast, safety-hardened Windows UI Automation (UIA) helper for switching Orca Chat tabs.
//!
//! Used in two bounded paths:
//! 1. Same-workspace fast path (`max_attempts = 1`, ~20-50ms, zero CLI subprocesses):
//!    immediately switches tabs when the target chat tab is already visible in Orca's tab bar.
//! 2. Cross-workspace post-activate pass (`max_attempts = 2`, 120ms delay, <=300ms):
//!    selects the target tab after `orca worktree activate` brings the target worktree forward.
//!
//! Safety invariants:
//! - Hard-reject any element whose name starts with a close-tab prefix so we NEVER close a tab.
//! - Only invoke a tab when the target title matches a SINGLE unambiguous tab (`Unique(idx)`).
//! - Reject generic placeholder titles on the zero-CLI fast path so we never match a wrong workspace.

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TabMatchOutcome {
    Unique(usize),
    Ambiguous(usize),
    NotFound,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TabSwitchResult {
    Switched,
    Ambiguous,
    NotFound,
    Unavailable,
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

pub(crate) fn is_generic_tab_title(raw: &str) -> bool {
    let lower = normalize_tab_ws(raw).to_lowercase();
    lower.chars().count() < 2
        || matches!(
            lower.as_str(),
            "新标签页"
                | "新建标签页"
                | "新对话"
                | "新线程"
                | "未命名"
                | "new tab"
                | "new chat"
                | "untitled"
                | "close tab"
                | "关闭选项卡"
        )
}

/// Extract the clean chat tab title from an Orca UIA `Button` or `TabItem` accessible name.
/// Returns `None` for close buttons, action buttons, and non-tab chrome controls.
pub(crate) fn extract_orca_chat_tab_title(raw_name: &str, is_tab_item: bool) -> Option<String> {
    let norm = normalize_tab_ws(raw_name);
    if norm.is_empty() || starts_with_close_prefix(&norm) || is_generic_tab_title(&norm) {
        return None;
    }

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

    if is_tab_item {
        let stripped = strip_known_tab_status_prefix(&norm);
        if !stripped.is_empty()
            && !starts_with_close_prefix(stripped)
            && !is_generic_tab_title(stripped)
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
/// Pass 1 requires exact normalized equality; Pass 2 allows unambiguous prefix match (>= 6 chars).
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
pub(crate) fn switch_orca_chat_tab_fast(
    target_title: &str,
    max_attempts: usize,
    retry_delay_ms: u64,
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
    if target.is_empty() || max_attempts == 0 {
        return TabSwitchResult::NotFound;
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
    const RPC_E_CHANGED_MODE: i32 = -2147417850_i32;
    let _com_guard = if com_hr.is_ok() {
        ComGuard(true)
    } else if com_hr.0 == RPC_E_CHANGED_MODE {
        ComGuard(false)
    } else {
        return TabSwitchResult::Unavailable;
    };

    let Ok(uia) =
        (unsafe { CoCreateInstance::<_, IUIAutomation>(&CUIAutomation, None, CLSCTX_INPROC_SERVER) })
    else {
        return TabSwitchResult::Unavailable;
    };

    let cond = unsafe {
        let Ok(btn_cond) = uia.CreatePropertyCondition(
            UIA_ControlTypePropertyId,
            &VARIANT::from(UIA_ButtonControlTypeId.0),
        ) else {
            return TabSwitchResult::Unavailable;
        };
        let Ok(tab_cond) = uia.CreatePropertyCondition(
            UIA_ControlTypePropertyId,
            &VARIANT::from(UIA_TabItemControlTypeId.0),
        ) else {
            return TabSwitchResult::Unavailable;
        };
        let Ok(combined) = uia.CreateOrCondition(&btn_cond, &tab_cond) else {
            return TabSwitchResult::Unavailable;
        };
        combined
    };

    let hwnds = collect_orca_window_hwnds();
    if hwnds.is_empty() {
        return TabSwitchResult::Unavailable;
    }

    for attempt in 0..max_attempts {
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

            let titles: Vec<String> = candidates.iter().map(|(_, t)| t.clone()).collect();
            match match_orca_tab_index(&titles, target) {
                TabMatchOutcome::Unique(idx) => {
                    let (el, _) = &candidates[idx];
                    let current_name = unsafe { el.CurrentName() }
                        .map(|b| b.to_string())
                        .unwrap_or_default();
                    if starts_with_close_prefix(&normalize_tab_ws(&current_name)) {
                        return TabSwitchResult::Unavailable;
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
                    return if invoked {
                        TabSwitchResult::Switched
                    } else {
                        TabSwitchResult::Unavailable
                    };
                }
                TabMatchOutcome::Ambiguous(_) => return TabSwitchResult::Ambiguous,
                TabMatchOutcome::NotFound => {}
            }
        }
        if attempt + 1 < max_attempts && retry_delay_ms > 0 {
            std::thread::sleep(Duration::from_millis(retry_delay_ms));
        }
    }

    TabSwitchResult::NotFound
}

#[cfg(windows)]
fn collect_orca_window_hwnds() -> Vec<isize> {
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

    extern "system" fn enum_cb(hwnd: *mut c_void, lparam: isize) -> i32 {
        unsafe {
            if IsWindowVisible(hwnd) == 0 || GetWindowTextLengthW(hwnd) <= 0 {
                return 1;
            }
            let mut pid: u32 = 0;
            GetWindowThreadProcessId(hwnd, &mut pid);
            if is_orca_pid(pid) {
                let list = &mut *(lparam as *mut Vec<isize>);
                list.push(hwnd as isize);
            }
        }
        1
    }

    let mut windows: Vec<isize> = Vec::new();
    let fg_hwnd = unsafe {
        EnumWindows(enum_cb, (&mut windows as *mut Vec<isize>) as isize);
        GetForegroundWindow() as isize
    };
    windows.sort_by_key(|&h| if h == fg_hwnd { 0 } else { 1 });
    windows
}

#[cfg(not(windows))]
pub(crate) fn switch_orca_chat_tab_fast(
    _target_title: &str,
    _max_attempts: usize,
    _retry_delay_ms: u64,
) -> TabSwitchResult {
    TabSwitchResult::Unavailable
}
