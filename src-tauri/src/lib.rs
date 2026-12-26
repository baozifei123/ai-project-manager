pub mod actions;
pub mod agent_stealth;
pub mod ai_discovery;
pub mod ai_registry;
pub mod ai_updates;
pub mod antigravity;
pub mod asset_governance;
pub mod batch_ops;
pub mod claude_config;
pub mod cli_toolbox;
pub mod codex;
pub mod archive;
pub mod backup_snapshots;
mod commands;
pub mod db;
pub mod digest;
pub mod discovery;
pub mod git_ops;
pub mod mcp_health;
pub mod models;
pub mod rankings;
pub mod project_dirs;
pub mod scanner;
mod search_control;
pub mod session_search;
pub mod showcase;
pub mod skill_security;
pub mod t3code;
pub mod telemetry;
pub mod token_usage_range;
pub mod token_usage_series;

use db::Database;
use models::{FloatingBallPosition, SpotlightShortcutStatus, WindowGeometry};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Mutex;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

pub struct AppPaths {
    pub db_path: PathBuf,
}

pub struct StealthTrayMenuItem {
    pub item: MenuItem<tauri::Wry>,
}

pub struct FloatingBallTrayMenuItem {
    pub item: MenuItem<tauri::Wry>,
}

#[derive(Debug, Clone, Copy)]
struct FloatingBallDragState {
    win_origin_x: i32,
    win_origin_y: i32,
    cursor_origin: Option<(i32, i32)>,
}

static ALLOW_EXIT: AtomicBool = AtomicBool::new(false);
static FB_DRAG_ORIGIN: Mutex<Option<FloatingBallDragState>> = Mutex::new(None);
static FB_LAST_EXPANDED: AtomicBool = AtomicBool::new(false);
static FB_LAST_EXTRA_ROWS: AtomicU32 = AtomicU32::new(0);
static FB_LAST_EXTRA_HEIGHT_PX: AtomicU32 = AtomicU32::new(0);
static ACTIVE_SPOTLIGHT_SHORTCUT: Mutex<Option<Shortcut>> = Mutex::new(None);
static SPOTLIGHT_SHORTCUT_CONFLICT: Mutex<Option<String>> = Mutex::new(None);
static SPOTLIGHT_REGISTERED_LABEL: Mutex<Option<String>> = Mutex::new(None);

const SPOTLIGHT_WIN_W: f64 = 640.0;
const SPOTLIGHT_WIN_H: f64 = 470.0;

pub fn normalize_spotlight_shortcut_label(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "alt+shift+space" => "Alt+Shift+Space",
        "ctrl+shift+space" => "Ctrl+Shift+Space",
        "ctrl+alt+space" => "Ctrl+Alt+Space",
        _ => "Alt+Space",
    }
}

pub fn parse_spotlight_shortcut(raw: &str) -> Shortcut {
    match normalize_spotlight_shortcut_label(raw) {
        "Alt+Shift+Space" => Shortcut::new(Some(Modifiers::ALT | Modifiers::SHIFT), Code::Space),
        "Ctrl+Shift+Space" => {
            Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::Space)
        }
        "Ctrl+Alt+Space" => Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::Space),
        _ => Shortcut::new(Some(Modifiers::ALT), Code::Space),
    }
}

pub fn current_spotlight_shortcut_status(app: &tauri::AppHandle) -> SpotlightShortcutStatus {
    let settings = app
        .try_state::<Database>()
        .and_then(|db| db.get_settings().ok())
        .unwrap_or_default();
    let label = normalize_spotlight_shortcut_label(&settings.spotlight_shortcut).to_string();
    let conflict = SPOTLIGHT_SHORTCUT_CONFLICT
        .lock()
        .ok()
        .and_then(|g| g.clone());
    let registered = ACTIVE_SPOTLIGHT_SHORTCUT
        .lock()
        .ok()
        .map(|g| g.is_some())
        .unwrap_or(false);
    SpotlightShortcutStatus {
        enabled: settings.spotlight_shortcut_enabled,
        shortcut: label,
        registered: settings.spotlight_shortcut_enabled && registered && conflict.is_none(),
        conflict_message: conflict,
    }
}

pub fn sync_spotlight_shortcut(
    app: &tauri::AppHandle,
    enabled: bool,
    raw_shortcut: &str,
) -> SpotlightShortcutStatus {
    if let Ok(mut guard) = ACTIVE_SPOTLIGHT_SHORTCUT.lock() {
        if let Some(prev) = guard.take() {
            let _ = app.global_shortcut().unregister(prev);
        }
    }
    if let Ok(mut conflict) = SPOTLIGHT_SHORTCUT_CONFLICT.lock() {
        *conflict = None;
    }

    let label = normalize_spotlight_shortcut_label(raw_shortcut).to_string();
    if let Ok(mut reg_label) = SPOTLIGHT_REGISTERED_LABEL.lock() {
        *reg_label = Some(label.clone());
    }

    if enabled {
        let sc = parse_spotlight_shortcut(&label);
        match app.global_shortcut().register(sc) {
            Ok(()) => {
                if let Ok(mut guard) = ACTIVE_SPOTLIGHT_SHORTCUT.lock() {
                    *guard = Some(sc);
                }
            }
            Err(err) => {
                if let Ok(mut conflict) = SPOTLIGHT_SHORTCUT_CONFLICT.lock() {
                    *conflict = Some(format!(
                        "全局轻浮窗热键 {} 已被其他软件占用（{}），可在设置中一键换绑。",
                        label, err
                    ));
                }
            }
        }
    }

    let status = current_spotlight_shortcut_status(app);
    let _ = app.emit("spotlight-shortcut-status-changed", &status);
    status
}

pub fn ensure_spotlight_window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    if let Some(existing) = app.get_webview_window("spotlight") {
        return Some(existing);
    }
    WebviewWindowBuilder::new(
        app,
        "spotlight",
        WebviewUrl::App("index.html?window=spotlight".into()),
    )
    .title("AI 项目管理器 · 极速启动器")
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .resizable(false)
    .skip_taskbar(true)
    .always_on_top(true)
    .visible(false)
    .inner_size(SPOTLIGHT_WIN_W, SPOTLIGHT_WIN_H)
    .build()
    .ok()
}

fn position_spotlight_on_cursor_monitor(
    app: &tauri::AppHandle,
    win: &tauri::WebviewWindow,
) {
    let monitors = win.available_monitors().unwrap_or_default();
    let cursor = app.cursor_position().ok();
    let chosen = cursor
        .and_then(|cp| {
            monitors.iter().find(|m| {
                let p = m.position();
                let s = m.size();
                let x = cp.x as i32;
                let y = cp.y as i32;
                x >= p.x
                    && x < p.x.saturating_add(s.width as i32)
                    && y >= p.y
                    && y < p.y.saturating_add(s.height as i32)
            })
        })
        .cloned()
        .or_else(|| app.primary_monitor().ok().flatten())
        .or_else(|| monitors.into_iter().next());

    if let Some(mon) = chosen {
        let mpos = mon.position();
        let msize = mon.size();
        let scale = mon.scale_factor().max(0.5);
        let w = (SPOTLIGHT_WIN_W * scale).round() as u32;
        let h = (SPOTLIGHT_WIN_H * scale).round() as u32;
        let _ = win.set_size(PhysicalSize::new(w, h));
        let x = mpos.x + ((msize.width as i32 - w as i32) / 2).max(0);
        let y = mpos.y + (((msize.height as f64) * 0.16).round() as i32);
        let max_y = mpos
            .y
            .saturating_add(msize.height as i32)
            .saturating_sub(h as i32)
            .max(mpos.y);
        let _ = win.set_position(PhysicalPosition::new(x, y.clamp(mpos.y, max_y)));
    }
}

pub fn open_spotlight_window(app: &tauri::AppHandle, initial_query: Option<String>) {
    let Some(win) = ensure_spotlight_window(app) else {
        show_and_focus_main(app);
        return;
    };
    position_spotlight_on_cursor_monitor(app, &win);
    let _ = win.show();
    let _ = win.set_focus();
    let _ = app.emit(
        "spotlight-opened",
        serde_json::json!({
            "initialQuery": initial_query.unwrap_or_default(),
        }),
    );
}

pub fn toggle_spotlight_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("spotlight") {
        let visible = win.is_visible().unwrap_or(false);
        let focused = win.is_focused().unwrap_or(false);
        if visible && focused {
            let _ = win.hide();
            return;
        }
    }
    open_spotlight_window(app, None);
}

pub fn hide_spotlight_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("spotlight") {
        let _ = win.hide();
    }
}

const T3_DISPATCH_WIN_W: f64 = 920.0;
const T3_DISPATCH_WIN_H: f64 = 620.0;
const T3_DISPATCH_MIN_W: f64 = 680.0;
const T3_DISPATCH_MIN_H: f64 = 460.0;
const T3_DISPATCH_GEOM_KEY: &str = "t3_dispatch_window_geometry";

static T3_DISPATCH_ALWAYS_ON_TOP: AtomicBool = AtomicBool::new(false);
static T3_DISPATCH_PENDING_FOCUS: Mutex<Option<String>> = Mutex::new(None);
static T3_DISPATCH_LAST_GEOM_SAVE_MS: std::sync::atomic::AtomicI64 =
    std::sync::atomic::AtomicI64::new(0);

fn save_t3_dispatch_geometry_throttled(app: &tauri::AppHandle, win: &tauri::WebviewWindow) {
    if !win.is_visible().unwrap_or(false) || win.is_minimized().unwrap_or(false) {
        return;
    }
    let now_ms = chrono::Utc::now().timestamp_millis();
    let prev = T3_DISPATCH_LAST_GEOM_SAVE_MS.load(Ordering::Relaxed);
    if now_ms - prev < 350 {
        return;
    }
    T3_DISPATCH_LAST_GEOM_SAVE_MS.store(now_ms, Ordering::Relaxed);
    let Ok(size) = win.outer_size() else { return };
    let Ok(pos) = win.outer_position() else { return };
    if size.width < 520 || size.height < 360 {
        return;
    }
    if let Some(db) = app.try_state::<Database>() {
        let geom = WindowGeometry {
            width: size.width,
            height: size.height,
            x: pos.x,
            y: pos.y,
            maximized: win.is_maximized().unwrap_or(false),
        };
        if let Ok(json) = serde_json::to_string(&geom) {
            let _ = db.set_setting(T3_DISPATCH_GEOM_KEY, &json);
        }
    }
}

fn restore_or_position_t3_dispatch_window(app: &tauri::AppHandle, win: &tauri::WebviewWindow) {
    let saved_geom = app
        .try_state::<Database>()
        .and_then(|db| db.get_setting(T3_DISPATCH_GEOM_KEY).ok().flatten())
        .and_then(|raw| serde_json::from_str::<WindowGeometry>(&raw).ok());

    let monitors = win.available_monitors().unwrap_or_default();
    if let Some(geom) = saved_geom {
        let valid_size = geom.width >= 560 && geom.height >= 400 && geom.width <= 4096 && geom.height <= 2600;
        let on_any_monitor = monitors.iter().any(|m| {
            let p = m.position();
            let s = m.size();
            let right = p.x.saturating_add(s.width as i32);
            let bottom = p.y.saturating_add(s.height as i32);
            geom.x < right - 80
                && geom.x.saturating_add(geom.width as i32) > p.x + 80
                && geom.y < bottom - 80
                && geom.y.saturating_add(geom.height as i32) > p.y + 40
        });
        if valid_size && (on_any_monitor || monitors.is_empty()) {
            let _ = win.set_size(PhysicalSize::new(geom.width, geom.height));
            let _ = win.set_position(PhysicalPosition::new(geom.x, geom.y));
            if geom.maximized {
                let _ = win.maximize();
            }
            return;
        }
    }

    let cursor = app.cursor_position().ok();
    let chosen = cursor
        .and_then(|cp| {
            monitors.iter().find(|m| {
                let p = m.position();
                let s = m.size();
                let x = cp.x as i32;
                let y = cp.y as i32;
                x >= p.x
                    && x < p.x.saturating_add(s.width as i32)
                    && y >= p.y
                    && y < p.y.saturating_add(s.height as i32)
            })
        })
        .cloned()
        .or_else(|| app.primary_monitor().ok().flatten())
        .or_else(|| monitors.into_iter().next());

    if let Some(mon) = chosen {
        let mpos = mon.position();
        let msize = mon.size();
        let scale = mon.scale_factor().max(0.5);
        let w = (T3_DISPATCH_WIN_W * scale).round() as u32;
        let h = (T3_DISPATCH_WIN_H * scale).round() as u32;
        let _ = win.set_size(PhysicalSize::new(w, h));
        let x = mpos.x + ((msize.width as i32 - w as i32) / 2).max(0);
        let y = mpos.y + ((msize.height as i32 - h as i32) / 2).max(0);
        let _ = win.set_position(PhysicalPosition::new(x, y));
    }
}

