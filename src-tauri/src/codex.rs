use crate::models::{
    normalize_display_path, path_key, AgyMcpSyncSelection, AgySyncReport, AgySyncableClaudeMcp,
    AppSettings, CodexActivitySummary, SessionSummaryExtract, SkillItemInfo,
};
use chrono::{DateTime, Utc};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use toml_edit::{Array, DocumentMut, Item, Table, Value as TomlValue};

static LAUNCHER_SEQ: AtomicU64 = AtomicU64::new(1);

fn next_launcher_nonce() -> String {
    let seq = LAUNCHER_SEQ.fetch_add(1, Ordering::Relaxed);
    let ts = Utc::now().timestamp_millis();
    let pid = std::process::id();
    format!("{ts}-{pid}-{seq}")
}

fn cleanup_stale_codex_launchers(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let cutoff = SystemTime::now()
        .checked_sub(Duration::from_secs(24 * 3600))
        .unwrap_or(UNIX_EPOCH);
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with("codex-") {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            if let Ok(modified) = meta.modified() {
                if modified < cutoff {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
    }
}

pub fn validate_codex_session_id(session_id: &str) -> Result<String, String> {
    let sid = session_id.trim();
    if sid.is_empty()
        || sid.len() > 100
        || sid.starts_with('-')
        || !sid
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("无效的 Codex 会话 ID".to_string());
    }
    Ok(sid.to_string())
}

fn sanitize_codex_model(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.len() > 128
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return None;
    }
    Some(trimmed.to_string())
}

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexCliStatus {
    pub available: bool,
    pub binary_path: Option<String>,
    pub version: Option<String>,
    pub codex_home: String,
    pub config_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexSessionEntry {
    #[serde(default)]
    pub is_running: bool,
    pub id: String,
    pub name: String,
    pub preview: String,
    pub cwd: Option<String>,
    pub model: Option<String>,
    pub git_branch: Option<String>,
    pub archived: bool,
    pub is_pinned: bool,
    pub tokens_used: u64,
    pub updated_at: Option<String>,
    pub updated_ts: Option<i64>,
    pub rollout_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexMcpServerDetail {
    pub name: String,
    pub transport: String,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub url: Option<String>,
    pub enabled: bool,
    pub has_secrets: bool,
    pub target_summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexPluginEntry {
    pub id: String,
    pub enabled: bool,
    pub marketplace: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexBehaviorSnapshot {
    pub model: String,
    pub sandbox_mode: String,
    pub approval_policy: String,
    pub personality: String,
    pub is_trusted_workspace: bool,
    pub trusted_project_count: usize,
    pub config_toml_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCodexProfile {
    pub project_path: String,
    pub cli_status: CodexCliStatus,
    pub has_agents_md: bool,
    pub has_claude_md: bool,
    pub has_global_agents_md: bool,
    pub behavior: CodexBehaviorSnapshot,
    pub mcp_servers: Vec<CodexMcpServerDetail>,
    pub global_skills: Vec<SkillItemInfo>,
    pub project_skills: Vec<SkillItemInfo>,
    pub hooks_count: usize,
    pub plugins: Vec<CodexPluginEntry>,
    pub claude_syncable_mcps: Vec<AgySyncableClaudeMcp>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexTrustReport {
    pub added_count: usize,
    pub already_trusted_count: usize,
    pub config_path: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexTrustOverview {
    pub managed_total: usize,
    pub managed_trusted_count: usize,
    pub managed_untrusted_count: usize,
    pub config_path: String,
}

pub fn codex_home_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("CODEX_HOME") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".codex")
}

pub fn codex_config_toml_path() -> PathBuf {
    codex_home_dir().join("config.toml")
}

pub(crate) fn strip_win_verbatim(raw: &str) -> String {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix(r"\\?\UNC\")
        .map(|s| format!(r"\\{s}"))
        .or_else(|| trimmed.strip_prefix(r"\\?\").map(|s| s.to_string()))
        .unwrap_or_else(|| trimmed.to_string());
    normalize_display_path(&stripped)
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{collected}…")
    } else {
        collected
    }
}

pub fn resolve_codex_exe() -> Option<String> {
    #[cfg(windows)]
    {
        // Prefer codex.cmd / codex.exe / codex.ps1 via `where.exe`
        let mut cmd = Command::new("where.exe");
        cmd.arg("codex");
        cmd.creation_flags(CREATE_NO_WINDOW);
        if let Ok(out) = cmd.output() {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout);
                let lines: Vec<String> = text
                    .lines()
                    .map(|l| l.trim().to_string())
                    .filter(|l| !l.is_empty() && Path::new(l).is_file())
                    .collect();
                for ext in [".exe", ".cmd", ".ps1"] {
                    if let Some(found) = lines.iter().find(|l| l.to_lowercase().ends_with(ext)) {
                        return Some(found.clone());
                    }
                }
                if let Some(first) = lines.into_iter().next() {
                    return Some(first);
                }
            }
        }
        // Fallback probe common global npm / cargo / scoop shims
        if let Some(home) = dirs::home_dir() {
            for rel in [
                r"AppData\Roaming\npm\codex.cmd",
                r"AppData\Roaming\npm\codex.ps1",
                r".local\bin\codex.exe",
                r"scoop\shims\codex.exe",
            ] {
                let p = home.join(rel);
                if p.is_file() {
                    return Some(p.to_string_lossy().to_string());
                }
            }
        }
        None
    }
    #[cfg(not(windows))]
    {
        Command::new("which")
            .arg("codex")
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .filter(|s| !s.is_empty())
    }
}

pub fn is_codex_available() -> bool {
    resolve_codex_exe().is_some()
}

type CodexVersionCacheEntry = (String, u128, Option<String>);

pub fn get_codex_cli_status() -> CodexCliStatus {
    static VERSION_CACHE: OnceLock<Mutex<Option<CodexVersionCacheEntry>>> = OnceLock::new();
    let cache = VERSION_CACHE.get_or_init(|| Mutex::new(None));

    let codex_home = codex_home_dir();
    let config_path = codex_config_toml_path();
    let Some(bin) = resolve_codex_exe() else {
        return CodexCliStatus {
            available: false,
            binary_path: None,
            version: None,
            codex_home: normalize_display_path(&codex_home.to_string_lossy()),
            config_path: normalize_display_path(&config_path.to_string_lossy()),
        };
    };

    let mtime_ns = fs::metadata(&bin)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);

    let cached_version = cache.lock().ok().and_then(|guard| {
        guard.as_ref().and_then(|(cached_bin, cached_mtime, ver)| {
            if cached_bin == &bin && *cached_mtime == mtime_ns {
                Some(ver.clone())
            } else {
                None
            }
        })
    });

    let version = match cached_version {
        Some(v) => v,
        None => {
            let v = run_codex_hidden_output(&bin, &["--version"])
                .ok()
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.lines().next().unwrap_or(&s).trim().to_string());
            if let Ok(mut guard) = cache.lock() {
                *guard = Some((bin.clone(), mtime_ns, v.clone()));
            }
            v
        }
    };

    CodexCliStatus {
        available: true,
        binary_path: Some(bin),
        version,
        codex_home: normalize_display_path(&codex_home.to_string_lossy()),
        config_path: normalize_display_path(&config_path.to_string_lossy()),
    }
}

fn run_codex_hidden_output(bin: &str, args: &[&str]) -> Result<String, String> {
    #[cfg(windows)]
    {
        let mut cmd = if bin.to_lowercase().ends_with(".ps1") {
            let mut c = Command::new("powershell.exe");
            c.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", bin]);
            c
        } else if bin.to_lowercase().ends_with(".cmd") || bin.to_lowercase().ends_with(".bat") {
            let mut c = Command::new("cmd.exe");
            c.args(["/C", bin]);
            c
        } else {
            Command::new(bin)
        };
        cmd.args(args);
        cmd.creation_flags(CREATE_NO_WINDOW);
        let out = cmd.output().map_err(|e| format!("执行 codex 失败: {e}"))?;
        if out.status.success() {
            Ok(String::from_utf8_lossy(&out.stdout).to_string())
        } else {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
            Err(if !err.is_empty() { err } else { stdout })
        }
    }
    #[cfg(not(windows))]
    {
        let out = Command::new(bin)
            .args(args)
            .output()
            .map_err(|e| format!("执行 codex 失败: {e}"))?;
        if out.status.success() {
            Ok(String::from_utf8_lossy(&out.stdout).to_string())
        } else {
            Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
        }
    }
}

// ============================================================================
// Terminal & Background Launchers
// ============================================================================

pub fn build_codex_interactive_args(settings: &AppSettings) -> Vec<String> {
    let mut args = Vec::new();
    if let Some(model) = sanitize_codex_model(&settings.codex_default_model) {
        args.push("--model".to_string());
        args.push(model);
    }
    let sandbox = settings.codex_default_sandbox.trim();
    if matches!(
        sandbox,
        "read-only" | "workspace-write" | "danger-full-access"
    ) {
        args.push("--sandbox".to_string());
        args.push(sandbox.to_string());
    }
    let approval = settings.codex_default_approval.trim();
    if matches!(approval, "on-request" | "never") {
        args.push("--ask-for-approval".to_string());
        args.push(approval.to_string());
    }
    args
}

/// `codex exec` is non-interactive and rejects `--ask-for-approval` (exit code 2).
/// It also refuses to run outside a git repository unless `--skip-git-repo-check` is passed.
pub fn build_codex_exec_args(settings: &AppSettings, project_path: &str) -> Vec<String> {
    let mut args = Vec::new();
    if let Some(model) = sanitize_codex_model(&settings.codex_default_model) {
        args.push("--model".to_string());
        args.push(model);
    }
    let sandbox = settings.codex_default_sandbox.trim();
    if matches!(
        sandbox,
        "read-only" | "workspace-write" | "danger-full-access"
    ) {
        args.push("--sandbox".to_string());
        args.push(sandbox.to_string());
    }
    if !Path::new(project_path).join(".git").exists() {
        args.push("--skip-git-repo-check".to_string());
    }
    args
}

fn open_codex_terminal(project_path: &str, codex_args: &[String]) -> Result<(), String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let bin = resolve_codex_exe()
        .ok_or_else(|| "未检测到 Codex CLI（codex），请先安装 @openai/codex".to_string())?;
    #[cfg(windows)]
    {
        let dir = std::env::temp_dir().join("ai-project-manager-launchers");
        let _ = fs::create_dir_all(&dir);
        cleanup_stale_codex_launchers(&dir);
        let safe_bin = crate::actions::ps_single_quote(&bin);
        let cmd_block = if codex_args.is_empty() {
            format!("& '{safe_bin}'")
        } else {
            let quoted: Vec<String> = codex_args
                .iter()
                .map(|a| format!("'{}'", crate::actions::ps_single_quote(a)))
                .collect();
            format!("& '{safe_bin}' {}", quoted.join(" "))
        };
        let script_name = format!("codex-launch-{}.ps1", next_launcher_nonce());
        let script_path =
            crate::actions::write_ps_launcher_script(&script_name, project_path, &cmd_block)?;
        crate::actions::launch_powershell_script(project_path, &script_path)
    }
    #[cfg(not(windows))]
    {
        let _ = (bin, codex_args);
        Err("当前仅支持 Windows 平台".to_string())
    }
}

pub fn open_codex_init_terminal(project_path: &str, settings: &AppSettings) -> Result<(), String> {
    let mut args = vec!["-C".to_string(), project_path.to_string()];
    args.extend(build_codex_interactive_args(settings));
    open_codex_terminal(project_path, &args)
}

pub fn open_codex_continue_terminal(
    project_path: &str,
    settings: &AppSettings,
) -> Result<(), String> {
    let mut args = vec![
        "resume".to_string(),
        "--last".to_string(),
        "-C".to_string(),
        project_path.to_string(),
    ];
    args.extend(build_codex_interactive_args(settings));
    open_codex_terminal(project_path, &args)
}

pub fn open_codex_resume_terminal(
    project_path: &str,
    session_id: &str,
    settings: &AppSettings,
) -> Result<(), String> {
    let sid = validate_codex_session_id(session_id)?;
    let work_dir = if !project_path.trim().is_empty() && Path::new(project_path).is_dir() {
        project_path.to_string()
    } else {
        dirs::home_dir()
            .map(|p| p.to_string_lossy().to_string())
            .ok_or_else(|| "无法定位工作目录".to_string())?
    };
    let mut args = vec!["resume".to_string(), "-C".to_string(), work_dir.clone()];
    args.extend(build_codex_interactive_args(settings));
    args.push("--".to_string());
    args.push(sid);
    open_codex_terminal(&work_dir, &args)
}

pub fn open_codex_with_prompt_terminal(
    project_path: &str,
    prompt: &str,
    settings: &AppSettings,
) -> Result<(), String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let clean = prompt.trim();
    if clean.is_empty() {
        return open_codex_init_terminal(project_path, settings);
    }
    let bin = resolve_codex_exe()
        .ok_or_else(|| "未检测到 Codex CLI（codex），请先安装 @openai/codex".to_string())?;
    #[cfg(windows)]
    {
        let dir = std::env::temp_dir().join("ai-project-manager-launchers");
        fs::create_dir_all(&dir).map_err(|e| format!("创建临时启动目录失败: {e}"))?;
        cleanup_stale_codex_launchers(&dir);
        let nonce = next_launcher_nonce();
        let prompt_path = dir.join(format!("codex-prompt-{nonce}.txt"));
        fs::write(&prompt_path, clean.as_bytes())
            .map_err(|e| format!("写入临时任务清单失败: {e}"))?;
        let safe_prompt_path = crate::actions::ps_single_quote(&prompt_path.to_string_lossy());
        let safe_bin = crate::actions::ps_single_quote(&bin);
        let safe_dir = crate::actions::ps_single_quote(project_path);
        let common = build_codex_interactive_args(settings);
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
            "$taskPrompt = Get-Content -LiteralPath '{safe_prompt_path}' -Raw -Encoding UTF8\r\nRemove-Item -LiteralPath '{safe_prompt_path}' -ErrorAction SilentlyContinue\r\n& '{safe_bin}' -C '{safe_dir}' {common_str}-- $taskPrompt"
        );
        let script_name = format!("codex-task-{nonce}.ps1");
        let script_path =
            crate::actions::write_ps_launcher_script(&script_name, project_path, &cmd_block)?;
        crate::actions::launch_powershell_script(project_path, &script_path)
    }
    #[cfg(not(windows))]
    {
        let _ = (bin, clean);
        Err("当前仅支持 Windows 平台".to_string())
    }
}

