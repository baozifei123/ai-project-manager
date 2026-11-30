pub mod actions;
pub mod agent_stealth;
pub mod claude_config;
mod commands;
pub mod db;
pub mod git_ops;
pub mod models;
pub mod scanner;
pub mod token_usage;
pub mod token_usage_range;
pub mod token_usage_series;

use db::Database;
use models::WindowGeometry;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, PhysicalPosition, PhysicalSize, WindowEvent};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

pub struct AppPaths {
    pub db_path: PathBuf,
}

pub struct StealthTrayMenuItem {
    pub item: MenuItem<tauri::Wry>,
}

static ALLOW_EXIT: AtomicBool = AtomicBool::new(false);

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

pub fn refresh_tray_stealth_label(app: &tauri::AppHandle, hidden_count: usize) {
    if let Some(state) = app.try_state::<StealthTrayMenuItem>() {
        let label = if hidden_count > 0 {
            format!("恢复已隐身会话 ({hidden_count} 条 · Alt+Shift+H)")
        } else {
            "开启一键隐身 (Alt+Shift+H)".to_string()
        };
        let _ = state.item.set_text(label);
    }
}

fn trigger_stealth_toggle_async(app: tauri::AppHandle) {
    std::thread::spawn(move || match agent_stealth::toggle_global_stealth() {
        Ok(report) => {
            refresh_tray_stealth_label(&app, report.hidden_count);
            let _ = app.emit("agent-stealth-changed", &report);
        }
        Err(err) => {
            let _ = app.emit("agent-stealth-error", err);
        }
    });
}

fn show_and_focus_main(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn toggle_main_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let visible = win.is_visible().unwrap_or(false);
        let minimized = win.is_minimized().unwrap_or(false);
        let focused = win.is_focused().unwrap_or(false);
        if visible && !minimized && focused {
            let _ = win.hide();
        } else {
            show_and_focus_main(app);
        }
    }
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
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_and_focus_main(app);
        }))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        if *shortcut == stealth_boss_shortcut() {
                            trigger_stealth_toggle_async(app.clone());
                        } else {
                            toggle_main_window(app);
                        }
                    }
                })
                .build(),
        )
        .setup(|app| {
            let app_data_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("无法获取应用数据目录: {e}"))?;
            let db_path = app_data_dir.join("data.db");
            let database = Database::open(&db_path)?;
            let _ = database.seed_default_scan_root_if_empty("E:\\code");
            let initial_settings = database.get_settings().unwrap_or_default();

            // Restore window geometry if valid
            if let Some(geom) = database.get_window_geometry() {
                if let Some(win) = app.get_webview_window("main") {
                    if geom.width >= 800
                        && geom.height >= 500
                        && geom.width <= 7680
                        && geom.height <= 4320
                    {
                        let _ = win.set_size(PhysicalSize::new(geom.width, geom.height));
                    }
                    if geom.x >= -1920 && geom.x <= 7680 && geom.y >= -1080 && geom.y <= 4320 {
                        let _ = win.set_position(PhysicalPosition::new(geom.x, geom.y));
                    }
                    if geom.maximized {
                        let _ = win.maximize();
                    }
                }
            }

            app.manage(AppPaths { db_path });
            app.manage(database);

            // Build system tray
            let initial_hidden = agent_stealth::inspect_agent_stealth_state()
                .map(|ov| ov.hidden_count)
                .unwrap_or(0);
            let stealth_label = if initial_hidden > 0 {
                format!("恢复已隐身会话 ({initial_hidden} 条 · Alt+Shift+H)")
            } else {
                "开启一键隐身 (Alt+Shift+H)".to_string()
            };

            let show_item = MenuItem::with_id(app, "show", "打开主界面", true, None::<&str>)?;
            let refresh_item =
                MenuItem::with_id(app, "refresh", "刷新工程状态", true, None::<&str>)?;
            let stealth_item =
                MenuItem::with_id(app, "toggle-stealth", &stealth_label, true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出程序", true, None::<&str>)?;
            let tray_menu = Menu::with_items(
                app,
                &[&show_item, &refresh_item, &stealth_item, &sep, &quit_item],
            )?;

            app.manage(StealthTrayMenuItem {
                item: stealth_item.clone(),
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
                    "quit" => {
                        if let Some(win) = app.get_webview_window("main") {
                            persist_window_geometry(app, &win);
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

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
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
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_projects_fast,
            commands::scan_all_projects,
            commands::refresh_project_view,
            commands::get_project_detail,
            commands::create_project_scaffold,
            commands::add_manual_project,
            commands::batch_add_manual_projects,
            commands::list_child_directories,
            commands::list_unmanaged_agent_view_dirs,
            commands::update_project,
            commands::relocate_project,
            commands::ignore_project,
            commands::delete_project,
            commands::remove_project_from_manager,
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
            commands::sync_manifest_versions,
            commands::archive_release_artifact,
            commands::trash_release_artifacts,
            commands::ensure_release_gitignore,
            commands::sync_release_policy_to_project_claude_md,
            commands::remove_release_policy_from_project_claude_md,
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
            commands::batch_update_hidden,
            commands::rename_project_group,
            commands::batch_set_bg_isolation_none,
            commands::start_batch_codegraph_job,
            commands::get_project_ai_profile,
            commands::list_global_skills,
            commands::import_global_skill,
            commands::remove_project_skill,
            commands::set_project_disabled_mcp_servers,
            commands::upsert_project_mcp_server,
            commands::remove_project_mcp_server,
            commands::toggle_project_mcpjson_server,
            commands::set_project_plugin_enabled,
            commands::clear_project_plugin_override,
            commands::update_project_behavior_settings,
            commands::import_global_item,
            commands::remove_project_item,
            commands::create_project_agent,
            commands::create_project_workflow,
            commands::create_project_rule,
            commands::create_project_local_md,
            commands::remove_project_rule,
            commands::get_project_docs_and_memory,
            commands::read_memory_file,
            commands::get_self_mcp_status,
            commands::register_self_mcp_server,
            commands::get_settings,
            commands::save_settings,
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
            commands::get_token_usage_overview,
            commands::get_token_usage_range,
            commands::get_token_usage_series,
            commands::get_token_cache_stats,
            commands::clear_token_usage_cache,
            commands::open_app_data_dir,
            commands::write_text_file,
            commands::get_agent_stealth_overview,
            commands::update_agent_stealth_config,
            commands::hide_agent_sessions,
            commands::restore_agent_sessions,
            commands::hide_project_agent_sessions,
            commands::restore_project_agent_sessions,
            commands::batch_hide_project_agent_sessions,
            commands::batch_restore_project_agent_sessions,
            commands::batch_add_protected_projects,
            commands::set_agent_session_pins,
            commands::set_agent_session_protection,
            commands::toggle_global_agent_stealth,
            commands::preview_smart_hide_stale_sessions,
            commands::smart_hide_stale_agent_sessions,
            commands::set_agent_session_note,
            commands::prune_hidden_agent_vault,
            commands::open_claude_resume_terminal,
            commands::open_claude_resume_picker_terminal,
            commands::open_claude_with_prompt_terminal,
        ])
        .run(tauri::generate_context!())
        .expect("error while running AI 项目管理器");
}
