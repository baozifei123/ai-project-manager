use crate::db::Database;
use crate::models::ProjectRecord;
use chrono::{Duration, Local, NaiveDate, TimeZone};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::fs;
#[cfg(test)]
use std::fs::File;
#[cfg(test)]
use std::io::{BufRead, BufReader};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration as StdDuration, Instant};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyTokenBucket {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_creation_tokens: u64,
    pub cache_read_tokens: u64,
    pub messages: u64,
    #[serde(default)]
    pub cost_usd: f64,
}

impl DailyTokenBucket {
    pub fn total_tokens(&self) -> u64 {
        self.input_tokens
            .saturating_add(self.output_tokens)
            .saturating_add(self.cache_creation_tokens)
            .saturating_add(self.cache_read_tokens)
    }

    pub fn billed_tokens(&self) -> u64 {
        self.input_tokens
            .saturating_add(self.output_tokens)
            .saturating_add(self.cache_creation_tokens)
    }

    pub(crate) fn merge_from(&mut self, other: &DailyTokenBucket) {
        self.input_tokens = self.input_tokens.saturating_add(other.input_tokens);
        self.output_tokens = self.output_tokens.saturating_add(other.output_tokens);
        self.cache_creation_tokens = self
            .cache_creation_tokens
            .saturating_add(other.cache_creation_tokens);
        self.cache_read_tokens = self
            .cache_read_tokens
            .saturating_add(other.cache_read_tokens);
        self.messages = self.messages.saturating_add(other.messages);
        self.cost_usd += other.cost_usd;
    }
}

pub(crate) fn norm_path_lower(p: &str) -> String {
    crate::models::path_key(p)
}

fn path_has_prefix_segment(path_key: &str, prefix_key: &str) -> bool {
    if path_key == prefix_key {
        return true;
    }
    if path_key.len() > prefix_key.len() && path_key.starts_with(prefix_key) {
        if prefix_key.ends_with('\\') {
            return true;
        }
        return matches!(path_key.as_bytes().get(prefix_key.len()), Some(b'\\') | Some(b'/'));
    }
    false
}

/// Extracts `<project_folder>` from a T3 Code worktree path like
/// `C:\Users\alice\.t3\worktrees\<project_folder>\<branch-slug>[...]`.
pub(crate) fn extract_t3_worktree_project_folder(cwd_norm: &str) -> Option<&str> {
    const MARKER: &str = "\\.t3\\worktrees\\";
    let idx = cwd_norm.find(MARKER)?;
    let rest = &cwd_norm[idx + MARKER.len()..];
    let folder = rest.split('\\').next().unwrap_or("").trim();
    if folder.is_empty() {
        None
    } else {
        Some(folder)
    }
}

pub(crate) fn extract_orca_worktree_project_folder(cwd_norm: &str) -> Option<&str> {
    const MARKER: &str = "\\orca\\workspaces\\";
    let idx = cwd_norm.find(MARKER)?;
    let rest = &cwd_norm[idx + MARKER.len()..];
    let folder = rest.split('\\').next().unwrap_or("").trim();
    if folder.is_empty() {
        None
    } else {
        Some(folder)
    }
}

const WORKTREE_MAIN_REPO_CACHE_TTL: StdDuration = StdDuration::from_secs(5);
const WORKTREE_MAIN_REPO_CACHE_MAX_ENTRIES: usize = 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum WorktreeGitProbe {
    /// Live linked Git worktree `.git` file pointing to `<main_repo>/.git/worktrees/<name>`.
    LinkedMainRepo(String),
    /// Encountered an explicit Git boundary (normal `.git` dir, submodule `.git` file,
    /// unreadable/invalid `.git` pointer, I/O error, or drive-relative/non-absolute path).
    /// Must NOT fall back to historical folder-name guessing.
    OtherGitBoundary,
    /// Only a missing cwd without a Git boundary can be a deleted worktree.
    MissingCwd,
    /// Existing directory without a Git boundary.
    NoGitBoundary,
}

#[derive(Debug, Clone)]
struct WorktreeCacheEntry {
    inserted_at: Instant,
    last_access_seq: u64,
    probe: WorktreeGitProbe,
}

type InflightProbeSlot = Arc<(Mutex<Option<WorktreeGitProbe>>, Condvar)>;

struct WorktreeProbeCacheState {
    entries: HashMap<String, WorktreeCacheEntry>,
    inflight: HashMap<String, InflightProbeSlot>,
    access_seq: u64,
}

impl WorktreeProbeCacheState {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            inflight: HashMap::new(),
            access_seq: 0,
        }
    }

    fn next_seq(&mut self) -> u64 {
        self.access_seq = self.access_seq.wrapping_add(1);
        self.access_seq
    }
}

static WORKTREE_MAIN_REPO_CACHE: OnceLock<Mutex<WorktreeProbeCacheState>> = OnceLock::new();

fn worktree_main_repo_cache() -> &'static Mutex<WorktreeProbeCacheState> {
    WORKTREE_MAIN_REPO_CACHE.get_or_init(|| Mutex::new(WorktreeProbeCacheState::new()))
}

#[cfg(test)]
thread_local! {
    static TEST_CLOCK_OFFSET_MS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}
#[cfg(test)]
static TEST_WORKTREE_DISK_PROBES_BY_KEY: OnceLock<Mutex<HashMap<String, usize>>> = OnceLock::new();

#[cfg(test)]
fn test_disk_probes_for_key(cwd: &str) -> usize {
    let key = norm_path_lower(cwd);
    TEST_WORKTREE_DISK_PROBES_BY_KEY
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap()
        .get(&key)
        .copied()
        .unwrap_or(0)
}

#[inline]
fn cache_now() -> Instant {
    #[cfg(test)]
    {
        let offset = TEST_CLOCK_OFFSET_MS.with(|c| c.get());
        Instant::now() + StdDuration::from_millis(offset)
    }
    #[cfg(not(test))]
    {
        Instant::now()
    }
}

#[cfg(test)]
pub(crate) fn evict_git_worktree_main_repo_cache_entry(cwd: &str) {
    let key = norm_path_lower(cwd);
    if let Ok(mut cache) = worktree_main_repo_cache().lock() {
        cache.entries.remove(&key);
    }
}

fn is_drive_relative_windows_path(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return !matches!(bytes.get(2), Some(b'\\') | Some(b'/'));
    }
    false
}

/// Strips Windows verbatim prefix (`\\?\UNC\` or `\\?\X:\`) for lexical folding while
/// remembering the prefix kind so callers can preserve exact verbatim I/O paths when needed.
fn unwrap_verbatim_for_lexical(raw: &str) -> (Option<&'static str>, String) {
    if raw.len() >= 8 && raw[..8].eq_ignore_ascii_case(r"\\?\unc\") {
        let rest = raw[8..].replace('/', "\\");
        return (Some(r"\\?\UNC\"), format!(r"\\{rest}"));
    }
    if raw.len() >= 6 && raw.starts_with(r"\\?\") {
        let rest = &raw[4..];
        let b = rest.as_bytes();
        if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
            return (Some(r"\\?\"), rest.replace('/', "\\"));
        }
    }
    (None, raw.to_string())
}

fn rewrap_verbatim(prefix: Option<&'static str>, folded: PathBuf) -> PathBuf {
    let Some(pre) = prefix else {
        return folded;
    };
    let s = folded.to_string_lossy();
    if pre == r"\\?\UNC\" {
        if let Some(rest) = s.strip_prefix(r"\\") {
            return PathBuf::from(format!(r"\\?\UNC\{rest}"));
        }
    } else if pre == r"\\?\" {
        return PathBuf::from(format!(r"\\?\{s}"));
    }
    folded
}

/// Lexically normalizes a path by folding `.` and `..` components without touching
/// the filesystem (supports standard, UNC, and Windows `\\?\` verbatim prefixes).
fn normalize_path_lexical(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    let (verbatim_prefix, unwrapped) = unwrap_verbatim_for_lexical(&raw);
    let parse_path = Path::new(&unwrapped);
    let mut stack: Vec<Component<'_>> = Vec::new();
    for comp in parse_path.components() {
        match comp {
            Component::Prefix(_) => {
                stack.clear();
                stack.push(comp);
            }
            Component::RootDir => {
                if matches!(stack.first(), Some(Component::Prefix(_))) {
                    stack.truncate(1);
                } else {
                    stack.clear();
                }
                stack.push(comp);
            }
            Component::CurDir => {}
            Component::ParentDir => match stack.last() {
                Some(Component::Normal(_)) => {
                    stack.pop();
                }
                Some(Component::RootDir) => {
                    // Cannot ascend above filesystem root.
                }
                Some(Component::Prefix(_)) | Some(Component::ParentDir) | None => {
                    stack.push(comp);
                }
                Some(Component::CurDir) => unreachable!(),
            },
            Component::Normal(_) => {
                stack.push(comp);
            }
        }
    }
    let mut out = PathBuf::new();
    for c in stack {
        out.push(c.as_os_str());
    }
    rewrap_verbatim(verbatim_prefix, out)
}

/// Parses a linked worktree `.git` file directly inside `worktree_dir` and returns
/// `(lexically_normalized_gitdir, lexically_normalized_main_repo_root)` when it matches
/// `<repo>/.git/worktrees/<name>`.
pub(crate) fn parse_git_worktree_gitdir_and_main_repo(
    worktree_dir: &Path,
) -> Option<(PathBuf, PathBuf)> {
    let dot_git = worktree_dir.join(".git");
    if !dot_git.is_file() {
        return None;
    }
    let content = fs::read_to_string(&dot_git).ok()?;
    let gitdir = content
        .lines()
        .find_map(|line| line.trim().strip_prefix("gitdir:"))?
        .trim();
    if gitdir.is_empty() || is_drive_relative_windows_path(gitdir) {
        return None;
    }
    let raw_gd = {
        let p = PathBuf::from(gitdir);
        if p.is_absolute() {
            p
        } else {
            // Unwrap verbatim prefix on base before joining relative gitdir so `/` and `..`
            // fold identically on Windows.
            let base_raw = worktree_dir.to_string_lossy();
            let (base_pre, base_unwrapped) = unwrap_verbatim_for_lexical(&base_raw);
            let joined = PathBuf::from(base_unwrapped).join(gitdir.replace('/', "\\"));
            rewrap_verbatim(base_pre, normalize_path_lexical(&joined))
        }
    };
    let gd_path = normalize_path_lexical(&raw_gd);
    let worktrees_dir = gd_path.parent()?;
    if !worktrees_dir
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case("worktrees"))
    {
        return None;
    }
    let dot_git_dir = worktrees_dir.parent()?;
    if !dot_git_dir
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case(".git"))
    {
        return None;
    }
    let repo_root = dot_git_dir.parent()?.to_path_buf();
    if repo_root.as_os_str().is_empty() {
        return None;
    }
    Some((gd_path, repo_root))
}

