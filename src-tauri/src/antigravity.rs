use crate::claude_config::{
    classify_skill_category, copy_dir_recursive, estimate_skill_tokens_for_mode,
    parse_markdown_frontmatter, resolve_self_mcp_binary_path, summarize_mcp_entry,
    write_json_atomically_with_backup,
};
use crate::models::{
    normalize_display_path, path_key, AgyActivitySummary, AgyCliStatus, AgyPluginItem,
    AgyRuleFileInfo, AgySessionEntry, AgySyncReport, AgyTrustOverview, AgyUsageReport,
    AppSettings, ClaudeTrustAuditItem, ClaudeTrustFixReport, McpServerView, ProjectAgyProfile,
    SkillItemInfo,
};
use crate::session_search::SessionSearchHit;
use chrono::{DateTime, NaiveDateTime, Utc};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};
use url::Url;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static AGY_SETTINGS_TRUST_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn agy_trust_lock() -> &'static Mutex<()> {
    AGY_SETTINGS_TRUST_LOCK.get_or_init(|| Mutex::new(()))
}

pub fn home_dir() -> Option<PathBuf> {
    dirs::home_dir()
}

pub fn agy_cli_settings_path_at(home: &Path) -> PathBuf {
    home.join(".gemini")
        .join("antigravity-cli")
        .join("settings.json")
}

pub fn agy_global_mcp_config_path_at(home: &Path) -> PathBuf {
    home.join(".gemini").join("config").join("mcp_config.json")
}

pub fn agy_cli_conv_db_path_at(home: &Path) -> PathBuf {
    home.join(".gemini")
        .join("antigravity-cli")
        .join("conversation_summaries.db")
}

pub fn agy_desktop_conv_db_path_at(home: &Path) -> PathBuf {
    home.join(".gemini")
        .join("antigravity")
        .join("conversation_summaries.db")
}

// ============================================================================
// CLI Detection & Launchers
// ============================================================================

pub fn resolve_agy_exe() -> Option<String> {
    #[cfg(windows)]
    {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let candidate = PathBuf::from(local_app_data)
                .join("agy")
                .join("bin")
                .join("agy.exe");
            if candidate.is_file() {
                return Some(candidate.to_string_lossy().to_string());
            }
        }
        if let Some(path_os) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&path_os) {
                for name in ["agy.exe", "agy.cmd", "agy.ps1"] {
                    let p = dir.join(name);
                    if p.is_file() {
                        return Some(p.to_string_lossy().to_string());
                    }
                }
            }
        }
        None
    }
    #[cfg(not(windows))]
    {
        if let Some(path_os) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&path_os) {
                let p = dir.join("agy");
                if p.is_file() {
                    return Some(p.to_string_lossy().to_string());
                }
            }
        }
        None
    }
}

fn hidden_agy_command() -> Result<Command, String> {
    let bin = resolve_agy_exe()
        .ok_or_else(|| "未检测到反重力 CLI（agy.exe），请先安装 Antigravity CLI".to_string())?;
    let mut cmd = Command::new(bin);
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    Ok(cmd)
}

pub fn get_agy_cli_status() -> AgyCliStatus {
    static AGY_CLI_CACHE: std::sync::OnceLock<
        std::sync::Mutex<Option<(String, u128, AgyCliStatus)>>,
    > = std::sync::OnceLock::new();

    let Some(bin) = resolve_agy_exe() else {
        return AgyCliStatus {
            available: false,
            binary_path: None,
            version: None,
        };
    };
    let mtime_ns = fs::metadata(&bin)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);

    let cache = AGY_CLI_CACHE.get_or_init(|| std::sync::Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some((cached_bin, cached_mtime, status)) = guard.as_ref() {
            if cached_bin == &bin && *cached_mtime == mtime_ns {
                return status.clone();
            }
        }
    }

    let mut cmd = Command::new(&bin);
    cmd.arg("--version");
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let version = cmd
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty());

    let status = AgyCliStatus {
        available: true,
        binary_path: Some(bin.clone()),
        version,
    };
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((bin, mtime_ns, status.clone()));
    }
    status
}

pub fn build_agy_common_args(settings: &AppSettings) -> Vec<String> {
    let mut args = Vec::new();
    let mode = settings.agy_default_mode.trim();
    if matches!(mode, "auto" | "accept-edits" | "plan") {
        args.push("--mode".to_string());
        args.push(mode.to_string());
    }
    let model = settings.agy_default_model.trim();
    if !model.is_empty() {
        args.push("--model".to_string());
        args.push(model.to_string());
    }
    let effort = settings.agy_default_effort.trim();
    if matches!(effort, "low" | "medium" | "high" | "xhigh" | "max") {
        args.push("--effort".to_string());
        args.push(effort.to_string());
    }
    args
}

pub fn build_agy_bg_permission_args(settings: &AppSettings) -> Vec<String> {
    match settings.agy_bg_permission_mode.trim() {
        "skip-permissions" => vec!["--dangerously-skip-permissions".to_string()],
        "default" => vec![],
        _ => vec!["--mode".to_string(), "auto".to_string()],
    }
}

fn open_agy_terminal(project_path: &str, agy_args: &[String]) -> Result<(), String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let bin = resolve_agy_exe()
        .ok_or_else(|| "未检测到反重力 CLI（agy.exe），请先安装 Antigravity CLI".to_string())?;
    #[cfg(windows)]
    {
        let safe_bin = crate::actions::ps_single_quote(&bin);
        let cmd_block = if agy_args.is_empty() {
            format!("& '{safe_bin}'")
        } else {
            let quoted: Vec<String> = agy_args
                .iter()
                .map(|a| format!("'{}'", crate::actions::ps_single_quote(a)))
                .collect();
            format!("& '{safe_bin}' {}", quoted.join(" "))
        };
        let script_path =
            crate::actions::write_ps_launcher_script("agy-launch.ps1", project_path, &cmd_block)?;
        crate::actions::launch_powershell_script(project_path, &script_path)
    }
    #[cfg(not(windows))]
    {
        let _ = (bin, agy_args);
        Err("当前仅支持 Windows 平台".to_string())
    }
}

pub fn open_agy_init_terminal(project_path: &str, settings: &AppSettings) -> Result<(), String> {
    let args = build_agy_common_args(settings);
    open_agy_terminal(project_path, &args)
}

pub fn open_agy_continue_terminal(
    project_path: &str,
    settings: &AppSettings,
) -> Result<(), String> {
    let mut args = vec!["--continue".to_string()];
    args.extend(build_agy_common_args(settings));
    open_agy_terminal(project_path, &args)
}

pub fn open_agy_resume_terminal(
    project_path: &str,
    conversation_id: &str,
    settings: &AppSettings,
) -> Result<(), String> {
    let cid = conversation_id.trim();
    if cid.is_empty()
        || cid.len() > 100
        || !cid
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("无效的反重力会话 ID".to_string());
    }
    let work_dir = if !project_path.trim().is_empty() && Path::new(project_path).is_dir() {
        project_path.to_string()
    } else {
        home_dir()
            .map(|p| p.to_string_lossy().to_string())
            .ok_or_else(|| "无法定位工作目录".to_string())?
    };
    let mut args = vec!["--conversation".to_string(), cid.to_string()];
    args.extend(build_agy_common_args(settings));
    open_agy_terminal(&work_dir, &args)
}

pub fn open_agy_with_prompt_terminal(
    project_path: &str,
    prompt: &str,
    settings: &AppSettings,
) -> Result<(), String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let clean = prompt.trim();
    if clean.is_empty() {
        return open_agy_init_terminal(project_path, settings);
    }
    let bin = resolve_agy_exe()
        .ok_or_else(|| "未检测到反重力 CLI（agy.exe），请先安装 Antigravity CLI".to_string())?;
    #[cfg(windows)]
    {
        let dir = std::env::temp_dir().join("ai-project-manager-launchers");
        fs::create_dir_all(&dir).map_err(|e| format!("创建临时启动目录失败: {e}"))?;
        let prompt_path = dir.join("agy-task-prompt.txt");
        fs::write(&prompt_path, clean.as_bytes())
            .map_err(|e| format!("写入临时任务清单失败: {e}"))?;
        let safe_prompt_path =
            crate::actions::ps_single_quote(&prompt_path.to_string_lossy());
        let safe_bin = crate::actions::ps_single_quote(&bin);
        let common = build_agy_common_args(settings);
        let common_str = if common.is_empty() {
            String::new()
        } else {
            let quoted: Vec<String> = common
                .iter()
                .map(|a| format!("'{}'", crate::actions::ps_single_quote(a)))
                .collect();
            format!("{} ", quoted.join(" "))
        };
        let cmd_block = format!(
            "$taskPrompt = Get-Content -LiteralPath '{safe_prompt_path}' -Raw -Encoding UTF8\r\n& '{safe_bin}' {common_str}-i $taskPrompt"
        );
        let script_path =
            crate::actions::write_ps_launcher_script("agy-task.ps1", project_path, &cmd_block)?;
        crate::actions::launch_powershell_script(project_path, &script_path)
    }
    #[cfg(not(windows))]
    {
        let _ = (bin, clean);
        Err("当前仅支持 Windows 平台".to_string())
    }
}