pub fn spawn_codex_background_task(
    project_path: &str,
    prompt: &str,
    settings: &AppSettings,
) -> Result<String, String> {
    if !Path::new(project_path).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let clean = prompt.trim();
    if clean.is_empty() {
        return Err("后台任务指令不能为空".to_string());
    }
    let bin = resolve_codex_exe()
        .ok_or_else(|| "未检测到 Codex CLI（codex），请先安装 @openai/codex".to_string())?;
    #[cfg(windows)]
    {
        let dir = std::env::temp_dir().join("ai-project-manager-launchers");
        fs::create_dir_all(&dir).map_err(|e| format!("创建临时启动目录失败: {e}"))?;
        cleanup_stale_codex_launchers(&dir);
        let nonce = next_launcher_nonce();
        let prompt_path = dir.join(format!("codex-bg-{nonce}.txt"));
        fs::write(&prompt_path, clean.as_bytes())
            .map_err(|e| format!("写入后台任务指令失败: {e}"))?;
        let safe_prompt = crate::actions::ps_single_quote(&prompt_path.to_string_lossy());
        let safe_bin = crate::actions::ps_single_quote(&bin);
        let safe_dir = crate::actions::ps_single_quote(project_path);
        let exec_args = build_codex_exec_args(settings, project_path);
        let exec_args_str = if exec_args.is_empty() {
            String::new()
        } else {
            let quoted: Vec<String> = exec_args
                .iter()
                .map(|a| format!("'{}'", crate::actions::ps_single_quote(a)))
                .collect();
            format!("{} ", quoted.join(" "))
        };
        // Pipe prompt via stdin (`-`) to avoid CLI arg length/quoting/leading-dash issues
        let ps_cmd = format!(
            "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $p = Get-Content -LiteralPath '{safe_prompt}' -Raw -Encoding UTF8; Remove-Item -LiteralPath '{safe_prompt}' -ErrorAction SilentlyContinue; $p | & '{safe_bin}' exec -C '{safe_dir}' {exec_args_str}-"
        );
        let mut cmd = Command::new("powershell.exe");
        cmd.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &ps_cmd]);
        cmd.current_dir(project_path);
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd.spawn()
            .map_err(|e| format!("后台启动 Codex exec 失败: {e}"))?;
        Ok("已在后台派发 Codex CLI (codex exec)，可在会话中心查看进度与记录".to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = (bin, clean);
        Err("当前仅支持 Windows 平台".to_string())
    }
}

pub fn open_codex_app(project_path: Option<&str>) -> Result<String, String> {
    let bin = resolve_codex_exe()
        .ok_or_else(|| "未检测到 Codex CLI（codex）".to_string())?;
    let explicit_dir = project_path
        .filter(|p| Path::new(p).is_dir())
        .map(|s| s.to_string());
    let work_dir = explicit_dir
        .clone()
        .or_else(|| dirs::home_dir().map(|h| h.to_string_lossy().to_string()))
        .unwrap_or_else(|| ".".to_string());
    #[cfg(windows)]
    {
        let mut cmd = if bin.to_lowercase().ends_with(".ps1") {
            let mut c = Command::new("powershell.exe");
            c.args([
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                &bin,
                "app",
            ]);
            c
        } else if bin.to_lowercase().ends_with(".cmd") || bin.to_lowercase().ends_with(".bat") {
            let mut c = Command::new("cmd.exe");
            c.args(["/C", &bin, "app"]);
            c
        } else {
            let mut c = Command::new(&bin);
            c.arg("app");
            c
        };
        if let Some(ref target) = explicit_dir {
            cmd.arg(target);
        }
        cmd.current_dir(&work_dir);
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd.spawn().map_err(|e| format!("拉起 Codex App 失败: {e}"))?;
        Ok("已拉起 Codex Desktop App".to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = (bin, work_dir);
        Err("当前仅支持 Windows 平台".to_string())
    }
}

// ============================================================================
// Lossless ~/.codex/config.toml Editing (toml_edit + .ai-pm.bak)
// ============================================================================

static CODEX_CONFIG_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

pub(crate) fn config_lock() -> &'static Mutex<()> {
    CODEX_CONFIG_LOCK.get_or_init(|| Mutex::new(()))
}

fn load_config_doc(path: &Path) -> Result<DocumentMut, String> {
    if !path.is_file() {
        return Ok(DocumentMut::new());
    }
    let raw = fs::read_to_string(path).map_err(|e| format!("读取 config.toml 失败: {e}"))?;
    let stripped = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    stripped
        .parse::<DocumentMut>()
        .map_err(|e| format!("解析 ~/.codex/config.toml 失败（已中止写入保护原文件）: {e}"))
}

pub(crate) fn write_config_doc_safely(path: &Path, doc: &DocumentMut) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建 ~/.codex 目录失败: {e}"))?;
    }
    if path.is_file() {
        let bak = PathBuf::from(format!("{}.ai-pm.bak", path.to_string_lossy()));
        fs::copy(path, &bak).map_err(|e| format!("备份 config.toml 失败（已中止写入保护原文件）: {e}"))?;
    }
    let content = doc.to_string();
    let tmp = PathBuf::from(format!(
        "{}.ai-pm-{}.tmp",
        path.to_string_lossy(),
        next_launcher_nonce()
    ));
    fs::write(&tmp, content.as_bytes()).map_err(|e| format!("写入临时 config.toml 失败: {e}"))?;
    crate::claude_config::atomic_replace_file(&tmp, path)
}

fn is_path_trusted_in_doc(doc: &DocumentMut, project_path: &str) -> (bool, usize) {
    let target_key = path_key(project_path);
    let Some(projects_tbl) = doc.get("projects").and_then(|i| i.as_table_like()) else {
        return (false, 0);
    };
    let mut trusted_count = 0usize;
    let mut matched = false;
    for (k, item) in projects_tbl.iter() {
        let is_trusted = item
            .as_table_like()
            .and_then(|t| t.get("trust_level"))
            .and_then(|v| v.as_str())
            .map(|s| s.eq_ignore_ascii_case("trusted"))
            .unwrap_or(false);
        if is_trusted {
            trusted_count += 1;
            let k_norm = path_key(&strip_win_verbatim(k));
            let k_prefix = k_norm.trim_end_matches('\\');
            if !target_key.is_empty()
                && !k_prefix.is_empty()
                && (k_norm == target_key
                    || target_key.starts_with(&format!("{k_prefix}\\")))
            {
                matched = true;
            }
        }
    }
    (matched, trusted_count)
}

pub fn trust_codex_directories(paths: &[String]) -> Result<CodexTrustReport, String> {
    let _guard = config_lock().lock().map_err(|_| "获取 Codex 配置锁失败".to_string())?;
    let cfg_path = codex_config_toml_path();
    let mut doc = load_config_doc(&cfg_path)?;

    if doc.get("projects").is_none() {
        let mut tbl = Table::new();
        tbl.set_implicit(true);
        doc["projects"] = Item::Table(tbl);
    }

    let mut added_count = 0usize;
    let mut already_trusted_count = 0usize;

    for raw in paths {
        let clean = normalize_display_path(raw);
        if clean.is_empty() {
            continue;
        }
        let target_key = path_key(&clean);
        let existing_key: Option<String> = doc
            .get("projects")
            .and_then(|i| i.as_table_like())
            .and_then(|tbl| {
                tbl.iter()
                    .find(|(k, _)| path_key(&strip_win_verbatim(k)) == target_key)
                    .map(|(k, _)| k.to_string())
            });

        let table_key = existing_key.unwrap_or_else(|| clean.clone());
        let already = doc
            .get("projects")
            .and_then(|i| i.as_table_like())
            .and_then(|tbl| tbl.get(&table_key))
            .and_then(|i| i.as_table_like())
            .and_then(|t| t.get("trust_level"))
            .and_then(|v| v.as_str())
            .map(|s| s.eq_ignore_ascii_case("trusted"))
            .unwrap_or(false);
        if already {
            already_trusted_count += 1;
            continue;
        }
        if let Some(projects_tbl) = doc.get_mut("projects").and_then(|i| i.as_table_like_mut()) {
            if let Some(existing_entry) = projects_tbl.get_mut(&table_key) {
                if let Some(t) = existing_entry.as_table_like_mut() {
                    t.insert("trust_level", toml_edit::value("trusted"));
                    added_count += 1;
                    continue;
                }
            }
            let mut new_tbl = Table::new();
            new_tbl["trust_level"] = toml_edit::value("trusted");
            projects_tbl.insert(&table_key, Item::Table(new_tbl));
            added_count += 1;
        }
    }

    if added_count > 0 {
        write_config_doc_safely(&cfg_path, &doc)?;
    }

    let message = if added_count > 0 {
        format!("已向 Codex 信任列表写入 {added_count} 个目录（原配置已备份 .ai-pm.bak）")
    } else {
        "所选目录均已在 Codex 信任列表中".to_string()
    };

    Ok(CodexTrustReport {
        added_count,
        already_trusted_count,
        config_path: normalize_display_path(&cfg_path.to_string_lossy()),
        message,
    })
}

