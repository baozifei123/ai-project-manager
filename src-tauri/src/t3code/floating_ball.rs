use super::*;
use crate::models::{normalize_display_path, path_key};
use chrono::Utc;
use rusqlite::Connection;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
// ============================================================================
// 8. Floating Ball Real-Time Snapshot & Win32 T3 Window Focus
// ============================================================================

pub(super) fn is_t3_subagent_thread(
    thread_id: &str,
    payload: &Value,
    subagent_ids: Option<&HashMap<String, String>>,
) -> bool {
    if thread_id.starts_with("thread:subagent:") || thread_id.starts_with("thread:delegated-task:") {
        return true;
    }
    if subagent_ids.is_some_and(|parents| parents.contains_key(thread_id)) {
        return true;
    }
    let Some(lineage) = payload.get("lineage") else {
        return false;
    };
    let has_parent = lineage
        .get("parentThreadId")
        .and_then(|v| v.as_str())
        .is_some_and(|s| !s.trim().is_empty());
    if !has_parent {
        return false;
    }
    if let Some(rel) = lineage
        .get("relationshipToParent")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return rel.eq_ignore_ascii_case("subagent")
            || rel.eq_ignore_ascii_case("delegate")
            || rel.eq_ignore_ascii_case("child");
    }
    if payload.get("forkedFrom").is_some_and(|v| !v.is_null()) {
        return false;
    }
    let created_by = payload
        .get("createdBy")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    !created_by.eq_ignore_ascii_case("user")
}

static T3_FB_PROBE_STATE: OnceLock<Mutex<(Option<std::time::Instant>, u8)>> = OnceLock::new();

fn resolve_t3_floating_ball_online(raw_online: bool, has_runtime_file: bool) -> bool {
    let state = T3_FB_PROBE_STATE.get_or_init(|| Mutex::new((None, 0)));
    let Ok(mut guard) = state.lock() else {
        return raw_online;
    };
    if raw_online {
        *guard = (Some(std::time::Instant::now()), 0);
        return true;
    }
    if !has_runtime_file {
        // Server cleanly exited and removed runtime metadata
        *guard = (None, 0);
        return false;
    }
    let (last_ok, misses) = *guard;
    if let Some(ts) = last_ok {
        if ts.elapsed() <= Duration::from_secs(15) && misses < 1 {
            // Absorb a single transient TCP probe hiccup while server-runtime.json is still present
            *guard = (Some(ts), misses.saturating_add(1));
            return true;
        }
    }
    *guard = (last_ok, misses.saturating_add(1));
    false
}

struct Projection {
    version: i64,
    group_children: bool,
    baseline: String,
    marks: HashMap<String,String>,
    snapshot: T3FloatingBallSnapshot,
    at: Instant,
}

struct Reader {
    conn: Connection,
    online: bool,
    probe: Option<Instant>,
    projection: Option<Projection>,
}

impl Reader {
    fn snapshot(
        &mut self,
        baseline: &str,
        marks: &HashMap<String, String>,
        group_children: bool,
    ) -> Result<T3FloatingBallSnapshot, String> {
        let version = self
            .conn
            .query_row("PRAGMA data_version", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        if let Some(p) = &self.projection {
            // Age-dependent windows and workflow deadlines must eventually expire even without writes.
            if p.group_children == group_children
                && p.version == version
                && p.snapshot.server_online == self.online
                && p.baseline == baseline
                && p.marks == *marks
                && p.at.elapsed() < Duration::from_secs(60)
            {
                return Ok(p.snapshot.clone());
            }
        }
        let tx = self.conn.transaction().map_err(|e|e.to_string())?;
        let snapshot = project_t3_snapshot(&tx, self.online, baseline, marks, group_children)?;
        tx.commit().map_err(|e| e.to_string())?;
        self.projection = Some(Projection {
            version,
            group_children,
            baseline: baseline.into(),
            marks: marks.clone(),
            snapshot: snapshot.clone(),
            at: Instant::now(),
        });
        Ok(snapshot)
    }
}
static READERS: OnceLock<Mutex<HashMap<PathBuf,Reader>>> = OnceLock::new();

pub fn get_t3_floating_ball_snapshot(
    home_override: Option<&str>,
    baseline_at: &str,
    watermarks: &HashMap<String, String>,
    group_children: bool,
) -> Result<T3FloatingBallSnapshot, String> {
    let t3_home = resolve_t3_home(home_override);
    let mut readers = READERS.get_or_init(Default::default).lock().map_err(|e|e.to_string())?;
    if !readers.contains_key(&t3_home) && !t3_home.join("userdata/statev2.sqlite").is_file() {
        let effective_online = env::read_runtime_metadata(&t3_home).is_some_and(|rt|env::check_tcp_alive(&rt.host,rt.port));
        return Ok(T3FloatingBallSnapshot {
            server_online: effective_online,
            live_count: 0,
            working_count: 0,
            waiting_count: 0,
            blocked_count: 0,
            unread_count: 0,
            sessions: Vec::new(),
            hosted_native_ids: Vec::new(),
        });
    }

    if !readers.contains_key(&t3_home) {
        let conn = open_state_db_readonly(&t3_home)?;
        conn.execute_batch("PRAGMA cache_size=-8000; PRAGMA mmap_size=134217728; PRAGMA query_only=ON;").map_err(|e|e.to_string())?;
        if readers.len() >= 4 { readers.clear(); }
        readers.insert(t3_home.clone(),Reader {conn,online:false,probe:None,projection:None});
    }
    let reader = readers.get_mut(&t3_home).unwrap();
    if reader.probe.is_none_or(|p|p.elapsed()>=Duration::from_secs(2)) {
        let rt = env::read_runtime_metadata(&t3_home);
        reader.online = resolve_t3_floating_ball_online(rt.as_ref().is_some_and(|r|env::check_tcp_alive(&r.host,r.port)),rt.is_some());
        reader.probe=Some(Instant::now());
    }
    let result = reader.snapshot(baseline_at, watermarks, group_children);
    if result.is_err() {
        readers.remove(&t3_home);
    }
    result
}

/// Parse an RFC3339 timestamp into epoch milliseconds for exact cross-format comparison
/// (avoids lexicographic bugs between `...Z` and `...+00:00` or differing fractional digits).
pub(super) fn parse_rfc3339_epoch_ms(ts: &str) -> Option<i64> {
    let trimmed = ts.trim();
    if trimmed.is_empty() {
        return None;
    }
    chrono::DateTime::parse_from_rfc3339(trimmed)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

pub(super) fn ts_gt(lhs: &str, rhs: &str) -> bool {
    if lhs.trim().is_empty() {
        return false;
    }
    if rhs.trim().is_empty() {
        return true;
    }
    match (parse_rfc3339_epoch_ms(lhs), parse_rfc3339_epoch_ms(rhs)) {
        (Some(a), Some(b)) => a > b,
        _ => lhs > rhs,
    }
}

fn ts_gte(lhs: &str, rhs: &str) -> bool {
    if lhs.trim().is_empty() {
        return false;
    }
    if rhs.trim().is_empty() {
        return true;
    }
    match (parse_rfc3339_epoch_ms(lhs), parse_rfc3339_epoch_ms(rhs)) {
        (Some(a), Some(b)) => a >= b,
        _ => lhs >= rhs,
    }
}

pub(super) fn max_ts<'a>(a: &'a str, b: &'a str) -> &'a str {
    if ts_gt(a, b) {
        a
    } else if !b.trim().is_empty() {
        b
    } else {
        a
    }
}

const T3_MANUAL_UNREAD_COLD_SCAN_LIMIT: i64 = 25_000;
const T3_MANUAL_UNREAD_FG_GRACE_MS: i64 = 5_000;

#[derive(Debug, Default, Clone)]
struct T3ManualUnreadEventCache {
    last_sequence: i64,
    active_unread: HashMap<String, (i64, String)>,
}

static T3_MANUAL_UNREAD_CACHE: OnceLock<Mutex<HashMap<String, T3ManualUnreadEventCache>>> =
    OnceLock::new();

fn manual_unread_cache_map() -> &'static Mutex<HashMap<String, T3ManualUnreadEventCache>> {
    T3_MANUAL_UNREAD_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn scan_t3_manual_unread_cold(conn: &Connection) -> HashMap<String, (i64, String)> {
    let mut active: HashMap<String, (i64, String)> = HashMap::new();
    let mut seen_threads: HashSet<String> = HashSet::new();
    let sql = "SELECT sequence, event_type, occurred_at, stream_id
               FROM (
                   SELECT sequence, event_type, occurred_at, stream_id
                   FROM orchestration_events
                   ORDER BY sequence DESC
                   LIMIT ?1
               )
               WHERE event_type IN (
                   'thread.marked-unread',
                   'thread.visit-recorded',
                   'thread.archived',
                   'thread.deleted',
                   'thread.settled',
                   'run.created'
               )
               ORDER BY sequence DESC";
    if let Ok(mut stmt) = conn.prepare(sql) {
        if let Ok(rows) = stmt.query_map([T3_MANUAL_UNREAD_COLD_SCAN_LIMIT], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        }) {
            for (seq, event_type, occurred_at, stream_id) in rows.flatten() {
                if seen_threads.insert(stream_id.clone()) && event_type == "thread.marked-unread" {
                    active.insert(stream_id, (seq, occurred_at));
                }
            }
        }
    }
    active
}

fn fetch_t3_manual_unread_delta(
    conn: &Connection,
    after_seq: i64,
) -> Vec<(i64, String, String, String)> {
    let mut events = Vec::new();
    let sql = "SELECT sequence, event_type, occurred_at, stream_id
               FROM orchestration_events
               WHERE sequence > ?1
                 AND event_type IN (
                     'thread.marked-unread',
                     'thread.visit-recorded',
                     'thread.archived',
                     'thread.deleted',
                     'thread.settled',
                     'run.created'
                 )
               ORDER BY sequence ASC";
    if let Ok(mut stmt) = conn.prepare(sql) {
        if let Ok(rows) = stmt.query_map([after_seq], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        }) {
            for item in rows.flatten() {
                events.push(item);
            }
        }
    }
    events
}

