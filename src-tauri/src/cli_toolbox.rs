use crate::db::Database;
use crate::models::{
    normalize_display_path, CliToolboxOverview, DiscoveredLocalBinEntry, ProjectCliEntry,
    ProjectRecord, ThirdPartyCliSkillEntry,
};
use chrono::Utc;
use rayon::prelude::*;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, UNIX_EPOCH};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const STALE_GRACE_SECS: i64 = 60;
const VERSION_PROBE_TIMEOUT_MS: u64 = 3_000;

fn default_local_bin_dir() -> PathBuf {
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".local")
        .join("bin")
}

fn default_skill_dirs() -> Vec<PathBuf> {
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };
    vec![
        home.join(".cc-switch").join("skills"),
        home.join(".claude").join("skills"),
        home.join(".agents").join("skills"),
    ]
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

fn is_system_base_tool(cmd_lower: &str) -> bool {
    if cmd_lower.starts_with("python") || cmd_lower.starts_with("pip") {
        return true;
    }
    matches!(
        cmd_lower,
        "uv" | "uvw"
            | "uvx"
            | "rg"
            | "fd"
            | "zoxide"
            | "env"
            | "claude"
            | "codex"
            | "agy"
            | "t3"
            | "node"
            | "npm"
            | "npx"
            | "pnpm"
            | "git"
            | "gh"
            | "cargo"
            | "rustc"
            | "rustup"
            | "bun"
            | "deno"
            | "jq"
            | "fzf"
            | "bat"
            | "eza"
    )
}

fn ext_priority(path: &Path) -> u8 {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("exe") => 5,
        Some("cmd") => 4,
        Some("bat") => 3,
        Some("ps1") => 2,
        None => 1,
        _ => 0,
    }
}

fn is_ignorable_bin_file(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return true;
    };
    let lower = name.to_ascii_lowercase();
    if lower.starts_with('.') || lower == "__pycache__" {
        return true;
    }
    if lower.ends_with(".bak")
        || lower.ends_with(".tmp")
        || lower.ends_with(".dll")
        || lower.ends_with(".pdb")
        || lower.ends_with(".lib")
        || lower.ends_with(".exp")
        || lower.ends_with(".fish")
        || lower.ends_with(".py")
        || lower.ends_with(".pyc")
        || lower.ends_with(".json")
        || lower.ends_with(".md")
        || lower.ends_with(".txt")
    {
        return true;
    }
    false
}

fn resolve_command_in_dir(dir: &Path, command: &str) -> Option<PathBuf> {
    let trimmed = command.trim();
    if trimmed.is_empty() || !dir.is_dir() {
        return None;
    }
    // On Windows, prefer executable wrappers (.exe/.cmd/.bat/.ps1) over bare extensionless
    // POSIX shell shims when both coexist in the same directory (e.g. xocr + xocr.cmd).
    #[cfg(windows)]
    {
        let has_known_ext = Path::new(trimmed)
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| {
                matches!(
                    e.to_ascii_lowercase().as_str(),
                    "exe" | "cmd" | "bat" | "ps1"
                )
            });
        if !has_known_ext {
            for ext in [".exe", ".cmd", ".bat", ".ps1"] {
                let candidate = dir.join(format!("{trimmed}{ext}"));
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    let direct = dir.join(trimmed);
    if direct.is_file() {
        return Some(direct);
    }
    None
}

pub fn resolve_command_binary(command: &str, local_bin_dir: &Path) -> Option<PathBuf> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Reject path traversal / shell injection characters
    if trimmed.contains("..")
        || trimmed.contains('&')
        || trimmed.contains('|')
        || trimmed.contains(';')
        || trimmed.contains('`')
    {
        return None;
    }
    let as_path = Path::new(trimmed);
    if as_path.is_absolute() && as_path.is_file() {
        return Some(as_path.to_path_buf());
    }
    if let Some(found) = resolve_command_in_dir(local_bin_dir, trimmed) {
        return Some(found);
    }
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            if let Some(found) = resolve_command_in_dir(&dir, trimmed) {
                return Some(found);
            }
        }
    }
    None
}

fn collect_skill_map(skill_dirs: &[PathBuf]) -> HashMap<String, (String, String)> {
    // key: lowercased skill dir name -> (original skill name, SKILL.md path)
    let mut map: HashMap<String, (String, String)> = HashMap::new();
    for root in skill_dirs {
        let Ok(entries) = fs::read_dir(root) else {
            continue;
        };
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let skill_md = dir.join("SKILL.md");
            if !skill_md.is_file() {
                continue;
            }
            let Some(orig_name) = dir.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let key = orig_name.to_ascii_lowercase();
            map.entry(key).or_insert_with(|| {
                (
                    orig_name.to_string(),
                    normalize_display_path(&skill_md.to_string_lossy()),
                )
            });
        }
    }
    map
}

