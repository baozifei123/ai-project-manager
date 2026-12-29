//! Unified automatic project discovery across `scan_roots` and all four AI engines
//! (Claude Code, T3 Code, Codex CLI, Antigravity).
//!
//! Design invariants:
//! - Respects `settings.enabled_ai_engines` and `settings.auto_discover_projects` (default `true`).
//! - Session-sourced auto-ingestion uses a 14-day lookback window to prevent flooding with
//!   stale historical scratch directories; older sessions remain accessible in manual fallback.
//! - Noise filtering excludes drive roots, user home, generic container roots (`Desktop`/`桌面`,
//!   `Downloads`, `Documents`, `Temp`, `AppData`), hidden directories, engine config/worktree
//!   subtrees, linked git worktrees, `scan_roots` themselves, and `ignored_directories`.
//! - Sessions launched inside a Git repository subdirectory roll up to the Git repo root.
//! - Non-Git concrete business/document folders outside the noise blacklist are allowed.
//! - Side effects are strictly limited to SQLite `projects` insert + optional quiet directory
//!   trust (`auto_trust_managed_projects`); NEVER mutates external T3/Claude session state.

use crate::db::Database;
use crate::models::{
    normalize_display_path, path_key, AutoDiscoveredProject, DiscoveryCandidateItem,
    DiscoverySkipItem, LifecycleStage, ProjectDiscoveryReport, ProjectRecord,
};
use chrono::Utc;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const SESSION_DISCOVERY_LOOKBACK_DAYS: u32 = 14;
const SESSION_DISCOVERY_LOOKBACK_SECS: i64 = (SESSION_DISCOVERY_LOOKBACK_DAYS as i64) * 86_400;

static ROOT_CHANGES: OnceLock<std::sync::mpsc::Sender<notify::Result<notify::Event>>> = OnceLock::new();

fn discovery_op_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// Signal the background discovery watcher to refresh its watched `scan_roots` set.
pub fn notify_scan_roots_changed() {
    if let Some(tx) = ROOT_CHANGES.get() { let _ = tx.send(Ok(notify::Event::default())); }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum GitRollupOutcome {
    NotGit,
    RepoRoot(PathBuf),
    InsideLinkedWorktree,
}

#[derive(Debug, Clone)]
pub(crate) struct RawDiscoveryObservation {
    pub raw_path: String,
    pub source: String, // "scan_root" | "claude" | "t3" | "codex" | "agy"
    pub last_active_ts: Option<i64>,
    pub session_count: usize,
    pub live_count: usize,
    pub is_t3_archived: bool,
}

#[derive(Debug, Clone)]
struct MergedCandidate {
    path: String,
    sources: BTreeSet<String>,
    from_scan_root: bool,
    from_non_archived_session: bool,
    from_t3_archived: bool,
    last_active_ts: Option<i64>,
    session_count: usize,
    live_count: usize,
    rolled_up_from: Option<String>,
}

fn is_prefix_or_same(key: &str, base: &str) -> bool {
    if key.is_empty() || base.is_empty() {
        return false;
    }
    if key == base {
        return true;
    }
    if base.ends_with('\\') {
        key.starts_with(base)
    } else {
        key.len() > base.len()
            && key.starts_with(base)
            && key.as_bytes().get(base.len()) == Some(&b'\\')
    }
}

fn is_strict_child(key: &str, base: &str) -> bool {
    key != base && is_prefix_or_same(key, base)
}

fn is_generic_container_leaf(leaf_lower: &str) -> bool {
    matches!(
        leaf_lower,
        "desktop"
            | "桌面"
            | "downloads"
            | "下载"
            | "documents"
            | "文档"
            | "my documents"
            | "pictures"
            | "图片"
            | "videos"
            | "视频"
            | "music"
            | "音乐"
            | "onedrive"
            | "contacts"
            | "favorites"
            | "links"
            | "saved games"
            | "searches"
            | "3d objects"
            | "temp"
            | "tmp"
    )
}

fn is_os_system_root_leaf(leaf_lower: &str) -> bool {
    matches!(
        leaf_lower,
        "windows"
            | "program files"
            | "program files (x86)"
            | "programdata"
            | "$recycle.bin"
            | "system volume information"
            | "recovery"
            | "perflogs"
            | "temp"
            | "tmp"
            | "users"
    )
}

/// Find the deepest already-managed project path that strictly contains `candidate_key`.
pub(crate) fn find_managed_ancestor(
    candidate_key: &str,
    managed_map: &HashMap<String, String>,
) -> Option<String> {
    let mut best: Option<(&String, &String)> = None;
    for (pk, orig) in managed_map {
        if pk.is_empty() || !is_strict_child(candidate_key, pk) {
            continue;
        }
        if best.is_none_or(|(best_k, _)| pk.len() > best_k.len()) {
            best = Some((pk, orig));
        }
    }
    best.map(|(_, orig)| orig.clone())
}

/// Walk up from `path` looking for a `.git` root.
/// - Standard `.git` directory -> `RepoRoot(ancestor)`.
/// - Linked git worktree (`.git` file pointing to `.git/worktrees/*`) -> `InsideLinkedWorktree`.
/// - Submodule `.git` file (not a linked worktree) -> `RepoRoot(ancestor)`.
/// - No `.git` found before drive root / user home -> `NotGit`.
pub(crate) fn resolve_git_root_or_worktree(path: &Path, home: Option<&Path>) -> GitRollupOutcome {
    let home_key = home
        .map(|h| path_key(&h.to_string_lossy()))
        .unwrap_or_default();
    let mut cur = Some(path);
    let mut depth = 0usize;
    while let Some(dir) = cur {
        if depth > 24 || dir.parent().is_none() {
            break;
        }
        let dk = path_key(&dir.to_string_lossy());
        if !home_key.is_empty() && dk == home_key {
            break;
        }
        let dot_git = dir.join(".git");
        if dot_git.is_dir() {
            return GitRollupOutcome::RepoRoot(dir.to_path_buf());
        }
        if dot_git.is_file() {
            if crate::project_dirs::skip_discovery(dir) {
                return GitRollupOutcome::InsideLinkedWorktree;
            }
            return GitRollupOutcome::RepoRoot(dir.to_path_buf());
        }
        cur = dir.parent();
        depth += 1;
    }
    GitRollupOutcome::NotGit
}

/// Build the list of OS/engine subtrees whose contents must never be auto-ingested.
pub(crate) fn build_excluded_subtrees(
    home: Option<&Path>,
    t3_home: Option<&Path>,
    codex_home: Option<&Path>,
    temp_dir: Option<&Path>,
) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push_path = |p: &Path| {
        let k = path_key(&p.to_string_lossy());
        if !k.is_empty() && !out.contains(&k) {
            out.push(k);
        }
    };

    if let Some(h) = home {
        for sub in [
            ".claude",
            ".codex",
            ".gemini",
            ".t3",
            ".config",
            ".cache",
            ".local",
            ".cc-switch",
            "AppData",
        ] {
            push_path(&h.join(sub));
        }
        // Codex Desktop auto-generated scratch chat directories (`~/Documents/Codex/YYYY-MM-DD/<slug>`)
        push_path(&h.join("Documents").join("Codex"));
        // Orca-managed linked worktree root (`~/orca/workspaces/<repo>/<wt>`)
        push_path(&h.join("orca").join("workspaces"));
    }
    if let Some(t3) = t3_home {
        push_path(&t3.join("worktrees"));
        push_path(t3);
    }
    if let Some(ch) = codex_home {
        push_path(ch);
    }
    if let Some(tmp) = temp_dir {
        push_path(tmp);
    }
    for fixed in [
        "C:\\Windows",
        "C:\\Program Files",
        "C:\\Program Files (x86)",
        "C:\\ProgramData",
        "C:\\Temp",
        "C:\\$Recycle.Bin",
        "C:\\System Volume Information",
        "/tmp",
        "/var",
        "/usr",
        "/etc",
    ] {
        let k = path_key(fixed);
        if !k.is_empty() && !out.contains(&k) {
            out.push(k);
        }
    }
    out
}