fn apply_t3_manual_unread_delta(
    active: &mut HashMap<String, (i64, String)>,
    events: &[(i64, String, String, String)],
) {
    for (seq, event_type, occurred_at, stream_id) in events {
        if event_type == "thread.marked-unread" {
            active.insert(stream_id.clone(), (*seq, occurred_at.clone()));
        } else {
            active.remove(stream_id);
        }
    }
}

/// Incrementally reads active `thread.marked-unread` markers from T3's `orchestration_events`
/// using primary-key `sequence` tail scanning. Never trusts `lastVisitedAt` (which T3 auto-bumps
/// on background runs); only explicit `thread.marked-unread` events activate an entry, and any
/// higher-sequence `thread.visit-recorded` / `run.created` / `thread.settled` / `thread.archived`
/// / `thread.deleted` event clears it.
fn load_t3_manual_unread_events(conn: &Connection, cutoff_iso: &str) -> HashMap<String, String> {
    if !table_exists(conn, "orchestration_events")
        || !table_has_column(conn, "orchestration_events", "sequence")
        || !table_has_column(conn, "orchestration_events", "event_type")
        || !table_has_column(conn, "orchestration_events", "occurred_at")
        || !table_has_column(conn, "orchestration_events", "stream_id")
    {
        return HashMap::new();
    }

    let max_seq: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(sequence), 0) FROM orchestration_events",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);

    let cache_key = conn
        .path()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(path_key);

    if max_seq <= 0 {
        if let Some(key) = cache_key {
            if let Ok(mut guard) = manual_unread_cache_map().lock() {
                guard.insert(key, T3ManualUnreadEventCache::default());
            }
        }
        return HashMap::new();
    }

    let Some(key) = cache_key else {
        // In-memory / unnamed connection (e.g. unit tests): scan directly without polluting cache.
        return scan_t3_manual_unread_cold(conn)
            .into_iter()
            .filter(|(_, (_, ts))| ts_gte(ts, cutoff_iso))
            .map(|(tid, (_, ts))| (tid, ts))
            .collect();
    };

    let cached_prev_seq = {
        let mut guard = match manual_unread_cache_map().lock() {
            Ok(g) => g,
            Err(_) => return HashMap::new(),
        };
        if let Some(entry) = guard.get_mut(&key) {
            if entry.last_sequence == max_seq {
                entry.active_unread.retain(|_, (_, ts)| ts_gte(ts, cutoff_iso));
                return entry
                    .active_unread
                    .iter()
                    .map(|(tid, (_, ts))| (tid.clone(), ts.clone()))
                    .collect();
            }
            if entry.last_sequence > 0 && entry.last_sequence < max_seq {
                Some(entry.last_sequence)
            } else {
                None
            }
        } else {
            None
        }
    };

    if let Some(prev_seq) = cached_prev_seq {
        let delta = fetch_t3_manual_unread_delta(conn, prev_seq);
        if let Ok(mut guard) = manual_unread_cache_map().lock() {
            if let Some(entry) = guard.get_mut(&key) {
                if entry.last_sequence == prev_seq {
                    apply_t3_manual_unread_delta(&mut entry.active_unread, &delta);
                    let delta_max = delta.last().map(|e| e.0).unwrap_or(0);
                    entry.last_sequence = max_seq.max(delta_max);
                    entry.active_unread.retain(|_, (_, ts)| ts_gte(ts, cutoff_iso));
                    return entry
                        .active_unread
                        .iter()
                        .map(|(tid, (_, ts))| (tid.clone(), ts.clone()))
                        .collect();
                }
            }
        }
    }

    // Cold start or DB reset/compaction (`max_seq < last_sequence`): run bounded tail scan once.
    let mut fresh = scan_t3_manual_unread_cold(conn);
    fresh.retain(|_, (_, ts)| ts_gte(ts, cutoff_iso));
    let result: HashMap<String, String> = fresh
        .iter()
        .map(|(tid, (_, ts))| (tid.clone(), ts.clone()))
        .collect();
    if let Ok(mut guard) = manual_unread_cache_map().lock() {
        guard.insert(
            key,
            T3ManualUnreadEventCache {
                last_sequence: max_seq,
                active_unread: fresh,
            },
        );
    }
    result
}

/// Returns `true` when a thread was manually marked unread in T3 Code within the last 5 seconds,
/// giving the user a brief grace window to switch away before the foreground title watcher stamps
/// an automatic read watermark.
pub fn is_within_manual_unread_grace(marked_unread_at: Option<&str>, now_ms: i64) -> bool {
    let Some(ts) = marked_unread_at else {
        return false;
    };
    let Some(mark_ms) = parse_rfc3339_epoch_ms(ts) else {
        return false;
    };
    let age_ms = now_ms - mark_ms;
    (-60_000..T3_MANUAL_UNREAD_FG_GRACE_MS).contains(&age_ms)
}