/// Parses a linked worktree `.git` file directly inside `worktree_dir` and returns the
/// lexically-normalized parent repository root path (requires `<repo>/.git/worktrees/<name>`).
/// Uncached: suitable for live disk inspection such as worktree cleanup scans.
pub(crate) fn parse_git_worktree_main_repo_dir(worktree_dir: &Path) -> Option<PathBuf> {
    parse_git_worktree_gitdir_and_main_repo(worktree_dir).map(|(_, repo_root)| repo_root)
}

fn resolve_git_worktree_probe_uncached(cwd: &str) -> WorktreeGitProbe {
    #[cfg(test)]
    {
        let key = norm_path_lower(cwd);
        if let Ok(mut map) = TEST_WORKTREE_DISK_PROBES_BY_KEY
            .get_or_init(|| Mutex::new(HashMap::new()))
            .lock()
        {
            *map.entry(key).or_insert(0) += 1;
        }
    }

    if is_drive_relative_windows_path(cwd) {
        return WorktreeGitProbe::OtherGitBoundary;
    }
    let path = Path::new(cwd);
    if !path.is_absolute() {
        return WorktreeGitProbe::OtherGitBoundary;
    }
    let cwd_missing = match fs::metadata(path) {
        Ok(_) => false,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => true,
        Err(_) => return WorktreeGitProbe::OtherGitBoundary,
    };

    let mut cur = path;
    loop {
        let dot_git = cur.join(".git");
        match fs::metadata(&dot_git) {
            Ok(meta) if meta.is_file() => {
                return match parse_git_worktree_main_repo_dir(cur) {
                    Some(repo) => {
                        WorktreeGitProbe::LinkedMainRepo(repo.to_string_lossy().to_string())
                    }
                    None => WorktreeGitProbe::OtherGitBoundary,
                };
            }
            Ok(_) => {
                // Normal `.git` directory or non-regular entry -> explicit repo boundary.
                return WorktreeGitProbe::OtherGitBoundary;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return WorktreeGitProbe::OtherGitBoundary,
        }
        cur = match cur.parent() {
            Some(parent) if parent != cur => parent,
            _ if cwd_missing => return WorktreeGitProbe::MissingCwd,
            _ => return WorktreeGitProbe::NoGitBoundary,
        };
    }
}

struct InflightCleanupGuard<'a> {
    key: &'a str,
    slot: InflightProbeSlot,
    completed: bool,
}

impl Drop for InflightCleanupGuard<'_> {
    fn drop(&mut self) {
        if !self.completed {
            if let Ok(mut cache) = worktree_main_repo_cache().lock() {
                cache.inflight.remove(self.key);
            }
            if let Ok(mut val) = self.slot.0.lock() {
                if val.is_none() {
                    *val = Some(WorktreeGitProbe::OtherGitBoundary);
                }
            }
            self.slot.1.notify_all();
        }
    }
}

/// Cached, single-flight, bounded-LRU probe for `cwd` Git worktree attribution.
/// Disk I/O runs strictly outside the global cache lock; concurrent cold queries for
/// the same normalized path key share a single probe.
pub(crate) fn resolve_git_worktree_probe(cwd: &str) -> WorktreeGitProbe {
    let trimmed = cwd.trim();
    if trimmed.is_empty() || is_drive_relative_windows_path(trimmed) {
        return WorktreeGitProbe::OtherGitBoundary;
    }
    let key = norm_path_lower(trimmed);
    if key.is_empty() {
        return WorktreeGitProbe::OtherGitBoundary;
    }

    let now = cache_now();
    let slot_to_wait_or_run: Result<WorktreeGitProbe, (InflightProbeSlot, bool)> = {
        match worktree_main_repo_cache().lock() {
            Ok(mut cache) => {
                if let Some(entry) = cache.entries.get(&key) {
                    if now.saturating_duration_since(entry.inserted_at)
                        < WORKTREE_MAIN_REPO_CACHE_TTL
                    {
                        let probe = entry.probe.clone();
                        let seq = cache.next_seq();
                        if let Some(e) = cache.entries.get_mut(&key) {
                            e.last_access_seq = seq;
                        }
                        Ok(probe)
                    } else if let Some(existing) = cache.inflight.get(&key) {
                        Err((Arc::clone(existing), false))
                    } else {
                        let slot: InflightProbeSlot = Arc::new((Mutex::new(None), Condvar::new()));
                        cache.inflight.insert(key.clone(), Arc::clone(&slot));
                        Err((slot, true))
                    }
                } else if let Some(existing) = cache.inflight.get(&key) {
                    Err((Arc::clone(existing), false))
                } else {
                    let slot: InflightProbeSlot = Arc::new((Mutex::new(None), Condvar::new()));
                    cache.inflight.insert(key.clone(), Arc::clone(&slot));
                    Err((slot, true))
                }
            }
            Err(_) => Ok(resolve_git_worktree_probe_uncached(trimmed)),
        }
    };

    match slot_to_wait_or_run {
        Ok(hit) => hit,
        Err((slot, false)) => {
            let mut guard = slot.0.lock().unwrap_or_else(|e| e.into_inner());
            while guard.is_none() {
                guard = slot.1.wait(guard).unwrap_or_else(|e| e.into_inner());
            }
            guard.clone().unwrap_or(WorktreeGitProbe::OtherGitBoundary)
        }
        Err((slot, true)) => {
            let mut guard = InflightCleanupGuard {
                key: &key,
                slot: Arc::clone(&slot),
                completed: false,
            };
            let resolved = resolve_git_worktree_probe_uncached(trimmed);
            let done_at = cache_now();
            if let Ok(mut cache) = worktree_main_repo_cache().lock() {
                cache.inflight.remove(&key);
                if !cache.entries.contains_key(&key)
                    && cache.entries.len() >= WORKTREE_MAIN_REPO_CACHE_MAX_ENTRIES
                {
                    cache.entries.retain(|_, e| {
                        done_at.saturating_duration_since(e.inserted_at)
                            < WORKTREE_MAIN_REPO_CACHE_TTL
                    });
                    while cache.entries.len() >= WORKTREE_MAIN_REPO_CACHE_MAX_ENTRIES {
                        let lru_key = cache
                            .entries
                            .iter()
                            .min_by_key(|(_, e)| e.last_access_seq)
                            .map(|(k, _)| k.clone());
                        if let Some(victim) = lru_key {
                            cache.entries.remove(&victim);
                        } else {
                            break;
                        }
                    }
                }
                let seq = cache.next_seq();
                cache.entries.insert(
                    key.clone(),
                    WorktreeCacheEntry {
                        inserted_at: done_at,
                        last_access_seq: seq,
                        probe: resolved.clone(),
                    },
                );
            }
            if let Ok(mut val) = slot.0.lock() {
                *val = Some(resolved.clone());
            }
            slot.1.notify_all();
            guard.completed = true;
            resolved
        }
    }
}

/// If `cwd` lies inside an on-disk Git linked worktree (`.git` file pointing to
/// `<main_repo>/.git/worktrees/<name>`), resolves the parent repository root path.
#[cfg(test)]
pub(crate) fn resolve_git_worktree_main_repo(cwd: &str) -> Option<String> {
    match resolve_git_worktree_probe(cwd) {
        WorktreeGitProbe::LinkedMainRepo(repo) => Some(repo),
        _ => None,
    }
}

