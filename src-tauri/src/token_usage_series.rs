use crate::db::Database;
use crate::models::ProjectRecord;
use crate::token_usage_range::{
    collect_files, get_token_usage_range_at, has_bytes, DailyTokenBucket, ProjectCwdMatcher,
    TokenRangeCoverage,
};
use chrono::{DateTime, Duration, Local, NaiveDate, TimeZone, Timelike};
use rayon::prelude::*;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration as StdDuration, Instant, UNIX_EPOCH};

const UNASSIGNED_LABEL: &str = "未归属";
const ROLLUP_LABEL: &str = "历史归档（未分项目）";

#[derive(Clone)]
struct HourlyFileCheckpoint {
    head_prefix: Vec<u8>,
    byte_offset: u64,
    mtime_ns: u128,
    file_len: u64,
    first_cwd: Option<String>,
    dedup: HashMap<String, (i64, Option<String>, DailyTokenBucket)>,
    seq: u64,
    malformed: u64,
}

#[allow(clippy::type_complexity)]
static JOB_STATE_CWD_CACHE: OnceLock<Mutex<HashMap<PathBuf, (u128, u64, Vec<(String, String)>)>>> =
    OnceLock::new();
#[allow(clippy::type_complexity)]
static AGY_CONV_CWD_CACHE: OnceLock<
    Mutex<HashMap<PathBuf, ((u128, u64, u128, u64), Vec<(String, Vec<String>, String)>)>>,
> = OnceLock::new();
static HOURLY_JSONL_CACHE: OnceLock<Mutex<HashMap<PathBuf, HourlyFileCheckpoint>>> =
    OnceLock::new();

pub(crate) fn clear_in_memory_series_caches() {
    if let Some(m) = JOB_STATE_CWD_CACHE.get() {
        if let Ok(mut g) = m.lock() {
            g.clear();
        }
    }
    if let Some(m) = AGY_CONV_CWD_CACHE.get() {
        if let Ok(mut g) = m.lock() {
            g.clear();
        }
    }
    if let Some(m) = HOURLY_JSONL_CACHE.get() {
        if let Ok(mut g) = m.lock() {
            g.clear();
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsageSeriesQuery {
    pub preset: String, // "today" | "24h" | "14d" | "30d" | "all" | "custom"
    pub start_date: Option<String>,
    pub end_date: Option<String>,
    pub source: Option<String>,     // "auto" | "cc_switch" | "claude_jsonl"
    pub app_filter: Option<String>, // "all" | "claude" | "codex" | "workbuddy" | "other"
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenSeriesRow {
    pub bucket: String, // "YYYY-MM-DD" or "YYYY-MM-DD HH:00"
    pub project_id: Option<String>,
    pub project_name: String,
    pub app_type: String,
    pub is_rollup: bool,
    #[serde(flatten)]
    pub usage: DailyTokenBucket,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsageSeriesOverview {
    pub preset: String,
    pub granularity: String, // "hour" | "day"
    pub active_source: String, // "cc_switch" | "claude_jsonl"
    pub cc_switch_available: bool,
    pub app_filter: String,
    pub available_apps: Vec<String>,
    pub buckets: Vec<String>,
    pub start_label: String,
    pub end_label: String,
    pub previous_start_label: Option<String>,
    pub previous_end_label: Option<String>,
    pub rows: Vec<TokenSeriesRow>,
    pub previous_rows: Vec<TokenSeriesRow>,
    pub coverage: TokenRangeCoverage,
}

pub fn normalize_app_bucket(raw: &str) -> &'static str {
    let lower = raw.trim().to_ascii_lowercase();
    if lower == "claude" || lower == "claude-desktop" || lower == "claude-code" {
        "claude"
    } else if lower == "codex" {
        "codex"
    } else if lower == "antigravity" || lower == "agy" {
        "antigravity"
    } else if lower == "workbuddy" {
        "workbuddy"
    } else {
        "other"
    }
}

/// Normalizes a `cc-switch.db` `input_tokens` value into cache-exclusive (non-cached fresh)
/// input tokens so `DailyTokenBucket` (`total = input + output + cache_creation + cache_read`,
/// `billed = input + output + cache_creation`) never double-counts cache tokens.
///
/// Upstream `cc-switch` `input_token_semantics`:
/// - `2` (FRESH): already cache-exclusive.
/// - `1` (TOTAL): includes `cache_read_tokens + cache_creation_tokens` -> subtract both.
/// - `0` (LEGACY / column absent): cache-inclusive apps (`codex`, `gemini`, `grokbuild`, `agy`,
///   `antigravity`) include `cache_read_tokens` when `raw_input >= cache_read`.
pub(crate) fn normalize_cc_switch_input_tokens(
    raw_app: &str,
    raw_input: u64,
    cache_creation: u64,
    cache_read: u64,
    semantics: i64,
) -> u64 {
    match semantics {
        2 => raw_input,
        1 => raw_input.saturating_sub(cache_read.saturating_add(cache_creation)),
        _ => {
            let lower = raw_app.trim().to_ascii_lowercase();
            let cache_inclusive = matches!(
                lower.as_str(),
                "codex" | "gemini" | "grokbuild" | "agy" | "antigravity"
            );
            if cache_inclusive && raw_input >= cache_read {
                raw_input.saturating_sub(cache_read)
            } else {
                raw_input
            }
        }
    }
}

fn app_display_name(app_bucket: &str) -> &'static str {
    match app_bucket {
        "claude" => "Claude",
        "codex" => "Codex",
        "antigravity" => "Antigravity",
        "workbuddy" => "WorkBuddy",
        _ => "其他工具",
    }
}

fn matches_app_filter(app_bucket: &str, filter: &str) -> bool {
    filter == "all" || filter == app_bucket
}

fn sqlite_file_stamp(path: &Path) -> (u128, u64, u128, u64) {
    let meta_of = |p: &Path| -> (u128, u64) {
        fs::metadata(p)
            .ok()
            .map(|m| {
                let mtime = m
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                (mtime, m.len())
            })
            .unwrap_or((0, 0))
    };
    let (m1, l1) = meta_of(path);
    let mut wal_os = path.as_os_str().to_os_string();
    wal_os.push("-wal");
    let (m2, l2) = meta_of(Path::new(&wal_os));
    (m1, l1, m2, l2)
}

fn read_agy_conv_db_cached(db_path: &Path) -> Vec<(String, Vec<String>, String)> {
    if !db_path.is_file() {
        return Vec::new();
    }
    let stamp = sqlite_file_stamp(db_path);
    let cache = AGY_CONV_CWD_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some((cached_stamp, entries)) = guard.get(db_path) {
            if *cached_stamp == stamp {
                return entries.clone();
            }
        }
    }

    let Ok(conn) = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return Vec::new();
    };
    let _ = conn.busy_timeout(StdDuration::from_millis(500));

    let has_parent = cc_switch_table_has_column(&conn, "conversation_summaries", "parent_conversation_id");
    let sql = if has_parent {
        "SELECT conversation_id, COALESCE(workspace_uris, ''), COALESCE(parent_conversation_id, '')
         FROM conversation_summaries"
    } else {
        "SELECT conversation_id, COALESCE(workspace_uris, ''), ''
         FROM conversation_summaries"
    };
    let mut entries = Vec::new();
    if let Ok(mut stmt) = conn.prepare(sql) {
        if let Ok(mut rows) = stmt.query([]) {
            while let Ok(Some(row)) = rows.next() {
                let cid: String = row.get(0).unwrap_or_default();
                let cid = cid.trim();
                if cid.is_empty() {
                    continue;
                }
                let ws_raw: String = row.get(1).unwrap_or_default();
                let parent: String = row.get(2).unwrap_or_default();
                let ws_list: Vec<String> = crate::antigravity::parse_workspace_uris(&ws_raw)
                    .into_iter()
                    .filter(|p| !p.trim().is_empty())
                    .collect();
                let parent_trimmed = parent.trim();
                if !ws_list.is_empty() || !parent_trimmed.is_empty() {
                    entries.push((cid.to_string(), ws_list, parent_trimmed.to_string()));
                }
            }
        }
    }

    if let Ok(mut guard) = cache.lock() {
        if guard.len() > 64 {
            guard.clear();
        }
        guard.insert(db_path.to_path_buf(), (stamp, entries.clone()));
    }
    entries
}

fn push_session_cwd(map: &mut HashMap<String, Vec<String>>, sid: String, cwd: String) {
    let trimmed = cwd.trim();
    if sid.is_empty() || trimmed.is_empty() {
        return;
    }
    let list = map.entry(sid).or_default();
    if !list.iter().any(|existing| existing == trimmed) {
        list.push(trimmed.to_string());
    }
}

fn match_project_for_session<'a>(
    sid: Option<&str>,
    session_cwds: &HashMap<String, Vec<String>>,
    matcher: &ProjectCwdMatcher<'a, ProjectRecord>,
) -> Option<&'a ProjectRecord> {
    let cwds = sid.and_then(|s| session_cwds.get(s))?;
    for cwd in cwds {
        if let Some(proj) = matcher.match_cwd(Some(cwd.as_str())) {
            return Some(proj);
        }
    }
    None
}

fn collect_agy_session_cwds(
    home_dir: Option<&Path>,
    t3_home: Option<&Path>,
    out: &mut HashMap<String, Vec<String>>,
) {
    let mut conv_dbs: Vec<PathBuf> = Vec::new();
    if let Some(t3) = t3_home {
        let agy_root = t3.join("userdata").join("providers").join("antigravity");
        if let Ok(entries) = fs::read_dir(&agy_root) {
            for entry in entries.flatten() {
                let base = entry.path();
                if !base.is_dir() {
                    continue;
                }
                let acp_db = base.join("antigravity-acp").join("conversation_summaries.db");
                if acp_db.is_file() {
                    conv_dbs.push(acp_db);
                }
                let direct_db = base.join("conversation_summaries.db");
                if direct_db.is_file() {
                    conv_dbs.push(direct_db);
                }
            }
        }
    }
    if let Some(home) = home_dir {
        let desktop_db = crate::antigravity::agy_desktop_conv_db_path_at(home);
        if desktop_db.is_file() {
            conv_dbs.push(desktop_db);
        }
        let cli_db = crate::antigravity::agy_cli_conv_db_path_at(home);
        if cli_db.is_file() {
            conv_dbs.push(cli_db);
        }
    }

    let mut direct_ws: HashMap<String, Vec<String>> = HashMap::new();
    let mut parent_map: HashMap<String, String> = HashMap::new();
    for db_path in conv_dbs {
        for (cid, ws_list, parent) in read_agy_conv_db_cached(&db_path) {
            for ws in ws_list {
                push_session_cwd(&mut direct_ws, cid.clone(), ws);
            }
            if !parent.is_empty() {
                parent_map.entry(cid).or_insert(parent);
            }
        }
    }

    for (cid, ws_list) in &direct_ws {
        for ws in ws_list {
            push_session_cwd(out, cid.clone(), ws.clone());
        }
    }
    // Resolve subagent conversations along `parent_conversation_id` so child sessions
    // inherit their parent conversation's workspace paths.
    for cid in parent_map.keys() {
        if direct_ws.contains_key(cid) {
            continue;
        }
        let mut cur = parent_map.get(cid).map(String::as_str);
        let mut hops = 0u8;
        while let Some(pid) = cur {
            if hops >= 16 || pid == cid.as_str() {
                break;
            }
            if let Some(ws_list) = direct_ws.get(pid) {
                for ws in ws_list {
                    push_session_cwd(out, cid.clone(), ws.clone());
                }
                break;
            }
            cur = parent_map.get(pid).map(String::as_str);
            hops += 1;
        }
    }
}

