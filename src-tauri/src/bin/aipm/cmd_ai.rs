use crate::common::{print_output, project_label, require_project, ParsedArgs};
use crate::help::module_help;
use ai_project_manager_lib::antigravity;
use ai_project_manager_lib::claude_config;
use ai_project_manager_lib::codex;
use ai_project_manager_lib::db::Database;
use serde_json::{json, Value};

pub fn handle_ai(db: &Database, sub: &str, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    match sub {
        "profile" | "show" | "status" => {
            let projects = db.list_projects()?;
            let target = args
                .positionals
                .first()
                .map(|s| s.as_str())
                .or_else(|| args.get("project"));
            let proj = require_project(&projects, target)?;

            let engine = args
                .get("engine")
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "all".to_string());
            if !matches!(engine.as_str(), "all" | "claude" | "agy" | "codex") {
                return Err(format!(
                    "无效引擎：{engine}（可选：all, claude, agy, codex）"
                ));
            }

            let mut claude_val: Value = Value::Null;
            let mut claude_summary = String::new();
            if engine == "all" || engine == "claude" {
                match claude_config::inspect_project_ai_profile(&proj.path) {
                    Ok(p) => {
                        let mcp_total =
                            p.global_mcps.len() + p.local_project_mcps.len() + p.project_mcps.len();
                        claude_summary = format!(
                            "Claude: skills={}(proj={}), mcps={}, agents={}, rules={}, workflows={}, plugins={}",
                            p.project_skills.len() + p.global_skills.len(),
                            p.project_skills.len(),
                            mcp_total,
                            p.project_agents.len() + p.global_agents.len(),
                            p.project_rules.len() + p.global_rules.len(),
                            p.project_workflows.len() + p.global_workflows.len(),
                            p.plugins.len()
                        );
                        claude_val = serde_json::to_value(&p).unwrap_or(Value::Null);
                    }
                    Err(e) => {
                        if engine == "claude" {
                            return Err(e);
                        }
                        claude_val = json!({ "error": e });
                    }
                }
            }

            let mut agy_val: Value = Value::Null;
            let mut agy_summary = String::new();
            if engine == "all" || engine == "agy" {
                if let Some(home) = antigravity::home_dir() {
                    let settings = db.get_settings().ok();
                    let p = antigravity::inspect_project_agy_profile_with_settings_at(
                        &home,
                        &proj.path,
                        settings.as_ref(),
                    );
                    agy_summary = format!(
                        "AGY: rules={}, skills={}(proj={}), mcps={}, hooks={}, plugins={}",
                        p.rules.len(),
                        p.project_skills.len() + p.global_skills.len(),
                        p.project_skills.len(),
                        p.project_mcp_servers.len() + p.global_mcp_servers.len(),
                        p.hooks.len(),
                        p.plugins.len()
                    );
                    agy_val = serde_json::to_value(&p).unwrap_or(Value::Null);
                } else {
                    agy_val = json!({ "error": "无法定位用户主目录" });
                }
            }

            let mut codex_val: Value = Value::Null;
            let mut codex_summary = String::new();
            if engine == "all" || engine == "codex" {
                match codex::get_project_codex_profile(&proj.path) {
                    Ok(p) => {
                        codex_summary = format!(
                            "Codex: available={}, agentsMd={}, skills={}(proj={}), mcps={}, hooks={}",
                            p.cli_status.available,
                            p.has_agents_md,
                            p.project_skills.len() + p.global_skills.len(),
                            p.project_skills.len(),
                            p.mcp_servers.len(),
                            p.hooks_count
                        );
                        codex_val = serde_json::to_value(&p).unwrap_or(Value::Null);
                    }
                    Err(e) => {
                        if engine == "codex" {
                            return Err(e);
                        }
                        codex_val = json!({ "error": e });
                    }
                }
            }

            let label = project_label(proj);
            let val = json!({
                "ok": true,
                "engine": engine,
                "project": {
                    "id": proj.id,
                    "name": label,
                    "path": proj.path,
                    "stage": proj.stage,
                    "preferredAiEngine": proj.preferred_ai_engine,
                },
                "claude": claude_val,
                "agy": agy_val,
                "codex": codex_val,
            });

            let mut lines = vec![format!("{label} ({})", proj.path)];
            if !claude_summary.is_empty() {
                lines.push(format!("  {claude_summary}"));
            }
            if !agy_summary.is_empty() {
                lines.push(format!("  {agy_summary}"));
            }
            if !codex_summary.is_empty() {
                lines.push(format!("  {codex_summary}"));
            }
            print_output(as_json, &val, &lines.join("\n"));
            Ok(())
        }
        _ => Err(format!("未知 ai 子命令：{sub}\n\n{}", module_help("ai"))),
    }
}