pub fn open_agy_login_terminal() -> Result<(), String> {
    let dir = home_dir()
        .map(|p| p.to_string_lossy().to_string())
        .ok_or_else(|| "无法定位用户主目录".to_string())?;
    open_agy_terminal(&dir, &[])
}

/// Spawn a non-blocking headless Antigravity print-mode turn (`agy -p <prompt>`).
/// Because `agy -p` persists the conversation into `conversation_summaries.db`,
/// the user can inspect progress in Session Center and resume later via `agy -r <id>`.
pub fn spawn_agy_background_task(
    project_path: &str,
    prompt: &str,
    conversation_id: Option<&str>,
    settings: &AppSettings,
) -> Result<String, String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let clean = prompt.trim();
    if clean.is_empty() {
        return Err("任务指令不能为空".to_string());
    }
    let mut cmd = hidden_agy_command()?;
    cmd.current_dir(project_path);

    let mut args = build_agy_bg_permission_args(settings);
    let model = settings.agy_default_model.trim();
    if !model.is_empty() {
        args.push("--model".to_string());
        args.push(model.to_string());
    }
    let effort = settings.agy_default_effort.trim();
    if matches!(effort, "low" | "medium" | "high" | "xhigh" | "max") {
        args.push("--effort".to_string());
        args.push(effort.to_string());
    }
    if let Some(cid) = conversation_id.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--conversation".to_string());
        args.push(cid.to_string());
    }
    args.push("-p".to_string());
    args.push(clean.to_string());

    cmd.args(&args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());

    cmd.spawn()
        .map_err(|e| format!("后台启动反重力 CLI 失败: {e}"))?;

    Ok("已在后台派发反重力任务（会话将自动写入反重力会话库，可在会话中心跟踪或随时 agy -r 接管）"
        .to_string())
}

/// Synchronous headless turn used by Feishu remote bot worker thread.
/// Returns `(conversation_id_opt, assistant_reply_text)`.
pub fn run_agy_print_turn_sync(
    project_path: &str,
    prompt: &str,
    conversation_id: Option<&str>,
    settings: &AppSettings,
) -> Result<(Option<String>, String), String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let clean = prompt.trim();
    if clean.is_empty() {
        return Err("任务指令不能为空".to_string());
    }
    let mut cmd = hidden_agy_command()?;
    cmd.current_dir(project_path);

    let mut args = build_agy_bg_permission_args(settings);
    let model = settings.agy_default_model.trim();
    if !model.is_empty() {
        args.push("--model".to_string());
        args.push(model.to_string());
    }
    let effort = settings.agy_default_effort.trim();
    if matches!(effort, "low" | "medium" | "high" | "xhigh" | "max") {
        args.push("--effort".to_string());
        args.push(effort.to_string());
    }
    if let Some(cid) = conversation_id.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--conversation".to_string());
        args.push(cid.to_string());
    }
    args.push("--output-format".to_string());
    args.push("json".to_string());
    args.push("-p".to_string());
    args.push(clean.to_string());

    let out = cmd
        .args(&args)
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| format!("执行反重力 CLI 失败: {e}"))?;

    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();

    if !out.status.success() {
        let msg = if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("agy 退出码 {:?}", out.status.code())
        };
        return Err(msg);
    }

    if let Ok(val) = serde_json::from_str::<Value>(&stdout) {
        let cid = val
            .get("conversation_id")
            .or_else(|| val.get("conversationId"))
            .or_else(|| val.get("session_id"))
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .or_else(|| conversation_id.map(ToString::to_string));
        let reply = val
            .get("result")
            .or_else(|| val.get("response"))
            .or_else(|| val.get("text"))
            .or_else(|| val.get("message"))
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .unwrap_or_else(|| stdout.clone());
        return Ok((cid, reply));
    }

    Ok((conversation_id.map(ToString::to_string), stdout))
}

// ============================================================================
// Folder Trust Governance (`~/.gemini/antigravity-cli/settings.json`)
// ============================================================================

fn canonical_agy_workspace_path(raw: &str) -> Option<String> {
    let normalized = normalize_display_path(raw);
    let trimmed = normalized.trim().trim_end_matches(['\\', '/']);
    if trimmed.is_empty() {
        return None;
    }
    // Preserve drive root like "E:\\"
    if trimmed.len() == 2 && trimmed.as_bytes()[1] == b':' {
        return Some(format!("{}\\", trimmed.to_uppercase()));
    }
    Some(trimmed.to_string())
}

fn read_trusted_workspaces_set(settings_path: &Path) -> HashSet<String> {
    let mut set = HashSet::new();
    let Ok(raw) = fs::read_to_string(settings_path) else {
        return set;
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return set;
    };
    if let Some(arr) = val.get("trustedWorkspaces").and_then(Value::as_array) {
        for item in arr {
            if let Some(s) = item.as_str() {
                let k = path_key(s);
                if !k.is_empty() {
                    set.insert(k);
                }
            }
        }
    }
    set
}

fn is_path_covered_by_trusted_set(trusted: &HashSet<String>, target_key: &str) -> bool {
    if trusted.contains(target_key) {
        return true;
    }
    // Check ancestor directory trust (e.g., `e:\code` covers `e:\code\foo`)
    for root in trusted {
        let prefix = if root.ends_with('\\') {
            root.clone()
        } else {
            format!("{root}\\")
        };
        if target_key.starts_with(&prefix) {
            return true;
        }
    }
    false
}

