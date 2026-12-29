use crate::claude_config;
use crate::db::Database;
use crate::models::{
    path_key, AgyActivitySummary, AiInitStatus, ClaudeActivitySummary, CodeGraphState,
    CodeGraphStatus, CodexActivitySummary, DeliveryStatus, EngineeringHealth, GitHubSyncState,
    GitState, GitStatus, LifecycleStage, PlanningArtifactInfo, ProjectKind, ProjectRecord,
    ProjectView, ReleaseArtifactInfo, RunbookCommand, ScanProgressEvent,
};
use chrono::Utc;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn hidden_command(program: &str) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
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

fn file_mtime_and_len(path: &Path) -> Option<(i64, u64)> {
    let meta = fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_secs() as i64;
    Some((mtime, meta.len()))
}

/// Resolve `(git_dir, common_dir)` for standard `.git` folders and linked worktrees.
pub(crate) fn resolve_git_dirs(project_dir: &Path) -> Option<(PathBuf, PathBuf)> {
    let dot_git = project_dir.join(".git");
    if dot_git.is_dir() {
        return Some((dot_git.clone(), dot_git));
    }
    if dot_git.is_file() {
        let raw = fs::read_to_string(&dot_git).ok()?;
        let line = raw.lines().next()?.trim();
        let target = line.strip_prefix("gitdir:")?.trim();
        let git_dir = {
            let p = PathBuf::from(target);
            if p.is_absolute() {
                p
            } else {
                project_dir.join(p)
            }
        };
        let common_dir = fs::read_to_string(git_dir.join("commondir"))
            .ok()
            .map(|c| {
                let rel = c.trim();
                let cp = PathBuf::from(rel);
                if cp.is_absolute() {
                    cp
                } else {
                    git_dir.join(cp)
                }
            })
            .unwrap_or_else(|| git_dir.clone());
        return Some((git_dir, common_dir));
    }
    None
}

/// Parse remote URL from `.git/config` without spawning `git remote`.
/// Prefers `[remote "origin"]`, falling back to the first `[remote "..."]`.
pub fn parse_git_config_remote_url(raw: &str) -> Option<String> {
    let mut current_remote: Option<String> = None;
    let mut origin_url: Option<String> = None;
    let mut first_url: Option<String> = None;

    for line in raw.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with('#') || t.starts_with(';') {
            continue;
        }
        if t.starts_with('[') && t.ends_with(']') {
            let inner = &t[1..t.len() - 1];
            let lower = inner.to_lowercase();
            if lower.starts_with("remote ") {
                if let (Some(q1), Some(q2)) = (inner.find('"'), inner.rfind('"')) {
                    if q2 > q1 {
                        current_remote = Some(inner[q1 + 1..q2].to_string());
                        continue;
                    }
                }
            }
            current_remote = None;
            continue;
        }
        if let Some(ref remote_name) = current_remote {
            if let Some((k, v)) = t.split_once('=') {
                if k.trim().eq_ignore_ascii_case("url") {
                    let url = v.trim().to_string();
                    if !url.is_empty() {
                        if remote_name == "origin" {
                            origin_url = Some(url);
                            break;
                        }
                        if first_url.is_none() {
                            first_url = Some(url);
                        }
                    }
                }
            }
        }
    }
    origin_url.or(first_url)
}

#[derive(Debug, Default, Clone)]
pub struct ParsedPorcelainV2 {
    pub branch: Option<String>,
    pub head_commit: Option<String>,
    pub has_upstream: bool,
    pub ahead_count: u32,
    pub behind_count: u32,
    pub dirty_count: u32,
    pub init_doc_dirty: bool,
}

fn line_touches_init_doc(line: &str) -> bool {
    let candidate = if let Some(rest) = line.strip_prefix("? ") {
        rest.trim()
    } else if line.starts_with("1 ") || line.starts_with("2 ") || line.starts_with("u ") {
        let before_tab = line.split('\t').next().unwrap_or(line);
        before_tab.rsplit(' ').next().unwrap_or("")
    } else {
        ""
    };
    let clean = candidate.trim().trim_matches('"');
    clean.eq_ignore_ascii_case("CLAUDE.md")
        || clean.eq_ignore_ascii_case("AGENTS.md")
        || clean.eq_ignore_ascii_case("GEMINI.md")
}

pub fn parse_porcelain_v2_status(stdout: &str) -> ParsedPorcelainV2 {
    let mut res = ParsedPorcelainV2::default();
    for line in stdout.lines() {
        if let Some(rest) = line.strip_prefix("# branch.oid ") {
            let oid = rest.trim();
            if !oid.is_empty() && oid != "(initial)" {
                res.head_commit = Some(oid.chars().take(8).collect());
            }
        } else if let Some(rest) = line.strip_prefix("# branch.head ") {
            let head = rest.trim();
            if head == "(detached)" {
                res.branch = Some("HEAD (detached)".to_string());
            } else if !head.is_empty() {
                res.branch = Some(head.to_string());
            }
        } else if line.starts_with("# branch.upstream ") {
            res.has_upstream = true;
        } else if let Some(rest) = line.strip_prefix("# branch.ab ") {
            for token in rest.split_whitespace() {
                if let Some(a) = token.strip_prefix('+') {
                    res.ahead_count = a.parse::<u32>().unwrap_or(0);
                } else if let Some(b) = token.strip_prefix('-') {
                    res.behind_count = b.parse::<u32>().unwrap_or(0);
                }
            }
        } else if !line.starts_with('#') && !line.trim().is_empty() {
            res.dirty_count += 1;
            if line_touches_init_doc(line) {
                res.init_doc_dirty = true;
            }
        }
    }
    res
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CachedGitGraph {
    fingerprint: String,
    last_commit_ts: Option<i64>,
    last_commit_subject: Option<String>,
    total_commits: u32,
    latest_tag: Option<String>,
    commits_since_tag: Option<u32>,
    branch_count: u32,
    merged_branches: Vec<String>,
    commits_since_review: Option<u32>,
    init_base_commit: Option<String>,
    commits_since_init: Option<u32>,
    changed_files_since_init: Option<u32>,
    manifest_changed_since_init: bool,
}

fn is_core_manifest_path(path: &str) -> bool {
    let base = path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(path)
        .to_ascii_lowercase();
    matches!(
        base.as_str(),
        "package.json"
            | "cargo.toml"
            | "pyproject.toml"
            | "requirements.txt"
            | "go.mod"
            | "pom.xml"
            | "build.gradle"
            | "build.gradle.kts"
            | "tauri.conf.json"
            | "tsconfig.json"
            | "dockerfile"
            | "docker-compose.yml"
            | "docker-compose.yaml"
            | "makefile"
            | "cmakelists.txt"
    )
}

pub fn evaluate_ai_init_staleness(
    initialized: bool,
    is_active_dev: bool,
    init_doc_dirty: bool,
    commits_since_init: Option<u32>,
    changed_files_since_init: Option<u32>,
    manifest_changed_since_init: bool,
) -> (bool, Option<String>) {
    if !initialized || !is_active_dev || init_doc_dirty {
        return (false, None);
    }
    let commits = commits_since_init.unwrap_or(0);
    let files = changed_files_since_init.unwrap_or(0);
    let is_stale = commits >= 15 || files >= 20 || (manifest_changed_since_init && commits >= 5);
    if !is_stale {
        return (false, None);
    }
    let mut parts: Vec<String> = Vec::new();
    if commits > 0 {
        parts.push(format!("新增 {commits} 次提交"));
    }
    if files > 0 {
        parts.push(format!("变动 {files} 个文件"));
    }
    if manifest_changed_since_init {
        parts.push("涉及核心清单变更".to_string());
    }
    (
        true,
        Some(format!("距上次同步已{}", parts.join(" · "))),
    )
}

fn git_graph_cache() -> &'static Mutex<HashMap<String, CachedGitGraph>> {
    static CACHE: OnceLock<Mutex<HashMap<String, CachedGitGraph>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CachedProjectProbe {
    health: EngineeringHealth,
    delivery: DeliveryStatus,
    claude_activity: ClaudeActivitySummary,
    #[serde(default)]
    agy_activity: AgyActivitySummary,
    #[serde(default)]
    codex_activity: CodexActivitySummary,
}

static GIT_GRAPH_HYDRATED: AtomicBool = AtomicBool::new(false);
static PROBE_CACHE_HYDRATED: AtomicBool = AtomicBool::new(false);

fn hydrate_git_graph_cache_once(db: &Database) {
    if GIT_GRAPH_HYDRATED.swap(true, Ordering::AcqRel) {
        return;
    }
    if let Ok(rows) = db.load_git_graph_cache() {
        if let Ok(mut cache) = git_graph_cache().lock() {
            for (pk, (_fp, json)) in rows {
                if let Ok(parsed) = serde_json::from_str::<CachedGitGraph>(&json) {
                    cache.entry(pk).or_insert(parsed);
                }
            }
        }
    }
}

fn hydrate_probe_cache_once(db: &Database) {
    if PROBE_CACHE_HYDRATED.swap(true, Ordering::AcqRel) {
        return;
    }
    if let Ok(rows) = db.load_project_probe_snapshots() {
        if let Ok(mut cache) = project_probe_cache().lock() {
            for (pid, json) in rows {
                if let Ok(parsed) = serde_json::from_str::<CachedProjectProbe>(&json) {
                    cache.entry(pid).or_insert(parsed);
                }
            }
        }
    }
}

fn project_probe_cache() -> &'static Mutex<HashMap<String, CachedProjectProbe>> {
    static CACHE: OnceLock<Mutex<HashMap<String, CachedProjectProbe>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn git_graph_fingerprint(
    git_dir: &Path,
    common_dir: &Path,
    head_commit: Option<&str>,
    last_reviewed_commit: Option<&str>,
    last_init_checked_commit: Option<&str>,
) -> String {
    let head_raw = fs::read_to_string(git_dir.join("HEAD")).unwrap_or_default();
    let head_trimmed = head_raw.trim();
    let ref_sig = if let Some(ref_path) = head_trimmed.strip_prefix("ref:") {
        let p = common_dir.join(ref_path.trim());
        let val = fs::read_to_string(&p).unwrap_or_default();
        format!("{}|{:?}", val.trim(), file_mtime_and_len(&p))
    } else {
        String::new()
    };
    let packed = file_mtime_and_len(&common_dir.join("packed-refs"));
    let heads_dir = file_mtime_secs(&common_dir.join("refs").join("heads"));
    let tags_dir = file_mtime_secs(&common_dir.join("refs").join("tags"));
    format!(
        "{}|{}|{}|{:?}|{:?}|{:?}|{}|{}",
        head_trimmed,
        head_commit.unwrap_or(""),
        ref_sig,
        packed,
        heads_dir,
        tags_dir,
        last_reviewed_commit.unwrap_or(""),
        last_init_checked_commit.unwrap_or("")
    )
}

fn probe_git_graph_cached(
    project_dir: &Path,
    git_dir: &Path,
    common_dir: &Path,
    head_commit: Option<&str>,
    last_reviewed_commit: Option<&str>,
    last_init_checked_commit: Option<&str>,
) -> CachedGitGraph {
    let key = path_key(&project_dir.to_string_lossy());
    let fp = git_graph_fingerprint(
        git_dir,
        common_dir,
        head_commit,
        last_reviewed_commit,
        last_init_checked_commit,
    );

    if let Ok(cache) = git_graph_cache().lock() {
        if let Some(hit) = cache.get(&key) {
            if hit.fingerprint == fp {
                return hit.clone();
            }
        }
    }

    let (last_commit_ts, last_commit_subject) = if head_commit.is_some() {
        run_git_stdout(project_dir, &["log", "-1", "--format=%ct\x1f%s"])
            .and_then(|s| {
                let mut parts = s.splitn(2, '\x1f');
                let ts = parts.next()?.trim().parse::<i64>().ok();
                let subj = parts.next().map(|v| v.trim().to_string());
                Some((ts, subj))
            })
            .unwrap_or((None, None))
    } else {
        (None, None)
    };

    let total_commits = if head_commit.is_some() {
        run_git_stdout(project_dir, &["rev-list", "--count", "HEAD"])
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(0)
    } else {
        0
    };

    let latest_tag = if total_commits > 0 {
        run_git_stdout(project_dir, &["describe", "--tags", "--abbrev=0"]).or_else(|| {
            run_git_stdout(project_dir, &["tag", "--sort=-creatordate"])
                .and_then(|s| s.lines().next().map(|l| l.trim().to_string()))
                .filter(|s| !s.is_empty())
        })
    } else {
        None
    };

    let commits_since_tag = if let Some(ref tag) = latest_tag {
        run_git_stdout(project_dir, &["rev-list", &format!("{tag}..HEAD"), "--count"])
            .and_then(|s| s.parse::<u32>().ok())
    } else if total_commits > 0 {
        Some(total_commits)
    } else {
        None
    };

    let branch_count = run_git_stdout(
        project_dir,
        &["for-each-ref", "--format=%(refname:short)", "refs/heads"],
    )
    .map(|s| s.lines().filter(|l| !l.trim().is_empty()).count() as u32)
    .unwrap_or(0);

    let merged_branches: Vec<String> = if total_commits > 0 && branch_count > 1 {
        run_git_stdout(project_dir, &["branch", "--merged"])
            .map(|s| {
                s.lines()
                    .filter_map(|line| {
                        let trimmed = line.trim();
                        if trimmed.is_empty()
                            || trimmed.starts_with('*')
                            || trimmed.starts_with('+')
                        {
                            return None;
                        }
                        let lower = trimmed.to_lowercase();
                        if matches!(lower.as_str(), "main" | "master" | "develop" | "dev") {
                            return None;
                        }
                        Some(trimmed.to_string())
                    })
                    .collect()
            })
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    let commits_since_review = match (last_reviewed_commit, total_commits) {
        (Some(anchor), n) if n > 0 => {
            run_git_stdout(project_dir, &["rev-list", &format!("{anchor}..HEAD"), "--count"])
                .and_then(|s| s.parse::<u32>().ok())
                .or(Some(n))
        }
        (None, n) if n > 0 => Some(n),
        _ => None,
    };

    // AI Init freshness baseline: pick the newer of (latest commit touching CLAUDE.md/AGENTS.md)
    // and (user's manual `last_init_checked_commit` anchor).
    let (init_base_commit, commits_since_init, changed_files_since_init, manifest_changed_since_init) =
        if total_commits > 0 {
            let parse_sha_ts = |s: String| -> Option<(String, i64)> {
                let mut parts = s.trim().splitn(2, '\x1f');
                let sha = parts.next()?.trim();
                let ts = parts.next()?.trim().parse::<i64>().ok()?;
                if sha.is_empty() {
                    return None;
                }
                Some((sha.chars().take(12).collect(), ts))
            };
            let doc_anchor = run_git_stdout(
                project_dir,
                &[
                    "log",
                    "-n",
                    "1",
                    "--format=%H\x1f%ct",
                    "--",
                    "CLAUDE.md",
                    "AGENTS.md",
                    "GEMINI.md",
                ],
            )
            .and_then(parse_sha_ts);
            let checked_anchor = last_init_checked_commit.and_then(|sha| {
                run_git_stdout(project_dir, &["log", "-n", "1", "--format=%H\x1f%ct", sha])
                    .and_then(parse_sha_ts)
            });
            let chosen = match (doc_anchor, checked_anchor) {
                (Some((d_sha, d_ts)), Some((c_sha, c_ts))) => {
                    if c_ts >= d_ts {
                        Some(c_sha)
                    } else {
                        Some(d_sha)
                    }
                }
                (Some((d_sha, _)), None) => Some(d_sha),
                (None, Some((c_sha, _))) => Some(c_sha),
                (None, None) => None,
            };
            if let Some(base_sha) = chosen {
                let c_since = run_git_stdout(
                    project_dir,
                    &["rev-list", &format!("{base_sha}..HEAD"), "--count"],
                )
                .and_then(|s| s.parse::<u32>().ok());
                let (f_count, m_changed) = if c_since.unwrap_or(0) > 0 {
                    run_git_stdout(project_dir, &["diff", "--name-only", &format!("{base_sha}..HEAD")])
                        .map(|out| {
                            let mut count = 0u32;
                            let mut manifest = false;
                            for line in out.lines() {
                                let trimmed = line.trim();
                                if trimmed.is_empty() {
                                    continue;
                                }
                                count += 1;
                                if !manifest && is_core_manifest_path(trimmed) {
                                    manifest = true;
                                }
                            }
                            (Some(count), manifest)
                        })
                        .unwrap_or((None, false))
                } else {
                    (Some(0), false)
                };
                (Some(base_sha), c_since, f_count, m_changed)
            } else {
                (None, None, None, false)
            }
        } else {
            (None, None, None, false)
        };

    let entry = CachedGitGraph {
        fingerprint: fp,
        last_commit_ts,
        last_commit_subject,
        total_commits,
        latest_tag,
        commits_since_tag,
        branch_count,
        merged_branches,
        commits_since_review,
        init_base_commit,
        commits_since_init,
        changed_files_since_init,
        manifest_changed_since_init,
    };

    if let Ok(mut cache) = git_graph_cache().lock() {
        if cache.len() > 1024 {
            cache.clear();
        }
        cache.insert(key, entry.clone());
    }
    entry
}

fn read_bg_isolation_from_file(path: &Path) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
    val.get("worktree")?
        .get("bgIsolation")?
        .as_str()
        .map(|s| s.to_string())
}

type BgIsolationCacheMap = HashMap<PathBuf, (u128, u64, Option<String>)>;

fn read_bg_isolation_cached(path: &Path) -> Option<String> {
    static BG_ISOLATION_CACHE: OnceLock<Mutex<BgIsolationCacheMap>> = OnceLock::new();
    let meta = fs::metadata(path).ok()?;
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let len = meta.len();
    let cache = BG_ISOLATION_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some((cm, cl, val)) = guard.get(path) {
            if *cm == mtime_ns && *cl == len {
                return val.clone();
            }
        }
    }
    let val = read_bg_isolation_from_file(path);
    if let Ok(mut guard) = cache.lock() {
        if guard.len() > 256 {
            guard.clear();
        }
        guard.insert(path.to_path_buf(), (mtime_ns, len, val.clone()));
    }
    val
}