pub fn ensure_codex_directory_trusted_quietly(project_path: &str) {
    if !codex_home_dir().is_dir() && !is_codex_available() {
        return;
    }
    let _ = trust_codex_directories(&[project_path.to_string()]);
}

pub fn get_codex_trust_overview(managed_paths: &[String]) -> CodexTrustOverview {
    let cfg_path = codex_config_toml_path();
    let doc = load_config_doc(&cfg_path).unwrap_or_default();
    let mut managed_total = 0usize;
    let mut managed_trusted_count = 0usize;
    let mut seen: HashSet<String> = HashSet::new();
    for raw in managed_paths {
        let key = path_key(raw);
        if key.is_empty() || !seen.insert(key) {
            continue;
        }
        managed_total += 1;
        let (trusted, _) = is_path_trusted_in_doc(&doc, raw);
        if trusted {
            managed_trusted_count += 1;
        }
    }
    CodexTrustOverview {
        managed_total,
        managed_trusted_count,
        managed_untrusted_count: managed_total.saturating_sub(managed_trusted_count),
        config_path: normalize_display_path(&cfg_path.to_string_lossy()),
    }
}

pub fn update_codex_behavior(
    model: Option<&str>,
    sandbox_mode: Option<&str>,
    approval_policy: Option<&str>,
) -> Result<String, String> {
    let _guard = config_lock().lock().map_err(|_| "获取 Codex 配置锁失败".to_string())?;
    let cfg_path = codex_config_toml_path();
    let mut doc = load_config_doc(&cfg_path)?;

    if let Some(m) = model {
        let trimmed = m.trim();
        if trimmed.is_empty() {
            doc.remove("model");
        } else if let Some(clean_model) = sanitize_codex_model(trimmed) {
            doc["model"] = toml_edit::value(clean_model);
        } else {
            return Err(format!("无效的模型名称: {trimmed}"));
        }
    }
    if let Some(sb) = sandbox_mode {
        let trimmed = sb.trim();
        if trimmed.is_empty() {
            doc.remove("sandbox_mode");
        } else if matches!(
            trimmed,
            "read-only" | "workspace-write" | "danger-full-access"
        ) {
            doc["sandbox_mode"] = toml_edit::value(trimmed);
        } else {
            return Err(format!("无效的 sandbox_mode: {trimmed}"));
        }
    }
    if let Some(ap) = approval_policy {
        let trimmed = ap.trim();
        if trimmed.is_empty() {
            doc.remove("approval_policy");
        } else if matches!(trimmed, "on-request" | "never" | "untrusted" | "on-failure") {
            doc["approval_policy"] = toml_edit::value(trimmed);
        } else {
            return Err(format!("无效的 approval_policy: {trimmed}"));
        }
    }

    write_config_doc_safely(&cfg_path, &doc)?;
    Ok("已无损更新 ~/.codex/config.toml（保留原注释并已备份 .ai-pm.bak）".to_string())
}

pub fn toggle_codex_mcp_server(name: &str, enabled: bool) -> Result<String, String> {
    let clean = name.trim();
    if clean.is_empty() {
        return Err("MCP 名称不能为空".to_string());
    }
    let _guard = config_lock().lock().map_err(|_| "获取 Codex 配置锁失败".to_string())?;
    let cfg_path = codex_config_toml_path();
    let mut doc = load_config_doc(&cfg_path)?;
    let Some(mcp_tbl) = doc.get_mut("mcp_servers").and_then(|i| i.as_table_like_mut()) else {
        return Err(format!("未在 config.toml 中找到 MCP 服务器「{clean}」"));
    };
    let Some(entry) = mcp_tbl.get_mut(clean).and_then(|i| i.as_table_like_mut()) else {
        return Err(format!("未在 config.toml 中找到 MCP 服务器「{clean}」"));
    };
    if enabled {
        entry.remove("enabled");
    } else {
        entry.insert("enabled", toml_edit::value(false));
    }
    write_config_doc_safely(&cfg_path, &doc)?;
    Ok(format!(
        "已在 Codex 中{} MCP「{clean}」",
        if enabled { "启用" } else { "停用" }
    ))
}

pub fn remove_codex_mcp_server(name: &str) -> Result<String, String> {
    let clean = name.trim();
    if clean.is_empty() {
        return Err("MCP 名称不能为空".to_string());
    }
    let _guard = config_lock().lock().map_err(|_| "获取 Codex 配置锁失败".to_string())?;
    let cfg_path = codex_config_toml_path();
    let mut doc = load_config_doc(&cfg_path)?;
    let removed = doc
        .get_mut("mcp_servers")
        .and_then(|i| i.as_table_like_mut())
        .and_then(|t| t.remove(clean))
        .is_some();
    if !removed {
        return Err(format!("未在 Codex config.toml 中找到 MCP「{clean}」"));
    }
    write_config_doc_safely(&cfg_path, &doc)?;
    Ok(format!("已从 Codex config.toml 移除 MCP「{clean}」"))
}

pub fn sync_selected_claude_mcps_to_codex(
    project_path: &str,
    selections: &[AgyMcpSyncSelection],
) -> Result<AgySyncReport, String> {
    if selections.is_empty() {
        return Ok(AgySyncReport {
            synced_count: 0,
            skipped_count: 0,
            names: Vec::new(),
            message: "未选择任何需要同步的 MCP".to_string(),
        });
    }

    let raw_sources = collect_claude_raw_mcp_sources(project_path);
    let _guard = config_lock().lock().map_err(|_| "获取 Codex 配置锁失败".to_string())?;
    let cfg_path = codex_config_toml_path();
    let mut doc = load_config_doc(&cfg_path)?;

    if doc.get("mcp_servers").is_none() {
        let mut tbl = Table::new();
        tbl.set_implicit(true);
        doc["mcp_servers"] = Item::Table(tbl);
    }

    let mut synced_names: Vec<String> = Vec::new();
    let mut skipped_count = 0usize;

    for sel in selections {
        let key = format!("{}::{}", sel.source_scope, sel.name);
        let Some(cfg) = raw_sources.get(&key) else {
            skipped_count += 1;
            continue;
        };
        let mut tbl = Table::new();
        if let Some(cmd) = cfg.get("command").and_then(|v| v.as_str()) {
            tbl["command"] = toml_edit::value(cmd);
            if let Some(args) = cfg.get("args").and_then(|v| v.as_array()) {
                let mut arr = Array::new();
                for a in args {
                    if let Some(s) = a.as_str() {
                        arr.push(s);
                    }
                }
                if !arr.is_empty() {
                    tbl["args"] = Item::Value(TomlValue::Array(arr));
                }
            }
            if let Some(env_obj) = cfg.get("env").and_then(|v| v.as_object()) {
                if !env_obj.is_empty() {
                    let mut env_tbl = Table::new();
                    for (ek, ev) in env_obj {
                        if let Some(s) = ev.as_str() {
                            env_tbl[ek] = toml_edit::value(s);
                        }
                    }
                    tbl["env"] = Item::Table(env_tbl);
                }
            }
        } else if let Some(url) = cfg.get("url").and_then(|v| v.as_str()) {
            tbl["url"] = toml_edit::value(url);
            if let Some(hdrs) = cfg.get("headers").and_then(|v| v.as_object()) {
                if !hdrs.is_empty() {
                    let mut h_tbl = Table::new();
                    for (hk, hv) in hdrs {
                        if let Some(s) = hv.as_str() {
                            h_tbl[hk] = toml_edit::value(s);
                        }
                    }
                    tbl["http_headers"] = Item::Table(h_tbl);
                }
            }
        } else {
            skipped_count += 1;
            continue;
        }

        if let Some(mcp_root) = doc.get_mut("mcp_servers").and_then(|i| i.as_table_mut()) {
            mcp_root[&sel.name] = Item::Table(tbl);
            synced_names.push(sel.name.clone());
        }
    }

    if !synced_names.is_empty() {
        write_config_doc_safely(&cfg_path, &doc)?;
    }

    let message = if synced_names.is_empty() {
        "未找到可写入 Codex 的有效 MCP 配置".to_string()
    } else {
        format!(
            "已同步 {} 个 MCP 到 ~/.codex/config.toml：{}",
            synced_names.len(),
            synced_names.join("、")
        )
    };

    Ok(AgySyncReport {
        synced_count: synced_names.len(),
        skipped_count,
        names: synced_names,
        message,
    })
}

