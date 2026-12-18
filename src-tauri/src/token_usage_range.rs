use crate::db::Database;
use crate::token_usage::{match_managed_project, norm_path_lower, DailyTokenBucket};
use chrono::{Duration, Local, NaiveDate, TimeZone};
use serde::Serialize;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
#[cfg(test)]
use std::sync::Mutex;
use std::time::Instant;

#[cfg(test)]
use chrono::DateTime;
#[cfg(test)]
use serde::Deserialize;
#[cfg(test)]
use std::collections::HashMap;
#[cfg(test)]
use std::fs::File;
#[cfg(test)]
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
#[cfg(test)]
use std::sync::OnceLock;

const CACHE_FORMAT: &str = "range-v1";
const MAX_RANGE_DAYS: i64 = 36_600;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenRangeRow {
    pub date: String,
    pub project_id: Option<String>,
    pub project_name: String,
    #[serde(flatten)]
    pub usage: DailyTokenBucket,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenRangeCoverage {
    pub source_exists: bool,
    pub discovered_files: u32,
    pub parsed_files: u32,
    pub cached_files: u32,
    pub failed_files: u32,
    pub changing_files: u32,
    pub malformed_usage_lines: u64,
    pub cache_error: bool,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenRangeOverview {
    pub start_date: String,
    pub end_date: String,
    pub previous_start_date: String,
    pub previous_end_date: String,
    // Sparse rows for the selected and preceding ranges. Each row is one local
    // date and one managed project, or the single unassigned bucket.
    pub rows: Vec<TokenRangeRow>,
    pub coverage: TokenRangeCoverage,
}

#[cfg(test)]
#[derive(Debug, Default, Serialize, Deserialize)]
struct FileSummary {
    // The empty cwd key represents a record without a known working directory.
    daily: HashMap<String, HashMap<String, DailyTokenBucket>>,
    malformed_usage_lines: u64,
}

#[cfg(test)]
#[derive(Debug, Deserialize)]
struct RawLine {
    timestamp: Option<String>,
    cwd: Option<String>,
    message: Option<RawMessage>,
}

#[cfg(test)]
#[derive(Debug, Deserialize)]
struct RawMessage {
    id: Option<String>,
    usage: Option<RawUsage>,
}

#[cfg(test)]
#[derive(Debug, Deserialize)]
struct RawUsage {
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
    cache_read_input_tokens: Option<u64>,
}

#[cfg(test)]
#[derive(Clone, Hash, PartialEq, Eq)]
enum MessageKey {
    Id(String),
    Anonymous(u64),
}

#[cfg(test)]
#[derive(Clone)]
struct MessageUsage {
    date: String,
    cwd: Option<String>,
    usage: DailyTokenBucket,
}

#[cfg(test)]
#[derive(Clone)]
struct IncrementalFileCheckpoint {
    head_prefix: Vec<u8>,
    byte_offset: u64,
    first_cwd: Option<String>,
    messages: HashMap<MessageKey, MessageUsage>,
    sequence: u64,
    malformed: u64,
}

#[cfg(test)]
fn incremental_range_cache() -> &'static Mutex<HashMap<PathBuf, IncrementalFileCheckpoint>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, IncrementalFileCheckpoint>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

#[cfg(test)]
fn read_head_prefix(file: &mut File) -> Vec<u8> {
    let mut head = [0u8; 64];
    if file.seek(SeekFrom::Start(0)).is_err() {
        return Vec::new();
    }
    let n = file.read(&mut head).unwrap_or(0);
    head[..n].to_vec()
}

#[cfg(test)]
fn local_date(timestamp: &str) -> Option<String> {
    if let Ok(date) = DateTime::parse_from_rfc3339(timestamp) {
        return Some(date.with_timezone(&Local).format("%Y-%m-%d").to_string());
    }
    let date = timestamp.get(..10)?;
    NaiveDate::parse_from_str(date, "%Y-%m-%d").ok()?;
    Some(date.to_string())
}

pub(crate) fn has_bytes(haystack: &[u8], needle: &[u8]) -> bool {
    memchr::memmem::find(haystack, needle).is_some()
}

#[cfg(test)]
fn summarize_checkpoint(cp: &IncrementalFileCheckpoint) -> FileSummary {
    let mut summary = FileSummary {
        daily: HashMap::new(),
        malformed_usage_lines: cp.malformed,
    };
    for message in cp.messages.values() {
        let cwd = message
            .cwd
            .as_ref()
            .or(cp.first_cwd.as_ref())
            .cloned()
            .unwrap_or_default();
        summary
            .daily
            .entry(message.date.clone())
            .or_default()
            .entry(cwd)
            .or_default()
            .merge_from(&message.usage);
    }
    summary
}

/// Append-only byte-offset incremental JSONL parser.
/// If a growing session file keeps the same 64-byte header and `len >= saved byte_offset`,
/// seeks directly to `byte_offset` and reads ONLY the newly appended bytes (e.g. 2KB vs 50MB).
/// Safely resets to byte 0 if the file was truncated or replaced.
#[cfg(test)]
fn parse_file_incremental(path: &Path) -> Result<FileSummary, String> {
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let file_len = file.metadata().map_err(|e| e.to_string())?.len();
    let head_prefix = read_head_prefix(&mut file);

    let mut cp = incremental_range_cache()
        .lock()
        .ok()
        .and_then(|g| g.get(path).cloned())
        .filter(|c| {
            !head_prefix.is_empty()
                && c.head_prefix == head_prefix
                && file_len >= c.byte_offset
        })
        .unwrap_or_else(|| IncrementalFileCheckpoint {
            head_prefix: head_prefix.clone(),
            byte_offset: 0,
            first_cwd: None,
            messages: HashMap::new(),
            sequence: 0,
            malformed: 0,
        });

    if file_len > cp.byte_offset {
        file.seek(SeekFrom::Start(cp.byte_offset))
            .map_err(|e| e.to_string())?;
        let mut reader = BufReader::with_capacity(64 * 1024, file);
        let mut line = Vec::new();
        let mut cursor = cp.byte_offset;

        loop {
            line.clear();
            let n = reader.read_until(b'\n', &mut line).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            // Only advance persistent checkpoint over complete newline-terminated lines
            // (partial trailing lines are still counted for this read without losing future completion).
            let ends_with_newline = line.last() == Some(&b'\n');
            if ends_with_newline {
                cursor = cursor.saturating_add(n as u64);
            }
            let has_usage = has_bytes(&line, b"\"usage\"");
            if !has_usage && (cp.first_cwd.is_some() || !has_bytes(&line, b"\"cwd\"")) {
                continue;
            }
            let parsed: RawLine = match serde_json::from_slice(&line) {
                Ok(value) => value,
                Err(_) => {
                    if has_usage && ends_with_newline {
                        cp.malformed = cp.malformed.saturating_add(1);
                    }
                    continue;
                }
            };
            let cwd = parsed.cwd.filter(|cwd| !cwd.trim().is_empty());
            if cp.first_cwd.is_none() {
                cp.first_cwd = cwd.clone();
            }
            let Some(message) = parsed.message else { continue };
            let Some(usage) = message.usage else { continue };
            let Some(date) = parsed.timestamp.as_deref().and_then(local_date) else {
                if ends_with_newline {
                    cp.malformed = cp.malformed.saturating_add(1);
                }
                continue;
            };
            let key = match message.id.filter(|id| !id.trim().is_empty()) {
                Some(id) => MessageKey::Id(id),
                None => {
                    cp.sequence += 1;
                    MessageKey::Anonymous(cp.sequence)
                }
            };
            let entry = cp.messages.entry(key).or_insert_with(|| MessageUsage {
                date,
                cwd: cwd.clone(),
                usage: DailyTokenBucket {
                    messages: 1,
                    ..Default::default()
                },
            });
            if entry.cwd.is_none() {
                entry.cwd = cwd;
            }
            entry.usage.input_tokens = entry.usage.input_tokens.max(usage.input_tokens.unwrap_or(0));
            entry.usage.output_tokens = entry.usage.output_tokens.max(usage.output_tokens.unwrap_or(0));
            entry.usage.cache_creation_tokens = entry
                .usage
                .cache_creation_tokens
                .max(usage.cache_creation_input_tokens.unwrap_or(0));
            entry.usage.cache_read_tokens = entry
                .usage
                .cache_read_tokens
                .max(usage.cache_read_input_tokens.unwrap_or(0));
        }
        cp.byte_offset = cursor;
    }

    let summary = summarize_checkpoint(&cp);
    if let Ok(mut guard) = incremental_range_cache().lock() {
        if guard.len() > 256 {
            guard.clear();
        }
        guard.insert(path.to_path_buf(), cp);
    }
    Ok(summary)
}

#[cfg(test)]
fn parse_file(path: &Path) -> Result<FileSummary, String> {
    let file = File::open(path).map_err(|e| e.to_string())?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut line = Vec::new();
    let mut first_cwd: Option<String> = None;
    let mut messages: HashMap<MessageKey, MessageUsage> = HashMap::new();
    let mut sequence = 0u64;
    let mut malformed = 0u64;

    loop {
        line.clear();
        if reader.read_until(b'\n', &mut line).map_err(|e| e.to_string())? == 0 {
            break;
        }
        let has_usage = has_bytes(&line, b"\"usage\"");
        if !has_usage && (first_cwd.is_some() || !has_bytes(&line, b"\"cwd\"")) {
            continue;
        }
        let parsed: RawLine = match serde_json::from_slice(&line) {
            Ok(value) => value,
            Err(_) => {
                if has_usage {
                    malformed = malformed.saturating_add(1);
                }
                continue;
            }
        };
        let cwd = parsed.cwd.filter(|cwd| !cwd.trim().is_empty());
        if first_cwd.is_none() {
            first_cwd = cwd.clone();
        }
        let Some(message) = parsed.message else { continue };
        let Some(usage) = message.usage else { continue };
        let Some(date) = parsed.timestamp.as_deref().and_then(local_date) else {
            malformed = malformed.saturating_add(1);
            continue;
        };
        let key = match message.id.filter(|id| !id.trim().is_empty()) {
            Some(id) => MessageKey::Id(id),
            None => {
                sequence += 1;
                MessageKey::Anonymous(sequence)
            }
        };
        let entry = messages.entry(key).or_insert_with(|| MessageUsage {
            date,
            cwd: cwd.clone(),
            usage: DailyTokenBucket { messages: 1, ..Default::default() },
        });
        if entry.cwd.is_none() {
            entry.cwd = cwd;
        }
        // Claude streams multiple snapshots with the same message ID; count
        // each field only once, retaining the largest observed snapshot.
        entry.usage.input_tokens = entry.usage.input_tokens.max(usage.input_tokens.unwrap_or(0));
        entry.usage.output_tokens = entry.usage.output_tokens.max(usage.output_tokens.unwrap_or(0));
        entry.usage.cache_creation_tokens = entry.usage.cache_creation_tokens.max(usage.cache_creation_input_tokens.unwrap_or(0));
        entry.usage.cache_read_tokens = entry.usage.cache_read_tokens.max(usage.cache_read_input_tokens.unwrap_or(0));
    }

    let mut summary = FileSummary {
        daily: HashMap::new(),
        malformed_usage_lines: malformed,
    };
    for message in messages.into_values() {
        let cwd = message.cwd.or_else(|| first_cwd.clone()).unwrap_or_default();
        summary.daily.entry(message.date).or_default().entry(cwd).or_default().merge_from(&message.usage);
    }
    Ok(summary)
}

pub(crate) fn collect_files(directory: &Path, files: &mut Vec<PathBuf>, failures: &mut u32) {
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(_) => {
            *failures = failures.saturating_add(1);
            return;
        }
    };
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => {
                *failures = failures.saturating_add(1);
                continue;
            }
        };
        let file_type = match entry.file_type() {
            Ok(file_type) => file_type,
            Err(_) => {
                *failures = failures.saturating_add(1);
                continue;
            }
        };
        // Do not traverse directory links/junctions into unrelated data.
        if file_type.is_symlink() {
            continue;
        }
        let path = entry.path();
        if file_type.is_dir() {
            collect_files(&path, files, failures);
        } else if file_type.is_file()
            && path.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| ext.eq_ignore_ascii_case("jsonl"))
        {
            files.push(path);
        }
    }
}

