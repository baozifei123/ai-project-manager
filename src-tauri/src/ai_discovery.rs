use crate::claude_config::{
    classify_skill_category, compute_context_budget, copy_dir_recursive,
    estimate_skill_tokens_for_mode, home_dir, inspect_project_ai_profile_with_home,
    load_plugin_catalog_stats, parse_markdown_frontmatter, prune_empty_map_key,
    read_enabled_plugins_map, read_json_object, read_settings_object_strict,
    read_skill_overrides_map, set_project_disabled_mcp_servers, settings_path_for_scope,
    summarize_mcp_entry, write_json_atomically_with_backup,
};
use crate::db::Database;
use crate::models::{
    normalize_display_path, path_key, ActionJobEvent, AiConfigPreset, AiPresetPayload,
    BatchActionReport, ExternalLocalSkillItem, MarketplacePluginItem, McpServerView,
    OnlineSkillItem, PluginInstallResult, PresetApplyPreview, PresetDiffItem, ProjectAiProfile,
};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::UNIX_EPOCH;
use tauri::{AppHandle, Emitter};
use uuid::Uuid;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const EXCLUDE_MARKER_START: &str = "# >>> ai-pm local skills";
const EXCLUDE_MARKER_END: &str = "# <<< ai-pm local skills";

fn dir_latest_mtime_secs(dir: &Path) -> Option<i64> {
    let mut latest: Option<i64> = None;
    let skill_md = dir.join("SKILL.md");
    if let Ok(meta) = fs::metadata(&skill_md) {
        if let Ok(mod_t) = meta.modified() {
            if let Ok(dur) = mod_t.duration_since(UNIX_EPOCH) {
                latest = Some(dur.as_secs() as i64);
            }
        }
    }
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            if let Ok(meta) = entry.metadata() {
                if let Ok(mod_t) = meta.modified() {
                    if let Ok(dur) = mod_t.duration_since(UNIX_EPOCH) {
                        let secs = dur.as_secs() as i64;
                        latest = Some(latest.map_or(secs, |cur| cur.max(secs)));
                    }
                }
            }
        }
    }
    latest
}

/// Resolve `.git/info/exclude` for both regular repos and linked worktrees (`.git` file with `gitdir:`).
pub fn resolve_git_info_exclude_path(project_dir: &Path) -> Option<PathBuf> {
    let dot_git = project_dir.join(".git");
    if dot_git.is_dir() {
        return Some(dot_git.join("info").join("exclude"));
    }
    if dot_git.is_file() {
        let raw = fs::read_to_string(&dot_git).ok()?;
        let line = raw.lines().find(|l| l.trim_start().starts_with("gitdir:"))?;
        let gitdir_str = line.trim_start().strip_prefix("gitdir:")?.trim();
        let gitdir = if Path::new(gitdir_str).is_absolute() {
            PathBuf::from(gitdir_str)
        } else {
            project_dir.join(gitdir_str)
        };
        // Linked worktrees share `<commondir>/info/exclude`
        let commondir_file = gitdir.join("commondir");
        if commondir_file.is_file() {
            if let Ok(cd_raw) = fs::read_to_string(&commondir_file) {
                let cd_trimmed = cd_raw.trim();
                if !cd_trimmed.is_empty() {
                    let common = if Path::new(cd_trimmed).is_absolute() {
                        PathBuf::from(cd_trimmed)
                    } else {
                        gitdir.join(cd_trimmed)
                    };
                    return Some(common.join("info").join("exclude"));
                }
            }
        }
        return Some(gitdir.join("info").join("exclude"));
    }
    None
}

fn parse_managed_exclude_entries(content: &str) -> (Vec<String>, Vec<String>, Vec<String>) {
    let mut before = Vec::new();
    let mut managed = Vec::new();
    let mut after = Vec::new();
    let mut state = 0u8; // 0 = before, 1 = inside, 2 = after
    for line in content.lines() {
        let trimmed = line.trim();
        if state == 0 && trimmed == EXCLUDE_MARKER_START {
            state = 1;
            continue;
        }
        if state == 1 && trimmed == EXCLUDE_MARKER_END {
            state = 2;
            continue;
        }
        match state {
            0 => before.push(line.to_string()),
            1 => {
                if !trimmed.is_empty() {
                    managed.push(trimmed.to_string());
                }
            }
            _ => after.push(line.to_string()),
        }
    }
    (before, managed, after)
}

fn write_managed_exclude_entries(
    exclude_path: &Path,
    before: &[String],
    managed: &[String],
    after: &[String],
) -> Result<(), String> {
    if let Some(parent) = exclude_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建 .git/info 目录失败: {e}"))?;
    }
    let mut lines: Vec<String> = Vec::new();
    lines.extend(before.iter().cloned());
    if !managed.is_empty() {
        if !lines.is_empty() && !lines.last().map(|s| s.is_empty()).unwrap_or(false) {
            lines.push(String::new());
        }
        lines.push(EXCLUDE_MARKER_START.to_string());
        lines.extend(managed.iter().cloned());
        lines.push(EXCLUDE_MARKER_END.to_string());
    }
    lines.extend(after.iter().cloned());
    while lines.last().map(|s| s.is_empty()).unwrap_or(false) {
        lines.pop();
    }
    let mut out = lines.join("\n");
    if !out.is_empty() {
        out.push('\n');
    }
    fs::write(exclude_path, out).map_err(|e| format!("写入 .git/info/exclude 失败: {e}"))
}

pub fn list_local_excluded_skills(project_dir: &Path) -> HashSet<String> {
    let mut out = HashSet::new();
    let Some(path) = resolve_git_info_exclude_path(project_dir) else {
        return out;
    };
    let Ok(raw) = fs::read_to_string(&path) else {
        return out;
    };
    let (_, managed, _) = parse_managed_exclude_entries(&raw);
    for entry in managed {
        if let Some(rest) = entry.strip_prefix(".claude/skills/") {
            let clean = rest.trim_end_matches('/');
            if !clean.is_empty() {
                out.insert(clean.to_string());
            }
        }
    }
    out
}

pub fn add_local_skill_git_exclude(project_dir: &Path, skill_dir_name: &str) -> Result<bool, String> {
    let Some(exclude_path) = resolve_git_info_exclude_path(project_dir) else {
        return Ok(false);
    };
    let raw = fs::read_to_string(&exclude_path).unwrap_or_default();
    let (before, mut managed, after) = parse_managed_exclude_entries(&raw);
    let rule = format!(".claude/skills/{skill_dir_name}/");
    if !managed.iter().any(|l| l == &rule) {
        managed.push(rule);
        managed.sort();
        managed.dedup();
        write_managed_exclude_entries(&exclude_path, &before, &managed, &after)?;
    }
    Ok(true)
}

pub fn remove_local_skill_git_exclude(
    project_dir: &Path,
    skill_dir_name: &str,
) -> Result<bool, String> {
    let Some(exclude_path) = resolve_git_info_exclude_path(project_dir) else {
        return Ok(false);
    };
    if !exclude_path.is_file() {
        return Ok(false);
    }
    let raw = fs::read_to_string(&exclude_path).unwrap_or_default();
    let (before, mut managed, after) = parse_managed_exclude_entries(&raw);
    let rule = format!(".claude/skills/{skill_dir_name}/");
    let before_len = managed.len();
    managed.retain(|l| l != &rule);
    if managed.len() != before_len {
        write_managed_exclude_entries(&exclude_path, &before, &managed, &after)?;
        return Ok(true);
    }
    Ok(false)
}

/// Enrich `ProjectAiProfile` with DB custom tags, skill provenance & local git-exclude flags.
pub fn enrich_project_ai_profile_with_db(
    db: &Database,
    project_path: &str,
    mut profile: ProjectAiProfile,
) -> ProjectAiProfile {
    let custom_tags = db.list_skill_custom_tags().unwrap_or_default();
    let category_overrides = db
        .list_asset_category_overrides("skill")
        .unwrap_or_default();
    let prov_map = db
        .list_project_skill_provenance(project_path)
        .unwrap_or_default();
    let excluded_set = list_local_excluded_skills(Path::new(project_path));

    for s in &mut profile.global_skills {
        if let Some(tags) = custom_tags.get(&s.name).or_else(|| custom_tags.get(&s.dir_name)) {
            s.custom_tags = tags.clone();
        }
        if let Some(cat) = category_overrides
            .get(&s.dir_name)
            .or_else(|| category_overrides.get(&s.name))
        {
            s.auto_category = cat.clone();
        }
    }
    for s in &mut profile.project_skills {
        if let Some(tags) = custom_tags.get(&s.name).or_else(|| custom_tags.get(&s.dir_name)) {
            s.custom_tags = tags.clone();
        }
        if let Some(cat) = category_overrides
            .get(&s.dir_name)
            .or_else(|| category_overrides.get(&s.name))
        {
            s.auto_category = cat.clone();
        }
        s.local_git_excluded = excluded_set.contains(&s.dir_name);
        if let Some(mut prov) = prov_map.get(&s.dir_name).cloned() {
            if prov.source_kind == "local_vault" {
                let src_path = Path::new(&prov.source_ref);
                if src_path.is_dir() {
                    if let (Some(cur_mtime), Some(saved_mtime)) =
                        (dir_latest_mtime_secs(src_path), prov.source_mtime)
                    {
                        prov.has_source_update = cur_mtime > saved_mtime;
                    }
                }
            }
            s.provenance = Some(prov);
        }
    }

    profile
}

// --- M2: Local Marketplace Catalog Discovery & Official CLI Plugin Install ---

