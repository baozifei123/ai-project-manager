//! One hidden top-level window receives broadcast display messages. Hook
//! callbacks only enqueue work; never inspect SQLite inside a WinEvent callback.
use std::sync::atomic::{AtomicBool, Ordering};

#[cfg(windows)]
pub(crate) fn process_running(exe: &str) -> bool {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
        System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        },
    };
    // SAFETY: a process-only snapshot needs no process handles or elevation. The
    // initialized output buffer lives for the loop and we close the snapshot once.
    unsafe {
        let handle = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if handle == INVALID_HANDLE_VALUE {
            return false;
        }
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut ok = Process32FirstW(handle, &mut entry);
        let mut found = false;
        while ok != 0 {
            let name = &entry.szExeFile;
            let len = name.iter().position(|&c| c == 0).unwrap_or(name.len());
            if len == exe.len() && String::from_utf16_lossy(&name[..len]).eq_ignore_ascii_case(exe)
            {
                found = true;
                break;
            }
            ok = Process32NextW(handle, &mut entry);
        }
        CloseHandle(handle);
        found
    }
}

static ORCA_FOREGROUND: AtomicBool = AtomicBool::new(false);

pub(crate) fn is_orca_foreground() -> bool {
    ORCA_FOREGROUND.load(Ordering::Acquire)
}

#[cfg(windows)]
pub(crate) use pump::{start, wake};

#[cfg(not(windows))]
pub(crate) fn wake() {}
#[cfg(not(windows))]
pub(crate) fn start(app: tauri::AppHandle, db: crate::db::Database) {
    let _ = crate::agent_stealth::foreground_observer(app.clone(), db.clone());
    let _ = crate::t3code::foreground_observer(app.clone(), db);
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_secs(30));
        crate::reconcile_floating_ball_geometry(&app);
    });
}

#[cfg(windows)]
mod pump {
    use std::{
        ptr::{null, null_mut},
        sync::atomic::{AtomicU32, Ordering},
    };
    use windows_sys::Win32::{
        Foundation::HWND,
        System::{LibraryLoader::GetModuleHandleW, Threading::GetCurrentThreadId},
        UI::{Accessibility::*, WindowsAndMessaging::*},
    };
    static THREAD: AtomicU32 = AtomicU32::new(0);
    const CHECK: u32 = WM_APP + 1;
    const DISPLAY: u32 = WM_APP + 2;
    pub(crate) fn wake() {
        let id = THREAD.load(Ordering::Acquire);
        if id != 0 {
            unsafe {
                PostThreadMessageW(id, CHECK, 0, 0);
            }
        }
    }

    unsafe extern "system" fn event(
        _: HWINEVENTHOOK,
        kind: u32,
        window: HWND,
        object: i32,
        _: i32,
        _: u32,
        _: u32,
    ) {
        if kind == EVENT_SYSTEM_FOREGROUND || (object == 0 && window == GetForegroundWindow()) {
            wake();
        }
    }
    unsafe extern "system" fn wnd(hwnd: HWND, msg: u32, w: usize, l: isize) -> isize {
        if msg == WM_DISPLAYCHANGE || msg == WM_DPICHANGED {
            PostThreadMessageW(GetCurrentThreadId(), DISPLAY, 0, 0);
        }
        DefWindowProcW(hwnd, msg, w, l)
    }

    fn is_orca_pid(pid: u32) -> bool {
        use std::path::Path;
        use windows_sys::Win32::{
            Foundation::CloseHandle,
            System::Threading::{
                OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
            },
        };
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

    fn orca_foreground_observer(app: tauri::AppHandle) -> impl FnMut() {
        use tauri::Emitter;
        let mut pid_cache: Option<(u32, bool)> = None;
        let mut was_orca = false;
        move || unsafe {
            let hwnd = GetForegroundWindow();
            let is_orca = if hwnd.is_null() {
                false
            } else {
                let mut pid = 0u32;
                GetWindowThreadProcessId(hwnd, &mut pid);
                match pid_cache {
                    Some((cached_pid, cached)) if cached_pid == pid => cached,
                    _ => {
                        let matched = is_orca_pid(pid);
                        pid_cache = Some((pid, matched));
                        matched
                    }
                }
            };
            if is_orca != was_orca {
                was_orca = is_orca;
                super::ORCA_FOREGROUND.store(is_orca, Ordering::Release);
                let _ = app.emit("orca-foreground-changed", is_orca);
                if !is_orca {
                    let _ = app.emit("orca-window-activity", ());
                }
            }
        }
    }

    pub(crate) fn start(app: tauri::AppHandle, db: crate::db::Database) {
        let _ = std::thread::Builder::new()
            .name("desktop-events".into())
            .spawn(move || unsafe {
                let mut native = crate::agent_stealth::foreground_observer(app.clone(), db.clone());
                let mut t3 = crate::t3code::foreground_observer(app.clone(), db);
                let mut orca_fg = orca_foreground_observer(app.clone());
                let class = WNDCLASSW {
                    hInstance: GetModuleHandleW(null()),
                    lpszClassName: windows_sys::w!("AipmDisplayEvents"),
                    lpfnWndProc: Some(wnd),
                    ..Default::default()
                };
                RegisterClassW(&class);
                let window = CreateWindowExW(
                    WS_EX_TOOLWINDOW,
                    class.lpszClassName,
                    null(),
                    WS_POPUP,
                    0,
                    0,
                    0,
                    0,
                    null_mut(),
                    null_mut(),
                    class.hInstance,
                    null(),
                );
                THREAD.store(GetCurrentThreadId(), Ordering::Release);
                let hooks = [EVENT_SYSTEM_FOREGROUND, EVENT_OBJECT_NAMECHANGE].map(|e| {
                    SetWinEventHook(e, e, null_mut(), Some(event), 0, 0, WINEVENT_OUTOFCONTEXT)
                });
                wake();
                let mut msg = MSG::default();
                let mut timer = 0;
                while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
                    match msg.message {
                        CHECK | WM_TIMER => {
                            if timer != 0 {
                                KillTimer(null_mut(), timer);
                                timer = 0;
                            }
                            native();
                            orca_fg();
                            if t3() && msg.message == CHECK {
                                timer = SetTimer(null_mut(), 0, 1510, None);
                            }
                        }
                        DISPLAY => {
                            let handle = app.clone();
                            let _ = app.run_on_main_thread(move || {
                                crate::reconcile_floating_ball_geometry(&handle)
                            });
                        }
                        _ => {
                            TranslateMessage(&msg);
                            DispatchMessageW(&msg);
                        }
                    }
                }
                THREAD.store(0, Ordering::Release);
                for hook in hooks {
                    UnhookWinEvent(hook);
                }
                DestroyWindow(window);
            });
    }
}
