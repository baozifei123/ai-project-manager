use crate::db::Database;
use crate::models::{
    normalize_display_path, CliCommandTree, CliDiscoveryCandidate, CliMaturityCheck, CliRunResult,
    CliSubcommandInfo, CliToolboxOverview, DiscoveredLocalBinEntry, LifecycleStage,
    ProjectCliEntry, ProjectRecord, SkillEngineVisibility, SkillSyncReport,
    ThirdPartyCliSkillEntry,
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
const SKILL_STALE_GRACE_SECS: i64 = 86_400; // 24h gentle threshold for SKILL.md freshness
const VERSION_PROBE_TIMEOUT_MS: u64 = 3_000;
const DEFAULT_RUN_TIMEOUT_SECS: u64 = 30;
const MAX_RUN_TIMEOUT_SECS: u64 = 60;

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
        home.join(".codex").join("skills"),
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
    if let Some((_, v)) = skill_map
        .iter()
        .find(|(k, _)| k.starts_with(&prefix) && k.ends_with("-cli"))
    {
        return Some(v.clone());
    }
    // 3. Base stem match for `<stem>-cli` commands (e.g. invoice-cli -> invoice-helper-cli)
    if let Some(base) = cmd_l.strip_suffix("-cli") {
        if base.len() >= 2 {
            let base_prefix = format!("{base}-");
            if let Some((_, v)) = skill_map
                .iter()
                .find(|(k, _)| k.starts_with(&base_prefix) && k.ends_with("-cli"))
            {
                return Some(v.clone());
            }
        }
    }
    None
}

fn is_generic_backtick_token(tok: &str) -> bool {
    matches!(
        tok,
        "cli"
            | "json"
            | "md"
            | "yaml"
            | "yml"
            | "toml"
            | "sh"
            | "bash"
            | "cmd"
            | "exe"
            | "path"
            | "env"
            | "true"
            | "false"
            | "null"
            | "ok"
            | "id"
            | "all"
            | "help"
            | "dry-run"
            | "version"
            | "batch"
            | "list"
            | "sync"
            | "init"
            | "build"
            | "test"
            | "dev"
            | "run"
            | "start"
            | "stop"
            | "open"
            | "read"
            | "write"
            | "get"
            | "set"
            | "add"
            | "del"
            | "remove"
            | "status"
            | "config"
            | "skill"
            | "skills"
            | "mcp"
            | "http"
            | "https"
            | "url"
            | "api"
            | "sql"
            | "csv"
            | "pdf"
            | "xlsx"
            | "docx"
            | "pptx"
            | "zip"
            | "utf-8"
            | "windows"
            | "macos"
            | "linux"
    )
}

fn extract_backtick_cli_candidates(skill_md_path: &Path) -> Vec<String> {
    let Ok(raw) = fs::read_to_string(skill_md_path) else {
        return Vec::new();
    };
    let head: String = raw.chars().take(3_500).collect();
    let mut out: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let bytes = head.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'`' {
            if let Some(rel_end) = head[i + 1..].find('`') {
                let inner = head[i + 1..i + 1 + rel_end].trim();
                let first_tok = inner.split_whitespace().next().unwrap_or("");
                let tok = first_tok.to_ascii_lowercase();
                let valid = tok.len() >= 2
                    && tok.len() <= 32
                    && tok.as_bytes()[0].is_ascii_lowercase()
                    && tok
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
                    && !is_generic_backtick_token(&tok);
                if valid && seen.insert(tok.clone()) {
                    out.push(tok);
                }
                i = i + 1 + rel_end + 1;
                continue;
            }
        }
        i += 1;
    }
    out
}

pub fn resolve_command_for_cli_skill(
    skill_name: &str,
    skill_path: &str,
    local_bin_dir: &Path,
) -> Option<(String, Option<PathBuf>)> {
    let lower = skill_name.trim().to_ascii_lowercase();
    if lower.is_empty() || lower == "cli-hub-meta-skill" {
        return None;
    }
    let is_cli_skill = lower.ends_with("-cli")
        || (lower.ends_with("cli") && lower.len() > 3)
        || lower.contains("-cli-");
    if !is_cli_skill {
        return None;
    }

    let mut candidates: Vec<String> = Vec::new();
    let mut push_unique = |s: &str| {
        let clean = s.trim().to_ascii_lowercase();
        if !clean.is_empty() && !candidates.iter().any(|c| c == &clean) {
            candidates.push(clean);
        }
    };

    // 1. Known shorthand aliases (preserved even for synthetic/minimal SKILL.md files)
    let known_alias = match lower.as_str() {
        "cfa-workpaper-cli" => Some("cfa"),
        "invoice-helper-cli" => Some("invoice-cli"),
        "obsidian-cli" => Some("obsidian"),
        "orca-cli" => Some("orca"),
        _ => None,
    };
    if let Some(alias) = known_alias {
        push_unique(alias);
    }
    // 2. High-signal explicit command tokens quoted in SKILL.md frontmatter/header
    for tok in extract_backtick_cli_candidates(Path::new(skill_path)) {
        push_unique(&tok);
    }
    // 3. Exact skill directory name (e.g. `tb-cli`, `officecli`)
    push_unique(&lower);
    // 4. Stripped `-cli` suffix (e.g. `dreamina-canvas-cli` -> `dreamina-canvas`)
    if let Some(stripped) = lower.strip_suffix("-cli") {
        push_unique(stripped);
    }

    // Prefer the first candidate that actually exists on ~/.local/bin or PATH
    for cand in &candidates {
        if let Some(bp) = resolve_command_binary(cand, local_bin_dir) {
            return Some((cand.clone(), Some(bp)));
        }
    }

    // Fallback display name when not currently installed
    let fallback = known_alias
        .map(|s| s.to_string())
        .or_else(|| {
            lower
                .strip_suffix("-cli")
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
        })
        .or_else(|| candidates.into_iter().next())
        .unwrap_or(lower);
    Some((fallback, None))
}

