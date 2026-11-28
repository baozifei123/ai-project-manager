use crate::models::{
    ClaudeActivitySummary, ClaudeSessionInfo, McpServerView, MemoryFileInfo, ProjectAiProfile,
    ProjectDocsAndMemory, ProjectMcpServerInput, SelfMcpStatus, SettingsFileSummary, SkillItemInfo,
    normalize_display_path, path_key,
};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;

fn home_dir() -> Option<PathBuf> {
    dirs::home_dir()
}

fn claude_json_path() -> Option<PathBuf> {
    Some(home_dir()?.join(".claude.json"))
}

fn global_skills_dir() -> Option<PathBuf> {
    Some(home_dir()?.join(".claude").join("skills"))
}

fn claude_projects_dir() -> Option<PathBuf> {
    Some(home_dir()?.join(".claude").join("projects"))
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

/// Parse simple YAML frontmatter (`name:` and `description:`) from a SKILL.md or command .md file.
pub fn parse_markdown_frontmatter(content: &str) -> (Option<String>, Option<String>) {
    let mut lines = content.lines();
    let Some(first) = lines.next() else {
        return (None, None);
    };
    if first.trim() != "---" {
        return (None, None);
    }
    let mut name: Option<String> = None;
    let mut description: Option<String> = None;
    let mut collecting_desc = false;

    for line in lines {
        let trimmed = line.trim();
        if trimmed == "---" {
            break;
        }
        if collecting_desc {
            if line.starts_with(' ') || line.starts_with('\t') {
                let extra = trimmed;
                if !extra.is_empty() {
                    let cur = description.get_or_insert_with(String::new);
                    if !cur.is_empty() {
                        cur.push(' ');
                    }
                    cur.push_str(extra);
                }
                continue;
            } else {
                collecting_desc = false;
            }
        }
        if let Some(rest) = trimmed.strip_prefix("name:") {
            let val = rest.trim().trim_matches('"').trim_matches('\'').to_string();
            if !val.is_empty() {
                name = Some(val);
            }
        } else if let Some(rest) = trimmed.strip_prefix("description:") {
            let val = rest.trim().trim_matches('"').trim_matches('\'');
            if val == "|" || val == ">" || val == "|-" || val == ">-" || val.is_empty() {
                collecting_desc = true;
            } else {
                description = Some(val.to_string());
                collecting_desc = true;
            }
        }
    }
    (name, description)
}

fn read_skills_in_dir(skills_root: &Path) -> Vec<SkillItemInfo> {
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
        let (fm_name, fm_desc) = parse_markdown_frontmatter(&raw);
        let desc = fm_desc.unwrap_or_default();
        let short_desc: String = desc.chars().take(180).collect();
        out.push(SkillItemInfo {
            name: fm_name.unwrap_or_else(|| dir_name.to_string()),
            dir_name: dir_name.to_string(),
            description: short_desc,
            kind: "skill".to_string(),
            entry_path: skill_md.to_string_lossy().to_string(),
        });
    }
    out.sort_by_key(|a| a.dir_name.to_lowercase());
    out
}

fn collect_md_items_in_dir(
    dir: &Path,
    kind: &str,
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
            collect_md_items_in_dir(&p, kind, &next_prefix, depth + 1, out);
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
            let (fm_name, fm_desc) = parse_markdown_frontmatter(&raw);
            let desc: String = fm_desc.unwrap_or_default().chars().take(160).collect();
            out.push(SkillItemInfo {
                name: fm_name.unwrap_or_else(|| full_name.clone()),
                dir_name: full_name,
                description: desc,
                kind: kind.to_string(),
                entry_path: p.to_string_lossy().to_string(),
            });
        }
    }
}

pub fn list_global_skills() -> Result<Vec<SkillItemInfo>, String> {
    let Some(dir) = global_skills_dir() else {
        return Ok(Vec::new());
    };
    Ok(read_skills_in_dir(&dir))
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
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

    McpServerView {
        name: name.to_string(),
        transport,
        target_summary,
        group,
        scope: scope.to_string(),
        enabled,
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

pub fn inspect_project_ai_profile(project_path: &str) -> Result<ProjectAiProfile, String> {
    let proj_dir = Path::new(project_path);
    let project_skills = read_skills_in_dir(&proj_dir.join(".claude").join("skills"));
    let mut project_commands = Vec::new();
    collect_md_items_in_dir(
        &proj_dir.join(".claude").join("commands"),
        "command",
        "",
        0,
        &mut project_commands,
    );
    let mut project_agents = Vec::new();
    collect_md_items_in_dir(
        &proj_dir.join(".claude").join("agents"),
        "agent",
        "",
        0,
        &mut project_agents,
    );

    let shared_settings = read_settings_summary(proj_dir, ".claude/settings.json");
    let local_settings = read_settings_summary(proj_dir, ".claude/settings.local.json");

    let target_key = path_key(project_path);
    let mut claude_json_exists = false;
    let mut global_mcps = Vec::new();
    let mut disabled_global: HashSet<String> = HashSet::new();
    let mut disabled_mcpjson_from_cj: HashSet<String> = HashSet::new();

    if let Some(cj_path) = claude_json_path() {
        if cj_path.is_file() {
            claude_json_exists = true;
            if let Ok(raw) = fs::read_to_string(&cj_path) {
                if let Ok(root) = serde_json::from_str::<Value>(&raw) {
                    // Collect disabledMcpServers across case-insensitive matching project entries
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
                            }
                        }
                    }

                    if let Some(servers) = root.get("mcpServers").and_then(|v| v.as_object()) {
                        for (name, cfg) in servers {
                            let enabled = !disabled_global.contains(name);
                            global_mcps.push(summarize_mcp_entry(name, cfg, "global", enabled));
                        }
                    }
                }
            }
        }
    }
    global_mcps.sort_by(|a, b| a.group.cmp(&b.group).then(a.name.cmp(&b.name)));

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
                        project_mcps.push(summarize_mcp_entry(name, cfg, "project", enabled));
                    }
                }
            }
        }
    }
    project_mcps.sort_by(|a, b| a.name.cmp(&b.name));

    Ok(ProjectAiProfile {
        project_skills,
        project_commands,
        project_agents,
        global_mcps,
        project_mcps,
        shared_settings,
        local_settings,
        claude_json_exists,
    })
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

fn remove_server_from_settings_disabled_list(path: &Path, server_name: &str) -> Result<bool, String> {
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

fn remove_server_from_claude_json_mcpjson_disabled(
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

    SelfMcpStatus {
        server_name,
        binary_path: bin_path.to_string_lossy().to_string(),
        binary_exists,
        db_path: db_path.to_string_lossy().to_string(),
        registered,
        registered_command,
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
    let Some(root) = claude_projects_dir() else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(&root) else {
        return Vec::new();
    };
    let mut results = Vec::new();

    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let Ok(files) = fs::read_dir(&dir) else {
            continue;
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
                            memory_files.push(MemoryFileInfo {
                                name,
                                full_path: mp.to_string_lossy().to_string(),
                                modified_ts: file_mtime_secs(&mp),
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

        results.push(ScannedProjectDir {
            dir_path: dir,
            distinct_cwds,
            sessions_by_cwd,
            memory_files,
        });
    }

    results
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
