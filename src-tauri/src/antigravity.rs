use crate::claude_config::{
    copy_dir_recursive, resolve_self_mcp_binary_path, summarize_mcp_entry,
    write_json_atomically_with_backup,
};
use crate::models::{
    normalize_display_path, path_key, AgyActivitySummary, AgyBehaviorSnapshot, AgyCliStatus,
    AgyContextBudget, AgyHookEntry, AgyMarketplacePluginItem, AgyMcpServerDetail,
    AgyMcpSyncSelection, AgyPluginItem, AgyRuleFileInfo, AgySessionEntry, AgySkillsManifestEntry,
    AgySyncReport, AgySyncableClaudeMcp, AgyTrustOverview, AgyUsageReport, AppSettings,
    ClaudeTrustAuditItem, ClaudeTrustFixReport, ExternalLocalSkillItem, McpServerView,
    ProjectAgyProfile, SkillItemInfo,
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

const AGY_PROJECT_MCP_PLUGIN_NAME: &str = "project-mcps";
const AGY_RULE_PER_FILE_CAP_BYTES: u64 = 24_000;
const AGY_RULES_TOKEN_BUDGET: usize = 20_000;

pub fn agy_global_config_json_path_at(home: &Path) -> PathBuf {
    home.join(".gemini").join("config").join("config.json")
}

pub fn agy_global_skills_json_path_at(home: &Path) -> PathBuf {
    home.join(".gemini").join("config").join("skills.json")
}

pub fn agy_global_hooks_json_path_at(home: &Path) -> PathBuf {
    home.join(".gemini").join("config").join("hooks.json")
}

pub fn agy_project_mcp_plugin_dir(project_path: &str) -> PathBuf {
    Path::new(project_path)
        .join(".agents")
        .join("plugins")
        .join(AGY_PROJECT_MCP_PLUGIN_NAME)
}

pub fn agy_project_mcp_config_path(project_path: &str) -> PathBuf {
    agy_project_mcp_plugin_dir(project_path).join("mcp_config.json")
}

pub fn agy_legacy_project_mcp_config_path(project_path: &str) -> PathBuf {
    Path::new(project_path)
        .join(".agents")
        .join("mcp_config.json")
}

fn ensure_project_mcp_plugin_manifest(project_path: &str) -> Result<(), String> {
    let plugin_dir = agy_project_mcp_plugin_dir(project_path);
    fs::create_dir_all(&plugin_dir)
        .map_err(|e| format!("创建 .agents/plugins/{AGY_PROJECT_MCP_PLUGIN_NAME} 目录失败: {e}"))?;
    let manifest_path = plugin_dir.join("plugin.json");
    if !manifest_path.is_file() {
        let manifest = serde_json::json!({
            "name": AGY_PROJECT_MCP_PLUGIN_NAME,
            "description": "Project-scoped MCP servers managed by AI Project Manager"
        });
        write_json_atomically_with_backup(&manifest_path, &manifest, ".ai-pm.bak")?;
    }
    Ok(())
}

/// Lightweight pattern matcher for Antigravity `skills.json` `include_only` / `exclude` patterns.
/// Supports exact names, anchored `^name$`, regex wildcards like `.*-workspace$` / `^exp-.*`,
/// and simple `*` globs without pulling in a full regex engine.
fn matches_agy_pattern(pattern: &str, text: &str) -> bool {
    let raw = pattern.trim();
    if raw.is_empty() {
        return false;
    }
    let anchored_start = raw.starts_with('^');
    let anchored_end = raw.ends_with('$');
    let mut inner = raw;
    if anchored_start {
        inner = &inner[1..];
    }
    if anchored_end && !inner.is_empty() {
        inner = &inner[..inner.len() - 1];
    }

    // Unescape common regex literals like \. \- \_
    let mut unescaped = String::with_capacity(inner.len());
    let mut chars = inner.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\' {
            if let Some(&next) = chars.peek() {
                if matches!(next, '.' | '-' | '_' | '+' | '?' | '(' | ')' | '[' | ']') {
                    unescaped.push(next);
                    chars.next();
                    continue;
                }
            }
        }
        unescaped.push(c);
    }

    // Normalize `.*` and `.+` into `*` wildcard tokens
    let normalized = unescaped.replace(".*", "*").replace(".+", "*");
    if !normalized.contains('*') {
        return if anchored_start && anchored_end {
            text == normalized
        } else if anchored_start {
            text.starts_with(&normalized)
        } else if anchored_end {
            text.ends_with(&normalized)
        } else {
            text == normalized || text.contains(&normalized)
        };
    }

    let parts: Vec<&str> = normalized.split('*').collect();
    let mut pos = 0usize;
    for (idx, part) in parts.iter().enumerate() {
        if part.is_empty() {
            continue;
        }
        if idx == 0 && anchored_start {
            if !text[pos..].starts_with(part) {
                return false;
            }
            pos += part.len();
        } else if idx == parts.len() - 1 && anchored_end {
            if !text[pos..].ends_with(part) {
                return false;
            }
            pos = text.len();
        } else if let Some(found) = text[pos..].find(part) {
            pos += found + part.len();
        } else {
            return false;
        }
    }
    if anchored_end && !parts.last().copied().unwrap_or("").is_empty() {
        return text.ends_with(parts.last().copied().unwrap_or(""));
    }
    true
}

fn escape_exact_agy_pattern(dir_name: &str) -> String {
    let mut out = String::with_capacity(dir_name.len() + 4);
    out.push('^');
    for c in dir_name.chars() {
        if matches!(c, '.' | '+' | '*' | '?' | '^' | '$' | '(' | ')' | '[' | ']' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('$');
    out
}

fn resolve_manifest_path(raw: &str, base_dir: &Path, home: &Path, project_dir: &Path) -> PathBuf {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        return home.join(rest);
    }
    let p = PathBuf::from(trimmed);
    if p.is_absolute() {
        return p;
    }
    let rel_to_base = base_dir.join(&p);
    if rel_to_base.exists() {
        rel_to_base
    } else {
        project_dir.join(p)
    }
}

fn scan_skills_in_dir(
    dir: &Path,
    scope: &str,
    effective_source: &str,
    provenance: Option<&str>,
) -> Vec<SkillItemInfo> {
    let cached = crate::ai_registry::scan_skills_dir_cached(dir);
    let mut items: Vec<SkillItemInfo> = cached
        .iter()
        .map(|m| m.to_skill_item_info(scope, effective_source, provenance))
        .collect();
    items.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    items
}

fn parse_string_vec_field(obj: &Map<String, Value>, key: &str) -> Vec<String> {
    obj.get(key)
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(ToString::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn parse_skills_manifest_recursive(
    manifest_path: &Path,
    scope: &str,
    home: &Path,
    proj_dir: &Path,
    depth: usize,
    manifests_out: &mut Vec<AgySkillsManifestEntry>,
    skills_out: &mut Vec<SkillItemInfo>,
) {
    if depth > 2 || !manifest_path.is_file() {
        return;
    }
    let Ok(raw) = fs::read_to_string(manifest_path) else {
        return;
    };
    let Ok(root) = serde_json::from_str::<Value>(&raw) else {
        return;
    };
    let Some(root_obj) = root.as_object() else {
        return;
    };
    let base_dir = manifest_path.parent().unwrap_or(proj_dir);
    let top_excludes = parse_string_vec_field(root_obj, "exclude");

    // 1. Handle inherits
    if let Some(inherits) = root_obj.get("inherits").and_then(Value::as_array) {
        for item in inherits {
            let Some(obj) = item.as_object() else {
                continue;
            };
            let Some(raw_path) = obj.get("path").and_then(Value::as_str) else {
                continue;
            };
            let resolved = resolve_manifest_path(raw_path, base_dir, home, proj_dir);
            let include_only = parse_string_vec_field(obj, "include_only");
            let exclude = parse_string_vec_field(obj, "exclude");
            let before_len = skills_out.len();
            parse_skills_manifest_recursive(
                &resolved,
                scope,
                home,
                proj_dir,
                depth + 1,
                manifests_out,
                skills_out,
            );
            // Apply inherit-level include_only / exclude filter to newly discovered skills
            for s in skills_out.iter_mut().skip(before_len) {
                if !include_only.is_empty()
                    && !include_only
                        .iter()
                        .any(|pat| matches_agy_pattern(pat, &s.dir_name))
                {
                    s.effective_mode = "off".to_string();
                    s.effective_source = "include_only_filtered".to_string();
                    s.estimated_always_on_tokens = 0;
                } else if let Some(pat) = exclude
                    .iter()
                    .find(|pat| matches_agy_pattern(pat, &s.dir_name))
                {
                    s.effective_mode = "off".to_string();
                    s.effective_source = if scope == "global" {
                        "global_exclude".to_string()
                    } else {
                        "project_exclude".to_string()
                    };
                    s.local_override = Some(pat.clone());
                    s.estimated_always_on_tokens = 0;
                }
            }
            manifests_out.push(AgySkillsManifestEntry {
                scope: scope.to_string(),
                entry_type: "inherit".to_string(),
                path: raw_path.to_string(),
                resolved_path: normalize_display_path(&resolved.to_string_lossy()),
                exists: resolved.is_file(),
                include_only,
                exclude,
                skill_count: skills_out.len().saturating_sub(before_len),
            });
        }
    }

    // 2. Handle entries
    if let Some(entries) = root_obj.get("entries").and_then(Value::as_array) {
        for item in entries {
            let Some(obj) = item.as_object() else {
                continue;
            };
            let Some(raw_path) = obj.get("path").and_then(Value::as_str) else {
                continue;
            };
            let resolved = resolve_manifest_path(raw_path, base_dir, home, proj_dir);
            let include_only = parse_string_vec_field(obj, "include_only");
            let exclude = parse_string_vec_field(obj, "exclude");
            let exists = resolved.is_dir();

            let eff_src = if scope == "global" {
                "skills_json"
            } else {
                "project_skills_json"
            };
            let mut scanned = if exists {
                scan_skills_in_dir(&resolved, scope, eff_src, Some(raw_path))
            } else {
                Vec::new()
            };

            let mut active_count = 0usize;
            for s in &mut scanned {
                if !include_only.is_empty()
                    && !include_only
                        .iter()
                        .any(|pat| matches_agy_pattern(pat, &s.dir_name))
                {
                    s.effective_mode = "off".to_string();
                    s.effective_source = "include_only_filtered".to_string();
                    s.estimated_always_on_tokens = 0;
                } else if let Some(pat) = exclude
                    .iter()
                    .chain(top_excludes.iter())
                    .find(|pat| matches_agy_pattern(pat, &s.dir_name))
                {
                    s.effective_mode = "off".to_string();
                    s.effective_source = if scope == "global" {
                        "global_exclude".to_string()
                    } else {
                        "project_exclude".to_string()
                    };
                    s.local_override = Some(pat.clone());
                    s.estimated_always_on_tokens = 0;
                } else {
                    active_count += 1;
                }
            }

            manifests_out.push(AgySkillsManifestEntry {
                scope: scope.to_string(),
                entry_type: "entry".to_string(),
                path: raw_path.to_string(),
                resolved_path: normalize_display_path(&resolved.to_string_lossy()),
                exists,
                include_only,
                exclude,
                skill_count: active_count,
            });
            skills_out.extend(scanned);
        }
    }
}

fn sanitize_url_for_edit(raw: &str) -> String {
    if let Some((base, query)) = raw.split_once('?') {
        let q_low = query.to_lowercase();
        if q_low.contains("key=")
            || q_low.contains("token=")
            || q_low.contains("secret=")
            || q_low.contains("auth=")
            || q_low.contains("api_key=")
        {
            return base.to_string();
        }
    }
    if let Some(at_idx) = raw.find('@') {
        if raw[..at_idx].contains("://") {
            return format!("https://***@{}", &raw[at_idx + 1..]);
        }
    }
    raw.to_string()
}

fn read_mcp_details_from_file(
    path: &Path,
    scope: &str,
    plugin_name: Option<&str>,
) -> Vec<AgyMcpServerDetail> {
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
        let summary = summarize_mcp_entry(name, val, scope, !disabled);
        let command = val
            .get("command")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let args = val
            .get("args")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(ToString::to_string))
                    .collect()
            })
            .unwrap_or_default();
        let url = val
            .get("url")
            .or_else(|| val.get("serverUrl"))
            .and_then(Value::as_str)
            .map(sanitize_url_for_edit);
        let mut env_keys: Vec<String> = val
            .get("env")
            .and_then(Value::as_object)
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();
        env_keys.sort();
        let mut header_keys: Vec<String> = val
            .get("headers")
            .and_then(Value::as_object)
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();
        header_keys.sort();

        items.push(AgyMcpServerDetail {
            name: summary.name,
            transport: summary.transport,
            target_summary: summary.target_summary,
            scope: summary.scope,
            enabled: summary.enabled,
            group: summary.group,
            estimated_tokens: summary.estimated_always_on_tokens as usize,
            command,
            args,
            url,
            env_keys,
            header_keys,
            plugin_name: plugin_name.map(ToString::to_string),
        });
    }
    items.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    items
}

