use crate::db::Database;
use crate::models::ProjectRecord;
use chrono::{Duration, Local};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::time::Instant;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyTokenBucket {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_creation_tokens: u64,
    pub cache_read_tokens: u64,
    pub messages: u64,
    #[serde(default)]
    pub cost_usd: f64,
}

impl DailyTokenBucket {
    pub fn total_tokens(&self) -> u64 {
        self.input_tokens
            .saturating_add(self.output_tokens)
            .saturating_add(self.cache_creation_tokens)
            .saturating_add(self.cache_read_tokens)
    }

    pub fn billed_tokens(&self) -> u64 {
        self.input_tokens
            .saturating_add(self.output_tokens)
            .saturating_add(self.cache_creation_tokens)
    }

    pub(crate) fn merge_from(&mut self, other: &DailyTokenBucket) {
        self.input_tokens = self.input_tokens.saturating_add(other.input_tokens);
        self.output_tokens = self.output_tokens.saturating_add(other.output_tokens);
        self.cache_creation_tokens = self
            .cache_creation_tokens
            .saturating_add(other.cache_creation_tokens);
        self.cache_read_tokens = self
            .cache_read_tokens
            .saturating_add(other.cache_read_tokens);
        self.messages = self.messages.saturating_add(other.messages);
        self.cost_usd += other.cost_usd;
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyTokenUsage {
    pub date: String, // YYYY-MM-DD (local time)
    pub total_tokens: u64,
    pub billed_tokens: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_creation_tokens: u64,
    pub cache_read_tokens: u64,
    pub messages: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTokenRank {
    pub project_id: Option<String>,
    pub project_name: String,
    pub project_path: Option<String>,
    pub total_tokens: u64,
    pub billed_tokens: u64,
    pub messages: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsageOverview {
    pub days: Vec<DailyTokenUsage>,
    pub today_tokens: u64,
    pub today_billed_tokens: u64,
    pub last_7d_tokens: u64,
    pub last_7d_billed_tokens: u64,
    pub last_30d_tokens: u64,
    pub last_30d_billed_tokens: u64,
    pub cache_hit_rate: f64, // 0.0..=1.0 across last 30 days
    pub active_days_30d: u32,
    pub top_projects_7d: Vec<ProjectTokenRank>,
    pub scanned_files: u32,
    pub parsed_files: u32,
    pub elapsed_ms: u64,
}

pub(crate) fn norm_path_lower(p: &str) -> String {
    p.trim()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase()
}

pub(crate) fn match_managed_project<'a>(
    cwd: Option<&str>,
    sorted_projects: &'a [(String, &'a ProjectRecord)],
) -> Option<&'a ProjectRecord> {
    let cwd_norm = norm_path_lower(cwd?);
    if cwd_norm.is_empty() {
        return None;
    }
    for (proj_norm, proj) in sorted_projects {
        if cwd_norm == *proj_norm {
            return Some(proj);
        }
        if cwd_norm.starts_with(proj_norm)
            && cwd_norm.as_bytes().get(proj_norm.len()) == Some(&b'\\')
        {
            return Some(proj);
        }
    }
    None
}

fn fallback_project_label(cwd: Option<&str>, file_path: &Path) -> String {
    if let Some(c) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(name) = Path::new(c).file_name().and_then(|s| s.to_str()) {
            if !name.trim().is_empty() {
                return name.to_string();
            }
        }
        return c.to_string();
    }
    file_path
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|s| s.to_str())
        .unwrap_or("其他会话")
        .to_string()
}

