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
        let title = norm(title);
        if updated == 0 || title.chars().count() < 4 {
            return false;
        }
        self.main.iter().any(|fp| {
            fp.sub_agent == engine
                && path_key(&fp.normalized_cwd) == key
                && fp.updated_ts.abs_diff(updated) <= 120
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
    codex: Option<codex::CodexFloatingBallSnapshot>,
}

fn project(
    db: &Database,
    inputs: &mut Inputs,
    dirty: &HashSet<&str>,
) -> Result<Projection, String> {
    let reload = |key: &str| {
        dirty.is_empty()
            || dirty.contains(key)
            || dirty
                .iter()
                .any(|v| matches!(*v, "settings-changed" | "archive-changed"))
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
        ) {
            ownership.native.extend(
                std::mem::take(&mut snap.hosted_native_ids)
                    .into_iter()
                    .map(|id| id.to_lowercase()),
            );
            for s in &mut snap.sessions {
                s.hosted_native_ids.clear();
            }
            out.t3 = Some(snap);
        }
    }
    if enabled("orca") && settings.floating_ball_show_orca {
        let cli = settings.orca_cli_path.trim();
        if inputs.orca.is_none() || reload("orca-state-changed") {
            inputs.orca = Some(orca::get_orca_floating_ball_snapshot(
                db,
                (!cli.is_empty()).then_some(cli),
                &db.list_projects()?,
            ));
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
                )
            })
            .collect();
    }
    Ok(out)
}

pub(crate) fn refresh(app: &tauri::AppHandle) -> Result<serde_json::Value, String> {
    update(app, &HashSet::new())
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

pub(crate) fn start(app: tauri::AppHandle) {
    app.manage(Mutex::new(EngineRadarStore::default()));
    let (tx, rx) = mpsc::channel();
    for event in [
        "agent-stealth-changed",
        "t3-state-changed",
        "orca-state-changed",
        "settings-changed",
        "floating-ball-show-t3-changed",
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
    std::thread::spawn(move || {
        while let Ok(first) = rx.recv() {
            let mut dirty = HashSet::from([first]);
            let now = Instant::now();
            while now.elapsed() < Duration::from_secs(1) {
                let Ok(event) = rx.recv_timeout(Duration::from_millis(120)) else {
                    break;
                };
                dirty.insert(event);
            }
            if visible(&app, "floating-ball").is_some() || visible(&app, "main").is_some() {
                let _ = update(&app, &dirty);
            }
        }
    });
}

#[test]
fn ownership_and_monotonic_revision() {
    let ids = Ownership {
        native: HashSet::from(["native".into()]),
        linked: vec![path_key("C:/repo/w")],
        main: vec![orca::OrcaMainWorktreeFingerprint {
            normalized_cwd: "C:/repo".into(),
            sub_agent: "claude".into(),
            title: "New   Session".into(),
            updated_ts: 200,
            ..Default::default()
        }],
    };
    assert!(ids.hosted(&["NATIVE"], "agy", None, "", 0));
    assert!(ids.hosted(&[], "codex", Some("c:/repo/w/child"), "", 0));
    assert!(!ids.hosted(&[], "codex", Some("c:/repo/w2"), "", 0));
    assert!(ids.hosted(&[], "claude", Some("c:/repo"), "new session title", 320));
    assert!(!ids.hosted(&[], "claude", Some("c:/repo"), "new session title", 321));
    let mut s = EngineRadarStore::default();
    for state in ["working", "working", "done"] {
        s.publish(serde_json::json!({"t3":state}));
    }
    assert_eq!(s.revision, 2);
}