pub fn probe_ai_init(project_dir: &Path) -> AiInitStatus {
    let global_settings = dirs::home_dir().map(|h| h.join(".claude").join("settings.json"));
    probe_ai_init_with_global(project_dir, global_settings.as_deref())
}

pub fn probe_ai_init_with_global(
    project_dir: &Path,
    global_settings_path: Option<&Path>,
) -> AiInitStatus {
    let claude_md_path = project_dir.join("CLAUDE.md");
    let agents_md_path = project_dir.join("AGENTS.md");
    let gemini_md_path = project_dir.join("GEMINI.md");
    let has_claude_md = claude_md_path.is_file();
    let has_agents_md = agents_md_path.is_file();
    let has_claude_dir = project_dir.join(".claude").is_dir();
    let has_gemini_md = gemini_md_path.is_file();
    let has_agents_dir = project_dir.join(".agents").is_dir();

    // Detect if CLAUDE.md is a thin pointer referencing `@AGENTS.md`
    let claude_md_points_to_agents = if has_claude_md {
        fs::read_to_string(&claude_md_path)
            .ok()
            .map(|raw| {
                raw.lines().take(20).any(|line| {
                    let t = line.trim();
                    t.eq_ignore_ascii_case("@AGENTS.md") || t.eq_ignore_ascii_case("@./AGENTS.md")
                })
            })
            .unwrap_or(false)
    } else {
        false
    };

    // Claude Code precedence: .claude/settings.local.json > .claude/settings.json > ~/.claude/settings.json
    let local_rel = ".claude/settings.local.json";
    let shared_rel = ".claude/settings.json";
    let (bg_isolation, bg_isolation_source) =
        if let Some(v) = read_bg_isolation_cached(&project_dir.join(local_rel)) {
            (Some(v), Some(local_rel.to_string()))
        } else if let Some(v) = read_bg_isolation_cached(&project_dir.join(shared_rel)) {
            (Some(v), Some(shared_rel.to_string()))
        } else if let Some(v) = global_settings_path.and_then(read_bg_isolation_cached) {
            (Some(v), Some("~/.claude/settings.json (全局)".to_string()))
        } else {
            (None, None)
        };
    let bg_isolation_none = bg_isolation.as_deref() == Some("none");
    let claude_md_updated_ts = file_mtime_secs(&claude_md_path);
    let agents_md_updated_ts = file_mtime_secs(&agents_md_path);
    let gemini_md_updated_ts = file_mtime_secs(&gemini_md_path);
    let init_doc_updated_ts = [claude_md_updated_ts, agents_md_updated_ts, gemini_md_updated_ts]
        .into_iter()
        .flatten()
        .max();

    AiInitStatus {
        initialized: has_claude_md || has_agents_md || has_gemini_md,
        has_claude_md,
        has_agents_md,
        has_claude_dir,
        has_gemini_md,
        has_agents_dir,
        bg_isolation,
        bg_isolation_source,
        bg_isolation_none,
        stale: false,
        stale_reason: None,
        commits_since_init: None,
        changed_files_since_init: None,
        manifest_changed_since_init: false,
        init_doc_updated_ts,
        agents_md_updated_ts,
        claude_md_updated_ts,
        gemini_md_updated_ts,
        claude_md_points_to_agents,
        init_base_commit: None,
    }
}

pub fn parse_git_branch_header(header: &str) -> Option<String> {
    let trimmed = header.trim().strip_prefix("## ")?.trim();
    if let Some(rest) = trimmed.strip_prefix("No commits yet on ") {
        return Some(rest.trim().to_string());
    }
    if let Some(rest) = trimmed.strip_prefix("Initial commit on ") {
        return Some(rest.trim().to_string());
    }
    if trimmed.starts_with("HEAD (") {
        return Some("HEAD (detached)".to_string());
    }
    let branch = trimmed.split("...").next().unwrap_or(trimmed).trim();
    if branch.is_empty() {
        None
    } else {
        Some(branch.to_string())
    }
}

#[derive(Debug, Clone)]
struct GitBundle {
    status: GitStatus,
    remote_url: Option<String>,
    head_commit: Option<String>,
    has_upstream: bool,
    ahead_count: u32,
    behind_count: u32,
    init_doc_dirty: bool,
    graph: CachedGitGraph,
}

fn empty_git_bundle() -> GitBundle {
    GitBundle {
        status: GitStatus {
            initialized: false,
            state: GitState::None,
            branch: None,
            dirty_count: 0,
            has_remote: false,
            last_commit_ts: None,
            last_commit_subject: None,
        },
        remote_url: None,
        head_commit: None,
        has_upstream: false,
        ahead_count: 0,
        behind_count: 0,
        init_doc_dirty: false,
        graph: CachedGitGraph {
            fingerprint: String::new(),
            last_commit_ts: None,
            last_commit_subject: None,
            total_commits: 0,
            latest_tag: None,
            commits_since_tag: None,
            branch_count: 0,
            merged_branches: Vec::new(),
            commits_since_review: None,
            init_base_commit: None,
            commits_since_init: None,
            changed_files_since_init: None,
            manifest_changed_since_init: false,
        },
    }
}

fn probe_git_bundle(
    project_dir: &Path,
    last_reviewed_commit: Option<&str>,
    last_init_checked_commit: Option<&str>,
) -> GitBundle {
    let Some((git_dir, common_dir)) = resolve_git_dirs(project_dir) else {
        return empty_git_bundle();
    };

    let parsed = hidden_command("git")
        .args(["status", "--porcelain=v2", "-b"])
        .current_dir(project_dir)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| parse_porcelain_v2_status(&String::from_utf8_lossy(&o.stdout)))
        .unwrap_or_default();

    let remote_url = fs::read_to_string(common_dir.join("config"))
        .ok()
        .and_then(|raw| parse_git_config_remote_url(&raw));

    let graph = probe_git_graph_cached(
        project_dir,
        &git_dir,
        &common_dir,
        parsed.head_commit.as_deref(),
        last_reviewed_commit,
        last_init_checked_commit,
    );

    let status = GitStatus {
        initialized: true,
        state: if parsed.dirty_count > 0 {
            GitState::Dirty
        } else {
            GitState::Clean
        },
        branch: parsed.branch,
        dirty_count: parsed.dirty_count,
        has_remote: remote_url.is_some(),
        last_commit_ts: graph.last_commit_ts,
        last_commit_subject: graph.last_commit_subject.clone(),
    };

    GitBundle {
        status,
        remote_url,
        head_commit: parsed.head_commit,
        has_upstream: parsed.has_upstream,
        ahead_count: parsed.ahead_count,
        behind_count: parsed.behind_count,
        init_doc_dirty: parsed.init_doc_dirty,
        graph,
    }
}