/// Match entire components, including redirected Documents and non-default home drives.
pub fn is_engine_scratch_path(path: &str) -> bool {
    let key = format!("{}\\", path_key(path));
    [
        r"\.orca\bots\",
        r"\documents\codex\",
        r"\orca\workspaces\",
        r"\appdata\roaming\orca\chat-scratch\",
        r"\appdata\roaming\orca\agy-sessions\",
    ]
    .iter()
    .any(|part| key.contains(part))
}

#[test]
fn rejects_redirected_and_runtime_paths_only_at_boundaries() {
    for path in [
        r"D:\OneDrive\Documents\Codex\project",
        r"Z:\.orca\bots",
        r"Z:\.orca\bots\x",
        r"C:\AppData\Roaming\Orca\chat-scratch",
        r"C:\AppData\Roaming\Orca\agy-sessions\a",
        r"D:\orca\workspaces\x",
    ] {
        assert!(is_engine_scratch_path(path));
    }
    assert!(!is_engine_scratch_path(r"D:\Documents\CodexTools"));
}

/// Check whether `path` should be excluded as a noise, system, hidden, container, or worktree path.
pub(crate) fn check_noise_or_container_path(
    path: &Path,
    home: Option<&Path>,
    scan_root_keys: &HashSet<String>,
    excluded_subtrees: &[String],
    check_fs: bool,
) -> Option<&'static str> {
    if check_fs && !path.is_dir() {
        return Some("missing_on_disk");
    }
    let norm = normalize_display_path(&path.to_string_lossy());
    let key = path_key(&norm);
    if key.is_empty() {
        return Some("empty_path");
    }
    // Drive root (`c:\`, `e:\`) or POSIX root (`/`)
    if path.parent().is_none() || (key.len() == 3 && key.ends_with(":\\")) || key == "\\" {
        return Some("drive_or_fs_root");
    }
    if scan_root_keys.contains(&key) {
        return Some("scan_root_itself");
    }
    let leaf = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .trim();
    if leaf.starts_with('.') {
        return Some("hidden_dir");
    }
    let leaf_lower = leaf.to_lowercase();

    for sub in excluded_subtrees {
        if is_prefix_or_same(&key, sub) {
            return Some("system_or_engine_dir");
        }
    }

    if let Some(h) = home {
        let home_key = path_key(&h.to_string_lossy());
        if !home_key.is_empty() {
            if key == home_key {
                return Some("user_home");
            }
            if let Some(parent) = path.parent() {
                if path_key(&parent.to_string_lossy()) == home_key
                    && is_generic_container_leaf(&leaf_lower)
                {
                    return Some("generic_container_root");
                }
            }
        }
    }

    // Immediate child of a drive root (e.g. `E:\桌面`, `D:\Desktop`, `D:\Temp`, `C:\Users`)
    if let Some(parent) = path.parent() {
        let parent_key = path_key(&parent.to_string_lossy());
        let parent_is_drive_root =
            parent.parent().is_none() || (parent_key.len() == 3 && parent_key.ends_with(":\\"));
        if parent_is_drive_root
            && (is_generic_container_leaf(&leaf_lower) || is_os_system_root_leaf(&leaf_lower))
        {
            return Some("generic_container_root");
        }
    }

    // Reject deep system dirs on any drive letter (`X:\Windows\...`, `X:\$Recycle.Bin\...`)
    if key.contains("\\$recycle.bin")
        || key.contains("\\system volume information")
        || key.contains("\\appdata\\local\\temp")
        || key.contains("\\.t3\\worktrees")
        || is_engine_scratch_path(&key)
    {
        return Some("system_or_engine_dir");
    }

    if check_fs && crate::project_dirs::skip_discovery(path) {
        return Some("worktree_or_cache");
    }

    None
}

fn parse_iso_to_epoch_secs(iso: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|dt| dt.timestamp())
}

fn enabled_engine_set(enabled: &[String]) -> HashSet<String> {
    enabled
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect()
}