fn match_skill_for_command(
    command: &str,
    explicit_skill: Option<&str>,
    skill_map: &HashMap<String, (String, String)>,
) -> Option<(String, String)> {
    if let Some(name) = explicit_skill.map(str::trim).filter(|s| !s.is_empty()) {
        return skill_map.get(&name.to_ascii_lowercase()).cloned();
    }
    let cmd_l = command.trim().to_ascii_lowercase();
    if cmd_l.is_empty() {
        return None;
    }
    // 1. Exact match (e.g. aipm -> aipm, audit-ledger -> audit-ledger)
    if let Some(hit) = skill_map.get(&cmd_l) {
        return Some(hit.clone());
    }
    // 2. Common `<cmd>-cli` or `<cmd>-*-cli` suffix match (e.g. cfa -> cfa-workpaper-cli)
    if let Some(hit) = skill_map.get(&format!("{cmd_l}-cli")) {
        return Some(hit.clone());
    }
    let prefix = format!("{cmd_l}-");
    skill_map
        .iter()
        .find(|(k, _)| k.starts_with(&prefix) && k.ends_with("-cli"))
        .map(|(_, v)| v.clone())
}

fn infer_command_from_cli_skill(skill_name: &str) -> Option<String> {
    let lower = skill_name.trim().to_ascii_lowercase();
    if lower.is_empty() || lower == "cli-hub-meta-skill" {
        return None;
    }
    let is_cli_skill = lower.ends_with("-cli")
        || lower.ends_with("cli") && lower.len() > 3
        || lower.contains("-cli-");
    if !is_cli_skill {
        return None;
    }
    let inferred = match lower.as_str() {
        "obsidian-cli" => "obsidian".to_string(),
        "orca-cli" => "orca".to_string(),
        "officecli" => "officecli".to_string(),
        "dreamina-canvas-cli" => "dreamina".to_string(),
        "cfa-workpaper-cli" => "cfa".to_string(),
        "invoice-helper-cli" => "invoice-cli".to_string(),
        other => other.strip_suffix("-cli").unwrap_or(other).to_string(),
    };
    Some(inferred)
}

