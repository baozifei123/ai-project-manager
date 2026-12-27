//! Personal Showcase / Portfolio Engine ("成果榜 / 成果墙").
//!
//! Aggregates completed & shippable tools from:
//! - Managed Projects (with release artifacts, Git tags, companion CLI, paired skills, GitHub repo)
//! - Unbound self-authored local CLIs in `~/.local/bin`
//! - Manually opted-in standalone Skills from global skill vaults
//!
//! Strictly read-only on managed project directories. All curation overrides,
//! manual milestones, and optional cover images live exclusively in AppData.

use crate::ai_updates;
use crate::cli_toolbox;
use crate::db::Database;
use crate::models::{
    LifecycleStage, ProjectKind, ProjectView, ReleaseArtifactInfo, ShowcaseOverrideRecord,
};
use crate::rankings::{grade_from_score, ScoreFactor};
use crate::scanner;
use chrono::{DateTime, Duration, Local, NaiveDate, TimeZone, Utc};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration as StdDuration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const MAX_COVER_DECODED_BYTES: usize = 3 * 1024 * 1024; // 3 MiB ceiling

pub const SHOWCASE_CATEGORIES: [&str; 7] = [
    "desktop",
    "cli",
    "skill",
    "office",
    "web",
    "automation",
    "knowledge",
];

pub fn normalize_showcase_category(raw: &str) -> Option<&'static str> {
    match raw.trim().to_lowercase().as_str() {
        "desktop" | "桌面应用" | "桌面" => Some("desktop"),
        "cli" | "cli工具" | "命令行" => Some("cli"),
        "skill" | "ai_skill" | "ai skill" | "技能" => Some("skill"),
        "office" | "excel" | "办公与表格工具" | "办公工具" => Some("office"),
        "web" | "web应用" | "网页" => Some("web"),
        "automation" | "script" | "mcp" | "自动化与脚本" | "脚本" => Some("automation"),
        "knowledge" | "docs" | "方法论与知识库" | "知识库" => Some("knowledge"),
        _ => None,
    }
}

