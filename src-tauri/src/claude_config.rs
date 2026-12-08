use crate::models::{
    BehaviorLayerSnapshot, ClaudeActivitySummary, ClaudeSessionInfo, ClaudeTrustAuditItem,
    ClaudeTrustFixReport, ClaudeTrustOverview, ContextBudgetSummary, HookRuleView,
    InstructionFileView, McpServerView, MemoryFileInfo, PluginItemView, ProjectAiProfile,
    ProjectBehaviorProfile, ProjectDocsAndMemory, ProjectMcpServerInput, SelfMcpStatus,
    SettingsFileSummary, SkillItemInfo, SkillOverrideUpdate, UpdateBehaviorSettingsInput,
    WorkflowItemView, normalize_display_path, path_key,
};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;

pub(crate) fn home_dir() -> Option<PathBuf> {
    dirs::home_dir()
}

pub(crate) fn claude_json_path() -> Option<PathBuf> {
    Some(home_dir()?.join(".claude.json"))
}

pub(crate) fn global_skills_dir() -> Option<PathBuf> {
    Some(home_dir()?.join(".claude").join("skills"))
}

fn claude_projects_dir() -> Option<PathBuf> {
    Some(home_dir()?.join(".claude").join("projects"))
}

pub(crate) fn estimate_text_tokens(text: &str) -> u64 {
    let mut cjk = 0u64;
    let mut other = 0u64;
    for ch in text.chars() {
        if ('\u{4E00}'..='\u{9FFF}').contains(&ch)
            || ('\u{3400}'..='\u{4DBF}').contains(&ch)
            || ('\u{3000}'..='\u{303F}').contains(&ch)
            || ('\u{FF00}'..='\u{FFEF}').contains(&ch)
        {
            cjk += 1;
        } else {
            other += 1;
        }
    }
    // Approximate tokenizer density: ~0.75 tokens per CJK char, ~0.27 tokens per ASCII/Latin char.
    ((cjk * 75 + other * 27) + 99) / 100
}

pub(crate) fn estimate_skill_tokens_for_mode(name: &str, description: &str, mode: &str) -> u64 {
    match mode {
        "off" | "user-invocable-only" => 0,
        "name-only" => estimate_text_tokens(name) + 4,
        _ => estimate_text_tokens(name) + estimate_text_tokens(description) + 6,
    }
}

pub(crate) fn classify_skill_category(name: &str, dir_name: &str, description: &str) -> &'static str {
    let text = format!(
        "{} {} {}",
        name.to_lowercase(),
        dir_name.to_lowercase(),
        description.to_lowercase()
    );
    let has_any = |keys: &[&str]| keys.iter().any(|k| text.contains(k));

    if has_any(&[
        "audit", "ipo", "审计", "准则", "证监会", "问询", "底稿", "现金流", "会计", "监管处罚",
        "财报", "财务", "tax", "陈奕蔚",
    ]) {
        "audit"
    } else if has_any(&[
        "valuation", "估值", "股票", "a股", "基金", "期货", "行业深度", "企查查", "见微", "公告",
        "finance", "dcf",
    ]) {
        "finance"
    } else if has_any(&[
        "ppt", "pptx", "xlsx", "docx", "pdf", "officecli", "中汇", "spreadsheet", "excel",
        "word", "表格",
    ]) {
        "office"
    } else if has_any(&[
        "video", "image", "canvas", "libtv", "dreamina", "即梦", "blender", "music", "gflow",
        "comfy", "海报", "视觉", "短剧", "分镜", "design", "dataviz", "archify", "game-tuning",
        "novel", "小说",
    ]) {
        "media"
    } else if has_any(&[
        "perspective", "思维", "女娲", "nuwa", "book2skill", "拆书", "humanizer", "记忆",
        "course-generator", "课程", "马斯克", "naval", "logic-equation",
    ]) {
        "thinking"
    } else if has_any(&[
        "obsidian", "ima-skill", "知识库", "笔记", "summarize", "defuddle", "agent-reach",
        "search-engine", "research", "handoff",
    ]) {
        "notes"
    } else if has_any(&[
        "code", "tdd", "bug", "debug", "git", "merge", "pr", "spec", "openspec", "workflow",
        "skill", "plugin", "claude", "api", "reverse-engineer", "planning", "prototype",
        "grilling", "grill", "cli", "browser", "frontend", "simplify", "permission", "hook",
        "keybinding", "cache-hit",
    ]) {
        "dev"
    } else {
        "other"
    }
}

pub(crate) fn estimate_mcp_always_on_tokens(name: &str, group: &str) -> u64 {
    let lower = name.to_lowercase();
    if lower == "rea" {
        1800
    } else if lower.contains("qcc-executive") || lower.contains("qcc-risk") || lower.contains("qcc-operation") {
        1100
    } else if lower.contains("qcc-history") || lower.contains("qcc-ipr") || lower.contains("qcc-company") {
        750
    } else if group == "qcc" {
        450
    } else if group == "finance" {
        650
    } else if lower.contains("libtv") || lower.contains("comfy") || lower.contains("dida") {
        750
    } else if lower.contains("github") {
        600
    } else {
        260
    }
}

#[derive(Debug, Clone, Default)]
pub(crate) struct PluginCatalogEntryStats {
    pub always_on_tokens: Option<u64>,
    pub on_invoke_tokens: Option<u64>,
    pub skills_count: usize,
    pub commands_count: usize,
    pub agents_count: usize,
    pub skill_names: Vec<String>,
    pub command_names: Vec<String>,
    pub agent_names: Vec<String>,
}

fn extract_component_names(comp: &Map<String, Value>, key: &str) -> Vec<String> {
    comp.get(key)
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    item.as_str()
                        .map(|s| s.to_string())
                        .or_else(|| {
                            item.get("name")
                                .and_then(|n| n.as_str())
                                .map(|s| s.to_string())
                        })
                })
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn load_plugin_catalog_stats(
    home_claude: Option<&Path>,
) -> HashMap<String, PluginCatalogEntryStats> {
    let mut map = HashMap::new();
    let Some(hc) = home_claude else {
        return map;
    };
    let cache_path = hc.join("plugins").join("plugin-catalog-cache.json");
    let Some(root) = read_json_object(&cache_path) else {
        return map;
    };
    let Some(plugins_obj) = root
        .get("catalog")
        .and_then(|c| c.get("plugins"))
        .and_then(|p| p.as_object())
    else {
        return map;
    };
    for (plugin_id, val) in plugins_obj {
        let mut stats = PluginCatalogEntryStats::default();
        if let Some(tokens_obj) = val.get("tokens").and_then(|t| t.as_object()) {
            let chosen = tokens_obj.values().find_map(|m| m.as_object());
            if let Some(m) = chosen {
                stats.always_on_tokens = m.get("always_on").and_then(|v| v.as_u64());
                stats.on_invoke_tokens = m.get("on_invoke").and_then(|v| v.as_u64());
            }
        }
        if let Some(comp) = val.get("components").and_then(|c| c.as_object()) {
            stats.skill_names = extract_component_names(comp, "skills");
            stats.command_names = extract_component_names(comp, "commands");
            stats.agent_names = extract_component_names(comp, "agents");
            stats.skills_count = stats.skill_names.len();
            stats.commands_count = stats.command_names.len();
            stats.agents_count = stats.agent_names.len();
        }
        map.insert(plugin_id.clone(), stats);
    }
    map
}

pub(crate) fn read_skill_overrides_map(obj: &Map<String, Value>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Some(ov) = obj.get("skillOverrides").and_then(|v| v.as_object()) {
        for (k, v) in ov {
            if let Some(s) = v.as_str() {
                let norm = s.trim();
                if matches!(norm, "on" | "name-only" | "user-invocable-only" | "off") {
                    map.insert(k.clone(), norm.to_string());
                }
            }
        }
    }
    map
}

pub(crate) fn compute_context_budget(
    global_skills: &[SkillItemInfo],
    project_skills: &[SkillItemInfo],
    plugins: &[PluginItemView],
    global_mcps: &[McpServerView],
    local_project_mcps: &[McpServerView],
    project_mcps: &[McpServerView],
) -> ContextBudgetSummary {
    let mut skills_tokens = 0u64;
    let mut baseline_skills_tokens = 0u64;
    let mut overridden_global_skill_count = 0usize;

    for s in global_skills {
        let base = estimate_skill_tokens_for_mode(&s.name, &s.description, "on");
        baseline_skills_tokens += base;
        skills_tokens += estimate_skill_tokens_for_mode(&s.name, &s.description, &s.effective_mode);
        if s.effective_source == "local" || s.effective_source == "shared" {
            overridden_global_skill_count += 1;
        }
    }
    for s in project_skills {
        let tok = estimate_skill_tokens_for_mode(&s.name, &s.description, &s.effective_mode);
        skills_tokens += tok;
        baseline_skills_tokens += tok;
    }

    let mut plugins_tokens = 0u64;
    let mut baseline_plugins_tokens = 0u64;
    for p in plugins {
        let est = p.always_on_tokens.unwrap_or(if p.installed { 350 } else { 0 });
        if p.effective_enabled {
            plugins_tokens += est;
        }
        if p.global_enabled.unwrap_or(false) {
            baseline_plugins_tokens += est;
        }
    }

    let mut mcp_tokens = 0u64;
    let mut baseline_mcp_tokens = 0u64;
    let mut disabled_global_mcp_count = 0usize;
    for m in global_mcps {
        baseline_mcp_tokens += m.estimated_always_on_tokens;
        if m.enabled {
            mcp_tokens += m.estimated_always_on_tokens;
        } else {
            disabled_global_mcp_count += 1;
        }
    }
    for m in local_project_mcps {
        if m.enabled {
            mcp_tokens += m.estimated_always_on_tokens;
        }
    }
    for m in project_mcps {
        baseline_mcp_tokens += m.estimated_always_on_tokens;
        if m.enabled {
            mcp_tokens += m.estimated_always_on_tokens;
        }
    }

    let total_tokens = skills_tokens + plugins_tokens + mcp_tokens;
    let baseline_total_tokens = baseline_skills_tokens + baseline_plugins_tokens + baseline_mcp_tokens;
    let saved_tokens = baseline_total_tokens.saturating_sub(total_tokens);

    ContextBudgetSummary {
        skills_tokens,
        plugins_tokens,
        mcp_tokens,
        total_tokens,
        baseline_total_tokens,
        saved_tokens,
        overridden_global_skill_count,
        disabled_global_mcp_count,
    }
}

fn file_mtime_secs(path: &Path) -> Option<i64> {
    fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_secs() as i64)
}

fn to_forward_slash_path(raw: &str) -> String {
    normalize_display_path(raw).replace('\\', "/")
}

/// Canonical `~/.claude.json` `projects` key format on Windows:
/// uppercase drive letter + forward slashes + no trailing slash (except drive root `E:/`).
pub fn canonical_claude_project_key(raw: &str) -> String {
    let mut s = normalize_display_path(raw).replace('\\', "/");
    while s.len() > 3 && s.ends_with('/') {
        s.pop();
    }
    let bytes = s.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_lowercase() && bytes[1] == b':' {
        let upper = (bytes[0] as char).to_ascii_uppercase();
        let rest = &s[1..];
        return format!("{upper}{rest}");
    }
    s
}

static CLAUDE_JSON_TRUST_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn trust_write_lock() -> &'static Mutex<()> {
    CLAUDE_JSON_TRUST_LOCK.get_or_init(|| Mutex::new(()))
}

fn evaluate_path_trust(
    projects_obj: Option<&Map<String, Value>>,
    raw_path: &str,
) -> (bool, bool) {
    let target_key = path_key(raw_path);
    if target_key.is_empty() {
        return (false, false);
    }
    let canonical = canonical_claude_project_key(raw_path);
    let Some(map) = projects_obj else {
        return (false, false);
    };

    let mut matched_count = 0usize;
    let mut any_true = false;
    let mut any_not_true = false;
    let mut canonical_is_true = false;

    for (k, v) in map {
        if path_key(k) == target_key {
            matched_count += 1;
            let is_t = v
                .get("hasTrustDialogAccepted")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if is_t {
                any_true = true;
                if k == &canonical {
                    canonical_is_true = true;
                }
            } else {
                any_not_true = true;
            }
        }
    }

    let has_case_conflict = matched_count > 1 && any_not_true;
    let trusted = canonical_is_true && !any_not_true && any_true;
    (trusted, has_case_conflict)
}

/// Inspect trust status across managed projects, configured scan roots, and unmanaged
/// external directories seen in `~/.claude/jobs/` sessions.
pub fn inspect_claude_trust_at(
    claude_json: &Path,
    managed_projects: &[(String, String)], // (path, label)
    scan_roots: &[String],
    agent_cwds: &[(String, usize)], // (cwd, visible_session_count)
) -> ClaudeTrustOverview {
    let claude_json_exists = claude_json.is_file();
    let root_val: Option<Value> = if claude_json_exists {
        fs::read_to_string(claude_json)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
    } else {
        None
    };
    let projects_obj = root_val
        .as_ref()
        .and_then(|v| v.get("projects"))
        .and_then(Value::as_object);

    let mut session_count_by_key: HashMap<String, usize> = HashMap::new();
    for (cwd, cnt) in agent_cwds {
        let k = path_key(cwd);
        if !k.is_empty() {
            *session_count_by_key.entry(k).or_insert(0) += *cnt;
        }
    }

    let mut seen_keys: HashSet<String> = HashSet::new();
    let mut untrusted_managed_items: Vec<ClaudeTrustAuditItem> = Vec::new();
    let mut case_conflict_count = 0usize;
    let mut total_managed = 0usize;

    // 1. Managed projects
    for (path, label) in managed_projects {
        let k = path_key(path);
        if k.is_empty() || !seen_keys.insert(k.clone()) {
            continue;
        }
        total_managed += 1;
        let (trusted, has_case_conflict) = evaluate_path_trust(projects_obj, path);
        if has_case_conflict {
            case_conflict_count += 1;
        }
        if !trusted {
            untrusted_managed_items.push(ClaudeTrustAuditItem {
                path: normalize_display_path(path),
                label: label.clone(),
                source: "managed_project".to_string(),
                trusted,
                has_case_conflict,
                session_count: session_count_by_key.get(&k).copied().unwrap_or(0),
            });
        }
    }

    // 2. Scan roots
    for root in scan_roots {
        let k = path_key(root);
        if k.is_empty() || !seen_keys.insert(k.clone()) {
            continue;
        }
        total_managed += 1;
        let (trusted, has_case_conflict) = evaluate_path_trust(projects_obj, root);
        if has_case_conflict {
            case_conflict_count += 1;
        }
        if !trusted {
            let label = Path::new(root)
                .file_name()
                .and_then(|s| s.to_str())
                .map(|s| format!("扫描根目录: {s}"))
                .unwrap_or_else(|| format!("扫描根目录: {root}"));
            untrusted_managed_items.push(ClaudeTrustAuditItem {
                path: normalize_display_path(root),
                label,
                source: "scan_root".to_string(),
                trusted,
                has_case_conflict,
                session_count: session_count_by_key.get(&k).copied().unwrap_or(0),
            });
        }
    }

    // 3. External unmanaged Agent View directories (never auto-trusted; user must explicitly confirm)
    let mut untrusted_external_items: Vec<ClaudeTrustAuditItem> = Vec::new();
    let mut seen_ext: HashSet<String> = HashSet::new();
    for (cwd, cnt) in agent_cwds {
        let k = path_key(cwd);
        if k.is_empty() || seen_keys.contains(&k) || !seen_ext.insert(k.clone()) {
            continue;
        }
        let (trusted, has_case_conflict) = evaluate_path_trust(projects_obj, cwd);
        if has_case_conflict {
            case_conflict_count += 1;
        }
        if !trusted {
            let label = Path::new(cwd)
                .file_name()
                .and_then(|s| s.to_str())
                .map(str::to_string)
                .unwrap_or_else(|| normalize_display_path(cwd));
            untrusted_external_items.push(ClaudeTrustAuditItem {
                path: normalize_display_path(cwd),
                label,
                source: "external_agent_dir".to_string(),
                trusted,
                has_case_conflict,
                session_count: *cnt,
            });
        }
    }

    untrusted_managed_items.sort_by(|a, b| {
        b.session_count
            .cmp(&a.session_count)
            .then_with(|| b.has_case_conflict.cmp(&a.has_case_conflict))
            .then_with(|| a.label.cmp(&b.label))
    });
    untrusted_external_items.sort_by(|a, b| {
        b.session_count
            .cmp(&a.session_count)
            .then_with(|| a.label.cmp(&b.label))
    });

    ClaudeTrustOverview {
        claude_json_exists,
        total_managed,
        untrusted_managed_count: untrusted_managed_items.len(),
        case_conflict_count,
        untrusted_external_count: untrusted_external_items.len(),
        untrusted_managed_items,
        untrusted_external_items,
    }
}