fn collect_claude_raw_mcp_sources(project_path: &str) -> HashMap<String, Value> {
    let mut map = HashMap::new();
    let proj_mcp = Path::new(project_path).join(".mcp.json");
    if let Ok(raw) = fs::read_to_string(&proj_mcp) {
        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
            if let Some(obj) = v.get("mcpServers").and_then(|m| m.as_object()) {
                for (name, cfg) in obj {
                    map.insert(format!("project_mcp_json::{name}"), cfg.clone());
                }
            }
        }
    }
    if let Some(cj) = crate::claude_config::claude_json_path() {
        if let Ok(raw) = fs::read_to_string(&cj) {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if let Some(obj) = v.get("mcpServers").and_then(|m| m.as_object()) {
                    for (name, cfg) in obj {
                        map.insert(format!("global::{name}"), cfg.clone());
                    }
                }
                let target_key = path_key(project_path);
                if let Some(projs) = v.get("projects").and_then(|p| p.as_object()) {
                    for (pk, pv) in projs {
                        if path_key(pk) == target_key {
                            if let Some(obj) = pv.get("mcpServers").and_then(|m| m.as_object()) {
                                for (name, cfg) in obj {
                                    map.insert(format!("project_local::{name}"), cfg.clone());
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    map
}

// ============================================================================
// Project Codex Profile Reader
// ============================================================================

fn scan_skills_in_dir(dir: &Path, scope_label: &str) -> Vec<SkillItemInfo> {
    let mut out = Vec::new();
    if !dir.is_dir() {
        return out;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let skill_md = if p.is_dir() { p.join("SKILL.md") } else { continue };
        if !skill_md.is_file() {
            continue;
        }
        let raw = fs::read_to_string(&skill_md).unwrap_or_default();
        let mut desc: Option<String> = None;
        for line in raw.lines().take(25) {
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix("description:") {
                let d = rest.trim().trim_matches('"').trim_matches('\'');
                if !d.is_empty() {
                    desc = Some(truncate_chars(d, 120));
                    break;
                }
            }
        }
        let bytes = fs::metadata(&skill_md).map(|m| m.len()).unwrap_or(0);
        out.push(SkillItemInfo {
            name: name.clone(),
            dir_name: name,
            description: desc.unwrap_or_default(),
            kind: "skill".to_string(),
            entry_path: normalize_display_path(&skill_md.to_string_lossy()),
            scope: scope_label.to_string(),
            model: None,
            tools: None,
            auto_category: "codex".to_string(),
            custom_tags: Vec::new(),
            estimated_always_on_tokens: bytes / 4,
            global_override: None,
            shared_override: None,
            local_override: None,
            effective_mode: "on".to_string(),
            effective_source: "default".to_string(),
            provenance: None,
            local_git_excluded: false,
        });
    }
    out.sort_by_key(|a| a.name.to_lowercase());
    out
}

pub fn get_project_codex_profile(project_path: &str) -> Result<ProjectCodexProfile, String> {
    let cli_status = get_codex_cli_status();
    let cfg_path = codex_config_toml_path();
    let codex_home = codex_home_dir();
    let proj_dir = Path::new(project_path);

    let doc = load_config_doc(&cfg_path).unwrap_or_default();
    let model = doc
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let sandbox_mode = doc
        .get("sandbox_mode")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let approval_policy = doc
        .get("approval_policy")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let personality = doc
        .get("personality")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let (is_trusted_workspace, trusted_project_count) = is_path_trusted_in_doc(&doc, project_path);

    let mut mcp_servers: Vec<CodexMcpServerDetail> = Vec::new();
    let mut existing_mcp_names: HashSet<String> = HashSet::new();
    if let Some(mcp_tbl) = doc.get("mcp_servers").and_then(|i| i.as_table_like()) {
        for (name, item) in mcp_tbl.iter() {
            let Some(t) = item.as_table_like() else {
                continue;
            };
            let command = t.get("command").and_then(|v| v.as_str()).map(|s| s.to_string());
            let args: Vec<String> = t
                .get("args")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            let url = t.get("url").and_then(|v| v.as_str()).map(|s| s.to_string());
            let enabled = t.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
            let transport = if url.is_some() {
                "http".to_string()
            } else {
                "stdio".to_string()
            };
            let has_secrets = t.get("env").is_some()
                || t.get("http_headers").is_some()
                || t.get("bearer_token_env_var").is_some();
            let target_summary = if let Some(ref u) = url {
                u.clone()
            } else if let Some(ref c) = command {
                if args.is_empty() {
                    c.clone()
                } else {
                    format!("{c} {}", args.join(" "))
                }
            } else {
                "-".to_string()
            };
            existing_mcp_names.insert(name.to_string());
            mcp_servers.push(CodexMcpServerDetail {
                name: name.to_string(),
                transport,
                command,
                args,
                url,
                enabled,
                has_secrets,
                target_summary: truncate_chars(&target_summary, 90),
            });
        }
    }
    mcp_servers.sort_by_key(|a| a.name.to_lowercase());

    let mut plugins: Vec<CodexPluginEntry> = Vec::new();
    if let Some(pl_tbl) = doc.get("plugins").and_then(|i| i.as_table_like()) {
        for (id, item) in pl_tbl.iter() {
            let enabled = item
                .as_table_like()
                .and_then(|t| t.get("enabled"))
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let marketplace = id.split_once('@').map(|(_, m)| m.to_string());
            plugins.push(CodexPluginEntry {
                id: id.to_string(),
                enabled,
                marketplace,
            });
        }
    }
    plugins.sort_by(|a, b| a.id.cmp(&b.id));

    let hooks_json_count = fs::read_to_string(codex_home.join("hooks.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|v| v.get("hooks").and_then(|h| h.as_object()).map(|o| o.len()))
        .unwrap_or(0);
    let hooks_toml_count = doc
        .get("hooks")
        .and_then(|h| h.as_table_like())
        .map(|tbl| {
            tbl.iter()
                .filter(|(k, _)| *k != "state")
                .map(|(_, item)| {
                    if let Some(arr) = item.as_array_of_tables() {
                        arr.len()
                    } else if let Some(arr) = item.as_array() {
                        arr.len()
                    } else {
                        1
                    }
                })
                .sum::<usize>()
        })
        .unwrap_or(0);
    let hooks_count = hooks_json_count + hooks_toml_count;

    let mut global_skills = scan_skills_in_dir(&codex_home.join("skills"), "codex");
    if let Some(home) = dirs::home_dir() {
        let mut shared = scan_skills_in_dir(&home.join(".agents").join("skills"), "agents");
        let existing: HashSet<String> = global_skills.iter().map(|s| s.name.clone()).collect();
        shared.retain(|s| !existing.contains(&s.name));
        global_skills.extend(shared);
    }
    let project_skills = scan_skills_in_dir(&proj_dir.join(".agents").join("skills"), "project");

    // Discover syncable Claude MCPs not yet in Codex
    let raw_claude = collect_claude_raw_mcp_sources(project_path);
    let mut claude_syncable_mcps: Vec<AgySyncableClaudeMcp> = Vec::new();
    for (composite, cfg) in raw_claude {
        let Some((scope, name)) = composite.split_once("::") else {
            continue;
        };
        let url = cfg.get("url").and_then(|v| v.as_str());
        let cmd = cfg.get("command").and_then(|v| v.as_str());
        if url.is_none() && cmd.is_none() {
            continue;
        }
        let transport = if url.is_some() { "http" } else { "stdio" }.to_string();
        let summary = url
            .map(|s| s.to_string())
            .or_else(|| cmd.map(|s| s.to_string()))
            .unwrap_or_default();
        let has_secrets = cfg.get("env").and_then(|v| v.as_object()).is_some_and(|o| !o.is_empty())
            || cfg.get("headers").and_then(|v| v.as_object()).is_some_and(|o| !o.is_empty());
        let exists = existing_mcp_names.contains(name);
        claude_syncable_mcps.push(AgySyncableClaudeMcp {
            name: name.to_string(),
            source_scope: scope.to_string(),
            transport,
            target_summary: truncate_chars(&summary, 80),
            group: "claude".to_string(),
            supported_by_agy: true,
            unsupported_reason: None,
            exists_in_agy_project: false,
            exists_in_agy_global: exists,
            has_secrets,
        });
    }
    claude_syncable_mcps.sort_by(|a, b| {
        a.exists_in_agy_global
            .cmp(&b.exists_in_agy_global)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok(ProjectCodexProfile {
        project_path: normalize_display_path(project_path),
        cli_status,
        has_agents_md: proj_dir.join("AGENTS.md").is_file(),
        has_claude_md: proj_dir.join("CLAUDE.md").is_file(),
        has_global_agents_md: codex_home.join("AGENTS.md").is_file(),
        behavior: CodexBehaviorSnapshot {
            model,
            sandbox_mode,
            approval_policy,
            personality,
            is_trusted_workspace,
            trusted_project_count,
            config_toml_path: normalize_display_path(&cfg_path.to_string_lossy()),
        },
        mcp_servers,
        global_skills,
        project_skills,
        hooks_count,
        plugins,
        claude_syncable_mcps,
    })
}

// ============================================================================
// Codex Sessions Reader (`state_5.sqlite` fast path + JSONL fallback)
// ============================================================================

fn load_session_index_names(codex_home: &Path) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let idx_path = codex_home.join("session_index.jsonl");
    let Ok(file) = File::open(&idx_path) else {
        return map;
    };
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        let Ok(v) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if let (Some(id), Some(name)) = (
            v.get("id").and_then(|x| x.as_str()),
            v.get("thread_name").and_then(|x| x.as_str()),
        ) {
            let trimmed = name.trim();
            if !trimmed.is_empty() {
                map.insert(id.to_string(), trimmed.to_string());
            }
        }
    }
    map
}

pub fn list_codex_sessions(include_archived: bool) -> Result<Vec<CodexSessionEntry>, String> {
    let codex_home = codex_home_dir();
    if !codex_home.is_dir() {
        return Ok(Vec::new());
    }
    let index_names = load_session_index_names(&codex_home);

    // Fast path: read ~/.codex/state_5.sqlite (or highest state_*.sqlite) read-only
    let state_db = find_latest_codex_state_db(&codex_home);
    if let Some(db_path) = state_db {
        if let Ok(rows) = read_sessions_from_state_db(&db_path, include_archived, &index_names, None) {
            return Ok(rows);
        }
    }

    // Fallback: scan sessions/ & archived_sessions/ JSONL files
    Ok(scan_sessions_from_jsonl(&codex_home, include_archived, &index_names))
}

/// Aggregate per-project Codex session activity across both active and archived sessions,
/// keyed by `path_key(cwd)`. Retains archived session timestamps so archiving a finished
/// Codex session does not erase recent project activity.
pub fn build_all_codex_activity_map() -> HashMap<String, CodexActivitySummary> {
    let sessions = match list_codex_sessions(true) {
        Ok(list) => list,
        Err(_) => return HashMap::new(),
    };
    aggregate_codex_activity(&sessions)
}

fn aggregate_codex_activity(
    sessions: &[CodexSessionEntry],
) -> HashMap<String, CodexActivitySummary> {
    let mut map: HashMap<String, CodexActivitySummary> = HashMap::new();
    for s in sessions {
        let Some(cwd) = s.cwd.as_deref() else {
            continue;
        };
        let key = path_key(cwd);
        if key.is_empty() {
            continue;
        }
        let entry = map.entry(key).or_default();
        entry.session_count = entry.session_count.saturating_add(1);
        if let Some(ts) = s.updated_ts.filter(|&v| v > 0) {
            if entry.last_active_ts.is_none_or(|cur| ts > cur) {
                entry.last_active_ts = Some(ts);
                entry.last_session_id = Some(s.id.clone());
                let title = s.name.trim();
                entry.last_title = if !title.is_empty() {
                    Some(title.to_string())
                } else {
                    let preview = s.preview.trim();
                    if preview.is_empty() {
                        None
                    } else {
                        Some(preview.to_string())
                    }
                };
            }
        }
    }
    map
}

pub(crate) fn find_latest_codex_state_db_pub(codex_home: &Path) -> Option<PathBuf> {
    find_latest_codex_state_db(codex_home)
}

fn find_latest_codex_state_db(codex_home: &Path) -> Option<PathBuf> {
    let mut best: Option<(u32, PathBuf)> = None;
    let Ok(entries) = fs::read_dir(codex_home) else {
        return None;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if let Some(rest) = name.strip_prefix("state_").and_then(|s| s.strip_suffix(".sqlite")) {
            if let Ok(ver) = rest.parse::<u32>() {
                if best.as_ref().is_none_or(|(b, _)| ver > *b) {
                    best = Some((ver, entry.path()));
                }
            }
        }
    }
    best.map(|(_, p)| p)
}

fn read_sessions_from_state_db(
    db_path: &Path,
    include_archived: bool,
    index_names: &HashMap<String, String>,
    radar_since: Option<i64>,
) -> Result<Vec<CodexSessionEntry>, String> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    // A cold WAL database must not acquire new -wal/-shm files from a radar poll.
    // For a live database use its existing WAL so uncheckpointed turns are visible.
    let has_wal = db_path.with_extension("sqlite-wal").exists();
    let has_shm = db_path.with_extension("sqlite-shm").exists();
    let conn = if radar_since.is_some() && (!has_shm || !has_wal) {
        if has_wal {
            // An orphan WAL can contain newer archive flags. Don't read a stale main DB.
            return Ok(vec![]);
        }
        let mut uri = url::Url::from_file_path(db_path).map_err(|_| "无效的 Codex 数据库路径")?;
        uri.set_query(Some("mode=ro&immutable=1"));
        Connection::open_with_flags(uri.as_str(), flags | OpenFlags::SQLITE_OPEN_URI)
    } else {
        Connection::open_with_flags(db_path, flags)
    }
    .map_err(|e| format!("只读打开 Codex state sqlite 失败: {e}"))?;
    conn.execute_batch("PRAGMA busy_timeout = 2000; PRAGMA query_only = ON;")
        .map_err(|e| e.to_string())?;

    // Inspect schema dynamically so older/newer Codex state_*.sqlite versions never break the query
    let mut cols: HashSet<String> = HashSet::new();
    if let Ok(mut info_stmt) = conn.prepare("PRAGMA table_info(threads)") {
        if let Ok(rows) = info_stmt.query_map([], |r| r.get::<_, String>(1)) {
            for name in rows.flatten() {
                cols.insert(name);
            }
        }
    }
    if !cols.contains("id") {
        return Err("threads 表缺少 id 列".to_string());
    }
    let col_str = |c: &str| {
        if cols.contains(c) {
            format!("COALESCE({c}, '')")
        } else {
            "''".to_string()
        }
    };
    let col_opt = |c: &str| {
        if cols.contains(c) {
            c.to_string()
        } else {
            "NULL".to_string()
        }
    };
    let col_int = |c: &str| {
        if cols.contains(c) {
            format!("COALESCE({c}, 0)")
        } else {
            "0".to_string()
        }
    };

    let mut filters: Vec<&str> = Vec::new();
    if !include_archived && cols.contains("archived") {
        filters.push("COALESCE(archived, 0) = 0");
    }
    if cols.contains("agent_role") {
        filters.push("COALESCE(agent_role, '') = ''");
    }
    let recent;
    if let Some(since) = radar_since {
        if !cols.contains("updated_at") || !cols.contains("archived") {
            return Ok(vec![]);
        }
        recent = format!("updated_at >= {since}");
        filters.push(&recent);
        if cols.contains("source") {
            filters.push("COALESCE(source, '') IN ('cli', 'exec', '')");
        }
    }
    let where_clause = if filters.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", filters.join(" AND "))
    };
    let mut order_terms: Vec<&str> = Vec::new();
    if cols.contains("is_pinned") {
        order_terms.push("COALESCE(is_pinned, 0) DESC");
    }
    if cols.contains("updated_at") {
        order_terms.push("COALESCE(updated_at, 0) DESC");
    }
    let order_clause = if order_terms.is_empty() {
        String::new()
    } else {
        format!("ORDER BY {}", order_terms.join(", "))
    };
    let sql = format!(
        "SELECT id, {name}, {title}, {preview}, {first_msg}, {cwd}, {model}, {branch},
                {archived}, {pinned}, {tokens}, {updated}, {rollout}
         FROM threads
         {where_clause}
         {order_clause}",
        name = col_str("name"),
        title = col_str("title"),
        preview = col_str("preview"),
        first_msg = col_str("first_user_message"),
        cwd = col_str("cwd"),
        model = col_opt("model"),
        branch = col_opt("git_branch"),
        archived = col_int("archived"),
        pinned = col_int("is_pinned"),
        tokens = col_int("tokens_used"),
        updated = col_int("updated_at"),
        rollout = col_opt("rollout_path"),
    );

    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, Option<String>>(6).unwrap_or(None),
                r.get::<_, Option<String>>(7).unwrap_or(None),
                r.get::<_, i64>(8).unwrap_or(0) != 0,
                r.get::<_, i64>(9).unwrap_or(0) != 0,
                r.get::<_, i64>(10).unwrap_or(0).max(0) as u64,
                r.get::<_, i64>(11).unwrap_or(0),
                r.get::<_, Option<String>>(12).unwrap_or(None),
            ))
        })
        .map_err(|e| e.to_string())?;

    let mut out = Vec::new();
    for row in rows.flatten() {
        let (
            id,
            db_name,
            title,
            preview,
            first_msg,
            cwd_raw,
            model,
            git_branch,
            archived,
            is_pinned,
            tokens_used,
            updated_ts_raw,
            rollout_raw,
        ) = row;
        let cwd = if cwd_raw.trim().is_empty() {
            None
        } else {
            Some(strip_win_verbatim(&cwd_raw))
        };
        let rollout_path = rollout_raw
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(|path| {
                if cfg!(windows) || !Path::new(path).is_absolute() {
                    strip_win_verbatim(path)
                } else {
                    path.to_string()
                }
            });
        let friendly = index_names
            .get(&id)
            .cloned()
            .or_else(|| {
                let n = db_name.trim();
                if !n.is_empty() {
                    Some(n.to_string())
                } else {
                    None
                }
            })
            .or_else(|| {
                let t = title.lines().next().unwrap_or("").trim();
                if !t.is_empty() {
                    Some(truncate_chars(t, 72))
                } else {
                    None
                }
            })
            .or_else(|| {
                let f = first_msg.lines().next().unwrap_or("").trim();
                if !f.is_empty() {
                    Some(truncate_chars(f, 72))
                } else {
                    None
                }
            })
            .unwrap_or_else(|| format!("Codex 会话 {}", id.chars().take(8).collect::<String>()));

        let prev_text = if !preview.trim().is_empty() {
            truncate_chars(preview.trim(), 140)
        } else if !first_msg.trim().is_empty() {
            truncate_chars(first_msg.trim(), 140)
        } else {
            String::new()
        };

        let updated_ts = if updated_ts_raw > 0 {
            Some(updated_ts_raw)
        } else {
            None
        };
        let updated_at = updated_ts
            .and_then(|ts| DateTime::<Utc>::from_timestamp(ts, 0))
            .map(|dt| dt.to_rfc3339());

        out.push(CodexSessionEntry {
            is_running: false,
            id,
            name: friendly,
            preview: prev_text,
            cwd,
            model,
            git_branch,
            archived,
            is_pinned,
            tokens_used,
            updated_at,
            updated_ts,
            rollout_path,
        });
    }
    Ok(out)
}

fn scan_sessions_from_jsonl(
    codex_home: &Path,
    include_archived: bool,
    index_names: &HashMap<String, String>,
) -> Vec<CodexSessionEntry> {
    let mut roots = vec![(codex_home.join("sessions"), false)];
    if include_archived {
        roots.push((codex_home.join("archived_sessions"), true));
    }
    let mut files: Vec<(PathBuf, i64, bool)> = Vec::new();
    for (root, archived) in roots {
        if !root.is_dir() {
            continue;
        }
        let mut stack = vec![root];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    stack.push(p);
                } else if p.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                    let mtime = entry
                        .metadata()
                        .and_then(|m| m.modified())
                        .ok()
                        .and_then(|st| st.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_secs() as i64)
                        .unwrap_or(0);
                    files.push((p, mtime, archived));
                }
            }
        }
    }
    files.sort_by_key(|f| std::cmp::Reverse(f.1));
    files.truncate(150);

    let mut out = Vec::new();
    for (fp, mtime, archived) in files {
        let Ok(file) = File::open(&fp) else {
            continue;
        };
        let mut sid = fp
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();
        let mut cwd: Option<String> = None;
        let mut first_user: Option<String> = None;
        for line in BufReader::new(file).lines().take(120).flatten() {
            let Ok(v) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let kind = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
            if kind == "session_meta" {
                if let Some(p) = v.get("payload") {
                    if let Some(id) = p
                        .get("id")
                        .or_else(|| p.get("session_id"))
                        .and_then(|x| x.as_str())
                    {
                        sid = id.to_string();
                    }
                    if let Some(c) = p.get("cwd").and_then(|x| x.as_str()) {
                        if !c.trim().is_empty() {
                            cwd = Some(strip_win_verbatim(c));
                        }
                    }
                }
            } else if first_user.is_none() && (kind == "response_item" || kind == "event_msg") {
                if let Some(p) = v.get("payload") {
                    let is_user_msg = p.get("role").and_then(|r| r.as_str()) == Some("user")
                        || p.get("type").and_then(|t| t.as_str()) == Some("user_message");
                    if is_user_msg {
                        if let Some(msg) = extract_codex_text(p) {
                            if !is_codex_injected_user_boilerplate(&msg) {
                                first_user = Some(truncate_chars(&msg, 72));
                            }
                        }
                    }
                }
            }
        }
        let name = index_names
            .get(&sid)
            .cloned()
            .or(first_user.clone())
            .unwrap_or_else(|| format!("Codex 会话 {}", &sid[..sid.len().min(8)]));
        let updated_at = DateTime::<Utc>::from_timestamp(mtime, 0).map(|dt| dt.to_rfc3339());
        out.push(CodexSessionEntry {
            is_running: false,
            id: sid,
            name,
            preview: first_user.unwrap_or_default(),
            cwd,
            model: None,
            git_branch: None,
            archived,
            is_pinned: false,
            tokens_used: 0,
            updated_at,
            updated_ts: Some(mtime),
            rollout_path: Some(normalize_display_path(&fp.to_string_lossy())),
        });
    }
    out
}