/// Strip markdown link targets `](http...)` / `](file...)` so URL query `?` never fools
/// end-of-sentence question detection.
fn strip_markdown_link_urls(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if i + 2 < bytes.len() && bytes[i] == b']' && bytes[i + 1] == b'(' {
            let rest = &s[i + 2..];
            if rest.starts_with("http://")
                || rest.starts_with("https://")
                || rest.starts_with("file://")
            {
                if let Some(close) = rest.find(')') {
                    out.push(']');
                    i += 2 + close + 1;
                    continue;
                }
            }
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Zero-token heuristic: returns `true` when an assistant's final completed reply clearly
/// ends by asking the user a question, requesting confirmation/choice, or asking for info.
pub fn assistant_reply_looks_like_question(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.chars().count() < 3 {
        return false;
    }
    // If the response ends with a fenced code block, treat it as a normal deliverable
    if trimmed.ends_with("```") {
        return false;
    }

    // Focus on the tail (~360 chars) / last 4 non-empty lines to avoid mid-body false positives
    let tail_lines: Vec<&str> = trimmed
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with("---") && !l.starts_with("==="))
        .collect();
    if tail_lines.is_empty() {
        return false;
    }
    let start_idx = tail_lines.len().saturating_sub(4);
    let tail_joined = strip_markdown_link_urls(&tail_lines[start_idx..].join("\n"));
    let tail_lower = tail_joined.to_lowercase();

    // Strong structured decision markers always count (e.g. grill-me rounds / explicit option choices)
    if tail_joined.contains("❓") && (tail_joined.contains("Q1") || tail_joined.contains("Q2")) {
        return true;
    }
    const STRONG_DECISION_CUES: &[&str] = &[
        "请确认",
        "请选择",
        "请回复",
        "请直接回复",
        "请提供",
        "需要你确认",
        "需要您确认",
        "需要提供",
        "告诉我你的选择",
        "确认后再",
        "拍板",
        "选哪",
        "优先做哪",
        "按哪种",
        "你倾向",
    ];
    if STRONG_DECISION_CUES.iter().any(|cue| tail_joined.contains(cue)) {
        return true;
    }

    // Filter out polite sign-off / courtesy offers at the end of a completed deliverable so
    // persistent "待拍板" never gets cluttered by "anything else I can help with?"
    const POLITE_CLOSING_ZH: &[&str] = &[
        "还有什么我可以帮",
        "还有什么需要",
        "还需要我帮",
        "还有其他需要",
        "需要我顺手",
        "需要我帮你打包",
        "需要我帮你提交",
        "需要我直接",
        "随时告诉我",
        "随时叫我",
        "如有需要",
        "如需调整",
        "如需进一步",
    ];
    const POLITE_CLOSING_EN: &[&str] = &[
        "anything else i can help",
        "anything else you'd like",
        "anything else you need",
        "let me know if you need anything",
        "let me know if there's anything else",
        "feel free to ask",
        "how else can i help",
        "would you like me to help with anything else",
    ];
    let last_line = tail_joined.lines().last().unwrap_or("");
    let last_line_lower = last_line.to_lowercase();
    let last_is_polite_offer = POLITE_CLOSING_ZH
        .iter()
        .any(|p| last_line.contains(p))
        || POLITE_CLOSING_EN
            .iter()
            .any(|p| last_line_lower.contains(p));
    if last_is_polite_offer {
        return false;
    }

    // 1. Last non-empty line ends with a question mark (after stripping trailing markdown wrappers)
    let cleaned_last = last_line.trim_end_matches(|c: char| {
        c.is_whitespace() || matches!(c, '*' | '_' | '`' | '"' | '\'' | '”' | '’' | ')' | '）' | ']' | '】')
    });
    if cleaned_last.ends_with('？') || cleaned_last.ends_with('?') {
        return true;
    }

    // 2. Explicit decision / reply prompts in the final paragraph
    const ZH_CUES: &[&str] = &[
        "请告诉我",
        "确认一下",
        "是否需要",
        "是否继续",
        "要不要",
        "你希望",
    ];
    if ZH_CUES.iter().any(|cue| tail_joined.contains(cue)) {
        return true;
    }
    const EN_CUES: &[&str] = &[
        "please confirm",
        "please choose",
        "please reply",
        "please let me know",
        "let me know which",
        "let me know how you'd like",
        "which option",
        "how would you like to proceed",
    ];
    EN_CUES.iter().any(|cue| tail_lower.contains(cue))
}

fn load_latest_assistant_reply_text(
    conn: &Connection,
    thread_id: &str,
    run_id: &str,
) -> Option<String> {
    if !table_exists(conn, "orchestration_v2_projection_messages") {
        return None;
    }
    let has_search_text =
        table_has_column(conn, "orchestration_v2_projection_messages", "search_text");
    let has_run_id = table_has_column(conn, "orchestration_v2_projection_messages", "run_id");
    let text_expr = if has_search_text {
        "COALESCE(NULLIF(search_text, ''), json_extract(payload_json, '$.text'), '')"
    } else {
        "COALESCE(json_extract(payload_json, '$.text'), '')"
    };

    if has_run_id && !run_id.trim().is_empty() {
        let sql = format!(
            "SELECT {text_expr} FROM orchestration_v2_projection_messages
             WHERE thread_id = ?1 AND run_id = ?2 AND role = 'assistant'
             ORDER BY created_at DESC LIMIT 1"
        );
        if let Ok(text) = conn.query_row(&sql, rusqlite::params![thread_id, run_id], |r| {
            r.get::<_, String>(0)
        }) {
            if !text.trim().is_empty() {
                return Some(text);
            }
        }
    }

    let fallback_sql = format!(
        "SELECT {text_expr} FROM orchestration_v2_projection_messages
         WHERE thread_id = ?1 AND role = 'assistant'
         ORDER BY created_at DESC LIMIT 1"
    );
    conn.query_row(&fallback_sql, rusqlite::params![thread_id], |r| {
        r.get::<_, String>(0)
    })
    .ok()
    .filter(|t| !t.trim().is_empty())
}

pub(super) struct LatestRunInfo {
    pub(super) run_id: String,
    pub(super) status: String,
    pub(super) requested_at: String,
    pub(super) completed_at: String,
}

pub(super) struct FailureDetail {
    pub(super) class: Option<String>,
    pub(super) message: Option<String>,
    pub(super) reset_at: Option<String>,
    pub(super) is_rate_limited: bool,
}

pub(super) fn load_latest_t3_runs(conn: &Connection) -> HashMap<String, LatestRunInfo> {
    let mut latest_run_by_thread: HashMap<String, LatestRunInfo> = HashMap::new();
    if table_exists(conn, "orchestration_v2_projection_runs") {
        let has_id = table_has_column(conn, "orchestration_v2_projection_runs", "run_id");
        let has_req = table_has_column(conn, "orchestration_v2_projection_runs", "requested_at");
        let has_comp = table_has_column(conn, "orchestration_v2_projection_runs", "completed_at");
        let sql = format!(
            "SELECT r.thread_id, {}, r.status, {}, {}
             FROM orchestration_v2_projection_runs r
             INNER JOIN (
                 SELECT thread_id, MAX(ordinal) AS max_ord
                 FROM orchestration_v2_projection_runs
                 GROUP BY thread_id
             ) m ON r.thread_id = m.thread_id AND r.ordinal = m.max_ord",
            if has_id {
                "COALESCE(r.run_id, '')"
            } else {
                "''"
            },
            if has_req {
                "COALESCE(r.requested_at, '')"
            } else {
                "''"
            },
            if has_comp {
                "COALESCE(r.completed_at, '')"
            } else {
                "''"
            },
        );
        if let Ok(mut stmt) = conn.prepare(&sql) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)
                        .unwrap_or(None)
                        .unwrap_or_default(),
                    r.get::<_, Option<String>>(4)
                        .unwrap_or(None)
                        .unwrap_or_default(),
                ))
            }) {
                for (tid, run_id, status, requested_at, completed_at) in rows.flatten() {
                    latest_run_by_thread.insert(
                        tid,
                        LatestRunInfo {
                            run_id,
                            status,
                            requested_at,
                            completed_at,
                        },
                    );
                }
            }
        }
    }
    latest_run_by_thread
}

pub(super) fn is_live_t3_status(status: &str) -> bool {
    matches!(
        status,
        "running" | "preparing" | "starting" | "queued" | "waiting"
    )
}

pub(super) fn has_current_request(
    pending: &HashMap<String, String>,
    tid: &str,
    requested_at: &str,
) -> bool {
    pending
        .get(tid)
        .is_some_and(|at| at.is_empty() || ts_gte(at, requested_at))
}