pub fn inspect_agy_trust_at(
    home: &Path,
    managed_dirs: &[(String, String, &'static str)],
    extra_session_dirs: &[(String, usize)],
) -> AgyTrustOverview {
    let settings_path = agy_cli_settings_path_at(home);
    let trusted_set = read_trusted_workspaces_set(&settings_path);
    let mut seen_keys: HashSet<String> = HashSet::new();
    let mut managed_items = Vec::new();
    let mut managed_trusted_count = 0usize;
    let mut managed_untrusted_count = 0usize;

    for (raw_path, display_name, source) in managed_dirs {
        let Some(canon) = canonical_agy_workspace_path(raw_path) else {
            continue;
        };
        let key = path_key(&canon);
        if !seen_keys.insert(key.clone()) {
            continue;
        }
        let trusted = is_path_covered_by_trusted_set(&trusted_set, &key);
        if trusted {
            managed_trusted_count += 1;
        } else {
            managed_untrusted_count += 1;
        }
        managed_items.push(ClaudeTrustAuditItem {
            path: canon,
            label: display_name.clone(),
            source: (*source).to_string(),
            trusted,
            has_case_conflict: false,
            session_count: 0,
        });
    }

    let mut unmanaged_items = Vec::new();
    let mut unmanaged_untrusted_count = 0usize;
    for (raw_path, session_count) in extra_session_dirs {
        let Some(canon) = canonical_agy_workspace_path(raw_path) else {
            continue;
        };
        let key = path_key(&canon);
        if !seen_keys.insert(key.clone()) {
            // Attach session count onto matching managed item
            if let Some(existing) = managed_items.iter_mut().find(|it| path_key(&it.path) == key) {
                existing.session_count += *session_count;
            }
            continue;
        }
        let trusted = is_path_covered_by_trusted_set(&trusted_set, &key);
        if !trusted {
            unmanaged_untrusted_count += 1;
        }
        let display = Path::new(&canon)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| canon.clone());
        unmanaged_items.push(ClaudeTrustAuditItem {
            path: canon,
            label: display,
            source: "external_agent_dir".to_string(),
            trusted,
            has_case_conflict: false,
            session_count: *session_count,
        });
    }

    AgyTrustOverview {
        settings_path: settings_path.to_string_lossy().to_string(),
        total_trusted_workspaces: trusted_set.len(),
        managed_total: managed_items.len(),
        managed_trusted_count,
        managed_untrusted_count,
        unmanaged_untrusted_count,
        managed_items,
        unmanaged_items,
    }
}

pub fn trust_agy_directories_at(
    home: &Path,
    directories: &[String],
) -> Result<ClaudeTrustFixReport, String> {
    let _guard = agy_trust_lock()
        .lock()
        .map_err(|_| "获取反重力信任配置锁失败".to_string())?;
    let settings_path = agy_cli_settings_path_at(home);

    let mut root: Value = if settings_path.is_file() {
        let raw = fs::read_to_string(&settings_path)
            .map_err(|e| format!("读取反重力 settings.json 失败: {e}"))?;
        if raw.trim().is_empty() {
            Value::Object(Map::new())
        } else {
            serde_json::from_str(&raw)
                .map_err(|e| format!("反重力 settings.json 格式无效，已中止写入: {e}"))?
        }
    } else {
        Value::Object(Map::new())
    };

    let root_obj = root
        .as_object_mut()
        .ok_or_else(|| "反重力 settings.json 根节点不是 JSON 对象".to_string())?;

    let arr_val = root_obj
        .entry("trustedWorkspaces".to_string())
        .or_insert_with(|| Value::Array(Vec::new()));
    let arr = arr_val
        .as_array_mut()
        .ok_or_else(|| "trustedWorkspaces 字段不是数组".to_string())?;

    let mut existing_keys: HashSet<String> = arr
        .iter()
        .filter_map(Value::as_str)
        .map(path_key)
        .filter(|k| !k.is_empty())
        .collect();

    let mut newly_trusted_paths = Vec::new();
    let mut keys_created = 0usize;

    for raw in directories {
        let Some(canon) = canonical_agy_workspace_path(raw) else {
            continue;
        };
        let key = path_key(&canon);
        if key.is_empty() || existing_keys.contains(&key) {
            continue;
        }
        existing_keys.insert(key);
        arr.push(Value::String(canon.clone()));
        newly_trusted_paths.push(canon);
        keys_created += 1;
    }

    if keys_created > 0 {
        write_json_atomically_with_backup(&settings_path, &root, ".ai-pm.bak")?;
    }

    Ok(ClaudeTrustFixReport {
        updated_paths: keys_created,
        fixed_case_conflicts: 0,
        message: if keys_created > 0 {
            format!("已将 {keys_created} 个目录加入反重力 trustedWorkspaces")
        } else {
            "所选目录均已在反重力信任列表中".to_string()
        },
    })
}

pub fn ensure_agy_directory_trusted_quietly(dir: &str) {
    if let Some(home) = home_dir() {
        let _ = trust_agy_directories_at(&home, &[dir.to_string()]);
    }
}

// ============================================================================
// Self-MCP Registration (`~/.gemini/config/mcp_config.json`)
// ============================================================================

pub fn inspect_agy_self_mcp_at(home: &Path) -> (bool, Option<String>, String) {
    let cfg_path = agy_global_mcp_config_path_at(home);
    let cfg_str = cfg_path.to_string_lossy().to_string();
    let server_name = "ai-project-manager";

    if let Ok(raw) = fs::read_to_string(&cfg_path) {
        if let Ok(root) = serde_json::from_str::<Value>(&raw) {
            if let Some(entry) = root.get("mcpServers").and_then(|m| m.get(server_name)) {
                let cmd = entry
                    .get("command")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                return (true, cmd, cfg_str);
            }
        }
    }
    (false, None, cfg_str)
}

pub fn register_agy_self_mcp_at(home: &Path, db_path: &Path) -> Result<(), String> {
    let bin_path = resolve_self_mcp_binary_path();
    if !bin_path.is_file() {
        return Err(format!(
            "未找到本地 MCP 二进制：{}（请先完成构建）",
            bin_path.display()
        ));
    }
    let cfg_path = agy_global_mcp_config_path_at(home);
    let mut root: Value = if cfg_path.is_file() {
        let raw = fs::read_to_string(&cfg_path)
            .map_err(|e| format!("读取反重力 mcp_config.json 失败: {e}"))?;
        if raw.trim().is_empty() {
            Value::Object(Map::new())
        } else {
            serde_json::from_str(&raw)
                .map_err(|e| format!("反重力 mcp_config.json 格式无效，已中止写入: {e}"))?
        }
    } else {
        Value::Object(Map::new())
    };

    let root_obj = root
        .as_object_mut()
        .ok_or_else(|| "反重力 mcp_config.json 根节点不是对象".to_string())?;
    let servers = root_obj
        .entry("mcpServers".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let servers_obj = servers
        .as_object_mut()
        .ok_or_else(|| "mcp_config.json 中的 mcpServers 不是对象".to_string())?;

    let mut env_map = Map::new();
    env_map.insert(
        "AI_PM_DB_PATH".to_string(),
        Value::String(db_path.to_string_lossy().to_string()),
    );

    let mut entry = Map::new();
    entry.insert(
        "command".to_string(),
        Value::String(bin_path.to_string_lossy().to_string()),
    );
    entry.insert("args".to_string(), Value::Array(Vec::new()));
    entry.insert("env".to_string(), Value::Object(env_map));

    servers_obj.insert("ai-project-manager".to_string(), Value::Object(entry));
    write_json_atomically_with_backup(&cfg_path, &root, ".ai-pm.bak")
}

// ============================================================================
// Conversation DB Reader, Activity Map & FTS5 Search
// ============================================================================

pub fn parse_file_uri_to_path(uri: &str) -> Option<String> {
    let trimmed = uri.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with("file://") {
        if let Ok(url) = Url::parse(trimmed) {
            if let Ok(pb) = url.to_file_path() {
                return Some(normalize_display_path(&pb.to_string_lossy()));
            }
        }
        // Fallback strip for malformed URIs
        let stripped = trimmed
            .trim_start_matches("file:///")
            .trim_start_matches("file://");
        if !stripped.is_empty() {
            return Some(normalize_display_path(stripped));
        }
        return None;
    }
    Some(normalize_display_path(trimmed))
}

pub fn parse_workspace_uris(raw: &str) -> Vec<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(trimmed) {
        return arr
            .iter()
            .filter_map(Value::as_str)
            .filter_map(parse_file_uri_to_path)
            .collect();
    }
    parse_file_uri_to_path(trimmed).into_iter().collect()
}

pub fn parse_agy_timestamp_secs(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with("0001-01-01") {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        let ts = dt.timestamp();
        return if ts > 0 { Some(ts) } else { None };
    }
    // Go/SQLite format: "2026-12-07 22:35:10.123456+00:00" or "2026-12-07 22:35:10+00:00"
    let rfc_like = trimmed.replacen(' ', "T", 1);
    if let Ok(dt) = DateTime::parse_from_rfc3339(&rfc_like) {
        let ts = dt.timestamp();
        return if ts > 0 { Some(ts) } else { None };
    }
    for fmt in ["%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%d %H:%M:%S"] {
        if let Ok(ndt) = NaiveDateTime::parse_from_str(trimmed, fmt) {
            let ts = ndt.and_utc().timestamp();
            if ts > 0 {
                return Some(ts);
            }
        }
    }
    None
}

pub fn map_cascade_status(status: &str, not_fully_idle: bool) -> &'static str {
    let upper = status.to_ascii_uppercase();
    if upper.contains("WAITING") || upper.contains("APPROVAL") || upper.contains("INPUT") {
        return "blocked";
    }
    if upper.contains("RUNNING")
        || upper.contains("ACTIVE")
        || upper.contains("STREAMING")
        || not_fully_idle
    {
        return "working";
    }
    "idle"
}

fn open_conv_db_readonly(db_path: &Path) -> Option<Connection> {
    if !db_path.is_file() {
        return None;
    }
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let _ = conn.busy_timeout(std::time::Duration::from_millis(500));
    Some(conn)
}

fn db_file_stamp(path: &Path) -> (u128, u64) {
    fs::metadata(path)
        .ok()
        .map(|m| {
            let mtime = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            (mtime, m.len())
        })
        .unwrap_or((0, 0))
}