pub fn ensure_t3_dispatch_window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    if let Some(existing) = app.get_webview_window("t3-dispatch") {
        return Some(existing);
    }
    let pinned = T3_DISPATCH_ALWAYS_ON_TOP.load(Ordering::Relaxed);
    let win = WebviewWindowBuilder::new(
        app,
        "t3-dispatch",
        WebviewUrl::App("index.html?window=t3-dispatch".into()),
    )
    .title("T3 会话调度面板")
    .decorations(false)
    .resizable(true)
    .maximizable(true)
    .minimizable(true)
    .always_on_top(pinned)
    .visible(false)
    .inner_size(T3_DISPATCH_WIN_W, T3_DISPATCH_WIN_H)
    .min_inner_size(T3_DISPATCH_MIN_W, T3_DISPATCH_MIN_H)
    .build()
    .ok()?;

    restore_or_position_t3_dispatch_window(app, &win);

    let app_handle = app.clone();
    let win_handle = win.clone();
    win.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            save_t3_dispatch_geometry_throttled(&app_handle, &win_handle);
            let _ = win_handle.hide();
        }
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
            save_t3_dispatch_geometry_throttled(&app_handle, &win_handle);
        }
        _ => {}
    });

    Some(win)
}

pub fn open_t3_dispatch_window(app: &tauri::AppHandle, focus_thread_id: Option<String>) {
    let cleaned_focus = focus_thread_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let Ok(mut guard) = T3_DISPATCH_PENDING_FOCUS.lock() {
        *guard = cleaned_focus.clone();
    }
    let Some(win) = ensure_t3_dispatch_window(app) else {
        show_and_focus_main(app);
        return;
    };
    if win.is_minimized().unwrap_or(false) {
        let _ = win.unminimize();
    }
    let _ = win.show();
    let _ = win.set_focus();
    let _ = app.emit(
        "t3-dispatch-opened",
        serde_json::json!({
            "focusThreadId": cleaned_focus,
        }),
    );
}

pub fn hide_t3_dispatch_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("t3-dispatch") {
        save_t3_dispatch_geometry_throttled(app, &win);
        let _ = win.hide();
    }
}

pub fn set_t3_dispatch_always_on_top(app: &tauri::AppHandle, always_on_top: bool) -> bool {
    T3_DISPATCH_ALWAYS_ON_TOP.store(always_on_top, Ordering::Relaxed);
    if let Some(win) = app.get_webview_window("t3-dispatch") {
        let _ = win.set_always_on_top(always_on_top);
    }
    let _ = app.emit("t3-dispatch-pin-changed", always_on_top);
    always_on_top
}

pub fn get_t3_dispatch_always_on_top() -> bool {
    T3_DISPATCH_ALWAYS_ON_TOP.load(Ordering::Relaxed)
}

pub fn consume_t3_dispatch_pending_focus() -> Option<String> {
    T3_DISPATCH_PENDING_FOCUS
        .lock()
        .ok()
        .and_then(|mut g| g.take())
}

pub fn focus_main_for_spotlight_action(app: &tauri::AppHandle, payload: serde_json::Value) {
    hide_spotlight_window(app);
    show_and_focus_main(app);
    let _ = app.emit("spotlight-main-action", payload);
}

pub fn stealth_boss_shortcut() -> Shortcut {
    Shortcut::new(Some(Modifiers::ALT | Modifiers::SHIFT), Code::KeyH)
}

pub fn sync_stealth_shortcut(app: &tauri::AppHandle, enabled: bool) {
    let sc = stealth_boss_shortcut();
    if enabled {
        let _ = app.global_shortcut().register(sc);
    } else {
        let _ = app.global_shortcut().unregister(sc);
    }
}

pub fn refresh_tray_stealth_label(app: &tauri::AppHandle, global_hidden_count: usize) {
    if let Some(state) = app.try_state::<StealthTrayMenuItem>() {
        let label = if global_hidden_count > 0 {
            format!("一键恢复会话 ({global_hidden_count} 条 · Alt+Shift+H)")
        } else {
            "开启一键隐身 (Alt+Shift+H)".to_string()
        };
        let _ = state.item.set_text(label);
    }
}

fn trigger_stealth_toggle_async(app: tauri::AppHandle) {
    std::thread::spawn(move || match agent_stealth::toggle_global_stealth() {
        Ok(report) => {
            refresh_tray_stealth_label(&app, report.global_hidden_count);
            let _ = app.emit("agent-stealth-changed", &report);
        }
        Err(err) => {
            let _ = app.emit("agent-stealth-error", err);
        }
    });
}

pub fn main_window_is_open(app: &tauri::AppHandle) -> bool {
    app.get_webview_window("main")
        .map(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false))
        .unwrap_or(false)
}

fn emit_main_window_visibility(app: &tauri::AppHandle) {
    let visible = main_window_is_open(app);
    let _ = app.emit("main-window-visibility", visible);
}

fn show_and_focus_main(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
    emit_main_window_visibility(app);
}

pub fn toggle_main_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let visible = win.is_visible().unwrap_or(false);
        let minimized = win.is_minimized().unwrap_or(false);
        let focused = win.is_focused().unwrap_or(false);
        if visible && !minimized && focused {
            let _ = win.hide();
            emit_main_window_visibility(app);
        } else {
            show_and_focus_main(app);
        }
    }
}

pub fn refresh_tray_floating_ball_label(app: &tauri::AppHandle, enabled: bool) {
    if let Some(state) = app.try_state::<FloatingBallTrayMenuItem>() {
        let label = if enabled {
            "隐藏桌面贴边悬浮条"
        } else {
            "显示桌面贴边悬浮条"
        };
        let _ = state.item.set_text(label);
    }
}

fn set_floating_ball_enabled_persisted(app: &tauri::AppHandle, enabled: bool) {
    if let Some(db) = app.try_state::<Database>() {
        if let Ok(mut settings) = db.get_settings() {
            settings.floating_ball_enabled = enabled;
            let _ = db.save_settings(&settings);
        }
    }
    sync_floating_ball(app, enabled);
    let _ = app.emit("settings-changed", ());
}

const FB_COLLAPSED_V_W: f64 = 9.0;
const FB_COLLAPSED_V_H: f64 = 48.0;
const FB_COLLAPSED_H_W: f64 = 48.0;
const FB_COLLAPSED_H_H: f64 = 9.0;
const FB_COLLAPSED_FREE_W: f64 = 48.0;
const FB_COLLAPSED_FREE_H: f64 = 48.0;
const FB_EXPANDED_W: f64 = 184.0;
const FB_EXPANDED_H: f64 = 46.0;
const FB_EXPANDED_LIST_W: f64 = 308.0;
const FB_EXPANDED_ROW_H_COMPACT: f64 = 30.0;
const FB_EXPANDED_ROW_H_TWO_LINE: f64 = 46.0;

fn normalize_edge(raw: &str) -> &'static str {
    match raw {
        "left" => "left",
        "top" => "top",
        "free" => "free",
        _ => "right",
    }
}

pub fn current_floating_ball_display_mode(app: &tauri::AppHandle) -> String {
    app.try_state::<Database>()
        .map(|db| db.get_floating_ball_display_mode())
        .unwrap_or_else(|| "active".to_string())
}

pub fn current_floating_ball_theme(app: &tauri::AppHandle) -> String {
    app.try_state::<Database>()
        .map(|db| db.get_floating_ball_theme())
        .unwrap_or_else(|| "obsidian".to_string())
}

pub fn set_floating_ball_theme_persisted(
    app: &tauri::AppHandle,
    theme: &str,
) -> Result<String, String> {
    let normalized = if let Some(db) = app.try_state::<Database>() {
        db.set_floating_ball_theme(theme)?
    } else {
        match theme.trim() {
            "follow" => "follow".to_string(),
            "light" => "light".to_string(),
            _ => "obsidian".to_string(),
        }
    };
    let _ = app.emit("floating-ball-theme-changed", &normalized);
    let _ = app.emit("settings-changed", ());
    Ok(normalized)
}

pub fn current_floating_ball_two_line(app: &tauri::AppHandle) -> bool {
    app.try_state::<Database>()
        .map(|db| db.get_floating_ball_two_line())
        .unwrap_or(false)
}

pub fn set_floating_ball_two_line_persisted(
    app: &tauri::AppHandle,
    enabled: bool,
) -> Result<bool, String> {
    if let Some(db) = app.try_state::<Database>() {
        db.set_floating_ball_two_line(enabled)?;
    }
    let _ = app.emit("floating-ball-two-line-changed", enabled);
    Ok(enabled)
}

pub fn set_floating_ball_display_mode_persisted(
    app: &tauri::AppHandle,
    mode: &str,
) -> Result<String, String> {
    let normalized = if let Some(db) = app.try_state::<Database>() {
        db.set_floating_ball_display_mode(mode)?
    } else {
        match mode.trim() {
            "hover" => "hover".to_string(),
            "always" => "always".to_string(),
            _ => "active".to_string(),
        }
    };
    let _ = app.emit("floating-ball-mode-changed", &normalized);
    Ok(normalized)
}

pub fn current_floating_ball_max_items(app: &tauri::AppHandle) -> u32 {
    app.try_state::<Database>()
        .map(|db| db.get_floating_ball_max_items())
        .unwrap_or(4)
}

pub fn set_floating_ball_max_items_persisted(
    app: &tauri::AppHandle,
    max_items: u32,
) -> Result<u32, String> {
    let normalized = if let Some(db) = app.try_state::<Database>() {
        db.set_floating_ball_max_items(max_items)?
    } else if max_items == 0 {
        0
    } else {
        max_items.clamp(1, 20)
    };
    let _ = app.emit("floating-ball-max-items-changed", normalized);
    Ok(normalized)
}

pub fn current_floating_ball_edge(app: &tauri::AppHandle) -> String {
    app.try_state::<Database>()
        .and_then(|db| db.get_floating_ball_position())
        .map(|p| normalize_edge(&p.edge).to_string())
        .unwrap_or_else(|| "right".to_string())
}

pub fn trigger_floating_ball_quick_capture(app: &tauri::AppHandle) {
    if ensure_spotlight_window(app).is_some() {
        open_spotlight_window(app, Some("+ ".to_string()));
    } else {
        show_and_focus_main(app);
        let _ = app.emit("open-quick-capture", ());
    }
}

pub fn current_floating_ball_show_t3(app: &tauri::AppHandle) -> bool {
    app.try_state::<Database>()
        .map(|db| db.get_floating_ball_show_t3())
        .unwrap_or(true)
}

pub fn set_floating_ball_show_t3_persisted(
    app: &tauri::AppHandle,
    enabled: bool,
) -> Result<bool, String> {
    if let Some(db) = app.try_state::<Database>() {
        db.set_floating_ball_show_t3(enabled)?;
    }
    let _ = app.emit("floating-ball-show-t3-changed", enabled);
    Ok(enabled)
}

pub fn trigger_floating_ball_open_t3_thread(app: &tauri::AppHandle, thread_id: &str) {
    show_and_focus_main(app);
    let _ = app.emit("floating-ball-open-t3-thread", thread_id.to_string());
}