pub fn list_marketplace_plugins_with_home(
    project_path: &str,
    home_override: Option<&Path>,
) -> Result<Vec<MarketplacePluginItem>, String> {
    let proj_dir = Path::new(project_path);
    let home_buf = home_override.map(PathBuf::from).or_else(home_dir);
    let Some(home_claude) = home_buf.as_ref().map(|h| h.join(".claude")) else {
        return Ok(Vec::new());
    };

    let catalog_stats = load_plugin_catalog_stats(Some(&home_claude));

    // Read installed plugins
    let mut installed_set: HashSet<String> = HashSet::new();
    let ip_path = home_claude.join("plugins").join("installed_plugins.json");
    if let Some(root) = read_json_object(&ip_path) {
        let plugins_obj = root
            .get("plugins")
            .and_then(|v| v.as_object())
            .unwrap_or(&root);
        for k in plugins_obj.keys() {
            installed_set.insert(k.clone());
        }
    }

    let global_obj = read_json_object(&home_claude.join("settings.json"));
    let shared_obj = read_json_object(&proj_dir.join(".claude").join("settings.json"));
    let local_obj = read_json_object(&proj_dir.join(".claude").join("settings.local.json"));
    let global_map = global_obj
        .as_ref()
        .map(read_enabled_plugins_map)
        .unwrap_or_default();
    let shared_map = shared_obj
        .as_ref()
        .map(read_enabled_plugins_map)
        .unwrap_or_default();
    let local_map = local_obj
        .as_ref()
        .map(read_enabled_plugins_map)
        .unwrap_or_default();

    let mp_root = home_claude.join("plugins").join("marketplaces");
    let Ok(entries) = fs::read_dir(&mp_root) else {
        return Ok(Vec::new());
    };

    let mut out = Vec::new();
    let mut seen_ids = HashSet::new();
    for entry in entries.flatten() {
        let mp_dir = entry.path();
        if !mp_dir.is_dir() {
            continue;
        }
        let Some(mp_name) = mp_dir.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let manifest_path = mp_dir.join(".claude-plugin").join("marketplace.json");
        let Some(manifest) = read_json_object(&manifest_path) else {
            continue;
        };
        let Some(plugins_arr) = manifest.get("plugins").and_then(|v| v.as_array()) else {
            continue;
        };
        let is_official = mp_name == "claude-plugins-official";
        for item in plugins_arr {
            let Some(obj) = item.as_object() else {
                continue;
            };
            let Some(name) = obj.get("name").and_then(|v| v.as_str()).map(str::trim) else {
                continue;
            };
            if name.is_empty() {
                continue;
            }
            let id = format!("{name}@{mp_name}");
            if !seen_ids.insert(id.clone()) {
                continue;
            }
            let description = obj
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .chars()
                .take(220)
                .collect::<String>();
            let author = obj
                .get("author")
                .and_then(|v| {
                    v.as_str()
                        .map(|s| s.to_string())
                        .or_else(|| {
                            v.as_object()
                                .and_then(|a| a.get("name"))
                                .and_then(|n| n.as_str())
                                .map(|s| s.to_string())
                        })
                });
            let version = obj
                .get("version")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let installed = installed_set.contains(&id);
            let effective_enabled = local_map
                .get(&id)
                .or_else(|| shared_map.get(&id))
                .or_else(|| global_map.get(&id))
                .copied()
                .unwrap_or(false);
            let stats = catalog_stats.get(&id);
            out.push(MarketplacePluginItem {
                id,
                name: name.to_string(),
                marketplace: mp_name.to_string(),
                description,
                author,
                version,
                installed,
                effective_enabled,
                is_official,
                always_on_tokens: stats.and_then(|s| s.always_on_tokens),
                on_invoke_tokens: stats.and_then(|s| s.on_invoke_tokens),
                skills_count: stats.map(|s| s.skills_count).unwrap_or(0),
                commands_count: stats.map(|s| s.commands_count).unwrap_or(0),
                agents_count: stats.map(|s| s.agents_count).unwrap_or(0),
                skill_names: stats.map(|s| s.skill_names.clone()).unwrap_or_default(),
                command_names: stats.map(|s| s.command_names.clone()).unwrap_or_default(),
                agent_names: stats.map(|s| s.agent_names.clone()).unwrap_or_default(),
            });
        }
    }

    out.sort_by(|a, b| {
        a.installed
            .cmp(&b.installed)
            .then_with(|| b.is_official.cmp(&a.is_official))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(out)
}

pub fn list_marketplace_plugins(project_path: &str) -> Result<Vec<MarketplacePluginItem>, String> {
    list_marketplace_plugins_with_home(project_path, None)
}

fn make_cli_command(program: &str, args: &[&str]) -> Command {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("cmd");
        cmd.arg("/C").arg(program).args(args);
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    }
    #[cfg(not(windows))]
    {
        let mut cmd = Command::new(program);
        cmd.args(args);
        cmd
    }
}

#[allow(clippy::too_many_arguments)]
fn emit_job_line(
    app: &AppHandle,
    job_id: &str,
    project_id: &str,
    project_name: &str,
    action: &str,
    status: &str,
    line: Option<String>,
    message: Option<String>,
) {
    let _ = app.emit(
        "action-job-event",
        ActionJobEvent {
            job_id: job_id.to_string(),
            project_id: project_id.to_string(),
            project_name: project_name.to_string(),
            action: action.to_string(),
            status: status.to_string(),
            line,
            message,
        },
    );
}

/// Install a plugin specifically for one project (`--scope local` or `--scope project`) via official `claude plugin install`.
/// Never enables globally and never blindly passes `-y`: if marketplace declares an install command, returns `shownCommand` for user confirmation.
pub fn install_project_plugin(
    app: &AppHandle,
    project_id: &str,
    project_name: &str,
    project_path: &str,
    plugin_id: &str,
    write_scope: &str,
    accept_command_sha256: Option<&str>,
) -> Result<PluginInstallResult, String> {
    let clean_id = plugin_id.trim();
    if clean_id.is_empty()
        || clean_id.len() > 200
        || clean_id.contains("..")
        || clean_id.contains('/')
        || clean_id.contains('\\')
        || clean_id.chars().any(char::is_control)
    {
        return Err("无效的插件标识".to_string());
    }
    let proj_dir = Path::new(project_path);
    if !proj_dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let cli_scope = match write_scope {
        "local" => "local",
        "shared" | "project" => "project",
        _ => return Err(format!("无效的作用域: {write_scope}")),
    };

    let job_id = Uuid::new_v4().to_string();
    let action_name = format!("plugin-install:{clean_id}");
    emit_job_line(
        app,
        &job_id,
        project_id,
        project_name,
        &action_name,
        "running",
        Some(format!(
            "$ claude plugin install {clean_id} --scope {cli_scope} --json"
        )),
        None,
    );

    let mut args: Vec<&str> = vec!["plugin", "install", clean_id, "--scope", cli_scope, "--json"];
    if let Some(sha) = accept_command_sha256.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--accept-command");
        args.push(sha);
    }

    let output = make_cli_command("claude", &args)
        .current_dir(proj_dir)
        .output()
        .map_err(|e| {
            let msg = format!("启动 claude plugin install 失败: {e}");
            emit_job_line(
                app,
                &job_id,
                project_id,
                project_name,
                &action_name,
                "failed",
                Some(msg.clone()),
                Some(msg.clone()),
            );
            msg
        })?;

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    for l in stdout.lines().chain(stderr.lines()) {
        if !l.trim().is_empty() {
            emit_job_line(
                app,
                &job_id,
                project_id,
                project_name,
                &action_name,
                "running",
                Some(l.to_string()),
                None,
            );
        }
    }

    // Parse last JSON line if available
    let parsed_json: Option<Value> = stdout
        .lines()
        .rev()
        .find_map(|l| serde_json::from_str::<Value>(l.trim()).ok());

    if let Some(ref val) = parsed_json {
        if let Some(shown) = val.get("shownCommand").and_then(|v| v.as_object()) {
            let cmd_str = shown
                .get("command")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .or_else(|| val.get("shownCommand").map(|v| v.to_string()));
            let sha = shown
                .get("sha256")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let msg = "该插件市场声明了安装命令，请核对命令内容后二次确认。".to_string();
            emit_job_line(
                app,
                &job_id,
                project_id,
                project_name,
                &action_name,
                "succeeded",
                Some(msg.clone()),
                Some(msg.clone()),
            );
            return Ok(PluginInstallResult {
                ok: false,
                plugin_id: clean_id.to_string(),
                scope: cli_scope.to_string(),
                message: msg,
                needs_command_confirm: true,
                shown_command: cmd_str,
                shown_command_sha256: sha,
                job_id: Some(job_id),
            });
        }
    }

    if output.status.success() {
        let msg = format!(
            "已在当前项目（{}）安装并启用插件：{clean_id}",
            if cli_scope == "local" {
                "仅本机 settings.local.json"
            } else {
                "项目共享 settings.json"
            }
        );
        emit_job_line(
            app,
            &job_id,
            project_id,
            project_name,
            &action_name,
            "succeeded",
            None,
            Some(msg.clone()),
        );
        Ok(PluginInstallResult {
            ok: true,
            plugin_id: clean_id.to_string(),
            scope: cli_scope.to_string(),
            message: msg,
            needs_command_confirm: false,
            shown_command: None,
            shown_command_sha256: None,
            job_id: Some(job_id),
        })
    } else {
        let err_detail = parsed_json
            .as_ref()
            .and_then(|v| v.get("error").or_else(|| v.get("message")))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                if !stderr.is_empty() {
                    stderr
                } else if !stdout.is_empty() {
                    stdout
                } else {
                    format!("命令退出码 {:?}", output.status.code())
                }
            });
        emit_job_line(
            app,
            &job_id,
            project_id,
            project_name,
            &action_name,
            "failed",
            None,
            Some(err_detail.clone()),
        );
        Err(format!("安装插件失败：{err_detail}"))
    }
}

