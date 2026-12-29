use crate::common::{print_output, ParsedArgs};
use crate::help::module_help;
use ai_project_manager_lib::backup_snapshots;
use ai_project_manager_lib::db::Database;
use ai_project_manager_lib::git_ops;
use ai_project_manager_lib::models::BackupPayload;
use serde_json::json;
use std::fs;
use std::path::Path;

pub fn handle_backup(
    db: &Database,
    db_path: &Path,
    sub: &str,
    args: &ParsedArgs,
    as_json: bool,
) -> Result<(), String> {
    match sub {
        "snapshots" => {
            let list = backup_snapshots::list_backup_snapshots(db_path)?;
            let human = list.iter().map(|m| format!("{}  项目 {} · 待办 {} · 进展 {}",
                m.filename, m.project_count, m.change_item_count, m.progress_count))
                .collect::<Vec<_>>().join("\n");
            print_output(as_json, &json!(list), if list.is_empty() { "暂无本地快照" } else { &human });
            Ok(())
        }
        "restore-snapshot" => {
            if args.bools.iter().any(|k| !matches!(k.as_str(), "dry-run" | "json"))
                || args.flags.keys().any(|k| !matches!(k.as_str(), "db" | "t3-home"))
            {
                return Err("还原快照参数无效，预览请使用 --dry-run".into());
            }
            let [name] = args.positionals.as_slice() else {
                return Err("请提供一个快照文件名".into());
            };
            let meta = backup_snapshots::inspect_snapshot(db_path, name)?;
            let dry = args.has("dry-run");
            let safety = if dry { None } else {
                Some(backup_snapshots::restore_backup_snapshot(db, db_path, name)?)
            };
            let human = format!("{} {} · 项目 {} · 待办 {} · 进展 {}",
                if dry { "预览" } else { "已还原" }, name,
                meta.project_count, meta.change_item_count, meta.progress_count);
            print_output(as_json, &json!({"dryRun":dry,"snapshot":meta,"safetySnapshot":safety}), &human);
            Ok(())
        }
        "export" => {
            let out_path = args
                .positionals
                .first()
                .map(|s| s.trim())
                .or_else(|| args.get("output").map(str::trim))
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "缺少导出路径：aipm backup export <output.json>".to_string())?;

            let payload = db.export_backup()?;
            let serialized = serde_json::to_string_pretty(&payload)
                .map_err(|e| format!("序列化备份失败: {e}"))?;

            let path = Path::new(out_path);
            if let Some(parent) = path.parent() {
                if !parent.as_os_str().is_empty() {
                    fs::create_dir_all(parent)
                        .map_err(|e| format!("创建导出目录失败: {e}"))?;
                }
            }
            fs::write(path, &serialized).map_err(|e| format!("写入备份文件失败: {e}"))?;

            let val = json!({
                "ok": true,
                "action": "export",
                "path": out_path,
                "bytes": serialized.len(),
                "version": payload.version,
                "exportedAt": payload.exported_at,
                "counts": {
                    "projects": payload.projects.len(),
                    "changeItems": payload.change_items.len(),
                    "progressEntries": payload.progress_entries.len(),
                    "scanRoots": payload.scan_roots.len(),
                    "ignoredDirectories": payload.ignored_directories.len(),
                    "aiPresets": payload.ai_config_presets.len(),
                }
            });
            print_output(
                as_json,
                &val,
                &format!(
                    "已导出备份至 {out_path}（{} 项目 / {} 待改 / {} 进展，{:.1} KB）",
                    payload.projects.len(),
                    payload.change_items.len(),
                    payload.progress_entries.len(),
                    serialized.len() as f64 / 1024.0
                ),
            );
            Ok(())
        }
        "import" => {
            let in_path = args
                .positionals
                .first()
                .map(|s| s.trim())
                .or_else(|| args.get("input").map(str::trim))
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    "缺少导入路径：aipm backup import <input.json> [--dry-run]".to_string()
                })?;

            let raw = fs::read_to_string(in_path).map_err(|e| format!("读取备份文件失败: {e}"))?;
            let payload: BackupPayload =
                serde_json::from_str(&raw).map_err(|e| format!("解析备份 JSON 失败: {e}"))?;

            payload.validate()?;
            let counts = json!({
                "projects": payload.projects.len(),
                "changeItems": payload.change_items.len(),
                "progressEntries": payload.progress_entries.len(),
                "scanRoots": payload.scan_roots.len(),
                "ignoredDirectories": payload.ignored_directories.len(),
                "aiPresets": payload.ai_config_presets.len(),
            });

            if args.has("dry-run") {
                let val = json!({
                    "ok": true,
                    "dryRun": true,
                    "action": "import",
                    "path": in_path,
                    "version": payload.version,
                    "exportedAt": payload.exported_at,
                    "counts": counts,
                });
                print_output(
                    as_json,
                    &val,
                    &format!(
                        "[预演] 备份校验通过（{} 项目 / {} 待改 / {} 进展），移除 --dry-run 后执行覆盖导入",
                        payload.projects.len(),
                        payload.change_items.len(),
                        payload.progress_entries.len()
                    ),
                );
                return Ok(());
            }

            let proj_n = payload.projects.len();
            let change_n = payload.change_items.len();
            let prog_n = payload.progress_entries.len();
            let safety = backup_snapshots::restore_payload(db, db_path, payload)?;

            let val = json!({
                "ok": true,
                "action": "import",
                "safetySnapshot": safety,
                "path": in_path,
                "counts": counts,
            });
            print_output(
                as_json,
                &val,
                &format!("已从 {in_path} 恢复备份（{proj_n} 项目 / {change_n} 待改 / {prog_n} 进展）"),
            );
            Ok(())
        }
        _ => Err(format!(
            "未知 backup 子命令：{sub}\n\n{}",
            module_help("backup")
        )),
    }
}