// The cache stores local calendar days, so invalidate it when the local time
// zone's historical offsets change. Sampling both winter and summer also covers
// the usual daylight-saving transitions without depending on platform APIs.
pub(crate) fn timezone_key() -> String {
    let mut key = CACHE_FORMAT.to_string();
    for year in [1970, 1980, 1990, 2000, 2010, 2020, 2030, 2040, 2050] {
        for month in [1, 7] {
            let date = NaiveDate::from_ymd_opt(year, month, 1).unwrap().and_hms_opt(12, 0, 0).unwrap();
            let offset = Local.from_utc_datetime(&date).offset().local_minus_utc();
            key.push_str(&format!("|{offset}"));
        }
    }
    key
}

fn parse_dates(start: &str, end: &str, today: NaiveDate) -> Result<(NaiveDate, NaiveDate, NaiveDate, NaiveDate), String> {
    let start = NaiveDate::parse_from_str(start, "%Y-%m-%d").map_err(|_| "开始日期无效".to_string())?;
    let end = NaiveDate::parse_from_str(end, "%Y-%m-%d").map_err(|_| "结束日期无效".to_string())?;
    if start > end {
        return Err("开始日期不能晚于结束日期".to_string());
    }
    if end > today {
        return Err("结束日期不能晚于今天".to_string());
    }
    let days = (end - start).num_days() + 1;
    if days > MAX_RANGE_DAYS {
        return Err("单次查询不能超过 36600 天".to_string());
    }
    let previous_end = start.checked_sub_signed(Duration::days(1)).ok_or("日期范围超出限制")?;
    let previous_start = previous_end.checked_sub_signed(Duration::days(days - 1)).ok_or("日期范围超出限制")?;
    Ok((start, end, previous_start, previous_end))
}