/// Single authoritative cross-engine project attribution matcher shared by
/// `token_usage_range`, `token_usage_series`, `rankings`, and `git_ops`.
///
/// Attribution order:
/// 1. Exact match on `models::path_key` (0 disk I/O).
/// 2. Live on-disk linked Git worktree `.git` pointer via cached `resolve_git_worktree_main_repo`
///    (runs BEFORE parent-directory prefix matching so a managed parent folder like `E:\` or
///    `E:\sandbox` cannot hijack a linked worktree belonging to another repository, and BEFORE
///    folder-name guessing so an unmanaged repo sharing a folder name cannot steal attribution).
/// 3. Longest parent-directory prefix match on `models::path_key`.
/// 4. Fallback for historical/deleted `.t3\worktrees\<folder>\...` paths whose `.git` file is gone:
///    unique `folder_name` match, then unique `display_name` match.
pub(crate) struct ProjectCwdMatcher<'a, T> {
    by_key: HashMap<String, &'a T>,
    entries_desc: Vec<(String, &'a ProjectRecord, &'a T)>,
}

impl<'a, T> ProjectCwdMatcher<'a, T> {
    pub(crate) fn from_items<I, F>(items: I, project_of: F) -> Self
    where
        I: IntoIterator<Item = &'a T>,
        F: Fn(&'a T) -> &'a ProjectRecord,
    {
        let mut by_key = HashMap::new();
        let mut entries_desc = Vec::new();
        for item in items {
            let proj = project_of(item);
            let pk = crate::models::path_key(&proj.path);
            if pk.is_empty() {
                continue;
            }
            by_key.insert(pk.clone(), item);
            entries_desc.push((pk, proj, item));
        }
        entries_desc.sort_by_key(|e| std::cmp::Reverse(e.0.len()));
        Self {
            by_key,
            entries_desc,
        }
    }

    fn match_exact(&self, cwd_key: &str) -> Option<&'a T> {
        self.by_key.get(cwd_key).copied()
    }

    fn match_prefix(&self, cwd_key: &str) -> Option<&'a T> {
        for (pk, _, item) in &self.entries_desc {
            if path_has_prefix_segment(cwd_key, pk) {
                return Some(*item);
            }
        }
        None
    }

    fn match_direct(&self, cwd_key: &str) -> Option<&'a T> {
        self.match_exact(cwd_key)
            .or_else(|| self.match_prefix(cwd_key))
    }

    pub(crate) fn match_cwd(&self, cwd: Option<&str>) -> Option<&'a T> {
        let raw_cwd = cwd?.trim();
        if raw_cwd.is_empty() {
            return None;
        }
        let cwd_key = crate::models::path_key(raw_cwd);
        if cwd_key.is_empty() {
            return None;
        }

        // 1. Exact managed project root match (0 disk I/O)
        if let Some(hit) = self.match_exact(&cwd_key) {
            return Some(hit);
        }

        // 2. Live on-disk Git linked worktree `.git` pointer (any directory layout, cached 5s)
        //    Runs BEFORE parent prefix match so managed parent folders (e.g. `E:\sandbox`)
        //    do not hijack linked worktrees pointing to another repo.
        let probe = resolve_git_worktree_probe(raw_cwd);
        if let WorktreeGitProbe::LinkedMainRepo(main_repo) = probe {
            let main_key = crate::models::path_key(&main_repo);
            return self.match_direct(&main_key);
        }

        // 3. Normal parent-directory longest-prefix match
        if let Some(hit) = self.match_prefix(&cwd_key) {
            return Some(hit);
        }

        // 4. Fallback for historical/deleted T3 or Orca worktrees ONLY when no explicit
        //    Git boundary (normal `.git` dir, submodule `.git` file, or I/O error) was hit.
        if probe == WorktreeGitProbe::MissingCwd {
            if let Some(wt_folder) = extract_t3_worktree_project_folder(&cwd_key)
                .or_else(|| extract_orca_worktree_project_folder(&cwd_key))
            {
                let mut folder_matches: Vec<&'a T> = self
                    .entries_desc
                    .iter()
                    .filter(|(_, p, _)| p.folder_name.to_lowercase() == wt_folder)
                    .map(|(_, _, item)| *item)
                    .collect();
                if folder_matches.len() == 1 {
                    return folder_matches.pop();
                }
                let mut display_matches: Vec<&'a T> = self
                    .entries_desc
                    .iter()
                    .filter(|(_, p, _)| {
                        p.display_name
                            .as_deref()
                            .is_some_and(|d| d.trim().to_lowercase() == wt_folder)
                    })
                    .map(|(_, _, item)| *item)
                    .collect();
                if display_matches.len() == 1 {
                    return display_matches.pop();
                }
            }
        }

        None
    }
}

#[cfg(test)]
pub(crate) fn match_managed_project<'a>(
    cwd: Option<&str>,
    sorted_projects: &'a [(String, &'a ProjectRecord)],
) -> Option<&'a ProjectRecord> {
    let matcher = ProjectCwdMatcher::from_items(sorted_projects.iter().map(|(_, p)| *p), |p| p);
    matcher.match_cwd(cwd)
}

const CACHE_FORMAT: &str = "range-v1";
const MAX_RANGE_DAYS: i64 = 36_600;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenRangeRow {
    pub date: String,
    pub project_id: Option<String>,
    pub project_name: String,
    #[serde(flatten)]
    pub usage: DailyTokenBucket,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenRangeCoverage {
    pub source_exists: bool,
    pub discovered_files: u32,
    pub parsed_files: u32,
    pub cached_files: u32,
    pub failed_files: u32,
    pub changing_files: u32,
    pub malformed_usage_lines: u64,
    pub cache_error: bool,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenRangeOverview {
    pub start_date: String,
    pub end_date: String,
    pub previous_start_date: String,
    pub previous_end_date: String,
    // Sparse rows for the selected and preceding ranges. Each row is one local
    // date and one managed project, or the single unassigned bucket.
    pub rows: Vec<TokenRangeRow>,
    pub coverage: TokenRangeCoverage,
}

pub(crate) fn has_bytes(haystack: &[u8], needle: &[u8]) -> bool {
    memchr::memmem::find(haystack, needle).is_some()
}

pub(crate) fn collect_files(directory: &Path, files: &mut Vec<PathBuf>, failures: &mut u32) {
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(_) => {
            *failures = failures.saturating_add(1);
            return;
        }
    };
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => {
                *failures = failures.saturating_add(1);
                continue;
            }
        };
        let file_type = match entry.file_type() {
            Ok(file_type) => file_type,
            Err(_) => {
                *failures = failures.saturating_add(1);
                continue;
            }
        };
        // Do not traverse directory links/junctions into unrelated data.
        if file_type.is_symlink() {
            continue;
        }
        let path = entry.path();
        if file_type.is_dir() {
            collect_files(&path, files, failures);
        } else if file_type.is_file()
            && path.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| ext.eq_ignore_ascii_case("jsonl"))
        {
            files.push(path);
        }
    }
}

// The cache stores local calendar days, so invalidate it when the local time
// zone's historical offsets change. Sampling both winter and summer also covers
// the usual daylight-saving transitions without depending on platform APIs.
pub(crate) fn timezone_key() -> String {
    let mut key = CACHE_FORMAT.to_string();
    for year in [1970, 1980, 1990, 2000, 2010, 2020, 2030, 2040, 2050] {
        for month in [1, 7] {
            let date = NaiveDate::from_ymd_opt(year, month, 1).unwrap().and_hms_opt(12, 0, 0).unwrap();
            let offset = Local.from_utc_datetime(&date).offset().local_minus_utc();
            key.push_str(&format!("|{offset}"));
        }
    }
    key
}

fn parse_dates(start: &str, end: &str, today: NaiveDate) -> Result<(NaiveDate, NaiveDate, NaiveDate, NaiveDate), String> {
    let start = NaiveDate::parse_from_str(start, "%Y-%m-%d").map_err(|_| "开始日期无效".to_string())?;
    let end = NaiveDate::parse_from_str(end, "%Y-%m-%d").map_err(|_| "结束日期无效".to_string())?;
    if start > end {
        return Err("开始日期不能晚于结束日期".to_string());
    }
    if end > today {
        return Err("结束日期不能晚于今天".to_string());
    }
    let days = (end - start).num_days() + 1;
    if days > MAX_RANGE_DAYS {
        return Err("单次查询不能超过 36600 天".to_string());
    }
    let previous_end = start.checked_sub_signed(Duration::days(1)).ok_or("日期范围超出限制")?;
    let previous_start = previous_end.checked_sub_signed(Duration::days(days - 1)).ok_or("日期范围超出限制")?;
    Ok((start, end, previous_start, previous_end))
}