pub fn add_plugin_marketplace(source: &str) -> Result<String, String> {
    let trimmed = source.trim();
    if trimmed.is_empty() || trimmed.len() > 300 || trimmed.chars().any(char::is_control) {
        return Err("无效的市场来源（支持 owner/repo、Git URL 或本地路径）".to_string());
    }
    let output = make_cli_command("claude", &["plugin", "marketplace", "add", trimmed])
        .output()
        .map_err(|e| format!("执行 claude plugin marketplace add 失败: {e}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if output.status.success() {
        Ok(if stdout.is_empty() {
            format!("已添加插件市场：{trimmed}")
        } else {
            stdout
        })
    } else {
        Err(format!(
            "添加插件市场失败：{}",
            if !stderr.is_empty() { stderr } else { stdout }
        ))
    }
}

/// Update all registered Claude Code plugin marketplaces (`claude plugin marketplace update`).
pub fn update_plugin_marketplaces() -> Result<String, String> {
    let output = make_cli_command("claude", &["plugin", "marketplace", "update"])
        .output()
        .map_err(|e| format!("执行 claude plugin marketplace update 失败: {e}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if output.status.success() {
        Ok(if stdout.is_empty() {
            "已刷新所有已注册插件市场的上游索引".to_string()
        } else {
            stdout
        })
    } else {
        Err(format!(
            "刷新插件市场失败：{}",
            if !stderr.is_empty() { stderr } else { stdout }
        ))
    }
}

/// Update an installed plugin via `claude plugin update <id>` with streaming progress.
pub fn update_project_plugin(
    app: &AppHandle,
    project_id: &str,
    project_name: &str,
    project_path: &str,
    plugin_id: &str,
) -> Result<String, String> {
    let clean_id = plugin_id.trim();
    if clean_id.is_empty() || clean_id.contains("..") || clean_id.chars().any(char::is_control) {
        return Err("无效的插件标识".to_string());
    }
    let proj_dir = Path::new(project_path);
    let job_id = Uuid::new_v4().to_string();
    let action_name = format!("plugin-update:{clean_id}");
    emit_job_line(
        app,
        &job_id,
        project_id,
        project_name,
        &action_name,
        "running",
        Some(format!("$ claude plugin update {clean_id}")),
        None,
    );
    let output = make_cli_command("claude", &["plugin", "update", clean_id])
        .current_dir(proj_dir)
        .output()
        .map_err(|e| format!("执行 claude plugin update 失败: {e}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    for l in stdout.lines().chain(stderr.lines()) {
        if !l.trim().is_empty() {
            emit_job_line(
                app,
                &job_id,
                project_id,
                project_name,
                &action_name,
                "running",
                Some(l.to_string()),
                None,
            );
        }
    }
    if output.status.success() {
        let msg = format!("已更新插件：{clean_id}（重启 Claude 会话后生效）");
        emit_job_line(
            app,
            &job_id,
            project_id,
            project_name,
            &action_name,
            "succeeded",
            None,
            Some(msg.clone()),
        );
        Ok(msg)
    } else {
        let err = if !stderr.is_empty() { stderr } else { stdout };
        emit_job_line(
            app,
            &job_id,
            project_id,
            project_name,
            &action_name,
            "failed",
            None,
            Some(err.clone()),
        );
        Err(format!("更新插件失败：{err}"))
    }
}

/// Uninstall a plugin for a specific scope (`local` | `project`) via `claude plugin uninstall`.
pub fn uninstall_project_plugin(
    app: &AppHandle,
    project_id: &str,
    project_name: &str,
    project_path: &str,
    plugin_id: &str,
    write_scope: &str,
) -> Result<String, String> {
    let clean_id = plugin_id.trim();
    if clean_id.is_empty() || clean_id.contains("..") || clean_id.chars().any(char::is_control) {
        return Err("无效的插件标识".to_string());
    }
    let cli_scope = match write_scope {
        "local" => "local",
        "shared" | "project" => "project",
        _ => return Err(format!("无效的作用域: {write_scope}")),
    };
    let proj_dir = Path::new(project_path);
    let job_id = Uuid::new_v4().to_string();
    let action_name = format!("plugin-uninstall:{clean_id}");
    emit_job_line(
        app,
        &job_id,
        project_id,
        project_name,
        &action_name,
        "running",
        Some(format!(
            "$ claude plugin uninstall {clean_id} --scope {cli_scope}"
        )),
        None,
    );
    let output = make_cli_command(
        "claude",
        &["plugin", "uninstall", clean_id, "--scope", cli_scope],
    )
    .current_dir(proj_dir)
    .output()
    .map_err(|e| format!("执行 claude plugin uninstall 失败: {e}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if output.status.success() {
        let msg = format!("已从当前项目卸载插件：{clean_id}");
        emit_job_line(
            app,
            &job_id,
            project_id,
            project_name,
            &action_name,
            "succeeded",
            None,
            Some(msg.clone()),
        );
        Ok(msg)
    } else {
        let err = if !stderr.is_empty() { stderr } else { stdout };
        emit_job_line(
            app,
            &job_id,
            project_id,
            project_name,
            &action_name,
            "failed",
            None,
            Some(err.clone()),
        );
        Err(format!("卸载插件失败：{err}"))
    }
}

/// Safely read a Skill / Command / Agent / Rule Markdown file for in-app preview.
/// Restricts access to `.md` files inside `~/.claude`, `~/.agents`, configured `extra_skill_dirs`, or managed projects.
pub fn read_ai_markdown_preview(db: &Database, full_path: &str) -> Result<String, String> {
    let target = Path::new(full_path);
    if !target.is_file() {
        return Err("文件不存在".to_string());
    }
    let is_md = target
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("md"))
        .unwrap_or(false);
    if !is_md {
        return Err("仅支持预览 Markdown (.md) 文件".to_string());
    }
    let canon_target = fs::canonicalize(target).map_err(|e| format!("无法解析路径: {e}"))?;
    let mut allowed_roots: Vec<PathBuf> = Vec::new();
    if let Some(h) = home_dir() {
        allowed_roots.push(h.join(".claude"));
        allowed_roots.push(h.join(".agents"));
        allowed_roots.push(h.join(".gemini"));
    }
    if let Ok(settings) = db.get_settings() {
        for d in settings.extra_skill_dirs {
            allowed_roots.push(PathBuf::from(d));
        }
    }
    if let Ok(projects) = db.list_projects() {
        for p in projects {
            let pbuf = PathBuf::from(&p.path);
            allowed_roots.push(pbuf.join(".claude"));
            allowed_roots.push(pbuf.join(".agents"));
            allowed_roots.push(pbuf.join("GEMINI.md"));
            allowed_roots.push(pbuf.join("AGENTS.md"));
            allowed_roots.push(pbuf.join("CLAUDE.md"));
        }
    }
    let allowed = allowed_roots.iter().any(|root| {
        fs::canonicalize(root)
            .map(|cr| canon_target.starts_with(&cr))
            .unwrap_or(false)
    });
    if !allowed {
        return Err("拒绝读取受管技能与项目配置目录之外的文件".to_string());
    }
    let meta = fs::metadata(&canon_target).map_err(|e| format!("读取文件信息失败: {e}"))?;
    if meta.len() > 512 * 1024 {
        return Err("文件超过 512 KB，请点击「在编辑器中打开」查看".to_string());
    }
    fs::read_to_string(&canon_target).map_err(|e| format!("读取文件失败: {e}"))
}

// --- M2: External Local Skill Vaults (e.g. ~/.agents/skills + custom extra_skill_dirs) ---

pub fn list_external_local_skills_with_home(
    project_path: &str,
    extra_dirs: &[String],
    home_override: Option<&Path>,
) -> Result<Vec<ExternalLocalSkillItem>, String> {
    let proj_dir = Path::new(project_path);
    let home_buf = home_override.map(PathBuf::from).or_else(home_dir);

    let mut global_names: HashSet<String> = HashSet::new();
    if let Some(ref h) = home_buf {
        let g_dir = h.join(".claude").join("skills");
        if let Ok(entries) = fs::read_dir(&g_dir) {
            for e in entries.flatten() {
                if let Some(n) = e.file_name().to_str() {
                    global_names.insert(n.to_lowercase());
                }
            }
        }
    }

    let mut proj_names: HashSet<String> = HashSet::new();
    let p_dir = proj_dir.join(".claude").join("skills");
    if let Ok(entries) = fs::read_dir(&p_dir) {
        for e in entries.flatten() {
            if let Some(n) = e.file_name().to_str() {
                proj_names.insert(n.to_lowercase());
            }
        }
    }

    let mut scan_roots: Vec<(PathBuf, String)> = Vec::new();
    let mut seen_roots: HashSet<String> = HashSet::new();
    if let Some(ref h) = home_buf {
        let agents_skills = h.join(".agents").join("skills");
        if agents_skills.is_dir() {
            let key = crate::models::path_key(&agents_skills.to_string_lossy());
            if seen_roots.insert(key) {
                scan_roots.push((agents_skills, "~/.agents/skills".to_string()));
            }
        }
    }
    for raw in extra_dirs {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let pb = PathBuf::from(trimmed);
        if pb.is_dir() {
            let key = crate::models::path_key(trimmed);
            if seen_roots.insert(key) {
                let label = pb
                    .file_name()
                    .and_then(|s| s.to_str())
                    .map(|s| format!("冷库 · {s}"))
                    .unwrap_or_else(|| trimmed.to_string());
                scan_roots.push((pb, label));
            }
        }
    }

    let mut out = Vec::new();
    for (root, source_label) in scan_roots {
        let Ok(entries) = fs::read_dir(&root) else {
            continue;
        };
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
            let name = fm_name.unwrap_or_else(|| dir_name.to_string());
            let desc: String = fm_desc.unwrap_or_default().chars().take(180).collect();
            let auto_category = classify_skill_category(&name, dir_name, &desc).to_string();
            let estimated_always_on_tokens = estimate_skill_tokens_for_mode(&name, &desc, "on");
            let lower = dir_name.to_lowercase();
            out.push(ExternalLocalSkillItem {
                name,
                dir_name: dir_name.to_string(),
                description: desc,
                source_root: root.to_string_lossy().to_string(),
                source_label: source_label.clone(),
                source_dir: p.to_string_lossy().to_string(),
                entry_path: skill_md.to_string_lossy().to_string(),
                auto_category,
                estimated_always_on_tokens,
                in_global: global_names.contains(&lower),
                installed_in_project: proj_names.contains(&lower),
            });
        }
    }

    out.sort_by(|a, b| {
        a.in_global
            .cmp(&b.in_global)
            .then_with(|| a.installed_in_project.cmp(&b.installed_in_project))
            .then_with(|| a.dir_name.to_lowercase().cmp(&b.dir_name.to_lowercase()))
    });
    Ok(out)
}

fn sanitize_skill_dir_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 100
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.starts_with('.')
        || trimmed.chars().any(char::is_control)
    {
        return Err(format!("无效的 Skill 目录名: \"{trimmed}\""));
    }
    Ok(trimmed.to_string())
}

pub fn enable_external_skill_for_project(
    db: &Database,
    project_path: &str,
    source_dir: &str,
    skill_dir_name: Option<&str>,
    write_scope: &str,
) -> Result<String, String> {
    let src = Path::new(source_dir);
    if !src.is_dir() || !src.join("SKILL.md").is_file() {
        return Err("源技能目录不存在或缺少 SKILL.md".to_string());
    }
    let proj_dir = Path::new(project_path);
    if !proj_dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let raw_name = skill_dir_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| src.file_name().and_then(|s| s.to_str()))
        .ok_or_else(|| "无法确定 Skill 目录名".to_string())?;
    let dir_name = sanitize_skill_dir_name(raw_name)?;

    let dst = proj_dir.join(".claude").join("skills").join(&dir_name);
    if dst.exists() {
        return Err(format!("项目内已存在同名 Skill：{dir_name}"));
    }
    copy_dir_recursive(src, &dst)?;
    crate::ai_registry::invalidate_skill_dir_caches();

    let scope_norm = if write_scope == "shared" {
        "shared"
    } else {
        "local"
    };
    let excluded = if scope_norm == "local" {
        add_local_skill_git_exclude(proj_dir, &dir_name)?
    } else {
        false
    };
    let mtime = dir_latest_mtime_secs(src);
    let _ = db.upsert_project_skill_provenance(
        project_path,
        &dir_name,
        "local_vault",
        source_dir,
        scope_norm,
        mtime,
    );

    if scope_norm == "local" && excluded {
        Ok(format!(
            "已为当前项目启用 Skill：{dir_name}（已自动写入 .git/info/exclude，不污染 Git）"
        ))
    } else {
        Ok(format!("已为当前项目启用 Skill：{dir_name}"))
    }
}

pub fn sync_project_skill_from_source(
    db: &Database,
    project_path: &str,
    skill_dir_name: &str,
) -> Result<String, String> {
    let dir_name = sanitize_skill_dir_name(skill_dir_name)?;
    let prov_map = db.list_project_skill_provenance(project_path)?;
    let prov = prov_map
        .get(&dir_name)
        .ok_or_else(|| format!("未找到 Skill {dir_name} 的来源记录"))?;
    if prov.source_kind != "local_vault" && prov.source_kind != "global" {
        return Err("在线来源暂不支持增量同步，请移除后重新拉取".to_string());
    }
    let src = Path::new(&prov.source_ref);
    if !src.is_dir() || !src.join("SKILL.md").is_file() {
        return Err(format!("源目录已不存在或缺少 SKILL.md：{}", prov.source_ref));
    }
    let proj_dir = Path::new(project_path);
    let dst = proj_dir.join(".claude").join("skills").join(&dir_name);
    if dst.exists() {
        fs::remove_dir_all(&dst).map_err(|e| format!("清理旧副本失败: {e}"))?;
    }
    copy_dir_recursive(src, &dst)?;
    crate::ai_registry::invalidate_skill_dir_caches();
    let mtime = dir_latest_mtime_secs(src);
    let _ = db.upsert_project_skill_provenance(
        project_path,
        &dir_name,
        &prov.source_kind,
        &prov.source_ref,
        &prov.write_scope,
        mtime,
    );
    Ok(format!("已从来源同步更新项目 Skill：{dir_name}"))
}

pub fn cleanup_removed_project_skill(db: &Database, project_path: &str, skill_dir_name: &str) {
    let _ = remove_local_skill_git_exclude(Path::new(project_path), skill_dir_name);
    let _ = db.delete_project_skill_provenance(project_path, skill_dir_name);
}

// --- M3: Online Skill Search (skills.sh / npx skills) & Isolated Project Install ---

