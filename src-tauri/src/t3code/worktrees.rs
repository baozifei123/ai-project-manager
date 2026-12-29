use super::*;
use crate::models::{normalize_display_path, path_key, ProjectRecord};
use chrono::{DateTime, Utc};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use uuid::Uuid;

#[cfg(windows)]
use std::os::windows::process::CommandExt;
// ============================================================================
// 4. Worktree Scanner & Safe Cleanup
// ============================================================================

fn dir_size_bounded(root: &Path, max_entries: usize) -> u64 {
    let mut total = 0u64;
    let mut stack = vec![root.to_path_buf()];
    let mut visited = 0usize;
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            visited += 1;
            if visited > max_entries {
                return total;
            }
            let p = entry.path();
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    total = total.saturating_add(meta.len());
                } else if meta.is_dir() && !meta.file_type().is_symlink() {
                    stack.push(p);
                }
            }
        }
    }
    total
}

fn canonical_path_key(path: &Path) -> String {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let s = resolved.to_string_lossy();
    path_key(&s)
}

/// Strictly verifies that `dir` is a genuine Git linked worktree:
/// 1. `<dir>/.git` is a file containing `gitdir: <repo>/.git/worktrees/<name>`;
/// 2. `<repo>/.git/worktrees/<name>` exists as a directory with a `gitdir` back-pointer file;
/// 3. The `gitdir` back-pointer resolves canonically back to `dir` itself.
///
/// Rejects submodules (`.../.git/modules/<name>`), `--separate-git-dir` repositories, and
/// forged/stale `.git` files so external directories cannot be misclassified as worktrees.
fn verify_linked_git_worktree_dir(dir: &Path) -> Option<PathBuf> {
    let (gd_path, repo_root) =
        crate::token_usage_range::parse_git_worktree_gitdir_and_main_repo(dir)?;
    if !gd_path.is_dir() {
        return None;
    }
    let back_gitdir_file = gd_path.join("gitdir");
    if !back_gitdir_file.is_file() {
        return None;
    }
    let back_raw = fs::read_to_string(&back_gitdir_file).ok()?;
    let back_line = back_raw.lines().next()?.trim();
    if back_line.is_empty() {
        return None;
    }
    let back_path = {
        let p = PathBuf::from(back_line);
        if p.is_absolute() {
            p
        } else {
            gd_path.join(p)
        }
    };
    // Git writes `<worktree>/.git` into `<admin>/gitdir`; accept `<worktree>/.git` or `<worktree>`.
    let back_wt_dir = if back_path
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case(".git"))
    {
        back_path.parent()?.to_path_buf()
    } else {
        back_path
    };
    let canon_dir = fs::canonicalize(dir).ok()?;
    let canon_back = fs::canonicalize(&back_wt_dir).ok()?;
    if canon_dir != canon_back {
        return None;
    }
    Some(repo_root)
}

struct GitWorktreeSafetyProbe {
    branch: Option<String>,
    dirty_count: u32,
    unpushed_count: u32,
    parent_repo: Option<String>,
    unknown_risk_reasons: Vec<String>,
}

