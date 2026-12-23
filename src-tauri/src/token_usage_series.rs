use crate::db::Database;
use crate::models::ProjectRecord;
use crate::token_usage_range::{match_managed_project, norm_path_lower, DailyTokenBucket};
use crate::token_usage_range::{
    collect_files, get_token_usage_range_at, has_bytes, TokenRangeCoverage,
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
static HOURLY_JSONL_CACHE: OnceLock<Mutex<HashMap<PathBuf, HourlyFileCheckpoint>>> =
    OnceLock::new();

pub(crate) fn clear_in_memory_series_caches() {
    if let Some(m) = JOB_STATE_CWD_CACHE.get() {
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

fn build_session_cwd_map(db: &Database, claude_root: &Path) -> HashMap<String, String> {
    let projects_dir = claude_root.join("projects");
    if projects_dir.is_dir() {
        let _ = crate::telemetry::sync_claude_files_at(db, &projects_dir, false);
    }
    let mut map = crate::telemetry::query_claude_session_cwd_map(db).unwrap_or_default();
    if let Ok(codex_sessions) = crate::telemetry::query_codex_sessions(db, true) {
        for s in codex_sessions {
            if let Some(cwd) = s.cwd.filter(|c| !c.trim().is_empty()) {
                map.entry(s.id).or_insert(cwd);
            }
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
                            map.entry(sid.clone()).or_insert_with(|| cwd.clone());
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
                        map.entry(sid.to_string()).or_insert_with(|| cwd.to_string());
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

fn query_cc_switch_series(
    db: &Database,
    cc_switch_db: &Path,
    claude_root: &Path,
    query: &TokenUsageSeriesQuery,
    now: DateTime<Local>,
    started: Instant,
) -> Result<TokenUsageSeriesOverview, String> {
    let conn = open_cc_switch_readonly(cc_switch_db)?;
    let app_filter = query
        .app_filter
        .as_deref()
        .unwrap_or("all")
        .trim()
        .to_ascii_lowercase();
    let app_filter = match app_filter.as_str() {
        "claude" | "codex" | "workbuddy" | "other" => app_filter,
        _ => "all".to_string(),
    };

    let projects = db.list_projects()?;
    let mut sorted_projects: Vec<(String, &ProjectRecord)> = projects
        .iter()
        .map(|p| (norm_path_lower(&p.path), p))
        .collect();
    sorted_projects.sort_by_key(|p| std::cmp::Reverse(p.0.len()));
    let session_cwds = build_session_cwd_map(db, claude_root);

    let today = now.date_naive();
    let preset = query.preset.as_str();

    // Determine earliest proxy date so rollups never double-count days present in proxy_request_logs.
    let proxy_min_ts: Option<i64> = conn
        .query_row("SELECT MIN(created_at) FROM proxy_request_logs", [], |r| {
            r.get(0)
        })
        .unwrap_or(None);
    let proxy_min_date = proxy_min_ts
        .and_then(|ts| Local.timestamp_opt(ts, 0).single())
        .map(|dt| dt.date_naive());
    let rollup_min_date: Option<NaiveDate> = conn
        .query_row("SELECT MIN(date) FROM usage_daily_rollups", [], |r| {
            r.get::<_, Option<String>>(0)
        })
        .unwrap_or(None)
        .and_then(|s| NaiveDate::parse_from_str(&s, "%Y-%m-%d").ok());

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
                // Rolling 24 hours aligned to the current hour bucket (24 buckets ending at current hour)
                let end_hour = now
                    .with_minute(0)
                    .and_then(|d| d.with_second(0))
                    .and_then(|d| d.with_nanosecond(0))
                    .unwrap_or(now);
                let start_hour = end_hour - Duration::hours(23);
                let s_ts = now.timestamp() - 24 * 3600;
                let e_ts = now.timestamp();
                let p_e = s_ts - 1;
                let p_s = p_e - 24 * 3600 + 1;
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
        let sql = if has_cost {
            "SELECT created_at, app_type, session_id, input_tokens, output_tokens,
                    cache_creation_tokens, cache_read_tokens, COALESCE(total_cost_usd, 0.0)
             FROM proxy_request_logs
             WHERE created_at >= ?1 AND created_at <= ?2
               AND ((input_tokens + output_tokens + cache_creation_tokens + cache_read_tokens) > 0
                    OR (status_code >= 200 AND status_code < 300))"
        } else {
            "SELECT created_at, app_type, session_id, input_tokens, output_tokens,
                    cache_creation_tokens, cache_read_tokens, 0.0
             FROM proxy_request_logs
             WHERE created_at >= ?1 AND created_at <= ?2
               AND ((input_tokens + output_tokens + cache_creation_tokens + cache_read_tokens) > 0
                    OR (status_code >= 200 AND status_code < 300))"
        };
        let mut stmt = conn
            .prepare(sql)
            .map_err(|e| format!("查询 cc-switch 请求日志失败: {e}"))?;

        let mut rows = stmt
            .query(rusqlite::params![prev_start_ts, end_ts])
            .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let ts: i64 = row.get(0).unwrap_or(0);
            let raw_app: String = row.get(1).unwrap_or_default();
            let sid: Option<String> = row.get(2).unwrap_or(None);
            let input = row.get::<_, i64>(3).unwrap_or(0).max(0) as u64;
            let output = row.get::<_, i64>(4).unwrap_or(0).max(0) as u64;
            let cc = row.get::<_, i64>(5).unwrap_or(0).max(0) as u64;
            let cr = row.get::<_, i64>(6).unwrap_or(0).max(0) as u64;
            let cost_usd = row.get::<_, f64>(7).unwrap_or(0.0).max(0.0);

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

            let cwd = sid.as_deref().and_then(|s| session_cwds.get(s)).map(|s| s.as_str());
            let matched = if app_bucket == "claude" || app_bucket == "codex" {
                match_managed_project(cwd, &sorted_projects)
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
        return Ok(TokenUsageSeriesOverview {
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
        });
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
            let cwd = if r.session_id.is_empty() {
                None
            } else {
                session_cwds.get(&r.session_id).map(|s| s.as_str())
            };
            let matched = if app_bucket == "claude" || app_bucket == "codex" {
                match_managed_project(cwd, &sorted_projects)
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

    // 2. Read usage_daily_rollups ONLY for dates strictly earlier than proxy_min_date
    let rollup_cutoff = proxy_min_date
        .map(|d| d.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| "9999-12-31".to_string());
    if fetch_start_str < rollup_cutoff {
        let has_rollup_cost =
            cc_switch_table_has_column(&conn, "usage_daily_rollups", "total_cost_usd");
        let rollup_sql = if has_rollup_cost {
            "SELECT date, app_type, request_count, input_tokens, output_tokens,
                    cache_creation_tokens, cache_read_tokens, COALESCE(total_cost_usd, 0.0)
             FROM usage_daily_rollups
             WHERE date >= ?1 AND date <= ?2 AND date < ?3"
        } else {
            "SELECT date, app_type, request_count, input_tokens, output_tokens,
                    cache_creation_tokens, cache_read_tokens, 0.0
             FROM usage_daily_rollups
             WHERE date >= ?1 AND date <= ?2 AND date < ?3"
        };
        if let Ok(mut stmt) = conn.prepare(rollup_sql) {
            if let Ok(mut rows) =
                stmt.query(rusqlite::params![fetch_start_str, end_str, rollup_cutoff])
            {
                while let Ok(Some(row)) = rows.next() {
                    let date_str: String = row.get(0).unwrap_or_default();
                    let raw_app: String = row.get(1).unwrap_or_default();
                    let reqs = row.get::<_, i64>(2).unwrap_or(0).max(0) as u64;
                    let input = row.get::<_, i64>(3).unwrap_or(0).max(0) as u64;
                    let output = row.get::<_, i64>(4).unwrap_or(0).max(0) as u64;
                    let cc = row.get::<_, i64>(5).unwrap_or(0).max(0) as u64;
                    let cr = row.get::<_, i64>(6).unwrap_or(0).max(0) as u64;
                    let cost_usd = row.get::<_, f64>(7).unwrap_or(0.0).max(0.0);

                    let app_bucket = normalize_app_bucket(&raw_app);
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
    Ok(TokenUsageSeriesOverview {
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
    })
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
            let s_ts = now.timestamp() - 24 * 3600;
            let e_ts = now.timestamp();
            let p_e = s_ts - 1;
            let p_s = p_e - 24 * 3600 + 1;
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
    let mut sorted_projects: Vec<(String, &ProjectRecord)> = projects
        .iter()
        .map(|p| (norm_path_lower(&p.path), p))
        .collect();
    sorted_projects.sort_by_key(|p| std::cmp::Reverse(p.0.len()));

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
            let matched = match_managed_project(cwd.as_deref(), &sorted_projects);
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
/// `TokenUsageSeriesOverview` (both `cc_switch` & `claude_jsonl`, hourly & daily, current & previous).
/// Antigravity does not route through `cc-switch`, so this merge is 100% disjoint (zero double-counting).
fn merge_t3_agy_turns_into_series(
    db: &Database,
    query: &TokenUsageSeriesQuery,
    overview: &mut TokenUsageSeriesOverview,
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
    let mut sorted_projects: Vec<(String, &ProjectRecord)> = projects
        .iter()
        .map(|p| (norm_path_lower(&p.path), p))
        .collect();
    sorted_projects.sort_by_key(|p| std::cmp::Reverse(p.0.len()));

    let is_hourly = overview.granularity == "hour";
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
            let e_ts = now.timestamp();
            let s_ts = e_ts - 24 * 3600;
            let p_e = s_ts - 1;
            let p_s = p_e - 24 * 3600 + 1;
            (s_ts, e_ts, p_s, p_e)
        }
    } else {
        (0, 0, 0, 0)
    };

    // For `all` daily preset, if Antigravity turns exist earlier than overview.start_label, extend the timeline
    if !is_hourly && query.preset == "all" {
        if let Some(earliest_agy_date) = turns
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

    for t in turns {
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
        let matched = match_managed_project(ws_opt, &sorted_projects);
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

pub fn get_token_usage_series_at(
    db: &Database,
    claude_root: &Path,
    cc_switch_db: &Path,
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

    let mut overview = if use_cc_switch {
        query_cc_switch_series(db, cc_switch_db, claude_root, &query, now, started)?
    } else {
        let projects_dir = claude_root.join("projects");
        if query.preset == "today" || query.preset == "24h" {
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
        }
    };

    merge_t3_agy_turns_into_series(db, &query, &mut overview, now);
    Ok(overview)
}

pub fn get_token_usage_series(
    db: &Database,
    query: TokenUsageSeriesQuery,
) -> Result<TokenUsageSeriesOverview, String> {
    let home = dirs::home_dir().ok_or("无法定位用户主目录")?;
    let claude_root = home.join(".claude");
    let cc_switch_db = home.join(".cc-switch").join("cc-switch.db");
    // Ensure T3 Antigravity turns are up to date (O(Δ), ~0.05ms when desktop watcher is clean)
    let _ = crate::telemetry::sync_t3_threads_light(db, None, false);
    get_token_usage_series_at(db, &claude_root, &cc_switch_db, query, Local::now())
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
}
