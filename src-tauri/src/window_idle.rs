//! Window lifetimes are independent of the project's focus/scan policy.
use std::{
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Mutex,
    },
    time::Duration,
};
use tauri::Manager;

#[derive(Default)]
struct Deadline {
    generation: AtomicU64,
    cancel: Mutex<Option<mpsc::Sender<()>>>,
}
impl Deadline {
    fn invalidate(&self) -> u64 {
        let mut cancel = self.cancel.lock().unwrap_or_else(|e| e.into_inner());
        cancel.take(); // disconnect the old timer immediately
        self.generation.fetch_add(1, Ordering::AcqRel) + 1
    }
    fn current(&self, generation: u64) -> bool {
        self.generation.load(Ordering::Acquire) == generation
    }
    fn schedule(&'static self, app: &tauri::AppHandle, label: &'static str, delay: Duration) {
        let (tx, rx) = mpsc::channel::<()>();
        let generation = {
            let mut guard = self.cancel.lock().unwrap_or_else(|e| e.into_inner());
            *guard = Some(tx);
            self.generation.fetch_add(1, Ordering::AcqRel) + 1
        };
        let handle = app.clone();
        let _ = std::thread::Builder::new()
            .name(format!("idle-{label}"))
            .spawn(move || {
                if rx.recv_timeout(delay) != Err(mpsc::RecvTimeoutError::Timeout) {
                    return;
                }
                let app = handle.clone();
                let _ = handle.run_on_main_thread(move || {
                    if !self.current(generation) {
                        return;
                    }
                    let Some(win) = app.get_webview_window(label) else {
                        return;
                    };
                    if win.is_visible().unwrap_or(true) {
                        return;
                    }
                    if label == "main" {
                        webview(&win, Some(generation));
                    } else {
                        // close() is intentionally intercepted to implement Esc / hide.
                        let _ = win.destroy();
                    }
                });
            });
    }
}

static MAIN: Deadline = Deadline {
    generation: AtomicU64::new(0),
    cancel: Mutex::new(None),
};
static SPOTLIGHT: Deadline = Deadline {
    generation: AtomicU64::new(0),
    cancel: Mutex::new(None),
};

pub(crate) fn main_hidden(app: &tauri::AppHandle) {
    #[cfg(windows)]
    MAIN.schedule(app, "main", Duration::from_secs(30));
    #[cfg(not(windows))]
    let _ = app;
}
pub(crate) fn resume(win: &tauri::WebviewWindow) {
    MAIN.invalidate();
    webview(win, None);
}
pub(crate) fn spotlight_hidden(app: &tauri::AppHandle) {
    SPOTLIGHT.schedule(app, "spotlight", Duration::from_secs(300));
}
pub(crate) fn spotlight_opening() {
    SPOTLIGHT.invalidate();
}

#[cfg(windows)]
fn webview(win: &tauri::WebviewWindow, suspend: Option<u64>) {
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::ICoreWebView2_3, TrySuspendCompletedHandler,
    };
    use windows::core::Interface;
    // The controller and callback both live on WebView2's UI apartment.
    let _ = win.with_webview(move |view| unsafe {
        let controller = view.controller();
        let Ok(core) = controller
            .CoreWebView2()
            .and_then(|v| v.cast::<ICoreWebView2_3>())
        else {
            return;
        };
        if let Some(ticket) = suspend {
            if !MAIN.current(ticket) {
                return;
            }
            // Hiding a top-level HWND does not necessarily hide its child controller.
            // WebView2 rejects TrySuspend while the controller is still visible.
            if controller.SetIsVisible(false).is_err() {
                return;
            }
            let restore = core.clone();
            let callback = TrySuspendCompletedHandler::create(Box::new(move |_, _| {
                // A show may have raced the asynchronous completion.
                if !MAIN.current(ticket) {
                    let _ = restore.Resume();
                }
                Ok(())
            }));
            let _ = core.TrySuspend(&callback);
        } else {
            let _ = core.Resume();
            let _ = controller.SetIsVisible(true);
        }
    });
}
#[cfg(not(windows))]
fn webview(_: &tauri::WebviewWindow, _: Option<u64>) {}

#[test]
fn reopen_invalidates_even_a_queued_idle_callback() {
    let idle = Deadline::default();
    let original = idle.invalidate();
    assert!(idle.current(original));
    idle.invalidate();
    let second = idle.invalidate();
    assert!(!idle.current(original));
    assert!(idle.current(second));
}