pub fn get_token_usage_range_at(
    db: &Database,
    directory: &Path,
    start_date: &str,
    end_date: &str,
) -> Result<TokenRangeOverview, String> {
    let started = Instant::now();
    let (start, end, previous_start, previous_end) =
        parse_dates(start_date, end_date, Local::now().date_naive())?;

    let sync = crate::telemetry::sync_claude_files_at(db, directory, false)?;
    let earliest = previous_start.format("%Y-%m-%d").to_string();
    let latest = end.format("%Y-%m-%d").to_string();
    let daily_rows = crate::telemetry::query_claude_daily_rows(db, &earliest, &latest)?;

    let projects = db.list_projects()?;
    let mut sorted_projects: Vec<_> = projects
        .iter()
        .map(|project| (norm_path_lower(&project.path), project))
        .collect();
    sorted_projects.sort_by_key(|p| std::cmp::Reverse(p.0.len()));

    let mut aggregated: BTreeMap<(String, String), TokenRangeRow> = BTreeMap::new();
    for (date, cwd, usage) in daily_rows {
        let project = match_managed_project(Some(&cwd), &sorted_projects);
        let project_id = project.map(|project| project.id.clone());
        let project_name = project
            .map(|project| {
                project
                    .display_name
                    .as_deref()
                    .filter(|name| !name.trim().is_empty())
                    .unwrap_or(&project.folder_name)
                    .to_string()
            })
            .unwrap_or_else(|| "未归属".to_string());
        let key = (date.clone(), project_id.clone().unwrap_or_default());
        let row = aggregated.entry(key).or_insert_with(|| TokenRangeRow {
            date,
            project_id,
            project_name,
            usage: DailyTokenBucket::default(),
        });
        row.usage.merge_from(&usage);
    }

    let coverage = TokenRangeCoverage {
        source_exists: sync.source_exists,
        discovered_files: sync.discovered_files,
        parsed_files: sync.parsed_files,
        cached_files: sync.cached_files,
        failed_files: sync.failed_files,
        changing_files: sync.changing_files,
        malformed_usage_lines: sync.malformed_usage_lines,
        cache_error: false,
        elapsed_ms: started.elapsed().as_millis() as u64,
    };

    Ok(TokenRangeOverview {
        start_date: start.format("%Y-%m-%d").to_string(),
        end_date: end.format("%Y-%m-%d").to_string(),
        previous_start_date: previous_start.format("%Y-%m-%d").to_string(),
        previous_end_date: previous_end.format("%Y-%m-%d").to_string(),
        rows: aggregated.into_values().collect(),
        coverage,
    })
}