pub fn probe_git(project_dir: &Path) -> GitStatus {
    probe_git_bundle(project_dir, None, None).status
}

pub fn evaluate_codegraph_status(
    exists: bool,
    last_indexed_ts: Option<i64>,
    last_commit_ts: Option<i64>,
    stale_threshold_minutes: i64,
) -> CodeGraphStatus {
    if !exists {
        return CodeGraphStatus {
            exists: false,
            state: CodeGraphState::Missing,
            last_indexed_ts: None,
            lag_seconds: None,
        };
    }

    match (last_indexed_ts, last_commit_ts) {
        (Some(idx_ts), Some(commit_ts)) => {
            let lag = (commit_ts - idx_ts).max(0);
            let threshold_secs = stale_threshold_minutes.max(1) * 60;
            let state = if lag > threshold_secs {
                CodeGraphState::Stale
            } else {
                CodeGraphState::Indexed
            };
            CodeGraphStatus {
                exists: true,
                state,
                last_indexed_ts: Some(idx_ts),
                lag_seconds: Some(lag),
            }
        }
        _ => CodeGraphStatus {
            exists: true,
            state: CodeGraphState::IndexedNoGit,
            last_indexed_ts,
            lag_seconds: None,
        },
    }
}

pub fn probe_codegraph(
    project_dir: &Path,
    last_commit_ts: Option<i64>,
    stale_threshold_minutes: i64,
) -> CodeGraphStatus {
    let cg_dir = project_dir.join(".codegraph");
    if !cg_dir.is_dir() {
        return evaluate_codegraph_status(false, None, last_commit_ts, stale_threshold_minutes);
    }

    let candidate_files = ["codegraph.db", "codegraph.db-wal", "codegraph.db-shm"];
    let mut latest_mtime: Option<i64> = None;
    for fname in candidate_files {
        if let Some(ts) = file_mtime_secs(&cg_dir.join(fname)) {
            latest_mtime = Some(latest_mtime.map_or(ts, |cur| cur.max(ts)));
        }
    }
    if latest_mtime.is_none() {
        latest_mtime = file_mtime_secs(&cg_dir);
    }

    evaluate_codegraph_status(true, latest_mtime, last_commit_ts, stale_threshold_minutes)
}

fn push_artifact_if_file(
    list: &mut Vec<PlanningArtifactInfo>,
    project_dir: &Path,
    rel: &str,
) {
    let full = project_dir.join(rel);
    if let Ok(meta) = fs::metadata(&full) {
        if meta.is_file() {
            let name = full
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(rel)
                .to_string();
            let modified_ts = meta
                .modified()
                .ok()
                .and_then(|m| m.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64);
            list.push(PlanningArtifactInfo {
                name,
                relative_path: rel.replace('\\', "/"),
                full_path: full.to_string_lossy().to_string(),
                modified_ts,
                size_bytes: meta.len(),
            });
        }
    }
}

fn collect_openspec_md(
    project_dir: &Path,
    dir: &Path,
    depth: usize,
    out: &mut Vec<PlanningArtifactInfo>,
) {
    if depth > 3 || out.len() >= 24 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    paths.sort();
    for p in paths {
        if out.len() >= 24 {
            break;
        }
        if p.is_dir() {
            let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
            if !name.starts_with('.') {
                collect_openspec_md(project_dir, &p, depth + 1, out);
            }
        } else if p.is_file() {
            let is_md = p
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("md"))
                .unwrap_or(false);
            if is_md {
                if let Ok(rel) = p.strip_prefix(project_dir) {
                    let rel_str = rel.to_string_lossy().to_string();
                    push_artifact_if_file(out, project_dir, &rel_str);
                }
            }
        }
    }
}

pub fn probe_planning_artifacts(project_dir: &Path) -> Vec<PlanningArtifactInfo> {
    let mut artifacts = Vec::new();
    for fixed in [
        "task_plan.md",
        "progress.md",
        "findings.md",
        "CLAUDE.md",
        "AGENTS.md",
        "GEMINI.md",
        "GLOSSARY.md",
    ] {
        push_artifact_if_file(&mut artifacts, project_dir, fixed);
    }
    let openspec_dir = project_dir.join("openspec");
    if openspec_dir.is_dir() {
        collect_openspec_md(project_dir, &openspec_dir, 0, &mut artifacts);
    }
    artifacts
}

pub fn empty_engineering_health() -> EngineeringHealth {
    EngineeringHealth {
        git: GitStatus {
            initialized: false,
            state: GitState::None,
            branch: None,
            dirty_count: 0,
            has_remote: false,
            last_commit_ts: None,
            last_commit_subject: None,
        },
        ai_init: AiInitStatus {
            initialized: false,
            has_claude_md: false,
            has_agents_md: false,
            has_claude_dir: false,
            has_gemini_md: false,
            has_agents_dir: false,
            bg_isolation: None,
            bg_isolation_source: None,
            bg_isolation_none: false,
            stale: false,
            stale_reason: None,
            commits_since_init: None,
            changed_files_since_init: None,
            manifest_changed_since_init: false,
            init_doc_updated_ts: None,
            agents_md_updated_ts: None,
            claude_md_updated_ts: None,
            gemini_md_updated_ts: None,
            claude_md_points_to_agents: false,
            init_base_commit: None,
        },
        codegraph: CodeGraphStatus {
            exists: false,
            state: CodeGraphState::Missing,
            last_indexed_ts: None,
            lag_seconds: None,
        },
        planning_artifacts: Vec::new(),
        checked_at: Utc::now().to_rfc3339(),
    }
}

fn run_git_stdout(project_dir: &Path, args: &[&str]) -> Option<String> {
    let out = hidden_command("git")
        .args(args)
        .current_dir(project_dir)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

pub fn parse_github_web_url(remote: &str) -> Option<String> {
    let r = remote.trim();
    let lower = r.to_lowercase();
    if !lower.contains("github.com") {
        return None;
    }
    let path_part = if let Some(rest) = r.strip_prefix("git@github.com:") {
        rest
    } else if let Some(idx) = lower.find("github.com/") {
        &r[idx + "github.com/".len()..]
    } else {
        let idx = lower.find("github.com:")?;
        &r[idx + "github.com:".len()..]
    };
    let clean = path_part.trim_end_matches('/').trim_end_matches(".git");
    if clean.split('/').count() >= 2 {
        Some(format!("https://github.com/{clean}"))
    } else {
        None
    }
}

pub fn normalize_semver_str(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let core = trimmed.split(['-', '+']).next()?;
    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() != 3 {
        return None;
    }
    let major = parts[0].parse::<u32>().ok()?;
    let minor = parts[1].parse::<u32>().ok()?;
    let patch = parts[2].parse::<u32>().ok()?;
    if major >= 1000 {
        return None;
    }
    Some(format!("{major}.{minor}.{patch}"))
}

/// Extract a SemVer (`X.Y.Z`) from an artifact filename such as `App-v1.2.3-win64.zip` or `tool-0.3.0.exe`.
/// Deliberately ignores calendar dates like `v2021.08.29`.
pub fn extract_semver_from_name(name: &str) -> Option<String> {
    let bytes = name.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    while i < len {
        if bytes[i].is_ascii_digit() {
            // Must start at token boundary or right after 'v'/'V'
            let valid_start = i == 0
                || !bytes[i - 1].is_ascii_alphanumeric()
                || ((bytes[i - 1] == b'v' || bytes[i - 1] == b'V')
                    && (i == 1 || !bytes[i - 2].is_ascii_alphanumeric()));
            if valid_start {
                let start = i;
                let mut dots = 0;
                while i < len && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                    if bytes[i] == b'.' {
                        dots += 1;
                    }
                    i += 1;
                }
                if dots == 2 {
                    let candidate = &name[start..i];
                    if let Some(norm) = normalize_semver_str(candidate) {
                        return Some(norm);
                    }
                }
                continue;
            }
        }
        i += 1;
    }
    None
}

pub fn detect_manifest_versions(project_dir: &Path) -> (Option<String>, Vec<String>) {
    let mut files = Vec::new();
    let mut primary_version: Option<String> = None;

    // 1. JSON manifests: package.json, src-tauri/tauri.conf.json
    for rel in ["package.json", "src-tauri/tauri.conf.json"] {
        let p = project_dir.join(rel);
        if let Ok(raw) = fs::read_to_string(&p) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(v) = val.get("version").and_then(|x| x.as_str()) {
                    let t = v.trim();
                    if !t.is_empty() {
                        files.push(rel.to_string());
                        if primary_version.is_none() {
                            primary_version = Some(t.to_string());
                        }
                    }
                }
            }
        }
    }

    // 2. TOML manifests: Cargo.toml, src-tauri/Cargo.toml, pyproject.toml
    for rel in ["Cargo.toml", "src-tauri/Cargo.toml", "pyproject.toml"] {
        let p = project_dir.join(rel);
        let Ok(raw) = fs::read_to_string(&p) else {
            continue;
        };
        let mut in_pkg_section = false;
        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.starts_with('[') {
                in_pkg_section = trimmed == "[package]" || trimmed == "[project]";
                continue;
            }
            if in_pkg_section {
                if let Some(rest) = trimmed.strip_prefix("version") {
                    let rest = rest.trim();
                    if let Some(val_part) = rest.strip_prefix('=') {
                        let clean = val_part
                            .trim()
                            .trim_matches('"')
                            .trim_matches('\'')
                            .to_string();
                        if !clean.is_empty() && !clean.starts_with('{') {
                            files.push(rel.to_string());
                            if primary_version.is_none() {
                                primary_version = Some(clean);
                            }
                            break;
                        }
                    }
                }
            }
        }
    }

    (primary_version, files)
}

pub fn probe_release_artifacts(project_dir: &Path) -> Vec<ReleaseArtifactInfo> {
    const ALLOWED_EXTS: &[&str] = &["exe", "msi", "zip", "7z", "xlsm"];
    let scan_dirs: &[(&str, bool)] = &[
        ("release", false),
        ("releases", false),
        ("dist", false),
        ("output", false),
        ("src-tauri/target/release/bundle/nsis", false),
        ("src-tauri/target/release/bundle/msi", false),
        ("src-tauri/target/release", true), // raw build dir: exe only
        ("", false),                        // project root
    ];

    let mut out = Vec::new();
    for (rel_dir, exe_only) in scan_dirs {
        let dir = if rel_dir.is_empty() {
            project_dir.to_path_buf()
        } else {
            rel_dir
                .split('/')
                .fold(project_dir.to_path_buf(), |acc, seg| acc.join(seg))
        };
        if !dir.is_dir() {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let Some(ext) = p.extension().and_then(|e| e.to_str()) else {
                continue;
            };
            let ext_lower = ext.to_lowercase();
            if *exe_only {
                if ext_lower != "exe" {
                    continue;
                }
            } else if !ALLOWED_EXTS.contains(&ext_lower.as_str()) {
                continue;
            }
            let Some(name) = p.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            let rel_path = if rel_dir.is_empty() {
                name.to_string()
            } else {
                format!("{rel_dir}/{name}")
            };
            let meta = fs::metadata(&p).ok();
            let size_bytes = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            let modified_ts = file_mtime_secs(&p);
            let parsed_version = extract_semver_from_name(name);

            out.push(ReleaseArtifactInfo {
                name: name.to_string(),
                relative_path: rel_path,
                full_path: p.to_string_lossy().to_string(),
                parsed_version,
                modified_ts,
                size_bytes,
            });
        }
    }

    // Prioritize dedicated release/releases folders first, then newest modified timestamp
    out.sort_by(|a, b| {
        let a_rel = a.relative_path.starts_with("release/") || a.relative_path.starts_with("releases/");
        let b_rel = b.relative_path.starts_with("release/") || b.relative_path.starts_with("releases/");
        b_rel
            .cmp(&a_rel)
            .then_with(|| b.modified_ts.cmp(&a.modified_ts))
            .then_with(|| a.name.cmp(&b.name))
    });
    out.truncate(24);
    out
}

pub fn evaluate_version_consistency(
    latest_tag: Option<&str>,
    declared_version: Option<&str>,
    latest_artifact_version: Option<&str>,
) -> (bool, Option<String>) {
    let mut parts: Vec<(&str, String)> = Vec::new();
    if let Some(t) = latest_tag.and_then(normalize_semver_str) {
        parts.push(("Git Tag", t));
    }
    if let Some(m) = declared_version.and_then(normalize_semver_str) {
        parts.push(("清单", m));
    }
    if let Some(a) = latest_artifact_version.and_then(normalize_semver_str) {
        parts.push(("产物", a));
    }
    if parts.len() < 2 {
        return (true, None);
    }
    let first = &parts[0].1;
    let all_same = parts.iter().all(|(_, v)| v == first);
    if all_same {
        (true, None)
    } else {
        let summary = parts
            .iter()
            .map(|(label, v)| format!("{label} v{v}"))
            .collect::<Vec<_>>()
            .join(" ≠ ");
        (false, Some(summary))
    }
}