pub(crate) fn extract_codex_text(payload: &Value) -> Option<String> {
    if let Some(msg) = payload.get("message").and_then(|m| m.as_str()) {
        let t = msg.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    if let Some(arr) = payload.get("content").and_then(|c| c.as_array()) {
        let mut parts = Vec::new();
        for item in arr {
            if let Some(text) = item
                .get("text")
                .or_else(|| item.get("input_text"))
                .or_else(|| item.get("output_text"))
                .and_then(|t| t.as_str())
            {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    parts.push(trimmed);
                }
            }
        }
        if !parts.is_empty() {
            return Some(parts.join("\n"));
        }
    }
    None
}

pub(crate) fn is_codex_injected_user_boilerplate(text: &str) -> bool {
    let t = text.trim();
    t.is_empty()
        || t.starts_with("# AGENTS.md instructions")
        || t.starts_with("<INSTRUCTIONS>")
        || t.starts_with("<environment_context>")
        || t.starts_with("<permissions instructions>")
        || t.starts_with("<collaboration_mode>")
        || t.starts_with("<turn_aborted>")
        || t.starts_with("# Files mentioned by the user:")
}

fn is_safe_codex_rollout_path(candidate: &Path, codex_home: &Path) -> bool {
    if candidate.extension().and_then(|e| e.to_str()) != Some("jsonl") {
        return false;
    }
    let Ok(canon_home) = fs::canonicalize(codex_home) else {
        return false;
    };
    let Ok(canon_file) = fs::canonicalize(candidate) else {
        return false;
    };
    canon_file.starts_with(&canon_home)
}