fn read_git_last_commit_ts(project_path: &str) -> Option<i64> {
    let p = Path::new(project_path);
    if !p.join(".git").exists() {
        return None;
    }
    let mut cmd = Command::new("git");
    cmd.args(["-C", project_path, "log", "-1", "--format=%ct"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout)
        .trim()
        .parse::<i64>()
        .ok()
}

fn probe_binary_version(binary_path: &Path, version_args: Option<&str>) -> Result<String, String> {
    let args: Vec<String> = version_args
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.split_whitespace().map(|w| w.to_string()).collect())
        .unwrap_or_else(|| vec!["--version".to_string()]);

    let ext = binary_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());

    let mut cmd = match ext.as_deref() {
        Some("cmd") | Some("bat") => {
            let mut c = Command::new("cmd");
            c.arg("/C").arg(binary_path).args(&args);
            c
        }
        Some("ps1") => {
            let mut c = Command::new("powershell");
            c.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
                .arg(binary_path)
                .args(&args);
            c
        }
        _ => {
            let mut c = Command::new(binary_path);
            c.args(&args);
            c
        }
    };
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动进程: {e}"))?;

    let deadline = Instant::now() + Duration::from_millis(VERSION_PROBE_TIMEOUT_MS);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("版本探测超时 (3s)".to_string());
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => return Err(format!("等待进程失败: {e}")),
        }
    }

    let out = child
        .wait_with_output()
        .map_err(|e| format!("读取输出失败: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    let first_line = stdout
        .lines()
        .chain(stderr.lines())
        .map(str::trim)
        .find(|l| !l.is_empty());

    if out.status.success() {
        let text = first_line.unwrap_or("ok");
        Ok(text.chars().take(96).collect())
    } else if let Some(line) = first_line {
        Err(line.chars().take(96).collect())
    } else {
        Err(format!("退出码 {:?}", out.status.code()))
    }
}

pub fn inspect_cli_toolbox_at(
    projects: &[ProjectRecord],
    local_bin_dir: &Path,
    skill_dirs: &[PathBuf],
    probe_versions: bool,
) -> CliToolboxOverview {
    let skill_map = collect_skill_map(skill_dirs);

    // 1. Project companion CLIs
    let mut bound_commands: HashSet<String> = HashSet::new();
    let mut used_skills: HashSet<String> = HashSet::new();

    let mut project_clis: Vec<ProjectCliEntry> = projects
        .par_iter()
        .filter_map(|p| {
            let cfg = p.companion_cli.clone()?;
            let cmd = cfg.command.trim();
            if cmd.is_empty() {
                return None;
            }
            let bin_path = resolve_command_binary(cmd, local_bin_dir);
            let bin_mtime = bin_path.as_deref().and_then(file_mtime_secs);
            let last_commit_ts = if p.is_missing {
                None
            } else {
                read_git_last_commit_ts(&p.path)
            };

            let (status, stale_seconds) = match (bin_path.as_ref(), bin_mtime, last_commit_ts) {
                (None, _, _) => ("missing".to_string(), None),
                (Some(_), Some(bm), Some(ct)) if ct > bm + STALE_GRACE_SECS => {
                    ("stale".to_string(), Some(ct - bm))
                }
                _ => ("ready".to_string(), None),
            };

            let (version, probe_error) = if probe_versions {
                if let Some(ref bp) = bin_path {
                    match probe_binary_version(bp, cfg.version_args.as_deref()) {
                        Ok(v) => (Some(v), None),
                        Err(e) => (None, Some(e)),
                    }
                } else {
                    (None, None)
                }
            } else {
                (None, None)
            };

            let matched_skill =
                match_skill_for_command(cmd, cfg.skill_name.as_deref(), &skill_map);
            let project_name = p
                .display_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&p.folder_name)
                .to_string();

            Some(ProjectCliEntry {
                project_id: p.id.clone(),
                project_name,
                project_path: p.path.clone(),
                config: cfg,
                status,
                binary_path: bin_path.map(|bp| normalize_display_path(&bp.to_string_lossy())),
                binary_mtime_ts: bin_mtime,
                last_commit_ts,
                stale_seconds,
                version,
                probe_error,
                skill_found: matched_skill.is_some(),
                skill_path: matched_skill.map(|(_, path)| path),
            })
        })
        .collect();

    project_clis.sort_by(|a, b| {
        let rank = |s: &str| match s {
            "missing" => 0,
            "stale" => 1,
            _ => 2,
        };
        rank(&a.status)
            .cmp(&rank(&b.status))
            .then_with(|| a.project_name.to_lowercase().cmp(&b.project_name.to_lowercase()))
    });

    for item in &project_clis {
        bound_commands.insert(item.config.command.trim().to_ascii_lowercase());
        if let Some(ref sn) = item.config.skill_name {
            used_skills.insert(sn.trim().to_ascii_lowercase());
        }
        if let Some((sk, _)) = match_skill_for_command(
            &item.config.command,
            item.config.skill_name.as_deref(),
            &skill_map,
        ) {
            used_skills.insert(sk.to_ascii_lowercase());
        }
    }

    // 2. Scan ~/.local/bin and deduplicate wrapper pairs (prefer .exe > .cmd > .bat > .ps1 > bare)
    let mut best_by_cmd: HashMap<String, (u8, PathBuf, u64, Option<i64>)> = HashMap::new();
    if let Ok(entries) = fs::read_dir(local_bin_dir) {
        for entry in entries.flatten() {
            let fp = entry.path();
            if !fp.is_file() || is_ignorable_bin_file(&fp) {
                continue;
            }
            let Some(stem) = fp.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            let cmd_clean = stem.trim();
            if cmd_clean.is_empty() {
                continue;
            }
            let key = cmd_clean.to_ascii_lowercase();
            let prio = ext_priority(&fp);
            let meta = entry.metadata().ok();
            let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            let mtime = file_mtime_secs(&fp);
            let replace = match best_by_cmd.get(&key) {
                Some((old_prio, _, _, _)) => prio > *old_prio,
                None => true,
            };
            if replace {
                best_by_cmd.insert(key, (prio, fp, size, mtime));
            }
        }
    }

    let mut unbound_custom_bins: Vec<DiscoveredLocalBinEntry> = Vec::new();
    let mut system_bins: Vec<DiscoveredLocalBinEntry> = Vec::new();

    for (cmd_key, (_, fp, size_bytes, mtime_ts)) in best_by_cmd {
        if bound_commands.contains(&cmd_key) {
            continue;
        }
        let name = fp
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&cmd_key)
            .to_string();
        let command = fp
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(&cmd_key)
            .to_string();
        let is_sys = is_system_base_tool(&cmd_key);
        let matched_skill = if is_sys {
            None
        } else {
            match_skill_for_command(&command, None, &skill_map)
        };
        if let Some((ref sn, _)) = matched_skill {
            used_skills.insert(sn.to_ascii_lowercase());
        }
        let entry = DiscoveredLocalBinEntry {
            name,
            command,
            path: normalize_display_path(&fp.to_string_lossy()),
            size_bytes,
            mtime_ts,
            is_system_tool: is_sys,
            matched_skill_name: matched_skill.as_ref().map(|(n, _)| n.clone()),
            matched_skill_path: matched_skill.map(|(_, p)| p),
            version: None,
        };
        if is_sys {
            system_bins.push(entry);
        } else {
            unbound_custom_bins.push(entry);
        }
    }

    if probe_versions && !unbound_custom_bins.is_empty() {
        unbound_custom_bins.par_iter_mut().for_each(|item| {
            if let Ok(v) = probe_binary_version(Path::new(&item.path), None) {
                item.version = Some(v);
            }
        });
    }

    unbound_custom_bins.sort_by_key(|a| a.command.to_ascii_lowercase());
    system_bins.sort_by_key(|a| a.command.to_ascii_lowercase());

    // 3. Third-party Agent CLI skills
    let mut third_party_cli_skills: Vec<ThirdPartyCliSkillEntry> = skill_map
        .iter()
        .filter(|(k, _)| !used_skills.contains(*k))
        .filter_map(|(_, (orig_name, skill_path))| {
            let inferred_cmd = infer_command_from_cli_skill(orig_name)?;
            if bound_commands.contains(&inferred_cmd.to_ascii_lowercase()) {
                return None;
            }
            let bin_path = resolve_command_binary(&inferred_cmd, local_bin_dir);
            Some(ThirdPartyCliSkillEntry {
                skill_name: orig_name.clone(),
                skill_path: skill_path.clone(),
                inferred_command: inferred_cmd,
                available: bin_path.is_some(),
                binary_path: bin_path.map(|bp| normalize_display_path(&bp.to_string_lossy())),
                version: None,
            })
        })
        .collect();

    if probe_versions && !third_party_cli_skills.is_empty() {
        third_party_cli_skills.par_iter_mut().for_each(|item| {
            if let Some(ref bp) = item.binary_path {
                if let Ok(v) = probe_binary_version(Path::new(bp), None) {
                    item.version = Some(v);
                }
            }
        });
    }

    third_party_cli_skills.sort_by(|a, b| {
        b.available
            .cmp(&a.available)
            .then_with(|| a.skill_name.to_ascii_lowercase().cmp(&b.skill_name.to_ascii_lowercase()))
    });

    CliToolboxOverview {
        local_bin_dir: normalize_display_path(&local_bin_dir.to_string_lossy()),
        project_clis,
        unbound_custom_bins,
        system_bins,
        third_party_cli_skills,
        probed_versions: probe_versions,
        checked_at: Utc::now().to_rfc3339(),
    }
}