pub fn strip_ansi_codes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            if chars.peek() == Some(&'[') {
                let _ = chars.next();
                for nc in chars.by_ref() {
                    if nc.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// Parse stdout of `npx skills find <query>` into structured `OnlineSkillItem` rows.
pub fn parse_npx_skills_find_output(raw: &str) -> Vec<OnlineSkillItem> {
    let clean = strip_ansi_codes(raw);
    let mut items: Vec<OnlineSkillItem> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for line in clean.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("Install ")
            || trimmed.starts_with("npx ")
            || trimmed.starts_with("Tip:")
            || trimmed.starts_with("Found ")
            || trimmed.starts_with("Searching")
            || trimmed.starts_with("─")
            || trimmed.starts_with("└")
            || trimmed.starts_with("│")
        {
            if trimmed.contains("https://skills.sh/") {
                if let Some(last) = items.last_mut() {
                    if let Some(idx) = trimmed.find("https://skills.sh/") {
                        let url = trimmed[idx..].split_whitespace().next().unwrap_or("");
                        if !url.is_empty() && last.url.is_none() {
                            last.url = Some(url.to_string());
                        }
                    }
                }
            }
            continue;
        }

        // Attach skills.sh URL to preceding item if line is URL-only
        if trimmed.starts_with("https://skills.sh/") || trimmed.starts_with("http://") {
            if let Some(last) = items.last_mut() {
                if last.url.is_none() {
                    last.url = Some(trimmed.split_whitespace().next().unwrap_or(trimmed).to_string());
                }
            }
            continue;
        }

        // Match pattern: `owner/repo@skill-name` (optionally followed by installs like `12.3K installs`)
        let tokens: Vec<&str> = trimmed.split_whitespace().collect();
        if let Some(spec_tok) = tokens
            .iter()
            .find(|t| t.contains('/') && t.contains('@') && !t.starts_with("http"))
        {
            let spec = spec_tok.trim_matches(|c: char| matches!(c, '`' | '"' | '\'' | ',' | '.'));
            if let Some((repo, skill)) = spec.split_once('@') {
                if !repo.is_empty() && !skill.is_empty() && seen.insert(spec.to_string()) {
                    let installs = tokens
                        .windows(2)
                        .find(|w| w[1].to_lowercase().starts_with("install"))
                        .map(|w| w[0].to_string());
                    let url = Some(format!("https://skills.sh/{repo}/{skill}"));
                    items.push(OnlineSkillItem {
                        id: spec.to_string(),
                        name: skill.to_string(),
                        repo: repo.to_string(),
                        package_spec: spec.to_string(),
                        description: String::new(),
                        installs,
                        url,
                    });
                    continue;
                }
            }
        }

        // Otherwise, if we have a pending item without description and line looks descriptive
        if let Some(last) = items.last_mut() {
            if last.description.is_empty() && trimmed.len() >= 8 && !trimmed.contains("skills add") {
                last.description = trimmed.chars().take(180).collect();
            }
        }
    }

    items
}

pub fn search_online_skills(query: &str) -> Result<Vec<OnlineSkillItem>, String> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(Vec::new());
    }
    if q.len() > 160 || q.chars().any(char::is_control) {
        return Err("搜索关键词包含非法字符或过长".to_string());
    }
    // Fast path: direct pooled HTTP JSON API (~0.4-2s vs 12.2s `npx skills find`).
    // Automatically falls back to `npx --yes skills find` if the direct endpoint fails.
    if let Ok(items) = crate::ai_registry::search_skills_sh_direct(q, 30) {
        return Ok(items);
    }
    let output = make_cli_command("npx", &["--yes", "skills", "find", q])
        .output()
        .map_err(|e| format!("无法执行 npx skills find（请确认已安装 Node.js/npx）: {e}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    let parsed = parse_npx_skills_find_output(&stdout);
    if !output.status.success() && parsed.is_empty() {
        let err = strip_ansi_codes(&stderr).trim().to_string();
        return Err(format!(
            "在线检索失败：{}",
            if err.is_empty() {
                "npx skills find 返回非零状态".to_string()
            } else {
                err
            }
        ));
    }
    Ok(parsed)
}

fn find_extracted_skill_dirs(staging_dir: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut seen_names = HashSet::new();
    for rel in [".claude/skills", ".agents/skills"] {
        let root = staging_dir.join(rel);
        let Ok(entries) = fs::read_dir(&root) else {
            continue;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if p.join("SKILL.md").is_file() {
                if let Some(n) = p.file_name().and_then(|s| s.to_str()) {
                    if seen_names.insert(n.to_lowercase()) {
                        found.push(p);
                    }
                }
            }
        }
    }
    found
}

/// Install an online skill (from `skills.sh` spec like `owner/repo@skill` or GitHub `owner/repo`)
/// inside an isolated temp staging directory first, validate `SKILL.md`, then cleanly copy ONLY
/// the validated skill folder into `<project>/.claude/skills/<name>/`.
pub fn install_online_skill_to_project(
    db: &Database,
    project_path: &str,
    package_spec: &str,
    skill_name_hint: Option<&str>,
    write_scope: &str,
) -> Result<String, String> {
    let spec = package_spec.trim();
    if spec.is_empty()
        || spec.len() > 240
        || spec.contains("..")
        || spec.contains(';')
        || spec.contains('&')
        || spec.contains('|')
        || spec.chars().any(char::is_control)
    {
        return Err("无效的在线 Skill 包标识（支持 owner/repo 或 owner/repo@skill）".to_string());
    }
    let proj_dir = Path::new(project_path);
    if !proj_dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }

    let staging = std::env::temp_dir().join(format!("ai-pm-skill-stage-{}", Uuid::new_v4()));
    fs::create_dir_all(&staging).map_err(|e| format!("创建隔离暂存目录失败: {e}"))?;

    let (repo_part, explicit_skill) = match spec.split_once('@') {
        Some((r, s)) if !r.is_empty() && !s.is_empty() => (r, Some(s)),
        _ => (spec, skill_name_hint.map(str::trim).filter(|s| !s.is_empty())),
    };

    let mut args: Vec<&str> = vec!["--yes", "skills", "add", repo_part];
    if let Some(sk) = explicit_skill {
        args.push("--skill");
        args.push(sk);
    }
    args.push("-a");
    args.push("claude-code");
    args.push("-y");

    let run_res = make_cli_command("npx", &args)
        .current_dir(&staging)
        .output();

    let result = (|| -> Result<String, String> {
        let output =
            run_res.map_err(|e| format!("执行 npx skills add 失败（请确认 Node.js 可用）: {e}"))?;
        if !output.status.success() {
            let stderr = strip_ansi_codes(&String::from_utf8_lossy(&output.stderr));
            let stdout = strip_ansi_codes(&String::from_utf8_lossy(&output.stdout));
            let detail = if !stderr.trim().is_empty() {
                stderr.trim().to_string()
            } else {
                stdout.trim().to_string()
            };
            return Err(format!("拉取在线 Skill 失败：{detail}"));
        }

        let extracted = find_extracted_skill_dirs(&staging);
        if extracted.is_empty() {
            return Err(
                "拉取完成但未在隔离目录中检测到有效的 SKILL.md（请检查仓库/技能名是否正确）"
                    .to_string(),
            );
        }

        let scope_norm = if write_scope == "shared" {
            "shared"
        } else {
            "local"
        };
        let mut installed_names = Vec::new();
        for src_dir in extracted {
            let Some(raw_name) = src_dir.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            let dir_name = sanitize_skill_dir_name(raw_name)?;
            let dst = proj_dir.join(".claude").join("skills").join(&dir_name);
            if dst.exists() {
                return Err(format!("项目内已存在同名 Skill：{dir_name}"));
            }
            copy_dir_recursive(&src_dir, &dst)?;
            if scope_norm == "local" {
                let _ = add_local_skill_git_exclude(proj_dir, &dir_name)?;
            }
            let _ = db.upsert_project_skill_provenance(
                project_path,
                &dir_name,
                "online",
                spec,
                scope_norm,
                None,
            );
            installed_names.push(dir_name);
        }

        if !installed_names.is_empty() {
            crate::ai_registry::invalidate_skill_dir_caches();
        }
        Ok(format!(
            "已安全隔离拉取并启用到当前项目：{}{}",
            installed_names.join("、"),
            if scope_norm == "local" {
                "（已写入 .git/info/exclude）"
            } else {
                ""
            }
        ))
    })();

    let _ = fs::remove_dir_all(&staging);
    result
}

// --- Dormant MCP Discovery (cc-switch.db read-only) & Per-Project Local MCP Activation ---

/// Whitelist only Claude Code MCP server fields, stripping Codex/other-client-only keys
/// such as `default_tools_approval_mode`, `env_vars`, `startup_timeout_sec`.
pub fn sanitize_claude_mcp_config(raw: &Value) -> Result<(Value, bool), String> {
    let obj = raw
        .as_object()
        .ok_or_else(|| "MCP server_config 不是 JSON 对象".to_string())?;
    let mut clean = Map::new();

    let url = obj.get("url").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty());
    let cmd = obj
        .get("command")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut has_credentials = false;
    if let Some(u) = url {
        let typ = obj
            .get("type")
            .and_then(|v| v.as_str())
            .filter(|t| t.eq_ignore_ascii_case("sse") || t.eq_ignore_ascii_case("http"))
            .unwrap_or("http");
        clean.insert("type".to_string(), Value::String(typ.to_lowercase()));
        clean.insert("url".to_string(), Value::String(u.to_string()));
        if let Some(headers) = obj.get("headers").and_then(|v| v.as_object()) {
            if !headers.is_empty() {
                has_credentials = true;
                clean.insert("headers".to_string(), Value::Object(headers.clone()));
            }
        }
    } else if let Some(c) = cmd {
        clean.insert("type".to_string(), Value::String("stdio".to_string()));
        clean.insert("command".to_string(), Value::String(c.to_string()));
        if let Some(args) = obj.get("args").and_then(|v| v.as_array()) {
            clean.insert("args".to_string(), Value::Array(args.clone()));
        }
        if let Some(env) = obj.get("env").and_then(|v| v.as_object()) {
            if !env.is_empty() {
                has_credentials = true;
                clean.insert("env".to_string(), Value::Object(env.clone()));
            }
        }
    } else {
        return Err("MCP 配置缺少有效的 url 或 command 字段".to_string());
    }

    Ok((Value::Object(clean), has_credentials))
}

fn load_cc_switch_mcp_configs(home: Option<&Path>) -> HashMap<String, Value> {
    let Some(h) = home.map(PathBuf::from).or_else(home_dir) else {
        return HashMap::new();
    };
    crate::ai_registry::get_cc_switch_mcps_cached(&h)
        .as_ref()
        .clone()
}

/// Discover MCP servers stored in `~/.cc-switch/cc-switch.db` that are NOT currently globally
/// enabled in `~/.claude.json` top-level `mcpServers`. Strictly desensitized: NEVER exposes secrets.
pub fn list_dormant_cc_switch_mcps_with_home(
    home: Option<&Path>,
    global_names: &HashSet<String>,
    local_enabled_names: &HashSet<String>,
    project_enabled_names: &HashSet<String>,
) -> Vec<McpServerView> {
    let all = load_cc_switch_mcp_configs(home);
    let mut out = Vec::new();
    for (name, cfg) in all {
        if global_names.contains(&name) {
            continue;
        }
        let enabled_here =
            local_enabled_names.contains(&name) || project_enabled_names.contains(&name);
        let mut item = summarize_mcp_entry(&name, &cfg, "dormant", enabled_here);
        item.source_label = Some("cc-switch（全局未启动）".to_string());
        out.push(item);
    }
    out.sort_by(|a, b| a.group.cmp(&b.group).then(a.name.cmp(&b.name)));
    out
}

fn to_forward_slash(raw: &str) -> String {
    normalize_display_path(raw).replace('\\', "/")
}

/// Enable one or more dormant MCP servers (from `cc-switch.db`) for a single project ONLY.
/// Security invariant: any MCP with `headers` or `env` credentials is ALWAYS written to
/// `~/.claude.json` under `projects[path].mcpServers` (local scope) and NEVER into repo `.mcp.json`.
pub fn enable_dormant_mcps_for_project_with_home(
    project_path: &str,
    names: &[String],
    requested_scope: &str, // "local" | "shared"
    home_override: Option<&Path>,
) -> Result<String, String> {
    if names.is_empty() {
        return Ok("未选择任何 MCP".to_string());
    }
    let proj_dir = Path::new(project_path);
    if !proj_dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let home_buf = home_override.map(PathBuf::from).or_else(home_dir);
    let cj_path = home_buf
        .as_ref()
        .map(|h| h.join(".claude.json"))
        .ok_or_else(|| "无法定位 ~/.claude.json".to_string())?;

    let cc_configs = load_cc_switch_mcp_configs(home_buf.as_deref());
    let mut to_local: Vec<(String, Value)> = Vec::new();
    let mut to_shared: Vec<(String, Value)> = Vec::new();
    let mut forced_local_count = 0usize;

    for raw_name in names {
        let name = raw_name.trim();
        if name.is_empty() {
            continue;
        }
        let raw_cfg = cc_configs
            .get(name)
            .ok_or_else(|| format!("未在 cc-switch.db 中找到 MCP：{name}"))?;
        let (clean_cfg, has_creds) = sanitize_claude_mcp_config(raw_cfg)?;
        if requested_scope == "shared" && !has_creds {
            to_shared.push((name.to_string(), clean_cfg));
        } else {
            if requested_scope == "shared" && has_creds {
                forced_local_count += 1;
            }
            to_local.push((name.to_string(), clean_cfg));
        }
    }

    if !to_local.is_empty() {
        let mut root: Value = if cj_path.exists() {
            let raw = fs::read_to_string(&cj_path)
                .map_err(|e| format!("读取 ~/.claude.json 失败: {e}"))?;
            serde_json::from_str(&raw)
                .map_err(|e| format!("~/.claude.json 格式无效，已中止写入: {e}"))?
        } else {
            Value::Object(Map::new())
        };
        let root_obj = root
            .as_object_mut()
            .ok_or_else(|| "~/.claude.json 根节点不是 JSON 对象".to_string())?;
        let projects_obj = root_obj
            .entry("projects".to_string())
            .or_insert_with(|| Value::Object(Map::new()))
            .as_object_mut()
            .ok_or_else(|| "~/.claude.json 中的 projects 不是对象".to_string())?;

        let target_key = path_key(project_path);
        let matching_keys: Vec<String> = projects_obj
            .keys()
            .filter(|k| path_key(k) == target_key)
            .cloned()
            .collect();
        let write_keys = if matching_keys.is_empty() {
            let canonical = to_forward_slash(project_path);
            projects_obj.insert(canonical.clone(), Value::Object(Map::new()));
            vec![canonical]
        } else {
            matching_keys
        };

        let enabled_names_set: HashSet<&str> = to_local.iter().map(|(n, _)| n.as_str()).collect();
        for k in write_keys {
            if let Some(entry_obj) = projects_obj.get_mut(&k).and_then(|v| v.as_object_mut()) {
                let servers_obj = entry_obj
                    .entry("mcpServers".to_string())
                    .or_insert_with(|| Value::Object(Map::new()))
                    .as_object_mut()
                    .ok_or_else(|| "项目节点 mcpServers 不是对象".to_string())?;
                for (n, cfg) in &to_local {
                    servers_obj.insert(n.clone(), cfg.clone());
                }
                // Also remove from disabledMcpServers so it takes effect immediately
                if let Some(disabled_arr) = entry_obj
                    .get_mut("disabledMcpServers")
                    .and_then(|v| v.as_array_mut())
                {
                    disabled_arr.retain(|v| {
                        v.as_str()
                            .map(|s| !enabled_names_set.contains(s))
                            .unwrap_or(true)
                    });
                }
            }
        }
        write_json_atomically_with_backup(&cj_path, &root, ".ai-pm.bak")?;
    }

    if !to_shared.is_empty() {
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
        let servers_obj = root
            .entry("mcpServers".to_string())
            .or_insert_with(|| Value::Object(Map::new()))
            .as_object_mut()
            .ok_or_else(|| ".mcp.json 中的 mcpServers 不是对象".to_string())?;
        for (n, cfg) in &to_shared {
            servers_obj.insert(n.clone(), cfg.clone());
        }
        write_json_atomically_with_backup(&mcp_path, &Value::Object(root), ".ai-pm.bak")?;
        // Clear any stale disabledMcpjsonServers entries so shared-scope MCPs activate immediately
        let claude_dir = proj_dir.join(".claude");
        let shared_settings_p = claude_dir.join("settings.json");
        let local_settings_p = claude_dir.join("settings.local.json");
        for (n, _) in &to_shared {
            let _ = crate::claude_config::remove_server_from_settings_disabled_list(
                &shared_settings_p,
                n,
            );
            let _ = crate::claude_config::remove_server_from_settings_disabled_list(
                &local_settings_p,
                n,
            );
            let _ = crate::claude_config::remove_server_from_claude_json_mcpjson_disabled(
                &cj_path,
                project_path,
                n,
            );
        }
    }

    let total = to_local.len() + to_shared.len();
    if forced_local_count > 0 {
        Ok(format!(
            "已为当前项目开启 {total} 个 MCP（其中 {forced_local_count} 个含密钥，已自动安全写入本机 ~/.claude.json 而非项目 .mcp.json）"
        ))
    } else if !to_local.is_empty() {
        Ok(format!(
            "已为当前项目开启 {total} 个本机 MCP（写入 ~/.claude.json，不影响全局与项目共享配置）"
        ))
    } else {
        Ok(format!("已为当前项目开启 {total} 个共享 MCP（写入项目 .mcp.json）"))
    }
}