pub(super) fn load_t3_pending_requests(
    conn: &Connection,
    server_online: bool,
) -> HashMap<String, String> {
    let mut pending_request_at: HashMap<String, String> = HashMap::new();
    if server_online && table_exists(conn, "orchestration_v2_projection_runtime_requests") {
        let has_created =
            table_has_column(conn, "orchestration_v2_projection_runtime_requests", "created_at");
        let sql = if has_created {
            "SELECT thread_id, COALESCE(MAX(created_at), '') FROM orchestration_v2_projection_runtime_requests WHERE status = 'pending' GROUP BY thread_id"
        } else {
            "SELECT DISTINCT thread_id, '' FROM orchestration_v2_projection_runtime_requests WHERE status = 'pending'"
        };
        if let Ok(mut stmt) = conn.prepare(sql) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1).unwrap_or(None).unwrap_or_default(),
                ))
            }) {
                for (tid, created) in rows.flatten() {
                    pending_request_at.insert(tid, created);
                }
            }
        }
    }
    pending_request_at
}

pub(super) fn load_t3_failure_details(
    conn: &Connection,
    cutoff_iso: &str,
) -> (HashMap<String, FailureDetail>, HashMap<String, FailureDetail>) {
    let mut failure_by_run_id: HashMap<String, FailureDetail> = HashMap::new();
    let mut failure_by_thread_id: HashMap<String, FailureDetail> = HashMap::new();
    if table_exists(conn, "orchestration_v2_projection_turn_items") {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT thread_id, COALESCE(run_id, ''), payload_json
             FROM orchestration_v2_projection_turn_items
             WHERE type = 'error'
               AND status = 'failed'
               AND updated_at >= ?1
             ORDER BY updated_at ASC",
        ) {
            if let Ok(rows) = stmt.query_map([cutoff_iso], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2).unwrap_or_default(),
                ))
            }) {
                for (tid, rid, pj) in rows.flatten() {
                    let v: Value = serde_json::from_str(&pj).unwrap_or(Value::Null);
                    let f = v.get("failure");
                    let class = f
                        .and_then(|x| x.get("class"))
                        .and_then(|x| x.as_str())
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    let code = f
                        .and_then(|x| x.get("code"))
                        .and_then(|x| x.as_str())
                        .unwrap_or("");
                    let title = v.get("title").and_then(|x| x.as_str()).unwrap_or("");
                    let msg_raw = f
                        .and_then(|x| x.get("message"))
                        .and_then(|x| x.as_str())
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| (!title.trim().is_empty()).then_some(title));
                    let message = msg_raw.map(|s| {
                        let trimmed = s.trim();
                        if trimmed.chars().count() > 180 {
                            let mut out: String = trimmed.chars().take(180).collect();
                            out.push('…');
                            out
                        } else {
                            trimmed.to_string()
                        }
                    });
                    let reset_at = f
                        .and_then(|x| x.get("resetAt"))
                        .and_then(|x| x.as_str())
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    let class_l = class.as_deref().unwrap_or("").to_lowercase();
                    let code_l = code.to_lowercase();
                    let title_l = title.to_lowercase();
                    let is_rate_limited = matches!(
                        class_l.as_str(),
                        "usage_limit" | "rate_limit" | "rate_limited" | "quota_exceeded"
                    ) || code_l.contains("limit")
                        || code_l.contains("quota")
                        || code_l.contains("429")
                        || title_l.contains("usage limit")
                        || title_l.contains("rate limit");
                    let detail = FailureDetail {
                        class: class.clone(),
                        message: message.clone(),
                        reset_at: reset_at.clone(),
                        is_rate_limited,
                    };
                    if !rid.is_empty() {
                        failure_by_run_id.insert(
                            rid,
                            FailureDetail {
                                class,
                                message,
                                reset_at,
                                is_rate_limited,
                            },
                        );
                    }
                    failure_by_thread_id.insert(tid, detail);
                }
            }
        }
    }
    (failure_by_run_id, failure_by_thread_id)
}

#[derive(Default)]
pub(super) struct T3Subagents {
    pub(super) parents: HashMap<String, String>,
    pub(super) by_parent: HashMap<String, ParentSubagentSummary>,
    projected: HashMap<String, ProjectedChild>,
}

struct ProjectedChild {
    inline: bool,
    title: Option<String>,
    status: String,
    start: String,
    end: String,
}

#[derive(Default)]
pub(super) struct ParentSubagentSummary {
    pub(super) active_subagent_count: usize,
    pub(super) active_subagent_titles: Vec<String>,
    pub(super) active_child_ids: Vec<String>,
    pub(super) earliest_active_started_at: Option<String>,
    pub(super) has_blocked_subagent: bool,
    pub(super) failure: Option<SubagentFailure>,
}

pub(super) struct SubagentFailure {
    pub(super) status: String,
    pub(super) at: String,
    pub(super) title: Option<String>,
    pub(super) child_id: String,
}

pub(super) struct SubagentSnapshotContext<'a> {
    group_children: bool,
    pub(super) pending: &'a HashMap<String, String>,
    pub(super) cutoff_24h: &'a str,
    pub(super) cutoff_72h: &'a str,
    pub(super) watermarks: &'a HashMap<String, String>,
}

fn subagent_title(conn: &Connection, row: &rusqlite::Row<'_>, child_id: &str) -> Option<String> {
    let payload = row
        .get::<_, String>("payload_json")
        .ok()
        .and_then(|json| serde_json::from_str::<Value>(&json).ok());
    for key in ["title", "role", "label"] {
        if let Some(title) = payload
            .as_ref()
            .and_then(|v| v.get(key))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
        {
            return Some(title.to_owned());
        }
    }
    if child_id.is_empty() {
        return None;
    }
    conn.query_row(
        "SELECT title FROM orchestration_v2_projection_threads WHERE thread_id = ?1",
        [child_id],
        |r| r.get::<_, String>(0),
    )
    .ok()
    .map(|s| s.trim().to_owned())
    .filter(|s| !s.is_empty())
}