fn probe_git_worktree_safety(dir: &Path) -> GitWorktreeSafetyProbe {
    let mut branch: Option<String> = None;
    let mut dirty_count: u32 = 0;
    let mut unpushed_count: u32 = 0;
    let mut parent_repo: Option<String> = None;
    let mut unknown_risk_reasons: Vec<String> = Vec::new();
    let mut status_ok = false;
    let mut is_detached_head = false;

    // Detect parent repo via verified bidirectional linked worktree `.git` pointer first,
    // falling back to lexical parsing for display only.
    if let Some(repo_root) = verify_linked_git_worktree_dir(dir)
        .or_else(|| crate::token_usage_range::parse_git_worktree_main_repo_dir(dir))
    {
        if repo_root.is_dir() {
            parent_repo = Some(normalize_display_path(&repo_root.to_string_lossy()));
        }
    }

    let mut status_cmd = Command::new("git");
    #[cfg(windows)]
    status_cmd.creation_flags(CREATE_NO_WINDOW);
    match status_cmd
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(["status", "--porcelain=v1", "-b", "--untracked-files=all", "--ignore-submodules=none"])
        .current_dir(dir)
        .output()
    {
        Ok(out) if out.status.success() && out.stderr.is_empty() => {
            status_ok = true;
            let stdout = String::from_utf8_lossy(&out.stdout);
            for (idx, line) in stdout.lines().enumerate() {
                if idx == 0 && line.starts_with("## ") {
                    let header = line.trim_start_matches("## ");
                    let b = header.split("...").next().unwrap_or("").trim();
                    if b.eq_ignore_ascii_case("HEAD (no branch)") || b.is_empty() {
                        is_detached_head = true;
                    } else if let Some(unborn) = b.strip_prefix("No commits yet on ") {
                        let name = unborn.trim();
                        if !name.is_empty() {
                            branch = Some(name.to_string());
                        } else {
                            is_detached_head = true;
                        }
                    } else {
                        branch = Some(b.to_string());
                    }
                } else if !line.trim().is_empty() {
                    dirty_count += 1;
                }
            }
            if is_detached_head || branch.is_none() {
                is_detached_head = true;
                unknown_risk_reasons.push("处于游离 HEAD（detached HEAD）".to_string());
            }
        }
        _ => {
            unknown_risk_reasons.push("Git 状态探测失败（无法确认是否脏工作区）".to_string());
        }
    }

    if status_ok {
        let mut rev_cmd = Command::new("git");
        #[cfg(windows)]
        rev_cmd.creation_flags(CREATE_NO_WINDOW);
        match rev_cmd
            .args(["rev-list", "--count", "@{u}..HEAD"])
            .current_dir(dir)
            .output()
        {
            Ok(out) if out.status.success() => {
                if let Ok(n) = String::from_utf8_lossy(&out.stdout).trim().parse::<u32>() {
                    unpushed_count = n;
                } else {
                    unknown_risk_reasons.push("未推送提交探测失败（计数解析异常）".to_string());
                }
            }
            Ok(out) => {
                if !is_detached_head {
                    let stderr = String::from_utf8_lossy(&out.stderr).to_ascii_lowercase();
                    if stderr.contains("no upstream")
                        || stderr.contains("no such branch")
                        || stderr.contains("does not point to a branch")
                    {
                        unknown_risk_reasons
                            .push("无上游分支（无法确认是否已推送）".to_string());
                    } else {
                        unknown_risk_reasons
                            .push("未推送提交探测失败（无法确认是否已推送）".to_string());
                    }
                }
            }
            Err(_) => {
                if !is_detached_head {
                    unknown_risk_reasons
                        .push("未推送提交探测失败（无法确认是否已推送）".to_string());
                }
            }
        }
    }

    GitWorktreeSafetyProbe {
        branch,
        dirty_count,
        unpushed_count,
        parent_repo,
        unknown_risk_reasons,
    }
}

// Overview tolerates old schemas and malformed rows for display. Cleanup cannot
// infer orphan status from an incomplete projection. Compare a fresh read with it.
fn projection_matches(home: &Path, threads: &[T3ThreadEntry]) -> bool {
    let Ok(conn) = open_state_db_readonly(home) else { return false };
    let by_id: HashMap<_, _> = threads.iter().map(|t| (t.thread_id.as_str(), t)).collect();
    let v2 = "orchestration_v2_projection_threads";
    let sql = if table_exists(&conn, v2) && (!table_exists(&conn, "projection_threads")
        || conn.query_row("SELECT EXISTS(SELECT 1 FROM orchestration_v2_projection_threads)", [], |r| r.get(0)).unwrap_or(true))
    {
        "SELECT thread_id, json_extract(payload_json,'$.worktreePath'),
            coalesce(archived_at,json_extract(payload_json,'$.archivedAt')),
            (SELECT status FROM orchestration_v2_projection_runs r WHERE r.thread_id=t.thread_id ORDER BY ordinal DESC LIMIT 1),
            json_type(payload_json)
         FROM orchestration_v2_projection_threads t WHERE deleted_at IS NULL"
    } else {
        "SELECT t.thread_id,t.worktree_path,t.archived_at,s.status,'object'
         FROM projection_threads t LEFT JOIN projection_thread_sessions s USING(thread_id)
         WHERE t.deleted_at IS NULL"
    };
    let Ok(mut stmt) = conn.prepare(sql) else { return false };
    let Ok(mut rows) = stmt.query([]) else { return false };
    let mut seen = HashSet::new();
    loop {
        let row = match rows.next() {
            Ok(Some(row)) => row,
            Ok(None) => return seen.len() == threads.len(),
            Err(_) => return false,
        };
        let (Ok(id), Ok(path), Ok(archived), Ok(status), Ok(kind)) = (
            row.get::<_, String>(0), row.get::<_, Option<String>>(1),
            row.get::<_, Option<String>>(2), row.get::<_, Option<String>>(3),
            row.get::<_, String>(4),
        ) else { return false };
        let Some(t) = by_id.get(id.as_str()) else { return false };
        if kind != "object" || !seen.insert(id)
            || path.as_deref().is_some_and(|p| !Path::new(p).is_absolute())
            || path.as_deref().map(path_key) != t.worktree_path.as_deref().map(path_key)
            || archived != t.archived_at
            || status.as_deref().is_some_and(|s| s != t.latest_run_status)
        {
            return false;
        }
    }
}