/// Collect raw session observations from all enabled AI engines.
fn collect_engine_session_observations(
    db: &Database,
    managed_projects: &[ProjectRecord],
    enabled_engines: &HashSet<String>,
    include_agy_desktop: bool,
    t3_home_override: Option<&str>,
) -> Vec<RawDiscoveryObservation> {
    let mut obs: Vec<RawDiscoveryObservation> = Vec::new();

    // 1. Claude Code (projects store + ~/.claude.json + Agent Stealth view)
    if enabled_engines.contains("claude") {
        let mut by_key: HashMap<String, RawDiscoveryObservation> = HashMap::new();
        for item in crate::claude_config::list_claude_session_dir_summaries() {
            let k = path_key(&item.raw_path);
            if k.is_empty() {
                continue;
            }
            let entry = by_key.entry(k).or_insert_with(|| RawDiscoveryObservation {
                raw_path: item.raw_path.clone(),
                source: "claude".to_string(),
                last_active_ts: None,
                session_count: 0,
                live_count: 0,
                is_t3_archived: false,
            });
            entry.session_count += item.session_count.max(1);
            if let Some(ts) = item.last_active_ts {
                if entry.last_active_ts.is_none_or(|cur| ts > cur) {
                    entry.last_active_ts = Some(ts);
                }
            }
        }
        if let Ok(ov) = crate::agent_stealth::inspect_agent_stealth_state() {
            for a in ov.visible_agents {
                let Some(cwd) = a.cwd else { continue };
                let k = path_key(&cwd);
                if k.is_empty() {
                    continue;
                }
                let ts = a
                    .updated_at
                    .as_deref()
                    .and_then(parse_iso_to_epoch_secs)
                    .or_else(|| a.created_at.as_deref().and_then(parse_iso_to_epoch_secs));
                let entry = by_key.entry(k).or_insert_with(|| RawDiscoveryObservation {
                    raw_path: cwd.clone(),
                    source: "claude".to_string(),
                    last_active_ts: None,
                    session_count: 0,
                    live_count: 0,
                    is_t3_archived: false,
                });
                entry.session_count += 1;
                if a.is_live {
                    entry.live_count += 1;
                }
                if let Some(t) = ts {
                    if entry.last_active_ts.is_none_or(|cur| t > cur) {
                        entry.last_active_ts = Some(t);
                    }
                }
            }
        }
        obs.extend(by_key.into_values());
    }

    // 2. T3 Code (statev2.sqlite overview)
    if enabled_engines.contains("t3") {
        if let Ok(ov) = crate::t3code::get_t3_overview(t3_home_override, managed_projects) {
            let mut latest_ts_by_proj: HashMap<String, i64> = HashMap::new();
            for t in &ov.threads {
                if let Some(ts) = parse_iso_to_epoch_secs(&t.updated_at) {
                    let cur = latest_ts_by_proj.entry(t.project_id.clone()).or_insert(ts);
                    if ts > *cur {
                        *cur = ts;
                    }
                }
            }
            for tp in &ov.projects {
                let total_threads = tp.active_thread_count + tp.archived_thread_count;
                if total_threads == 0 && !tp.is_archived {
                    continue;
                }
                let ts = latest_ts_by_proj
                    .get(&tp.project_id)
                    .copied()
                    .or_else(|| parse_iso_to_epoch_secs(&tp.updated_at))
                    .or_else(|| parse_iso_to_epoch_secs(&tp.created_at));
                obs.push(RawDiscoveryObservation {
                    raw_path: tp.workspace_root.clone(),
                    source: "t3".to_string(),
                    last_active_ts: ts,
                    session_count: total_threads.max(tp.thread_count),
                    live_count: tp.running_thread_count,
                    is_t3_archived: tp.is_archived,
                });
            }
        }
    }

    // 3. Codex CLI (state_*.sqlite / JSONL active sessions)
    if enabled_engines.contains("codex") {
        if let Ok(sessions) = crate::codex::list_codex_sessions(false) {
            let mut by_key: HashMap<String, RawDiscoveryObservation> = HashMap::new();
            for s in sessions {
                let Some(cwd) = s.cwd else { continue };
                let k = path_key(&cwd);
                if k.is_empty() {
                    continue;
                }
                let entry = by_key.entry(k).or_insert_with(|| RawDiscoveryObservation {
                    raw_path: cwd.clone(),
                    source: "codex".to_string(),
                    last_active_ts: None,
                    session_count: 0,
                    live_count: 0,
                    is_t3_archived: false,
                });
                entry.session_count += 1;
                if let Some(ts) = s.updated_ts {
                    if entry.last_active_ts.is_none_or(|cur| ts > cur) {
                        entry.last_active_ts = Some(ts);
                    }
                }
            }
            obs.extend(by_key.into_values());
        }
    }

    // 4. Antigravity / AGY (conversation_summaries.db)
    if enabled_engines.contains("agy") {
        if let Some(home) = dirs::home_dir() {
            let sessions = crate::antigravity::list_agy_sessions_at(&home, include_agy_desktop);
            let mut by_key: HashMap<String, RawDiscoveryObservation> = HashMap::new();
            for s in sessions {
                for ws in &s.workspaces {
                    let k = path_key(ws);
                    if k.is_empty() {
                        continue;
                    }
                    let entry = by_key.entry(k).or_insert_with(|| RawDiscoveryObservation {
                        raw_path: ws.clone(),
                        source: "agy".to_string(),
                        last_active_ts: None,
                        session_count: 0,
                        live_count: 0,
                        is_t3_archived: false,
                    });
                    entry.session_count += 1;
                    if s.is_live {
                        entry.live_count += 1;
                    }
                    if let Some(ts) = s.updated_ts {
                        if entry.last_active_ts.is_none_or(|cur| ts > cur) {
                            entry.last_active_ts = Some(ts);
                        }
                    }
                }
            }
            obs.extend(by_key.into_values());
        }
    }

    let _ = db; // reserved if future engine lookups consult DB settings
    obs
}

type ScanDirCallback<'a> = &'a (dyn Fn(usize, &str) + Sync);
type DiscoveryProgressCallback<'a> = &'a (dyn Fn(usize, Option<&str>, usize) + Sync);

fn collect_scan_root_observations_with_progress(
    db: &Database,
    cancel: Option<&AtomicBool>,
    on_dir: Option<ScanDirCallback<'_>>,
) -> Result<(Vec<RawDiscoveryObservation>, HashSet<String>, bool), String> {
    let roots = db.list_scan_roots()?;
    let mut root_keys: HashSet<String> = HashSet::new();
    let mut obs: Vec<RawDiscoveryObservation> = Vec::new();
    let mut scanned_dirs: usize = 0;
    for root in roots.iter().filter(|r| r.enabled) {
        if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
            return Ok((obs, root_keys, true));
        }
        let rk = path_key(&root.path);
        if !rk.is_empty() {
            root_keys.insert(rk);
        }
        let root_path = Path::new(&root.path);
        if !root_path.is_dir() {
            continue;
        }
        if let Some(cb) = on_dir {
            cb(scanned_dirs, &root.path);
        }
        let Ok(entries) = fs::read_dir(root_path) else {
            continue;
        };
        for entry in entries.flatten() {
            if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
                return Ok((obs, root_keys, true));
            }
            let p = entry.path();
            if !p.is_dir() {
                continue;
            }
            let Some(name) = p.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            if name.starts_with('.') {
                continue;
            }
            let path_str = p.to_string_lossy().to_string();
            scanned_dirs += 1;
            if let Some(cb) = on_dir {
                if scanned_dirs <= 8 || scanned_dirs.is_multiple_of(3) {
                    cb(scanned_dirs, &path_str);
                }
            }
            obs.push(RawDiscoveryObservation {
                raw_path: path_str,
                source: "scan_root".to_string(),
                last_active_ts: None,
                session_count: 0,
                live_count: 0,
                is_t3_archived: false,
            });
        }
    }
    Ok((obs, root_keys, false))
}

#[derive(Debug)]
pub(crate) struct EvaluationInput<'a> {
    pub observations: Vec<RawDiscoveryObservation>,
    pub managed_paths: &'a [String],
    pub ignored_paths: &'a [String],
    pub scan_root_keys: &'a HashSet<String>,
    pub excluded_subtrees: &'a [String],
    pub home: Option<&'a Path>,
    pub auto_discover_enabled: bool,
    pub now_ts: i64,
    pub check_fs: bool,
}

#[derive(Debug)]
pub(crate) struct EvaluationOutput {
    pub accepted: Vec<DiscoveryCandidateItem>,
    pub skipped: Vec<DiscoverySkipItem>,
}