pub fn get_token_usage_range(db: &Database, start_date: &str, end_date: &str) -> Result<TokenRangeOverview, String> {
    let directory = dirs::home_dir().ok_or("无法定位用户主目录")?.join(".claude").join("projects");
    get_token_usage_range_at(db, &directory, start_date, end_date)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenSessionRank {
    pub session_id: String,
    pub jsonl_path: String,
    pub title: String,
    pub project_id: Option<String>,
    pub project_name: String,
    pub project_path: Option<String>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_creation_tokens: u64,
    pub cache_read_tokens: u64,
    pub total_tokens: u64,
    pub billed_tokens: u64,
    pub cache_hit_rate: f64,
    pub messages: u64,
    pub last_active_ts: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenSessionLeaderboard {
    pub start_date: String,
    pub end_date: String,
    pub sessions: Vec<TokenSessionRank>,
    pub total_sessions_scanned: u32,
    pub elapsed_ms: u64,
}

fn extract_skill_name_from_boilerplate(text: &str) -> Option<String> {
    let first = text.lines().find(|l| !l.trim().is_empty())?.trim();
    let rest = first
        .strip_prefix("Base directory for this skill:")
        .or_else(|| first.strip_prefix("base directory for this skill:"))?
        .trim();
    let norm = rest.replace('\\', "/");
    let seg = norm
        .trim_end_matches('/')
        .rsplit('/')
        .find(|s| !s.is_empty())?;
    // Trim any trailing instructions pasted on the same line
    let clean = seg.split_whitespace().next().unwrap_or(seg).trim();
    if clean.is_empty() {
        None
    } else {
        Some(clean.to_string())
    }
}

fn extract_continuation_summary(text: &str) -> Option<String> {
    let lines: Vec<&str> = text.lines().map(str::trim).collect();
    for (idx, line) in lines.iter().enumerate() {
        let lower = line.to_lowercase();
        if lower.contains("primary request") || lower.starts_with("summary:") || lower.starts_with("1. primary request") {
            for next in lines.iter().skip(idx + 1).take(6) {
                let t = next.trim_start_matches(['-', '*', ' ', '#']);
                if t.len() >= 6 && !t.to_lowercase().starts_with("analysis") {
                    let s: String = t.chars().take(62).collect();
                    return Some(format!("[续接] {s}"));
                }
            }
        }
    }
    None
}

pub(crate) fn clean_claude_prompt_candidate(text: &str) -> (Option<String>, Option<String>, bool) {
    // Returns: (usable_title, detected_skill_name, is_boilerplate_fallback)
    let trimmed_all = text.trim();
    if trimmed_all.is_empty() {
        return (None, None, false);
    }
    let lower_head: String = trimmed_all.chars().take(160).collect::<String>().to_lowercase();

    if lower_head.starts_with("base directory for this skill:") {
        let skill = extract_skill_name_from_boilerplate(trimmed_all);
        return (None, skill, true);
    }

    if lower_head.starts_with("this session is being continued from a previous conversation") {
        let summary = extract_continuation_summary(trimmed_all);
        return (summary, None, true);
    }

    // Extract optional <command-name>/foo</command-name> + <command-args>bar</command-args>
    let mut cmd_name: Option<String> = None;
    let mut cmd_args: Option<String> = None;
    if let (Some(s), Some(e)) = (trimmed_all.find("<command-name>"), trimmed_all.find("</command-name>")) {
        if e > s + 14 {
            let v = trimmed_all[s + 14..e].trim();
            if !v.is_empty() {
                cmd_name = Some(v.to_string());
            }
        }
    }
    if let (Some(s), Some(e)) = (trimmed_all.find("<command-args>"), trimmed_all.find("</command-args>")) {
        if e > s + 14 {
            let v = trimmed_all[s + 14..e].trim();
            if !v.is_empty() {
                cmd_args = Some(v.to_string());
            }
        }
    }
    if let Some(cn) = cmd_name {
        let combined = match cmd_args {
            Some(ca) => format!("{cn} {ca}"),
            None => cn,
        };
        let title: String = combined.chars().take(72).collect();
        return (Some(title), None, false);
    }

    let mut in_tag_block = false;
    let mut kept_lines = Vec::new();
    for raw_line in trimmed_all.lines() {
        let l = raw_line.trim();
        if l.is_empty() {
            continue;
        }
        if l.starts_with("<system-reminder>")
            || l.starts_with("<local-command-caveat>")
            || l.starts_with("<ide_opened_file>")
            || l.starts_with("<ide_selection>")
            || l.starts_with("<user-prompt-submit-hook>")
        {
            if !l.contains("</") {
                in_tag_block = true;
            }
            continue;
        }
        if in_tag_block {
            if l.contains("</system-reminder>")
                || l.contains("</local-command-caveat>")
                || l.contains("</ide_opened_file>")
                || l.contains("</ide_selection>")
                || l.contains("</user-prompt-submit-hook>")
            {
                in_tag_block = false;
            }
            continue;
        }
        if l.starts_with("<command-")
            || l.starts_with("</command-")
            || l.starts_with("<local-command")
            || l.starts_with("</local-command")
            || l.starts_with("<system-")
            || l.starts_with("</system-")
            || l.starts_with("<ide_")
            || l.starts_with("</ide_")
        {
            continue;
        }
        kept_lines.push(l);
    }

    let cleaned = kept_lines.join(" ");
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        (None, None, false)
    } else {
        let title: String = trimmed.chars().take(72).collect();
        (Some(title), None, false)
    }
}

#[cfg(test)]
fn extract_first_prompt_title(path: &Path) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut reader = BufReader::with_capacity(16 * 1024, file);
    let mut line = Vec::new();
    let mut seen_skill: Option<String> = None;
    let mut fallback_title: Option<String> = None;

    for _ in 0..160 {
        line.clear();
        if reader.read_until(b'\n', &mut line).unwrap_or(0) == 0 {
            break;
        }
        if !has_bytes(&line, b"\"user\"") {
            continue;
        }
        let Ok(val) = serde_json::from_slice::<serde_json::Value>(&line) else {
            continue;
        };
        let is_user = val
            .get("type")
            .and_then(|v| v.as_str())
            .is_some_and(|t| t == "user")
            || val
                .get("message")
                .and_then(|m| m.get("role"))
                .and_then(|r| r.as_str())
                .is_some_and(|r| r == "user");
        if !is_user {
            continue;
        }
        let content = val
            .get("message")
            .and_then(|m| m.get("content"))
            .or_else(|| val.get("content"));
        let raw_text = match content {
            Some(serde_json::Value::String(s)) => Some(s.clone()),
            Some(serde_json::Value::Array(arr)) => arr.iter().find_map(|item| {
                if item.get("type").and_then(|v| v.as_str()) == Some("text") {
                    item.get("text").and_then(|v| v.as_str()).map(ToString::to_string)
                } else {
                    None
                }
            }),
            _ => None,
        };
        if let Some(text) = raw_text {
            let (candidate, skill, is_fallback) = clean_claude_prompt_candidate(&text);
            if let Some(sk) = skill {
                if seen_skill.is_none() {
                    seen_skill = Some(sk);
                }
            }
            if let Some(t) = candidate {
                if is_fallback {
                    if fallback_title.is_none() {
                        fallback_title = Some(t);
                    }
                    continue;
                }
                let final_title = if let Some(ref sk) = seen_skill {
                    if !t.contains(sk.as_str()) {
                        format!("[{sk}] {t}").chars().take(72).collect()
                    } else {
                        t
                    }
                } else {
                    t
                };
                return Some(final_title);
            }
        }
    }

    fallback_title.or_else(|| seen_skill.map(|sk| format!("[{sk}] 技能会话")))
}