pub fn evaluate_review_need(
    total_commits: u32,
    branch: Option<&str>,
    dirty_count: u32,
    has_review_anchor: bool,
    commits_since_review: Option<u32>,
) -> (bool, Option<String>) {
    if total_commits == 0 {
        return (false, None);
    }
    if !has_review_anchor {
        return (true, Some("尚未记录过 Code Review 基准".to_string()));
    }
    let delta = commits_since_review.unwrap_or(total_commits);
    if delta >= 5 {
        return (true, Some(format!("距上次 Review 已累计 {delta} 次提交")));
    }
    let is_default_branch = matches!(branch, Some("main") | Some("master") | None);
    if !is_default_branch && (delta >= 1 || dirty_count > 0) {
        return (
            true,
            Some(format!(
                "特性分支 {} 有待审查变更",
                branch.unwrap_or("branch")
            )),
        );
    }
    (false, None)
}

pub fn has_release_policy_in_claude_md(project_dir: &Path) -> bool {
    for name in ["AGENTS.md", "CLAUDE.md"] {
        let p = project_dir.join(name);
        if let Ok(s) = fs::read_to_string(&p) {
            if s.contains("<!-- ai-pm-release-policy:start -->")
                && s.contains("<!-- ai-pm-release-policy:end -->")
            {
                return true;
            }
        }
    }
    false
}

pub fn detect_runbook_commands(project_dir: &Path) -> Vec<RunbookCommand> {
    let mut cmds = Vec::new();
    if !project_dir.is_dir() {
        return cmds;
    }

    // 1. Node package.json scripts
    let pkg_path = project_dir.join("package.json");
    if let Ok(raw) = fs::read_to_string(&pkg_path) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(scripts) = val.get("scripts").and_then(|v| v.as_object()) {
                let runner = if project_dir.join("pnpm-lock.yaml").is_file() {
                    "pnpm"
                } else if project_dir.join("bun.lockb").is_file()
                    || project_dir.join("bun.lock").is_file()
                {
                    "bun run"
                } else if project_dir.join("yarn.lock").is_file() {
                    "yarn"
                } else {
                    "npm run"
                };

                let priority_keys = [
                    "dev",
                    "start",
                    "build",
                    "build:installer",
                    "test",
                    "typecheck",
                    "lint",
                    "tauri",
                ];
                let mut ordered: Vec<&String> = Vec::new();
                for pk in priority_keys {
                    if let Some((k, _)) = scripts.get_key_value(pk) {
                        ordered.push(k);
                    }
                }
                for k in scripts.keys() {
                    if !ordered.contains(&k) && ordered.len() < 12 {
                        ordered.push(k);
                    }
                }
                for k in ordered {
                    cmds.push(RunbookCommand {
                        id: format!("pkg:{k}"),
                        label: format!("script: {k}"),
                        command: format!("{runner} {k}"),
                        source: "detected".to_string(),
                    });
                }
            }
        }
    }

    // 2. Rust Cargo
    if project_dir.join("Cargo.toml").is_file() {
        cmds.push(RunbookCommand {
            id: "cargo:test".to_string(),
            label: "Rust 测试".to_string(),
            command: "cargo test".to_string(),
            source: "detected".to_string(),
        });
    } else if project_dir.join("src-tauri").join("Cargo.toml").is_file() {
        cmds.push(RunbookCommand {
            id: "tauri:cargo-test".to_string(),
            label: "Tauri Rust 测试".to_string(),
            command: "cargo test --manifest-path src-tauri/Cargo.toml".to_string(),
            source: "detected".to_string(),
        });
    }

    // 3. Python pyproject.toml
    if project_dir.join("pyproject.toml").is_file() {
        let py_runner = if project_dir.join("uv.lock").is_file() {
            "uv run pytest"
        } else {
            "pytest"
        };
        cmds.push(RunbookCommand {
            id: "py:test".to_string(),
            label: "Python 测试".to_string(),
            command: py_runner.to_string(),
            source: "detected".to_string(),
        });
    }

    cmds
}

pub fn check_release_gitignore(project_dir: &Path) -> bool {
    let Ok(raw) = fs::read_to_string(project_dir.join(".gitignore")) else {
        return false;
    };
    for line in raw.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with('#') {
            continue;
        }
        let norm = t.trim_start_matches('/').to_lowercase();
        if matches!(
            norm.as_str(),
            "release"
                | "release/"
                | "release/*"
                | "release/**"
                | "release/*.exe"
                | "*.exe"
                | "releases"
                | "releases/"
        ) {
            return true;
        }
    }
    false
}

/// Partition `release/` artifacts into kept (newest `keep_versions` distinct versions) and prunable older artifacts.
pub fn partition_release_retention(
    artifacts: &[ReleaseArtifactInfo],
    keep_versions: u32,
) -> (Vec<ReleaseArtifactInfo>, Vec<ReleaseArtifactInfo>, u32) {
    let keep = keep_versions.max(1) as usize;
    let release_only: Vec<ReleaseArtifactInfo> = artifacts
        .iter()
        .filter(|a| {
            a.relative_path.starts_with("release/") || a.relative_path.starts_with("releases/")
        })
        .cloned()
        .collect();

    // Order distinct version keys by the newest modified_ts among files belonging to that version
    let mut version_order: Vec<(String, i64)> = Vec::new();
    for art in &release_only {
        let key = art
            .parsed_version
            .clone()
            .unwrap_or_else(|| format!("unversioned:{}", art.name));
        let ts = art.modified_ts.unwrap_or(0);
        if let Some(existing) = version_order.iter_mut().find(|(k, _)| k == &key) {
            if ts > existing.1 {
                existing.1 = ts;
            }
        } else {
            version_order.push((key, ts));
        }
    }
    version_order.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.0.cmp(&a.0)));
    let version_count = version_order.len() as u32;

    let kept_keys: HashSet<String> = version_order
        .into_iter()
        .take(keep)
        .map(|(k, _)| k)
        .collect();

    let prunable: Vec<ReleaseArtifactInfo> = release_only
        .iter()
        .filter(|art| {
            let key = art
                .parsed_version
                .clone()
                .unwrap_or_else(|| format!("unversioned:{}", art.name));
            !kept_keys.contains(&key)
        })
        .cloned()
        .collect();

    (release_only, prunable, version_count)
}

fn probe_delivery_status_with_bundle(
    project_dir: &Path,
    git: &GitStatus,
    bundle: &GitBundle,
    proj: &ProjectRecord,
    keep_versions: u32,
) -> DeliveryStatus {
    if proj.project_kind == Some(ProjectKind::General) {
        return DeliveryStatus::default();
    }
    let alerts_active = !proj.is_missing && proj.stage == LifecycleStage::Active;

    if proj.is_missing || !git.initialized {
        let (declared_version, manifest_files, artifacts) = if proj.is_missing {
            (None, Vec::new(), Vec::new())
        } else {
            let (v, f) = detect_manifest_versions(project_dir);
            (v, f, probe_release_artifacts(project_dir))
        };
        let (release_dir_artifacts, prunable_artifacts, release_version_count) =
            partition_release_retention(&artifacts, keep_versions);
        let latest_artifact_version = artifacts
            .iter()
            .find_map(|a| a.parsed_version.clone());
        let has_unversioned_artifact = !artifacts.is_empty()
            && latest_artifact_version.is_none();
        let (version_consistent, version_mismatch_detail) = evaluate_version_consistency(
            None,
            declared_version.as_deref(),
            latest_artifact_version.as_deref(),
        );
        return DeliveryStatus {
            alerts_active,
            declared_version,
            manifest_files,
            artifacts,
            release_dir_artifacts,
            prunable_artifacts,
            release_version_count,
            release_ignored_in_gitignore: false,
            needs_gitignore_release_rule: false,
            release_policy_in_claude_md: if proj.is_missing {
                false
            } else {
                has_release_policy_in_claude_md(project_dir)
            },
            latest_artifact_version,
            has_unversioned_artifact,
            version_consistent,
            version_mismatch_detail,
            ..DeliveryStatus::default()
        };
    }

    let remote_url = bundle.remote_url.clone();
    let github_web_url = remote_url.as_deref().and_then(parse_github_web_url);

    let head_commit = bundle.head_commit.clone();
    let total_commits = bundle.graph.total_commits;
    let has_upstream = bundle.has_upstream;
    let ahead_count = bundle.ahead_count;
    let behind_count = bundle.behind_count;

    let github_state = match (&remote_url, &github_web_url) {
        (None, _) => GitHubSyncState::NoRemote,
        (Some(_), None) => GitHubSyncState::NonGithubRemote,
        (Some(_), Some(_)) => {
            if ahead_count > 0 || (!has_upstream && total_commits > 0) {
                GitHubSyncState::Ahead
            } else {
                GitHubSyncState::Synced
            }
        }
    };

    let latest_tag = bundle.graph.latest_tag.clone();
    let commits_since_tag = bundle.graph.commits_since_tag;

    let (declared_version, manifest_files) = detect_manifest_versions(project_dir);
    let artifacts = probe_release_artifacts(project_dir);
    let (release_dir_artifacts, prunable_artifacts, release_version_count) =
        partition_release_retention(&artifacts, keep_versions);
    let release_ignored_in_gitignore = check_release_gitignore(project_dir);
    let has_release_binary = release_dir_artifacts.iter().any(|a| {
        let lower = a.name.to_lowercase();
        lower.ends_with(".exe")
            || lower.ends_with(".msi")
            || lower.ends_with(".zip")
            || lower.ends_with(".7z")
    });
    let needs_gitignore_release_rule =
        git.initialized && has_release_binary && !release_ignored_in_gitignore;
    let release_policy_in_claude_md = has_release_policy_in_claude_md(project_dir);
    let latest_artifact_version = artifacts
        .iter()
        .find_map(|a| a.parsed_version.clone());
    let deliverable_artifacts: Vec<&ReleaseArtifactInfo> = artifacts
        .iter()
        .filter(|a| !a.relative_path.starts_with("src-tauri/target/release/"))
        .collect();
    let has_unversioned_artifact = if deliverable_artifacts.is_empty() {
        false
    } else {
        deliverable_artifacts
            .first()
            .map(|a| a.parsed_version.is_none())
            .unwrap_or(false)
    };
    let (version_consistent, version_mismatch_detail) = evaluate_version_consistency(
        latest_tag.as_deref(),
        declared_version.as_deref(),
        latest_artifact_version.as_deref(),
    );

    let branch_count = bundle.graph.branch_count;
    let merged_branches = bundle.graph.merged_branches.clone();
    let commits_since_review = bundle.graph.commits_since_review;

    let (needs_review, review_reason) = evaluate_review_need(
        total_commits,
        git.branch.as_deref(),
        git.dirty_count,
        proj.last_reviewed_commit.is_some(),
        commits_since_review,
    );

    DeliveryStatus {
        github_state,
        remote_url,
        github_web_url,
        ahead_count,
        behind_count,
        has_upstream,
        head_commit,
        total_commits,
        latest_tag,
        commits_since_tag,
        declared_version,
        manifest_files,
        artifacts,
        release_dir_artifacts,
        prunable_artifacts,
        release_version_count,
        release_ignored_in_gitignore,
        needs_gitignore_release_rule,
        release_policy_in_claude_md,
        latest_artifact_version,
        has_unversioned_artifact,
        version_consistent,
        version_mismatch_detail,
        branch_count,
        merged_branches,
        commits_since_review,
        needs_review,
        review_reason,
        alerts_active,
    }
}

fn probe_general_project_health(project_dir: &Path) -> EngineeringHealth {
    if !project_dir.is_dir() {
        return empty_engineering_health();
    }
    let mut health = empty_engineering_health();
    health.ai_init = probe_ai_init(project_dir);
    health.planning_artifacts = probe_planning_artifacts(project_dir);
    health.checked_at = Utc::now().to_rfc3339();
    health
}