/// Pure deterministic evaluator for discovery candidates (shared by production & unit tests).
pub(crate) fn evaluate_discovery_candidates(input: EvaluationInput<'_>) -> EvaluationOutput {
    let mut managed_map: HashMap<String, String> = input
        .managed_paths
        .iter()
        .map(|p| (path_key(p), normalize_display_path(p)))
        .collect();
    let ignored_keys: HashSet<String> = input.ignored_paths.iter().map(|p| path_key(p)).collect();
    let cutoff = input.now_ts - SESSION_DISCOVERY_LOOKBACK_SECS;

    let mut merged: BTreeMap<String, MergedCandidate> = BTreeMap::new();
    let mut pre_skipped: Vec<DiscoverySkipItem> = Vec::new();

    for ob in input.observations {
        let raw_norm = normalize_display_path(&ob.raw_path);
        if raw_norm.is_empty() {
            continue;
        }
        // Before Git rollup: a nested scratch folder must not promote its enclosing repo.
        if is_engine_scratch_path(&raw_norm) {
            pre_skipped.push(DiscoverySkipItem {
                path: raw_norm,
                sources: vec![ob.source],
                reason: "system_or_engine_dir".into(),
            });
            continue;
        }
        let is_scan_root = ob.source == "scan_root";
        let mut canonical = raw_norm.clone();
        let mut rolled_up_from: Option<String> = None;

        if !is_scan_root && input.check_fs {
            let p = Path::new(&raw_norm);
            if !p.is_dir() {
                pre_skipped.push(DiscoverySkipItem {
                    path: raw_norm,
                    sources: vec![ob.source],
                    reason: "missing_on_disk".to_string(),
                });
                continue;
            }
            match resolve_git_root_or_worktree(p, input.home) {
                GitRollupOutcome::InsideLinkedWorktree => {
                    pre_skipped.push(DiscoverySkipItem {
                        path: raw_norm,
                        sources: vec![ob.source],
                        reason: "worktree_or_cache".to_string(),
                    });
                    continue;
                }
                GitRollupOutcome::RepoRoot(repo_root) => {
                    let root_norm = normalize_display_path(&repo_root.to_string_lossy());
                    if path_key(&root_norm) != path_key(&raw_norm) {
                        rolled_up_from = Some(raw_norm.clone());
                        canonical = root_norm;
                    }
                }
                GitRollupOutcome::NotGit => {}
            }
        }

        let key = path_key(&canonical);
        if key.is_empty() {
            continue;
        }

        let entry = merged.entry(key).or_insert_with(|| MergedCandidate {
            path: canonical.clone(),
            sources: BTreeSet::new(),
            from_scan_root: false,
            from_non_archived_session: false,
            from_t3_archived: false,
            last_active_ts: None,
            session_count: 0,
            live_count: 0,
            rolled_up_from: None,
        });
        entry.sources.insert(ob.source.clone());
        if is_scan_root {
            entry.from_scan_root = true;
        } else if ob.is_t3_archived {
            entry.from_t3_archived = true;
        } else {
            entry.from_non_archived_session = true;
        }
        entry.session_count += ob.session_count;
        entry.live_count += ob.live_count;
        if let Some(ts) = ob.last_active_ts {
            if entry.last_active_ts.is_none_or(|cur| ts > cur) {
                entry.last_active_ts = Some(ts);
            }
        }
        if entry.rolled_up_from.is_none() && rolled_up_from.is_some() {
            entry.rolled_up_from = rolled_up_from;
        }
    }

    // Evaluate shorter paths first so if both `E:\foo` and `E:\foo\sub` appear in the same batch,
    // `E:\foo` is accepted first and `E:\foo\sub` is cleanly skipped as `inside_managed_project`.
    let mut ordered: Vec<(String, MergedCandidate)> = merged.into_iter().collect();
    ordered.sort_by(|a, b| a.0.len().cmp(&b.0.len()).then_with(|| a.0.cmp(&b.0)));

    let mut accepted: Vec<DiscoveryCandidateItem> = Vec::new();
    let mut skipped: Vec<DiscoverySkipItem> = pre_skipped;

    for (key, cand) in ordered {
        let sources_vec: Vec<String> = cand.sources.iter().cloned().collect();
        if managed_map.contains_key(&key) {
            continue;
        }
        if ignored_keys.contains(&key) {
            skipped.push(DiscoverySkipItem {
                path: cand.path,
                sources: sources_vec,
                reason: "ignored".to_string(),
            });
            continue;
        }
        if cand.from_scan_root {
            if input.check_fs {
                let p = Path::new(&cand.path);
                if !p.is_dir() {
                    skipped.push(DiscoverySkipItem {
                        path: cand.path,
                        sources: sources_vec,
                        reason: "missing_on_disk".to_string(),
                    });
                    continue;
                }
                if crate::project_dirs::skip_discovery(p) {
                    skipped.push(DiscoverySkipItem {
                        path: cand.path,
                        sources: sources_vec,
                        reason: "worktree_or_cache".to_string(),
                    });
                    continue;
                }
            }
        } else if let Some(reason) = check_noise_or_container_path(
            Path::new(&cand.path),
            input.home,
            input.scan_root_keys,
            input.excluded_subtrees,
            input.check_fs,
        ) {
            skipped.push(DiscoverySkipItem {
                path: cand.path,
                sources: sources_vec,
                reason: reason.to_string(),
            });
            continue;
        }
        if find_managed_ancestor(&key, &managed_map).is_some() {
            skipped.push(DiscoverySkipItem {
                path: cand.path,
                sources: sources_vec,
                reason: "inside_managed_project".to_string(),
            });
            continue;
        }

        let has_recent_session = cand.from_non_archived_session
            && (cand.live_count > 0 || cand.last_active_ts.is_some_and(|ts| ts >= cutoff));

        if !cand.from_scan_root {
            if !input.auto_discover_enabled {
                skipped.push(DiscoverySkipItem {
                    path: cand.path,
                    sources: sources_vec,
                    reason: "auto_discover_disabled".to_string(),
                });
                continue;
            }
            if !cand.from_non_archived_session && cand.from_t3_archived {
                skipped.push(DiscoverySkipItem {
                    path: cand.path,
                    sources: sources_vec,
                    reason: "t3_archived".to_string(),
                });
                continue;
            }
            if !has_recent_session {
                skipped.push(DiscoverySkipItem {
                    path: cand.path,
                    sources: sources_vec,
                    reason: "stale_over_14d".to_string(),
                });
                continue;
            }
        }

        let initial_stage = if input.auto_discover_enabled && has_recent_session {
            LifecycleStage::Active
        } else {
            LifecycleStage::Inbox
        };

        let folder_name = Path::new(&cand.path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&cand.path)
            .to_string();

        managed_map.insert(key, cand.path.clone());
        accepted.push(DiscoveryCandidateItem {
            path: cand.path,
            folder_name,
            sources: sources_vec,
            initial_stage,
            last_active_ts: cand.last_active_ts,
            session_count: cand.session_count,
            live_count: cand.live_count,
            rolled_up_from: cand.rolled_up_from,
            managed_parent: None,
            is_user_home: false,
        });
    }

    EvaluationOutput { accepted, skipped }
}