fn find_single_codex_session(
    codex_home: &Path,
    session_id: &str,
) -> Option<(String, String, Option<String>, Option<PathBuf>)> {
    let index_names = load_session_index_names(codex_home);
    if let Some(db_path) = find_latest_codex_state_db(codex_home) {
        if let Ok(conn) = Connection::open_with_flags(
            &db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) {
            let _ = conn.execute_batch("PRAGMA busy_timeout = 2000; PRAGMA query_only = ON;");
            let mut cols: HashSet<String> = HashSet::new();
            if let Ok(mut info) = conn.prepare("PRAGMA table_info(threads)") {
                if let Ok(rows) = info.query_map([], |r| r.get::<_, String>(1)) {
                    for c in rows.flatten() {
                        cols.insert(c);
                    }
                }
            }
            if cols.contains("id") {
                let s = |c: &str| {
                    if cols.contains(c) {
                        format!("COALESCE({c}, '')")
                    } else {
                        "''".to_string()
                    }
                };
                let o = |c: &str| {
                    if cols.contains(c) {
                        c.to_string()
                    } else {
                        "NULL".to_string()
                    }
                };
                let sql = format!(
                    "SELECT {}, {}, {}, {}, {}, {} FROM threads WHERE id = ?1 LIMIT 1",
                    s("name"),
                    s("title"),
                    s("preview"),
                    s("first_user_message"),
                    s("cwd"),
                    o("rollout_path")
                );
                if let Ok(row) = conn.query_row(&sql, [session_id], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, Option<String>>(5).unwrap_or(None),
                    ))
                }) {
                    let (db_name, title, preview, first_msg, cwd_raw, rollout_raw) = row;
                    let friendly = index_names
                        .get(session_id)
                        .cloned()
                        .or_else(|| (!db_name.trim().is_empty()).then(|| db_name.trim().to_string()))
                        .or_else(|| {
                            title
                                .lines()
                                .next()
                                .map(|l| l.trim())
                                .filter(|l| !l.is_empty())
                                .map(|l| truncate_chars(l, 72))
                        })
                        .or_else(|| {
                            first_msg
                                .lines()
                                .next()
                                .map(|l| l.trim())
                                .filter(|l| !l.is_empty())
                                .map(|l| truncate_chars(l, 72))
                        })
                        .unwrap_or_default();
                    let prev_text = if !preview.trim().is_empty() {
                        truncate_chars(preview.trim(), 140)
                    } else if !first_msg.trim().is_empty() {
                        truncate_chars(first_msg.trim(), 140)
                    } else {
                        String::new()
                    };
                    let cwd = (!cwd_raw.trim().is_empty()).then(|| strip_win_verbatim(&cwd_raw));
                    let rp = rollout_raw
                        .as_deref()
                        .filter(|x| !x.trim().is_empty())
                        .map(|x| PathBuf::from(strip_win_verbatim(x)))
                        .filter(|p| p.is_file() && is_safe_codex_rollout_path(p, codex_home));
                    return Some((friendly, prev_text, cwd, rp));
                }
            }
        }
    }
    if let Ok(all) = list_codex_sessions(true) {
        if let Some(hit) = all.into_iter().find(|s| s.id == session_id) {
            let rp = hit
                .rollout_path
                .map(PathBuf::from)
                .filter(|p| p.is_file() && is_safe_codex_rollout_path(p, codex_home));
            return Some((hit.name, hit.preview, hit.cwd, rp));
        }
    }
    None
}

pub fn archive_codex_session(session_id: &str, archive: bool) -> Result<String, String> {
    let sid = validate_codex_session_id(session_id)?;
    let bin = resolve_codex_exe()
        .ok_or_else(|| "未检测到 Codex CLI（codex）".to_string())?;
    let sub = if archive { "archive" } else { "unarchive" };
    let _ = run_codex_hidden_output(&bin, &[sub, "--", &sid])?;
    Ok(if archive {
        format!("已归档 Codex 会话 {sid}")
    } else {
        format!("已恢复 Codex 会话 {sid}")
    })
}

pub fn extract_codex_session_summary(
    session_id: &str,
    rollout_path: Option<&str>,
) -> Result<SessionSummaryExtract, String> {
    let codex_home = codex_home_dir();
    let mut fp_opt = rollout_path
        .map(strip_win_verbatim)
        .map(PathBuf::from)
        .filter(|p| p.is_file() && is_safe_codex_rollout_path(p, &codex_home));

    let mut fallback_title = String::new();
    let mut fallback_preview = String::new();
    let mut found_cwd: Option<String> = None;

    if let Some((title, preview, cwd, db_rp)) = find_single_codex_session(&codex_home, session_id) {
        fallback_title = title;
        fallback_preview = preview;
        found_cwd = cwd;
        if fp_opt.is_none() {
            fp_opt = db_rp;
        }
    }

    let mut first_user: Option<String> = None;
    let mut last_assistant: Option<String> = None;
    let transcript_str = fp_opt
        .as_ref()
        .map(|p| normalize_display_path(&p.to_string_lossy()));

    // Stream the ENTIRE rollout with fast pre-filtering so even 100MB+ rollouts containing
    // base64 image tool outputs finish in milliseconds without OOM or truncating the final answer.
    const MAX_JSON_LINE_BYTES: usize = 256 * 1024;
    if let Some(fp) = fp_opt {
        if let Ok(file) = File::open(&fp) {
            let mut reader = BufReader::with_capacity(64 * 1024, file);
            let mut line = String::new();
            loop {
                line.clear();
                let n = match reader.read_line(&mut line) {
                    Ok(0) => break,
                    Ok(n) => n,
                    Err(_) => break,
                };
                if n > MAX_JSON_LINE_BYTES {
                    continue;
                }
                let might_be_msg = line.contains("\"role\":\"user\"")
                    || line.contains("\"role\": \"user\"")
                    || line.contains("\"role\":\"assistant\"")
                    || line.contains("\"role\": \"assistant\"")
                    || line.contains("\"user_message\"")
                    || line.contains("\"agent_message\"")
                    || line.contains("\"task_complete\"");
                if !might_be_msg {
                    continue;
                }
                let Ok(v) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                let kind = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
                let Some(payload) = v.get("payload") else {
                    continue;
                };
                if kind == "response_item" {
                    let role = payload.get("role").and_then(|r| r.as_str()).unwrap_or("");
                    if let Some(text) = extract_codex_text(payload) {
                        if role == "user" {
                            if first_user.is_none() && !is_codex_injected_user_boilerplate(&text) {
                                first_user = Some(truncate_chars(&text, 220));
                            }
                        } else if role == "assistant" {
                            let clean = text.trim();
                            if !clean.is_empty() {
                                last_assistant = Some(truncate_chars(clean, 360));
                            }
                        }
                    }
                } else if kind == "event_msg" {
                    let ptype = payload.get("type").and_then(|t| t.as_str()).unwrap_or("");
                    if ptype == "user_message" {
                        if let Some(text) = extract_codex_text(payload) {
                            if first_user.is_none() && !is_codex_injected_user_boilerplate(&text) {
                                first_user = Some(truncate_chars(&text, 220));
                            }
                        }
                    } else if ptype == "agent_message" {
                        if let Some(text) = extract_codex_text(payload) {
                            last_assistant = Some(truncate_chars(&text, 360));
                        }
                    } else if ptype == "task_complete" {
                        if let Some(msg) = payload
                            .get("last_agent_message")
                            .and_then(|m| m.as_str())
                            .map(|s| s.trim())
                            .filter(|s| !s.is_empty())
                        {
                            last_assistant = Some(truncate_chars(msg, 360));
                        }
                    }
                }
            }
        }
    }

    let summary = match (&first_user, &last_assistant) {
        (Some(u), Some(a)) => format!("目标：{u}\n结论：{a}"),
        (Some(u), None) => u.clone(),
        (None, Some(a)) => a.clone(),
        (None, None) => {
            if !fallback_preview.is_empty() {
                fallback_preview
            } else if !fallback_title.is_empty() {
                fallback_title.clone()
            } else {
                format!("Codex 会话 {session_id}")
            }
        }
    };

    Ok(SessionSummaryExtract {
        session_id: Some(session_id.to_string()),
        job_id: None,
        project_path: found_cwd,
        session_name: if fallback_title.is_empty() {
            first_user.clone()
        } else {
            Some(fallback_title)
        },
        summary,
        suggested_focus: first_user.unwrap_or_default(),
        assistant_message_at: None,
        transcript_path: transcript_str,
    })
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CodexFloatingBallSnapshot {
    pub sessions: Vec<CodexFloatingBallSession>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CodexFloatingBallSession {
    pub id: String,
    pub cwd: Option<String>,
    pub title: String,
    pub updated_at: String,
    pub started_at: Option<String>,
    pub is_live: bool,
    pub state: String,
    pub is_unread: bool,
    pub preview: String,
}

#[cfg(windows)]
fn codex_process_alive() -> bool {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
        System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        },
    };
    // SAFETY: a process-only snapshot needs no process handles or elevation. The
    // initialized output buffer lives for the loop and we close the snapshot once.
    unsafe {
        let handle = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if handle == INVALID_HANDLE_VALUE {
            return false;
        }
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut ok = Process32FirstW(handle, &mut entry);
        let mut found = false;
        while ok != 0 {
            let name = &entry.szExeFile;
            let len = name.iter().position(|&c| c == 0).unwrap_or(name.len());
            if len == 9 && String::from_utf16_lossy(&name[..len]).eq_ignore_ascii_case("codex.exe")
            {
                found = true;
                break;
            }
            ok = Process32NextW(handle, &mut entry);
        }
        CloseHandle(handle);
        found
    }
}

#[cfg(not(windows))]
fn codex_process_alive() -> bool {
    fs::read_dir("/proc")
        .into_iter()
        .flatten()
        .flatten()
        .any(|e| {
            e.file_name().to_string_lossy().parse::<u32>().is_ok()
                && fs::read_to_string(e.path().join("comm")).is_ok_and(|s| s.trim() == "codex")
        })
}

const CODEX_RECENT_SECS: i64 = 24 * 60 * 60;
const CODEX_ACTIVE_SECS: i64 = 180;
const CODEX_TAIL_BYTES: u64 = 256 * 1024;

fn codex_radar_session(
    entry: CodexSessionEntry,
    home: &Path,
    now: DateTime<Utc>,
    process_alive: bool,
    seen_ms: i64,
) -> Option<CodexFloatingBallSession> {
    use std::io::{Read, Seek, SeekFrom};
    let path = Path::new(entry.rollout_path.as_deref()?);
    if !is_safe_codex_rollout_path(path, home) {
        return None;
    }
    let mut file = File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    let modified = DateTime::<Utc>::from(meta.modified().ok()?);
    let modified_age = now.timestamp() - modified.timestamp();
    if modified_age > CODEX_RECENT_SECS
        || (modified.timestamp_millis() <= seen_ms
            && (!process_alive || modified_age > CODEX_ACTIVE_SECS))
    {
        return None;
    }
    // Older state DBs lack source. Reject hosted sessions even when the
    // corresponding workbench has been hidden or its IPC call is offline.
    let mut header = Vec::new();
    BufReader::new((&mut file).take(64 * 1024))
        .read_until(b'\n', &mut header)
        .ok()?;
    if let Ok(event) = serde_json::from_slice::<Value>(&header) {
        let p = &event["payload"];
        if event["type"] == "session_meta"
            && (p["id"].as_str().is_some_and(|id| id != entry.id)
                || (!p["source"].is_null()
                    && !matches!(p["source"].as_str(), Some("cli" | "exec")))
                || matches!(p["originator"].as_str(), Some("orca_desktop" | "T3 Code")))
        {
            return None;
        }
    }
    let offset = meta.len().saturating_sub(CODEX_TAIL_BYTES);
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut buf = Vec::new();
    file.take(CODEX_TAIL_BYTES).read_to_end(&mut buf).ok()?;
    let mut preview = None;
    let mut latest = None;
    let mut start = None;
    let mut completed = None;
    let mut running_signal = false;
    for line in buf.rsplit(|c| *c == b'\n') {
        let Ok(event) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        let p = &event["payload"];
        let ts = event["timestamp"]
            .as_str()
            .and_then(|v| DateTime::parse_from_rfc3339(v).ok())
            .map(|v| v.with_timezone(&Utc));
        if latest.is_none() {
            latest = ts;
        }
        let kind = (event["type"].as_str(), p["type"].as_str());
        if kind == (Some("event_msg"), Some("agent_message"))
            || (kind == (Some("response_item"), Some("message")) && p["role"] == "assistant")
        {
            if preview.is_none() {
                preview = extract_codex_text(p);
            }
            if completed.is_some() && preview.is_some() {
                break;
            }
        }
        match kind {
            (
                Some("event_msg"),
                Some(
                    "task_complete" | "turn_completed" | "turn_aborted" | "task_aborted"
                    | "turn_failed" | "error",
                ),
            ) if completed.is_some() => break,
            (
                Some("event_msg"),
                Some("turn_aborted" | "task_aborted" | "turn_failed" | "error"),
            ) => return None,
            (Some("event_msg"), Some("task_complete" | "turn_completed")) => {
                completed = Some(ts.unwrap_or(modified));
                if let Some(text) = p["last_agent_message"]
                    .as_str()
                    .filter(|t| !t.trim().is_empty())
                {
                    preview = Some(text.trim().to_string());
                    break;
                }
            }
            (Some("event_msg"), Some("task_started" | "turn_started")) => {
                running_signal = true;
                start = ts;
                break;
            }
            // Large turns can push the start marker out of the bounded tail.
            (Some("response_item"), Some("function_call" | "custom_tool_call" | "reasoning"))
                if offset > 0 =>
            {
                running_signal = true;
            }
            _ => {}
        }
    }
    let updated = completed.or(latest).unwrap_or(modified);
    let age = now.timestamp() - updated.timestamp();
    if let Some(done) = completed {
        if !(0..CODEX_RECENT_SECS).contains(&age) || done.timestamp_millis() <= seen_ms {
            return None;
        }
    } else if !process_alive
        || !running_signal
        || !(0..=CODEX_ACTIVE_SECS).contains(&age)
        || modified_age > CODEX_ACTIVE_SECS
    {
        return None;
    }
    Some(CodexFloatingBallSession {
        id: entry.id,
        cwd: entry.cwd,
        title: entry.name,
        updated_at: updated.to_rfc3339(),
        started_at: start.map(|v| v.to_rfc3339()),
        is_live: completed.is_none(),
        state: if completed.is_some() {
            "completed"
        } else {
            "working"
        }
        .into(),
        is_unread: completed.is_some(),
        preview: preview
            .map(|s| truncate_chars(&s, 240))
            .unwrap_or(entry.preview),
    })
}