pub fn remove_local_project_mcps_with_home(
    project_path: &str,
    names: &[String],
    home_override: Option<&Path>,
) -> Result<String, String> {
    if names.is_empty() {
        return Ok("未选择任何 MCP".to_string());
    }
    let home_buf = home_override.map(PathBuf::from).or_else(home_dir);
    let cj_path = home_buf
        .as_ref()
        .map(|h| h.join(".claude.json"))
        .ok_or_else(|| "无法定位 ~/.claude.json".to_string())?;
    let remove_set: HashSet<&str> = names.iter().map(|s| s.trim()).filter(|s| !s.is_empty()).collect();
    let target_key = path_key(project_path);
    let mut removed_count = 0usize;

    // 1. Remove from `~/.claude.json` projects[path].mcpServers (local scope)
    if cj_path.is_file() {
        let raw = fs::read_to_string(&cj_path)
            .map_err(|e| format!("读取 ~/.claude.json 失败: {e}"))?;
        let mut root: Value = serde_json::from_str(&raw)
            .map_err(|e| format!("~/.claude.json 格式无效，已中止写入: {e}"))?;
        let mut cj_removed = 0usize;
        if let Some(projects_obj) = root.get_mut("projects").and_then(|v| v.as_object_mut()) {
            for (k, v) in projects_obj.iter_mut() {
                if path_key(k) == target_key {
                    if let Some(entry_obj) = v.as_object_mut() {
                        if let Some(servers_obj) =
                            entry_obj.get_mut("mcpServers").and_then(|x| x.as_object_mut())
                        {
                            for name in &remove_set {
                                if servers_obj.remove(*name).is_some() {
                                    cj_removed += 1;
                                }
                            }
                        }
                        prune_empty_map_key(entry_obj, "mcpServers");
                    }
                }
            }
        }
        if cj_removed > 0 {
            write_json_atomically_with_backup(&cj_path, &root, ".ai-pm.bak")?;
            removed_count += cj_removed;
        }
    }

    // 2. Also remove from project `.mcp.json` if a non-credential dormant MCP was enabled in shared scope
    let mcp_json_path = Path::new(project_path).join(".mcp.json");
    if mcp_json_path.is_file() {
        if let Ok(raw) = fs::read_to_string(&mcp_json_path) {
            if let Ok(mut root) = serde_json::from_str::<Value>(&raw) {
                let mut shared_removed = 0usize;
                if let Some(servers_obj) =
                    root.get_mut("mcpServers").and_then(|v| v.as_object_mut())
                {
                    for name in &remove_set {
                        if servers_obj.remove(*name).is_some() {
                            shared_removed += 1;
                        }
                    }
                }
                if shared_removed > 0 {
                    write_json_atomically_with_backup(&mcp_json_path, &root, ".ai-pm.bak")?;
                    removed_count += shared_removed;
                }
            }
        }
    }

    Ok(format!("已从当前项目移除 {removed_count} 个单项目 MCP"))
}

fn compute_target_local_mcps(
    cur_local: &HashSet<String>,
    desired: &[String],
    align: bool,
) -> HashSet<String> {
    if align {
        desired.iter().cloned().collect()
    } else {
        let mut merged = cur_local.clone();
        for n in desired {
            merged.insert(n.clone());
        }
        merged
    }
}

// --- M4: Project AI Config Presets (Builtin Starters + User Saved + Diff Preview + Apply) ---

fn build_builtin_presets(profile: &ProjectAiProfile) -> Vec<AiConfigPreset> {
    let mut dev_disabled_mcps: Vec<String> = profile
        .global_mcps
        .iter()
        .filter(|m| m.group == "qcc" || m.group == "finance")
        .map(|m| m.name.clone())
        .collect();
    dev_disabled_mcps.sort();

    let mut dev_skill_overrides: BTreeMap<String, String> = BTreeMap::new();
    for s in &profile.global_skills {
        if matches!(s.auto_category.as_str(), "audit" | "finance" | "media" | "office") {
            dev_skill_overrides.insert(s.name.clone(), "user-invocable-only".to_string());
        }
    }

    let mut audit_skill_overrides: BTreeMap<String, String> = BTreeMap::new();
    for s in &profile.global_skills {
        if matches!(s.auto_category.as_str(), "dev" | "media") {
            audit_skill_overrides.insert(s.name.clone(), "user-invocable-only".to_string());
        }
    }

    let mut audit_local_mcps: Vec<String> = profile
        .dormant_mcps
        .iter()
        .filter(|m| m.group == "qcc")
        .map(|m| m.name.clone())
        .collect();
    audit_local_mcps.sort();

    let ts = "2026-01-01T00:00:00Z".to_string();
    vec![
        AiConfigPreset {
            id: "builtin:dev-minimal".to_string(),
            name: "极简纯开发".to_string(),
            description: "关闭企查查/同花顺 MCP，将审计、财税、金融、视觉媒体与办公类全局 Skill 切为「仅手动」，大幅释放常驻上下文。".to_string(),
            is_builtin: true,
            payload: AiPresetPayload {
                include_mcp: true,
                disabled_global_mcps: dev_disabled_mcps,
                enabled_local_mcps: Vec::new(),
                include_skills: true,
                skill_overrides: dev_skill_overrides,
                include_plugins: false,
                plugin_overrides: BTreeMap::new(),
                include_behavior: false,
                default_mode: None,
                model: None,
                output_style: None,
            },
            created_at: ts.clone(),
            updated_at: ts.clone(),
        },
        AiConfigPreset {
            id: "builtin:audit-finance".to_string(),
            name: "审计与投研".to_string(),
            description: "开启企查查（含全局未启动的 QCC 本机单项目注入）与同花顺 MCP，将开发工程与视觉媒体类全局 Skill 切为「仅手动」，聚焦审计/金融任务。".to_string(),
            is_builtin: true,
            payload: AiPresetPayload {
                include_mcp: true,
                disabled_global_mcps: Vec::new(),
                enabled_local_mcps: audit_local_mcps,
                include_skills: true,
                skill_overrides: audit_skill_overrides,
                include_plugins: false,
                plugin_overrides: BTreeMap::new(),
                include_behavior: false,
                default_mode: None,
                model: None,
                output_style: None,
            },
            created_at: ts.clone(),
            updated_at: ts.clone(),
        },
        AiConfigPreset {
            id: "builtin:reset-global".to_string(),
            name: "恢复全部全局默认".to_string(),
            description: "清空本项目的全局 MCP 禁用、单项目额外开启的本机 MCP 与目标层 Skill/插件覆盖（自动采用「完全对齐」）。".to_string(),
            is_builtin: true,
            payload: AiPresetPayload {
                include_mcp: true,
                disabled_global_mcps: Vec::new(),
                enabled_local_mcps: Vec::new(),
                include_skills: true,
                skill_overrides: BTreeMap::new(),
                include_plugins: true,
                plugin_overrides: BTreeMap::new(),
                include_behavior: false,
                default_mode: None,
                model: None,
                output_style: None,
            },
            created_at: ts.clone(),
            updated_at: ts,
        },
    ]
}

pub fn list_all_ai_presets_for_project(
    db: &Database,
    project_path: &str,
) -> Result<Vec<AiConfigPreset>, String> {
    let profile = inspect_project_ai_profile_with_home(project_path, None)?;
    let mut presets = build_builtin_presets(&profile);
    presets.extend(db.list_ai_presets()?);
    Ok(presets)
}

/// List presets globally (for Overview batch apply & New Project modal) without requiring a specific project path.
pub fn list_global_ai_presets(db: &Database) -> Result<Vec<AiConfigPreset>, String> {
    let temp_probe = std::env::temp_dir();
    let profile = inspect_project_ai_profile_with_home(&temp_probe.to_string_lossy(), None)?;
    let mut presets = build_builtin_presets(&profile);
    presets.extend(db.list_ai_presets()?);
    Ok(presets)
}

