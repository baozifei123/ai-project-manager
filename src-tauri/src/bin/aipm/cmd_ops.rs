use crate::common::{print_output, ParsedArgs};
use crate::help::module_help;
use ai_project_manager_lib::db::Database;
use ai_project_manager_lib::git_ops;
use ai_project_manager_lib::models::BackupPayload;
use serde_json::json;
use std::fs;
use std::path::Path;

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