fn active(t: &T3ThreadEntry) -> bool {
    !t.is_archived || t.is_running
}

fn identity(path: &Path) -> Option<(PathBuf, std::time::SystemTime, PathBuf)> {
    let canon = fs::canonicalize(path).ok()?;
    // Never follow a newly substituted junction, including in a parent directory.
    if path_key(&canon.to_string_lossy()) != path_key(&path.to_string_lossy()) {
        return None;
    }
    let created = fs::metadata(path).ok()?.created().ok()?;
    let repo = verify_linked_git_worktree_dir(path)?;
    Some((canon, created, fs::canonicalize(repo).ok()?))
}

pub fn scan_t3_worktrees(
    home_override: Option<&str>,
    ai_pm_projects: &[ProjectRecord],
) -> Result<T3WorktreeScanReport, String> {
    let t3_home = resolve_t3_home(home_override);
    let worktrees_dir = t3_home.join("worktrees");
    let overview = get_t3_overview(home_override, ai_pm_projects)?;

    let known = projection_matches(&t3_home, &overview.threads);
    let mut thread_by_wt: HashMap<String, &T3ThreadEntry> = HashMap::new();
    for t in &overview.threads {
        if let Some(ref wt) = t.worktree_path {
            let key = canonical_path_key(Path::new(wt));
            // Prefer non-archived thread if multiple reference same canonical directory
            let replace = match thread_by_wt.get(&key) {
                None => true,
                Some(prev) => !active(prev) && active(t),
            };
            if replace {
                thread_by_wt.insert(key, t);
            }
        }
    }

    let mut candidate_dirs: Vec<(PathBuf, bool)> = Vec::new();
    let mut seen_keys: HashSet<String> = HashSet::new();

    if worktrees_dir.is_dir() {
        if let Ok(entries) = fs::read_dir(&worktrees_dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    // Check if nested `<project-slug>/<worktree-name>` or direct `<worktree-name>`
                    if p.join(".git").exists() {
                        let k = canonical_path_key(&p);
                        if seen_keys.insert(k) {
                            candidate_dirs.push((p, true));
                        }
                    } else if let Ok(sub_entries) = fs::read_dir(&p) {
                        let mut found_child = false;
                        for sub in sub_entries.flatten() {
                            let sp = sub.path();
                            if sp.is_dir() {
                                found_child = true;
                                let k = canonical_path_key(&sp);
                                if seen_keys.insert(k) {
                                    candidate_dirs.push((sp, true));
                                }
                            }
                        }
                        if !found_child {
                            let k = canonical_path_key(&p);
                            if seen_keys.insert(k) {
                                candidate_dirs.push((p, true));
                            }
                        }
                    }
                }
            }
        }
    }

    // Also include any on-disk verified Git linked worktrees referenced by T3 threads outside ~/.t3/worktrees
    let canon_worktrees_root = fs::canonicalize(&worktrees_dir).ok();
    for t in &overview.threads {
        if let Some(ref wt) = t.worktree_path {
            let p = PathBuf::from(wt);
            if p.is_dir() && verify_linked_git_worktree_dir(&p).is_some() {
                let k = canonical_path_key(&p);
                if seen_keys.insert(k) {
                    let inside = fs::canonicalize(&p)
                        .ok()
                        .zip(canon_worktrees_root.as_ref())
                        .map(|(a, b)| a.starts_with(b) && a != *b)
                        .unwrap_or(false);
                    candidate_dirs.push((p, inside));
                }
            }
        }
    }

    use rayon::prelude::*;

    let mut entries: Vec<T3WorktreeEntry> = candidate_dirs
        .into_par_iter()
        .map(|(dir, inside_t3)| {
            let display_path = normalize_display_path(&dir.to_string_lossy());
            let ckey = canonical_path_key(&dir);
            let name = dir
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(&display_path)
                .to_string();

            let linked = thread_by_wt.get(&ckey).copied();
            let status = match linked {
                Some(t) if active(t) => "active",
                _ if !known => "unknown",
                Some(_) => "archived_only",
                None => "orphan",
            };

            let probe = probe_git_worktree_safety(&dir);
            let disk_bytes = dir_size_bounded(&dir, 40_000);
            let modified_at = fs::metadata(&dir)
                .and_then(|m| m.modified())
                .ok()
                .map(|st| DateTime::<Utc>::from(st).to_rfc3339());

            let mut reasons = Vec::new();
            if !known {
                reasons.push("无法确认 T3 会话状态".to_string());
            }
            if identity(&dir).is_none() {
                reasons.push("未通过 Worktree 目录身份校验".to_string());
            }
            if status == "active" {
                reasons.push("关联活跃会话".to_string());
            }
            if probe.dirty_count > 0 {
                reasons.push(format!("{} 项未提交改动", probe.dirty_count));
            }
            if probe.unpushed_count > 0 {
                reasons.push(format!("{} 个未推送提交", probe.unpushed_count));
            }
            reasons.extend(probe.unknown_risk_reasons);
            let locked_by_safety = !reasons.is_empty();
            let safety_reason = if reasons.is_empty() {
                None
            } else {
                Some(reasons.join(" · "))
            };

            T3WorktreeEntry {
                path: display_path,
                name,
                parent_repo_path: probe.parent_repo,
                branch: probe.branch,
                status: status.to_string(),
                linked_thread_id: linked.map(|t| t.thread_id.clone()),
                linked_thread_title: linked.map(|t| t.title.clone()),
                dirty_count: probe.dirty_count,
                unpushed_count: probe.unpushed_count,
                disk_bytes,
                modified_at,
                locked_by_safety,
                safety_reason,
                inside_t3_worktrees: inside_t3,
            }
        })
        .collect();

    let mut total_bytes = 0u64;
    let mut orphan_count = 0usize;
    let mut orphan_bytes = 0u64;
    let mut dirty_or_unpushed_count = 0usize;
    for e in &entries {
        total_bytes = total_bytes.saturating_add(e.disk_bytes);
        if e.status == "orphan" || e.status == "archived_only" {
            orphan_count += 1;
            orphan_bytes = orphan_bytes.saturating_add(e.disk_bytes);
        }
        if e.dirty_count > 0 || e.unpushed_count > 0 {
            dirty_or_unpushed_count += 1;
        }
    }

    entries.sort_by(|a, b| {
        let rank = |s: &str| match s {
            "orphan" => 0,
            "archived_only" => 1,
            _ => 2,
        };
        rank(&a.status)
            .cmp(&rank(&b.status))
            .then_with(|| b.disk_bytes.cmp(&a.disk_bytes))
    });

    Ok(T3WorktreeScanReport {
        worktrees_dir: normalize_display_path(&worktrees_dir.to_string_lossy()),
        entries,
        total_bytes,
        orphan_count,
        orphan_bytes,
        dirty_or_unpushed_count,
    })
}

