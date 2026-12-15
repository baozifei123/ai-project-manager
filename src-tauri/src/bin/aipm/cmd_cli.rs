use crate::common::{print_output, project_label, require_project, ParsedArgs};
use crate::help::module_help;
use ai_project_manager_lib::cli_toolbox;
use ai_project_manager_lib::db::Database;
use ai_project_manager_lib::models::CompanionCliConfig;
use serde_json::json;

pub fn handle_cli(db: &Database, sub: &str, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    match sub {
        "list" | "ls" | "status" => {
            let probe = args.has("probe");
            let ov = cli_toolbox::get_cli_toolbox_overview(db, probe)?;
            let stale_count = ov.project_clis.iter().filter(|c| c.status == "stale").count();
            let missing_count = ov
                .project_clis
                .iter()
                .filter(|c| c.status == "missing")
                .count();
            let val = json!({
                "ok": true,
                "probedVersions": ov.probed_versions,
                "staleCount": stale_count,
                "missingCount": missing_count,
                "overview": ov,
            });
            let mut lines = Vec::new();
            lines.push(format!(
                "项目伴生 CLI {} 个（落后源码 {} / 未安装 {}）· 智能发现可认领 {} 个 · 待归属 ~/.local/bin {} 个 · 第三方 CLI Skill {} 个",
                ov.project_clis.len(),
                stale_count,
                missing_count,
                ov.discovery_candidates.len(),
                ov.unbound_custom_bins.len(),
                ov.third_party_cli_skills.len()
            ));
            for c in &ov.project_clis {
                let ver = c.version.as_deref().unwrap_or("-");
                lines.push(format!(
                    "  [{}] {} ({}) · ver={} · skill={}",
                    c.status,
                    c.config.command,
                    c.project_name,
                    ver,
                    if !c.skill_found {
                        "missing"
                    } else if c.skill_stale {
                        "stale"
                    } else {
                        "ok"
                    }
                ));
            }
            for cand in &ov.discovery_candidates {
                lines.push(format!(
                    "  [候选] {} → {} ({})",
                    cand.command, cand.project_name, cand.manifest_source
                ));
            }
            print_output(as_json, &val, &lines.join("\n"));
            Ok(())
        }
        "bind" | "set" => {
            let command = args
                .positionals
                .first()
                .map(|s| s.trim().to_string())
                .or_else(|| args.get("command").map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "缺少命令名：aipm cli bind <command> [--project <target>]".to_string())?;

            let projects = db.list_projects()?;
            let target = args
                .get("project")
                .or_else(|| args.positionals.get(1).map(|s| s.as_str()));
            let proj = require_project(&projects, target)?;

            let existing = proj.companion_cli.clone();
            let cfg = CompanionCliConfig {
                command: command.clone(),
                install_command: args
                    .get("install")
                    .map(|s| s.to_string())
                    .or_else(|| existing.as_ref().and_then(|e| e.install_command.clone())),
                skill_name: args
                    .get("skill")
                    .map(|s| s.to_string())
                    .or_else(|| existing.as_ref().and_then(|e| e.skill_name.clone())),
                version_args: args
                    .get("version-args")
                    .map(|s| s.to_string())
                    .or_else(|| existing.as_ref().and_then(|e| e.version_args.clone())),
            };

            let updated = db.set_project_companion_cli(&proj.id, Some(cfg))?;
            let label = project_label(&updated);
            let val = json!({
                "ok": true,
                "project": {
                    "id": updated.id,
                    "name": label,
                    "path": updated.path,
                },
                "companionCli": updated.companion_cli,
            });
            print_output(as_json, &val, &format!("已为「{label}」绑定伴生 CLI：{command}"));
            Ok(())
        }
        "unbind" | "clear" | "remove" => {
            let projects = db.list_projects()?;
            let target = args
                .positionals
                .first()
                .map(|s| s.as_str())
                .or_else(|| args.get("project"));
            let proj = require_project(&projects, target)?;
            let updated = db.set_project_companion_cli(&proj.id, None)?;
            let label = project_label(&updated);
            let val = json!({
                "ok": true,
                "project": {
                    "id": updated.id,
                    "name": label,
                    "path": updated.path,
                },
                "companionCli": serde_json::Value::Null,
            });
            print_output(as_json, &val, &format!("已解除「{label}」的伴生 CLI 绑定"));
            Ok(())
        }
        "help" | "probe-help" => {
            let command = args
                .positionals
                .first()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "缺少命令名：aipm cli help <command>".to_string())?;
            let text = cli_toolbox::probe_cli_help(command)?;
            let val = json!({
                "ok": true,
                "command": command,
                "help": text,
            });
            print_output(as_json, &val, &text);
            Ok(())
        }
        _ => Err(format!("未知 cli 子命令：{sub}\n\n{}", module_help("cli"))),
    }
}