pub fn handle_report(db: &Database, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    let all_time = args.has("all");
    let days = if all_time {
        0
    } else {
        args.get("days")
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(7)
            .clamp(1, 3650)
    };
    let start_date = if all_time {
        Some("all".to_string())
    } else {
        args.get("from")
            .or_else(|| args.get("since"))
            .map(|s| s.to_string())
    };
    let end_date = args
        .get("to")
        .or_else(|| args.get("until"))
        .map(|s| s.to_string());
    let mode = args.get("mode").unwrap_or("workload").trim().to_lowercase();
    let exclude_groups = args.csv("exclude-group");

    let rep = git_ops::generate_period_report_range_with_t3_home(
        db,
        days,
        start_date.as_deref(),
        end_date.as_deref(),
        args.get("t3-home"),
    )?;
    let md = git_ops::format_period_report_by_mode(&rep, &mode, &exclude_groups);

    let mut written_path: Option<String> = None;
    if let Some(out_path) = args.get("output").map(str::trim).filter(|s| !s.is_empty()) {
        let path = Path::new(out_path);
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|e| format!("创建输出目录失败: {e}"))?;
            }
        }
        fs::write(path, &md).map_err(|e| format!("写入报告文件失败: {e}"))?;
        written_path = Some(out_path.to_string());
    }

    let val = json!({
        "ok": true,
        "mode": mode,
        "excludeGroups": exclude_groups,
        "outputPath": written_path,
        "report": rep,
        "markdown": md,
    });

    let human = if let Some(ref p) = written_path {
        format!(
            "已生成复盘报告（{} ~ {} · 模式 {mode}）并写入 {p}",
            rep.since_date, rep.until_date
        )
    } else {
        md.clone()
    };
    print_output(as_json, &val, &human);
    Ok(())
}

pub fn handle_digest(db: &Database, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    let refresh = args.has("refresh");
    let rep = ai_project_manager_lib::digest::build_global_digest(db, refresh)?;
    let val = json!({
        "ok": true,
        "digest": rep,
    });
    let mut lines: Vec<String> = vec![rep.summary.clone()];
    if rep.ai_updates_outdated > 0 {
        lines.push(format!("• AI 资产更新雷达：{} 项可更新", rep.ai_updates_outdated));
    }
    for cli in &rep.cli_alerts {
        lines.push(format!(
            "• 伴生 CLI [{}] {} ({})",
            cli.status, cli.command, cli.project_name
        ));
    }
    for del in &rep.delivery_alerts {
        lines.push(format!(
            "• 交付提醒 {}：{}",
            del.project_name,
            del.reasons.join("；")
        ));
    }
    if rep.cleanable_worktrees > 0 {
        let mb = (rep.cleanable_worktree_bytes as f64) / (1024.0 * 1024.0);
        lines.push(format!(
            "• Worktree 清理：{} 个可安全回收（约 {:.1} MB）",
            rep.cleanable_worktrees, mb
        ));
    }
    print_output(as_json, &val, &lines.join("\n"));
    Ok(())
}