/// High-throughput transactional batch preset apply:
/// Loads global state (`cc-switch.db`, preset definition) ONCE, updates `~/.claude.json`
/// in memory for all N projects and writes it atomically ONCE, then writes each project's
/// `.claude/settings[.local].json` in parallel via `rayon`.
pub fn batch_apply_ai_preset(
    db: &Database,
    project_ids: &[String],
    preset_id: &str,
    write_scope: &str,
    align_mode: &str,
) -> Result<BatchActionReport, String> {
    use rayon::prelude::*;

    let mut report = BatchActionReport {
        succeeded: 0,
        skipped: 0,
        failed: 0,
        errors: Vec::new(),
    };
    let mut valid_projects: Vec<(String, String)> = Vec::new();
    for id in project_ids {
        let Ok(Some(proj)) = db.get_project(id) else {
            report.skipped += 1;
            continue;
        };
        if proj.is_missing || !Path::new(&proj.path).is_dir() {
            report.skipped += 1;
            continue;
        }
        valid_projects.push((proj.folder_name, proj.path));
    }
    if valid_projects.is_empty() {
        return Ok(report);
    }

    // Resolve preset ONCE using the first project's profile (global skills/mcps/plugins are shared)
    let first_profile = inspect_project_ai_profile_with_home(&valid_projects[0].1, None)?;
    let preset = resolve_preset_by_id(db, &first_profile, preset_id)?;
    let align = align_mode == "align";

    // Phase A: Single-transaction update of `~/.claude.json` for all N projects
    if preset.payload.include_mcp {
        if let Some(home) = home_dir() {
            let cj_path = home.join(".claude.json");
            let cc_configs = crate::ai_registry::get_cc_switch_mcps_cached(&home);

            let mut root: Value = if cj_path.exists() {
                let raw = fs::read_to_string(&cj_path)
                    .map_err(|e| format!("读取 ~/.claude.json 失败: {e}"))?;
                serde_json::from_str(&raw)
                    .map_err(|e| format!("~/.claude.json 格式无效，已中止批量写入: {e}"))?
            } else {
                Value::Object(Map::new())
            };
            let root_obj = root
                .as_object_mut()
                .ok_or_else(|| "~/.claude.json 根节点不是 JSON 对象".to_string())?;
            let global_mcp_names: HashSet<String> = root_obj
                .get("mcpServers")
                .and_then(Value::as_object)
                .map(|m| m.keys().cloned().collect())
                .unwrap_or_default();
            let projects_obj = root_obj
                .entry("projects".to_string())
                .or_insert_with(|| Value::Object(Map::new()))
                .as_object_mut()
                .ok_or_else(|| "~/.claude.json projects 不是对象".to_string())?;

            for (_, proj_path) in &valid_projects {
                let target_key = path_key(proj_path);
                let matching_keys: Vec<String> = projects_obj
                    .keys()
                    .filter(|k| path_key(k) == target_key)
                    .cloned()
                    .collect();
                let target_keys = if matching_keys.is_empty() {
                    vec![to_forward_slash(proj_path)]
                } else {
                    matching_keys
                };

                // Collect existing disabled + local MCPs across matching case-variants
                let mut cur_disabled: HashSet<String> = HashSet::new();
                let mut cur_local: HashSet<String> = HashSet::new();
                for k in &target_keys {
                    if let Some(p_obj) = projects_obj.get(k).and_then(Value::as_object) {
                        if let Some(arr) = p_obj.get("disabledMcpServers").and_then(Value::as_array) {
                            for v in arr {
                                if let Some(s) = v.as_str() {
                                    cur_disabled.insert(s.to_string());
                                }
                            }
                        }
                        if let Some(loc) = p_obj.get("mcpServers").and_then(Value::as_object) {
                            for name in loc.keys() {
                                cur_local.insert(name.clone());
                            }
                        }
                    }
                }

                // 1. Compute target disabledMcpServers
                let mut next_disabled: HashSet<String> = if align {
                    HashSet::new()
                } else {
                    cur_disabled
                };
                for n in &preset.payload.disabled_global_mcps {
                    next_disabled.insert(n.clone());
                }
                let mut disabled_vec: Vec<String> = next_disabled.into_iter().collect();
                disabled_vec.sort();

                // 2. Compute target local mcpServers (resolving dormant entries from cc-switch)
                let resolvable_desired: Vec<String> = preset
                    .payload
                    .enabled_local_mcps
                    .iter()
                    .filter(|n| {
                        cur_local.contains(*n)
                            || (!global_mcp_names.contains(*n) && cc_configs.contains_key(*n))
                    })
                    .cloned()
                    .collect();
                let target_local = compute_target_local_mcps(&cur_local, &resolvable_desired, align);
                let to_enable: Vec<String> = target_local
                    .iter()
                    .filter(|n| !cur_local.contains(*n))
                    .cloned()
                    .collect();
                let to_remove: Vec<String> = cur_local
                    .iter()
                    .filter(|n| !target_local.contains(*n))
                    .cloned()
                    .collect();

                for k in &target_keys {
                    let entry = projects_obj
                        .entry(k.clone())
                        .or_insert_with(|| Value::Object(Map::new()));
                    let Some(p_obj) = entry.as_object_mut() else {
                        continue;
                    };
                    p_obj.insert(
                        "disabledMcpServers".to_string(),
                        Value::Array(
                            disabled_vec
                                .iter()
                                .map(|s| Value::String(s.clone()))
                                .collect(),
                        ),
                    );
                    if !to_enable.is_empty() || !to_remove.is_empty() {
                        let servers_map = p_obj
                            .entry("mcpServers".to_string())
                            .or_insert_with(|| Value::Object(Map::new()));
                        if let Some(s_obj) = servers_map.as_object_mut() {
                            for name in &to_enable {
                                if let Some(raw_cfg) = cc_configs.get(name) {
                                    if let Ok((clean_cfg, _)) = sanitize_claude_mcp_config(raw_cfg) {
                                        s_obj.insert(name.clone(), clean_cfg);
                                    }
                                }
                            }
                            for name in &to_remove {
                                s_obj.remove(name);
                            }
                        }
                        prune_empty_map_key(p_obj, "mcpServers");
                    }
                }
            }

            write_json_atomically_with_backup(&cj_path, &root, ".ai-pm.bak")?;
        }
    }

    // Phase B: Write per-project `.claude/settings[.local].json` in parallel via rayon
    let needs_settings = preset.payload.include_skills
        || preset.payload.include_plugins
        || preset.payload.include_behavior;

    let results: Vec<(String, Result<(), String>)> = valid_projects
        .par_iter()
        .map(|(folder_name, proj_path)| {
            if !needs_settings {
                return (folder_name.clone(), Ok(()));
            }
            let res = (|| -> Result<(), String> {
                let proj_dir = Path::new(proj_path);
                let settings_path = settings_path_for_scope(proj_dir, write_scope)?;
                if let Some(parent) = settings_path.parent() {
                    fs::create_dir_all(parent)
                        .map_err(|e| format!("创建 .claude 目录失败: {e}"))?;
                }
                let mut root = read_settings_object_strict(&settings_path)?;

                if preset.payload.include_skills {
                    let mut next_map: Map<String, Value> = if align {
                        Map::new()
                    } else {
                        root.get("skillOverrides")
                            .and_then(|v| v.as_object())
                            .cloned()
                            .unwrap_or_default()
                    };
                    for (k, v) in &preset.payload.skill_overrides {
                        if matches!(
                            v.as_str(),
                            "on" | "name-only" | "user-invocable-only" | "off"
                        ) {
                            next_map.insert(k.clone(), Value::String(v.clone()));
                        }
                    }
                    if next_map.is_empty() {
                        root.remove("skillOverrides");
                    } else {
                        root.insert("skillOverrides".to_string(), Value::Object(next_map));
                    }
                }

                if preset.payload.include_plugins {
                    let mut next_map: Map<String, Value> = if align {
                        Map::new()
                    } else {
                        root.get("enabledPlugins")
                            .and_then(|v| v.as_object())
                            .cloned()
                            .unwrap_or_default()
                    };
                    for (k, v) in &preset.payload.plugin_overrides {
                        next_map.insert(k.clone(), Value::Bool(*v));
                    }
                    if next_map.is_empty() {
                        root.remove("enabledPlugins");
                    } else {
                        root.insert("enabledPlugins".to_string(), Value::Object(next_map));
                    }
                }

                if preset.payload.include_behavior {
                    let apply_opt_str =
                        |obj: &mut Map<String, Value>, key: &str, desired: &Option<String>| {
                            if let Some(v) = desired {
                                obj.insert(key.to_string(), Value::String(v.clone()));
                            } else if align {
                                obj.remove(key);
                            }
                        };
                    apply_opt_str(&mut root, "model", &preset.payload.model);
                    apply_opt_str(&mut root, "outputStyle", &preset.payload.output_style);
                    if preset.payload.default_mode.is_some() || align {
                        let perms = root
                            .entry("permissions".to_string())
                            .or_insert_with(|| Value::Object(Map::new()));
                        if let Some(perms_obj) = perms.as_object_mut() {
                            apply_opt_str(perms_obj, "defaultMode", &preset.payload.default_mode);
                        }
                        prune_empty_map_key(&mut root, "permissions");
                    }
                }

                write_json_atomically_with_backup(
                    &settings_path,
                    &Value::Object(root),
                    ".ai-pm.bak",
                )
            })();
            (folder_name.clone(), res)
        })
        .collect();

    for (folder, res) in results {
        match res {
            Ok(()) => report.succeeded += 1,
            Err(e) => {
                report.failed += 1;
                report.errors.push(format!("{folder}: {e}"));
            }
        }
    }

    Ok(report)
}

fn resolve_preset_by_id(
    db: &Database,
    profile: &ProjectAiProfile,
    preset_id: &str,
) -> Result<AiConfigPreset, String> {
    if preset_id.starts_with("builtin:") {
        return build_builtin_presets(profile)
            .into_iter()
            .find(|p| p.id == preset_id)
            .ok_or_else(|| format!("未找到内置预设：{preset_id}"));
    }
    db.get_ai_preset(preset_id)?
        .ok_or_else(|| format!("未找到配置预设：{preset_id}"))
}

fn target_scope_skill_map(proj_dir: &Path, write_scope: &str) -> HashMap<String, String> {
    settings_path_for_scope(proj_dir, write_scope)
        .ok()
        .and_then(|p| read_json_object(&p))
        .map(|obj| read_skill_overrides_map(&obj))
        .unwrap_or_default()
}

fn target_scope_plugin_map(proj_dir: &Path, write_scope: &str) -> HashMap<String, bool> {
    settings_path_for_scope(proj_dir, write_scope)
        .ok()
        .and_then(|p| read_json_object(&p))
        .map(|obj| read_enabled_plugins_map(&obj))
        .unwrap_or_default()
}