pub fn get_token_session_leaderboard_at(
    db: &Database,
    directory: &Path,
    days: u32,
    limit: usize,
) -> Result<TokenSessionLeaderboard, String> {
    get_token_session_leaderboard_range_at(db, directory, days, limit, None, None)
}

pub(crate) fn load_claude_sessions_from_telemetry(
    db: &Database,
    start_date: Option<&str>,
    end_date: &str,
    limit: usize,
) -> Result<(Vec<TokenSessionRank>, u32, Option<String>), String> {
    let effective_limit = if limit == 0 { 0 } else { limit.clamp(1, 500) };
    let (raw_rows, total_sessions_scanned, earliest_seen) =
        crate::telemetry::query_claude_session_ranks(db, start_date, end_date, effective_limit)?;

    let projects = db.list_projects()?;
    let mut sorted_projects: Vec<_> = projects
        .iter()
        .map(|project| (norm_path_lower(&project.path), project))
        .collect();
    sorted_projects.sort_by_key(|p| std::cmp::Reverse(p.0.len()));

    let sessions = raw_rows
        .into_iter()
        .map(|c| {
            let project = match_managed_project(c.cwd.as_deref(), &sorted_projects);
            let project_id = project.map(|p| p.id.clone());
            let project_name = project
                .map(|p| {
                    p.display_name
                        .as_deref()
                        .filter(|name| !name.trim().is_empty())
                        .unwrap_or(&p.folder_name)
                        .to_string()
                })
                .unwrap_or_else(|| "未归属".to_string());
            let project_path = project.map(|p| p.path.clone()).or(c.cwd);
            let total = c
                .input_tokens
                .saturating_add(c.output_tokens)
                .saturating_add(c.cache_creation_tokens)
                .saturating_add(c.cache_read_tokens);
            let billed = c
                .input_tokens
                .saturating_add(c.output_tokens)
                .saturating_add(c.cache_creation_tokens);
            let cache_denom = c
                .input_tokens
                .saturating_add(c.cache_creation_tokens)
                .saturating_add(c.cache_read_tokens);
            let cache_hit_rate = if cache_denom > 0 {
                (c.cache_read_tokens as f64) / (cache_denom as f64)
            } else {
                0.0
            };
            TokenSessionRank {
                session_id: c.session_id,
                jsonl_path: c.file_path,
                title: c.title,
                project_id,
                project_name,
                project_path,
                input_tokens: c.input_tokens,
                output_tokens: c.output_tokens,
                cache_creation_tokens: c.cache_creation_tokens,
                cache_read_tokens: c.cache_read_tokens,
                total_tokens: total,
                billed_tokens: billed,
                cache_hit_rate,
                messages: c.messages,
                last_active_ts: c.last_active_ts,
            }
        })
        .collect();

    Ok((sessions, total_sessions_scanned, earliest_seen))
}