// Keep the child index even on older projections with no status or parent column.
// Only decode payloads for live work and recent background failures.
pub(super) fn load_t3_subagents(
    conn: &Connection,
    runs: &HashMap<String, LatestRunInfo>,
    waiting_threads: &HashSet<String>,
    online: bool,
    snapshot: Option<SubagentSnapshotContext<'_>>,
) -> T3Subagents {
    let mut result = T3Subagents::default();
    let table = "orchestration_v2_projection_subagents";
    if !table_exists(conn, table) {
        return result;
    }
    let columns = [
        "thread_id",
        "child_thread_id",
        "subagent_id",
        "status",
        "origin",
        "started_at",
        "completed_at",
        "updated_at",
        "payload_json",
    ]
    .into_iter()
    .filter(|col| table_has_column(conn, table, col))
    .collect::<Vec<_>>();
    let Ok(mut stmt) = conn.prepare(&format!("SELECT {} FROM {table}", columns.join(", "))) else {
        return result;
    };
    let Ok(mut rows) = stmt.query([]) else {
        return result;
    };
    let mut ordinal = 0;
    while let Ok(Some(row)) = rows.next() {
        ordinal += 1;
        let field = |name: &str| row.get::<_, String>(name).unwrap_or_default();
        let parent = field("thread_id");
        let child = field("child_thread_id").trim().to_string();
        if !child.is_empty() {
            result.parents.insert(child.clone(), parent.clone());
        }
        if parent.is_empty() {
            continue;
        }
        let status = field("status");
        let child_run = runs.get(&child);
        let child_waiting = !child.is_empty() && waiting_threads.contains(&child);
        // Idle is common for finished native agents. Only an independent live child
        // run or awaited background wait can establish activity when the projection itself isn't live.
        let live = is_live_t3_status(&status)
            || (!matches!(
                status.as_str(),
                "completed" | "failed" | "interrupted" | "cancelled"
            ) && (child_run.is_some_and(|r| is_live_t3_status(&r.status)) || child_waiting));
        if let Some(ctx) = snapshot.as_ref().filter(|ctx| ctx.group_children) {
            let inline = child.is_empty();
            let status = if !inline && matches!(status.as_str(), "" | "idle") {
                child_run.map_or(status.as_str(), |r| r.status.as_str())
            } else {
                status.as_str()
            };
            let terminal = matches!(
                status,
                "completed" | "failed" | "interrupted" | "rate_limited" | "cancelled"
            );
            let mut end = field("completed_at");
            if end.is_empty() && terminal {
                end = child_run
                    .map(|r| r.completed_at.clone())
                    .unwrap_or_default();
                // A metadata update alone is not a new completion.
                if end.is_empty() && status != "completed" {
                    end = field("updated_at");
                }
            }
            // Inline successes have no thread unread signal. A terminal projection
            // wins over a stale running child even when it carries no timestamp.
            let recent = terminal && ts_gte(&end, ctx.cutoff_72h);
            let active = !terminal && (live || matches!(status, "blocked" | "working"));
            if active || (recent && (!inline || status != "completed")) {
                let id = if inline {
                    let sid = field("subagent_id");
                    let sid = if sid.is_empty() {
                        ordinal.to_string()
                    } else {
                        sid
                    };
                    format!("inline:{parent}:{sid}")
                } else {
                    child.clone()
                };
                let start = field("started_at");
                result.parents.insert(id.clone(), parent.clone());
                result.projected.insert(
                    id,
                    ProjectedChild {
                        inline,
                        // The candidate row already supplies a fallback title, avoid a query per child.
                        title: subagent_title(conn, row, ""),
                        status: if active
                            && !is_live_t3_status(status)
                            && !matches!(status, "blocked" | "working")
                        {
                            if child_waiting { "waiting" } else { "running" }.into()
                        } else {
                            status.to_string()
                        },
                        start,
                        end,
                    },
                );
                let summary = result.by_parent.entry(parent).or_default();
                if active {
                    summary.active_subagent_count += 1;
                    if !inline {
                        summary.active_child_ids.push(child);
                    }
                }
            } else if terminal && !inline && child_run.is_some_and(|r| is_live_t3_status(&r.status))
            {
                result.projected.insert(
                    child,
                    ProjectedChild {
                        inline: false,
                        title: None,
                        status: status.to_string(),
                        start: String::new(),
                        end,
                    },
                );
            }
            continue;
        }
        if online && live {
            let summary = result.by_parent.entry(parent).or_default();
            summary.active_subagent_count += 1;
            if let Some(title) = subagent_title(conn, row, &child) {
                summary.active_subagent_titles.push(title);
            }
            let requested = child_run.map_or("", |r| r.requested_at.as_str());
            let mut start = field("started_at");
            if start.is_empty() {
                start = requested.to_owned();
            }
            if !start.is_empty()
                && summary
                    .earliest_active_started_at
                    .as_ref()
                    .is_none_or(|prev| ts_gt(prev, &start))
            {
                summary.earliest_active_started_at = Some(start);
            }
            if !child.is_empty() {
                summary.has_blocked_subagent |= snapshot
                    .as_ref()
                    .is_some_and(|ctx| has_current_request(ctx.pending, &child, requested));
                summary.active_child_ids.push(child);
            }
            summary.failure = None;
            continue;
        }
        let Some(ctx) = &snapshot else { continue };
        let cutoff = match status.as_str() {
            "failed" => ctx.cutoff_72h,
            "interrupted" => ctx.cutoff_24h,
            _ => continue,
        };
        if field("origin") != "app_owned" {
            continue;
        }
        let mut at = field("completed_at");
        if at.is_empty() {
            at = field("updated_at");
        }
        if !ts_gte(&at, cutoff)
            || runs.get(&parent).is_some_and(|r| {
                is_live_t3_status(&r.status)
                    || matches!(r.status.as_str(), "failed" | "interrupted")
                    || !ts_gt(&at, &r.requested_at)
                    || !ts_gt(&at, &r.completed_at)
            })
            || ctx
                .watermarks
                .get(&format!("t3-dismiss:{}", parent.to_lowercase()))
                .is_some_and(|dismissed| ts_gte(dismissed, &at))
        {
            continue;
        }
        let summary = result.by_parent.entry(parent).or_default();
        if summary.active_subagent_count == 0
            && summary
                .failure
                .as_ref()
                .is_none_or(|prev| ts_gt(&at, &prev.at))
        {
            summary.failure = Some(SubagentFailure {
                status,
                at,
                title: subagent_title(conn, row, &child),
                child_id: child,
            });
        }
    }
    result
}

// The project strip reads the projection directly instead of going through T3Overview.
pub(crate) fn t3_project_thread_activity(
    conn: &Connection,
) -> (HashSet<String>, HashSet<String>, HashSet<String>) {
    let runs = load_latest_t3_runs(conn);
    let (_, pt_ctx_latest_by_thread) = load_t3_provider_thread_contexts(conn);
    let active_workflow_waits = load_t3_active_workflow_waits(conn, &Utc::now().to_rfc3339());
    let waiting_threads =
        collect_t3_waiting_thread_ids(&pt_ctx_latest_by_thread, &active_workflow_waits);
    let agents = load_t3_subagents(conn, &runs, &waiting_threads, true, None);
    let mut running: HashSet<_> = runs
        .into_iter()
        .filter_map(|(tid, r)| is_live_t3_status(&r.status).then_some(tid))
        .collect();
    running.extend(agents.by_parent.into_keys());
    let waiting: HashSet<_> = waiting_threads
        .into_iter()
        .filter(|tid| !running.contains(tid))
        .collect();
    (running, waiting, agents.parents.into_keys().collect())
}

/// Core Floating Ball T3 snapshot query (separated so tests can verify live/blocked/unread
/// invariants directly against a SQLite connection without requiring a running T3 daemon).
pub fn query_t3_floating_ball_snapshot_from_conn(
    conn: &Connection,
    server_online: bool,
    baseline_at: &str,
    watermarks: &HashMap<String, String>,
) -> Result<T3FloatingBallSnapshot, String> {
    project_t3_snapshot(conn, server_online, baseline_at, watermarks, false)
}

