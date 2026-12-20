use super::{cc_flags, codex, inspect, installed_root, t3code, Report};
use crate::db::Database;
use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::{
    path::{Path, PathBuf},
    sync::{mpsc, Mutex},
    time::{Duration, Instant},
};
use tauri::Emitter;

const INTERVAL: Duration = Duration::from_secs(30 * 60);
const POLL: Duration = Duration::from_secs(30);
static LATEST: Mutex<Option<Notice>> = Mutex::new(None);

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Notice {
    pub problems: Vec<String>,
    pub repaired: usize,
    pub checked_at: i64,
}
pub fn latest() -> Option<Notice> {
    LATEST.lock().ok()?.clone()
}

fn watch_path(p: &Path) -> bool {
    matches!(
        p.file_name().and_then(|f| f.to_str()),
        Some("config.toml" | "settings.json" | ".mcp.json")
    )
}

fn run(home: &Path, t3: &Path, cc: Option<&Path>, root: Option<&Path>) -> Result<Report, String> {
    let _lock = codex::config_lock().lock().map_err(|_| "配置锁不可用")?;
    let result = inspect(home, t3, cc, root, true)?;
    if result.applied == 0 {
        return Ok(result);
    }
    crate::ai_registry::invalidate_all_ai_config_caches();
    let mut after = inspect(home, t3, cc, root, false)?;
    after.applied = result.applied;
    Ok(after)
}

fn notice(result: Result<Report, String>) -> Notice {
    let (mut problems, repaired) = match result {
        Ok(report) => {
            let mut messages = report.warnings;
            for row in report.rows {
                if !row.issues.is_empty() {
                    messages.push(format!(
                        "{} · {} · {}",
                        row.name,
                        row.source,
                        row.issues.join("，")
                    ));
                }
            }
            (messages, report.applied)
        }
        Err(_) => (
            vec!["MCP 配置检查或路径更新失败，请打开体检查看详情".into()],
            0,
        ),
    };
    problems.sort();
    problems.dedup();
    Notice {
        problems,
        repaired,
        checked_at: chrono::Utc::now().timestamp_millis(),
    }
}

fn update(last: &mut Option<Notice>, next: Notice) -> bool {
    let changed = last
        .as_ref()
        .is_none_or(|prev| prev.problems != next.problems)
        || next.repaired > 0;
    // The write itself generates file events. Keep the successful repair visible.
    if changed {
        *last = Some(next);
    }
    changed
}

fn t3_path(db: &Database) -> PathBuf {
    let setting = db.get_settings().ok().map(|s| s.t3code_home_path);
    t3code::resolve_t3_home(setting.as_deref())
}

pub fn start_monitor(app: tauri::AppHandle, db: Database) {
    std::thread::spawn(move || {
        let home = codex::codex_home_dir();
        let cc = dirs::home_dir().map(|h| h.join(".cc-switch/cc-switch.db"));
        let mut t3 = t3_path(&db);
        let (tx, rx) = mpsc::sync_channel(1);
        let _keep_alive = tx.clone();
        let mut watcher = RecommendedWatcher::new(
            move |res: notify::Result<Event>| {
                if let Ok(e) = res {
                    if !e.kind.is_access() && e.paths.iter().any(|p| watch_path(p)) {
                        let _ = tx.try_send(());
                    }
                }
            },
            Config::default(),
        )
        .ok();
        let mut watched = Vec::new();
        let mut last_root = None;
        let mut last_flags = None;
        let mut last_check = None;
        let mut dirty = true;
        loop {
            let next_t3 = t3_path(&db);
            if t3 != next_t3 {
                t3 = next_t3;
                dirty = true;
            }
            if let Some(w) = watcher.as_mut() {
                for (dir, mode) in [
                    (home.clone(), RecursiveMode::NonRecursive),
                    (home.join("plugins/cache"), RecursiveMode::Recursive),
                    (t3.join("userdata"), RecursiveMode::NonRecursive),
                ] {
                    if !watched.contains(&dir) && dir.is_dir() && w.watch(&dir, mode).is_ok() {
                        watched.push(dir);
                        dirty = true;
                    }
                }
            }
            // Poll the registered AppX identity and only the CC Switch enable flags.
            // Watching every SQLite WAL write would trigger checks for unrelated traffic.
            let root = installed_root();
            let flags = cc
                .as_deref()
                .filter(|p| p.is_file())
                .map(|p| cc_flags(p).ok());
            if dirty
                || root != last_root
                || flags != last_flags
                || last_check.is_none_or(|t: Instant| t.elapsed() >= INTERVAL)
            {
                let next = notice(run(&home, &t3, cc.as_deref(), root.as_deref()));
                if LATEST
                    .lock()
                    .is_ok_and(|mut last| update(&mut last, next.clone()))
                {
                    let _ = app.emit("mcp-monitor-changed", next);
                }
                last_root = root;
                last_flags = flags;
                last_check = Some(Instant::now());
            }
            dirty = rx.recv_timeout(POLL).is_ok();
            if dirty {
                // Coalesce atomic renames and bursts of manager writes.
                std::thread::sleep(Duration::from_secs(2));
                let _ = rx.try_recv();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn repeated_identical_events_are_quiet_until_recovery() {
        let mut last = None;
        let issue = notice(Err("never show private details".into()));
        assert!(update(&mut last, issue.clone()));
        assert!(!update(&mut last, issue.clone()));
        assert!(update(&mut last, notice(Ok(Report::default()))));
        assert!(update(&mut last, issue));
        assert!(!serde_json::to_string(&last)
            .unwrap()
            .contains("private details"));
        assert!(watch_path(Path::new("plugins/1/.mcp.json")));
        assert!(!watch_path(Path::new("config.toml.ai-pm.bak")));
    }
    #[test]
    fn auto_repair_leaves_switches_and_t3_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path();
        let old =
            base.join("WindowsApps/OpenAI.Codex_1_x64__2p2nqsd0c76g0/app/resources/node_repl.exe");
        let root = base.join("WindowsApps/OpenAI.Codex_2_x64__2p2nqsd0c76g0");
        std::fs::create_dir_all(root.join("app/resources")).unwrap();
        std::fs::create_dir_all(base.join("userdata")).unwrap();
        let settings = base.join("userdata/settings.json");
        let t3 = r#"{"mcpServers":{"ai-project-manager":{"command":"ai-pm-mcp.exe"}}}"#;
        std::fs::write(&settings, t3).unwrap();
        let raw = format!(
            "[mcp_servers.node_repl]\ncommand='{}'\nenabled=false\n",
            old.display()
        );
        std::fs::write(base.join("config.toml"), &raw).unwrap();
        let scan = || run(base, base, None, Some(&root)).unwrap();
        assert_eq!(scan().applied, 0);
        std::fs::write(root.join("app/resources/node_repl.exe"), "stub").unwrap();
        let next = notice(Ok(scan()));
        assert_eq!(next.repaired, 1);
        assert_eq!(next.problems.len(), 1);
        assert_eq!(scan().applied, 0);
        assert_eq!(std::fs::read_to_string(settings).unwrap(), t3);
        assert_eq!(
            std::fs::read_to_string(base.join("config.toml.ai-pm.bak")).unwrap(),
            raw
        );
        assert!(std::fs::read_to_string(base.join("config.toml"))
            .unwrap()
            .contains("enabled=false"));
    }
}