pub fn trigger_floating_ball_open_session_progress(
    app: &tauri::AppHandle,
    payload: serde_json::Value,
) {
    show_and_focus_main(app);
    let _ = app.emit("floating-ball-open-session-progress", payload);
}

#[derive(Debug, Clone, PartialEq)]
struct MonitorRect {
    name: Option<String>,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    scale: f64,
    is_primary: bool,
}

impl MonitorRect {
    fn right(&self) -> i32 {
        self.x.saturating_add(self.width as i32)
    }

    fn bottom(&self) -> i32 {
        self.y.saturating_add(self.height as i32)
    }

    fn bounds_tuple(&self) -> (i32, i32, u32, u32) {
        (self.x, self.y, self.width, self.height)
    }

    fn contains_point(&self, px: i32, py: i32) -> bool {
        px >= self.x && px < self.right() && py >= self.y && py < self.bottom()
    }

    fn from_tauri(mon: &tauri::Monitor, is_primary: bool) -> Self {
        let p = mon.position();
        let s = mon.size();
        Self {
            name: mon.name().cloned(),
            x: p.x,
            y: p.y,
            width: s.width,
            height: s.height,
            scale: mon.scale_factor().max(0.5),
            is_primary,
        }
    }
}

fn collect_monitor_rects(
    app: &tauri::AppHandle,
    win: Option<&tauri::WebviewWindow>,
) -> Vec<MonitorRect> {
    let primary = app.primary_monitor().ok().flatten();
    let raw = win
        .and_then(|w| w.available_monitors().ok())
        .or_else(|| app.available_monitors().ok())
        .unwrap_or_default();

    let mut rects: Vec<MonitorRect> = raw
        .iter()
        .map(|m| {
            let is_primary = primary.as_ref().is_some_and(|pm| {
                pm.name() == m.name() && pm.position() == m.position() && pm.size() == m.size()
            });
            MonitorRect::from_tauri(m, is_primary)
        })
        .collect();

    if rects.is_empty() {
        if let Some(pm) = primary {
            rects.push(MonitorRect::from_tauri(&pm, true));
        }
    }
    rects
}

fn primary_or_first_monitor(monitors: &[MonitorRect]) -> Option<MonitorRect> {
    monitors
        .iter()
        .find(|m| m.is_primary)
        .or_else(|| monitors.first())
        .cloned()
}

/// Resolves which monitor the floating ball is anchored to based on saved persistence.
/// Returns `(monitor, is_fallback)` where `is_fallback == true` means the user's saved monitor
/// is currently absent/unplugged so we temporarily fall back to primary WITHOUT overwriting DB.
fn resolve_anchored_monitor(
    saved: Option<&FloatingBallPosition>,
    monitors: &[MonitorRect],
) -> Option<(MonitorRect, bool)> {
    if monitors.is_empty() {
        return None;
    }
    let Some(pos) = saved else {
        return primary_or_first_monitor(monitors).map(|m| (m, false));
    };

    if let Some(saved_name) = pos.monitor_name.as_deref().filter(|s| !s.is_empty()) {
        if let Some(m) = monitors
            .iter()
            .find(|m| m.name.as_deref() == Some(saved_name))
        {
            return Some((m.clone(), false));
        }
    }

    if let Some(saved_bounds) = pos.monitor_bounds {
        if let Some(m) = monitors.iter().find(|m| m.bounds_tuple() == saved_bounds) {
            return Some((m.clone(), false));
        }
    }

    // Legacy DB record (`monitor_name` and `monitor_bounds` absent): infer monitor from saved point.
    if pos.monitor_name.is_none() && pos.monitor_bounds.is_none() {
        if let Some(m) = monitors
            .iter()
            .find(|m| m.contains_point(pos.x.saturating_add(1), pos.y.saturating_add(1)))
        {
            return Some((m.clone(), false));
        }
    }

    // Anchored monitor is temporarily unplugged/absent -> fall back to primary cleanly.
    primary_or_first_monitor(monitors).map(|m| (m, true))
}

/// Picks the monitor the user actually dropped the floating ball onto at drag end:
/// prefers the monitor containing the live physical cursor, then window center, then nearest.
fn resolve_drop_monitor(
    cursor: Option<(i32, i32)>,
    win_center: (i32, i32),
    monitors: &[MonitorRect],
) -> Option<MonitorRect> {
    if monitors.is_empty() {
        return None;
    }
    if let Some((cx, cy)) = cursor {
        if let Some(m) = monitors.iter().find(|m| m.contains_point(cx, cy)) {
            return Some(m.clone());
        }
    }
    if let Some(m) = monitors
        .iter()
        .find(|m| m.contains_point(win_center.0, win_center.1))
    {
        return Some(m.clone());
    }
    let (tx, ty) = cursor.unwrap_or(win_center);
    monitors
        .iter()
        .min_by_key(|m| {
            let clamped_x = tx.clamp(m.x, m.right());
            let clamped_y = ty.clamp(m.y, m.bottom());
            let dx = (tx - clamped_x) as i64;
            let dy = (ty - clamped_y) as i64;
            dx * dx + dy * dy
        })
        .cloned()
}

/// Detects whether `(left, right, top)` edges of `mon` border another attached monitor
/// (allowing up to 24px gap for Windows virtual display arrangement offsets).
fn monitor_inner_seams(mon: &MonitorRect, all: &[MonitorRect]) -> (bool, bool, bool) {
    const SEAM_TOLERANCE_PX: i32 = 24;
    let mut left_seam = false;
    let mut right_seam = false;
    let mut top_seam = false;

    for other in all {
        if other.bounds_tuple() == mon.bounds_tuple() && other.name == mon.name {
            continue;
        }
        let y_overlap = other.y < mon.bottom() && other.bottom() > mon.y;
        if y_overlap {
            if (other.right() - mon.x).abs() <= SEAM_TOLERANCE_PX {
                left_seam = true;
            }
            if (other.x - mon.right()).abs() <= SEAM_TOLERANCE_PX {
                right_seam = true;
            }
        }
        let x_overlap = other.x < mon.right() && other.right() > mon.x;
        if x_overlap && (other.bottom() - mon.y).abs() <= SEAM_TOLERANCE_PX {
            top_seam = true;
        }
    }
    (left_seam, right_seam, top_seam)
}

/// Computes magnetic snap edge on `mon`: outer edges use 32 logical px while inner seams
/// between adjacent monitors use a tighter 12 logical px zone so cross-monitor drags don't snag.
fn detect_snap_edge_for_monitor(
    mon: &MonitorRect,
    all: &[MonitorRect],
    win_x: i32,
    win_y: i32,
    win_w: i32,
) -> &'static str {
    let (left_seam, right_seam, top_seam) = monitor_inner_seams(mon, all);
    let outer_px = (32.0 * mon.scale).round() as i32;
    let seam_px = (12.0 * mon.scale).round() as i32;

    let top_thresh = if top_seam { seam_px } else { outer_px };
    let left_thresh = if left_seam { seam_px } else { outer_px };
    let right_thresh = if right_seam { seam_px } else { outer_px };

    let dist_top = win_y - mon.y;
    let dist_left = win_x - mon.x;
    let dist_right = mon.right() - (win_x + win_w);

    if dist_top <= top_thresh {
        "top"
    } else if dist_left <= left_thresh {
        "left"
    } else if dist_right <= right_thresh {
        "right"
    } else {
        "free"
    }
}

/// Maps a saved position from an unplugged monitor proportionally onto the temporary fallback
/// monitor so the window appears in a familiar relative spot without overwriting saved DB anchor.
fn map_fallback_anchor(
    saved: &FloatingBallPosition,
    fallback: &MonitorRect,
) -> (Option<i32>, Option<i32>) {
    if let Some((bx, by, bw, bh)) = saved.monitor_bounds {
        if bw > 0 && bh > 0 {
            let rx = ((saved.x - bx) as f64 / bw as f64).clamp(0.0, 1.0);
            let ry = ((saved.y - by) as f64 / bh as f64).clamp(0.0, 1.0);
            let mapped_x = fallback.x + (rx * fallback.width as f64).round() as i32;
            let mapped_y = fallback.y + (ry * fallback.height as f64).round() as i32;
            return (Some(mapped_x), Some(mapped_y));
        }
    }
    (Some(saved.x), Some(saved.y))
}

fn dock_floating_ball_geometry_on_monitor(
    app: &tauri::AppHandle,
    mon: &MonitorRect,
    edge: &str,
    expanded: bool,
    extra_rows: u32,
    preferred_x: Option<i32>,
    preferred_y: Option<i32>,
) -> (PhysicalPosition<i32>, PhysicalSize<u32>) {
    let scale = mon.scale.max(0.5);
    let edge = normalize_edge(edge);

    let mon_logical_h = (mon.height as f64) / scale;
    let row_h = if current_floating_ball_two_line(app) {
        FB_EXPANDED_ROW_H_TWO_LINE
    } else {
        FB_EXPANDED_ROW_H_COMPACT
    };
    let extra_h = FB_LAST_EXTRA_HEIGHT_PX.load(Ordering::Relaxed).min(180) as f64;
    let max_fit_rows = (((mon_logical_h * 0.56) - FB_EXPANDED_H - 28.0 - extra_h) / row_h)
        .floor()
        .clamp(4.0, 11.0) as u32;
    let clamped_rows = extra_rows.min(max_fit_rows);
    let expanded_size = if clamped_rows > 0 {
        (
            FB_EXPANDED_LIST_W,
            FB_EXPANDED_H + 28.0 + (clamped_rows as f64) * row_h + extra_h,
        )
    } else {
        (FB_EXPANDED_W, FB_EXPANDED_H)
    };
    let (w_log, h_log) = match (edge, expanded) {
        ("free", false) => (FB_COLLAPSED_FREE_W, FB_COLLAPSED_FREE_H),
        ("free", true) => expanded_size,
        ("top", false) => (FB_COLLAPSED_H_W, FB_COLLAPSED_H_H),
        ("top", true) => expanded_size,
        (_, false) => (FB_COLLAPSED_V_W, FB_COLLAPSED_V_H),
        (_, true) => expanded_size,
    };
    let target_w = (w_log * scale).round() as u32;
    let target_h = (h_log * scale).round() as u32;

    let min_x = mon.x + (8.0 * scale).round() as i32;
    let max_x = (mon.right() - target_w as i32 - (8.0 * scale).round() as i32).max(min_x);
    let min_y = mon.y + (12.0 * scale).round() as i32;
    let max_y = (mon.bottom() - target_h as i32 - (56.0 * scale).round() as i32).max(min_y);

    let (x, y) = match edge {
        "left" => {
            let default_y = mon.y + ((mon.height as f64) * 0.62).round() as i32;
            (mon.x, preferred_y.unwrap_or(default_y).clamp(min_y, max_y))
        }
        "right" => {
            let default_y = mon.y + ((mon.height as f64) * 0.62).round() as i32;
            (
                mon.right() - target_w as i32,
                preferred_y.unwrap_or(default_y).clamp(min_y, max_y),
            )
        }
        "top" => {
            let default_cx = mon.x + (mon.width as i32) / 2;
            let x = preferred_x
                .unwrap_or(default_cx - (target_w as i32) / 2)
                .clamp(min_x, max_x);
            (x, mon.y)
        }
        _ => {
            // "free": stay pinned at user's saved anchor, shifting inward only while expanded
            // so the list never bleeds across an adjacent monitor seam.
            let default_x = max_x - (16.0 * scale).round() as i32;
            let default_y = mon.y + ((mon.height as f64) * 0.62).round() as i32;
            (
                preferred_x.unwrap_or(default_x).clamp(min_x, max_x),
                preferred_y.unwrap_or(default_y).clamp(min_y, max_y),
            )
        }
    };
    (
        PhysicalPosition::new(x, y),
        PhysicalSize::new(target_w, target_h),
    )
}