fn read_sessions_from_db(db_path: &Path, source_app: &str) -> Vec<AgySessionEntry> {
    type AgyDbCacheKey = (PathBuf, String);
    type AgyDbCacheVal = ((u128, u64), (u128, u64), Vec<AgySessionEntry>);
    static AGY_DB_CACHE: std::sync::OnceLock<
        std::sync::Mutex<HashMap<AgyDbCacheKey, AgyDbCacheVal>>,
    > = std::sync::OnceLock::new();

    if !db_path.is_file() {
        return Vec::new();
    }
    let wal_path = PathBuf::from(format!("{}-wal", db_path.to_string_lossy()));
    let db_stamp = db_file_stamp(db_path);
    let wal_stamp = db_file_stamp(&wal_path);
    let cache_key = (db_path.to_path_buf(), source_app.to_string());

    let cache = AGY_DB_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some((c_db, c_wal, sessions)) = guard.get(&cache_key) {
            if *c_db == db_stamp && *c_wal == wal_stamp {
                return sessions.clone();
            }
        }
    }

    let Some(conn) = open_conv_db_readonly(db_path) else {
        return Vec::new();
    };
    let Ok(mut stmt) = conn.prepare(
        "SELECT conversation_id, title, preview, step_count, last_modified_time, \
                workspace_uris, status, not_fully_idle, killed, last_user_input_time \
         FROM conversation_summaries \
         ORDER BY last_modified_time DESC",
    ) else {
        return Vec::new();
    };

    let rows = match stmt.query_map([], |row| {
        let id: String = row.get(0)?;
        let title: String = row.get::<_, String>(1).unwrap_or_default();
        let preview: String = row.get::<_, String>(2).unwrap_or_default();
        let step_count: i64 = row.get::<_, i64>(3).unwrap_or(0);
        let last_mod: String = row.get::<_, String>(4).unwrap_or_default();
        let ws_uris: String = row.get::<_, String>(5).unwrap_or_default();
        let status: String = row.get::<_, String>(6).unwrap_or_default();
        let not_fully_idle: bool = row.get::<_, i64>(7).unwrap_or(0) != 0;
        let killed: bool = row.get::<_, i64>(8).unwrap_or(0) != 0;
        let last_user_input: String = row.get::<_, String>(9).unwrap_or_default();
        Ok((
            id,
            title,
            preview,
            step_count,
            last_mod,
            ws_uris,
            status,
            not_fully_idle,
            killed,
            last_user_input,
        ))
    }) {
        Ok(r) => r,
        Err(_) => return Vec::new(),
    };

    let mut out = Vec::new();
    for item in rows.flatten() {
        let (
            id,
            title,
            preview,
            step_count,
            last_mod,
            ws_uris,
            status,
            not_fully_idle,
            killed,
            last_user_input,
        ) = item;
        if id.trim().is_empty() {
            continue;
        }
        let workspaces = parse_workspace_uris(&ws_uris);
        let primary_cwd = workspaces.first().cloned();
        let updated_ts = parse_agy_timestamp_secs(&last_mod)
            .or_else(|| parse_agy_timestamp_secs(&last_user_input));
        let updated_at = updated_ts
            .and_then(|ts| DateTime::<Utc>::from_timestamp(ts, 0))
            .map(|dt| dt.to_rfc3339());
        let state = if killed {
            "idle"
        } else {
            map_cascade_status(&status, not_fully_idle)
        };
        let is_live = matches!(state, "working" | "blocked");
        let short_id: String = id.chars().take(8).collect();
        let display_name = if !title.trim().is_empty() {
            title.trim().to_string()
        } else if !preview.trim().is_empty() {
            preview.trim().chars().take(60).collect()
        } else {
            format!("反重力会话 {short_id}")
        };

        out.push(AgySessionEntry {
            id,
            short_id,
            name: display_name,
            preview: preview.trim().chars().take(240).collect(),
            cwd: primary_cwd,
            workspaces,
            state: state.to_string(),
            raw_status: status,
            is_live,
            step_count: step_count.max(0) as u32,
            updated_ts,
            updated_at,
            source_app: source_app.to_string(),
            is_pinned: false,
            note: None,
            is_unread: false,
        });
    }
    if let Ok(mut guard) = cache.lock() {
        if guard.len() > 16 {
            guard.clear();
        }
        guard.insert(cache_key, (db_stamp, wal_stamp, out.clone()));
    }
    out
}

pub fn list_agy_sessions_at(home: &Path, include_desktop: bool) -> Vec<AgySessionEntry> {
    let mut sessions = read_sessions_from_db(&agy_cli_conv_db_path_at(home), "cli");
    if include_desktop {
        let mut seen: HashSet<String> = sessions.iter().map(|s| s.id.clone()).collect();
        for s in read_sessions_from_db(&agy_desktop_conv_db_path_at(home), "desktop") {
            if seen.insert(s.id.clone()) {
                sessions.push(s);
            }
        }
    }
    sessions.sort_by(|a, b| {
        b.is_live
            .cmp(&a.is_live)
            .then_with(|| b.updated_ts.unwrap_or(0).cmp(&a.updated_ts.unwrap_or(0)))
    });
    sessions
}

pub fn list_agy_sessions(include_desktop: bool) -> Vec<AgySessionEntry> {
    let Some(home) = home_dir() else {
        return Vec::new();
    };
    list_agy_sessions_at(&home, include_desktop)
}

pub fn build_all_agy_activity_map_at(
    home: &Path,
    include_desktop: bool,
) -> HashMap<String, AgyActivitySummary> {
    let sessions = list_agy_sessions_at(home, include_desktop);
    let mut map: HashMap<String, AgyActivitySummary> = HashMap::new();
    for s in sessions {
        let mut keys_for_session: HashSet<String> = HashSet::new();
        for ws in &s.workspaces {
            let k = path_key(ws);
            if !k.is_empty() {
                keys_for_session.insert(k);
            }
        }
        for key in keys_for_session {
            let entry = map.entry(key).or_default();
            entry.session_count += 1;
            if s.is_live {
                entry.live_count += 1;
            }
            let ts = s.updated_ts.unwrap_or(0);
            if ts > entry.last_active_ts.unwrap_or(0) {
                entry.last_active_ts = if ts > 0 { Some(ts) } else { entry.last_active_ts };
                entry.last_session_id = Some(s.id.clone());
                entry.last_title = Some(s.name.clone());
            }
        }
    }
    map
}

pub fn build_all_agy_activity_map(include_desktop: bool) -> HashMap<String, AgyActivitySummary> {
    let Some(home) = home_dir() else {
        return HashMap::new();
    };
    build_all_agy_activity_map_at(&home, include_desktop)
}

fn sanitize_fts5_query(query: &str) -> String {
    let tokens: Vec<String> = query
        .split_whitespace()
        .map(|t| t.replace('"', ""))
        .filter(|t| !t.is_empty())
        .map(|t| format!("\"{t}\""))
        .collect();
    tokens.join(" ")
}