pub fn get_token_usage_overview_at(
    db: &Database,
    claude_projects_dir: &Path,
    days_count: u32,
) -> Result<TokenUsageOverview, String> {
    let started = Instant::now();
    let span_days = days_count.clamp(14, 180);
    let today = Local::now().date_naive();
    let start_date = today - Duration::days(i64::from(span_days) - 1);

    let sync = crate::telemetry::sync_claude_files_at(db, claude_projects_dir, false)?;
    let today_str = today.format("%Y-%m-%d").to_string();
    let start_7d = (today - Duration::days(6)).format("%Y-%m-%d").to_string();
    let start_30d = (today - Duration::days(29)).format("%Y-%m-%d").to_string();
    let start_span_str = start_date.format("%Y-%m-%d").to_string();

    let daily_rows = crate::telemetry::query_claude_daily_rows(db, &start_span_str, &today_str)?;

    let projects = db.list_projects().unwrap_or_default();
    let mut sorted_projects: Vec<(String, &ProjectRecord)> = projects
        .iter()
        .map(|p| (norm_path_lower(&p.path), p))
        .collect();
    sorted_projects.sort_by_key(|p| std::cmp::Reverse(p.0.len()));

    let mut total_by_day: HashMap<String, DailyTokenBucket> = HashMap::new();
    let mut project_7d_agg: HashMap<String, ProjectTokenRank> = HashMap::new();

    for (day, cwd, bucket) in daily_rows {
        total_by_day
            .entry(day.clone())
            .or_default()
            .merge_from(&bucket);
        if day.as_str() >= start_7d.as_str() && day.as_str() <= today_str.as_str() && bucket.total_tokens() > 0 {
            let cwd_opt = if cwd.trim().is_empty() {
                None
            } else {
                Some(cwd.as_str())
            };
            let (key, proj_id, proj_name, proj_path) =
                if let Some(proj) = match_managed_project(cwd_opt, &sorted_projects) {
                    let name = proj
                        .display_name
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or(&proj.folder_name)
                        .to_string();
                    (
                        format!("id:{}", proj.id),
                        Some(proj.id.clone()),
                        name,
                        Some(proj.path.clone()),
                    )
                } else {
                    let label = fallback_project_label(cwd_opt, Path::new(&cwd));
                    let path_opt = cwd_opt.map(str::trim).filter(|s| !s.is_empty()).map(String::from);
                    (
                        format!(
                            "raw:{}",
                            path_opt
                                .as_deref()
                                .map(norm_path_lower)
                                .unwrap_or_else(|| label.to_lowercase())
                        ),
                        None,
                        label,
                        path_opt,
                    )
                };
            let entry = project_7d_agg.entry(key).or_insert(ProjectTokenRank {
                project_id: proj_id,
                project_name: proj_name,
                project_path: proj_path,
                total_tokens: 0,
                billed_tokens: 0,
                messages: 0,
            });
            entry.total_tokens = entry.total_tokens.saturating_add(bucket.total_tokens());
            entry.billed_tokens = entry.billed_tokens.saturating_add(bucket.billed_tokens());
            entry.messages = entry.messages.saturating_add(bucket.messages);
        }
    }

    let scanned_files = sync.discovered_files;
    let parsed_count = sync.parsed_files;

    let mut days = Vec::with_capacity(span_days as usize);
    let mut today_tokens = 0u64;
    let mut today_billed_tokens = 0u64;
    let mut last_7d_tokens = 0u64;
    let mut last_7d_billed_tokens = 0u64;
    let mut last_30d_tokens = 0u64;
    let mut last_30d_billed_tokens = 0u64;
    let mut active_days_30d = 0u32;
    let mut cache_read_30d = 0u64;
    let mut input_all_30d = 0u64;

    for offset in 0..span_days {
        let d = start_date + Duration::days(i64::from(offset));
        let ds = d.format("%Y-%m-%d").to_string();
        let b = total_by_day.get(&ds).cloned().unwrap_or_default();
        let total = b.total_tokens();
        let billed = b.billed_tokens();
        if ds == today_str {
            today_tokens = total;
            today_billed_tokens = billed;
        }
        if ds.as_str() >= start_7d.as_str() {
            last_7d_tokens = last_7d_tokens.saturating_add(total);
            last_7d_billed_tokens = last_7d_billed_tokens.saturating_add(billed);
        }
        if ds.as_str() >= start_30d.as_str() {
            last_30d_tokens = last_30d_tokens.saturating_add(total);
            last_30d_billed_tokens = last_30d_billed_tokens.saturating_add(billed);
            if total > 0 {
                active_days_30d += 1;
            }
            cache_read_30d = cache_read_30d.saturating_add(b.cache_read_tokens);
            input_all_30d = input_all_30d
                .saturating_add(b.input_tokens)
                .saturating_add(b.cache_creation_tokens)
                .saturating_add(b.cache_read_tokens);
        }
        days.push(DailyTokenUsage {
            date: ds,
            total_tokens: total,
            billed_tokens: billed,
            input_tokens: b.input_tokens,
            output_tokens: b.output_tokens,
            cache_creation_tokens: b.cache_creation_tokens,
            cache_read_tokens: b.cache_read_tokens,
            messages: b.messages,
        });
    }

    let cache_hit_rate = if input_all_30d > 0 {
        (cache_read_30d as f64) / (input_all_30d as f64)
    } else {
        0.0
    };

    let mut top_projects_7d: Vec<ProjectTokenRank> = project_7d_agg.into_values().collect();
    top_projects_7d.sort_by_key(|p| std::cmp::Reverse(p.total_tokens));
    top_projects_7d.truncate(5);

    Ok(TokenUsageOverview {
        days,
        today_tokens,
        today_billed_tokens,
        last_7d_tokens,
        last_7d_billed_tokens,
        last_30d_tokens,
        last_30d_billed_tokens,
        cache_hit_rate,
        active_days_30d,
        top_projects_7d,
        scanned_files,
        parsed_files: parsed_count,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

pub fn get_token_usage_overview(
    db: &Database,
    days_count: u32,
) -> Result<TokenUsageOverview, String> {
    let dir = dirs::home_dir()
        .ok_or_else(|| "无法定位用户主目录".to_string())?
        .join(".claude")
        .join("projects");
    get_token_usage_overview_at(db, &dir, days_count)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use chrono::Utc;
    use tempfile::tempdir;

    #[test]
    fn deduplicates_streamed_message_ids_caches_and_ranks_projects() {
        let dir = tempdir().unwrap();
        let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
        let proj_dir = dir.path().join("my-app");
        fs::create_dir_all(&proj_dir).unwrap();
        let proj = db
            .upsert_discovered_project(&proj_dir.to_string_lossy(), true)
            .unwrap();

        let claude_projects = dir.path().join("claude_projects");
        let bucket = claude_projects.join("c--demo-my-app");
        fs::create_dir_all(&bucket).unwrap();
        let now_rfc = Utc::now().to_rfc3339();
        let cwd_escaped = proj.path.replace('\\', "\\\\");

        // Two streamed frames with the SAME message.id -> must take max, not sum.
        let jsonl = format!(
            "{{\"timestamp\":\"{now_rfc}\",\"cwd\":\"{cwd_escaped}\",\"message\":{{\"id\":\"msg_1\",\"usage\":{{\"input_tokens\":100,\"output_tokens\":20,\"cache_creation_input_tokens\":50,\"cache_read_input_tokens\":500}}}}}}\n\
             {{\"timestamp\":\"{now_rfc}\",\"cwd\":\"{cwd_escaped}\",\"message\":{{\"id\":\"msg_1\",\"usage\":{{\"input_tokens\":100,\"output_tokens\":80,\"cache_creation_input_tokens\":50,\"cache_read_input_tokens\":500}}}}}}\n\
             {{\"timestamp\":\"{now_rfc}\",\"cwd\":\"{cwd_escaped}\",\"message\":{{\"id\":\"msg_2\",\"usage\":{{\"input_tokens\":40,\"output_tokens\":10,\"cache_creation_input_tokens\":0,\"cache_read_input_tokens\":200}}}}}}\n"
        );
        fs::write(bucket.join("sess1.jsonl"), jsonl).unwrap();

        let first = get_token_usage_overview_at(&db, &claude_projects, 84).unwrap();
        assert_eq!(first.days.len(), 84);
        assert_eq!(first.parsed_files, 1);
        // msg_1: 100+80+50+500 = 730; msg_2: 40+10+0+200 = 250 -> total 980
        assert_eq!(first.today_tokens, 980);
        // billed (excl cache_read): (100+80+50) + (40+10) = 280
        assert_eq!(first.today_billed_tokens, 280);
        assert_eq!(first.top_projects_7d.len(), 1);
        assert_eq!(first.top_projects_7d[0].project_id.as_deref(), Some(proj.id.as_str()));
        assert_eq!(first.top_projects_7d[0].total_tokens, 980);

        // Second call with unchanged file must hit SQLite cache (parsed_files == 0)
        let second = get_token_usage_overview_at(&db, &claude_projects, 84).unwrap();
        assert_eq!(second.parsed_files, 0);
        assert_eq!(second.today_tokens, 980);
    }
}