/// Explicitly strip Windows 11 DWM rounded-corner shadow/frame and 1px border
/// from the transparent frameless floating-ball window without disturbing tao's
/// `DwmEnableBlurBehindWindow` per-pixel alpha transparency.
#[cfg(windows)]
fn disable_floating_ball_dwm_chrome(win: &tauri::WebviewWindow) {
    use std::ffi::c_void;

    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: *mut c_void,
            dw_attribute: u32,
            pv_attribute: *const c_void,
            cb_attribute: u32,
        ) -> i32;
    }

    const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
    const DWMWCP_DONOTROUND: u32 = 1;
    const DWMWA_BORDER_COLOR: u32 = 34;
    const DWMWA_COLOR_NONE: u32 = 0xFFFFFFFE;

    let _ = win.set_shadow(false);
    if let Ok(hwnd) = win.hwnd() {
        let raw = hwnd.0;
        unsafe {
            let corner_pref = DWMWCP_DONOTROUND;
            let _ = DwmSetWindowAttribute(
                raw,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                &corner_pref as *const u32 as *const c_void,
                std::mem::size_of::<u32>() as u32,
            );
            let border_none = DWMWA_COLOR_NONE;
            let _ = DwmSetWindowAttribute(
                raw,
                DWMWA_BORDER_COLOR,
                &border_none as *const u32 as *const c_void,
                std::mem::size_of::<u32>() as u32,
            );
        }
    }
}

#[cfg(not(windows))]
fn disable_floating_ball_dwm_chrome(_win: &tauri::WebviewWindow) {}

/// Moves and resizes the floating-ball window in a single atomic Win32 `SetWindowPos` call
/// so intermediate states never cross an adjacent monitor seam or trigger unintended DPI jumps.
#[cfg(windows)]
fn set_window_rect_atomic_topmost(
    win: &tauri::WebviewWindow,
    pos: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
) -> bool {
    use std::ffi::c_void;

    #[link(name = "user32")]
    extern "system" {
        fn SetWindowPos(
            hwnd: *mut c_void,
            hwnd_insert_after: isize,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            u_flags: u32,
        ) -> i32;
    }

    const HWND_TOPMOST: isize = -1;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_NOOWNERZORDER: u32 = 0x0200;

    let Ok(hwnd) = win.hwnd() else {
        return false;
    };
    let ok = unsafe {
        SetWindowPos(
            hwnd.0,
            HWND_TOPMOST,
            pos.x,
            pos.y,
            size.width as i32,
            size.height as i32,
            SWP_NOACTIVATE | SWP_NOOWNERZORDER,
        )
    };
    if ok == 0 {
        return false;
    }

    // Crossing mixed-DPI monitors (e.g. 150% -> 125%) can trigger WM_DPICHANGED suggested rect
    // inside tao; if the resulting physical rect drifted, re-assert exact target rect once.
    let drifted = match (win.outer_position(), win.outer_size()) {
        (Ok(actual_pos), Ok(actual_size)) => {
            (actual_pos.x - pos.x).abs() > 2
                || (actual_pos.y - pos.y).abs() > 2
                || (actual_size.width as i32 - size.width as i32).abs() > 2
                || (actual_size.height as i32 - size.height as i32).abs() > 2
        }
        _ => false,
    };
    if drifted {
        unsafe {
            let _ = SetWindowPos(
                hwnd.0,
                HWND_TOPMOST,
                pos.x,
                pos.y,
                size.width as i32,
                size.height as i32,
                SWP_NOACTIVATE | SWP_NOOWNERZORDER,
            );
        }
    }
    true
}

#[cfg(windows)]
fn set_window_pos_atomic_topmost(win: &tauri::WebviewWindow, pos: PhysicalPosition<i32>) -> bool {
    use std::ffi::c_void;

    #[link(name = "user32")]
    extern "system" {
        fn SetWindowPos(
            hwnd: *mut c_void,
            hwnd_insert_after: isize,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            u_flags: u32,
        ) -> i32;
    }

    const HWND_TOPMOST: isize = -1;
    const SWP_NOSIZE: u32 = 0x0001;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_NOOWNERZORDER: u32 = 0x0200;

    if let Ok(hwnd) = win.hwnd() {
        let ok = unsafe {
            SetWindowPos(
                hwnd.0,
                HWND_TOPMOST,
                pos.x,
                pos.y,
                0,
                0,
                SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
            )
        };
        return ok != 0;
    }
    false
}

fn apply_dock_geometry(
    win: &tauri::WebviewWindow,
    pos: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    move_first: bool,
) {
    #[cfg(windows)]
    let applied_atomic = {
        let _ = move_first;
        set_window_rect_atomic_topmost(win, pos, size)
    };
    #[cfg(not(windows))]
    let applied_atomic = false;

    if !applied_atomic {
        if move_first {
            let _ = win.set_position(pos);
            let _ = win.set_size(size);
        } else {
            let _ = win.set_size(size);
            let _ = win.set_position(pos);
        }
        let _ = win.set_always_on_top(true);
    }
    disable_floating_ball_dwm_chrome(win);
}

fn dock_floating_ball_to_edge(app: &tauri::AppHandle, target_edge: &str) {
    let target_edge = normalize_edge(target_edge);
    let Some(w) = app.get_webview_window("floating-ball") else {
        return;
    };
    let monitors = collect_monitor_rects(app, Some(&w));
    let saved = app
        .try_state::<Database>()
        .and_then(|db| db.get_floating_ball_position());
    let Some((mon, _)) = resolve_anchored_monitor(saved.as_ref(), &monitors) else {
        return;
    };
    let cur_pos = w.outer_position().ok();
    let cur_size = w.outer_size().ok();
    let cur_y = saved.as_ref().map(|p| p.y).or_else(|| cur_pos.map(|p| p.y));
    let cur_x = if target_edge == "top" {
        match (cur_pos, cur_size) {
            (Some(p), Some(s)) if mon.contains_point(p.x + (s.width as i32) / 2, p.y + 4) => {
                Some(p.x + (s.width as i32) / 2 - ((FB_COLLAPSED_H_W * mon.scale) / 2.0) as i32)
            }
            _ => None,
        }
    } else {
        cur_pos.map(|p| p.x)
    };
    let expanded = target_edge == "free";
    FB_LAST_EXPANDED.store(expanded, Ordering::Relaxed);
    let preserved_rows = if expanded {
        FB_LAST_EXTRA_ROWS.load(Ordering::Relaxed)
    } else {
        0
    };
    let (pos, size) = dock_floating_ball_geometry_on_monitor(
        app,
        &mon,
        target_edge,
        expanded,
        preserved_rows,
        cur_x,
        cur_y,
    );
    apply_dock_geometry(&w, pos, size, false);
    if let Some(db) = app.try_state::<Database>() {
        db.save_floating_ball_position(&FloatingBallPosition {
            x: pos.x,
            y: pos.y,
            edge: target_edge.to_string(),
            monitor_name: mon.name.clone(),
            monitor_bounds: Some(mon.bounds_tuple()),
        });
    }
    let _ = app.emit("floating-ball-edge-changed", target_edge);
}

fn ensure_floating_ball_window(app: &tauri::AppHandle) -> Result<tauri::WebviewWindow, String> {
    if let Some(win) = app.get_webview_window("floating-ball") {
        return Ok(win);
    }
    let saved = app
        .try_state::<Database>()
        .and_then(|db| db.get_floating_ball_position());
    let edge = saved
        .as_ref()
        .map(|p| normalize_edge(&p.edge))
        .unwrap_or("right");
    let (init_w, init_h) = match edge {
        "free" => (FB_COLLAPSED_FREE_W, FB_COLLAPSED_FREE_H),
        "top" => (FB_COLLAPSED_H_W, FB_COLLAPSED_H_H),
        _ => (FB_COLLAPSED_V_W, FB_COLLAPSED_V_H),
    };
    let fb_win = WebviewWindowBuilder::new(
        app,
        "floating-ball",
        WebviewUrl::App("index.html?window=floating-ball".into()),
    )
    .title("AI 项目管理器 悬浮球")
    .inner_size(init_w, init_h)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .visible(false)
    .build()
    .map_err(|e| format!("创建桌面悬浮窗失败: {e}"))?;

    disable_floating_ball_dwm_chrome(&fb_win);

    // Resolve target monitor directly from saved anchor (never trust newly created hidden window's
    // default primary monitor), and preserve saved anchor intact if the saved monitor is unplugged.
    let monitors = collect_monitor_rects(app, Some(&fb_win));
    if let Some((mon, is_fallback)) = resolve_anchored_monitor(saved.as_ref(), &monitors) {
        let (pref_x, pref_y) = match (saved.as_ref(), is_fallback) {
            (Some(s), true) => map_fallback_anchor(s, &mon),
            (Some(s), false) => (Some(s.x), Some(s.y)),
            (None, _) => (None, None),
        };
        let (pos, size) =
            dock_floating_ball_geometry_on_monitor(app, &mon, edge, false, 0, pref_x, pref_y);
        apply_dock_geometry(&fb_win, pos, size, false);
    }

    let app_for_menu = app.clone();
    fb_win.on_menu_event(move |_win, event| match event.id().as_ref() {
        "fb-open" => toggle_main_window(&app_for_menu),
        "fb-quick-capture" => trigger_floating_ball_quick_capture(&app_for_menu),
        "fb-stealth" => trigger_stealth_toggle_async(app_for_menu.clone()),
        "fb-mode-active" => {
            let _ = set_floating_ball_display_mode_persisted(&app_for_menu, "active");
        }
        "fb-mode-always" => {
            let _ = set_floating_ball_display_mode_persisted(&app_for_menu, "always");
        }
        "fb-mode-hover" => {
            let _ = set_floating_ball_display_mode_persisted(&app_for_menu, "hover");
        }
        "fb-theme-obsidian" => {
            let _ = set_floating_ball_theme_persisted(&app_for_menu, "obsidian");
        }
        "fb-theme-follow" => {
            let _ = set_floating_ball_theme_persisted(&app_for_menu, "follow");
        }
        "fb-theme-light" => {
            let _ = set_floating_ball_theme_persisted(&app_for_menu, "light");
        }
        "fb-toggle-two-line" => {
            let next = !current_floating_ball_two_line(&app_for_menu);
            let _ = set_floating_ball_two_line_persisted(&app_for_menu, next);
        }
        "fb-limit-4" => {
            let _ = set_floating_ball_max_items_persisted(&app_for_menu, 4);
        }
        "fb-limit-6" => {
            let _ = set_floating_ball_max_items_persisted(&app_for_menu, 6);
        }
        "fb-limit-8" => {
            let _ = set_floating_ball_max_items_persisted(&app_for_menu, 8);
        }
        "fb-limit-10" => {
            let _ = set_floating_ball_max_items_persisted(&app_for_menu, 10);
        }
        "fb-limit-all" => {
            let _ = set_floating_ball_max_items_persisted(&app_for_menu, 0);
        }
        "fb-toggle-t3" => {
            let next = !current_floating_ball_show_t3(&app_for_menu);
            let _ = set_floating_ball_show_t3_persisted(&app_for_menu, next);
        }
        "fb-dock-top" => dock_floating_ball_to_edge(&app_for_menu, "top"),
        "fb-dock-right" => dock_floating_ball_to_edge(&app_for_menu, "right"),
        "fb-dock-left" => dock_floating_ball_to_edge(&app_for_menu, "left"),
        "fb-hide" => {
            set_floating_ball_enabled_persisted(&app_for_menu, false);
        }
        _ => {}
    });

    Ok(fb_win)
}

pub fn begin_floating_ball_drag_op(app: &tauri::AppHandle) -> Result<(), String> {
    let Some(win) = app.get_webview_window("floating-ball") else {
        return Ok(());
    };
    let pos = win.outer_position().map_err(|e| e.to_string())?;
    let size = win.outer_size().map_err(|e| e.to_string())?;
    let scale = win
        .current_monitor()
        .ok()
        .flatten()
        .map(|m| m.scale_factor())
        .unwrap_or(1.0);
    let target_w = (FB_EXPANDED_W * scale).round() as u32;
    let target_h = (FB_EXPANDED_H * scale).round() as u32;

    // If drag started from a collapsed edge fin, expand smoothly around the cursor first
    let mut start_x = pos.x;
    let start_y = pos.y;
    if size.width < target_w || size.height < target_h {
        let edge = current_floating_ball_edge(app);
        if edge == "right" {
            start_x = pos.x - (target_w as i32 - size.width as i32);
        } else if edge == "top" {
            start_x = pos.x - (target_w as i32 - size.width as i32) / 2;
        }
        apply_dock_geometry(
            &win,
            PhysicalPosition::new(start_x, start_y),
            PhysicalSize::new(target_w, target_h),
            edge == "right" || edge == "top",
        );
    }
    let cursor_origin = app
        .cursor_position()
        .ok()
        .map(|cp| (cp.x.round() as i32, cp.y.round() as i32));
    if let Ok(mut guard) = FB_DRAG_ORIGIN.lock() {
        *guard = Some(FloatingBallDragState {
            win_origin_x: start_x,
            win_origin_y: start_y,
            cursor_origin,
        });
    }
    Ok(())
}