pub fn showcase_category_label(cat: &str) -> &'static str {
    match cat {
        "desktop" => "桌面应用",
        "cli" => "CLI 工具",
        "skill" => "AI Skill",
        "office" => "办公与表格工具",
        "web" => "Web 应用",
        "automation" => "自动化与脚本",
        "knowledge" => "方法论与知识库",
        _ => "自动化与脚本",
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowcaseRequest {
    /// Lookback days when start/end not supplied (`0` = all-time, default `7`).
    #[serde(default)]
    pub days: Option<u32>,
    /// `"all"` or `"YYYY-MM-DD"` (local date).
    #[serde(default)]
    pub start_date: Option<String>,
    /// `"YYYY-MM-DD"` (local date).
    #[serde(default)]
    pub end_date: Option<String>,
    /// Whether to resolve base64 cover data URLs (default `true` for desktop UI, `false` for fast CLI).
    #[serde(default)]
    pub include_cover_data: Option<bool>,
    /// Force bypassing the in-memory static probe cache (Git tags, README/manifest, CLI & global skills).
    #[serde(default)]
    pub force_refresh: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowcaseArtifactSummary {
    pub name: String,
    pub parsed_version: Option<String>,
    pub size_bytes: u64,
    pub modified_ts: Option<i64>,
    pub relative_path: String,
    pub full_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowcaseItem {
    pub item_key: String,
    /// `"project"` | `"cli"` | `"skill"`
    pub item_kind: String,
    pub project_id: Option<String>,
    pub cli_command: Option<String>,
    pub skill_name: Option<String>,
    pub title: String,
    pub group_name: Option<String>,
    pub stage: Option<String>,
    pub value_tier: Option<String>,

    // Curation
    /// `"auto"` | `"include"` | `"exclude"`
    pub inclusion: String,
    pub auto_qualified: bool,
    pub auto_qualify_reasons: Vec<String>,
    pub is_included: bool,
    pub is_flagship: bool,
    pub is_non_work_group: bool,

    // Classification
    pub category: String,
    pub inferred_category: String,
    pub category_overridden: bool,

    // Story & presentation
    pub pitch: String,
    pub auto_pitch: Option<String>,
    /// `"manual"` | `"package_json"` | `"cargo_toml"` | `"pyproject"` | `"readme"` | `"skill_md"` | `"focus"` | `"none"`
    pub pitch_source: String,
    pub highlights: Vec<String>,
    pub cover_image: Option<String>,
    pub cover_data_url: Option<String>,

    // Ecosystem stack & quick-launch metadata
    pub latest_version: Option<String>,
    pub release_artifact_count: u32,
    pub artifacts: Vec<ShowcaseArtifactSummary>,
    pub has_companion_cli: bool,
    pub companion_cli_command: Option<String>,
    pub companion_cli_maturity: Option<u8>,
    pub paired_skill_name: Option<String>,
    pub skill_count: u32,
    pub github_url: Option<String>,
    pub delivery_dir_path: Option<String>,
    pub project_path: Option<String>,
    pub install_command: Option<String>,
    pub run_command: Option<String>,

    // Maturity scoring (transparent deterministic 0..=100)
    pub maturity_score: u8,
    pub maturity_grade: String,
    pub maturity_factors: Vec<ScoreFactor>,

    // Delivery depth & period dynamics
    pub total_commits: u32,
    pub lifetime_done_changes: u32,
    pub lifetime_progress: u32,
    pub period_commits: u32,
    pub period_completed_changes: u32,
    pub period_progress: u32,
    pub is_new_in_period: bool,
    pub has_release_in_period: bool,
    pub has_iteration_in_period: bool,
    pub last_shipped_ts: Option<i64>,
    pub first_seen_ts: Option<i64>,
    pub tag_count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShipLogEvent {
    pub id: String,
    pub item_key: String,
    pub item_title: String,
    pub item_kind: String,
    pub category: String,
    pub group_name: Option<String>,
    pub date: String,
    pub ts: i64,
    /// `"tag"` | `"artifact"` | `"launch"` | `"manual"`
    pub event_kind: String,
    pub version: Option<String>,
    pub title: String,
    pub detail: Option<String>,
    pub is_in_period: bool,
    pub milestone_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StandaloneSkillCandidate {
    pub skill_name: String,
    pub skill_path: String,
    pub summary: Option<String>,
    pub custom_tags: Vec<String>,
    pub is_local_only: bool,
    pub already_included: bool,
    pub paired_with_project: bool,
    pub engine_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowcaseSummary {
    pub total_included: u32,
    pub flagship_count: u32,
    pub new_in_period_count: u32,
    pub upgraded_in_period_count: u32,
    pub excluded_count: u32,
    pub candidate_count: u32,
    pub with_artifact_count: u32,
    pub with_cli_count: u32,
    pub with_skill_count: u32,
    pub total_milestones: u32,
    pub by_category: BTreeMap<String, u32>,
    pub by_kind: BTreeMap<String, u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowcaseSnapshot {
    pub start_date: String,
    pub end_date: String,
    pub is_all_time: bool,
    pub generated_at: String,
    pub elapsed_ms: u64,
    pub summary: ShowcaseSummary,
    pub items: Vec<ShowcaseItem>,
    pub ship_log: Vec<ShipLogEvent>,
    pub skill_candidates: Vec<StandaloneSkillCandidate>,
}

// ============================================================================
// Pure Helpers: Date Window, Non-Work Detection, Auto-Pitch & Auto-Category
// ============================================================================

fn resolve_date_window(
    days: Option<u32>,
    start_date: Option<&str>,
    end_date: Option<&str>,
) -> (String, String, bool, i64, i64) {
    let today = Local::now().date_naive();
    let end_naive = end_date
        .and_then(|s| NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d").ok())
        .unwrap_or(today);

    let is_all_time = start_date
        .map(|s| s.trim().eq_ignore_ascii_case("all"))
        .unwrap_or(false)
        || (start_date.is_none() && days == Some(0));

    let start_naive = if is_all_time {
        NaiveDate::from_ymd_opt(2020, 1, 1).unwrap_or(today)
    } else if let Some(s) = start_date.and_then(|v| NaiveDate::parse_from_str(v.trim(), "%Y-%m-%d").ok()) {
        s.min(end_naive)
    } else {
        let lookback = days.unwrap_or(7).max(1) as i64;
        end_naive - Duration::days(lookback - 1)
    };

    let min_sec = local_date_start_unix(start_naive);
    let max_sec = local_date_end_unix(end_naive);

    let start_str = if is_all_time {
        "all".to_string()
    } else {
        start_naive.format("%Y-%m-%d").to_string()
    };
    let end_str = end_naive.format("%Y-%m-%d").to_string();
    (start_str, end_str, is_all_time, min_sec, max_sec)
}

fn local_date_start_unix(d: NaiveDate) -> i64 {
    let naive = d.and_hms_opt(0, 0, 0).unwrap();
    Local
        .from_local_datetime(&naive)
        .earliest()
        .map(|dt| dt.timestamp())
        .unwrap_or_else(|| Utc.from_utc_datetime(&naive).timestamp())
}

fn local_date_end_unix(d: NaiveDate) -> i64 {
    let naive = d.and_hms_opt(23, 59, 59).unwrap();
    Local
        .from_local_datetime(&naive)
        .latest()
        .map(|dt| dt.timestamp())
        .unwrap_or_else(|| Utc.from_utc_datetime(&naive).timestamp())
}

fn unix_to_local_date(ts: i64) -> String {
    DateTime::<Utc>::from_timestamp(ts, 0)
        .map(|dt| dt.with_timezone(&Local).format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| "1970-01-01".to_string())
}

fn parse_rfc3339_ts(raw: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|dt| dt.timestamp())
}

pub fn is_non_work_group(project_name: &str, group_name: Option<&str>) -> bool {
    let g = group_name.unwrap_or("").trim().to_lowercase();
    for kw in ["游戏", "副业", "沙盒", "测试", "娱乐", "个人实验", "sandbox", "playground"] {
        if g.contains(kw) {
            return true;
        }
    }
    let n = project_name.trim().to_lowercase();
    matches!(
        n.as_str(),
        "ai测试区" | "测试区" | "sandbox" | "playground" | "code"
    )
}

fn normalize_semver_key(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let mut parts = trimmed.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor_raw = parts.next()?;
    let minor_digits: String = minor_raw.chars().take_while(|c| c.is_ascii_digit()).collect();
    if minor_digits.is_empty() {
        return None;
    }
    let minor = minor_digits.parse::<u64>().ok()?;
    let patch = parts
        .next()
        .and_then(|p| {
            let d: String = p.chars().take_while(|c| c.is_ascii_digit()).collect();
            d.parse::<u64>().ok()
        })
        .unwrap_or(0);
    Some(format!("{major}.{minor}.{patch}"))
}

fn read_prefix_utf8(path: &Path, max_bytes: usize) -> Option<String> {
    let mut file = fs::File::open(path).ok()?;
    use std::io::Read;
    let mut buf = vec![0u8; max_bytes];
    let n = file.read(&mut buf).ok()?;
    buf.truncate(n);
    Some(String::from_utf8_lossy(&buf).into_owned())
}

fn clean_pitch(raw: &str) -> Option<String> {
    let collapsed = raw
        .replace(['\r', '\n'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let trimmed = collapsed.trim().trim_matches('"').trim_matches('\'').trim();
    if trimmed.len() < 4 {
        return None;
    }
    let lower = trimmed.to_lowercase();
    if matches!(
        lower.as_str(),
        "a tauri app" | "tauri app" | "vite + react + ts" | "todo" | "wip" | "my app"
    ) {
        return None;
    }
    let out: String = trimmed.chars().take(160).collect();
    Some(out)
}

fn extract_toml_description(text: &str, target_section: &str) -> Option<String> {
    let mut in_section = false;
    for line in text.lines() {
        let t = line.trim();
        if t.starts_with('[') && t.ends_with(']') {
            in_section = t == target_section;
            continue;
        }
        if !in_section || t.starts_with('#') {
            continue;
        }
        if let Some(rest) = t.strip_prefix("description") {
            let rest = rest.trim();
            if let Some(val) = rest.strip_prefix('=') {
                let val = val.trim();
                if val.starts_with('"') && val.len() >= 2 {
                    if let Some(end) = val[1..].find('"') {
                        return clean_pitch(&val[1..1 + end]);
                    }
                } else if val.starts_with('\'') && val.len() >= 2 {
                    if let Some(end) = val[1..].find('\'') {
                        return clean_pitch(&val[1..1 + end]);
                    }
                }
            }
        }
    }
    None
}

fn extract_readme_pitch(text: &str) -> Option<String> {
    let mut in_code_fence = false;
    let mut in_frontmatter = false;
    let mut para_lines: Vec<String> = Vec::new();
    for (idx, raw_line) in text.lines().enumerate() {
        let t = raw_line.trim();
        if idx == 0 && t == "---" {
            in_frontmatter = true;
            continue;
        }
        if in_frontmatter {
            if t == "---" {
                in_frontmatter = false;
            }
            continue;
        }
        if t.starts_with("```") {
            in_code_fence = !in_code_fence;
            continue;
        }
        if in_code_fence {
            continue;
        }
        if t.is_empty() {
            if !para_lines.is_empty() {
                break;
            }
            continue;
        }
        // Skip headings, badges, HTML blocks, tables, horizontal rules, bullet lists before intro
        if t.starts_with('#')
            || t.starts_with("![")
            || t.starts_with("[![")
            || t.starts_with('<')
            || t.starts_with('|')
            || t.starts_with("---")
            || t.starts_with("===")
        {
            if !para_lines.is_empty() {
                break;
            }
            continue;
        }
        // Strip blockquote prefix `> ` if present
        let stripped = t.trim_start_matches('>').trim();
        if stripped.is_empty() || stripped.starts_with("[!") {
            continue;
        }
        // Strip simple inline markdown emphasis / links for clean preview
        let plain = strip_inline_markdown(stripped);
        if !plain.is_empty() {
            para_lines.push(plain);
            if para_lines.join(" ").chars().count() >= 140 {
                break;
            }
        }
    }
    if para_lines.is_empty() {
        None
    } else {
        clean_pitch(&para_lines.join(" "))
    }
}

fn strip_inline_markdown(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'[' {
            if let Some(close_bracket) = s[i + 1..].find(']') {
                let text_end = i + 1 + close_bracket;
                if s[text_end + 1..].starts_with('(') {
                    if let Some(close_paren) = s[text_end + 2..].find(')') {
                        out.push_str(&s[i + 1..text_end]);
                        i = text_end + 2 + close_paren + 1;
                        continue;
                    }
                }
            }
        }
        let ch = s[i..].chars().next().unwrap();
        if !matches!(ch, '*' | '`' | '~') {
            out.push(ch);
        }
        i += ch.len_utf8();
    }
    out
}

pub fn extract_project_auto_pitch(project_dir: &Path, current_focus: &str) -> (Option<String>, &'static str) {
    // 1. package.json description
    if let Some(pkg_text) = read_prefix_utf8(&project_dir.join("package.json"), 16 * 1024) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&pkg_text) {
            if let Some(desc) = val.get("description").and_then(|v| v.as_str()).and_then(clean_pitch) {
                return (Some(desc), "package_json");
            }
        }
    }
    // 2. Cargo.toml description (src-tauri first, then root)
    for rel in ["src-tauri/Cargo.toml", "Cargo.toml"] {
        if let Some(toml_text) = read_prefix_utf8(&project_dir.join(rel), 16 * 1024) {
            if let Some(desc) = extract_toml_description(&toml_text, "[package]") {
                return (Some(desc), "cargo_toml");
            }
        }
    }
    // 3. pyproject.toml description
    if let Some(py_text) = read_prefix_utf8(&project_dir.join("pyproject.toml"), 16 * 1024) {
        if let Some(desc) = extract_toml_description(&py_text, "[project]")
            .or_else(|| extract_toml_description(&py_text, "[tool.poetry]"))
        {
            return (Some(desc), "pyproject");
        }
    }
    // 4. README.md first prose paragraph
    for name in ["README.md", "README_zh.md", "readme.md", "README.zh-CN.md"] {
        if let Some(md) = read_prefix_utf8(&project_dir.join(name), 24 * 1024) {
            if let Some(desc) = extract_readme_pitch(&md) {
                return (Some(desc), "readme");
            }
        }
    }
    // 5. Fallback: current_focus
    if let Some(focus) = clean_pitch(current_focus) {
        return (Some(focus), "focus");
    }
    (None, "none")
}

pub fn infer_project_category(pv: &ProjectView, effective_kind: ProjectKind) -> &'static str {
    let dir = Path::new(&pv.project.path);
    let name_lower = pv
        .project
        .display_name
        .as_deref()
        .unwrap_or(&pv.project.folder_name)
        .to_lowercase();
    let group_lower = pv
        .project
        .group_name
        .as_deref()
        .unwrap_or("")
        .to_lowercase();

    // 1. Desktop app signals
    let has_tauri = dir.join("src-tauri").join("tauri.conf.json").is_file();
    let pkg_text = read_prefix_utf8(&dir.join("package.json"), 16 * 1024).unwrap_or_default();
    let pkg_lower = pkg_text.to_lowercase();
    let has_electron = pkg_lower.contains("\"electron\"") || pkg_lower.contains("@tauri-apps/");
    let has_installer_artifact = pv.delivery.artifacts.iter().any(|a| {
        let lower = a.name.to_lowercase();
        lower.ends_with(".msi") || lower.ends_with(".exe")
    });
    if has_tauri || has_electron {
        return "desktop";
    }

    // 2. Office / Excel / Word / PPT tools
    let has_office_artifact = pv.delivery.artifacts.iter().any(|a| {
        let lower = a.name.to_lowercase();
        lower.ends_with(".xlsm")
            || lower.ends_with(".xlsx")
            || lower.ends_with(".docx")
            || lower.ends_with(".pptx")
    });
    if has_office_artifact
        || name_lower.contains("excel")
        || name_lower.contains("word")
        || name_lower.contains("ppt")
        || name_lower.contains("底稿")
        || name_lower.contains("表格")
    {
        return "office";
    }

    // 3. Skill repo
    if dir.join("SKILL.md").is_file()
        || name_lower.contains("skill")
        || group_lower.contains("skill")
    {
        return "skill";
    }

    // 4. Desktop via Python GUI / installer binary (when not pure CLI)
    let py_text = read_prefix_utf8(&dir.join("pyproject.toml"), 16 * 1024)
        .or_else(|| read_prefix_utf8(&dir.join("requirements.txt"), 8 * 1024))
        .unwrap_or_default()
        .to_lowercase();
    if py_text.contains("pyqt")
        || py_text.contains("pyside")
        || py_text.contains("customtkinter")
        || py_text.contains("wxpython")
        || py_text.contains("flet")
    {
        return "desktop";
    }

    // 5. CLI tool
    let has_pkg_bin = pkg_lower.contains("\"bin\"");
    if pv.project.companion_cli.is_some() && !has_tauri && !has_electron && !has_installer_artifact {
        return "cli";
    }
    if has_pkg_bin && !pkg_lower.contains("\"react\"") && !pkg_lower.contains("\"vite\"") {
        return "cli";
    }
    if has_installer_artifact {
        return "desktop";
    }

    // 6. Web app
    if dir.join("vite.config.ts").is_file()
        || dir.join("vite.config.js").is_file()
        || dir.join("next.config.mjs").is_file()
        || dir.join("next.config.ts").is_file()
        || dir.join("next.config.js").is_file()
        || (dir.join("index.html").is_file() && dir.join("package.json").is_file())
    {
        return "web";
    }

    // 7. Knowledge / Methodology (General projects)
    if effective_kind == ProjectKind::General {
        return "knowledge";
    }

    // 8. Default for dev repos: automation / script / service
    if name_lower.contains("cli") {
        "cli"
    } else {
        "automation"
    }
}

fn infer_effective_kind(pv: &ProjectView) -> ProjectKind {
    if let Some(k) = pv.project.project_kind {
        return k;
    }
    if pv.health.git.initialized
        || !pv.delivery.manifest_files.is_empty()
        || !pv.delivery.artifacts.is_empty()
        || pv.project.companion_cli.is_some()
    {
        ProjectKind::Dev
    } else {
        ProjectKind::General
    }
}

fn probe_project_skill_count(project_dir: &Path) -> u32 {
    let skills_dir = project_dir.join(".claude").join("skills");
    let Ok(entries) = fs::read_dir(skills_dir) else {
        return 0;
    };
    let mut count = 0u32;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() && path.join("SKILL.md").is_file() {
            count += 1;
        }
    }
    count
}

fn normalize_showcase_path(p: &Path) -> String {
    #[cfg(windows)]
    {
        crate::actions::normalize_windows_explorer_path(&p.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        p.to_string_lossy().into_owned()
    }
}

fn resolve_delivery_dir(project_dir: &Path, artifacts: &[ReleaseArtifactInfo]) -> Option<String> {
    if let Some(first) = artifacts.first() {
        if let Some(parent) = Path::new(&first.full_path).parent() {
            if parent.is_dir() {
                return Some(normalize_showcase_path(parent));
            }
        }
    }
    for sub in ["release", "releases", "dist", "output"] {
        let candidate = project_dir.join(sub);
        if candidate.is_dir() {
            return Some(normalize_showcase_path(&candidate));
        }
    }
    if project_dir.is_dir() {
        Some(normalize_showcase_path(project_dir))
    } else {
        None
    }
}

/// Resolve a cc-switch global skill `directory` value (often just the relative folder name
/// such as `"audit-expert"`) to an existing absolute directory path on disk.
fn resolve_skill_dir_path(home: Option<&Path>, raw_dir: &str) -> Option<String> {
    let trimmed = raw_dir.trim();
    if trimmed.is_empty() {
        return None;
    }
    let direct = Path::new(trimmed);
    if direct.is_absolute() && direct.exists() {
        return Some(normalize_showcase_path(direct));
    }
    if let Some(home_dir) = home {
        let candidates = [
            home_dir.join(".cc-switch").join("skills").join(trimmed),
            home_dir.join(".claude").join("skills").join(trimmed),
            home_dir.join(".codex").join("skills").join(trimmed),
            home_dir
                .join(".gemini")
                .join("antigravity")
                .join("skills")
                .join(trimmed),
            home_dir.join(".agents").join("skills").join(trimmed),
        ];
        for cand in candidates {
            if cand.is_dir() {
                return Some(normalize_showcase_path(&cand));
            }
        }
    }
    None
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct GitTagInfo {
    name: String,
    semver_key: Option<String>,
    ts: i64,
    subject: String,
}

fn probe_git_release_tags(project_dir: &Path) -> Vec<GitTagInfo> {
    let mut cmd = Command::new("git");
    cmd.args([
        "-C",
        &project_dir.to_string_lossy(),
        "for-each-ref",
        "--sort=-creatordate",
        "--count=16",
        "--format=%(refname:short)\t%(creatordate:unix)\t%(subject)",
        "refs/tags",
    ]);
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let Ok(output) = cmd.output() else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut out = Vec::new();
    for line in stdout.lines() {
        let mut parts = line.splitn(3, '\t');
        let Some(name) = parts.next().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let ts = parts
            .next()
            .and_then(|s| s.trim().parse::<i64>().ok())
            .unwrap_or(0);
        if ts <= 0 {
            continue;
        }
        let subject = parts.next().map(str::trim).unwrap_or("").to_string();
        let semver_key = normalize_semver_key(name);
        // Filter out non-version noise tags unless they start with v/V + digit or contain semver
        if semver_key.is_none() {
            continue;
        }
        out.push(GitTagInfo {
            name: name.to_string(),
            semver_key,
            ts,
            subject,
        });
    }
    out
}

fn factor(key: &str, label: &str, points: i32, max_points: i32, detail: String, tone: &str) -> ScoreFactor {
    ScoreFactor {
        key: key.to_string(),
        label: label.to_string(),
        points,
        max_points,
        detail,
        tone: tone.to_string(),
    }
}

#[allow(clippy::too_many_arguments)]
fn score_maturity(
    item_kind: &str,
    artifact_count: u32,
    latest_version: Option<&str>,
    tag_count: u32,
    has_cli: bool,
    cli_maturity: Option<u8>,
    has_skill: bool,
    has_github: bool,
    total_commits: u32,
    lifetime_done: u32,
    lifetime_progress: u32,
    value_tier: Option<&str>,
    has_manual_pitch: bool,
    highlights_count: usize,
) -> (u8, String, Vec<ScoreFactor>) {
    let mut factors = Vec::with_capacity(5);
    let mut total: i32 = 0;

    // 1. Tangible Deliverable (25)
    let deliv_pts = match item_kind {
        "cli" => 22,
        "skill" => 18,
        _ => {
            if artifact_count >= 2 {
                25
            } else if artifact_count == 1 {
                20
            } else if has_cli || has_skill {
                16
            } else if total_commits >= 15 {
                10
            } else {
                4
            }
        }
    };
    total += deliv_pts;
    factors.push(factor(
        "deliverable",
        "可交付成品",
        deliv_pts,
        25,
        match item_kind {
            "cli" => "本地可执行自研 CLI".to_string(),
            "skill" => "独立沉淀 AI Skill".to_string(),
            _ => {
                if artifact_count > 0 {
                    format!("{artifact_count} 个打包交付产物")
                } else if has_cli {
                    "已封装伴生 CLI 交付".to_string()
                } else {
                    format!("源码交付 · {total_commits} 次提交")
                }
            }
        },
        if deliv_pts >= 18 { "positive" } else { "neutral" },
    ));

    // 2. Versioning & Release Discipline (15)
    let ver_pts = {
        let mut p = 0;
        if latest_version.is_some() {
            p += 9;
        }
        if tag_count >= 3 {
            p += 6;
        } else if tag_count >= 1 {
            p += 4;
        }
        p.min(15)
    };
    total += ver_pts;
    factors.push(factor(
        "versioning",
        "版本与发版节奏",
        ver_pts,
        15,
        match latest_version {
            Some(v) if tag_count > 0 => format!("当前 {v} · {tag_count} 个版本 Tag"),
            Some(v) => format!("当前版本 {v}"),
            None => "暂未标注正式版本号".to_string(),
        },
        if ver_pts >= 10 { "positive" } else { "neutral" },
    ));

    // 3. Ecosystem Stack (CLI + Skill + GitHub) (25)
    let mut eco_pts = 0;
    let mut eco_parts = Vec::new();
    if has_cli {
        let cli_bonus = if cli_maturity.unwrap_or(0) >= 80 { 11 } else { 9 };
        eco_pts += cli_bonus;
        eco_parts.push("伴生 CLI");
    }
    if has_skill {
        eco_pts += 8;
        eco_parts.push("配套 Skill");
    }
    if has_github {
        eco_pts += 7;
        eco_parts.push("GitHub 仓库");
    }
    eco_pts = eco_pts.min(25);
    total += eco_pts;
    factors.push(factor(
        "ecosystem",
        "生态配套完整度",
        eco_pts,
        25,
        if eco_parts.is_empty() {
            "单形态工具，暂无额外配套".to_string()
        } else {
            eco_parts.join(" + ")
        },
        if eco_pts >= 15 { "positive" } else { "neutral" },
    ));

    // 4. Iteration & Demand Closure Depth (20)
    let depth_pts = match item_kind {
        "cli" | "skill" => 12,
        _ => {
            let signal = total_commits + lifetime_done * 3 + lifetime_progress * 2;
            if signal == 0 {
                0
            } else {
                let ratio = ((1.0 + signal as f64).ln() / (1.0 + 45.0_f64).ln()).min(1.0);
                (ratio * 20.0).round() as i32
            }
        }
    };
    total += depth_pts;
    factors.push(factor(
        "depth",
        "迭代沉淀深度",
        depth_pts,
        20,
        if item_kind == "project" {
            format!("{total_commits} 提交 · {lifetime_done} 完成项 · {lifetime_progress} 进度")
        } else {
            "轻量自研微成果".to_string()
        },
        if depth_pts >= 13 { "positive" } else { "neutral" },
    ));

    // 5. Value Tier & Presentation Polish (15)
    let tier_pts = match value_tier {
        Some("core") => 10,
        Some("utility") => 8,
        Some("milestone") => 7,
        Some("experimental") => 3,
        _ => 5,
    };
    let polish_pts = (if has_manual_pitch { 3 } else { 0 }) + (if highlights_count > 0 { 2 } else { 0 });
    let combined_polish = (tier_pts + polish_pts).min(15);
    total += combined_polish;
    factors.push(factor(
        "polish",
        "价值定位与包装",
        combined_polish,
        15,
        format!(
            "{} · {}",
            match value_tier {
                Some("core") => "核心高频",
                Some("utility") => "实用工具",
                Some("milestone") => "阶段产出",
                Some("experimental") => "实验探索",
                _ => "自动口径",
            },
            if has_manual_pitch || highlights_count > 0 {
                "已补充对外简介/亮点"
            } else {
                "自动提取简介"
            }
        ),
        if combined_polish >= 11 { "positive" } else { "neutral" },
    ));

    let score = total.clamp(0, 100) as u8;
    let grade = grade_from_score(score).to_string();
    (score, grade, factors)
}

// ============================================================================
// Pure Base64 Helper & Cover Image Persistence (AppData-only, never in repos)
// ============================================================================

const B64_ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64_ALPHABET[((triple >> 18) & 0x3F) as usize] as char);
        out.push(B64_ALPHABET[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(B64_ALPHABET[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(B64_ALPHABET[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn b64_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    let cleaned: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if !cleaned.len().is_multiple_of(4) {
        return Err("无效的 Base64 数据长度".to_string());
    }
    let mut out = Vec::with_capacity((cleaned.len() / 4) * 3);
    for chunk in cleaned.as_chunks::<4>().0 {
        let v0 = b64_val(chunk[0]).ok_or_else(|| "Base64 包含非法字符".to_string())?;
        let v1 = b64_val(chunk[1]).ok_or_else(|| "Base64 包含非法字符".to_string())?;
        out.push((v0 << 2) | (v1 >> 4));
        if chunk[2] != b'=' {
            let v2 = b64_val(chunk[2]).ok_or_else(|| "Base64 包含非法字符".to_string())?;
            out.push((v1 << 4) | (v2 >> 2));
            if chunk[3] != b'=' {
                let v3 = b64_val(chunk[3]).ok_or_else(|| "Base64 包含非法字符".to_string())?;
                out.push((v2 << 6) | v3);
            }
        }
    }
    Ok(out)
}

fn sanitize_cover_stem(item_key: &str) -> String {
    item_key
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .take(80)
        .collect()
}

fn load_cover_data_url(covers_dir: Option<&Path>, filename: &str) -> Option<String> {
    let dir = covers_dir?;
    // Prevent path traversal
    if filename.contains("..") || filename.contains('/') || filename.contains('\\') {
        return None;
    }
    let path = dir.join(filename);
    let meta = fs::metadata(&path).ok()?;
    if !meta.is_file() || meta.len() as usize > MAX_COVER_DECODED_BYTES {
        return None;
    }
    let mime = match path.extension().and_then(|e| e.to_str()).map(|s| s.to_ascii_lowercase()).as_deref() {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        _ => return None,
    };
    let bytes = fs::read(&path).ok()?;
    Some(format!("data:{mime};base64,{}", base64_encode(&bytes)))
}

/// Persist or remove a showcase cover image inside `<AppData>/showcase-covers/`.
pub fn save_showcase_cover(
    db: &Database,
    item_key: &str,
    item_kind: &str,
    data_url: Option<&str>,
) -> Result<ShowcaseOverrideRecord, String> {
    let covers_dir = db
        .showcase_covers_dir()
        .ok_or_else(|| "内存测试数据库不支持写入封面图片文件".to_string())?;
    let existing = db.get_showcase_override(item_key)?;

    // Helper to remove old file cleanly
    let remove_old = |old_name: &str| {
        if !old_name.contains("..") && !old_name.contains('/') && !old_name.contains('\\') {
            let _ = fs::remove_file(covers_dir.join(old_name));
        }
    };

    let Some(raw) = data_url.map(str::trim).filter(|s| !s.is_empty()) else {
        if let Some(old) = existing.as_ref().and_then(|e| e.cover_image.as_deref()) {
            remove_old(old);
        }
        return db.set_showcase_cover_filename(item_key, item_kind, None);
    };

    let (header, b64) = raw
        .split_once(";base64,")
        .ok_or_else(|| "封面图须为 Base64 Data URL（支持 PNG/JPEG/WebP）".to_string())?;
    let ext = match header.to_ascii_lowercase().as_str() {
        "data:image/png" => "png",
        "data:image/jpeg" | "data:image/jpg" => "jpg",
        "data:image/webp" => "webp",
        other => return Err(format!("不支持的图片格式: {other}（仅支持 PNG / JPEG / WebP）")),
    };
    let bytes = base64_decode(b64)?;
    if bytes.is_empty() {
        return Err("封面图片内容为空".to_string());
    }
    if bytes.len() > MAX_COVER_DECODED_BYTES {
        return Err("封面图片超过 3 MB 限制，请压缩后再上传".to_string());
    }
    fs::create_dir_all(&covers_dir).map_err(|e| format!("创建封面目录失败: {e}"))?;

    let stem = sanitize_cover_stem(item_key);
    let filename = format!("{stem}.{ext}");
    let target = covers_dir.join(&filename);
    let tmp = covers_dir.join(format!("{stem}.{ext}.tmp"));
    fs::write(&tmp, &bytes).map_err(|e| format!("写入封面临时文件失败: {e}"))?;
    fs::rename(&tmp, &target).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("保存封面图片失败: {e}")
    })?;

    if let Some(old) = existing.as_ref().and_then(|e| e.cover_image.as_deref()) {
        if old != filename {
            remove_old(old);
        }
    }

    db.set_showcase_cover_filename(item_key, item_kind, Some(filename))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct ProjectProbeResult {
    inferred_category: String,
    auto_pitch: Option<String>,
    pitch_source: String,
    local_skill_count: u32,
    tags: Vec<GitTagInfo>,
}

type StoredProbes=HashMap<String,(String,String,ProjectProbeResult)>;

fn probe_key(pv:&ProjectView)->(String,String) {
    use std::hash::{DefaultHasher,Hash,Hasher};
    let root=Path::new(&pv.project.path);
    let mut hash=DefaultHasher::new();
    (&pv.project.path,&pv.project.current_focus,&pv.project.display_name,&pv.project.group_name,
        pv.project.companion_cli.is_some(),pv.health.git.initialized,infer_effective_kind(pv)==ProjectKind::Dev).hash(&mut hash);
    for a in &pv.delivery.artifacts {a.name.hash(&mut hash);}
    let mut add=|p:PathBuf|{
        p.hash(&mut hash);
        if let Ok(meta)=fs::metadata(p){
            (meta.len(),meta.modified().ok()).hash(&mut hash);
        }
    };
    for rel in ["package.json","src-tauri/Cargo.toml","Cargo.toml","pyproject.toml","requirements.txt",
        "README.md","README_zh.md","readme.md","README.zh-CN.md","src-tauri/tauri.conf.json",
        "vite.config.ts","vite.config.js","next.config.mjs","next.config.ts","next.config.js","index.html","SKILL.md",".claude/skills"] {
        add(root.join(rel));
    }
    if let Ok(entries)=fs::read_dir(root.join(".claude/skills")){
        for e in entries.flatten(){add(e.path().join("SKILL.md"));}
    }
    // Tag changes need not move HEAD. Include loose and packed refs in the key.
    if let Some((_,git))=crate::telemetry::resolve_git_dirs_fast(root){
        add(git.join("packed-refs"));
        let mut dirs=vec![git.join("refs/tags")];
        while let Some(d)=dirs.pop(){
            if let Ok(entries)=fs::read_dir(d){
                for e in entries.flatten(){
                    if e.file_type().is_ok_and(|v|v.is_dir()){dirs.push(e.path());}
                    else {add(e.path());}
                }
            }
        }
    }
    (crate::telemetry::resolve_git_head_sha_fast(root).unwrap_or_default(),hash.finish().to_string())
}

fn load_probes(db:&Database)->StoredProbes {
    db.with_read_conn(|c|{
        let mut stmt=c.prepare("SELECT project_id,head_sha,manifest_mtime,payload FROM showcase_probe_cache").map_err(|e|e.to_string())?;
        let rows=stmt.query_map([],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get::<_,String>(3)?))).map_err(|e|e.to_string())?;
        Ok(rows.flatten().filter_map(|(id,sha,stamp,json)|Some((id,(sha,stamp,serde_json::from_str(&json).ok()?)))).collect())
    }).unwrap_or_default()
}
fn persist_probes(db:&Database,changed:&StoredProbes)->Result<(),String>{
    if changed.is_empty(){return Ok(());}
    db.with_conn(|c|{
        let tx=c.transaction().map_err(|e|e.to_string())?;
        for (id,(sha,stamp,probe)) in changed{
            let json=serde_json::to_string(probe).map_err(|e|e.to_string())?;
            tx.execute("INSERT OR REPLACE INTO showcase_probe_cache(project_id,head_sha,manifest_mtime,payload) VALUES(?1,?2,?3,?4)",
                rusqlite::params![id,sha,stamp,json]).map_err(|e|e.to_string())?;
        }
        tx.commit().map_err(|e|e.to_string())
    })
}

// The toolbox also probes Git per companion CLI. Reuse only the fields
// consumed by Showcase, with the same TTL as the desktop environment cache.
fn showcase_cli(db:&Database, projects:&[&ProjectView], force:bool)->Option<crate::models::CliToolboxOverview>{
    use std::hash::{DefaultHasher,Hash,Hasher};
    let mut key=DefaultHasher::new();
    for pv in projects {
        pv.project.id.hash(&mut key);
        if let Some(config)=&pv.project.companion_cli {
            serde_json::to_string(config).ok().hash(&mut key);
            pv.health.git.last_commit_ts.hash(&mut key);
        }
    }
    if let Some(home)=dirs::home_dir(){
        for rel in [".local/bin",".cc-switch/skills",".codex/skills",".agents/skills",".claude/skills"] {
            fs::metadata(home.join(rel)).and_then(|m|m.modified()).ok().hash(&mut key);
        }
    }
    let key=key.finish().to_string();
    let now=Utc::now().timestamp();
    if !force {
        if let Ok(raw)=db.with_read_conn(|c|c.query_row(
            "SELECT payload FROM showcase_cli_cache WHERE id=1 AND fingerprint=?1 AND updated BETWEEN ?2 AND ?3",
            rusqlite::params![key,now-SHOWCASE_ENV_CACHE_TTL.as_secs() as i64,now],|r|r.get::<_,String>(0)).map_err(|e|e.to_string())){
            if let Ok(hit)=serde_json::from_str(&raw){return Some(hit);}
        }
    }
    let mut cli=cli_toolbox::get_cli_toolbox_overview(db,false).ok()?;
    cli.discovery_candidates.clear();
    cli.system_bins.clear();
    cli.third_party_cli_skills.clear();
    if let Ok(raw)=serde_json::to_string(&cli) {
        let _=db.with_conn(|c|c.execute("INSERT OR REPLACE INTO showcase_cli_cache VALUES(1,?1,?2,?3)",rusqlite::params![key,now,raw]).map_err(|e|e.to_string()));
    }
    Some(cli)
}

struct CachedShowcaseEnv {
    cached_at: Instant,
    telemetry_epoch: u64,
    project_ids_fingerprint: Vec<String>,
    cli_overview: Option<crate::models::CliToolboxOverview>,
    global_assets: Option<Vec<ai_updates::GlobalSkillInventoryItem>>,
    project_probes: HashMap<String, ProjectProbeResult>,
}

const SHOWCASE_ENV_CACHE_TTL: StdDuration = StdDuration::from_secs(180);
static SHOWCASE_ENV_CACHE: OnceLock<Mutex<Option<CachedShowcaseEnv>>> = OnceLock::new();

fn load_or_refresh_showcase_env(
    db: &Database,
    visible_projects: &[&ProjectView],
    force_refresh: bool,
) -> (
    Option<crate::models::CliToolboxOverview>,
    Option<Vec<ai_updates::GlobalSkillInventoryItem>>,
    HashMap<String, ProjectProbeResult>,
) {
    let mut fp: Vec<String> = visible_projects
        .iter()
        .map(|pv| pv.project.id.clone())
        .collect();
    fp.sort();
    let current_epoch = crate::telemetry::showcase_epoch();

    if !db.is_in_memory() && !force_refresh {
        let lock = SHOWCASE_ENV_CACHE.get_or_init(|| Mutex::new(None));
        if let Ok(guard) = lock.lock() {
            if let Some(cached) = guard.as_ref() {
                if cached.cached_at.elapsed() < SHOWCASE_ENV_CACHE_TTL
                    && cached.telemetry_epoch == current_epoch
                    && cached.project_ids_fingerprint == fp
                {
                    return (
                        cached.cli_overview.clone(),
                        cached.global_assets.clone(),
                        cached.project_probes.clone(),
                    );
                }
            }
        }
    }

    let cli_overview = if db.is_in_memory() {
        None
    } else {
        showcase_cli(db,visible_projects,force_refresh)
    };
    let global_assets = if db.is_in_memory() {
        None
    } else {
        dirs::home_dir().map(|home| ai_updates::read_local_cc_switch_skills_inventory(&home).0)
    };

    let stored=if force_refresh {HashMap::new()} else {load_probes(db)};
    let changes=Mutex::new(StoredProbes::new());
    let project_probes: HashMap<String, ProjectProbeResult> = visible_projects
        .par_iter()
        .map(|pv| {
            let dir = Path::new(&pv.project.path);
            let (sha,stamp)=probe_key(pv);
            if let Some((prev,mtime,hit))=stored.get(&pv.project.id) {
                if sha==*prev && stamp==*mtime {return (pv.project.id.clone(),hit.clone());}
            }
            let eff_kind = infer_effective_kind(pv);
            let inferred_category = infer_project_category(pv, eff_kind);
            let (auto_pitch, pitch_source) =
                extract_project_auto_pitch(dir, &pv.project.current_focus);
            let local_skill_count = probe_project_skill_count(dir);
            let tags = if pv.health.git.initialized && dir.is_dir() {
                probe_git_release_tags(dir)
            } else {
                Vec::new()
            };
            let probe=ProjectProbeResult {
                inferred_category:inferred_category.into(), auto_pitch, pitch_source:pitch_source.into(),local_skill_count,tags,
            };
            if let Ok(mut changed)=changes.lock(){changed.insert(pv.project.id.clone(),(sha,stamp,probe.clone()));}
            (pv.project.id.clone(),probe)
        }).collect();

    if let Ok(changed)=changes.into_inner(){let _=persist_probes(db,&changed);}
    if !db.is_in_memory() {
        let lock = SHOWCASE_ENV_CACHE.get_or_init(|| Mutex::new(None));
        if let Ok(mut guard) = lock.lock() {
            *guard = Some(CachedShowcaseEnv {
                cached_at: Instant::now(),
                telemetry_epoch: current_epoch,
                project_ids_fingerprint: fp,
                cli_overview: cli_overview.clone(),
                global_assets: global_assets.clone(),
                project_probes: project_probes.clone(),
            });
        }
    }

    (cli_overview, global_assets, project_probes)
}

// ============================================================================
// Main Snapshot Computation
// ============================================================================

pub fn compute_showcase_snapshot(
    db: &Database,
    req: &ShowcaseRequest,
) -> Result<ShowcaseSnapshot, String> {
    let started = Instant::now();
    let (start_date, end_date, is_all_time, min_sec, max_sec) =
        resolve_date_window(req.days, req.start_date.as_deref(), req.end_date.as_deref());
    let include_cover_data = req.include_cover_data.unwrap_or(true);
    let force_refresh = req.force_refresh.unwrap_or(false);
    let covers_dir: Option<PathBuf> = if include_cover_data {
        db.showcase_covers_dir()
    } else {
        None
    };

    let views = scanner::load_projects_snapshot(db)?;
    let overrides_vec = db.list_showcase_overrides().unwrap_or_default();
    let overrides: HashMap<String, ShowcaseOverrideRecord> = overrides_vec
        .into_iter()
        .map(|o| (o.item_key.clone(), o))
        .collect();
    let manual_milestones = db.list_showcase_milestones().unwrap_or_default();
    let lifetime_totals = db
        .list_project_lifetime_activity_totals()
        .unwrap_or_default();
    let skill_custom_tags = db.list_skill_custom_tags().unwrap_or_default();

    // Period activity signals (lean SQL queries)
    let period_git_counts = crate::telemetry::query_git_commit_counts_by_project(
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
    let (period_done_map, period_prog_map) = db
        .list_period_done_changes_and_progress_range(&cutoff_iso, Some(&until_excl_iso))
        .unwrap_or_default();

    let visible_projects: Vec<&ProjectView> = views
        .iter()
        .filter(|pv| !pv.project.is_missing && !pv.project.is_hidden)
        .collect();

    // Cached expensive probes (Git tags, README/manifest, CLI toolbox, global skills)
    let (cli_overview, global_assets, project_probes) =
        load_or_refresh_showcase_env(db, &visible_projects, force_refresh);

    let cli_by_project_id: HashMap<String, &crate::models::ProjectCliEntry> = cli_overview
        .as_ref()
        .map(|ov| {
            ov.project_clis
                .iter()
                .map(|c| (c.project_id.clone(), c))
                .collect()
        })
        .unwrap_or_default();

    // Track which skills are already paired with a project or unbound CLI
    let mut paired_skill_names: HashSet<String> = HashSet::new();
    for pv in &views {
        if let Some(sn) = pv
            .project
            .companion_cli
            .as_ref()
            .and_then(|c| c.skill_name.as_deref())
        {
            paired_skill_names.insert(sn.trim().to_lowercase());
        }
    }
    if let Some(ov) = &cli_overview {
        for c in &ov.project_clis {
            if let Some(sn) = &c.skill_name {
                paired_skill_names.insert(sn.trim().to_lowercase());
            }
        }
        for u in &ov.unbound_custom_bins {
            if let Some(sn) = &u.matched_skill_name {
                paired_skill_names.insert(sn.trim().to_lowercase());
            }
        }
    }

    let mut items: Vec<ShowcaseItem> = Vec::new();
    let mut ship_log: Vec<ShipLogEvent> = Vec::new();

    // 1. Build Project showcase items
    for pv in &visible_projects {
        let item_key = format!("project:{}", pv.project.id);
        let ov = overrides.get(&item_key);
        let probe = project_probes.get(&pv.project.id);

        let cli_entry = cli_by_project_id.get(&pv.project.id).copied();
        let has_companion_cli = pv.project.companion_cli.is_some() || cli_entry.is_some();
        let companion_cli_command = pv
            .project
            .companion_cli
            .as_ref()
            .map(|c| c.command.clone())
            .or_else(|| cli_entry.map(|c| c.config.command.clone()));
        let paired_skill_name = pv
            .project
            .companion_cli
            .as_ref()
            .and_then(|c| c.skill_name.clone())
            .or_else(|| cli_entry.and_then(|c| c.skill_name.clone()));
        let local_skill_count = probe.map(|p| p.local_skill_count).unwrap_or(0);
        let skill_count = local_skill_count + if paired_skill_name.is_some() { 1 } else { 0 };

        let (lifetime_done, _, _, _, _, lifetime_progress) = lifetime_totals
            .get(&pv.project.id)
            .copied()
            .unwrap_or((0, 0, 0, 0, 0, 0));

        // Objective auto-qualification signals
        let mut reasons: Vec<String> = Vec::new();
        if !pv.delivery.artifacts.is_empty() {
            reasons.push(format!("{} 个交付产物", pv.delivery.artifacts.len()));
        }
        if let Some(tag) = &pv.delivery.latest_tag {
            reasons.push(format!("已发版 {tag}"));
        } else if let Some(ver) = &pv.delivery.declared_version {
            if pv.delivery.total_commits >= 5 || pv.project.stage != LifecycleStage::Inbox {
                reasons.push(format!("声明版本 v{}", ver.trim_start_matches('v')));
            }
        }
        if has_companion_cli {
            reasons.push("含伴生 CLI".to_string());
        }
        if matches!(
            pv.project.value_tier.as_deref(),
            Some("core") | Some("utility") | Some("milestone")
        ) {
            reasons.push("高价值定位".to_string());
        }
        if pv.project.stage == LifecycleStage::Archived
            && (lifetime_done >= 3 || pv.delivery.total_commits >= 15)
        {
            reasons.push("已收官交付".to_string());
        }
        let auto_qualified = !reasons.is_empty();

        let inclusion = ov
            .map(|o| o.inclusion.as_str())
            .unwrap_or("auto")
            .to_string();
        let is_included = match inclusion.as_str() {
            "include" => true,
            "exclude" => false,
            _ => auto_qualified,
        };
        let is_flagship = is_included && ov.map(|o| o.is_flagship).unwrap_or(false);

        let base_title = pv
            .project
            .display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&pv.project.folder_name)
            .to_string();
        let title = ov
            .and_then(|o| o.display_name_override.clone())
            .unwrap_or(base_title);
        let group_name = ov
            .and_then(|o| o.group_override.clone())
            .or_else(|| pv.project.group_name.clone());
        let non_work = is_non_work_group(&title, group_name.as_deref());

        let inferred_category = probe
            .map(|p| p.inferred_category.as_str())
            .unwrap_or("automation")
            .to_string();
        let (category, category_overridden) = match ov.and_then(|o| o.category.as_deref()) {
            Some(c) => (c.to_string(), true),
            None => (inferred_category.clone(), false),
        };

        let auto_pitch = probe.and_then(|p| p.auto_pitch.clone());
        let (pitch, pitch_source, has_manual_pitch) = match ov.and_then(|o| o.pitch.as_deref()) {
            Some(manual) if !manual.trim().is_empty() => {
                (manual.trim().to_string(), "manual".to_string(), true)
            }
            _ => (
                auto_pitch.clone().unwrap_or_default(),
                probe.map(|p| p.pitch_source.as_str()).unwrap_or("none").to_string(),
                false,
            ),
        };
        let highlights = ov.map(|o| o.highlights.clone()).unwrap_or_default();
        let cover_image = ov.and_then(|o| o.cover_image.clone());
        let cover_data_url = cover_image
            .as_deref()
            .and_then(|f| load_cover_data_url(covers_dir.as_deref(), f));

        let latest_version = pv
            .delivery
            .latest_tag
            .clone()
            .or_else(|| {
                pv.delivery
                    .latest_artifact_version
                    .as_ref()
                    .map(|v| format!("v{}", v.trim_start_matches('v')))
            })
            .or_else(|| {
                pv.delivery
                    .declared_version
                    .as_ref()
                    .map(|v| format!("v{}", v.trim_start_matches('v')))
            });

        let artifacts: Vec<ShowcaseArtifactSummary> = pv
            .delivery
            .artifacts
            .iter()
            .take(12)
            .map(|a| ShowcaseArtifactSummary {
                name: a.name.clone(),
                parsed_version: a.parsed_version.clone(),
                size_bytes: a.size_bytes,
                modified_ts: a.modified_ts,
                relative_path: a.relative_path.clone(),
                full_path: a.full_path.clone(),
            })
            .collect();

        let tags = probe.map(|p| p.tags.as_slice()).unwrap_or(&[]);
        let tag_count = tags.len() as u32;

        let (maturity_score, maturity_grade, maturity_factors) = score_maturity(
            "project",
            pv.delivery.artifacts.len() as u32,
            latest_version.as_deref(),
            tag_count,
            has_companion_cli,
            cli_entry.map(|c| c.maturity_score),
            skill_count > 0,
            pv.delivery.github_web_url.is_some(),
            pv.delivery.total_commits,
            lifetime_done,
            lifetime_progress,
            pv.project.value_tier.as_deref(),
            has_manual_pitch,
            highlights.len(),
        );

        let period_commits = period_git_counts.get(&pv.project.id).copied().unwrap_or(0);
        let period_completed_changes = period_done_map
            .get(&pv.project.id)
            .map(|v| v.len() as u32)
            .unwrap_or(0);
        let period_progress = period_prog_map
            .get(&pv.project.id)
            .map(|v| v.len() as u32)
            .unwrap_or(0);

        let created_ts = parse_rfc3339_ts(&pv.project.created_at);
        let latest_tag_ts = tags.iter().map(|t| t.ts).max();
        let latest_artifact_ts = pv
            .delivery
            .artifacts
            .iter()
            .filter_map(|a| a.modified_ts)
            .max();
        let last_shipped_ts = [latest_tag_ts, latest_artifact_ts, pv.health.git.last_commit_ts, created_ts]
            .into_iter()
            .flatten()
            .max();
        let first_seen_ts = [
            tags.iter().map(|t| t.ts).min(),
            pv.delivery.artifacts.iter().filter_map(|a| a.modified_ts).min(),
            created_ts,
        ]
        .into_iter()
        .flatten()
        .min();

        let in_window = |ts: Option<i64>| -> bool {
            match ts {
                Some(t) => is_all_time || (t >= min_sec && t <= max_sec),
                None => false,
            }
        };
        let is_new_in_period = !is_all_time && in_window(created_ts);
        let has_release_in_period = !is_all_time
            && (tags.iter().any(|t| t.ts >= min_sec && t.ts <= max_sec)
                || pv
                    .delivery
                    .artifacts
                    .iter()
                    .any(|a| in_window(a.modified_ts)));
        let has_iteration_in_period = !is_all_time
            && (period_commits > 0 || period_completed_changes > 0 || period_progress > 0);

        let install_command = pv
            .project
            .companion_cli
            .as_ref()
            .and_then(|c| c.install_command.clone())
            .or_else(|| cli_entry.and_then(|c| c.config.install_command.clone()));
        let run_command = pv
            .project
            .custom_commands
            .first()
            .map(|c| c.command.clone())
            .or_else(|| companion_cli_command.as_ref().map(|c| format!("{c} --help")));

        let delivery_dir_path =
            resolve_delivery_dir(Path::new(&pv.project.path), &pv.delivery.artifacts);

        // Emit Ship Log events for included projects
        if is_included {
            let mut seen_semvers: HashSet<String> = HashSet::new();
            for tag in tags {
                if let Some(sk) = &tag.semver_key {
                    seen_semvers.insert(sk.clone());
                }
                ship_log.push(ShipLogEvent {
                    id: format!("tag:{}:{}", pv.project.id, tag.name),
                    item_key: item_key.clone(),
                    item_title: title.clone(),
                    item_kind: "project".to_string(),
                    category: category.clone(),
                    group_name: group_name.clone(),
                    date: unix_to_local_date(tag.ts),
                    ts: tag.ts,
                    event_kind: "tag".to_string(),
                    version: Some(tag.name.clone()),
                    title: if tag.subject.is_empty() || tag.subject == tag.name {
                        format!("发布 {}", tag.name)
                    } else {
                        tag.subject.clone()
                    },
                    detail: None,
                    is_in_period: is_all_time || (tag.ts >= min_sec && tag.ts <= max_sec),
                    milestone_id: None,
                });
            }
            for art in &pv.delivery.artifacts {
                let Some(ts) = art.modified_ts else {
                    continue;
                };
                if let Some(ver) = &art.parsed_version {
                    if let Some(sk) = normalize_semver_key(ver) {
                        if seen_semvers.contains(&sk) {
                            continue;
                        }
                        seen_semvers.insert(sk);
                    }
                }
                ship_log.push(ShipLogEvent {
                    id: format!("art:{}:{}", pv.project.id, art.name),
                    item_key: item_key.clone(),
                    item_title: title.clone(),
                    item_kind: "project".to_string(),
                    category: category.clone(),
                    group_name: group_name.clone(),
                    date: unix_to_local_date(ts),
                    ts,
                    event_kind: "artifact".to_string(),
                    version: art
                        .parsed_version
                        .as_ref()
                        .map(|v| format!("v{}", v.trim_start_matches('v'))),
                    title: format!("交付产物 {}", art.name),
                    detail: Some(format!("{:.1} MB", art.size_bytes as f64 / (1024.0 * 1024.0))),
                    is_in_period: is_all_time || (ts >= min_sec && ts <= max_sec),
                    milestone_id: None,
                });
            }
            // If project has neither tags nor dated artifacts, emit a single launch milestone
            if tags.is_empty() && !pv.delivery.artifacts.iter().any(|a| a.modified_ts.is_some()) {
                if let Some(ts) = last_shipped_ts.or(created_ts) {
                    ship_log.push(ShipLogEvent {
                        id: format!("launch:{}", pv.project.id),
                        item_key: item_key.clone(),
                        item_title: title.clone(),
                        item_kind: "project".to_string(),
                        category: category.clone(),
                        group_name: group_name.clone(),
                        date: unix_to_local_date(ts),
                        ts,
                        event_kind: "launch".to_string(),
                        version: latest_version.clone(),
                        title: "工具上线收录".to_string(),
                        detail: if pitch.is_empty() { None } else { Some(pitch.clone()) },
                        is_in_period: is_all_time || (ts >= min_sec && ts <= max_sec),
                        milestone_id: None,
                    });
                }
            }
        }

        items.push(ShowcaseItem {
            item_key,
            item_kind: "project".to_string(),
            project_id: Some(pv.project.id.clone()),
            cli_command: companion_cli_command.clone(),
            skill_name: paired_skill_name.clone(),
            title,
            group_name,
            stage: Some(pv.project.stage.as_str().to_string()),
            value_tier: pv.project.value_tier.clone(),
            inclusion,
            auto_qualified,
            auto_qualify_reasons: reasons,
            is_included,
            is_flagship,
            is_non_work_group: non_work,
            category,
            inferred_category,
            category_overridden,
            pitch,
            auto_pitch,
            pitch_source,
            highlights,
            cover_image,
            cover_data_url,
            latest_version,
            release_artifact_count: pv.delivery.artifacts.len() as u32,
            artifacts,
            has_companion_cli,
            companion_cli_command,
            companion_cli_maturity: cli_entry.map(|c| c.maturity_score),
            paired_skill_name,
            skill_count,
            github_url: pv.delivery.github_web_url.clone(),
            delivery_dir_path,
            project_path: Some(pv.project.path.clone()),
            install_command,
            run_command,
            maturity_score,
            maturity_grade,
            maturity_factors,
            total_commits: pv.delivery.total_commits,
            lifetime_done_changes: lifetime_done,
            lifetime_progress,
            period_commits,
            period_completed_changes,
            period_progress,
            is_new_in_period,
            has_release_in_period,
            has_iteration_in_period,
            last_shipped_ts,
            first_seen_ts,
            tag_count,
        });
    }

    // 2. Build Unbound Self-Authored Local CLI items (auto-qualified)
    if let Some(ov_cli) = &cli_overview {
        for bin in &ov_cli.unbound_custom_bins {
            let cmd_lower = bin.command.trim().to_lowercase();
            let item_key = format!("cli:{cmd_lower}");
            let ov = overrides.get(&item_key);
            let inclusion = ov
                .map(|o| o.inclusion.as_str())
                .unwrap_or("auto")
                .to_string();
            let is_included = inclusion != "exclude";
            let is_flagship = is_included && ov.map(|o| o.is_flagship).unwrap_or(false);
            let title = ov
                .and_then(|o| o.display_name_override.clone())
                .unwrap_or_else(|| bin.command.clone());
            let group_name = ov
                .and_then(|o| o.group_override.clone())
                .or_else(|| Some("CLI 工具箱".to_string()));
            let non_work = is_non_work_group(&title, group_name.as_deref());
            let inferred_category = "cli".to_string();
            let (category, category_overridden) = match ov.and_then(|o| o.category.as_deref()) {
                Some(c) => (c.to_string(), true),
                None => (inferred_category.clone(), false),
            };
            let auto_pitch = bin.summary.as_deref().and_then(clean_pitch);
            let (pitch, pitch_source, has_manual_pitch) = match ov.and_then(|o| o.pitch.as_deref()) {
                Some(manual) if !manual.trim().is_empty() => {
                    (manual.trim().to_string(), "manual".to_string(), true)
                }
                _ => (
                    auto_pitch.clone().unwrap_or_default(),
                    if auto_pitch.is_some() { "skill_md" } else { "none" }.to_string(),
                    false,
                ),
            };
            let highlights = ov.map(|o| o.highlights.clone()).unwrap_or_default();
            let cover_image = ov.and_then(|o| o.cover_image.clone());
            let cover_data_url = cover_image
                .as_deref()
                .and_then(|f| load_cover_data_url(covers_dir.as_deref(), f));

            let has_skill = bin.matched_skill_name.is_some();
            let (maturity_score, maturity_grade, maturity_factors) = score_maturity(
                "cli",
                0,
                bin.version.as_deref(),
                0,
                true,
                Some(75),
                has_skill,
                false,
                0,
                0,
                0,
                None,
                has_manual_pitch,
                highlights.len(),
            );
            let in_period = !is_all_time
                && bin
                    .mtime_ts
                    .map(|t| t >= min_sec && t <= max_sec)
                    .unwrap_or(false);

            if is_included {
                if let Some(ts) = bin.mtime_ts {
                    ship_log.push(ShipLogEvent {
                        id: format!("cli:{cmd_lower}"),
                        item_key: item_key.clone(),
                        item_title: title.clone(),
                        item_kind: "cli".to_string(),
                        category: category.clone(),
                        group_name: group_name.clone(),
                        date: unix_to_local_date(ts),
                        ts,
                        event_kind: "launch".to_string(),
                        version: bin.version.clone(),
                        title: format!("部署本地自研 CLI `{}`", bin.command),
                        detail: if pitch.is_empty() { None } else { Some(pitch.clone()) },
                        is_in_period: is_all_time || in_period,
                        milestone_id: None,
                    });
                }
            }

            let bin_parent = Path::new(&bin.path)
                .parent()
                .map(|p| p.to_string_lossy().into_owned());

            items.push(ShowcaseItem {
                item_key,
                item_kind: "cli".to_string(),
                project_id: None,
                cli_command: Some(bin.command.clone()),
                skill_name: bin.matched_skill_name.clone(),
                title,
                group_name,
                stage: None,
                value_tier: None,
                inclusion,
                auto_qualified: true,
                auto_qualify_reasons: vec!["本地自研 CLI".to_string()],
                is_included,
                is_flagship,
                is_non_work_group: non_work,
                category,
                inferred_category,
                category_overridden,
                pitch,
                auto_pitch,
                pitch_source,
                highlights,
                cover_image,
                cover_data_url,
                latest_version: bin.version.clone(),
                release_artifact_count: 0,
                artifacts: Vec::new(),
                has_companion_cli: true,
                companion_cli_command: Some(bin.command.clone()),
                companion_cli_maturity: None,
                paired_skill_name: bin.matched_skill_name.clone(),
                skill_count: if has_skill { 1 } else { 0 },
                github_url: None,
                delivery_dir_path: bin_parent,
                project_path: None,
                install_command: None,
                run_command: Some(format!("{} --help", bin.command)),
                maturity_score,
                maturity_grade,
                maturity_factors,
                total_commits: 0,
                lifetime_done_changes: 0,
                lifetime_progress: 0,
                period_commits: 0,
                period_completed_changes: 0,
                period_progress: 0,
                is_new_in_period: false,
                has_release_in_period: in_period,
                has_iteration_in_period: in_period,
                last_shipped_ts: bin.mtime_ts,
                first_seen_ts: bin.mtime_ts,
                tag_count: 0,
            });
        }
    }

    // 3. Build Standalone Global Skill Candidates & opted-in Skill showcase items
    let mut skill_candidates: Vec<StandaloneSkillCandidate> = Vec::new();
    let mut seen_skill_keys: HashSet<String> = HashSet::new();
    let user_home = dirs::home_dir();
    if let Some(assets) = &global_assets {
        for sk in assets {
            let sk_lower = sk.name.trim().to_lowercase();
            if !seen_skill_keys.insert(sk_lower.clone()) {
                continue;
            }
            let item_key = format!("skill:{sk_lower}");
            let ov = overrides.get(&item_key);
            let already_included = ov.map(|o| o.inclusion == "include").unwrap_or(false);
            let paired_with_project = paired_skill_names.contains(&sk_lower);
            let custom_tags = skill_custom_tags
                .get(&sk.name)
                .or_else(|| skill_custom_tags.get(&sk_lower))
                .cloned()
                .unwrap_or_default();
            let is_local_only = sk.repo.is_none();
            let resolved_skill_dir = resolve_skill_dir_path(user_home.as_deref(), &sk.directory);

            skill_candidates.push(StandaloneSkillCandidate {
                skill_name: sk.name.clone(),
                skill_path: resolved_skill_dir
                    .clone()
                    .unwrap_or_else(|| sk.directory.clone()),
                summary: sk.description.as_deref().and_then(clean_pitch),
                custom_tags,
                is_local_only,
                already_included,
                paired_with_project,
                engine_count: sk.enabled_engines.len(),
            });

            if already_included {
                let ov = ov.unwrap();
                let is_flagship = ov.is_flagship;
                let title = ov
                    .display_name_override
                    .clone()
                    .unwrap_or_else(|| sk.name.clone());
                let group_name = ov
                    .group_override
                    .clone()
                    .or_else(|| Some("AI Skills".to_string()));
                let non_work = is_non_work_group(&title, group_name.as_deref());
                let inferred_category = "skill".to_string();
                let (category, category_overridden) = match ov.category.as_deref() {
                    Some(c) => (c.to_string(), true),
                    None => (inferred_category.clone(), false),
                };
                let auto_pitch = sk.description.as_deref().and_then(clean_pitch);
                let (pitch, pitch_source, has_manual_pitch) = match ov.pitch.as_deref() {
                    Some(manual) if !manual.trim().is_empty() => {
                        (manual.trim().to_string(), "manual".to_string(), true)
                    }
                    _ => (
                        auto_pitch.clone().unwrap_or_default(),
                        if auto_pitch.is_some() { "skill_md" } else { "none" }.to_string(),
                        false,
                    ),
                };
                let cover_image = ov.cover_image.clone();
                let cover_data_url = cover_image
                    .as_deref()
                    .and_then(|f| load_cover_data_url(covers_dir.as_deref(), f));
                let skill_dir_for_fs = resolved_skill_dir
                    .as_deref()
                    .unwrap_or(sk.directory.as_str());
                let mtime_ts = fs::metadata(Path::new(skill_dir_for_fs).join("SKILL.md"))
                    .or_else(|_| fs::metadata(skill_dir_for_fs))
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs() as i64);
                let in_period = !is_all_time
                    && mtime_ts
                        .map(|t| t >= min_sec && t <= max_sec)
                        .unwrap_or(false);

                let (maturity_score, maturity_grade, maturity_factors) = score_maturity(
                    "skill",
                    0,
                    None,
                    0,
                    false,
                    None,
                    true,
                    sk.repo.is_some(),
                    0,
                    0,
                    0,
                    None,
                    has_manual_pitch,
                    ov.highlights.len(),
                );

                if let Some(ts) = mtime_ts.or_else(|| parse_rfc3339_ts(&ov.updated_at)) {
                    ship_log.push(ShipLogEvent {
                        id: format!("skill:{sk_lower}"),
                        item_key: item_key.clone(),
                        item_title: title.clone(),
                        item_kind: "skill".to_string(),
                        category: category.clone(),
                        group_name: group_name.clone(),
                        date: unix_to_local_date(ts),
                        ts,
                        event_kind: "launch".to_string(),
                        version: None,
                        title: format!("沉淀独立 AI Skill `{}`", sk.name),
                        detail: if pitch.is_empty() { None } else { Some(pitch.clone()) },
                        is_in_period: is_all_time || in_period,
                        milestone_id: None,
                    });
                }

                items.push(ShowcaseItem {
                    item_key,
                    item_kind: "skill".to_string(),
                    project_id: None,
                    cli_command: None,
                    skill_name: Some(sk.name.clone()),
                    title,
                    group_name,
                    stage: None,
                    value_tier: None,
                    inclusion: "include".to_string(),
                    auto_qualified: false,
                    auto_qualify_reasons: vec!["手动收录自研 Skill".to_string()],
                    is_included: true,
                    is_flagship,
                    is_non_work_group: non_work,
                    category,
                    inferred_category,
                    category_overridden,
                    pitch,
                    auto_pitch,
                    pitch_source,
                    highlights: ov.highlights.clone(),
                    cover_image,
                    cover_data_url,
                    latest_version: None,
                    release_artifact_count: 0,
                    artifacts: Vec::new(),
                    has_companion_cli: false,
                    companion_cli_command: None,
                    companion_cli_maturity: None,
                    paired_skill_name: Some(sk.name.clone()),
                    skill_count: 1,
                    github_url: sk.repo.as_ref().map(|r| {
                        if r.starts_with("http") {
                            r.clone()
                        } else {
                            format!("https://github.com/{r}")
                        }
                    }),
                    delivery_dir_path: resolved_skill_dir.clone(),
                    project_path: None,
                    install_command: None,
                    run_command: None,
                    maturity_score,
                    maturity_grade,
                    maturity_factors,
                    total_commits: 0,
                    lifetime_done_changes: 0,
                    lifetime_progress: 0,
                    period_commits: 0,
                    period_completed_changes: 0,
                    period_progress: 0,
                    is_new_in_period: false,
                    has_release_in_period: in_period,
                    has_iteration_in_period: in_period,
                    last_shipped_ts: mtime_ts,
                    first_seen_ts: mtime_ts,
                    tag_count: 0,
                });
            }
        }
    }
    // Sort skill candidates: local-only & already included first, then alpha
    skill_candidates.sort_by(|a, b| {
        b.already_included
            .cmp(&a.already_included)
            .then_with(|| b.is_local_only.cmp(&a.is_local_only))
            .then_with(|| a.paired_with_project.cmp(&b.paired_with_project))
            .then_with(|| a.skill_name.to_lowercase().cmp(&b.skill_name.to_lowercase()))
    });

    // 4. Append user-added manual milestones into Ship Log
    let item_lookup: HashMap<String, (&str, &str, &str, Option<&str>, bool)> = items
        .iter()
        .map(|it| {
            (
                it.item_key.clone(),
                (
                    it.title.as_str(),
                    it.item_kind.as_str(),
                    it.category.as_str(),
                    it.group_name.as_deref(),
                    it.is_included,
                ),
            )
        })
        .collect();

    for ms in manual_milestones {
        let Some((title, kind, cat, grp, included)) = item_lookup.get(&ms.item_key).copied() else {
            continue;
        };
        if !included {
            continue;
        }
        let ts = NaiveDate::parse_from_str(&ms.date, "%Y-%m-%d")
            .map(local_date_start_unix)
            .unwrap_or(0);
        ship_log.push(ShipLogEvent {
            id: format!("manual:{}", ms.id),
            item_key: ms.item_key,
            item_title: title.to_string(),
            item_kind: kind.to_string(),
            category: cat.to_string(),
            group_name: grp.map(|s| s.to_string()),
            date: ms.date,
            ts,
            event_kind: "manual".to_string(),
            version: ms.version,
            title: ms.title,
            detail: ms.detail,
            is_in_period: is_all_time || (ts >= min_sec && ts <= max_sec),
            milestone_id: Some(ms.id),
        });
    }

    // Sort items by: flagship DESC -> maturity_score DESC -> last_shipped_ts DESC -> title ASC
    items.sort_by(|a, b| {
        b.is_flagship
            .cmp(&a.is_flagship)
            .then_with(|| b.maturity_score.cmp(&a.maturity_score))
            .then_with(|| b.last_shipped_ts.cmp(&a.last_shipped_ts))
            .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
    });

    // Sort ship_log newest first
    ship_log.sort_by(|a, b| b.ts.cmp(&a.ts).then_with(|| a.id.cmp(&b.id)));

    // Compute summary metrics
    let mut by_category: BTreeMap<String, u32> = BTreeMap::new();
    let mut by_kind: BTreeMap<String, u32> = BTreeMap::new();
    let mut total_included = 0u32;
    let mut flagship_count = 0u32;
    let mut new_in_period_count = 0u32;
    let mut upgraded_in_period_count = 0u32;
    let mut excluded_count = 0u32;
    let mut candidate_count = 0u32;
    let mut with_artifact_count = 0u32;
    let mut with_cli_count = 0u32;
    let mut with_skill_count = 0u32;

    for it in &items {
        if it.is_included {
            total_included += 1;
            if it.is_flagship {
                flagship_count += 1;
            }
            if it.is_new_in_period {
                new_in_period_count += 1;
            } else if it.has_release_in_period || it.has_iteration_in_period {
                upgraded_in_period_count += 1;
            }
            if it.release_artifact_count > 0 {
                with_artifact_count += 1;
            }
            if it.has_companion_cli {
                with_cli_count += 1;
            }
            if it.skill_count > 0 {
                with_skill_count += 1;
            }
            *by_category.entry(it.category.clone()).or_insert(0) += 1;
            *by_kind.entry(it.item_kind.clone()).or_insert(0) += 1;
        } else if it.inclusion == "exclude" {
            excluded_count += 1;
        } else {
            candidate_count += 1;
        }
    }

    Ok(ShowcaseSnapshot {
        start_date,
        end_date,
        is_all_time,
        generated_at: Utc::now().to_rfc3339(),
        elapsed_ms: started.elapsed().as_millis() as u64,
        summary: ShowcaseSummary {
            total_included,
            flagship_count,
            new_in_period_count,
            upgraded_in_period_count,
            excluded_count,
            candidate_count,
            with_artifact_count,
            with_cli_count,
            with_skill_count,
            total_milestones: ship_log.len() as u32,
            by_category,
            by_kind,
        },
        items,
        ship_log,
        skill_candidates,
    })
}

/// Sanitized Markdown formatter shared by `aipm stats showcase --format markdown`.
pub fn format_showcase_markdown_cli(
    snap: &ShowcaseSnapshot,
    preset: &str,
    period_only: bool,
    include_github: bool,
) -> String {
    let work_only = preset.eq_ignore_ascii_case("work");
    let visible: Vec<&ShowcaseItem> = snap
        .items
        .iter()
        .filter(|it| it.is_included)
        .filter(|it| !work_only || !it.is_non_work_group)
        .filter(|it| {
            !period_only
                || snap.is_all_time
                || it.is_new_in_period
                || it.has_release_in_period
                || it.has_iteration_in_period
        })
        .collect();

    let title = if work_only {
        "个人工具与交付成果清单（职场汇报版）"
    } else {
        "个人工具与作品成果墙"
    };
    let mut lines = vec![
        format!("# {title}"),
        String::new(),
        format!(
            "- 收录成果：**{}** 项 · 含安装包 **{}** 项 · 伴生 CLI **{}** 项 · 配套 Skill **{}** 项",
            visible.len(),
            visible.iter().filter(|i| i.release_artifact_count > 0).count(),
            visible.iter().filter(|i| i.has_companion_cli).count(),
            visible.iter().filter(|i| i.skill_count > 0).count(),
        ),
        "- 脱敏口径：已自动剥离本地磁盘路径、Token 算力费用与内部待改流水".to_string(),
        String::new(),
    ];

    for it in visible {
        let mut badges = vec![showcase_category_label(&it.category).to_string()];
        if let Some(v) = &it.latest_version {
            badges.push(v.clone());
        }
        if it.release_artifact_count > 0 {
            badges.push("安装包".to_string());
        }
        if it.has_companion_cli {
            badges.push("CLI".to_string());
        }
        if it.skill_count > 0 {
            badges.push("Skill".to_string());
        }
        let flagship_mark = if it.is_flagship { "★ " } else { "" };
        lines.push(format!(
            "### {}{}（{}）",
            flagship_mark,
            it.title,
            badges.join(" · ")
        ));
        if !it.pitch.is_empty() {
            lines.push(format!("> {}", it.pitch));
        }
        if !it.highlights.is_empty() {
            lines.push(format!("- 亮点：{}", it.highlights.join(" / ")));
        }
        if include_github {
            if let Some(url) = &it.github_url {
                lines.push(format!("- 仓库：{url}"));
            }
        }
        lines.push(String::new());
    }
    lines.join("\n").trim_end().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{AddShowcaseMilestoneInput, UpsertShowcaseOverrideInput};

    #[test]
    fn test_base64_roundtrip() {
        let samples: [&[u8]; 5] = [b"", b"a", b"ab", b"abc", b"hello showcase cover png!"];
        for s in samples {
            let enc = base64_encode(s);
            let dec = base64_decode(&enc).unwrap();
            assert_eq!(dec, s);
        }
    }

    #[test]
    fn test_readme_pitch_extraction_skips_headings_and_badges() {
        let md = r#"# My Awesome Tool

[![CI](https://example.com/badge.svg)](https://example.com)

> **一款零依赖的本地审计底稿自动复核工具**，支持一键批量生成 [Excel报告](https://example.com)。

## 安装
"#;
        let pitch = extract_readme_pitch(md).unwrap();
        assert!(pitch.contains("一款零依赖的本地审计底稿自动复核工具"));
        assert!(pitch.contains("Excel报告"));
        assert!(!pitch.contains("https://example.com"));
    }

    #[test]
    fn test_showcase_override_milestones_and_backup_roundtrip() {
        let db = Database::open_in_memory().unwrap();
        let proj = db
            .upsert_discovered_project("E:/code/demo-tool", true)
            .unwrap();
        let key = format!("project:{}", proj.id);

        let ov = db
            .upsert_showcase_override(UpsertShowcaseOverrideInput {
                item_key: key.clone(),
                item_kind: "project".to_string(),
                inclusion: Some("include".to_string()),
                is_flagship: Some(true),
                category: Some(Some("desktop".to_string())),
                pitch: Some(Some("一键整理报销发票并自动防重".to_string())),
                highlights: Some(vec!["每周省 2 小时".to_string(), "支持 CLI 联动".to_string()]),
                display_name_override: None,
                group_override: None,
            })
            .unwrap();
        assert_eq!(ov.inclusion, "include");
        assert!(ov.is_flagship);
        assert_eq!(ov.category.as_deref(), Some("desktop"));
        assert_eq!(ov.highlights.len(), 2);

        let ms = db
            .add_showcase_milestone(AddShowcaseMilestoneInput {
                item_key: key.clone(),
                date: "2026-12-01".to_string(),
                version: Some("v2.0".to_string()),
                title: "全组正式推广上线".to_string(),
                detail: Some("覆盖 15 位同事日常报销".to_string()),
            })
            .unwrap();
        assert_eq!(ms.title, "全组正式推广上线");

        // Backup roundtrip preserves showcase overrides and milestones
        let backup = db.export_backup().unwrap();
        assert_eq!(backup.showcase_overrides.len(), 1);
        assert_eq!(backup.showcase_milestones.len(), 1);

        let db2 = Database::open_in_memory().unwrap();
        db2.import_backup(backup).unwrap();
        assert_eq!(db2.list_showcase_overrides().unwrap().len(), 1);
        assert_eq!(db2.list_showcase_milestones().unwrap().len(), 1);

        // Compute snapshot on in-memory DB
        let snap = compute_showcase_snapshot(&db2, &ShowcaseRequest::default()).unwrap();
        assert_eq!(snap.summary.total_included, 1);
        assert_eq!(snap.summary.flagship_count, 1);
        assert_eq!(snap.items[0].pitch, "一键整理报销发票并自动防重");
        assert!(snap.ship_log.iter().any(|e| e.event_kind == "manual" && e.title == "全组正式推广上线"));

        db2.delete_showcase_milestone(&ms.id).unwrap();
        assert!(db2.list_showcase_milestones().unwrap().is_empty());

        // All-time snapshot keeps items even if CLI `--period-only` is passed
        let all_time_snap = compute_showcase_snapshot(
            &db2,
            &ShowcaseRequest {
                days: Some(0),
                start_date: Some("all".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(all_time_snap.is_all_time);
        let md = format_showcase_markdown_cli(&all_time_snap, "portfolio", true, false);
        assert!(md.contains("demo-tool"));
    }

    #[test]
    fn test_resolve_skill_dir_path_resolves_relative_cc_switch_name() {
        let dir = tempfile::tempdir().unwrap();
        let skill_dir = dir.path().join(".cc-switch").join("skills").join("audit-expert");
        fs::create_dir_all(&skill_dir).unwrap();
        let resolved = resolve_skill_dir_path(Some(dir.path()), "audit-expert");
        assert_eq!(resolved, Some(normalize_showcase_path(&skill_dir)));
        assert_eq!(resolve_skill_dir_path(Some(dir.path()), "missing-skill"), None);
    }
}

#[test]
fn showcase_probe_survives_reopen_and_manifest_change() {
    let dir=tempfile::tempdir().unwrap();
    let path=dir.path().join("probe.db");
    let pkg=dir.path().join("package.json");
    fs::write(&pkg,r#"{"description":"first project description"}"#).unwrap();
    let db=Database::open(&path).unwrap();
    let p=db.upsert_discovered_project(&dir.path().to_string_lossy(),true).unwrap();
    let views=scanner::load_projects_snapshot(&db).unwrap();
    let pv=views.iter().find(|v|v.project.id==p.id).unwrap();
    let (sha,stamp)=probe_key(pv);
    let probe=ProjectProbeResult { inferred_category:"cli".into(),auto_pitch:extract_project_auto_pitch(dir.path(),"").0,
        pitch_source:"package_json".into(),local_skill_count:1,tags:vec![GitTagInfo{name:"v1".into(),semver_key:None,ts:42,subject:"release".into()}]};
    persist_probes(&db,&HashMap::from([(p.id.clone(),(sha,stamp.clone(),probe.clone()))])).unwrap();
    drop(db);
    let db=Database::open(&path).unwrap();
    assert_eq!(load_probes(&db)[&p.id].2,probe);
    fs::write(pkg,r#"{"description":"second description with different size"}"#).unwrap();
    assert_ne!(probe_key(pv).1,stamp);
}