fn search_agy_db_at(
    db_path: &Path,
    query: &str,
    project_key_filter: Option<&str>,
    limit: usize,
) -> Vec<SessionSearchHit> {
    let Some(conn) = open_conv_db_readonly(db_path) else {
        return Vec::new();
    };
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    let mut out = Vec::new();
    let mut seen_ids: HashSet<String> = HashSet::new();

    // 1. Try FTS5 search over conversations_fts joined with conversation_summaries
    let fts_q = sanitize_fts5_query(trimmed);
    if !fts_q.is_empty() {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT f.conversation_id, COALESCE(NULLIF(s.title, ''), f.title), \
                    snippet(conversations_fts, -1, '[', ']', '…', 24), \
                    s.workspace_uris, s.last_modified_time, s.status, s.not_fully_idle \
             FROM conversations_fts f \
             LEFT JOIN conversation_summaries s ON s.conversation_id = f.conversation_id \
             WHERE conversations_fts MATCH ?1 \
             ORDER BY rank \
             LIMIT ?2",
        ) {
            if let Ok(rows) = stmt.query_map(rusqlite::params![fts_q, (limit * 3) as i64], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1).unwrap_or_default(),
                    r.get::<_, String>(2).unwrap_or_default(),
                    r.get::<_, String>(3).unwrap_or_default(),
                    r.get::<_, String>(4).unwrap_or_default(),
                    r.get::<_, String>(5).unwrap_or_default(),
                    r.get::<_, i64>(6).unwrap_or(0) != 0,
                ))
            }) {
                for row in rows.flatten() {
                    let (cid, title, snippet, ws_uris, last_mod, status, nfi) = row;
                    if !seen_ids.insert(cid.clone()) {
                        continue;
                    }
                    let workspaces = parse_workspace_uris(&ws_uris);
                    if let Some(pk) = project_key_filter {
                        if !workspaces.iter().any(|w| {
                            let wk = path_key(w);
                            wk == pk || wk.starts_with(&format!("{pk}\\"))
                        }) {
                            continue;
                        }
                    }
                    let state = map_cascade_status(&status, nfi);
                    let card_state = match state {
                        "blocked" => "blocked",
                        "working" => "working",
                        _ => "visible",
                    };
                    let short_id: String = cid.chars().take(8).collect();
                    out.push(SessionSearchHit {
                        session_id: cid,
                        short_id: short_id.clone(),
                        jsonl_path: db_path.to_string_lossy().to_string(),
                        cwd: workspaces.first().cloned(),
                        name: if title.trim().is_empty() {
                            format!("反重力会话 {short_id}")
                        } else {
                            title
                        },
                        snippet,
                        updated_ts: parse_agy_timestamp_secs(&last_mod).unwrap_or(0),
                        card_state: card_state.to_string(),
                        engine: "agy".to_string(),
                    });
                    if out.len() >= limit {
                        return out;
                    }
                }
            }
        }
    }

    // 2. Fallback LIKE search on conversation_summaries title/preview/workspace_uris
    let like_pat = format!("%{}%", trimmed.to_lowercase());
    if let Ok(mut stmt) = conn.prepare(
        "SELECT conversation_id, title, preview, workspace_uris, last_modified_time, status, not_fully_idle \
         FROM conversation_summaries \
         WHERE LOWER(title) LIKE ?1 OR LOWER(preview) LIKE ?1 OR LOWER(workspace_uris) LIKE ?1 \
         ORDER BY last_modified_time DESC \
         LIMIT ?2",
    ) {
        if let Ok(rows) = stmt.query_map(rusqlite::params![like_pat, (limit * 2) as i64], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1).unwrap_or_default(),
                r.get::<_, String>(2).unwrap_or_default(),
                r.get::<_, String>(3).unwrap_or_default(),
                r.get::<_, String>(4).unwrap_or_default(),
                r.get::<_, String>(5).unwrap_or_default(),
                r.get::<_, i64>(6).unwrap_or(0) != 0,
            ))
        }) {
            for row in rows.flatten() {
                let (cid, title, preview, ws_uris, last_mod, status, nfi) = row;
                if !seen_ids.insert(cid.clone()) {
                    continue;
                }
                let workspaces = parse_workspace_uris(&ws_uris);
                if let Some(pk) = project_key_filter {
                    if !workspaces.iter().any(|w| {
                        let wk = path_key(w);
                        wk == pk || wk.starts_with(&format!("{pk}\\"))
                    }) {
                        continue;
                    }
                }
                let state = map_cascade_status(&status, nfi);
                let card_state = match state {
                    "blocked" => "blocked",
                    "working" => "working",
                    _ => "visible",
                };
                let short_id: String = cid.chars().take(8).collect();
                out.push(SessionSearchHit {
                    session_id: cid,
                    short_id: short_id.clone(),
                    jsonl_path: db_path.to_string_lossy().to_string(),
                    cwd: workspaces.first().cloned(),
                    name: if title.trim().is_empty() {
                        format!("反重力会话 {short_id}")
                    } else {
                        title
                    },
                    snippet: preview.chars().take(180).collect(),
                    updated_ts: parse_agy_timestamp_secs(&last_mod).unwrap_or(0),
                    card_state: card_state.to_string(),
                    engine: "agy".to_string(),
                });
                if out.len() >= limit {
                    break;
                }
            }
        }
    }

    out
}

pub fn search_agy_sessions_at(
    home: &Path,
    query: &str,
    project_path_filter: Option<&str>,
    limit: usize,
    include_desktop: bool,
) -> Vec<SessionSearchHit> {
    let pk = project_path_filter
        .map(path_key)
        .filter(|s| !s.is_empty());
    let mut hits = search_agy_db_at(
        &agy_cli_conv_db_path_at(home),
        query,
        pk.as_deref(),
        limit,
    );
    if include_desktop && hits.len() < limit {
        let mut seen: HashSet<String> = hits.iter().map(|h| h.session_id.clone()).collect();
        for h in search_agy_db_at(
            &agy_desktop_conv_db_path_at(home),
            query,
            pk.as_deref(),
            limit,
        ) {
            if seen.insert(h.session_id.clone()) {
                hits.push(h);
                if hits.len() >= limit {
                    break;
                }
            }
        }
    }
    hits
}

pub fn search_agy_sessions(
    query: &str,
    project_path_filter: Option<&str>,
    limit: usize,
    include_desktop: bool,
) -> Vec<SessionSearchHit> {
    let Some(home) = home_dir() else {
        return Vec::new();
    };
    search_agy_sessions_at(&home, query, project_path_filter, limit, include_desktop)
}

pub fn compact_agy_conversation(conversation_id: &str) -> Result<String, String> {
    let cid = conversation_id.trim();
    if cid.is_empty()
        || !cid
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("无效的反重力会话 ID".to_string());
    }
    let mut cmd = hidden_agy_command()?;
    let out = cmd
        .args(["conversations", "compact", cid])
        .output()
        .map_err(|e| format!("执行 agy conversations compact 失败: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if out.status.success() {
        Ok(if !stdout.is_empty() {
            stdout
        } else {
            format!("已压缩反重力会话 {cid}")
        })
    } else {
        Err(if !stderr.is_empty() { stderr } else { stdout })
    }
}

pub fn clean_agy_conversations(conversation_ids: &[String]) -> Result<String, String> {
    let valid: Vec<&str> = conversation_ids
        .iter()
        .map(|s| s.trim())
        .filter(|s| {
            !s.is_empty()
                && s.chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        })
        .collect();
    if valid.is_empty() {
        return Err("请提供有效的反重力会话 ID".to_string());
    }
    let mut cmd = hidden_agy_command()?;
    cmd.args(["conversations", "clean", "--yes"]);
    for cid in &valid {
        cmd.arg(cid);
    }
    let out = cmd
        .output()
        .map_err(|e| format!("执行 agy conversations clean 失败: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if out.status.success() {
        Ok(if !stdout.is_empty() {
            stdout
        } else {
            format!("已清理 {} 条反重力会话", valid.len())
        })
    } else {
        // Retry without --yes in case this CLI version uses positional-only flags
        let mut cmd2 = hidden_agy_command()?;
        cmd2.args(["conversations", "clean"]);
        for cid in &valid {
            cmd2.arg(cid);
        }
        let out2 = cmd2
            .output()
            .map_err(|e| format!("执行 agy conversations clean 失败: {e}"))?;
        let s2 = String::from_utf8_lossy(&out2.stdout).trim().to_string();
        let e2 = String::from_utf8_lossy(&out2.stderr).trim().to_string();
        if out2.status.success() {
            Ok(if !s2.is_empty() {
                s2
            } else {
                format!("已清理 {} 条反重力会话", valid.len())
            })
        } else {
            Err(if !e2.is_empty() {
                e2
            } else if !stderr.is_empty() {
                stderr
            } else {
                s2
            })
        }
    }
}

// ============================================================================
// Project Antigravity AI Config (`GEMINI.md`, `.agents/`, `~/.gemini/config/`)
// ============================================================================

fn scan_skills_in_dir(dir: &Path, scope: &str) -> Vec<SkillItemInfo> {
    let mut items = Vec::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return items;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let skill_md = path.join("SKILL.md");
        if !skill_md.is_file() {
            continue;
        }
        let dir_name = entry.file_name().to_string_lossy().to_string();
        let content = fs::read_to_string(&skill_md).unwrap_or_default();
        let (fm_name, fm_desc) = parse_markdown_frontmatter(&content);
        let name = fm_name.unwrap_or_else(|| dir_name.clone());
        let description = fm_desc.unwrap_or_default();
        let category = classify_skill_category(&name, &dir_name, &description).to_string();
        let est_tokens = estimate_skill_tokens_for_mode(&name, &description, "default");
        items.push(SkillItemInfo {
            name,
            dir_name,
            description,
            kind: "skill".to_string(),
            entry_path: skill_md.to_string_lossy().to_string(),
            scope: scope.to_string(),
            model: None,
            tools: None,
            auto_category: category,
            custom_tags: Vec::new(),
            estimated_always_on_tokens: est_tokens,
            global_override: None,
            shared_override: None,
            local_override: None,
            effective_mode: "on".to_string(),
            effective_source: "default".to_string(),
            provenance: None,
            local_git_excluded: false,
        });
    }
    items.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    items
}