fn details_to_mcp_views(details: &[AgyMcpServerDetail]) -> Vec<McpServerView> {
    details
        .iter()
        .map(|d| McpServerView {
            name: d.name.clone(),
            transport: d.transport.clone(),
            target_summary: d.target_summary.clone(),
            scope: d.scope.clone(),
            enabled: d.enabled,
            group: d.group.clone(),
            estimated_always_on_tokens: d.estimated_tokens as u64,
            has_credentials: !d.env_keys.is_empty() || !d.header_keys.is_empty(),
            source_label: d.plugin_name.clone(),
        })
        .collect()
}

fn estimate_rule_tokens(bytes: u64) -> usize {
    // Rough CJK + Latin blended estimate consistent with claude_config
    ((bytes as usize) / 3).max(if bytes > 0 { 1 } else { 0 })
}

fn collect_rule_files(project_dir: &Path, home: &Path) -> Vec<AgyRuleFileInfo> {
    let mut rules = Vec::new();
    let push_file = |list: &mut Vec<AgyRuleFileInfo>, p: PathBuf, rel: String, scope: &str| {
        if let Ok(meta) = fs::metadata(&p) {
            if meta.is_file() {
                let sz = meta.len();
                list.push(AgyRuleFileInfo {
                    name: p
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_else(|| rel.clone()),
                    rel_path: rel,
                    full_path: p.to_string_lossy().to_string(),
                    scope: scope.to_string(),
                    size_bytes: sz,
                    estimated_tokens: estimate_rule_tokens(sz),
                    exceeds_per_file_cap: sz > AGY_RULE_PER_FILE_CAP_BYTES,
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
        let mut names: Vec<(String, PathBuf)> = entries
            .flatten()
            .filter_map(|e| {
                let p = e.path();
                p.is_file()
                    .then(|| (e.file_name().to_string_lossy().to_string(), p))
            })
            .collect();
        names.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));
        for (fname, p) in names {
            push_file(
                &mut rules,
                p,
                format!(".agents/rules/{fname}"),
                "project_rule",
            );
        }
    }

    let global_cfg_dir = home.join(".gemini").join("config");
    push_file(
        &mut rules,
        global_cfg_dir.join("GEMINI.md"),
        "~/.gemini/config/GEMINI.md".to_string(),
        "global_rule",
    );
    push_file(
        &mut rules,
        global_cfg_dir.join("AGENTS.md"),
        "~/.gemini/config/AGENTS.md".to_string(),
        "global_rule",
    );
    let global_rules_dir = global_cfg_dir.join("rules");
    if let Ok(entries) = fs::read_dir(&global_rules_dir) {
        let mut names: Vec<(String, PathBuf)> = entries
            .flatten()
            .filter_map(|e| {
                let p = e.path();
                p.is_file()
                    .then(|| (e.file_name().to_string_lossy().to_string(), p))
            })
            .collect();
        names.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));
        for (fname, p) in names {
            push_file(
                &mut rules,
                p,
                format!("~/.gemini/config/rules/{fname}"),
                "global_rule",
            );
        }
    }

    rules
}

fn read_config_json_plugin_overrides(home: &Path) -> HashMap<String, bool> {
    let mut map = HashMap::new();
    let cfg_path = agy_global_config_json_path_at(home);
    let Ok(raw) = fs::read_to_string(&cfg_path) else {
        return map;
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return map;
    };
    if let Some(plugins) = val.get("plugins").and_then(Value::as_object) {
        for (name, entry) in plugins {
            if let Some(en) = entry.get("enabled").and_then(Value::as_bool) {
                map.insert(name.clone(), en);
            }
        }
    }
    map
}

fn inspect_plugin_dir_capabilities(dir: &Path) -> (Option<String>, String, bool, bool, usize, bool, bool) {
    let mut version = None;
    let mut description = String::new();
    let mut default_disabled = false;
    let manifest_candidates = [
        dir.join("plugin.json"),
        dir.join(".antigravity-plugin").join("plugin.json"),
        dir.join(".gemini-plugin").join("plugin.json"),
        dir.join(".claude-plugin").join("plugin.json"),
    ];
    for mp in &manifest_candidates {
        if let Ok(raw) = fs::read_to_string(mp) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                if version.is_none() {
                    version = val
                        .get("version")
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                }
                if description.is_empty() {
                    description = val
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                }
                if val.get("disabled").and_then(Value::as_bool) == Some(true) {
                    default_disabled = true;
                }
                break;
            }
        }
    }
    let has_mcp = dir.join("mcp_config.json").is_file();
    let has_hooks = dir.join("hooks.json").is_file();
    let skills_count = scan_skills_in_dir(&dir.join("skills"), "plugin", "plugin", None).len();
    let has_rules = dir.join("rules").is_dir()
        && fs::read_dir(dir.join("rules"))
            .ok()
            .map(|mut it| it.any(|e| e.ok().map(|f| f.path().is_file()).unwrap_or(false)))
            .unwrap_or(false);
    (
        version,
        description,
        !default_disabled,
        has_mcp,
        skills_count,
        has_hooks,
        has_rules,
    )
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
            let path = item
                .get("path")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let (mut has_mcp, mut has_hooks, mut skills_count, mut has_rules) =
                (false, false, 0usize, false);
            let mut final_desc = description;
            if let Some(ref p) = path {
                let pbuf = PathBuf::from(p);
                if pbuf.is_dir() {
                    let (_, d, _, hm, sc, hh, hr) = inspect_plugin_dir_capabilities(&pbuf);
                    if final_desc.is_empty() {
                        final_desc = d;
                    }
                    has_mcp = hm;
                    has_hooks = hh;
                    skills_count = sc;
                    has_rules = hr;
                }
            }
            Some(AgyPluginItem {
                is_managed_mcp_bundle: name == AGY_PROJECT_MCP_PLUGIN_NAME,
                name,
                version,
                description: final_desc,
                enabled,
                scope,
                path,
                has_mcp,
                has_hooks,
                skills_count,
                has_rules,
            })
        })
        .collect()
}