pub fn get_token_session_leaderboard_range_at(
    db: &Database,
    directory: &Path,
    days: u32,
    limit: usize,
    start_date: Option<&str>,
    end_date: Option<&str>,
) -> Result<TokenSessionLeaderboard, String> {
    let started = Instant::now();
    let clamped_limit = limit.clamp(1, 500);
    let today = Local::now().date_naive();
    let parse_opt_date = |raw: Option<&str>| -> Option<NaiveDate> {
        raw.map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"))
            .and_then(|s| NaiveDate::parse_from_str(s, "%Y-%m-%d").ok())
    };
    let is_all_time = start_date
        .map(|s| s.trim().eq_ignore_ascii_case("all"))
        .unwrap_or(false)
        || (start_date.is_none() && end_date.is_none() && days == 0);
    let end = parse_opt_date(end_date).unwrap_or(today).min(today);
    let start_opt = if is_all_time {
        None
    } else if let Some(s) = parse_opt_date(start_date) {
        Some(s.min(end))
    } else {
        let clamped_days = days.clamp(1, 3650) as i64;
        Some(end - Duration::days(clamped_days - 1))
    };
    let start_filter = start_opt.map(|d| d.format("%Y-%m-%d").to_string());
    let end_str = end.format("%Y-%m-%d").to_string();

    let _ = crate::telemetry::sync_claude_files_at(db, directory, false)?;
    let (raw_rows, total_sessions_scanned, earliest_seen) =
        crate::telemetry::query_claude_session_ranks(
            db,
            start_filter.as_deref(),
            &end_str,
            clamped_limit,
        )?;

    let projects = db.list_projects()?;
    let mut sorted_projects: Vec<_> = projects
        .iter()
        .map(|project| (norm_path_lower(&project.path), project))
        .collect();
    sorted_projects.sort_by_key(|p| std::cmp::Reverse(p.0.len()));

    let sessions = raw_rows
        .into_iter()
        .map(|c| {
            let project = match_managed_project(c.cwd.as_deref(), &sorted_projects);
            let project_id = project.map(|p| p.id.clone());
            let project_name = project
                .map(|p| {
                    p.display_name
                        .as_deref()
                        .filter(|name| !name.trim().is_empty())
                        .unwrap_or(&p.folder_name)
                        .to_string()
                })
                .unwrap_or_else(|| "未归属".to_string());
            let project_path = project.map(|p| p.path.clone()).or(c.cwd);
            let total = c
                .input_tokens
                .saturating_add(c.output_tokens)
                .saturating_add(c.cache_creation_tokens)
                .saturating_add(c.cache_read_tokens);
            let billed = c
                .input_tokens
                .saturating_add(c.output_tokens)
                .saturating_add(c.cache_creation_tokens);
            let cache_denom = c
                .input_tokens
                .saturating_add(c.cache_creation_tokens)
                .saturating_add(c.cache_read_tokens);
            let cache_hit_rate = if cache_denom > 0 {
                (c.cache_read_tokens as f64) / (cache_denom as f64)
            } else {
                0.0
            };
            TokenSessionRank {
                session_id: c.session_id,
                jsonl_path: c.file_path,
                title: c.title,
                project_id,
                project_name,
                project_path,
                input_tokens: c.input_tokens,
                output_tokens: c.output_tokens,
                cache_creation_tokens: c.cache_creation_tokens,
                cache_read_tokens: c.cache_read_tokens,
                total_tokens: total,
                billed_tokens: billed,
                cache_hit_rate,
                messages: c.messages,
                last_active_ts: c.last_active_ts,
            }
        })
        .collect();

    let resolved_start = start_filter
        .or(earliest_seen)
        .unwrap_or_else(|| end_str.clone());

    Ok(TokenSessionLeaderboard {
        start_date: resolved_start,
        end_date: end_str,
        sessions,
        total_sessions_scanned,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

pub fn get_token_session_leaderboard(
    db: &Database,
    days: u32,
    limit: usize,
) -> Result<TokenSessionLeaderboard, String> {
    get_token_session_leaderboard_range(db, days, limit, None, None)
}

pub fn get_token_session_leaderboard_range(
    db: &Database,
    days: u32,
    limit: usize,
    start_date: Option<&str>,
    end_date: Option<&str>,
) -> Result<TokenSessionLeaderboard, String> {
    let directory = dirs::home_dir()
        .ok_or("无法定位用户主目录")?
        .join(".claude")
        .join("projects");
    get_token_session_leaderboard_range_at(db, &directory, days, limit, start_date, end_date)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    fn record(date: &str, cwd: Option<&str>, id: &str, input: u64, output: u64, read: u64) -> String {
        serde_json::json!({"timestamp":format!("{date}T12:00:00+00:00"), "cwd":cwd, "message":{"id":id,"usage":{"input_tokens":input,"output_tokens":output,"cache_creation_input_tokens":10,"cache_read_input_tokens":read}}}).to_string() + "\n"
    }

    #[test]
    fn range_includes_old_logs_previous_period_unassigned_and_per_project_days() {
        let temp = tempdir().unwrap();
        let db = Database::open(&temp.path().join("db.sqlite")).unwrap();
        let project_dir = temp.path().join("demo");
        fs::create_dir_all(&project_dir).unwrap();
        let project = db.upsert_discovered_project(&project_dir.to_string_lossy(), true).unwrap();
        let logs = temp.path().join("logs").join("nested");
        fs::create_dir_all(&logs).unwrap();
        let mut data = record("2024-01-01", Some(&project.path), "previous", 10, 4, 20);
        data += &record("2024-01-03", Some(&project.path), "streamed", 100, 5, 1000);
        data += &record("2024-01-03", Some(&project.path), "streamed", 100, 20, 1000);
        data += &record("2024-01-04", None, "other", 30, 2, 0);
        // The other file has no cwd, so its usage must remain unassigned.
        fs::write(logs.join("one.jsonl"), data).unwrap();
        fs::write(logs.join("two.jsonl"), record("2024-01-04", None, "unassigned", 40, 3, 0)).unwrap();
        let first = get_token_usage_range_at(&db, &temp.path().join("logs"), "2024-01-03", "2024-01-04").unwrap();
        assert_eq!(first.previous_start_date, "2024-01-01");
        assert_eq!(first.previous_end_date, "2024-01-02");
        assert_eq!(first.coverage.parsed_files, 2);
        let day = first.rows.iter().find(|row| row.date == "2024-01-03").unwrap();
        assert_eq!(day.project_id.as_deref(), Some(project.id.as_str()));
        assert_eq!(day.usage.total_tokens(), 1130);
        assert_eq!(day.usage.messages, 1);
        assert!(first.rows.iter().any(|row| row.date == "2024-01-01"));
        assert!(first.rows.iter().any(|row| row.date == "2024-01-04" && row.project_id.is_none() && row.usage.input_tokens == 40));
        let cached = get_token_usage_range_at(&db, &temp.path().join("logs"), "2024-01-04", "2024-01-04").unwrap();
        assert_eq!(cached.coverage.cached_files, 2);
        assert_eq!(cached.coverage.parsed_files, 0);
    }

    #[test]
    fn missing_source_malformed_lines_and_zero_usage_are_not_silently_conflated() {
        let temp = tempdir().unwrap();
        let db = Database::open(&temp.path().join("db.sqlite")).unwrap();
        let missing = get_token_usage_range_at(&db, &temp.path().join("missing"), "2024-01-03", "2024-01-03").unwrap();
        assert!(!missing.coverage.source_exists);
        assert!(missing.rows.is_empty());
        let logs = temp.path().join("logs");
        fs::create_dir_all(&logs).unwrap();
        let zero = serde_json::json!({"timestamp":"2024-01-03T12:00:00+00:00", "message":{"id":"zero", "usage":{"input_tokens":0,"output_tokens":0}}}).to_string();
        fs::write(logs.join("log.jsonl"), format!("{zero}\n{{\"usage\":broken\n")).unwrap();
        let result = get_token_usage_range_at(&db, &logs, "2024-01-03", "2024-01-03").unwrap();
        assert_eq!(result.coverage.malformed_usage_lines, 1);
        assert_eq!(result.rows[0].usage.messages, 1);
        assert_eq!(result.rows[0].usage.total_tokens(), 0);
        let cached = get_token_usage_range_at(&db, &logs, "2024-01-03", "2024-01-03").unwrap();
        assert_eq!(cached.coverage.malformed_usage_lines, 1);
    }

    #[test]
    fn validates_ranges_and_previous_period_across_years() {
        let today = NaiveDate::from_ymd_opt(2025, 12, 31).unwrap();
        let (_, _, first, last) = parse_dates("2025-01-01", "2025-01-03", today).unwrap();
        assert_eq!(first.to_string(), "2024-12-29");
        assert_eq!(last.to_string(), "2024-12-31");
        assert!(parse_dates("2025-02-01", "2025-01-01", today).is_err());
        assert!(parse_dates("2025-01-01", "2026-01-01", today).is_err());
        assert!(parse_dates("bad", "2025-01-01", today).is_err());
    }

    #[test]
    fn prunes_deleted_files_from_cache_when_scan_succeeds() {
        let temp = tempdir().unwrap();
        let db = Database::open(&temp.path().join("db.sqlite")).unwrap();
        let logs = temp.path().join("logs");
        fs::create_dir_all(&logs).unwrap();
        let keep = logs.join("keep.jsonl");
        let gone = logs.join("gone.jsonl");
        fs::write(&keep, record("2024-01-03", None, "a", 10, 2, 0)).unwrap();
        fs::write(&gone, record("2024-01-03", None, "b", 20, 4, 0)).unwrap();
        let _ = get_token_usage_range_at(&db, &logs, "2024-01-03", "2024-01-03").unwrap();
        assert_eq!(db.get_token_cache_stats().unwrap().range_entry_count, 2);
        fs::remove_file(&gone).unwrap();
        let second = get_token_usage_range_at(&db, &logs, "2024-01-03", "2024-01-03").unwrap();
        assert_eq!(second.coverage.cached_files, 1);
        assert_eq!(db.get_token_cache_stats().unwrap().range_entry_count, 1);
        let cleared = db.clear_token_usage_cache().unwrap();
        assert_eq!(cleared, 1);
        assert_eq!(db.get_token_cache_stats().unwrap().range_entry_count, 0);
    }

    #[test]
    fn incremental_byte_offset_matches_full_parse_on_appends_and_truncation() {
        let temp = tempdir().unwrap();
        let file = temp.path().join("growing.jsonl");
        let line1 = record("2025-05-01", Some("E:\\code\\Demo"), "m1", 100, 20, 50);
        fs::write(&file, &line1).unwrap();
        let s1_inc = parse_file_incremental(&file).unwrap();
        let s1_full = parse_file(&file).unwrap();
        assert_eq!(serde_json::to_value(&s1_inc).unwrap(), serde_json::to_value(&s1_full).unwrap());

        // Append streamed duplicate message m1 (higher output) + new message m2
        let line2 = record("2025-05-01", Some("E:\\code\\Demo"), "m1", 100, 80, 50);
        let line3 = record("2025-05-02", Some("E:\\code\\Demo"), "m2", 40, 10, 0);
        fs::write(&file, format!("{line1}{line2}{line3}")).unwrap();
        let s2_inc = parse_file_incremental(&file).unwrap();
        let s2_full = parse_file(&file).unwrap();
        assert_eq!(serde_json::to_value(&s2_inc).unwrap(), serde_json::to_value(&s2_full).unwrap());

        // Truncate/replace file: incremental must detect header/size reset and match full parse
        let fresh = record("2025-05-03", Some("E:\\code\\Other"), "m9", 7, 3, 1);
        fs::write(&file, &fresh).unwrap();
        let s3_inc = parse_file_incremental(&file).unwrap();
        let s3_full = parse_file(&file).unwrap();
        assert_eq!(serde_json::to_value(&s3_inc).unwrap(), serde_json::to_value(&s3_full).unwrap());
    }

    #[test]
    fn session_leaderboard_ranks_by_tokens_and_extracts_title() {
        let temp = tempdir().unwrap();
        let db = Database::open(&temp.path().join("db.sqlite")).unwrap();
        let project_dir = temp.path().join("alpha");
        fs::create_dir_all(&project_dir).unwrap();
        let project = db.upsert_discovered_project(&project_dir.to_string_lossy(), true).unwrap();
        let logs = temp.path().join("claude_logs");
        fs::create_dir_all(&logs).unwrap();
        let today = Local::now().date_naive().format("%Y-%m-%d").to_string();

        let user_line = serde_json::json!({
            "type": "user",
            "message": { "role": "user", "content": "Refactor token cache pipeline" }
        })
        .to_string()
            + "\n";
        let big = format!(
            "{}{}",
            user_line,
            record(&today, Some(&project.path), "m1", 500, 120, 4000)
        );
        let small = record(&today, Some(&project.path), "m2", 50, 10, 100);
        fs::write(logs.join("sess-big.jsonl"), big).unwrap();
        fs::write(logs.join("sess-small.jsonl"), small).unwrap();

        let board = get_token_session_leaderboard_at(&db, &logs, 7, 10).unwrap();
        assert_eq!(board.total_sessions_scanned, 2);
        assert_eq!(board.sessions.len(), 2);
        assert_eq!(board.sessions[0].session_id, "sess-big");
        assert_eq!(board.sessions[0].title, "Refactor token cache pipeline");
        assert_eq!(board.sessions[0].project_id.as_deref(), Some(project.id.as_str()));
        assert!(board.sessions[0].total_tokens > board.sessions[1].total_tokens);
        assert!(board.sessions[0].cache_hit_rate > 0.8);
    }

    #[test]
    fn session_leaderboard_supports_exact_date_range_and_all_time() {
        let temp = tempdir().unwrap();
        let db = Database::open(&temp.path().join("db.sqlite")).unwrap();
        let logs = temp.path().join("claude_logs");
        fs::create_dir_all(&logs).unwrap();

        let old_day = "2024-03-10";
        let mid_day = "2024-03-15";
        let today = Local::now().date_naive().format("%Y-%m-%d").to_string();

        // One session spans old_day and today; another only ran on mid_day
        let multi = format!(
            "{}{}",
            record(old_day, None, "m-old", 300, 100, 600),
            record(&today, None, "m-now", 900, 300, 2000)
        );
        let mid_only = record(mid_day, None, "m-mid", 200, 50, 250);
        fs::write(logs.join("sess-multi.jsonl"), multi).unwrap();
        fs::write(logs.join("sess-mid.jsonl"), mid_only).unwrap();

        // Query only old_day: must exclude today's tokens and mid_only
        let single_day = get_token_session_leaderboard_range_at(
            &db,
            &logs,
            14,
            10,
            Some(old_day),
            Some(old_day),
        )
        .unwrap();
        assert_eq!(single_day.start_date, old_day);
        assert_eq!(single_day.end_date, old_day);
        assert_eq!(single_day.sessions.len(), 1);
        assert_eq!(single_day.sessions[0].session_id, "sess-multi");
        assert_eq!(single_day.sessions[0].total_tokens, 1010);

        // Query all-time: includes both sessions and sums multi across both dates
        let all_board = get_token_session_leaderboard_range_at(
            &db,
            &logs,
            0,
            10,
            Some("all"),
            None,
        )
        .unwrap();
        assert_eq!(all_board.start_date, old_day);
        assert_eq!(all_board.sessions.len(), 2);
        assert_eq!(all_board.sessions[0].session_id, "sess-multi");
        assert_eq!(all_board.sessions[0].total_tokens, 4220);
    }

    #[test]
    fn cleans_skill_and_compaction_boilerplate_from_claude_titles() {
        let temp = tempdir().unwrap();
        let fp = temp.path().join("skill-sess.jsonl");
        let l1 = serde_json::json!({
            "type": "user",
            "message": { "role": "user", "content": "Base directory for this skill: C:\\Users\\baozi\\.claude\\skills\\grill-me\n\nInstructions..." }
        });
        let l2 = serde_json::json!({
            "type": "user",
            "message": { "role": "user", "content": "<system-reminder>\ninternal\n</system-reminder>\n帮我重构年审视频分镜脚本" }
        });
        fs::write(&fp, format!("{l1}\n{l2}\n")).unwrap();
        let title = extract_first_prompt_title(&fp).unwrap();
        assert_eq!(title, "[grill-me] 帮我重构年审视频分镜脚本");

        let fp2 = temp.path().join("compact-sess.jsonl");
        let c1 = serde_json::json!({
            "type": "user",
            "message": { "role": "user", "content": "This session is being continued from a previous conversation that ran out of context.\nSummary:\n- 优化试算表导出公式重算链路\n" }
        });
        fs::write(&fp2, format!("{c1}\n")).unwrap();
        let title2 = extract_first_prompt_title(&fp2).unwrap();
        assert!(title2.contains("[续接]") && title2.contains("优化试算表导出公式重算链路"));
    }
}