fn probe_project_health_and_delivery(
    proj: &ProjectRecord,
    stale_threshold_minutes: i64,
    keep_versions: u32,
) -> (EngineeringHealth, DeliveryStatus) {
    if proj.is_missing {
        return (empty_engineering_health(), DeliveryStatus::default());
    }
    let project_dir = Path::new(&proj.path);
    if !project_dir.is_dir() {
        return (empty_engineering_health(), DeliveryStatus::default());
    }
    if proj.project_kind == Some(ProjectKind::General) {
        return (
            probe_general_project_health(project_dir),
            DeliveryStatus::default(),
        );
    }

    let checked_at = Utc::now().to_rfc3339();
    let bundle = probe_git_bundle(
        project_dir,
        proj.last_reviewed_commit.as_deref(),
        proj.last_init_checked_commit.as_deref(),
    );
    let mut ai_init = probe_ai_init(project_dir);
    let is_active_dev =
        proj.project_kind != Some(ProjectKind::General) && proj.stage == LifecycleStage::Active;
    let (init_stale, init_stale_reason) = evaluate_ai_init_staleness(
        ai_init.initialized,
        is_active_dev,
        bundle.init_doc_dirty,
        bundle.graph.commits_since_init,
        bundle.graph.changed_files_since_init,
        bundle.graph.manifest_changed_since_init,
    );
    ai_init.stale = init_stale;
    ai_init.stale_reason = init_stale_reason;
    ai_init.commits_since_init = if bundle.init_doc_dirty {
        Some(0)
    } else {
        bundle.graph.commits_since_init
    };
    ai_init.changed_files_since_init = if bundle.init_doc_dirty {
        Some(0)
    } else {
        bundle.graph.changed_files_since_init
    };
    ai_init.manifest_changed_since_init =
        !bundle.init_doc_dirty && bundle.graph.manifest_changed_since_init;
    ai_init.init_base_commit = bundle.graph.init_base_commit.clone();
    let codegraph = probe_codegraph(
        project_dir,
        bundle.status.last_commit_ts,
        stale_threshold_minutes,
    );
    let planning_artifacts = probe_planning_artifacts(project_dir);
    let delivery =
        probe_delivery_status_with_bundle(project_dir, &bundle.status, &bundle, proj, keep_versions);
    let health = EngineeringHealth {
        git: bundle.status,
        ai_init,
        codegraph,
        planning_artifacts,
        checked_at,
    };
    (health, delivery)
}

pub fn read_planning_artifact_content(
    project_dir: &Path,
    relative_path: &str,
) -> Result<String, String> {
    let base = fs::canonicalize(project_dir).map_err(|e| format!("项目目录不可访问: {e}"))?;
    let target = fs::canonicalize(project_dir.join(relative_path))
        .map_err(|e| format!("文件不存在或不可访问: {e}"))?;
    if !target.starts_with(&base) {
        return Err("拒绝访问项目目录之外的文件".to_string());
    }
    let meta = fs::metadata(&target).map_err(|e| e.to_string())?;
    const MAX_BYTES: u64 = 256 * 1024;
    if meta.len() > MAX_BYTES {
        let bytes = fs::read(&target).map_err(|e| e.to_string())?;
        let slice = &bytes[..(MAX_BYTES as usize).min(bytes.len())];
        Ok(format!(
            "{}\n\n---\n*(文件较大，仅只读预览前 256 KB，请使用编辑器查看完整内容)*",
            String::from_utf8_lossy(slice)
        ))
    } else {
        let bytes = fs::read(&target).map_err(|e| e.to_string())?;
        Ok(String::from_utf8_lossy(&bytes).to_string())
    }
}

/// One-shot project kind inference. Callers persist the result; `None` on a
/// project means "not decided yet", while a stored value is never re-inferred.
pub fn infer_project_kind(project_dir: &Path) -> ProjectKind {
    if project_dir.join(".git").exists() || project_dir.join(".codegraph").exists() {
        return ProjectKind::Dev;
    }
    const MANIFESTS: &[&str] = &[
        "package.json",
        "Cargo.toml",
        "pyproject.toml",
        "go.mod",
        "pom.xml",
        "build.gradle",
        "build.gradle.kts",
        "composer.json",
        "Gemfile",
        "CMakeLists.txt",
    ];
    if MANIFESTS.iter().any(|name| project_dir.join(name).is_file()) {
        return ProjectKind::Dev;
    }
    if let Ok(entries) = fs::read_dir(project_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if name.ends_with(".csproj") || name.ends_with(".sln") {
                return ProjectKind::Dev;
            }
        }
    }
    ProjectKind::General
}

pub const SCAN_CANCELLED_ERR: &str = "SCAN_CANCELLED";

static SCAN_CANCEL_FLAG: AtomicBool = AtomicBool::new(false);

pub fn request_cancel_scan_all() {
    SCAN_CANCEL_FLAG.store(true, Ordering::SeqCst);
}

pub fn reset_scan_cancel_flag() {
    SCAN_CANCEL_FLAG.store(false, Ordering::SeqCst);
}

pub fn global_scan_cancel_flag() -> &'static AtomicBool {
    &SCAN_CANCEL_FLAG
}

pub fn sync_and_scan_all(db: &Database) -> Result<Vec<ProjectView>, String> {
    sync_and_scan_all_with_discovery(db).map(|(views, _)| views)
}

pub fn sync_and_scan_all_with_discovery(
    db: &Database,
) -> Result<(Vec<ProjectView>, Vec<crate::models::AutoDiscoveredProject>), String> {
    let never_cancel = AtomicBool::new(false);
    sync_and_scan_all_with_progress(db, &never_cancel, &|_| {})
}

pub fn sync_and_scan_all_with_progress(
    db: &Database,
    cancel: &AtomicBool,
    on_progress: &(dyn Fn(ScanProgressEvent) + Sync),
) -> Result<(Vec<ProjectView>, Vec<crate::models::AutoDiscoveredProject>), String> {
    let settings = db.get_settings()?;

    let emit_cancelled = |scanned: usize, total: usize, newly: usize| {
        on_progress(ScanProgressEvent {
            phase: "cancelled".to_string(),
            scanned_count: scanned,
            total_count: total,
            current_path: None,
            newly_discovered: newly,
            message: "已取消扫描".to_string(),
        });
    };

    if cancel.load(Ordering::Relaxed) {
        emit_cancelled(0, 0, 0);
        return Err(SCAN_CANCELLED_ERR.to_string());
    }

    on_progress(ScanProgressEvent {
        phase: "discovering".to_string(),
        scanned_count: 0,
        total_count: 0,
        current_path: None,
        newly_discovered: 0,
        message: "正在扫描根目录与四引擎活跃会话…".to_string(),
    });

    // 1. Unified discovery across enabled scan roots and all enabled AI engines
    let discovery_cb = |scanned_dirs: usize, current_path: Option<&str>, newly: usize| {
        on_progress(ScanProgressEvent {
            phase: "discovering".to_string(),
            scanned_count: scanned_dirs,
            total_count: 0,
            current_path: current_path.map(str::to_string),
            newly_discovered: newly,
            message: if current_path.is_some() {
                format!("正在发现目录（已扫描 {} 个目录）", scanned_dirs)
            } else {
                format!("已扫描 {} 个根目录子项，正在核对四引擎会话…", scanned_dirs)
            },
        });
    };

    let discovered = match crate::discovery::discover_and_ingest_projects_with_progress(
        db,
        false,
        None,
        Some(cancel),
        Some(&discovery_cb),
    ) {
        Ok(rep) => rep.ingested,
        Err(ref e) if e == SCAN_CANCELLED_ERR => {
            emit_cancelled(0, 0, 0);
            return Err(SCAN_CANCELLED_ERR.to_string());
        }
        Err(_) => Vec::new(),
    };
    let newly_discovered = discovered.len();

    if cancel.load(Ordering::Relaxed) {
        emit_cancelled(0, 0, newly_discovered);
        return Err(SCAN_CANCELLED_ERR.to_string());
    }

    // 2. Load all projects and check directory existence (never auto-delete!)
    let mut projects = db.list_projects()?;
    let total_projects = projects.len();
    on_progress(ScanProgressEvent {
        phase: "probing".to_string(),
        scanned_count: 0,
        total_count: total_projects,
        current_path: None,
        newly_discovered,
        message: format!("正在探测 {} 个项目的工程健康度与会话活跃状态…", total_projects),
    });

    for proj in &mut projects {
        if cancel.load(Ordering::Relaxed) {
            emit_cancelled(0, total_projects, newly_discovered);
            return Err(SCAN_CANCELLED_ERR.to_string());
        }
        let exists = Path::new(&proj.path).is_dir();
        let should_be_missing = !exists;
        if proj.is_missing != should_be_missing {
            let _ = db.set_project_missing(&proj.id, should_be_missing);
            proj.is_missing = should_be_missing;
        }
    }

    // One-time kind inference for projects discovered before the field existed.
    for proj in &mut projects {
        if proj.project_kind.is_none() && !proj.is_missing {
            let kind = infer_project_kind(Path::new(&proj.path));
            if db.set_project_kind(&proj.id, kind).is_ok() {
                proj.project_kind = Some(kind);
            }
        }
    }

    // Hydrate persistent Git graph cache from SQLite once per process (eliminates ~90% of cold-start git.exe spawns!)
    hydrate_git_graph_cache_once(db);

    if cancel.load(Ordering::Relaxed) {
        emit_cancelled(0, total_projects, newly_discovered);
        return Err(SCAN_CANCELLED_ERR.to_string());
    }

    let counts = db.project_counts()?;
    let next_changes = db.next_changes_map()?;
    let threshold = settings.stale_threshold_minutes;
    let keep_versions = settings.release_keep_versions;
    let include_agy_desktop = settings.include_agy_desktop_sessions;
    // Build Claude, Antigravity & Codex activity maps concurrently across threads
    let (activity_map, (agy_activity_map, codex_activity_map)) = rayon::join(
        claude_config::build_all_claude_activity_map,
        || {
            rayon::join(
                || crate::antigravity::build_all_agy_activity_map(include_agy_desktop),
                crate::codex::build_all_codex_activity_map,
            )
        },
    );

    if cancel.load(Ordering::Relaxed) {
        emit_cancelled(0, total_projects, newly_discovered);
        return Err(SCAN_CANCELLED_ERR.to_string());
    }

    // 3. Probe engineering health in parallel across projects (with cooperative cancel & progress)
    let probed_counter = AtomicUsize::new(0);
    let step_interval = if total_projects > 60 { 3 } else { 1 };
    let mut views: Vec<ProjectView> = projects
        .into_par_iter()
        .filter_map(|proj: ProjectRecord| {
            if cancel.load(Ordering::Relaxed) {
                return None;
            }
            let current_path = proj.path.clone();
            let (health, delivery) =
                probe_project_health_and_delivery(&proj, threshold, keep_versions);
            let c = counts.get(&proj.id).cloned().unwrap_or_default();
            let claude_activity =
                claude_config::lookup_claude_activity_for_project(&activity_map, &proj.path);
            let pkey = path_key(&proj.path);
            let agy_activity = agy_activity_map
                .get(&pkey)
                .cloned()
                .unwrap_or_default();
            let codex_activity = codex_activity_map
                .get(&pkey)
                .cloned()
                .unwrap_or_default();
            let next_change = next_changes.get(&proj.id).cloned();
            if let Ok(mut cache) = project_probe_cache().lock() {
                cache.insert(
                    proj.id.clone(),
                    CachedProjectProbe {
                        health: health.clone(),
                        delivery: delivery.clone(),
                        claude_activity: claude_activity.clone(),
                        agy_activity: agy_activity.clone(),
                        codex_activity: codex_activity.clone(),
                    },
                );
            }
            let done = probed_counter.fetch_add(1, Ordering::Relaxed) + 1;
            if done == total_projects || done == 1 || done.is_multiple_of(step_interval) {
                on_progress(ScanProgressEvent {
                    phase: "probing".to_string(),
                    scanned_count: done,
                    total_count: total_projects,
                    current_path: Some(current_path),
                    newly_discovered,
                    message: format!("已探测 {}/{} 个项目", done, total_projects),
                });
            }
            Some(ProjectView {
                project: proj,
                health,
                delivery,
                open_change_count: c.open_changes,
                in_progress_change_count: c.in_progress_changes,
                high_priority_count: c.high_priority_changes,
                progress_count: c.progress_entries,
                next_change,
                claude_activity,
                agy_activity,
                codex_activity,
            })
        })
        .collect();

    if cancel.load(Ordering::Relaxed) {
        let done = probed_counter.load(Ordering::Relaxed);
        emit_cancelled(done, total_projects, newly_discovered);
        return Err(SCAN_CANCELLED_ERR.to_string());
    }

    on_progress(ScanProgressEvent {
        phase: "saving".to_string(),
        scanned_count: total_projects,
        total_count: total_projects,
        current_path: None,
        newly_discovered,
        message: "正在保存本地快照缓存…".to_string(),
    });

    // Persist updated git graph cache & probe snapshots in two single batched SQLite transactions
    if let Ok(gc) = git_graph_cache().lock() {
        let rows: Vec<(String, String, String)> = gc
            .iter()
            .filter_map(|(pk, entry)| {
                serde_json::to_string(entry)
                    .ok()
                    .map(|json| (pk.clone(), entry.fingerprint.clone(), json))
            })
            .collect();
        let _ = db.upsert_git_graph_cache(&rows);
    }
    let snapshot_rows: Vec<(String, String)> = views
        .iter()
        .filter_map(|v| {
            let snap = CachedProjectProbe {
                health: v.health.clone(),
                delivery: v.delivery.clone(),
                claude_activity: v.claude_activity.clone(),
                agy_activity: v.agy_activity.clone(),
                codex_activity: v.codex_activity.clone(),
            };
            serde_json::to_string(&snap)
                .ok()
                .map(|json| (v.project.id.clone(), json))
        })
        .collect();
    let _ = db.upsert_project_probe_snapshots(&snapshot_rows);

    views.sort_by(|a, b| b.project.updated_at.cmp(&a.project.updated_at));
    on_progress(ScanProgressEvent {
        phase: "done".to_string(),
        scanned_count: views.len(),
        total_count: views.len(),
        current_path: None,
        newly_discovered,
        message: if newly_discovered > 0 {
            format!("扫描完成：共 {} 个项目（新发现 {} 个）", views.len(), newly_discovered)
        } else {
            format!("扫描完成：共 {} 个项目", views.len())
        },
    });
    Ok((views, discovered))
}