/// Atomically mark all given directories as trusted (`hasTrustDialogAccepted: true`) in `~/.claude.json`.
/// Zero data loss: preserves every existing sibling key/field and syncs all case-variant keys to `true`
/// while ensuring the canonical uppercase-drive forward-slash key exists.
pub fn trust_claude_directories_at(
    claude_json: &Path,
    paths: &[String],
) -> Result<ClaudeTrustFixReport, String> {
    let _lock = trust_write_lock()
        .lock()
        .map_err(|_| "获取 ~/.claude.json 写入锁失败".to_string())?;

    let mut clean_paths: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for raw in paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let k = path_key(trimmed);
        if !k.is_empty() && seen.insert(k) {
            clean_paths.push(normalize_display_path(trimmed));
        }
    }
    if clean_paths.is_empty() {
        return Ok(ClaudeTrustFixReport {
            updated_paths: 0,
            fixed_case_conflicts: 0,
            message: "没有需要信任的目录".to_string(),
        });
    }

    let mut root: Value = if claude_json.exists() {
        let raw = fs::read_to_string(claude_json)
            .map_err(|e| format!("读取 ~/.claude.json 失败: {e}"))?;
        serde_json::from_str(&raw)
            .map_err(|e| format!("~/.claude.json JSON 格式异常，已中止写入以防损坏: {e}"))?
    } else {
        Value::Object(Map::new())
    };

    let root_obj = root
        .as_object_mut()
        .ok_or_else(|| "~/.claude.json 根节点不是 JSON 对象".to_string())?;
    let projects_val = root_obj
        .entry("projects".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let projects_obj = projects_val
        .as_object_mut()
        .ok_or_else(|| "~/.claude.json 中的 projects 字段不是对象".to_string())?;

    let mut updated_paths = 0usize;
    let mut fixed_case_conflicts = 0usize;
    let mut any_file_change = false;

    for target in &clean_paths {
        let target_key = path_key(target);
        let canonical = canonical_claude_project_key(target);

        let matching_keys: Vec<String> = projects_obj
            .keys()
            .filter(|k| path_key(k) == target_key)
            .cloned()
            .collect();

        let had_conflict = matching_keys.len() > 1
            && matching_keys.iter().any(|k| {
                projects_obj
                    .get(k)
                    .and_then(|v| v.get("hasTrustDialogAccepted"))
                    .and_then(Value::as_bool)
                    != Some(true)
            });

        let mut path_changed = false;
        for k in &matching_keys {
            if let Some(entry_obj) = projects_obj.get_mut(k).and_then(Value::as_object_mut) {
                if entry_obj.get("hasTrustDialogAccepted").and_then(Value::as_bool) != Some(true) {
                    entry_obj.insert("hasTrustDialogAccepted".to_string(), Value::Bool(true));
                    path_changed = true;
                }
            }
        }

        if !matching_keys.iter().any(|k| k == &canonical) {
            let mut entry = Map::new();
            entry.insert("hasTrustDialogAccepted".to_string(), Value::Bool(true));
            projects_obj.insert(canonical, Value::Object(entry));
            path_changed = true;
        }

        if path_changed {
            any_file_change = true;
            updated_paths += 1;
            if had_conflict {
                fixed_case_conflicts += 1;
            }
        }
    }

    if any_file_change {
        write_json_atomically_with_backup(claude_json, &root, ".ai-pm.bak")?;
    }

    let message = if updated_paths == 0 {
        "所选目录均已处于 Claude 信任状态，无需重复修改".to_string()
    } else if fixed_case_conflicts > 0 {
        format!(
            "已将 {updated_paths} 个目录设为 Claude 信任状态（并同步修复 {fixed_case_conflicts} 处盘符大小写冲突）"
        )
    } else {
        format!("已将 {updated_paths} 个目录设为 Claude 信任状态")
    };

    Ok(ClaudeTrustFixReport {
        updated_paths,
        fixed_case_conflicts,
        message,
    })
}

pub fn trust_claude_directories(paths: &[String]) -> Result<ClaudeTrustFixReport, String> {
    let cj_path = claude_json_path().ok_or_else(|| "无法定位 ~/.claude.json".to_string())?;
    trust_claude_directories_at(&cj_path, paths)
}

/// Fast, idempotent helper for auto pre-trusting managed projects on create/import/launch.
/// Does a read-only check first so already-trusted directories never trigger disk writes.
pub fn ensure_claude_directory_trusted_quietly(project_path: &str) {
    let Some(cj_path) = claude_json_path() else {
        return;
    };
    if let Ok(raw) = fs::read_to_string(&cj_path) {
        if let Ok(root) = serde_json::from_str::<Value>(&raw) {
            let projects_obj = root.get("projects").and_then(Value::as_object);
            let (trusted, has_conflict) = evaluate_path_trust(projects_obj, project_path);
            if trusted && !has_conflict {
                return;
            }
        }
    }
    let _ = trust_claude_directories_at(&cj_path, &[project_path.to_string()]);
}

#[derive(Debug, Default)]
struct MarkdownFrontmatter {
    name: Option<String>,
    description: Option<String>,
    model: Option<String>,
    tools: Option<String>,
    paths: Option<String>,
}

fn parse_markdown_frontmatter_rich(content: &str) -> MarkdownFrontmatter {
    let mut fm = MarkdownFrontmatter::default();
    let mut lines = content.lines();
    let Some(first) = lines.next() else {
        return fm;
    };
    if first.trim() != "---" {
        return fm;
    }

    let mut active_block: Option<&'static str> = None;
    let mut paths_list: Vec<String> = Vec::new();
    let mut tools_list: Vec<String> = Vec::new();

    for line in lines {
        let trimmed = line.trim();
        if trimmed == "---" {
            break;
        }
        if let Some(block) = active_block {
            if line.starts_with(' ') || line.starts_with('\t') {
                if !trimmed.is_empty() {
                    match block {
                        "description" => {
                            let cur = fm.description.get_or_insert_with(String::new);
                            if !cur.is_empty() {
                                cur.push(' ');
                            }
                            cur.push_str(trimmed);
                        }
                        "paths" => {
                            let item = trimmed
                                .trim_start_matches('-')
                                .trim()
                                .trim_matches('"')
                                .trim_matches('\'');
                            if !item.is_empty() {
                                paths_list.push(item.to_string());
                            }
                        }
                        "tools" => {
                            let item = trimmed
                                .trim_start_matches('-')
                                .trim()
                                .trim_matches('"')
                                .trim_matches('\'');
                            if !item.is_empty() {
                                tools_list.push(item.to_string());
                            }
                        }
                        _ => {}
                    }
                }
                continue;
            } else {
                active_block = None;
            }
        }

        if let Some(rest) = trimmed.strip_prefix("name:") {
            let val = rest.trim().trim_matches('"').trim_matches('\'').to_string();
            if !val.is_empty() {
                fm.name = Some(val);
            }
        } else if let Some(rest) = trimmed.strip_prefix("description:") {
            let val = rest.trim().trim_matches('"').trim_matches('\'');
            if val == "|" || val == ">" || val == "|-" || val == ">-" || val.is_empty() {
                active_block = Some("description");
            } else {
                fm.description = Some(val.to_string());
                active_block = Some("description");
            }
        } else if let Some(rest) = trimmed.strip_prefix("model:") {
            let val = rest.trim().trim_matches('"').trim_matches('\'').to_string();
            if !val.is_empty() {
                fm.model = Some(val);
            }
        } else if let Some(rest) = trimmed.strip_prefix("tools:") {
            let val = rest.trim();
            if val.is_empty() {
                active_block = Some("tools");
            } else {
                let cleaned = val
                    .trim_start_matches('[')
                    .trim_end_matches(']')
                    .split(',')
                    .map(|s| s.trim().trim_matches('"').trim_matches('\''))
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join(", ");
                if !cleaned.is_empty() {
                    fm.tools = Some(cleaned);
                }
            }
        } else if let Some(rest) = trimmed.strip_prefix("paths:") {
            let val = rest.trim();
            if val.is_empty() {
                active_block = Some("paths");
            } else {
                let cleaned = val
                    .trim_start_matches('[')
                    .trim_end_matches(']')
                    .split(',')
                    .map(|s| s.trim().trim_matches('"').trim_matches('\''))
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join(", ");
                if !cleaned.is_empty() {
                    fm.paths = Some(cleaned);
                }
            }
        }
    }

    if fm.paths.is_none() && !paths_list.is_empty() {
        fm.paths = Some(paths_list.join(", "));
    }
    if fm.tools.is_none() && !tools_list.is_empty() {
        fm.tools = Some(tools_list.join(", "));
    }

    fm
}

/// Parse simple YAML frontmatter (`name:` and `description:`) from a SKILL.md or command .md file.
pub fn parse_markdown_frontmatter(content: &str) -> (Option<String>, Option<String>) {
    let fm = parse_markdown_frontmatter_rich(content);
    (fm.name, fm.description)
}

pub(crate) fn read_skills_in_dir(skills_root: &Path, scope: &str) -> Vec<SkillItemInfo> {
    let Ok(entries) = fs::read_dir(skills_root) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        let Some(dir_name) = p.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if dir_name.starts_with('.') {
            continue;
        }
        let skill_md = p.join("SKILL.md");
        if !skill_md.is_file() {
            continue;
        }
        let raw = fs::read_to_string(&skill_md).unwrap_or_default();
        let fm = parse_markdown_frontmatter_rich(&raw);
        let desc = fm.description.unwrap_or_default();
        let short_desc: String = desc.chars().take(180).collect();
        let display_name = fm.name.unwrap_or_else(|| dir_name.to_string());
        let auto_category = classify_skill_category(&display_name, dir_name, &desc).to_string();
        let estimated_always_on_tokens = estimate_skill_tokens_for_mode(&display_name, &desc, "on");
        out.push(SkillItemInfo {
            name: display_name,
            dir_name: dir_name.to_string(),
            description: short_desc,
            kind: "skill".to_string(),
            entry_path: skill_md.to_string_lossy().to_string(),
            scope: scope.to_string(),
            model: fm.model,
            tools: fm.tools,
            auto_category,
            custom_tags: Vec::new(),
            estimated_always_on_tokens,
            global_override: None,
            shared_override: None,
            local_override: None,
            effective_mode: "on".to_string(),
            effective_source: "default".to_string(),
            provenance: None,
            local_git_excluded: false,
        });
    }
    out.sort_by_key(|a| a.dir_name.to_lowercase());
    out
}

fn collect_md_items_in_dir(
    dir: &Path,
    kind: &str,
    scope: &str,
    prefix: &str,
    depth: usize,
    out: &mut Vec<SkillItemInfo>,
) {
    if depth > 2 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    paths.sort();
    for p in paths {
        let Some(fname) = p.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if fname.starts_with('.') {
            continue;
        }
        if p.is_dir() {
            let next_prefix = if prefix.is_empty() {
                fname.to_string()
            } else {
                format!("{prefix}:{fname}")
            };
            collect_md_items_in_dir(&p, kind, scope, &next_prefix, depth + 1, out);
        } else if p
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("md"))
            .unwrap_or(false)
        {
            let stem = p
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(fname)
                .to_string();
            let full_name = if prefix.is_empty() {
                stem.clone()
            } else {
                format!("{prefix}:{stem}")
            };
            let raw = fs::read_to_string(&p).unwrap_or_default();
            let fm = parse_markdown_frontmatter_rich(&raw);
            let desc: String = fm.description.unwrap_or_default().chars().take(160).collect();
            let display_name = fm.name.unwrap_or_else(|| full_name.clone());
            let auto_category = classify_skill_category(&display_name, &full_name, &desc).to_string();
            let estimated_always_on_tokens = estimate_skill_tokens_for_mode(&display_name, &desc, "on");
            out.push(SkillItemInfo {
                name: display_name,
                dir_name: full_name,
                description: desc,
                kind: kind.to_string(),
                entry_path: p.to_string_lossy().to_string(),
                scope: scope.to_string(),
                model: fm.model,
                tools: fm.tools,
                auto_category,
                custom_tags: Vec::new(),
                estimated_always_on_tokens,
                global_override: None,
                shared_override: None,
                local_override: None,
                effective_mode: "on".to_string(),
                effective_source: "default".to_string(),
                provenance: None,
                local_git_excluded: false,
            });
        }
    }
}

pub fn list_global_skills() -> Result<Vec<SkillItemInfo>, String> {
    let Some(dir) = global_skills_dir() else {
        return Ok(Vec::new());
    };
    Ok(read_skills_in_dir(&dir, "global"))
}

pub(crate) fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("创建目标目录失败: {e}"))?;
    let entries = fs::read_dir(src).map_err(|e| format!("读取源目录失败: {e}"))?;
    for entry in entries.flatten() {
        let p = entry.path();
        let target = dst.join(entry.file_name());
        if p.is_dir() {
            copy_dir_recursive(&p, &target)?;
        } else if p.is_file() {
            fs::copy(&p, &target).map_err(|e| format!("复制文件失败: {e}"))?;
        }
    }
    Ok(())
}

pub fn import_global_skill_to_project(
    project_path: &str,
    skill_dir_name: &str,
) -> Result<String, String> {
    if skill_dir_name.is_empty()
        || skill_dir_name.contains('/')
        || skill_dir_name.contains('\\')
        || skill_dir_name.contains("..")
    {
        return Err("无效的技能目录名".to_string());
    }
    let Some(global_root) = global_skills_dir() else {
        return Err("找不到全局技能目录".to_string());
    };
    let src = global_root.join(skill_dir_name);
    if !src.is_dir() || !src.join("SKILL.md").is_file() {
        return Err("全局技能不存在或缺少 SKILL.md".to_string());
    }
    let proj_dir = Path::new(project_path);
    if !proj_dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let dst = proj_dir.join(".claude").join("skills").join(skill_dir_name);
    if dst.exists() {
        return Err(format!("项目内已存在技能 {skill_dir_name}"));
    }
    copy_dir_recursive(&src, &dst)?;
    Ok(format!("已将全局技能 {skill_dir_name} 复制到项目 .claude/skills/"))
}

pub fn remove_project_skill(project_path: &str, skill_dir_name: &str) -> Result<String, String> {
    if skill_dir_name.is_empty()
        || skill_dir_name.contains('/')
        || skill_dir_name.contains('\\')
        || skill_dir_name.contains("..")
    {
        return Err("无效的技能目录名".to_string());
    }
    let skills_root = Path::new(project_path).join(".claude").join("skills");
    let target = skills_root.join(skill_dir_name);
    if !target.is_dir() {
        return Err("项目内未找到该技能目录".to_string());
    }
    let canon_root = fs::canonicalize(&skills_root).map_err(|e| e.to_string())?;
    let canon_target = fs::canonicalize(&target).map_err(|e| e.to_string())?;
    if !canon_target.starts_with(&canon_root) || canon_target == canon_root {
        return Err("拒绝删除非项目技能目录".to_string());
    }
    fs::remove_dir_all(&canon_target).map_err(|e| format!("移除项目技能失败: {e}"))?;
    Ok(format!("已从项目移除技能副本 {skill_dir_name}（未改动全局技能）"))
}

// --- Desensitized MCP parsing & safe atomic ~/.claude.json write ---

pub fn classify_mcp_group(name: &str) -> &'static str {
    let lower = name.to_lowercase();
    if lower.starts_with("qcc-") || lower == "qcc" {
        "qcc"
    } else if lower.starts_with("hithink-finance") || lower.contains("finance") {
        "finance"
    } else {
        "general"
    }
}

/// Strictly strip all secrets/env/headers/query params from an MCP server config entry.
pub fn summarize_mcp_entry(name: &str, val: &Value, scope: &str, enabled: bool) -> McpServerView {
    let explicit_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let url = val.get("url").and_then(|v| v.as_str());
    let command = val.get("command").and_then(|v| v.as_str());

    let (transport, target_summary) = if let Some(u) = url {
        let t = if explicit_type.eq_ignore_ascii_case("sse") {
            "sse"
        } else {
            "http"
        };
        // Strip query string / credentials from URL
        let sanitized_url = u.split('?').next().unwrap_or(u);
        let host_part = if let Some(at_idx) = sanitized_url.find('@') {
            format!("https://***@{}", &sanitized_url[at_idx + 1..])
        } else {
            sanitized_url.to_string()
        };
        (t.to_string(), host_part)
    } else if let Some(cmd) = command {
        let first_arg = val
            .get("args")
            .and_then(|a| a.as_array())
            .and_then(|arr| arr.first())
            .and_then(|v| v.as_str())
            .filter(|a| !a.contains('=') && !a.to_lowercase().contains("key") && !a.to_lowercase().contains("token"));
        let summary = match first_arg {
            Some(arg) => format!("{cmd} {arg}"),
            None => cmd.to_string(),
        };
        ("stdio".to_string(), summary)
    } else {
        (
            if explicit_type.is_empty() {
                "unknown".to_string()
            } else {
                explicit_type.to_string()
            },
            "—".to_string(),
        )
    };

    let group = if scope == "project" {
        "project".to_string()
    } else {
        classify_mcp_group(name).to_string()
    };
    let estimated_always_on_tokens = estimate_mcp_always_on_tokens(name, &group);
    let has_credentials = val
        .get("headers")
        .and_then(|v| v.as_object())
        .map(|o| !o.is_empty())
        .unwrap_or(false)
        || val
            .get("env")
            .and_then(|v| v.as_object())
            .map(|o| !o.is_empty())
            .unwrap_or(false);

    McpServerView {
        name: name.to_string(),
        transport,
        target_summary,
        group,
        scope: scope.to_string(),
        enabled,
        estimated_always_on_tokens,
        has_credentials,
        source_label: None,
    }
}

fn read_settings_summary(project_dir: &Path, rel: &str) -> SettingsFileSummary {
    let full = project_dir.join(rel);
    let mut summary = SettingsFileSummary {
        exists: full.is_file(),
        relative_path: rel.to_string(),
        full_path: full.to_string_lossy().to_string(),
        top_level_keys: Vec::new(),
        allow_permission_count: 0,
        deny_permission_count: 0,
        enabled_plugins: Vec::new(),
        disabled_mcpjson_servers: Vec::new(),
    };
    let Ok(raw) = fs::read_to_string(&full) else {
        return summary;
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return summary;
    };
    if let Some(obj) = val.as_object() {
        let mut keys: Vec<String> = obj.keys().cloned().collect();
        keys.sort();
        summary.top_level_keys = keys;

        if let Some(perms) = obj.get("permissions").and_then(|v| v.as_object()) {
            summary.allow_permission_count = perms
                .get("allow")
                .and_then(|v| v.as_array())
                .map(|a| a.len())
                .unwrap_or(0);
            summary.deny_permission_count = perms
                .get("deny")
                .and_then(|v| v.as_array())
                .map(|a| a.len())
                .unwrap_or(0);
        }

        if let Some(plugins) = obj.get("enabledPlugins").and_then(|v| v.as_object()) {
            summary.enabled_plugins = plugins
                .iter()
                .filter(|(_, v)| v.as_bool().unwrap_or(false))
                .map(|(k, _)| k.clone())
                .collect();
            summary.enabled_plugins.sort();
        }

        if let Some(arr) = obj
            .get("disabledMcpjsonServers")
            .and_then(|v| v.as_array())
        {
            summary.disabled_mcpjson_servers = arr
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect();
        }
    }
    summary
}