fn build_session_cwd_map(
    db: &Database,
    claude_root: &Path,
    home_dir: Option<&Path>,
    t3_home: Option<&Path>,
) -> HashMap<String, Vec<String>> {
    let projects_dir = claude_root.join("projects");
    if projects_dir.is_dir() {
        let _ = crate::telemetry::sync_claude_files_at(db, &projects_dir, false);
    }
    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    if let Ok(claude_cwds) = crate::telemetry::query_claude_session_cwd_map(db) {
        for (sid, cwd) in claude_cwds {
            push_session_cwd(&mut map, sid, cwd);
        }
    }
    if let Ok(codex_sessions) = crate::telemetry::query_codex_sessions(db, true) {
        for s in codex_sessions {
            if let Some(cwd) = s.cwd.filter(|c| !c.trim().is_empty()) {
                push_session_cwd(&mut map, s.id, cwd);
            }
        }
    }
    if let Ok(agy_sessions) = crate::telemetry::query_agy_sessions(db) {
        for s in agy_sessions {
            if let Some(cwd) = s.cwd.filter(|c| !c.trim().is_empty()) {
                push_session_cwd(&mut map, s.id.clone(), cwd);
            }
            for ws in s.workspaces {
                if !ws.trim().is_empty() {
                    push_session_cwd(&mut map, s.id.clone(), ws);
                }
            }
        }
    }
    collect_agy_session_cwds(home_dir, t3_home, &mut map);
    // Backfill session IDs launched inside T3 Code (`native_claude_uuid` / `active_provider_thread_id`
    // / `thread_id`) from indexed `telemetry_t3_threads` so rotated or T3-hosted sessions still attribute.
    if let Ok(t3_cwds) = crate::telemetry::query_t3_session_cwd_map(db) {
        for (sid, ws) in t3_cwds {
            push_session_cwd(&mut map, sid, ws);
        }
    }
    let job_cache = JOB_STATE_CWD_CACHE.get_or_init(|| Mutex::new(HashMap::new()));

    for sub in ["jobs", "jobs-stealth"] {
        let dir = claude_root.join(sub);
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let state_path = entry.path().join("state.json");
            let Ok(meta) = fs::metadata(&state_path) else {
                continue;
            };
            let mtime_ns = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let len = meta.len();

            if let Ok(guard) = job_cache.lock() {
                if let Some((cm, cl, pairs)) = guard.get(&state_path) {
                    if *cm == mtime_ns && *cl == len {
                        for (sid, cwd) in pairs {
                            push_session_cwd(&mut map, sid.clone(), cwd.clone());
                        }
                        continue;
                    }
                }
            }

            let Ok(raw) = fs::read_to_string(&state_path) else {
                continue;
            };
            let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
                continue;
            };
            let mut pairs = Vec::new();
            if let Some(cwd) = val
                .get("cwd")
                .and_then(|v| v.as_str())
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
            {
                for field in ["sessionId", "resumeSessionId", "id"] {
                    if let Some(sid) = val
                        .get(field)
                        .and_then(|v| v.as_str())
                        .map(|s| s.trim())
                        .filter(|s| !s.is_empty())
                    {
                        pairs.push((sid.to_string(), cwd.to_string()));
                        push_session_cwd(&mut map, sid.to_string(), cwd.to_string());
                    }
                }
            }
            if let Ok(mut guard) = job_cache.lock() {
                if guard.len() > 2048 {
                    guard.clear();
                }
                guard.insert(state_path, (mtime_ns, len, pairs));
            }
        }
    }
    map
}

fn project_display(project: &ProjectRecord) -> String {
    project
        .display_name
        .as_deref()
        .filter(|n| !n.trim().is_empty())
        .unwrap_or(&project.folder_name)
        .to_string()
}

fn local_day_start_ts(date: NaiveDate) -> i64 {
    let naive = date.and_hms_opt(0, 0, 0).unwrap_or_default();
    Local
        .from_local_datetime(&naive)
        .earliest()
        .or_else(|| Local.from_local_datetime(&naive).latest())
        .map(|dt| dt.timestamp())
        .unwrap_or(0)
}

fn format_hour_bucket(dt: &DateTime<Local>) -> String {
    dt.format("%Y-%m-%d %H:00").to_string()
}

fn enumerate_date_buckets(start: NaiveDate, end: NaiveDate) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = start;
    while cur <= end {
        out.push(cur.format("%Y-%m-%d").to_string());
        cur += Duration::days(1);
    }
    out
}

fn open_cc_switch_readonly(path: &Path) -> Result<Connection, String> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("只读打开 cc-switch.db 失败: {e}"))?;
    let _ = conn.busy_timeout(StdDuration::from_millis(2000));
    Ok(conn)
}

fn cc_switch_table_has_column(conn: &Connection, table: &str, column: &str) -> bool {
    let sql = format!("PRAGMA table_info({table})");
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return false;
    };
    let Ok(mut rows) = stmt.query_map([], |r| r.get::<_, String>(1)) else {
        return false;
    };
    rows.any(|r| r.is_ok_and(|c| c.eq_ignore_ascii_case(column)))
}

#[derive(Debug, Clone, Default)]
struct CcSwitchAgyCutoff {
    /// Earliest unix timestamp of any Antigravity request in `cc-switch.db`.
    min_ts: Option<i64>,
    /// Earliest local date (`YYYY-MM-DD`) of any Antigravity row in `cc-switch.db`
    /// (`proxy_request_logs` or `usage_daily_rollups`).
    min_date: Option<String>,
}

struct SeriesLookupRoots<'a> {
    claude_root: &'a Path,
    home_dir: Option<&'a Path>,
    t3_home: Option<&'a Path>,
}