pub(crate) fn should_probe_in_active_scan(
    proj: &ProjectRecord,
    newly_discovered_ids: &HashSet<String>,
) -> bool {
    newly_discovered_ids.contains(&proj.id)
        || (!proj.is_hidden && proj.stage == LifecycleStage::Active)
}

/// Lightweight background scan that only probes Active + non-hidden projects (plus any
/// newly discovered projects when `run_discovery` is true). Inactive/archived/hidden projects
/// reuse their persisted probe snapshots without spawning `git.exe` or walking their artifacts.
pub fn sync_and_scan_active(
    db: &Database,
    run_discovery: bool,
) -> Result<(Vec<ProjectView>, Vec<crate::models::AutoDiscoveredProject>), String> {
    hydrate_probe_cache_once(db);
    hydrate_git_graph_cache_once(db);

    let discovered = if run_discovery {
        crate::discovery::discover_and_ingest_projects(db, false, None)
            .map(|rep| rep.ingested)
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    let newly_discovered_ids: HashSet<String> = discovered.iter().map(|d| d.id.clone()).collect();

    let settings = db.get_settings()?;
    let mut projects = db.list_projects()?;
    let probe_ids: HashSet<String> = projects
        .iter()
        .filter(|proj| should_probe_in_active_scan(proj, &newly_discovered_ids))
        .map(|proj| proj.id.clone())
        .collect();

    for proj in &mut projects {
        if !probe_ids.contains(&proj.id) {
            continue;
        }
        let exists = Path::new(&proj.path).is_dir();
        let should_be_missing = !exists;
        if proj.is_missing != should_be_missing {
            let _ = db.set_project_missing(&proj.id, should_be_missing);
            proj.is_missing = should_be_missing;
        }
        if proj.project_kind.is_none() && !proj.is_missing {
            let kind = infer_project_kind(Path::new(&proj.path));
            if db.set_project_kind(&proj.id, kind).is_ok() {
                proj.project_kind = Some(kind);
            }
        }
    }

    let counts = db.project_counts()?;
    let next_changes = db.next_changes_map()?;
    let threshold = settings.stale_threshold_minutes;
    let keep_versions = settings.release_keep_versions;
    let include_agy_desktop = settings.include_agy_desktop_sessions;

    let (activity_map, (agy_activity_map, codex_activity_map)) = rayon::join(
        claude_config::build_all_claude_activity_map,
        || {
            rayon::join(
                || crate::antigravity::build_all_agy_activity_map(include_agy_desktop),
                crate::codex::build_all_codex_activity_map,
            )
        },
    );

    let cached_snapshot_map: HashMap<String, CachedProjectProbe> = project_probe_cache()
        .lock()
        .map(|m| {
            projects
                .iter()
                .filter(|p| !probe_ids.contains(&p.id))
                .filter_map(|p| m.get(&p.id).cloned().map(|hit| (p.id.clone(), hit)))
                .collect()
        })
        .unwrap_or_default();

    let mut views: Vec<ProjectView> = projects
        .into_par_iter()
        .map(|proj: ProjectRecord| {
            let c = counts.get(&proj.id).cloned().unwrap_or_default();
            let claude_activity =
                claude_config::lookup_claude_activity_for_project(&activity_map, &proj.path);
            let pkey = path_key(&proj.path);
            let agy_activity = agy_activity_map.get(&pkey).cloned().unwrap_or_default();
            let codex_activity = codex_activity_map.get(&pkey).cloned().unwrap_or_default();
            let next_change = next_changes.get(&proj.id).cloned();

            let (health, delivery) = if probe_ids.contains(&proj.id) {
                let (h, d) = probe_project_health_and_delivery(&proj, threshold, keep_versions);
                if let Ok(mut cache) = project_probe_cache().lock() {
                    cache.insert(
                        proj.id.clone(),
                        CachedProjectProbe {
                            health: h.clone(),
                            delivery: d.clone(),
                            claude_activity: claude_activity.clone(),
                            agy_activity: agy_activity.clone(),
                            codex_activity: codex_activity.clone(),
                        },
                    );
                }
                (h, d)
            } else if let Some(mut hit) = cached_snapshot_map.get(&proj.id).cloned() {
                hit.delivery.alerts_active = !proj.is_missing
                    && proj.project_kind != Some(ProjectKind::General)
                    && proj.stage == LifecycleStage::Active;
                (hit.health, hit.delivery)
            } else {
                (empty_engineering_health(), DeliveryStatus::default())
            };

            ProjectView {
                project: proj,
                health,
                delivery,
                open_change_count: c.open_changes,
                in_progress_change_count: c.in_progress_changes,
                high_priority_count: c.high_priority_changes,
                progress_count: c.progress_entries,
                next_change,
                claude_activity,
                agy_activity,
                codex_activity,
            }
        })
        .collect();

    if !probe_ids.is_empty() {
        if let Ok(gc) = git_graph_cache().lock() {
            let rows: Vec<(String, String, String)> = gc
                .iter()
                .filter_map(|(pk, entry)| {
                    serde_json::to_string(entry)
                        .ok()
                        .map(|json| (pk.clone(), entry.fingerprint.clone(), json))
                })
                .collect();
            let _ = db.upsert_git_graph_cache(&rows);
        }
        let snapshot_rows: Vec<(String, String)> = views
            .iter()
            .filter(|v| probe_ids.contains(&v.project.id))
            .filter_map(|v| {
                let snap = CachedProjectProbe {
                    health: v.health.clone(),
                    delivery: v.delivery.clone(),
                    claude_activity: v.claude_activity.clone(),
                    agy_activity: v.agy_activity.clone(),
                    codex_activity: v.codex_activity.clone(),
                };
                serde_json::to_string(&snap)
                    .ok()
                    .map(|json| (v.project.id.clone(), json))
            })
            .collect();
        if !snapshot_rows.is_empty() {
            let _ = db.upsert_project_probe_snapshots(&snapshot_rows);
        }
    }

    views.sort_by(|a, b| b.project.updated_at.cmp(&a.project.updated_at));
    Ok((views, discovered))
}

/// Fast SQLite-only snapshot for instant first paint; hydrates persisted probe snapshots on cold start.
pub fn load_projects_snapshot(db: &Database) -> Result<Vec<ProjectView>, String> {
    hydrate_probe_cache_once(db);
    let projects = db.list_projects()?;
    let counts = db.project_counts()?;
    let next_changes = db.next_changes_map()?;
    let cache = project_probe_cache().lock().ok();

    let mut views: Vec<ProjectView> = projects
        .into_iter()
        .map(|proj| {
            let c = counts.get(&proj.id).cloned().unwrap_or_default();
            let next_change = next_changes.get(&proj.id).cloned();
            let cached = cache.as_ref().and_then(|m| m.get(&proj.id).cloned());
            let (health, delivery, claude_activity, agy_activity, codex_activity) =
                if let Some(hit) = cached {
                    (
                        hit.health,
                        hit.delivery,
                        hit.claude_activity,
                        hit.agy_activity,
                        hit.codex_activity,
                    )
                } else {
                    (
                        empty_engineering_health(),
                        DeliveryStatus::default(),
                        ClaudeActivitySummary::default(),
                        AgyActivitySummary::default(),
                        CodexActivitySummary::default(),
                    )
                };
            ProjectView {
                project: proj,
                health,
                delivery,
                open_change_count: c.open_changes,
                in_progress_change_count: c.in_progress_changes,
                high_priority_count: c.high_priority_changes,
                progress_count: c.progress_entries,
                next_change,
                claude_activity,
                agy_activity,
                codex_activity,
            }
        })
        .collect();

    views.sort_by(|a, b| b.project.updated_at.cmp(&a.project.updated_at));
    Ok(views)
}

/// Fast single-project view after DB-only metadata mutations (priority, group, pin, stage, focus).
/// Reuses cached disk probe when available; falls back to full single-project probe if needed.
pub fn build_project_view_fast(db: &Database, project_id: &str) -> Result<ProjectView, String> {
    let proj = db
        .get_project(project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    let cached = project_probe_cache()
        .lock()
        .ok()
        .and_then(|m| m.get(project_id).cloned());
    let Some(mut hit) = cached else {
        return build_single_project_view(db, project_id);
    };
    hit.delivery.alerts_active = !proj.is_missing
        && proj.project_kind != Some(ProjectKind::General)
        && proj.stage == LifecycleStage::Active;
    let c = db.project_counts_for(&proj.id)?;
    let next_change = db.next_change_for_project(&proj.id)?;
    Ok(ProjectView {
        project: proj,
        health: hit.health,
        delivery: hit.delivery,
        open_change_count: c.open_changes,
        in_progress_change_count: c.in_progress_changes,
        high_priority_count: c.high_priority_changes,
        progress_count: c.progress_entries,
        next_change,
        claude_activity: hit.claude_activity,
        agy_activity: hit.agy_activity,
        codex_activity: hit.codex_activity,
    })
}

pub fn build_single_project_view(db: &Database, project_id: &str) -> Result<ProjectView, String> {
    let mut proj = db
        .get_project(project_id)?
        .ok_or_else(|| "项目不存在".to_string())?;
    let settings = db.get_settings()?;
    let exists = Path::new(&proj.path).is_dir();
    let should_be_missing = !exists;
    if proj.is_missing != should_be_missing {
        let _ = db.set_project_missing(&proj.id, should_be_missing);
        proj.is_missing = should_be_missing;
    }
    if proj.project_kind.is_none() && !proj.is_missing {
        let kind = infer_project_kind(Path::new(&proj.path));
        if db.set_project_kind(&proj.id, kind).is_ok() {
            proj.project_kind = Some(kind);
        }
    }
    let (health, delivery) = probe_project_health_and_delivery(
        &proj,
        settings.stale_threshold_minutes,
        settings.release_keep_versions,
    );
    let c = db.project_counts_for(&proj.id)?;
    let claude_activity: ClaudeActivitySummary = if proj.is_missing {
        ClaudeActivitySummary::default()
    } else {
        claude_config::inspect_project_docs_and_memory(&proj.path).summary
    };
    let agy_activity: AgyActivitySummary = if proj.is_missing {
        AgyActivitySummary::default()
    } else {
        crate::antigravity::build_all_agy_activity_map(settings.include_agy_desktop_sessions)
            .get(&path_key(&proj.path))
            .cloned()
            .unwrap_or_default()
    };
    let codex_activity: CodexActivitySummary = if proj.is_missing {
        CodexActivitySummary::default()
    } else {
        crate::codex::build_all_codex_activity_map()
            .get(&path_key(&proj.path))
            .cloned()
            .unwrap_or_default()
    };
    let next_change = db.next_change_for_project(&proj.id)?;
    let snap = CachedProjectProbe {
        health: health.clone(),
        delivery: delivery.clone(),
        claude_activity: claude_activity.clone(),
        agy_activity: agy_activity.clone(),
        codex_activity: codex_activity.clone(),
    };
    if let Ok(mut cache) = project_probe_cache().lock() {
        cache.insert(proj.id.clone(), snap.clone());
    }
    if let Ok(json) = serde_json::to_string(&snap) {
        let _ = db.upsert_project_probe_snapshots(&[(proj.id.clone(), json)]);
    }
    if let Ok(gc) = git_graph_cache().lock() {
        let pkey = path_key(&proj.path);
        if let Some(entry) = gc.get(&pkey) {
            if let Ok(json) = serde_json::to_string(entry) {
                let _ = db.upsert_git_graph_cache(&[(pkey, entry.fingerprint.clone(), json)]);
            }
        }
    }
    Ok(ProjectView {
        project: proj,
        health,
        delivery,
        open_change_count: c.open_changes,
        in_progress_change_count: c.in_progress_changes,
        high_priority_count: c.high_priority_changes,
        progress_count: c.progress_entries,
        next_change,
        claude_activity,
        agy_activity,
        codex_activity,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn test_ai_init_staleness_rules_and_dirty_doc_guard() {
        // Below thresholds -> fresh
        let (stale, reason) = evaluate_ai_init_staleness(true, true, false, Some(14), Some(19), false);
        assert!(!stale);
        assert!(reason.is_none());

        // Commits >= 15 -> stale
        let (stale, reason) = evaluate_ai_init_staleness(true, true, false, Some(15), Some(3), false);
        assert!(stale);
        assert!(reason.unwrap().contains("15"));

        // Changed files >= 20 -> stale even with few commits
        let (stale, reason) = evaluate_ai_init_staleness(true, true, false, Some(2), Some(20), false);
        assert!(stale);
        assert!(reason.unwrap().contains("20"));

        // Core manifest changed + commits >= 5 -> stale
        let (stale, reason) = evaluate_ai_init_staleness(true, true, false, Some(5), Some(4), true);
        assert!(stale);
        assert!(reason.unwrap().contains("核心清单"));

        // Core manifest changed but commits < 5 -> not yet noisy
        let (stale, _) = evaluate_ai_init_staleness(true, true, false, Some(4), Some(4), true);
        assert!(!stale);

        // Local dirty CLAUDE.md immediately clears staleness
        let (stale, _) = evaluate_ai_init_staleness(true, true, true, Some(50), Some(80), true);
        assert!(!stale);

        // Non-active / archived / general projects never trigger
        let (stale, _) = evaluate_ai_init_staleness(true, false, false, Some(50), Some(80), true);
        assert!(!stale);

        // Porcelain v2 detects dirty CLAUDE.md / AGENTS.md
        let p = parse_porcelain_v2_status(
            "# branch.oid 1234567890abcdef\n# branch.head main\n1 .M N... 100644 100644 100644 aaa bbb CLAUDE.md\n",
        );
        assert!(p.init_doc_dirty);
        let p2 = parse_porcelain_v2_status(
            "# branch.oid 1234567890abcdef\n# branch.head main\n1 .M N... 100644 100644 100644 aaa bbb src/main.rs\n",
        );
        assert!(!p2.init_doc_dirty);
        assert!(is_core_manifest_path("src-tauri/Cargo.toml"));
        assert!(is_core_manifest_path("package.json"));
        assert!(!is_core_manifest_path("src/App.tsx"));
    }

    #[test]
    fn test_infer_project_kind_from_git_and_manifests() {
        let empty = tempdir().unwrap();
        assert_eq!(infer_project_kind(empty.path()), ProjectKind::General);

        let with_git = tempdir().unwrap();
        std::fs::create_dir_all(with_git.path().join(".git")).unwrap();
        assert_eq!(infer_project_kind(with_git.path()), ProjectKind::Dev);

        let with_manifest = tempdir().unwrap();
        std::fs::write(with_manifest.path().join("package.json"), "{}").unwrap();
        assert_eq!(infer_project_kind(with_manifest.path()), ProjectKind::Dev);

        let with_csproj = tempdir().unwrap();
        std::fs::write(with_csproj.path().join("App.csproj"), "<Project />").unwrap();
        assert_eq!(infer_project_kind(with_csproj.path()), ProjectKind::Dev);
    }

    #[test]
    fn test_parse_git_config_remote_url_and_porcelain_v2() {
        let cfg = r#"
[core]
    repositoryformatversion = 0
[remote "upstream"]
    url = https://github.com/other/repo.git
[remote "origin"]
    url = git@github.com:demo/app.git
"#;
        assert_eq!(
            parse_git_config_remote_url(cfg).as_deref(),
            Some("git@github.com:demo/app.git")
        );

        let fallback = "[remote \"fork\"]\n\turl = https://github.com/u/fork.git\n";
        assert_eq!(
            parse_git_config_remote_url(fallback).as_deref(),
            Some("https://github.com/u/fork.git")
        );

        let v2 = "\
# branch.oid 0123456789abcdef
# branch.head feat/perf
# branch.upstream origin/feat/perf
# branch.ab +3 -1
1 .M N... 100644 100644 100644 abc def src/lib.rs
? untracked.txt
";
        let parsed = parse_porcelain_v2_status(v2);
        assert_eq!(parsed.head_commit.as_deref(), Some("01234567"));
        assert_eq!(parsed.branch.as_deref(), Some("feat/perf"));
        assert!(parsed.has_upstream);
        assert_eq!(parsed.ahead_count, 3);
        assert_eq!(parsed.behind_count, 1);
        assert_eq!(parsed.dirty_count, 2);
    }

    #[test]
    fn test_codegraph_staleness_rules() {
        let missing = evaluate_codegraph_status(false, None, Some(1000), 10);
        assert_eq!(missing.state, CodeGraphState::Missing);

        let fresh = evaluate_codegraph_status(true, Some(1000), Some(1500), 10);
        assert_eq!(fresh.state, CodeGraphState::Indexed);
        assert_eq!(fresh.lag_seconds, Some(500));

        let stale = evaluate_codegraph_status(true, Some(1000), Some(1700), 10);
        assert_eq!(stale.state, CodeGraphState::Stale);
        assert_eq!(stale.lag_seconds, Some(700));

        let no_git = evaluate_codegraph_status(true, Some(1000), None, 10);
        assert_eq!(no_git.state, CodeGraphState::IndexedNoGit);
    }

    #[test]
    fn test_ai_init_separates_claude_dir_and_md() {
        let dir = tempdir().unwrap();
        let global_dir = tempdir().unwrap();
        let global_settings = global_dir.path().join("settings.json");

        fs::create_dir(dir.path().join(".claude")).unwrap();
        let st1 = probe_ai_init_with_global(dir.path(), None);
        assert!(!st1.initialized);
        assert!(st1.has_claude_dir);
        assert!(!st1.has_claude_md);

        fs::write(dir.path().join("CLAUDE.md"), "# Guide").unwrap();
        let st2 = probe_ai_init_with_global(dir.path(), None);
        assert!(st2.initialized);
        assert!(st2.has_claude_md);
        assert!(st2.has_claude_dir);
        assert!(!st2.bg_isolation_none);

        // User global fallback when project has no setting
        fs::write(&global_settings, r#"{"worktree":{"bgIsolation":"none"}}"#).unwrap();
        let st_global = probe_ai_init_with_global(dir.path(), Some(&global_settings));
        assert!(st_global.bg_isolation_none);
        assert_eq!(
            st_global.bg_isolation_source.as_deref(),
            Some("~/.claude/settings.json (全局)")
        );

        // settings.json overrides global
        fs::write(
            dir.path().join(".claude").join("settings.json"),
            r#"{"worktree":{"bgIsolation":"none"}}"#,
        )
        .unwrap();
        let st3 = probe_ai_init_with_global(dir.path(), Some(&global_settings));
        assert!(st3.bg_isolation_none);
        assert_eq!(
            st3.bg_isolation_source.as_deref(),
            Some(".claude/settings.json")
        );

        // settings.local.json overrides settings.json
        fs::write(
            dir.path().join(".claude").join("settings.local.json"),
            r#"{"worktree":{"bgIsolation":"worktree"}}"#,
        )
        .unwrap();
        let st4 = probe_ai_init_with_global(dir.path(), Some(&global_settings));
        assert!(!st4.bg_isolation_none);
        assert_eq!(st4.bg_isolation.as_deref(), Some("worktree"));
        assert_eq!(
            st4.bg_isolation_source.as_deref(),
            Some(".claude/settings.local.json")
        );
    }

    #[test]
    fn test_parse_git_branch_header() {
        assert_eq!(
            parse_git_branch_header("## main...origin/main [ahead 1]"),
            Some("main".to_string())
        );
        assert_eq!(
            parse_git_branch_header("## No commits yet on master"),
            Some("master".to_string())
        );
        assert_eq!(
            parse_git_branch_header("## HEAD (no branch)"),
            Some("HEAD (detached)".to_string())
        );
    }

    #[test]
    fn test_scan_preserves_missing_project_and_respects_ignore() {
        let root = tempdir().unwrap();
        let keep_dir = root.path().join("alpha");
        let skip_dir = root.path().join("temp_junk");
        fs::create_dir(&keep_dir).unwrap();
        fs::create_dir(&skip_dir).unwrap();

        let db = Database::open_in_memory().unwrap();
        db.add_scan_root(&root.path().to_string_lossy()).unwrap();

        let first = sync_and_scan_all(&db).unwrap();
        assert_eq!(first.len(), 2);

        // Ignore temp_junk
        let junk = first
            .iter()
            .find(|p| p.project.folder_name == "temp_junk")
            .unwrap();
        db.ignore_project(&junk.project.id, Some("临时目录".to_string()))
            .unwrap();

        // Remove alpha from disk: should remain in DB as is_missing = true
        fs::remove_dir(&keep_dir).unwrap();
        let second = sync_and_scan_all(&db).unwrap();
        assert_eq!(second.len(), 1);
        assert_eq!(second[0].project.folder_name, "alpha");
        assert!(second[0].project.is_missing);
    }

    #[test]
    fn test_parse_github_web_url_and_review_rules() {
        assert_eq!(
            parse_github_web_url("git@github.com:baozi/ai-pm.git").as_deref(),
            Some("https://github.com/baozi/ai-pm")
        );
        assert_eq!(
            parse_github_web_url("https://github.com/baozi/ai-pm.git").as_deref(),
            Some("https://github.com/baozi/ai-pm")
        );
        assert_eq!(parse_github_web_url("https://gitlab.com/a/b.git"), None);

        // No review anchor yet with commits => needs review
        let (need1, _) = evaluate_review_need(3, Some("main"), 0, false, Some(3));
        assert!(need1);
        // Anchored, <5 commits on main => ok
        let (need2, _) = evaluate_review_need(10, Some("main"), 0, true, Some(2));
        assert!(!need2);
        // Anchored, >=5 commits on main => needs review
        let (need3, _) = evaluate_review_need(10, Some("main"), 0, true, Some(5));
        assert!(need3);
        // Feature branch with 1 new commit => needs review
        let (need4, _) = evaluate_review_need(10, Some("feat/ui"), 0, true, Some(1));
        assert!(need4);
    }

    #[test]
    fn test_extract_semver_and_three_source_consistency() {
        assert_eq!(
            extract_semver_from_name("RevenueAudit-v1.1.0-win64.zip").as_deref(),
            Some("1.1.0")
        );
        assert_eq!(
            extract_semver_from_name("底稿未完成助手-0.3.0-安装程序.exe").as_deref(),
            Some("0.3.0")
        );
        // Must ignore date strings like v2021.08.29
        assert_eq!(
            extract_semver_from_name("计算模板 v2021.08.29.xlsx"),
            None
        );
        assert_eq!(extract_semver_from_name("明册抽凭工作台.exe"), None);

        let (ok, msg) = evaluate_version_consistency(Some("v1.1.0"), Some("1.1.0"), Some("1.1.0"));
        assert!(ok);
        assert!(msg.is_none());

        let (ok2, msg2) =
            evaluate_version_consistency(Some("v1.1.0"), Some("1.0.0"), Some("1.1.0"));
        assert!(!ok2);
        assert!(msg2.unwrap().contains("v1.0.0"));
    }

    #[test]
    fn test_partition_release_retention_keeps_newest_n_versions() {
        let make = |name: &str, ver: &str, ts: i64| ReleaseArtifactInfo {
            name: name.to_string(),
            relative_path: format!("release/{name}"),
            full_path: format!("E:\\demo\\release\\{name}"),
            parsed_version: Some(ver.to_string()),
            modified_ts: Some(ts),
            size_bytes: 100,
        };
        let list = vec![
            make("app-v1.3.0.exe", "1.3.0", 400),
            make("app-v1.2.0.exe", "1.2.0", 300),
            make("app-v1.1.0.exe", "1.1.0", 200),
            make("app-v1.0.0.exe", "1.0.0", 100),
            make("app-v1.0.0.zip", "1.0.0", 99),
        ];
        let (all_rel, prunable, ver_count) = partition_release_retention(&list, 3);
        assert_eq!(all_rel.len(), 5);
        assert_eq!(ver_count, 4);
        assert_eq!(prunable.len(), 2);
        assert!(prunable
            .iter()
            .all(|a| a.parsed_version.as_deref() == Some("1.0.0")));
    }

    #[test]
    fn test_persistent_git_graph_and_probe_snapshot_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("perf.db");
        {
            let db = Database::open(&db_path).unwrap();
            let graph = CachedGitGraph {
                fingerprint: "fp-v1".to_string(),
                last_commit_ts: Some(1_733_000_000),
                last_commit_subject: Some("feat: fast".to_string()),
                total_commits: 42,
                latest_tag: Some("v2.11.1".to_string()),
                commits_since_tag: Some(0),
                branch_count: 2,
                merged_branches: vec!["feat/a".to_string()],
                commits_since_review: Some(1),
                init_base_commit: Some("abc1234".to_string()),
                commits_since_init: Some(3),
                changed_files_since_init: Some(4),
                manifest_changed_since_init: false,
            };
            let g_json = serde_json::to_string(&graph).unwrap();
            db.upsert_git_graph_cache(&[("e:\\code\\demo".to_string(), "fp-v1".to_string(), g_json)])
                .unwrap();

            let probe = CachedProjectProbe {
                health: empty_engineering_health(),
                delivery: DeliveryStatus::default(),
                claude_activity: ClaudeActivitySummary::default(),
                agy_activity: AgyActivitySummary::default(),
                codex_activity: CodexActivitySummary::default(),
            };
            let p_json = serde_json::to_string(&probe).unwrap();
            db.upsert_project_probe_snapshots(&[("proj-1".to_string(), p_json)])
                .unwrap();
        }

        // Reopen DB on disk to verify persistence + concurrent read-only WAL connection
        let db2 = Database::open(&db_path).unwrap();
        let loaded_graphs = db2.load_git_graph_cache().unwrap();
        assert_eq!(loaded_graphs.len(), 1);
        let (fp, g_json) = loaded_graphs.get("e:\\code\\demo").unwrap();
        assert_eq!(fp, "fp-v1");
        let parsed_g: CachedGitGraph = serde_json::from_str(g_json).unwrap();
        assert_eq!(parsed_g.total_commits, 42);
        assert_eq!(parsed_g.latest_tag.as_deref(), Some("v2.11.1"));

        let loaded_snaps = db2.load_project_probe_snapshots().unwrap();
        assert_eq!(loaded_snaps.len(), 1);
        let parsed_p: CachedProjectProbe =
            serde_json::from_str(loaded_snaps.get("proj-1").unwrap()).unwrap();
        assert!(!parsed_p.health.git.initialized);
    }

    #[test]
    fn scan_with_progress_emits_phases_and_honors_cancel() {
        let db = Database::open_in_memory().unwrap();
        let phases = Mutex::new(Vec::<String>::new());
        let cancel = AtomicBool::new(false);
        let (views, discovered) = sync_and_scan_all_with_progress(&db, &cancel, &|ev| {
            phases.lock().unwrap().push(ev.phase);
        })
        .unwrap();
        assert!(views.is_empty());
        assert!(discovered.is_empty());
        let recorded = phases.lock().unwrap().clone();
        assert!(recorded.iter().any(|p| p == "discovering"));
        assert!(recorded.iter().any(|p| p == "probing"));
        assert!(recorded.iter().any(|p| p == "saving"));
        assert_eq!(recorded.last().map(String::as_str), Some("done"));

        // Cancelled before start returns SCAN_CANCELLED and emits cancelled phase
        let cancelled_phases = Mutex::new(Vec::<String>::new());
        let pre_cancel = AtomicBool::new(true);
        let err = sync_and_scan_all_with_progress(&db, &pre_cancel, &|ev| {
            cancelled_phases.lock().unwrap().push(ev.phase);
        })
        .unwrap_err();
        assert_eq!(err, SCAN_CANCELLED_ERR);
        assert_eq!(
            cancelled_phases.lock().unwrap().last().map(String::as_str),
            Some("cancelled")
        );
    }

    #[test]
    fn should_probe_in_active_scan_filters_stages_hidden_and_newly_discovered() {
        let db = Database::open_in_memory().unwrap();
        let dir = tempdir().unwrap();
        let active_dir = dir.path().join("p-active");
        let inbox_dir = dir.path().join("p-inbox");
        let standby_dir = dir.path().join("p-standby");
        let arch_dir = dir.path().join("p-arch");
        fs::create_dir_all(&active_dir).unwrap();
        fs::create_dir_all(&inbox_dir).unwrap();
        fs::create_dir_all(&standby_dir).unwrap();
        fs::create_dir_all(&arch_dir).unwrap();

        let created = db
            .upsert_discovered_projects_with_stage(&[
                (active_dir.to_string_lossy().to_string(), LifecycleStage::Active),
                (inbox_dir.to_string_lossy().to_string(), LifecycleStage::Inbox),
                (standby_dir.to_string_lossy().to_string(), LifecycleStage::Standby),
                (arch_dir.to_string_lossy().to_string(), LifecycleStage::Archived),
            ])
            .unwrap();
        let empty = HashSet::new();
        assert!(should_probe_in_active_scan(&created[0], &empty));
        assert!(!should_probe_in_active_scan(&created[1], &empty));
        assert!(!should_probe_in_active_scan(&created[2], &empty));
        assert!(!should_probe_in_active_scan(&created[3], &empty));

        let mut hidden_active = created[0].clone();
        hidden_active.is_hidden = true;
        assert!(!should_probe_in_active_scan(&hidden_active, &empty));

        let mut newly = HashSet::new();
        newly.insert(created[3].id.clone());
        assert!(should_probe_in_active_scan(&created[3], &newly));
    }

    #[test]
    fn sync_and_scan_active_probes_only_active_and_reuses_archived_snapshot() {
        let db = Database::open_in_memory().unwrap();
        let dir = tempdir().unwrap();
        let active_dir = dir.path().join("active-proj");
        let archived_dir = dir.path().join("archived-proj");
        fs::create_dir_all(&active_dir).unwrap();
        fs::create_dir_all(&archived_dir).unwrap();
        fs::write(active_dir.join("CLAUDE.md"), "# Active").unwrap();
        fs::write(archived_dir.join("CLAUDE.md"), "# Archived").unwrap();

        let created = db
            .upsert_discovered_projects_with_stage(&[
                (active_dir.to_string_lossy().to_string(), LifecycleStage::Active),
                (archived_dir.to_string_lossy().to_string(), LifecycleStage::Archived),
            ])
            .unwrap();
        let active_id = created[0].id.clone();
        let archived_id = created[1].id.clone();

        // Seed sentinel snapshot for archived project in both memory cache & SQLite
        let sentinel_ts = "2025-01-01T00:00:00Z".to_string();
        let mut sentinel_health = empty_engineering_health();
        sentinel_health.checked_at = sentinel_ts.clone();
        let sentinel_snap = CachedProjectProbe {
            health: sentinel_health,
            delivery: DeliveryStatus::default(),
            claude_activity: ClaudeActivitySummary::default(),
            agy_activity: AgyActivitySummary::default(),
            codex_activity: CodexActivitySummary::default(),
        };
        if let Ok(mut cache) = project_probe_cache().lock() {
            cache.insert(archived_id.clone(), sentinel_snap.clone());
        }
        let sentinel_json = serde_json::to_string(&sentinel_snap).unwrap();
        db.upsert_project_probe_snapshots(&[(archived_id.clone(), sentinel_json)])
            .unwrap();

        let (views, discovered) = sync_and_scan_active(&db, false).unwrap();
        assert!(discovered.is_empty());
        assert_eq!(views.len(), 2);

        let active_view = views.iter().find(|v| v.project.id == active_id).unwrap();
        let archived_view = views.iter().find(|v| v.project.id == archived_id).unwrap();
        assert!(
            active_view.health.ai_init.initialized,
            "active project should be freshly probed"
        );
        assert_ne!(active_view.health.checked_at, "");
        assert_eq!(
            archived_view.health.checked_at, sentinel_ts,
            "archived project must reuse cached snapshot without re-probing"
        );

        // On-demand single-project refresh DOES probe archived project and persists to SQLite
        let refreshed_archived = build_single_project_view(&db, &archived_id).unwrap();
        assert!(refreshed_archived.health.ai_init.initialized);
        assert_ne!(refreshed_archived.health.checked_at, sentinel_ts);
        let persisted = db.load_project_probe_snapshots().unwrap();
        let persisted_archived: CachedProjectProbe =
            serde_json::from_str(persisted.get(&archived_id).unwrap()).unwrap();
        assert_eq!(
            persisted_archived.health.checked_at,
            refreshed_archived.health.checked_at
        );
    }

    #[test]
    #[ignore]
    fn bench_real_local_performance() {
        use std::time::Instant;
        let repo = std::env::var("AI_PM_BENCH_REPO")
            .unwrap_or_else(|_| env!("CARGO_MANIFEST_DIR").to_string());
        // 1. Benchmark T3 FTS5 search
        let t0 = Instant::now();
        let hits = crate::t3code::search_t3_messages(None, "项目管理器", None, 40).unwrap_or_default();
        let t3_search_ms = t0.elapsed().as_secs_f64() * 1000.0;
        eprintln!("[BENCH] search_t3_messages('项目管理器'): {:.2} ms ({} hits)", t3_search_ms, hits.len());

        // 2. Benchmark T3 SQLite direct project thread list
        let t1 = Instant::now();
        let threads = crate::t3code::list_t3_project_threads(None, &repo).unwrap_or_default();
        let t3_threads_ms = t1.elapsed().as_secs_f64() * 1000.0;
        eprintln!("[BENCH] list_t3_project_threads(sqlite): {:.2} ms ({} threads)", t3_threads_ms, threads.len());

        // 3. Benchmark Agent Stealth cold vs warm (mtime cache + single-pass sessions)
        if let Ok(paths) = crate::agent_stealth::StealthPaths::default_user() {
            let t2 = Instant::now();
            let ov1 = crate::agent_stealth::inspect_agent_stealth_state_at(&paths).unwrap();
            let stealth_cold_ms = t2.elapsed().as_secs_f64() * 1000.0;
            let t3 = Instant::now();
            let ov2 = crate::agent_stealth::inspect_agent_stealth_state_at(&paths).unwrap();
            let stealth_warm_ms = t3.elapsed().as_secs_f64() * 1000.0;
            eprintln!(
                "[BENCH] inspect_agent_stealth_state_at: cold={:.2} ms, warm(mtime-cached)={:.2} ms ({} visible, {} hidden)",
                stealth_cold_ms,
                stealth_warm_ms,
                ov1.visible_agents.len(),
                ov2.hidden_agents.len()
            );
        }

        // 4. Benchmark Antigravity sessions cold vs warm (WAL mtime cache)
        let t4 = Instant::now();
        let agy1 = crate::antigravity::list_agy_sessions(false);
        let agy_cold_ms = t4.elapsed().as_secs_f64() * 1000.0;
        let t5 = Instant::now();
        let agy2 = crate::antigravity::list_agy_sessions(false);
        let agy_warm_ms = t5.elapsed().as_secs_f64() * 1000.0;
        eprintln!(
            "[BENCH] list_agy_sessions(cli): cold={:.2} ms, warm(wal-cached)={:.2} ms ({} -> {} sessions)",
            agy_cold_ms,
            agy_warm_ms,
            agy1.len(),
            agy2.len()
        );

        // 5. Benchmark inspect_git_workflow parallelized
        let t6 = Instant::now();
        let wf = crate::git_ops::inspect_git_workflow(&repo).unwrap();
        let git_wf_ms = t6.elapsed().as_secs_f64() * 1000.0;
        eprintln!(
            "[BENCH] inspect_git_workflow(parallel): {:.2} ms (branch={:?}, commits={})",
            git_wf_ms,
            wf.current_branch,
            wf.recent_commits.len()
        );
    }
}