fn parse_cargo_toml_bins(content: &str, manifest_path: &Path) -> Vec<String> {
    let mut bins = Vec::new();
    let mut in_bin = false;
    let mut in_package = false;
    let mut pkg_name: Option<String> = None;
    for raw_line in content.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') {
            in_bin = line == "[[bin]]";
            in_package = line == "[package]";
            continue;
        }
        if in_bin || in_package {
            if let Some(rest) = line.strip_prefix("name") {
                let rest = rest.trim();
                if let Some(after_eq) = rest.strip_prefix('=') {
                    let val = after_eq.trim().trim_matches('"').trim_matches('\'').trim();
                    if !val.is_empty() {
                        if in_bin {
                            bins.push(val.to_string());
                        } else if in_package && pkg_name.is_none() {
                            pkg_name = Some(val.to_string());
                        }
                    }
                }
            }
        }
    }
    // Also honor implicit Cargo binary (`src/main.rs` -> `[package].name`)
    if bins.is_empty() {
        if let Some(name) = pkg_name {
            if manifest_path
                .parent()
                .is_some_and(|dir| dir.join("src").join("main.rs").is_file())
            {
                bins.push(name);
            }
        }
    }
    bins
}

fn parse_cargo_workspace_members(content: &str) -> Vec<String> {
    let mut members = Vec::new();
    let mut in_ws = false;
    let mut in_members_arr = false;
    for raw_line in content.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') && !in_members_arr {
            in_ws = line == "[workspace]";
            continue;
        }
        if !in_ws {
            continue;
        }
        if !in_members_arr {
            if let Some(rest) = line.strip_prefix("members") {
                let rest = rest.trim();
                if let Some(after_eq) = rest.strip_prefix('=') {
                    let after_eq = after_eq.trim();
                    if after_eq.starts_with('[') {
                        in_members_arr = true;
                        let body = after_eq.trim_start_matches('[');
                        for tok in body.split(',') {
                            let clean = tok
                                .trim()
                                .trim_end_matches(']')
                                .trim()
                                .trim_matches('"')
                                .trim_matches('\'')
                                .trim();
                            if !clean.is_empty() && clean != "." && !clean.contains('*') {
                                members.push(clean.to_string());
                            }
                        }
                        if after_eq.contains(']') {
                            in_members_arr = false;
                        }
                    }
                }
            }
        } else {
            for tok in line.split(',') {
                let clean = tok
                    .trim()
                    .trim_end_matches(']')
                    .trim()
                    .trim_matches('"')
                    .trim_matches('\'')
                    .trim();
                if !clean.is_empty() && clean != "." && !clean.contains('*') {
                    members.push(clean.to_string());
                }
            }
            if line.contains(']') {
                in_members_arr = false;
            }
        }
    }
    members
}

fn parse_pyproject_scripts(content: &str) -> Vec<String> {
    let mut bins = Vec::new();
    let mut in_scripts = false;
    for raw_line in content.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') {
            in_scripts = line == "[project.scripts]" || line == "[tool.poetry.scripts]";
            continue;
        }
        if in_scripts {
            if let Some((k, _)) = line.split_once('=') {
                let key = k.trim().trim_matches('"').trim_matches('\'').trim();
                if !key.is_empty()
                    && key
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                {
                    bins.push(key.to_string());
                }
            }
        }
    }
    bins
}