fn codex_snapshot_at(
    home: &Path,
    now: DateTime<Utc>,
    process_alive: bool,
    baseline_at: &str,
    watermarks: &HashMap<String, String>,
) -> CodexFloatingBallSnapshot {
    let mut snapshot = CodexFloatingBallSnapshot::default();
    let Some(db_path) = find_latest_codex_state_db(home) else {
        return snapshot;
    };
    let timestamp = |s: &str| {
        DateTime::parse_from_rfc3339(s)
            .ok()
            .map(|v| v.timestamp_millis())
    };
    let baseline = timestamp(baseline_at).unwrap_or(i64::MAX);
    let since = (now.timestamp() - CODEX_RECENT_SECS)
        .max((baseline / 1000).min(now.timestamp() - CODEX_ACTIVE_SECS));
    let rows = read_sessions_from_state_db(&db_path, false, &HashMap::new(), Some(since))
        .unwrap_or_default();
    for row in rows {
        if validate_codex_session_id(&row.id).is_err() {
            continue;
        }
        let key = format!("codex:{}", row.id.to_ascii_lowercase());
        let seen = watermarks
            .get(&key)
            .and_then(|s| timestamp(s))
            .unwrap_or_default();
        if let Some(session) =
            codex_radar_session(row, home, now, process_alive, baseline.max(seen))
        {
            snapshot.sessions.push(session);
        }
    }
    snapshot
}

pub fn get_codex_floating_ball_snapshot(
    baseline_at: &str,
    watermarks: &HashMap<String, String>,
) -> CodexFloatingBallSnapshot {
    let home = codex_home_dir();
    if !home.is_dir() {
        return CodexFloatingBallSnapshot::default();
    }
    codex_snapshot_at(
        &home,
        Utc::now(),
        codex_process_alive(),
        baseline_at,
        watermarks,
    )
}

/// Inspect the latest turn boundary without reading an entire rollout.
pub(crate) fn rollout_running(path: Option<&str>) -> bool {
    use std::io::{Read, Seek, SeekFrom};
    let Some(path) = path else { return false };
    let Ok(mut file) = std::fs::File::open(path) else {return true};
    let len = file.metadata().map(|m|m.len()).unwrap_or(0);
    let mut buf = Vec::new();
    if file.seek(SeekFrom::Start(len.saturating_sub(256 * 1024))).is_err()
        || file.read_to_end(&mut buf).is_err() { return true; }
    for line in buf.rsplit(|c|*c==b'\n') {
        if !line.windows(9).any(|w|w==b"event_msg") {continue;}
        let Ok(event) = serde_json::from_slice::<serde_json::Value>(line) else {continue};
        if event["type"] != "event_msg" {continue;}
        match event["payload"]["type"].as_str() {
            Some("task_started" | "turn_started") => return true,
            Some("task_complete" | "turn_aborted" | "turn_completed") => return false,
            _ => {}
        }
    }
    len > 256 * 1024
}

#[derive(Debug, Clone, Default)]
pub struct CodexSubagentNode {
    pub id: String,
    pub parent_thread_id: Option<String>,
    pub name: String,
    pub preview: String,
    pub cwd: Option<String>,
    pub model: Option<String>,
    pub git_branch: Option<String>,
    pub agent_role: Option<String>,
    pub agent_nickname: Option<String>,
    pub tokens_used: u64,
    pub updated_ts: i64,
    pub archived: bool,
    pub rollout_path: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct CodexLineageData {
    /// `(parent_thread_id, child_thread_id)` from `thread_spawn_edges`.
    pub edges: Vec<(String, String)>,
    pub subagents: Vec<CodexSubagentNode>,
}

fn codex_file_stamp(path: &Path) -> (u128, u64) {
    fs::metadata(path)
        .ok()
        .map(|m| {
            let mtime = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            (mtime, m.len())
        })
        .unwrap_or((0, 0))
}

/// Mtime-cached combined Codex sessions + subagent lineage loader for Agent Tree.
/// Avoids double DB opens and repeated SQLite scans when `state_*.sqlite` + `-wal` + `session_index.jsonl` are unchanged.
pub fn list_codex_tree_data(force_refresh: bool) -> (Vec<CodexSessionEntry>, CodexLineageData) {
    type CodexTreeCacheVal = (
        PathBuf,
        (u128, u64),
        (u128, u64),
        (u128, u64),
        Vec<CodexSessionEntry>,
        CodexLineageData,
    );
    static CODEX_TREE_CACHE: std::sync::OnceLock<std::sync::Mutex<Option<CodexTreeCacheVal>>> =
        std::sync::OnceLock::new();

    let codex_home = codex_home_dir();
    if !codex_home.is_dir() {
        return (Vec::new(), CodexLineageData::default());
    }
    let Some(db_path) = find_latest_codex_state_db(&codex_home) else {
        let sessions = list_codex_sessions(false).unwrap_or_default();
        return (sessions, CodexLineageData::default());
    };
    let wal_path = PathBuf::from(format!("{}-wal", db_path.to_string_lossy()));
    let index_path = codex_home.join("session_index.jsonl");
    let db_stamp = codex_file_stamp(&db_path);
    let wal_stamp = codex_file_stamp(&wal_path);
    let idx_stamp = codex_file_stamp(&index_path);

    let cache = CODEX_TREE_CACHE.get_or_init(|| std::sync::Mutex::new(None));
    if !force_refresh {
        if let Ok(guard) = cache.lock() {
            if let Some((c_path, c_db, c_wal, c_idx, sessions, lineage)) = guard.as_ref() {
                if *c_path == db_path
                    && *c_db == db_stamp
                    && *c_wal == wal_stamp
                    && *c_idx == idx_stamp
                {
                    return (sessions.clone(), lineage.clone());
                }
            }
        }
    }

    let index_names = load_session_index_names(&codex_home);
    let sessions = read_sessions_from_state_db(&db_path, false, &index_names, None)
        .unwrap_or_else(|_| scan_sessions_from_jsonl(&codex_home, false, &index_names));
    let lineage = list_codex_subagent_lineage_from_db(&db_path);
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((
            db_path,
            db_stamp,
            wal_stamp,
            idx_stamp,
            sessions.clone(),
            lineage.clone(),
        ));
    }
    (sessions, lineage)
}

/// Read-only loader for Codex subagent threads and `thread_spawn_edges` (used by Agent Tree).
pub fn list_codex_subagent_lineage() -> CodexLineageData {
    let codex_home = codex_home_dir();
    let Some(db_path) = find_latest_codex_state_db(&codex_home) else {
        return CodexLineageData::default();
    };
    list_codex_subagent_lineage_from_db(&db_path)
}