#[cfg(windows)]
fn send_path_to_recycle_bin(path: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    const FO_DELETE: u32 = 3;
    const FOF_SILENT: u16 = 0x0004;
    const FOF_NOCONFIRMATION: u16 = 0x0010;
    const FOF_ALLOWUNDO: u16 = 0x0040;
    const FOF_NOERRORUI: u16 = 0x0400;

    #[repr(C)]
    struct ShFileOpStructW {
        hwnd: *mut std::ffi::c_void,
        w_func: u32,
        p_from: *const u16,
        p_to: *const u16,
        f_flags: u16,
        f_any_operations_aborted: i32,
        h_name_mappings: *mut std::ffi::c_void,
        lpsz_progress_title: *const u16,
    }

    #[link(name = "shell32")]
    extern "system" {
        fn SHFileOperationW(lp_file_op: *mut ShFileOpStructW) -> i32;
    }

    let path_str = path.to_string_lossy();
    let clean = path_str.strip_prefix(r"\\?\").unwrap_or(&path_str);
    let wide: Vec<u16> = std::ffi::OsStr::new(clean)
        .encode_wide()
        .chain(std::iter::once(0))
        .chain(std::iter::once(0))
        .collect();

    let mut op = ShFileOpStructW {
        hwnd: std::ptr::null_mut(),
        w_func: FO_DELETE,
        p_from: wide.as_ptr(),
        p_to: std::ptr::null(),
        f_flags: FOF_SILENT | FOF_NOCONFIRMATION | FOF_ALLOWUNDO | FOF_NOERRORUI,
        f_any_operations_aborted: 0,
        h_name_mappings: std::ptr::null_mut(),
        lpsz_progress_title: std::ptr::null(),
    };

    let code = unsafe { SHFileOperationW(&mut op) };
    if code != 0 || op.f_any_operations_aborted != 0 {
        return Err(format!("移入 Windows 回收站失败 (code={code})"));
    }
    Ok(())
}

#[cfg(not(windows))]
fn send_path_to_recycle_bin(path: &Path) -> Result<(), String> {
    fs::remove_dir_all(path).map_err(|e| format!("删除目录失败: {e}"))
}

pub fn clean_t3_worktrees(
    app: Option<&tauri::AppHandle>,
    req: &T3WorktreeCleanRequest,
    ai_pm_projects: &[ProjectRecord],
) -> Result<T3BatchActionReport, String> {
    if req.paths.is_empty() {
        return Err("请至少选择一个 Worktree 目录".to_string());
    }

    let identities: Vec<_> = req.paths.iter().map(|p| identity(Path::new(p))).collect();
    let scan = scan_t3_worktrees(req.home_override.as_deref(), ai_pm_projects)?;
    let entry_map: HashMap<String, T3WorktreeEntry> = scan
        .entries
        .into_iter()
        .map(|e| (canonical_path_key(Path::new(&e.path)), e))
        .collect();

    let t3_home = resolve_t3_home(req.home_override.as_deref());
    let worktrees_root = fs::canonicalize(t3_home.join("worktrees")).ok();

    let op_id = Uuid::new_v4().to_string();
    let total = req.paths.len();
    if !req.dry_run {
        reset_cancel_flag();
    }

    let mut items = Vec::with_capacity(total);
    let mut succeeded = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;
    let mut cancelled = false;
    let mut repos_to_prune: HashSet<String> = HashSet::new();

    for (idx, raw_path) in req.paths.iter().enumerate() {
        if !req.dry_run && is_cancelled() {
            cancelled = true;
            break;
        }
        let ckey = canonical_path_key(Path::new(raw_path));
        let Some(entry) = entry_map.get(&ckey) else {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: raw_path.clone(),
                label: raw_path.clone(),
                status: "skipped".to_string(),
                detail: "未在当前 Worktree 扫描结果中".to_string(),
            });
            continue;
        };

        // Strict path containment safety check
        let target_path = PathBuf::from(&entry.path);
        let canon = match fs::canonicalize(&target_path) {
            Ok(c) => c,
            Err(_) => {
                skipped += 1;
                items.push(T3BatchItemOutcome {
                    id: entry.path.clone(),
                    label: entry.name.clone(),
                    status: "skipped".to_string(),
                    detail: "目录已不存在".to_string(),
                });
                continue;
            }
        };

        let is_inside_worktrees = worktrees_root
            .as_ref()
            .map(|root| canon.starts_with(root) && canon != *root)
            .unwrap_or(false);
        let is_verified_linked_worktree = verify_linked_git_worktree_dir(&target_path).is_some();

        if !is_inside_worktrees && !is_verified_linked_worktree {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: entry.path.clone(),
                label: entry.name.clone(),
                status: "skipped".to_string(),
                detail: "安全拦截：非 ~/.t3/worktrees 子目录且未通过 Git linked worktree 双向校验"
                    .to_string(),
            });
            continue;
        }

        if identities[idx].is_none() || identity(&target_path) != identities[idx]
            || !matches!(entry.status.as_str(), "archived_only" | "orphan")
            || (entry.locked_by_safety && !req.force_dirty)
        {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: entry.path.clone(),
                label: entry.name.clone(),
                status: "skipped".to_string(),
                detail: format!(
                    "安全锁定：{}",
                    entry
                        .safety_reason
                        .as_deref()
                        .unwrap_or("存在风险状态")
                ),
            });
            continue;
        }

        if !req.dry_run {
            emit_progress(
                app,
                &T3BatchProgressEvent {
                    op_id: op_id.clone(),
                    kind: "worktree:clean".to_string(),
                    total,
                    completed: idx,
                    succeeded,
                    skipped,
                    failed,
                    current_label: entry.name.clone(),
                    done: false,
                    cancelled: false,
                },
            );
        }
        let probe = probe_git_worktree_safety(&target_path);
        let safe_threads = get_t3_overview(req.home_override.as_deref(), ai_pm_projects)
            .is_ok_and(|view| projection_matches(&t3_home, &view.threads)
                && !view.threads.iter().any(|t| active(t) && t.worktree_path.as_deref()
                    .is_some_and(|p| canonical_path_key(Path::new(p)) == ckey)));
        if !safe_threads || !probe.unknown_risk_reasons.is_empty()
            || (!req.force_dirty && (probe.dirty_count > 0 || probe.unpushed_count > 0))
            || identity(&target_path) != identities[idx]
        {
            skipped += 1;
            items.push(T3BatchItemOutcome {
                id: entry.path.clone(),
                label: entry.name.clone(),
                status: "skipped".into(),
                detail: "执行前复核未通过，目录身份、Git 或会话状态不安全".into(),
            });
            continue;
        }

        if req.dry_run {
            succeeded += 1;
            let mode_str = if req.use_recycle_bin {
                "移入 Windows 回收站"
            } else {
                "彻底删除"
            };
            items.push(T3BatchItemOutcome {
                id: entry.path.clone(),
                label: entry.name.clone(),
                status: "ok".to_string(),
                detail: format!("将{mode_str}（{:.1} MB）", entry.disk_bytes as f64 / 1_048_576.0),
            });
            continue;
        }

        let remove_res = if req.use_recycle_bin {
            send_path_to_recycle_bin(&target_path)
        } else {
            fs::remove_dir_all(&target_path).map_err(|e| format!("彻底删除目录失败: {e}"))
        };

        match remove_res {
            Ok(()) => {
                succeeded += 1;
                if let Some(ref repo) = entry.parent_repo_path {
                    repos_to_prune.insert(repo.clone());
                }
                items.push(T3BatchItemOutcome {
                    id: entry.path.clone(),
                    label: entry.name.clone(),
                    status: "ok".to_string(),
                    detail: if req.use_recycle_bin {
                        "已移入回收站".to_string()
                    } else {
                        "已彻底删除".to_string()
                    },
                });
            }
            Err(e) => {
                failed += 1;
                items.push(T3BatchItemOutcome {
                    id: entry.path.clone(),
                    label: entry.name.clone(),
                    status: "failed".to_string(),
                    detail: e,
                });
            }
        }
    }

    // Prune stale git worktree metadata on parent repos
    if !req.dry_run {
        for repo in repos_to_prune {
            let mut cmd = Command::new("git");
            #[cfg(windows)]
            cmd.creation_flags(CREATE_NO_WINDOW);
            let _ = cmd.args(["worktree", "prune"]).current_dir(repo).output();
        }
        emit_progress(
            app,
            &T3BatchProgressEvent {
                op_id: op_id.clone(),
                kind: "worktree:clean".to_string(),
                total,
                completed: succeeded + skipped + failed,
                succeeded,
                skipped,
                failed,
                current_label: if cancelled { "已取消" } else { "已完成" }.to_string(),
                done: true,
                cancelled,
            },
        );
    }

    let summary = if req.dry_run {
        format!("预演结果：将清理 {succeeded} 个 Worktree，安全跳过 {skipped} 个")
    } else {
        format!("清理完成：成功 {succeeded}，跳过 {skipped}，失败 {failed}")
    };

    Ok(T3BatchActionReport {
        op_id,
        action: "clean_worktrees".to_string(),
        dry_run: req.dry_run,
        total,
        succeeded,
        skipped,
        failed,
        cancelled,
        items,
        summary,
    })
}