fn extract_js_string_after(slice: &str, key: &str) -> Option<String> {
    let mut idx = 0usize;
    let bytes = slice.as_bytes();
    while let Some(pos) = slice[idx..].find(key) {
        let abs = idx + pos;
        let before_ok = abs == 0
            || !matches!(
                bytes[abs - 1],
                b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_' | b'$'
            );
        let after = abs + key.len();
        if before_ok {
            let rest = slice[after..].trim_start();
            if let Some(after_colon) = rest.strip_prefix(':') {
                let val_start = after_colon.trim_start();
                let mut chars = val_start.chars();
                if let Some(quote) = chars.next() {
                    if quote == '\'' || quote == '"' || quote == '`' {
                        let mut out = String::new();
                        let mut escaped = false;
                        for ch in chars {
                            if escaped {
                                out.push(ch);
                                escaped = false;
                                continue;
                            }
                            if ch == '\\' {
                                escaped = true;
                                continue;
                            }
                            if ch == quote {
                                return Some(out.trim().to_string());
                            }
                            out.push(ch);
                        }
                    }
                }
            }
        }
        idx = after;
    }
    None
}

fn extract_brace_block(src: &str, open_pos: usize) -> Option<&str> {
    let bytes = src.as_bytes();
    if bytes.get(open_pos) != Some(&b'{') {
        return None;
    }
    let mut depth = 0i32;
    let mut quote: Option<u8> = None;
    let mut escaped = false;
    for (i, &b) in bytes[open_pos..].iter().enumerate() {
        if let Some(q) = quote {
            if escaped {
                escaped = false;
                continue;
            }
            if b == b'\\' {
                escaped = true;
                continue;
            }
            if b == q {
                quote = None;
            }
            continue;
        }
        match b {
            b'\'' | b'"' | b'`' => quote = Some(b),
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(&src[open_pos..=open_pos + i]);
                }
            }
            _ => {}
        }
    }
    None
}

pub fn parse_workflow_meta(content: &str) -> (Option<String>, Option<String>, Vec<String>) {
    let Some(export_pos) = content.find("export const meta") else {
        return (None, None, Vec::new());
    };
    let tail = &content[export_pos..];
    let Some(brace_rel) = tail.find('{') else {
        return (None, None, Vec::new());
    };
    let Some(meta_block) = extract_brace_block(tail, brace_rel) else {
        return (None, None, Vec::new());
    };

    let name = extract_js_string_after(meta_block, "name");
    let description = extract_js_string_after(meta_block, "description");
    let mut phases = Vec::new();
    if let Some(p_pos) = meta_block.find("phases") {
        let p_tail = &meta_block[p_pos..];
        if let Some(arr_open) = p_tail.find('[') {
            if let Some(arr_close) = p_tail[arr_open..].find(']') {
                let arr_slice = &p_tail[arr_open..=arr_open + arr_close];
                let mut cursor = 0usize;
                while let Some(t_rel) = arr_slice[cursor..].find("title") {
                    let abs = cursor + t_rel;
                    if let Some(t) = extract_js_string_after(&arr_slice[abs..], "title") {
                        if !t.is_empty() {
                            phases.push(t);
                        }
                    }
                    cursor = abs + 5;
                }
            }
        }
    }
    (name, description, phases)
}

fn read_workflows_in_dir(dir: &Path, scope: &str) -> Vec<WorkflowItemView> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let Some(ext) = p.extension().and_then(|e| e.to_str()) else {
            continue;
        };
        if !ext.eq_ignore_ascii_case("js") && !ext.eq_ignore_ascii_case("mjs") {
            continue;
        }
        let Some(file_name) = p.file_name().and_then(|s| s.to_str()).map(|s| s.to_string()) else {
            continue;
        };
        if file_name.starts_with('.') {
            continue;
        }
        let stem = p
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(&file_name)
            .to_string();
        let raw = fs::read_to_string(&p).unwrap_or_default();
        let (meta_name, meta_desc, phases) = parse_workflow_meta(&raw);
        let desc: String = meta_desc.unwrap_or_default().chars().take(180).collect();
        out.push(WorkflowItemView {
            file_name,
            name: meta_name.unwrap_or(stem),
            description: desc,
            phases,
            scope: scope.to_string(),
            entry_path: p.to_string_lossy().to_string(),
        });
    }
    out.sort_by_key(|a| a.name.to_lowercase());
    out
}

pub fn sanitize_hook_summary(hook_type: &str, raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "—".to_string();
    }
    if hook_type.eq_ignore_ascii_case("http") {
        let stripped = trimmed
            .split('?')
            .next()
            .unwrap_or(trimmed)
            .split('#')
            .next()
            .unwrap_or(trimmed);
        // Strip basic-auth credentials in URL if any (scheme://user:pass@host -> scheme://host)
        if let Some(scheme_pos) = stripped.find("://") {
            let after_scheme = &stripped[scheme_pos + 3..];
            if let Some(at_pos) = after_scheme.find('@') {
                let slash_pos = after_scheme.find('/').unwrap_or(after_scheme.len());
                if at_pos < slash_pos {
                    let clean = format!("{}{}", &stripped[..scheme_pos + 3], &after_scheme[at_pos + 1..]);
                    return clean.chars().take(140).collect();
                }
            }
        }
        return stripped.chars().take(140).collect();
    }

    let mut tokens: Vec<String> = Vec::new();
    let mut redact_next = false;
    for tok in trimmed.split_whitespace() {
        if redact_next {
            tokens.push("[REDACTED]".to_string());
            redact_next = false;
            continue;
        }
        let lower = tok.to_lowercase();
        if lower == "-h" || lower == "--header" || lower == "bearer" {
            tokens.push(tok.to_string());
            redact_next = true;
            continue;
        }
        let looks_secret = lower.starts_with("sk-")
            || lower.starts_with("ghp_")
            || lower.starts_with("gho_")
            || lower.contains("token=")
            || lower.contains("apikey=")
            || lower.contains("api_key=")
            || lower.contains("secret=")
            || lower.contains("password=")
            || lower.contains("authorization=")
            || lower.contains("key=");
        if looks_secret {
            if let Some(eq_pos) = tok.find('=') {
                tokens.push(format!("{}=[REDACTED]", &tok[..eq_pos]));
            } else {
                tokens.push("[REDACTED]".to_string());
            }
        } else {
            tokens.push(tok.to_string());
        }
    }
    let joined = tokens.join(" ");
    let clipped: String = joined.chars().take(140).collect();
    if joined.chars().count() > 140 {
        format!("{clipped}…")
    } else {
        clipped
    }
}

pub(crate) fn read_json_object(path: &Path) -> Option<Map<String, Value>> {
    let raw = fs::read_to_string(path).ok()?;
    let val = serde_json::from_str::<Value>(&raw).ok()?;
    val.as_object().cloned()
}

fn collect_hooks_from_settings(obj: &Map<String, Value>, scope: &str, out: &mut Vec<HookRuleView>) {
    let Some(hooks_obj) = obj.get("hooks").and_then(|v| v.as_object()) else {
        return;
    };
    let mut events: Vec<&String> = hooks_obj.keys().collect();
    events.sort();
    for event in events {
        let Some(groups) = hooks_obj.get(event).and_then(|v| v.as_array()) else {
            continue;
        };
        for group in groups {
            let matcher = group
                .get("matcher")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let Some(handlers) = group.get("hooks").and_then(|v| v.as_array()) else {
                continue;
            };
            for h in handlers {
                let hook_type = h
                    .get("type")
                    .and_then(|v| v.as_str())
                    .unwrap_or("command")
                    .to_string();
                let raw_target = h
                    .get("command")
                    .and_then(|v| v.as_str())
                    .or_else(|| h.get("url").and_then(|v| v.as_str()))
                    .or_else(|| h.get("prompt").and_then(|v| v.as_str()))
                    .unwrap_or("");
                let summary = sanitize_hook_summary(&hook_type, raw_target);
                let timeout = h.get("timeout").and_then(|v| v.as_u64());
                let is_async = h.get("async").and_then(|v| v.as_bool()).unwrap_or(false);
                out.push(HookRuleView {
                    event: event.clone(),
                    matcher: matcher.clone(),
                    hook_type,
                    summary,
                    scope: scope.to_string(),
                    timeout,
                    is_async,
                });
            }
        }
    }
}

pub(crate) fn read_enabled_plugins_map(obj: &Map<String, Value>) -> HashMap<String, bool> {
    let mut map = HashMap::new();
    if let Some(ep) = obj.get("enabledPlugins").and_then(|v| v.as_object()) {
        for (k, v) in ep {
            if let Some(b) = v.as_bool() {
                map.insert(k.clone(), b);
            }
        }
    }
    map
}

fn read_behavior_layer(path: &Path) -> BehaviorLayerSnapshot {
    let exists = path.is_file();
    let mut snap = BehaviorLayerSnapshot {
        exists,
        full_path: path.to_string_lossy().to_string(),
        default_mode: None,
        model: None,
        output_style: None,
        allow_rules: Vec::new(),
        deny_rules: Vec::new(),
    };
    let Some(obj) = read_json_object(path) else {
        return snap;
    };
    snap.model = obj
        .get("model")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    snap.output_style = obj
        .get("outputStyle")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let Some(perms) = obj.get("permissions").and_then(|v| v.as_object()) {
        snap.default_mode = perms
            .get("defaultMode")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        if let Some(arr) = perms.get("allow").and_then(|v| v.as_array()) {
            snap.allow_rules = arr
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect();
        }
        if let Some(arr) = perms.get("deny").and_then(|v| v.as_array()) {
            snap.deny_rules = arr
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect();
        }
    }
    snap
}

fn resolve_effective_str(
    local: &Option<String>,
    shared: &Option<String>,
    global: &Option<String>,
) -> (Option<String>, String) {
    if let Some(v) = local {
        (Some(v.clone()), "local".to_string())
    } else if let Some(v) = shared {
        (Some(v.clone()), "shared".to_string())
    } else if let Some(v) = global {
        (Some(v.clone()), "global".to_string())
    } else {
        (None, "default".to_string())
    }
}