pub(crate) fn list_codex_subagent_lineage_from_db(db_path: &Path) -> CodexLineageData {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let Ok(conn) = Connection::open_with_flags(db_path, flags) else {
        return CodexLineageData::default();
    };
    let _ = conn.execute_batch("PRAGMA busy_timeout = 2000; PRAGMA query_only = ON;");

    let mut edges: Vec<(String, String)> = Vec::new();
    let mut parent_by_child: HashMap<String, String> = HashMap::new();
    let has_edges_table = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'thread_spawn_edges' LIMIT 1",
            [],
            |_| Ok(()),
        )
        .is_ok();
    if has_edges_table {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges
             WHERE COALESCE(parent_thread_id, '') != '' AND COALESCE(child_thread_id, '') != ''",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            }) {
                for (p, c) in rows.flatten() {
                    parent_by_child.insert(c.clone(), p.clone());
                    edges.push((p, c));
                }
            }
        }
    }

    let mut cols: HashSet<String> = HashSet::new();
    if let Ok(mut info_stmt) = conn.prepare("PRAGMA table_info(threads)") {
        if let Ok(rows) = info_stmt.query_map([], |r| r.get::<_, String>(1)) {
            for name in rows.flatten() {
                cols.insert(name);
            }
        }
    }
    if !cols.contains("id") {
        return CodexLineageData {
            edges,
            subagents: Vec::new(),
        };
    }

    let col_str = |c: &str| {
        if cols.contains(c) {
            format!("COALESCE({c}, '')")
        } else {
            "''".to_string()
        }
    };
    let col_opt = |c: &str| {
        if cols.contains(c) {
            c.to_string()
        } else {
            "NULL".to_string()
        }
    };
    let col_int = |c: &str| {
        if cols.contains(c) {
            format!("COALESCE({c}, 0)")
        } else {
            "0".to_string()
        }
    };

    let mut conds: Vec<&str> = Vec::new();
    if cols.contains("agent_role") {
        conds.push("COALESCE(agent_role, '') != ''");
    }
    if cols.contains("source") {
        conds.push("COALESCE(source, '') LIKE '%subagent%'");
    }
    if cols.contains("attached_thread_parent_id") {
        conds.push("COALESCE(attached_thread_parent_id, '') != ''");
    }
    if has_edges_table {
        conds.push("id IN (SELECT child_thread_id FROM thread_spawn_edges)");
    }
    if conds.is_empty() {
        return CodexLineageData {
            edges,
            subagents: Vec::new(),
        };
    }

    let sql = format!(
        "SELECT id, {name}, {title}, {preview}, {first_msg}, {cwd}, {model}, {branch},
                {archived}, {tokens}, {updated}, {rollout},
                {agent_role}, {agent_nickname}, {source}, {attached_parent}
         FROM threads
         WHERE ({where_cond})
         ORDER BY {updated} DESC",
        name = col_str("name"),
        title = col_str("title"),
        preview = col_str("preview"),
        first_msg = col_str("first_user_message"),
        cwd = col_str("cwd"),
        model = col_opt("model"),
        branch = col_opt("git_branch"),
        archived = col_int("archived"),
        tokens = col_int("tokens_used"),
        updated = col_int("updated_at"),
        rollout = col_opt("rollout_path"),
        agent_role = col_opt("agent_role"),
        agent_nickname = col_opt("agent_nickname"),
        source = col_str("source"),
        attached_parent = col_opt("attached_thread_parent_id"),
        where_cond = conds.join(" OR "),
    );

    let mut subagents = Vec::new();
    if let Ok(mut stmt) = conn.prepare(&sql) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1).unwrap_or_default(),
                r.get::<_, String>(2).unwrap_or_default(),
                r.get::<_, String>(3).unwrap_or_default(),
                r.get::<_, String>(4).unwrap_or_default(),
                r.get::<_, String>(5).unwrap_or_default(),
                r.get::<_, Option<String>>(6).unwrap_or(None),
                r.get::<_, Option<String>>(7).unwrap_or(None),
                r.get::<_, i64>(8).unwrap_or(0) != 0,
                r.get::<_, i64>(9).unwrap_or(0).max(0) as u64,
                r.get::<_, i64>(10).unwrap_or(0),
                r.get::<_, Option<String>>(11).unwrap_or(None),
                r.get::<_, Option<String>>(12).unwrap_or(None),
                r.get::<_, Option<String>>(13).unwrap_or(None),
                r.get::<_, String>(14).unwrap_or_default(),
                r.get::<_, Option<String>>(15).unwrap_or(None),
            ))
        }) {
            for (
                id,
                db_name,
                title,
                preview,
                first_msg,
                cwd_raw,
                model,
                git_branch,
                archived,
                tokens_used,
                updated_ts,
                rollout_raw,
                agent_role_col,
                agent_nickname_col,
                source_raw,
                attached_parent,
            ) in rows.flatten()
            {
                let source_val: serde_json::Value =
                    serde_json::from_str(&source_raw).unwrap_or(serde_json::Value::Null);
                let spawn = source_val
                    .get("subagent")
                    .and_then(|s| s.get("thread_spawn"));
                let parent_from_source = spawn
                    .and_then(|s| s.get("parent_thread_id"))
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let role_from_source = spawn
                    .and_then(|s| s.get("agent_role"))
                    .and_then(serde_json::Value::as_str)
                    .or_else(|| {
                        source_val
                            .get("subagent")
                            .and_then(|s| s.get("other"))
                            .and_then(serde_json::Value::as_str)
                    })
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let nick_from_source = spawn
                    .and_then(|s| s.get("agent_nickname"))
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);

                let agent_role = agent_role_col
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .or(role_from_source);
                let agent_nickname = agent_nickname_col
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .or(nick_from_source);
                let parent_thread_id = parent_by_child
                    .get(&id)
                    .cloned()
                    .or(parent_from_source)
                    .or_else(|| {
                        attached_parent
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty())
                    })
                    .filter(|p| p != &id);

                let name = [
                    agent_nickname.as_deref(),
                    Some(db_name.trim()),
                    title.lines().next().map(str::trim),
                    first_msg.lines().next().map(str::trim),
                    agent_role.as_deref(),
                ]
                .into_iter()
                .flatten()
                .find(|s| !s.is_empty())
                .map(|s| truncate_chars(s, 72))
                .unwrap_or_else(|| format!("Codex 子代理 {}", id.chars().take(8).collect::<String>()));

                let prev_text = if !preview.trim().is_empty() {
                    truncate_chars(preview.trim(), 140)
                } else if !first_msg.trim().is_empty() {
                    truncate_chars(first_msg.trim(), 140)
                } else {
                    String::new()
                };

                let cwd = if cwd_raw.trim().is_empty() {
                    None
                } else {
                    Some(strip_win_verbatim(&cwd_raw))
                };
                let rollout_path = rollout_raw
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .map(|p| {
                        if cfg!(windows) || !Path::new(p).is_absolute() {
                            strip_win_verbatim(p)
                        } else {
                            p.to_string()
                        }
                    });

                subagents.push(CodexSubagentNode {
                    id,
                    parent_thread_id,
                    name,
                    preview: prev_text,
                    cwd,
                    model,
                    git_branch,
                    agent_role,
                    agent_nickname,
                    tokens_used,
                    updated_ts,
                    archived,
                    rollout_path,
                });
            }
        }
    }

    CodexLineageData { edges, subagents }
}

#[cfg(test)]
mod tests {
    #[test]
    fn radar_requires_a_recent_open_turn_and_process_and_reads_only_native_sessions() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let now = Utc::now();
        let baseline = (now - chrono::Duration::hours(48)).to_rfc3339();
        let snap = |alive, marks: &HashMap<String, String>| {
            codex_snapshot_at(home, now, alive, &baseline, marks)
        };
        assert!(snap(true, &HashMap::new()).sessions.is_empty());

        let path = home.join("state_5.sqlite");
        let db = Connection::open(&path).unwrap();
        db.execute_batch(
            "PRAGMA journal_mode=WAL;
            CREATE TABLE threads(id TEXT, title TEXT, cwd TEXT, updated_at INTEGER,
                archived INTEGER, source TEXT, rollout_path TEXT);",
        )
        .unwrap();
        let iso = now.to_rfc3339();
        let started = serde_json::json!({"timestamp":iso,"type":"event_msg","payload":{"type":"task_started"}});
        let done = serde_json::json!({"timestamp":iso,"type":"event_msg","payload":{"type":"task_complete"}});
        let answer = serde_json::json!({"timestamp":iso,"type":"response_item",
            "payload":{"type":"message","role":"assistant","content":[{"text":"完成测试"}]}});
        let mut stale = started.clone();
        stale["timestamp"] = (now - chrono::Duration::minutes(10)).to_rfc3339().into();
        let mut old = done.clone();
        old["timestamp"] = (now - chrono::Duration::hours(25)).to_rfc3339().into();
        let aborted = serde_json::json!({"timestamp":iso,"type":"event_msg","payload":{"type":"turn_aborted"}});
        let hosted =
            serde_json::json!({"type":"session_meta","payload":{"originator":"orca_desktop"}});
        for (id, text) in [
            ("Live", format!("{done}\n{started}\n{{")),
            ("Done", format!("{started}\n{answer}\n{done}\n")),
            ("Archived", done.to_string()),
            ("Hosted", format!("{hosted}\n{started}\n")),
            ("Ide", started.to_string()),
            ("Stale", stale.to_string()),
            ("Old", old.to_string()),
            ("Abort", format!("{started}\n{aborted}\n")),
            ("Unknown", answer.to_string()),
        ] {
            let file = home.join(format!("{id}.jsonl"));
            fs::write(&file, text).unwrap();
            db.execute(
                "INSERT INTO threads VALUES (?1,'title','C:/project',?2,?3,?4,?5)",
                rusqlite::params![
                    id,
                    now.timestamp(),
                    id == "Archived",
                    if id == "Ide" { "vscode" } else { "cli" },
                    file.to_str().unwrap()
                ],
            )
            .unwrap();
        }
        let rows = snap(true, &HashMap::new()).sessions;
        assert_eq!(rows.len(), 2, "{rows:?}");
        let live = rows.iter().find(|s| s.id == "Live").unwrap();
        assert!(live.is_live && !live.is_unread && live.started_at.is_some());
        assert_eq!(live.state, "working");
        let offline = snap(false, &HashMap::new()).sessions;
        assert_eq!(offline.len(), 1);
        assert!(offline[0].is_unread && !offline[0].is_live);
        assert_eq!(offline[0].state, "completed");
        assert_eq!(offline[0].preview, "完成测试");
        assert!(
            snap(false, &HashMap::from([("codex:done".into(), iso.clone())]))
                .sessions
                .is_empty()
        );
        assert!(codex_snapshot_at(home, now, false, &iso, &HashMap::new())
            .sessions
            .is_empty());
        drop(db);
        let before = fs::read(&path).unwrap();
        assert_eq!(snap(true, &HashMap::new()).sessions.len(), 2);
        assert_eq!(fs::read(&path).unwrap(), before);
        assert!(!path.with_extension("sqlite-shm").exists());
        assert!(!path.with_extension("sqlite-wal").exists());
    }

    #[test]

    fn archive_guard_reads_the_latest_codex_turn() {
        let dir=tempfile::tempdir().unwrap();
        let file=dir.path().join("test.jsonl");
        let started=r#"{"type":"event_msg","payload":{"type":"task_started"}}"#;
        let done=r#"{"type":"event_msg","payload":{"type":"task_complete"}}"#;
        std::fs::write(&file,format!("{done}\n{started}\n")).unwrap();
        assert!(super::rollout_running(file.to_str()));
        std::fs::write(&file,format!("{started}\n{done}\n")).unwrap();
        assert!(!super::rollout_running(file.to_str()));
    }

    use super::*;

    #[test]
    fn test_strip_win_verbatim_and_toml_trust_preservation() {
        assert_eq!(
            strip_win_verbatim(r"\\?\E:\code\GAME\模拟股票"),
            r"E:\code\GAME\模拟股票"
        );
        let sample = "# user comment\nmodel = \"gpt-6.2-astra\"\n\n[projects.'E:\\code\\demo']\ntrust_level = \"trusted\"\n";
        let doc: DocumentMut = sample.parse().unwrap();
        let (trusted, count) = is_path_trusted_in_doc(&doc, r"E:\code\demo");
        assert!(trusted);
        assert_eq!(count, 1);
        let (trusted_sub, _) = is_path_trusted_in_doc(&doc, r"E:\code\demo\sub");
        assert!(trusted_sub);
        let (trusted_other, _) = is_path_trusted_in_doc(&doc, r"E:\code\other");
        assert!(!trusted_other);
    }

    #[test]
    fn test_aggregate_codex_activity_includes_archived_timestamps() {
        let sessions = vec![
            CodexSessionEntry {
                is_running: false,
                id: "s-old".to_string(),
                name: "旧活跃会话".to_string(),
                preview: String::new(),
                cwd: Some(r"E:\code\审计技能树项目开发".to_string()),
                model: None,
                git_branch: None,
                archived: false,
                is_pinned: false,
                tokens_used: 0,
                updated_at: None,
                updated_ts: Some(1_700_000_100),
                rollout_path: None,
            },
            CodexSessionEntry {
                is_running: false,
                id: "s-archived-new".to_string(),
                name: "刚归档的会话".to_string(),
                preview: String::new(),
                cwd: Some(r"e:\code\审计技能树项目开发\".to_string()),
                model: None,
                git_branch: None,
                archived: true,
                is_pinned: false,
                tokens_used: 0,
                updated_at: None,
                updated_ts: Some(1_700_009_999),
                rollout_path: None,
            },
        ];
        let map = aggregate_codex_activity(&sessions);
        let key = path_key(r"E:\code\审计技能树项目开发");
        let summary = map.get(&key).expect("project summary");
        assert_eq!(summary.session_count, 2);
        assert_eq!(summary.last_active_ts, Some(1_700_009_999));
        assert_eq!(summary.last_session_id.as_deref(), Some("s-archived-new"));
        assert_eq!(summary.last_title.as_deref(), Some("刚归档的会话"));
    }
}