fn query_cc_switch_series(
    db: &Database,
    cc_switch_db: &Path,
    roots: &SeriesLookupRoots<'_>,
    query: &TokenUsageSeriesQuery,
    now: DateTime<Local>,
    started: Instant,
) -> Result<(TokenUsageSeriesOverview, CcSwitchAgyCutoff), String> {
    let conn = open_cc_switch_readonly(cc_switch_db)?;
    let app_filter = query
        .app_filter
        .as_deref()
        .unwrap_or("all")
        .trim()
        .to_ascii_lowercase();
    let app_filter = match app_filter.as_str() {
        "claude" | "codex" | "antigravity" | "workbuddy" | "other" => app_filter,
        _ => "all".to_string(),
    };

    let projects = db.list_projects()?;
    let project_matcher = ProjectCwdMatcher::from_items(&projects, |p| p);
    let session_cwds = build_session_cwd_map(db, roots.claude_root, roots.home_dir, roots.t3_home);

    let today = now.date_naive();
    let preset = query.preset.as_str();

    // Determine earliest proxy date per app_bucket so rollups never double-count days present in
    // proxy_request_logs AND importing an older session for one app never erases rollups of other apps.
    let mut proxy_min_date_by_app: HashMap<String, String> = HashMap::new();
    let mut proxy_min_date: Option<NaiveDate> = None;
    if let Ok(mut stmt) = conn.prepare(
        "SELECT app_type, MIN(created_at) FROM proxy_request_logs
         WHERE (COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)
                + COALESCE(cache_creation_tokens, 0) + COALESCE(cache_read_tokens, 0)) > 0
            OR (status_code >= 200 AND status_code < 300)
         GROUP BY app_type",
    ) {
        if let Ok(mut rows) = stmt.query([]) {
            while let Ok(Some(r)) = rows.next() {
                let raw_app: String = r.get(0).unwrap_or_default();
                let min_ts: Option<i64> = r.get(1).unwrap_or(None);
                if let Some(dt) = min_ts.and_then(|ts| Local.timestamp_opt(ts, 0).single()) {
                    let d = dt.date_naive();
                    proxy_min_date = Some(match proxy_min_date {
                        Some(cur) => cur.min(d),
                        None => d,
                    });
                    let d_str = d.format("%Y-%m-%d").to_string();
                    let bucket = normalize_app_bucket(&raw_app).to_string();
                    proxy_min_date_by_app
                        .entry(bucket)
                        .and_modify(|cur| {
                            if d_str < *cur {
                                *cur = d_str.clone();
                            }
                        })
                        .or_insert(d_str);
                }
            }
        }
    }
    let rollup_min_date: Option<NaiveDate> = conn
        .query_row("SELECT MIN(date) FROM usage_daily_rollups", [], |r| {
            r.get::<_, Option<String>>(0)
        })
        .unwrap_or(None)
        .and_then(|s| NaiveDate::parse_from_str(&s, "%Y-%m-%d").ok());

    // Determine earliest Antigravity coverage in `cc-switch.db` so `merge_t3_agy_turns_into_series`
    // only backfills strictly earlier history and never double-counts cc-switch Antigravity logs.
    let proxy_agy_min_ts: Option<i64> = conn
        .query_row(
            "SELECT MIN(created_at) FROM proxy_request_logs
             WHERE LOWER(TRIM(app_type)) IN ('antigravity', 'agy')
               AND ((COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)
                     + COALESCE(cache_creation_tokens, 0) + COALESCE(cache_read_tokens, 0)) > 0
                    OR (status_code >= 200 AND status_code < 300))",
            [],
            |r| r.get(0),
        )
        .unwrap_or(None);
    let rollup_agy_min_date: Option<String> = conn
        .query_row(
            "SELECT MIN(date) FROM usage_daily_rollups
             WHERE LOWER(TRIM(app_type)) IN ('antigravity', 'agy')",
            [],
            |r| r.get::<_, Option<String>>(0),
        )
        .unwrap_or(None);
    let proxy_agy_min_date = proxy_agy_min_ts
        .and_then(|ts| Local.timestamp_opt(ts, 0).single())
        .map(|dt| dt.format("%Y-%m-%d").to_string());
    let agy_cutoff_min_date = match (proxy_agy_min_date, rollup_agy_min_date) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    };
    let agy_cutoff = CcSwitchAgyCutoff {
        min_ts: proxy_agy_min_ts,
        min_date: agy_cutoff_min_date,
    };

    let mut available_apps_set: BTreeSet<String> = BTreeSet::new();
    let mut coverage = TokenRangeCoverage {
        source_exists: true,
        discovered_files: 1,
        parsed_files: 1,
        ..Default::default()
    };

    if preset == "today" || preset == "24h" {
        let (start_ts, end_ts, prev_start_ts, prev_end_ts, buckets, start_label, end_label, prev_start_label, prev_end_label) =
            if preset == "today" {
                let s_ts = local_day_start_ts(today);
                let e_ts = now.timestamp();
                let prev_day = today - Duration::days(1);
                let p_s = local_day_start_ts(prev_day);
                // Compare same elapsed window of yesterday for fairness
                let elapsed = (e_ts - s_ts).max(0);
                let p_e = p_s + elapsed;
                let mut bkts = Vec::with_capacity(24);
                for h in 0..24 {
                    bkts.push(format!("{} {:02}:00", today.format("%Y-%m-%d"), h));
                }
                (
                    s_ts,
                    e_ts,
                    p_s,
                    p_e,
                    bkts,
                    format!("{} 00:00", today.format("%Y-%m-%d")),
                    now.format("%Y-%m-%d %H:%M").to_string(),
                    Some(format!("{} 00:00", prev_day.format("%Y-%m-%d"))),
                    Some(
                        Local
                            .timestamp_opt(p_e, 0)
                            .single()
                            .map(|d| d.format("%Y-%m-%d %H:%M").to_string())
                            .unwrap_or_else(|| format!("{} 23:59", prev_day.format("%Y-%m-%d"))),
                    ),
                )
            } else {
                // Rolling 24-hour window aligned to the 24 displayed hour buckets (`start_hour..=now`)
                // so every included row lands inside `overview.buckets` (chart bar sum == KPI total).
                let end_hour = now
                    .with_minute(0)
                    .and_then(|d| d.with_second(0))
                    .and_then(|d| d.with_nanosecond(0))
                    .unwrap_or(now);
                let start_hour = end_hour - Duration::hours(23);
                let s_ts = start_hour.timestamp();
                let e_ts = now.timestamp();
                let p_e = s_ts - 1;
                let elapsed = (e_ts - s_ts).max(0);
                let p_s = p_e - elapsed;
                let mut bkts = Vec::with_capacity(24);
                for i in 0..24 {
                    let h = start_hour + Duration::hours(i);
                    bkts.push(format_hour_bucket(&h));
                }
                let start_dt = Local.timestamp_opt(s_ts, 0).single().unwrap_or(start_hour);
                let prev_start_dt = Local.timestamp_opt(p_s, 0).single().unwrap_or(start_hour);
                let prev_end_dt = Local.timestamp_opt(p_e, 0).single().unwrap_or(start_hour);
                (
                    s_ts,
                    e_ts,
                    p_s,
                    p_e,
                    bkts,
                    start_dt.format("%m-%d %H:%M").to_string(),
                    now.format("%m-%d %H:%M").to_string(),
                    Some(prev_start_dt.format("%m-%d %H:%M").to_string()),
                    Some(prev_end_dt.format("%m-%d %H:%M").to_string()),
                )
            };

        let mut cur_agg: BTreeMap<(String, String, String), TokenSeriesRow> = BTreeMap::new();
        let mut prev_agg: BTreeMap<(String, String, String), TokenSeriesRow> = BTreeMap::new();

        let has_cost = cc_switch_table_has_column(&conn, "proxy_request_logs", "total_cost_usd");
        let has_sem =
            cc_switch_table_has_column(&conn, "proxy_request_logs", "input_token_semantics");
        let cost_expr = if has_cost {
            "CAST(COALESCE(total_cost_usd, 0.0) AS REAL)"
        } else {
            "0.0"
        };
        let sem_expr = if has_sem {
            "COALESCE(input_token_semantics, 0)"
        } else {
            "0"
        };
        let sql = format!(
            "SELECT created_at, app_type, session_id,
                    COALESCE(input_tokens, 0), COALESCE(output_tokens, 0),
                    COALESCE(cache_creation_tokens, 0), COALESCE(cache_read_tokens, 0),
                    {cost_expr}, {sem_expr}
             FROM proxy_request_logs
             WHERE created_at >= ?1 AND created_at <= ?2
               AND ((COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)
                     + COALESCE(cache_creation_tokens, 0) + COALESCE(cache_read_tokens, 0)) > 0
                    OR (status_code >= 200 AND status_code < 300))"
        );
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("查询 cc-switch 请求日志失败: {e}"))?;

        let mut rows = stmt
            .query(rusqlite::params![prev_start_ts, end_ts])
            .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let ts: i64 = row.get(0).unwrap_or(0);
            let raw_app: String = row.get(1).unwrap_or_default();
            let sid: Option<String> = row.get(2).unwrap_or(None);
            let raw_input = row.get::<_, i64>(3).unwrap_or(0).max(0) as u64;
            let output = row.get::<_, i64>(4).unwrap_or(0).max(0) as u64;
            let cc = row.get::<_, i64>(5).unwrap_or(0).max(0) as u64;
            let cr = row.get::<_, i64>(6).unwrap_or(0).max(0) as u64;
            let raw_cost = row.get::<_, f64>(7).unwrap_or(0.0);
            let sem = row.get::<_, i64>(8).unwrap_or(0);
            let input = normalize_cc_switch_input_tokens(&raw_app, raw_input, cc, cr, sem);
            let cost_usd = if raw_cost.is_finite() {
                raw_cost.max(0.0)
            } else {
                0.0
            };

            let app_bucket = normalize_app_bucket(&raw_app);
            available_apps_set.insert(app_bucket.to_string());
            if !matches_app_filter(app_bucket, &app_filter) {
                continue;
            }
            let Some(dt) = Local.timestamp_opt(ts, 0).single() else {
                continue;
            };
            let bucket = format_hour_bucket(&dt);
            let usage = DailyTokenBucket {
                input_tokens: input,
                output_tokens: output,
                cache_creation_tokens: cc,
                cache_read_tokens: cr,
                messages: 1,
                cost_usd,
            };

            let matched =
                if app_bucket == "claude" || app_bucket == "codex" || app_bucket == "antigravity" {
                    match_project_for_session(sid.as_deref(), &session_cwds, &project_matcher)
                } else {
                    None
                };
            let (project_id, project_name) = match matched {
                Some(p) => (Some(p.id.clone()), project_display(p)),
                None if app_bucket == "claude" => (None, UNASSIGNED_LABEL.to_string()),
                None => (None, format!("{}（未归属）", app_display_name(app_bucket))),
            };

            let target = if ts >= start_ts && ts <= end_ts {
                &mut cur_agg
            } else if ts >= prev_start_ts && ts <= prev_end_ts {
                &mut prev_agg
            } else {
                continue;
            };
            let key = (
                bucket.clone(),
                project_id.clone().unwrap_or_default(),
                app_bucket.to_string(),
            );
            let entry = target.entry(key).or_insert_with(|| TokenSeriesRow {
                bucket,
                project_id,
                project_name,
                app_type: app_bucket.to_string(),
                is_rollup: false,
                usage: DailyTokenBucket::default(),
            });
            entry.usage.merge_from(&usage);
        }

        coverage.elapsed_ms = started.elapsed().as_millis() as u64;
        return Ok((
            TokenUsageSeriesOverview {
                preset: preset.to_string(),
                granularity: "hour".to_string(),
                active_source: "cc_switch".to_string(),
                cc_switch_available: true,
                app_filter,
                available_apps: available_apps_set.into_iter().collect(),
                buckets,
                start_label,
                end_label,
                previous_start_label: prev_start_label,
                previous_end_label: prev_end_label,
                rows: cur_agg.into_values().collect(),
                previous_rows: prev_agg.into_values().collect(),
                coverage,
            },
            agy_cutoff,
        ));
    }

    // Daily granularity: 14d | 30d | all | custom
    let (start_date, end_date, prev_range) = match preset {
        "14d" => {
            let s = today - Duration::days(13);
            let p_e = s - Duration::days(1);
            let p_s = p_e - Duration::days(13);
            (s, today, Some((p_s, p_e)))
        }
        "all" => {
            let earliest = match (rollup_min_date, proxy_min_date) {
                (Some(a), Some(b)) => a.min(b),
                (Some(a), None) => a,
                (None, Some(b)) => b,
                (None, None) => today - Duration::days(29),
            };
            (earliest.min(today), today, None)
        }
        "custom" => {
            let s_str = query.start_date.as_deref().ok_or("缺少开始日期")?;
            let e_str = query.end_date.as_deref().ok_or("缺少结束日期")?;
            let s = NaiveDate::parse_from_str(s_str, "%Y-%m-%d")
                .map_err(|_| "开始日期无效".to_string())?;
            let e = NaiveDate::parse_from_str(e_str, "%Y-%m-%d")
                .map_err(|_| "结束日期无效".to_string())?;
            if s > e {
                return Err("开始日期不能晚于结束日期".to_string());
            }
            if e > today {
                return Err("结束日期不能晚于今天".to_string());
            }
            let span = (e - s).num_days() + 1;
            let p_e = s - Duration::days(1);
            let p_s = p_e - Duration::days(span - 1);
            (s, e, Some((p_s, p_e)))
        }
        _ => {
            // Default "30d"
            let s = today - Duration::days(29);
            let p_e = s - Duration::days(1);
            let p_s = p_e - Duration::days(29);
            (s, today, Some((p_s, p_e)))
        }
    };

    let fetch_start = prev_range.map(|(ps, _)| ps).unwrap_or(start_date);
    let fetch_start_str = fetch_start.format("%Y-%m-%d").to_string();
    let end_str = end_date.format("%Y-%m-%d").to_string();
    let start_str = start_date.format("%Y-%m-%d").to_string();
    let prev_bounds = prev_range.map(|(ps, pe)| {
        (
            ps.format("%Y-%m-%d").to_string(),
            pe.format("%Y-%m-%d").to_string(),
        )
    });

    let mut cur_agg: BTreeMap<(String, String, String, bool), TokenSeriesRow> = BTreeMap::new();
    let mut prev_agg: BTreeMap<(String, String, String, bool), TokenSeriesRow> = BTreeMap::new();

    // 1. Read materialized incremental cc-switch hourly->daily rollups within [fetch_start, end_date]
    let _ = crate::telemetry::sync_cc_switch_hourly(db, cc_switch_db, false);
    if let Ok(daily_cc_rows) = crate::telemetry::query_cc_switch_daily_rows(db, &fetch_start_str, &end_str) {
        for r in daily_cc_rows {
            let app_bucket = r.app_type.as_str();
            available_apps_set.insert(r.app_type.clone());
            if !matches_app_filter(app_bucket, &app_filter) {
                continue;
            }
            let target = if r.date >= start_str && r.date <= end_str {
                &mut cur_agg
            } else if prev_bounds
                .as_ref()
                .is_some_and(|(ps, pe)| r.date >= *ps && r.date <= *pe)
            {
                &mut prev_agg
            } else {
                continue;
            };
            let sid_opt = if r.session_id.is_empty() {
                None
            } else {
                Some(r.session_id.as_str())
            };
            let matched =
                if app_bucket == "claude" || app_bucket == "codex" || app_bucket == "antigravity" {
                    match_project_for_session(sid_opt, &session_cwds, &project_matcher)
                } else {
                    None
                };
            let (project_id, project_name) = match matched {
                Some(p) => (Some(p.id.clone()), project_display(p)),
                None if app_bucket == "claude" => (None, UNASSIGNED_LABEL.to_string()),
                None => (None, format!("{}（未归属）", app_display_name(app_bucket))),
            };
            let key = (
                r.date.clone(),
                project_id.clone().unwrap_or_default(),
                r.app_type.clone(),
                false,
            );
            let entry = target.entry(key).or_insert_with(|| TokenSeriesRow {
                bucket: r.date,
                project_id,
                project_name,
                app_type: r.app_type,
                is_rollup: false,
                usage: DailyTokenBucket::default(),
            });
            entry.usage.merge_from(&DailyTokenBucket {
                input_tokens: r.input_tokens,
                output_tokens: r.output_tokens,
                cache_creation_tokens: r.cache_creation_tokens,
                cache_read_tokens: r.cache_read_tokens,
                messages: r.req_count,
                cost_usd: r.cost_usd,
            });
        }
    }

    // 2. Read usage_daily_rollups ONLY for dates strictly earlier than each app_bucket's proxy_min_date
    // (per-app cutoff ensures an older imported session for one app never erases rollups of other apps).
    {
        let has_rollup_cost =
            cc_switch_table_has_column(&conn, "usage_daily_rollups", "total_cost_usd");
        let has_rollup_sem =
            cc_switch_table_has_column(&conn, "usage_daily_rollups", "input_token_semantics");
        let cost_expr = if has_rollup_cost {
            "CAST(COALESCE(total_cost_usd, 0.0) AS REAL)"
        } else {
            "0.0"
        };
        let sem_expr = if has_rollup_sem {
            "COALESCE(input_token_semantics, 0)"
        } else {
            "0"
        };
        let rollup_sql = format!(
            "SELECT date, app_type, COALESCE(request_count, 0),
                    COALESCE(input_tokens, 0), COALESCE(output_tokens, 0),
                    COALESCE(cache_creation_tokens, 0), COALESCE(cache_read_tokens, 0),
                    {cost_expr}, {sem_expr}
             FROM usage_daily_rollups
             WHERE date >= ?1 AND date <= ?2"
        );
        if let Ok(mut stmt) = conn.prepare(&rollup_sql) {
            if let Ok(mut rows) = stmt.query(rusqlite::params![fetch_start_str, end_str]) {
                while let Ok(Some(row)) = rows.next() {
                    let date_str: String = row.get(0).unwrap_or_default();
                    let raw_app: String = row.get(1).unwrap_or_default();
                    let app_bucket = normalize_app_bucket(&raw_app);
                    if let Some(app_cutoff) = proxy_min_date_by_app.get(app_bucket) {
                        if date_str.as_str() >= app_cutoff.as_str() {
                            continue;
                        }
                    }
                    let reqs = row.get::<_, i64>(2).unwrap_or(0).max(0) as u64;
                    let raw_input = row.get::<_, i64>(3).unwrap_or(0).max(0) as u64;
                    let output = row.get::<_, i64>(4).unwrap_or(0).max(0) as u64;
                    let cc = row.get::<_, i64>(5).unwrap_or(0).max(0) as u64;
                    let cr = row.get::<_, i64>(6).unwrap_or(0).max(0) as u64;
                    let raw_cost = row.get::<_, f64>(7).unwrap_or(0.0);
                    let sem = row.get::<_, i64>(8).unwrap_or(0);
                    let input = normalize_cc_switch_input_tokens(&raw_app, raw_input, cc, cr, sem);
                    let cost_usd = if raw_cost.is_finite() {
                        raw_cost.max(0.0)
                    } else {
                        0.0
                    };

                    available_apps_set.insert(app_bucket.to_string());
                    if !matches_app_filter(app_bucket, &app_filter) {
                        continue;
                    }
                    let target = if date_str >= start_str && date_str <= end_str {
                        &mut cur_agg
                    } else if prev_bounds
                        .as_ref()
                        .is_some_and(|(ps, pe)| date_str >= *ps && date_str <= *pe)
                    {
                        &mut prev_agg
                    } else {
                        continue;
                    };
                    let key = (
                        date_str.clone(),
                        String::new(),
                        app_bucket.to_string(),
                        true,
                    );
                    let entry = target.entry(key).or_insert_with(|| TokenSeriesRow {
                        bucket: date_str,
                        project_id: None,
                        project_name: ROLLUP_LABEL.to_string(),
                        app_type: app_bucket.to_string(),
                        is_rollup: true,
                        usage: DailyTokenBucket::default(),
                    });
                    entry.usage.merge_from(&DailyTokenBucket {
                        input_tokens: input,
                        output_tokens: output,
                        cache_creation_tokens: cc,
                        cache_read_tokens: cr,
                        messages: reqs,
                        cost_usd,
                    });
                }
            }
        }
    }

    coverage.elapsed_ms = started.elapsed().as_millis() as u64;
    Ok((
        TokenUsageSeriesOverview {
            preset: preset.to_string(),
            granularity: "day".to_string(),
            active_source: "cc_switch".to_string(),
            cc_switch_available: true,
            app_filter,
            available_apps: available_apps_set.into_iter().collect(),
            buckets: enumerate_date_buckets(start_date, end_date),
            start_label: start_str,
            end_label: end_str,
            previous_start_label: prev_bounds.as_ref().map(|(ps, _)| ps.clone()),
            previous_end_label: prev_bounds.as_ref().map(|(_, pe)| pe.clone()),
            rows: cur_agg.into_values().collect(),
            previous_rows: prev_agg.into_values().collect(),
            coverage,
        },
        agy_cutoff,
    ))
}