pub fn move_floating_ball_by_op(app: &tauri::AppHandle, dx_px: i32, dy_px: i32) -> Result<(), String> {
    let state = FB_DRAG_ORIGIN.lock().ok().and_then(|g| *g);
    let Some(drag) = state else {
        return Ok(());
    };
    let Some(win) = app.get_webview_window("floating-ball") else {
        return Ok(());
    };

    // On mixed-DPI multi-monitor setups (e.g. 150% <-> 125%), track live physical cursor coords
    // directly so dragging never drifts or jumps when crossing monitor DPI boundaries.
    let (next_x, next_y) = if let (Some((cx0, cy0)), Ok(cur_cp)) =
        (drag.cursor_origin, app.cursor_position())
    {
        let cur_x = cur_cp.x.round() as i32;
        let cur_y = cur_cp.y.round() as i32;
        let mut grab_dx = cx0 - drag.win_origin_x;
        let mut grab_dy = cy0 - drag.win_origin_y;
        if let Ok(cur_size) = win.outer_size() {
            let max_dx = (cur_size.width as i32 - 12).max(0);
            let max_dy = (cur_size.height as i32 - 12).max(0);
            grab_dx = grab_dx.clamp(0, max_dx);
            grab_dy = grab_dy.clamp(0, max_dy);
        }
        (cur_x - grab_dx, cur_y - grab_dy)
    } else {
        (drag.win_origin_x + dx_px, drag.win_origin_y + dy_px)
    };

    let target = PhysicalPosition::new(next_x, next_y);
    #[cfg(windows)]
    {
        if !set_window_pos_atomic_topmost(&win, target) {
            let _ = win.set_position(target);
        }
    }
    #[cfg(not(windows))]
    {
        let _ = win.set_position(target);
    }
    Ok(())
}

pub fn end_floating_ball_drag_op(app: &tauri::AppHandle) -> Result<String, String> {
    if let Ok(mut guard) = FB_DRAG_ORIGIN.lock() {
        *guard = None;
    }
    snap_and_save_floating_ball_position(app)
}

pub fn set_floating_ball_expanded_state(
    app: &tauri::AppHandle,
    expanded: bool,
    extra_rows: u32,
    extra_height_px: u32,
) -> Result<String, String> {
    // Never collapse/reposition while an active manual drag is in progress
    if FB_DRAG_ORIGIN.lock().ok().and_then(|g| *g).is_some() {
        return Ok(current_floating_ball_edge(app));
    }
    let edge = current_floating_ball_edge(app);
    let Some(win) = app.get_webview_window("floating-ball") else {
        return Ok(edge);
    };
    let clamped_rows = extra_rows.min(11);
    FB_LAST_EXPANDED.store(expanded, Ordering::Relaxed);
    FB_LAST_EXTRA_ROWS.store(if expanded { clamped_rows } else { 0 }, Ordering::Relaxed);
    FB_LAST_EXTRA_HEIGHT_PX.store(
        if expanded { extra_height_px.min(180) } else { 0 },
        Ordering::Relaxed,
    );

    let monitors = collect_monitor_rects(app, Some(&win));
    let saved_pos = app
        .try_state::<Database>()
        .and_then(|db| db.get_floating_ball_position());
    let Some((mon, is_fallback)) = resolve_anchored_monitor(saved_pos.as_ref(), &monitors) else {
        return Ok(edge);
    };

    let cur_pos = win.outer_position().ok();
    let cur_size = win.outer_size().ok();
    let expanded_w = if clamped_rows > 0 {
        FB_EXPANDED_LIST_W
    } else {
        FB_EXPANDED_W
    };

    let (fallback_x, fallback_y) = match (saved_pos.as_ref(), is_fallback) {
        (Some(s), true) => map_fallback_anchor(s, &mon),
        (Some(s), false) => (Some(s.x), Some(s.y)),
        (None, _) => (None, None),
    };

    // Always anchor vertical position to the user's saved drag anchor so expanding a tall list
    // near the bottom never permanently drifts the bar upward or jumps monitors.
    let pref_y = fallback_y.or_else(|| cur_pos.map(|p| p.y));

    // Keep horizontal anchor stable on the anchored monitor:
    // - "top": keep horizontal center anchored when already on target monitor; else use saved/mapped x
    // - "free": keep saved/mapped anchor x (dynamically clamped inward while expanded, returning cleanly on collapse)
    let pref_x = if edge == "top" {
        match (cur_pos, cur_size) {
            (Some(p), Some(s)) if mon.contains_point(p.x + (s.width as i32) / 2, p.y + 4) => {
                let next_w = ((if expanded {
                    expanded_w
                } else {
                    FB_COLLAPSED_H_W
                }) * mon.scale)
                    .round() as i32;
                Some(p.x + (s.width as i32 - next_w) / 2)
            }
            _ => fallback_x,
        }
    } else if edge == "free" {
        fallback_x.or_else(|| cur_pos.map(|p| p.x))
    } else {
        fallback_x.or_else(|| cur_pos.map(|p| p.x))
    };

    let (pos, size) = dock_floating_ball_geometry_on_monitor(
        app,
        &mon,
        &edge,
        expanded,
        clamped_rows,
        pref_x,
        pref_y,
    );
    apply_dock_geometry(&win, pos, size, expanded && (edge == "right" || edge == "top"));
    Ok(edge)
}

/// Re-asserts the floating ball's anchored monitor & geometry (used after display topology
/// changes, wake-from-sleep, or monitor reconnect) without overwriting saved DB anchor.
fn reconcile_floating_ball_geometry(app: &tauri::AppHandle) {
    if FB_DRAG_ORIGIN.lock().ok().and_then(|g| *g).is_some() {
        return;
    }
    let Some(win) = app.get_webview_window("floating-ball") else {
        return;
    };
    if !win.is_visible().unwrap_or(false) {
        return;
    }
    let expanded = FB_LAST_EXPANDED.load(Ordering::Relaxed);
    let rows = FB_LAST_EXTRA_ROWS.load(Ordering::Relaxed);
    let extra_h = FB_LAST_EXTRA_HEIGHT_PX.load(Ordering::Relaxed);
    let _ = set_floating_ball_expanded_state(app, expanded, rows, extra_h);
}

/// Lightweight display-topology watcher: detects monitor plug/unplug, sleep-wake rearrangement,
/// or DPI scale changes and restores the floating ball to its anchored monitor automatically.
fn start_floating_ball_monitor_watcher(app: tauri::AppHandle) {
    let _ = std::thread::Builder::new()
        .name("fb-monitor-topology-watcher".to_string())
        .spawn(move || {
            let fingerprint = |handle: &tauri::AppHandle| -> Vec<(Option<String>, i32, i32, u32, u32, i32)> {
                let win = handle.get_webview_window("floating-ball");
                collect_monitor_rects(handle, win.as_ref())
                    .into_iter()
                    .map(|m| {
                        (
                            m.name,
                            m.x,
                            m.y,
                            m.width,
                            m.height,
                            (m.scale * 100.0).round() as i32,
                        )
                    })
                    .collect()
            };
            let mut last_fp = fingerprint(&app);
            loop {
                std::thread::sleep(std::time::Duration::from_secs(4));
                let cur_fp = fingerprint(&app);
                if cur_fp != last_fp {
                    last_fp = cur_fp;
                    let handle = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        reconcile_floating_ball_geometry(&handle);
                    });
                }
            }
        });
}

pub fn sync_floating_ball(app: &tauri::AppHandle, enabled: bool) {
    refresh_tray_floating_ball_label(app, enabled);
    if enabled {
        if let Ok(win) = ensure_floating_ball_window(app) {
            let _ = win.show();
            let _ = win.set_always_on_top(true);
            reconcile_floating_ball_geometry(app);
            emit_main_window_visibility(app);
        }
    } else if let Some(win) = app.get_webview_window("floating-ball") {
        let _ = win.hide();
    }
}

pub fn snap_and_save_floating_ball_position(app: &tauri::AppHandle) -> Result<String, String> {
    let Some(win) = app.get_webview_window("floating-ball") else {
        return Ok(current_floating_ball_edge(app));
    };
    let pos = win.outer_position().map_err(|e| e.to_string())?;
    let size = win.outer_size().map_err(|e| e.to_string())?;
    let win_w = size.width as i32;
    let win_h = size.height as i32;
    let win_center = (pos.x + win_w / 2, pos.y + win_h / 2);

    let monitors = collect_monitor_rects(app, Some(&win));
    let cursor = app
        .cursor_position()
        .ok()
        .map(|cp| (cp.x.round() as i32, cp.y.round() as i32));
    let Some(mon) = resolve_drop_monitor(cursor, win_center, &monitors) else {
        return Ok(current_floating_ball_edge(app));
    };

    let edge = detect_snap_edge_for_monitor(&mon, &monitors, pos.x, pos.y, win_w);
    let expanded = size.width > 80;
    FB_LAST_EXPANDED.store(expanded, Ordering::Relaxed);
    let preserved_rows = if expanded {
        FB_LAST_EXTRA_ROWS.load(Ordering::Relaxed)
    } else {
        0
    };
    let (snap_pos, snap_size) = dock_floating_ball_geometry_on_monitor(
        app,
        &mon,
        edge,
        expanded,
        preserved_rows,
        Some(pos.x),
        Some(pos.y),
    );
    apply_dock_geometry(&win, snap_pos, snap_size, false);
    if let Some(db) = app.try_state::<Database>() {
        db.save_floating_ball_position(&FloatingBallPosition {
            x: snap_pos.x,
            y: snap_pos.y,
            edge: edge.to_string(),
            monitor_name: mon.name.clone(),
            monitor_bounds: Some(mon.bounds_tuple()),
        });
    }
    let _ = app.emit("floating-ball-edge-changed", edge);
    Ok(edge.to_string())
}

