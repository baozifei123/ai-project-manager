//! One serialized projection owns native/hosted identity. Only the ball receives
//! session payloads. The full history tab receives a list of invalidated domains.
use crate::{agent_stealth, codex, db::Database, models::path_key, orca, t3code};
use serde::Serialize;
use std::{
    collections::HashSet,
    sync::{mpsc, Mutex},
    time::{Duration, Instant},
};
use tauri::{Emitter, Listener, Manager};

#[derive(Default)]
struct Ownership {
    native: HashSet<String>,
    linked: Vec<String>,
    main: Vec<orca::OrcaMainWorktreeFingerprint>,
}
fn norm(s: &str) -> String {
    s.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}
fn ts(s: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(s)
        .map(|v| v.timestamp())
        .unwrap_or(0)
}
impl Ownership {
    fn hosted(
        &self,
        ids: &[&str],
        engine: &str,
        cwd: Option<&str>,
        title: &str,
        updated: i64,
        is_live: bool,
    ) -> bool {
        if ids.iter().any(|s| self.native.contains(&s.to_lowercase())) {
            return true;
        }
        let key = path_key(cwd.unwrap_or_default());
        if key.is_empty() {
            return false;
        }
        if self.linked.iter().any(|p| {
            key == *p
                || key
                    .strip_prefix(p)
                    .is_some_and(|v| v.starts_with(['\\', '/']))
        }) {
            return true;
        }
        if is_live
            && self.main.iter().any(|fp| {
                fp.is_working
                    && fp.sub_agent == engine
                    && path_key(&fp.normalized_cwd) == key
            })
        {
            return true;
        }
        let title = norm(title);
        if updated == 0 || title.chars().count() < 4 {
            return false;
        }
        self.main.iter().any(|fp| {
            fp.sub_agent == engine
                && path_key(&fp.normalized_cwd) == key
                && fp.updated_ts.abs_diff(updated) <= 600
                && [&fp.title, &fp.prompt].iter().any(|s| {
                    let snippet = norm(s);
                    snippet.chars().count() >= 4
                        && (title.contains(&snippet.chars().take(24).collect::<String>())
                            || snippet.contains(&title.chars().take(24).collect::<String>()))
                })
        })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Native {
    id: String,
    session_id: Option<String>,
    short_id: String,
    name: Option<String>,
    cwd: Option<String>,
    state: String,
    is_live: bool,
    is_unread: bool,
    updated_at: Option<String>,
}
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Projection {
    claude: Vec<Native>,
    agy: Vec<Native>,
    hidden_count: usize,
    global_hidden_count: usize,
    t3: Option<t3code::T3FloatingBallSnapshot>,
    orca: Option<orca::OrcaFloatingBallSnapshot>,
    codex: Vec<codex::CodexFloatingBallSession>,
}
#[derive(Default)]
pub(crate) struct EngineRadarStore {
    revision: u64,
    previous: serde_json::Value,
    inputs: Inputs,
}
impl EngineRadarStore {
    fn publish(&mut self, next: serde_json::Value) -> Vec<&'static str> {
        let changed = [
            "claude",
            "agy",
            "t3",
            "orca",
            "codex",
            "hiddenCount",
            "globalHiddenCount",
        ]
        .into_iter()
        .filter(|k| self.previous[*k] != next[*k])
        .collect::<Vec<_>>();
        if !changed.is_empty() {
            self.revision += 1;
            self.previous = next;
        }
        changed
    }
}

#[derive(Default)]
struct Inputs {
    stealth: Option<agent_stealth::AgentStealthOverview>,
    orca: Option<orca::OrcaFloatingBallSnapshot>,
    last_orca_fetch: Option<Instant>,
    codex: Option<codex::CodexFloatingBallSnapshot>,
}

struct RadarWake(Mutex<mpsc::Sender<&'static str>>);

const ORCA_ACTIVE_POLL_INTERVAL: Duration = Duration::from_secs(3);
const ORCA_IDLE_POLL_INTERVAL: Duration = Duration::from_secs(10);
const ORCA_OFFLINE_POLL_INTERVAL: Duration = Duration::from_secs(20);
const ORCA_WINDOW_WAKE_DEBOUNCE: Duration = Duration::from_millis(500);
const ORCA_NATIVE_HINT_DEBOUNCE: Duration = Duration::from_millis(1_500);

fn next_orca_poll_interval(
    enabled_and_visible: bool,
    snap: Option<&orca::OrcaFloatingBallSnapshot>,
) -> Option<Duration> {
    if !enabled_and_visible {
        return None;
    }
    let Some(s) = snap else {
        return Some(ORCA_ACTIVE_POLL_INTERVAL);
    };
    if !s.online {
        return Some(ORCA_OFFLINE_POLL_INTERVAL);
    }
    if s.live_count > 0 {
        Some(ORCA_ACTIVE_POLL_INTERVAL)
    } else {
        Some(ORCA_IDLE_POLL_INTERVAL)
    }
}

fn should_reload_orca(
    dirty: &HashSet<&str>,
    has_cached: bool,
    online: bool,
    since_last_fetch: Option<Duration>,
) -> bool {
    if !has_cached || dirty.is_empty() {
        return true;
    }
    if dirty.iter().any(|v| {
        matches!(
            *v,
            "orca-state-changed"
                | "orca-poll-tick"
                | "unread-watermarks-changed"
                | "settings-changed"
                | "archive-changed"
                | "floating-ball-group-children-changed"
                | "floating-ball-show-orca-changed"
        )
    }) {
        return true;
    }
    if dirty.contains("orca-window-activity") {
        return since_last_fetch.is_none_or(|d| d >= ORCA_WINDOW_WAKE_DEBOUNCE);
    }
    if online
        && (dirty.contains("agent-stealth-changed") || dirty.contains("telemetry-dirty"))
    {
        return since_last_fetch.is_none_or(|d| d >= ORCA_NATIVE_HINT_DEBOUNCE);
    }
    false
}

fn project(
    db: &Database,
    inputs: &mut Inputs,
    dirty: &HashSet<&str>,
) -> Result<Projection, String> {
    let reload = |key: &str| {
        dirty.is_empty()
            || dirty.contains(key)
            || dirty.iter().any(|v| {
                matches!(
                    *v,
                    "settings-changed" | "archive-changed" | "unread-watermarks-changed"
                )
            })
    };
    let settings = db.get_settings()?;
    let enabled = |name: &str| settings.enabled_ai_engines.iter().any(|e| e == name);
    let (baseline, marks) = db.get_unread_watermarks()?;
    let mut out = Projection::default();
    let mut ownership = Ownership::default();
    if enabled("t3") && db.get_floating_ball_show_t3() {
        let home = settings.t3code_home_path.trim();
        if let Ok(mut snap) = t3code::get_t3_floating_ball_snapshot(
            (!home.is_empty()).then_some(home),
            &baseline,
            &marks,
            settings.floating_ball_group_children,
        ) {
            ownership.native.extend(
                std::mem::take(&mut snap.hosted_native_ids)
                    .into_iter()
                    .map(|id| id.to_lowercase()),
            );
            for s in &mut snap.sessions {
                s.hosted_native_ids.clear();
                for child in &mut s.children {
                    child.hosted_native_ids.clear();
                    for descendant in &mut child.children {
                        descendant.hosted_native_ids.clear();
                    }
                }
            }
            out.t3 = Some(snap);
        }
    }
    if enabled("orca") && settings.floating_ball_show_orca {
        let cli = settings.orca_cli_path.trim();
        let cached_online = inputs.orca.as_ref().is_none_or(|s| s.online);
        let since_last = inputs.last_orca_fetch.map(|t| t.elapsed());
        if should_reload_orca(dirty, inputs.orca.is_some(), cached_online, since_last) {
            if dirty.contains("orca-window-activity") {
                orca::invalidate_orca_overview_cache();
            }
            inputs.orca = Some(orca::get_orca_floating_ball_snapshot(
                db,
                (!cli.is_empty()).then_some(cli),
                &db.list_projects()?,
                settings.floating_ball_group_children,
            ));
            inputs.last_orca_fetch = Some(Instant::now());
        }
        let mut snap = inputs.orca.clone().unwrap_or_default();
        ownership.linked = snap
            .linked_worktree_paths
            .drain(..)
            .map(|v| path_key(&v))
            .filter(|v| !v.is_empty())
            .collect();
        ownership.main = std::mem::take(&mut snap.main_worktree_fingerprints);
        out.orca = Some(snap);
    } else {
        inputs.orca = None;
        inputs.last_orca_fetch = None;
    }
    if enabled("claude") || enabled("agy") {
        if inputs.stealth.is_none() || reload("agent-stealth-changed") {
            inputs.stealth =
                agent_stealth::inspect_agent_stealth_state_cached(Duration::from_secs(3)).ok();
        }
        if let Some(mut ov) = inputs.stealth.clone() {
            agent_stealth::apply_unread_watermarks(&mut ov, &baseline, &marks);
            if enabled("claude") {
                out.hidden_count = ov.hidden_count;
                out.global_hidden_count = ov.global_hidden_count;
                for a in ov.visible_agents {
                    if !ownership.hosted(
                        &[&a.id, a.session_id.as_deref().unwrap_or_default()],
                        "claude",
                        a.cwd.as_deref(),
                        a.name.as_deref().unwrap_or_default(),
                        ts(a.updated_at.as_deref().unwrap_or_default()),
                        a.is_live,
                    ) {
                        out.claude.push(Native {
                            id: a.id,
                            session_id: a.session_id,
                            short_id: String::new(),
                            name: a.name,
                            cwd: a.cwd,
                            state: a.state,
                            is_live: a.is_live,
                            is_unread: a.is_unread,
                            updated_at: a.updated_at,
                        });
                    }
                }
            }
            if enabled("agy") {
                for s in ov.agy_sessions {
                    if !s.is_archived
                        && !ownership.hosted(
                            &[&s.id],
                            "agy",
                            s.cwd.as_deref(),
                            &s.name,
                            s.updated_ts.unwrap_or_default(),
                            s.is_live,
                        )
                    {
                        out.agy.push(Native {
                            id: s.id,
                            session_id: None,
                            short_id: s.short_id,
                            name: Some(s.name),
                            cwd: s.cwd,
                            state: s.state,
                            is_live: s.is_live,
                            is_unread: s.is_unread,
                            updated_at: s.updated_at,
                        });
                    }
                }
            }
        }
    }
    if enabled("codex") {
        if inputs.codex.is_none() || reload("telemetry-dirty") {
            inputs.codex = Some(codex::get_codex_floating_ball_snapshot(&baseline, &marks));
        }
        out.codex = inputs
            .codex
            .clone()
            .unwrap_or_default()
            .sessions
            .into_iter()
            .filter(|s| {
                !ownership.hosted(
                    &[&s.id],
                    "codex",
                    s.cwd.as_deref(),
                    &s.title,
                    ts(&s.updated_at),
                    s.is_live,
                )
            })
            .collect();
    }
    Ok(out)
}

pub(crate) fn refresh(app: &tauri::AppHandle) -> Result<serde_json::Value, String> {
    let result = update(app, &HashSet::new())?;
    if let Some(wake) = app.try_state::<RadarWake>() {
        if let Ok(tx) = wake.0.lock() {
            let _ = tx.send("radar-rearm");
        }
    }
    Ok(result)
}

fn update(app: &tauri::AppHandle, dirty: &HashSet<&str>) -> Result<serde_json::Value, String> {
    let state = app.state::<Mutex<EngineRadarStore>>();
    let mut store = state.lock().map_err(|e| e.to_string())?;
    let projection = project(&app.state::<Database>(), &mut store.inputs, dirty)?;
    let changed = store.publish(serde_json::to_value(&projection).map_err(|e| e.to_string())?);
    let mut result = store.previous.clone();
    result["revision"] = store.revision.into();
    drop(store);
    if !changed.is_empty() {
        if changed.contains(&"globalHiddenCount") {
            crate::refresh_tray_stealth_label(app, projection.global_hidden_count);
        }
        if let Some(ball) = visible(app, "floating-ball") {
            let _ = ball.emit_to("floating-ball", "engine-radar", &result);
        }
        if let Some(main) = visible(app, "main") {
            let _ = main.emit_to("main", "radar-domains", changed);
        }
    }
    Ok(result)
}

fn visible(app: &tauri::AppHandle, label: &str) -> Option<tauri::WebviewWindow> {
    app.get_webview_window(label)
        .filter(|w| w.is_visible().unwrap_or(false))
}

fn compute_orca_poll_wait(app: &tauri::AppHandle) -> Option<Duration> {
    let any_visible = visible(app, "floating-ball").is_some() || visible(app, "main").is_some();
    if !any_visible {
        return None;
    }
    let db = app.state::<Database>();
    let settings = db.get_settings().ok()?;
    let orca_enabled = settings.enabled_ai_engines.iter().any(|e| e == "orca")
        && settings.floating_ball_show_orca;
    if !orca_enabled {
        return None;
    }
    let state = app.state::<Mutex<EngineRadarStore>>();
    let store = state.lock().ok()?;
    let interval = next_orca_poll_interval(true, store.inputs.orca.as_ref())?;
    let remaining = store
        .inputs
        .last_orca_fetch
        .map(|t| interval.saturating_sub(t.elapsed()))
        .unwrap_or(interval);
    Some(remaining.max(Duration::from_millis(250)))
}

pub(crate) fn start(app: tauri::AppHandle) {
    app.manage(Mutex::new(EngineRadarStore::default()));
    let (tx, rx) = mpsc::channel();
    app.manage(RadarWake(Mutex::new(tx.clone())));
    for event in [
        "agent-stealth-changed",
        "t3-state-changed",
        "orca-state-changed",
        "orca-window-activity",
        "unread-watermarks-changed",
        "settings-changed",
        "floating-ball-show-t3-changed",
        "floating-ball-group-children-changed",
        "floating-ball-show-orca-changed",
        "archive-changed",
        "telemetry-dirty",
    ] {
        let tx = tx.clone();
        app.listen(event, move |ev| {
            if event != "telemetry-dirty" || ev.payload().contains("\"codex\"") {
                let _ = tx.send(event);
            }
        });
    }
    std::thread::spawn(move || loop {
        let first = match compute_orca_poll_wait(&app) {
            Some(wait) => match rx.recv_timeout(wait) {
                Ok(ev) => ev,
                Err(mpsc::RecvTimeoutError::Timeout) => "orca-poll-tick",
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            },
            None => match rx.recv() {
                Ok(ev) => ev,
                Err(_) => break,
            },
        };
        if first == "radar-rearm" {
            continue;
        }
        let mut dirty = HashSet::from([first]);
        let now = Instant::now();
        while now.elapsed() < Duration::from_secs(1) {
            let Ok(event) = rx.recv_timeout(Duration::from_millis(120)) else {
                break;
            };
            if event != "radar-rearm" {
                dirty.insert(event);
            }
        }
        if visible(&app, "floating-ball").is_some() || visible(&app, "main").is_some() {
            let _ = update(&app, &dirty);
        }
    });
}

#[test]
fn orca_adaptive_poll_and_wake_policy() {
    let live_snap = orca::OrcaFloatingBallSnapshot {
        online: true,
        live_count: 1,
        ..Default::default()
    };
    let idle_snap = orca::OrcaFloatingBallSnapshot {
        online: true,
        live_count: 0,
        ..Default::default()
    };
    let offline_snap = orca::OrcaFloatingBallSnapshot {
        online: false,
        live_count: 0,
        ..Default::default()
    };

    assert_eq!(next_orca_poll_interval(false, Some(&live_snap)), None);
    assert_eq!(
        next_orca_poll_interval(true, None),
        Some(ORCA_ACTIVE_POLL_INTERVAL)
    );
    assert_eq!(
        next_orca_poll_interval(true, Some(&live_snap)),
        Some(ORCA_ACTIVE_POLL_INTERVAL)
    );
    assert_eq!(
        next_orca_poll_interval(true, Some(&idle_snap)),
        Some(ORCA_IDLE_POLL_INTERVAL)
    );
    assert_eq!(
        next_orca_poll_interval(true, Some(&offline_snap)),
        Some(ORCA_OFFLINE_POLL_INTERVAL)
    );

    // Explicit Orca events / poll ticks always reload
    assert!(should_reload_orca(
        &HashSet::from(["orca-poll-tick"]),
        true,
        true,
        Some(Duration::from_millis(10))
    ));
    assert!(should_reload_orca(
        &HashSet::from(["floating-ball-show-orca-changed"]),
        true,
        true,
        Some(Duration::from_millis(10))
    ));
    // Foreground window transition honors 500ms debounce
    assert!(!should_reload_orca(
        &HashSet::from(["orca-window-activity"]),
        true,
        true,
        Some(Duration::from_millis(200))
    ));
    assert!(should_reload_orca(
        &HashSet::from(["orca-window-activity"]),
        true,
        true,
        Some(Duration::from_millis(500))
    ));
    // Native engine writes wake Orca only when online and >= 1.5s elapsed
    assert!(!should_reload_orca(
        &HashSet::from(["agent-stealth-changed"]),
        true,
        true,
        Some(Duration::from_millis(900))
    ));
    assert!(should_reload_orca(
        &HashSet::from(["agent-stealth-changed"]),
        true,
        true,
        Some(Duration::from_millis(1_500))
    ));
    assert!(!should_reload_orca(
        &HashSet::from(["agent-stealth-changed"]),
        true,
        false,
        Some(Duration::from_secs(10))
    ));
    // Unrelated T3 events do not force extra Orca reloads
    assert!(!should_reload_orca(
        &HashSet::from(["t3-state-changed"]),
        true,
        true,
        Some(Duration::from_secs(10))
    ));
}

#[test]
fn ownership_and_monotonic_revision() {
    let ids = Ownership {
        native: HashSet::from(["native".into()]),
        linked: vec![path_key("C:/repo/w")],
        main: vec![
            orca::OrcaMainWorktreeFingerprint {
                normalized_cwd: "C:/repo".into(),
                sub_agent: "claude".into(),
                title: "New   Session".into(),
                updated_ts: 200,
                is_working: false,
                ..Default::default()
            },
            orca::OrcaMainWorktreeFingerprint {
                normalized_cwd: "C:/live-repo".into(),
                sub_agent: "codex".into(),
                title: "".into(),
                updated_ts: 200,
                is_working: true,
                ..Default::default()
            },
        ],
    };
    assert!(ids.hosted(&["NATIVE"], "agy", None, "", 0, false));
    assert!(ids.hosted(&[], "codex", Some("c:/repo/w/child"), "", 0, false));
    assert!(!ids.hosted(&[], "codex", Some("c:/repo/w2"), "", 0, false));
    assert!(ids.hosted(&[], "claude", Some("c:/repo"), "new session title", 800, false));
    assert!(!ids.hosted(&[], "claude", Some("c:/repo"), "new session title", 801, false));
    // Live working Orca session suppresses same-cwd same-engine native live duplicates even without title match.
    assert!(ids.hosted(&[], "codex", Some("c:/live-repo"), "", 0, true));
    assert!(!ids.hosted(&[], "claude", Some("c:/live-repo"), "", 0, true));
    let mut s = EngineRadarStore::default();
    for state in ["working", "working", "done"] {
        s.publish(serde_json::json!({"t3":state}));
    }
    assert_eq!(s.revision, 2);
}

#[test]
fn floating_ball_group_children_defaults_on_and_round_trips() {
    let db = Database::open_in_memory().unwrap();
    let mut settings = db.get_settings().unwrap();
    assert!(settings.floating_ball_group_children);
    settings.floating_ball_group_children = false;
    db.save_settings(&settings).unwrap();
    assert!(!db.get_settings().unwrap().floating_ball_group_children);
    let mut old = serde_json::to_value(settings).unwrap();
    old.as_object_mut()
        .unwrap()
        .remove("floatingBallGroupChildren");
    let restored: crate::models::AppSettings = serde_json::from_value(old).unwrap();
    assert!(restored.floating_ball_group_children);
    assert!(should_reload_orca(
        &HashSet::from(["floating-ball-group-children-changed"]),
        true,
        true,
        None
    ));
}