/// Run unified project discovery across `scan_roots` and all enabled AI engines.
/// When `dry_run` is false, newly accepted projects are inserted into SQLite in a single
/// transaction and optionally auto-trusted (if `auto_trust_managed_projects` is enabled).
pub fn discover_and_ingest_projects(
    db: &Database,
    dry_run: bool,
    now_ts: Option<i64>,
) -> Result<ProjectDiscoveryReport, String> {
    discover_and_ingest_projects_with_progress(db, dry_run, now_ts, None, None)
}

/// Discovery variant with optional cooperative cancellation and directory-level progress callback
/// `on_progress(scanned_dirs, current_path, newly_discovered)`.
pub fn discover_and_ingest_projects_with_progress(
    db: &Database,
    dry_run: bool,
    now_ts: Option<i64>,
    cancel: Option<&AtomicBool>,
    on_progress: Option<DiscoveryProgressCallback<'_>>,
) -> Result<ProjectDiscoveryReport, String> {
    discover(db, dry_run, now_ts, cancel, on_progress, None)
}

fn discover(
    db: &Database, dry_run: bool, now_ts: Option<i64>, cancel: Option<&AtomicBool>,
    on_progress: Option<DiscoveryProgressCallback<'_>>, delta: Option<&HashSet<PathBuf>>,
) -> Result<ProjectDiscoveryReport, String> {
    let _guard = discovery_op_lock().lock().unwrap_or_else(|e| e.into_inner());
    let settings = db.get_settings()?;
    if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
        return Err(crate::scanner::SCAN_CANCELLED_ERR.to_string());
    }
    let enabled_engines = enabled_engine_set(&settings.enabled_ai_engines);
    let t3_home_override = settings.t3code_home_path.trim();
    let t3_home_opt = if t3_home_override.is_empty() {
        None
    } else {
        Some(t3_home_override)
    };

    let managed_projects = db.list_projects()?;
    let managed_paths: Vec<String> = managed_projects.iter().map(|p| p.path.clone()).collect();
    let ignored_paths: Vec<String> = db
        .list_ignored_directories()?
        .into_iter()
        .map(|d| d.path)
        .collect();

    let dir_cb = |count: usize, path: &str| {
        if let Some(cb) = on_progress {
            cb(count, Some(path), 0);
        }
    };
    let (mut observations, scan_root_keys, cancelled) =
        if let Some(paths) = delta {
            let roots = db.list_scan_roots()?.into_iter().filter(|r|r.enabled)
                .map(|r| path_key(&r.path)).collect();
            (changed_observations(paths, &roots, &enabled_engines, settings.include_agy_desktop_sessions), roots, false)
        } else { collect_scan_root_observations_with_progress(
            db,
            cancel,
            on_progress.map(|_| &dir_cb as &(dyn Fn(usize, &str) + Sync)),
        )? };
    if cancelled || cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
        return Err(crate::scanner::SCAN_CANCELLED_ERR.to_string());
    }
    let scanned_root_dirs = observations.len();
    if delta.is_none() && !db.is_in_memory() {
        if let Some(cb) = on_progress {
            cb(scanned_root_dirs, None, 0);
        }
        let session_obs = collect_engine_session_observations(
            db,
            &managed_projects,
            &enabled_engines,
            settings.include_agy_desktop_sessions,
            t3_home_opt,
        );
        observations.extend(session_obs);
    }
    if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
        return Err(crate::scanner::SCAN_CANCELLED_ERR.to_string());
    }

    let home = dirs::home_dir();
    let resolved_t3 = crate::t3code::resolve_t3_home(t3_home_opt);
    let codex_home = crate::codex::codex_home_dir();
    let temp_dir = std::env::temp_dir();
    let excluded_subtrees = build_excluded_subtrees(
        home.as_deref(),
        Some(&resolved_t3),
        Some(&codex_home),
        Some(&temp_dir),
    );

    let effective_now = now_ts.unwrap_or_else(|| Utc::now().timestamp());
    let eval = evaluate_discovery_candidates(EvaluationInput {
        observations,
        managed_paths: &managed_paths,
        ignored_paths: &ignored_paths,
        scan_root_keys: &scan_root_keys,
        excluded_subtrees: &excluded_subtrees,
        home: home.as_deref(),
        auto_discover_enabled: settings.auto_discover_projects,
        now_ts: effective_now,
        check_fs: true,
    });

    if dry_run {
        let msg = if eval.accepted.is_empty() {
            format!(
                "[预演] 未发现需新增纳管的项目（已跳过 {} 个候选目录）",
                eval.skipped.len()
            )
        } else {
            format!(
                "[预演] 将自动纳管 {} 个新项目（已跳过 {} 个候选目录）",
                eval.accepted.len(),
                eval.skipped.len()
            )
        };
        return Ok(ProjectDiscoveryReport {
            auto_discover_enabled: settings.auto_discover_projects,
            dry_run: true,
            lookback_days: SESSION_DISCOVERY_LOOKBACK_DAYS,
            ingested: Vec::new(),
            would_ingest: eval.accepted,
            skipped: eval.skipped,
            message: msg,
        });
    }

    let sources_by_key: HashMap<String, Vec<String>> = eval
        .accepted
        .iter()
        .map(|c| (path_key(&c.path), c.sources.clone()))
        .collect();
    let batch: Vec<(String, LifecycleStage)> = eval
        .accepted
        .iter()
        .map(|c| (c.path.clone(), c.initial_stage.clone()))
        .collect();

    let newly_inserted = db.upsert_discovered_projects_with_stage(&batch)?;

    if settings.auto_trust_managed_projects && !newly_inserted.is_empty() {
        for rec in &newly_inserted {
            if enabled_engines.contains("claude") {
                crate::claude_config::ensure_claude_directory_trusted_quietly(&rec.path);
            }
            if enabled_engines.contains("agy") {
                crate::antigravity::ensure_agy_directory_trusted_quietly(&rec.path);
            }
            if enabled_engines.contains("codex") {
                crate::codex::ensure_codex_directory_trusted_quietly(&rec.path);
            }
        }
    }

    let ingested: Vec<AutoDiscoveredProject> = newly_inserted
        .into_iter()
        .map(|rec| {
            let srcs = sources_by_key
                .get(&path_key(&rec.path))
                .cloned()
                .unwrap_or_default();
            AutoDiscoveredProject {
                id: rec.id,
                path: rec.path,
                folder_name: rec.folder_name,
                stage: rec.stage,
                sources: srcs,
            }
        })
        .collect();

    let msg = if ingested.is_empty() {
        "未发现新的未纳管项目".to_string()
    } else {
        format!("已自动纳管 {} 个新项目", ingested.len())
    };

    Ok(ProjectDiscoveryReport {
        auto_discover_enabled: settings.auto_discover_projects,
        dry_run: false,
        lookback_days: SESSION_DISCOVERY_LOOKBACK_DAYS,
        ingested,
        would_ingest: eval.accepted,
        skipped: eval.skipped,
        message: msg,
    })
}

