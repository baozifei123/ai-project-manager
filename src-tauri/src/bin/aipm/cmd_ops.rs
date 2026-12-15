use crate::common::{print_output, ParsedArgs};
use crate::help::module_help;
use ai_project_manager_lib::db::Database;
use ai_project_manager_lib::git_ops;
use ai_project_manager_lib::models::{BackupPayload, PeriodReport};
use serde_json::json;
use std::fs;
use std::path::Path;

fn format_period_report_markdown(rep: &PeriodReport) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "# 阶段工作复盘（{} ~ {}，近 {} 天）\n\n",
        rep.since_date, rep.until_date, rep.days
    ));
    out.push_str(&format!(
        "- 活跃项目：{} 个\n- 完成待改：{} 项\n- 进展日志：{} 条\n- Git 提交：{} 次\n- Token 消耗：{}（计费 {}，{} 条消息）\n\n",
        rep.active_project_count,
        rep.total_completed_changes,
        rep.total_progress_entries,
        rep.total_commits,
        rep.total_tokens,
        rep.total_billed_tokens,
        rep.total_token_messages
    ));

    if rep.projects.is_empty() {
        out.push_str("_该周期内暂无项目活动记录。_\n");
        return out;
    }

    for item in &rep.projects {
        out.push_str(&format!("## {}\n", item.project_name));
        if !item.completed_changes.is_empty() {
            out.push_str("### 已完成待改\n");
            for c in &item.completed_changes {
                out.push_str(&format!("- {c}\n"));
            }
        }
        if !item.progress_entries.is_empty() {
            out.push_str("### 进展记录\n");
            for p in &item.progress_entries {
                out.push_str(&format!("- {p}\n"));
            }
        }
        if item.commit_count > 0 {
            out.push_str(&format!("### Git 提交（{} 次）\n", item.commit_count));
            for s in item.commit_subjects.iter().take(10) {
                out.push_str(&format!("- {s}\n"));
            }
        }
        out.push('\n');
    }
    out
}

pub fn handle_backup(
    db: &Database,
    sub: &str,
    args: &ParsedArgs,
    as_json: bool,
) -> Result<(), String> {
    match sub {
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
            db.import_backup(payload)?;

            let val = json!({
                "ok": true,
                "action": "import",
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
    let days = args
        .get("days")
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(7)
        .clamp(1, 365);

    let rep = git_ops::generate_period_report(db, days)?;
    let md = format_period_report_markdown(&rep);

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
        "outputPath": written_path,
        "report": rep,
        "markdown": md,
    });

    let human = if let Some(ref p) = written_path {
        format!("已生成近 {days} 天复盘报告并写入 {p}")
    } else {
        md.clone()
    };
    print_output(as_json, &val, &human);
    Ok(())
}
