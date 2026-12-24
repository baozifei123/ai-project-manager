use crate::actions::run_git_push;
use crate::db::Database;
use crate::models::{
    path_key, GitChangedFile, GitCommitItem, GitMergeResult, GitStashItem, GitWorkflowSnapshot,
    GithubRepoVisibilityInfo, LifecycleStage, PeriodDailyBucket, PeriodNewProjectSummary,
    PeriodReport, PeriodReportProjectItem,
};
use chrono::{DateTime, Duration, Local, NaiveDate, TimeZone, Utc};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::process::Command;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn run_cmd(program: &str, args: &[&str], cwd: &str) -> Result<(bool, String, String), String> {
    if !Path::new(cwd).is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let mut cmd = Command::new(program);
    cmd.args(args).current_dir(cwd);
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output().map_err(|e| format!("执行 {program} 失败: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    Ok((out.status.success(), stdout, stderr))
}

fn run_git_ok(cwd: &str, args: &[&str]) -> Result<String, String> {
    let (ok, stdout, stderr) = run_cmd("git", args, cwd)?;
    if ok {
        Ok(stdout.trim().to_string())
    } else {
        let msg = if !stderr.trim().is_empty() {
            stderr.trim().to_string()
        } else if !stdout.trim().is_empty() {
            stdout.trim().to_string()
        } else {
            format!("git {} 执行失败", args.join(" "))
        };
        Err(msg)
    }
}

fn describe_porcelain_code(x: char, y: char) -> &'static str {
    match (x, y) {
        ('U', _) | (_, 'U') | ('A', 'A') | ('D', 'D') => "冲突",
        ('?', '?') => "未跟踪",
        ('A', _) | (_, 'A') => "新增",
        ('D', _) | (_, 'D') => "删除",
        ('R', _) => "重命名",
        _ => "修改",
    }
}

/// Parse `git status --porcelain=v1 -z` so Unicode/Chinese filenames are returned verbatim with zero escaping.
pub fn parse_porcelain_z(raw: &[u8]) -> Vec<GitChangedFile> {
    let mut files = Vec::new();
    let mut parts = raw.split(|&b| b == 0).peekable();
    while let Some(entry) = parts.next() {
        if entry.len() < 4 {
            continue;
        }
        let x = entry[0] as char;
        let y = entry[1] as char;
        let path_bytes = &entry[3..];
        let path = String::from_utf8_lossy(path_bytes).to_string();
        // For renames/copies (`R` or `C`), git -z appends an extra NUL-terminated original path
        if x == 'R' || x == 'C' {
            let _ = parts.next();
        }
        files.push(GitChangedFile {
            path,
            index_status: x.to_string(),
            worktree_status: y.to_string(),
            status_label: describe_porcelain_code(x, y).to_string(),
        });
    }
    files
}

fn resolve_git_dir_fast(project_dir: &Path) -> Option<std::path::PathBuf> {
    let dot_git = project_dir.join(".git");
    if dot_git.is_dir() {
        return Some(dot_git);
    }
    if dot_git.is_file() {
        let raw = std::fs::read_to_string(&dot_git).ok()?;
        let rel = raw.trim().strip_prefix("gitdir:")?.trim();
        let p = Path::new(rel);
        return Some(if p.is_absolute() {
            p.to_path_buf()
        } else {
            project_dir.join(p)
        });
    }
    None
}

pub fn inspect_git_workflow(project_path: &str) -> Result<GitWorkflowSnapshot, String> {
    let dir = Path::new(project_path);
    if !dir.is_dir() || !dir.join(".git").exists() {
        return Err("该项目尚未初始化 Git 仓库".to_string());
    }

    // Zero-subprocess fast reads directly from .git metadata (~0.05ms vs ~140ms for 3 git spawns)
    let git_dir = resolve_git_dir_fast(dir);
    let fast_branch: Option<String> = git_dir.as_ref().and_then(|gd| {
        let head = std::fs::read_to_string(gd.join("HEAD")).ok()?;
        let trimmed = head.trim();
        trimmed
            .strip_prefix("ref: refs/heads/")
            .map(|b| b.trim().to_string())
            .filter(|s| !s.is_empty())
    });
    let merging_in_progress = git_dir
        .as_ref()
        .map(|gd| gd.join("MERGE_HEAD").is_file())
        .unwrap_or_else(|| {
            run_git_ok(project_path, &["rev-parse", "-q", "--verify", "MERGE_HEAD"]).is_ok()
        });
    let has_stash_ref = git_dir
        .as_ref()
        .map(|gd| gd.join("refs").join("stash").is_file() || gd.join("logs").join("refs").join("stash").is_file())
        .unwrap_or(true);

    // Run independent git queries concurrently across scoped threads (3-4x lower wall-clock latency)
    let (current_branch, branches, changed_files, conflicted_files, stashes, recent_commits, remote_url, (has_upstream, ahead_count, behind_count)) =
        std::thread::scope(|s| {
            let h_branch = s.spawn(|| {
                if let Some(b) = fast_branch {
                    return Some(b);
                }
                run_git_ok(project_path, &["branch", "--show-current"])
                    .ok()
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        run_git_ok(project_path, &["rev-parse", "--abbrev-ref", "HEAD"])
                            .ok()
                            .filter(|s| !s.is_empty())
                    })
            });

            let h_branches = s.spawn(|| {
                run_git_ok(
                    project_path,
                    &["for-each-ref", "--format=%(refname:short)", "refs/heads"],
                )
                .map(|out| {
                    out.lines()
                        .map(|l| l.trim().to_string())
                        .filter(|l| !l.is_empty())
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default()
            });

            let h_status = s.spawn(|| {
                let mut st_cmd = Command::new("git");
                st_cmd
                    .args(["status", "--porcelain=v1", "-z"])
                    .current_dir(project_path);
                #[cfg(windows)]
                {
                    st_cmd.creation_flags(CREATE_NO_WINDOW);
                }
                st_cmd
                    .output()
                    .ok()
                    .filter(|o| o.status.success())
                    .map(|o| parse_porcelain_z(&o.stdout))
                    .unwrap_or_default()
            });

            let h_conflicts = s.spawn(|| {
                if !merging_in_progress {
                    return Vec::new();
                }
                run_git_ok(project_path, &["diff", "--name-only", "--diff-filter=U"])
                    .map(|out| {
                        out.lines()
                            .map(|l| l.trim().to_string())
                            .filter(|l| !l.is_empty())
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default()
            });

            let h_stashes = s.spawn(|| {
                if !has_stash_ref {
                    return Vec::new();
                }
                run_git_ok(project_path, &["stash", "list", "--format=%gd\x1f%gs"])
                    .map(|out| {
                        out.lines()
                            .filter_map(|line| {
                                let mut p = line.splitn(2, '\x1f');
                                let reference = p.next()?.trim().to_string();
                                let message = p.next().unwrap_or("").trim().to_string();
                                if reference.is_empty() {
                                    None
                                } else {
                                    Some(GitStashItem { reference, message })
                                }
                            })
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default()
            });

            let h_commits = s.spawn(|| {
                run_git_ok(
                    project_path,
                    &["log", "-15", "--format=%h\x1f%s\x1f%an\x1f%ct"],
                )
                .map(|out| {
                    out.lines()
                        .filter_map(|line| {
                            let mut p = line.splitn(4, '\x1f');
                            let short_hash = p.next()?.trim().to_string();
                            let subject = p.next()?.trim().to_string();
                            let author = p.next().unwrap_or("").trim().to_string();
                            let timestamp =
                                p.next().and_then(|t| t.trim().parse::<i64>().ok()).unwrap_or(0);
                            Some(GitCommitItem {
                                short_hash,
                                subject,
                                author,
                                timestamp,
                            })
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default()
            });

            let h_remote = s.spawn(|| {
                let remote_url = run_git_ok(project_path, &["remote", "get-url", "origin"]).ok();
                let upstream = run_git_ok(
                    project_path,
                    &["rev-list", "--left-right", "--count", "@{u}...HEAD"],
                )
                .ok()
                .map(|lr| {
                    let mut p = lr.split_whitespace();
                    let behind = p.next().and_then(|v| v.parse::<u32>().ok()).unwrap_or(0);
                    let ahead = p.next().and_then(|v| v.parse::<u32>().ok()).unwrap_or(0);
                    (true, ahead, behind)
                })
                .unwrap_or((false, 0, 0));
                (remote_url, upstream)
            });

            let (remote_url, upstream) = h_remote.join().unwrap_or((None, (false, 0, 0)));
            (
                h_branch.join().unwrap_or(None),
                h_branches.join().unwrap_or_default(),
                h_status.join().unwrap_or_default(),
                h_conflicts.join().unwrap_or_default(),
                h_stashes.join().unwrap_or_default(),
                h_commits.join().unwrap_or_default(),
                remote_url,
                upstream,
            )
        });

    Ok(GitWorkflowSnapshot {
        current_branch,
        branches,
        changed_files,
        merging_in_progress,
        conflicted_files,
        stashes,
        recent_commits,
        ahead_count,
        behind_count,
        has_upstream,
        remote_url,
    })
}

pub fn git_commit(
    project_path: &str,
    files: &[String],
    message: &str,
    push_after: bool,
) -> Result<String, String> {
    let msg = message.trim();
    if msg.is_empty() {
        return Err("请填写提交说明（Commit Message）".to_string());
    }
    if files.is_empty() {
        return Err("请至少勾选一个要提交的变动文件".to_string());
    }

    // Stage only the selected paths
    let mut add_args: Vec<&str> = vec!["add", "--"];
    for f in files {
        add_args.push(f.as_str());
    }
    run_git_ok(project_path, &add_args)?;

    run_git_ok(project_path, &["commit", "-m", msg])?;
    if push_after {
        let push_msg = run_git_push(project_path)?;
        return Ok(format!("提交并推送成功：{push_msg}"));
    }
    Ok(format!("已提交 {} 个文件", files.len()))
}

pub fn git_create_branch(project_path: &str, branch_name: &str) -> Result<String, String> {
    let name = branch_name.trim();
    if name.is_empty() || name.contains(char::is_whitespace) {
        return Err("分支名不能为空或包含空白字符".to_string());
    }
    run_git_ok(project_path, &["switch", "-c", name])?;
    Ok(format!("已新建并切换到分支 {name}"))
}

pub fn git_switch_branch(project_path: &str, branch_name: &str) -> Result<String, String> {
    let name = branch_name.trim();
    if name.is_empty() {
        return Err("分支名不能为空".to_string());
    }
    run_git_ok(project_path, &["switch", name])?;
    Ok(format!("已切换到分支 {name}"))
}

pub fn git_merge_branch(
    project_path: &str,
    source_branch: &str,
    no_ff: bool,
) -> Result<GitMergeResult, String> {
    let src = source_branch.trim();
    if src.is_empty() {
        return Err("请选择要合并的源分支".to_string());
    }
    let args: Vec<&str> = if no_ff {
        vec!["merge", "--no-ff", src]
    } else {
        vec!["merge", src]
    };
    let (ok, stdout, stderr) = run_cmd("git", &args, project_path)?;
    if ok {
        let msg = if !stdout.trim().is_empty() {
            stdout.trim().to_string()
        } else {
            format!("已成功将 {src} 合并到当前分支")
        };
        return Ok(GitMergeResult {
            ok: true,
            has_conflicts: false,
            conflicted_files: Vec::new(),
            message: msg,
        });
    }

    let merging =
        run_git_ok(project_path, &["rev-parse", "-q", "--verify", "MERGE_HEAD"]).is_ok();
    if merging {
        let conflicted: Vec<String> =
            run_git_ok(project_path, &["diff", "--name-only", "--diff-filter=U"])
                .map(|s| {
                    s.lines()
                        .map(|l| l.trim().to_string())
                        .filter(|l| !l.is_empty())
                        .collect()
                })
                .unwrap_or_default();
        return Ok(GitMergeResult {
            ok: false,
            has_conflicts: true,
            conflicted_files: conflicted,
            message: "合并存在冲突，请解决冲突或中止合并".to_string(),
        });
    }

    Err(if !stderr.trim().is_empty() {
        stderr.trim().to_string()
    } else {
        stdout.trim().to_string()
    })
}

pub fn git_abort_merge(project_path: &str) -> Result<String, String> {
    run_git_ok(project_path, &["merge", "--abort"])?;
    Ok("已中止合并并恢复合并前状态".to_string())
}

pub fn git_pull_rebase(project_path: &str) -> Result<String, String> {
    let out = run_git_ok(project_path, &["pull", "--rebase"])?;
    Ok(if out.is_empty() {
        "拉取远程最新提交成功".to_string()
    } else {
        out
    })
}

pub fn git_stash_push(project_path: &str, message: Option<&str>) -> Result<String, String> {
    let msg = message.unwrap_or("").trim();
    let out = if msg.is_empty() {
        run_git_ok(project_path, &["stash", "push", "-u"])?
    } else {
        run_git_ok(project_path, &["stash", "push", "-u", "-m", msg])?
    };
    Ok(if out.is_empty() {
        "已将当前改动暂存到 Stash".to_string()
    } else {
        out
    })
}

pub fn git_stash_pop(project_path: &str, stash_ref: Option<&str>) -> Result<String, String> {
    let out = match stash_ref.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        Some(r) => run_git_ok(project_path, &["stash", "pop", r])?,
        None => run_git_ok(project_path, &["stash", "pop"])?,
    };
    Ok(if out.is_empty() {
        "已恢复暂存改动".to_string()
    } else {
        out
    })
}

pub fn git_stash_drop(project_path: &str, stash_ref: &str) -> Result<String, String> {
    let r = stash_ref.trim();
    if r.is_empty() {
        return Err("缺少 Stash 引用".to_string());
    }
    run_git_ok(project_path, &["stash", "drop", r])?;
    Ok(format!("已丢弃暂存条目 {r}"))
}

// --- GitHub visibility query & update via gh CLI ---

pub fn get_github_repo_visibility(project_path: &str) -> Result<GithubRepoVisibilityInfo, String> {
    let (ok, stdout, stderr) = run_cmd(
        "gh",
        &["repo", "view", "--json", "visibility,nameWithOwner,url"],
        project_path,
    )?;
    if !ok {
        return Err(if !stderr.trim().is_empty() {
            stderr.trim().to_string()
        } else {
            "查询 GitHub 仓库可见性失败".to_string()
        });
    }
    let val: Value =
        serde_json::from_str(&stdout).map_err(|e| format!("解析 gh 输出失败: {e}"))?;
    Ok(GithubRepoVisibilityInfo {
        name_with_owner: val
            .get("nameWithOwner")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        visibility: val
            .get("visibility")
            .and_then(|v| v.as_str())
            .unwrap_or("UNKNOWN")
            .to_string(),
        url: val
            .get("url")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
    })
}

pub fn set_github_repo_visibility(
    project_path: &str,
    is_private: bool,
) -> Result<GithubRepoVisibilityInfo, String> {
    let target = if is_private { "private" } else { "public" };
    let (ok, _stdout, stderr) = run_cmd(
        "gh",
        &[
            "repo",
            "edit",
            "--visibility",
            target,
            "--accept-visibility-change-consequences",
        ],
        project_path,
    )?;
    if !ok {
        return Err(if !stderr.trim().is_empty() {
            stderr.trim().to_string()
        } else {
            format!("修改 GitHub 仓库可见性为 {target} 失败")
        });
    }
    get_github_repo_visibility(project_path)
}

// --- Period Progress Report (Weekly / Monthly) ---

fn format_compact_tokens(n: u64) -> String {
    if n >= 1_000_000_000 {
        format!("{:.2}B", n as f64 / 1_000_000_000.0)
    } else if n >= 1_000_000 {
        let m = n as f64 / 1_000_000.0;
        if n >= 10_000_000 {
            format!("{m:.1}M")
        } else {
            format!("{m:.2}M")
        }
    } else if n >= 1_000 {
        let k = n as f64 / 1_000.0;
        if n >= 100_000 {
            format!("{k:.0}K")
        } else {
            format!("{k:.1}K")
        }
    } else {
        n.to_string()
    }
}

fn local_day_start_utc_rfc3339(date: NaiveDate) -> String {
    let naive = date.and_hms_opt(0, 0, 0).unwrap_or_default();
    let local_dt = Local
        .from_local_datetime(&naive)
        .earliest()
        .or_else(|| Local.from_local_datetime(&naive).latest());
    match local_dt {
        Some(dt) => dt.with_timezone(&Utc).to_rfc3339(),
        None => Utc.from_utc_datetime(&naive).to_rfc3339(),
    }
}

pub fn generate_period_report(db: &Database, days: i64) -> Result<PeriodReport, String> {
    generate_period_report_range(db, days, None, None)
}

pub(crate) fn is_lock_or_generated_path(path: &str) -> bool {
    let lower = path.trim().replace('\\', "/").to_lowercase();
    let file_name = lower.rsplit('/').next().unwrap_or(&lower);
    if matches!(
        file_name,
        "cargo.lock"
            | "pnpm-lock.yaml"
            | "package-lock.json"
            | "yarn.lock"
            | "bun.lockb"
            | "bun.lock"
            | "poetry.lock"
            | "uv.lock"
            | "composer.lock"
            | "gemfile.lock"
            | "pipfile.lock"
    ) {
        return true;
    }
    if lower.ends_with(".min.js")
        || lower.ends_with(".min.css")
        || lower.ends_with(".map")
        || lower.starts_with("dist/")
        || lower.contains("/dist/")
        || lower.starts_with(".codegraph/")
        || lower.contains("/.codegraph/")
    {
        return true;
    }
    false
}

#[cfg(test)]
#[derive(Default)]
struct ParsedGitPeriodLog {
    commit_subjects: Vec<String>,
    commit_count: u32,
    lines_added: u64,
    lines_deleted: u64,
    files_changed: u32,
    /// date (YYYY-MM-DD) -> (commits, added, deleted)
    daily: HashMap<String, (u32, u64, u64)>,
}

#[cfg(test)]
fn parse_git_numstat_log(raw: &str) -> ParsedGitPeriodLog {
    let mut out = ParsedGitPeriodLog::default();
    let mut files: HashSet<String> = HashSet::new();
    let mut current_date: Option<String> = None;
    let mut expect_header = false;

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed == "__COMMIT__" {
            expect_header = true;
            continue;
        }
        if expect_header {
            expect_header = false;
            if trimmed.is_empty() {
                continue;
            }
            let parts: Vec<&str> = line.splitn(3, '\t').collect();
            if parts.len() >= 3 {
                let hash = parts[0].trim();
                let date = parts[1].trim();
                let subj = parts[2].trim();
                out.commit_count += 1;
                if out.commit_subjects.len() < 20 {
                    out.commit_subjects.push(format!("{hash} {subj}"));
                }
                if date.len() == 10 {
                    current_date = Some(date.to_string());
                    let entry = out.daily.entry(date.to_string()).or_insert((0, 0, 0));
                    entry.0 += 1;
                }
            }
            continue;
        }
        if trimmed.is_empty() {
            continue;
        }
        // numstat line: <added>\t<deleted>\t<file_path>
        let cols: Vec<&str> = line.splitn(3, '\t').collect();
        if cols.len() == 3 {
            let file_path = cols[2].trim();
            if file_path.is_empty() || is_lock_or_generated_path(file_path) {
                continue;
            }
            files.insert(file_path.to_string());
            let added = cols[0].trim().parse::<u64>().unwrap_or(0);
            let deleted = cols[1].trim().parse::<u64>().unwrap_or(0);
            out.lines_added = out.lines_added.saturating_add(added);
            out.lines_deleted = out.lines_deleted.saturating_add(deleted);
            if let Some(ref d) = current_date {
                let entry = out.daily.entry(d.clone()).or_insert((0, 0, 0));
                entry.1 = entry.1.saturating_add(added);
                entry.2 = entry.2.saturating_add(deleted);
            }
        }
    }
    out.files_changed = files.len() as u32;
    out
}

fn ts_to_local_date(ts: i64) -> Option<String> {
    if ts <= 0 {
        return None;
    }
    Local
        .timestamp_opt(ts, 0)
        .single()
        .map(|dt| dt.format("%Y-%m-%d").to_string())
}

fn match_project_id_by_key(
    key: &str,
    by_key: &HashMap<String, String>,
    keys_desc: &[(String, String)],
) -> Option<String> {
    if let Some(id) = by_key.get(key) {
        return Some(id.clone());
    }
    for (pk, id) in keys_desc {
        if key.len() > pk.len()
            && key.starts_with(pk)
            && matches!(key.as_bytes().get(pk.len()), Some(b'\\') | Some(b'/'))
        {
            return Some(id.clone());
        }
    }
    None
}

fn match_project_id_by_cwd(
    cwd: Option<&str>,
    by_key: &HashMap<String, String>,
    keys_desc: &[(String, String)],
) -> Option<String> {
    let raw = cwd?.trim();
    if raw.is_empty() {
        return None;
    }
    let key = path_key(raw);
    if let Some(id) = match_project_id_by_key(&key, by_key, keys_desc) {
        return Some(id);
    }

    // Fold T3 Code worktrees (`.../.t3/worktrees/<project_folder>/<branch>`) and linked git
    // worktrees back to their managed main project.
    let norm_bs = key.replace('/', "\\");
    if let Some(wt_folder) =
        crate::token_usage_range::extract_t3_worktree_project_folder(&norm_bs)
    {
        let mut folder_matches: Vec<&str> = keys_desc
            .iter()
            .filter(|(pk, _)| {
                pk.trim_end_matches(['\\', '/'])
                    .rsplit(['\\', '/'])
                    .next()
                    .is_some_and(|seg| seg.eq_ignore_ascii_case(wt_folder) || seg == wt_folder)
            })
            .map(|(_, id)| id.as_str())
            .collect();
        folder_matches.sort_unstable();
        folder_matches.dedup();
        if folder_matches.len() == 1 {
            return Some(folder_matches[0].to_string());
        }
        if let Some(main_repo) = crate::token_usage_range::resolve_git_worktree_main_repo(raw) {
            let main_key = path_key(&main_repo);
            if let Some(id) = match_project_id_by_key(&main_key, by_key, keys_desc) {
                return Some(id);
            }
        }
    } else if norm_bs.contains("\\worktrees\\") {
        if let Some(main_repo) = crate::token_usage_range::resolve_git_worktree_main_repo(raw) {
            let main_key = path_key(&main_repo);
            if let Some(id) = match_project_id_by_key(&main_key, by_key, keys_desc) {
                return Some(id);
            }
        }
    }
    None
}

fn is_noisy_briefing_commit(subject: &str) -> bool {
    let body = subject
        .split_once(' ')
        .map(|(_, rest)| rest.trim())
        .unwrap_or(subject)
        .to_lowercase();
    body.starts_with("chore:")
        || body.starts_with("chore(")
        || body.starts_with("style:")
        || body.starts_with("style(")
        || body.starts_with("wip")
        || body.contains("sync cargo.lock")
        || body.contains("bump version")
}

/// Format a `PeriodReport` into one of 3 retrospective Markdown modes:
/// - `"workload"` (default, detailed 4D workload & new projects for personal review)
/// - `"briefing"` (grouped by track/category, optional group exclusions, cleaned commit noise for sharing)
/// - `"audit"` (context-switch density, track distribution, session-only unfinished tails)
pub fn format_period_report_by_mode(
    rep: &PeriodReport,
    mode: &str,
    exclude_groups: &[String],
) -> String {
    let excluded: HashSet<String> = exclude_groups
        .iter()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    let is_excluded = |g: Option<&str>| -> bool {
        if excluded.is_empty() {
            return false;
        }
        let name = g.unwrap_or("未分类").trim().to_lowercase();
        excluded.contains(&name)
    };

    let filtered_projects: Vec<&PeriodReportProjectItem> = rep
        .projects
        .iter()
        .filter(|p| !is_excluded(p.group_name.as_deref()))
        .collect();

    let heading_range = if rep.since_date == rep.until_date {
        rep.until_date.clone()
    } else {
        format!("{} ~ {}，共 {} 天", rep.since_date, rep.until_date, rep.days)
    };

    let mut md = Vec::new();
    match mode.trim().to_lowercase().as_str() {
        "briefing" => {
            md.push(format!("# 阶段工作汇报（{heading_range}）"));
            md.push(String::new());
            let total_commits: u32 = filtered_projects.iter().map(|p| p.commit_count).sum();
            let total_done: u32 = filtered_projects
                .iter()
                .map(|p| p.completed_changes.len() as u32)
                .sum();
            let total_added: u64 = filtered_projects.iter().map(|p| p.lines_added).sum();
            let total_deleted: u64 = filtered_projects.iter().map(|p| p.lines_deleted).sum();
            md.push(format!(
                "- 推进项目：**{}** 个 · 交付提交：**{}** 次（`+{}` / `-{}` 行）· 完成需求：**{}** 项 · AI 协作会话：**{}** 次",
                filtered_projects.len(),
                total_commits,
                total_added,
                total_deleted,
                total_done,
                filtered_projects.iter().map(|p| p.total_sessions).sum::<u32>()
            ));
            if !excluded.is_empty() {
                md.push(format!("- 已过滤非汇报赛道：{}", exclude_groups.join("、")));
            }

            let new_filtered: Vec<_> = rep
                .new_projects
                .iter()
                .filter(|n| !is_excluded(n.group_name.as_deref()))
                .collect();
            if !new_filtered.is_empty() {
                md.push(String::new());
                md.push("## 本期新增项目".to_string());
                for np in new_filtered {
                    md.push(format!(
                        "- **{}**（{} · {}）：{} 次提交 / +{} 行 / {} 次会话",
                        np.project_name,
                        np.group_name.as_deref().unwrap_or("未分类"),
                        np.reason,
                        np.commit_count,
                        np.lines_added,
                        np.total_sessions
                    ));
                }
            }

            let mut by_group: BTreeMap<String, Vec<&PeriodReportProjectItem>> = BTreeMap::new();
            for p in &filtered_projects {
                let g = p
                    .group_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("未分类")
                    .to_string();
                by_group.entry(g).or_default().push(p);
            }
            for (group, items) in by_group {
                md.push(String::new());
                md.push(format!("## {group}（{} 个项目）", items.len()));
                for item in items {
                    let mut highlights = Vec::new();
                    if item.commit_count > 0 {
                        highlights.push(format!(
                            "{} 提交 (+{}/-{})",
                            item.commit_count, item.lines_added, item.lines_deleted
                        ));
                    }
                    if !item.completed_changes.is_empty() {
                        highlights.push(format!("完成 {} 项需求", item.completed_changes.len()));
                    }
                    if item.total_sessions > 0 {
                        highlights.push(format!("{} 次 AI 协作", item.total_sessions));
                    }
                    md.push(format!(
                        "### {}（{}）",
                        item.project_name,
                        highlights.join(" · ")
                    ));
                    for c in &item.completed_changes {
                        md.push(format!("- [x] {c}"));
                    }
                    for e in &item.progress_entries {
                        md.push(format!("- {}", e.replace('\n', " ")));
                    }
                    let clean_commits: Vec<&String> = item
                        .commit_subjects
                        .iter()
                        .filter(|c| !is_noisy_briefing_commit(c))
                        .take(8)
                        .collect();
                    for c in clean_commits {
                        md.push(format!("- `{c}`"));
                    }
                }
            }
        }
        "audit" => {
            md.push(format!("# 精力与效率审计复盘（{heading_range}）"));
            md.push(String::new());
            let total_tokens = rep
                .total_tokens
                .saturating_add(rep.total_codex_tokens)
                .saturating_add(rep.total_agy_tokens);
            let avg_proj_per_day = if rep.days > 0 {
                rep.active_project_count as f64 / rep.days as f64
            } else {
                rep.active_project_count as f64
            };
            md.push(format!(
                "- 上下文切换密度：**{} 天触达 {} 个项目**（日均 {:.1} 个）· 新增开坑 **{}** 个 · 归档收口 **{}** 个",
                rep.days,
                rep.active_project_count,
                avg_proj_per_day,
                rep.new_projects.len(),
                rep.archived_in_period.len()
            ));
            md.push(format!(
                "- 算力与交付：总 Token **{}**（Claude {} + Codex {} + AGY {}）· 四引擎会话 **{}** 次 · 代码 `+{}` / `-{}` 行",
                format_compact_tokens(total_tokens),
                format_compact_tokens(rep.total_tokens),
                format_compact_tokens(rep.total_codex_tokens),
                format_compact_tokens(rep.total_agy_tokens),
                rep.total_sessions,
                rep.total_lines_added,
                rep.total_lines_deleted
            ));

            // Track allocation table
            let mut track_map: HashMap<String, (u32, u64, u32, u32)> = HashMap::new();
            for p in &filtered_projects {
                let g = p
                    .group_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("未分类")
                    .to_string();
                let e = track_map.entry(g).or_insert((0, 0, 0, 0));
                e.0 += 1;
                e.1 = e
                    .1
                    .saturating_add(p.token_total + p.codex_tokens + p.agy_tokens);
                e.2 += p.total_sessions;
                e.3 += p.commit_count;
            }
            let mut tracks: Vec<_> = track_map.into_iter().collect();
            tracks.sort_by_key(|a| std::cmp::Reverse(a.1 .1 + a.1 .2 as u64 * 100_000));
            if !tracks.is_empty() {
                md.push(String::new());
                md.push("## 各赛道精力与算力分配".to_string());
                md.push("| 赛道 | 活跃项目 | 算力 Token | 四引擎会话 | Git 提交 |".to_string());
                md.push("|---|---:|---:|---:|---:|".to_string());
                for (g, (cnt, tok, sess, commits)) in tracks {
                    md.push(format!(
                        "| {} | {} | {} | {} | {} |",
                        g,
                        cnt,
                        format_compact_tokens(tok),
                        sess,
                        commits
                    ));
                }
            }

            let session_only: Vec<_> = filtered_projects.iter().filter(|p| p.session_only).collect();
            if !session_only.is_empty() {
                md.push(String::new());
                md.push(format!(
                    "## 仅对话/未提交在途项目（{} 个）",
                    session_only.len()
                ));
                for p in session_only.iter().take(15) {
                    md.push(format!(
                        "- **{}**（{}）：{} 次会话 · Token {}（尚未形成提交或进度记录）",
                        p.project_name,
                        p.group_name.as_deref().unwrap_or("未分类"),
                        p.total_sessions,
                        format_compact_tokens(p.token_total + p.codex_tokens + p.agy_tokens)
                    ));
                }
            }
        }
        _ => {
            // Default: workload retrospective
            md.push(format!("# AI 项目工作量复盘（{heading_range}）"));
            md.push(String::new());
            let combined_tokens = rep
                .total_tokens
                .saturating_add(rep.total_codex_tokens)
                .saturating_add(rep.total_agy_tokens);
            md.push(format!(
                "- 版图动态：活跃项目 **{}** 个（含新增 **{}** 个 · 仅对话在途 **{}** 个 · 本期归档 **{}** 个）",
                rep.active_project_count,
                rep.new_projects.len(),
                rep.session_only_project_count,
                rep.archived_in_period.len()
            ));
            md.push(format!(
                "- 代码与推进：Git 提交 **{}** 次（`+{}` / `-{}` 行，改 {} 文件）· 完成待改 **{}** 项 · 新立待改 **{}** 项 · 进度日志 **{}** 条",
                rep.total_commits,
                rep.total_lines_added,
                rep.total_lines_deleted,
                rep.total_files_changed,
                rep.total_completed_changes,
                rep.total_new_changes,
                rep.total_progress_entries
            ));
            if combined_tokens > 0 || rep.total_sessions > 0 {
                let hit = rep
                    .token_cache_hit_rate
                    .map(|r| format!(" · Claude 缓存 {:.1}%", r * 100.0))
                    .unwrap_or_default();
                md.push(format!(
                    "- 四引擎协作：总会话 **{}** 次 · 累计 Token **{}**（Claude {} + Codex {} + AGY {}）{}",
                    rep.total_sessions,
                    format_compact_tokens(combined_tokens),
                    format_compact_tokens(rep.total_tokens),
                    format_compact_tokens(rep.total_codex_tokens),
                    format_compact_tokens(rep.total_agy_tokens),
                    hit
                ));
            }

            if !rep.new_projects.is_empty() {
                md.push(String::new());
                md.push(format!("## 本期新增项目（{} 个）", rep.new_projects.len()));
                for np in &rep.new_projects {
                    md.push(format!(
                        "- **{}**（{} · {}）：{} 次提交 · +{} 行 · {} 次会话",
                        np.project_name,
                        np.group_name.as_deref().unwrap_or("未分类"),
                        np.reason,
                        np.commit_count,
                        np.lines_added,
                        np.total_sessions
                    ));
                }
            }

            if !rep.daily_activity.is_empty() && rep.days > 1 {
                md.push(String::new());
                md.push("## 按日节奏概览".to_string());
                md.push("| 日期 | 涉及项目 | Git 提交 | 代码增删 | 会话数 | Token |".to_string());
                md.push("|---|---:|---:|---|---:|---:|".to_string());
                for d in &rep.daily_activity {
                    md.push(format!(
                        "| {} | {} | {} | `+{}` / `-{}` | {} | {} |",
                        d.date,
                        d.active_projects.len(),
                        d.commit_count,
                        d.lines_added,
                        d.lines_deleted,
                        d.session_count,
                        format_compact_tokens(d.tokens)
                    ));
                }
            }

            md.push(String::new());
            if filtered_projects.is_empty() {
                md.push("该时间段内暂无项目活动记录。".to_string());
            } else {
                md.push("## 各项目工作量明细".to_string());
                md.push(String::new());
                for item in &filtered_projects {
                    let badge = if item.is_new_project {
                        " · 🆕 新增"
                    } else if item.session_only {
                        " · 仅对话在途"
                    } else {
                        ""
                    };
                    md.push(format!(
                        "### {}（{}{}）",
                        item.project_name,
                        item.group_name.as_deref().unwrap_or("未分类"),
                        badge
                    ));
                    let p_tokens = item
                        .token_total
                        .saturating_add(item.codex_tokens)
                        .saturating_add(item.agy_tokens);
                    md.push(format!(
                        "> 工作量指数 **{}** · 代码 {} 提交 (`+{}` / `-{}` 行, {} 文件) · 四引擎 {} 会话 (C:{} X:{} T3:{} AGY:{}) · Token {}",
                        item.workload_score,
                        item.commit_count,
                        item.lines_added,
                        item.lines_deleted,
                        item.files_changed,
                        item.total_sessions,
                        item.claude_sessions,
                        item.codex_sessions,
                        item.t3_sessions,
                        item.agy_sessions,
                        format_compact_tokens(p_tokens)
                    ));
                    if !item.completed_changes.is_empty() {
                        for c in &item.completed_changes {
                            md.push(format!("- [x] {c}"));
                        }
                    }
                    if !item.progress_entries.is_empty() {
                        for e in &item.progress_entries {
                            md.push(format!("- 📝 {}", e.replace('\n', " ")));
                        }
                    }
                    if !item.commit_subjects.is_empty() {
                        for c in item.commit_subjects.iter().take(10) {
                            md.push(format!("- `{c}`"));
                        }
                    }
                    md.push(String::new());
                }
            }
        }
    }

    md.join("\n")
}

pub fn generate_period_report_range(
    db: &Database,
    days: i64,
    start_date: Option<&str>,
    end_date: Option<&str>,
) -> Result<PeriodReport, String> {
    generate_period_report_range_with_t3_home(db, days, start_date, end_date, None)
}

pub fn generate_period_report_range_with_t3_home(
    db: &Database,
    days: i64,
    start_date: Option<&str>,
    end_date: Option<&str>,
    t3_home_override: Option<&str>,
) -> Result<PeriodReport, String> {
    let started = std::time::Instant::now();
    let _ = crate::telemetry::ensure_analytics_fresh(db, t3_home_override, false);
    generate_period_report_range_from_telemetry(db, days, start_date, end_date, started)
}

pub(crate) fn generate_period_report_range_from_telemetry(
    db: &Database,
    days: i64,
    start_date: Option<&str>,
    end_date: Option<&str>,
    started: std::time::Instant,
) -> Result<PeriodReport, String> {
    let today = Local::now().date_naive();
    let parse_opt_date = |raw: Option<&str>| -> Option<NaiveDate> {
        raw.map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"))
            .and_then(|s| NaiveDate::parse_from_str(s, "%Y-%m-%d").ok())
    };
    let is_all_time = start_date
        .map(|s| s.trim().eq_ignore_ascii_case("all"))
        .unwrap_or(false)
        || (start_date.is_none() && end_date.is_none() && days <= 0);
    let end_day = parse_opt_date(end_date).unwrap_or(today).min(today);
    let start_day = if is_all_time {
        NaiveDate::from_ymd_opt(2020, 1, 1)
            .unwrap_or(end_day)
            .min(end_day)
    } else if let Some(s) = parse_opt_date(start_date) {
        s.min(end_day)
    } else {
        let clamped_days = days.clamp(1, 3650);
        end_day - Duration::days(clamped_days - 1)
    };
    let span_days = ((end_day - start_day).num_days() + 1).max(1);
    let cutoff_iso = local_day_start_utc_rfc3339(start_day);
    let until_exclusive_iso = local_day_start_utc_rfc3339(end_day + Duration::days(1));
    let since_date = start_day.format("%Y-%m-%d").to_string();
    let until_date = end_day.format("%Y-%m-%d").to_string();

    let min_sec = DateTime::parse_from_rfc3339(&cutoff_iso)
        .map(|dt| dt.timestamp())
        .unwrap_or(0);
    let max_sec_excl = DateTime::parse_from_rfc3339(&until_exclusive_iso)
        .map(|dt| dt.timestamp())
        .unwrap_or(i64::MAX);

    let projects = db.list_projects()?;

    let mut id_by_key: HashMap<String, String> = HashMap::with_capacity(projects.len());
    let mut name_by_id: HashMap<String, String> = HashMap::with_capacity(projects.len());
    let mut keys_desc: Vec<(String, String)> = Vec::with_capacity(projects.len());
    for p in &projects {
        let pk = path_key(&p.path);
        id_by_key.insert(pk.clone(), p.id.clone());
        keys_desc.push((pk, p.id.clone()));
        let label = p
            .display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&p.folder_name)
            .to_string();
        name_by_id.insert(p.id.clone(), label);
    }
    keys_desc.sort_by_key(|a| std::cmp::Reverse(a.0.len()));

    // Daily bucket map: date -> (commits, added, deleted, sessions, tokens, project_names)
    #[allow(clippy::type_complexity)]
    let mut daily_map: BTreeMap<String, (u32, u64, u64, u32, u64, HashSet<String>)> = BTreeMap::new();

    // 1. Claude daily tokens directly from indexed telemetry_claude_daily (0 file opens!)
    let mut total_tokens = 0u64;
    let mut total_billed_tokens = 0u64;
    let mut total_cache_read = 0u64;
    let mut total_cache_denom = 0u64;
    let mut total_token_messages = 0u64;
    let mut project_tokens: HashMap<String, (u64, u64, u64)> = HashMap::new();
    if let Ok(daily_rows) = crate::telemetry::query_claude_daily_rows(db, &since_date, &until_date) {
        for (date, cwd, usage) in daily_rows {
            let t_total = usage.total_tokens();
            let t_billed = usage.billed_tokens();
            let t_cache_denom = usage
                .input_tokens
                .saturating_add(usage.cache_creation_tokens)
                .saturating_add(usage.cache_read_tokens);
            total_tokens = total_tokens.saturating_add(t_total);
            total_billed_tokens = total_billed_tokens.saturating_add(t_billed);
            total_cache_read = total_cache_read.saturating_add(usage.cache_read_tokens);
            total_cache_denom = total_cache_denom.saturating_add(t_cache_denom);
            total_token_messages = total_token_messages.saturating_add(usage.messages);
            let d_entry = daily_map
                .entry(date)
                .or_insert_with(|| (0, 0, 0, 0, 0, HashSet::new()));
            d_entry.4 = d_entry.4.saturating_add(t_total);
            let cwd_opt = if cwd.trim().is_empty() { None } else { Some(cwd.as_str()) };
            if let Some(pid) = match_project_id_by_cwd(cwd_opt, &id_by_key, &keys_desc) {
                let entry = project_tokens.entry(pid.clone()).or_insert((0, 0, 0));
                entry.0 = entry.0.saturating_add(t_total);
                entry.1 = entry.1.saturating_add(t_billed);
                entry.2 = entry.2.saturating_add(usage.messages);
                if let Some(pname) = name_by_id.get(&pid) {
                    d_entry.5.insert(pname.clone());
                }
            }
        }
    }
    // Unified cache hit rate formula (matches Rankings & Token Insights: excludes output_tokens)
    let token_cache_hit_rate = if total_cache_denom > 0 {
        Some(total_cache_read as f64 / total_cache_denom as f64)
    } else {
        None
    };

    // 2. 4-Engine sessions directly from ULTE SQLite fact tables (0 disk scans, 0 TCP probes!)
    // per project: (claude_s, codex_s, t3_s, agy_s, codex_tok, turns)
    let mut proj_sessions: HashMap<String, (u32, u32, u32, u32, u64, u64)> = HashMap::new();
    let mut proj_agy_tokens: HashMap<String, u64> = HashMap::new();
    let mut total_codex_tokens = 0u64;
    let mut total_agy_tokens = 0u64;

    if let Ok((claude_rows, _, _)) = crate::telemetry::query_claude_session_ranks(
        db,
        if is_all_time { None } else { Some(&since_date) },
        &until_date,
        0, // Uncapped: prevents >500 session truncation in all-time / 30d reports
    ) {
        for s in claude_rows {
            if let Some(pid) = match_project_id_by_cwd(s.cwd.as_deref(), &id_by_key, &keys_desc) {
                let e = proj_sessions.entry(pid.clone()).or_insert((0, 0, 0, 0, 0, 0));
                e.0 += 1;
                e.5 = e.5.saturating_add(s.messages);
                if let Some(d) = ts_to_local_date(s.last_active_ts) {
                    if d >= since_date && d <= until_date {
                        let de = daily_map
                            .entry(d)
                            .or_insert_with(|| (0, 0, 0, 0, 0, HashSet::new()));
                        de.3 += 1;
                        if let Some(pname) = name_by_id.get(&pid) {
                            de.5.insert(pname.clone());
                        }
                    }
                }
            }
        }
    }

    if let Ok(codex_list) = crate::telemetry::query_codex_sessions(db, true) {
        for cx in codex_list {
            let ts = cx.updated_ts.unwrap_or(0);
            if !is_all_time && (ts < min_sec || ts >= max_sec_excl) {
                continue;
            }
            if cx.tokens_used == 0 && ts == 0 {
                continue;
            }
            total_codex_tokens = total_codex_tokens.saturating_add(cx.tokens_used);
            let pid = match_project_id_by_cwd(cx.cwd.as_deref(), &id_by_key, &keys_desc);
            if let Some(ref pid) = pid {
                let e = proj_sessions.entry(pid.clone()).or_insert((0, 0, 0, 0, 0, 0));
                e.1 += 1;
                e.4 = e.4.saturating_add(cx.tokens_used);
                e.5 = e.5.saturating_add((cx.tokens_used / 50_000).max(1));
            }
            if let Some(d) = ts_to_local_date(ts) {
                if d >= since_date && d <= until_date {
                    let de = daily_map
                        .entry(d)
                        .or_insert_with(|| (0, 0, 0, 0, 0, HashSet::new()));
                    de.3 += 1;
                    de.4 = de.4.saturating_add(cx.tokens_used);
                    if let Some(ref pid) = pid {
                        if let Some(pname) = name_by_id.get(pid) {
                            de.5.insert(pname.clone());
                        }
                    }
                }
            }
        }
    }

    if let Ok(t3_threads) = crate::telemetry::query_t3_threads(db, min_sec, max_sec_excl, is_all_time) {
        for th in t3_threads {
            // Match Rankings filtering: skip empty T3 shells with 0 items and 0 context
            if th.item_count == 0 && th.context_used_tokens.unwrap_or(0) == 0 {
                continue;
            }
            let pid = match_project_id_by_cwd(Some(&th.workspace_root), &id_by_key, &keys_desc);
            if let Some(ref pid) = pid {
                let e = proj_sessions.entry(pid.clone()).or_insert((0, 0, 0, 0, 0, 0));
                e.2 += 1;
                e.5 = e.5.saturating_add(th.item_count.max(0) as u64);
            }
            if let Some(d) = ts_to_local_date(th.updated_ts) {
                if d >= since_date && d <= until_date {
                    let de = daily_map
                        .entry(d)
                        .or_insert_with(|| (0, 0, 0, 0, 0, HashSet::new()));
                    de.3 += 1;
                    if let Some(ref pid) = pid {
                        if let Some(pname) = name_by_id.get(pid) {
                            de.5.insert(pname.clone());
                        }
                    }
                }
            }
        }
    }

    if let Ok(agy_list) = crate::telemetry::query_agy_sessions(db) {
        for agy in agy_list {
            let ts = agy.updated_ts.unwrap_or(0);
            if !is_all_time && (ts < min_sec || ts >= max_sec_excl) {
                continue;
            }
            let mut pid = match_project_id_by_cwd(agy.cwd.as_deref(), &id_by_key, &keys_desc);
            if pid.is_none() {
                for ws in &agy.workspaces {
                    if let Some(m) = match_project_id_by_cwd(Some(ws), &id_by_key, &keys_desc) {
                        pid = Some(m);
                        break;
                    }
                }
            }
            if let Some(ref pid) = pid {
                let e = proj_sessions.entry(pid.clone()).or_insert((0, 0, 0, 0, 0, 0));
                e.3 += 1;
                e.5 = e.5.saturating_add(agy.step_count as u64);
            }
            if let Some(d) = ts_to_local_date(ts) {
                if d >= since_date && d <= until_date {
                    let de = daily_map
                        .entry(d)
                        .or_insert_with(|| (0, 0, 0, 0, 0, HashSet::new()));
                    de.3 += 1;
                    if let Some(ref pid) = pid {
                        if let Some(pname) = name_by_id.get(pid) {
                            de.5.insert(pname.clone());
                        }
                    }
                }
            }
        }
    }

    if let Ok(agy_turns) =
        crate::telemetry::query_t3_agy_turns(db, min_sec, max_sec_excl, is_all_time)
    {
        for turn in agy_turns {
            let tok = turn.total_tokens();
            if tok == 0 {
                continue;
            }
            total_agy_tokens = total_agy_tokens.saturating_add(tok);
            let ws_opt = if turn.workspace_root.trim().is_empty() {
                None
            } else {
                Some(turn.workspace_root.as_str())
            };
            let pid = match_project_id_by_cwd(ws_opt, &id_by_key, &keys_desc);
            if let Some(ref pid) = pid {
                let e = proj_agy_tokens.entry(pid.clone()).or_insert(0);
                *e = e.saturating_add(tok);
            }
            if let Some(d) = ts_to_local_date(turn.completed_ts) {
                if d >= since_date && d <= until_date {
                    let de = daily_map
                        .entry(d)
                        .or_insert_with(|| (0, 0, 0, 0, 0, HashSet::new()));
                    de.4 = de.4.saturating_add(tok);
                    if let Some(ref pid) = pid {
                        if let Some(pname) = name_by_id.get(pid) {
                            de.5.insert(pname.clone());
                        }
                    }
                }
            }
        }
    }

    // 3. Git commit stats directly from immutable SQLite fact table (0 `git.exe` spawns!)
    let mut git_by_proj = crate::telemetry::query_git_period_stats(
        db,
        if is_all_time { 0 } else { min_sec },
        max_sec_excl,
        is_all_time,
    )
    .unwrap_or_default();

    // 4. Pre-fetch SQLite progress, completed changes & new changes
    let (mut done_by_proj, mut progress_by_proj) =
        db.list_period_done_changes_and_progress_range(&cutoff_iso, Some(&until_exclusive_iso))?;
    let mut new_changes_by_proj = db
        .list_period_new_change_counts_range(&cutoff_iso, Some(&until_exclusive_iso))
        .unwrap_or_default();

    let mut report_items = Vec::with_capacity(projects.len());
    for proj in projects {
        let completed_changes = done_by_proj.remove(&proj.id).unwrap_or_default();
        let progress_entries = progress_by_proj.remove(&proj.id).unwrap_or_default();
        let new_changes_count = new_changes_by_proj.remove(&proj.id).unwrap_or(0);
        let (token_total, token_billed, token_messages) =
            project_tokens.get(&proj.id).copied().unwrap_or((0, 0, 0));
        let (claude_s, codex_s, t3_s, agy_s, codex_tokens, session_turns) = proj_sessions
            .get(&proj.id)
            .copied()
            .unwrap_or((0, 0, 0, 0, 0, 0));
        let agy_tokens = proj_agy_tokens.get(&proj.id).copied().unwrap_or(0);
        let git_stat = git_by_proj.remove(&proj.id).unwrap_or_default();

        let created_in_period = !is_all_time
            && proj.created_at.as_str() >= cutoff_iso.as_str()
            && proj.created_at.as_str() < until_exclusive_iso.as_str();
        let first_commit_in_period = !is_all_time
            && git_stat.commit_count > 0
            && git_stat
                .first_commit_ts
                .is_some_and(|fts| fts >= min_sec && fts < max_sec_excl);
        let is_new_project = created_in_period || first_commit_in_period;
        let new_project_reason = if created_in_period {
            Some("新建/新纳管".to_string())
        } else if first_commit_in_period {
            Some("首次提交开坑".to_string())
        } else {
            None
        };
        let is_archived_in_period = !is_all_time
            && proj.stage == LifecycleStage::Archived
            && proj.updated_at.as_str() >= cutoff_iso.as_str()
            && proj.updated_at.as_str() < until_exclusive_iso.as_str();

        let total_sessions = claude_s + codex_s + t3_s + agy_s;
        let has_code_or_mgmt = !completed_changes.is_empty()
            || !progress_entries.is_empty()
            || git_stat.commit_count > 0
            || new_changes_count > 0;
        let has_session_or_token =
            total_sessions > 0 || token_total > 0 || codex_tokens > 0 || agy_tokens > 0;

        if !has_code_or_mgmt
            && !has_session_or_token
            && !is_new_project
            && !is_archived_in_period
        {
            continue;
        }

        let session_only = !has_code_or_mgmt && has_session_or_token;
        let churn = git_stat.lines_added.saturating_add(git_stat.lines_deleted);
        let churn_pts = if churn > 0 {
            ((1.0 + churn as f64).ln() * 3.0).round() as u32
        } else {
            0
        };
        let workload_score = git_stat.commit_count * 4
            + completed_changes.len() as u32 * 5
            + progress_entries.len() as u32 * 3
            + new_changes_count * 2
            + total_sessions * 2
            + churn_pts;

        let project_name = proj
            .display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&proj.folder_name)
            .to_string();

        for (date, (commits, added, deleted)) in git_stat.daily {
            if date >= since_date && date <= until_date {
                let de = daily_map
                    .entry(date)
                    .or_insert_with(|| (0, 0, 0, 0, 0, HashSet::new()));
                de.0 += commits;
                de.1 = de.1.saturating_add(added);
                de.2 = de.2.saturating_add(deleted);
                de.5.insert(project_name.clone());
            }
        }

        report_items.push(PeriodReportProjectItem {
            project_id: proj.id,
            project_name,
            group_name: proj.group_name,
            stage: proj.stage.as_str().to_string(),
            completed_changes,
            progress_entries,
            commit_count: git_stat.commit_count,
            commit_subjects: git_stat.commit_subjects,
            lines_added: git_stat.lines_added,
            lines_deleted: git_stat.lines_deleted,
            files_changed: git_stat.files_changed,
            new_changes_count,
            token_total,
            token_billed,
            token_messages,
            codex_tokens,
            agy_tokens,
            claude_sessions: claude_s,
            codex_sessions: codex_s,
            t3_sessions: t3_s,
            agy_sessions: agy_s,
            total_sessions,
            session_turns,
            is_new_project,
            new_project_reason,
            is_archived_in_period,
            session_only,
            workload_score,
        });
    }

    report_items.sort_by(|a, b| {
        b.workload_score
            .cmp(&a.workload_score)
            .then_with(|| {
                (b.token_total + b.codex_tokens + b.agy_tokens)
                    .cmp(&(a.token_total + a.codex_tokens + a.agy_tokens))
            })
            .then_with(|| a.project_name.cmp(&b.project_name))
    });

    let total_completed_changes: u32 = report_items
        .iter()
        .map(|p| p.completed_changes.len() as u32)
        .sum();
    let total_progress_entries: u32 = report_items
        .iter()
        .map(|p| p.progress_entries.len() as u32)
        .sum();
    let total_commits: u32 = report_items.iter().map(|p| p.commit_count).sum();
    let total_lines_added: u64 = report_items.iter().map(|p| p.lines_added).sum();
    let total_lines_deleted: u64 = report_items.iter().map(|p| p.lines_deleted).sum();
    let total_files_changed: u32 = report_items.iter().map(|p| p.files_changed).sum();
    let total_new_changes: u32 = report_items.iter().map(|p| p.new_changes_count).sum();
    let total_sessions: u32 = report_items.iter().map(|p| p.total_sessions).sum();
    let session_only_project_count: u32 = report_items.iter().filter(|p| p.session_only).count() as u32;
    let active_project_count = report_items.len() as u32;

    let new_projects: Vec<PeriodNewProjectSummary> = report_items
        .iter()
        .filter(|p| p.is_new_project)
        .map(|p| PeriodNewProjectSummary {
            project_id: p.project_id.clone(),
            project_name: p.project_name.clone(),
            group_name: p.group_name.clone(),
            stage: p.stage.clone(),
            reason: p
                .new_project_reason
                .clone()
                .unwrap_or_else(|| "本期新增".to_string()),
            commit_count: p.commit_count,
            lines_added: p.lines_added,
            total_sessions: p.total_sessions,
        })
        .collect();

    let archived_in_period: Vec<String> = report_items
        .iter()
        .filter(|p| p.is_archived_in_period)
        .map(|p| p.project_name.clone())
        .collect();

    let daily_activity: Vec<PeriodDailyBucket> = daily_map
        .into_iter()
        .map(|(date, (commit_count, lines_added, lines_deleted, session_count, tokens, set))| {
            let mut active_projects: Vec<String> = set.into_iter().collect();
            active_projects.sort();
            PeriodDailyBucket {
                date,
                commit_count,
                lines_added,
                lines_deleted,
                session_count,
                tokens,
                active_projects,
            }
        })
        .collect();

    let mut report = PeriodReport {
        days: span_days,
        since_date,
        until_date,
        active_project_count,
        total_completed_changes,
        total_progress_entries,
        total_commits,
        total_lines_added,
        total_lines_deleted,
        total_files_changed,
        total_new_changes,
        total_tokens,
        total_billed_tokens,
        total_token_messages,
        total_codex_tokens,
        total_agy_tokens,
        total_sessions,
        session_only_project_count,
        token_cache_hit_rate,
        new_projects,
        archived_in_period,
        daily_activity,
        telemetry_epoch: crate::telemetry::current_telemetry_epoch(),
        elapsed_ms: started.elapsed().as_millis() as u64,
        projects: report_items,
        markdown: String::new(),
    };
    report.markdown = format_period_report_by_mode(&report, "workload", &[]);
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_porcelain_z_handles_unicode_and_renames() {
        let raw = b" M src/App.tsx\0?? \xe4\xb8\xad\xe6\x96\x87\xe6\x96\x87\xe4\xbb\xb6.md\0R  new.rs\0old.rs\0";
        let files = parse_porcelain_z(raw);
        assert_eq!(files.len(), 3);
        assert_eq!(files[0].path, "src/App.tsx");
        assert_eq!(files[0].status_label, "修改");
        assert_eq!(files[1].path, "中文文件.md");
        assert_eq!(files[1].status_label, "未跟踪");
        assert_eq!(files[2].path, "new.rs");
        assert_eq!(files[2].status_label, "重命名");
    }

    #[test]
    fn test_format_compact_tokens_and_local_day_start() {
        assert_eq!(format_compact_tokens(950), "950");
        assert_eq!(format_compact_tokens(1_250), "1.2K");
        assert_eq!(format_compact_tokens(250_000), "250K");
        assert_eq!(format_compact_tokens(3_450_000), "3.45M");
        assert_eq!(format_compact_tokens(12_300_000), "12.3M");
        assert_eq!(format_compact_tokens(2_500_000_000), "2.50B");
        let day = NaiveDate::from_ymd_opt(2026, 11, 29).unwrap();
        let iso = local_day_start_utc_rfc3339(day);
        assert!(chrono::DateTime::parse_from_rfc3339(&iso).is_ok());
    }

    #[test]
    fn test_parse_git_numstat_skips_lockfiles_and_counts_daily() {
        let raw = "\
__COMMIT__
abc1234\t2026-12-17\tfeat: add retro cockpit
120\t15\tsrc/ReportPage.tsx
5000\t4000\tCargo.lock
-\t-\tassets/logo.png
__COMMIT__
def5678\t2026-12-18\tfix: polish chart
30\t5\tsrc/ReportPage.tsx
10\t2\tsrc/types.ts
";
        let parsed = parse_git_numstat_log(raw);
        assert_eq!(parsed.commit_count, 2);
        assert_eq!(parsed.lines_added, 160);
        assert_eq!(parsed.lines_deleted, 22);
        assert_eq!(parsed.files_changed, 3);
        assert_eq!(parsed.daily.get("2026-12-17"), Some(&(1, 120, 15)));
        assert_eq!(parsed.daily.get("2026-12-18"), Some(&(1, 40, 7)));
    }
}