pub fn get_token_usage_range_at(
    db: &Database,
    directory: &Path,
    start_date: &str,
    end_date: &str,
) -> Result<TokenRangeOverview, String> {
    let started = Instant::now();
    let (start, end, previous_start, previous_end) =
        parse_dates(start_date, end_date, Local::now().date_naive())?;

    let sync = crate::telemetry::sync_claude_files_at(db, directory, false)?;
    let earliest = previous_start.format("%Y-%m-%d").to_string();
    let latest = end.format("%Y-%m-%d").to_string();
    let daily_rows = crate::telemetry::query_claude_daily_rows(db, &earliest, &latest)?;

    let projects = db.list_projects()?;
    let project_matcher = ProjectCwdMatcher::from_items(&projects, |p| p);

    let mut aggregated: BTreeMap<(String, String), TokenRangeRow> = BTreeMap::new();
    for (date, cwd, usage) in daily_rows {
        let project = project_matcher.match_cwd(Some(&cwd));
        let project_id = project.map(|project| project.id.clone());
        let project_name = project
            .map(|project| {
                project
                    .display_name
                    .as_deref()
                    .filter(|name| !name.trim().is_empty())
                    .unwrap_or(&project.folder_name)
                    .to_string()
            })
            .unwrap_or_else(|| "未归属".to_string());
        let key = (date.clone(), project_id.clone().unwrap_or_default());
        let row = aggregated.entry(key).or_insert_with(|| TokenRangeRow {
            date,
            project_id,
            project_name,
            usage: DailyTokenBucket::default(),
        });
        row.usage.merge_from(&usage);
    }

    let coverage = TokenRangeCoverage {
        source_exists: sync.source_exists,
        discovered_files: sync.discovered_files,
        parsed_files: sync.parsed_files,
        cached_files: sync.cached_files,
        failed_files: sync.failed_files,
        changing_files: sync.changing_files,
        malformed_usage_lines: sync.malformed_usage_lines,
        cache_error: false,
        elapsed_ms: started.elapsed().as_millis() as u64,
    };

    Ok(TokenRangeOverview {
        start_date: start.format("%Y-%m-%d").to_string(),
        end_date: end.format("%Y-%m-%d").to_string(),
        previous_start_date: previous_start.format("%Y-%m-%d").to_string(),
        previous_end_date: previous_end.format("%Y-%m-%d").to_string(),
        rows: aggregated.into_values().collect(),
        coverage,
    })
}

pub fn get_token_usage_range(
    db: &Database,
    start_date: &str,
    end_date: &str,
) -> Result<TokenRangeOverview, String> {
    let directory = crate::claude_config::home_dir()
        .ok_or("无法定位用户主目录")?
        .join(".claude")
        .join("projects");
    get_token_usage_range_at(db, &directory, start_date, end_date)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenSessionRank {
    pub session_id: String,
    pub jsonl_path: String,
    pub title: String,
    pub project_id: Option<String>,
    pub project_name: String,
    pub project_path: Option<String>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_creation_tokens: u64,
    pub cache_read_tokens: u64,
    pub total_tokens: u64,
    pub billed_tokens: u64,
    pub cache_hit_rate: f64,
    pub messages: u64,
    pub last_active_ts: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenSessionLeaderboard {
    pub start_date: String,
    pub end_date: String,
    pub sessions: Vec<TokenSessionRank>,
    pub total_sessions_scanned: u32,
    pub elapsed_ms: u64,
}

fn extract_skill_name_from_boilerplate(text: &str) -> Option<String> {
    let first = text.lines().find(|l| !l.trim().is_empty())?.trim();
    let rest = first
        .strip_prefix("Base directory for this skill:")
        .or_else(|| first.strip_prefix("base directory for this skill:"))?
        .trim();
    let norm = rest.replace('\\', "/");
    let seg = norm
        .trim_end_matches('/')
        .rsplit('/')
        .find(|s| !s.is_empty())?;
    // Trim any trailing instructions pasted on the same line
    let clean = seg.split_whitespace().next().unwrap_or(seg).trim();
    if clean.is_empty() {
        None
    } else {
        Some(clean.to_string())
    }
}

fn extract_continuation_summary(text: &str) -> Option<String> {
    let lines: Vec<&str> = text.lines().map(str::trim).collect();
    for (idx, line) in lines.iter().enumerate() {
        let lower = line.to_lowercase();
        if lower.contains("primary request") || lower.starts_with("summary:") || lower.starts_with("1. primary request") {
            for next in lines.iter().skip(idx + 1).take(6) {
                let t = next.trim_start_matches(['-', '*', ' ', '#']);
                if t.len() >= 6 && !t.to_lowercase().starts_with("analysis") {
                    let s: String = t.chars().take(62).collect();
                    return Some(format!("[续接] {s}"));
                }
            }
        }
    }
    None
}

pub(crate) fn clean_claude_prompt_candidate(text: &str) -> (Option<String>, Option<String>, bool) {
    // Returns: (usable_title, detected_skill_name, is_boilerplate_fallback)
    let trimmed_all = text.trim();
    if trimmed_all.is_empty() {
        return (None, None, false);
    }
    let lower_head: String = trimmed_all.chars().take(160).collect::<String>().to_lowercase();

    if lower_head.starts_with("base directory for this skill:") {
        let skill = extract_skill_name_from_boilerplate(trimmed_all);
        return (None, skill, true);
    }

    if lower_head.starts_with("this session is being continued from a previous conversation") {
        let summary = extract_continuation_summary(trimmed_all);
        return (summary, None, true);
    }

    // Extract optional <command-name>/foo</command-name> + <command-args>bar</command-args>
    let mut cmd_name: Option<String> = None;
    let mut cmd_args: Option<String> = None;
    if let (Some(s), Some(e)) = (trimmed_all.find("<command-name>"), trimmed_all.find("</command-name>")) {
        if e > s + 14 {
            let v = trimmed_all[s + 14..e].trim();
            if !v.is_empty() {
                cmd_name = Some(v.to_string());
            }
        }
    }
    if let (Some(s), Some(e)) = (trimmed_all.find("<command-args>"), trimmed_all.find("</command-args>")) {
        if e > s + 14 {
            let v = trimmed_all[s + 14..e].trim();
            if !v.is_empty() {
                cmd_args = Some(v.to_string());
            }
        }
    }
    if let Some(cn) = cmd_name {
        let combined = match cmd_args {
            Some(ca) => format!("{cn} {ca}"),
            None => cn,
        };
        let title: String = combined.chars().take(72).collect();
        return (Some(title), None, false);
    }

    let mut in_tag_block = false;
    let mut kept_lines = Vec::new();
    for raw_line in trimmed_all.lines() {
        let l = raw_line.trim();
        if l.is_empty() {
            continue;
        }
        if l.starts_with("<system-reminder>")
            || l.starts_with("<local-command-caveat>")
            || l.starts_with("<ide_opened_file>")
            || l.starts_with("<ide_selection>")
            || l.starts_with("<user-prompt-submit-hook>")
        {
            if !l.contains("</") {
                in_tag_block = true;
            }
            continue;
        }
        if in_tag_block {
            if l.contains("</system-reminder>")
                || l.contains("</local-command-caveat>")
                || l.contains("</ide_opened_file>")
                || l.contains("</ide_selection>")
                || l.contains("</user-prompt-submit-hook>")
            {
                in_tag_block = false;
            }
            continue;
        }
        if l.starts_with("<command-")
            || l.starts_with("</command-")
            || l.starts_with("<local-command")
            || l.starts_with("</local-command")
            || l.starts_with("<system-")
            || l.starts_with("</system-")
            || l.starts_with("<ide_")
            || l.starts_with("</ide_")
        {
            continue;
        }
        kept_lines.push(l);
    }

    let cleaned = kept_lines.join(" ");
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        (None, None, false)
    } else {
        let title: String = trimmed.chars().take(72).collect();
        (Some(title), None, false)
    }
}

#[cfg(test)]
fn extract_first_prompt_title(path: &Path) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut reader = BufReader::with_capacity(16 * 1024, file);
    let mut line = Vec::new();
    let mut seen_skill: Option<String> = None;
    let mut fallback_title: Option<String> = None;

    for _ in 0..160 {
        line.clear();
        if reader.read_until(b'\n', &mut line).unwrap_or(0) == 0 {
            break;
        }
        if !has_bytes(&line, b"\"user\"") {
            continue;
        }
        let Ok(val) = serde_json::from_slice::<serde_json::Value>(&line) else {
            continue;
        };
        let is_user = val
            .get("type")
            .and_then(|v| v.as_str())
            .is_some_and(|t| t == "user")
            || val
                .get("message")
                .and_then(|m| m.get("role"))
                .and_then(|r| r.as_str())
                .is_some_and(|r| r == "user");
        if !is_user {
            continue;
        }
        let content = val
            .get("message")
            .and_then(|m| m.get("content"))
            .or_else(|| val.get("content"));
        let raw_text = match content {
            Some(serde_json::Value::String(s)) => Some(s.clone()),
            Some(serde_json::Value::Array(arr)) => arr.iter().find_map(|item| {
                if item.get("type").and_then(|v| v.as_str()) == Some("text") {
                    item.get("text").and_then(|v| v.as_str()).map(ToString::to_string)
                } else {
                    None
                }
            }),
            _ => None,
        };
        if let Some(text) = raw_text {
            let (candidate, skill, is_fallback) = clean_claude_prompt_candidate(&text);
            if let Some(sk) = skill {
                if seen_skill.is_none() {
                    seen_skill = Some(sk);
                }
            }
            if let Some(t) = candidate {
                if is_fallback {
                    if fallback_title.is_none() {
                        fallback_title = Some(t);
                    }
                    continue;
                }
                let final_title = if let Some(ref sk) = seen_skill {
                    if !t.contains(sk.as_str()) {
                        format!("[{sk}] {t}").chars().take(72).collect()
                    } else {
                        t
                    }
                } else {
                    t
                };
                return Some(final_title);
            }
        }
    }

    fallback_title.or_else(|| seen_skill.map(|sk| format!("[{sk}] 技能会话")))
}