fn read_mcp_servers_from_file(path: &Path, scope: &str) -> Vec<McpServerView> {
    let Ok(raw) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let Ok(root) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let Some(obj) = root.get("mcpServers").and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut items = Vec::new();
    for (name, val) in obj {
        let disabled = val
            .get("disabled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        items.push(summarize_mcp_entry(name, val, scope, !disabled));
    }
    items.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    items
}

fn collect_rule_files(project_dir: &Path, home: &Path) -> Vec<AgyRuleFileInfo> {
    let mut rules = Vec::new();
    let push_file = |list: &mut Vec<AgyRuleFileInfo>, p: PathBuf, rel: String, scope: &str| {
        if let Ok(meta) = fs::metadata(&p) {
            if meta.is_file() {
                list.push(AgyRuleFileInfo {
                    name: p
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_else(|| rel.clone()),
                    rel_path: rel,
                    full_path: p.to_string_lossy().to_string(),
                    scope: scope.to_string(),
                    size_bytes: meta.len(),
                });
            }
        }
    };

    push_file(
        &mut rules,
        project_dir.join("GEMINI.md"),
        "GEMINI.md".to_string(),
        "project",
    );
    push_file(
        &mut rules,
        project_dir.join("AGENTS.md"),
        "AGENTS.md".to_string(),
        "project",
    );

    let proj_rules_dir = project_dir.join(".agents").join("rules");
    if let Ok(entries) = fs::read_dir(&proj_rules_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() {
                let fname = entry.file_name().to_string_lossy().to_string();
                push_file(
                    &mut rules,
                    p,
                    format!(".agents/rules/{fname}"),
                    "project_rule",
                );
            }
        }
    }

    let global_rules_dir = home.join(".gemini").join("config").join("rules");
    if let Ok(entries) = fs::read_dir(&global_rules_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() {
                let fname = entry.file_name().to_string_lossy().to_string();
                push_file(
                    &mut rules,
                    p,
                    format!("~/.gemini/config/rules/{fname}"),
                    "global_rule",
                );
            }
        }
    }

    rules
}

pub fn list_agy_plugins_cli() -> Vec<AgyPluginItem> {
    let Ok(mut cmd) = hidden_agy_command() else {
        return Vec::new();
    };
    let Ok(out) = cmd.args(["plugin", "list", "--json"]).output() else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    let raw = String::from_utf8_lossy(&out.stdout);
    let Ok(val) = serde_json::from_str::<Value>(raw.trim()) else {
        return Vec::new();
    };
    let arr_opt = val
        .as_array()
        .or_else(|| val.get("plugins").and_then(Value::as_array));
    let Some(arr) = arr_opt else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            let name = item.get("name").and_then(Value::as_str)?.to_string();
            let version = item
                .get("version")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let description = item
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let enabled = item
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let scope = item
                .get("scope")
                .and_then(Value::as_str)
                .unwrap_or("global")
                .to_string();
            Some(AgyPluginItem {
                name,
                version,
                description,
                enabled,
                scope,
            })
        })
        .collect()
}

pub fn inspect_project_agy_profile_at(home: &Path, project_path: &str) -> ProjectAgyProfile {
    let proj_dir = Path::new(project_path);
    let has_gemini_md = proj_dir.join("GEMINI.md").is_file();
    let has_agents_md = proj_dir.join("AGENTS.md").is_file();
    let has_agents_dir = proj_dir.join(".agents").is_dir();

    let project_skills = scan_skills_in_dir(&proj_dir.join(".agents").join("skills"), "project");

    let mut global_skills = Vec::new();
    let mut seen_global = HashSet::new();
    for (dir, label) in [
        (home.join(".gemini").join("config").join("skills"), "global_config"),
        (home.join(".gemini").join("skills"), "global_gemini"),
    ] {
        for s in scan_skills_in_dir(&dir, label) {
            if seen_global.insert(s.dir_name.to_lowercase()) {
                global_skills.push(s);
            }
        }
    }

    let project_mcp_path = proj_dir.join(".agents").join("mcp_config.json");
    let global_mcp_path = agy_global_mcp_config_path_at(home);
    let project_mcp_servers = read_mcp_servers_from_file(&project_mcp_path, "project");
    let global_mcp_servers = read_mcp_servers_from_file(&global_mcp_path, "global");

    let rules = collect_rule_files(proj_dir, home);
    let plugins = list_agy_plugins_cli();

    // Count syncable Claude project skills & project MCPs so UI can display sync badges
    let claude_skills_count = scan_skills_in_dir(&proj_dir.join(".claude").join("skills"), "claude").len();
    let claude_mcp_count = read_mcp_servers_from_file(&proj_dir.join(".mcp.json"), "claude").len();

    ProjectAgyProfile {
        project_path: project_path.to_string(),
        cli_status: get_agy_cli_status(),
        has_gemini_md,
        has_agents_md,
        has_agents_dir,
        project_skills,
        global_skills,
        project_mcp_servers,
        global_mcp_servers,
        rules,
        plugins,
        claude_syncable_skills_count: claude_skills_count,
        claude_syncable_mcp_count: claude_mcp_count,
    }
}

pub fn create_agy_rule_file(
    project_path: &str,
    target: &str,
    name: Option<&str>,
    content: Option<&str>,
) -> Result<String, String> {
    let proj_dir = Path::new(project_path);
    if !proj_dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let (file_path, default_body) = match target {
        "gemini_md" => (
            proj_dir.join("GEMINI.md"),
            "# GEMINI.md\n\n<!-- 项目面向 Antigravity (agy) 的上下文与开发规范 -->\n\n## 项目概述\n\n## 开发与构建命令\n\n## 关键约定\n".to_string(),
        ),
        "agents_md" => (
            proj_dir.join("AGENTS.md"),
            "# AGENTS.md\n\n<!-- 跨引擎通用 AI 协作规范（Claude / Antigravity / Codex 均自动读取） -->\n\n## 项目说明\n\n## 约束与验证\n".to_string(),
        ),
        "rule" => {
            let raw_name = name.unwrap_or("").trim();
            let clean: String = raw_name
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                .collect();
            if clean.is_empty() {
                return Err("规则文件名仅支持字母、数字、连字符和下划线".to_string());
            }
            let dir = proj_dir.join(".agents").join("rules");
            fs::create_dir_all(&dir).map_err(|e| format!("创建 .agents/rules 目录失败: {e}"))?;
            (
                dir.join(format!("{clean}.md")),
                format!(
                    "---\ntrigger: always_on\ndescription: {clean} 项目规则\n---\n\n# {clean}\n\n- 在此补充约束条款\n"
                ),
            )
        }
        other => return Err(format!("不支持的规则目标类型: {other}")),
    };

    if file_path.exists() {
        return Err(format!("文件已存在：{}", file_path.display()));
    }
    let body = content
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or(default_body);
    fs::write(&file_path, body).map_err(|e| format!("写入文件失败: {e}"))?;
    Ok(file_path.to_string_lossy().to_string())
}

pub fn remove_agy_rule_file(project_path: &str, full_path: &str) -> Result<(), String> {
    let proj_dir = Path::new(project_path)
        .canonicalize()
        .map_err(|e| format!("无法解析项目路径: {e}"))?;
    let target = Path::new(full_path)
        .canonicalize()
        .map_err(|e| format!("文件不存在: {e}"))?;
    if !target.starts_with(&proj_dir) {
        return Err("出于安全限制，仅允许删除当前项目目录内的规则文件".to_string());
    }
    fs::remove_file(&target).map_err(|e| format!("删除规则文件失败: {e}"))
}

pub fn import_skill_to_agy_project(
    project_path: &str,
    source_skill_md_or_dir: &str,
) -> Result<String, String> {
    let proj_dir = Path::new(project_path);
    if !proj_dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let src_p = Path::new(source_skill_md_or_dir);
    let src_dir = if src_p.is_file() {
        src_p
            .parent()
            .ok_or_else(|| "无法解析 Skill 目录".to_string())?
    } else if src_p.is_dir() {
        src_p
    } else {
        return Err("源 Skill 路径不存在".to_string());
    };
    let dir_name = src_dir
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "无效的 Skill 目录名".to_string())?;
    let dst_dir = proj_dir.join(".agents").join("skills").join(&dir_name);
    copy_dir_recursive(src_dir, &dst_dir)?;
    Ok(dst_dir.to_string_lossy().to_string())
}

pub fn remove_agy_project_skill(project_path: &str, skill_dir_name: &str) -> Result<(), String> {
    if skill_dir_name.contains('/') || skill_dir_name.contains('\\') || skill_dir_name.contains("..")
    {
        return Err("非法 Skill 目录名".to_string());
    }
    let target = Path::new(project_path)
        .join(".agents")
        .join("skills")
        .join(skill_dir_name);
    if !target.is_dir() {
        return Err("项目 .agents/skills 下未找到该 Skill".to_string());
    }
    fs::remove_dir_all(&target).map_err(|e| format!("移除 Skill 失败: {e}"))
}