/// List all unmanaged session directories across all 4 enabled AI engines WITHOUT the 14-day cutoff.
/// Used by the manual fallback import modal so users can still inspect & recover older historical
/// directories or subdirectories of managed projects if desired.
pub fn list_unmanaged_session_dirs(db: &Database) -> Result<Vec<DiscoveryCandidateItem>, String> {
    let settings = db.get_settings()?;
    let enabled_engines = enabled_engine_set(&settings.enabled_ai_engines);
    let t3_home_override = settings.t3code_home_path.trim();
    let t3_home_opt = if t3_home_override.is_empty() {
        None
    } else {
        Some(t3_home_override)
    };

    let managed_projects = db.list_projects()?;
    let managed_map: HashMap<String, String> = managed_projects
        .iter()
        .map(|p| (path_key(&p.path), normalize_display_path(&p.path)))
        .collect();

    let home = dirs::home_dir();
    let home_key = home
        .as_deref()
        .map(|h| path_key(&h.to_string_lossy()))
        .unwrap_or_default();
    let resolved_t3 = crate::t3code::resolve_t3_home(t3_home_opt);
    let codex_home = crate::codex::codex_home_dir();
    let temp_dir = std::env::temp_dir();
    let excluded_subtrees = build_excluded_subtrees(
        home.as_deref(),
        Some(&resolved_t3),
        Some(&codex_home),
        Some(&temp_dir),
    );

    let obs = collect_engine_session_observations(
        db,
        &managed_projects,
        &enabled_engines,
        settings.include_agy_desktop_sessions,
        t3_home_opt,
    );

    let mut merged: HashMap<String, MergedCandidate> = HashMap::new();
    for ob in obs {
        let raw_norm = normalize_display_path(&ob.raw_path);
        if raw_norm.is_empty() || is_engine_scratch_path(&raw_norm) {
            continue;
        }
        let p = Path::new(&raw_norm);
        if !p.is_dir() {
            continue;
        }
        let key = path_key(&raw_norm);
        if key.is_empty() || managed_map.contains_key(&key) {
            continue;
        }
        if excluded_subtrees.iter().any(|sub| is_prefix_or_same(&key, sub)) {
            continue;
        }
        if crate::project_dirs::skip_discovery(p) {
            continue;
        }
        let entry = merged.entry(key).or_insert_with(|| MergedCandidate {
            path: raw_norm.clone(),
            sources: BTreeSet::new(),
            from_scan_root: false,
            from_non_archived_session: false,
            from_t3_archived: false,
            last_active_ts: None,
            session_count: 0,
            live_count: 0,
            rolled_up_from: None,
        });
        entry.sources.insert(ob.source);
        if ob.is_t3_archived {
            entry.from_t3_archived = true;
        } else {
            entry.from_non_archived_session = true;
        }
        entry.session_count += ob.session_count;
        entry.live_count += ob.live_count;
        if let Some(ts) = ob.last_active_ts {
            if entry.last_active_ts.is_none_or(|cur| ts > cur) {
                entry.last_active_ts = Some(ts);
            }
        }
    }

    let mut items: Vec<DiscoveryCandidateItem> = merged
        .into_iter()
        .map(|(key, cand)| {
            let is_user_home = !home_key.is_empty() && key == home_key;
            let managed_parent = find_managed_ancestor(&key, &managed_map);
            let folder_name = Path::new(&cand.path)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(&cand.path)
                .to_string();
            DiscoveryCandidateItem {
                path: cand.path,
                folder_name,
                sources: cand.sources.into_iter().collect(),
                initial_stage: if cand.from_non_archived_session {
                    LifecycleStage::Active
                } else {
                    LifecycleStage::Inbox
                },
                last_active_ts: cand.last_active_ts,
                session_count: cand.session_count,
                live_count: cand.live_count,
                rolled_up_from: None,
                managed_parent,
                is_user_home,
            }
        })
        .collect();

    items.sort_by(|a, b| {
        b.live_count
            .cmp(&a.live_count)
            .then_with(|| b.last_active_ts.unwrap_or(0).cmp(&a.last_active_ts.unwrap_or(0)))
            .then_with(|| b.session_count.cmp(&a.session_count))
            .then_with(|| a.folder_name.to_lowercase().cmp(&b.folder_name.to_lowercase()))
    });

    Ok(items)
}

/// Restrict automatic discovery to paths reported by the shared watcher.
fn changed_observations(paths: &HashSet<PathBuf>, roots: &HashSet<String>, enabled: &HashSet<String>, desktop: bool) -> Vec<RawDiscoveryObservation> {
    use std::io::{BufRead, BufReader, Read};
    let mut out = Vec::new();
    let mut push = |raw_path: String, source: &str, ts: Option<i64>, archived: bool| {
        out.push(RawDiscoveryObservation {
            raw_path, source: source.into(), last_active_ts: ts, session_count: usize::from(source!="scan_root"),
            live_count: 0, is_t3_archived: archived,
        });
    };
    let mut databases = HashSet::new();
    for path in paths {
        let name = path.file_name().and_then(|n|n.to_str()).unwrap_or_default();
        if path.parent().is_some_and(|p|roots.contains(&path_key(&p.to_string_lossy()))) {
            if !name.starts_with('.') && path.is_dir() {
                push(path.to_string_lossy().into_owned(),"scan_root",None,false);
            }
            continue;
        }
        if name.ends_with(".jsonl") {
            let source = if path.starts_with(crate::codex::codex_home_dir()) {"codex"} else {"claude"};
            if !enabled.contains(source) {continue;}
            let Ok(file) = fs::File::open(path) else {continue};
            let ts = file.metadata().ok().and_then(|m|m.modified().ok()).map(|t|chrono::DateTime::<Utc>::from(t).timestamp());
            for line in BufReader::new(file.take(512*1024)).lines().map_while(Result::ok) {
                if !line.contains("\"cwd\"") {continue;}
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                    if let Some(cwd) = v.get("cwd").or_else(||v.pointer("/payload/cwd")).and_then(|v|v.as_str()) {
                        push(cwd.into(),source,ts,false);
                        break;
                    }
                }
            }
            continue;
        }
        let name = name.strip_suffix("-wal").unwrap_or(name);
        let (source,sql) = match name {
            "statev2.sqlite" => ("t3", "SELECT DISTINCT p.workspace_root,t.updated_at,p.archived_at IS NOT NULL FROM orchestration_v2_projection_threads t JOIN projection_projects p USING(project_id) WHERE t.deleted_at IS NULL AND unixepoch(t.updated_at)>=?1"),
            "conversation_summaries.db" if desktop || path.parent().is_some_and(|p|p.ends_with("antigravity-cli")) =>
                ("agy", "SELECT workspace_uris,last_modified_time,0 FROM conversation_summaries WHERE unixepoch(last_modified_time)>=?1"),
            n if n.starts_with("state_") && n.ends_with(".sqlite") =>
                ("codex","SELECT cwd,CAST(updated_at AS TEXT),0 FROM threads WHERE archived=0 AND updated_at>=?1"),
            _=> continue,
        };
        let db = path.with_file_name(name);
        if !enabled.contains(source) || !databases.insert(db.clone()) {continue;}
        let Ok(conn) = rusqlite::Connection::open_with_flags(db,rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY) else {continue};
        let Ok(mut stmt) = conn.prepare(sql) else {continue};
        let Ok(rows) = stmt.query_map([Utc::now().timestamp()-120],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,bool>(2)?))) else {continue};
        for (cwd,updated,archived) in rows.flatten() {
            if source=="agy" {
                for p in crate::antigravity::parse_workspace_uris(&cwd) {
                    push(p,source,crate::antigravity::parse_agy_timestamp_secs(&updated),false);
                }
            } else {
                push(cwd,source,updated.parse().ok().or_else(||parse_iso_to_epoch_secs(&updated)),archived);
            }
        }
    }
    out
}