pub fn get_token_session_leaderboard_at(
    db: &Database,
    directory: &Path,
    days: u32,
    limit: usize,
) -> Result<TokenSessionLeaderboard, String> {
    get_token_session_leaderboard_range_at(db, directory, days, limit, None, None)
}

pub(crate) fn load_claude_sessions_from_telemetry(
    db: &Database,
    start_date: Option<&str>,
    end_date: &str,
    limit: usize,
) -> Result<(Vec<TokenSessionRank>, u32, Option<String>), String> {
    let effective_limit = if limit == 0 { 0 } else { limit.clamp(1, 500) };
    let (raw_rows, total_sessions_scanned, earliest_seen) =
        crate::telemetry::query_claude_session_ranks(db, start_date, end_date, effective_limit)?;

    let projects = db.list_projects()?;
    let project_matcher = ProjectCwdMatcher::from_items(&projects, |p| p);

    let sessions = raw_rows
        .into_iter()
        .map(|c| {
            let project = project_matcher.match_cwd(c.cwd.as_deref());
            let project_id = project.map(|p| p.id.clone());
            let project_name = project
                .map(|p| {
                    p.display_name
                        .as_deref()
                        .filter(|name| !name.trim().is_empty())
                        .unwrap_or(&p.folder_name)
                        .to_string()
                })
                .unwrap_or_else(|| "未归属".to_string());
            let project_path = project.map(|p| p.path.clone()).or(c.cwd);
            let total = c
                .input_tokens
                .saturating_add(c.output_tokens)
                .saturating_add(c.cache_creation_tokens)
                .saturating_add(c.cache_read_tokens);
            let billed = c
                .input_tokens
                .saturating_add(c.output_tokens)
                .saturating_add(c.cache_creation_tokens);
            let cache_denom = c
                .input_tokens
                .saturating_add(c.cache_creation_tokens)
                .saturating_add(c.cache_read_tokens);
            let cache_hit_rate = if cache_denom > 0 {
                (c.cache_read_tokens as f64) / (cache_denom as f64)
            } else {
                0.0
            };
            TokenSessionRank {
                session_id: c.session_id,
                jsonl_path: c.file_path,
                title: c.title,
                project_id,
                project_name,
                project_path,
                input_tokens: c.input_tokens,
                output_tokens: c.output_tokens,
                cache_creation_tokens: c.cache_creation_tokens,
                cache_read_tokens: c.cache_read_tokens,
                total_tokens: total,
                billed_tokens: billed,
                cache_hit_rate,
                messages: c.messages,
                last_active_ts: c.last_active_ts,
            }
        })
        .collect();

    Ok((sessions, total_sessions_scanned, earliest_seen))
}