pub fn preview_apply_ai_preset_with_home(
    db: &Database,
    project_path: &str,
    preset_id: &str,
    write_scope: &str,
    align_mode: &str, // "merge" | "align"
    home_override: Option<&Path>,
) -> Result<PresetApplyPreview, String> {
    let profile = inspect_project_ai_profile_with_home(project_path, home_override)?;
    let preset = resolve_preset_by_id(db, &profile, preset_id)?;
    let proj_dir = Path::new(project_path);
    let align = align_mode == "align";

    let mut diffs: Vec<PresetDiffItem> = Vec::new();
    let mut projected_profile = profile.clone();

    // 1. MCP
    if preset.payload.include_mcp {
        let cur_disabled: HashSet<String> = profile
            .global_mcps
            .iter()
            .filter(|m| !m.enabled)
            .map(|m| m.name.clone())
            .collect();
        let target_disabled: HashSet<String> = if align {
            preset.payload.disabled_global_mcps.iter().cloned().collect()
        } else {
            let mut merged = cur_disabled.clone();
            for n in &preset.payload.disabled_global_mcps {
                merged.insert(n.clone());
            }
            merged
        };
        for m in &mut projected_profile.global_mcps {
            let was_disabled = cur_disabled.contains(&m.name);
            let will_disable = target_disabled.contains(&m.name);
            m.enabled = !will_disable;
            if was_disabled != will_disable {
                diffs.push(PresetDiffItem {
                    section: "mcp".to_string(),
                    target: m.name.clone(),
                    before: if was_disabled { "禁用" } else { "启用" }.to_string(),
                    after: if will_disable { "禁用" } else { "启用" }.to_string(),
                    action: if will_disable { "set" } else { "clear" }.to_string(),
                });
            }
        }

        // Local per-project MCPs (from dormant cc-switch library; skip entries not in cc-switch)
        let dormant_name_set: HashSet<String> =
            profile.dormant_mcps.iter().map(|m| m.name.clone()).collect();
        let cur_local: HashSet<String> = profile
            .local_project_mcps
            .iter()
            .map(|m| m.name.clone())
            .collect();
        let resolvable_desired: Vec<String> = preset
            .payload
            .enabled_local_mcps
            .iter()
            .filter(|n| cur_local.contains(*n) || dormant_name_set.contains(*n))
            .cloned()
            .collect();
        let target_local = compute_target_local_mcps(&cur_local, &resolvable_desired, align);
        let mut all_local: Vec<String> = cur_local.union(&target_local).cloned().collect();
        all_local.sort();
        for n in all_local {
            let had = cur_local.contains(&n);
            let want = target_local.contains(&n);
            if had != want {
                diffs.push(PresetDiffItem {
                    section: "mcp".to_string(),
                    target: format!("{n} (本机单项目)"),
                    before: if had { "本项目已开" } else { "未开启" }.to_string(),
                    after: if want { "本项目开启" } else { "移出本项目" }.to_string(),
                    action: if want { "set" } else { "clear" }.to_string(),
                });
            }
        }
        // Project budget adjustment for added/removed local MCPs
        projected_profile.local_project_mcps.retain(|m| target_local.contains(&m.name));
        for dm in &profile.dormant_mcps {
            if target_local.contains(&dm.name) && !cur_local.contains(&dm.name) {
                let mut added = dm.clone();
                added.enabled = true;
                added.scope = "local".to_string();
                projected_profile.local_project_mcps.push(added);
            }
        }
    }

    // 2. Skills (skillOverrides in target write_scope)
    if preset.payload.include_skills {
        let cur_layer = target_scope_skill_map(proj_dir, write_scope);
        let mut next_layer = if align {
            HashMap::new()
        } else {
            cur_layer.clone()
        };
        for (k, v) in &preset.payload.skill_overrides {
            next_layer.insert(k.clone(), v.clone());
        }

        let mut all_keys: Vec<String> = cur_layer
            .keys()
            .chain(next_layer.keys())
            .cloned()
            .collect();
        all_keys.sort();
        all_keys.dedup();
        for k in all_keys {
            let before = cur_layer.get(&k).cloned();
            let after = next_layer.get(&k).cloned();
            if before != after {
                diffs.push(PresetDiffItem {
                    section: "skill".to_string(),
                    target: k,
                    before: before.unwrap_or_else(|| "继承".to_string()),
                    after: after.clone().unwrap_or_else(|| "继承".to_string()),
                    action: if after.is_some() { "set" } else { "clear" }.to_string(),
                });
            }
        }

        for s in &mut projected_profile.global_skills {
            let next_val = next_layer.get(&s.name).or_else(|| next_layer.get(&s.dir_name)).cloned();
            if write_scope == "local" {
                s.local_override = next_val;
            } else {
                s.shared_override = next_val;
            }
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
    }

    // 3. Plugins (enabledPlugins in target write_scope)
    if preset.payload.include_plugins {
        let cur_layer = target_scope_plugin_map(proj_dir, write_scope);
        let mut next_layer = if align {
            HashMap::new()
        } else {
            cur_layer.clone()
        };
        for (k, &v) in &preset.payload.plugin_overrides {
            next_layer.insert(k.clone(), v);
        }
        let mut all_keys: Vec<String> = cur_layer
            .keys()
            .chain(next_layer.keys())
            .cloned()
            .collect();
        all_keys.sort();
        all_keys.dedup();
        for k in all_keys {
            let before = cur_layer.get(&k).copied();
            let after = next_layer.get(&k).copied();
            if before != after {
                let fmt = |v: Option<bool>| match v {
                    Some(true) => "开",
                    Some(false) => "关",
                    None => "继承",
                };
                diffs.push(PresetDiffItem {
                    section: "plugin".to_string(),
                    target: k,
                    before: fmt(before).to_string(),
                    after: fmt(after).to_string(),
                    action: if after.is_some() { "set" } else { "clear" }.to_string(),
                });
            }
        }
        for p in &mut projected_profile.plugins {
            let next_val = next_layer.get(&p.id).copied();
            if write_scope == "local" {
                p.local_enabled = next_val;
            } else {
                p.shared_enabled = next_val;
            }
            p.effective_enabled = p
                .local_enabled
                .or(p.shared_enabled)
                .or(p.global_enabled)
                .unwrap_or(false);
        }
    }

    // 4. Behavior
    if preset.payload.include_behavior {
        let cur_layer = if write_scope == "local" {
            &profile.behavior.local
        } else {
            &profile.behavior.shared
        };
        let fields = [
            ("权限模式", &cur_layer.default_mode, &preset.payload.default_mode),
            ("模型", &cur_layer.model, &preset.payload.model),
            ("输出风格", &cur_layer.output_style, &preset.payload.output_style),
        ];
        for (label, cur, next) in fields {
            let desired = if align {
                next.clone()
            } else {
                next.clone().or_else(|| cur.clone())
            };
            if cur != &desired {
                diffs.push(PresetDiffItem {
                    section: "behavior".to_string(),
                    target: label.to_string(),
                    before: cur.clone().unwrap_or_else(|| "继承".to_string()),
                    after: desired.clone().unwrap_or_else(|| "继承".to_string()),
                    action: if desired.is_some() { "set" } else { "clear" }.to_string(),
                });
            }
        }
    }

    let projected_budget = compute_context_budget(
        &projected_profile.global_skills,
        &projected_profile.project_skills,
        &projected_profile.plugins,
        &projected_profile.global_mcps,
        &projected_profile.local_project_mcps,
        &projected_profile.project_mcps,
    );
    let current_total = profile.context_budget.total_tokens;
    let projected_total = projected_budget.total_tokens;
    let delta = projected_total as i64 - current_total as i64;

    Ok(PresetApplyPreview {
        preset_id: preset.id,
        preset_name: preset.name,
        write_scope: write_scope.to_string(),
        align_mode: if align { "align" } else { "merge" }.to_string(),
        diffs,
        estimated_token_delta: delta,
        current_total_tokens: current_total,
        projected_total_tokens: projected_total,
    })
}

pub fn apply_ai_preset_with_home(
    db: &Database,
    project_path: &str,
    preset_id: &str,
    write_scope: &str,
    align_mode: &str,
    home_override: Option<&Path>,
) -> Result<String, String> {
    let profile = inspect_project_ai_profile_with_home(project_path, home_override)?;
    let preset = resolve_preset_by_id(db, &profile, preset_id)?;
    let proj_dir = Path::new(project_path);
    if !proj_dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let align = align_mode == "align";

    // 1. Apply MCP changes (to ~/.claude.json)
    if preset.payload.include_mcp {
        let mut next_disabled: HashSet<String> = if align {
            HashSet::new()
        } else {
            profile
                .global_mcps
                .iter()
                .filter(|m| !m.enabled)
                .map(|m| m.name.clone())
                .collect()
        };
        for n in &preset.payload.disabled_global_mcps {
            next_disabled.insert(n.clone());
        }
        let mut list: Vec<String> = next_disabled.into_iter().collect();
        list.sort();
        if let Some(home) = home_override {
            let cj = home.join(".claude.json");
            crate::claude_config::set_project_disabled_mcp_servers_in_file(&cj, project_path, &list)?;
        } else {
            set_project_disabled_mcp_servers(project_path, &list)?;
        }

        // Apply local per-project MCPs (always local scope; skip entries absent from cc-switch.db without aborting mid-apply)
        let dormant_name_set: HashSet<String> =
            profile.dormant_mcps.iter().map(|m| m.name.clone()).collect();
        let cur_local: HashSet<String> = profile
            .local_project_mcps
            .iter()
            .map(|m| m.name.clone())
            .collect();
        let resolvable_desired: Vec<String> = preset
            .payload
            .enabled_local_mcps
            .iter()
            .filter(|n| cur_local.contains(*n) || dormant_name_set.contains(*n))
            .cloned()
            .collect();
        let target_local = compute_target_local_mcps(&cur_local, &resolvable_desired, align);
        let to_enable: Vec<String> = target_local
            .iter()
            .filter(|n| !cur_local.contains(*n))
            .cloned()
            .collect();
        let to_remove: Vec<String> = cur_local
            .iter()
            .filter(|n| !target_local.contains(*n))
            .cloned()
            .collect();
        if !to_enable.is_empty() {
            let _ = enable_dormant_mcps_for_project_with_home(
                project_path,
                &to_enable,
                "local",
                home_override,
            )?;
        }
        if !to_remove.is_empty() {
            let _ = remove_local_project_mcps_with_home(project_path, &to_remove, home_override)?;
        }
    }

    // 2. Apply settings[.local].json changes in a single atomic backup+write
    if preset.payload.include_skills || preset.payload.include_plugins || preset.payload.include_behavior
    {
        let settings_path = settings_path_for_scope(proj_dir, write_scope)?;
        if let Some(parent) = settings_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建 .claude 目录失败: {e}"))?;
        }
        let mut root = read_settings_object_strict(&settings_path)?;

        if preset.payload.include_skills {
            let mut next_map: Map<String, Value> = if align {
                Map::new()
            } else {
                root.get("skillOverrides")
                    .and_then(|v| v.as_object())
                    .cloned()
                    .unwrap_or_default()
            };
            for (k, v) in &preset.payload.skill_overrides {
                if matches!(v.as_str(), "on" | "name-only" | "user-invocable-only" | "off") {
                    next_map.insert(k.clone(), Value::String(v.clone()));
                }
            }
            if next_map.is_empty() {
                root.remove("skillOverrides");
            } else {
                root.insert("skillOverrides".to_string(), Value::Object(next_map));
            }
        }

        if preset.payload.include_plugins {
            let mut next_map: Map<String, Value> = if align {
                Map::new()
            } else {
                root.get("enabledPlugins")
                    .and_then(|v| v.as_object())
                    .cloned()
                    .unwrap_or_default()
            };
            for (k, &v) in &preset.payload.plugin_overrides {
                next_map.insert(k.clone(), Value::Bool(v));
            }
            if next_map.is_empty() {
                root.remove("enabledPlugins");
            } else {
                root.insert("enabledPlugins".to_string(), Value::Object(next_map));
            }
        }

        if preset.payload.include_behavior {
            let apply_opt_str =
                |obj: &mut Map<String, Value>, key: &str, desired: &Option<String>, align: bool| {
                    if let Some(v) = desired.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                        obj.insert(key.to_string(), Value::String(v.to_string()));
                    } else if align {
                        obj.remove(key);
                    }
                };
            apply_opt_str(&mut root, "model", &preset.payload.model, align);
            apply_opt_str(&mut root, "outputStyle", &preset.payload.output_style, align);
            if preset.payload.default_mode.is_some() || align {
                let perms = root
                    .entry("permissions".to_string())
                    .or_insert_with(|| Value::Object(Map::new()));
                if let Some(perms_obj) = perms.as_object_mut() {
                    apply_opt_str(perms_obj, "defaultMode", &preset.payload.default_mode, align);
                }
                prune_empty_map_key(&mut root, "permissions");
            }
        }

        write_json_atomically_with_backup(&settings_path, &Value::Object(root), ".ai-pm.bak")?;
    }

    Ok(format!(
        "已套用预设「{}」（{} · {}）",
        preset.name,
        if write_scope == "local" { "仅本机" } else { "项目共享" },
        if align { "完全对齐" } else { "增量合并" }
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::claude_config::{clear_project_skill_override, set_project_skill_overrides};
    use crate::models::{SaveAiPresetInput, SkillOverrideUpdate};
    use tempfile::TempDir;

    fn write_skill(root: &Path, name: &str, desc: &str) {
        let dir = root.join(name);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("SKILL.md"),
            format!("---\nname: {name}\ndescription: {desc}\n---\n# {name}\n"),
        )
        .unwrap();
    }

    #[test]
    fn test_skill_overrides_three_layer_precedence_and_clear() {
        let home = TempDir::new().unwrap();
        let proj = TempDir::new().unwrap();

        let g_skills = home.path().join(".claude").join("skills");
        write_skill(&g_skills, "audit-expert", "审计准则与底稿复核专业知识库");
        write_skill(&g_skills, "tdd", "Test driven development workflow");

        // Global sets audit-expert -> name-only
        fs::write(
            home.path().join(".claude").join("settings.json"),
            r#"{"skillOverrides":{"audit-expert":"name-only"}}"#,
        )
        .unwrap();

        // Project shared sets audit-expert -> user-invocable-only
        set_project_skill_overrides(
            proj.path().to_str().unwrap(),
            &[SkillOverrideUpdate {
                skill_name: "audit-expert".to_string(),
                mode: Some("user-invocable-only".to_string()),
            }],
            "shared",
        )
        .unwrap();

        let prof1 =
            inspect_project_ai_profile_with_home(proj.path().to_str().unwrap(), Some(home.path()))
                .unwrap();
        let ae = prof1
            .global_skills
            .iter()
            .find(|s| s.name == "audit-expert")
            .unwrap();
        assert_eq!(ae.effective_mode, "user-invocable-only");
        assert_eq!(ae.effective_source, "shared");
        assert_eq!(ae.estimated_always_on_tokens, 0);
        assert_eq!(ae.auto_category, "audit");
        assert!(prof1.context_budget.saved_tokens > 0);

        // Local overrides shared to off
        set_project_skill_overrides(
            proj.path().to_str().unwrap(),
            &[SkillOverrideUpdate {
                skill_name: "audit-expert".to_string(),
                mode: Some("off".to_string()),
            }],
            "local",
        )
        .unwrap();
        let prof2 =
            inspect_project_ai_profile_with_home(proj.path().to_str().unwrap(), Some(home.path()))
                .unwrap();
        let ae2 = prof2
            .global_skills
            .iter()
            .find(|s| s.name == "audit-expert")
            .unwrap();
        assert_eq!(ae2.effective_mode, "off");
        assert_eq!(ae2.effective_source, "local");

        // Clear restores global override ("name-only") and prunes empty skillOverrides key
        clear_project_skill_override(proj.path().to_str().unwrap(), "audit-expert").unwrap();
        let prof3 =
            inspect_project_ai_profile_with_home(proj.path().to_str().unwrap(), Some(home.path()))
                .unwrap();
        let ae3 = prof3
            .global_skills
            .iter()
            .find(|s| s.name == "audit-expert")
            .unwrap();
        assert_eq!(ae3.effective_mode, "name-only");
        assert_eq!(ae3.effective_source, "global");
    }

    #[test]
    fn test_git_info_exclude_normal_and_linked_worktree() {
        // Normal repo
        let repo = TempDir::new().unwrap();
        fs::create_dir_all(repo.path().join(".git").join("info")).unwrap();
        fs::write(
            repo.path().join(".git").join("info").join("exclude"),
            "# existing\n*.log\n",
        )
        .unwrap();

        assert!(add_local_skill_git_exclude(repo.path(), "my-skill").unwrap());
        assert!(list_local_excluded_skills(repo.path()).contains("my-skill"));
        // Idempotent second add
        assert!(add_local_skill_git_exclude(repo.path(), "my-skill").unwrap());
        let content =
            fs::read_to_string(repo.path().join(".git").join("info").join("exclude")).unwrap();
        assert_eq!(content.matches(".claude/skills/my-skill/").count(), 1);
        assert!(content.contains("*.log"));

        assert!(remove_local_skill_git_exclude(repo.path(), "my-skill").unwrap());
        assert!(!list_local_excluded_skills(repo.path()).contains("my-skill"));
        let after_rm =
            fs::read_to_string(repo.path().join(".git").join("info").join("exclude")).unwrap();
        assert!(!after_rm.contains(EXCLUDE_MARKER_START));
        assert!(after_rm.contains("*.log"));

        // Linked worktree
        let wt_root = TempDir::new().unwrap();
        let common_git = wt_root.path().join("main-repo").join(".git");
        let wt_gitdir = common_git.join("worktrees").join("wt1");
        let wt_dir = wt_root.path().join("wt1");
        fs::create_dir_all(common_git.join("info")).unwrap();
        fs::create_dir_all(&wt_gitdir).unwrap();
        fs::create_dir_all(&wt_dir).unwrap();
        fs::write(wt_gitdir.join("commondir"), "../..").unwrap();
        fs::write(
            wt_dir.join(".git"),
            format!("gitdir: {}", wt_gitdir.display()),
        )
        .unwrap();

        assert!(add_local_skill_git_exclude(&wt_dir, "wt-skill").unwrap());
        assert!(common_git.join("info").join("exclude").is_file());
        assert!(list_local_excluded_skills(&wt_dir).contains("wt-skill"));
    }

    #[test]
    fn test_external_vault_enable_sync_and_cleanup() {
        let db = Database::open_in_memory().unwrap();
        let vault = TempDir::new().unwrap();
        let proj = TempDir::new().unwrap();
        fs::create_dir_all(proj.path().join(".git").join("info")).unwrap();
        write_skill(vault.path(), "agent-browser", "Browser automation");

        let found = list_external_local_skills_with_home(
            proj.path().to_str().unwrap(),
            &[vault.path().to_string_lossy().to_string()],
            None,
        )
        .unwrap();
        assert!(found.iter().any(|s| s.dir_name == "agent-browser"));

        enable_external_skill_for_project(
            &db,
            proj.path().to_str().unwrap(),
            vault.path().join("agent-browser").to_str().unwrap(),
            None,
            "local",
        )
        .unwrap();
        assert!(proj
            .path()
            .join(".claude")
            .join("skills")
            .join("agent-browser")
            .join("SKILL.md")
            .is_file());
        assert!(list_local_excluded_skills(proj.path()).contains("agent-browser"));

        cleanup_removed_project_skill(&db, proj.path().to_str().unwrap(), "agent-browser");
        assert!(!list_local_excluded_skills(proj.path()).contains("agent-browser"));
        assert!(db
            .list_project_skill_provenance(proj.path().to_str().unwrap())
            .unwrap()
            .is_empty());
    }

    #[test]
    fn test_parse_npx_skills_find_output() {
        let sample = "\x1b[36mvercel-labs/agent-skills@react-best-practices\x1b[0m  185K installs\n  https://skills.sh/vercel-labs/agent-skills/react-best-practices\n  React performance best practices\n";
        let items = parse_npx_skills_find_output(sample);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].name, "react-best-practices");
        assert_eq!(items[0].repo, "vercel-labs/agent-skills");
        assert_eq!(items[0].installs.as_deref(), Some("185K"));
        assert_eq!(
            items[0].url.as_deref(),
            Some("https://skills.sh/vercel-labs/agent-skills/react-best-practices")
        );
    }

    #[test]
    fn test_preset_merge_vs_align_and_backup_roundtrip() {
        let db = Database::open_in_memory().unwrap();
        let home = TempDir::new().unwrap();
        let proj = TempDir::new().unwrap();
        let g_skills = home.path().join(".claude").join("skills");
        write_skill(&g_skills, "audit-expert", "审计底稿与准则");
        write_skill(&g_skills, "tdd", "Test driven development");
        fs::write(
            home.path().join(".claude.json"),
            r#"{"mcpServers":{"qcc-risk":{"command":"node"},"github":{"command":"npx"}}}"#,
        )
        .unwrap();

        // Pre-existing project override on tdd
        set_project_skill_overrides(
            proj.path().to_str().unwrap(),
            &[SkillOverrideUpdate {
                skill_name: "tdd".to_string(),
                mode: Some("name-only".to_string()),
            }],
            "local",
        )
        .unwrap();

        let saved = db
            .save_ai_preset(SaveAiPresetInput {
                id: None,
                name: "纯代码".to_string(),
                description: "测试预设".to_string(),
                payload: AiPresetPayload {
                    include_mcp: true,
                    disabled_global_mcps: vec!["qcc-risk".to_string()],
                    include_skills: true,
                    skill_overrides: BTreeMap::from([(
                        "audit-expert".to_string(),
                        "off".to_string(),
                    )]),
                    ..Default::default()
                },
            })
            .unwrap();

        // Merge keeps existing `tdd` override
        let preview_merge = preview_apply_ai_preset_with_home(
            &db,
            proj.path().to_str().unwrap(),
            &saved.id,
            "local",
            "merge",
            Some(home.path()),
        )
        .unwrap();
        assert!(preview_merge.estimated_token_delta < 0);
        assert!(!preview_merge.diffs.iter().any(|d| d.target == "tdd"));

        // Align clears `tdd` override
        let preview_align = preview_apply_ai_preset_with_home(
            &db,
            proj.path().to_str().unwrap(),
            &saved.id,
            "local",
            "align",
            Some(home.path()),
        )
        .unwrap();
        assert!(preview_align
            .diffs
            .iter()
            .any(|d| d.target == "tdd" && d.action == "clear"));

        apply_ai_preset_with_home(
            &db,
            proj.path().to_str().unwrap(),
            &saved.id,
            "local",
            "merge",
            Some(home.path()),
        )
        .unwrap();

        let after =
            inspect_project_ai_profile_with_home(proj.path().to_str().unwrap(), Some(home.path()))
                .unwrap();
        assert_eq!(
            after
                .global_skills
                .iter()
                .find(|s| s.name == "audit-expert")
                .unwrap()
                .effective_mode,
            "off"
        );
        assert_eq!(
            after
                .global_skills
                .iter()
                .find(|s| s.name == "tdd")
                .unwrap()
                .effective_mode,
            "name-only"
        );
        assert!(
            !after
                .global_mcps
                .iter()
                .find(|m| m.name == "qcc-risk")
                .unwrap()
                .enabled
        );

        // Backup export/import preserves presets and custom tags
        db.set_skill_custom_tags("tdd", &["核心".to_string()]).unwrap();
        let backup = db.export_backup().unwrap();
        assert_eq!(backup.ai_config_presets.len(), 1);
        assert_eq!(
            backup.skill_custom_tags.get("tdd"),
            Some(&vec!["核心".to_string()])
        );
        let db2 = Database::open_in_memory().unwrap();
        db2.import_backup(backup).unwrap();
        assert_eq!(db2.list_ai_presets().unwrap().len(), 1);
        assert_eq!(
            db2.list_skill_custom_tags().unwrap().get("tdd"),
            Some(&vec!["核心".to_string()])
        );
    }

    #[test]
    fn test_cc_switch_dormant_mcp_discovery_secret_guard_and_local_scope() {
        let home = TempDir::new().unwrap();
        let proj = TempDir::new().unwrap();
        fs::create_dir_all(home.path().join(".cc-switch")).unwrap();
        fs::write(
            home.path().join(".claude.json"),
            r#"{"mcpServers":{"github":{"command":"npx"}}}"#,
        )
        .unwrap();

        let cc_db = home.path().join(".cc-switch").join("cc-switch.db");
        let conn = rusqlite::Connection::open(&cc_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE mcp_servers (
                id TEXT PRIMARY KEY,
                name TEXT,
                server_config TEXT NOT NULL,
                enabled_claude INTEGER NOT NULL DEFAULT 0
            );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO mcp_servers VALUES ('qcc-company', 'qcc-company', ?1, 0)",
            rusqlite::params![r#"{"type":"http","url":"https://mcp.qcc.com/company","headers":{"Authorization":"Bearer secret-token"}}"#],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO mcp_servers VALUES ('rebon', 'rebon', ?1, 0)",
            rusqlite::params![r#"{"command":"rebon-mcp","args":["--stdio"],"default_tools_approval_mode":"auto","startup_timeout_sec":30}"#],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO mcp_servers VALUES ('github', 'github', ?1, 1)",
            rusqlite::params![r#"{"command":"npx"}"#],
        )
        .unwrap();
        drop(conn);

        let prof1 =
            inspect_project_ai_profile_with_home(proj.path().to_str().unwrap(), Some(home.path()))
                .unwrap();
        assert_eq!(prof1.dormant_mcps.len(), 2);
        let qcc = prof1
            .dormant_mcps
            .iter()
            .find(|m| m.name == "qcc-company")
            .unwrap();
        assert!(qcc.has_credentials);
        assert_eq!(qcc.group, "qcc");
        assert!(!qcc.target_summary.contains("secret-token"));

        // Requesting "shared" for credentialed qcc-company MUST force local ~/.claude.json, NEVER .mcp.json!
        let msg = enable_dormant_mcps_for_project_with_home(
            proj.path().to_str().unwrap(),
            &["qcc-company".to_string(), "rebon".to_string()],
            "shared",
            Some(home.path()),
        )
        .unwrap();
        assert!(msg.contains("含密钥"));
        // .mcp.json gets ONLY non-credential rebon, with Codex-only fields stripped
        let mcp_json = fs::read_to_string(proj.path().join(".mcp.json")).unwrap();
        assert!(mcp_json.contains("rebon"));
        assert!(!mcp_json.contains("qcc-company"));
        assert!(!mcp_json.contains("secret-token"));
        assert!(!mcp_json.contains("default_tools_approval_mode"));
        assert!(!mcp_json.contains("startup_timeout_sec"));

        // ~/.claude.json projects[path].mcpServers gets qcc-company
        let prof2 =
            inspect_project_ai_profile_with_home(proj.path().to_str().unwrap(), Some(home.path()))
                .unwrap();
        assert_eq!(prof2.local_project_mcps.len(), 1);
        assert_eq!(prof2.local_project_mcps[0].name, "qcc-company");
        assert!(prof2.local_project_mcps[0].enabled);

        // Removing local AND shared-enabled dormant MCP cleans both cleanly
        remove_local_project_mcps_with_home(
            proj.path().to_str().unwrap(),
            &["qcc-company".to_string(), "rebon".to_string()],
            Some(home.path()),
        )
        .unwrap();
        let prof3 =
            inspect_project_ai_profile_with_home(proj.path().to_str().unwrap(), Some(home.path()))
                .unwrap();
        assert!(prof3.local_project_mcps.is_empty());
        assert!(prof3.project_mcps.is_empty());

        // Preset with an unknown manual local MCP name must NOT abort mid-apply
        let db = Database::open_in_memory().unwrap();
        let custom_preset = db
            .save_ai_preset(SaveAiPresetInput {
                id: None,
                name: "含手动MCP".to_string(),
                description: String::new(),
                payload: AiPresetPayload {
                    include_mcp: true,
                    enabled_local_mcps: vec![
                        "qcc-company".to_string(),
                        "manual-only-mcp".to_string(),
                    ],
                    ..Default::default()
                },
            })
            .unwrap();
        apply_ai_preset_with_home(
            &db,
            proj.path().to_str().unwrap(),
            &custom_preset.id,
            "local",
            "merge",
            Some(home.path()),
        )
        .unwrap();
        let prof4 =
            inspect_project_ai_profile_with_home(proj.path().to_str().unwrap(), Some(home.path()))
                .unwrap();
        assert!(prof4
            .local_project_mcps
            .iter()
            .any(|m| m.name == "qcc-company" && m.enabled));
    }
}