pub(super) fn project_t3_snapshot(
    conn: &Connection,
    server_online: bool,
    baseline_at: &str,
    watermarks: &HashMap<String, String>,
    group_children: bool,
) -> Result<T3FloatingBallSnapshot, String> {
    if !table_exists(conn, "orchestration_v2_projection_threads") {
        return Ok(T3FloatingBallSnapshot {
            server_online,
            live_count: 0,
            working_count: 0,
            waiting_count: 0,
            blocked_count: 0,
            unread_count: 0,
            sessions: Vec::new(),
            hosted_native_ids: Vec::new(),
        });
    }

    let now = Utc::now();
    let cutoff_24h = (now - chrono::Duration::hours(24)).to_rfc3339();
    let cutoff_72h = (now - chrono::Duration::hours(72)).to_rfc3339();

    if !server_online {
        let mut providers = Vec::new();
        let _ = search_export::provider_contexts_and_ids(conn, &mut providers);
        let hosted_native_ids: HashSet<String> = providers
            .into_iter()
            .filter(|p| p.active || p.updated >= cutoff_72h)
            .map(|p| p.native.to_lowercase())
            .collect();
        return Ok(T3FloatingBallSnapshot {
            server_online: false,
            live_count: 0,
            working_count: 0,
            waiting_count: 0,
            blocked_count: 0,
            unread_count: 0,
            sessions: Vec::new(),
            hosted_native_ids: hosted_native_ids.into_iter().collect(),
        });
    }

    // 1. Latest pending runtime request timestamp per thread (approvals / user_input).
    // NOTE: A pending request ONLY marks a thread as `blocked` when the thread ALSO has an
    // active live run (`running`/`waiting`/...) whose `requested_at <= pending.created_at`.
    // This prevents stale/archived/interrupted threads from ever surfacing as phantom "待确认".
    let pending_request_at = load_t3_pending_requests(conn, server_online);

    // 2. Latest run id + status + requested_at + completed_at per thread
    let latest_run_by_thread = load_latest_t3_runs(conn);
    let mut providers = Vec::new();
    let (pt_ctx_by_id, pt_ctx_latest_by_thread) = search_export::provider_contexts_and_ids(conn,&mut providers);
    let active_workflow_waits = if server_online {
        load_t3_active_workflow_waits(conn, &now.to_rfc3339())
    } else {
        HashMap::new()
    };
    let waiting_thread_ids = if server_online {
        collect_t3_waiting_thread_ids(&pt_ctx_latest_by_thread, &active_workflow_waits)
    } else {
        HashSet::new()
    };

    // 2b. Batch-load structured failure details (`usage_limit`, `resetAt`, `message`) for
    // recent failed runs so floating ball can distinguish rate-limited runs and keep them
    // persistently visible until resolved or explicitly dismissed.
    let (failure_by_run_id, failure_by_thread_id) = load_t3_failure_details(conn, &cutoff_72h);

    let mut subagents = load_t3_subagents(
        conn,
        &latest_run_by_thread,
        &waiting_thread_ids,
        server_online,
        Some(SubagentSnapshotContext {
            group_children,
            pending: &pending_request_at,
            cutoff_24h: &cutoff_24h,
            cutoff_72h: &cutoff_72h,
            watermarks,
        }),
    );
    let live_children: Vec<_> = subagents.by_parent.values()
        .flat_map(|s| &s.active_child_ids).collect();

    // 3. Map thread_id -> native provider session IDs (for exact Claude / AGY deduplication).
    // Align window to 72h (matching candidate thread window below) so sessions finishing >24h
    // after provider-thread creation never appear twice.
    let mut native_ids_by_thread: HashMap<String, Vec<String>> = HashMap::new();
    let mut all_hosted_native_ids: HashSet<String> = HashSet::new();
    for provider in providers {
        if provider.active || provider.updated >= cutoff_72h || live_children.contains(&&provider.thread) {
            all_hosted_native_ids.insert(provider.native.to_lowercase());
            native_ids_by_thread.entry(provider.thread).or_default().push(provider.native);
        }
    }

    // 3b. Incrementally load active T3 manual `thread.marked-unread` events (72h window)
    let manual_unread_by_thread = load_t3_manual_unread_events(conn, &cutoff_72h);

    // 4. Query non-deleted, non-archived candidate threads (either recent 72h or live)
    let mut stmt = conn
        .prepare(
            "SELECT t.thread_id, t.project_id, COALESCE(p.title, '未知项目'),
                    COALESCE(p.workspace_root, ''), t.title, t.default_provider,
                    t.updated_at, t.payload_json
             FROM orchestration_v2_projection_threads t
             LEFT JOIN projection_projects p ON p.project_id = t.project_id
             WHERE t.deleted_at IS NULL
               AND t.archived_at IS NULL
               AND (
                   p.archived_at IS NULL
                   OR t.thread_id IN (
                       SELECT thread_id FROM orchestration_v2_projection_runs
                       WHERE status IN ('running', 'preparing', 'starting', 'queued', 'waiting')
                   )
               )
               AND (t.updated_at >= ?1 OR t.thread_id IN (
                   SELECT thread_id FROM orchestration_v2_projection_runs
                   WHERE status IN ('running', 'preparing', 'starting', 'queued', 'waiting')
               ))
             ORDER BY t.updated_at DESC
             LIMIT 120",
        )
        .map_err(|e| format!("查询 T3 悬浮窗会话失败: {e}"))?;

    #[derive(Default)]
    struct CandidateThreadRow {
        thread_id: String,
        project_id: String,
        project_title: String,
        workspace_root_raw: String,
        title: String,
        default_provider: String,
        updated_at: String,
        payload_json: String,
    }
    let map_candidate_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<CandidateThreadRow> {
        Ok(CandidateThreadRow {
            thread_id: r.get::<_, String>(0)?,
            project_id: r.get::<_, String>(1)?,
            project_title: r.get::<_, String>(2)?,
            workspace_root_raw: r.get::<_, String>(3)?,
            title: r.get::<_, String>(4)?,
            default_provider: r.get::<_, String>(5)?,
            updated_at: r.get::<_, String>(6)?,
            payload_json: r.get::<_, String>(7).unwrap_or_default(),
        })
    };

    let mut candidate_rows: Vec<CandidateThreadRow> = Vec::new();
    let mut seen_candidate_ids: HashSet<String> = HashSet::new();
    {
        let rows = stmt
            .query_map([&cutoff_72h], map_candidate_row)
            .map_err(|e| format!("读取 T3 悬浮窗会话失败: {e}"))?;
        for row in rows.flatten() {
            seen_candidate_ids.insert(row.thread_id.clone());
            candidate_rows.push(row);
        }
    }

    // The parent may have stopped updating days ago, or fallen outside the top 120.
    if group_children {
        for tid in manual_unread_by_thread.keys() {
            if let Some(parent) = subagents.parents.get(tid) {
                subagents.by_parent.entry(parent.clone()).or_default();
            }
        }
    }
    if !manual_unread_by_thread.is_empty()
        || !subagents.by_parent.is_empty()
        || !waiting_thread_ids.is_empty()
    {
        if let Ok(mut single_stmt) = conn.prepare(
            "SELECT t.thread_id, t.project_id, COALESCE(p.title, '未知项目'),
                    COALESCE(p.workspace_root, ''), t.title, t.default_provider,
                    t.updated_at, t.payload_json
             FROM orchestration_v2_projection_threads t
             LEFT JOIN projection_projects p ON p.project_id = t.project_id
             WHERE t.thread_id = ?1
               AND t.deleted_at IS NULL
               AND t.archived_at IS NULL
               AND (p.archived_at IS NULL OR ?2)",
        ) {
            for tid in manual_unread_by_thread
                .keys()
                .chain(subagents.by_parent.keys())
                .chain(
                    subagents
                        .projected
                        .keys()
                        .filter(|id| !subagents.projected[*id].inline),
                )
                .chain(waiting_thread_ids.iter())
            {
                if seen_candidate_ids.contains(tid) {
                    continue;
                }
                let live = subagents
                    .by_parent
                    .get(tid)
                    .is_some_and(|s| s.active_subagent_count > 0)
                    || waiting_thread_ids.contains(tid)
                    || subagents.projected.get(tid).is_some_and(|c| {
                        is_live_t3_status(&c.status)
                            || matches!(c.status.as_str(), "working" | "blocked")
                    });
                if let Ok(row) =
                    single_stmt.query_row(rusqlite::params![tid, live], map_candidate_row)
                {
                    seen_candidate_ids.insert(row.thread_id.clone());
                    candidate_rows.push(row);
                }
            }
        }
    }

    // Projection-only workers (including native agents) have no thread row.
    // A thread deliberately archived/deleted must not be recreated here.
    if group_children {
        let mut exists = conn
            .prepare("SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ?1")
            .map_err(|e| e.to_string())?;
        for (id, child) in &subagents.projected {
            if seen_candidate_ids.contains(id)
                || (!child.inline && exists.exists([id]).unwrap_or(true))
            {
                continue;
            }
            candidate_rows.push(CandidateThreadRow {
                thread_id: id.clone(),
                title: child.title.clone().unwrap_or_else(|| "子代理".into()),
                updated_at: child.start.clone(),
                ..Default::default()
            });
        }
    }
    let mut sessions: Vec<T3FloatingBallSession> = Vec::new();
    let mut live_count = 0usize;
    let mut working_count = 0usize;
    let mut waiting_count = 0usize;
    let mut blocked_count = 0usize;
    let mut unread_count = 0usize;

    for row in candidate_rows {
        let CandidateThreadRow {
            thread_id,
            project_id,
            project_title,
            workspace_root_raw,
            title,
            default_provider,
            updated_at,
            payload_json,
        } = row;

        let payload: Value = serde_json::from_str(&payload_json).unwrap_or(Value::Null);
        let settled_at = payload.get("settledAt").and_then(|v| v.as_str()).unwrap_or("");
        let unsettled_at = payload.get("unsettledAt").and_then(|v| v.as_str()).unwrap_or("");
        let is_settled =
            !settled_at.is_empty() && (unsettled_at.is_empty() || ts_gt(settled_at, unsettled_at));
        if is_settled {
            continue;
        }
        // Skip genuine subagent threads in floating ball, but NEVER drop user-created
        // fork / handoff / compact threads (`relationshipToParent: "fork"`).
        let is_child = is_t3_subagent_thread(&thread_id, &payload, Some(&subagents.parents));
        if !group_children && is_child {
            continue;
        }
        if group_children {
            let relationship = payload
                .pointer("/lineage/relationshipToParent")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_ascii_lowercase();
            if matches!(relationship.as_str(), "fork" | "handoff" | "compact")
                || (relationship.is_empty() && !payload["forkedFrom"].is_null())
            {
                subagents.parents.remove(&thread_id);
                subagents.projected.remove(&thread_id);
            } else if is_child {
                if let Some(parent) = payload
                    .pointer("/lineage/parentThreadId")
                    .and_then(Value::as_str)
                {
                    subagents
                        .parents
                        .entry(thread_id.clone())
                        .or_insert_with(|| parent.to_string());
                }
            }
        }
        let child = subagents.projected.get(&thread_id);

        let provider = payload
            .get("modelSelection")
            .and_then(|m| m.get("instanceId").or_else(|| m.get("provider")))
            .and_then(|v| v.as_str())
            .unwrap_or(&default_provider)
            .to_string();

        let active_pt_hint = payload
            .get("activeProviderThreadId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty());

        let latest_run = latest_run_by_thread.get(&thread_id);
        let run_id = latest_run.map(|r| r.run_id.as_str()).unwrap_or("");
        let own_status = child
            .map(|c| c.status.as_str())
            .unwrap_or_else(|| latest_run.map_or("idle", |r| r.status.as_str()));
        let run_requested_at = child
            .map(|c| c.start.as_str())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| latest_run.map_or("", |r| r.requested_at.as_str()));
        let own_is_running = server_online
            && (is_live_t3_status(own_status)
                || (child.is_some() && matches!(own_status, "working" | "blocked")));
        let summary = subagents
            .by_parent
            .get(&thread_id)
            .filter(|_| !group_children);
        let active_subagent_count = summary.map_or(0, |s| s.active_subagent_count);
        let (pt_wait_count, pt_wait_title) = if server_online {
            resolve_t3_awaited_background_tasks(
                &thread_id,
                active_pt_hint,
                &pt_ctx_by_id,
                &pt_ctx_latest_by_thread,
            )
        } else {
            (0, None)
        };
        let (wf_wait_count, wf_wait_title) = active_workflow_waits
            .get(&thread_id)
            .cloned()
            .unwrap_or((0, None));
        let waiting_task_count = if server_online {
            pt_wait_count + wf_wait_count
        } else {
            0
        };
        let waiting_task_title = if waiting_task_count > 0 {
            pt_wait_title.or(wf_wait_title)
        } else {
            None
        };
        let child_waiting = child.is_some() && own_status == "waiting";
        let is_actively_working = (own_is_running && !child_waiting) || active_subagent_count > 0;
        let is_waiting =
            server_online && !is_actively_working && (waiting_task_count > 0 || child_waiting);
        let is_running = is_actively_working || is_waiting;
        let is_blocked = (own_is_running
            && (own_status == "blocked"
                || has_current_request(&pending_request_at, &thread_id, run_requested_at)))
            || summary.is_some_and(|s| s.has_blocked_subagent);

        // Evaluate a background failure as the parent's terminal event, keeping the
        // parent thread/run identity for navigation, read and dismissal watermarks.
        let bubbled = summary.and_then(|s| s.failure.as_ref());
        let (run_st, run_completed_at) = match bubbled {
            Some(f) => (f.status.as_str(), f.at.as_str()),
            None => (
                own_status,
                child
                    .map(|c| c.end.as_str())
                    .unwrap_or_else(|| latest_run.map_or("", |r| r.completed_at.as_str())),
            ),
        };

        // Do NOT trust T3's `lastVisitedAt`: T3 automatically bumps `lastVisitedAt` ~15-60ms
        // after completion on the active tab (even in background) and ~120s after completion on
        // all idle background threads, which caused unread red dots to vanish silently.
        // Instead rely solely on AI-PM's own `baseline_at` + `session_read_watermarks` (plus
        // natural clearing when a new run starts, the thread is settled/archived, or 24h passes).
        let wm_key = format!("t3:{}", thread_id.to_lowercase());
        let local_seen = watermarks.get(&wm_key).map(|s| s.as_str()).unwrap_or("");
        let effective_seen = max_ts(baseline_at, local_seen);

        let dismiss_key = format!("t3-dismiss:{}", thread_id.to_lowercase());
        let dismissed_at = watermarks.get(&dismiss_key).map(|s| s.as_str()).unwrap_or("");
        let is_dismissed =
            !dismissed_at.is_empty() && !run_completed_at.is_empty() && ts_gte(dismissed_at, run_completed_at);

        // True terminal-run unread check: notify on `completed`, `failed`, and `interrupted`
        // (keep user-initiated `cancelled` / `rolled_back` quiet). Metadata-only updates
        // (`thread.unarchive`, `pin`, `rename`, imported cards with no run) never false-trigger.
        let is_notable_terminal = matches!(run_st, "completed" | "failed" | "interrupted")
            || (group_children && run_st == "rate_limited");
        let is_run_unread = !is_blocked
            && !is_running
            && !is_dismissed
            && is_notable_terminal
            && !run_completed_at.is_empty()
            && ts_gte(run_completed_at, &cutoff_24h)
            && ts_gt(run_completed_at, effective_seen);

        // Explicit manual unread signal from T3 (`orchestration_events` `thread.marked-unread`),
        // cleared by a higher-sequence visit/run/settle/archive event or AI-PM read/dismiss watermark.
        let manual_unread_at = manual_unread_by_thread
            .get(&thread_id)
            .filter(|_| bubbled.is_none())
            .map(|s| s.as_str())
            .filter(|m_at| {
                !is_blocked
                    && !is_running
                    && ts_gte(m_at, &cutoff_72h)
                    && ts_gt(m_at, effective_seen)
                    && (dismissed_at.is_empty() || ts_gt(m_at, dismissed_at))
            });
        let is_unread = is_run_unread || manual_unread_at.is_some();

        let failure_detail = if let Some(f) = bubbled {
            latest_run_by_thread
                .get(&f.child_id)
                .and_then(|run| failure_by_run_id.get(&run.run_id))
                .or_else(|| failure_by_thread_id.get(&f.child_id))
        } else if !is_running && run_st == "failed" {
            if !run_id.is_empty() {
                failure_by_run_id
                    .get(run_id)
                    .or_else(|| failure_by_thread_id.get(&thread_id))
            } else {
                failure_by_thread_id.get(&thread_id)
            }
        } else {
            None
        };
        let is_rate_limited = (group_children && run_st == "rate_limited")
            || failure_detail.is_some_and(|d| d.is_rate_limited);

        // Only unresolved `rate_limited` runs remain sticky past read (up to 24h after `resetAt`,
        // or 72h when `resetAt` is absent). Plain `failed` runs follow the standard 24h unread
        // lifecycle so viewing or marking read clears them cleanly.
        let rate_limit_within_window = if is_rate_limited {
            if let Some(reset_ms) = failure_detail
                .and_then(|d| d.reset_at.as_deref())
                .and_then(parse_rfc3339_epoch_ms)
            {
                now.timestamp_millis() <= reset_ms + 24 * 3600 * 1000
                    || ts_gte(run_completed_at, &cutoff_24h)
            } else {
                ts_gte(run_completed_at, &cutoff_72h)
            }
        } else {
            false
        };
        let is_sticky_issue = !is_blocked
            && !is_running
            && matches!(run_st, "failed" | "rate_limited")
            && is_rate_limited
            && !run_completed_at.is_empty()
            && rate_limit_within_window
            && !is_dismissed;

        // Question / decision detection (`needs_reply` -> "待回复") only highlights unread
        // completions; once seen or marked read, the session clears cleanly without sticking.
        let candidate_completed_question = is_unread
            && !is_blocked
            && !is_running
            && run_st == "completed";
        let needs_reply = if candidate_completed_question {
            load_latest_assistant_reply_text(conn, &thread_id, run_id)
                .map(|txt| assistant_reply_looks_like_question(&txt))
                .unwrap_or(false)
        } else {
            false
        };

        let quiet = !is_blocked && !is_running && !is_unread && !is_sticky_issue;
        if quiet && !(group_children && subagents.by_parent.contains_key(&thread_id)) {
            continue;
        }

        let (state, is_live) = if quiet {
            ("idle".to_string(), false)
        } else if is_blocked {
            blocked_count += 1;
            live_count += 1;
            ("blocked".to_string(), true)
        } else if is_actively_working {
            working_count += 1;
            live_count += 1;
            ("working".to_string(), true)
        } else if is_waiting {
            waiting_count += 1;
            live_count += 1;
            ("waiting".to_string(), true)
        } else {
            if is_unread {
                unread_count += 1;
            }
            let st = if group_children && run_st == "idle" && is_unread {
                "completed".to_string()
            } else if is_rate_limited {
                "rate_limited".to_string()
            } else {
                run_st.to_string()
            };
            (st, false)
        };

        let mut hosted = native_ids_by_thread.remove(&thread_id).unwrap_or_default();
        if let Some(summary) = summary {
            for child in &summary.active_child_ids {
                hosted.extend(native_ids_by_thread.remove(child).unwrap_or_default());
            }
        }
        for nid in &hosted {
            all_hosted_native_ids.insert(nid.to_lowercase());
        }

        let display_updated_at = if let Some(m_at) = manual_unread_at {
            if !run_completed_at.is_empty() {
                max_ts(run_completed_at, m_at).to_string()
            } else {
                m_at.to_string()
            }
        } else if (is_unread || is_sticky_issue) && !run_completed_at.is_empty() {
            run_completed_at.to_string()
        } else {
            updated_at
        };

        let (active_provider_thread_id, context_used_tokens, context_max_tokens) =
            resolve_t3_thread_context(
                &thread_id,
                &provider,
                active_pt_hint,
                &pt_ctx_by_id,
                &pt_ctx_latest_by_thread,
            );

        sessions.push(T3FloatingBallSession {
            children: Vec::new(),
            inline_parent_id: subagents
                .parents
                .get(&thread_id)
                .filter(|_| child.is_some_and(|c| c.inline))
                .cloned(),
            thread_id,
            project_id,
            project_title,
            workspace_root: normalize_display_path(&workspace_root_raw),
            title: child.and_then(|c| c.title.clone()).unwrap_or(title),
            provider,
            state,
            is_live,
            is_unread,
            marked_unread_at: manual_unread_at.map(|s| s.to_string()),
            is_sticky_issue,
            needs_reply,
            updated_at: display_updated_at,
            active_subagent_count,
            active_subagent_title: summary.and_then(|s| s.active_subagent_titles.first().cloned()),
            failed_subagent_title: bubbled.and_then(|f| f.title.clone()),
            waiting_task_count,
            waiting_task_title,
            started_at: if own_is_running {
                (!run_requested_at.is_empty()).then(|| run_requested_at.to_string())
            } else if active_subagent_count > 0 {
                summary.and_then(|s| s.earliest_active_started_at.clone())
            } else if is_waiting {
                if !run_completed_at.is_empty() {
                    Some(run_completed_at.to_string())
                } else {
                    (!run_requested_at.is_empty()).then(|| run_requested_at.to_string())
                }
            } else {
                None
            },
            latest_run_id: (!run_id.is_empty()).then(|| run_id.to_string()),
            failure_class: failure_detail.and_then(|d| d.class.clone()),
            failure_message: failure_detail.and_then(|d| d.message.clone()),
            reset_at: failure_detail.and_then(|d| d.reset_at.clone()),
            hosted_native_ids: hosted,
            active_provider_thread_id,
            context_used_tokens,
            context_max_tokens,
        });
    }

    if group_children {
        let (grouped, counts) =
            crate::floating_ball_groups::group_rows(sessions, &subagents.parents);
        sessions = grouped;
        live_count = counts.live;
        working_count = counts.working;
        waiting_count = counts.waiting;
        blocked_count = counts.blocked;
        unread_count = counts.unread;
    }
    sessions.sort_by(|a, b| {
        let rank = |s: &T3FloatingBallSession| {
            if s.is_live && s.state == "blocked" {
                0
            } else if s.state == "rate_limited" {
                1
            } else if (s.is_unread || s.is_sticky_issue)
                && matches!(s.state.as_str(), "failed" | "interrupted")
            {
                2
            } else if s.is_unread && s.needs_reply {
                3
            } else if s.is_unread {
                4
            } else if s.is_live && s.state != "waiting" {
                5
            } else if s.is_live && s.state == "waiting" {
                6
            } else {
                7
            }
        };
        rank(a).cmp(&rank(b)).then_with(|| {
            if ts_gt(&b.updated_at, &a.updated_at) {
                std::cmp::Ordering::Greater
            } else if ts_gt(&a.updated_at, &b.updated_at) {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Equal
            }
        })
    });

    Ok(T3FloatingBallSnapshot {
        server_online,
        live_count,
        working_count,
        waiting_count,
        blocked_count,
        unread_count,
        sessions,
        hosted_native_ids: all_hosted_native_ids.into_iter().collect(),
    })
}