pub fn popup_floating_ball_menu(app: &tauri::AppHandle) -> Result<(), String> {
    let Some(win) = app.get_webview_window("floating-ball") else {
        return Err("悬浮窗未就绪".to_string());
    };
    let global_hidden_count = agent_stealth::inspect_agent_stealth_state_cached(
        std::time::Duration::from_secs(3),
    )
    .map(|ov| ov.global_hidden_count)
    .unwrap_or(0);
    let open_label = if main_window_is_open(app) {
        "收起主界面 (Alt+Shift+P)"
    } else {
        "打开主界面 (Alt+Shift+P)"
    };
    let stealth_label = if global_hidden_count > 0 {
        format!("一键恢复会话 ({global_hidden_count} 条)")
    } else {
        "开启一键隐身 (Alt+Shift+H)".to_string()
    };
    let cur_edge = current_floating_ball_edge(app);
    let cur_mode = current_floating_ball_display_mode(app);
    let cur_limit = current_floating_ball_max_items(app);
    let cur_show_t3 = current_floating_ball_show_t3(app);
    let cur_theme = current_floating_ball_theme(app);
    let cur_two_line = current_floating_ball_two_line(app);

    let open_item = MenuItem::with_id(app, "fb-open", open_label, true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let capture_item = MenuItem::with_id(
        app,
        "fb-quick-capture",
        "快速记待改 (Ctrl+Shift+N)",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let stealth_item = MenuItem::with_id(app, "fb-stealth", &stealth_label, true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let sep_mode = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let mode_active = MenuItem::with_id(
        app,
        "fb-mode-active",
        if cur_mode == "active" {
            "✓ 有事常显（有活跃/未读时展开）"
        } else {
            "有事常显（有活跃/未读时展开）"
        },
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let mode_always = MenuItem::with_id(
        app,
        "fb-mode-always",
        if cur_mode == "always" {
            "✓ 始终常显（永久展开不收起）"
        } else {
            "始终常显（永久展开不收起）"
        },
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let mode_hover = MenuItem::with_id(
        app,
        "fb-mode-hover",
        if cur_mode == "hover" {
            "✓ 仅移入展开（空闲/有事均折叠）"
        } else {
            "仅移入展开（空闲/有事均折叠）"
        },
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let sep_limit = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let limit_4 = MenuItem::with_id(
        app,
        "fb-limit-4",
        if cur_limit == 4 { "✓ 默认显示 4 条" } else { "默认显示 4 条" },
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let limit_6 = MenuItem::with_id(
        app,
        "fb-limit-6",
        if cur_limit == 6 { "✓ 默认显示 6 条" } else { "默认显示 6 条" },
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let limit_8 = MenuItem::with_id(
        app,
        "fb-limit-8",
        if cur_limit == 8 { "✓ 默认显示 8 条" } else { "默认显示 8 条" },
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let limit_10 = MenuItem::with_id(
        app,
        "fb-limit-10",
        if cur_limit == 10 { "✓ 默认显示 10 条" } else { "默认显示 10 条" },
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let limit_all = MenuItem::with_id(
        app,
        "fb-limit-all",
        if cur_limit == 0 { "✓ 默认显示全部" } else { "默认显示全部" },
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let sep_t3 = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let toggle_t3 = MenuItem::with_id(
        app,
        "fb-toggle-t3",
        if cur_show_t3 {
            "✓ 显示 T3 Code 会话"
        } else {
            "显示 T3 Code 会话"
        },
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let toggle_two_line = MenuItem::with_id(
        app,
        "fb-toggle-two-line",
        if cur_two_line {
            "✓ 双行显示项目名（详览）"
        } else {
            "双行显示项目名（当前：紧凑单行）"
        },
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let sep_theme = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let theme_obsidian = MenuItem::with_id(
        app,
        "fb-theme-obsidian",
        if cur_theme == "obsidian" {
            "✓ 外观：曜石深色"
        } else {
            "外观：曜石深色"
        },
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let theme_follow = MenuItem::with_id(
        app,
        "fb-theme-follow",
        if cur_theme == "follow" {
            "✓ 外观：跟随主界面"
        } else {
            "外观：跟随主界面"
        },
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let theme_light = MenuItem::with_id(
        app,
        "fb-theme-light",
        if cur_theme == "light" {
            "✓ 外观：纯净浅色"
        } else {
            "外观：纯净浅色"
        },
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let sep1 = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let dock_top = MenuItem::with_id(
        app,
        "fb-dock-top",
        if cur_edge == "top" {
            "✓ 贴靠顶部（灵动条）"
        } else {
            "贴靠顶部（灵动条）"
        },
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let dock_right = MenuItem::with_id(
        app,
        "fb-dock-right",
        if cur_edge == "right" {
            "✓ 贴靠屏幕右侧"
        } else {
            "贴靠屏幕右侧"
        },
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let dock_left = MenuItem::with_id(
        app,
        "fb-dock-left",
        if cur_edge == "left" {
            "✓ 贴靠屏幕左侧"
        } else {
            "贴靠屏幕左侧"
        },
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let sep2 = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let hide_item = MenuItem::with_id(app, "fb-hide", "隐藏桌面悬浮条", true, None::<&str>)
        .map_err(|e| e.to_string())?;

    let menu = Menu::with_items(
        app,
        &[
            &open_item,
            &capture_item,
            &stealth_item,
            &sep_mode,
            &mode_active,
            &mode_always,
            &mode_hover,
            &sep_limit,
            &limit_4,
            &limit_6,
            &limit_8,
            &limit_10,
            &limit_all,
            &sep_t3,
            &toggle_t3,
            &toggle_two_line,
            &sep_theme,
            &theme_obsidian,
            &theme_follow,
            &theme_light,
            &sep1,
            &dock_top,
            &dock_right,
            &dock_left,
            &sep2,
            &hide_item,
        ],
    )
    .map_err(|e| e.to_string())?;
    win.popup_menu(&menu).map_err(|e| e.to_string())
}

fn resolve_restored_window_geometry(
    geom: &WindowGeometry,
    monitors: &[(i32, i32, u32, u32)],
) -> Option<(i32, i32, u32, u32)> {
    if geom.width < 800 || geom.height < 500 || geom.width > 7680 || geom.height > 4320 {
        return None;
    }
    if monitors.is_empty() {
        if geom.x >= -1920 && geom.x <= 7680 && geom.y >= -1080 && geom.y <= 4320 {
            return Some((geom.x, geom.y, geom.width, geom.height));
        }
        return None;
    }

    // Require a visible portion of the top titlebar band to intersect an active monitor
    // so an unplugged external monitor never leaves the window off-screen.
    let bar_x1 = geom.x;
    let bar_x2 = geom.x.saturating_add(geom.width as i32);
    let bar_y1 = geom.y;
    let bar_y2 = geom.y.saturating_add(48);

    let matched = monitors.iter().copied().find(|&(mx, my, mw, mh)| {
        let mx2 = mx.saturating_add(mw as i32);
        let my2 = my.saturating_add(mh as i32);
        let overlap_w = (bar_x2.min(mx2) - bar_x1.max(mx)).max(0);
        let overlap_h = (bar_y2.min(my2) - bar_y1.max(my)).max(0);
        overlap_w >= 120 && overlap_h >= 24
    })?;

    let (mx, my, mw, mh) = matched;
    let width = geom.width.min(mw).max(800.min(mw));
    let height = geom.height.min(mh).max(500.min(mh));
    let max_x = mx.saturating_add(mw as i32).saturating_sub(width as i32).max(mx);
    let max_y = my.saturating_add(mh as i32).saturating_sub(height as i32).max(my);
    let x = geom.x.clamp(mx, max_x);
    let y = geom.y.clamp(my, max_y);
    Some((x, y, width, height))
}

fn persist_window_geometry(app: &tauri::AppHandle, win: &tauri::WebviewWindow) {
    let maximized = win.is_maximized().unwrap_or(false);
    if maximized {
        if let Some(db) = app.try_state::<Database>() {
            let mut geom = db.get_window_geometry().unwrap_or(WindowGeometry {
                width: 1340,
                height: 860,
                x: 100,
                y: 80,
                maximized: true,
            });
            geom.maximized = true;
            db.save_window_geometry(&geom);
        }
        return;
    }
    if let (Ok(size), Ok(pos)) = (win.outer_size(), win.outer_position()) {
        if size.width >= 800 && size.height >= 500 && pos.x > -32000 && pos.y > -32000 {
            if let Some(db) = app.try_state::<Database>() {
                db.save_window_geometry(&WindowGeometry {
                    width: size.width,
                    height: size.height,
                    x: pos.x,
                    y: pos.y,
                    maximized: false,
                });
            }
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            let silent_launch = args.iter().any(|arg| arg == "--silent");
            if !silent_launch {
                show_and_focus_main(app);
            }
        }))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        let is_spotlight = ACTIVE_SPOTLIGHT_SHORTCUT
                            .lock()
                            .ok()
                            .and_then(|g| *g)
                            .map(|sc| sc == *shortcut)
                            .unwrap_or(false);
                        if is_spotlight {
                            toggle_spotlight_window(app);
                        } else if *shortcut == stealth_boss_shortcut() {
                            trigger_stealth_toggle_async(app.clone());
                        } else {
                            toggle_main_window(app);
                        }
                    }
                })
                .build(),
        )
        .setup(|app| {
            let silent_launch = std::env::args().any(|arg| arg == "--silent");
            let app_data_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("无法获取应用数据目录: {e}"))?;
            let db_path = app_data_dir.join("data.db");
            let database = Database::open(&db_path)?;
            let _ = database.seed_default_scan_root_if_empty("E:\\code");
            let _ = database.auto_enable_codex_once_if_detected(codex::is_codex_available());
            let initial_settings = database.get_settings().unwrap_or_default();
            actions::repair_autostart_if_enabled(initial_settings.silent_launch_at_login);

            // Restore window geometry if valid and still visible on an attached monitor
            if let Some(geom) = database.get_window_geometry() {
                if let Some(win) = app.get_webview_window("main") {
                    let monitors: Vec<(i32, i32, u32, u32)> = win
                        .available_monitors()
                        .unwrap_or_default()
                        .into_iter()
                        .map(|m| {
                            let pos = m.position();
                            let size = m.size();
                            (pos.x, pos.y, size.width, size.height)
                        })
                        .collect();
                    if let Some((x, y, width, height)) =
                        resolve_restored_window_geometry(&geom, &monitors)
                    {
                        let _ = win.set_size(PhysicalSize::new(width, height));
                        let _ = win.set_position(PhysicalPosition::new(x, y));
                    } else {
                        let _ = win.center();
                    }
                    if geom.maximized {
                        let _ = win.maximize();
                    }
                }
            }

            if let Some(win) = app.get_webview_window("main") {
                if silent_launch {
                    let _ = win.hide();
                } else {
                    let _ = win.show();
                    let _ = win.set_focus();
                }
            }
            emit_main_window_visibility(app.handle());

            let snapshot_db = database.clone();
            let snapshot_path = db_path.clone();
            std::thread::spawn(move || {
                if let Err(error) = backup_snapshots::ensure_daily_snapshot(
                    &snapshot_db, &snapshot_path, backup_snapshots::DEFAULT_KEEP,
                ) {
                    eprintln!("每日快照创建失败：{error}");
                }
            });
            app.manage(AppPaths { db_path });
            app.manage(database);

            // Build system tray
            let initial_global_hidden = agent_stealth::inspect_agent_stealth_state()
                .map(|ov| ov.global_hidden_count)
                .unwrap_or(0);
            let stealth_label = if initial_global_hidden > 0 {
                format!("一键恢复会话 ({initial_global_hidden} 条 · Alt+Shift+H)")
            } else {
                "开启一键隐身 (Alt+Shift+H)".to_string()
            };

            let show_item = MenuItem::with_id(app, "show", "打开主界面", true, None::<&str>)?;
            let refresh_item =
                MenuItem::with_id(app, "refresh", "刷新工程状态", true, None::<&str>)?;
            let stealth_item =
                MenuItem::with_id(app, "toggle-stealth", &stealth_label, true, None::<&str>)?;
            let floating_label = if initial_settings.floating_ball_enabled {
                "隐藏桌面贴边悬浮条"
            } else {
                "显示桌面贴边悬浮条"
            };
            let floating_item = MenuItem::with_id(
                app,
                "toggle-floating-ball",
                floating_label,
                true,
                None::<&str>,
            )?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出程序", true, None::<&str>)?;
            let tray_menu = Menu::with_items(
                app,
                &[
                    &show_item,
                    &refresh_item,
                    &stealth_item,
                    &floating_item,
                    &sep,
                    &quit_item,
                ],
            )?;

            app.manage(StealthTrayMenuItem {
                item: stealth_item.clone(),
            });
            app.manage(FloatingBallTrayMenuItem {
                item: floating_item.clone(),
            });

            let tray_icon = Image::from_bytes(include_bytes!("../icons/32x32.png"))
                .map_err(|e| format!("加载托盘图标失败: {e}"))?;

            TrayIconBuilder::with_id("main-tray")
                .icon(tray_icon)
                .tooltip("AI 项目管理器 (Alt+Shift+P 唤起 · Alt+Shift+H 一键隐身)")
                .menu(&tray_menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_and_focus_main(app),
                    "refresh" => {
                        show_and_focus_main(app);
                        let _ = app.emit("tray-refresh", ());
                    }
                    "toggle-stealth" => {
                        trigger_stealth_toggle_async(app.clone());
                    }
                    "toggle-floating-ball" => {
                        let cur = app
                            .try_state::<Database>()
                            .and_then(|db| db.get_settings().ok())
                            .map(|s| s.floating_ball_enabled)
                            .unwrap_or(true);
                        set_floating_ball_enabled_persisted(app, !cur);
                    }
                    "quit" => {
                        if let Some(win) = app.get_webview_window("main") {
                            persist_window_geometry(app, &win);
                        }
                        if let Some(fb) = app.get_webview_window("floating-ball") {
                            let _ = fb.close();
                        }
                        if let Some(sp) = app.get_webview_window("spotlight") {
                            let _ = sp.close();
                        }
                        ALLOW_EXIT.store(true, Ordering::SeqCst);
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_main_window(tray.app_handle());
                    }
                })
                .build(app)?;

            // Register global shortcuts (non-fatal if already bound by another app)
            let shortcut = Shortcut::new(Some(Modifiers::ALT | Modifiers::SHIFT), Code::KeyP);
            let _ = app.global_shortcut().register(shortcut);
            sync_stealth_shortcut(app.handle(), initial_settings.stealth_shortcut_enabled);
            sync_spotlight_shortcut(
                app.handle(),
                initial_settings.spotlight_shortcut_enabled,
                &initial_settings.spotlight_shortcut,
            );
            // Pre-warm hidden Spotlight window so Alt+Space opens instantaneously
            let _ = ensure_spotlight_window(app.handle());
            sync_floating_ball(app.handle(), initial_settings.floating_ball_enabled);
            start_floating_ball_monitor_watcher(app.handle().clone());
            if let Some(db_state) = app.try_state::<Database>() {
                agent_stealth::start_native_agent_view_read_watcher(
                    app.handle().clone(),
                    db_state.inner().clone(),
                );
                t3code::start_t3_foreground_read_watcher(
                    app.handle().clone(),
                    db_state.inner().clone(),
                );
                mcp_health::start_monitor(app.handle().clone(), db_state.inner().clone());
                agent_stealth::start_stealth_fs_watcher(app.handle().clone());
                agent_stealth::start_auto_hibernate_scheduler(app.handle().clone());
                telemetry::start_telemetry_watcher_and_prewarm(
                    db_state.inner().clone(),
                    Some(app.handle().clone()),
                );
                discovery::start_project_discovery_watcher(
                    db_state.inner().clone(),
                    app.handle().clone(),
                );
                digest::start_daily_digest_scheduler(
                    db_state.inner().clone(),
                    app.handle().clone(),
                );
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "spotlight" {
                match event {
                    WindowEvent::Focused(false) => {
                        let _ = window.hide();
                    }
                    WindowEvent::CloseRequested { api, .. }
                        if !ALLOW_EXIT.load(Ordering::SeqCst) =>
                    {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                    _ => {}
                }
                return;
            }
            if window.label() != "main" {
                return;
            }
            match event {
                WindowEvent::Focused(_) | WindowEvent::Resized(_) => {
                    emit_main_window_visibility(window.app_handle());
                    if matches!(event, WindowEvent::Resized(_)) {
                        let is_max = window.is_maximized().unwrap_or(false);
                        let _ = window.app_handle().emit("main-window-maximized", is_max);
                    }
                }
                WindowEvent::CloseRequested { api, .. } => {
                    let app = window.app_handle();
                    if let Some(wv) = app.get_webview_window("main") {
                        persist_window_geometry(app, &wv);
                    }
                    let close_to_tray = app
                        .try_state::<Database>()
                        .and_then(|db| db.get_settings().ok())
                        .map(|s| s.close_to_tray)
                        .unwrap_or(true);
                    if close_to_tray && !ALLOW_EXIT.load(Ordering::SeqCst) {
                        api.prevent_close();
                        let _ = window.hide();
                        emit_main_window_visibility(app);
                    } else {
                        if let Some(fb) = app.get_webview_window("floating-ball") {
                            let _ = fb.close();
                        }
                        if let Some(sp) = app.get_webview_window("spotlight") {
                            let _ = sp.close();
                        }
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_projects_fast,
            commands::scan_all_projects,
            commands::cancel_scan_all_projects,
            commands::refresh_project_view,
            commands::get_project_detail,
            commands::create_project_scaffold,
            commands::add_manual_project,
            commands::batch_add_manual_projects,
            commands::list_child_directories,
            commands::list_unmanaged_agent_view_dirs,
            commands::list_unmanaged_session_dirs,
            commands::get_global_digest,
            commands::run_batch_command_on_projects,
            commands::update_project,
            commands::relocate_project,
            commands::delete_project,
            commands::remove_project_from_manager,
            commands::inspect_project_dirs,
            commands::clean_project_residue,
            commands::list_scan_roots,
            commands::add_scan_root,
            commands::toggle_scan_root,
            commands::delete_scan_root,
            commands::list_ignored_directories,
            commands::unignore_directory,
            commands::add_progress_entry,
            commands::update_progress_entry,
            commands::delete_progress_entry,
            commands::list_global_change_items,
            commands::create_change_item,
            commands::update_change_item,
            commands::batch_mark_in_progress,
            commands::batch_mark_done,
            commands::reorder_projects,
            commands::delete_change_item,
            commands::restore_change_item,
            commands::reorder_change_items,
            commands::promote_change_item_to_next,
            commands::list_project_open_changes,
            commands::read_planning_artifact,
            commands::open_in_explorer,
            commands::open_in_editor,
            commands::open_in_terminal,
            commands::open_claude_init_terminal,
            commands::open_claude_continue_terminal,
            commands::run_git_init,
            commands::open_url_in_browser,
            commands::run_git_push,
            commands::create_github_repo,
            commands::create_git_tag,
            commands::archive_release_artifact,
            commands::trash_release_artifacts,
            commands::ensure_release_gitignore,
            commands::sync_release_policy_to_project_claude_md,
            commands::remove_release_policy_from_project_claude_md,
            commands::migrate_claude_md_to_agents_md,
            commands::delete_merged_branches,
            commands::mark_project_reviewed,
            commands::mark_project_init_checked,
            commands::set_worktree_bg_isolation_none,
            commands::remove_worktree_bg_isolation,
            commands::run_command_in_terminal,
            commands::start_codegraph_job,
            commands::batch_update_stage,
            commands::batch_update_priority,
            commands::batch_update_group,
            commands::rename_project_group,
            commands::batch_set_bg_isolation_none,
            commands::start_batch_codegraph_job,
            commands::get_project_ai_profile,
            commands::set_project_disabled_mcp_servers,
            commands::upsert_project_mcp_server,
            commands::remove_project_mcp_server,
            commands::toggle_project_mcpjson_server,
            commands::enable_dormant_mcps_for_project,
            commands::remove_local_project_mcps,
            commands::set_project_plugin_enabled,
            commands::clear_project_plugin_override,
            commands::update_project_behavior_settings,
            commands::import_global_item,
            commands::remove_project_item,
            commands::set_project_skill_overrides,
            commands::clear_project_skill_override,
            commands::set_skill_custom_tags,
            commands::list_marketplace_plugins,
            commands::install_project_plugin,
            commands::add_plugin_marketplace,
            commands::update_plugin_marketplaces,
            commands::update_project_plugin,
            commands::uninstall_project_plugin,
            commands::read_ai_markdown_preview,
            commands::list_global_ai_presets,
            commands::batch_apply_ai_preset,
            commands::list_external_local_skills,
            commands::enable_external_skill_for_project,
            commands::sync_project_skill_from_source,
            commands::search_online_skills,
            commands::install_online_skill_to_project,
            commands::list_ai_presets,
            commands::save_ai_preset,
            commands::delete_ai_preset,
            commands::preview_apply_ai_preset,
            commands::apply_ai_preset,
            commands::create_project_agent,
            commands::create_project_workflow,
            commands::create_project_rule,
            commands::create_project_local_md,
            commands::remove_project_rule,
            commands::get_project_docs_and_memory,
            commands::read_memory_file,
            commands::get_settings,
            commands::save_settings,
            commands::get_autostart_status,
            commands::repair_autostart,
            commands::list_backup_snapshots,
            commands::create_backup_snapshot,
            commands::restore_backup_snapshot,
            commands::export_backup_to_file,
            commands::import_backup_from_file,
            commands::get_git_workflow,
            commands::git_commit_changes,
            commands::git_create_branch,
            commands::git_switch_branch,
            commands::git_merge_branch,
            commands::git_abort_merge,
            commands::git_pull_rebase,
            commands::git_stash_push,
            commands::git_stash_pop,
            commands::git_stash_drop,
            commands::get_github_repo_visibility,
            commands::set_github_repo_visibility,
            commands::generate_period_report,
            commands::get_token_usage_range,
            commands::get_token_usage_series,
            commands::get_token_session_leaderboard,
            commands::get_token_cache_stats,
            commands::clear_token_usage_cache,
            commands::open_app_data_dir,
            commands::write_text_file,
            commands::get_agent_stealth_overview,
            commands::mark_agent_sessions_read,
            commands::mark_all_agent_sessions_read,
            commands::update_agent_stealth_config,
            commands::hide_agent_sessions,
            commands::restore_agent_sessions,
            commands::hide_project_agent_sessions,
            commands::restore_project_agent_sessions,
            commands::batch_add_protected_projects,
            commands::set_agent_session_pins,
            commands::unpin_stopped_agent_sessions,
            commands::prune_orphan_agent_pins,
            commands::set_agent_session_protection,
            commands::toggle_global_agent_stealth,
            commands::preview_smart_hide_stale_sessions,
            commands::smart_hide_stale_agent_sessions,
            commands::set_agent_session_note,
            commands::prune_hidden_agent_vault,
            commands::list_deleted_agent_sessions,
            commands::restore_deleted_agent_sessions,
            commands::inspect_jobs_tmp_cache,
            commands::clean_jobs_tmp_cache,
            commands::hibernate_idle_agent_sessions,
            commands::hibernate_project_idle_agent_sessions,
            commands::hibernate_agent_session,
            commands::cancel_session_search,
            commands::search_claude_sessions,
            commands::rebuild_session_search_index,
            commands::scan_skill_security,
            commands::open_claude_resume_terminal,
            commands::open_claude_attach_terminal,
            commands::open_claude_session_smart,
            commands::open_claude_resume_picker_terminal,
            commands::open_claude_with_prompt_terminal,
            commands::launch_claude_background_task,
            commands::toggle_main_window_cmd,
            commands::is_main_window_visible,
            commands::get_spotlight_shortcut_status,
            commands::open_spotlight_window,
            commands::hide_spotlight_window,
            commands::spotlight_dispatch_main_action,
            commands::begin_floating_ball_drag,
            commands::move_floating_ball_by,
            commands::end_floating_ball_drag,
            commands::set_floating_ball_expanded,
            commands::send_desktop_notification,
            commands::get_floating_ball_edge,
            commands::show_floating_ball_menu,
            commands::get_floating_ball_display_mode,
            commands::get_floating_ball_two_line,
            commands::get_floating_ball_max_items,
            commands::extract_session_summary,
            commands::get_claude_trust_overview,
            commands::trust_claude_directories,
            commands::trust_all_managed_claude_directories,
            commands::get_agy_cli_status,
            commands::open_agy_init_terminal,
            commands::open_agy_continue_terminal,
            commands::open_agy_resume_terminal,
            commands::open_agy_with_prompt_terminal,
            commands::open_agy_login_terminal,
            commands::launch_agy_background_task,
            commands::get_agy_trust_overview,
            commands::trust_agy_directories,
            commands::trust_all_managed_agy_directories,
            commands::set_agy_session_pin,
            commands::set_agy_session_note,
            commands::compact_agy_conversation,
            commands::clean_agy_conversations,
            commands::get_project_agy_profile,
            commands::create_agy_rule_file,
            commands::remove_agy_rule_file,
            commands::import_skill_to_agy_project,
            commands::remove_agy_project_skill,
            commands::upsert_agy_mcp_server,
            commands::remove_agy_mcp_server,
            commands::toggle_agy_mcp_server,
            commands::sync_claude_skills_to_agy,
            commands::migrate_legacy_agy_project_mcps,
            commands::sync_selected_claude_mcps_to_agy,
            commands::toggle_agy_global_skill_exclude,
            commands::add_agy_skills_manifest_entry,
            commands::remove_agy_skills_manifest_entry,
            commands::toggle_agy_plugin_config,
            commands::toggle_agy_hook,
            commands::create_agy_hook_template,
            commands::remove_agy_hook,
            commands::enable_cc_switch_mcps_for_agy,
            commands::list_agy_external_local_skills,
            commands::list_cc_switch_curated_skills,
            commands::install_local_skill_for_agy,
            commands::install_online_skill_for_agy,
            commands::list_agy_marketplace_plugins,
            commands::install_agy_marketplace_plugin,
            commands::run_agy_plugin_action,
            commands::get_agy_usage,
            commands::get_t3_cli_status,
            commands::open_t3_project,
            commands::list_t3_project_threads,
            commands::start_t3_thread,
            commands::get_t3_overview,
            commands::launch_t3_app,
            commands::cancel_t3_batch_operation,
            commands::run_t3_thread_batch,
            commands::run_t3_batch_start_threads,
            commands::run_t3_project_batch,
            commands::run_t3_import_projects,
            commands::scan_t3_worktrees,
            commands::clean_t3_worktrees,
            commands::scan_external_sessions_for_t3,
            commands::plan_t3_session_migration,
            commands::execute_t3_session_migration,
            commands::get_t3_thread_preview,
            commands::scan_t3_native_import_candidates,
            commands::run_t3_native_project_import,
            commands::search_t3_messages,
            commands::export_t3_threads_markdown,
            commands::extract_t3_thread_summary,
            commands::get_t3_context_alert_watermarks,
            commands::save_t3_context_alert_watermarks,
            commands::get_t3_floating_ball_snapshot,
            commands::focus_t3_app_window,
            commands::floating_ball_open_t3_thread_preview,
            commands::floating_ball_open_session_progress,
            commands::get_floating_ball_show_t3,
            commands::open_t3_dispatch_window,
            commands::hide_t3_dispatch_window,
            commands::set_t3_dispatch_always_on_top,
            commands::get_t3_dispatch_always_on_top,
            commands::consume_t3_dispatch_pending_focus,
            commands::get_t3_dispatch_state,
            commands::save_t3_dispatch_state,
            commands::list_t3_project_activity_map,
            commands::list_unmanaged_t3_projects,
            commands::adopt_t3_projects_as_active,
            commands::sync_project_to_sessions,
            commands::sync_projects_batch_to_sessions,
            commands::sync_all_projects_to_sessions,
            commands::pull_t3_state_to_projects,
            commands::get_codex_cli_status,
            commands::open_codex_init_terminal,
            commands::open_codex_continue_terminal,
            commands::open_codex_resume_terminal,
            commands::open_codex_with_prompt_terminal,
            commands::launch_codex_background_task,
            commands::open_codex_app,
            commands::list_codex_sessions_cmd,
            commands::archive_codex_session_cmd,
            commands::apply_archive_action,
            commands::retry_pending_archives,
            commands::extract_codex_session_summary,
            commands::get_project_codex_profile,
            commands::trust_codex_directories,
            commands::get_codex_trust_overview,
            commands::trust_all_managed_codex_directories,
            commands::update_codex_behavior,
            commands::codex_mcp_health,
            commands::mcp_monitor_status,
            commands::probe_codex_mcps,
            commands::toggle_codex_mcp_server,
            commands::remove_codex_mcp_server,
            commands::sync_selected_claude_mcps_to_codex,
            commands::get_cli_toolbox_overview,
            commands::set_project_companion_cli,
            commands::probe_cli_help,
            commands::read_cli_skill_doc,
            commands::batch_reinstall_companion_clis,
            commands::sync_cli_skill_to_engines,
            commands::get_global_ai_assets_inventory,
            commands::get_cached_ai_update_radar,
            commands::check_ai_asset_updates,
            commands::update_claude_plugin_marketplace,
            commands::update_claude_plugin,
            commands::get_asset_governance_snapshot,
            commands::refresh_asset_usage_stats,
            commands::set_asset_governance_meta,
            commands::set_global_skill_engines,
            commands::set_global_mcp_engines,
            commands::trash_global_skills,
            commands::trash_global_mcps,
            commands::restore_trashed_asset,
            commands::purge_trashed_assets,
            commands::get_rankings_snapshot,
            commands::set_project_value_tier,
            commands::get_telemetry_status,
            commands::rebuild_telemetry,
            commands::ensure_telemetry_fresh,
            commands::list_retro_archives,
            commands::save_retro_archive,
            commands::toggle_retro_flag,
            commands::delete_retro_archive,
            commands::get_showcase_snapshot,
            commands::upsert_showcase_override,
            commands::set_showcase_cover,
            commands::add_showcase_milestone,
            commands::delete_showcase_milestone,
            commands::list_bookmarks,
            commands::upsert_bookmark,
            commands::remove_bookmark,
        ])
        .run(tauri::generate_context!())
        .expect("error while running AI 项目管理器");
}

#[cfg(all(test, windows, target_env = "msvc"))]
#[used]
#[link_section = ".drectve"]
static TEST_COMCTL6_LINKER_DIRECTIVE: [u8; 169] = *b" /MANIFESTDEPENDENCY:\"type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'\" \0";

#[cfg(test)]
mod window_geometry_tests {
    use super::*;

    #[test]
    fn restores_valid_geometry_on_matching_monitor() {
        let geom = WindowGeometry {
            width: 1400,
            height: 900,
            x: 120,
            y: 80,
            maximized: false,
        };
        let monitors = vec![(0, 0, 1920, 1080)];
        assert_eq!(
            resolve_restored_window_geometry(&geom, &monitors),
            Some((120, 80, 1400, 900))
        );
    }

    #[test]
    fn rejects_offscreen_geometry_after_external_monitor_unplug() {
        let geom = WindowGeometry {
            width: 1400,
            height: 900,
            x: 2400,
            y: 120,
            maximized: false,
        };
        let monitors = vec![(0, 0, 1920, 1080)];
        assert_eq!(resolve_restored_window_geometry(&geom, &monitors), None);
    }

    #[test]
    fn clamps_oversized_window_to_current_monitor() {
        let geom = WindowGeometry {
            width: 2400,
            height: 1500,
            x: 200,
            y: 100,
            maximized: false,
        };
        let monitors = vec![(0, 0, 1920, 1080)];
        assert_eq!(
            resolve_restored_window_geometry(&geom, &monitors),
            Some((0, 0, 1920, 1080))
        );
    }

    #[test]
    fn normalizes_and_parses_spotlight_shortcuts() {
        assert_eq!(normalize_spotlight_shortcut_label("alt+space"), "Alt+Space");
        assert_eq!(
            normalize_spotlight_shortcut_label("Ctrl+Shift+Space"),
            "Ctrl+Shift+Space"
        );
        assert_eq!(
            normalize_spotlight_shortcut_label("unknown"),
            "Alt+Space"
        );
        assert_eq!(
            parse_spotlight_shortcut("Alt+Shift+Space"),
            Shortcut::new(Some(Modifiers::ALT | Modifiers::SHIFT), Code::Space)
        );
    }

    fn sample_three_monitors() -> Vec<MonitorRect> {
        vec![
            MonitorRect {
                name: Some(r"\\.\DISPLAY1".to_string()),
                x: 0,
                y: 0,
                width: 2560,
                height: 1600,
                scale: 1.5,
                is_primary: true,
            },
            MonitorRect {
                name: Some(r"\\.\DISPLAY2".to_string()),
                x: 2570,
                y: -1292,
                width: 2560,
                height: 1440,
                scale: 1.25,
                is_primary: false,
            },
            MonitorRect {
                name: Some(r"\\.\DISPLAY3".to_string()),
                x: 2560,
                y: 148,
                width: 2560,
                height: 1440,
                scale: 1.25,
                is_primary: false,
            },
        ]
    }

    #[test]
    fn floating_ball_anchored_monitor_stays_pinned_and_recovers_after_unplug() {
        let all = sample_three_monitors();
        let saved_d2 = FloatingBallPosition {
            x: 4700,
            y: -600,
            edge: "free".to_string(),
            monitor_name: Some(r"\\.\DISPLAY2".to_string()),
            monitor_bounds: Some((2570, -1292, 2560, 1440)),
        };

        // 1. All monitors attached -> stays pinned on DISPLAY2 (never pulled back to primary)
        let (m, fb) = resolve_anchored_monitor(Some(&saved_d2), &all).unwrap();
        assert_eq!(m.name.as_deref(), Some(r"\\.\DISPLAY2"));
        assert!(!fb);

        // 2. DISPLAY2 unplugged -> temporary fallback to primary DISPLAY1 + proportional anchor mapping
        let without_d2 = vec![all[0].clone(), all[2].clone()];
        let (m_fb, is_fb) = resolve_anchored_monitor(Some(&saved_d2), &without_d2).unwrap();
        assert_eq!(m_fb.name.as_deref(), Some(r"\\.\DISPLAY1"));
        assert!(is_fb);
        let (mx, my) = map_fallback_anchor(&saved_d2, &m_fb);
        assert!(mx.unwrap() > 1800 && mx.unwrap() < 2560);
        assert!(my.unwrap() > 500 && my.unwrap() < 1100);

        // 3. DISPLAY2 reconnects -> automatically resolves back to DISPLAY2
        let (m_back, is_fb_back) = resolve_anchored_monitor(Some(&saved_d2), &all).unwrap();
        assert_eq!(m_back.name.as_deref(), Some(r"\\.\DISPLAY2"));
        assert!(!is_fb_back);

        // 4. Legacy DB record without monitor_name/monitor_bounds still deserializes and infers monitor
        let legacy: FloatingBallPosition =
            serde_json::from_str(r#"{"x":4800,"y":600,"edge":"free"}"#).unwrap();
        assert!(legacy.monitor_name.is_none());
        let (m_leg, fb_leg) = resolve_anchored_monitor(Some(&legacy), &all).unwrap();
        assert_eq!(m_leg.name.as_deref(), Some(r"\\.\DISPLAY3"));
        assert!(!fb_leg);
    }

    #[test]
    fn floating_ball_inner_seams_tighten_snap_while_outer_edges_keep_32px() {
        let all = sample_three_monitors();
        assert_eq!(monitor_inner_seams(&all[0], &all), (false, true, false));
        assert_eq!(monitor_inner_seams(&all[1], &all), (true, false, false));
        assert_eq!(monitor_inner_seams(&all[2], &all), (true, false, true));

        // DISPLAY1 (scale 1.5): outer left snaps at 36px (24 logical px <= 32)
        assert_eq!(
            detect_snap_edge_for_monitor(&all[0], &all, 36, 500, 276),
            "left"
        );
        // DISPLAY1 inner right seam (2560): 36px from right (24 logical px > 12) stays "free"
        assert_eq!(
            detect_snap_edge_for_monitor(&all[0], &all, 2560 - 276 - 36, 500, 276),
            "free"
        );
        // DISPLAY1 inner right seam: 12px from right (8 logical px <= 12) snaps "right"
        assert_eq!(
            detect_snap_edge_for_monitor(&all[0], &all, 2560 - 276 - 12, 500, 276),
            "right"
        );
        // DISPLAY3 inner top seam (y=148, scale 1.25): 24px below seam (>15px) stays "free"
        assert_eq!(
            detect_snap_edge_for_monitor(&all[2], &all, 3200, 148 + 24, 230),
            "free"
        );
    }

    #[test]
    fn floating_ball_drop_monitor_prefers_cursor_across_mixed_dpi_seams() {
        let all = sample_three_monitors();
        // Window center still on DISPLAY1, cursor already crossed into DISPLAY3 -> lands on DISPLAY3
        let chosen = resolve_drop_monitor(Some((2600, 500)), (2500, 500), &all).unwrap();
        assert_eq!(chosen.name.as_deref(), Some(r"\\.\DISPLAY3"));
    }
}