pub fn get_cli_toolbox_overview(
    db: &Database,
    probe_versions: bool,
) -> Result<CliToolboxOverview, String> {
    let projects = db.list_projects()?;
    let local_bin_dir = default_local_bin_dir();
    let skill_dirs = default_skill_dirs();
    Ok(inspect_cli_toolbox_at(
        &projects,
        &local_bin_dir,
        &skill_dirs,
        probe_versions,
    ))
}

pub fn probe_cli_help(command: &str) -> Result<String, String> {
    let local_bin_dir = default_local_bin_dir();
    let bin_path = resolve_command_binary(command, &local_bin_dir)
        .ok_or_else(|| format!("未在 ~/.local/bin 或 PATH 中找到命令：{command}"))?;

    let ext = bin_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());

    let mut cmd = match ext.as_deref() {
        Some("cmd") | Some("bat") => {
            let mut c = Command::new("cmd");
            c.arg("/C").arg(&bin_path).arg("--help");
            c
        }
        Some("ps1") => {
            let mut c = Command::new("powershell");
            c.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
                .arg(&bin_path)
                .arg("--help");
            c
        }
        _ => {
            let mut c = Command::new(&bin_path);
            c.arg("--help");
            c
        }
    };
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动进程: {e}"))?;

    let deadline = Instant::now() + Duration::from_millis(VERSION_PROBE_TIMEOUT_MS);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("执行 --help 超时 (3s)".to_string());
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => return Err(format!("等待进程失败: {e}")),
        }
    }

    let out = child
        .wait_with_output()
        .map_err(|e| format!("读取输出失败: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    let combined = if !stdout.trim().is_empty() {
        stdout.to_string()
    } else if !stderr.trim().is_empty() {
        stderr.to_string()
    } else {
        "(无帮助输出)".to_string()
    };
    Ok(combined.chars().take(16_000).collect())
}