pub fn get_token_session_leaderboard_range_at(
    db: &Database,
    directory: &Path,
    days: u32,
    limit: usize,
    start_date: Option<&str>,
    end_date: Option<&str>,
) -> Result<TokenSessionLeaderboard, String> {
    let started = Instant::now();
    let clamped_limit = limit.clamp(1, 500);
    let today = Local::now().date_naive();
    let parse_opt_date = |raw: Option<&str>| -> Option<NaiveDate> {
        raw.map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"))
            .and_then(|s| NaiveDate::parse_from_str(s, "%Y-%m-%d").ok())
    };
    let is_all_time = start_date
        .map(|s| s.trim().eq_ignore_ascii_case("all"))
        .unwrap_or(false)
        || (start_date.is_none() && end_date.is_none() && days == 0);
    let end = parse_opt_date(end_date).unwrap_or(today).min(today);
    let start_opt = if is_all_time {
        None
    } else if let Some(s) = parse_opt_date(start_date) {
        Some(s.min(end))
    } else {
        let clamped_days = days.clamp(1, 3650) as i64;
        Some(end - Duration::days(clamped_days - 1))
    };
    let start_filter = start_opt.map(|d| d.format("%Y-%m-%d").to_string());
    let end_str = end.format("%Y-%m-%d").to_string();

    let _ = crate::telemetry::sync_claude_files_at(db, directory, false)?;
    let (raw_rows, total_sessions_scanned, earliest_seen) =
        crate::telemetry::query_claude_session_ranks(
            db,
            start_filter.as_deref(),
            &end_str,
            clamped_limit,
        )?;

    let projects = db.list_projects()?;
    let project_matcher = ProjectCwdMatcher::from_items(&projects, |p| p);

    let sessions = raw_rows
        .into_iter()
        .map(|c| {
            let project = project_matcher.match_cwd(c.cwd.as_deref());
            let project_id = project.map(|p| p.id.clone());
            let project_name = project
                .map(|p| {
                    p.display_name
                        .as_deref()
                        .filter(|name| !name.trim().is_empty())
                        .unwrap_or(&p.folder_name)
                        .to_string()
                })
                .unwrap_or_else(|| "未归属".to_string());
            let project_path = project.map(|p| p.path.clone()).or(c.cwd);
            let total = c
                .input_tokens
                .saturating_add(c.output_tokens)
                .saturating_add(c.cache_creation_tokens)
                .saturating_add(c.cache_read_tokens);
            let billed = c
                .input_tokens
                .saturating_add(c.output_tokens)
                .saturating_add(c.cache_creation_tokens);
            let cache_denom = c
                .input_tokens
                .saturating_add(c.cache_creation_tokens)
                .saturating_add(c.cache_read_tokens);
            let cache_hit_rate = if cache_denom > 0 {
                (c.cache_read_tokens as f64) / (cache_denom as f64)
            } else {
                0.0
            };
            TokenSessionRank {
                session_id: c.session_id,
                jsonl_path: c.file_path,
                title: c.title,
                project_id,
                project_name,
                project_path,
                input_tokens: c.input_tokens,
                output_tokens: c.output_tokens,
                cache_creation_tokens: c.cache_creation_tokens,
                cache_read_tokens: c.cache_read_tokens,
                total_tokens: total,
                billed_tokens: billed,
                cache_hit_rate,
                messages: c.messages,
                last_active_ts: c.last_active_ts,
            }
        })
        .collect();

    let resolved_start = start_filter
        .or(earliest_seen)
        .unwrap_or_else(|| end_str.clone());

    Ok(TokenSessionLeaderboard {
        start_date: resolved_start,
        end_date: end_str,
        sessions,
        total_sessions_scanned,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

pub fn get_token_session_leaderboard(
    db: &Database,
    days: u32,
    limit: usize,
) -> Result<TokenSessionLeaderboard, String> {
    get_token_session_leaderboard_range(db, days, limit, None, None)
}

pub fn get_token_session_leaderboard_range(
    db: &Database,
    days: u32,
    limit: usize,
    start_date: Option<&str>,
    end_date: Option<&str>,
) -> Result<TokenSessionLeaderboard, String> {
    let directory = crate::claude_config::home_dir()
        .ok_or("无法定位用户主目录")?
        .join(".claude")
        .join("projects");
    get_token_session_leaderboard_range_at(db, &directory, days, limit, start_date, end_date)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    fn record(date: &str, cwd: Option<&str>, id: &str, input: u64, output: u64, read: u64) -> String {
        serde_json::json!({"timestamp":format!("{date}T12:00:00+00:00"), "cwd":cwd, "message":{"id":id,"usage":{"input_tokens":input,"output_tokens":output,"cache_creation_input_tokens":10,"cache_read_input_tokens":read}}}).to_string() + "\n"
    }

    #[test]
    fn range_includes_old_logs_previous_period_unassigned_and_per_project_days() {
        let temp = tempdir().unwrap();
        let db = Database::open(&temp.path().join("db.sqlite")).unwrap();
        let project_dir = temp.path().join("demo");
        fs::create_dir_all(&project_dir).unwrap();
        let project = db.upsert_discovered_project(&project_dir.to_string_lossy(), true).unwrap();
        let logs = temp.path().join("logs").join("nested");
        fs::create_dir_all(&logs).unwrap();
        let mut data = record("2024-01-01", Some(&project.path), "previous", 10, 4, 20);
        data += &record("2024-01-03", Some(&project.path), "streamed", 100, 5, 1000);
        data += &record("2024-01-03", Some(&project.path), "streamed", 100, 20, 1000);
        data += &record("2024-01-04", None, "other", 30, 2, 0);
        // The other file has no cwd, so its usage must remain unassigned.
        fs::write(logs.join("one.jsonl"), data).unwrap();
        fs::write(logs.join("two.jsonl"), record("2024-01-04", None, "unassigned", 40, 3, 0)).unwrap();
        let first = get_token_usage_range_at(&db, &temp.path().join("logs"), "2024-01-03", "2024-01-04").unwrap();
        assert_eq!(first.previous_start_date, "2024-01-01");
        assert_eq!(first.previous_end_date, "2024-01-02");
        assert_eq!(first.coverage.parsed_files, 2);
        let day = first.rows.iter().find(|row| row.date == "2024-01-03").unwrap();
        assert_eq!(day.project_id.as_deref(), Some(project.id.as_str()));
        assert_eq!(day.usage.total_tokens(), 1130);
        assert_eq!(day.usage.messages, 1);
        assert!(first.rows.iter().any(|row| row.date == "2024-01-01"));
        assert!(first.rows.iter().any(|row| row.date == "2024-01-04" && row.project_id.is_none() && row.usage.input_tokens == 40));
        let cached = get_token_usage_range_at(&db, &temp.path().join("logs"), "2024-01-04", "2024-01-04").unwrap();
        assert_eq!(cached.coverage.cached_files, 2);
        assert_eq!(cached.coverage.parsed_files, 0);
    }

    #[test]
    fn missing_source_malformed_lines_and_zero_usage_are_not_silently_conflated() {
        let temp = tempdir().unwrap();
        let db = Database::open(&temp.path().join("db.sqlite")).unwrap();
        let missing = get_token_usage_range_at(&db, &temp.path().join("missing"), "2024-01-03", "2024-01-03").unwrap();
        assert!(!missing.coverage.source_exists);
        assert!(missing.rows.is_empty());
        let logs = temp.path().join("logs");
        fs::create_dir_all(&logs).unwrap();
        let zero = serde_json::json!({"timestamp":"2024-01-03T12:00:00+00:00", "message":{"id":"zero", "usage":{"input_tokens":0,"output_tokens":0}}}).to_string();
        fs::write(logs.join("log.jsonl"), format!("{zero}\n{{\"usage\":broken\n")).unwrap();
        let result = get_token_usage_range_at(&db, &logs, "2024-01-03", "2024-01-03").unwrap();
        assert_eq!(result.coverage.malformed_usage_lines, 1);
        assert_eq!(result.rows[0].usage.messages, 1);
        assert_eq!(result.rows[0].usage.total_tokens(), 0);
        let cached = get_token_usage_range_at(&db, &logs, "2024-01-03", "2024-01-03").unwrap();
        assert_eq!(cached.coverage.malformed_usage_lines, 1);
    }

    #[test]
    fn validates_ranges_and_previous_period_across_years() {
        let today = NaiveDate::from_ymd_opt(2025, 12, 31).unwrap();
        let (_, _, first, last) = parse_dates("2025-01-01", "2025-01-03", today).unwrap();
        assert_eq!(first.to_string(), "2024-12-29");
        assert_eq!(last.to_string(), "2024-12-31");
        assert!(parse_dates("2025-02-01", "2025-01-01", today).is_err());
        assert!(parse_dates("2025-01-01", "2026-01-01", today).is_err());
        assert!(parse_dates("bad", "2025-01-01", today).is_err());
    }

    #[test]
    fn prunes_deleted_files_from_cache_when_scan_succeeds() {
        let temp = tempdir().unwrap();
        let db = Database::open(&temp.path().join("db.sqlite")).unwrap();
        let logs = temp.path().join("logs");
        fs::create_dir_all(&logs).unwrap();
        let keep = logs.join("keep.jsonl");
        let gone = logs.join("gone.jsonl");
        fs::write(&keep, record("2024-01-03", None, "a", 10, 2, 0)).unwrap();
        fs::write(&gone, record("2024-01-03", None, "b", 20, 4, 0)).unwrap();
        let _ = get_token_usage_range_at(&db, &logs, "2024-01-03", "2024-01-03").unwrap();
        assert_eq!(db.get_token_cache_stats().unwrap().range_entry_count, 2);
        fs::remove_file(&gone).unwrap();
        let second = get_token_usage_range_at(&db, &logs, "2024-01-03", "2024-01-03").unwrap();
        assert_eq!(second.coverage.cached_files, 1);
        assert_eq!(db.get_token_cache_stats().unwrap().range_entry_count, 1);
        let cleared = db.clear_token_usage_cache().unwrap();
        assert_eq!(cleared, 1);
        assert_eq!(db.get_token_cache_stats().unwrap().range_entry_count, 0);
    }

    #[test]
    fn session_leaderboard_ranks_by_tokens_and_extracts_title() {
        let temp = tempdir().unwrap();
        let db = Database::open(&temp.path().join("db.sqlite")).unwrap();
        let project_dir = temp.path().join("alpha");
        fs::create_dir_all(&project_dir).unwrap();
        let project = db.upsert_discovered_project(&project_dir.to_string_lossy(), true).unwrap();
        let logs = temp.path().join("claude_logs");
        fs::create_dir_all(&logs).unwrap();
        let today = Local::now().date_naive().format("%Y-%m-%d").to_string();

        let user_line = serde_json::json!({
            "type": "user",
            "message": { "role": "user", "content": "Refactor token cache pipeline" }
        })
        .to_string()
            + "\n";
        let big = format!(
            "{}{}",
            user_line,
            record(&today, Some(&project.path), "m1", 500, 120, 4000)
        );
        let small = record(&today, Some(&project.path), "m2", 50, 10, 100);
        fs::write(logs.join("sess-big.jsonl"), big).unwrap();
        fs::write(logs.join("sess-small.jsonl"), small).unwrap();

        let board = get_token_session_leaderboard_at(&db, &logs, 7, 10).unwrap();
        assert_eq!(board.total_sessions_scanned, 2);
        assert_eq!(board.sessions.len(), 2);
        assert_eq!(board.sessions[0].session_id, "sess-big");
        assert_eq!(board.sessions[0].title, "Refactor token cache pipeline");
        assert_eq!(board.sessions[0].project_id.as_deref(), Some(project.id.as_str()));
        assert!(board.sessions[0].total_tokens > board.sessions[1].total_tokens);
        assert!(board.sessions[0].cache_hit_rate > 0.8);
    }

    #[test]
    fn session_leaderboard_supports_exact_date_range_and_all_time() {
        let temp = tempdir().unwrap();
        let db = Database::open(&temp.path().join("db.sqlite")).unwrap();
        let logs = temp.path().join("claude_logs");
        fs::create_dir_all(&logs).unwrap();

        let old_day = "2024-03-10";
        let mid_day = "2024-03-15";
        let today = Local::now().date_naive().format("%Y-%m-%d").to_string();

        // One session spans old_day and today; another only ran on mid_day
        let multi = format!(
            "{}{}",
            record(old_day, None, "m-old", 300, 100, 600),
            record(&today, None, "m-now", 900, 300, 2000)
        );
        let mid_only = record(mid_day, None, "m-mid", 200, 50, 250);
        fs::write(logs.join("sess-multi.jsonl"), multi).unwrap();
        fs::write(logs.join("sess-mid.jsonl"), mid_only).unwrap();

        // Query only old_day: must exclude today's tokens and mid_only
        let single_day = get_token_session_leaderboard_range_at(
            &db,
            &logs,
            14,
            10,
            Some(old_day),
            Some(old_day),
        )
        .unwrap();
        assert_eq!(single_day.start_date, old_day);
        assert_eq!(single_day.end_date, old_day);
        assert_eq!(single_day.sessions.len(), 1);
        assert_eq!(single_day.sessions[0].session_id, "sess-multi");
        assert_eq!(single_day.sessions[0].total_tokens, 1010);

        // Query all-time: includes both sessions and sums multi across both dates
        let all_board = get_token_session_leaderboard_range_at(
            &db,
            &logs,
            0,
            10,
            Some("all"),
            None,
        )
        .unwrap();
        assert_eq!(all_board.start_date, old_day);
        assert_eq!(all_board.sessions.len(), 2);
        assert_eq!(all_board.sessions[0].session_id, "sess-multi");
        assert_eq!(all_board.sessions[0].total_tokens, 4220);
    }

    #[test]
    fn cleans_skill_and_compaction_boilerplate_from_claude_titles() {
        let temp = tempdir().unwrap();
        let fp = temp.path().join("skill-sess.jsonl");
        let l1 = serde_json::json!({
            "type": "user",
            "message": { "role": "user", "content": "Base directory for this skill: C:\\Users\\baozi\\.claude\\skills\\grill-me\n\nInstructions..." }
        });
        let l2 = serde_json::json!({
            "type": "user",
            "message": { "role": "user", "content": "<system-reminder>\ninternal\n</system-reminder>\n帮我重构年审视频分镜脚本" }
        });
        fs::write(&fp, format!("{l1}\n{l2}\n")).unwrap();
        let title = extract_first_prompt_title(&fp).unwrap();
        assert_eq!(title, "[grill-me] 帮我重构年审视频分镜脚本");

        let fp2 = temp.path().join("compact-sess.jsonl");
        let c1 = serde_json::json!({
            "type": "user",
            "message": { "role": "user", "content": "This session is being continued from a previous conversation that ran out of context.\nSummary:\n- 优化试算表导出公式重算链路\n" }
        });
        fs::write(&fp2, format!("{c1}\n")).unwrap();
        let title2 = extract_first_prompt_title(&fp2).unwrap();
        assert!(title2.contains("[续接]") && title2.contains("优化试算表导出公式重算链路"));
    }

    #[test]
    fn resolves_relative_gitdir_with_parent_segments_and_matches_main_project() {
        let temp = tempdir().unwrap();
        let db = Database::open(&temp.path().join("db.sqlite")).unwrap();

        let main_repo = temp.path().join("repos").join("alpha");
        let worktree = temp.path().join("custom_t3").join("worktrees").join("alpha-wt").join("feat-x");
        let nested_cwd = worktree.join("src").join("nested");
        fs::create_dir_all(main_repo.join(".git").join("worktrees").join("feat-x")).unwrap();
        fs::create_dir_all(&nested_cwd).unwrap();
        fs::write(
            worktree.join(".git"),
            "gitdir: ../../../../repos/alpha/.git/worktrees/feat-x\n",
        )
        .unwrap();

        let resolved = resolve_git_worktree_main_repo(&nested_cwd.to_string_lossy())
            .expect("relative gitdir with .. should resolve main repo");
        assert!(
            !resolved.contains(".."),
            "resolved main repo must not contain uncollapsed '..': {resolved}"
        );
        assert_eq!(
            norm_path_lower(&resolved),
            norm_path_lower(&main_repo.to_string_lossy())
        );

        let project = db
            .upsert_discovered_project(&main_repo.to_string_lossy(), true)
            .unwrap();
        let projects = [project];
        let sorted_projects: Vec<(String, &ProjectRecord)> = projects
            .iter()
            .map(|p| (norm_path_lower(&p.path), p))
            .collect();
        let matched = match_managed_project(Some(&nested_cwd.to_string_lossy()), &sorted_projects)
            .expect("custom worktree with relative gitdir should attribute to main repo");
        assert_eq!(matched.id, projects[0].id);
    }

    #[test]
    fn rejects_non_dot_git_and_submodule_gitdir_and_caches_results() {
        let temp = tempdir().unwrap();

        // 1. Non-.git directory containing "worktrees" must be rejected
        let fake_wt = temp.path().join("worktrees").join("fake-bare");
        fs::create_dir_all(&fake_wt).unwrap();
        fs::write(
            fake_wt.join(".git"),
            "gitdir: ../../bare.git/worktrees/feat-x\n",
        )
        .unwrap();
        assert_eq!(parse_git_worktree_main_repo_dir(&fake_wt), None);

        // 2. Submodule .git file must be rejected
        let sub_dir = temp.path().join("worktrees").join("submod");
        fs::create_dir_all(&sub_dir).unwrap();
        fs::write(
            sub_dir.join(".git"),
            "gitdir: ../../repo/.git/modules/submod\n",
        )
        .unwrap();
        assert_eq!(parse_git_worktree_main_repo_dir(&sub_dir), None);

        // 3. Cached positive & negative lookups avoid re-reading disk within TTL
        let repo_root = temp.path().join("main-repo");
        let live_wt = temp.path().join("worktrees").join("live");
        fs::create_dir_all(repo_root.join(".git").join("worktrees").join("live")).unwrap();
        fs::create_dir_all(&live_wt).unwrap();
        let dot_git = live_wt.join(".git");
        fs::write(
            &dot_git,
            "gitdir: ../../main-repo/.git/worktrees/live\n",
        )
        .unwrap();

        let live_str = live_wt.to_string_lossy().to_string();
        let first = resolve_git_worktree_main_repo(&live_str);
        assert_eq!(
            first.as_deref().map(norm_path_lower),
            Some(norm_path_lower(&repo_root.to_string_lossy()))
        );

        // Remove .git on disk: cache hit still returns prior value (normalized slash variant too)
        fs::remove_file(&dot_git).unwrap();
        let alt_slash = format!("{}/", live_str.replace('\\', "/"));
        assert_eq!(resolve_git_worktree_main_repo(&alt_slash), first);

        // After evicting only this test's entry, disk absence is observed and negative result is cached
        evict_git_worktree_main_repo_cache_entry(&live_str);
        assert_eq!(resolve_git_worktree_main_repo(&live_str), None);
        fs::write(
            &dot_git,
            "gitdir: ../../main-repo/.git/worktrees/live\n",
        )
        .unwrap();
        assert_eq!(resolve_git_worktree_main_repo(&live_str), None);
        // Uncached helper still sees live disk immediately (used by t3code worktree safety scan)
        assert_eq!(
            parse_git_worktree_main_repo_dir(&live_wt)
                .map(|p| norm_path_lower(&p.to_string_lossy())),
            Some(norm_path_lower(&repo_root.to_string_lossy()))
        );
        {
            let mut cache = worktree_main_repo_cache().lock().unwrap();
            let entry = cache.entries.get_mut(&norm_path_lower(&live_str)).unwrap();
            entry.inserted_at = cache_now() - WORKTREE_MAIN_REPO_CACHE_TTL;
        }
        assert_eq!(resolve_git_worktree_main_repo(&live_str), first);
    }

    #[test]
    fn attributes_arbitrary_linked_git_worktree_and_prevents_same_folder_stealing() {
        let temp = tempdir().unwrap();
        let db = Database::open(&temp.path().join("db.sqlite")).unwrap();

        // 1. Ordinary `git worktree add` outside any `\worktrees\` directory must attribute to main repo
        let managed_repo = temp.path().join("code").join("alpha");
        let sibling_wt = temp.path().join("wt-external").join("alpha-feat-x");
        fs::create_dir_all(managed_repo.join(".git").join("worktrees").join("alpha-feat-x")).unwrap();
        fs::create_dir_all(&sibling_wt).unwrap();
        fs::write(
            sibling_wt.join(".git"),
            "gitdir: ../../code/alpha/.git/worktrees/alpha-feat-x\n",
        )
        .unwrap();

        let project = db
            .upsert_discovered_project(&managed_repo.to_string_lossy(), true)
            .unwrap();
        let projects = [project];
        let matcher = ProjectCwdMatcher::from_items(&projects, |p| p);

        // Deeply nested directory (> 8 levels below worktree root) must still resolve main repo
        let deep_nested = sibling_wt
            .join("a")
            .join("b")
            .join("c")
            .join("d")
            .join("e")
            .join("f")
            .join("g")
            .join("h")
            .join("i");
        fs::create_dir_all(&deep_nested).unwrap();
        let hit = matcher
            .match_cwd(Some(&deep_nested.to_string_lossy()))
            .expect("deeply nested linked git worktree outside \\worktrees\\ must resolve to managed main repo");
        assert_eq!(hit.id, projects[0].id);

        // 2. Managed parent folder (e.g. `sandbox`) must NOT hijack a linked worktree under it
        //    that points to a different managed project (`alpha`)!
        let managed_parent = temp.path().join("managed-sandbox");
        let nested_wt = managed_parent.join("work-alpha");
        let nested_wt_sub = nested_wt.join("packages").join("core");
        fs::create_dir_all(managed_repo.join(".git").join("worktrees").join("work-alpha")).unwrap();
        fs::create_dir_all(&nested_wt_sub).unwrap();
        fs::write(
            nested_wt.join(".git"),
            "gitdir: ../../code/alpha/.git/worktrees/work-alpha\n",
        )
        .unwrap();
        let parent_project = db
            .upsert_discovered_project(&managed_parent.to_string_lossy(), true)
            .unwrap();
        let two_projects = [projects[0].clone(), parent_project.clone()];
        let two_matcher = ProjectCwdMatcher::from_items(&two_projects, |p| p);
        let nested_hit = two_matcher
            .match_cwd(Some(&nested_wt_sub.to_string_lossy()))
            .expect("linked worktree inside a managed parent dir must resolve to its real main repo");
        assert_eq!(
            nested_hit.id, projects[0].id,
            "managed parent folder must not hijack linked worktree belonging to another repo"
        );
        // Meanwhile, a regular non-worktree subdir inside `managed-sandbox` still matches parent
        let normal_sub = managed_parent.join("notes").join("drafts");
        fs::create_dir_all(&normal_sub).unwrap();
        let parent_hit = two_matcher
            .match_cwd(Some(&normal_sub.to_string_lossy()))
            .expect("normal subdirectory under managed parent should still match parent");
        assert_eq!(parent_hit.id, parent_project.id);

        // 3. Live `.t3/worktrees/alpha/other` whose `.git` actually points to an UNMANAGED repo
        //    must NOT be mis-attributed by folder_name to the managed `alpha` project!
        let unmanaged_repo = temp.path().join("sandbox").join("alpha");
        let misleading_t3_wt = temp
            .path()
            .join(".t3")
            .join("worktrees")
            .join("alpha")
            .join("unmanaged-branch");
        fs::create_dir_all(
            unmanaged_repo
                .join(".git")
                .join("worktrees")
                .join("unmanaged-branch"),
        )
        .unwrap();
        fs::create_dir_all(&misleading_t3_wt).unwrap();
        fs::write(
            misleading_t3_wt.join(".git"),
            "gitdir: ../../../../sandbox/alpha/.git/worktrees/unmanaged-branch\n",
        )
        .unwrap();
        assert!(
            matcher
                .match_cwd(Some(&misleading_t3_wt.to_string_lossy()))
                .is_none(),
            "live .git pointing to unmanaged repo must not falsely attribute via folder_name"
        );

        // 4. Historical/deleted `.t3/worktrees/alpha/gone-branch` (no `.git` on disk) still falls back cleanly
        let deleted_t3_wt = temp
            .path()
            .join(".t3")
            .join("worktrees")
            .join("alpha")
            .join("gone-branch");
        let hist_hit = matcher
            .match_cwd(Some(&deleted_t3_wt.to_string_lossy()))
            .expect("deleted historical .t3 worktree should fall back to unique folder_name");
        assert_eq!(hist_hit.id, projects[0].id);
    }

    #[test]
    fn p1_01_and_p2_01_extended_paths_git_boundaries_drive_relative_and_bounded_cache() {
        let temp = tempdir().unwrap();
        let db = Database::open(&temp.path().join("p201.db")).unwrap();

        // 1. Extended drive (`\\?\C:\...`) and UNC (`\\?\UNC\...` vs `\\...`) equivalence in path_key
        assert_eq!(
            norm_path_lower(r"\\?\C:\Repos\中文项目\"),
            norm_path_lower(r"c:/repos/中文项目")
        );
        assert_eq!(norm_path_lower(r"\\?\C:\"), norm_path_lower(r"C:\"));
        assert_eq!(
            norm_path_lower(r"\\?\UNC\Server\Share\Repo\"),
            norm_path_lower(r"\\server\share\repo")
        );

        // Lexical folding: root overflow, UNC, extended drive, cross-drive absolute
        assert_eq!(
            normalize_path_lexical(Path::new(r"C:\..\..\..\repos\alpha")),
            PathBuf::from(r"C:\repos\alpha")
        );
        assert_eq!(
            normalize_path_lexical(Path::new(r"\\?\UNC\srv\sh\a\b\..\..\repo")),
            PathBuf::from(r"\\?\UNC\srv\sh\repo")
        );

        // 2. Managed project registered with plain drive path, worktree `.git` uses `\\?\` extended drive prefix
        let alpha_repo = temp.path().join("中文目录").join("alpha");
        let ext_wt = temp.path().join("ext_wt").join("feat-ext");
        fs::create_dir_all(alpha_repo.join(".git").join("worktrees").join("feat-ext")).unwrap();
        fs::create_dir_all(&ext_wt).unwrap();
        let verbatim_gitdir = format!(
            r"\\?\{}\.git\worktrees\feat-ext",
            alpha_repo.to_string_lossy().trim_start_matches(r"\\?\")
        );
        fs::write(ext_wt.join(".git"), format!("gitdir: {verbatim_gitdir}\n")).unwrap();

        let alpha = db
            .upsert_discovered_project(&alpha_repo.to_string_lossy(), true)
            .unwrap();
        let projects = [alpha.clone()];
        let matcher = ProjectCwdMatcher::from_items(&projects, |p| p);

        // Exact managed root hit MUST perform 0 disk probes
        let alpha_str = alpha_repo.to_string_lossy().to_string();
        let before_exact = test_disk_probes_for_key(&alpha_str);
        assert_eq!(
            matcher.match_cwd(Some(&alpha_str)).map(|p| p.id.as_str()),
            Some(alpha.id.as_str())
        );
        assert_eq!(
            test_disk_probes_for_key(&alpha_str),
            before_exact,
            "exact managed project root match must perform 0 disk I/O"
        );

        // Extended drive prefix in both cwd and gitdir resolves to managed `alpha`
        let ext_wt_verbatim = format!(
            r"\\?\{}",
            ext_wt.to_string_lossy().trim_start_matches(r"\\?\")
        );
        assert_eq!(
            matcher.match_cwd(Some(&ext_wt_verbatim)).map(|p| p.id.as_str()),
            Some(alpha.id.as_str()),
            "\\?\\ extended drive prefix worktree must attribute to plain-drive managed project"
        );

        // 3. Explicit Git boundary under `orca/workspaces/alpha/wt/`:
        //    both normal `.git` dir AND submodule `.git` file MUST NOT fall back to historical name matching!
        let outside = temp.path().join("outside/orca/workspaces/alpha");
        let plain = outside.join("plain");
        fs::create_dir_all(&plain).unwrap();
        assert!(matcher.match_cwd(Some(&plain.to_string_lossy())).is_none());
        assert_eq!(
            matcher.match_cwd(Some(&outside.join("deleted").to_string_lossy())).map(|p| &p.id),
            Some(&alpha.id)
        );

        let orca_normal_git = temp
            .path()
            .join("orca")
            .join("workspaces")
            .join("alpha")
            .join("independent-repo");
        fs::create_dir_all(orca_normal_git.join(".git")).unwrap();
        assert_eq!(
            resolve_git_worktree_probe(&orca_normal_git.to_string_lossy()),
            WorktreeGitProbe::OtherGitBoundary
        );
        assert!(
            matcher.match_cwd(Some(&orca_normal_git.to_string_lossy())).is_none(),
            "independent normal .git repo under orca/workspaces/alpha must NOT fall back to alpha"
        );

        let orca_submod = temp
            .path()
            .join("orca")
            .join("workspaces")
            .join("alpha")
            .join("submod-wt");
        fs::create_dir_all(&orca_submod).unwrap();
        fs::write(
            orca_submod.join(".git"),
            "gitdir: ../../../../other/.git/modules/sub\n",
        )
        .unwrap();
        assert_eq!(
            resolve_git_worktree_probe(&orca_submod.to_string_lossy()),
            WorktreeGitProbe::OtherGitBoundary
        );
        assert!(
            matcher.match_cwd(Some(&orca_submod.to_string_lossy())).is_none(),
            "submodule .git/modules/... pointer under orca/workspaces/alpha must NOT fall back to alpha"
        );

        // 4. Drive-relative path (`C:relative`) must never resolve against process cwd or match
        let rel_wt = temp.path().join("drive-rel-wt");
        fs::create_dir_all(&rel_wt).unwrap();
        fs::write(rel_wt.join(".git"), "gitdir: C:relative/.git/worktrees/x\n").unwrap();
        assert_eq!(parse_git_worktree_main_repo_dir(&rel_wt), None);
        assert_eq!(
            resolve_git_worktree_probe("C:relative\\sub"),
            WorktreeGitProbe::OtherGitBoundary
        );

        // 5. 10,000 repeated lookups within TTL perform only 1 disk probe; advancing mock clock re-probes
        let hot_wt = temp.path().join("hot-wt");
        fs::create_dir_all(alpha_repo.join(".git").join("worktrees").join("hot-wt")).unwrap();
        fs::create_dir_all(&hot_wt).unwrap();
        fs::write(
            hot_wt.join(".git"),
            format!("gitdir: {}\n", alpha_repo.join(".git").join("worktrees").join("hot-wt").display()),
        )
        .unwrap();
        let hot_str = hot_wt.to_string_lossy().to_string();
        evict_git_worktree_main_repo_cache_entry(&hot_str);
        let p0 = test_disk_probes_for_key(&hot_str);
        for _ in 0..10_000 {
            assert!(resolve_git_worktree_main_repo(&hot_str).is_some());
        }
        let p1 = test_disk_probes_for_key(&hot_str);
        assert_eq!(p1 - p0, 1, "10,000 hits within TTL must only probe disk once");

        // Advance injectable thread-local clock beyond TTL -> re-probes once
        TEST_CLOCK_OFFSET_MS.with(|c| c.set(c.get() + 6_000));
        assert!(resolve_git_worktree_main_repo(&hot_str).is_some());
        let p2 = test_disk_probes_for_key(&hot_str);
        assert_eq!(p2 - p1, 1, "expired entry must re-probe disk once");

        // 6. Bounded LRU eviction (>1,024 distinct keys does NOT clear entire cache; hot key survives!)
        for i in 0..1_030 {
            let synthetic = temp.path().join(format!("synthetic_missing_{i}"));
            let _ = resolve_git_worktree_probe(&synthetic.to_string_lossy());
            if i % 200 == 0 {
                // Keep `hot_str` recently used
                let _ = resolve_git_worktree_probe(&hot_str);
            }
        }
        let cache_len = worktree_main_repo_cache().lock().unwrap().entries.len();
        assert!(
            (1_000..=WORKTREE_MAIN_REPO_CACHE_MAX_ENTRIES).contains(&cache_len),
            "cache must evict boundedly via LRU instead of clearing all entries, got len={cache_len}"
        );
        let p3 = test_disk_probes_for_key(&hot_str);
        assert!(resolve_git_worktree_main_repo(&hot_str).is_some());
        assert_eq!(
            test_disk_probes_for_key(&hot_str),
            p3,
            "recently accessed hot key must survive 1,030-key bounded LRU eviction"
        );
        TEST_CLOCK_OFFSET_MS.with(|c| c.set(0));

        // 7. Concurrent cold queries for the same uncached key share a single probe (single-flight)
        let sf_dir = temp.path().join("single-flight-cold");
        fs::create_dir_all(&sf_dir).unwrap();
        let sf_str = sf_dir.to_string_lossy().to_string();
        evict_git_worktree_main_repo_cache_entry(&sf_str);
        let p_sf0 = test_disk_probes_for_key(&sf_str);
        let barrier = Arc::new(std::sync::Barrier::new(8));
        let mut handles = Vec::new();
        for _ in 0..8 {
            let b = Arc::clone(&barrier);
            let s = sf_str.clone();
            handles.push(std::thread::spawn(move || {
                b.wait();
                resolve_git_worktree_probe(&s)
            }));
        }
        for h in handles {
            assert_eq!(h.join().unwrap(), WorktreeGitProbe::NoGitBoundary);
        }
        let p_sf1 = test_disk_probes_for_key(&sf_str);
        assert!(
            p_sf1 - p_sf0 <= 2,
            "concurrent cold probes for same key should coalesce via single-flight (got {})",
            p_sf1 - p_sf0
        );
    }
}