fn agy_mcp_file_for_scope(home: &Path, project_path: &str, scope: &str) -> Result<PathBuf, String> {
    match scope {
        "global" => Ok(agy_global_mcp_config_path_at(home)),
        "project" => {
            let proj = Path::new(project_path);
            if !proj.is_dir() {
                return Err("项目目录不存在".to_string());
            }
            Ok(proj.join(".agents").join("mcp_config.json"))
        }
        other => Err(format!("不支持的 MCP 作用域: {other}")),
    }
}

pub fn upsert_agy_mcp_server_at(
    home: &Path,
    project_path: &str,
    scope: &str,
    name: &str,
    config_json: &Value,
) -> Result<(), String> {
    let clean_name = name.trim();
    if clean_name.is_empty() {
        return Err("MCP 名称不能为空".to_string());
    }
    let cfg_path = agy_mcp_file_for_scope(home, project_path, scope)?;
    let mut root: Value = if cfg_path.is_file() {
        let raw = fs::read_to_string(&cfg_path)
            .map_err(|e| format!("读取 mcp_config.json 失败: {e}"))?;
        if raw.trim().is_empty() {
            Value::Object(Map::new())
        } else {
            serde_json::from_str(&raw).map_err(|e| format!("mcp_config.json 格式无效: {e}"))?
        }
    } else {
        Value::Object(Map::new())
    };
    let root_obj = root
        .as_object_mut()
        .ok_or_else(|| "mcp_config.json 根节点不是对象".to_string())?;
    let servers = root_obj
        .entry("mcpServers".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let servers_obj = servers
        .as_object_mut()
        .ok_or_else(|| "mcpServers 字段不是对象".to_string())?;
    servers_obj.insert(clean_name.to_string(), config_json.clone());
    write_json_atomically_with_backup(&cfg_path, &root, ".ai-pm.bak")
}

pub fn remove_agy_mcp_server_at(
    home: &Path,
    project_path: &str,
    scope: &str,
    name: &str,
) -> Result<(), String> {
    let cfg_path = agy_mcp_file_for_scope(home, project_path, scope)?;
    if !cfg_path.is_file() {
        return Ok(());
    }
    let raw = fs::read_to_string(&cfg_path).map_err(|e| format!("读取失败: {e}"))?;
    let mut root: Value = serde_json::from_str(&raw).map_err(|e| format!("JSON 无效: {e}"))?;
    if let Some(servers) = root.get_mut("mcpServers").and_then(Value::as_object_mut) {
        servers.remove(name.trim());
    }
    write_json_atomically_with_backup(&cfg_path, &root, ".ai-pm.bak")
}

pub fn toggle_agy_mcp_server_at(
    home: &Path,
    project_path: &str,
    scope: &str,
    name: &str,
    enabled: bool,
) -> Result<(), String> {
    let cfg_path = agy_mcp_file_for_scope(home, project_path, scope)?;
    if !cfg_path.is_file() {
        return Err("mcp_config.json 不存在".to_string());
    }
    let raw = fs::read_to_string(&cfg_path).map_err(|e| format!("读取失败: {e}"))?;
    let mut root: Value = serde_json::from_str(&raw).map_err(|e| format!("JSON 无效: {e}"))?;
    let entry = root
        .get_mut("mcpServers")
        .and_then(Value::as_object_mut)
        .and_then(|m| m.get_mut(name.trim()))
        .and_then(Value::as_object_mut)
        .ok_or_else(|| format!("未找到 MCP 服务: {name}"))?;
    if enabled {
        entry.remove("disabled");
    } else {
        entry.insert("disabled".to_string(), Value::Bool(true));
    }
    write_json_atomically_with_backup(&cfg_path, &root, ".ai-pm.bak")
}

pub fn sync_claude_skills_to_agy(project_path: &str) -> Result<AgySyncReport, String> {
    let proj_dir = Path::new(project_path);
    let src_root = proj_dir.join(".claude").join("skills");
    if !src_root.is_dir() {
        return Ok(AgySyncReport {
            synced_count: 0,
            skipped_count: 0,
            names: Vec::new(),
            message: "当前项目没有 .claude/skills 可同步".to_string(),
        });
    }
    let dst_root = proj_dir.join(".agents").join("skills");
    fs::create_dir_all(&dst_root).map_err(|e| format!("创建 .agents/skills 失败: {e}"))?;

    let mut synced = 0usize;
    let mut skipped = 0usize;
    let mut names = Vec::new();
    let entries = fs::read_dir(&src_root).map_err(|e| format!("读取 .claude/skills 失败: {e}"))?;
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_dir() || !p.join("SKILL.md").is_file() {
            continue;
        }
        let dir_name = entry.file_name().to_string_lossy().to_string();
        let dst = dst_root.join(&dir_name);
        if dst.exists() {
            skipped += 1;
            continue;
        }
        copy_dir_recursive(&p, &dst)?;
        synced += 1;
        names.push(dir_name);
    }
    Ok(AgySyncReport {
        synced_count: synced,
        skipped_count: skipped,
        names,
        message: format!("已同步 {synced} 个 Skill 到 .agents/skills（跳过已存在 {skipped} 个）"),
    })
}

pub fn sync_claude_mcps_to_agy_at(
    home: &Path,
    project_path: &str,
    scope: &str,
) -> Result<AgySyncReport, String> {
    let proj_dir = Path::new(project_path);
    let src_path = if scope == "global" {
        home.join(".claude.json")
    } else {
        proj_dir.join(".mcp.json")
    };
    if !src_path.is_file() {
        return Ok(AgySyncReport {
            synced_count: 0,
            skipped_count: 0,
            names: Vec::new(),
            message: format!("未找到来源配置 {}", src_path.display()),
        });
    }
    let raw = fs::read_to_string(&src_path).map_err(|e| format!("读取来源 MCP 配置失败: {e}"))?;
    let src_val: Value =
        serde_json::from_str(&raw).map_err(|e| format!("来源 MCP JSON 无效: {e}"))?;
    let Some(src_servers) = src_val.get("mcpServers").and_then(Value::as_object) else {
        return Ok(AgySyncReport {
            synced_count: 0,
            skipped_count: 0,
            names: Vec::new(),
            message: "来源配置中没有 mcpServers 条目".to_string(),
        });
    };

    let dst_path = agy_mcp_file_for_scope(home, project_path, scope)?;
    let mut dst_root: Value = if dst_path.is_file() {
        let r = fs::read_to_string(&dst_path).unwrap_or_default();
        serde_json::from_str(&r).unwrap_or_else(|_| Value::Object(Map::new()))
    } else {
        Value::Object(Map::new())
    };
    let dst_obj = dst_root
        .as_object_mut()
        .ok_or_else(|| "目标 mcp_config.json 不是对象".to_string())?;
    let dst_servers = dst_obj
        .entry("mcpServers".to_string())
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or_else(|| "目标 mcpServers 不是对象".to_string())?;

    let mut synced = 0usize;
    let mut skipped = 0usize;
    let mut names = Vec::new();
    for (name, val) in src_servers {
        if dst_servers.contains_key(name) {
            skipped += 1;
            continue;
        }
        // Sanitize to Antigravity MCP schema (command/args/env or url/headers)
        let mut clean = Map::new();
        if let Some(obj) = val.as_object() {
            for k in ["command", "args", "env", "url", "headers"] {
                if let Some(v) = obj.get(k) {
                    clean.insert(k.to_string(), v.clone());
                }
            }
        }
        if clean.is_empty() {
            skipped += 1;
            continue;
        }
        dst_servers.insert(name.clone(), Value::Object(clean));
        synced += 1;
        names.push(name.clone());
    }

    if synced > 0 {
        write_json_atomically_with_backup(&dst_path, &dst_root, ".ai-pm.bak")?;
    }

    Ok(AgySyncReport {
        synced_count: synced,
        skipped_count: skipped,
        names,
        message: format!("已同步 {synced} 个 MCP 服务到反重力（跳过已存在 {skipped} 个）"),
    })
}

pub fn run_agy_plugin_action(action: &str, target: Option<&str>) -> Result<String, String> {
    let mut cmd = hidden_agy_command()?;
    match action {
        "import_claude" => {
            cmd.args(["plugin", "import", "claude"]);
        }
        "enable" | "disable" | "uninstall" | "install" => {
            let t = target
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "缺少插件名称或目标".to_string())?;
            cmd.args(["plugin", action, t]);
        }
        other => return Err(format!("不支持的插件操作: {other}")),
    }
    let out = cmd
        .output()
        .map_err(|e| format!("执行 agy plugin {action} 失败: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if out.status.success() {
        Ok(if !stdout.is_empty() {
            stdout
        } else {
            format!("agy plugin {action} 执行成功")
        })
    } else {
        Err(if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("agy plugin {action} 失败")
        })
    }
}