pub fn start_project_discovery_watcher(db: Database, app: tauri::AppHandle) {
    std::thread::spawn(move || {
        use notify::{Event, EventKind, RecursiveMode};
        use std::sync::mpsc;
        use tauri::Emitter;

        let (tx, rx) = mpsc::channel::<notify::Result<Event>>();
        let _ = ROOT_CHANGES.set(tx.clone());
        let Ok(mut watcher) = crate::fs_event_hub::Subscription::new(tx) else {
            return;
        };

        let mut watched_scan_roots: HashSet<PathBuf> = HashSet::new();
        let sync_scan_root_watches = |w: &mut crate::fs_event_hub::Subscription, cur: &mut HashSet<PathBuf>| {
            let desired: HashSet<PathBuf> = db
                .list_scan_roots()
                .unwrap_or_default()
                .into_iter()
                .filter(|r| r.enabled)
                .map(|r| PathBuf::from(r.path))
                .filter(|p| p.is_dir())
                .collect();
            for old in cur.difference(&desired).cloned().collect::<Vec<_>>() {
                let _ = w.unwatch(&old);
                cur.remove(&old);
            }
            for added in desired.difference(cur).cloned().collect::<Vec<_>>() {
                if w.watch(&added, RecursiveMode::NonRecursive).is_ok() {
                    cur.insert(added);
                }
            }
        };

        sync_scan_root_watches(&mut watcher, &mut watched_scan_roots);

        if let Some(home) = dirs::home_dir() {
            let t3_override = db
                .get_settings()
                .ok()
                .map(|s| s.t3code_home_path.trim().to_string())
                .filter(|s| !s.is_empty());
            let t3_userdata = crate::t3code::resolve_t3_home(t3_override.as_deref()).join("userdata");
            let claude_projects = home.join(".claude").join("projects");
            let codex_home = crate::codex::codex_home_dir();
            let codex_sessions = codex_home.join("sessions");
            let agy_cli = home.join(".gemini").join("antigravity-cli");
            let agy_desk = home.join(".gemini").join("antigravity");

            if t3_userdata.is_dir() {
                let _ = watcher.watch(&t3_userdata, RecursiveMode::NonRecursive);
            }
            if claude_projects.is_dir() {
                let _ = watcher.watch(&claude_projects, RecursiveMode::Recursive);
            }
            if codex_home.is_dir() {
                let _ = watcher.watch(&codex_home, RecursiveMode::NonRecursive);
            }
            if codex_sessions.is_dir() {
                let _ = watcher.watch(&codex_sessions, RecursiveMode::Recursive);
            }
            if agy_cli.is_dir() {
                let _ = watcher.watch(&agy_cli, RecursiveMode::NonRecursive);
            }
            if agy_desk.is_dir() {
                let _ = watcher.watch(&agy_desk, RecursiveMode::NonRecursive);
            }
        }

        let mut pending = HashSet::new();
        while let Ok(first) = rx.recv() {
            let start = Instant::now();
            let mut event = first;
            loop {
                if let Ok(ev) = event {
                    if ev.paths.is_empty() {
                        sync_scan_root_watches(&mut watcher, &mut watched_scan_roots);
                    } else if !matches!(ev.kind,EventKind::Access(_) | EventKind::Other) {
                        pending.extend(ev.paths);
                    }
                }
                if start.elapsed() >= Duration::from_secs(4) {break;}
                let Ok(next) = rx.recv_timeout(Duration::from_millis(800)) else {break};
                event = next;
            }
            if !pending.is_empty() {
                if let Ok(rep) = discover(&db, false, None, None, None, Some(&pending)) {
                    if !rep.ingested.is_empty() {
                        let _ = app.emit("projects-auto-discovered", &rep.ingested);
                    }
                }
                pending.clear();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovery_only_evaluates_changed_paths() {
        let dir=tempfile::tempdir().unwrap();
        let changed=dir.path().join("new");
        fs::create_dir(&changed).unwrap();
        fs::create_dir(dir.path().join("untouched")).unwrap();
        let obs=changed_observations(&HashSet::from([changed.clone()]), &HashSet::from([path_key(&dir.path().to_string_lossy())]),&HashSet::new(),false);
        assert_eq!(obs.len(),1);
        assert_eq!(obs[0].raw_path,changed.to_string_lossy());
    }

    fn mk_obs(path: &str, source: &str, ts: Option<i64>) -> RawDiscoveryObservation {
        RawDiscoveryObservation {
            raw_path: path.to_string(),
            source: source.to_string(),
            last_active_ts: ts,
            session_count: if source == "scan_root" { 0 } else { 2 },
            live_count: 0,
            is_t3_archived: false,
        }
    }

    #[test]
    fn noise_filter_rejects_home_containers_and_engine_dirs_but_allows_concrete_doc_folder() {
        let home = PathBuf::from("C:\\Users\\alice");
        let t3 = PathBuf::from("C:\\Users\\alice\\.t3");
        let codex = PathBuf::from("C:\\Users\\alice\\.codex");
        let tmp = PathBuf::from("C:\\Users\\alice\\AppData\\Local\\Temp");
        let subtrees = build_excluded_subtrees(Some(&home), Some(&t3), Some(&codex), Some(&tmp));
        let mut scan_roots = HashSet::new();
        scan_roots.insert(path_key("E:\\code"));

        assert_eq!(
            check_noise_or_container_path(Path::new("C:\\"), Some(&home), &scan_roots, &subtrees, false),
            Some("drive_or_fs_root")
        );
        assert_eq!(
            check_noise_or_container_path(Path::new("C:\\Users\\alice"), Some(&home), &scan_roots, &subtrees, false),
            Some("user_home")
        );
        assert_eq!(
            check_noise_or_container_path(Path::new("C:\\Users\\alice\\Desktop"), Some(&home), &scan_roots, &subtrees, false),
            Some("generic_container_root")
        );
        assert_eq!(
            check_noise_or_container_path(Path::new("E:\\桌面"), Some(&home), &scan_roots, &subtrees, false),
            Some("generic_container_root")
        );
        assert_eq!(
            check_noise_or_container_path(Path::new("E:\\code"), Some(&home), &scan_roots, &subtrees, false),
            Some("scan_root_itself")
        );
        assert_eq!(
            check_noise_or_container_path(
                Path::new("C:\\Users\\alice\\.t3\\worktrees\\proj\\feat"),
                Some(&home),
                &scan_roots,
                &subtrees,
                false
            ),
            Some("system_or_engine_dir")
        );
        assert_eq!(
            check_noise_or_container_path(
                Path::new("C:\\Users\\alice\\AppData\\Local\\Temp\\scratch"),
                Some(&home),
                &scan_roots,
                &subtrees,
                false
            ),
            Some("system_or_engine_dir")
        );
        assert_eq!(
            check_noise_or_container_path(
                Path::new("C:\\Users\\alice\\Documents\\Codex\\2026-12-14\\n-hao"),
                Some(&home),
                &scan_roots,
                &subtrees,
                false
            ),
            Some("system_or_engine_dir")
        );
        // Concrete business/document folder inside Desktop is allowed!
        assert_eq!(
            check_noise_or_container_path(
                Path::new("E:\\桌面\\某客户2025年报审计"),
                Some(&home),
                &scan_roots,
                &subtrees,
                false
            ),
            None
        );
        assert_eq!(
            check_noise_or_container_path(
                Path::new("E:\\code\\my-app"),
                Some(&home),
                &scan_roots,
                &subtrees,
                false
            ),
            None
        );
    }

    #[test]
    fn evaluator_enforces_14_day_cutoff_stage_rules_ignore_and_nested_dedup() {
        let now = 1_750_000_000i64;
        let recent = now - 3 * 86_400; // 3 days ago
        let stale = now - 20 * 86_400; // 20 days ago

        let home = PathBuf::from("C:\\Users\\alice");
        let subtrees = build_excluded_subtrees(Some(&home), None, None, None);
        let mut scan_roots = HashSet::new();
        scan_roots.insert(path_key("E:\\code"));

        let mut archived_t3 = mk_obs("E:\\projects\\old-t3", "t3", Some(recent));
        archived_t3.is_t3_archived = true;

        let observations = vec![
            mk_obs(r"E:\OneDrive\Documents\Codex\scratch", "scan_root", None),
            mk_obs(r"D:\.orca\bots\helper", "codex", Some(recent)),
            // Scan root only -> Inbox
            mk_obs("E:\\code\\bare-repo", "scan_root", None),
            // Scan root + recent Codex session -> Active
            mk_obs("E:\\code\\hot-repo", "scan_root", None),
            mk_obs("E:\\code\\hot-repo", "codex", Some(recent)),
            // Recent AGY non-git business folder -> Active
            mk_obs("E:\\桌面\\审计底稿项目", "agy", Some(recent)),
            // Stale >14d Claude session -> skipped (stale_over_14d)
            mk_obs("D:\\old-experiment", "claude", Some(stale)),
            // Archived T3 project -> skipped (t3_archived)
            archived_t3,
            // Ignored dir -> skipped (ignored)
            mk_obs("E:\\code\\ignored-one", "codex", Some(recent)),
            // Subdirectory of existing managed project -> skipped (inside_managed_project)
            mk_obs("E:\\managed\\existing\\sub", "claude", Some(recent)),
            // Nested new candidate inside another new candidate -> skipped (inside_managed_project)
            mk_obs("E:\\桌面\\审计底稿项目\\子文件夹", "codex", Some(recent)),
        ];

        let out = evaluate_discovery_candidates(EvaluationInput {
            observations,
            managed_paths: &["E:\\managed\\existing".to_string()],
            ignored_paths: &["E:\\code\\ignored-one".to_string()],
            scan_root_keys: &scan_roots,
            excluded_subtrees: &subtrees,
            home: Some(&home),
            auto_discover_enabled: true,
            now_ts: now,
            check_fs: false,
        });

        let by_path: HashMap<&str, &DiscoveryCandidateItem> =
            out.accepted.iter().map(|c| (c.path.as_str(), c)).collect();
        assert_eq!(out.accepted.len(), 3);
        assert_eq!(by_path["E:\\code\\bare-repo"].initial_stage, LifecycleStage::Inbox);
        assert_eq!(by_path["E:\\code\\hot-repo"].initial_stage, LifecycleStage::Active);
        assert_eq!(by_path["E:\\桌面\\审计底稿项目"].initial_stage, LifecycleStage::Active);

        let skip_reason: HashMap<&str, &str> = out
            .skipped
            .iter()
            .map(|s| (s.path.as_str(), s.reason.as_str()))
            .collect();
        assert_eq!(
            skip_reason[r"E:\OneDrive\Documents\Codex\scratch"],
            "system_or_engine_dir"
        );
        assert_eq!(skip_reason[r"D:\.orca\bots\helper"], "system_or_engine_dir");
        assert_eq!(skip_reason["D:\\old-experiment"], "stale_over_14d");
        assert_eq!(skip_reason["E:\\projects\\old-t3"], "t3_archived");
        assert_eq!(skip_reason["E:\\code\\ignored-one"], "ignored");
        assert_eq!(skip_reason["E:\\managed\\existing\\sub"], "inside_managed_project");
        assert_eq!(skip_reason["E:\\桌面\\审计底稿项目\\子文件夹"], "inside_managed_project");
    }

    #[test]
    fn evaluator_skips_session_candidates_when_auto_discover_disabled() {
        let now = 1_750_000_000i64;
        let recent = now - 3600;
        let scan_roots = HashSet::new();
        let out = evaluate_discovery_candidates(EvaluationInput {
            observations: vec![
                mk_obs("E:\\code\\from-root", "scan_root", None),
                mk_obs("D:\\from-codex", "codex", Some(recent)),
            ],
            managed_paths: &[],
            ignored_paths: &[],
            scan_root_keys: &scan_roots,
            excluded_subtrees: &[],
            home: None,
            auto_discover_enabled: false,
            now_ts: now,
            check_fs: false,
        });

        assert_eq!(out.accepted.len(), 1);
        assert_eq!(out.accepted[0].path, "E:\\code\\from-root");
        assert_eq!(out.accepted[0].initial_stage, LifecycleStage::Inbox);
        assert_eq!(out.skipped.len(), 1);
        assert_eq!(out.skipped[0].path, "D:\\from-codex");
        assert_eq!(out.skipped[0].reason, "auto_discover_disabled");
    }

    #[test]
    fn git_subdir_rolls_up_to_repo_root() {
        let tmp = std::env::temp_dir().join(format!("ai_pm_disc_test_{}", uuid::Uuid::new_v4()));
        let repo = tmp.join("demo-repo");
        let sub = repo.join("packages").join("web");
        fs::create_dir_all(repo.join(".git")).unwrap();
        fs::create_dir_all(&sub).unwrap();

        let outcome = resolve_git_root_or_worktree(&sub, None);
        assert_eq!(outcome, GitRollupOutcome::RepoRoot(repo.clone()));

        let non_git = tmp.join("audit-docs");
        fs::create_dir_all(&non_git).unwrap();
        assert_eq!(resolve_git_root_or_worktree(&non_git, None), GitRollupOutcome::NotGit);

        let _ = fs::remove_dir_all(&tmp);
    }
}