#[derive(Debug, Deserialize)]
struct HourlyRawLine {
    timestamp: Option<String>,
    cwd: Option<String>,
    message: Option<HourlyRawMessage>,
}

#[derive(Debug, Deserialize)]
struct HourlyRawMessage {
    id: Option<String>,
    usage: Option<HourlyRawUsage>,
}

#[derive(Debug, Deserialize)]
struct HourlyRawUsage {
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
    cache_read_input_tokens: Option<u64>,
}

fn query_jsonl_hourly_series(
    db: &Database,
    projects_dir: &Path,
    preset: &str,
    cc_switch_available: bool,
    now: DateTime<Local>,
    started: Instant,
) -> Result<TokenUsageSeriesOverview, String> {
    let today = now.date_naive();
    let (start_ts, end_ts, prev_start_ts, prev_end_ts, buckets, start_label, end_label, prev_start_label, prev_end_label) =
        if preset == "today" {
            let s_ts = local_day_start_ts(today);
            let e_ts = now.timestamp();
            let prev_day = today - Duration::days(1);
            let p_s = local_day_start_ts(prev_day);
            let elapsed = (e_ts - s_ts).max(0);
            let p_e = p_s + elapsed;
            let mut bkts = Vec::with_capacity(24);
            for h in 0..24 {
                bkts.push(format!("{} {:02}:00", today.format("%Y-%m-%d"), h));
            }
            (
                s_ts,
                e_ts,
                p_s,
                p_e,
                bkts,
                format!("{} 00:00", today.format("%Y-%m-%d")),
                now.format("%Y-%m-%d %H:%M").to_string(),
                Some(format!("{} 00:00", prev_day.format("%Y-%m-%d"))),
                Some(
                    Local
                        .timestamp_opt(p_e, 0)
                        .single()
                        .map(|d| d.format("%Y-%m-%d %H:%M").to_string())
                        .unwrap_or_else(|| format!("{} 23:59", prev_day.format("%Y-%m-%d"))),
                ),
            )
        } else {
            let end_hour = now
                .with_minute(0)
                .and_then(|d| d.with_second(0))
                .and_then(|d| d.with_nanosecond(0))
                .unwrap_or(now);
            let start_hour = end_hour - Duration::hours(23);
            let s_ts = start_hour.timestamp();
            let e_ts = now.timestamp();
            let p_e = s_ts - 1;
            let elapsed = (e_ts - s_ts).max(0);
            let p_s = p_e - elapsed;
            let mut bkts = Vec::with_capacity(24);
            for i in 0..24 {
                let h = start_hour + Duration::hours(i);
                bkts.push(format_hour_bucket(&h));
            }
            let start_dt = Local.timestamp_opt(s_ts, 0).single().unwrap_or(start_hour);
            let prev_start_dt = Local.timestamp_opt(p_s, 0).single().unwrap_or(start_hour);
            let prev_end_dt = Local.timestamp_opt(p_e, 0).single().unwrap_or(start_hour);
            (
                s_ts,
                e_ts,
                p_s,
                p_e,
                bkts,
                start_dt.format("%m-%d %H:%M").to_string(),
                now.format("%m-%d %H:%M").to_string(),
                Some(prev_start_dt.format("%m-%d %H:%M").to_string()),
                Some(prev_end_dt.format("%m-%d %H:%M").to_string()),
            )
        };

    let mut coverage = TokenRangeCoverage::default();
    let mut files = Vec::new();
    if projects_dir.is_dir() {
        coverage.source_exists = true;
        collect_files(projects_dir, &mut files, &mut coverage.failed_files);
    }
    coverage.discovered_files = files.len().min(u32::MAX as usize) as u32;

    let projects = db.list_projects()?;
    let project_matcher = ProjectCwdMatcher::from_items(&projects, |p| p);

    let mut cur_agg: BTreeMap<(String, String), TokenSeriesRow> = BTreeMap::new();
    let mut prev_agg: BTreeMap<(String, String), TokenSeriesRow> = BTreeMap::new();

    let hourly_cache = HOURLY_JSONL_CACHE.get_or_init(|| Mutex::new(HashMap::new()));

    let mut recent_paths: Vec<(PathBuf, u128, u64)> = Vec::new();
    for path in files {
        let Ok(meta) = fs::metadata(&path) else {
            coverage.failed_files = coverage.failed_files.saturating_add(1);
            continue;
        };
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok());
        let mtime_secs = modified.map(|d| d.as_secs() as i64).unwrap_or(0);
        if mtime_secs < prev_start_ts - 3600 {
            coverage.cached_files = coverage.cached_files.saturating_add(1);
            continue;
        }
        let mtime_ns = modified.map(|d| d.as_nanos()).unwrap_or(0);
        recent_paths.push((path, mtime_ns, meta.len()));
    }

    type ParsedRecentFileRow = (
        bool,
        u64,
        Option<String>,
        Vec<(i64, Option<String>, DailyTokenBucket)>,
    );
    // Parallel + append-only byte-offset incremental parsing for recent JSONL files
    let parsed_recent: Vec<ParsedRecentFileRow> =
        recent_paths
            .into_par_iter()
            .filter_map(|(path, mtime_ns, file_len)| {
                // Fast 0-byte hit when mtime_ns & file_len unchanged
                if let Ok(guard) = hourly_cache.lock() {
                    if let Some(cp) = guard.get(&path) {
                        if cp.mtime_ns == mtime_ns && cp.file_len == file_len {
                            let vals: Vec<_> = cp.dedup.values().cloned().collect();
                            return Some((true, cp.malformed, cp.first_cwd.clone(), vals));
                        }
                    }
                }

                let mut file = File::open(&path).ok()?;
                let mut head = [0u8; 64];
                let hn = file.read(&mut head).unwrap_or(0);
                let head_prefix = head[..hn].to_vec();

                let mut cp = hourly_cache
                    .lock()
                    .ok()
                    .and_then(|g| g.get(&path).cloned())
                    .filter(|c| {
                        !head_prefix.is_empty()
                            && c.head_prefix == head_prefix
                            && file_len >= c.byte_offset
                    })
                    .unwrap_or_else(|| HourlyFileCheckpoint {
                        head_prefix: head_prefix.clone(),
                        byte_offset: 0,
                        mtime_ns,
                        file_len,
                        first_cwd: None,
                        dedup: HashMap::new(),
                        seq: 0,
                        malformed: 0,
                    });

                if file_len > cp.byte_offset {
                    let _ = file.seek(SeekFrom::Start(cp.byte_offset));
                    let mut reader = BufReader::with_capacity(64 * 1024, file);
                    let mut line = Vec::new();
                    let mut cursor = cp.byte_offset;

                    loop {
                        line.clear();
                        let n = reader.read_until(b'\n', &mut line).unwrap_or(0);
                        if n == 0 {
                            break;
                        }
                        let ends_nl = line.last() == Some(&b'\n');
                        if ends_nl {
                            cursor = cursor.saturating_add(n as u64);
                        }
                        let has_u = has_bytes(&line, b"\"usage\"");
                        if !has_u && (cp.first_cwd.is_some() || !has_bytes(&line, b"\"cwd\"")) {
                            continue;
                        }
                        let Ok(parsed) = serde_json::from_slice::<HourlyRawLine>(&line) else {
                            if has_u && ends_nl {
                                cp.malformed = cp.malformed.saturating_add(1);
                            }
                            continue;
                        };
                        let cwd = parsed.cwd.filter(|c| !c.trim().is_empty());
                        if cp.first_cwd.is_none() {
                            cp.first_cwd = cwd.clone();
                        }
                        let Some(msg) = parsed.message else { continue };
                        let Some(usage) = msg.usage else { continue };
                        let Some(ts_str) = parsed.timestamp.as_deref() else {
                            continue;
                        };
                        let Ok(dt) = DateTime::parse_from_rfc3339(ts_str) else {
                            continue;
                        };
                        let ts = dt.timestamp();
                        let key = match msg.id.filter(|id| !id.trim().is_empty()) {
                            Some(id) => id,
                            None => {
                                cp.seq += 1;
                                format!("anon-{}", cp.seq)
                            }
                        };
                        let entry = cp.dedup.entry(key).or_insert_with(|| {
                            (
                                ts,
                                cwd.clone(),
                                DailyTokenBucket {
                                    messages: 1,
                                    ..Default::default()
                                },
                            )
                        });
                        if entry.1.is_none() {
                            entry.1 = cwd;
                        }
                        entry.2.input_tokens =
                            entry.2.input_tokens.max(usage.input_tokens.unwrap_or(0));
                        entry.2.output_tokens =
                            entry.2.output_tokens.max(usage.output_tokens.unwrap_or(0));
                        entry.2.cache_creation_tokens = entry
                            .2
                            .cache_creation_tokens
                            .max(usage.cache_creation_input_tokens.unwrap_or(0));
                        entry.2.cache_read_tokens = entry
                            .2
                            .cache_read_tokens
                            .max(usage.cache_read_input_tokens.unwrap_or(0));
                    }
                    cp.byte_offset = cursor;
                }
                cp.mtime_ns = mtime_ns;
                cp.file_len = file_len;

                let vals: Vec<_> = cp.dedup.values().cloned().collect();
                let malformed = cp.malformed;
                let first_cwd = cp.first_cwd.clone();
                if let Ok(mut guard) = hourly_cache.lock() {
                    if guard.len() > 256 {
                        guard.clear();
                    }
                    guard.insert(path, cp);
                }
                Some((false, malformed, first_cwd, vals))
            })
            .collect();

    for (from_cache, malformed, first_cwd, vals) in parsed_recent {
        if from_cache {
            coverage.cached_files = coverage.cached_files.saturating_add(1);
        } else {
            coverage.parsed_files = coverage.parsed_files.saturating_add(1);
        }
        coverage.malformed_usage_lines = coverage.malformed_usage_lines.saturating_add(malformed);
        for (ts, cwd_opt, usage) in vals {
            if ts < prev_start_ts || ts > end_ts {
                continue;
            }
            let Some(dt) = Local.timestamp_opt(ts, 0).single() else {
                continue;
            };
            let bucket = format_hour_bucket(&dt);
            let cwd = cwd_opt.or_else(|| first_cwd.clone());
            let matched = project_matcher.match_cwd(cwd.as_deref());
            let project_id = matched.map(|p| p.id.clone());
            let project_name = matched
                .map(project_display)
                .unwrap_or_else(|| UNASSIGNED_LABEL.to_string());
            let target = if ts >= start_ts && ts <= end_ts {
                &mut cur_agg
            } else if ts >= prev_start_ts && ts <= prev_end_ts {
                &mut prev_agg
            } else {
                continue;
            };
            let key = (bucket.clone(), project_id.clone().unwrap_or_default());
            let row = target.entry(key).or_insert_with(|| TokenSeriesRow {
                bucket,
                project_id,
                project_name,
                app_type: "claude".to_string(),
                is_rollup: false,
                usage: DailyTokenBucket::default(),
            });
            row.usage.merge_from(&usage);
        }
    }

    coverage.elapsed_ms = started.elapsed().as_millis() as u64;
    Ok(TokenUsageSeriesOverview {
        preset: preset.to_string(),
        granularity: "hour".to_string(),
        active_source: "claude_jsonl".to_string(),
        cc_switch_available,
        app_filter: "claude".to_string(),
        available_apps: vec!["claude".to_string()],
        buckets,
        start_label,
        end_label,
        previous_start_label: prev_start_label,
        previous_end_label: prev_end_label,
        rows: cur_agg.into_values().collect(),
        previous_rows: prev_agg.into_values().collect(),
        coverage,
    })
}

