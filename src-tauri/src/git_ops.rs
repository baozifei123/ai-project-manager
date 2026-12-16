use crate::actions::run_git_push;
use crate::db::Database;
use crate::models::{
    GitChangedFile, GitCommitItem, GitMergeResult, GitStashItem, GitWorkflowSnapshot,
    GithubRepoVisibilityInfo, PeriodReport, PeriodReportProjectItem,
};
use chrono::{Duration, Local, NaiveDate, TimeZone, Utc};
use rayon::prelude::*;
use serde_json::Value;
use std::collections::HashMap;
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

pub fn generate_period_report_range(
    db: &Database,
    days: i64,
    start_date: Option<&str>,
    end_date: Option<&str>,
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

    // Reuse cached range token usage so report totals match the Today heatmap 1:1.
    let mut total_tokens = 0u64;
    let mut total_billed_tokens = 0u64;
    let mut total_cache_read = 0u64;
    let mut total_token_messages = 0u64;
    let mut project_tokens: HashMap<String, (u64, u64, u64)> = HashMap::new();
    if let Ok(token_ov) = crate::token_usage_range::get_token_usage_range(db, &since_date, &until_date) {
        for row in token_ov.rows {
            if row.date < since_date || row.date > until_date {
                continue;
            }
            let t_total = row.usage.total_tokens();
            let t_billed = row.usage.billed_tokens();
            total_tokens = total_tokens.saturating_add(t_total);
            total_billed_tokens = total_billed_tokens.saturating_add(t_billed);
            total_cache_read = total_cache_read.saturating_add(row.usage.cache_read_tokens);
            total_token_messages = total_token_messages.saturating_add(row.usage.messages);
            if let Some(pid) = row.project_id {
                let entry = project_tokens.entry(pid).or_insert((0, 0, 0));
                entry.0 = entry.0.saturating_add(t_total);
                entry.1 = entry.1.saturating_add(t_billed);
                entry.2 = entry.2.saturating_add(row.usage.messages);
            }
        }
    }
    let token_cache_hit_rate = if total_tokens > 0 {
        Some(total_cache_read as f64 / total_tokens as f64)
    } else {
        None
    };

    let projects = db.list_projects()?;

    // Pre-fetch SQLite progress & completed changes in 2 indexed queries (replaces 2P+1 N+1 queries)
    let (mut done_by_proj, mut progress_by_proj) =
        db.list_period_done_changes_and_progress_range(&cutoff_iso, Some(&until_exclusive_iso))?;
    let mut project_db_data = Vec::with_capacity(projects.len());
    for proj in projects {
        let completed_changes = done_by_proj.remove(&proj.id).unwrap_or_default();
        let progress_entries = progress_by_proj.remove(&proj.id).unwrap_or_default();
        let token_stat = project_tokens.get(&proj.id).copied().unwrap_or((0, 0, 0));
        project_db_data.push((proj, completed_changes, progress_entries, token_stat));
    }

    let since_arg = format!("--since={cutoff_iso}");
    let before_arg = format!("--before={until_exclusive_iso}");

    // Collect git commits in parallel across projects
    let mut report_items: Vec<PeriodReportProjectItem> = project_db_data
        .into_par_iter()
        .filter_map(|(proj, completed_changes, progress_entries, (token_total, token_billed, token_messages))| {
            let mut commit_subjects = Vec::new();
            let dir = Path::new(&proj.path);
            if !proj.is_missing && dir.join(".git").exists() {
                if let Ok(log_out) = run_git_ok(
                    &proj.path,
                    &["log", &since_arg, &before_arg, "--no-merges", "--format=%h %s"],
                ) {
                    for line in log_out.lines() {
                        let t = line.trim();
                        if !t.is_empty() {
                            commit_subjects.push(t.to_string());
                        }
                    }
                }
            }
            let commit_count = commit_subjects.len() as u32;
            if completed_changes.is_empty() && progress_entries.is_empty() && commit_count == 0 {
                return None;
            }
            commit_subjects.truncate(20);
            Some(PeriodReportProjectItem {
                project_id: proj.id,
                project_name: proj.display_name.unwrap_or(proj.folder_name),
                completed_changes,
                progress_entries,
                commit_count,
                commit_subjects,
                token_total,
                token_billed,
                token_messages,
            })
        })
        .collect();

    report_items.sort_by(|a, b| {
        let a_score =
            (a.completed_changes.len() * 3 + a.progress_entries.len() * 2) as u32 + a.commit_count;
        let b_score =
            (b.completed_changes.len() * 3 + b.progress_entries.len() * 2) as u32 + b.commit_count;
        b_score.cmp(&a_score).then(a.project_name.cmp(&b.project_name))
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
    let active_project_count = report_items.len() as u32;

    let mut md = Vec::new();
    let heading_range = if is_all_time {
        format!("全部历史 ~ {until_date}")
    } else if end_day != today {
        format!("{since_date} ~ {until_date}，共 {span_days} 天")
    } else {
        format!("{since_date} ~ {until_date}，近 {span_days} 天")
    };
    md.push(format!("# AI 项目进展复盘（{heading_range}）"));
    md.push(String::new());
    md.push(format!(
        "- 活跃项目：**{active_project_count}** 个 · 已完成待改项：**{total_completed_changes}** 项 · 进度日志：**{total_progress_entries}** 条 · Git 提交：**{total_commits}** 次"
    ));
    if total_tokens > 0 || total_token_messages > 0 {
        let hit = token_cache_hit_rate
            .map(|r| format!(" · 缓存读取占比 **{:.1}%**", r * 100.0))
            .unwrap_or_default();
        md.push(format!(
            "- Claude 本地 Token 消耗：含缓存 **{}** · 仅新增 **{}** · 助手消息 **{}** 条{}",
            format_compact_tokens(total_tokens),
            format_compact_tokens(total_billed_tokens),
            total_token_messages,
            hit
        ));
    }
    md.push(String::new());

    if report_items.is_empty() {
        md.push("该时间段内暂无已完成待改项、进度日志或 Git 提交记录。".to_string());
    } else {
        for item in &report_items {
            md.push(format!("## {}", item.project_name));
            if item.token_total > 0 || item.token_messages > 0 {
                md.push(format!(
                    "> 本期 Claude Token：含缓存 **{}**（仅新增 {}，{} 条助手消息）",
                    format_compact_tokens(item.token_total),
                    format_compact_tokens(item.token_billed),
                    item.token_messages
                ));
            }
            if !item.completed_changes.is_empty() {
                md.push("### 已完成待改项".to_string());
                for c in &item.completed_changes {
                    md.push(format!("- [x] {c}"));
                }
            }
            if !item.progress_entries.is_empty() {
                md.push("### 进度日志".to_string());
                for e in &item.progress_entries {
                    md.push(format!("- {}", e.replace('\n', " ")));
                }
            }
            if !item.commit_subjects.is_empty() {
                md.push(format!("### Git 提交（共 {} 次）", item.commit_count));
                for c in &item.commit_subjects {
                    md.push(format!("- `{c}`"));
                }
            }
            md.push(String::new());
        }
    }

    Ok(PeriodReport {
        days: span_days,
        since_date,
        until_date,
        active_project_count,
        total_completed_changes,
        total_progress_entries,
        total_commits,
        total_tokens,
        total_billed_tokens,
        total_token_messages,
        token_cache_hit_rate,
        projects: report_items,
        markdown: md.join("\n"),
    })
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
}