fn build_plugin_views(
    home_claude: Option<&Path>,
    global_settings_obj: Option<&Map<String, Value>>,
    shared_settings_obj: Option<&Map<String, Value>>,
    local_settings_obj: Option<&Map<String, Value>>,
) -> Vec<PluginItemView> {
    struct InstalledMeta {
        version: Option<String>,
        description: Option<String>,
        install_path: Option<String>,
    }

    let mut installed_map: BTreeMap<String, InstalledMeta> = BTreeMap::new();
    if let Some(hc) = home_claude {
        let ip_path = hc.join("plugins").join("installed_plugins.json");
        if let Some(root) = read_json_object(&ip_path) {
            let plugins_obj = root
                .get("plugins")
                .and_then(|v| v.as_object())
                .unwrap_or(&root);
            for (plugin_id, entries_val) in plugins_obj {
                let first_entry = entries_val
                    .as_array()
                    .and_then(|a| a.first())
                    .and_then(|v| v.as_object())
                    .or_else(|| entries_val.as_object());
                let version = first_entry
                    .and_then(|o| o.get("version"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let install_path = first_entry
                    .and_then(|o| o.get("installPath"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let description = install_path.as_deref().and_then(|ip| {
                    let pj = Path::new(ip).join(".claude-plugin").join("plugin.json");
                    read_json_object(&pj)
                        .and_then(|m| {
                            m.get("description")
                                .and_then(|d| d.as_str())
                                .map(|s| s.trim().chars().take(160).collect::<String>())
                        })
                        .filter(|s| !s.is_empty())
                });
                installed_map.insert(
                    plugin_id.clone(),
                    InstalledMeta {
                        version,
                        description,
                        install_path,
                    },
                );
            }
        }
    }

    let global_map = global_settings_obj
        .map(read_enabled_plugins_map)
        .unwrap_or_default();
    let shared_map = shared_settings_obj
        .map(read_enabled_plugins_map)
        .unwrap_or_default();
    let local_map = local_settings_obj
        .map(read_enabled_plugins_map)
        .unwrap_or_default();

    let mut all_ids: BTreeMap<String, ()> = BTreeMap::new();
    for k in installed_map.keys() {
        all_ids.insert(k.clone(), ());
    }
    for k in global_map.keys() {
        all_ids.insert(k.clone(), ());
    }
    for k in shared_map.keys() {
        all_ids.insert(k.clone(), ());
    }
    for k in local_map.keys() {
        all_ids.insert(k.clone(), ());
    }

    let catalog_stats = load_plugin_catalog_stats(home_claude);

    let mut views = Vec::new();
    for id in all_ids.into_keys() {
        let (name, marketplace) = match id.split_once('@') {
            Some((n, m)) => (n.to_string(), Some(m.to_string())),
            None => (id.clone(), None),
        };
        let meta = installed_map.get(&id);
        let stats = catalog_stats.get(&id);
        let global_enabled = global_map.get(&id).copied();
        let shared_enabled = shared_map.get(&id).copied();
        let local_enabled = local_map.get(&id).copied();
        let (effective_enabled, effective_source) = if let Some(b) = local_enabled {
            (b, "local".to_string())
        } else if let Some(b) = shared_enabled {
            (b, "shared".to_string())
        } else if let Some(b) = global_enabled {
            (b, "global".to_string())
        } else {
            (false, "default".to_string())
        };
        let mut skill_names = stats.map(|s| s.skill_names.clone()).unwrap_or_default();
        let mut command_names = stats.map(|s| s.command_names.clone()).unwrap_or_default();
        let mut agent_names = stats.map(|s| s.agent_names.clone()).unwrap_or_default();
        if skill_names.is_empty() && command_names.is_empty() && agent_names.is_empty() {
            if let Some(ip) = meta.and_then(|m| m.install_path.as_deref()) {
                let root = Path::new(ip);
                skill_names = read_skills_in_dir(&root.join("skills"), "plugin")
                    .into_iter()
                    .map(|s| s.name)
                    .collect();
                let mut cmds = Vec::new();
                collect_md_items_in_dir(&root.join("commands"), "command", "plugin", "", 0, &mut cmds);
                command_names = cmds.into_iter().map(|c| c.name).collect();
                let mut ags = Vec::new();
                collect_md_items_in_dir(&root.join("agents"), "agent", "plugin", "", 0, &mut ags);
                agent_names = ags.into_iter().map(|a| a.name).collect();
            }
        }
        let skills_count = stats
            .map(|s| s.skills_count)
            .filter(|&c| c > 0)
            .unwrap_or(skill_names.len());
        let commands_count = stats
            .map(|s| s.commands_count)
            .filter(|&c| c > 0)
            .unwrap_or(command_names.len());
        let agents_count = stats
            .map(|s| s.agents_count)
            .filter(|&c| c > 0)
            .unwrap_or(agent_names.len());

        views.push(PluginItemView {
            id,
            name,
            marketplace,
            version: meta.and_then(|m| m.version.clone()),
            description: meta.and_then(|m| m.description.clone()),
            installed: meta.is_some(),
            global_enabled,
            shared_enabled,
            local_enabled,
            effective_enabled,
            effective_source,
            always_on_tokens: stats.and_then(|s| s.always_on_tokens),
            on_invoke_tokens: stats.and_then(|s| s.on_invoke_tokens),
            skills_count,
            commands_count,
            agents_count,
            skill_names,
            command_names,
            agent_names,
        });
    }
    // Enabled first, then project-overridden, then alphabetical
    views.sort_by(|a, b| {
        b.effective_enabled
            .cmp(&a.effective_enabled)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    views
}

fn inspect_instruction_file(
    label: &str,
    relative_path: &str,
    full_path: &Path,
    scope: &str,
    parse_paths: bool,
) -> InstructionFileView {
    if !full_path.is_file() {
        return InstructionFileView {
            label: label.to_string(),
            relative_path: relative_path.to_string(),
            full_path: full_path.to_string_lossy().to_string(),
            scope: scope.to_string(),
            exists: false,
            size_bytes: 0,
            line_count: 0,
            paths_filter: None,
        };
    }
    let size_bytes = fs::metadata(full_path).map(|m| m.len()).unwrap_or(0);
    let content = fs::read_to_string(full_path).unwrap_or_default();
    let line_count = content.lines().count();
    let paths_filter = if parse_paths {
        parse_markdown_frontmatter_rich(&content).paths
    } else {
        None
    };
    InstructionFileView {
        label: label.to_string(),
        relative_path: relative_path.to_string(),
        full_path: full_path.to_string_lossy().to_string(),
        scope: scope.to_string(),
        exists: true,
        size_bytes,
        line_count,
        paths_filter,
    }
}

fn collect_rule_files(
    dir: &Path,
    base_rel: &str,
    scope: &str,
    depth: usize,
    out: &mut Vec<InstructionFileView>,
) {
    if depth > 2 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    paths.sort();
    for p in paths {
        let Some(fname) = p.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if fname.starts_with('.') {
            continue;
        }
        let rel = if base_rel.is_empty() {
            fname.to_string()
        } else {
            format!("{base_rel}/{fname}")
        };
        if p.is_dir() {
            collect_rule_files(&p, &rel, scope, depth + 1, out);
        } else if p
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("md"))
            .unwrap_or(false)
        {
            let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or(fname);
            out.push(inspect_instruction_file(stem, &rel, &p, scope, true));
        }
    }
}

pub fn inspect_project_ai_profile_with_home(
    project_path: &str,
    home_override: Option<&Path>,
) -> Result<ProjectAiProfile, String> {
    let proj_dir = Path::new(project_path);
    let home_buf = home_override.map(PathBuf::from).or_else(home_dir);
    let home_claude = home_buf.as_ref().map(|h| h.join(".claude"));

    let mut project_skills = read_skills_in_dir(&proj_dir.join(".claude").join("skills"), "project");
    let mut project_commands = Vec::new();
    collect_md_items_in_dir(
        &proj_dir.join(".claude").join("commands"),
        "command",
        "project",
        "",
        0,
        &mut project_commands,
    );
    let mut project_agents = Vec::new();
    collect_md_items_in_dir(
        &proj_dir.join(".claude").join("agents"),
        "agent",
        "project",
        "",
        0,
        &mut project_agents,
    );

    let (mut global_skills, global_commands, global_agents, global_workflows) =
        if let Some(ref hc) = home_claude {
            let gs = read_skills_in_dir(&hc.join("skills"), "global");
            let mut gc = Vec::new();
            collect_md_items_in_dir(&hc.join("commands"), "command", "global", "", 0, &mut gc);
            let mut ga = Vec::new();
            collect_md_items_in_dir(&hc.join("agents"), "agent", "global", "", 0, &mut ga);
            let gw = read_workflows_in_dir(&hc.join("workflows"), "global");
            (gs, gc, ga, gw)
        } else {
            (Vec::new(), Vec::new(), Vec::new(), Vec::new())
        };

    let project_workflows = read_workflows_in_dir(&proj_dir.join(".claude").join("workflows"), "project");

    let shared_path = proj_dir.join(".claude").join("settings.json");
    let local_path = proj_dir.join(".claude").join("settings.local.json");
    let global_settings_path = home_claude.as_ref().map(|hc| hc.join("settings.json"));

    let shared_settings = read_settings_summary(proj_dir, ".claude/settings.json");
    let local_settings = read_settings_summary(proj_dir, ".claude/settings.local.json");

    let global_obj = global_settings_path.as_deref().and_then(read_json_object);
    let shared_obj = read_json_object(&shared_path);
    let local_obj = read_json_object(&local_path);

    let plugins = build_plugin_views(
        home_claude.as_deref(),
        global_obj.as_ref(),
        shared_obj.as_ref(),
        local_obj.as_ref(),
    );

    // Apply 3-layer skillOverrides precedence: local > shared > global > default ("on")
    let global_ov_map = global_obj
        .as_ref()
        .map(read_skill_overrides_map)
        .unwrap_or_default();
    let shared_ov_map = shared_obj
        .as_ref()
        .map(read_skill_overrides_map)
        .unwrap_or_default();
    let local_ov_map = local_obj
        .as_ref()
        .map(read_skill_overrides_map)
        .unwrap_or_default();

    let apply_skill_overrides = |skills: &mut Vec<SkillItemInfo>| {
        for s in skills.iter_mut() {
            // Exact match on declared frontmatter name first, then directory name
            let lookup = |m: &HashMap<String, String>| -> Option<String> {
                m.get(&s.name).or_else(|| m.get(&s.dir_name)).cloned()
            };
            s.global_override = lookup(&global_ov_map);
            s.shared_override = lookup(&shared_ov_map);
            s.local_override = lookup(&local_ov_map);
            let (eff_mode, eff_src) = if let Some(ref v) = s.local_override {
                (v.clone(), "local".to_string())
            } else if let Some(ref v) = s.shared_override {
                (v.clone(), "shared".to_string())
            } else if let Some(ref v) = s.global_override {
                (v.clone(), "global".to_string())
            } else {
                ("on".to_string(), "default".to_string())
            };
            s.effective_mode = eff_mode;
            s.effective_source = eff_src;
            s.estimated_always_on_tokens =
                estimate_skill_tokens_for_mode(&s.name, &s.description, &s.effective_mode);
        }
    };
    apply_skill_overrides(&mut global_skills);
    apply_skill_overrides(&mut project_skills);

    let mut hooks = Vec::new();
    if let Some(ref obj) = global_obj {
        collect_hooks_from_settings(obj, "global", &mut hooks);
    }
    if let Some(ref obj) = shared_obj {
        collect_hooks_from_settings(obj, "shared", &mut hooks);
    }
    if let Some(ref obj) = local_obj {
        collect_hooks_from_settings(obj, "local", &mut hooks);
    }

    let mut instruction_files = Vec::new();
    if let Some(ref hc) = home_claude {
        instruction_files.push(inspect_instruction_file(
            "全局 CLAUDE.md",
            "~/.claude/CLAUDE.md",
            &hc.join("CLAUDE.md"),
            "global",
            false,
        ));
    }
    instruction_files.push(inspect_instruction_file(
        "项目 CLAUDE.md",
        "CLAUDE.md",
        &proj_dir.join("CLAUDE.md"),
        "project",
        false,
    ));
    instruction_files.push(inspect_instruction_file(
        "本机私有 CLAUDE.local.md",
        "CLAUDE.local.md",
        &proj_dir.join("CLAUDE.local.md"),
        "local",
        false,
    ));
    instruction_files.push(inspect_instruction_file(
        "项目 AGENTS.md",
        "AGENTS.md",
        &proj_dir.join("AGENTS.md"),
        "project",
        false,
    ));
    instruction_files.push(inspect_instruction_file(
        ".claude/CLAUDE.md",
        ".claude/CLAUDE.md",
        &proj_dir.join(".claude").join("CLAUDE.md"),
        "project",
        false,
    ));

    let mut project_rules = Vec::new();
    collect_rule_files(
        &proj_dir.join(".claude").join("rules"),
        ".claude/rules",
        "project",
        0,
        &mut project_rules,
    );
    let mut global_rules = Vec::new();
    if let Some(ref hc) = home_claude {
        collect_rule_files(
            &hc.join("rules"),
            "~/.claude/rules",
            "global",
            0,
            &mut global_rules,
        );
    }

    let global_behavior = global_settings_path
        .as_deref()
        .map(read_behavior_layer)
        .unwrap_or_default();
    let shared_behavior = read_behavior_layer(&shared_path);
    let local_behavior = read_behavior_layer(&local_path);
    let (eff_mode, eff_mode_src) = resolve_effective_str(
        &local_behavior.default_mode,
        &shared_behavior.default_mode,
        &global_behavior.default_mode,
    );
    let (eff_model, eff_model_src) = resolve_effective_str(
        &local_behavior.model,
        &shared_behavior.model,
        &global_behavior.model,
    );
    let (eff_style, eff_style_src) = resolve_effective_str(
        &local_behavior.output_style,
        &shared_behavior.output_style,
        &global_behavior.output_style,
    );
    let behavior = ProjectBehaviorProfile {
        global: global_behavior,
        shared: shared_behavior,
        local: local_behavior,
        effective_default_mode: eff_mode,
        effective_default_mode_source: eff_mode_src,
        effective_model: eff_model,
        effective_model_source: eff_model_src,
        effective_output_style: eff_style,
        effective_output_style_source: eff_style_src,
    };

    let target_key = path_key(project_path);
    let mut claude_json_exists = false;
    let mut global_mcps = Vec::new();
    let mut local_project_mcps_map: BTreeMap<String, Value> = BTreeMap::new();
    let mut disabled_global: HashSet<String> = HashSet::new();
    let mut disabled_mcpjson_from_cj: HashSet<String> = HashSet::new();

    let cj_path_opt = home_buf.as_ref().map(|h| h.join(".claude.json"));
    if let Some(cj_path) = cj_path_opt {
        if cj_path.is_file() {
            claude_json_exists = true;
            if let Ok(raw) = fs::read_to_string(&cj_path) {
                if let Ok(root) = serde_json::from_str::<Value>(&raw) {
                    // Collect disabledMcpServers and per-project local mcpServers across case-insensitive matching entries
                    if let Some(projects_obj) = root.get("projects").and_then(|v| v.as_object()) {
                        for (k, v) in projects_obj {
                            if path_key(k) == target_key {
                                if let Some(arr) =
                                    v.get("disabledMcpServers").and_then(|x| x.as_array())
                                {
                                    for item in arr {
                                        if let Some(s) = item.as_str() {
                                            disabled_global.insert(s.to_string());
                                        }
                                    }
                                }
                                if let Some(arr) =
                                    v.get("disabledMcpjsonServers").and_then(|x| x.as_array())
                                {
                                    for item in arr {
                                        if let Some(s) = item.as_str() {
                                            disabled_mcpjson_from_cj.insert(s.to_string());
                                        }
                                    }
                                }
                                if let Some(local_servers) =
                                    v.get("mcpServers").and_then(|x| x.as_object())
                                {
                                    for (sname, scfg) in local_servers {
                                        if scfg.is_object() {
                                            local_project_mcps_map
                                                .insert(sname.clone(), scfg.clone());
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if let Some(servers) = root.get("mcpServers").and_then(|v| v.as_object()) {
                        for (name, cfg) in servers {
                            let enabled = !disabled_global.contains(name);
                            let mut item = summarize_mcp_entry(name, cfg, "global", enabled);
                            item.source_label = Some("~/.claude.json".to_string());
                            global_mcps.push(item);
                        }
                    }
                }
            }
        }
    }
    global_mcps.sort_by(|a, b| a.group.cmp(&b.group).then(a.name.cmp(&b.name)));

    let mut local_project_mcps: Vec<McpServerView> = local_project_mcps_map
        .iter()
        .map(|(name, cfg)| {
            let enabled = !disabled_global.contains(name);
            let mut item = summarize_mcp_entry(name, cfg, "local", enabled);
            item.source_label = Some("仅本机 ~/.claude.json".to_string());
            item
        })
        .collect();
    local_project_mcps.sort_by(|a, b| a.group.cmp(&b.group).then(a.name.cmp(&b.name)));

    // Project .mcp.json
    let mut disabled_proj: HashSet<String> = disabled_mcpjson_from_cj;
    for s in &shared_settings.disabled_mcpjson_servers {
        disabled_proj.insert(s.clone());
    }
    for s in &local_settings.disabled_mcpjson_servers {
        disabled_proj.insert(s.clone());
    }

    let mut project_mcps = Vec::new();
    let mcp_json_path = proj_dir.join(".mcp.json");
    if let Ok(raw) = fs::read_to_string(&mcp_json_path) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            let map = val
                .get("mcpServers")
                .and_then(|v| v.as_object())
                .or_else(|| val.as_object());
            if let Some(servers) = map {
                for (name, cfg) in servers {
                    if cfg.is_object() {
                        let enabled = !disabled_proj.contains(name);
                        let mut item = summarize_mcp_entry(name, cfg, "project", enabled);
                        item.source_label = Some(".mcp.json".to_string());
                        project_mcps.push(item);
                    }
                }
            }
        }
    }
    project_mcps.sort_by(|a, b| a.name.cmp(&b.name));

    // Dormant MCPs from ~/.cc-switch/cc-switch.db (installed in cc-switch, not globally active in ~/.claude.json)
    let global_name_set: HashSet<String> = global_mcps.iter().map(|m| m.name.clone()).collect();
    let local_name_set: HashSet<String> = local_project_mcps
        .iter()
        .filter(|m| m.enabled)
        .map(|m| m.name.clone())
        .collect();
    let project_name_set: HashSet<String> = project_mcps
        .iter()
        .filter(|m| m.enabled)
        .map(|m| m.name.clone())
        .collect();
    let dormant_mcps = crate::ai_discovery::list_dormant_cc_switch_mcps_with_home(
        home_buf.as_deref(),
        &global_name_set,
        &local_name_set,
        &project_name_set,
    );

    let context_budget = compute_context_budget(
        &global_skills,
        &project_skills,
        &plugins,
        &global_mcps,
        &local_project_mcps,
        &project_mcps,
    );

    Ok(ProjectAiProfile {
        project_skills,
        project_commands,
        project_agents,
        global_skills,
        global_commands,
        global_agents,
        plugins,
        project_workflows,
        global_workflows,
        hooks,
        instruction_files,
        project_rules,
        global_rules,
        behavior,
        global_mcps,
        local_project_mcps,
        project_mcps,
        dormant_mcps,
        shared_settings,
        local_settings,
        claude_json_exists,
        context_budget,
    })
}

pub fn inspect_project_ai_profile(project_path: &str) -> Result<ProjectAiProfile, String> {
    inspect_project_ai_profile_with_home(project_path, None)
}

#[cfg(windows)]
fn atomic_replace_file(src: &Path, dst: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;

    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(
            lp_existing_file_name: *const u16,
            lp_new_file_name: *const u16,
            dw_flags: u32,
        ) -> i32;
    }

    let src_w: Vec<u16> = src
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let dst_w: Vec<u16> = dst
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let ok = unsafe {
        MoveFileExW(
            src_w.as_ptr(),
            dst_w.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok != 0 {
        Ok(())
    } else {
        let err = std::io::Error::last_os_error();
        let _ = fs::remove_file(src);
        Err(format!("原子替换文件失败: {err}"))
    }
}

#[cfg(not(windows))]
fn atomic_replace_file(src: &Path, dst: &Path) -> Result<(), String> {
    fs::rename(src, dst).map_err(|e| {
        let _ = fs::remove_file(src);
        format!("原子替换文件失败: {e}")
    })
}

/// Safely write JSON with mandatory backup + OS-level atomic temp-file replacement.
pub fn write_json_atomically_with_backup(
    path: &Path,
    value: &Value,
    backup_ext: &str,
) -> Result<(), String> {
    if path.exists() {
        let mut backup_name = path.as_os_str().to_os_string();
        backup_name.push(backup_ext);
        let backup_path = PathBuf::from(backup_name);
        fs::copy(path, &backup_path).map_err(|e| {
            format!(
                "写入前备份 {} 失败，已中止写入以保护原配置: {e}",
                path.display()
            )
        })?;
    }
    let mut pretty =
        serde_json::to_string_pretty(value).map_err(|e| format!("序列化 JSON 失败: {e}"))?;
    pretty.push('\n');

    let mut tmp_name = path.as_os_str().to_os_string();
    tmp_name.push(".ai-pm.tmp");
    let tmp_path = PathBuf::from(tmp_name);
    fs::write(&tmp_path, &pretty).map_err(|e| format!("写入临时文件失败: {e}"))?;

    atomic_replace_file(&tmp_path, path)
}

pub fn set_project_disabled_mcp_servers_in_file(
    claude_json: &Path,
    project_path: &str,
    disabled_names: &[String],
) -> Result<(), String> {
    let mut root: Value = if claude_json.exists() {
        let raw = fs::read_to_string(claude_json)
            .map_err(|e| format!("读取 ~/.claude.json 失败: {e}"))?;
        serde_json::from_str(&raw)
            .map_err(|e| format!("~/.claude.json 格式无效，已中止写入以保护配置: {e}"))?
    } else {
        Value::Object(Map::new())
    };

    let root_obj = root
        .as_object_mut()
        .ok_or_else(|| "~/.claude.json 根节点不是 JSON 对象".to_string())?;

    let projects_val = root_obj
        .entry("projects".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let projects_obj = projects_val
        .as_object_mut()
        .ok_or_else(|| "~/.claude.json 中的 projects 字段不是对象".to_string())?;

    let mut clean: Vec<String> = disabled_names
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    clean.sort();
    clean.dedup();
    let arr_val = Value::Array(clean.into_iter().map(Value::String).collect());

    let target_key = path_key(project_path);
    let matching_keys: Vec<String> = projects_obj
        .keys()
        .filter(|k| path_key(k) == target_key)
        .cloned()
        .collect();

    if matching_keys.is_empty() {
        let canonical = to_forward_slash_path(project_path);
        let mut entry = Map::new();
        entry.insert("disabledMcpServers".to_string(), arr_val);
        projects_obj.insert(canonical, Value::Object(entry));
    } else {
        for k in matching_keys {
            if let Some(entry_obj) = projects_obj.get_mut(&k).and_then(|v| v.as_object_mut()) {
                entry_obj.insert("disabledMcpServers".to_string(), arr_val.clone());
            }
        }
    }

    write_json_atomically_with_backup(claude_json, &root, ".ai-pm.bak")
}

pub fn set_project_disabled_mcp_servers(
    project_path: &str,
    disabled_names: &[String],
) -> Result<(), String> {
    let cj_path = claude_json_path().ok_or_else(|| "无法定位 ~/.claude.json".to_string())?;
    set_project_disabled_mcp_servers_in_file(&cj_path, project_path, disabled_names)
}

pub fn upsert_project_mcp_server(
    project_path: &str,
    input: ProjectMcpServerInput,
) -> Result<String, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("MCP 名称不能为空".to_string());
    }
    let proj_dir = Path::new(project_path);
    if !proj_dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let mcp_path = proj_dir.join(".mcp.json");
    let mut root: Map<String, Value> = if mcp_path.exists() {
        let raw = fs::read_to_string(&mcp_path).map_err(|e| e.to_string())?;
        if raw.trim().is_empty() {
            Map::new()
        } else {
            serde_json::from_str::<Value>(&raw)
                .map_err(|e| format!(".mcp.json 格式无效，已中止写入: {e}"))?
                .as_object()
                .cloned()
                .ok_or_else(|| ".mcp.json 根节点不是对象".to_string())?
        }
    } else {
        Map::new()
    };

    let servers_val = root
        .entry("mcpServers".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let servers_obj = servers_val
        .as_object_mut()
        .ok_or_else(|| ".mcp.json 中的 mcpServers 字段不是对象".to_string())?;

    let mut entry = Map::new();
    match input.transport.as_str() {
        "http" | "sse" => {
            let url = input.url.unwrap_or_default().trim().to_string();
            if url.is_empty() {
                return Err("HTTP/SSE 类型的 MCP 必须填写 URL".to_string());
            }
            entry.insert("type".to_string(), Value::String(input.transport));
            entry.insert("url".to_string(), Value::String(url));
        }
        _ => {
            let cmd = input.command.unwrap_or_default().trim().to_string();
            if cmd.is_empty() {
                return Err("stdio 类型的 MCP 必须填写命令".to_string());
            }
            entry.insert("type".to_string(), Value::String("stdio".to_string()));
            entry.insert("command".to_string(), Value::String(cmd));
            let args: Vec<Value> = input
                .args
                .unwrap_or_default()
                .into_iter()
                .map(|a| a.trim().to_string())
                .filter(|a| !a.is_empty())
                .map(Value::String)
                .collect();
            entry.insert("args".to_string(), Value::Array(args));
        }
    }

    servers_obj.insert(name.clone(), Value::Object(entry));
    let mut pretty =
        serde_json::to_string_pretty(&Value::Object(root)).map_err(|e| e.to_string())?;
    pretty.push('\n');
    fs::write(&mcp_path, pretty).map_err(|e| format!("写入 .mcp.json 失败: {e}"))?;
    Ok(format!("已写入项目 MCP：{name}"))
}

pub fn remove_project_mcp_server(project_path: &str, name: &str) -> Result<String, String> {
    let mcp_path = Path::new(project_path).join(".mcp.json");
    if !mcp_path.exists() {
        return Err("项目目录下没有 .mcp.json".to_string());
    }
    let raw = fs::read_to_string(&mcp_path).map_err(|e| e.to_string())?;
    let mut root: Value =
        serde_json::from_str(&raw).map_err(|e| format!(".mcp.json 解析失败: {e}"))?;
    if let Some(servers) = root.get_mut("mcpServers").and_then(|v| v.as_object_mut()) {
        servers.remove(name);
    } else if let Some(obj) = root.as_object_mut() {
        obj.remove(name);
    }
    let mut pretty = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?;
    pretty.push('\n');
    fs::write(&mcp_path, pretty).map_err(|e| format!("写入 .mcp.json 失败: {e}"))?;
    Ok(format!("已从 .mcp.json 移除 {name}"))
}

pub(crate) fn remove_server_from_settings_disabled_list(path: &Path, server_name: &str) -> Result<bool, String> {
    if !path.is_file() {
        return Ok(false);
    }
    let raw = fs::read_to_string(path).map_err(|e| e.to_string())?;
    let Ok(mut root) = serde_json::from_str::<Value>(&raw) else {
        return Ok(false);
    };
    let Some(arr) = root
        .get_mut("disabledMcpjsonServers")
        .and_then(|v| v.as_array_mut())
    else {
        return Ok(false);
    };
    let before = arr.len();
    arr.retain(|v| v.as_str() != Some(server_name));
    if arr.len() != before {
        write_json_atomically_with_backup(path, &root, ".ai-pm.bak")?;
        return Ok(true);
    }
    Ok(false)
}

pub(crate) fn remove_server_from_claude_json_mcpjson_disabled(
    claude_json: &Path,
    project_path: &str,
    server_name: &str,
) -> Result<bool, String> {
    if !claude_json.is_file() {
        return Ok(false);
    }
    let raw = fs::read_to_string(claude_json).map_err(|e| e.to_string())?;
    let Ok(mut root) = serde_json::from_str::<Value>(&raw) else {
        return Ok(false);
    };
    let target_key = path_key(project_path);
    let mut changed = false;
    if let Some(projects_obj) = root.get_mut("projects").and_then(|v| v.as_object_mut()) {
        for (k, v) in projects_obj.iter_mut() {
            if path_key(k) == target_key {
                if let Some(arr) = v
                    .get_mut("disabledMcpjsonServers")
                    .and_then(|x| x.as_array_mut())
                {
                    let before = arr.len();
                    arr.retain(|item| item.as_str() != Some(server_name));
                    if arr.len() != before {
                        changed = true;
                    }
                }
            }
        }
    }
    if changed {
        write_json_atomically_with_backup(claude_json, &root, ".ai-pm.bak")?;
    }
    Ok(changed)
}

pub fn toggle_project_mcpjson_server(
    project_path: &str,
    server_name: &str,
    enabled: bool,
    scope: &str, // "shared" | "local" (used when disabling)
) -> Result<String, String> {
    let name = server_name.trim();
    if name.is_empty() {
        return Err("MCP 名称不能为空".to_string());
    }
    let proj_dir = Path::new(project_path);
    if !proj_dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let claude_dir = proj_dir.join(".claude");
    let shared_path = claude_dir.join("settings.json");
    let local_path = claude_dir.join("settings.local.json");

    if enabled {
        // Remove from every layer that could be disabling it so re-enabling always takes effect
        let _ = remove_server_from_settings_disabled_list(&shared_path, name)?;
        let _ = remove_server_from_settings_disabled_list(&local_path, name)?;
        if let Some(cj) = claude_json_path() {
            let _ = remove_server_from_claude_json_mcpjson_disabled(&cj, project_path, name)?;
        }
        return Ok(format!("已启用项目 MCP：{name}"));
    }

    fs::create_dir_all(&claude_dir).map_err(|e| format!("创建 .claude 失败: {e}"))?;
    let (target, rel) = if scope == "local" {
        (local_path, ".claude/settings.local.json")
    } else {
        (shared_path, ".claude/settings.json")
    };

    let mut root: Map<String, Value> = if target.exists() {
        let raw = fs::read_to_string(&target).map_err(|e| e.to_string())?;
        if raw.trim().is_empty() {
            Map::new()
        } else {
            serde_json::from_str::<Value>(&raw)
                .map_err(|e| format!("{rel} JSON 无效，已中止写入: {e}"))?
                .as_object()
                .cloned()
                .ok_or_else(|| format!("{rel} 根节点不是 JSON 对象"))?
        }
    } else {
        Map::new()
    };

    let list_val = root
        .entry("disabledMcpjsonServers".to_string())
        .or_insert_with(|| Value::Array(Vec::new()));
    let arr = list_val
        .as_array_mut()
        .ok_or_else(|| format!("{rel} 中的 disabledMcpjsonServers 不是数组"))?;
    if !arr.iter().any(|v| v.as_str() == Some(name)) {
        arr.push(Value::String(name.to_string()));
    }

    write_json_atomically_with_backup(&target, &Value::Object(root), ".ai-pm.bak")?;
    Ok(format!("已在 {rel} 中禁用项目 MCP：{name}"))
}

// --- Self Local MCP Server registration ---

pub fn resolve_self_mcp_binary_path() -> PathBuf {
    if let Ok(cur_exe) = std::env::current_exe() {
        if let Some(dir) = cur_exe.parent() {
            return dir.join("ai-pm-mcp.exe");
        }
    }
    PathBuf::from("ai-pm-mcp.exe")
}

pub fn get_self_mcp_status(db_path: &Path) -> SelfMcpStatus {
    let bin_path = resolve_self_mcp_binary_path();
    let binary_exists = bin_path.is_file();
    let server_name = "ai-project-manager".to_string();

    let mut registered = false;
    let mut registered_command = None;

    if let Some(cj_path) = claude_json_path() {
        if let Ok(raw) = fs::read_to_string(&cj_path) {
            if let Ok(root) = serde_json::from_str::<Value>(&raw) {
                if let Some(entry) = root
                    .get("mcpServers")
                    .and_then(|m| m.get(&server_name))
                {
                    registered = true;
                    registered_command = entry
                        .get("command")
                        .and_then(|c| c.as_str())
                        .map(|s| s.to_string());
                }
            }
        }
    }

    let (agy_registered, agy_registered_command, agy_config_path) = home_dir()
        .map(|h| crate::antigravity::inspect_agy_self_mcp_at(&h))
        .unwrap_or_else(|| (false, None, String::new()));

    SelfMcpStatus {
        server_name,
        binary_path: bin_path.to_string_lossy().to_string(),
        binary_exists,
        db_path: db_path.to_string_lossy().to_string(),
        registered,
        registered_command,
        agy_registered,
        agy_registered_command,
        agy_config_path,
    }
}

pub fn register_self_mcp_server(db_path: &Path) -> Result<SelfMcpStatus, String> {
    let bin_path = resolve_self_mcp_binary_path();
    if !bin_path.is_file() {
        return Err(format!(
            "未找到本地 MCP 二进制：{}（请先完成构建）",
            bin_path.display()
        ));
    }
    let cj_path = claude_json_path().ok_or_else(|| "无法定位 ~/.claude.json".to_string())?;
    let mut root: Value = if cj_path.exists() {
        let raw = fs::read_to_string(&cj_path)
            .map_err(|e| format!("读取 ~/.claude.json 失败: {e}"))?;
        serde_json::from_str(&raw)
            .map_err(|e| format!("~/.claude.json JSON 无效，已中止写入: {e}"))?
    } else {
        Value::Object(Map::new())
    };

    let root_obj = root
        .as_object_mut()
        .ok_or_else(|| "~/.claude.json 根节点不是对象".to_string())?;
    let servers_val = root_obj
        .entry("mcpServers".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let servers_obj = servers_val
        .as_object_mut()
        .ok_or_else(|| "~/.claude.json 中的 mcpServers 不是对象".to_string())?;

    let mut env_map = Map::new();
    env_map.insert(
        "AI_PM_DB_PATH".to_string(),
        Value::String(db_path.to_string_lossy().to_string()),
    );

    let mut entry = Map::new();
    entry.insert("type".to_string(), Value::String("stdio".to_string()));
    entry.insert(
        "command".to_string(),
        Value::String(bin_path.to_string_lossy().to_string()),
    );
    entry.insert("args".to_string(), Value::Array(Vec::new()));
    entry.insert("env".to_string(), Value::Object(env_map));

    servers_obj.insert("ai-project-manager".to_string(), Value::Object(entry));
    write_json_atomically_with_backup(&cj_path, &root, ".ai-pm.bak")?;

    Ok(get_self_mcp_status(db_path))
}

// --- Project-enriched AI workspace: safe authors for plugins, behavior, items ---

pub(crate) fn settings_path_for_scope(proj_dir: &Path, scope: &str) -> Result<PathBuf, String> {
    match scope {
        "local" => Ok(proj_dir.join(".claude").join("settings.local.json")),
        "shared" => Ok(proj_dir.join(".claude").join("settings.json")),
        _ => Err(format!("无效的配置写入范围: \"{scope}\"（仅支持 local / shared）")),
    }
}

/// Strict settings reader: a malformed JSON file is a hard error so authors never clobber user config.
pub(crate) fn read_settings_object_strict(path: &Path) -> Result<Map<String, Value>, String> {
    if !path.exists() {
        return Ok(Map::new());
    }
    let raw = fs::read_to_string(path).map_err(|e| format!("读取 {} 失败: {e}", path.display()))?;
    if raw.trim().is_empty() {
        return Ok(Map::new());
    }
    serde_json::from_str::<Value>(&raw)
        .map_err(|e| format!("{} JSON 无效，已中止写入以保护原配置: {e}", path.display()))?
        .as_object()
        .cloned()
        .ok_or_else(|| format!("{} 根节点不是 JSON 对象", path.display()))
}

pub(crate) fn prune_empty_map_key(obj: &mut Map<String, Value>, key: &str) {
    let empty = obj
        .get(key)
        .and_then(|v| v.as_object())
        .is_some_and(|m| m.is_empty());
    if empty {
        obj.remove(key);
    }
}

fn sanitize_plugin_id(id: &str) -> Result<String, String> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > 200 {
        return Err("无效的插件标识".to_string());
    }
    if trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.chars().any(char::is_control)
    {
        return Err(format!("插件标识包含非法字符: \"{trimmed}\""));
    }
    Ok(trimmed.to_string())
}

/// Write `enabledPlugins[id] = enabled` into the chosen project settings layer.
pub fn set_project_plugin_enabled(
    project_path: &str,
    plugin_id: &str,
    enabled: bool,
    scope: &str,
) -> Result<String, String> {
    let id = sanitize_plugin_id(plugin_id)?;
    let proj_dir = Path::new(project_path);
    if !proj_dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let path = settings_path_for_scope(proj_dir, scope)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建 .claude 目录失败: {e}"))?;
    }
    let mut root = read_settings_object_strict(&path)?;
    let plugins_val = root
        .entry("enabledPlugins".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let plugins_obj = plugins_val
        .as_object_mut()
        .ok_or_else(|| format!("{} 中的 enabledPlugins 不是对象", path.display()))?;
    plugins_obj.insert(id.clone(), Value::Bool(enabled));
    write_json_atomically_with_backup(&path, &Value::Object(root), ".ai-pm.bak")?;
    let scope_label = if scope == "local" { "本机 settings.local.json" } else { "共享 settings.json" };
    Ok(format!(
        "已在{scope_label}中{}插件：{id}",
        if enabled { "启用" } else { "禁用" }
    ))
}

/// Remove any project-level plugin overrides so the plugin falls back to the global `enabledPlugins` state.
pub fn clear_project_plugin_override(project_path: &str, plugin_id: &str) -> Result<String, String> {
    let id = sanitize_plugin_id(plugin_id)?;
    let proj_dir = Path::new(project_path);
    if !proj_dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let mut cleared_layers = Vec::new();
    for scope in ["local", "shared"] {
        let path = settings_path_for_scope(proj_dir, scope)?;
        if !path.is_file() {
            continue;
        }
        let mut root = read_settings_object_strict(&path)?;
        let removed = root
            .get_mut("enabledPlugins")
            .and_then(|v| v.as_object_mut())
            .map(|m| m.remove(&id).is_some())
            .unwrap_or(false);
        if removed {
            prune_empty_map_key(&mut root, "enabledPlugins");
            write_json_atomically_with_backup(&path, &Value::Object(root), ".ai-pm.bak")?;
            cleared_layers.push(if scope == "local" { "本机覆盖" } else { "共享配置" });
        }
    }
    if cleared_layers.is_empty() {
        return Ok(format!("插件 {id} 当前没有项目级覆盖，已处于全局继承状态"));
    }
    Ok(format!(
        "已移除插件 {id} 的{}，恢复全局继承",
        cleared_layers.join("与")
    ))
}

fn sanitize_skill_override_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.len() > 200 {
        return Err("无效的 Skill 名称".to_string());
    }
    if trimmed.contains("..") || trimmed.chars().any(char::is_control) {
        return Err(format!("Skill 名称包含非法字符: \"{trimmed}\""));
    }
    Ok(trimmed.to_string())
}

fn validate_skill_override_mode(mode: &str) -> Result<String, String> {
    let m = mode.trim();
    if matches!(m, "on" | "name-only" | "user-invocable-only" | "off") {
        Ok(m.to_string())
    } else {
        Err(format!(
            "无效的 skillOverrides 模式: \"{m}\"（仅支持 on / name-only / user-invocable-only / off）"
        ))
    }
}

/// Batch-update `skillOverrides` in `.claude/settings.local.json` or `.claude/settings.json`.
/// `mode == None` or `Some("")` removes that key from the target scope.
pub fn set_project_skill_overrides(
    project_path: &str,
    updates: &[SkillOverrideUpdate],
    scope: &str,
) -> Result<String, String> {
    if updates.is_empty() {
        return Ok("未选择任何 Skill，未做修改".to_string());
    }
    let proj_dir = Path::new(project_path);
    if !proj_dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let path = settings_path_for_scope(proj_dir, scope)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建 .claude 目录失败: {e}"))?;
    }
    let mut root = read_settings_object_strict(&path)?;
    let overrides_val = root
        .entry("skillOverrides".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let overrides_obj = overrides_val
        .as_object_mut()
        .ok_or_else(|| format!("{} 中的 skillOverrides 不是对象", path.display()))?;

    let mut applied = 0usize;
    let mut cleared = 0usize;
    for upd in updates {
        let name = sanitize_skill_override_name(&upd.skill_name)?;
        match upd.mode.as_deref().map(str::trim) {
            None | Some("") => {
                if overrides_obj.remove(&name).is_some() {
                    cleared += 1;
                }
            }
            Some(raw_mode) => {
                let valid = validate_skill_override_mode(raw_mode)?;
                overrides_obj.insert(name, Value::String(valid));
                applied += 1;
            }
        }
    }
    prune_empty_map_key(&mut root, "skillOverrides");
    write_json_atomically_with_backup(&path, &Value::Object(root), ".ai-pm.bak")?;

    let scope_label = if scope == "local" {
        "本机 settings.local.json"
    } else {
        "共享 settings.json"
    };
    if applied > 0 && cleared > 0 {
        Ok(format!(
            "已在{scope_label}更新 {applied} 项并清除 {cleared} 项 Skill 覆盖"
        ))
    } else if applied > 0 {
        Ok(format!("已在{scope_label}更新 {applied} 项 Skill 覆盖"))
    } else {
        Ok(format!("已从{scope_label}清除 {cleared} 项 Skill 覆盖"))
    }
}

/// Remove project-level `skillOverrides` entries from both local and shared layers so the skill inherits global default.
pub fn clear_project_skill_override(project_path: &str, skill_name: &str) -> Result<String, String> {
    let name = sanitize_skill_override_name(skill_name)?;
    let proj_dir = Path::new(project_path);
    if !proj_dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let mut cleared_layers = Vec::new();
    for scope in ["local", "shared"] {
        let path = settings_path_for_scope(proj_dir, scope)?;
        if !path.is_file() {
            continue;
        }
        let mut root = read_settings_object_strict(&path)?;
        let removed = root
            .get_mut("skillOverrides")
            .and_then(|v| v.as_object_mut())
            .map(|m| m.remove(&name).is_some())
            .unwrap_or(false);
        if removed {
            prune_empty_map_key(&mut root, "skillOverrides");
            write_json_atomically_with_backup(&path, &Value::Object(root), ".ai-pm.bak")?;
            cleared_layers.push(if scope == "local" { "本机覆盖" } else { "共享配置" });
        }
    }
    if cleared_layers.is_empty() {
        return Ok(format!("Skill {name} 当前未设置项目级覆盖"));
    }
    Ok(format!(
        "已移除 Skill {name} 的{}，恢复全局默认",
        cleared_layers.join("与")
    ))
}

fn sanitize_permission_rule(rule: &str) -> Result<String, String> {
    let trimmed = rule.trim();
    if trimmed.is_empty() || trimmed.len() > 300 {
        return Err("权限规则为空或过长".to_string());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("权限规则包含控制字符".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn update_project_behavior_settings(
    project_path: &str,
    input: &UpdateBehaviorSettingsInput,
) -> Result<String, String> {
    let proj_dir = Path::new(project_path);
    if !proj_dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let path = settings_path_for_scope(proj_dir, &input.scope)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建 .claude 目录失败: {e}"))?;
    }
    let mut root = read_settings_object_strict(&path)?;
    let mut changed = Vec::new();

    let set_or_clear = |obj: &mut Map<String, Value>, key: &str, value: Option<&str>| {
        match value.map(str::trim) {
            Some("") => {
                obj.remove(key);
            }
            Some(v) => {
                obj.insert(key.to_string(), Value::String(v.to_string()));
            }
            None => {}
        }
    };

    if let Some(v) = input.default_mode.as_deref() {
        let perms_val = root
            .entry("permissions".to_string())
            .or_insert_with(|| Value::Object(Map::new()));
        let perms = perms_val
            .as_object_mut()
            .ok_or_else(|| format!("{} 中的 permissions 不是对象", path.display()))?;
        set_or_clear(perms, "defaultMode", Some(v));
        changed.push("默认权限模式");
    }
    if let Some(v) = input.model.as_deref() {
        set_or_clear(&mut root, "model", Some(v));
        changed.push("项目模型");
    }
    if let Some(v) = input.output_style.as_deref() {
        set_or_clear(&mut root, "outputStyle", Some(v));
        changed.push("输出风格");
    }
    let clean_rules = |rules: &[String]| -> Result<Vec<Value>, String> {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for r in rules {
            let clean = sanitize_permission_rule(r)?;
            if seen.insert(clean.clone()) {
                out.push(Value::String(clean));
            }
        }
        Ok(out)
    };
    if let Some(rules) = input.allow_rules.as_deref() {
        let arr = clean_rules(rules)?;
        changed.push("允许规则");
        let perms_val = root
            .entry("permissions".to_string())
            .or_insert_with(|| Value::Object(Map::new()));
        let perms = perms_val
            .as_object_mut()
            .ok_or_else(|| format!("{} 中的 permissions 不是对象", path.display()))?;
        if arr.is_empty() {
            perms.remove("allow");
        } else {
            perms.insert("allow".to_string(), Value::Array(arr));
        }
    }
    if let Some(rules) = input.deny_rules.as_deref() {
        let arr = clean_rules(rules)?;
        changed.push("拒绝规则");
        let perms_val = root
            .entry("permissions".to_string())
            .or_insert_with(|| Value::Object(Map::new()));
        let perms = perms_val
            .as_object_mut()
            .ok_or_else(|| format!("{} 中的 permissions 不是对象", path.display()))?;
        if arr.is_empty() {
            perms.remove("deny");
        } else {
            perms.insert("deny".to_string(), Value::Array(arr));
        }
    }
    prune_empty_map_key(&mut root, "permissions");

    write_json_atomically_with_backup(&path, &Value::Object(root), ".ai-pm.bak")?;
    let scope_label = if input.scope == "local" { "本机" } else { "共享" };
    Ok(format!(
        "已更新{scope_label}项目配置：{}",
        if changed.is_empty() { "无字段改动".to_string() } else { changed.join("、") }
    ))
}

fn safe_file_name_stem(name: &str, label: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.len() > 80 {
        return Err(format!("{label}名称不能为空且不超过 80 个字符"));
    }
    if trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.starts_with('.')
        || trimmed.chars().any(|c| matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        || trimmed.chars().any(char::is_control)
    {
        return Err(format!("{label}名称包含非法字符: \"{trimmed}\""));
    }
    Ok(trimmed.to_string())
}

fn project_scope_dir(project_path: &str, sub: &str) -> Result<PathBuf, String> {
    let proj_dir = Path::new(project_path);
    if !proj_dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let dir = proj_dir.join(".claude").join(sub);
    Ok(dir)
}

fn ensure_within(child: &Path, parent: &Path) -> Result<(), String> {
    let canon_parent = fs::canonicalize(parent).map_err(|e| format!("目录不可访问: {e}"))?;
    let canon_child = fs::canonicalize(child).map_err(|e| format!("路径不可访问: {e}"))?;
    if !canon_child.starts_with(&canon_parent) || canon_child == canon_parent {
        return Err("拒绝操作项目 .claude 目录之外的路径".to_string());
    }
    Ok(())
}

fn find_global_item_path(kind: &str, item_name: &str, home: Option<&Path>) -> Result<PathBuf, String> {
    let home_buf = home.map(PathBuf::from).or_else(home_dir);
    let claude_dir = home_buf
        .ok_or_else(|| "无法定位用户主目录".to_string())?
        .join(".claude");
    let cleaned = item_name.trim();
    if cleaned.is_empty()
        || cleaned.contains("..")
        || cleaned.chars().any(char::is_control)
    {
        return Err("无效的全局条目名称".to_string());
    }
    match kind {
        "skill" => {
            if cleaned.contains('/') || cleaned.contains('\\') {
                return Err("无效的技能目录名".to_string());
            }
            let p = claude_dir.join("skills").join(cleaned);
            if !p.is_dir() || !p.join("SKILL.md").is_file() {
                return Err("全局技能不存在或缺少 SKILL.md".to_string());
            }
            Ok(p)
        }
        "command" | "agent" => {
            let mut candidate = claude_dir.join(if kind == "command" { "commands" } else { "agents" }).join(format!("{cleaned}.md"));
            if candidate.is_file() {
                return Ok(candidate);
            }
            candidate = claude_dir
                .join(if kind == "command" { "commands" } else { "agents" })
                .join(cleaned);
            if candidate.is_file() {
                return Ok(candidate);
            }
            Err(format!("全局 {kind} 条目不存在: {cleaned}"))
        }
        "workflow" => {
            let root = claude_dir.join("workflows");
            for ext in ["js", "mjs"] {
                let p = root.join(format!("{cleaned}.{ext}"));
                if p.is_file() {
                    return Ok(p);
                }
            }
            Err(format!("全局工作流不存在: {cleaned}"))
        }
        _ => Err(format!("不支持的导入类型: {kind}")),
    }
}

/// Copy a global skill/command/agent/workflow into the current project without touching the global source.
pub fn import_global_item_to_project(
    project_path: &str,
    kind: &str,
    item_name: &str,
) -> Result<String, String> {
    let src = find_global_item_path(kind, item_name, None)?;
    match kind {
        "skill" => {
            let dir_name = src
                .file_name()
                .and_then(|s| s.to_str())
                .ok_or_else(|| "技能目录名无效".to_string())?;
            let root = project_scope_dir(project_path, "skills")?;
            let dst = root.join(dir_name);
            if dst.exists() {
                return Err(format!("项目内已存在技能 {dir_name}"));
            }
            copy_dir_recursive(&src, &dst)?;
            Ok(format!("已将全局技能 {dir_name} 复制到项目 .claude/skills/"))
        }
        "command" | "agent" => {
            let root = project_scope_dir(project_path, if kind == "command" { "commands" } else { "agents" })?;
            fs::create_dir_all(&root).map_err(|e| format!("创建目录失败: {e}"))?;
            let file_name = src
                .file_name()
                .and_then(|s| s.to_str())
                .ok_or_else(|| "文件名为空".to_string())?;
            let dst = root.join(file_name);
            if dst.exists() {
                return Err(format!("项目内已存在同名 {}: {file_name}", if kind == "command" { "命令" } else { "Agent" }));
            }
            fs::copy(&src, &dst).map_err(|e| format!("复制文件失败: {e}"))?;
            Ok(format!(
                "已将全局{} {file_name} 复制到项目 .claude/{}",
                if kind == "command" { "命令" } else { "Agent" },
                if kind == "command" { "commands" } else { "agents" }
            ))
        }
        "workflow" => {
            let root = project_scope_dir(project_path, "workflows")?;
            fs::create_dir_all(&root).map_err(|e| format!("创建目录失败: {e}"))?;
            let file_name = src
                .file_name()
                .and_then(|s| s.to_str())
                .ok_or_else(|| "文件名为空".to_string())?;
            let dst = root.join(file_name);
            if dst.exists() {
                return Err(format!("项目内已存在同名工作流: {file_name}"));
            }
            fs::copy(&src, &dst).map_err(|e| format!("复制文件失败: {e}"))?;
            Ok(format!("已将全局工作流 {file_name} 复制到项目 .claude/workflows/"))
        }
        _ => Err(format!("不支持的项目条目类型: {kind}")),
    }
}

/// Delete a project-local skill copy / command / agent / workflow. NEVER touches global files.
pub fn remove_project_item(project_path: &str, kind: &str, item_name: &str) -> Result<String, String> {
    let cleaned = item_name.trim();
    if cleaned.is_empty() || cleaned.contains("..") || cleaned.chars().any(char::is_control) {
        return Err("无效的项目条目名称".to_string());
    }
    match kind {
        "skill" => remove_project_skill(project_path, cleaned),
        "command" | "agent" => {
            let dir = project_scope_dir(project_path, if kind == "command" { "commands" } else { "agents" })?;
            let target = dir.join(format!("{cleaned}.md"));
            let target = if target.is_file() { target } else { dir.join(cleaned) };
            if !target.is_file() {
                return Err("项目内未找到该条目".to_string());
            }
            ensure_within(&target, &dir)?;
            fs::remove_file(&target).map_err(|e| format!("删除失败: {e}"))?;
            Ok(format!("已从项目移除{} {cleaned}（全局条目未受影响）", if kind == "command" { "命令" } else { "Agent" }))
        }
        "workflow" => {
            let dir = project_scope_dir(project_path, "workflows")?;
            let mut target = dir.join(format!("{cleaned}.js"));
            if !target.is_file() {
                target = dir.join(format!("{cleaned}.mjs"));
            }
            if !target.is_file() {
                target = dir.join(cleaned);
            }
            if !target.is_file() {
                return Err("项目内未找到该工作流".to_string());
            }
            ensure_within(&target, &dir)?;
            fs::remove_file(&target).map_err(|e| format!("删除失败: {e}"))?;
            Ok(format!("已从项目移除工作流 {cleaned}（全局工作流未受影响）"))
        }
        _ => Err(format!("不支持的项目条目类型: {kind}")),
    }
}

pub fn create_project_agent(
    project_path: &str,
    name: &str,
    template: &str,
    description: Option<String>,
) -> Result<String, String> {
    let stem = safe_file_name_stem(name, "Agent")?;
    let dir = project_scope_dir(project_path, "agents")?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建 agents 目录失败: {e}"))?;
    let target = dir.join(format!("{stem}.md"));
    if target.exists() {
        return Err(format!("项目内已存在 Agent: {stem}"));
    }
    let desc = description
        .map(|d| d.trim().chars().take(120).collect::<String>())
        .filter(|d| !d.is_empty())
        .unwrap_or_else(|| format!("{stem} 项目专属子代理"));
    let body = match template {
        "reviewer" => format!(
            "---\nname: {stem}\ndescription: \"{desc}（只读审查，不修改文件）\"\nmodel: inherit\ntools: Read, Grep, Glob, Bash\n---\n\n你是一名严格的只读审查 Agent。\n\n职责：\n1. 阅读指定范围代码，定位正确性、安全、性能与可维护性问题；\n2. 每条结论必须给出文件路径与行号依据，禁止臆测；\n3. 输出按严重程度排序的问题清单，并给出最小修复建议；\n4. 不直接修改任何文件。\n\n输出格式：\n- 结论摘要（1~3 句）\n- 问题清单（严重度 / 位置 / 证据 / 建议）\n- 遗留风险与待确认项\n"
        ),
        _ => format!(
            "---\nname: {stem}\ndescription: \"{desc}\"\nmodel: inherit\ntools: Read, Edit, Write, Grep, Glob, Bash\n---\n\n你是一名项目专属实现 Agent。\n\n职责：\n1. 严格按照分配的任务范围做最小侵入改动；\n2. 改动前先阅读相关代码与约定，遵循项目既有风格；\n3. 完成后自检并简要汇报：改了哪些文件、为什么、如何验证；\n4. 不擅自扩大改动范围。\n"
        ),
    };
    fs::write(&target, body).map_err(|e| format!("写入 Agent 文件失败: {e}"))?;
    Ok(format!("已创建项目 Agent：.claude/agents/{stem}.md"))
}

pub fn create_project_workflow(
    project_path: &str,
    name: &str,
    template: &str,
    description: Option<String>,
) -> Result<String, String> {
    let stem = safe_file_name_stem(name, "工作流")?;
    let dir = project_scope_dir(project_path, "workflows")?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建 workflows 目录失败: {e}"))?;
    let target = dir.join(format!("{stem}.js"));
    if target.exists() {
        return Err(format!("项目内已存在工作流: {stem}"));
    }
    let desc = description
        .map(|d| d.trim().chars().take(160).collect::<String>())
        .filter(|d| !d.is_empty())
        .unwrap_or_else(|| format!("{stem} 多阶段编排工作流"));
    let body = match template {
        "pipeline" => format!(
            "export const meta = {{\n  name: '{stem}',\n  description: '{desc}',\n  phases: [\n    {{ title: 'Review' }},\n    {{ title: 'Verify' }},\n  ],\n}}\n\nconst DIMENSIONS = [\n  {{ key: 'correctness', prompt: '审查正确性与边界条件' }},\n  {{ key: 'security', prompt: '审查安全风险与权限问题' }},\n]\n\nconst results = await pipeline(\n  DIMENSIONS,\n  (d) => agent(d.prompt, {{ label: `review:${{d.key}}`, phase: 'Review' }}),\n  async (review) => ({{ key: 'verify', verdict: await agent(`核验以下结论是否成立：\\n${{review}}`, {{ label: 'verify', phase: 'Verify' }}) }})\n)\n\nreturn results\n"
        ),
        _ => format!(
            "export const meta = {{\n  name: '{stem}',\n  description: '{desc}',\n  phases: [\n    {{ title: 'Analyze' }},\n    {{ title: 'Implement' }},\n  ],\n}}\n\nconst analysis = await agent('分析任务范围与约束，给出最小改动方案', {{ phase: 'Analyze' }})\nconst impl = await agent(`按以下方案实施：\\n${{analysis}}`, {{ phase: 'Implement' }})\n\nreturn {{ analysis, impl }}\n"
        ),
    };
    fs::write(&target, body).map_err(|e| format!("写入工作流文件失败: {e}"))?;
    Ok(format!("已创建项目工作流：.claude/workflows/{stem}.js"))
}

pub fn create_project_rule(
    project_path: &str,
    name: &str,
    paths_filter: Option<String>,
    description: Option<String>,
) -> Result<String, String> {
    let stem = safe_file_name_stem(name, "规则")?;
    let dir = project_scope_dir(project_path, "rules")?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建 rules 目录失败: {e}"))?;
    let target = dir.join(format!("{stem}.md"));
    if target.exists() {
        return Err(format!("项目内已存在规则: {stem}"));
    }
    let paths = paths_filter
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty());
    let desc = description
        .map(|d| d.trim().chars().take(160).collect::<String>())
        .filter(|d| !d.is_empty());
    let mut body = String::from("---\n");
    if let Some(d) = desc {
        body.push_str(&format!("description: \"{d}\"\n"));
    }
    if let Some(p) = &paths {
        body.push_str(&format!("paths: {p}\n"));
    }
    body.push_str("---\n\n# 规则说明\n\n- 适用的文件范围：\n- 必须遵循的约定：\n- 禁止事项：\n");
    fs::write(&target, body).map_err(|e| format!("写入规则文件失败: {e}"))?;
    Ok(format!("已创建项目规则：.claude/rules/{stem}.md"))
}

pub fn create_project_local_md(project_path: &str) -> Result<String, String> {
    let proj_dir = Path::new(project_path);
    if !proj_dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let target = proj_dir.join("CLAUDE.local.md");
    if target.exists() {
        return Err("项目内已存在 CLAUDE.local.md".to_string());
    }
    let body = "# 本机私有指令（CLAUDE.local.md）\n\n> 仅本机生效，建议加入 .gitignore，不会提交到仓库。\n\n- 本机常用命令与路径：\n- 个人偏好与禁忌：\n";
    fs::write(&target, body).map_err(|e| format!("写入 CLAUDE.local.md 失败: {e}"))?;
    Ok("已创建本机私有指令文件 CLAUDE.local.md".to_string())
}

/// Delete a project-local rule file; only paths inside `.claude/rules` are accepted.
pub fn remove_project_rule(project_path: &str, relative_path: &str) -> Result<String, String> {
    let proj_dir = Path::new(project_path);
    if !proj_dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let cleaned = relative_path.trim().replace('\\', "/");
    if cleaned.is_empty()
        || cleaned.contains("..")
        || !cleaned.starts_with(".claude/rules/")
        || !cleaned.to_lowercase().ends_with(".md")
        || cleaned.chars().any(char::is_control)
    {
        return Err("仅允许删除项目 .claude/rules/*.md 规则文件".to_string());
    }
    let rules_root = proj_dir.join(".claude").join("rules");
    let target = proj_dir.join(&cleaned);
    if !target.is_file() {
        return Err("项目内未找到该规则文件".to_string());
    }
    ensure_within(&target, &rules_root)?;
    fs::remove_file(&target).map_err(|e| format!("删除规则失败: {e}"))?;
    Ok(format!("已删除项目规则：{cleaned}"))
}

// --- Claude Session Activity & Project Memory (cwd-aware to avoid Chinese slug collisions!) ---

struct ScannedProjectDir {
    dir_path: PathBuf,
    distinct_cwds: HashSet<String>,
    sessions_by_cwd: HashMap<String, Vec<ClaudeSessionInfo>>,
    memory_files: Vec<MemoryFileInfo>,
}

#[derive(Clone)]
struct JsonlMetaCacheEntry {
    mtime_secs: i64,
    size_bytes: u64,
    cwd: Option<String>,
    first_prompt: Option<String>,
    session_name: Option<String>,
}

fn jsonl_meta_cache() -> &'static Mutex<HashMap<PathBuf, JsonlMetaCacheEntry>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, JsonlMetaCacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn read_jsonl_metadata(file_path: &Path) -> (Option<String>, Option<String>, Option<String>) {
    let meta = fs::metadata(file_path).ok();
    let sig = meta.as_ref().and_then(|m| {
        let mtime = m
            .modified()
            .ok()?
            .duration_since(UNIX_EPOCH)
            .ok()?
            .as_secs() as i64;
        Some((mtime, m.len()))
    });

    if let Some((mtime_secs, size_bytes)) = sig {
        if let Ok(cache) = jsonl_meta_cache().lock() {
            if let Some(hit) = cache.get(file_path) {
                if hit.mtime_secs == mtime_secs && hit.size_bytes == size_bytes {
                    return (
                        hit.cwd.clone(),
                        hit.first_prompt.clone(),
                        hit.session_name.clone(),
                    );
                }
            }
        }
    }

    let Ok(mut file) = fs::File::open(file_path) else {
        return (None, None, None);
    };
    // Bounded 32 KB prefix read prevents huge single-line base64/tool payloads from stalling scans
    let mut buf = vec![0u8; 32 * 1024];
    let n = file.read(&mut buf).unwrap_or(0);
    if n == 0 {
        return (None, None, None);
    }
    let chunk = String::from_utf8_lossy(&buf[..n]);
    let mut cwd: Option<String> = None;
    let mut first_prompt: Option<String> = None;
    let mut session_name: Option<String> = None;

    for line in chunk.lines().take(40) {
        if line.trim().is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if cwd.is_none() {
            if let Some(c) = val.get("cwd").and_then(|v| v.as_str()) {
                cwd = Some(c.to_string());
            }
        }
        let row_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if row_type == "custom-title" {
            if let Some(t) = val
                .get("customTitle")
                .and_then(|v| v.as_str())
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
            {
                session_name = Some(t.to_string());
            }
        } else if row_type == "agent-name" && session_name.is_none() {
            if let Some(t) = val
                .get("agentName")
                .and_then(|v| v.as_str())
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
            {
                session_name = Some(t.to_string());
            }
        }
        if first_prompt.is_none() && row_type == "user" {
            if let Some(content) = val.get("message").and_then(|m| m.get("content")) {
                let text = if let Some(s) = content.as_str() {
                    Some(s.to_string())
                } else if let Some(arr) = content.as_array() {
                    arr.iter().find_map(|block| {
                        if block.get("type").and_then(|t| t.as_str()) == Some("text") {
                            block
                                .get("text")
                                .and_then(|t| t.as_str())
                                .map(|s| s.to_string())
                        } else {
                            None
                        }
                    })
                } else {
                    None
                };
                if let Some(t) = text {
                    let cleaned = t.trim().replace('\n', " ");
                    if !cleaned.is_empty() && !cleaned.starts_with("<command-") {
                        let snippet: String = cleaned.chars().take(120).collect();
                        first_prompt = Some(snippet);
                    }
                }
            }
        }
        if cwd.is_some() && first_prompt.is_some() && session_name.is_some() {
            break;
        }
    }
    if let Some((mtime_secs, size_bytes)) = sig {
        if let Ok(mut cache) = jsonl_meta_cache().lock() {
            if cache.len() > 4096 {
                cache.clear();
            }
            cache.insert(
                file_path.to_path_buf(),
                JsonlMetaCacheEntry {
                    mtime_secs,
                    size_bytes,
                    cwd: cwd.clone(),
                    first_prompt: first_prompt.clone(),
                    session_name: session_name.clone(),
                },
            );
        }
    }
    (cwd, first_prompt, session_name)
}

fn load_job_session_names() -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Some(home) = dirs::home_dir() else {
        return map;
    };
    let claude_dir = home.join(".claude");
    for sub in ["jobs", "jobs-stealth"] {
        let dir = claude_dir.join(sub);
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let state_file = entry.path().join("state.json");
            let Ok(raw) = fs::read_to_string(&state_file) else {
                continue;
            };
            let Ok(val) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            let Some(name) = val
                .get("name")
                .and_then(|v| v.as_str())
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            for field in ["sessionId", "resumeSessionId"] {
                if let Some(sid) = val.get(field).and_then(|v| v.as_str()) {
                    map.entry(sid.to_string())
                        .or_insert_with(|| name.to_string());
                }
            }
        }
    }
    map
}

fn scan_claude_projects_store() -> Vec<ScannedProjectDir> {
    use rayon::prelude::*;

    let Some(root) = claude_projects_dir() else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(&root) else {
        return Vec::new();
    };
    let subdirs: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect();

    subdirs
        .into_par_iter()
        .filter_map(|dir| {
            let Ok(files) = fs::read_dir(&dir) else {
                return None;
            };
            let mut distinct_cwds: HashSet<String> = HashSet::new();
            let mut sessions_by_cwd: HashMap<String, Vec<ClaudeSessionInfo>> = HashMap::new();

            for f in files.flatten() {
                let fp = f.path();
                if fp
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| e.eq_ignore_ascii_case("jsonl"))
                    .unwrap_or(false)
                {
                    let mtime = file_mtime_secs(&fp).unwrap_or(0);
                    let sid = fp
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .unwrap_or("")
                        .to_string();
                    let (cwd_opt, first_prompt, session_name) = read_jsonl_metadata(&fp);
                    if let Some(cwd_raw) = cwd_opt {
                        let key = path_key(&cwd_raw);
                        distinct_cwds.insert(key.clone());
                        sessions_by_cwd.entry(key).or_default().push(ClaudeSessionInfo {
                            session_id: sid,
                            session_name,
                            modified_ts: mtime,
                            first_prompt,
                            file_path: fp.to_string_lossy().to_string(),
                        });
                    }
                }
            }

            let mut memory_files = Vec::new();
            let mem_dir = dir.join("memory");
            if mem_dir.is_dir() {
                if let Ok(m_entries) = fs::read_dir(&mem_dir) {
                    for mf in m_entries.flatten() {
                        let mp = mf.path();
                        if mp.is_file()
                            && mp
                                .extension()
                                .and_then(|e| e.to_str())
                                .map(|e| e.eq_ignore_ascii_case("md"))
                                .unwrap_or(false)
                        {
                            if let Ok(meta) = fs::metadata(&mp) {
                                let name = mp
                                    .file_name()
                                    .and_then(|s| s.to_str())
                                    .unwrap_or("")
                                    .to_string();
                                let modified_ts = meta
                                    .modified()
                                    .ok()
                                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                                    .map(|d| d.as_secs() as i64);
                                memory_files.push(MemoryFileInfo {
                                    name,
                                    full_path: mp.to_string_lossy().to_string(),
                                    modified_ts,
                                    size_bytes: meta.len(),
                                });
                            }
                        }
                    }
                }
            }
            memory_files.sort_by(|a, b| {
                let a_idx = if a.name.eq_ignore_ascii_case("MEMORY.md") { 0 } else { 1 };
                let b_idx = if b.name.eq_ignore_ascii_case("MEMORY.md") { 0 } else { 1 };
                a_idx.cmp(&b_idx).then(a.name.cmp(&b.name))
            });

            Some(ScannedProjectDir {
                dir_path: dir,
                distinct_cwds,
                sessions_by_cwd,
                memory_files,
            })
        })
        .collect()
}

fn read_claude_json_activity_map() -> HashMap<String, (Option<i64>, Option<String>)> {
    let mut map: HashMap<String, (Option<i64>, Option<String>)> = HashMap::new();
    let Some(cj_path) = claude_json_path() else {
        return map;
    };
    let Ok(raw) = fs::read_to_string(&cj_path) else {
        return map;
    };
    let Ok(root) = serde_json::from_str::<Value>(&raw) else {
        return map;
    };
    let Some(projects_obj) = root.get("projects").and_then(|v| v.as_object()) else {
        return map;
    };

    for (k, v) in projects_obj {
        let key = path_key(k);
        let ts = v
            .get("lastSessionModified")
            .and_then(|x| x.as_i64())
            .map(|n| if n > 10_000_000_000 { n / 1000 } else { n })
            .or_else(|| {
                v.get("lastStartTime")
                    .and_then(|x| x.as_i64())
                    .map(|n| if n > 10_000_000_000 { n / 1000 } else { n })
            });
        let prompt = v
            .get("lastSessionFirstPrompt")
            .and_then(|x| x.as_str())
            .map(|s| s.trim().chars().take(120).collect::<String>())
            .filter(|s| !s.is_empty());

        let entry = map.entry(key).or_insert((None, None));
        if let Some(t) = ts {
            if entry.0.is_none_or(|cur| t > cur) {
                entry.0 = Some(t);
                if prompt.is_some() {
                    entry.1 = prompt;
                }
            }
        } else if entry.1.is_none() && prompt.is_some() {
            entry.1 = prompt;
        }
    }
    map
}

fn merge_live_agent_jobs_activity(
    out: &mut HashMap<String, ClaudeActivitySummary>,
    claude_dir: &Path,
) {
    let jobs_dir = claude_dir.join("jobs");
    let Ok(entries) = fs::read_dir(&jobs_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let state_file = entry.path().join("state.json");
        let Ok(raw) = fs::read_to_string(&state_file) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let Some(cwd) = val
            .get("cwd")
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let parsed_ts = val
            .get("updatedAt")
            .and_then(|v| v.as_str())
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|dt| dt.timestamp());
        let file_ts = file_mtime_secs(&state_file);
        let best_ts = match (parsed_ts, file_ts) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };
        if let Some(ts) = best_ts.filter(|&t| t > 0) {
            let key = path_key(cwd);
            let item = out.entry(key).or_default();
            if item.last_active_ts.is_none_or(|cur| ts > cur) {
                item.last_active_ts = Some(ts);
            }
        }
    }
}

pub fn lookup_claude_activity_for_project(
    map: &HashMap<String, ClaudeActivitySummary>,
    project_path: &str,
) -> ClaudeActivitySummary {
    let target = path_key(project_path);
    if target.is_empty() {
        return ClaudeActivitySummary::default();
    }
    let child_prefix = format!("{target}\\");
    let mut merged = ClaudeActivitySummary::default();
    for (k, v) in map {
        if *k == target || k.starts_with(&child_prefix) {
            merged.session_count = merged.session_count.saturating_add(v.session_count);
            merged.memory_count = merged.memory_count.max(v.memory_count);
            if let Some(ts) = v.last_active_ts {
                if merged.last_active_ts.is_none_or(|cur| ts > cur) {
                    merged.last_active_ts = Some(ts);
                    if v.last_prompt_preview.is_some() {
                        merged.last_prompt_preview = v.last_prompt_preview.clone();
                    }
                }
            } else if merged.last_prompt_preview.is_none() && v.last_prompt_preview.is_some() {
                merged.last_prompt_preview = v.last_prompt_preview.clone();
            }
        }
    }
    merged
}

pub fn build_all_claude_activity_map() -> HashMap<String, ClaudeActivitySummary> {
    let cj_map = read_claude_json_activity_map();
    let scanned = scan_claude_projects_store();
    let mut out: HashMap<String, ClaudeActivitySummary> = HashMap::new();

    for (k, (ts, prompt)) in cj_map {
        out.insert(
            k,
            ClaudeActivitySummary {
                last_active_ts: ts,
                last_prompt_preview: prompt,
                session_count: 0,
                memory_count: 0,
            },
        );
    }

    for dir_info in scanned {
        let mem_count = dir_info.memory_files.len() as u32;
        for (cwd_key, mut sessions) in dir_info.sessions_by_cwd {
            sessions.sort_by_key(|s| std::cmp::Reverse(s.modified_ts));
            let entry = out.entry(cwd_key).or_default();
            entry.session_count += sessions.len() as u32;
            entry.memory_count = entry.memory_count.max(mem_count);
            if let Some(latest) = sessions.first() {
                if latest.modified_ts > 0
                    && entry.last_active_ts.is_none_or(|cur| latest.modified_ts > cur)
                {
                    entry.last_active_ts = Some(latest.modified_ts);
                    if latest.first_prompt.is_some() {
                        entry.last_prompt_preview = latest.first_prompt.clone();
                    }
                }
            }
        }
    }

    if let Some(home) = dirs::home_dir() {
        merge_live_agent_jobs_activity(&mut out, &home.join(".claude"));
    }

    out
}

pub fn inspect_project_docs_and_memory(project_path: &str) -> ProjectDocsAndMemory {
    let target_key = path_key(project_path);
    let cj_map = read_claude_json_activity_map();
    let scanned = scan_claude_projects_store();

    let mut summary = ClaudeActivitySummary::default();
    if let Some((ts, prompt)) = cj_map.get(&target_key) {
        summary.last_active_ts = *ts;
        summary.last_prompt_preview = prompt.clone();
    }

    let mut recent_sessions: Vec<ClaudeSessionInfo> = Vec::new();
    let mut memory_files: Vec<MemoryFileInfo> = Vec::new();
    let mut seen_mem_paths: HashSet<String> = HashSet::new();
    let mut shared_warning = false;

    // Exact slug helper (non-ASCII/punct -> '-') only used when a Claude project dir has NO .jsonl cwds yet
    let norm_path = normalize_display_path(project_path);
    let has_non_ascii = !norm_path.is_ascii();
    let expected_slug: String = norm_path
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();

    for dir_info in scanned {
        let matched_by_cwd = dir_info.sessions_by_cwd.contains_key(&target_key);
        let dir_name = dir_info
            .dir_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        // Prevent Chinese slug collisions from leaking another project's memory:
        // if a directory already has recorded cwds and NONE match target_key, it belongs to another project.
        let matched_by_empty_slug =
            dir_info.distinct_cwds.is_empty() && dir_name.eq_ignore_ascii_case(&expected_slug);

        if matched_by_cwd || matched_by_empty_slug {
            if dir_info.distinct_cwds.len() > 1 || (matched_by_empty_slug && has_non_ascii) {
                shared_warning = true;
            }
            if let Some(sessions) = dir_info.sessions_by_cwd.get(&target_key) {
                recent_sessions.extend(sessions.iter().cloned());
            }
            for mf in dir_info.memory_files {
                if seen_mem_paths.insert(mf.full_path.to_lowercase()) {
                    memory_files.push(mf);
                }
            }
        }
    }

    let job_names = load_job_session_names();
    for s in &mut recent_sessions {
        if let Some(name) = job_names.get(&s.session_id) {
            s.session_name = Some(name.clone());
        }
    }

    recent_sessions.sort_by_key(|s| std::cmp::Reverse(s.modified_ts));
    summary.session_count = recent_sessions.len() as u32;
    summary.memory_count = memory_files.len() as u32;
    if let Some(latest) = recent_sessions.first() {
        if latest.modified_ts > 0
            && summary
                .last_active_ts
                .is_none_or(|cur| latest.modified_ts > cur)
        {
            summary.last_active_ts = Some(latest.modified_ts);
            if latest.first_prompt.is_some() {
                summary.last_prompt_preview = latest.first_prompt.clone();
            }
        }
    }
    recent_sessions.truncate(15);

    ProjectDocsAndMemory {
        summary,
        recent_sessions,
        memory_files,
        memory_dir_shared_warning: shared_warning,
    }
}

pub fn read_memory_file_content(full_path: &str) -> Result<String, String> {
    let Some(base_root) = claude_projects_dir() else {
        return Err("找不到 Claude projects 目录".to_string());
    };
    let canon_base = fs::canonicalize(&base_root).map_err(|e| e.to_string())?;
    let canon_target = fs::canonicalize(full_path).map_err(|e| format!("文件不可访问: {e}"))?;
    if !canon_target.starts_with(&canon_base) {
        return Err("拒绝读取 Claude Memory 目录之外的文件".to_string());
    }
    let bytes = fs::read(&canon_target).map_err(|e| e.to_string())?;
    const MAX_BYTES: usize = 256 * 1024;
    let slice = &bytes[..bytes.len().min(MAX_BYTES)];
    Ok(String::from_utf8_lossy(slice).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn test_parse_markdown_frontmatter() {
        let md = "---\nname: demo-skill\ndescription: A concise skill\n  that spans two lines\n---\n# Body";
        let (name, desc) = parse_markdown_frontmatter(md);
        assert_eq!(name.as_deref(), Some("demo-skill"));
        assert_eq!(desc.as_deref(), Some("A concise skill that spans two lines"));
    }

    #[test]
    fn test_summarize_mcp_entry_strips_secrets() {
        let val = serde_json::json!({
            "type": "http",
            "url": "https://api.example.com/mcp?api_key=SECRET123",
            "headers": { "Authorization": "Bearer TOP_SECRET" },
            "env": { "API_KEY": "SHOULD_NEVER_APPEAR" }
        });
        let view = summarize_mcp_entry("qcc-risk", &val, "global", true);
        assert_eq!(view.group, "qcc");
        assert_eq!(view.transport, "http");
        assert!(!view.target_summary.contains("SECRET123"));
        assert!(!view.target_summary.contains("TOP_SECRET"));
        assert!(!view.target_summary.contains("SHOULD_NEVER_APPEAR"));
    }

    #[test]
    fn test_set_project_disabled_mcp_servers_updates_all_case_variants() {
        let dir = tempdir().unwrap();
        let cj = dir.path().join(".claude.json");
        fs::write(
            &cj,
            r#"{
              "mcpServers": { "qcc-risk": { "type": "http", "url": "https://example.com" } },
              "projects": {
                "E:/code/demo": { "allowedTools": ["Read"] },
                "e:/code/demo": { "allowedTools": [] }
              }
            }"#,
        )
        .unwrap();

        set_project_disabled_mcp_servers_in_file(
            &cj,
            "E:\\code\\demo",
            &["qcc-risk".to_string(), "hithink-finance-fund".to_string()],
        )
        .unwrap();

        assert!(dir.path().join(".claude.json.ai-pm.bak").is_file());
        let updated: Value = serde_json::from_str(&fs::read_to_string(&cj).unwrap()).unwrap();
        assert_eq!(
            updated["projects"]["E:/code/demo"]["disabledMcpServers"][0],
            "hithink-finance-fund"
        );
        assert_eq!(
            updated["projects"]["e:/code/demo"]["disabledMcpServers"][1],
            "qcc-risk"
        );
        // Existing keys preserved!
        assert_eq!(
            updated["projects"]["E:/code/demo"]["allowedTools"][0],
            "Read"
        );
    }

    #[test]
    fn test_parse_markdown_frontmatter_rich_extracts_model_tools_paths() {
        let md = "---\nname: reviewer\ndescription: 只读审查\ntools: Read, Grep, Glob\npaths:\n  - src/**/*.rs\n  - tests/**\n---\nbody";
        let fm = parse_markdown_frontmatter_rich(md);
        assert_eq!(fm.name.as_deref(), Some("reviewer"));
        assert_eq!(fm.description.as_deref(), Some("只读审查"));
        assert_eq!(fm.tools.as_deref(), Some("Read, Grep, Glob"));
        assert_eq!(fm.paths.as_deref(), Some("src/**/*.rs, tests/**"));
    }

    #[test]
    fn test_parse_workflow_meta_extracts_name_phases() {
        let src = "export const meta = {\n  name: 'review-changes',\n  description: 'Review and verify',\n  phases: [\n    { title: 'Review' },\n    { title: 'Verify' },\n  ],\n}\n";
        let (name, desc, phases) = parse_workflow_meta(src);
        assert_eq!(name.as_deref(), Some("review-changes"));
        assert_eq!(desc.as_deref(), Some("Review and verify"));
        assert_eq!(phases, vec!["Review", "Verify"]);
        // Braces inside strings must not break the block scanner
        let tricky = "export const meta = { name: 'a{b}', description: 'x y', phases: [] }";
        assert_eq!(parse_workflow_meta(tricky).0.as_deref(), Some("a{b}"));
    }

    #[test]
    fn test_sanitize_hook_summary_redacts_secrets() {
        let s = sanitize_hook_summary(
            "command",
            "curl -H Authorization:Bearer_TOP_SECRET https://x.test?api_key=SECRET123 token=abcdef",
        );
        assert!(!s.contains("SECRET123"));
        assert!(!s.contains("TOP_SECRET"));
        assert!(!s.contains("abcdef"));
        let url = sanitize_hook_summary("http", "https://user:pass@hooks.example.com/notify?token=zzz");
        assert!(!url.contains("pass"));
        assert!(!url.contains("zzz"));
        assert!(url.contains("hooks.example.com"));
    }

    #[test]
    fn test_plugin_views_respect_scope_precedence() {
        let home = tempdir().unwrap();
        let hc = home.path().join(".claude");
        fs::create_dir_all(hc.join("plugins")).unwrap();
        fs::write(
            hc.join("plugins/installed_plugins.json"),
            r#"{"version":2,"plugins":{"demo@mkt":[{"scope":"user","installPath":"C:/x","version":"1.2.3"}]}}"#,
        )
        .unwrap();
        fs::write(
            hc.join("settings.json"),
            r#"{"enabledPlugins":{"demo@mkt":true,"other@mkt":false}}"#,
        )
        .unwrap();
        let proj = tempdir().unwrap();
        fs::create_dir_all(proj.path().join(".claude")).unwrap();
        fs::write(
            proj.path().join(".claude/settings.local.json"),
            r#"{"enabledPlugins":{"demo@mkt":false}}"#,
        )
        .unwrap();

        let ov = inspect_project_ai_profile_with_home(
            &proj.path().to_string_lossy(),
            Some(home.path()),
        )
        .unwrap();
        let demo = ov.plugins.iter().find(|p| p.id == "demo@mkt").unwrap();
        assert_eq!(demo.global_enabled, Some(true));
        assert_eq!(demo.local_enabled, Some(false));
        assert!(!demo.effective_enabled);
        assert_eq!(demo.effective_source, "local");
        assert_eq!(demo.version.as_deref(), Some("1.2.3"));
        let other = ov.plugins.iter().find(|p| p.id == "other@mkt").unwrap();
        assert_eq!(other.effective_source, "global");
        assert!(!other.effective_enabled);
        assert!(!other.installed);

        // Hooks + behavior layers read from the same home override
        fs::write(
            hc.join("settings.json"),
            r#"{"enabledPlugins":{"demo@mkt":true,"other@mkt":false},"hooks":{"Stop":[{"hooks":[{"type":"command","command":"powershell -File notify.ps1","async":true}]}]},"permissions":{"defaultMode":"plan","allow":["Bash(git status)"]},"outputStyle":"Explanatory"}"#,
        )
        .unwrap();
        let ov2 = inspect_project_ai_profile_with_home(
            &proj.path().to_string_lossy(),
            Some(home.path()),
        )
        .unwrap();
        assert_eq!(ov2.hooks.len(), 1);
        assert_eq!(ov2.hooks[0].event, "Stop");
        assert!(!ov2.hooks[0].summary.contains("SECRET"));
        assert_eq!(ov2.behavior.effective_default_mode.as_deref(), Some("plan"));
        assert_eq!(ov2.behavior.effective_default_mode_source, "global");
        assert_eq!(ov2.behavior.effective_output_style.as_deref(), Some("Explanatory"));
        assert_eq!(ov2.behavior.global.allow_rules, vec!["Bash(git status)"]);
    }

    #[test]
    fn test_plugin_override_set_and_clear_roundtrip() {
        let proj = tempdir().unwrap();
        let p = proj.path().to_string_lossy().to_string();
        set_project_plugin_enabled(&p, "demo@mkt", true, "local").unwrap();
        let local_raw =
            fs::read_to_string(proj.path().join(".claude/settings.local.json")).unwrap();
        assert!(local_raw.contains("\"demo@mkt\": true"));
        assert!(!proj.path().join(".claude/settings.local.json.ai-pm.bak").is_file());

        set_project_plugin_enabled(&p, "demo@mkt", false, "shared").unwrap();
        let shared_raw = fs::read_to_string(proj.path().join(".claude/settings.json")).unwrap();
        assert!(shared_raw.contains("\"demo@mkt\": false"));

        let msg = clear_project_plugin_override(&p, "demo@mkt").unwrap();
        assert!(msg.contains("恢复全局继承"));
        let local_after =
            fs::read_to_string(proj.path().join(".claude/settings.local.json")).unwrap();
        let shared_after = fs::read_to_string(proj.path().join(".claude/settings.json")).unwrap();
        assert!(!local_after.contains("demo@mkt"));
        assert!(!shared_after.contains("demo@mkt"));
        // Empty enabledPlugins object must be pruned, not left behind
        let local_val: Value = serde_json::from_str(&local_after).unwrap();
        assert!(local_val.get("enabledPlugins").is_none());
        assert!(local_val.as_object().unwrap().is_empty());

        assert!(set_project_plugin_enabled(&p, "../evil", true, "local").is_err());
        assert!(set_project_plugin_enabled(&p, "demo", true, "bogus").is_err());
    }

    #[test]
    fn test_refuses_to_write_over_corrupt_settings_json() {
        let proj = tempdir().unwrap();
        fs::create_dir_all(proj.path().join(".claude")).unwrap();
        let local = proj.path().join(".claude/settings.local.json");
        fs::write(&local, "{ this is not json").unwrap();
        let p = proj.path().to_string_lossy().to_string();

        assert!(set_project_plugin_enabled(&p, "demo@mkt", true, "local").is_err());
        assert!(update_project_behavior_settings(
            &p,
            &UpdateBehaviorSettingsInput {
                scope: "local".into(),
                default_mode: Some("plan".into()),
                model: None,
                output_style: None,
                allow_rules: None,
                deny_rules: None,
            },
        )
        .is_err());
        assert_eq!(fs::read_to_string(&local).unwrap(), "{ this is not json");
    }

    #[test]
    fn test_behavior_settings_mutation_clears_and_prunes() {
        let proj = tempdir().unwrap();
        let p = proj.path().to_string_lossy().to_string();
        update_project_behavior_settings(
            &p,
            &UpdateBehaviorSettingsInput {
                scope: "local".into(),
                default_mode: Some("acceptEdits".into()),
                model: Some("claude-opus-5".into()),
                output_style: Some("Explanatory".into()),
                allow_rules: Some(vec![" Bash(git status) ".into(), "Bash(git status)".into()]),
                deny_rules: Some(vec!["Bash(rm -rf *)".into()]),
            },
        )
        .unwrap();
        let raw = fs::read_to_string(proj.path().join(".claude/settings.local.json")).unwrap();
        let v: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(v["permissions"]["defaultMode"], "acceptEdits");
        assert_eq!(v["model"], "claude-opus-5");
        assert_eq!(v["outputStyle"], "Explanatory");
        assert_eq!(v["permissions"]["allow"].as_array().unwrap().len(), 1);
        assert_eq!(v["permissions"]["deny"][0], "Bash(rm -rf *)");

        // Clearing all four explicitly-scoped fields prunes the permissions object
        update_project_behavior_settings(
            &p,
            &UpdateBehaviorSettingsInput {
                scope: "local".into(),
                default_mode: Some("".into()),
                model: Some("".into()),
                output_style: Some("".into()),
                allow_rules: Some(vec![]),
                deny_rules: Some(vec![]),
            },
        )
        .unwrap();
        let raw2 = fs::read_to_string(proj.path().join(".claude/settings.local.json")).unwrap();
        let v2: Value = serde_json::from_str(&raw2).unwrap();
        assert!(v2.get("permissions").is_none());
        assert!(v2.get("model").is_none());
        assert!(v2.get("outputStyle").is_none());
        assert!(proj.path().join(".claude/settings.local.json.ai-pm.bak").is_file());
    }

    #[test]
    fn test_project_item_templates_create_valid_files() {
        let proj = tempdir().unwrap();
        let p = proj.path().to_string_lossy().to_string();

        create_project_agent(&p, "read-only-auditor", "reviewer", Some("安全检查".into())).unwrap();
        create_project_workflow(&p, "review-pipeline", "pipeline", None).unwrap();
        create_project_rule(&p, "rust-style", Some("src/**/*.rs".into()), None).unwrap();
        create_project_local_md(&p).unwrap();

        let agent = fs::read_to_string(proj.path().join(".claude/agents/read-only-auditor.md")).unwrap();
        assert!(agent.starts_with("---\nname: read-only-auditor"));
        assert!(agent.contains("tools: Read, Grep, Glob, Bash"));

        let wf = fs::read_to_string(proj.path().join(".claude/workflows/review-pipeline.js")).unwrap();
        let (name, _desc, phases) = parse_workflow_meta(&wf);
        assert_eq!(name.as_deref(), Some("review-pipeline"));
        assert_eq!(phases, vec!["Review", "Verify"]);

        let rule = fs::read_to_string(proj.path().join(".claude/rules/rust-style.md")).unwrap();
        let fm = parse_markdown_frontmatter_rich(&rule);
        assert_eq!(fm.paths.as_deref(), Some("src/**/*.rs"));

        assert!(proj.path().join("CLAUDE.local.md").is_file());
        // Duplicate creation must be refused; traversal names must be refused
        assert!(create_project_agent(&p, "read-only-auditor", "reviewer", None).is_err());
        assert!(create_project_workflow(&p, "../escape", "blank", None).is_err());
        assert!(create_project_rule(&p, "a/b", None, None).is_err());

        // Removing project copies only touches project .claude
        remove_project_item(&p, "agent", "read-only-auditor").unwrap();
        assert!(!proj.path().join(".claude/agents/read-only-auditor.md").exists());
        assert!(remove_project_item(&p, "agent", "read-only-auditor").is_err());
    }

    #[test]
    fn test_toggle_project_mcpjson_clears_across_settings_layers() {
        let dir = tempdir().unwrap();
        let p = dir.path().to_string_lossy().to_string();
        // Disable in local settings
        toggle_project_mcpjson_server(&p, "demo-srv", false, "local").unwrap();
        let local_raw = fs::read_to_string(dir.path().join(".claude/settings.local.json")).unwrap();
        assert!(local_raw.contains("demo-srv"));

        // Re-enabling removes it cleanly even though caller didn't specify which file disabled it
        toggle_project_mcpjson_server(&p, "demo-srv", true, "shared").unwrap();
        let local_after =
            fs::read_to_string(dir.path().join(".claude/settings.local.json")).unwrap();
        assert!(!local_after.contains("demo-srv"));
    }

    #[test]
    fn test_claude_trust_audit_heals_case_conflicts_and_preserves_fields() {
        let dir = tempdir().unwrap();
        let cj = dir.path().join(".claude.json");
        fs::write(
            &cj,
            r#"{
  "projects": {
    "E:/code/audit": {
      "hasTrustDialogAccepted": true,
      "allowedTools": ["Read"]
    },
    "e:/code/audit": {
      "hasTrustDialogAccepted": false,
      "disabledMcpServers": ["blender"]
    },
    "E:/code/Demo": {
      "hasTrustDialogAccepted": false
    }
  }
}"#,
        )
        .unwrap();

        let managed = vec![
            (r"E:\code\audit".to_string(), "audit".to_string()),
            (r"E:\code\Demo".to_string(), "Demo".to_string()),
            (r"E:\code\BrandNew".to_string(), "BrandNew".to_string()),
        ];
        let roots = vec![r"E:\code".to_string()];
        let agent_cwds = vec![
            (r"E:\code\Demo".to_string(), 5),
            (r"E:\temp\UnknownRepo".to_string(), 2),
        ];

        let ov = inspect_claude_trust_at(&cj, &managed, &roots, &agent_cwds);
        assert_eq!(ov.total_managed, 4);
        assert_eq!(ov.untrusted_managed_count, 4);
        assert_eq!(ov.case_conflict_count, 1);
        assert_eq!(ov.untrusted_external_count, 1);
        assert_eq!(ov.untrusted_external_items[0].label, "UnknownRepo");

        // Fix all managed + scan root paths (external repo untouched!)
        let to_fix: Vec<String> = ov
            .untrusted_managed_items
            .iter()
            .map(|i| i.path.clone())
            .collect();
        let rep = trust_claude_directories_at(&cj, &to_fix).unwrap();
        assert_eq!(rep.updated_paths, 4);
        assert_eq!(rep.fixed_case_conflicts, 1);

        // Verify zero data loss: both E:/code/audit and e:/code/audit keep their sibling fields & are now true
        let updated: Value = serde_json::from_str(&fs::read_to_string(&cj).unwrap()).unwrap();
        assert_eq!(updated["projects"]["E:/code/audit"]["hasTrustDialogAccepted"], true);
        assert_eq!(updated["projects"]["E:/code/audit"]["allowedTools"][0], "Read");
        assert_eq!(updated["projects"]["e:/code/audit"]["hasTrustDialogAccepted"], true);
        assert_eq!(
            updated["projects"]["e:/code/audit"]["disabledMcpServers"][0],
            "blender"
        );
        assert_eq!(updated["projects"]["E:/code/BrandNew"]["hasTrustDialogAccepted"], true);
        assert_eq!(updated["projects"]["E:/code"]["hasTrustDialogAccepted"], true);
        // External repo must NOT have been touched
        assert!(updated["projects"].get("E:/temp/UnknownRepo").is_none());

        // Re-inspect: 0 untrusted managed, 0 case conflicts, still 1 untrusted external
        let ov2 = inspect_claude_trust_at(&cj, &managed, &roots, &agent_cwds);
        assert_eq!(ov2.untrusted_managed_count, 0);
        assert_eq!(ov2.case_conflict_count, 0);
        assert_eq!(ov2.untrusted_external_count, 1);

        // Corrupt JSON must be refused safely
        fs::write(&cj, "{not valid json").unwrap();
        assert!(trust_claude_directories_at(&cj, &[r"E:\code\Demo".to_string()]).is_err());
    }

    #[test]
    fn test_live_job_merge_and_subdirectory_activity_prefix_match() {
        let dir = tempdir().unwrap();
        let job_dir = dir.path().join("jobs").join("job-1");
        fs::create_dir_all(&job_dir).unwrap();
        fs::write(
            job_dir.join("state.json"),
            r#"{"cwd":"E:\\code\\alpha\\packages\\web","updatedAt":"2026-11-29T01:30:00Z"}"#,
        )
        .unwrap();

        let mut map: HashMap<String, ClaudeActivitySummary> = HashMap::new();
        map.insert(
            path_key(r"E:\code\alpha"),
            ClaudeActivitySummary {
                last_active_ts: Some(1_700_000_000),
                last_prompt_preview: Some("old".to_string()),
                session_count: 2,
                memory_count: 1,
            },
        );
        map.insert(
            path_key(r"E:\code\alpha-other"),
            ClaudeActivitySummary {
                last_active_ts: Some(1_900_000_000),
                last_prompt_preview: Some("unrelated".to_string()),
                session_count: 9,
                memory_count: 3,
            },
        );
        merge_live_agent_jobs_activity(&mut map, dir.path());

        let merged = lookup_claude_activity_for_project(&map, r"E:\code\alpha");
        assert!(merged.last_active_ts.unwrap() > 1_700_000_000);
        // Must not pull sibling prefix E:\code\alpha-other
        assert!(merged.last_active_ts.unwrap() < 1_900_000_000);
        assert_eq!(merged.session_count, 2);
    }
}