fn query_jsonl_daily_series(
    db: &Database,
    projects_dir: &Path,
    query: &TokenUsageSeriesQuery,
    cc_switch_available: bool,
    now: DateTime<Local>,
) -> Result<TokenUsageSeriesOverview, String> {
    let today = now.date_naive();
    let preset = query.preset.as_str();
    let (start_date, end_date, is_all) = match preset {
        "14d" => (today - Duration::days(13), today, false),
        "all" => {
            // Query wide range using the existing incremental cache, then trim to actual earliest recorded date.
            let wide_start = NaiveDate::from_ymd_opt(2020, 1, 1).unwrap();
            let wide = get_token_usage_range_at(
                db,
                projects_dir,
                &wide_start.format("%Y-%m-%d").to_string(),
                &today.format("%Y-%m-%d").to_string(),
            )?;
            let earliest = wide
                .rows
                .iter()
                .filter_map(|r| NaiveDate::parse_from_str(&r.date, "%Y-%m-%d").ok())
                .min()
                .unwrap_or_else(|| today - Duration::days(29));
            let rows: Vec<TokenSeriesRow> = wide
                .rows
                .into_iter()
                .filter(|r| r.date >= earliest.format("%Y-%m-%d").to_string() && r.date <= today.format("%Y-%m-%d").to_string())
                .map(|r| TokenSeriesRow {
                    bucket: r.date,
                    project_id: r.project_id,
                    project_name: r.project_name,
                    app_type: "claude".to_string(),
                    is_rollup: false,
                    usage: r.usage,
                })
                .collect();
            return Ok(TokenUsageSeriesOverview {
                preset: "all".to_string(),
                granularity: "day".to_string(),
                active_source: "claude_jsonl".to_string(),
                cc_switch_available,
                app_filter: "claude".to_string(),
                available_apps: vec!["claude".to_string()],
                buckets: enumerate_date_buckets(earliest, today),
                start_label: earliest.format("%Y-%m-%d").to_string(),
                end_label: today.format("%Y-%m-%d").to_string(),
                previous_start_label: None,
                previous_end_label: None,
                rows,
                previous_rows: Vec::new(),
                coverage: wide.coverage,
            });
        }
        "custom" => {
            let s_str = query.start_date.as_deref().ok_or("缺少开始日期")?;
            let e_str = query.end_date.as_deref().ok_or("缺少结束日期")?;
            let s = NaiveDate::parse_from_str(s_str, "%Y-%m-%d")
                .map_err(|_| "开始日期无效".to_string())?;
            let e = NaiveDate::parse_from_str(e_str, "%Y-%m-%d")
                .map_err(|_| "结束日期无效".to_string())?;
            (s, e, false)
        }
        _ => (today - Duration::days(29), today, false),
    };
    let _ = is_all;
    let s_str = start_date.format("%Y-%m-%d").to_string();
    let e_str = end_date.format("%Y-%m-%d").to_string();
    let ov = get_token_usage_range_at(db, projects_dir, &s_str, &e_str)?;

    let mut rows = Vec::new();
    let mut previous_rows = Vec::new();
    for r in ov.rows {
        let converted = TokenSeriesRow {
            bucket: r.date.clone(),
            project_id: r.project_id,
            project_name: r.project_name,
            app_type: "claude".to_string(),
            is_rollup: false,
            usage: r.usage,
        };
        if r.date >= ov.start_date && r.date <= ov.end_date {
            rows.push(converted);
        } else if r.date >= ov.previous_start_date && r.date <= ov.previous_end_date {
            previous_rows.push(converted);
        }
    }

    Ok(TokenUsageSeriesOverview {
        preset: preset.to_string(),
        granularity: "day".to_string(),
        active_source: "claude_jsonl".to_string(),
        cc_switch_available,
        app_filter: "claude".to_string(),
        available_apps: vec!["claude".to_string()],
        buckets: enumerate_date_buckets(start_date, end_date),
        start_label: ov.start_date,
        end_label: ov.end_date,
        previous_start_label: Some(ov.previous_start_date),
        previous_end_label: Some(ov.previous_end_date),
        rows,
        previous_rows,
        coverage: ov.coverage,
    })
}