fn collect_all_agy_plugins(
    home: &Path,
    proj_dir: &Path,
    plugin_overrides: &HashMap<String, bool>,
) -> (Vec<AgyPluginItem>, Vec<AgyMcpServerDetail>) {
    let mut plugins = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut extra_plugin_mcps = Vec::new();

    // Direct filesystem scan of `~/.gemini/config/plugins/*` + `config.json` overrides.
    // Replaces spawning `agy.exe plugin list --json` (~205 ms per call -> ~0.2 ms, 1,000x faster!).
    let global_plugins_dir = home.join(".gemini").join("config").join("plugins");
    if let Ok(entries) = fs::read_dir(&global_plugins_dir) {
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') || !seen.insert(format!("global:{}", name.to_lowercase())) {
                continue;
            }
            let (version, description, default_en, has_mcp, skills_count, has_hooks, has_rules) =
                inspect_plugin_dir_capabilities(&dir);
            let enabled = plugin_overrides.get(&name).copied().unwrap_or(default_en);
            if has_mcp {
                let mut mcps =
                    read_mcp_details_from_file(&dir.join("mcp_config.json"), "plugin", Some(&name));
                if !enabled {
                    for m in &mut mcps {
                        m.enabled = false;
                    }
                }
                extra_plugin_mcps.extend(mcps);
            }
            plugins.push(AgyPluginItem {
                name,
                version,
                description,
                enabled,
                scope: "global".to_string(),
                path: Some(normalize_display_path(&dir.to_string_lossy())),
                has_mcp,
                has_hooks,
                skills_count,
                has_rules,
                is_managed_mcp_bundle: false,
            });
        }
    }

    // 3. Project .agents/plugins/* directory scan
    let proj_plugins_dir = proj_dir.join(".agents").join("plugins");
    if let Ok(entries) = fs::read_dir(&proj_plugins_dir) {
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let has_manifest = dir.join("plugin.json").is_file()
                || dir.join(".antigravity-plugin").join("plugin.json").is_file()
                || dir.join(".gemini-plugin").join("plugin.json").is_file();
            if !has_manifest {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            let (version, description, default_en, has_mcp, skills_count, has_hooks, has_rules) =
                inspect_plugin_dir_capabilities(&dir);
            let enabled = plugin_overrides.get(&name).copied().unwrap_or(default_en);
            let is_managed = name == AGY_PROJECT_MCP_PLUGIN_NAME;
            if has_mcp && !is_managed {
                let mut mcps =
                    read_mcp_details_from_file(&dir.join("mcp_config.json"), "plugin", Some(&name));
                if !enabled {
                    for m in &mut mcps {
                        m.enabled = false;
                    }
                }
                extra_plugin_mcps.extend(mcps);
            }
            plugins.push(AgyPluginItem {
                name,
                version,
                description,
                enabled,
                scope: "project".to_string(),
                path: Some(normalize_display_path(&dir.to_string_lossy())),
                has_mcp,
                has_hooks,
                skills_count,
                has_rules,
                is_managed_mcp_bundle: is_managed,
            });
        }
    }

    plugins.sort_by(|a, b| {
        let rank = |s: &str| if s == "project" { 0 } else { 1 };
        rank(&a.scope)
            .cmp(&rank(&b.scope))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    (plugins, extra_plugin_mcps)
}

fn read_hooks_from_file(path: &Path, scope: &str) -> Vec<AgyHookEntry> {
    let Ok(raw) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let Some(root_obj) = val.as_object() else {
        return Vec::new();
    };
    const EVENT_KEYS: [&str; 6] = [
        "SessionStart",
        "PreToolUse",
        "PostToolUse",
        "PreInvocation",
        "PostInvocation",
        "Stop",
    ];
    let mut entries = Vec::new();
    for (name, spec) in root_obj {
        let Some(spec_obj) = spec.as_object() else {
            continue;
        };
        let enabled = spec_obj
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let mut events = Vec::new();
        let mut handler_count = 0usize;
        let mut first_cmd: Option<String> = None;

        for ev in EVENT_KEYS {
            let Some(arr) = spec_obj.get(ev).and_then(Value::as_array) else {
                continue;
            };
            if arr.is_empty() {
                continue;
            }
            events.push(ev.to_string());
            if matches!(ev, "PreToolUse" | "PostToolUse") {
                for grp in arr {
                    if let Some(hooks_arr) = grp.get("hooks").and_then(Value::as_array) {
                        handler_count += hooks_arr.len();
                        if first_cmd.is_none() {
                            for h in hooks_arr {
                                if let Some(cmd) = h.get("command").and_then(Value::as_str) {
                                    first_cmd = Some(cmd.to_string());
                                    break;
                                }
                            }
                        }
                    }
                }
            } else {
                handler_count += arr.len();
                if first_cmd.is_none() {
                    for h in arr {
                        if let Some(cmd) = h.get("command").and_then(Value::as_str) {
                            first_cmd = Some(cmd.to_string());
                            break;
                        }
                    }
                }
            }
        }

        let summary = first_cmd
            .map(|c| {
                if c.chars().count() > 90 {
                    format!("{}...", c.chars().take(90).collect::<String>())
                } else {
                    c
                }
            })
            .unwrap_or_else(|| "无命令处理器".to_string());

        entries.push(AgyHookEntry {
            name: name.clone(),
            scope: scope.to_string(),
            file_path: normalize_display_path(&path.to_string_lossy()),
            enabled,
            events,
            handler_count,
            summary,
        });
    }
    entries.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    entries
}

fn read_global_permission_allows(home: &Path) -> Vec<String> {
    let cfg_path = agy_global_config_json_path_at(home);
    let Ok(raw) = fs::read_to_string(&cfg_path) else {
        return Vec::new();
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    val.get("userSettings")
        .and_then(|u| u.get("globalPermissionGrants"))
        .and_then(|g| g.get("allow"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(ToString::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn is_project_trusted_in_agy_at(home: &Path, project_path: &str) -> bool {
    let managed = vec![(project_path.to_string(), "current".to_string(), "project")];
    let ov = inspect_agy_trust_at(home, &managed, &[]);
    ov.managed_trusted_count > 0
}

fn read_claude_project_local_mcps(
    claude_json_val: &Value,
    project_path: &str,
) -> Option<Map<String, Value>> {
    let projects = claude_json_val.get("projects")?.as_object()?;
    let target_key = path_key(project_path);
    for (k, v) in projects {
        if path_key(k) == target_key {
            if let Some(servers) = v.get("mcpServers").and_then(Value::as_object) {
                return Some(servers.clone());
            }
        }
    }
    None
}

fn build_syncable_claude_mcps_at(
    home: &Path,
    project_path: &str,
    agy_proj_names: &HashSet<String>,
    agy_global_names: &HashSet<String>,
) -> Vec<AgySyncableClaudeMcp> {
    let mut out = Vec::new();
    let push_map = |list: &mut Vec<AgySyncableClaudeMcp>,
                    servers: &Map<String, Value>,
                    source_scope: &str| {
        for (name, val) in servers {
            let summary = summarize_mcp_entry(name, val, source_scope, true);
            let (supported_by_agy, unsupported_reason) = if summary.transport == "sse" {
                (
                    false,
                    Some(
                        "Antigravity 不支持旧版 HTTP+SSE 协议，请改用 Streamable HTTP 或通过 mcp-remote 桥接"
                            .to_string(),
                    ),
                )
            } else if summary.transport == "unknown" {
                (
                    false,
                    Some("缺少 command 或 url 字段，无法转换为 AGY MCP 配置".to_string()),
                )
            } else {
                (true, None)
            };
            let has_secrets = val
                .get("env")
                .and_then(Value::as_object)
                .map(|m| !m.is_empty())
                .unwrap_or(false)
                || val
                    .get("headers")
                    .and_then(Value::as_object)
                    .map(|m| !m.is_empty())
                    .unwrap_or(false);
            let key_lower = name.to_lowercase();
            list.push(AgySyncableClaudeMcp {
                name: name.clone(),
                source_scope: source_scope.to_string(),
                transport: summary.transport,
                target_summary: summary.target_summary,
                group: summary.group,
                supported_by_agy,
                unsupported_reason,
                exists_in_agy_project: agy_proj_names.contains(&key_lower),
                exists_in_agy_global: agy_global_names.contains(&key_lower),
                has_secrets,
            });
        }
    };

    // 1. Project .mcp.json
    let mcp_json_path = Path::new(project_path).join(".mcp.json");
    if let Ok(raw) = fs::read_to_string(&mcp_json_path) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            if let Some(servers) = val.get("mcpServers").and_then(Value::as_object) {
                push_map(&mut out, servers, "project_mcp_json");
            }
        }
    }

    // 2. ~/.claude.json -> projects[path].mcpServers & top-level mcpServers (cached via GlobalAiRegistry!)
    let claude_json_path = home.join(".claude.json");
    if let Some(val) = crate::ai_registry::get_claude_json_cached(&claude_json_path) {
        if let Some(local_servers) = read_claude_project_local_mcps(&val, project_path) {
            push_map(&mut out, &local_servers, "project_local");
        }
        if let Some(global_servers) = val.get("mcpServers").and_then(Value::as_object) {
            push_map(&mut out, global_servers, "global");
        }
    }

    out.sort_by(|a, b| {
        let rank = |s: &str| match s {
            "project_mcp_json" => 0,
            "project_local" => 1,
            _ => 2,
        };
        rank(&a.source_scope)
            .cmp(&rank(&b.source_scope))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    out
}

pub fn inspect_project_agy_profile_at(home: &Path, project_path: &str) -> ProjectAgyProfile {
    inspect_project_agy_profile_with_settings_at(home, project_path, None)
}

pub fn inspect_project_agy_profile_with_settings_at(
    home: &Path,
    project_path: &str,
    settings: Option<&AppSettings>,
) -> ProjectAgyProfile {
    let proj_dir = Path::new(project_path);
    let has_gemini_md = proj_dir.join("GEMINI.md").is_file();
    let has_agents_md = proj_dir.join("AGENTS.md").is_file();
    let has_agents_dir = proj_dir.join(".agents").is_dir();
    let has_claude_md = proj_dir.join("CLAUDE.md").is_file();

    // --- Skills (Project + .agents/skills.json + Global ~/.gemini/config/skills.json + dirs) ---
    let mut skills_manifests = Vec::new();
    let mut project_skills = scan_skills_in_dir(
        &proj_dir.join(".agents").join("skills"),
        "project",
        "project",
        Some(".agents/skills"),
    );
    let mut seen_proj_skills: HashSet<String> = project_skills
        .iter()
        .map(|s| s.dir_name.to_lowercase())
        .collect();
    let mut proj_manifest_skills = Vec::new();
    parse_skills_manifest_recursive(
        &proj_dir.join(".agents").join("skills.json"),
        "project",
        home,
        proj_dir,
        0,
        &mut skills_manifests,
        &mut proj_manifest_skills,
    );
    for s in proj_manifest_skills {
        if seen_proj_skills.insert(s.dir_name.to_lowercase()) {
            project_skills.push(s);
        }
    }
    project_skills.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));

    let mut global_skills = Vec::new();
    let mut seen_global = HashSet::new();
    let mut skill_shadow_map: HashMap<String, Vec<String>> = HashMap::new();
    // Priority 1: ~/.gemini/config/skills.json (where cc-switch & user manifests live)
    let mut global_manifest_skills = Vec::new();
    parse_skills_manifest_recursive(
        &agy_global_skills_json_path_at(home),
        "global",
        home,
        proj_dir,
        0,
        &mut skills_manifests,
        &mut global_manifest_skills,
    );
    for s in global_manifest_skills {
        if seen_global.insert(s.dir_name.to_lowercase()) {
            global_skills.push(s);
        }
    }
    // Priority 2: Direct discovery dirs (~/.gemini/config/skills, ~/.gemini/skills).
    // Uses GlobalAiRegistry cached index; detects shadow copies without redundant disk reads!
    for (dir, src_label, prov) in [
        (
            home.join(".gemini").join("config").join("skills"),
            "global_config",
            "~/.gemini/config/skills",
        ),
        (
            home.join(".gemini").join("skills"),
            "global_gemini",
            "~/.gemini/skills",
        ),
    ] {
        let cached = crate::ai_registry::scan_skills_dir_cached(&dir);
        for m in cached.iter() {
            let key_low = m.dir_name.to_lowercase();
            if seen_global.insert(key_low.clone()) {
                global_skills.push(m.to_skill_item_info("global", src_label, Some(prov)));
            } else {
                skill_shadow_map
                    .entry(key_low)
                    .or_default()
                    .push(format!("{prov}/{}", m.dir_name));
            }
        }
    }
    global_skills.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));

    // --- MCPs (Effective project plugin bundle + Global + Legacy detection + Other plugins) ---
    let plugin_overrides = read_config_json_plugin_overrides(home);
    let project_mcp_plugin_enabled = plugin_overrides
        .get(AGY_PROJECT_MCP_PLUGIN_NAME)
        .copied()
        .unwrap_or(true);
    let project_mcp_path = agy_project_mcp_config_path(project_path);
    let legacy_project_mcp_path = agy_legacy_project_mcp_config_path(project_path);
    let global_mcp_path = agy_global_mcp_config_path_at(home);

    let project_mcp_details = read_mcp_details_from_file(
        &project_mcp_path,
        "project",
        Some(AGY_PROJECT_MCP_PLUGIN_NAME),
    );
    let global_mcp_details = read_mcp_details_from_file(&global_mcp_path, "global", None);
    let legacy_project_mcps = read_mcp_details_from_file(&legacy_project_mcp_path, "legacy", None);
    let legacy_project_mcp_count = legacy_project_mcps.len();
    let legacy_path_opt = if legacy_project_mcp_count > 0 {
        Some(normalize_display_path(
            &legacy_project_mcp_path.to_string_lossy(),
        ))
    } else {
        None
    };

    let project_mcp_servers = details_to_mcp_views(&project_mcp_details);
    let global_mcp_servers = details_to_mcp_views(&global_mcp_details);

    // --- Plugins & Rules & Hooks ---
    let (plugins, plugin_mcp_details) = collect_all_agy_plugins(home, proj_dir, &plugin_overrides);
    let rules = collect_rule_files(proj_dir, home);
    let mut hooks = read_hooks_from_file(&proj_dir.join(".agents").join("hooks.json"), "project");
    hooks.extend(read_hooks_from_file(
        &agy_global_hooks_json_path_at(home),
        "global",
    ));

    // --- Behavior & Trust Snapshot ---
    let behavior = AgyBehaviorSnapshot {
        is_trusted_workspace: is_project_trusted_in_agy_at(home, project_path),
        global_permission_allows: read_global_permission_allows(home),
        default_model: settings
            .map(|s| s.agy_default_model.clone())
            .unwrap_or_default(),
        default_mode: settings
            .map(|s| s.agy_default_mode.clone())
            .unwrap_or_else(|| "auto".to_string()),
        default_effort: settings
            .map(|s| s.agy_default_effort.clone())
            .unwrap_or_default(),
        config_json_path: normalize_display_path(
            &agy_global_config_json_path_at(home).to_string_lossy(),
        ),
        cli_settings_path: normalize_display_path(
            &agy_cli_settings_path_at(home).to_string_lossy(),
        ),
    };

    // --- Context Budget ---
    let rules_tokens: usize = rules.iter().map(|r| r.estimated_tokens).sum();
    let proj_skill_names: HashSet<String> = project_skills
        .iter()
        .filter(|s| s.effective_mode == "on")
        .map(|s| s.dir_name.to_lowercase())
        .collect();
    let active_proj_skills = project_skills
        .iter()
        .filter(|s| s.effective_mode == "on")
        .collect::<Vec<_>>();
    let active_global_skills = global_skills
        .iter()
        .filter(|s| s.effective_mode == "on" && !proj_skill_names.contains(&s.dir_name.to_lowercase()))
        .collect::<Vec<_>>();
    let excluded_skills_count = global_skills
        .iter()
        .filter(|s| s.effective_mode == "off")
        .count()
        + project_skills
            .iter()
            .filter(|s| s.effective_mode == "off")
            .count();
    let active_skills_count = active_proj_skills.len() + active_global_skills.len();
    let skills_tokens: usize = active_proj_skills
        .iter()
        .chain(active_global_skills.iter())
        .map(|s| s.estimated_always_on_tokens as usize)
        .sum();
    let active_proj_mcps: Vec<&AgyMcpServerDetail> = if project_mcp_plugin_enabled {
        project_mcp_details.iter().filter(|m| m.enabled).collect()
    } else {
        Vec::new()
    };
    let active_global_mcps: Vec<&AgyMcpServerDetail> =
        global_mcp_details.iter().filter(|m| m.enabled).collect();
    let active_plugin_mcps: Vec<&AgyMcpServerDetail> =
        plugin_mcp_details.iter().filter(|m| m.enabled).collect();
    let active_mcp_count =
        active_proj_mcps.len() + active_global_mcps.len() + active_plugin_mcps.len();
    let mcp_tokens: usize = active_proj_mcps
        .iter()
        .chain(active_global_mcps.iter())
        .chain(active_plugin_mcps.iter())
        .map(|m| m.estimated_tokens)
        .sum();

    let context_budget = AgyContextBudget {
        rules_tokens,
        rules_budget_limit: AGY_RULES_TOKEN_BUDGET,
        active_skills_count,
        excluded_skills_count,
        skills_tokens,
        active_mcp_count,
        mcp_tokens,
        total_tokens: rules_tokens + skills_tokens + mcp_tokens,
    };

    // --- Syncable Claude Skills & MCPs ---
    let claude_skills_count = scan_skills_in_dir(
        &proj_dir.join(".claude").join("skills"),
        "claude",
        "claude",
        None,
    )
    .len();
    let agy_proj_names: HashSet<String> = project_mcp_details
        .iter()
        .map(|m| m.name.to_lowercase())
        .collect();
    let agy_global_names: HashSet<String> = global_mcp_details
        .iter()
        .map(|m| m.name.to_lowercase())
        .collect();
    let claude_syncable_mcps =
        build_syncable_claude_mcps_at(home, project_path, &agy_proj_names, &agy_global_names);
    let claude_syncable_mcp_count = claude_syncable_mcps
        .iter()
        .filter(|m| m.supported_by_agy && m.source_scope != "global")
        .count();

    // --- Dormant cc-switch.db MCP Pool (31+ local MCPs not yet configured in AGY) ---
    let dormant_cc_switch_mcps =
        build_dormant_cc_switch_mcps_for_agy_at(home, &agy_proj_names, &agy_global_names);
    let project_mcp_git_excluded = is_agy_git_excluded(
        proj_dir,
        &format!(".agents/plugins/{AGY_PROJECT_MCP_PLUGIN_NAME}/"),
    );

    ProjectAgyProfile {
        project_path: project_path.to_string(),
        cli_status: get_agy_cli_status(),
        has_gemini_md,
        has_agents_md,
        has_agents_dir,
        has_claude_md,
        project_skills,
        global_skills,
        skills_manifests,
        skill_shadow_map,
        project_mcp_servers,
        global_mcp_servers,
        project_mcp_details,
        global_mcp_details,
        plugin_mcp_details,
        dormant_cc_switch_mcps,
        legacy_project_mcp_count,
        legacy_project_mcp_path: legacy_path_opt,
        project_mcp_plugin_path: normalize_display_path(&project_mcp_path.to_string_lossy()),
        project_mcp_plugin_enabled,
        project_mcp_git_excluded,
        rules,
        plugins,
        hooks,
        behavior,
        context_budget,
        claude_syncable_skills_count: claude_skills_count,
        claude_syncable_mcp_count,
        claude_syncable_mcps,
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
        "gemini_md_link_claude" => (
            proj_dir.join("GEMINI.md"),
            "# GEMINI.md\n\n<!-- 自动引用项目根目录 CLAUDE.md，避免双份维护 -->\n\n@[CLAUDE.md](./CLAUDE.md)\n".to_string(),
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
    crate::ai_registry::invalidate_skill_dir_caches();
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
    fs::remove_dir_all(&target).map_err(|e| format!("移除 Skill 失败: {e}"))?;
    crate::ai_registry::invalidate_skill_dir_caches();
    Ok(())
}

pub fn toggle_agy_global_skill_exclude_at(
    home: &Path,
    dir_name: &str,
    exclude_it: bool,
) -> Result<String, String> {
    let clean = dir_name.trim();
    if clean.is_empty() || clean.contains('/') || clean.contains('\\') {
        return Err("无效的 Skill 目录名".to_string());
    }
    let manifest_path = agy_global_skills_json_path_at(home);
    if !manifest_path.is_file() {
        return Err("未找到 ~/.gemini/config/skills.json，无法写入全局 exclude 规则".to_string());
    }
    let raw = fs::read_to_string(&manifest_path)
        .map_err(|e| format!("读取 skills.json 失败: {e}"))?;
    let mut root: Value =
        serde_json::from_str(&raw).map_err(|e| format!("skills.json 格式无效: {e}"))?;
    let entries = root
        .get_mut("entries")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| "skills.json 中缺少 entries 数组".to_string())?;
    if entries.is_empty() {
        return Err("skills.json 中没有已配置的 skills 目录条目".to_string());
    }

    let base_dir = manifest_path.parent().unwrap_or(home);
    let exact_pat = escape_exact_agy_pattern(clean);

    // Find entry whose directory contains this skill (fallback to first entry)
    let mut target_idx = 0usize;
    for (idx, item) in entries.iter().enumerate() {
        if let Some(p_str) = item.get("path").and_then(Value::as_str) {
            let resolved = resolve_manifest_path(p_str, base_dir, home, home);
            if resolved.join(clean).join("SKILL.md").is_file() {
                target_idx = idx;
                break;
            }
        }
    }

    let entry_obj = entries[target_idx]
        .as_object_mut()
        .ok_or_else(|| "skills.json entry 不是有效对象".to_string())?;

    if exclude_it {
        let arr = entry_obj
            .entry("exclude".to_string())
            .or_insert_with(|| Value::Array(Vec::new()))
            .as_array_mut()
            .ok_or_else(|| "exclude 字段不是数组".to_string())?;
        let already = arr.iter().any(|v| {
            v.as_str()
                .map(|s| s == exact_pat || s == clean)
                .unwrap_or(false)
        });
        if !already {
            arr.push(Value::String(exact_pat));
        }
        write_json_atomically_with_backup(&manifest_path, &root, ".ai-pm.bak")?;
        Ok(format!("已在全局 skills.json 中屏蔽 {clean}"))
    } else {
        let mut removed = false;
        let mut remaining_blocker: Option<String> = None;
        if let Some(arr) = entry_obj.get_mut("exclude").and_then(Value::as_array_mut) {
            let before = arr.len();
            arr.retain(|v| {
                let Some(s) = v.as_str() else {
                    return true;
                };
                s != exact_pat && s != clean
            });
            if arr.len() < before {
                removed = true;
            }
            for v in arr.iter() {
                if let Some(s) = v.as_str() {
                    if matches_agy_pattern(s, clean) {
                        remaining_blocker = Some(s.to_string());
                        break;
                    }
                }
            }
            if arr.is_empty() {
                entry_obj.remove("exclude");
            }
        }
        if removed {
            write_json_atomically_with_backup(&manifest_path, &root, ".ai-pm.bak")?;
        }
        if let Some(pat) = remaining_blocker {
            return Err(format!(
                "该 Skill 仍被通配正则「{pat}」匹配屏蔽，请直接编辑 skills.json 中的该规则"
            ));
        }
        Ok(format!("已在全局 skills.json 中恢复启用 {clean}"))
    }
}

pub fn add_agy_skills_manifest_entry_at(
    home: &Path,
    project_path: &str,
    scope: &str,
    dir_path: &str,
) -> Result<String, String> {
    let clean_path = dir_path.trim();
    if clean_path.is_empty() {
        return Err("技能目录路径不能为空".to_string());
    }
    let manifest_path = if scope == "global" {
        agy_global_skills_json_path_at(home)
    } else {
        let proj = Path::new(project_path);
        if !proj.is_dir() {
            return Err("项目目录不存在".to_string());
        }
        proj.join(".agents").join("skills.json")
    };
    let mut root: Value = if manifest_path.is_file() {
        let raw = fs::read_to_string(&manifest_path)
            .map_err(|e| format!("读取 skills.json 失败: {e}"))?;
        if raw.trim().is_empty() {
            Value::Object(Map::new())
        } else {
            serde_json::from_str(&raw).map_err(|e| format!("skills.json 格式无效: {e}"))?
        }
    } else {
        Value::Object(Map::new())
    };
    let root_obj = root
        .as_object_mut()
        .ok_or_else(|| "skills.json 根节点不是对象".to_string())?;
    let entries = root_obj
        .entry("entries".to_string())
        .or_insert_with(|| Value::Array(Vec::new()))
        .as_array_mut()
        .ok_or_else(|| "entries 字段不是数组".to_string())?;
    let normalized_new = clean_path.replace('\\', "/");
    let exists = entries.iter().any(|e| {
        e.get("path")
            .and_then(Value::as_str)
            .map(|p| p.replace('\\', "/").eq_ignore_ascii_case(&normalized_new))
            .unwrap_or(false)
    });
    if exists {
        return Err("该目录已在 skills.json 中挂载".to_string());
    }
    entries.push(serde_json::json!({ "path": normalized_new }));
    write_json_atomically_with_backup(&manifest_path, &root, ".ai-pm.bak")?;
    Ok(format!("已挂载技能目录：{normalized_new}"))
}

pub fn remove_agy_skills_manifest_entry_at(
    home: &Path,
    project_path: &str,
    scope: &str,
    dir_path: &str,
) -> Result<(), String> {
    let manifest_path = if scope == "global" {
        agy_global_skills_json_path_at(home)
    } else {
        Path::new(project_path).join(".agents").join("skills.json")
    };
    if !manifest_path.is_file() {
        return Ok(());
    }
    let raw = fs::read_to_string(&manifest_path).map_err(|e| format!("读取失败: {e}"))?;
    let mut root: Value = serde_json::from_str(&raw).map_err(|e| format!("JSON 无效: {e}"))?;
    let target = dir_path.trim().replace('\\', "/");
    if let Some(entries) = root.get_mut("entries").and_then(Value::as_array_mut) {
        entries.retain(|e| {
            e.get("path")
                .and_then(Value::as_str)
                .map(|p| !p.replace('\\', "/").eq_ignore_ascii_case(&target))
                .unwrap_or(true)
        });
    }
    write_json_atomically_with_backup(&manifest_path, &root, ".ai-pm.bak")
}

fn agy_mcp_file_for_scope(home: &Path, project_path: &str, scope: &str) -> Result<PathBuf, String> {
    match scope {
        "global" => Ok(agy_global_mcp_config_path_at(home)),
        "project" => {
            let proj = Path::new(project_path);
            if !proj.is_dir() {
                return Err("项目目录不存在".to_string());
            }
            Ok(agy_project_mcp_config_path(project_path))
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
    if scope == "project" {
        ensure_project_mcp_plugin_manifest(project_path)?;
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

    // Preserve existing env / headers / disabled flags when updating an existing entry
    // unless explicitly provided in config_json.
    let mut next_val = config_json.clone();
    if let (Some(old_obj), Some(new_obj)) = (
        servers_obj.get(clean_name).and_then(Value::as_object),
        next_val.as_object_mut(),
    ) {
        if !new_obj.contains_key("disabled") {
            if let Some(d) = old_obj.get("disabled") {
                new_obj.insert("disabled".to_string(), d.clone());
            }
        }
        for secret_key in ["env", "headers"] {
            match (
                old_obj.get(secret_key).and_then(Value::as_object),
                new_obj.get_mut(secret_key).and_then(Value::as_object_mut),
            ) {
                (Some(old_map), None) => {
                    new_obj.insert(secret_key.to_string(), Value::Object(old_map.clone()));
                }
                (Some(old_map), Some(new_map)) => {
                    for (k, v) in old_map {
                        new_map.entry(k.clone()).or_insert_with(|| v.clone());
                    }
                }
                _ => {}
            }
        }
    }

    servers_obj.insert(clean_name.to_string(), next_val);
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

pub fn migrate_legacy_agy_project_mcps_at(project_path: &str) -> Result<AgySyncReport, String> {
    let legacy_path = agy_legacy_project_mcp_config_path(project_path);
    if !legacy_path.is_file() {
        return Ok(AgySyncReport {
            synced_count: 0,
            skipped_count: 0,
            names: Vec::new(),
            message: "未发现旧版 .agents/mcp_config.json".to_string(),
        });
    }
    let raw = fs::read_to_string(&legacy_path)
        .map_err(|e| format!("读取旧版 .agents/mcp_config.json 失败: {e}"))?;
    let legacy_val: Value =
        serde_json::from_str(&raw).map_err(|e| format!("旧版 mcp_config.json 无效: {e}"))?;
    let Some(legacy_servers) = legacy_val.get("mcpServers").and_then(Value::as_object) else {
        return Ok(AgySyncReport {
            synced_count: 0,
            skipped_count: 0,
            names: Vec::new(),
            message: "旧版 .agents/mcp_config.json 中没有 mcpServers 条目".to_string(),
        });
    };

    ensure_project_mcp_plugin_manifest(project_path)?;
    let dst_path = agy_project_mcp_config_path(project_path);
    let mut dst_root: Value = if dst_path.is_file() {
        let r = fs::read_to_string(&dst_path).unwrap_or_default();
        serde_json::from_str(&r).unwrap_or_else(|_| Value::Object(Map::new()))
    } else {
        Value::Object(Map::new())
    };
    let dst_servers = dst_root
        .as_object_mut()
        .ok_or_else(|| "目标 mcp_config.json 不是对象".to_string())?
        .entry("mcpServers".to_string())
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or_else(|| "目标 mcpServers 不是对象".to_string())?;

    let mut synced = 0usize;
    let mut skipped = 0usize;
    let mut names = Vec::new();
    for (name, val) in legacy_servers {
        if dst_servers.contains_key(name) {
            skipped += 1;
            continue;
        }
        dst_servers.insert(name.clone(), val.clone());
        synced += 1;
        names.push(name.clone());
    }
    if synced > 0 || !dst_path.is_file() {
        write_json_atomically_with_backup(&dst_path, &dst_root, ".ai-pm.bak")?;
    }

    let backup_path = Path::new(project_path)
        .join(".agents")
        .join("mcp_config.json.migrated.bak");
    let _ = fs::remove_file(&backup_path);
    fs::rename(&legacy_path, &backup_path)
        .map_err(|e| format!("归档旧版 .agents/mcp_config.json 失败: {e}"))?;

    Ok(AgySyncReport {
        synced_count: synced,
        skipped_count: skipped,
        names,
        message: format!(
            "已迁移 {synced} 个项目 MCP 到有效插件包 .agents/plugins/{AGY_PROJECT_MCP_PLUGIN_NAME}/（旧文件已备份为 .migrated.bak）"
        ),
    })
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
    if synced > 0 {
        crate::ai_registry::invalidate_skill_dir_caches();
    }
    Ok(AgySyncReport {
        synced_count: synced,
        skipped_count: skipped,
        names,
        message: format!("已同步 {synced} 个 Skill 到 .agents/skills（跳过已存在 {skipped} 个）"),
    })
}

fn sanitize_claude_mcp_to_agy_entry(val: &Value) -> Result<Value, String> {
    let Some(obj) = val.as_object() else {
        return Err("配置不是有效对象".to_string());
    };
    let explicit_type = obj.get("type").and_then(Value::as_str).unwrap_or("");
    if explicit_type.eq_ignore_ascii_case("sse") {
        return Err("Antigravity 不支持旧版 HTTP+SSE 协议".to_string());
    }
    let mut clean = Map::new();
    if let Some(cmd) = obj.get("command").and_then(Value::as_str) {
        clean.insert("command".to_string(), Value::String(cmd.to_string()));
        if let Some(args) = obj.get("args") {
            clean.insert("args".to_string(), args.clone());
        }
        if let Some(env) = obj.get("env") {
            clean.insert("env".to_string(), env.clone());
        }
    } else if let Some(u) = obj
        .get("url")
        .or_else(|| obj.get("serverUrl"))
        .and_then(Value::as_str)
    {
        clean.insert("url".to_string(), Value::String(u.to_string()));
        if let Some(headers) = obj.get("headers") {
            clean.insert("headers".to_string(), headers.clone());
        }
    } else {
        return Err("缺少 command 或 url 字段".to_string());
    }
    Ok(Value::Object(clean))
}

pub fn sync_selected_claude_mcps_to_agy_at(
    home: &Path,
    project_path: &str,
    target_scope: &str,
    selections: &[AgyMcpSyncSelection],
    overwrite_existing: bool,
) -> Result<AgySyncReport, String> {
    if selections.is_empty() {
        return Ok(AgySyncReport {
            synced_count: 0,
            skipped_count: 0,
            names: Vec::new(),
            message: "未选择任何要同步的 MCP 服务".to_string(),
        });
    }
    if target_scope == "project" {
        ensure_project_mcp_plugin_manifest(project_path)?;
    }

    // Load Claude source maps lazily
    let proj_mcp_json: Map<String, Value> = fs::read_to_string(Path::new(project_path).join(".mcp.json"))
        .ok()
        .and_then(|r| serde_json::from_str::<Value>(&r).ok())
        .and_then(|v| v.get("mcpServers").and_then(Value::as_object).cloned())
        .unwrap_or_default();
    let claude_root_val: Value = fs::read_to_string(home.join(".claude.json"))
        .ok()
        .and_then(|r| serde_json::from_str::<Value>(&r).ok())
        .unwrap_or(Value::Null);
    let proj_local_mcps =
        read_claude_project_local_mcps(&claude_root_val, project_path).unwrap_or_default();
    let global_mcps = claude_root_val
        .get("mcpServers")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    let dst_path = agy_mcp_file_for_scope(home, project_path, target_scope)?;
    let mut dst_root: Value = if dst_path.is_file() {
        let r = fs::read_to_string(&dst_path).unwrap_or_default();
        serde_json::from_str(&r).unwrap_or_else(|_| Value::Object(Map::new()))
    } else {
        Value::Object(Map::new())
    };
    let dst_servers = dst_root
        .as_object_mut()
        .ok_or_else(|| "目标 mcp_config.json 不是对象".to_string())?
        .entry("mcpServers".to_string())
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or_else(|| "目标 mcpServers 不是对象".to_string())?;

    let mut synced = 0usize;
    let mut skipped = 0usize;
    let mut sse_skipped = 0usize;
    let mut names = Vec::new();

    for sel in selections {
        let src_map = match sel.source_scope.as_str() {
            "project_mcp_json" => &proj_mcp_json,
            "project_local" => &proj_local_mcps,
            "global" => &global_mcps,
            _ => {
                skipped += 1;
                continue;
            }
        };
        let Some(raw_entry) = src_map.get(&sel.name) else {
            skipped += 1;
            continue;
        };
        if !overwrite_existing && dst_servers.contains_key(&sel.name) {
            skipped += 1;
            continue;
        }
        match sanitize_claude_mcp_to_agy_entry(raw_entry) {
            Ok(clean) => {
                dst_servers.insert(sel.name.clone(), clean);
                synced += 1;
                names.push(sel.name.clone());
            }
            Err(reason) => {
                if reason.contains("SSE") {
                    sse_skipped += 1;
                }
                skipped += 1;
            }
        }
    }

    if synced > 0 {
        write_json_atomically_with_backup(&dst_path, &dst_root, ".ai-pm.bak")?;
    }

    let target_label = if target_scope == "project" {
        format!("项目插件包 (.agents/plugins/{AGY_PROJECT_MCP_PLUGIN_NAME})")
    } else {
        "全局 (~/.gemini/config/mcp_config.json)".to_string()
    };
    let sse_note = if sse_skipped > 0 {
        format!("，其中 {sse_skipped} 个旧版 SSE 服务不兼容已跳过")
    } else {
        String::new()
    };

    Ok(AgySyncReport {
        synced_count: synced,
        skipped_count: skipped,
        names,
        message: format!(
            "已同步 {synced} 个 MCP 到{target_label}（跳过 {skipped} 个{sse_note}）"
        ),
    })
}

pub fn sync_claude_mcps_to_agy_at(
    home: &Path,
    project_path: &str,
    scope: &str,
) -> Result<AgySyncReport, String> {
    let agy_empty = HashSet::new();
    let all = build_syncable_claude_mcps_at(home, project_path, &agy_empty, &agy_empty);
    let selections: Vec<AgyMcpSyncSelection> = all
        .into_iter()
        .filter(|m| {
            if scope == "global" {
                m.source_scope == "global"
            } else {
                m.source_scope != "global"
            }
        })
        .map(|m| AgyMcpSyncSelection {
            name: m.name,
            source_scope: m.source_scope,
        })
        .collect();
    if selections.is_empty() {
        return Ok(AgySyncReport {
            synced_count: 0,
            skipped_count: 0,
            names: Vec::new(),
            message: if scope == "global" {
                "~/.claude.json 中没有可同步的全局 MCP 服务".to_string()
            } else {
                "当前项目在 .mcp.json 和 ~/.claude.json 中都没有可同步的 MCP 服务".to_string()
            },
        });
    }
    sync_selected_claude_mcps_to_agy_at(home, project_path, scope, &selections, false)
}

pub fn toggle_agy_plugin_config_at(
    home: &Path,
    plugin_name: &str,
    enabled: bool,
) -> Result<String, String> {
    let clean = plugin_name.trim();
    if clean.is_empty() {
        return Err("插件名称不能为空".to_string());
    }
    let cfg_path = agy_global_config_json_path_at(home);
    let mut root: Value = if cfg_path.is_file() {
        let raw = fs::read_to_string(&cfg_path)
            .map_err(|e| format!("读取 ~/.gemini/config/config.json 失败: {e}"))?;
        if raw.trim().is_empty() {
            Value::Object(Map::new())
        } else {
            serde_json::from_str(&raw).map_err(|e| format!("config.json 格式无效: {e}"))?
        }
    } else {
        Value::Object(Map::new())
    };
    let root_obj = root
        .as_object_mut()
        .ok_or_else(|| "config.json 根节点不是对象".to_string())?;
    let plugins_obj = root_obj
        .entry("plugins".to_string())
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or_else(|| "config.json 中 plugins 字段不是对象".to_string())?;
    let entry = plugins_obj
        .entry(clean.to_string())
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or_else(|| format!("插件 {clean} 配置不是对象"))?;
    entry.insert("enabled".to_string(), Value::Bool(enabled));
    write_json_atomically_with_backup(&cfg_path, &root, ".ai-pm.bak")?;
    Ok(format!(
        "已{}插件 {clean}（写入 ~/.gemini/config/config.json）",
        if enabled { "启用" } else { "禁用" }
    ))
}

fn agy_hooks_file_for_scope(
    home: &Path,
    project_path: &str,
    scope: &str,
) -> Result<PathBuf, String> {
    match scope {
        "global" => Ok(agy_global_hooks_json_path_at(home)),
        "project" => {
            let proj = Path::new(project_path);
            if !proj.is_dir() {
                return Err("项目目录不存在".to_string());
            }
            Ok(proj.join(".agents").join("hooks.json"))
        }
        other => Err(format!("不支持的 Hook 作用域: {other}")),
    }
}

pub fn toggle_agy_hook_at(
    home: &Path,
    project_path: &str,
    scope: &str,
    hook_name: &str,
    enabled: bool,
) -> Result<(), String> {
    let path = agy_hooks_file_for_scope(home, project_path, scope)?;
    if !path.is_file() {
        return Err("hooks.json 不存在".to_string());
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("读取 hooks.json 失败: {e}"))?;
    let mut root: Value =
        serde_json::from_str(&raw).map_err(|e| format!("hooks.json 格式无效: {e}"))?;
    let entry = root
        .as_object_mut()
        .and_then(|m| m.get_mut(hook_name.trim()))
        .and_then(Value::as_object_mut)
        .ok_or_else(|| format!("未找到 Hook: {hook_name}"))?;
    if enabled {
        entry.remove("enabled");
    } else {
        entry.insert("enabled".to_string(), Value::Bool(false));
    }
    write_json_atomically_with_backup(&path, &root, ".ai-pm.bak")
}

pub fn create_agy_hook_template_at(
    home: &Path,
    project_path: &str,
    scope: &str,
    hook_name: &str,
    template: &str,
) -> Result<String, String> {
    let clean: String = hook_name
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if clean.is_empty() {
        return Err("Hook 名称仅支持字母、数字、连字符和下划线".to_string());
    }
    let path = agy_hooks_file_for_scope(home, project_path, scope)?;
    let mut root: Value = if path.is_file() {
        let raw = fs::read_to_string(&path).map_err(|e| format!("读取 hooks.json 失败: {e}"))?;
        if raw.trim().is_empty() {
            Value::Object(Map::new())
        } else {
            serde_json::from_str(&raw).map_err(|e| format!("hooks.json 格式无效: {e}"))?
        }
    } else {
        Value::Object(Map::new())
    };
    let root_obj = root
        .as_object_mut()
        .ok_or_else(|| "hooks.json 根节点不是对象".to_string())?;
    if root_obj.contains_key(&clean) {
        return Err(format!("Hook「{clean}」已存在"));
    }

    let spec = match template {
        "pre_cmd_guard" => serde_json::json!({
            "PreToolUse": [
                {
                    "matcher": "run_command",
                    "hooks": [
                        {
                            "type": "command",
                            "command": "echo {\"decision\":\"allow\"}",
                            "timeout": 15
                        }
                    ]
                }
            ]
        }),
        "post_edit_lint" => serde_json::json!({
            "PostToolUse": [
                {
                    "matcher": "edit_file|write_file",
                    "hooks": [
                        {
                            "type": "command",
                            "command": "echo {}",
                            "timeout": 30
                        }
                    ]
                }
            ]
        }),
        "session_context" => serde_json::json!({
            "SessionStart": [
                {
                    "type": "command",
                    "command": "echo {\"injectSteps\":[]}",
                    "timeout": 15
                }
            ]
        }),
        _ => serde_json::json!({
            "Stop": [
                {
                    "type": "command",
                    "command": "echo {}",
                    "timeout": 15
                }
            ]
        }),
    };
    root_obj.insert(clean.clone(), spec);
    write_json_atomically_with_backup(&path, &root, ".ai-pm.bak")?;
    Ok(normalize_display_path(&path.to_string_lossy()))
}

pub fn remove_agy_hook_at(
    home: &Path,
    project_path: &str,
    scope: &str,
    hook_name: &str,
) -> Result<(), String> {
    let path = agy_hooks_file_for_scope(home, project_path, scope)?;
    if !path.is_file() {
        return Ok(());
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("读取失败: {e}"))?;
    let mut root: Value = serde_json::from_str(&raw).map_err(|e| format!("JSON 无效: {e}"))?;
    if let Some(obj) = root.as_object_mut() {
        obj.remove(hook_name.trim());
    }
    write_json_atomically_with_backup(&path, &root, ".ai-pm.bak")
}

// ============================================================================
// Phase 2: AGY Ecosystem Discovery (cc-switch MCP Pool, Local Vaults,
//          Curated 1,244 Skills Cache, Online Install & 5 Plugin Marketplaces)
// ============================================================================

const AGY_GIT_EXCLUDE_START: &str = "# >>> ai-pm agy local";
const AGY_GIT_EXCLUDE_END: &str = "# <<< ai-pm agy local";

fn parse_agy_git_exclude(content: &str) -> (Vec<String>, Vec<String>, Vec<String>) {
    let mut before = Vec::new();
    let mut managed = Vec::new();
    let mut after = Vec::new();
    let mut state = 0u8;
    for line in content.lines() {
        let t = line.trim();
        if state == 0 && t == AGY_GIT_EXCLUDE_START {
            state = 1;
            continue;
        }
        if state == 1 && t == AGY_GIT_EXCLUDE_END {
            state = 2;
            continue;
        }
        match state {
            0 => before.push(line.to_string()),
            1 => {
                if !t.is_empty() {
                    managed.push(t.to_string());
                }
            }
            _ => after.push(line.to_string()),
        }
    }
    (before, managed, after)
}

pub fn is_agy_git_excluded(project_dir: &Path, rule: &str) -> bool {
    let Some(exclude_path) = crate::ai_discovery::resolve_git_info_exclude_path(project_dir) else {
        return false;
    };
    let Ok(raw) = fs::read_to_string(&exclude_path) else {
        return false;
    };
    let norm = rule.trim();
    raw.lines().any(|l| l.trim() == norm)
}

pub fn add_agy_git_exclude_rule(project_dir: &Path, rule: &str) -> Result<bool, String> {
    let Some(exclude_path) = crate::ai_discovery::resolve_git_info_exclude_path(project_dir) else {
        return Ok(false);
    };
    if let Some(parent) = exclude_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建 .git/info 目录失败: {e}"))?;
    }
    let raw = fs::read_to_string(&exclude_path).unwrap_or_default();
    let (before, mut managed, after) = parse_agy_git_exclude(&raw);
    let clean_rule = rule.trim().to_string();
    if !managed.iter().any(|l| l == &clean_rule) {
        managed.push(clean_rule);
        managed.sort();
        managed.dedup();
        let mut lines = before;
        if !lines.is_empty() && !lines.last().map(|s| s.is_empty()).unwrap_or(false) {
            lines.push(String::new());
        }
        lines.push(AGY_GIT_EXCLUDE_START.to_string());
        lines.extend(managed);
        lines.push(AGY_GIT_EXCLUDE_END.to_string());
        lines.extend(after);
        while lines.last().map(|s| s.is_empty()).unwrap_or(false) {
            lines.pop();
        }
        let mut out = lines.join("\n");
        if !out.is_empty() {
            out.push('\n');
        }
        fs::write(&exclude_path, out).map_err(|e| format!("写入 .git/info/exclude 失败: {e}"))?;
    }
    Ok(true)
}

fn build_dormant_cc_switch_mcps_for_agy_at(
    home: &Path,
    agy_proj_names: &HashSet<String>,
    agy_global_names: &HashSet<String>,
) -> Vec<AgySyncableClaudeMcp> {
    let all = crate::ai_registry::get_cc_switch_mcps_cached(home);
    let mut out = Vec::new();
    for (name, val) in all.iter() {
        let key_lower = name.to_lowercase();
        let exists_proj = agy_proj_names.contains(&key_lower);
        let exists_global = agy_global_names.contains(&key_lower);
        if exists_proj || exists_global {
            continue;
        }
        let summary = summarize_mcp_entry(name, val, "cc_switch", true);
        let (supported_by_agy, unsupported_reason) = if summary.transport == "sse" {
            (
                false,
                Some(
                    "Antigravity 不支持旧版 HTTP+SSE 协议，请改用 Streamable HTTP 或通过 mcp-remote 桥接"
                        .to_string(),
                ),
            )
        } else if summary.transport == "unknown" {
            (
                false,
                Some("缺少 command 或 url 字段，无法转换为 AGY MCP 配置".to_string()),
            )
        } else {
            (true, None)
        };
        out.push(AgySyncableClaudeMcp {
            name: name.clone(),
            source_scope: "cc_switch".to_string(),
            transport: summary.transport,
            target_summary: summary.target_summary,
            group: summary.group,
            supported_by_agy,
            unsupported_reason,
            exists_in_agy_project: false,
            exists_in_agy_global: false,
            has_secrets: summary.has_credentials,
        });
    }
    out.sort_by(|a, b| {
        a.group
            .cmp(&b.group)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    out
}

pub fn enable_cc_switch_mcps_for_agy_at(
    home: &Path,
    project_path: &str,
    target_scope: &str,
    names: &[String],
) -> Result<AgySyncReport, String> {
    if names.is_empty() {
        return Ok(AgySyncReport {
            synced_count: 0,
            skipped_count: 0,
            names: Vec::new(),
            message: "未选择任何 cc-switch MCP 服务".to_string(),
        });
    }
    if target_scope == "project" {
        ensure_project_mcp_plugin_manifest(project_path)?;
    }
    let cc_map = crate::ai_registry::get_cc_switch_mcps_cached(home);
    let dst_path = agy_mcp_file_for_scope(home, project_path, target_scope)?;
    let mut dst_root: Value = if dst_path.is_file() {
        let r = fs::read_to_string(&dst_path).unwrap_or_default();
        serde_json::from_str(&r).unwrap_or_else(|_| Value::Object(Map::new()))
    } else {
        Value::Object(Map::new())
    };
    let dst_servers = dst_root
        .as_object_mut()
        .ok_or_else(|| "目标 mcp_config.json 不是对象".to_string())?
        .entry("mcpServers".to_string())
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or_else(|| "目标 mcpServers 不是对象".to_string())?;

    let mut synced = 0usize;
    let mut skipped = 0usize;
    let mut sse_skipped = 0usize;
    let mut any_secrets = false;
    let mut synced_names = Vec::new();

    for raw_name in names {
        let name = raw_name.trim();
        let Some(raw_cfg) = cc_map.get(name) else {
            skipped += 1;
            continue;
        };
        match sanitize_claude_mcp_to_agy_entry(raw_cfg) {
            Ok(clean) => {
                if clean
                    .get("env")
                    .and_then(Value::as_object)
                    .map(|m| !m.is_empty())
                    .unwrap_or(false)
                    || clean
                        .get("headers")
                        .and_then(Value::as_object)
                        .map(|m| !m.is_empty())
                        .unwrap_or(false)
                {
                    any_secrets = true;
                }
                dst_servers.insert(name.to_string(), clean);
                synced += 1;
                synced_names.push(name.to_string());
            }
            Err(reason) => {
                if reason.contains("SSE") {
                    sse_skipped += 1;
                }
                skipped += 1;
            }
        }
    }

    let mut git_excluded = false;
    if synced > 0 {
        write_json_atomically_with_backup(&dst_path, &dst_root, ".ai-pm.bak")?;
        if target_scope == "project" && any_secrets {
            let rule = format!(".agents/plugins/{AGY_PROJECT_MCP_PLUGIN_NAME}/");
            git_excluded = add_agy_git_exclude_rule(Path::new(project_path), &rule).unwrap_or(false);
        }
    }

    let target_label = if target_scope == "project" {
        format!("项目插件包 (.agents/plugins/{AGY_PROJECT_MCP_PLUGIN_NAME})")
    } else {
        "全局 (~/.gemini/config/mcp_config.json)".to_string()
    };
    let mut extras = Vec::new();
    if git_excluded {
        extras.push("含凭据已自动写入 .git/info/exclude 防泄漏".to_string());
    }
    if sse_skipped > 0 {
        extras.push(format!("{sse_skipped} 个旧版 SSE 不兼容已跳过"));
    }
    let extra_str = if extras.is_empty() {
        String::new()
    } else {
        format!("（{}）", extras.join("；"))
    };

    Ok(AgySyncReport {
        synced_count: synced,
        skipped_count: skipped,
        names: synced_names,
        message: format!("已从 cc-switch 启用 {synced} 个 MCP 到{target_label}{extra_str}"),
    })
}

pub fn list_agy_external_local_skills_at(
    home: &Path,
    project_path: &str,
    extra_dirs: &[String],
) -> Vec<ExternalLocalSkillItem> {
    let proj_dir = Path::new(project_path);
    let profile = inspect_project_agy_profile_at(home, project_path);
    let active_global_names: HashSet<String> = profile
        .global_skills
        .iter()
        .filter(|s| s.effective_mode == "on")
        .map(|s| s.dir_name.to_lowercase())
        .collect();
    let proj_names: HashSet<String> = profile
        .project_skills
        .iter()
        .map(|s| s.dir_name.to_lowercase())
        .collect();

    let mut roots: Vec<(PathBuf, String)> = Vec::new();
    let mut seen_roots: HashSet<String> = HashSet::new();
    for (dir, label) in [
        (home.join(".claude").join("skills"), "Claude (~/.claude/skills)"),
        (home.join(".codex").join("skills"), "Codex (~/.codex/skills)"),
        (home.join(".agents").join("skills"), "通用 (~/.agents/skills)"),
        (home.join(".cc-switch").join("skills"), "cc-switch (~/.cc-switch/skills)"),
        (home.join(".gemini").join("skills"), "Gemini (~/.gemini/skills)"),
    ] {
        if dir.is_dir() {
            let k = path_key(&dir.to_string_lossy());
            if seen_roots.insert(k) {
                roots.push((dir, label.to_string()));
            }
        }
    }
    for raw in extra_dirs {
        let t = raw.trim();
        if t.is_empty() {
            continue;
        }
        let pb = PathBuf::from(t);
        if pb.is_dir() {
            let k = path_key(t);
            if seen_roots.insert(k) {
                let label = pb
                    .file_name()
                    .and_then(|s| s.to_str())
                    .map(|s| format!("冷库 · {s}"))
                    .unwrap_or_else(|| t.to_string());
                roots.push((pb, label));
            }
        }
    }

    let mut out = Vec::new();
    let mut seen_dir_source: HashSet<String> = HashSet::new();
    for (root, source_label) in roots {
        let cached = crate::ai_registry::scan_skills_dir_cached(&root);
        let root_str = normalize_display_path(&root.to_string_lossy());
        for m in cached.iter() {
            let source_dir = Path::new(&m.entry_path)
                .parent()
                .map(|p| normalize_display_path(&p.to_string_lossy()))
                .unwrap_or_default();
            if !seen_dir_source.insert(path_key(&source_dir)) {
                continue;
            }
            let lower = m.dir_name.to_lowercase();
            out.push(ExternalLocalSkillItem {
                name: m.name.clone(),
                dir_name: m.dir_name.clone(),
                description: m.description.clone(),
                source_root: root_str.clone(),
                source_label: source_label.clone(),
                source_dir,
                entry_path: m.entry_path.clone(),
                auto_category: m.auto_category.clone(),
                estimated_always_on_tokens: m.estimated_on_tokens,
                in_global: active_global_names.contains(&lower),
                installed_in_project: proj_names.contains(&lower),
            });
        }
    }

    let _ = proj_dir;
    out.sort_by(|a, b| {
        a.in_global
            .cmp(&b.in_global)
            .then_with(|| a.installed_in_project.cmp(&b.installed_in_project))
            .then_with(|| a.dir_name.to_lowercase().cmp(&b.dir_name.to_lowercase()))
    });
    out
}

pub fn list_cc_switch_curated_skills_at(
    home: &Path,
    query: Option<&str>,
    repo_filter: Option<&str>,
    limit: usize,
) -> Vec<crate::ai_registry::CuratedSkillItem> {
    let all = crate::ai_registry::get_cc_switch_curated_skills_cached(home);
    let q = query.unwrap_or("").trim().to_lowercase();
    let rf = repo_filter.unwrap_or("").trim().to_lowercase();
    let cap = limit.clamp(1, 400);
    all.iter()
        .filter(|it| {
            if !rf.is_empty() && rf != "all" {
                let full_repo = format!("{}/{}", it.repo_owner, it.repo_name).to_lowercase();
                if full_repo != rf {
                    return false;
                }
            }
            if q.is_empty() {
                return true;
            }
            it.name.to_lowercase().contains(&q)
                || it.description.to_lowercase().contains(&q)
                || it.repo_name.to_lowercase().contains(&q)
                || it.repo_owner.to_lowercase().contains(&q)
        })
        .take(cap)
        .cloned()
        .collect()
}

pub fn install_local_skill_for_agy_at(
    home: &Path,
    project_path: &str,
    source_dir: &str,
    target_scope: &str,
    git_exclude: bool,
) -> Result<String, String> {
    let src = Path::new(source_dir);
    let src_dir = if src.is_file() {
        src.parent().ok_or_else(|| "无法解析源 Skill 目录".to_string())?
    } else if src.is_dir() {
        src
    } else {
        return Err("源 Skill 目录不存在".to_string());
    };
    if !src_dir.join("SKILL.md").is_file() {
        return Err("源目录缺少 SKILL.md".to_string());
    }
    let dir_name = src_dir
        .file_name()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.contains(".."))
        .ok_or_else(|| "无效的 Skill 目录名".to_string())?
        .to_string();

    let (dst_dir, excluded) = if target_scope == "global" {
        let dst = home
            .join(".gemini")
            .join("config")
            .join("skills")
            .join(&dir_name);
        if dst.exists() {
            return Err(format!("全局 ~/.gemini/config/skills 已存在同名 Skill：{dir_name}"));
        }
        copy_dir_recursive(src_dir, &dst)?;
        (dst, false)
    } else {
        let proj = Path::new(project_path);
        if !proj.is_dir() {
            return Err("项目目录不存在".to_string());
        }
        let dst = proj.join(".agents").join("skills").join(&dir_name);
        if dst.exists() {
            return Err(format!("项目 .agents/skills 已存在同名 Skill：{dir_name}"));
        }
        copy_dir_recursive(src_dir, &dst)?;
        let ex = if git_exclude {
            add_agy_git_exclude_rule(proj, &format!(".agents/skills/{dir_name}/")).unwrap_or(false)
        } else {
            false
        };
        (dst, ex)
    };

    crate::ai_registry::invalidate_skill_dir_caches();
    let _ = dst_dir;
    if target_scope == "global" {
        Ok(format!("已安装到反重力全局 ~/.gemini/config/skills/{dir_name}"))
    } else if excluded {
        Ok(format!(
            "已安装到项目 .agents/skills/{dir_name}（已自动写入 .git/info/exclude，不污染 Git）"
        ))
    } else {
        Ok(format!("已安装到项目 .agents/skills/{dir_name}"))
    }
}

pub fn install_online_skill_for_agy_at(
    home: &Path,
    project_path: &str,
    package_spec: &str,
    skill_name_hint: Option<&str>,
    target_scope: &str,
    git_exclude: bool,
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
    if target_scope != "global" && !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }

    let staging = std::env::temp_dir().join(format!("ai-pm-agy-skill-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&staging).map_err(|e| format!("创建隔离暂存目录失败: {e}"))?;

    let (repo_part, explicit_skill) = match spec.split_once('@') {
        Some((r, s)) if !r.is_empty() && !s.is_empty() => (r, Some(s)),
        _ => (spec, skill_name_hint.map(str::trim).filter(|s| !s.is_empty())),
    };

    let mut cmd = {
        #[cfg(windows)]
        {
            let mut c = Command::new("cmd");
            c.args(["/C", "npx", "--yes", "skills", "add", repo_part]);
            c.creation_flags(CREATE_NO_WINDOW);
            c
        }
        #[cfg(not(windows))]
        {
            let mut c = Command::new("npx");
            c.args(["--yes", "skills", "add", repo_part]);
            c
        }
    };
    if let Some(sk) = explicit_skill {
        cmd.args(["--skill", sk]);
    }
    cmd.args(["-a", "claude-code", "-y"]);
    cmd.current_dir(&staging);

    let result = (|| -> Result<String, String> {
        let output = cmd
            .output()
            .map_err(|e| format!("执行 npx skills add 失败（请确认 Node.js 可用）: {e}"))?;
        if !output.status.success() {
            let stderr = crate::ai_discovery::strip_ansi_codes(&String::from_utf8_lossy(&output.stderr));
            let stdout = crate::ai_discovery::strip_ansi_codes(&String::from_utf8_lossy(&output.stdout));
            let detail = if !stderr.trim().is_empty() {
                stderr.trim().to_string()
            } else {
                stdout.trim().to_string()
            };
            return Err(format!("拉取在线 Skill 失败：{detail}"));
        }

        let mut extracted = Vec::new();
        let mut seen = HashSet::new();
        for rel in [".claude/skills", ".agents/skills"] {
            let root = staging.join(rel);
            let Ok(entries) = fs::read_dir(&root) else {
                continue;
            };
            for entry in entries.flatten() {
                let p = entry.path();
                if p.join("SKILL.md").is_file() {
                    if let Some(n) = p.file_name().and_then(|s| s.to_str()) {
                        if seen.insert(n.to_lowercase()) {
                            extracted.push(p);
                        }
                    }
                }
            }
        }
        if extracted.is_empty() {
            return Err("拉取完成但未在暂存目录检测到有效的 SKILL.md".to_string());
        }

        let mut installed = Vec::new();
        for src_dir in extracted {
            let msg = install_local_skill_for_agy_at(
                home,
                project_path,
                &src_dir.to_string_lossy(),
                target_scope,
                git_exclude,
            )?;
            installed.push(msg);
        }
        Ok(installed.join("；"))
    })();

    let _ = fs::remove_dir_all(&staging);
    result
}

fn resolve_marketplace_plugin_local_dir(mp_dir: &Path, source_val: Option<&Value>) -> Option<PathBuf> {
    let raw_rel = match source_val {
        Some(Value::String(s)) => s.trim(),
        _ => return None,
    };
    if raw_rel.is_empty() || raw_rel.contains("..") {
        return None;
    }
    let cleaned = raw_rel.trim_start_matches("./").trim_start_matches(".\\");
    let candidate = if cleaned.is_empty() || cleaned == "." {
        mp_dir.to_path_buf()
    } else {
        mp_dir.join(cleaned)
    };
    if !candidate.is_dir() {
        return None;
    }
    let canon_root = fs::canonicalize(mp_dir).ok()?;
    let canon_cand = fs::canonicalize(&candidate).ok()?;
    if !canon_cand.starts_with(&canon_root) {
        return None;
    }
    Some(canon_cand)
}

pub fn list_agy_marketplace_plugins_at(home: &Path) -> Vec<AgyMarketplacePluginItem> {
    let home_claude = home.join(".claude");
    let mp_root = home_claude.join("plugins").join("marketplaces");
    let Ok(entries) = fs::read_dir(&mp_root) else {
        return Vec::new();
    };
    let catalog_stats = crate::ai_registry::get_plugin_catalog_stats_cached(&home_claude);

    // Collect installed AGY plugin names directly from `~/.gemini/config/plugins/`
    let mut installed_agy: HashSet<String> = HashSet::new();
    if let Ok(p_entries) = fs::read_dir(home.join(".gemini").join("config").join("plugins")) {
        for e in p_entries.flatten() {
            if e.path().is_dir() {
                if let Some(n) = e.file_name().to_str() {
                    installed_agy.insert(n.to_lowercase());
                }
            }
        }
    }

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
        let Ok(raw) = fs::read_to_string(&manifest_path) else {
            continue;
        };
        let Ok(manifest) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let Some(plugins_arr) = manifest.get("plugins").and_then(Value::as_array) else {
            continue;
        };
        let is_official = mp_name == "claude-plugins-official";
        for item in plugins_arr {
            let Some(obj) = item.as_object() else {
                continue;
            };
            let Some(name) = obj.get("name").and_then(Value::as_str).map(str::trim) else {
                continue;
            };
            if name.is_empty() {
                continue;
            }
            let id = format!("{name}@{mp_name}");
            if !seen_ids.insert(id.clone()) {
                continue;
            }
            let description: String = obj
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .chars()
                .take(220)
                .collect();
            let author = obj.get("author").and_then(|v| {
                v.as_str().map(ToString::to_string).or_else(|| {
                    v.as_object()
                        .and_then(|a| a.get("name"))
                        .and_then(Value::as_str)
                        .map(ToString::to_string)
                })
            });
            let version = obj
                .get("version")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let local_dir = resolve_marketplace_plugin_local_dir(&mp_dir, obj.get("source"));
            let stats = catalog_stats.get(&id);
            out.push(AgyMarketplacePluginItem {
                id,
                name: name.to_string(),
                marketplace: mp_name.to_string(),
                description,
                author,
                version,
                is_official,
                installed_in_agy: installed_agy.contains(&name.to_lowercase()),
                local_install_supported: local_dir.is_some(),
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
        a.installed_in_agy
            .cmp(&b.installed_in_agy)
            .then_with(|| b.local_install_supported.cmp(&a.local_install_supported))
            .then_with(|| b.is_official.cmp(&a.is_official))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    out
}

pub fn install_agy_marketplace_plugin_at(
    home: &Path,
    marketplace: &str,
    plugin_name: &str,
) -> Result<String, String> {
    let mp_clean = marketplace.trim();
    let pn_clean = plugin_name.trim();
    if mp_clean.is_empty()
        || pn_clean.is_empty()
        || mp_clean.contains("..")
        || mp_clean.contains('/')
        || mp_clean.contains('\\')
    {
        return Err("无效的市场或插件名称".to_string());
    }
    let mp_dir = home
        .join(".claude")
        .join("plugins")
        .join("marketplaces")
        .join(mp_clean);
    let manifest_path = mp_dir.join(".claude-plugin").join("marketplace.json");
    let raw = fs::read_to_string(&manifest_path)
        .map_err(|e| format!("无法读取市场清单 {mp_clean}: {e}"))?;
    let manifest: Value =
        serde_json::from_str(&raw).map_err(|e| format!("市场清单 JSON 无效: {e}"))?;
    let plugin_obj = manifest
        .get("plugins")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter()
                .find(|p| p.get("name").and_then(Value::as_str) == Some(pn_clean))
        })
        .ok_or_else(|| format!("市场 {mp_clean} 中未找到插件 {pn_clean}"))?;

    let target_arg = if let Some(local_dir) =
        resolve_marketplace_plugin_local_dir(&mp_dir, plugin_obj.get("source"))
    {
        let s = local_dir.to_string_lossy().to_string();
        s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
    } else {
        format!("{pn_clean}@{mp_clean}")
    };

    run_agy_plugin_action("install", Some(&target_arg))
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
        assert!(proj
            .join(".agents")
            .join("plugins")
            .join("project-mcps")
            .join("plugin.json")
            .is_file());
        let cfg: Value = serde_json::from_str(
            &fs::read_to_string(
                proj.join(".agents")
                    .join("plugins")
                    .join("project-mcps")
                    .join("mcp_config.json"),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(cfg["mcpServers"]["demo"]["command"], "node");
        assert!(cfg["mcpServers"]["demo"].get("claudeOnly").is_none());
    }

    #[test]
    fn test_agy_skills_json_exclude_and_legacy_mcp_migration_and_hooks() {
        let tmp = tempdir().unwrap();
        let home = tmp.path().join("home");
        let proj = tmp.path().join("proj");
        let shared_skills = tmp.path().join("shared-skills");
        fs::create_dir_all(shared_skills.join("good-skill")).unwrap();
        fs::create_dir_all(shared_skills.join("foo-workspace")).unwrap();
        fs::write(
            shared_skills.join("good-skill").join("SKILL.md"),
            "---\nname: good-skill\ndescription: A helpful skill\n---\nbody\n",
        )
        .unwrap();
        fs::write(
            shared_skills.join("foo-workspace").join("SKILL.md"),
            "---\nname: foo-workspace\ndescription: Workspace eval\n---\nbody\n",
        )
        .unwrap();

        let cfg_dir = home.join(".gemini").join("config");
        fs::create_dir_all(&cfg_dir).unwrap();
        fs::write(
            cfg_dir.join("skills.json"),
            serde_json::json!({
                "entries": [{
                    "path": shared_skills.to_string_lossy().replace('\\', "/"),
                    "exclude": [".*-workspace$"]
                }]
            })
            .to_string(),
        )
        .unwrap();

        // Legacy ineffective .agents/mcp_config.json
        fs::create_dir_all(proj.join(".agents")).unwrap();
        fs::write(
            proj.join(".agents").join("mcp_config.json"),
            r#"{"mcpServers":{"legacy-one":{"command":"node","args":["a.js"]}}}"#,
        )
        .unwrap();

        let prof = inspect_project_agy_profile_at(&home, &proj.to_string_lossy());
        assert_eq!(prof.legacy_project_mcp_count, 1);
        assert_eq!(prof.global_skills.len(), 2);
        let good = prof.global_skills.iter().find(|s| s.dir_name == "good-skill").unwrap();
        let ws = prof.global_skills.iter().find(|s| s.dir_name == "foo-workspace").unwrap();
        assert_eq!(good.effective_mode, "on");
        assert_eq!(ws.effective_mode, "off");

        // Toggle global exclude on good-skill
        toggle_agy_global_skill_exclude_at(&home, "good-skill", true).unwrap();
        let prof2 = inspect_project_agy_profile_at(&home, &proj.to_string_lossy());
        let good2 = prof2.global_skills.iter().find(|s| s.dir_name == "good-skill").unwrap();
        assert_eq!(good2.effective_mode, "off");

        // Migrate legacy project MCP
        let mig = migrate_legacy_agy_project_mcps_at(&proj.to_string_lossy()).unwrap();
        assert_eq!(mig.synced_count, 1);
        let prof3 = inspect_project_agy_profile_at(&home, &proj.to_string_lossy());
        assert_eq!(prof3.legacy_project_mcp_count, 0);
        assert_eq!(prof3.project_mcp_details.len(), 1);
        assert_eq!(prof3.project_mcp_details[0].name, "legacy-one");

        // Create and toggle project hook
        create_agy_hook_template_at(&home, &proj.to_string_lossy(), "project", "lint-check", "post_edit_lint").unwrap();
        toggle_agy_hook_at(&home, &proj.to_string_lossy(), "project", "lint-check", false).unwrap();
        let prof4 = inspect_project_agy_profile_at(&home, &proj.to_string_lossy());
        assert_eq!(prof4.hooks.len(), 1);
        assert!(!prof4.hooks[0].enabled);
    }
}
