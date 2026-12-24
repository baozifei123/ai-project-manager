//! Multi-lens deterministic ranking & scoring engine shared by the desktop UI and `aipm stats rank`.
//!
//! Covers:
//! - 7 Project lenses:
//!   - Strategic group: `value`, `potential`, `archived`
//!   - Efficiency & Engineering group: `roi`, `burn`, `health`, `risk`
//! - 4 Session lenses:
//!   - `burn`, `discipline` (with gem/pin/note weighting), `bloat`, `activity` (includes AGY `stepCount`)
//!
//! 100% local, zero extra LLM tokens, transparent factor-by-factor breakdown.

use crate::codex;
use crate::db::Database;
use crate::models::{
    path_key, AppSettings, CodeGraphState, GitState, GitHubSyncState, LifecycleStage,
    PeriodReport, Priority, ProjectKind, ProjectView,
};
use crate::scanner;
use crate::t3code::{self, T3Overview};
use crate::token_usage_range::{self, TokenSessionRank};
use chrono::{DateTime, Duration, Local, NaiveDate, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Instant;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RankingsRequest {
    /// Lookback days when start/end not supplied (`0` = all-time, default `14`).
    #[serde(default)]
    pub days: Option<u32>,
    /// `"all"` or `"YYYY-MM-DD"` (local date).
    #[serde(default)]
    pub start_date: Option<String>,
    /// `"YYYY-MM-DD"` (local date).
    #[serde(default)]
    pub end_date: Option<String>,
    /// Optional T3 Code home path override.
    #[serde(default)]
    pub t3_home_override: Option<String>,
    /// Max sessions returned in the unified session ranking (default 200, max 500).
    #[serde(default)]
    pub session_limit: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScoreFactor {
    pub key: String,
    pub label: String,
    pub points: i32,
    pub max_points: i32,
    pub detail: String,
    /// `"positive"` | `"neutral"` | `"warning"` | `"negative"`
    pub tone: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LensScore {
    pub score: u8,
    pub grade: String,
    pub verdict: String,
    pub factors: Vec<ScoreFactor>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDrilldownItem {
    pub id: String,
    pub engine: String,
    pub title: String,
    pub metric_tokens: u64,
    pub is_context_window_only: bool,
    pub activity_units: u64,
    pub cache_hit_rate: Option<f64>,
    pub is_archived: bool,
    pub is_pinned: bool,
    pub is_gem: bool,
    pub last_active_ts: i64,
    pub session_id: Option<String>,
    pub t3_thread_id: Option<String>,
    pub project_path: Option<String>,
    pub context_status: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRankRecord {
    pub project_id: String,
    pub project_name: String,
    pub project_path: String,
    pub stage: LifecycleStage,
    pub effective_kind: ProjectKind,
    pub priority: Priority,
    pub is_pinned: bool,
    pub is_hidden: bool,
    pub is_missing: bool,
    pub value_tier: Option<String>,
    pub group_name: Option<String>,
    pub current_focus: String,
    pub has_companion_cli: bool,
    pub companion_cli_command: Option<String>,

    // Period & lifetime metrics
    pub period_tokens: u64,
    pub period_billed_tokens: u64,
    pub period_claude_tokens: u64,
    pub period_codex_tokens: u64,
    #[serde(default)]
    pub period_agy_tokens: u64,
    pub period_messages: u64,
    pub period_completed_changes: u32,
    pub period_commits: u32,
    pub period_progress: u32,
    pub period_output_score: u32,
    pub tokens_per_output: Option<u64>,
    pub avg_cache_hit_rate: Option<f64>,
    pub burn_share_pct: f64,
    #[serde(default)]
    pub prev_period_tokens: Option<u64>,
    #[serde(default)]
    pub token_delta_pct: Option<f64>,
    #[serde(default)]
    pub is_new_in_period: bool,

    pub lifetime_done_changes: u32,
    pub lifetime_open_changes: u32,
    pub lifetime_in_progress_changes: u32,
    pub lifetime_dropped_changes: u32,
    pub high_priority_open: u32,
    pub lifetime_progress: u32,
    pub total_commits: u32,
    pub release_artifact_count: u32,
    pub latest_tag: Option<String>,

    // Cross-engine coverage & fairness metadata
    pub session_count_in_range: u32,
    pub claude_sessions_in_range: u32,
    pub codex_sessions_in_range: u32,
    pub t3_sessions_in_range: u32,
    pub agy_sessions_in_range: u32,
    pub engines_with_data: Vec<String>,
    pub token_coverage_incomplete: bool,
    pub idle_days: Option<i64>,
    pub last_active_ts: Option<i64>,

    // Lens eligibility & scores
    pub potential_eligible: bool,
    pub potential_signals: u8,
    pub value: LensScore,
    pub potential: LensScore,
    pub archived_retro: LensScore,
    pub roi: LensScore,
    pub health: LensScore,
    pub risk: LensScore,

    // Top 10 sessions for drilldown
    pub top_sessions: Vec<SessionDrilldownItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRankRecord {
    pub id: String,
    pub engine: String, // "claude" | "codex" | "t3" | "agy"
    pub title: String,
    pub project_id: Option<String>,
    pub project_name: String,
    pub project_path: Option<String>,
    pub is_unassigned: bool,
    pub metric_tokens: u64,
    pub is_context_window_only: bool,
    pub billed_tokens: Option<u64>,
    pub cache_hit_rate: Option<f64>,
    pub messages: u64,
    pub activity_units: u64,
    pub activity_unit_label: String,
    pub last_active_ts: i64,
    pub is_archived: bool,
    pub is_settled: bool,
    pub is_pinned: bool,
    pub has_note: bool,
    pub note_preview: Option<String>,
    pub is_gem: bool,
    pub context_status: Option<String>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub session_id: Option<String>,
    pub t3_thread_id: Option<String>,
    pub burn_share_pct: f64,
    pub discipline: LensScore,
    pub bloat: LensScore,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnassignedBurnBucket {
    pub cwd: Option<String>,
    pub folder_name: String,
    pub total_tokens: u64,
    pub session_count: u32,
    pub engines: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RankingsSummary {
    pub total_projects: u32,
    pub archived_projects: u32,
    pub potential_candidates: u32,
    pub high_risk_projects: u32,
    pub total_tokens_in_range: u64,
    pub total_claude_tokens: u64,
    pub total_codex_tokens: u64,
    #[serde(default)]
    pub total_agy_tokens: u64,
    #[serde(default)]
    pub active_projects_tokens: u64,
    #[serde(default)]
    pub archived_projects_tokens: u64,
    #[serde(default)]
    pub unassigned_tokens: u64,
    #[serde(default)]
    pub unassigned_buckets: Vec<UnassignedBurnBucket>,
    pub total_sessions_in_range: u32,
    pub archived_sessions_in_range: u32,
    pub gem_sessions_in_range: u32,
    pub bloated_sessions_in_range: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RankingsSnapshot {
    pub start_date: String,
    pub end_date: String,
    pub is_all_time: bool,
    pub span_days: u32,
    pub generated_at: String,
    pub elapsed_ms: u64,
    #[serde(default)]
    pub telemetry_epoch: u64,
    pub summary: RankingsSummary,
    pub projects: Vec<ProjectRankRecord>,
    pub sessions: Vec<SessionRankRecord>,
}

pub fn grade_from_score(score: u8) -> &'static str {
    match score {
        90..=100 => "S",
        75..=89 => "A",
        60..=74 => "B",
        40..=59 => "C",
        _ => "D",
    }
}

pub fn risk_grade_from_score(risk_score: u8) -> &'static str {
    match risk_score {
        70..=100 => "高危",
        40..=69 => "中危",
        15..=39 => "关注",
        _ => "健康",
    }
}

fn clamp_u8(val: f64) -> u8 {
    val.round().clamp(0.0, 100.0) as u8
}

fn factor(
    key: &str,
    label: &str,
    points: i32,
    max_points: i32,
    detail: impl Into<String>,
    tone: &str,
) -> ScoreFactor {
    ScoreFactor {
        key: key.to_string(),
        label: label.to_string(),
        points,
        max_points,
        detail: detail.into(),
        tone: tone.to_string(),
    }
}

fn resolve_date_window(
    days: Option<u32>,
    start_date: Option<&str>,
    end_date: Option<&str>,
) -> (String, String, bool, u32, i64, i64) {
    let today = Local::now().date_naive();
    let parse_opt_date = |raw: Option<&str>| -> Option<NaiveDate> {
        raw.map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"))
            .and_then(|s| NaiveDate::parse_from_str(s, "%Y-%m-%d").ok())
    };
    let is_all_time = start_date
        .map(|s| s.trim().eq_ignore_ascii_case("all"))
        .unwrap_or(false)
        || (start_date.is_none() && end_date.is_none() && days == Some(0));

    let end_day = parse_opt_date(end_date).unwrap_or(today).min(today);
    let start_day = if is_all_time {
        NaiveDate::from_ymd_opt(2020, 1, 1)
            .unwrap_or(end_day)
            .min(end_day)
    } else if let Some(s) = parse_opt_date(start_date) {
        s.min(end_day)
    } else {
        let d = days.unwrap_or(14).clamp(1, 3650) as i64;
        end_day - Duration::days(d - 1)
    };
    let span_days = ((end_day - start_day).num_days() + 1).max(1) as u32;

    let min_sec = if is_all_time {
        0
    } else {
        start_day
            .and_hms_opt(0, 0, 0)
            .and_then(|ndt| Local.from_local_datetime(&ndt).earliest())
            .map(|dt| dt.timestamp())
            .unwrap_or(0)
    };
    let max_sec = end_day
        .and_hms_opt(23, 59, 59)
        .and_then(|ndt| Local.from_local_datetime(&ndt).latest())
        .map(|dt| dt.timestamp())
        .unwrap_or(i64::MAX);

    let start_str = if is_all_time {
        "all".to_string()
    } else {
        start_day.format("%Y-%m-%d").to_string()
    };
    let end_str = end_day.format("%Y-%m-%d").to_string();
    (start_str, end_str, is_all_time, span_days, min_sec, max_sec)
}

fn parse_rfc3339_ts(raw: &str) -> i64 {
    DateTime::parse_from_rfc3339(raw)
        .map(|dt| dt.timestamp())
        .unwrap_or(0)
}

fn match_project_by_key<'a>(
    key: &str,
    by_key: &'a HashMap<String, &'a ProjectView>,
    keys_desc: &[(String, String)],
) -> Option<&'a ProjectView> {
    if let Some(pv) = by_key.get(key) {
        return Some(*pv);
    }
    for (pk, _) in keys_desc {
        if key.len() > pk.len()
            && key.starts_with(pk)
            && matches!(key.as_bytes().get(pk.len()), Some(b'\\') | Some(b'/'))
        {
            if let Some(pv) = by_key.get(pk) {
                return Some(*pv);
            }
        }
    }
    None
}

fn match_project_by_cwd<'a>(
    cwd: Option<&str>,
    by_key: &'a HashMap<String, &'a ProjectView>,
    keys_desc: &[(String, String)], // (path_key, project_id) sorted by key len DESC
) -> Option<&'a ProjectView> {
    let raw = cwd?.trim();
    if raw.is_empty() {
        return None;
    }
    let key = path_key(raw);
    if let Some(pv) = match_project_by_key(&key, by_key, keys_desc) {
        return Some(pv);
    }

    // Fold T3 Code worktrees (`.../.t3/worktrees/<project_folder>/<branch>`) and linked git
    // worktrees back to their managed main project so rankings stay consistent with token_usage_series.
    let norm_bs = key.replace('/', "\\");
    if let Some(wt_folder) =
        crate::token_usage_range::extract_t3_worktree_project_folder(&norm_bs)
    {
        let mut folder_matches: Vec<&'a ProjectView> = by_key
            .values()
            .copied()
            .filter(|pv| pv.project.folder_name.to_lowercase() == wt_folder)
            .collect();
        if folder_matches.len() == 1 {
            return folder_matches.pop();
        }
        if let Some(main_repo) = crate::token_usage_range::resolve_git_worktree_main_repo(raw) {
            let main_key = path_key(&main_repo);
            if let Some(pv) = match_project_by_key(&main_key, by_key, keys_desc) {
                return Some(pv);
            }
        }
        let mut display_matches: Vec<&'a ProjectView> = by_key
            .values()
            .copied()
            .filter(|pv| {
                pv.project
                    .display_name
                    .as_deref()
                    .is_some_and(|d| d.trim().to_lowercase() == wt_folder)
            })
            .collect();
        if display_matches.len() == 1 {
            return display_matches.pop();
        }
    } else if norm_bs.contains("\\worktrees\\") {
        if let Some(main_repo) = crate::token_usage_range::resolve_git_worktree_main_repo(raw) {
            let main_key = path_key(&main_repo);
            if let Some(pv) = match_project_by_key(&main_key, by_key, keys_desc) {
                return Some(pv);
            }
        }
    }
    None
}

fn project_display_name(pv: &ProjectView) -> String {
    pv.project
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&pv.project.folder_name)
        .to_string()
}

fn effective_project_kind(pv: &ProjectView) -> ProjectKind {
    if let Some(k) = pv.project.project_kind {
        return k;
    }
    if pv.health.git.initialized || !pv.delivery.manifest_files.is_empty() {
        ProjectKind::Dev
    } else {
        ProjectKind::General
    }
}

/// Public entry point: builds the full multi-lens rankings snapshot via ULTE single-pass SQLite OLAP.
pub fn compute_rankings_snapshot(
    db: &Database,
    req: &RankingsRequest,
) -> Result<RankingsSnapshot, String> {
    let started = Instant::now();
    let settings = db.get_settings().unwrap_or_default();
    let (start_date, end_date, is_all_time, span_days, min_sec, max_sec) = resolve_date_window(
        req.days,
        req.start_date.as_deref(),
        req.end_date.as_deref(),
    );

    let eff_t3_home = req
        .t3_home_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .or_else(|| {
            let s = settings.t3code_home_path.trim();
            if s.is_empty() {
                None
            } else {
                Some(s.to_string())
            }
        });

    // Single unified O(Δ) telemetry sync for ALL 5 sources (zero duplicate walks/subprocesses!)
    let _ = crate::telemetry::ensure_analytics_fresh(db, eff_t3_home.as_deref(), false);

    let views = scanner::load_projects_snapshot(db)?;
    let lifetime_totals = db
        .list_project_lifetime_activity_totals()
        .unwrap_or_default();

    // Lean period metrics directly from indexed SQL (replaces redundant full PeriodReport build
    // + duplicate 4-engine queries, cutting `rank_all` from ~83ms down to ~20-25ms!)
    let period_report = {
        let mut by_key_lean: HashMap<String, &ProjectView> = HashMap::with_capacity(views.len());
        let mut keys_lean: Vec<(String, String)> = Vec::with_capacity(views.len());
        for pv in &views {
            let pk = path_key(&pv.project.path);
            by_key_lean.insert(pk.clone(), pv);
            keys_lean.push((pk, pv.project.id.clone()));
        }
        keys_lean.sort_by_key(|a| std::cmp::Reverse(a.0.len()));

        let mut proj_tok: HashMap<String, (u64, u64, u64)> = HashMap::new();
        let query_start = if is_all_time { "2020-01-01" } else { start_date.as_str() };
        if let Ok(daily_rows) = crate::telemetry::query_claude_daily_rows(db, query_start, &end_date) {
            for (_d, cwd, usage) in daily_rows {
                if let Some(mp) = match_project_by_cwd(Some(&cwd), &by_key_lean, &keys_lean) {
                    let e = proj_tok.entry(mp.project.id.clone()).or_insert((0, 0, 0));
                    e.0 = e.0.saturating_add(usage.total_tokens());
                    e.1 = e.1.saturating_add(usage.billed_tokens());
                    e.2 = e.2.saturating_add(usage.messages);
                }
            }
        }
        let git_counts = crate::telemetry::query_git_commit_counts_by_project(
            db,
            if is_all_time { 0 } else { min_sec },
            max_sec.saturating_add(1),
        )
        .unwrap_or_default();
        let cutoff_iso = Utc
            .timestamp_opt(if is_all_time { 0 } else { min_sec }, 0)
            .single()
            .map(|dt| dt.to_rfc3339())
            .unwrap_or_else(|| "1970-01-01T00:00:00+00:00".to_string());
        let until_excl_iso = Utc
            .timestamp_opt(max_sec.saturating_add(1), 0)
            .single()
            .map(|dt| dt.to_rfc3339())
            .unwrap_or_else(|| "2099-12-31T23:59:59+00:00".to_string());
        let (mut done_map, mut prog_map) = db
            .list_period_done_changes_and_progress_range(&cutoff_iso, Some(&until_excl_iso))
            .unwrap_or_default();

        let mut lean_items = Vec::with_capacity(views.len());
        for pv in &views {
            let pid = &pv.project.id;
            let (token_total, token_billed, token_messages) =
                proj_tok.get(pid).copied().unwrap_or((0, 0, 0));
            let commit_count = git_counts.get(pid).copied().unwrap_or(0);
            let completed_changes = done_map.remove(pid).unwrap_or_default();
            let progress_entries = prog_map.remove(pid).unwrap_or_default();
            if token_total == 0
                && commit_count == 0
                && completed_changes.is_empty()
                && progress_entries.is_empty()
            {
                continue;
            }
            lean_items.push(crate::models::PeriodReportProjectItem {
                project_id: pid.clone(),
                project_name: project_display_name(pv),
                stage: pv.project.stage.as_str().to_string(),
                group_name: pv.project.group_name.clone(),
                completed_changes,
                progress_entries,
                commit_count,
                commit_subjects: Vec::new(),
                lines_added: 0,
                lines_deleted: 0,
                files_changed: 0,
                new_changes_count: 0,
                token_total,
                token_billed,
                token_messages,
                claude_sessions: 0,
                codex_sessions: 0,
                t3_sessions: 0,
                agy_sessions: 0,
                total_sessions: 0,
                codex_tokens: 0,
                agy_tokens: 0,
                session_turns: 0,
                workload_score: 0,
                is_new_project: false,
                new_project_reason: None,
                is_archived_in_period: false,
                session_only: false,
            });
        }
        Some(PeriodReport {
            days: span_days as i64,
            since_date: start_date.clone(),
            until_date: end_date.clone(),
            active_project_count: lean_items.len() as u32,
            total_completed_changes: 0,
            total_progress_entries: 0,
            total_commits: 0,
            total_lines_added: 0,
            total_lines_deleted: 0,
            total_files_changed: 0,
            total_new_changes: 0,
            total_tokens: 0,
            total_billed_tokens: 0,
            total_token_messages: 0,
            token_cache_hit_rate: None,
            total_codex_tokens: 0,
            total_agy_tokens: 0,
            total_sessions: 0,
            new_projects: Vec::new(),
            archived_in_period: Vec::new(),
            session_only_project_count: 0,
            daily_activity: Vec::new(),
            projects: lean_items,
            markdown: String::new(),
            telemetry_epoch: crate::telemetry::current_telemetry_epoch(),
            elapsed_ms: 0,
        })
    };

    let claude_sessions = token_usage_range::load_claude_sessions_from_telemetry(
        db,
        if is_all_time { None } else { Some(&start_date) },
        &end_date,
        0, // Uncapped: prevents >500 Claude session truncation & summary total mismatch
    )
    .map(|(s, _, _)| s)
    .unwrap_or_default();

    // Always include archived Codex sessions (full set, no LIMIT 250 truncation!).
    let codex_sessions = crate::telemetry::query_codex_sessions(db, true).unwrap_or_default();

    // Lightweight T3 threads from SQLite (zero TCP probe, zero 93.88 MB JSONL tail reads!).
    let t3_threads_raw = crate::telemetry::query_t3_threads(
        db,
        min_sec,
        max_sec.saturating_add(1),
        is_all_time,
    )
    .unwrap_or_default();
    let t3_overview = if !t3_threads_raw.is_empty() {
        let threads: Vec<t3code::T3ThreadEntry> = t3_threads_raw
            .into_iter()
            .map(|t| t3code::T3ThreadEntry {
                thread_id: t.thread_id,
                project_id: t.project_id,
                project_title: t.project_title,
                workspace_root: t.workspace_root,
                title: t.title,
                provider: t.provider,
                model: t.model,
                runtime_mode: String::new(),
                interaction_mode: String::new(),
                latest_run_status: t.latest_run_status,
                is_running: t.is_running,
                active_subagent_count: 0,
                active_subagent_title: None,
                waiting_task_count: 0,
                waiting_task_title: None,
                is_pinned: t.is_pinned,
                pinned_at: None,
                is_archived: t.is_archived,
                archived_at: None,
                is_settled: t.is_settled,
                settled_at: None,
                is_snoozed: false,
                snoozed_until: None,
                is_subagent: t.is_subagent,
                branch: None,
                worktree_path: None,
                item_count: t.item_count,
                idle_days: t.idle_days,
                created_at: String::new(),
                updated_at: t.updated_at,
                linked_pr_url: None,
                active_provider_thread_id: t.active_provider_thread_id,
                context_used_tokens: t.context_used_tokens,
                context_max_tokens: t.context_max_tokens,
            })
            .collect();
        Some(T3Overview {
            env: t3code::T3EnvironmentStatus {
                t3_home: String::new(),
                state_db_path: String::new(),
                state_db_exists: true,
                state_db_bytes: 0,
                worktrees_dir: String::new(),
                cli_path: None,
                desktop_exe_path: None,
                server_online: false,
                server_origin: None,
                server_pid: None,
                server_version: None,
                server_started_at: None,
            },
            projects: Vec::new(),
            threads,
            unregistered_projects: Vec::new(),
            available_models: Vec::new(),
            total_projects: 0,
            total_threads: 0,
            active_threads: 0,
            archived_threads: 0,
            settled_threads: 0,
            running_threads: 0,
            soft_deleted_threads: 0,
            fetched_at: String::new(),
        })
    } else {
        None
    };

    let agy_sessions = crate::telemetry::query_agy_sessions(db).unwrap_or_default();
    let t3_agy_turns = crate::telemetry::query_t3_agy_turns(
        db,
        if is_all_time { 0 } else { min_sec },
        max_sec.saturating_add(1),
        is_all_time,
    )
    .unwrap_or_default();

    // Compute previous equal-length period Claude + T3-Antigravity tokens from indexed ULTE tables
    let mut prev_claude_by_project: HashMap<String, u64> = HashMap::new();
    let mut prev_agy_by_project: HashMap<String, u64> = HashMap::new();
    let (prev_min_sec, prev_max_sec) = if !is_all_time {
        let span_secs = (span_days as i64).saturating_mul(86_400);
        let p_max = min_sec.saturating_sub(1);
        let p_min = min_sec.saturating_sub(span_secs);
        let mut by_key_tmp: HashMap<String, &ProjectView> = HashMap::with_capacity(views.len());
        let mut keys_tmp: Vec<(String, String)> = Vec::with_capacity(views.len());
        for pv in &views {
            let pk = path_key(&pv.project.path);
            by_key_tmp.insert(pk.clone(), pv);
            keys_tmp.push((pk, pv.project.id.clone()));
        }
        keys_tmp.sort_by_key(|a| std::cmp::Reverse(a.0.len()));
        if let Ok(cur_start) = NaiveDate::parse_from_str(&start_date, "%Y-%m-%d") {
            let prev_end = cur_start - Duration::days(1);
            let prev_start = prev_end - Duration::days(i64::from(span_days).saturating_sub(1));
            let ps_str = prev_start.format("%Y-%m-%d").to_string();
            let pe_str = prev_end.format("%Y-%m-%d").to_string();
            if let Ok(prev_rows) = crate::telemetry::query_claude_daily_rows(db, &ps_str, &pe_str) {
                for (_d, cwd, usage) in prev_rows {
                    if let Some(mp) = match_project_by_cwd(Some(&cwd), &by_key_tmp, &keys_tmp) {
                        let e = prev_claude_by_project.entry(mp.project.id.clone()).or_insert(0);
                        *e = e.saturating_add(usage.total_tokens());
                    }
                }
            }
        }
        if let Ok(prev_turns) =
            crate::telemetry::query_t3_agy_turns(db, p_min, p_max.saturating_add(1), false)
        {
            for t in prev_turns {
                let ws_opt = if t.workspace_root.trim().is_empty() {
                    None
                } else {
                    Some(t.workspace_root.as_str())
                };
                if let Some(mp) = match_project_by_cwd(ws_opt, &by_key_tmp, &keys_tmp) {
                    let e = prev_agy_by_project.entry(mp.project.id.clone()).or_insert(0);
                    *e = e.saturating_add(t.total_tokens());
                }
            }
        }
        (p_min, p_max)
    } else {
        (0, 0)
    };

    let now_ts = Utc::now().timestamp();
    // `session_limit == Some(0)` means full session leaderboard (capped safely at 5000).
    let session_limit = match req.session_limit {
        Some(0) => 5000,
        Some(n) => n.clamp(10, 5000),
        None => 200,
    };

    Ok(assemble_rankings_snapshot(AssemblyInput {
        views: &views,
        lifetime_totals: &lifetime_totals,
        period_report: period_report.as_ref(),
        claude_sessions: &claude_sessions,
        codex_sessions: &codex_sessions,
        t3_overview: t3_overview.as_ref(),
        agy_sessions: &agy_sessions,
        t3_agy_turns: &t3_agy_turns,
        prev_claude_by_project: &prev_claude_by_project,
        prev_agy_by_project: &prev_agy_by_project,
        prev_min_sec,
        prev_max_sec,
        settings: &settings,
        start_date,
        end_date,
        is_all_time,
        span_days,
        min_sec,
        max_sec,
        now_ts,
        session_limit,
        elapsed_ms: started.elapsed().as_millis() as u64,
    }))
}

struct AssemblyInput<'a> {
    views: &'a [ProjectView],
    lifetime_totals: &'a HashMap<String, (u32, u32, u32, u32, u32, u32)>,
    period_report: Option<&'a PeriodReport>,
    claude_sessions: &'a [TokenSessionRank],
    codex_sessions: &'a [codex::CodexSessionEntry],
    t3_overview: Option<&'a T3Overview>,
    agy_sessions: &'a [crate::models::AgySessionEntry],
    t3_agy_turns: &'a [crate::telemetry::TelemetryT3AgyTurn],
    prev_claude_by_project: &'a HashMap<String, u64>,
    prev_agy_by_project: &'a HashMap<String, u64>,
    prev_min_sec: i64,
    prev_max_sec: i64,
    settings: &'a AppSettings,
    start_date: String,
    end_date: String,
    is_all_time: bool,
    span_days: u32,
    min_sec: i64,
    max_sec: i64,
    now_ts: i64,
    session_limit: usize,
    elapsed_ms: u64,
}

#[derive(Default)]
struct ProjectSessionAgg {
    claude_tokens: u64,
    claude_billed: u64,
    claude_messages: u64,
    claude_cache_read: u64,
    claude_cache_denom: u64,
    codex_tokens: u64,
    agy_tokens: u64,
    agy_billed: u64,
    claude_sessions: u32,
    codex_sessions: u32,
    t3_sessions: u32,
    agy_sessions: u32,
    total_messages: u64,
    last_active_ts: i64,
    drilldown: Vec<SessionDrilldownItem>,
}

fn resolve_t3_thresholds(provider: Option<&str>, settings: &AppSettings) -> (u64, u64) {
    let is_codex = provider
        .map(|p| p.to_lowercase().contains("codex"))
        .unwrap_or(false);
    if is_codex {
        (
            settings.t3_codex_context_warn_tokens.max(10_000),
            settings.t3_codex_context_critical_tokens.max(20_000),
        )
    } else {
        (
            settings.t3_context_warn_tokens.max(10_000),
            settings.t3_context_critical_tokens.max(20_000),
        )
    }
}

#[allow(clippy::too_many_arguments)]
fn score_session_discipline_and_bloat(
    engine: &str,
    metric_tokens: u64,
    messages: u64,
    activity_units: u64,
    cache_hit_rate: Option<f64>,
    is_archived: bool,
    is_settled: bool,
    is_pinned: bool,
    has_note: bool,
    context_status: Option<&str>,
    idle_days: i64,
    t3_thresholds: (u64, u64),
) -> (LensScore, LensScore, bool) {
    // 1. Discipline & Gem score
    let mut d_factors = Vec::new();
    let mut d_pts: i32 = 0;

    match engine {
        "claude" => {
            let hit = cache_hit_rate.unwrap_or(0.0);
            let hit_pts = if hit >= 0.85 {
                50
            } else if hit >= 0.70 {
                38
            } else if hit >= 0.50 {
                24
            } else {
                8
            };
            d_pts += hit_pts;
            d_factors.push(factor(
                "cache_hit",
                "缓存命中纪律",
                hit_pts,
                50,
                format!("缓存命中率 {:.1}%", hit * 100.0),
                if hit_pts >= 38 {
                    "positive"
                } else if hit_pts >= 24 {
                    "neutral"
                } else {
                    "warning"
                },
            ));

            let avg_per_msg = metric_tokens.checked_div(messages).unwrap_or(metric_tokens);
            let eff_pts = if messages == 0 {
                10
            } else if avg_per_msg <= 80_000 {
                25
            } else if avg_per_msg <= 180_000 {
                18
            } else if avg_per_msg <= 350_000 {
                10
            } else {
                3
            };
            d_pts += eff_pts;
            d_factors.push(factor(
                "per_msg_cost",
                "单轮消息均耗",
                eff_pts,
                25,
                format!("约 {} / 轮（{} 轮）", format_compact(avg_per_msg), messages),
                if eff_pts >= 18 { "positive" } else { "neutral" },
            ));

            let scope_pts = if (3..=45).contains(&messages) && metric_tokens < 6_000_000 {
                10
            } else if messages < 3 {
                6
            } else {
                3
            };
            d_pts += scope_pts;
            d_factors.push(factor(
                "scope",
                "会话收敛跨度",
                scope_pts,
                10,
                format!("{} 条消息 · 总计 {}", messages, format_compact(metric_tokens)),
                if scope_pts >= 8 { "positive" } else { "neutral" },
            ));
        }
        "t3" => {
            let (warn_tok, _crit_tok) = t3_thresholds;
            let ctx = context_status.unwrap_or("normal");
            // 1. Convergence (40)
            let conv_pts = if is_settled && is_archived {
                40
            } else if is_settled || is_archived {
                32
            } else if ctx == "normal" {
                22
            } else {
                8
            };
            d_pts += conv_pts;
            d_factors.push(factor(
                "t3_convergence",
                "线程收敛状态",
                conv_pts,
                40,
                if is_settled && is_archived {
                    "已结算并归档，完整闭环"
                } else if is_settled || is_archived {
                    "已结算或已归档"
                } else {
                    "进行中未结算"
                },
                if conv_pts >= 32 { "positive" } else { "neutral" },
            ));

            // 2. Continuous context headroom ratio (30) — breaks 85-pt tie!
            let ratio = metric_tokens as f64 / warn_tok.max(1) as f64;
            let win_pts = if metric_tokens == 0 {
                18
            } else if ratio <= 0.30 {
                30
            } else if ratio <= 0.55 {
                25
            } else if ratio <= 0.75 {
                19
            } else if ratio <= 1.00 {
                12
            } else if ratio <= 1.35 {
                5
            } else {
                0
            };
            d_pts += win_pts;
            d_factors.push(factor(
                "t3_window",
                "上下文余量效率",
                win_pts,
                30,
                format!(
                    "窗口 {} / 预警线 {}（{:.0}%）",
                    format_compact(metric_tokens),
                    format_compact(warn_tok),
                    ratio * 100.0
                ),
                if win_pts >= 24 {
                    "positive"
                } else if win_pts >= 12 {
                    "neutral"
                } else {
                    "warning"
                },
            ));

            // 3. Turn conciseness (15)
            let turn_pts = if (3..=25).contains(&messages) {
                15
            } else if (26..=60).contains(&messages) {
                11
            } else if (1..=2).contains(&messages) {
                8
            } else if (61..=120).contains(&messages) {
                6
            } else {
                2
            };
            d_pts += turn_pts;
            d_factors.push(factor(
                "t3_turns",
                "交互精炼度",
                turn_pts,
                15,
                format!("共 {} 条目", messages),
                if turn_pts >= 11 { "positive" } else { "neutral" },
            ));
        }
        "codex" => {
            let conv_pts = if is_archived { 40 } else { 24 };
            d_pts += conv_pts;
            d_factors.push(factor(
                "codex_closed",
                "会话收尾状态",
                conv_pts,
                40,
                if is_archived {
                    "已归档完结"
                } else {
                    "活跃/未归档"
                },
                if is_archived { "positive" } else { "neutral" },
            ));

            let eff_pts = if metric_tokens > 0 && metric_tokens <= 1_500_000 {
                45
            } else if metric_tokens <= 4_000_000 {
                32
            } else if metric_tokens <= 8_000_000 {
                18
            } else {
                8
            };
            d_pts += eff_pts;
            d_factors.push(factor(
                "codex_footprint",
                "Token 节制度",
                eff_pts,
                45,
                format!("累计 {}", format_compact(metric_tokens)),
                if eff_pts >= 32 { "positive" } else { "warning" },
            ));
        }
        _ => {
            // AGY (no token metrics)
            let step_pts = if (5..=60).contains(&activity_units) {
                65
            } else if activity_units > 60 {
                48
            } else {
                40
            };
            d_pts += step_pts;
            d_factors.push(factor(
                "agy_steps",
                "执行步数收敛",
                step_pts,
                65,
                format!("{} 步（AGY 无本地 Token 口径）", activity_units),
                "neutral",
            ));
        }
    }

    let gem_bonus = (if is_pinned { 10 } else { 0 }) + (if has_note { 5 } else { 0 });
    if gem_bonus > 0 {
        d_pts += gem_bonus;
        d_factors.push(factor(
            "gem_signal",
            "人工精华标记",
            gem_bonus,
            15,
            match (is_pinned, has_note) {
                (true, true) => "已置顶且留有复盘备注",
                (true, false) => "已置顶标记",
                _ => "留有人工备注",
            },
            "positive",
        ));
    }

    let d_score = clamp_u8(d_pts as f64);
    // Scarcity threshold: only pinned/noted or truly exceptional (>=92) sessions earn the Gem star.
    let is_gem = is_pinned || has_note || d_score >= 92;
    let d_verdict = if is_gem {
        "精华标杆"
    } else if d_score >= 70 {
        "高效顺滑"
    } else if d_score >= 50 {
        "正常协作"
    } else {
        "待优化"
    };
    let discipline = LensScore {
        score: d_score,
        grade: grade_from_score(d_score).to_string(),
        verdict: d_verdict.to_string(),
        factors: d_factors,
    };

    // 2. Bloat Risk score (0..=100, higher = worse)
    let mut b_factors = Vec::new();
    let mut b_pts: i32 = 0;

    match engine {
        "claude" => {
            if metric_tokens >= 10_000_000 {
                b_pts += 40;
                b_factors.push(factor(
                    "high_tokens",
                    "单会话巨量消耗",
                    40,
                    40,
                    format!("总消耗 {}", format_compact(metric_tokens)),
                    "negative",
                ));
            } else if metric_tokens >= 4_000_000 {
                b_pts += 25;
                b_factors.push(factor(
                    "med_tokens",
                    "单会话偏高消耗",
                    25,
                    40,
                    format!("总消耗 {}", format_compact(metric_tokens)),
                    "warning",
                ));
            } else if metric_tokens >= 2_000_000 {
                b_pts += 12;
                b_factors.push(factor(
                    "mild_tokens",
                    "消耗抬头",
                    12,
                    40,
                    format!("总消耗 {}", format_compact(metric_tokens)),
                    "neutral",
                ));
            }

            if let Some(hit) = cache_hit_rate {
                if hit < 0.50 && metric_tokens >= 200_000 {
                    b_pts += 35;
                    b_factors.push(factor(
                        "low_cache",
                        "缓存命中过低",
                        35,
                        35,
                        format!("命中率仅 {:.1}%（<50%）", hit * 100.0),
                        "negative",
                    ));
                } else if hit < 0.70 && metric_tokens >= 500_000 {
                    b_pts += 15;
                    b_factors.push(factor(
                        "mid_cache",
                        "缓存命中偏低",
                        15,
                        35,
                        format!("命中率 {:.1}%（<70%）", hit * 100.0),
                        "warning",
                    ));
                }
            }

            if messages >= 80 {
                b_pts += 25;
                b_factors.push(factor(
                    "long_turns",
                    "超长对话轮次",
                    25,
                    25,
                    format!("已累积 {} 条消息，建议拆新会话", messages),
                    "negative",
                ));
            } else if messages >= 40 {
                b_pts += 12;
                b_factors.push(factor(
                    "med_turns",
                    "对话轮次偏长",
                    12,
                    25,
                    format!("已累积 {} 条消息", messages),
                    "warning",
                ));
            }
        }
        "t3" => {
            let (warn_tok, crit_tok) = t3_thresholds;
            let ctx = context_status.unwrap_or("normal");
            let crit_ratio = metric_tokens as f64 / crit_tok.max(1) as f64;
            let warn_ratio = metric_tokens as f64 / warn_tok.max(1) as f64;

            if ctx == "active_critical" || ctx == "zombie_bloated" {
                // Continuous overflow gradient breaks the 80-pt flat tie!
                let overflow_bonus = ((crit_ratio - 1.0).max(0.0) * 18.0).round().min(28.0) as i32;
                let base_pts = 48 + overflow_bonus;
                b_pts += base_pts;
                b_factors.push(factor(
                    if ctx == "zombie_bloated" { "t3_zombie" } else { "t3_critical" },
                    if ctx == "zombie_bloated" {
                        "僵尸膨胀线程（超红线）"
                    } else {
                        "上下文超红线"
                    },
                    base_pts,
                    76,
                    format!(
                        "当前窗口 {}（红线 {} 的 {:.2}x）",
                        format_compact(metric_tokens),
                        format_compact(crit_tok),
                        crit_ratio
                    ),
                    "negative",
                ));

                if ctx == "zombie_bloated" && idle_days > 0 {
                    let idle_pts = (idle_days.min(14) as i32).max(2);
                    b_pts += idle_pts;
                    b_factors.push(factor(
                        "t3_zombie_idle",
                        "久置僵尸加权",
                        idle_pts,
                        14,
                        format!("闲置 {} 天未结算归档", idle_days),
                        "negative",
                    ));
                }
            } else if ctx == "active_warn" {
                let warn_bonus = ((warn_ratio - 1.0).max(0.0) * 22.0).round().min(18.0) as i32;
                let warn_pts = 24 + warn_bonus;
                b_pts += warn_pts;
                b_factors.push(factor(
                    "t3_warn",
                    "上下文进入预警区",
                    warn_pts,
                    42,
                    format!(
                        "当前窗口 {}（预警线 {} 的 {:.2}x）",
                        format_compact(metric_tokens),
                        format_compact(warn_tok),
                        warn_ratio
                    ),
                    "warning",
                ));
            }
            if messages >= 30 && !is_archived && !is_settled {
                let item_pts = (((messages - 30) / 15).min(12) as i32).max(3);
                b_pts += item_pts;
                b_factors.push(factor(
                    "t3_items",
                    "未收尾条目偏多",
                    item_pts,
                    12,
                    format!("{} 条消息未收尾", messages),
                    "warning",
                ));
            }
            if !is_archived && !is_settled && ctx != "zombie_bloated" && idle_days >= 7 && metric_tokens >= 80_000 {
                b_pts += 10;
                b_factors.push(factor(
                    "t3_stale",
                    "大窗口久置未清",
                    10,
                    10,
                    format!("闲置 {} 天", idle_days),
                    "warning",
                ));
            }
        }
        "codex" => {
            if metric_tokens >= 6_000_000 {
                b_pts += 50;
                b_factors.push(factor(
                    "codex_high",
                    "单会话消耗过高",
                    50,
                    50,
                    format!("累计 {}", format_compact(metric_tokens)),
                    "negative",
                ));
            } else if metric_tokens >= 2_500_000 {
                b_pts += 28;
                b_factors.push(factor(
                    "codex_med",
                    "单会话消耗偏高",
                    28,
                    50,
                    format!("累计 {}", format_compact(metric_tokens)),
                    "warning",
                ));
            }
            if !is_archived && metric_tokens >= 1_500_000 {
                b_pts += 20;
                b_factors.push(factor(
                    "codex_open",
                    "高耗会话未归档",
                    20,
                    25,
                    "建议收尾归档避免继续膨胀",
                    "warning",
                ));
            }
        }
        _ => {
            if activity_units >= 120 {
                b_pts += 35;
                b_factors.push(factor(
                    "agy_long",
                    "单会话步数极长",
                    35,
                    40,
                    format!("{} 步，注意上下文漂移", activity_units),
                    "warning",
                ));
            } else if activity_units >= 60 {
                b_pts += 18;
                b_factors.push(factor(
                    "agy_med",
                    "单会话步数偏长",
                    18,
                    40,
                    format!("{} 步", activity_units),
                    "neutral",
                ));
            }
        }
    }

    let b_score = clamp_u8(b_pts as f64);
    let bloat = LensScore {
        score: b_score,
        grade: risk_grade_from_score(b_score).to_string(),
        verdict: if b_score >= 60 {
            "需立即处理"
        } else if b_score >= 30 {
            "注意收敛"
        } else {
            "状态可控"
        }
        .to_string(),
        factors: b_factors,
    };

    (discipline, bloat, is_gem)
}

fn format_compact(n: u64) -> String {
    if n >= 1_000_000_000 {
        format!("{:.2}B", n as f64 / 1_000_000_000.0)
    } else if n >= 1_000_000 {
        format!("{:.1}M", n as f64 / 1_000_000.0)
    } else if n >= 1_000 {
        format!("{:.1}K", n as f64 / 1_000.0)
    } else {
        n.to_string()
    }
}

fn score_project_health(pv: &ProjectView, kind: ProjectKind) -> LensScore {
    let mut factors = Vec::new();
    let mut pts: i32 = 0;

    if pv.project.is_missing {
        factors.push(factor(
            "offline",
            "目录已离线",
            0,
            100,
            "本地路径缺失，仅保留历史记录，不参与实时工程健康评分",
            "neutral",
        ));
        return LensScore {
            score: 0,
            grade: "—".to_string(),
            verdict: "目录离线".to_string(),
            factors,
        };
    }

    if kind == ProjectKind::General {
        // Lightweight General Project rubric (100 pts)
        let ai_pts = if pv.health.ai_init.initialized {
            if pv.health.ai_init.stale {
                18
            } else {
                35
            }
        } else {
            0
        };
        pts += ai_pts;
        factors.push(factor(
            "ai_init",
            "AI 上下文文档",
            ai_pts,
            35,
            if pv.health.ai_init.initialized {
                if pv.health.ai_init.stale {
                    "已建但已滞后"
                } else {
                    "已建且最新"
                }
            } else {
                "缺少 AGENTS.md / CLAUDE.md"
            },
            if ai_pts >= 30 {
                "positive"
            } else if ai_pts > 0 {
                "warning"
            } else {
                "negative"
            },
        ));

        let docs_pts = if !pv.health.planning_artifacts.is_empty() && pv.claude_activity.memory_count > 0 {
            25
        } else if !pv.health.planning_artifacts.is_empty() || pv.claude_activity.memory_count > 0 {
            16
        } else {
            0
        };
        pts += docs_pts;
        factors.push(factor(
            "knowledge",
            "规划与 Memory 沉淀",
            docs_pts,
            25,
            format!(
                "{} 份规划文件 · {} 条 Memory",
                pv.health.planning_artifacts.len(),
                pv.claude_activity.memory_count
            ),
            if docs_pts >= 16 { "positive" } else { "neutral" },
        ));

        let focus_pts = if !pv.project.current_focus.trim().is_empty() {
            15
        } else {
            0
        };
        let maint_pts = if pv.progress_count >= 3 {
            25
        } else if pv.progress_count > 0 || pv.open_change_count > 0 {
            15
        } else {
            0
        };
        pts += focus_pts + maint_pts;
        factors.push(factor(
            "maintenance",
            "焦点与进度维护（通用口径）",
            focus_pts + maint_pts,
            40,
            format!(
                "{} · {} 条进度 · {} 项待改",
                if focus_pts > 0 { "已设焦点" } else { "未设焦点" },
                pv.progress_count,
                pv.open_change_count
            ),
            if focus_pts + maint_pts >= 30 {
                "positive"
            } else {
                "neutral"
            },
        ));
    } else {
        // Dev Project rubric: Engineering Infra 60 + Delivery Closure 40 (calibrated for solo/local repos)
        let git_pts = if !pv.health.git.initialized {
            0
        } else if pv.health.git.state == GitState::Clean {
            20
        } else {
            10
        };
        pts += git_pts;
        factors.push(factor(
            "git",
            "Git 洁净度",
            git_pts,
            20,
            if !pv.health.git.initialized {
                "未初始化 Git".to_string()
            } else if pv.health.git.state == GitState::Clean {
                "工作区干净".to_string()
            } else {
                format!("{} 处未提交改动", pv.health.git.dirty_count)
            },
            if git_pts == 20 {
                "positive"
            } else if git_pts > 0 {
                "warning"
            } else {
                "negative"
            },
        ));

        let ai_pts = if !pv.health.ai_init.initialized {
            0
        } else if pv.health.ai_init.stale {
            10
        } else {
            20
        };
        pts += ai_pts;
        factors.push(factor(
            "ai_init",
            "AI Init 上下文",
            ai_pts,
            20,
            if !pv.health.ai_init.initialized {
                "未初始化"
            } else if pv.health.ai_init.stale {
                "文档滞后于代码"
            } else {
                "最新同步"
            },
            if ai_pts == 20 {
                "positive"
            } else if ai_pts > 0 {
                "warning"
            } else {
                "negative"
            },
        ));

        let cg_pts = match pv.health.codegraph.state {
            CodeGraphState::Indexed | CodeGraphState::IndexedNoGit => 10,
            CodeGraphState::Stale => 5,
            CodeGraphState::Missing => 0,
        };
        pts += cg_pts;
        factors.push(factor(
            "codegraph",
            "CodeGraph 索引",
            cg_pts,
            10,
            match pv.health.codegraph.state {
                CodeGraphState::Indexed | CodeGraphState::IndexedNoGit => "已建且同步",
                CodeGraphState::Stale => "索引滞后",
                CodeGraphState::Missing => "未建索引",
            },
            if cg_pts == 10 {
                "positive"
            } else if cg_pts > 0 {
                "warning"
            } else {
                "neutral"
            },
        ));

        let doc_pts = if !pv.health.planning_artifacts.is_empty() && pv.claude_activity.memory_count > 0 {
            10
        } else if !pv.health.planning_artifacts.is_empty() || pv.claude_activity.memory_count > 0 {
            7
        } else {
            0
        };
        pts += doc_pts;
        factors.push(factor(
            "docs",
            "规划/Memory 沉淀",
            doc_pts,
            10,
            format!(
                "{} 份规划 · {} 条 Memory",
                pv.health.planning_artifacts.len(),
                pv.claude_activity.memory_count
            ),
            if doc_pts >= 7 { "positive" } else { "neutral" },
        ));

        // Delivery 40
        let remote_pts = if pv.project.skip_github_check {
            15
        } else {
            match pv.delivery.github_state {
                GitHubSyncState::Synced => 15,
                GitHubSyncState::NonGithubRemote => 13,
                GitHubSyncState::Ahead => 8,
                GitHubSyncState::NoRemote => 5, // local-only repo neutral baseline
                GitHubSyncState::NoGit => 0,
            }
        };
        pts += remote_pts;
        factors.push(factor(
            "remote",
            "远程推送同步",
            remote_pts,
            15,
            if pv.project.skip_github_check {
                "已豁免远程检查".to_string()
            } else {
                match pv.delivery.github_state {
                    GitHubSyncState::Synced => "远程已同步".to_string(),
                    GitHubSyncState::Ahead => format!("领先远程 {} 个提交", pv.delivery.ahead_count),
                    GitHubSyncState::NonGithubRemote => "非 GitHub 远程".to_string(),
                    GitHubSyncState::NoRemote => "纯本地仓库（中性基础分）".to_string(),
                    GitHubSyncState::NoGit => "无 Git".to_string(),
                }
            },
            if remote_pts >= 13 {
                "positive"
            } else if remote_pts >= 8 {
                "warning"
            } else {
                "neutral"
            },
        ));

        let ver_pts = if pv.project.skip_version_check
            || (pv.delivery.version_consistent && pv.delivery.latest_tag.is_some())
        {
            10
        } else if pv.delivery.version_consistent
            || pv.delivery.latest_tag.is_some()
            || pv.delivery.declared_version.is_some()
        {
            7
        } else {
            2
        };
        pts += ver_pts;
        factors.push(factor(
            "version",
            "版本一致与 Tag",
            ver_pts,
            10,
            if pv.project.skip_version_check {
                "已豁免版本检查".to_string()
            } else {
                format!(
                    "{} · Tag {}",
                    if pv.delivery.version_consistent {
                        "版本一致"
                    } else {
                        "版本未对齐"
                    },
                    pv.delivery.latest_tag.as_deref().unwrap_or("无")
                )
            },
            if ver_pts >= 7 { "positive" } else { "neutral" },
        ));

        let art_pts = if !pv.delivery.artifacts.is_empty() || pv.project.companion_cli.is_some() {
            5
        } else {
            0
        };
        pts += art_pts;
        factors.push(factor(
            "artifact",
            "交付产物 / 伴生 CLI",
            art_pts,
            5,
            format!(
                "{} 个产物{}",
                pv.delivery.artifacts.len(),
                if pv.project.companion_cli.is_some() {
                    " · 已绑 CLI"
                } else {
                    ""
                }
            ),
            if art_pts > 0 { "positive" } else { "neutral" },
        ));

        let rev_pts = if pv.project.skip_review_check {
            10
        } else {
            let mut r = 0;
            if !pv.delivery.needs_review {
                r += 7;
            }
            if pv.delivery.merged_branches.is_empty() {
                r += 3;
            }
            r
        };
        pts += rev_pts;
        factors.push(factor(
            "review",
            "Review 与分支收尾",
            rev_pts,
            10,
            if pv.project.skip_review_check {
                "已豁免审查检查".to_string()
            } else {
                format!(
                    "{} · {} 个待清合并分支",
                    if pv.delivery.needs_review {
                        "待 Code Review"
                    } else {
                        "Review 清零"
                    },
                    pv.delivery.merged_branches.len()
                )
            },
            if rev_pts >= 8 { "positive" } else { "warning" },
        ));
    }

    let score = clamp_u8(pts as f64);
    let verdict = match score {
        90..=100 => "标杆工程",
        75..=89 => "规范扎实",
        60..=74 => "基本达标",
        40..=59 => "基建欠账",
        _ => "裸奔状态",
    };
    LensScore {
        score,
        grade: grade_from_score(score).to_string(),
        verdict: verdict.to_string(),
        factors,
    }
}

#[allow(clippy::too_many_arguments)]
fn score_project_value(
    pv: &ProjectView,
    kind: ProjectKind,
    lifetime_done: u32,
    lifetime_progress: u32,
    total_sessions_all: u32,
) -> LensScore {
    let mut factors = Vec::new();
    let mut obj_pts: i32 = 0;

    // 1. Real Delivery / Usability (30)
    let deliv_pts = if kind == ProjectKind::General {
        let mut p = 0;
        if !pv.health.planning_artifacts.is_empty() || pv.claude_activity.memory_count > 0 {
            p += 15;
        }
        if matches!(
            pv.project.stage,
            LifecycleStage::Active | LifecycleStage::Standby | LifecycleStage::Archived
        ) && (lifetime_done > 0 || lifetime_progress >= 2 || total_sessions_all >= 5)
        {
            p += 15;
        } else if lifetime_progress > 0 || total_sessions_all > 0 {
            p += 8;
        }
        p
    } else {
        let mut p = 0;
        if !pv.delivery.artifacts.is_empty() {
            p += 14;
        } else if pv.delivery.total_commits >= 20 {
            p += 6; // continuous source-delivered tool
        }
        if pv.delivery.latest_tag.is_some() || pv.delivery.declared_version.is_some() {
            p += 8;
        }
        if pv.project.companion_cli.is_some() {
            p += 10;
        }
        p.min(30)
    };
    obj_pts += deliv_pts;
    factors.push(factor(
        "usability",
        "真实交付与可用性",
        deliv_pts,
        30,
        if kind == ProjectKind::General {
            format!(
                "通用口径：{} 份规划 · {} 条沉淀",
                pv.health.planning_artifacts.len(),
                lifetime_progress
            )
        } else {
            format!(
                "{} 个产物 · 版本 {} · {}",
                pv.delivery.artifacts.len(),
                pv.delivery
                    .latest_tag
                    .as_deref()
                    .or(pv.delivery.declared_version.as_deref())
                    .unwrap_or("无"),
                if pv.project.companion_cli.is_some() {
                    "有伴生 CLI"
                } else {
                    "无伴生 CLI"
                }
            )
        },
        if deliv_pts >= 20 { "positive" } else { "neutral" },
    ));

    // 2. Sustained Compound Evolution (25) — Mature standby tools keep full stage score via objective delivery signals
    let standby_mature = if kind == ProjectKind::General {
        !pv.health.planning_artifacts.is_empty()
            || lifetime_done > 0
            || lifetime_progress >= 2
            || total_sessions_all >= 5
    } else {
        !pv.delivery.artifacts.is_empty()
            || pv.delivery.latest_tag.is_some()
            || pv.delivery.declared_version.is_some()
            || pv.project.companion_cli.is_some()
            || pv.delivery.total_commits >= 20
    };
    let stage_pts = match pv.project.stage {
        LifecycleStage::Active => 10,
        LifecycleStage::Standby if standby_mature => 10,
        LifecycleStage::Archived if lifetime_done >= 3 || !pv.delivery.artifacts.is_empty() => 9,
        LifecycleStage::Standby => 5,
        _ => 2,
    };
    let depth_signal = pv.delivery.total_commits + lifetime_progress * 2 + total_sessions_all;
    let depth_pts = if depth_signal == 0 {
        0
    } else {
        let ratio = ((1.0 + depth_signal as f64).ln() / (1.0 + 35.0_f64).ln()).min(1.0);
        (ratio * 15.0).round() as i32
    };
    obj_pts += stage_pts + depth_pts;
    factors.push(factor(
        "compound",
        "持久演进与复利",
        stage_pts + depth_pts,
        25,
        format!(
            "阶段 {} · 累计 {} 提交 · {} 次会话",
            pv.project.stage.as_str(),
            pv.delivery.total_commits,
            total_sessions_all
        ),
        if stage_pts + depth_pts >= 18 {
            "positive"
        } else {
            "neutral"
        },
    ));

    // 3. Delivered Demand Closure (25, log-smoothed)
    let done_pts = if lifetime_done == 0 {
        0
    } else {
        let ratio = ((1.0 + lifetime_done as f64).ln() / (1.0 + 10.0_f64).ln()).min(1.0);
        (ratio * 15.0).round() as i32
    };
    let prog_pts = if lifetime_progress == 0 {
        0
    } else {
        let ratio = ((1.0 + lifetime_progress as f64).ln() / (1.0 + 6.0_f64).ln()).min(1.0);
        (ratio * 10.0).round() as i32
    };
    obj_pts += done_pts + prog_pts;
    factors.push(factor(
        "closure",
        "需求兑现与进度沉淀",
        done_pts + prog_pts,
        25,
        format!("累计完成 {} 项待改 · {} 条进度日志", lifetime_done, lifetime_progress),
        if done_pts + prog_pts >= 16 {
            "positive"
        } else {
            "neutral"
        },
    ));

    // 4. AI Asset & Attention Signals (20)
    let mut asset_pts = 0;
    if pv.health.ai_init.initialized {
        asset_pts += 6;
    }
    if pv.claude_activity.memory_count > 0 || !pv.health.planning_artifacts.is_empty() {
        asset_pts += 4;
    }
    if pv.project.is_pinned {
        asset_pts += 5;
    }
    asset_pts += match pv.project.priority {
        Priority::High => 5,
        Priority::Medium => 2,
        Priority::Low => 0,
    };
    obj_pts += asset_pts;
    factors.push(factor(
        "signals",
        "AI 资产与置顶/高优信号",
        asset_pts,
        20,
        format!(
            "{} · {} · 优先级 {}",
            if pv.health.ai_init.initialized {
                "有 AI 上下文"
            } else {
                "无 AI 上下文"
            },
            if pv.project.is_pinned { "已置顶" } else { "未置顶" },
            pv.project.priority.as_str()
        ),
        if asset_pts >= 14 { "positive" } else { "neutral" },
    ));

    // Optional Subjective Value Tier Calibration
    let final_score = match pv.project.value_tier.as_deref() {
        Some("core") => {
            let calibrated = clamp_u8(obj_pts as f64 * 0.42 + 60.0);
            let delta = calibrated as i32 - obj_pts;
            factors.push(factor(
                "value_tier",
                "主观校准 · 核心高频",
                delta,
                60,
                "已标为「核心高频」，防止小而美日用工具被代码量口径错杀",
                "positive",
            ));
            calibrated
        }
        Some("utility") => {
            let calibrated = clamp_u8(obj_pts as f64 * 0.65 + 30.0);
            let delta = calibrated as i32 - obj_pts;
            factors.push(factor(
                "value_tier",
                "主观校准 · 实用工具",
                delta,
                30,
                "已标为「实用工具」，给予日常实用加权",
                "positive",
            ));
            calibrated
        }
        Some("milestone") => {
            let calibrated = clamp_u8(obj_pts as f64 * 0.85 + 12.0);
            let delta = calibrated as i32 - obj_pts;
            factors.push(factor(
                "value_tier",
                "主观校准 · 阶段产出",
                delta,
                12,
                "已标为「阶段产出」",
                "neutral",
            ));
            calibrated
        }
        Some("experimental") => {
            let calibrated = clamp_u8(obj_pts as f64 * 0.65).min(65);
            let delta = calibrated as i32 - obj_pts;
            factors.push(factor(
                "value_tier",
                "主观校准 · 实验探索",
                delta,
                0,
                "已标为「实验探索」，避免练手仓库挤占核心资产榜首",
                "warning",
            ));
            calibrated
        }
        _ => clamp_u8(obj_pts as f64),
    };

    let verdict = match final_score {
        85..=100 => "核心资产",
        70..=84 => "高价值主力",
        50..=69 => "实用工具",
        30..=49 => "成长积累",
        _ => "边缘/早期",
    };

    LensScore {
        score: final_score,
        grade: grade_from_score(final_score).to_string(),
        verdict: verdict.to_string(),
        factors,
    }
}

#[allow(clippy::too_many_arguments)]
fn score_project_potential(
    pv: &ProjectView,
    period_tokens: u64,
    lifetime_done: u32,
    lifetime_open: u32,
    high_open: u32,
    lifetime_progress: u32,
    total_sessions_all: u32,
    idle_days: Option<i64>,
) -> (LensScore, bool, u8) {
    let mut signals: u8 = 0;
    if !pv.project.current_focus.trim().is_empty() {
        signals += 1;
    }
    if !pv.health.planning_artifacts.is_empty() || pv.health.ai_init.initialized {
        signals += 1;
    }
    if lifetime_open > 0 {
        signals += 1;
    }
    if pv.delivery.total_commits > 0 || lifetime_progress > 0 || lifetime_done > 0 {
        signals += 1;
    }
    if total_sessions_all > 0 {
        signals += 1;
    }

    let stage_ok = matches!(
        pv.project.stage,
        LifecycleStage::Inbox | LifecycleStage::Standby | LifecycleStage::Active
    );
    let already_mature = (pv.project.stage == LifecycleStage::Active
        && lifetime_done >= 12
        && !pv.delivery.artifacts.is_empty())
        || (pv.project.stage == LifecycleStage::Standby
            && (!pv.delivery.artifacts.is_empty()
                || pv.delivery.latest_tag.is_some()
                || pv.project.companion_cli.is_some()));
    let eligible = !pv.project.is_missing && stage_ok && !already_mature && signals >= 2;

    if !eligible {
        let reason = if pv.project.is_missing {
            "目录已离线"
        } else if pv.project.stage == LifecycleStage::Archived {
            "已归档项目不入潜力池"
        } else if already_mature {
            "已是成熟交付/成品项目"
        } else {
            "启动信号不足 2 项（防空壳目录混入）"
        };
        return (
            LensScore {
                score: 0,
                grade: "—".to_string(),
                verdict: reason.to_string(),
                factors: vec![factor("gate", "准入校验", 0, 100, reason, "neutral")],
            },
            false,
            signals,
        );
    }

    let mut factors = Vec::new();
    let mut pts: i32 = 0;

    // 1. Low-burn early traction (30)
    let early_output = pv.delivery.total_commits + lifetime_done * 2 + lifetime_progress;
    let traction_pts = if early_output >= 3 && period_tokens <= 15_000_000 {
        30
    } else if early_output >= 1 && period_tokens <= 15_000_000 {
        20
    } else if early_output >= 3 {
        16
    } else {
        6
    };
    pts += traction_pts;
    factors.push(factor(
        "traction",
        "低投高萌芽",
        traction_pts,
        30,
        format!(
            "早期产出 {}（{} 提交 / {} 完成）· 窗口耗 {}",
            early_output,
            pv.delivery.total_commits,
            lifetime_done,
            format_compact(period_tokens)
        ),
        if traction_pts >= 20 { "positive" } else { "neutral" },
    ));

    // 2. Blueprint clarity (25)
    let mut bp_pts = 0;
    if !pv.project.current_focus.trim().is_empty() {
        bp_pts += 10;
    }
    if !pv.health.planning_artifacts.is_empty() {
        bp_pts += 8;
    }
    if pv.health.ai_init.initialized {
        bp_pts += 7;
    }
    pts += bp_pts;
    factors.push(factor(
        "blueprint",
        "蓝图清晰度",
        bp_pts,
        25,
        format!(
            "{} · {} 份规划 · {}",
            if !pv.project.current_focus.trim().is_empty() {
                "有焦点"
            } else {
                "无焦点"
            },
            pv.health.planning_artifacts.len(),
            if pv.health.ai_init.initialized {
                "有 AI 文档"
            } else {
                "无 AI 文档"
            }
        ),
        if bp_pts >= 17 { "positive" } else { "neutral" },
    ));

    // 3. Demand pull (25)
    let demand_pts = (if high_open >= 2 {
        15
    } else if high_open == 1 {
        10
    } else {
        0
    }) + (if lifetime_open >= 3 {
        10
    } else if lifetime_open >= 1 {
        6
    } else {
        0
    });
    pts += demand_pts;
    factors.push(factor(
        "demand",
        "真实需求牵引",
        demand_pts,
        25,
        format!("{} 项高优待改 · 共 {} 项未完待改", high_open, lifetime_open),
        if demand_pts >= 15 { "positive" } else { "neutral" },
    ));

    // 4. Sleeping gem bonus (20)
    let mut gem_pts = 0;
    if pv.project.stage == LifecycleStage::Standby {
        gem_pts += 12;
    } else if pv.project.stage == LifecycleStage::Inbox {
        gem_pts += 8;
    }
    if idle_days.unwrap_or(0) >= 14 && (early_output > 0 || bp_pts >= 15) {
        gem_pts += 8;
    }
    gem_pts = gem_pts.min(20);
    pts += gem_pts;
    factors.push(factor(
        "sleeper",
        "沉睡遗珠加权",
        gem_pts,
        20,
        format!(
            "阶段 {} · 距上次活跃 {}",
            pv.project.stage.as_str(),
            idle_days
                .map(|d| format!("{d} 天"))
                .unwrap_or_else(|| "未知".to_string())
        ),
        if gem_pts >= 12 { "positive" } else { "neutral" },
    ));

    let score = clamp_u8(pts as f64);
    let verdict = match score {
        80..=100 => "强烈建议捞起",
        65..=79 => "高潜遗珠",
        45..=64 => "值得孵化",
        _ => "持续观察",
    };

    (
        LensScore {
            score,
            grade: grade_from_score(score).to_string(),
            verdict: verdict.to_string(),
            factors,
        },
        true,
        signals,
    )
}

#[allow(clippy::too_many_arguments)]
fn score_project_archived_retro(
    pv: &ProjectView,
    kind: ProjectKind,
    period_tokens: u64,
    lifetime_done: u32,
    lifetime_open: u32,
    lifetime_dropped: u32,
    lifetime_progress: u32,
) -> LensScore {
    let mut factors = Vec::new();
    let mut pts: i32 = 0;

    // 1. Change item closure rate (35)
    let denom = lifetime_done + lifetime_open;
    let close_pts = if denom > 0 {
        let rate = lifetime_done as f64 / denom as f64;
        (rate * 35.0).round() as i32
    } else if pv.delivery.total_commits > 0 || lifetime_progress > 0 {
        22
    } else {
        8
    };
    pts += close_pts;
    factors.push(factor(
        "closure_rate",
        "待改闭环率",
        close_pts,
        35,
        if denom > 0 {
            format!(
                "完成 {}/{} ({:.0}%) · 放弃 {} 项",
                lifetime_done,
                denom,
                lifetime_done as f64 * 100.0 / denom as f64,
                lifetime_dropped
            )
        } else {
            format!("无待改记录（放弃 {} 项）", lifetime_dropped)
        },
        if close_pts >= 25 {
            "positive"
        } else if close_pts >= 15 {
            "neutral"
        } else {
            "warning"
        },
    ));

    // 2. Clean wrap-up (20) — offline dirs exempted rather than penalized
    let clean_pts = if pv.project.is_missing {
        20
    } else if kind == ProjectKind::General {
        if lifetime_progress > 0 || !pv.project.current_focus.trim().is_empty() {
            18
        } else {
            12
        }
    } else {
        let mut c = 0;
        if !pv.health.git.initialized || pv.health.git.state == GitState::Clean {
            c += 12;
        }
        if pv.delivery.ahead_count == 0 {
            c += 8;
        }
        c
    };
    pts += clean_pts;
    factors.push(factor(
        "wrapup",
        "收尾洁净度",
        clean_pts,
        20,
        if pv.project.is_missing {
            "目录已离线（豁免不扣分）".to_string()
        } else if kind == ProjectKind::General {
            "通用项目收尾".to_string()
        } else {
            format!(
                "{} · 未推提交 {}",
                if pv.health.git.state == GitState::Dirty {
                    "有未提交改动"
                } else {
                    "工作区干净"
                },
                pv.delivery.ahead_count
            )
        },
        if clean_pts >= 16 { "positive" } else { "warning" },
    ));

    // 3. Outcome artifacts & docs (25)
    let mut out_pts = 0;
    if kind == ProjectKind::General {
        if !pv.health.planning_artifacts.is_empty() || pv.claude_activity.memory_count > 0 {
            out_pts += 15;
        }
    } else if !pv.delivery.artifacts.is_empty()
        || pv.delivery.latest_tag.is_some()
        || pv.project.companion_cli.is_some()
    {
        out_pts += 15;
    } else if pv.delivery.total_commits >= 5 {
        out_pts += 8;
    }
    if lifetime_progress >= 2 {
        out_pts += 10;
    } else if lifetime_progress == 1 {
        out_pts += 6;
    }
    pts += out_pts;
    factors.push(factor(
        "outcome",
        "成果与复盘沉淀",
        out_pts,
        25,
        format!(
            "{} 产物 / Tag {} · {} 条进度日志",
            pv.delivery.artifacts.len(),
            pv.delivery.latest_tag.as_deref().unwrap_or("无"),
            lifetime_progress
        ),
        if out_pts >= 18 { "positive" } else { "neutral" },
    ));

    // 4. Burn convergence (20)
    let total_output = lifetime_done + pv.delivery.total_commits + lifetime_progress;
    let conv_pts = if period_tokens >= 2_000_000 && total_output == 0 {
        4
    } else if total_output >= 3 {
        20
    } else if total_output > 0 {
        14
    } else {
        8
    };
    pts += conv_pts;
    factors.push(factor(
        "convergence",
        "投入收敛度",
        conv_pts,
        20,
        format!(
            "累计产出信号 {} · 区间耗 {}",
            total_output,
            format_compact(period_tokens)
        ),
        if conv_pts >= 16 {
            "positive"
        } else if conv_pts <= 6 {
            "negative"
        } else {
            "neutral"
        },
    ));

    let score = clamp_u8(pts as f64);
    let verdict = match score {
        75..=100 => "功成身退",
        55..=74 => "平稳封存",
        35..=54 => "阶段折返",
        _ => "烂尾封存",
    };

    LensScore {
        score,
        grade: grade_from_score(score).to_string(),
        verdict: verdict.to_string(),
        factors,
    }
}

#[allow(clippy::too_many_arguments)]
fn score_project_roi(
    period_tokens: u64,
    period_done: u32,
    period_commits: u32,
    period_progress: u32,
    avg_cache_hit_rate: Option<f64>,
    token_coverage_incomplete: bool,
) -> (LensScore, u32, Option<u64>) {
    let output_score = period_done * 2 + period_commits + period_progress;
    let tokens_per_output = if output_score > 0 && period_tokens > 0 {
        Some(period_tokens / output_score as u64)
    } else {
        None
    };

    let mut factors = Vec::new();

    // 1. Output closure score (50, log-smoothed to avoid mega-repo domination)
    let out_pts = if output_score == 0 {
        0
    } else {
        let ratio = ((1.0 + output_score as f64).ln() / (1.0 + 30.0_f64).ln()).min(1.0);
        (ratio * 50.0).round() as i32
    };
    factors.push(factor(
        "output",
        "区间产出闭环",
        out_pts,
        50,
        format!(
            "{} 待改完成 · {} 提交 · {} 进度（产出分 {}）",
            period_done, period_commits, period_progress, output_score
        ),
        if out_pts >= 30 {
            "positive"
        } else if out_pts > 0 {
            "neutral"
        } else {
            "warning"
        },
    ));

    // 2. Unit token efficiency (30)
    let eff_pts = match tokens_per_output {
        Some(tpo) if tpo <= 500_000 => 30,
        Some(tpo) if tpo <= 1_500_000 => 24,
        Some(tpo) if tpo <= 4_000_000 => 16,
        Some(tpo) if tpo <= 10_000_000 => 8,
        Some(_) => 2,
        None if output_score > 0 => 20, // output without tracked token cost
        None => 0,
    };
    factors.push(factor(
        "unit_cost",
        "单位产出 Token 成本",
        eff_pts,
        30,
        match tokens_per_output {
            Some(tpo) => format!("{} / 产出单位", format_compact(tpo)),
            None if token_coverage_incomplete => "部分引擎无 Token · 仅供参考".to_string(),
            None if output_score > 0 => "无本地 Token 消耗记录".to_string(),
            None => "无有效产出".to_string(),
        },
        if eff_pts >= 22 {
            "positive"
        } else if eff_pts >= 10 {
            "neutral"
        } else {
            "warning"
        },
    ));

    // 3. Cache discipline (20)
    let cache_pts = match avg_cache_hit_rate {
        Some(r) if r >= 0.85 => 20,
        Some(r) if r >= 0.70 => 15,
        Some(r) if r >= 0.50 => 10,
        Some(_) => 4,
        None => 12,
    };
    factors.push(factor(
        "cache",
        "缓存复用纪律",
        cache_pts,
        20,
        match avg_cache_hit_rate {
            Some(r) => format!("Claude 平均缓存命中 {:.1}%", r * 100.0),
            None => "无 Claude 缓存明细（中性基准分）".to_string(),
        },
        if cache_pts >= 15 { "positive" } else { "neutral" },
    ));

    let mut raw_score = clamp_u8((out_pts + eff_pts + cache_pts) as f64);
    let high_burn_zero = period_tokens >= 2_000_000 && period_done == 0 && period_commits == 0;
    if high_burn_zero {
        raw_score = raw_score.min(32);
        factors.push(factor(
            "high_burn_cap",
            "高烧零收敛压制",
            -20,
            0,
            format!(
                "已消耗 {} 但无提交与待改完成",
                format_compact(period_tokens)
            ),
            "negative",
        ));
    } else if output_score == 0 && period_tokens == 0 {
        raw_score = 0;
    }

    if token_coverage_incomplete {
        factors.push(factor(
            "coverage_note",
            "跨引擎口径说明",
            0,
            0,
            "AGY / T3 会话占比较高且无历史累计 Token，ROI 仅供参考",
            "neutral",
        ));
    }

    let verdict = if high_burn_zero {
        "高烧低收敛"
    } else if output_score == 0 && period_tokens == 0 {
        "区间无活动"
    } else if output_score == 0 {
        "探索/待沉淀"
    } else if token_coverage_incomplete {
        "部分口径·参考"
    } else if raw_score >= 75 {
        "高产高效"
    } else if raw_score >= 55 {
        "正常推进"
    } else {
        "效率偏低"
    };

    (
        LensScore {
            score: raw_score,
            grade: if output_score == 0 && period_tokens == 0 {
                "—".to_string()
            } else {
                grade_from_score(raw_score).to_string()
            },
            verdict: verdict.to_string(),
            factors,
        },
        output_score,
        tokens_per_output,
    )
}

#[allow(clippy::too_many_arguments)]
fn score_project_risk(
    pv: &ProjectView,
    kind: ProjectKind,
    period_tokens: u64,
    period_done: u32,
    period_commits: u32,
    high_open: u32,
) -> LensScore {
    let mut factors = Vec::new();
    let mut pts: i32 = 0;
    let is_archived = pv.project.stage == LifecycleStage::Archived;

    if period_tokens >= 2_000_000 && period_done == 0 && period_commits == 0 {
        pts += 30;
        factors.push(factor(
            "high_burn",
            "高烧低收敛",
            30,
            30,
            format!(
                "区间消耗 {} 但 0 提交且 0 待改完成",
                format_compact(period_tokens)
            ),
            "negative",
        ));
    }

    if !is_archived {
        if high_open >= 3 {
            pts += 20;
            factors.push(factor(
                "high_todo",
                "高优待改积压",
                20,
                20,
                format!("{} 项高优待改尚未关闭", high_open),
                "negative",
            ));
        } else if high_open >= 1 {
            pts += 10;
            factors.push(factor(
                "high_todo",
                "存在高优待改",
                10,
                20,
                format!("{} 项高优待改", high_open),
                "warning",
            ));
        }
    }

    if !pv.project.is_missing && !is_archived {
        if !pv.health.ai_init.initialized {
            pts += 15;
            factors.push(factor(
                "ai_init_missing",
                "缺少 AI 上下文",
                15,
                15,
                "无 AGENTS.md / CLAUDE.md，AI 协作易反复踩坑",
                "warning",
            ));
        } else if pv.health.ai_init.stale {
            pts += 10;
            factors.push(factor(
                "ai_init_stale",
                "AI 文档已滞后",
                10,
                15,
                pv.health
                    .ai_init
                    .stale_reason
                    .clone()
                    .unwrap_or_else(|| "代码演进后未更新 AI 文档".to_string()),
                "warning",
            ));
        }

        if kind == ProjectKind::Dev {
            if pv.delivery.needs_review && !pv.project.skip_review_check {
                pts += 15;
                factors.push(factor(
                    "needs_review",
                    "积压 Code Review",
                    15,
                    15,
                    pv.delivery
                        .review_reason
                        .clone()
                        .unwrap_or_else(|| "自上次审查以来累积了较多提交".to_string()),
                    "warning",
                ));
            }
            match pv.health.codegraph.state {
                CodeGraphState::Missing => {
                    pts += 10;
                    factors.push(factor(
                        "cg_missing",
                        "未建 CodeGraph 索引",
                        10,
                        10,
                        "缺少代码图索引",
                        "neutral",
                    ));
                }
                CodeGraphState::Stale => {
                    pts += 6;
                    factors.push(factor(
                        "cg_stale",
                        "CodeGraph 索引滞后",
                        6,
                        10,
                        "索引落后于近期提交",
                        "neutral",
                    ));
                }
                _ => {}
            }
        }
    }

    if !pv.project.is_missing && kind == ProjectKind::Dev && pv.health.git.state == GitState::Dirty {
        let dirty_pts = if pv.health.git.dirty_count >= 10 {
            10
        } else {
            5
        };
        pts += dirty_pts;
        factors.push(factor(
            "dirty_git",
            "工作区未提交改动",
            dirty_pts,
            10,
            format!("{} 处未提交改动", pv.health.git.dirty_count),
            "warning",
        ));
    }

    let score = clamp_u8(pts as f64);
    let verdict = match score {
        70..=100 => "高危需介入",
        40..=69 => "中度预警",
        15..=39 => "轻度关注",
        _ => "无显著风险",
    };
    LensScore {
        score,
        grade: risk_grade_from_score(score).to_string(),
        verdict: verdict.to_string(),
        factors,
    }
}

fn assemble_rankings_snapshot(input: AssemblyInput<'_>) -> RankingsSnapshot {
    let mut by_id: HashMap<String, &ProjectView> = HashMap::with_capacity(input.views.len());
    let mut by_key: HashMap<String, &ProjectView> = HashMap::with_capacity(input.views.len());
    let mut keys_desc: Vec<(String, String)> = Vec::with_capacity(input.views.len());

    for pv in input.views {
        by_id.insert(pv.project.id.clone(), pv);
        let pk = path_key(&pv.project.path);
        by_key.insert(pk.clone(), pv);
        keys_desc.push((pk, pv.project.id.clone()));
    }
    keys_desc.sort_by_key(|a| std::cmp::Reverse(a.0.len()));

    let mut proj_agg: HashMap<String, ProjectSessionAgg> = HashMap::new();
    let mut prev_codex_by_project: HashMap<String, u64> = HashMap::new();
    #[allow(clippy::type_complexity)]
    let mut unassigned_map: HashMap<String, (Option<String>, String, u64, u32, Vec<String>)> = HashMap::new();
    let mut unassigned_claude_tokens: u64 = 0;
    let mut unassigned_codex_tokens: u64 = 0;
    let mut unassigned_agy_tokens: u64 = 0;
    let mut raw_sessions: Vec<SessionRankRecord> = Vec::new();
    let default_t3_thresh = resolve_t3_thresholds(None, input.settings);

    // Aggregate exact T3 Antigravity per-turn tokens by thread_id AND by project!
    // (total, billed, cache_read, cache_denom, turns)
    let mut agy_by_thread: HashMap<String, (u64, u64, u64, u64, u64)> = HashMap::new();
    for t in input.t3_agy_turns {
        let tot = t.total_tokens();
        if tot == 0 {
            continue;
        }
        let billed = t.billed_tokens();
        let cache_denom = t
            .input_tokens
            .saturating_add(t.cache_creation_tokens)
            .saturating_add(t.cache_read_tokens);
        let te = agy_by_thread.entry(t.thread_id.clone()).or_insert((0, 0, 0, 0, 0));
        te.0 = te.0.saturating_add(tot);
        te.1 = te.1.saturating_add(billed);
        te.2 = te.2.saturating_add(t.cache_read_tokens);
        te.3 = te.3.saturating_add(cache_denom);
        te.4 = te.4.saturating_add(1);
    }

    let mut record_unassigned = |cwd: Option<&str>, fallback_name: &str, tokens: u64, engine: &str| {
        if tokens == 0 {
            return;
        }
        let cleaned_cwd = cwd.map(str::trim).filter(|s| !s.is_empty());
        let key = cleaned_cwd
            .map(path_key)
            .unwrap_or_else(|| format!("__unknown__:{fallback_name}"));
        let folder = cleaned_cwd
            .and_then(|p| std::path::Path::new(p).file_name().and_then(|s| s.to_str()))
            .filter(|s| !s.is_empty())
            .unwrap_or(if !fallback_name.trim().is_empty() && fallback_name != "未归属" {
                fallback_name
            } else {
                "未归属目录"
            })
            .to_string();
        let entry = unassigned_map.entry(key).or_insert_with(|| {
            (cleaned_cwd.map(|s| s.to_string()), folder, 0, 0, Vec::new())
        });
        entry.2 = entry.2.saturating_add(tokens);
        entry.3 = entry.3.saturating_add(1);
        if !entry.4.iter().any(|e| e == engine) {
            entry.4.push(engine.to_string());
        }
    };

    // 1. Claude sessions (already range-filtered by token_usage_range)
    for c in input.claude_sessions {
        let matched = c
            .project_id
            .as_deref()
            .and_then(|id| by_id.get(id).copied())
            .or_else(|| match_project_by_cwd(c.project_path.as_deref(), &by_key, &keys_desc));
        let pid = matched.map(|p| p.project.id.clone()).or_else(|| c.project_id.clone());
        let pname = matched
            .map(project_display_name)
            .unwrap_or_else(|| {
                if c.project_name.trim().is_empty() {
                    "未归属".to_string()
                } else {
                    c.project_name.clone()
                }
            });
        let ppath = matched
            .map(|p| p.project.path.clone())
            .or_else(|| c.project_path.clone());

        let (discipline, bloat, is_gem) = score_session_discipline_and_bloat(
            "claude",
            c.total_tokens,
            c.messages,
            c.messages,
            Some(c.cache_hit_rate),
            false,
            false,
            false,
            false,
            None,
            0,
            default_t3_thresh,
        );

        let rec = SessionRankRecord {
            id: format!("claude:{}", c.session_id),
            engine: "claude".to_string(),
            title: c.title.clone(),
            project_id: pid.clone(),
            project_name: pname,
            project_path: ppath.clone(),
            is_unassigned: pid.is_none(),
            metric_tokens: c.total_tokens,
            is_context_window_only: false,
            billed_tokens: Some(c.billed_tokens),
            cache_hit_rate: Some(c.cache_hit_rate),
            messages: c.messages,
            activity_units: c.messages,
            activity_unit_label: format!("{} 轮", c.messages),
            last_active_ts: c.last_active_ts,
            is_archived: false,
            is_settled: false,
            is_pinned: false,
            has_note: false,
            note_preview: None,
            is_gem,
            context_status: None,
            provider: Some("claude".to_string()),
            model: None,
            session_id: Some(c.session_id.clone()),
            t3_thread_id: None,
            burn_share_pct: 0.0,
            discipline,
            bloat,
        };

        if let Some(ref project_id) = pid {
            let agg = proj_agg.entry(project_id.clone()).or_default();
            agg.claude_tokens = agg.claude_tokens.saturating_add(c.total_tokens);
            agg.claude_billed = agg.claude_billed.saturating_add(c.billed_tokens);
            agg.claude_messages = agg.claude_messages.saturating_add(c.messages);
            agg.claude_cache_read = agg.claude_cache_read.saturating_add(c.cache_read_tokens);
            agg.claude_cache_denom = agg
                .claude_cache_denom
                .saturating_add(c.input_tokens)
                .saturating_add(c.cache_creation_tokens)
                .saturating_add(c.cache_read_tokens);
            agg.claude_sessions += 1;
            agg.total_messages = agg.total_messages.saturating_add(c.messages);
            agg.last_active_ts = agg.last_active_ts.max(c.last_active_ts);
            agg.drilldown.push(to_drilldown(&rec));
        } else {
            unassigned_claude_tokens = unassigned_claude_tokens.saturating_add(c.total_tokens);
            record_unassigned(ppath.as_deref(), &rec.project_name, c.total_tokens, "claude");
        }

        raw_sessions.push(rec);
    }

    // 2. Codex sessions (INCLUDES archived!)
    for cx in input.codex_sessions {
        let ts = cx.updated_ts.unwrap_or(0);
        let matched = match_project_by_cwd(cx.cwd.as_deref(), &by_key, &keys_desc);
        // Capture previous period Codex tokens for MoM/WoW delta before filtering current window
        if !input.is_all_time && ts >= input.prev_min_sec && ts <= input.prev_max_sec && cx.tokens_used > 0 {
            if let Some(mp) = matched {
                let e = prev_codex_by_project.entry(mp.project.id.clone()).or_insert(0);
                *e = e.saturating_add(cx.tokens_used);
            }
        }
        if !input.is_all_time && (ts == 0 || ts < input.min_sec || ts > input.max_sec) {
            continue;
        }
        if cx.tokens_used == 0 && ts == 0 {
            continue;
        }
        let pid = matched.map(|p| p.project.id.clone());
        let pname = matched
            .map(project_display_name)
            .unwrap_or_else(|| "未归属".to_string());
        let ppath = matched
            .map(|p| p.project.path.clone())
            .or_else(|| cx.cwd.clone());
        let est_turns = if cx.tokens_used > 0 {
            (cx.tokens_used / 50_000).max(1)
        } else {
            1
        };

        let (discipline, bloat, is_gem) = score_session_discipline_and_bloat(
            "codex",
            cx.tokens_used,
            0,
            est_turns,
            None,
            cx.archived,
            cx.archived,
            cx.is_pinned,
            false,
            None,
            0,
            default_t3_thresh,
        );

        let title = if !cx.name.trim().is_empty() {
            cx.name.clone()
        } else if !cx.preview.trim().is_empty() {
            cx.preview.chars().take(64).collect()
        } else {
            format!("Codex {}", &cx.id[..cx.id.len().min(8)])
        };

        let rec = SessionRankRecord {
            id: format!("codex:{}", cx.id),
            engine: "codex".to_string(),
            title,
            project_id: pid.clone(),
            project_name: pname,
            project_path: ppath,
            is_unassigned: pid.is_none(),
            metric_tokens: cx.tokens_used,
            is_context_window_only: false,
            billed_tokens: Some(cx.tokens_used),
            cache_hit_rate: None,
            messages: 0,
            activity_units: est_turns,
            activity_unit_label: format!("~{} 轮(估)", est_turns),
            last_active_ts: ts,
            is_archived: cx.archived,
            is_settled: cx.archived,
            is_pinned: cx.is_pinned,
            has_note: false,
            note_preview: None,
            is_gem,
            context_status: None,
            provider: Some("codex".to_string()),
            model: cx.model.clone(),
            session_id: Some(cx.id.clone()),
            t3_thread_id: None,
            burn_share_pct: 0.0,
            discipline,
            bloat,
        };

        if let Some(ref project_id) = pid {
            let agg = proj_agg.entry(project_id.clone()).or_default();
            agg.codex_tokens = agg.codex_tokens.saturating_add(cx.tokens_used);
            agg.codex_sessions += 1;
            agg.total_messages = agg.total_messages.saturating_add(est_turns);
            agg.last_active_ts = agg.last_active_ts.max(ts);
            agg.drilldown.push(to_drilldown(&rec));
        } else {
            unassigned_codex_tokens = unassigned_codex_tokens.saturating_add(cx.tokens_used);
            record_unassigned(cx.cwd.as_deref(), &rec.project_name, cx.tokens_used, "codex");
        }

        raw_sessions.push(rec);
    }

    // Accumulate exact T3 Antigravity turn tokens into projects & unassigned burn attribution
    for t in input.t3_agy_turns {
        let tot = t.total_tokens();
        if tot == 0 {
            continue;
        }
        let billed = t.billed_tokens();
        let cache_denom = t
            .input_tokens
            .saturating_add(t.cache_creation_tokens)
            .saturating_add(t.cache_read_tokens);
        let ws_opt = if t.workspace_root.trim().is_empty() {
            None
        } else {
            Some(t.workspace_root.as_str())
        };
        if let Some(mp) = match_project_by_cwd(ws_opt, &by_key, &keys_desc) {
            let agg = proj_agg.entry(mp.project.id.clone()).or_default();
            agg.agy_tokens = agg.agy_tokens.saturating_add(tot);
            agg.agy_billed = agg.agy_billed.saturating_add(billed);
            agg.claude_cache_read = agg.claude_cache_read.saturating_add(t.cache_read_tokens);
            agg.claude_cache_denom = agg.claude_cache_denom.saturating_add(cache_denom);
            agg.last_active_ts = agg.last_active_ts.max(t.completed_ts);
        } else {
            unassigned_agy_tokens = unassigned_agy_tokens.saturating_add(tot);
            record_unassigned(ws_opt, "Antigravity", tot, "agy");
        }
    }

    // 3. T3 Code threads (INCLUDES archived! Excludes subagents to avoid double-counting)
    if let Some(ov) = input.t3_overview {
        for th in &ov.threads {
            if th.is_subagent {
                continue;
            }
            let ts = parse_rfc3339_ts(&th.updated_at);
            if !input.is_all_time && ts > 0 && (ts < input.min_sec || ts > input.max_sec) {
                continue;
            }
            let used = th.context_used_tokens.unwrap_or(0);
            let items = th.item_count.max(0) as u64;
            let agy_turn_stats = agy_by_thread.get(&th.thread_id).copied();
            if used == 0 && items == 0 && agy_turn_stats.is_none() {
                continue;
            }
            let matched = match_project_by_cwd(Some(&th.workspace_root), &by_key, &keys_desc);
            let pid = matched.map(|p| p.project.id.clone());
            let pname = matched
                .map(project_display_name)
                .unwrap_or_else(|| {
                    if !th.project_title.trim().is_empty() {
                        th.project_title.clone()
                    } else {
                        "未归属".to_string()
                    }
                });
            let ppath = matched
                .map(|p| p.project.path.clone())
                .or_else(|| {
                    if th.workspace_root.trim().is_empty() {
                        None
                    } else {
                        Some(th.workspace_root.clone())
                    }
                });

            let ctx_status = t3code::classify_t3_context_status(
                &th.provider,
                th.context_used_tokens,
                th.idle_days,
                th.is_archived,
                th.is_settled,
                input.settings,
            );

            let t3_thresh = resolve_t3_thresholds(Some(&th.provider), input.settings);
            let (discipline, bloat, is_gem) = score_session_discipline_and_bloat(
                "t3",
                used,
                items,
                items,
                None,
                th.is_archived,
                th.is_settled,
                th.is_pinned,
                false,
                Some(ctx_status),
                th.idle_days,
                t3_thresh,
            );

            // When exact T3 Antigravity per-turn totals exist for this thread, show true cumulative tokens
            // (and cache hit rate) instead of only the instantaneous context window!
            let (metric_tokens, is_context_window_only, billed_tokens, cache_hit_rate) =
                if let Some((tot, billed, cr, cdenom, _turns)) = agy_turn_stats {
                    let hit = if cdenom > 0 {
                        Some(cr as f64 / cdenom as f64)
                    } else {
                        None
                    };
                    (tot, false, Some(billed), hit)
                } else {
                    (used, true, None, None)
                };

            let rec = SessionRankRecord {
                id: format!("t3:{}", th.thread_id),
                engine: "t3".to_string(),
                title: if th.title.trim().is_empty() {
                    "T3 线程".to_string()
                } else {
                    th.title.clone()
                },
                project_id: pid.clone(),
                project_name: pname,
                project_path: ppath,
                is_unassigned: pid.is_none(),
                metric_tokens,
                is_context_window_only,
                billed_tokens,
                cache_hit_rate,
                messages: items,
                activity_units: items,
                activity_unit_label: format!("{} 条目", items),
                last_active_ts: ts,
                is_archived: th.is_archived,
                is_settled: th.is_settled,
                is_pinned: th.is_pinned,
                has_note: false,
                note_preview: None,
                is_gem,
                context_status: Some(ctx_status.to_string()),
                provider: Some(th.provider.clone()),
                model: th.model.clone(),
                session_id: None,
                t3_thread_id: Some(th.thread_id.clone()),
                burn_share_pct: 0.0,
                discipline,
                bloat,
            };

            if let Some(ref project_id) = pid {
                let agg = proj_agg.entry(project_id.clone()).or_default();
                agg.t3_sessions += 1;
                agg.total_messages = agg.total_messages.saturating_add(items);
                agg.last_active_ts = agg.last_active_ts.max(ts);
                agg.drilldown.push(to_drilldown(&rec));
            }

            raw_sessions.push(rec);
        }
    }

    // 4. Antigravity (AGY) sessions (stepCount-based activity + pinned/note signals)
    for agy in input.agy_sessions {
        let ts = agy.updated_ts.unwrap_or(0);
        if !input.is_all_time && (ts == 0 || ts < input.min_sec || ts > input.max_sec) {
            continue;
        }
        let mut matched = match_project_by_cwd(agy.cwd.as_deref(), &by_key, &keys_desc);
        if matched.is_none() {
            for ws in &agy.workspaces {
                if let Some(m) = match_project_by_cwd(Some(ws), &by_key, &keys_desc) {
                    matched = Some(m);
                    break;
                }
            }
        }
        let pid = matched.map(|p| p.project.id.clone());
        let pname = matched
            .map(project_display_name)
            .unwrap_or_else(|| "未归属".to_string());
        let ppath = matched
            .map(|p| p.project.path.clone())
            .or_else(|| agy.cwd.clone())
            .or_else(|| agy.workspaces.first().cloned());

        let steps = agy.step_count as u64;
        let has_note = agy
            .note
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        let (discipline, bloat, is_gem) = score_session_discipline_and_bloat(
            "agy",
            0,
            steps,
            steps,
            None,
            false,
            false,
            agy.is_pinned,
            has_note,
            None,
            0,
            default_t3_thresh,
        );

        let title = if !agy.name.trim().is_empty() {
            agy.name.clone()
        } else if !agy.preview.trim().is_empty() {
            agy.preview.chars().take(64).collect()
        } else {
            format!("AGY {}", agy.short_id)
        };

        let rec = SessionRankRecord {
            id: format!("agy:{}", agy.id),
            engine: "agy".to_string(),
            title,
            project_id: pid.clone(),
            project_name: pname,
            project_path: ppath,
            is_unassigned: pid.is_none(),
            metric_tokens: 0,
            is_context_window_only: false,
            billed_tokens: None,
            cache_hit_rate: None,
            messages: steps,
            activity_units: steps,
            activity_unit_label: format!("{} 步", steps),
            last_active_ts: ts,
            is_archived: false,
            is_settled: false,
            is_pinned: agy.is_pinned,
            has_note,
            note_preview: agy.note.clone().filter(|s| !s.trim().is_empty()),
            is_gem,
            context_status: None,
            provider: Some(format!("agy-{}", agy.source_app)),
            model: None,
            session_id: Some(agy.id.clone()),
            t3_thread_id: None,
            burn_share_pct: 0.0,
            discipline,
            bloat,
        };

        if let Some(ref project_id) = pid {
            let agg = proj_agg.entry(project_id.clone()).or_default();
            agg.agy_sessions += 1;
            agg.total_messages = agg.total_messages.saturating_add(steps);
            agg.last_active_ts = agg.last_active_ts.max(ts);
            agg.drilldown.push(to_drilldown(&rec));
        }

        raw_sessions.push(rec);
    }

    // Compute total cumulative burn across Claude + Codex sessions for share%
    let total_session_burn: u64 = raw_sessions
        .iter()
        .filter(|s| !s.is_context_window_only)
        .map(|s| s.metric_tokens)
        .sum();
    if total_session_burn > 0 {
        for s in &mut raw_sessions {
            if !s.is_context_window_only {
                s.burn_share_pct = (s.metric_tokens as f64 * 100.0 / total_session_burn as f64)
                    .clamp(0.0, 100.0);
            }
        }
    }

    let total_sessions_in_range = raw_sessions.len() as u32;
    let archived_sessions_in_range = raw_sessions.iter().filter(|s| s.is_archived).count() as u32;
    let gem_sessions_in_range = raw_sessions.iter().filter(|s| s.is_gem).count() as u32;
    let bloated_sessions_in_range = raw_sessions.iter().filter(|s| s.bloat.score >= 30).count() as u32;

    // Sort sessions so truncation keeps the most informative top items across lenses,
    // while guaranteeing per-engine representation so 0-token AGY sessions aren't evicted!
    raw_sessions.sort_by(|a, b| {
        b.metric_tokens
            .cmp(&a.metric_tokens)
            .then_with(|| b.bloat.score.cmp(&a.bloat.score))
            .then_with(|| b.activity_units.cmp(&a.activity_units))
            .then_with(|| b.last_active_ts.cmp(&a.last_active_ts))
    });
    if raw_sessions.len() > input.session_limit {
        let per_engine_quota = (input.session_limit / 6).max(20).min(input.session_limit);
        let mut engine_counts: HashMap<&'static str, usize> = HashMap::new();
        let mut selected_flags = vec![false; raw_sessions.len()];
        let mut selected_count = 0usize;

        // Pass 1: reserve top `per_engine_quota` for each engine (including AGY!)
        for (idx, s) in raw_sessions.iter().enumerate() {
            let eng: &'static str = match s.engine.as_str() {
                "claude" => "claude",
                "codex" => "codex",
                "t3" => "t3",
                "agy" => "agy",
                _ => "other",
            };
            let cnt = engine_counts.entry(eng).or_insert(0);
            if *cnt < per_engine_quota && selected_count < input.session_limit {
                *cnt += 1;
                selected_flags[idx] = true;
                selected_count += 1;
            }
        }
        // Pass 2: fill remaining slots with highest global rank
        for (idx, flag) in selected_flags.iter_mut().enumerate() {
            if selected_count >= input.session_limit {
                break;
            }
            if !*flag {
                *flag = true;
                selected_count += 1;
                let _ = idx;
            }
        }
        let mut filtered = Vec::with_capacity(selected_count);
        for (idx, s) in raw_sessions.into_iter().enumerate() {
            if selected_flags[idx] {
                filtered.push(s);
            }
        }
        raw_sessions = filtered;
    }

    // Map PeriodReport items by project_id
    let mut period_by_proj: HashMap<&str, &crate::models::PeriodReportProjectItem> = HashMap::new();
    if let Some(rep) = input.period_report {
        for item in &rep.projects {
            period_by_proj.insert(item.project_id.as_str(), item);
        }
    }

    // Build ProjectRankRecord for EVERY managed project
    let mut project_records: Vec<ProjectRankRecord> = Vec::with_capacity(input.views.len());
    let mut total_claude_tokens: u64 = unassigned_claude_tokens;
    let mut total_codex_tokens: u64 = unassigned_codex_tokens;
    let mut total_agy_tokens: u64 = unassigned_agy_tokens;
    let mut active_projects_tokens: u64 = 0;
    let mut archived_projects_tokens: u64 = 0;

    for pv in input.views {
        let pid = &pv.project.id;
        let kind = effective_project_kind(pv);
        let p_item = period_by_proj.get(pid.as_str()).copied();
        let agg = proj_agg.remove(pid).unwrap_or_default();

        let (lt_done, lt_open, lt_in_prog, lt_dropped, lt_high_open, lt_progress) = input
            .lifetime_totals
            .get(pid)
            .copied()
            .unwrap_or((0, pv.open_change_count, pv.in_progress_change_count, 0, pv.high_priority_count, pv.progress_count));

        // Period Claude tokens: prefer PeriodReport (uses exact daily range cache), fallback to session agg
        let period_claude_tokens = p_item
            .map(|x| x.token_total)
            .filter(|&v| v > 0)
            .unwrap_or(agg.claude_tokens);
        let period_claude_billed = p_item
            .map(|x| x.token_billed)
            .filter(|&v| v > 0)
            .unwrap_or(agg.claude_billed);
        let period_claude_messages = p_item
            .map(|x| x.token_messages)
            .filter(|&v| v > 0)
            .unwrap_or(agg.claude_messages);

        let period_codex_tokens = agg.codex_tokens;
        let period_agy_tokens = agg.agy_tokens;
        let period_tokens = period_claude_tokens
            .saturating_add(period_codex_tokens)
            .saturating_add(period_agy_tokens);
        let period_billed = period_claude_billed
            .saturating_add(period_codex_tokens)
            .saturating_add(agg.agy_billed);
        let period_messages = period_claude_messages.max(agg.total_messages);

        total_claude_tokens = total_claude_tokens.saturating_add(period_claude_tokens);
        total_codex_tokens = total_codex_tokens.saturating_add(period_codex_tokens);
        total_agy_tokens = total_agy_tokens.saturating_add(period_agy_tokens);
        if pv.project.stage == LifecycleStage::Archived {
            archived_projects_tokens = archived_projects_tokens.saturating_add(period_tokens);
        } else {
            active_projects_tokens = active_projects_tokens.saturating_add(period_tokens);
        }

        let (prev_period_tokens, token_delta_pct, is_new_in_period) = if input.is_all_time {
            (None, None, false)
        } else {
            let prev_c = input.prev_claude_by_project.get(pid).copied().unwrap_or(0);
            let prev_x = prev_codex_by_project.get(pid).copied().unwrap_or(0);
            let prev_a = input.prev_agy_by_project.get(pid).copied().unwrap_or(0);
            let prev = prev_c.saturating_add(prev_x).saturating_add(prev_a);
            if prev > 0 {
                let pct = ((period_tokens as f64 - prev as f64) / prev as f64 * 100.0)
                    .clamp(-100.0, 9999.0);
                (Some(prev), Some((pct * 10.0).round() / 10.0), false)
            } else if period_tokens > 0 {
                (Some(0), None, true)
            } else {
                (Some(0), None, false)
            }
        };

        let period_done = p_item.map(|x| x.completed_changes.len() as u32).unwrap_or(0);
        let period_commits = p_item.map(|x| x.commit_count).unwrap_or(0);
        let period_progress = p_item.map(|x| x.progress_entries.len() as u32).unwrap_or(0);

        let avg_cache_hit_rate = if agg.claude_cache_denom > 0 {
            Some(agg.claude_cache_read as f64 / agg.claude_cache_denom as f64)
        } else {
            None
        };

        let mut engines_with_data = Vec::new();
        if agg.claude_sessions > 0 || period_claude_tokens > 0 || pv.claude_activity.session_count > 0 {
            engines_with_data.push("claude".to_string());
        }
        if agg.codex_sessions > 0 || period_codex_tokens > 0 || pv.codex_activity.session_count > 0 {
            engines_with_data.push("codex".to_string());
        }
        if agg.t3_sessions > 0 {
            engines_with_data.push("t3".to_string());
        }
        if agg.agy_sessions > 0 || pv.agy_activity.session_count > 0 {
            engines_with_data.push("agy".to_string());
        }

        let session_count_in_range =
            agg.claude_sessions + agg.codex_sessions + agg.t3_sessions + agg.agy_sessions;
        let non_token_sessions = agg.t3_sessions + agg.agy_sessions;
        let token_coverage_incomplete = session_count_in_range > 0
            && non_token_sessions * 2 >= session_count_in_range
            && period_tokens < 200_000;

        let total_sessions_all = pv.claude_activity.session_count
            + pv.codex_activity.session_count
            + pv.agy_activity.session_count
            + agg.t3_sessions;

        let latest_ts = [
            Some(agg.last_active_ts).filter(|&t| t > 0),
            pv.claude_activity.last_active_ts,
            pv.codex_activity.last_active_ts,
            pv.agy_activity.last_active_ts,
            pv.health.git.last_commit_ts,
        ]
        .into_iter()
        .flatten()
        .max();

        let idle_days = latest_ts.map(|ts| ((input.now_ts - ts).max(0)) / 86_400);

        let health = score_project_health(pv, kind);
        let value = score_project_value(pv, kind, lt_done, lt_progress, total_sessions_all);
        let (potential, potential_eligible, potential_signals) = score_project_potential(
            pv,
            period_tokens,
            lt_done,
            lt_open + lt_in_prog,
            lt_high_open,
            lt_progress,
            total_sessions_all,
            idle_days,
        );
        let archived_retro = score_project_archived_retro(
            pv,
            kind,
            period_tokens,
            lt_done,
            lt_open + lt_in_prog,
            lt_dropped,
            lt_progress,
        );
        let (roi, period_output_score, tokens_per_output) = score_project_roi(
            period_tokens,
            period_done,
            period_commits,
            period_progress,
            avg_cache_hit_rate,
            token_coverage_incomplete,
        );
        let risk = score_project_risk(
            pv,
            kind,
            period_tokens,
            period_done,
            period_commits,
            lt_high_open,
        );

        let mut top_sessions = agg.drilldown;
        top_sessions.sort_by(|a, b| {
            b.metric_tokens
                .cmp(&a.metric_tokens)
                .then_with(|| b.activity_units.cmp(&a.activity_units))
                .then_with(|| b.last_active_ts.cmp(&a.last_active_ts))
        });
        top_sessions.truncate(30);

        project_records.push(ProjectRankRecord {
            project_id: pid.clone(),
            project_name: project_display_name(pv),
            project_path: pv.project.path.clone(),
            stage: pv.project.stage.clone(),
            effective_kind: kind,
            priority: pv.project.priority,
            is_pinned: pv.project.is_pinned,
            is_hidden: pv.project.is_hidden,
            is_missing: pv.project.is_missing,
            value_tier: pv.project.value_tier.clone(),
            group_name: pv.project.group_name.clone(),
            current_focus: pv.project.current_focus.clone(),
            has_companion_cli: pv.project.companion_cli.is_some(),
            companion_cli_command: pv.project.companion_cli.as_ref().map(|c| c.command.clone()),
            period_tokens,
            period_billed_tokens: period_billed,
            period_claude_tokens,
            period_codex_tokens,
            period_agy_tokens,
            period_messages,
            period_completed_changes: period_done,
            period_commits,
            period_progress,
            period_output_score,
            tokens_per_output,
            avg_cache_hit_rate,
            burn_share_pct: 0.0,
            prev_period_tokens,
            token_delta_pct,
            is_new_in_period,
            lifetime_done_changes: lt_done,
            lifetime_open_changes: lt_open,
            lifetime_in_progress_changes: lt_in_prog,
            lifetime_dropped_changes: lt_dropped,
            high_priority_open: lt_high_open,
            lifetime_progress: lt_progress,
            total_commits: pv.delivery.total_commits,
            release_artifact_count: pv.delivery.artifacts.len() as u32,
            latest_tag: pv.delivery.latest_tag.clone(),
            session_count_in_range,
            claude_sessions_in_range: agg.claude_sessions,
            codex_sessions_in_range: agg.codex_sessions,
            t3_sessions_in_range: agg.t3_sessions,
            agy_sessions_in_range: agg.agy_sessions,
            engines_with_data,
            token_coverage_incomplete,
            idle_days,
            last_active_ts: latest_ts,
            potential_eligible,
            potential_signals,
            value,
            potential,
            archived_retro,
            roi,
            health,
            risk,
            top_sessions,
        });
    }

    let unassigned_tokens = unassigned_claude_tokens
        .saturating_add(unassigned_codex_tokens)
        .saturating_add(unassigned_agy_tokens);
    let total_tokens_in_range = active_projects_tokens
        .saturating_add(archived_projects_tokens)
        .saturating_add(unassigned_tokens);
    if total_tokens_in_range > 0 {
        for p in &mut project_records {
            p.burn_share_pct = (p.period_tokens as f64 * 100.0 / total_tokens_in_range as f64)
                .clamp(0.0, 100.0);
        }
    }

    let mut unassigned_buckets: Vec<UnassignedBurnBucket> = unassigned_map
        .into_values()
        .map(|(cwd, folder_name, total_tokens, session_count, engines)| UnassignedBurnBucket {
            cwd,
            folder_name,
            total_tokens,
            session_count,
            engines,
        })
        .collect();
    unassigned_buckets.sort_by_key(|b| std::cmp::Reverse(b.total_tokens));

    let archived_projects = project_records
        .iter()
        .filter(|p| p.stage == LifecycleStage::Archived)
        .count() as u32;
    let potential_candidates = project_records.iter().filter(|p| p.potential_eligible).count() as u32;
    let high_risk_projects = project_records.iter().filter(|p| p.risk.score >= 40).count() as u32;

    // Default sort by value score DESC
    project_records.sort_by(|a, b| {
        b.value
            .score
            .cmp(&a.value.score)
            .then_with(|| b.period_tokens.cmp(&a.period_tokens))
            .then_with(|| a.project_name.cmp(&b.project_name))
    });

    RankingsSnapshot {
        start_date: input.start_date,
        end_date: input.end_date,
        is_all_time: input.is_all_time,
        span_days: input.span_days,
        generated_at: Utc::now().to_rfc3339(),
        elapsed_ms: input.elapsed_ms,
        telemetry_epoch: crate::telemetry::current_telemetry_epoch(),
        summary: RankingsSummary {
            total_projects: project_records.len() as u32,
            archived_projects,
            potential_candidates,
            high_risk_projects,
            total_tokens_in_range,
            total_claude_tokens,
            total_codex_tokens,
            total_agy_tokens,
            active_projects_tokens,
            archived_projects_tokens,
            unassigned_tokens,
            unassigned_buckets,
            total_sessions_in_range,
            archived_sessions_in_range,
            gem_sessions_in_range,
            bloated_sessions_in_range,
        },
        projects: project_records,
        sessions: raw_sessions,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupChampionItem {
    pub project_id: String,
    pub project_name: String,
    pub stage: LifecycleStage,
    pub score: u8,
    pub grade: String,
    pub metric_label: String,
    pub period_tokens: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupRankRecord {
    pub group_key: String,
    pub group_label: String,
    pub project_count: u32,
    pub active_count: u32,
    pub standby_count: u32,
    pub archived_count: u32,
    pub other_count: u32,
    pub total_tokens: u64,
    pub prev_total_tokens: Option<u64>,
    pub token_delta_pct: Option<f64>,
    pub burn_share_pct: f64,
    pub total_sessions: u32,
    pub total_commits: u32,
    pub total_completed_changes: u32,
    pub total_progress: u32,
    pub avg_value_score: u8,
    pub high_value_count: u32,
    pub avg_roi_score: u8,
    pub avg_health_score: u8,
    pub high_risk_count: u32,
    pub champions: Vec<GroupChampionItem>,
}

/// Aggregate managed projects by `group_name` (track/category) and rank tracks by `lens`:
/// `"burn"` | `"roi"` | `"value"` | `"health"`.
pub fn build_group_rankings(
    projects: &[ProjectRankRecord],
    lens: &str,
    include_archived: bool,
    only_archived: bool,
) -> Vec<GroupRankRecord> {
    let mut by_group: HashMap<String, (String, Vec<&ProjectRankRecord>)> = HashMap::new();
    let mut grand_tokens: u64 = 0;

    for p in projects {
        if only_archived {
            if p.stage != LifecycleStage::Archived {
                continue;
            }
        } else if !include_archived && p.stage == LifecycleStage::Archived {
            continue;
        }
        grand_tokens = grand_tokens.saturating_add(p.period_tokens);
        let (key, label) = match p.group_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(g) => (g.to_string(), g.to_string()),
            None => ("__ungrouped__".to_string(), "未分类".to_string()),
        };
        by_group
            .entry(key)
            .or_insert_with(|| (label, Vec::new()))
            .1
            .push(p);
    }

    let mut out: Vec<GroupRankRecord> = Vec::with_capacity(by_group.len());
    for (group_key, (group_label, mut members)) in by_group {
        let project_count = members.len() as u32;
        let mut active_count = 0u32;
        let mut standby_count = 0u32;
        let mut archived_count = 0u32;
        let mut other_count = 0u32;
        let mut total_tokens = 0u64;
        let mut prev_tokens_sum = 0u64;
        let mut has_prev = false;
        let mut total_sessions = 0u32;
        let mut total_commits = 0u32;
        let mut total_completed_changes = 0u32;
        let mut total_progress = 0u32;
        let mut value_sum = 0u64;
        let mut high_value_count = 0u32;
        let mut roi_sum = 0u64;
        let mut roi_n = 0u64;
        let mut health_sum = 0u64;
        let mut health_n = 0u64;
        let mut high_risk_count = 0u32;

        for p in &members {
            match p.stage {
                LifecycleStage::Active => active_count += 1,
                LifecycleStage::Standby => standby_count += 1,
                LifecycleStage::Archived => archived_count += 1,
                _ => other_count += 1,
            }
            total_tokens = total_tokens.saturating_add(p.period_tokens);
            if let Some(prev) = p.prev_period_tokens {
                has_prev = true;
                prev_tokens_sum = prev_tokens_sum.saturating_add(prev);
            }
            total_sessions = total_sessions.saturating_add(p.session_count_in_range);
            total_commits = total_commits.saturating_add(p.period_commits);
            total_completed_changes = total_completed_changes.saturating_add(p.period_completed_changes);
            total_progress = total_progress.saturating_add(p.period_progress);
            value_sum += p.value.score as u64;
            if p.value.score >= 75 {
                high_value_count += 1;
            }
            if p.period_tokens > 0 || p.period_output_score > 0 {
                roi_sum += p.roi.score as u64;
                roi_n += 1;
            }
            if !p.is_missing {
                health_sum += p.health.score as u64;
                health_n += 1;
            }
            if p.risk.score >= 40 {
                high_risk_count += 1;
            }
        }

        let avg_value_score = if project_count > 0 {
            clamp_u8(value_sum as f64 / project_count as f64)
        } else {
            0
        };
        let avg_roi_score = if roi_n > 0 {
            clamp_u8(roi_sum as f64 / roi_n as f64)
        } else {
            0
        };
        let avg_health_score = if health_n > 0 {
            clamp_u8(health_sum as f64 / health_n as f64)
        } else {
            0
        };

        let burn_share_pct = if grand_tokens > 0 {
            (total_tokens as f64 * 100.0 / grand_tokens as f64).clamp(0.0, 100.0)
        } else {
            0.0
        };
        let (prev_total_tokens, token_delta_pct) = if has_prev {
            let pct = if prev_tokens_sum > 0 {
                let raw = ((total_tokens as f64 - prev_tokens_sum as f64) / prev_tokens_sum as f64 * 100.0)
                    .clamp(-100.0, 9999.0);
                Some((raw * 10.0).round() / 10.0)
            } else {
                None
            };
            (Some(prev_tokens_sum), pct)
        } else {
            (None, None)
        };

        // Pick Top 3 in-track champions according to active lens
        match lens {
            "roi" => members.sort_by(|a, b| {
                b.roi
                    .score
                    .cmp(&a.roi.score)
                    .then_with(|| b.period_output_score.cmp(&a.period_output_score))
            }),
            "value" => members.sort_by(|a, b| {
                b.value
                    .score
                    .cmp(&a.value.score)
                    .then_with(|| b.period_tokens.cmp(&a.period_tokens))
            }),
            "health" => members.sort_by(|a, b| {
                b.health
                    .score
                    .cmp(&a.health.score)
                    .then_with(|| a.risk.score.cmp(&b.risk.score))
            }),
            _ => members.sort_by(|a, b| {
                b.period_tokens
                    .cmp(&a.period_tokens)
                    .then_with(|| b.session_count_in_range.cmp(&a.session_count_in_range))
            }),
        }

        let champions: Vec<GroupChampionItem> = members
            .into_iter()
            .take(3)
            .map(|p| {
                let (score, grade, metric_label) = match lens {
                    "roi" => (
                        p.roi.score,
                        p.roi.grade.clone(),
                        format!("{}分 · 产出{}", p.roi.score, p.period_output_score),
                    ),
                    "value" => (
                        p.value.score,
                        p.value.grade.clone(),
                        format!("{}分 · {}", p.value.score, p.value.verdict),
                    ),
                    "health" => (
                        p.health.score,
                        p.health.grade.clone(),
                        format!("{}分 · 风险{}", p.health.score, p.risk.score),
                    ),
                    _ => (
                        p.value.score,
                        p.value.grade.clone(),
                        format!("{} · {}会话", format_compact(p.period_tokens), p.session_count_in_range),
                    ),
                };
                GroupChampionItem {
                    project_id: p.project_id.clone(),
                    project_name: p.project_name.clone(),
                    stage: p.stage.clone(),
                    score,
                    grade,
                    metric_label,
                    period_tokens: p.period_tokens,
                }
            })
            .collect();

        out.push(GroupRankRecord {
            group_key,
            group_label,
            project_count,
            active_count,
            standby_count,
            archived_count,
            other_count,
            total_tokens,
            prev_total_tokens,
            token_delta_pct,
            burn_share_pct,
            total_sessions,
            total_commits,
            total_completed_changes,
            total_progress,
            avg_value_score,
            high_value_count,
            avg_roi_score,
            avg_health_score,
            high_risk_count,
            champions,
        });
    }

    match lens {
        "roi" => out.sort_by(|a, b| {
            b.avg_roi_score
                .cmp(&a.avg_roi_score)
                .then_with(|| b.total_commits.cmp(&a.total_commits))
        }),
        "value" => out.sort_by(|a, b| {
            b.avg_value_score
                .cmp(&a.avg_value_score)
                .then_with(|| b.high_value_count.cmp(&a.high_value_count))
        }),
        "health" => out.sort_by(|a, b| {
            b.avg_health_score
                .cmp(&a.avg_health_score)
                .then_with(|| a.high_risk_count.cmp(&b.high_risk_count))
        }),
        _ => out.sort_by(|a, b| {
            b.total_tokens
                .cmp(&a.total_tokens)
                .then_with(|| b.total_sessions.cmp(&a.total_sessions))
        }),
    }

    out
}

fn to_drilldown(rec: &SessionRankRecord) -> SessionDrilldownItem {
    SessionDrilldownItem {
        id: rec.id.clone(),
        engine: rec.engine.clone(),
        title: rec.title.clone(),
        metric_tokens: rec.metric_tokens,
        is_context_window_only: rec.is_context_window_only,
        activity_units: rec.activity_units,
        cache_hit_rate: rec.cache_hit_rate,
        is_archived: rec.is_archived,
        is_pinned: rec.is_pinned,
        is_gem: rec.is_gem,
        last_active_ts: rec.last_active_ts,
        session_id: rec.session_id.clone(),
        t3_thread_id: rec.t3_thread_id.clone(),
        project_path: rec.project_path.clone(),
        context_status: rec.context_status.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{
        AgyActivitySummary, AiInitStatus, ClaudeActivitySummary, CodeGraphStatus,
        CodexActivitySummary, CompanionCliConfig, DeliveryStatus, EngineeringHealth, GitStatus,
        PlanningArtifactInfo, ProjectRecord, ReleaseArtifactInfo,
    };

    fn make_project_view(id: &str, name: &str, stage: LifecycleStage, kind: ProjectKind) -> ProjectView {
        ProjectView {
            project: ProjectRecord {
                id: id.to_string(),
                path: format!("E:/code/{name}"),
                folder_name: name.to_string(),
                display_name: Some(name.to_string()),
                stage,
                project_kind: Some(kind),
                priority: Priority::Medium,
                group_name: None,
                current_focus: String::new(),
                tags: vec![],
                is_manual: false,
                is_missing: false,
                is_pinned: false,
                is_hidden: false,
                sort_order: None,
                last_reviewed_commit: None,
                last_reviewed_at: None,
                last_init_checked_commit: None,
                last_init_checked_at: None,
                skip_github_check: false,
                skip_version_check: false,
                skip_review_check: false,
                custom_commands: vec![],
                preferred_ai_engine: None,
                companion_cli: None,
                value_tier: None,
                created_at: "2025-01-01T00:00:00Z".to_string(),
                updated_at: "2025-01-01T00:00:00Z".to_string(),
            },
            health: EngineeringHealth {
                git: GitStatus {
                    initialized: kind == ProjectKind::Dev,
                    state: if kind == ProjectKind::Dev {
                        GitState::Clean
                    } else {
                        GitState::None
                    },
                    branch: Some("main".to_string()),
                    dirty_count: 0,
                    has_remote: kind == ProjectKind::Dev,
                    last_commit_ts: Some(1_700_000_000),
                    last_commit_subject: Some("init".to_string()),
                },
                ai_init: AiInitStatus::default(),
                codegraph: CodeGraphStatus {
                    exists: false,
                    state: CodeGraphState::Missing,
                    last_indexed_ts: None,
                    lag_seconds: None,
                },
                planning_artifacts: vec![],
                checked_at: "2025-01-01T00:00:00Z".to_string(),
            },
            delivery: DeliveryStatus::default(),
            open_change_count: 0,
            in_progress_change_count: 0,
            high_priority_count: 0,
            progress_count: 0,
            next_change: None,
            claude_activity: ClaudeActivitySummary::default(),
            agy_activity: AgyActivitySummary::default(),
            codex_activity: CodexActivitySummary::default(),
        }
    }

    #[test]
    fn value_tier_calibration_lifts_small_core_tool_and_downweights_experimental() {
        let mut small_tool = make_project_view("p1", "tiny-helper", LifecycleStage::Standby, ProjectKind::Dev);
        small_tool.project.value_tier = Some("core".to_string());
        small_tool.project.companion_cli = Some(CompanionCliConfig {
            command: "tiny".to_string(),
            install_command: None,
            skill_name: None,
            version_args: None,
        });

        let mut toy = make_project_view("p2", "big-toy", LifecycleStage::Active, ProjectKind::Dev);
        toy.project.value_tier = Some("experimental".to_string());
        toy.delivery.total_commits = 60;

        let s_tool = score_project_value(&small_tool, ProjectKind::Dev, 2, 2, 5);
        let s_toy = score_project_value(&toy, ProjectKind::Dev, 10, 5, 20);
        assert!(s_tool.score >= 60, "core tier should boost small tool, got {}", s_tool.score);
        assert!(s_tool.score > s_toy.score, "core tool ({}) should outrank experimental toy ({})", s_tool.score, s_toy.score);
    }

    #[test]
    fn potential_lens_filters_empty_shell_and_ranks_sleeping_gem() {
        let empty_idea = make_project_view("p-empty", "empty-idea", LifecycleStage::Inbox, ProjectKind::Dev);
        let (empty_score, empty_ok, _) = score_project_potential(&empty_idea, 0, 0, 0, 0, 0, 0, Some(30));
        assert!(!empty_ok);
        assert_eq!(empty_score.score, 0);

        let mut gem = make_project_view("p-gem", "sleeping-gem", LifecycleStage::Standby, ProjectKind::Dev);
        gem.project.current_focus = "完成离线导出引擎".to_string();
        gem.health.ai_init.initialized = true;
        gem.health.planning_artifacts.push(PlanningArtifactInfo {
            name: "task_plan.md".to_string(),
            relative_path: "task_plan.md".to_string(),
            full_path: "E:/code/sleeping-gem/task_plan.md".to_string(),
            modified_ts: None,
            size_bytes: 1200,
        });
        gem.delivery.total_commits = 6;
        let (gem_score, gem_ok, signals) = score_project_potential(&gem, 800_000, 2, 4, 2, 2, 3, Some(21));
        assert!(gem_ok);
        assert!(signals >= 4);
        assert!(gem_score.score >= 80, "expected high potential score, got {}", gem_score.score);
    }

    #[test]
    fn general_project_uses_lightweight_health_rubric_without_git_penalty() {
        let mut doc = make_project_view("p-doc", "audit-kb", LifecycleStage::Standby, ProjectKind::General);
        doc.health.ai_init.initialized = true;
        doc.claude_activity.memory_count = 3;
        doc.health.planning_artifacts.push(PlanningArtifactInfo {
            name: "task_plan.md".to_string(),
            relative_path: "task_plan.md".to_string(),
            full_path: "E:/code/audit-kb/task_plan.md".to_string(),
            modified_ts: None,
            size_bytes: 512,
        });
        doc.project.current_focus = "沉淀知识库".to_string();
        doc.progress_count = 4;
        let h = score_project_health(&doc, ProjectKind::General);
        assert_eq!(h.score, 100);
        assert_eq!(h.grade, "S");
    }

    #[test]
    fn archived_missing_project_is_exempted_on_wrapup_and_scored_fairly() {
        let mut arch = make_project_view("p-arch", "done-app", LifecycleStage::Archived, ProjectKind::Dev);
        arch.project.is_missing = true;
        arch.delivery.total_commits = 40;
        arch.delivery.latest_tag = Some("v1.2.0".to_string());
        arch.delivery.artifacts.push(ReleaseArtifactInfo {
            name: "done-app-v1.2.0.exe".to_string(),
            relative_path: "release/done-app-v1.2.0.exe".to_string(),
            full_path: "E:/code/done-app/release/done-app-v1.2.0.exe".to_string(),
            parsed_version: Some("1.2.0".to_string()),
            modified_ts: None,
            size_bytes: 1024,
        });
        let retro = score_project_archived_retro(&arch, ProjectKind::Dev, 1_000_000, 9, 1, 1, 3);
        assert!(retro.score >= 85, "well-finished archived project should be S/A, got {}", retro.score);
        assert_eq!(retro.verdict, "功成身退");
    }

    #[test]
    fn roi_caps_high_burn_zero_output_and_marks_incomplete_coverage() {
        let (bad, _, _) = score_project_roi(3_500_000, 0, 0, 0, Some(0.9), false);
        assert!(bad.score <= 35);
        assert_eq!(bad.verdict, "高烧低收敛");

        let (incomplete, _, _) = score_project_roi(0, 2, 4, 1, None, true);
        assert_eq!(incomplete.verdict, "部分口径·参考");
    }

    #[test]
    fn assembly_includes_archived_codex_and_t3_and_agy_steps() {
        let pv = make_project_view("p1", "alpha", LifecycleStage::Active, ProjectKind::Dev);
        let views = vec![pv];
        let mut lifetime = HashMap::new();
        lifetime.insert("p1".to_string(), (5, 2, 1, 0, 1, 3));

        let codex_archived = codex::CodexSessionEntry {
            is_running: false,
            id: "cx-1".to_string(),
            name: "Archived Codex Win".to_string(),
            preview: String::new(),
            cwd: Some("E:/code/alpha".to_string()),
            model: Some("gpt-5".to_string()),
            git_branch: None,
            archived: true,
            is_pinned: true,
            tokens_used: 900_000,
            updated_at: Some("2026-12-10T10:00:00Z".to_string()),
            updated_ts: Some(1_765_360_800),
            rollout_path: None,
        };
        let agy = crate::models::AgySessionEntry {
            is_archived: false,
            id: "agy-1".to_string(),
            short_id: "agy1".to_string(),
            name: "AGY Deep Refactor".to_string(),
            preview: String::new(),
            cwd: Some("E:/code/alpha".to_string()),
            workspaces: vec![],
            state: "idle".to_string(),
            raw_status: "idle".to_string(),
            is_live: false,
            step_count: 42,
            updated_ts: Some(1_765_360_800),
            updated_at: None,
            source_app: "cli".to_string(),
            is_pinned: false,
            is_unread: false,
            note: Some("关键架构评审".to_string()),
        };

        let empty_prev = HashMap::new();
        let snap = assemble_rankings_snapshot(AssemblyInput {
            views: &views,
            lifetime_totals: &lifetime,
            period_report: None,
            claude_sessions: &[],
            codex_sessions: &[codex_archived],
            t3_overview: None,
            agy_sessions: &[agy],
            t3_agy_turns: &[],
            prev_claude_by_project: &empty_prev,
            prev_agy_by_project: &empty_prev,
            prev_min_sec: 0,
            prev_max_sec: 0,
            settings: &AppSettings::default(),
            start_date: "all".to_string(),
            end_date: "2026-12-18".to_string(),
            is_all_time: true,
            span_days: 365,
            min_sec: 0,
            max_sec: i64::MAX,
            now_ts: 1_766_000_000,
            session_limit: 50,
            elapsed_ms: 1,
        });

        assert_eq!(snap.summary.total_sessions_in_range, 2);
        assert_eq!(snap.summary.archived_sessions_in_range, 1);
        assert_eq!(snap.summary.gem_sessions_in_range, 2);
        assert_eq!(snap.projects[0].period_codex_tokens, 900_000);
        assert_eq!(snap.projects[0].agy_sessions_in_range, 1);
        assert_eq!(snap.projects[0].top_sessions.len(), 2);
    }

    #[test]
    fn t3_discipline_and_bloat_differentiate_continuously_without_flat_ties() {
        let settings = AppSettings::default();
        let thresh = resolve_t3_thresholds(Some("antigravity"), &settings);
        let (d_tight, _, gem_tight) = score_session_discipline_and_bloat(
            "t3", 30_000, 12, 12, None, true, true, false, false, Some("normal"), 0, thresh,
        );
        let (d_heavy, _, gem_heavy) = score_session_discipline_and_bloat(
            "t3", 130_000, 90, 90, None, true, false, false, false, Some("normal"), 0, thresh,
        );
        assert!(d_tight.score > d_heavy.score, "tight archived ({}) should beat heavy ({})", d_tight.score, d_heavy.score);
        assert!(!gem_heavy, "unpinned average archived T3 thread must not auto-trigger gem");
        let _ = gem_tight;

        let (_, b_mild, _) = score_session_discipline_and_bloat(
            "t3", 260_000, 40, 40, None, false, false, false, false, Some("active_critical"), 0, thresh,
        );
        let (_, b_monster, _) = score_session_discipline_and_bloat(
            "t3", 620_000, 140, 140, None, false, false, false, false, Some("zombie_bloated"), 10, thresh,
        );
        assert!(b_monster.score > b_mild.score + 15, "620K zombie ({}) must outrank 260K mild ({})", b_monster.score, b_mild.score);
    }

    #[test]
    fn group_rankings_aggregates_tracks_and_picks_in_track_champions() {
        let mut p1 = make_project_view("p1", "TB优化", LifecycleStage::Active, ProjectKind::Dev);
        p1.project.group_name = Some("审计工具研发".to_string());
        let mut p2 = make_project_view("p2", "将在外", LifecycleStage::Active, ProjectKind::Dev);
        p2.project.group_name = Some("游戏副业".to_string());
        let mut p3 = make_project_view("p3", "归档工具", LifecycleStage::Archived, ProjectKind::Dev);
        p3.project.group_name = Some("审计工具研发".to_string());

        let views = vec![p1, p2, p3];
        let empty_lt = HashMap::new();
        let empty_prev = HashMap::new();
        let snap = assemble_rankings_snapshot(AssemblyInput {
            views: &views,
            lifetime_totals: &empty_lt,
            period_report: None,
            claude_sessions: &[],
            codex_sessions: &[],
            t3_overview: None,
            agy_sessions: &[],
            t3_agy_turns: &[],
            prev_claude_by_project: &empty_prev,
            prev_agy_by_project: &empty_prev,
            prev_min_sec: 0,
            prev_max_sec: 0,
            settings: &AppSettings::default(),
            start_date: "all".to_string(),
            end_date: "2026-12-18".to_string(),
            is_all_time: true,
            span_days: 365,
            min_sec: 0,
            max_sec: i64::MAX,
            now_ts: 1_766_000_000,
            session_limit: 50,
            elapsed_ms: 1,
        });

        let groups_no_arch = build_group_rankings(&snap.projects, "value", false, false);
        assert_eq!(groups_no_arch.len(), 2);
        let audit_g = groups_no_arch.iter().find(|g| g.group_label == "审计工具研发").unwrap();
        assert_eq!(audit_g.project_count, 1);
        assert_eq!(audit_g.champions[0].project_name, "TB优化");

        let groups_with_arch = build_group_rankings(&snap.projects, "value", true, false);
        let audit_all = groups_with_arch.iter().find(|g| g.group_label == "审计工具研发").unwrap();
        assert_eq!(audit_all.project_count, 2);
        assert_eq!(audit_all.archived_count, 1);
    }
}