/// Merges indexed T3 Antigravity per-turn tokens (`telemetry_t3_agy_turns`) into any
/// `TokenUsageSeriesOverview` (`claude_jsonl` fallback, or strictly earlier dates/timestamps
/// before `cc-switch.db` began recording Antigravity logs so there is zero double-counting).
fn merge_t3_agy_turns_into_series(
    db: &Database,
    query: &TokenUsageSeriesQuery,
    overview: &mut TokenUsageSeriesOverview,
    cc_switch_agy_cutoff: Option<&CcSwitchAgyCutoff>,
    now: DateTime<Local>,
) {
    let app_filter = query
        .app_filter
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("all")
        .to_ascii_lowercase();

    let turns = match crate::telemetry::query_t3_agy_turns(db, 0, i64::MAX, true) {
        Ok(t) if !t.is_empty() => t,
        _ => return,
    };

    let is_hourly = overview.granularity == "hour";
    let eligible_turns: Vec<_> = turns
        .into_iter()
        .filter(|t| {
            let Some(cutoff) = cc_switch_agy_cutoff else {
                return true;
            };
            if is_hourly {
                cutoff
                    .min_ts
                    .is_none_or(|min_ts| t.completed_ts < min_ts)
            } else {
                match cutoff.min_date.as_deref() {
                    Some(min_date) => Local
                        .timestamp_opt(t.completed_ts, 0)
                        .single()
                        .is_some_and(|dt| dt.format("%Y-%m-%d").to_string().as_str() < min_date),
                    None => true,
                }
            }
        })
        .collect();

    if eligible_turns.is_empty() {
        return;
    }

    if !overview.available_apps.iter().any(|a| a == "antigravity") {
        overview.available_apps.push("antigravity".to_string());
    }
    if overview.active_source == "claude_jsonl" {
        if app_filter == "antigravity" {
            overview.app_filter = "antigravity".to_string();
            overview.rows.clear();
            overview.previous_rows.clear();
        } else if app_filter == "all" {
            overview.app_filter = "all".to_string();
        }
    }
    if !matches_app_filter("antigravity", &app_filter) {
        return;
    }

    let projects = db.list_projects().unwrap_or_default();
    let project_matcher = ProjectCwdMatcher::from_items(&projects, |p| p);

    let (hourly_cur_start, hourly_cur_end, hourly_prev_start, hourly_prev_end) = if is_hourly {
        if query.preset == "today" {
            let today = now.date_naive();
            let s_ts = local_day_start_ts(today);
            let e_ts = now.timestamp();
            let prev_day = today - Duration::days(1);
            let p_s = local_day_start_ts(prev_day);
            let elapsed = (e_ts - s_ts).max(0);
            let p_e = (p_s + elapsed).min(s_ts - 1);
            (s_ts, e_ts, p_s, p_e)
        } else {
            let end_hour = now
                .with_minute(0)
                .and_then(|d| d.with_second(0))
                .and_then(|d| d.with_nanosecond(0))
                .unwrap_or(now);
            let start_hour = end_hour - Duration::hours(23);
            let s_ts = start_hour.timestamp();
            let e_ts = now.timestamp();
            let p_e = s_ts - 1;
            let elapsed = (e_ts - s_ts).max(0);
            let p_s = p_e - elapsed;
            (s_ts, e_ts, p_s, p_e)
        }
    } else {
        (0, 0, 0, 0)
    };

    // For `all` daily preset, if eligible Antigravity turns exist earlier than overview.start_label, extend the timeline
    if !is_hourly && query.preset == "all" {
        if let Some(earliest_agy_date) = eligible_turns
            .iter()
            .filter_map(|t| Local.timestamp_opt(t.completed_ts, 0).single())
            .map(|dt| dt.date_naive())
            .min()
        {
            if let Ok(cur_start) = NaiveDate::parse_from_str(&overview.start_label, "%Y-%m-%d") {
                if earliest_agy_date < cur_start {
                    let end_date = NaiveDate::parse_from_str(&overview.end_label, "%Y-%m-%d")
                        .unwrap_or_else(|_| now.date_naive());
                    overview.start_label = earliest_agy_date.format("%Y-%m-%d").to_string();
                    overview.buckets = enumerate_date_buckets(earliest_agy_date, end_date);
                }
            }
        }
    }

    let start_label = overview.start_label.clone();
    let end_label = overview.end_label.clone();
    let prev_bounds = overview
        .previous_start_label
        .as_ref()
        .zip(overview.previous_end_label.as_ref())
        .map(|(s, e)| (s.clone(), e.clone()));

    let mut cur_agg: BTreeMap<(String, String), TokenSeriesRow> = BTreeMap::new();
    let mut prev_agg: BTreeMap<(String, String), TokenSeriesRow> = BTreeMap::new();

    for t in eligible_turns {
        let Some(dt) = Local.timestamp_opt(t.completed_ts, 0).single() else {
            continue;
        };
        let (bucket, is_cur, is_prev) = if is_hourly {
            let b = format_hour_bucket(&dt);
            let cur = t.completed_ts >= hourly_cur_start && t.completed_ts <= hourly_cur_end;
            let prev = t.completed_ts >= hourly_prev_start && t.completed_ts <= hourly_prev_end;
            (b, cur, prev)
        } else {
            let b = dt.format("%Y-%m-%d").to_string();
            let cur = b >= start_label && b <= end_label;
            let prev = prev_bounds
                .as_ref()
                .is_some_and(|(ps, pe)| b >= *ps && b <= *pe);
            (b, cur, prev)
        };
        let target = if is_cur {
            &mut cur_agg
        } else if is_prev {
            &mut prev_agg
        } else {
            continue;
        };

        let ws_opt = if t.workspace_root.trim().is_empty() {
            None
        } else {
            Some(t.workspace_root.as_str())
        };
        let matched = project_matcher.match_cwd(ws_opt);
        let (project_id, project_name) = match matched {
            Some(p) => (Some(p.id.clone()), project_display(p)),
            None => (None, "Antigravity（未归属）".to_string()),
        };

        let key = (bucket.clone(), project_id.clone().unwrap_or_default());
        let entry = target.entry(key).or_insert_with(|| TokenSeriesRow {
            bucket,
            project_id,
            project_name,
            app_type: "antigravity".to_string(),
            is_rollup: false,
            usage: DailyTokenBucket::default(),
        });
        entry.usage.merge_from(&DailyTokenBucket {
            input_tokens: t.input_tokens,
            output_tokens: t.output_tokens,
            cache_creation_tokens: t.cache_creation_tokens,
            cache_read_tokens: t.cache_read_tokens,
            messages: 1,
            cost_usd: 0.0,
        });
    }

    overview.rows.extend(cur_agg.into_values());
    overview.previous_rows.extend(prev_agg.into_values());
}

pub fn get_token_usage_series_at_with_roots(
    db: &Database,
    claude_root: &Path,
    cc_switch_db: &Path,
    home_dir: Option<&Path>,
    t3_home: Option<&Path>,
    query: TokenUsageSeriesQuery,
    now: DateTime<Local>,
) -> Result<TokenUsageSeriesOverview, String> {
    let started = Instant::now();
    let cc_switch_available = cc_switch_db.is_file();
    let requested_source = query.source.as_deref().unwrap_or("auto");
    let use_cc_switch = match requested_source {
        "cc_switch" => cc_switch_available,
        "claude_jsonl" => false,
        _ => cc_switch_available,
    };

    let (mut overview, agy_cutoff) = if use_cc_switch {
        let roots = SeriesLookupRoots {
            claude_root,
            home_dir,
            t3_home,
        };
        let (ov, cutoff) =
            query_cc_switch_series(db, cc_switch_db, &roots, &query, now, started)?;
        (ov, Some(cutoff))
    } else {
        let projects_dir = claude_root.join("projects");
        let ov = if query.preset == "today" || query.preset == "24h" {
            query_jsonl_hourly_series(
                db,
                &projects_dir,
                &query.preset,
                cc_switch_available,
                now,
                started,
            )?
        } else {
            query_jsonl_daily_series(db, &projects_dir, &query, cc_switch_available, now)?
        };
        (ov, None)
    };

    merge_t3_agy_turns_into_series(db, &query, &mut overview, agy_cutoff.as_ref(), now);
    Ok(overview)
}

pub fn get_token_usage_series_at(
    db: &Database,
    claude_root: &Path,
    cc_switch_db: &Path,
    query: TokenUsageSeriesQuery,
    now: DateTime<Local>,
) -> Result<TokenUsageSeriesOverview, String> {
    get_token_usage_series_at_with_roots(db, claude_root, cc_switch_db, None, None, query, now)
}