#[test]
fn persistent_snapshot_hot_probe() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("userdata")).unwrap();
    let conn = Connection::open(dir.path().join("userdata/statev2.sqlite")).unwrap();
    conn.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE probe(n)").unwrap();
    let home = std::env::var("AIPM_BENCH_T3_HOME").unwrap_or_else(|_|dir.path().display().to_string());
    let wm = HashMap::new();
    let snapshot = || get_t3_floating_ball_snapshot(Some(&home), "", &wm, false).unwrap();
    let start = Instant::now();
    let first = snapshot();
    let cold = start.elapsed();
    let start = Instant::now();
    for _ in 0..1000 {
        std::hint::black_box(snapshot());
    }
    println!(
        "PERF T3 cold={cold:?} warm={:?} sessions={}",
        start.elapsed() / 1000,
        first.sessions.len()
    );
    if home == dir.path().display().to_string() {
        conn.execute("INSERT INTO probe VALUES(1)",[]).unwrap();
        let mut map=READERS.get().unwrap().lock().unwrap();
        let r=map.get_mut(dir.path()).unwrap();
        let prev=r.projection.as_ref().unwrap().version;
        r.snapshot("baseline", &wm, false).unwrap();
        r.snapshot("baseline", &wm, true).unwrap();
        assert!(r.projection.as_ref().unwrap().group_children);
        assert_ne!(r.projection.as_ref().unwrap().version,prev);
        assert_eq!(r.projection.as_ref().unwrap().baseline,"baseline");
        map.remove(dir.path());
    }
}