fn parse_package_json_bins(content: &str) -> Vec<String> {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(content) else {
        return Vec::new();
    };
    let Some(bin) = val.get("bin") else {
        return Vec::new();
    };
    match bin {
        serde_json::Value::String(_) => val
            .get("name")
            .and_then(|v| v.as_str())
            .map(|n| n.rsplit('/').next().unwrap_or(n).trim().to_string())
            .filter(|s| !s.is_empty())
            .into_iter()
            .collect(),
        serde_json::Value::Object(map) => map
            .keys()
            .map(|k| k.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect(),
        _ => Vec::new(),
    }
}

fn infer_install_command_for_manifest(
    project_root: &Path,
    rel_manifest: &str,
    command: &str,
) -> Option<String> {
    if rel_manifest.ends_with("Cargo.toml") {
        if rel_manifest == "src-tauri/Cargo.toml" {
            let pkg = project_root.join("package.json");
            if let Ok(txt) = fs::read_to_string(pkg) {
                if txt.contains("\"build:installer\"") {
                    return Some("pnpm build:installer".to_string());
                }
            }
            return Some(format!(
                "cargo build --release --manifest-path {rel_manifest} --bin {command}"
            ));
        }
        if rel_manifest.ends_with("src-tauri/Cargo.toml") {
            return Some(format!(
                "cargo build --release --manifest-path {rel_manifest} --bin {command}"
            ));
        }
        if rel_manifest == "Cargo.toml" {
            return Some("cargo install --path . --force".to_string());
        }
        let sub = rel_manifest.trim_end_matches("/Cargo.toml");
        return Some(format!("cargo install --path {sub} --force"));
    }
    if rel_manifest.ends_with("pyproject.toml") {
        if rel_manifest == "pyproject.toml" {
            return Some("pip install -e .".to_string());
        }
        let sub = rel_manifest.trim_end_matches("/pyproject.toml");
        return Some(format!("pip install -e {sub}"));
    }
    if rel_manifest.ends_with("package.json") {
        if project_root.join("pnpm-lock.yaml").is_file() {
            return Some("pnpm link --global".to_string());
        }
        return Some("npm link".to_string());
    }
    None
}

fn discover_project_cli_candidates(
    projects: &[ProjectRecord],
    bound_commands: &HashSet<String>,
    local_bin_dir: &Path,
    skill_map: &HashMap<String, (String, String)>,
) -> Vec<CliDiscoveryCandidate> {
    const RUST_MANIFESTS: &[&str] = &[
        "Cargo.toml",
        "src-tauri/Cargo.toml",
        "desktop/src-tauri/Cargo.toml",
        "app/src-tauri/Cargo.toml",
        "cli/Cargo.toml",
    ];
    const PY_MANIFESTS: &[&str] = &["pyproject.toml", "cli/pyproject.toml", "backend/pyproject.toml"];
    const NODE_MANIFESTS: &[&str] = &["package.json", "cli/package.json"];

    let mut candidates: Vec<CliDiscoveryCandidate> = projects
        .par_iter()
        .filter(|p| {
            p.companion_cli.is_none() && !p.is_missing && p.stage != LifecycleStage::Archived
        })
        .filter_map(|p| {
            let root = Path::new(&p.path);
            if !root.is_dir() {
                return None;
            }
            let mut declared: Vec<(String, String)> = Vec::new();

            for &rel in RUST_MANIFESTS {
                let fp = root.join(rel);
                if fp.is_file() {
                    if let Ok(txt) = fs::read_to_string(&fp) {
                        for bin in parse_cargo_toml_bins(&txt, &fp) {
                            declared.push((bin, rel.to_string()));
                        }
                        // Also inspect Cargo workspace member crates (e.g. crates/tb-cli)
                        if let Some(ws_dir) = fp.parent() {
                            let rel_dir = rel.trim_end_matches("Cargo.toml").trim_end_matches('/');
                            for member in parse_cargo_workspace_members(&txt) {
                                let m_fp = ws_dir.join(&member).join("Cargo.toml");
                                if m_fp.is_file() {
                                    if let Ok(m_txt) = fs::read_to_string(&m_fp) {
                                        let m_rel = if rel_dir.is_empty() {
                                            format!("{member}/Cargo.toml")
                                        } else {
                                            format!("{rel_dir}/{member}/Cargo.toml")
                                        };
                                        for bin in parse_cargo_toml_bins(&m_txt, &m_fp) {
                                            declared.push((bin, m_rel.clone()));
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            for &rel in PY_MANIFESTS {
                let fp = root.join(rel);
                if fp.is_file() {
                    if let Ok(txt) = fs::read_to_string(&fp) {
                        for bin in parse_pyproject_scripts(&txt) {
                            declared.push((bin, rel.to_string()));
                        }
                    }
                }
            }
            for &rel in NODE_MANIFESTS {
                let fp = root.join(rel);
                if fp.is_file() {
                    if let Ok(txt) = fs::read_to_string(&fp) {
                        for bin in parse_package_json_bins(&txt) {
                            declared.push((bin, rel.to_string()));
                        }
                    }
                }
            }

            if declared.is_empty() {
                return None;
            }

            let mut best: Option<(i32, CliDiscoveryCandidate)> = None;
            let mut seen_cmds: HashSet<String> = HashSet::new();
            let project_name = p
                .display_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&p.folder_name)
                .to_string();

            for (cmd, rel) in declared {
                let cmd_l = cmd.trim().to_ascii_lowercase();
                if cmd_l.is_empty()
                    || !seen_cmds.insert(cmd_l.clone())
                    || is_system_base_tool(&cmd_l)
                    || bound_commands.contains(&cmd_l)
                {
                    continue;
                }
                let matched_skill = match_skill_for_command(&cmd, None, skill_map);
                // Skip standalone MCP server binaries unless explicitly paired with a skill
                if (cmd_l.ends_with("-mcp") || cmd_l.ends_with("_mcp")) && matched_skill.is_none() {
                    continue;
                }
                let bin_path = resolve_command_binary(&cmd, local_bin_dir);
                // High-confidence gate: must either be installed on PATH/~/.local/bin OR have a global Skill
                if bin_path.is_none() && matched_skill.is_none() {
                    continue;
                }

                let mut score: i32 = 0;
                if bin_path.is_some() {
                    score += 100;
                }
                if matched_skill.is_some() {
                    score += 60;
                }
                if cmd.len() >= 4 {
                    score += 10;
                }
                if cmd_l.contains("cli") {
                    score += 5;
                }

                let install_cmd = infer_install_command_for_manifest(root, &rel, &cmd);
                let cand = CliDiscoveryCandidate {
                    project_id: p.id.clone(),
                    project_name: project_name.clone(),
                    project_path: p.path.clone(),
                    command: cmd,
                    install_command: install_cmd,
                    skill_name: matched_skill.as_ref().map(|(n, _)| n.clone()),
                    skill_path: matched_skill.map(|(_, sp)| sp),
                    binary_path: bin_path.map(|bp| normalize_display_path(&bp.to_string_lossy())),
                    manifest_source: rel,
                };

                if best.as_ref().is_none_or(|(s, _)| score > *s) {
                    best = Some((score, cand));
                }
            }

            best.map(|(_, c)| c)
        })
        .collect();

    candidates.sort_by(|a, b| {
        b.binary_path
            .is_some()
            .cmp(&a.binary_path.is_some())
            .then_with(|| b.skill_name.is_some().cmp(&a.skill_name.is_some()))
            .then_with(|| a.project_name.to_lowercase().cmp(&b.project_name.to_lowercase()))
    });
    candidates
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

struct SkillFileMeta {
    summary: Option<String>,
    mentions_json: bool,
    mentions_dry_run: bool,
}

fn extract_skill_metadata(skill_md_path: &Path) -> SkillFileMeta {
    let Ok(raw) = fs::read_to_string(skill_md_path) else {
        return SkillFileMeta {
            summary: None,
            mentions_json: false,
            mentions_dry_run: false,
        };
    };
    let head: String = raw.chars().take(8_000).collect();
    let mentions_json = head.contains("--json");
    let mentions_dry_run = head.contains("--dry-run");
    let summary = extract_frontmatter_description(&head);
    SkillFileMeta {
        summary,
        mentions_json,
        mentions_dry_run,
    }
}

fn extract_frontmatter_description(content: &str) -> Option<String> {
    let mut lines = content.lines();
    let first = lines.next()?.trim_start_matches('\u{feff}').trim();
    if first != "---" {
        return None;
    }
    let mut desc_lines: Vec<String> = Vec::new();
    let mut collecting_block = false;
    for line in lines {
        let trimmed = line.trim();
        if trimmed == "---" {
            break;
        }
        if collecting_block {
            if line.starts_with(' ') || line.starts_with('\t') {
                desc_lines.push(trimmed.to_string());
                continue;
            } else {
                break;
            }
        }
        if let Some(rest) = line.strip_prefix("description:") {
            let val = rest.trim();
            if val == ">-" || val == ">" || val == "|-" || val == "|" || val.is_empty() {
                collecting_block = true;
            } else {
                desc_lines.push(val.trim_matches('"').trim_matches('\'').to_string());
                break;
            }
        }
    }
    if desc_lines.is_empty() {
        return None;
    }
    let joined = desc_lines.join(" ");
    let mut cleaned = joined.trim().to_string();
    // Trim noisy trigger/use-when instructions so cards show a crisp capability description
    for marker in [
        "TRIGGER when:",
        "TRIGGER:",
        "Use when",
        "SKIP when:",
        "当用户",
    ] {
        if let Some(idx) = cleaned.find(marker) {
            if idx >= 12 {
                cleaned = cleaned[..idx].trim().trim_end_matches(['。', '.', '；', ';', '，', ',']).to_string();
            }
        }
    }
    if cleaned.is_empty() {
        return None;
    }
    let truncated: String = cleaned.chars().take(120).collect();
    Some(if cleaned.chars().count() > 120 {
        format!("{truncated}…")
    } else {
        truncated
    })
}

fn collect_agy_skill_roots(home_dir: &Path) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    let skills_json = home_dir.join(".gemini").join("config").join("skills.json");
    if let Ok(raw) = fs::read_to_string(&skills_json) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(arr) = val.get("entries").and_then(|v| v.as_array()) {
                for entry in arr {
                    if let Some(p) = entry.get("path").and_then(|v| v.as_str()) {
                        let expanded = if let Some(rest) = p.strip_prefix("~/") {
                            home_dir.join(rest)
                        } else {
                            PathBuf::from(p)
                        };
                        if expanded.is_dir() {
                            roots.push(expanded);
                        }
                    }
                }
            }
        }
    }
    if roots.is_empty() {
        let fallback = home_dir.join(".gemini").join("antigravity").join("skills");
        if fallback.is_dir() {
            roots.push(fallback);
        }
    }
    roots
}

pub fn compute_skill_engine_visibility(
    skill_name: &str,
    home_dir: &Path,
    agy_roots: &[PathBuf],
) -> (Vec<SkillEngineVisibility>, Vec<String>) {
    let mut vis = Vec::with_capacity(3);
    let mut missing = Vec::new();

    let claude_skill = home_dir.join(".claude").join("skills").join(skill_name).join("SKILL.md");
    let claude_ok = claude_skill.is_file();
    if !claude_ok {
        missing.push("claude".to_string());
    }
    vis.push(SkillEngineVisibility {
        engine: "claude".to_string(),
        visible: claude_ok,
        target_path: if claude_ok {
            Some(normalize_display_path(&claude_skill.to_string_lossy()))
        } else {
            None
        },
    });

    let codex_skill = home_dir.join(".codex").join("skills").join(skill_name).join("SKILL.md");
    let codex_ok = codex_skill.is_file();
    if !codex_ok {
        missing.push("codex".to_string());
    }
    vis.push(SkillEngineVisibility {
        engine: "codex".to_string(),
        visible: codex_ok,
        target_path: if codex_ok {
            Some(normalize_display_path(&codex_skill.to_string_lossy()))
        } else {
            None
        },
    });

    let agy_hit = agy_roots
        .iter()
        .map(|r| r.join(skill_name).join("SKILL.md"))
        .find(|p| p.is_file());
    let agy_ok = agy_hit.is_some();
    if !agy_ok {
        missing.push("agy".to_string());
    }
    vis.push(SkillEngineVisibility {
        engine: "agy".to_string(),
        visible: agy_ok,
        target_path: agy_hit.map(|p| normalize_display_path(&p.to_string_lossy())),
    });

    (vis, missing)
}

fn build_maturity_checks(
    status: &str,
    skill_found: bool,
    skill_stale: bool,
    missing_engines: &[String],
    supports_json: Option<bool>,
    supports_dry_run: Option<bool>,
) -> (u8, Vec<CliMaturityCheck>) {
    let installed_ok = status != "missing";
    let fresh_bin_ok = status == "ready";
    let contract_ok = supports_json.unwrap_or(false) || supports_dry_run.unwrap_or(false);
    let synced_ok = skill_found && missing_engines.is_empty();
    let fresh_skill_ok = skill_found && !skill_stale;

    let checks = vec![
        CliMaturityCheck {
            key: "installed".to_string(),
            label: "PATH 可调用".to_string(),
            passed: installed_ok,
            detail: if installed_ok {
                "已在本机 PATH / ~/.local/bin 解析到可执行文件".to_string()
            } else {
                "未在 PATH 中找到，需安装后才能供 AI 调用".to_string()
            },
        },
        CliMaturityCheck {
            key: "fresh_binary".to_string(),
            label: "二进制与源码同步".to_string(),
            passed: fresh_bin_ok,
            detail: match status {
                "ready" => "已安装版本不落后于最新 Git 提交".to_string(),
                "stale" => "项目源码已有新提交，建议重新构建安装".to_string(),
                _ => "尚未安装可执行文件".to_string(),
            },
        },
        CliMaturityCheck {
            key: "agent_contract".to_string(),
            label: "Agent 契约 (--json / --dry-run)".to_string(),
            passed: contract_ok,
            detail: match (supports_json.unwrap_or(false), supports_dry_run.unwrap_or(false)) {
                (true, true) => "同时具备 --json 与 --dry-run 契约".to_string(),
                (true, false) => "具备 --json 结构化输出（建议补充 --dry-run 预演）".to_string(),
                (false, true) => "具备 --dry-run（建议补充 --json 结构化输出）".to_string(),
                (false, false) => "未检测到 --json / --dry-run 声明".to_string(),
            },
        },
        CliMaturityCheck {
            key: "skill_synced".to_string(),
            label: "多引擎 Skill 已同步".to_string(),
            passed: synced_ok,
            detail: if !skill_found {
                "尚未编写配套 SKILL.md".to_string()
            } else if missing_engines.is_empty() {
                "Claude / Codex / AGY 均可加载此 Skill".to_string()
            } else {
                format!("尚未同步到：{}", missing_engines.join(", "))
            },
        },
        CliMaturityCheck {
            key: "fresh_skill".to_string(),
            label: "Skill 文档新鲜度".to_string(),
            passed: fresh_skill_ok,
            detail: if !skill_found {
                "缺少配套 SKILL.md".to_string()
            } else if skill_stale {
                "源码或 CLI 更新晚于 SKILL.md 超过 24 小时，建议同步核对".to_string()
            } else {
                "SKILL.md 与当前版本保持同步".to_string()
            },
        },
    ];

    let score = checks.iter().filter(|c| c.passed).count() as u8;
    (score, checks)
}

pub fn inspect_cli_toolbox_at(
    projects: &[ProjectRecord],
    local_bin_dir: &Path,
    skill_dirs: &[PathBuf],
    probe_versions: bool,
) -> CliToolboxOverview {
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    inspect_cli_toolbox_with_home(projects, local_bin_dir, skill_dirs, &home, probe_versions)
}

pub fn inspect_cli_toolbox_with_home(
    projects: &[ProjectRecord],
    local_bin_dir: &Path,
    skill_dirs: &[PathBuf],
    home_dir: &Path,
    probe_versions: bool,
) -> CliToolboxOverview {
    let skill_map = collect_skill_map(skill_dirs);
    let agy_roots = collect_agy_skill_roots(home_dir);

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
            let skill_mtime_ts = matched_skill
                .as_ref()
                .and_then(|(_, sp)| file_mtime_secs(Path::new(sp)));
            let skill_meta = matched_skill
                .as_ref()
                .map(|(_, sp)| extract_skill_metadata(Path::new(sp)));
            let (engine_visibility, missing_engines) = matched_skill
                .as_ref()
                .map(|(sn, _)| compute_skill_engine_visibility(sn, home_dir, &agy_roots))
                .unwrap_or_default();
            let ref_fresh_ts = match (bin_mtime, last_commit_ts) {
                (Some(a), Some(b)) => Some(a.max(b)),
                (Some(a), None) => Some(a),
                (None, Some(b)) => Some(b),
                (None, None) => None,
            };
            let (skill_stale, skill_stale_seconds) = match (skill_mtime_ts, ref_fresh_ts) {
                (Some(sm), Some(rt)) if rt > sm + SKILL_STALE_GRACE_SECS => (true, Some(rt - sm)),
                _ => (false, None),
            };
            let supports_json = skill_meta.as_ref().map(|m| m.mentions_json);
            let supports_dry_run = skill_meta.as_ref().map(|m| m.mentions_dry_run);
            let (maturity_score, maturity_checks) = build_maturity_checks(
                &status,
                matched_skill.is_some(),
                skill_stale,
                &missing_engines,
                supports_json,
                supports_dry_run,
            );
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
                skill_name: matched_skill.as_ref().map(|(n, _)| n.clone()),
                skill_path: matched_skill.map(|(_, path)| path),
                skill_mtime_ts,
                skill_stale,
                skill_stale_seconds,
                summary: skill_meta.and_then(|m| m.summary),
                engine_visibility,
                missing_engines,
                supports_json,
                supports_dry_run,
                maturity_score,
                maturity_checks,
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

    // 1b. Auto-discover companion CLI candidates for unbound projects
    let discovery_candidates =
        discover_project_cli_candidates(projects, &bound_commands, local_bin_dir, &skill_map);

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
        let skill_meta = matched_skill
            .as_ref()
            .map(|(_, sp)| extract_skill_metadata(Path::new(sp)));
        let (engine_visibility, missing_engines) = matched_skill
            .as_ref()
            .map(|(sn, _)| compute_skill_engine_visibility(sn, home_dir, &agy_roots))
            .unwrap_or_default();
        let entry = DiscoveredLocalBinEntry {
            name,
            command,
            path: normalize_display_path(&fp.to_string_lossy()),
            size_bytes,
            mtime_ts,
            is_system_tool: is_sys,
            matched_skill_name: matched_skill.as_ref().map(|(n, _)| n.clone()),
            matched_skill_path: matched_skill.map(|(_, p)| p),
            summary: skill_meta.and_then(|m| m.summary),
            engine_visibility,
            missing_engines,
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
            let (inferred_cmd, bin_path) =
                resolve_command_for_cli_skill(orig_name, skill_path, local_bin_dir)?;
            if bound_commands.contains(&inferred_cmd.to_ascii_lowercase()) {
                return None;
            }
            let skill_meta = extract_skill_metadata(Path::new(skill_path));
            let (engine_visibility, missing_engines) =
                compute_skill_engine_visibility(orig_name, home_dir, &agy_roots);
            Some(ThirdPartyCliSkillEntry {
                skill_name: orig_name.clone(),
                skill_path: skill_path.clone(),
                inferred_command: inferred_cmd,
                available: bin_path.is_some(),
                binary_path: bin_path.map(|bp| normalize_display_path(&bp.to_string_lossy())),
                summary: skill_meta.summary,
                engine_visibility,
                missing_engines,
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
        discovery_candidates,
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
    probe_cli_help_in(command, &local_bin_dir)
}

pub fn probe_cli_help_in(command: &str, local_bin_dir: &Path) -> Result<String, String> {
    let bin_path = resolve_command_binary(command, local_bin_dir)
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

pub fn read_cli_skill_doc(db: &Database, skill_path: &str) -> Result<String, String> {
    let mut allowed_roots = default_skill_dirs();
    if let Ok(settings) = db.get_settings() {
        for extra in settings.extra_skill_dirs {
            let trimmed = extra.trim();
            if !trimmed.is_empty() {
                allowed_roots.push(PathBuf::from(trimmed));
            }
        }
    }
    read_cli_skill_doc_in(skill_path, &allowed_roots)
}

pub fn read_cli_skill_doc_in(
    skill_path: &str,
    allowed_roots: &[PathBuf],
) -> Result<String, String> {
    let trimmed = skill_path.trim();
    if trimmed.is_empty() {
        return Err("Skill 路径为空".to_string());
    }
    let target = Path::new(trimmed);
    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    if !file_name.eq_ignore_ascii_case("SKILL.md") {
        return Err("仅允许读取 SKILL.md 文档".to_string());
    }
    let canon_target = fs::canonicalize(target)
        .map_err(|e| format!("无法访问 SKILL.md: {e}"))?;
    let in_allowed = allowed_roots.iter().any(|root| {
        fs::canonicalize(root)
            .map(|canon_root| canon_target.starts_with(&canon_root))
            .unwrap_or(false)
    });
    if !in_allowed {
        return Err("路径不在允许的 Skill 目录内".to_string());
    }
    let content = fs::read_to_string(&canon_target)
        .map_err(|e| format!("读取 SKILL.md 失败: {e}"))?;
    Ok(content.chars().take(48_000).collect())
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("创建目标目录失败: {e}"))?;
    let entries = fs::read_dir(src).map_err(|e| format!("读取源目录失败: {e}"))?;
    for entry in entries.flatten() {
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if from.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else if from.is_file() {
            fs::copy(&from, &to).map_err(|e| format!("复制文件失败: {e}"))?;
        }
    }
    Ok(())
}

/// Sync a skill directory (e.g. from ~/.cc-switch/skills/<name>) into target engine skill dirs
/// (`claude` -> ~/.claude/skills/<name>, `codex` -> ~/.codex/skills/<name>).
/// On Windows uses a Directory Junction (`mklink /J`) to match cc-switch's zero-copy live link;
/// falls back to recursive copy if junction creation fails.
pub fn sync_cli_skill_to_engines(
    skill_name: &str,
    target_engines: &[String],
) -> Result<SkillSyncReport, String> {
    let home = dirs::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
    let source_dirs = default_skill_dirs();
    sync_cli_skill_to_engines_at(skill_name, target_engines, &home, &source_dirs)
}

pub fn sync_cli_skill_to_engines_at(
    skill_name: &str,
    target_engines: &[String],
    home_dir: &Path,
    source_dirs: &[PathBuf],
) -> Result<SkillSyncReport, String> {
    let clean = skill_name.trim();
    if clean.is_empty()
        || clean.contains("..")
        || clean.contains('/')
        || clean.contains('\\')
        || clean.contains('&')
        || clean.contains('|')
        || clean.contains(';')
    {
        return Err(format!("非法的 Skill 名称：{skill_name}"));
    }

    let source_dir = source_dirs
        .iter()
        .map(|r| r.join(clean))
        .find(|d| d.join("SKILL.md").is_file())
        .ok_or_else(|| format!("未在本地 Skill 目录中找到「{clean}」的 SKILL.md"))?;

    let mut synced = Vec::new();
    let mut skipped = Vec::new();
    let mut errors = Vec::new();

    for raw_eng in target_engines {
        let eng = raw_eng.trim().to_ascii_lowercase();
        let target_root = match eng.as_str() {
            "claude" => home_dir.join(".claude").join("skills"),
            "codex" => home_dir.join(".codex").join("skills"),
            "agy" => {
                // AGY reads from ~/.gemini/config/skills.json (usually ~/.cc-switch/skills);
                // if missing, sync into ~/.cc-switch/skills as canonical source.
                home_dir.join(".cc-switch").join("skills")
            }
            other => {
                errors.push(format!("不支持同步到引擎：{other}"));
                continue;
            }
        };

        if let Err(e) = fs::create_dir_all(&target_root) {
            errors.push(format!("{eng}: 创建目录失败 ({e})"));
            continue;
        }
        let target_dir = target_root.join(clean);
        if target_dir.join("SKILL.md").is_file() || target_dir.exists() {
            skipped.push(eng);
            continue;
        }

        let mut linked = false;
        #[cfg(windows)]
        {
            let mut cmd = Command::new("cmd");
            cmd.args(["/C", "mklink", "/J"])
                .arg(&target_dir)
                .arg(&source_dir)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW);
            if let Ok(st) = cmd.status() {
                if st.success() && target_dir.join("SKILL.md").is_file() {
                    linked = true;
                }
            }
        }
        if !linked {
            if let Err(e) = copy_dir_recursive(&source_dir, &target_dir) {
                errors.push(format!("{eng}: {e}"));
                continue;
            }
        }
        synced.push(eng);
    }

    let message = if !synced.is_empty() && errors.is_empty() {
        format!("已将 Skill「{clean}」同步至：{}", synced.join(" / "))
    } else if synced.is_empty() && errors.is_empty() {
        format!("Skill「{clean}」在目标引擎中已全部存在，无需重复同步")
    } else {
        format!(
            "同步完成：成功 {}，跳过 {}，失败 {}",
            synced.len(),
            skipped.len(),
            errors.len()
        )
    };

    Ok(SkillSyncReport {
        skill_name: clean.to_string(),
        source_dir: normalize_display_path(&source_dir.to_string_lossy()),
        synced,
        skipped,
        errors,
        message,
    })
}

pub fn parse_help_subcommands(raw_help: &str) -> Vec<CliSubcommandInfo> {
    let mut subcommands: Vec<CliSubcommandInfo> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut in_cmd_section = false;

    for raw_line in raw_help.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();
        let is_section_header = !raw_line.starts_with(' ')
            && !raw_line.starts_with('\t')
            && (lower.ends_with(':') || trimmed.ends_with('：'));

        if is_section_header {
            in_cmd_section = lower.contains("command")
                || lower.contains("subcommand")
                || trimmed.contains("命令")
                || trimmed.contains("模块")
                || trimmed.contains("操作");
            continue;
        }

        // Also accept indented command tables even without an explicit section header if clearly formatted (`  cmd   desc`)
        let indented = raw_line.starts_with("  ") || raw_line.starts_with('\t');
        if !in_cmd_section && !indented {
            continue;
        }
        if trimmed.starts_with('-') || trimmed.starts_with('=') || trimmed.starts_with('*') {
            continue;
        }

        // Split into `<left_token(s)>` + 2+ spaces + `<description>` (or tab)
        let split_pair = if let Some(idx) = trimmed.find("  ") {
            let left = trimmed[..idx].trim();
            let right = trimmed[idx..].trim();
            Some((left, right))
        } else if let Some(idx) = trimmed.find('\t') {
            let left = trimmed[..idx].trim();
            let right = trimmed[idx..].trim();
            Some((left, right))
        } else {
            None
        };

        let Some((left, right)) = split_pair else {
            continue;
        };
        if left.is_empty() || right.is_empty() || left.starts_with('<') || left.starts_with('[') {
            continue;
        }
        // Extract primary subcommand name (e.g. "list, ls" -> "list", "project <subcmd>" -> "project")
        let primary = left
            .split(|c: char| c == ',' || c == '|' || c == '/' || c.is_whitespace())
            .next()
            .unwrap_or("")
            .trim();
        let valid_name = primary.len() >= 2
            && primary.len() <= 32
            && primary.as_bytes()[0].is_ascii_lowercase()
            && primary
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
            && primary != "help"
            && primary != "usage";
        if !valid_name {
            continue;
        }
        if seen.insert(primary.to_string()) {
            subcommands.push(CliSubcommandInfo {
                name: primary.to_string(),
                description: right.chars().take(120).collect(),
            });
        }
        if subcommands.len() >= 32 {
            break;
        }
    }

    subcommands
}

pub fn inspect_cli_commands(command: &str) -> Result<CliCommandTree, String> {
    let local_bin_dir = default_local_bin_dir();
    inspect_cli_commands_in(command, &local_bin_dir)
}

pub fn inspect_cli_commands_in(
    command: &str,
    local_bin_dir: &Path,
) -> Result<CliCommandTree, String> {
    let bin_path = resolve_command_binary(command, local_bin_dir)
        .ok_or_else(|| format!("未在 ~/.local/bin 或 PATH 中找到命令：{command}"))?;
    let raw_help = probe_cli_help_in(command, local_bin_dir)?;
    let subcommands = parse_help_subcommands(&raw_help);
    let supports_json = raw_help.contains("--json");
    let supports_dry_run = raw_help.contains("--dry-run");
    Ok(CliCommandTree {
        command: command.trim().to_string(),
        binary_path: normalize_display_path(&bin_path.to_string_lossy()),
        raw_help,
        subcommands,
        supports_json,
        supports_dry_run,
    })
}

pub fn run_cli_command(
    command: &str,
    args: &[String],
    cwd: Option<&str>,
    timeout_secs: Option<u64>,
) -> Result<CliRunResult, String> {
    let local_bin_dir = default_local_bin_dir();
    run_cli_command_in(command, args, cwd, timeout_secs, &local_bin_dir)
}

pub fn run_cli_command_in(
    command: &str,
    args: &[String],
    cwd: Option<&str>,
    timeout_secs: Option<u64>,
    local_bin_dir: &Path,
) -> Result<CliRunResult, String> {
    let bin_path = resolve_command_binary(command, local_bin_dir)
        .ok_or_else(|| format!("未在 ~/.local/bin 或 PATH 中找到命令：{command}"))?;

    if let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        if !Path::new(dir).is_dir() {
            return Err(format!("工作目录不存在：{dir}"));
        }
    }

    let ext = bin_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());

    if matches!(ext.as_deref(), Some("cmd") | Some("bat")) {
        for a in args {
            if a.contains('&')
                || a.contains('|')
                || a.contains(';')
                || a.contains('<')
                || a.contains('>')
                || a.contains('\n')
                || a.contains('\r')
            {
                return Err(format!("批处理包装器不支持含 Shell 控制字符的参数：{a}"));
            }
        }
    }

    let mut cmd = match ext.as_deref() {
        Some("cmd") | Some("bat") => {
            let mut c = Command::new("cmd");
            c.arg("/C").arg(&bin_path).args(args);
            c
        }
        Some("ps1") => {
            let mut c = Command::new("powershell");
            c.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
                .arg(&bin_path)
                .args(args);
            c
        }
        _ => {
            let mut c = Command::new(&bin_path);
            c.args(args);
            c
        }
    };

    if let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        cmd.current_dir(dir);
    }
    cmd.env("NO_COLOR", "1")
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let start = Instant::now();
    let timeout = Duration::from_secs(
        timeout_secs
            .unwrap_or(DEFAULT_RUN_TIMEOUT_SECS)
            .clamp(1, MAX_RUN_TIMEOUT_SECS),
    );

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动命令进程: {e}"))?;

    let deadline = start + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("命令执行超时 ({}s)", timeout.as_secs()));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => return Err(format!("等待进程失败: {e}")),
        }
    }

    let out = child
        .wait_with_output()
        .map_err(|e| format!("读取命令输出失败: {e}"))?;
    let duration_ms = start.elapsed().as_millis() as u64;
    let raw_stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let raw_stderr = String::from_utf8_lossy(&out.stderr).to_string();
    let trimmed_stdout = raw_stdout.trim();
    let is_json = !trimmed_stdout.is_empty()
        && (trimmed_stdout.starts_with('{') || trimmed_stdout.starts_with('['))
        && serde_json::from_str::<serde_json::Value>(trimmed_stdout).is_ok();

    let stdout: String = raw_stdout.chars().take(128_000).collect();
    let stderr: String = raw_stderr.chars().take(32_000).collect();
    let executed_preview = if args.is_empty() {
        command.trim().to_string()
    } else {
        format!("{} {}", command.trim(), args.join(" "))
    };

    Ok(CliRunResult {
        ok: out.status.success(),
        exit_code: out.status.code(),
        duration_ms,
        stdout,
        stderr,
        is_json,
        resolved_binary: normalize_display_path(&bin_path.to_string_lossy()),
        executed_preview,
    })
}