pub fn get_token_usage_series(
    db: &Database,
    query: TokenUsageSeriesQuery,
) -> Result<TokenUsageSeriesOverview, String> {
    let home = dirs::home_dir().ok_or("无法定位用户主目录")?;
    let claude_root = home.join(".claude");
    let cc_switch_db = home.join(".cc-switch").join("cc-switch.db");
    let eff_t3_override: Option<String> = db
        .get_settings()
        .ok()
        .map(|s| s.t3code_home_path.trim().to_string())
        .filter(|s| !s.is_empty());
    let t3_home = crate::t3code::resolve_t3_home(eff_t3_override.as_deref());
    // Ensure T3 Antigravity turns, Codex sessions & AGY sessions are up to date
    // (O(Δ) fast-paths when desktop watchers are clean, preventing new Codex/AGY sessions
    // from falling into "未归属" on immediate refresh).
    let _ = crate::telemetry::sync_t3_threads_light(db, eff_t3_override.as_deref(), false);
    let _ = crate::telemetry::sync_codex_sessions(db, false);
    let _ = crate::telemetry::sync_agy_sessions(db, false);
    get_token_usage_series_at_with_roots(
        db,
        &claude_root,
        &cc_switch_db,
        Some(&home),
        Some(&t3_home),
        query,
        Local::now(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn create_mock_cc_switch_db(path: &Path) -> Connection {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "CREATE TABLE proxy_request_logs (
                request_id TEXT PRIMARY KEY,
                app_type TEXT NOT NULL,
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
                cache_read_tokens INTEGER NOT NULL DEFAULT 0,
                status_code INTEGER NOT NULL DEFAULT 200,
                session_id TEXT,
                created_at INTEGER NOT NULL
             );
             CREATE TABLE usage_daily_rollups (
                date TEXT NOT NULL,
                app_type TEXT NOT NULL,
                request_count INTEGER NOT NULL DEFAULT 0,
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
                cache_read_tokens INTEGER NOT NULL DEFAULT 0
             );",
        )
        .unwrap();
        conn
    }

    #[test]
    fn cc_switch_maps_sessions_dedups_rollups_and_supports_24h_and_all() {
        let temp = tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        let proj_dir = temp.path().join("alpha-app");
        fs::create_dir_all(&proj_dir).unwrap();
        let proj = db
            .upsert_discovered_project(&proj_dir.to_string_lossy(), true)
            .unwrap();

        let claude_root = temp.path().join("claude");
        let sess_dir = claude_root.join("projects").join("alpha");
        fs::create_dir_all(&sess_dir).unwrap();
        fs::write(
            sess_dir.join("sess-123.jsonl"),
            serde_json::json!({"cwd": proj.path, "timestamp": "2026-11-29T01:00:00+08:00"}).to_string() + "\n",
        )
        .unwrap();

        let cc_db_path = temp.path().join("cc-switch.db");
        let cc = create_mock_cc_switch_db(&cc_db_path);
        let now = Local.with_ymd_and_hms(2026, 11, 29, 10, 30, 0).unwrap();
        let today_ts = Local.with_ymd_and_hms(2026, 11, 29, 9, 15, 0).unwrap().timestamp();
        let prev_24h_ts = (now - Duration::hours(30)).timestamp();

        cc.execute(
            "INSERT INTO proxy_request_logs VALUES ('r1','claude',1000,200,0,5000,200,'sess-123',?1)",
            rusqlite::params![today_ts],
        )
        .unwrap();
        cc.execute(
            "INSERT INTO proxy_request_logs VALUES ('r2','codex',400,50,0,1000,200,NULL,?1)",
            rusqlite::params![today_ts],
        )
        .unwrap();
        cc.execute(
            "INSERT INTO proxy_request_logs VALUES ('r3','claude',500,100,0,2000,200,'sess-123',?1)",
            rusqlite::params![prev_24h_ts],
        )
        .unwrap();
        // Rollup on earlier date (included) and same date as proxy min date (excluded to prevent double count)
        cc.execute(
            "INSERT INTO usage_daily_rollups VALUES ('2026-05-01','claude',10,8000,1000,0,50000)",
            [],
        )
        .unwrap();
        cc.execute(
            "INSERT INTO usage_daily_rollups VALUES ('2026-11-28','claude',99,999999,0,0,0)",
            [],
        )
        .unwrap();
        drop(cc);

        // 1. 24h hourly query
        let res_24h = get_token_usage_series_at(
            &db,
            &claude_root,
            &cc_db_path,
            TokenUsageSeriesQuery {
                preset: "24h".to_string(),
                start_date: None,
                end_date: None,
                source: Some("auto".to_string()),
                app_filter: Some("all".to_string()),
            },
            now,
        )
        .unwrap();
        assert_eq!(res_24h.active_source, "cc_switch");
        assert_eq!(res_24h.granularity, "hour");
        assert_eq!(res_24h.buckets.len(), 24);
        assert!(res_24h.rows.iter().any(|r| r.project_id.as_deref() == Some(proj.id.as_str()) && r.usage.total_tokens() == 6200));
        assert!(res_24h.rows.iter().any(|r| r.app_type == "codex" && r.usage.total_tokens() == 1450));
        assert_eq!(res_24h.previous_rows.len(), 1);

        // 2. All query includes 2026-05-01 rollup but skips 2026-11-28 rollup (already covered by proxy_request_logs)
        let res_all = get_token_usage_series_at(
            &db,
            &claude_root,
            &cc_db_path,
            TokenUsageSeriesQuery {
                preset: "all".to_string(),
                start_date: None,
                end_date: None,
                source: Some("cc_switch".to_string()),
                app_filter: Some("all".to_string()),
            },
            now,
        )
        .unwrap();
        assert_eq!(res_all.start_label, "2026-05-01");
        assert!(res_all.previous_start_label.is_none());
        assert!(res_all.rows.iter().any(|r| r.bucket == "2026-05-01" && r.is_rollup));
        assert!(!res_all.rows.iter().any(|r| r.bucket == "2026-11-28" && r.is_rollup));

        // 3. Fallback to claude_jsonl when cc-switch.db is absent
        let res_fallback = get_token_usage_series_at(
            &db,
            &claude_root,
            &temp.path().join("nonexistent.db"),
            TokenUsageSeriesQuery {
                preset: "today".to_string(),
                start_date: None,
                end_date: None,
                source: Some("auto".to_string()),
                app_filter: None,
            },
            now,
        )
        .unwrap();
        assert_eq!(res_fallback.active_source, "claude_jsonl");
        assert!(!res_fallback.cc_switch_available);
        assert_eq!(res_fallback.buckets.len(), 24);
    }

    #[test]
    fn agy_cc_switch_attributes_projects_folds_worktrees_casts_text_cost_and_dedups_t3_turns() {
        let temp = tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();

        let proj_alpha_dir = temp.path().join("alpha-app");
        let proj_beta_dir = temp.path().join("beta-app");
        fs::create_dir_all(&proj_alpha_dir).unwrap();
        fs::create_dir_all(&proj_beta_dir).unwrap();
        let proj_alpha = db
            .upsert_discovered_project(&proj_alpha_dir.to_string_lossy(), true)
            .unwrap();
        let proj_beta = db
            .upsert_discovered_project(&proj_beta_dir.to_string_lossy(), true)
            .unwrap();

        let claude_root = temp.path().join("claude");
        let fake_home = temp.path().join("home");
        let fake_t3 = fake_home.join(".t3");
        let acp_dir = fake_t3
            .join("userdata")
            .join("providers")
            .join("antigravity")
            .join("inst-hash")
            .join("antigravity-acp");
        fs::create_dir_all(&acp_dir).unwrap();

        // Build mock T3 AGY conversation_summaries.db with:
        // - parent-conv -> proj_alpha
        // - child-subagent (empty workspace_uris, parent = parent-conv) -> inherits proj_alpha
        // - wt-conv -> ~/.t3/worktrees/beta-app/feat-x -> folds into proj_beta
        let conv_db_path = acp_dir.join("conversation_summaries.db");
        let conv_conn = Connection::open(&conv_db_path).unwrap();
        let alpha_uri = url::Url::from_directory_path(&proj_alpha_dir)
            .unwrap()
            .to_string();
        let wt_beta_path = fake_t3.join("worktrees").join("beta-app").join("feat-x");
        fs::create_dir_all(&wt_beta_path).unwrap();
        // Existing directories require a live Git link. Only deleted worktrees use name fallback.
        let gitdir = proj_beta_dir.join(".git/worktrees/feat-x");
        fs::create_dir_all(&gitdir).unwrap();
        fs::write(wt_beta_path.join(".git"), format!("gitdir: {}\n", gitdir.display())).unwrap();
        let wt_beta_uri = url::Url::from_directory_path(&wt_beta_path)
            .unwrap()
            .to_string();
        conv_conn
            .execute_batch(
                "CREATE TABLE conversation_summaries (
                    conversation_id TEXT PRIMARY KEY,
                    workspace_uris TEXT,
                    parent_conversation_id TEXT
                );",
            )
            .unwrap();
        conv_conn
            .execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, '')",
                rusqlite::params!["parent-conv", serde_json::json!([alpha_uri]).to_string()],
            )
            .unwrap();
        conv_conn
            .execute(
                "INSERT INTO conversation_summaries VALUES (?1, '', ?2)",
                rusqlite::params!["child-subagent", "parent-conv"],
            )
            .unwrap();
        conv_conn
            .execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, '')",
                rusqlite::params!["wt-conv", serde_json::json!([wt_beta_uri]).to_string()],
            )
            .unwrap();
        drop(conv_conn);

        // Build mock cc-switch.db where total_cost_usd is TEXT (matching real cc-switch.db schema!)
        let cc_db_path = temp.path().join("cc-switch.db");
        let cc = Connection::open(&cc_db_path).unwrap();
        cc.execute_batch(
            "CREATE TABLE proxy_request_logs (
                request_id TEXT PRIMARY KEY,
                app_type TEXT NOT NULL,
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
                cache_read_tokens INTEGER NOT NULL DEFAULT 0,
                total_cost_usd TEXT NOT NULL DEFAULT '0',
                status_code INTEGER NOT NULL DEFAULT 200,
                session_id TEXT,
                created_at INTEGER NOT NULL
             );
             CREATE TABLE usage_daily_rollups (
                date TEXT NOT NULL,
                app_type TEXT NOT NULL,
                request_count INTEGER NOT NULL DEFAULT 0,
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
                cache_read_tokens INTEGER NOT NULL DEFAULT 0,
                total_cost_usd TEXT NOT NULL DEFAULT '0'
             );",
        )
        .unwrap();

        let now = Local.with_ymd_and_hms(2026, 12, 24, 12, 0, 0).unwrap();
        let dec20_ts = Local.with_ymd_and_hms(2026, 12, 20, 10, 0, 0).unwrap().timestamp();
        let dec24_ts = Local.with_ymd_and_hms(2026, 12, 24, 11, 0, 0).unwrap().timestamp();
        let dec18_ts = Local.with_ymd_and_hms(2026, 12, 18, 9, 0, 0).unwrap().timestamp();

        // cc-switch has agy logs starting 2026-12-20 (TEXT total_cost_usd!)
        cc.execute(
            "INSERT INTO proxy_request_logs VALUES ('a1','agy',1000,200,0,8000,'1.25',200,'parent-conv',?1)",
            rusqlite::params![dec20_ts],
        )
        .unwrap();
        cc.execute(
            "INSERT INTO proxy_request_logs VALUES ('a2','agy',500,100,0,4000,'0.75',200,'child-subagent',?1)",
            rusqlite::params![dec24_ts],
        )
        .unwrap();
        cc.execute(
            "INSERT INTO proxy_request_logs VALUES ('a3','agy',300,50,0,2000,'0.50',200,'wt-conv',?1)",
            rusqlite::params![dec24_ts],
        )
        .unwrap();
        // Rollup with TEXT total_cost_usd on an earlier date
        cc.execute(
            "INSERT INTO usage_daily_rollups VALUES ('2026-12-10','claude',5,1000,200,0,3000,'2.345')",
            [],
        )
        .unwrap();
        drop(cc);

        // Insert two telemetry_t3_agy_turns:
        // - turn-early on 2026-12-18 (strictly before cc-switch agy min date 2026-12-20 -> MUST be kept)
        // - turn-dup on 2026-12-24 (covered by cc-switch -> MUST be skipped to prevent double-counting!)
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO telemetry_t3_agy_turns
                 (turn_id, thread_id, workspace_root, completed_at, completed_ts,
                  input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens)
                 VALUES (?1,'th1',?2,'2026-12-18T01:00:00Z',?3,700,100,0,2000)",
                rusqlite::params!["turn-early", &proj_alpha.path, dec18_ts],
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO telemetry_t3_agy_turns
                 (turn_id, thread_id, workspace_root, completed_at, completed_ts,
                  input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens)
                 VALUES (?1,'th2',?2,'2026-12-24T03:00:00Z',?3,99999,9999,0,888888)",
                rusqlite::params!["turn-dup", &proj_alpha.path, dec24_ts],
            )
            .map_err(|e| e.to_string())?;
            // Simulate stale pre-upgrade telemetry_cc_switch_hourly row (cost_usd=0.0, no hourly_ver)
            conn.execute(
                "INSERT INTO telemetry_cc_switch_hourly
                 (hour_bucket, date, app_type, session_id, input_tokens, output_tokens,
                  cache_creation_tokens, cache_read_tokens, cost_usd, req_count)
                 VALUES ('2026-12-20 10:00','2026-12-20','antigravity','parent-conv',1000,200,0,8000,0.0,1)",
                [],
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT OR REPLACE INTO telemetry_meta (key, value) VALUES ('cc_switch_last_rowid', '3')",
                [],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
        .unwrap();

        // 1. Daily 30d query with app_filter = "all"
        let res_30d = get_token_usage_series_at_with_roots(
            &db,
            &claude_root,
            &cc_db_path,
            Some(&fake_home),
            Some(&fake_t3),
            TokenUsageSeriesQuery {
                preset: "30d".to_string(),
                start_date: None,
                end_date: None,
                source: Some("cc_switch".to_string()),
                app_filter: Some("all".to_string()),
            },
            now,
        )
        .unwrap();

        // Auto-backfill must have restored real TEXT costs (not 0.0!)
        let alpha_agy_rows: Vec<_> = res_30d
            .rows
            .iter()
            .filter(|r| r.project_id.as_deref() == Some(proj_alpha.id.as_str()) && r.app_type == "antigravity")
            .collect();
        // Should contain:
        // - 2026-12-18 (from t3_agy_turns backfill: 2800 tokens, cost 0.0)
        // - 2026-12-20 (from cc-switch parent-conv: 9200 tokens, cost 1.25)
        // - 2026-12-24 (from cc-switch child-subagent ONLY: 4600 tokens, cost 0.75 — NO 998886 dup!)
        assert_eq!(alpha_agy_rows.len(), 3);
        let alpha_dec24 = alpha_agy_rows.iter().find(|r| r.bucket == "2026-12-24").unwrap();
        assert_eq!(alpha_dec24.usage.total_tokens(), 4600);
        assert!((alpha_dec24.usage.cost_usd - 0.75).abs() < 1e-6);
        let alpha_dec20 = alpha_agy_rows.iter().find(|r| r.bucket == "2026-12-20").unwrap();
        assert_eq!(alpha_dec20.usage.total_tokens(), 9200);
        assert!((alpha_dec20.usage.cost_usd - 1.25).abs() < 1e-6);
        let alpha_dec18 = alpha_agy_rows.iter().find(|r| r.bucket == "2026-12-18").unwrap();
        assert_eq!(alpha_dec18.usage.total_tokens(), 2800);

        // Worktree session folded into proj_beta with real cost 0.50
        let beta_row = res_30d
            .rows
            .iter()
            .find(|r| r.project_id.as_deref() == Some(proj_beta.id.as_str()))
            .expect("worktree agy session should fold into proj_beta");
        assert_eq!(beta_row.usage.total_tokens(), 2350);
        assert!((beta_row.usage.cost_usd - 0.50).abs() < 1e-6);

        // Zero unassigned Antigravity rows
        assert!(
            !res_30d
                .rows
                .iter()
                .any(|r| r.app_type == "antigravity" && r.project_id.is_none()),
            "all agy rows should be attributed"
        );

        // Rollup TEXT total_cost_usd parsed accurately
        let rollup_row = res_30d
            .rows
            .iter()
            .find(|r| r.is_rollup && r.bucket == "2026-12-10")
            .unwrap();
        assert!((rollup_row.usage.cost_usd - 2.345).abs() < 1e-6);

        // 2. Hourly today query with app_filter = "antigravity"
        let res_today = get_token_usage_series_at_with_roots(
            &db,
            &claude_root,
            &cc_db_path,
            Some(&fake_home),
            Some(&fake_t3),
            TokenUsageSeriesQuery {
                preset: "today".to_string(),
                start_date: None,
                end_date: None,
                source: Some("cc_switch".to_string()),
                app_filter: Some("antigravity".to_string()),
            },
            now,
        )
        .unwrap();
        assert_eq!(res_today.app_filter, "antigravity");
        assert!(res_today.rows.iter().all(|r| r.app_type == "antigravity"));
        let today_total: u64 = res_today.rows.iter().map(|r| r.usage.total_tokens()).sum();
        let today_cost: f64 = res_today.rows.iter().map(|r| r.usage.cost_usd).sum();
        assert_eq!(today_total, 4600 + 2350); // Zero double-counting with turn-dup!
        assert!((today_cost - 1.25).abs() < 1e-6);
    }

    #[test]
    fn codex_input_token_semantics_per_app_rollup_cutoff_and_24h_bucket_alignment() {
        // 1. Unit check on cache-inclusive semantics normalization
        assert_eq!(
            normalize_cc_switch_input_tokens("codex", 16850, 0, 16660, 1),
            190
        );
        assert_eq!(
            normalize_cc_switch_input_tokens("agy", 2572, 0, 321464, 2),
            2572
        );
        assert_eq!(
            normalize_cc_switch_input_tokens("claude", 1000, 0, 500, 0),
            1000
        );
        assert_eq!(
            normalize_cc_switch_input_tokens("codex", 1000, 0, 800, 0),
            200
        );

        let temp = tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        let claude_root = temp.path().join("claude");
        let cc_db_path = temp.path().join("cc-switch.db");
        let cc = Connection::open(&cc_db_path).unwrap();
        cc.execute_batch(
            "CREATE TABLE proxy_request_logs (
                request_id TEXT PRIMARY KEY,
                app_type TEXT NOT NULL,
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
                cache_read_tokens INTEGER NOT NULL DEFAULT 0,
                total_cost_usd TEXT NOT NULL DEFAULT '0',
                input_token_semantics INTEGER NOT NULL DEFAULT 0,
                status_code INTEGER NOT NULL DEFAULT 200,
                session_id TEXT,
                created_at INTEGER NOT NULL
             );
             CREATE TABLE usage_daily_rollups (
                date TEXT NOT NULL,
                app_type TEXT NOT NULL,
                request_count INTEGER NOT NULL DEFAULT 0,
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
                cache_read_tokens INTEGER NOT NULL DEFAULT 0,
                total_cost_usd TEXT NOT NULL DEFAULT '0',
                input_token_semantics INTEGER NOT NULL DEFAULT 0
             );",
        )
        .unwrap();

        let now = Local.with_ymd_and_hms(2026, 12, 24, 10, 30, 0).unwrap();
        // Old codex row on 2026-11-01 must NOT erase Claude rollup on 2026-11-15!
        let old_codex_ts = Local.with_ymd_and_hms(2026, 11, 1, 9, 0, 0).unwrap().timestamp();
        let recent_codex_ts = Local.with_ymd_and_hms(2026, 12, 24, 10, 15, 0).unwrap().timestamp();
        // Timestamp 23h45m ago (10:45 yesterday, strictly BEFORE start_hour=11:00 yesterday)
        // must NOT leak into `24h` current rows outside `overview.buckets`!
        let pre_bucket_ts = Local.with_ymd_and_hms(2026, 12, 23, 10, 45, 0).unwrap().timestamp();

        cc.execute(
            "INSERT INTO proxy_request_logs VALUES ('c-old','codex',10000,100,0,9500,'0.05',1,200,'s0',?1)",
            rusqlite::params![old_codex_ts],
        )
        .unwrap();
        cc.execute(
            "INSERT INTO proxy_request_logs VALUES ('c-now','codex',16850,39,0,16660,'0.02051',1,200,'s1',?1)",
            rusqlite::params![recent_codex_ts],
        )
        .unwrap();
        cc.execute(
            "INSERT INTO proxy_request_logs VALUES ('c-pre','claude',5000,100,0,0,'0.10',2,200,'s2',?1)",
            rusqlite::params![pre_bucket_ts],
        )
        .unwrap();
        cc.execute(
            "INSERT INTO usage_daily_rollups VALUES ('2026-11-15','claude',10,1000,200,0,5000,'1.50',2)",
            [],
        )
        .unwrap();
        drop(cc);

        // 2. Daily `all`: Codex total = 190 + 39 + 16660 = 16889 (NOT 33549!), and Claude 11-15 rollup survives!
        let res_all = get_token_usage_series_at(
            &db,
            &claude_root,
            &cc_db_path,
            TokenUsageSeriesQuery {
                preset: "all".to_string(),
                start_date: None,
                end_date: None,
                source: Some("cc_switch".to_string()),
                app_filter: Some("all".to_string()),
            },
            now,
        )
        .unwrap();
        let codex_today = res_all
            .rows
            .iter()
            .find(|r| r.app_type == "codex" && r.bucket == "2026-12-24")
            .unwrap();
        assert_eq!(codex_today.usage.input_tokens, 190);
        assert_eq!(codex_today.usage.cache_read_tokens, 16660);
        assert_eq!(codex_today.usage.total_tokens(), 16889);
        assert!((codex_today.usage.cost_usd - 0.02051).abs() < 1e-6);
        assert!(
            res_all
                .rows
                .iter()
                .any(|r| r.is_rollup && r.app_type == "claude" && r.bucket == "2026-11-15"),
            "older codex proxy log must not drop claude rollup"
        );

        // 3. Rolling `24h`: every current row bucket MUST exist in `overview.buckets`
        let res_24h = get_token_usage_series_at(
            &db,
            &claude_root,
            &cc_db_path,
            TokenUsageSeriesQuery {
                preset: "24h".to_string(),
                start_date: None,
                end_date: None,
                source: Some("cc_switch".to_string()),
                app_filter: Some("all".to_string()),
            },
            now,
        )
        .unwrap();
        for r in &res_24h.rows {
            assert!(
                res_24h.buckets.contains(&r.bucket),
                "24h row bucket {} missing from overview.buckets",
                r.bucket
            );
        }
        assert!(
            res_24h.rows.iter().all(|r| r.bucket != "2026-12-23 10:00"),
            "row prior to start_hour belongs to previous_rows, not current rows"
        );
    }

    #[test]
    fn cc_switch_attributes_t3_threads_non_standard_worktrees_and_multi_workspace_agy() {
        let temp = tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();

        let proj_t3_dir = temp.path().join("repos").join("t3-hosted");
        let proj_agy_dir = temp.path().join("repos").join("agy-multi");
        let unmanaged_dir = temp.path().join("other").join("scratch");
        let sibling_wt = temp.path().join("wt-flat").join("t3-hosted-branch");
        fs::create_dir_all(
            proj_t3_dir
                .join(".git")
                .join("worktrees")
                .join("t3-hosted-branch"),
        )
        .unwrap();
        fs::create_dir_all(&proj_agy_dir).unwrap();
        fs::create_dir_all(&unmanaged_dir).unwrap();
        fs::create_dir_all(&sibling_wt).unwrap();
        fs::write(
            sibling_wt.join(".git"),
            "gitdir: ../../repos/t3-hosted/.git/worktrees/t3-hosted-branch\n",
        )
        .unwrap();

        let proj_t3 = db
            .upsert_discovered_project(&proj_t3_dir.to_string_lossy(), true)
            .unwrap();
        let proj_agy = db
            .upsert_discovered_project(&proj_agy_dir.to_string_lossy(), true)
            .unwrap();

        // Populate telemetry_t3_threads (mapping native_claude_uuid & active_provider_thread_id
        // to the non-\worktrees\ linked git worktree) and telemetry_agy_sessions (multi-workspace).
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO telemetry_t3_threads (
                    thread_id, project_id, project_title, workspace_root, title, provider,
                    latest_run_status, updated_at, updated_ts, active_provider_thread_id, native_claude_uuid
                 ) VALUES (?1,'p1','t3-hosted',?2,'T3 Hosted','codex','idle','2026-12-24T10:00:00Z',100,?3,?4)",
                rusqlite::params![
                    "t3-th-1",
                    sibling_wt.to_string_lossy().to_string(),
                    "pt-codex-99",
                    "native-claude-88"
                ],
            )
            .map_err(|e| e.to_string())?;

            let ws_json = serde_json::json!([
                unmanaged_dir.to_string_lossy().to_string(),
                proj_agy_dir.to_string_lossy().to_string()
            ])
            .to_string();
            conn.execute(
                "INSERT INTO telemetry_agy_sessions (
                    session_id, short_id, name, preview, cwd, workspaces_json,
                    state, step_count, updated_ts, source_app
                 ) VALUES ('agy-multi-1','agy-mult','Multi','',?1,?2,'idle',3,100,'cli')",
                rusqlite::params![unmanaged_dir.to_string_lossy().to_string(), ws_json],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
        .unwrap();

        let claude_root = temp.path().join("claude");
        let cc_db_path = temp.path().join("cc-switch.db");
        let cc = create_mock_cc_switch_db(&cc_db_path);
        let now = Local.with_ymd_and_hms(2026, 12, 24, 12, 0, 0).unwrap();
        let ts = Local
            .with_ymd_and_hms(2026, 12, 24, 11, 0, 0)
            .unwrap()
            .timestamp();

        cc.execute(
            "INSERT INTO proxy_request_logs VALUES ('r-t3-claude','claude',1000,200,0,0,200,'native-claude-88',?1)",
            rusqlite::params![ts],
        )
        .unwrap();
        cc.execute(
            "INSERT INTO proxy_request_logs VALUES ('r-t3-codex','codex',500,100,0,0,200,'pt-codex-99',?1)",
            rusqlite::params![ts],
        )
        .unwrap();
        cc.execute(
            "INSERT INTO proxy_request_logs VALUES ('r-agy-multi','agy',700,300,0,0,200,'agy-multi-1',?1)",
            rusqlite::params![ts],
        )
        .unwrap();
        drop(cc);

        let res = get_token_usage_series_at(
            &db,
            &claude_root,
            &cc_db_path,
            TokenUsageSeriesQuery {
                preset: "today".to_string(),
                start_date: None,
                end_date: None,
                source: Some("cc_switch".to_string()),
                app_filter: Some("all".to_string()),
            },
            now,
        )
        .unwrap();

        assert!(
            res.rows.iter().any(|r| {
                r.project_id.as_deref() == Some(proj_t3.id.as_str())
                    && r.app_type == "claude"
                    && r.usage.total_tokens() == 1200
            }),
            "T3 native_claude_uuid on non-\\worktrees\\ git worktree must attribute to main project"
        );
        assert!(
            res.rows.iter().any(|r| {
                r.project_id.as_deref() == Some(proj_t3.id.as_str())
                    && r.app_type == "codex"
                    && r.usage.total_tokens() == 600
            }),
            "T3 active_provider_thread_id on non-\\worktrees\\ git worktree must attribute to main project"
        );
        assert!(
            res.rows.iter().any(|r| {
                r.project_id.as_deref() == Some(proj_agy.id.as_str())
                    && r.app_type == "antigravity"
                    && r.usage.total_tokens() == 1000
            }),
            "AGY multi-workspace session whose 2nd workspace is managed must attribute to managed project"
        );
    }
}