pub fn handle_batch(
    db: &Database,
    sub: &str,
    args: &ParsedArgs,
    as_json: bool,
) -> Result<(), String> {
    if sub != "run" {
        return Err(format!(
            "未知 batch 子命令：{sub}\n\n{}",
            module_help("batch")
        ));
    }
    for key in &args.bools {
        if !matches!(key.as_str(), "dry-run" | "json") {
            return Err(format!("未知选项或缺少值 --{key}"));
        }
    }
    for (key, values) in &args.flags {
        if !matches!(key.as_str(), "projects" | "stage" | "group" | "cmd" | "command"
            | "timeout" | "concurrency" | "db" | "t3-home") {
            return Err(format!("未知选项 --{key}"));
        }
        if matches!(key.as_str(), "projects" | "stage" | "group")
            && values.iter().any(|v| v.split(',').any(|part| part.trim().is_empty()))
        {
            return Err(format!("筛选条件 --{key} 不能为空"));
        }
    }
    if args.positionals.len() > 1
        || (!args.positionals.is_empty() && (args.has("cmd") || args.has("command")))
        || args.positionals.first().is_some_and(|s| s.starts_with('-'))
    {
        return Err("批处理参数无效，请检查多余参数或单横线选项，筛选项目请用 --projects".into());
    }
    let command = args
        .get("cmd")
        .or_else(|| args.get("command"))
        .or_else(|| args.positionals.first().map(String::as_str))
        .ok_or_else(|| "请通过 --cmd \"<命令>\" 指定要跨项目执行的命令".to_string())?;

    let all_projects = db.list_projects()?;
    let explicit_ids: std::collections::HashSet<String> = args
        .csv("projects")
        .into_iter()
        .map(|s| s.to_lowercase())
        .collect();
    let stage_filters: std::collections::HashSet<String> = args
        .csv("stage")
        .into_iter()
        .map(|s| s.to_lowercase())
        .collect();
    let group_filter = args.get("group").map(|s| s.to_lowercase());

    let selected_ids: Vec<String> = all_projects
        .iter()
        .filter(|p| {
            if p.is_archived() {
                return false;
            }
            if !explicit_ids.is_empty() {
                let hit = explicit_ids.contains(&p.id.to_lowercase())
                    || explicit_ids.contains(&p.folder_name.to_lowercase())
                    || p.display_name
                        .as_deref()
                        .is_some_and(|n| explicit_ids.contains(&n.to_lowercase()));
                if !hit {
                    return false;
                }
            } else if stage_filters.is_empty() && group_filter.is_none() {
                // Default scope when no filter is passed: Active projects only
                if p.stage.as_str() != "active" {
                    return false;
                }
            }
            if !stage_filters.is_empty() && !stage_filters.contains(p.stage.as_str()) {
                return false;
            }
            if let Some(ref g) = group_filter {
                if p.group_name.as_deref().unwrap_or("").to_lowercase() != *g {
                    return false;
                }
            }
            true
        })
        .map(|p| p.id.clone())
        .collect();

    if selected_ids.is_empty() {
        return Err("没有匹配的项目可执行批量命令（默认筛选 active 阶段，可通过 --stage / --group / --projects 指定）".to_string());
    }

    let dry_run = args.has("dry-run");
    let concurrency = args
        .get("concurrency")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(3);
    let timeout = args
        .get("timeout")
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(30);

    let report = ai_project_manager_lib::batch_ops::run_batch_command_on_projects(
        db,
        &selected_ids,
        command,
        dry_run,
        concurrency,
        timeout,
    )?;

    let val = json!({
        "ok": report.failed == 0,
        "report": report,
    });
    let mut lines: Vec<String> = Vec::new();
    lines.push(format!(
        "{}批量命令 `{}` · 目标 {} 个 · 成功 {} · 失败 {} · 跳过 {}",
        if report.dry_run { "[预演] " } else { "" },
        report.command,
        report.total,
        report.succeeded,
        report.failed,
        report.skipped
    ));
    for r in &report.results {
        if let Some(ref reason) = r.skipped_reason {
            lines.push(format!("  - [跳过] {} ({reason})", r.project_name));
        } else if report.dry_run {
            lines.push(format!("  + [待执行] {} -> {}", r.project_name, r.path));
        } else {
            let status = if r.ok { "OK" } else { "FAIL" };
            let first_line = r
                .stdout
                .lines()
                .next()
                .or_else(|| r.stderr.lines().next())
                .unwrap_or("");
            lines.push(format!(
                "  - [{status}] {} ({}ms){}",
                r.project_name,
                r.duration_ms,
                if first_line.is_empty() {
                    String::new()
                } else {
                    format!(" · {first_line}")
                }
            ));
        }
    }
    print_output(as_json, &val, &lines.join("\n"));
    Ok(())
}

#[cfg(test)]
mod snapshot_tests {
    use super::*;

    #[test]
    fn restore_preview_neither_imports_nor_creates_a_safety_copy() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("data.db");
        let db = Database::open_in_memory().unwrap();
        let snapshot = backup_snapshots::create_manual_snapshot(&db, &path).unwrap();
        db.upsert_discovered_project("E:/new-project", true).unwrap();
        let args = ParsedArgs::parse(&[snapshot.filename, "--dry-run".into(), "--json".into()]);
        handle_backup(&db, &path, "restore-snapshot", &args, true).unwrap();
        assert_eq!(db.list_projects().unwrap().len(), 1);
        assert_eq!(backup_snapshots::list_backup_snapshots(&path).unwrap().len(), 1);
    }
}