// ============================================================================
// Quota / Usage (`agy usage --json`)
// ============================================================================

pub fn get_agy_usage() -> AgyUsageReport {
    let status = get_agy_cli_status();
    let now = Utc::now().to_rfc3339();
    if !status.available {
        return AgyUsageReport {
            available: false,
            signed_in: false,
            binary_version: None,
            summary_text: None,
            raw_json: None,
            error: Some("未检测到反重力 CLI（agy.exe）".to_string()),
            fetched_at: now,
        };
    }

    let Ok(mut cmd) = hidden_agy_command() else {
        return AgyUsageReport {
            available: false,
            signed_in: false,
            binary_version: status.version,
            summary_text: None,
            raw_json: None,
            error: Some("无法启动 agy.exe".to_string()),
            fetched_at: now,
        };
    };

    match cmd.args(["usage", "--json"]).output() {
        Ok(out) => {
            let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            let combined = format!("{stdout}\n{stderr}").to_lowercase();
            if combined.contains("sign in") || combined.contains("not logged in") || combined.contains("authenticate") {
                return AgyUsageReport {
                    available: true,
                    signed_in: false,
                    binary_version: status.version,
                    summary_text: None,
                    raw_json: None,
                    error: Some("反重力 CLI 尚未登录，请先打开终端运行 agy 完成登录".to_string()),
                    fetched_at: now,
                };
            }
            if out.status.success() {
                let parsed = serde_json::from_str::<Value>(&stdout).ok();
                AgyUsageReport {
                    available: true,
                    signed_in: true,
                    binary_version: status.version,
                    summary_text: if parsed.is_none() && !stdout.is_empty() {
                        Some(stdout)
                    } else {
                        None
                    },
                    raw_json: parsed,
                    error: None,
                    fetched_at: now,
                }
            } else {
                AgyUsageReport {
                    available: true,
                    signed_in: false,
                    binary_version: status.version,
                    summary_text: None,
                    raw_json: None,
                    error: Some(if !stderr.is_empty() {
                        stderr
                    } else if !stdout.is_empty() {
                        stdout
                    } else {
                        "获取反重力配额失败".to_string()
                    }),
                    fetched_at: now,
                }
            }
        }
        Err(e) => AgyUsageReport {
            available: true,
            signed_in: false,
            binary_version: status.version,
            summary_text: None,
            raw_json: None,
            error: Some(format!("调用 agy usage 失败: {e}")),
            fetched_at: now,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn test_parse_file_uri_and_workspace_uris() {
        let uris = r#"["file:///E:/code/AI%E9%A1%B9%E7%9B%AE%E7%AE%A1%E7%90%86%E5%99%A8", "file:///C:/Users/baozi"]"#;
        let parsed = parse_workspace_uris(uris);
        assert_eq!(parsed.len(), 2);
        assert!(parsed[0].ends_with("AI项目管理器"));
        assert!(parsed[1].to_lowercase().contains("users\\baozi"));
    }

    #[test]
    fn test_parse_agy_timestamp_handles_zero_and_valid() {
        assert_eq!(parse_agy_timestamp_secs("0001-01-01 00:00:00+00:00"), None);
        assert!(parse_agy_timestamp_secs("2026-12-07 22:35:10+00:00").is_some());
        assert!(parse_agy_timestamp_secs("2026-12-07T22:35:10Z").is_some());
    }

    #[test]
    fn test_agy_trust_inspect_and_fix_preserves_other_settings() {
        let tmp = tempdir().unwrap();
        let home = tmp.path();
        let settings_path = agy_cli_settings_path_at(home);
        fs::create_dir_all(settings_path.parent().unwrap()).unwrap();
        fs::write(
            &settings_path,
            r#"{"theme":"dark","trustedWorkspaces":["C:\\Users\\baozi"]}"#,
        )
        .unwrap();

        let managed = vec![
            (
                "C:\\Users\\baozi\\proj1".to_string(),
                "proj1".to_string(),
                "project",
            ),
            (
                "E:\\code\\my-app".to_string(),
                "my-app".to_string(),
                "project",
            ),
        ];
        let ov1 = inspect_agy_trust_at(home, &managed, &[]);
        assert_eq!(ov1.managed_trusted_count, 1); // covered by parent C:\Users\baozi
        assert_eq!(ov1.managed_untrusted_count, 1);

        let rep = trust_agy_directories_at(home, &["E:\\code\\my-app".to_string()]).unwrap();
        assert_eq!(rep.updated_paths, 1);

        let raw = fs::read_to_string(&settings_path).unwrap();
        let val: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(val["theme"], "dark");

        let ov2 = inspect_agy_trust_at(home, &managed, &[]);
        assert_eq!(ov2.managed_untrusted_count, 0);
        assert_eq!(ov2.managed_trusted_count, 2);
    }

    #[test]
    fn test_agy_conversation_db_and_fts_search() {
        let tmp = tempdir().unwrap();
        let home = tmp.path();
        let db_path = agy_cli_conv_db_path_at(home);
        fs::create_dir_all(db_path.parent().unwrap()).unwrap();
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                title TEXT NOT NULL DEFAULT '',
                preview TEXT NOT NULL DEFAULT '',
                step_count INTEGER NOT NULL DEFAULT 0,
                last_modified_time DATETIME NOT NULL,
                workspace_uris TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT '',
                not_fully_idle NUMERIC NOT NULL DEFAULT 0,
                killed NUMERIC NOT NULL DEFAULT 0,
                last_user_input_time DATETIME NOT NULL DEFAULT ''
            );
            CREATE VIRTUAL TABLE conversations_fts USING fts5(
                conversation_id UNINDEXED,
                title,
                user_body,
                agent_body
            );
            INSERT INTO conversation_summaries VALUES (
                'conv-1111-aaaa', '重构登录模块', '需要修复 OAuth 回调', 8,
                '2026-12-07 20:00:00+00:00', '[\"file:///E:/code/demo\"]',
                'CASCADE_RUN_STATUS_RUNNING', 1, 0, '2026-12-07 19:59:00+00:00'
            );
            INSERT INTO conversations_fts VALUES (
                'conv-1111-aaaa', '重构登录模块', '修复 OAuth 回调错误', '已定位回调地址问题'
            );",
        )
        .unwrap();
        drop(conn);

        let sessions = list_agy_sessions_at(home, false);
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].state, "working");
        assert!(sessions[0].is_live);

        let act = build_all_agy_activity_map_at(home, false);
        assert_eq!(act.get(&path_key("E:\\code\\demo")).unwrap().live_count, 1);

        let hits = search_agy_sessions_at(home, "OAuth", Some("E:\\code\\demo"), 10, false);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].engine, "agy");
        assert_eq!(hits[0].session_id, "conv-1111-aaaa");
    }

    #[test]
    fn test_sync_claude_skills_and_mcps_to_agy() {
        let tmp = tempdir().unwrap();
        let home = tmp.path().join("home");
        let proj = tmp.path().join("proj");
        fs::create_dir_all(proj.join(".claude").join("skills").join("my-skill")).unwrap();
        fs::write(
            proj.join(".claude")
                .join("skills")
                .join("my-skill")
                .join("SKILL.md"),
            "---\nname: my-skill\ndescription: test\n---\nbody\n",
        )
        .unwrap();
        fs::write(
            proj.join(".mcp.json"),
            r#"{"mcpServers":{"demo":{"command":"node","args":["s.js"],"claudeOnly":true}}}"#,
        )
        .unwrap();

        let rep_s = sync_claude_skills_to_agy(&proj.to_string_lossy()).unwrap();
        assert_eq!(rep_s.synced_count, 1);
        assert!(proj
            .join(".agents")
            .join("skills")
            .join("my-skill")
            .join("SKILL.md")
            .is_file());

        let rep_m =
            sync_claude_mcps_to_agy_at(&home, &proj.to_string_lossy(), "project").unwrap();
        assert_eq!(rep_m.synced_count, 1);
        let cfg: Value = serde_json::from_str(
            &fs::read_to_string(proj.join(".agents").join("mcp_config.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(cfg["mcpServers"]["demo"]["command"], "node");
        assert!(cfg["mcpServers"]["demo"].get("claudeOnly").is_none());
    }
}
