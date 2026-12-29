use crate::common::{print_output, project_label, require_project, ParsedArgs};
use crate::help::module_help;
use ai_project_manager_lib::antigravity;
use ai_project_manager_lib::claude_config;
use ai_project_manager_lib::codex;
use ai_project_manager_lib::db::Database;
use serde_json::{json, Value};

mod presets;

pub fn handle_ai(db: &Database, sub: &str, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    match sub {
        "presets" | "apply-preset" => presets::handle(db, sub, args, as_json),
        "clean-agy-disabled" => {
            let projects = db.list_projects()?;
            let proj = require_project(&projects, args.positionals.first().map(String::as_str))?;
            let home = antigravity::home_dir().ok_or("无法定位用户主目录")?;
            antigravity::clean_legacy_disabled_at(&home, &proj.path)?;
            print_output(as_json, &json!({"ok":true}), "已迁移项目及全局 AGY 停用项");
            Ok(())
        }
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
                    if p.legacy_disabled_count > 0 {
                        agy_summary.push_str(&format!(" 警告：AGY 不识别 disabled: true，{} 项实际仍在生效，请运行 ai clean-agy-disabled <project>",p.legacy_disabled_count));
                    }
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
                            p.mcp_servers.len() + p.project_mcp_servers.len(),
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
        "check-updates" | "updates" => {
            let force_refresh = args.has("refresh") || args.has("force");
            let rep = ai_project_manager_lib::ai_updates::check_ai_asset_updates(db, force_refresh)?;
            let mut lines = vec![format!(
                "AI 资产更新雷达（{}，耗时 {}ms）：共 {} 项可更新（插件 {} · MCP {} · Skills 仓库 {}）",
                if rep.from_cache { "24h 缓存" } else { "实时检查" },
                rep.duration_ms,
                rep.total_outdated,
                rep.plugins_outdated,
                rep.mcps_outdated,
                rep.skills_outdated
            )];
            for p in rep.plugins.iter().filter(|x| x.status == "outdated") {
                lines.push(format!(
                    "  [插件] {}  {} -> {}",
                    p.id,
                    p.installed_sha.as_deref().unwrap_or("-"),
                    p.latest_sha.as_deref().unwrap_or("-")
                ));
            }
            for m in rep.mcps.iter().filter(|x| x.status == "outdated") {
                lines.push(format!(
                    "  [MCP]  {} ({})  {} -> {}",
                    m.name,
                    m.source_kind,
                    m.current_version.as_deref().unwrap_or("-"),
                    m.latest_version.as_deref().unwrap_or("-")
                ));
            }
            for s in rep.skills.iter().filter(|x| x.status == "outdated") {
                lines.push(format!(
                    "  [Skill 仓库] {} ({} 个 Skill)  最新提交 {}",
                    s.repo,
                    s.skill_names.len(),
                    s.latest_commit_sha.as_deref().unwrap_or("-")
                ));
            }
            if rep.total_outdated == 0 {
                lines.push("  所有可检查的插件、本地 MCP 与上游 Skill 仓库均为最新。".to_string());
            }
            if rep.local_only_skills_count > 0 {
                lines.push(format!(
                    "  （已自动跳过 {} 个本地/自研 Skills，远程 HTTP MCP 自动标为服务端托管）",
                    rep.local_only_skills_count
                ));
            }
            let val = json!({ "ok": true, "report": rep });
            print_output(as_json, &val, &lines.join("\n"));
            Ok(())
        }
        "assets-audit" | "audit" | "governance" => {
            let refresh = args.has("refresh") || args.has("force");
            let kind = args
                .get("kind")
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "all".to_string());
            if !matches!(kind.as_str(), "all" | "skills" | "mcps") {
                return Err(format!("无效 kind：{kind}（可选：all, skills, mcps）"));
            }
            let snap = if refresh {
                ai_project_manager_lib::asset_governance::refresh_asset_usage_stats(db)?
            } else {
                ai_project_manager_lib::asset_governance::get_asset_governance_snapshot(db)?
            };
            let s = &snap.summary;
            let mut lines = vec![format!(
                "AI 资产治理体检（最近频次扫描：{} · 回收舱：{} 项）",
                snap.last_usage_scan_at.as_deref().unwrap_or("尚未扫描，可加 --refresh"),
                s.trash_count
            )];
            if kind == "all" || kind == "skills" {
                lines.push(format!(
                    "  Skills: 总计 {} · 活跃 {} · 全禁用 {} · 0调用 {} · AGY幽灵 {} · 常驻税 ~{} tok · 体积 {:.1} MB",
                    s.skills_total,
                    s.skills_active,
                    s.skills_all_disabled,
                    s.skills_zero_usage,
                    s.skills_agy_ghost,
                    s.skills_active_tokens,
                    s.skills_total_bytes as f64 / 1024.0 / 1024.0
                ));
                let mut by_cat: std::collections::BTreeMap<&str, usize> = std::collections::BTreeMap::new();
                for sk in &snap.skills {
                    *by_cat.entry(sk.effective_category.as_str()).or_insert(0) += 1;
                }
                let cat_str = by_cat
                    .iter()
                    .map(|(k, v)| format!("{k}={v}"))
                    .collect::<Vec<_>>()
                    .join(", ");
                lines.push(format!("    按用途分布: {cat_str}"));
            }
            if kind == "all" || kind == "mcps" {
                lines.push(format!(
                    "  MCP:    总计 {} · 活跃 {} · 全禁用 {} · 0调用 {} · 常驻税 ~{} tok",
                    s.mcps_total,
                    s.mcps_active,
                    s.mcps_all_disabled,
                    s.mcps_zero_usage,
                    s.mcps_active_tokens
                ));
                let mut by_cat: std::collections::BTreeMap<&str, usize> = std::collections::BTreeMap::new();
                for m in &snap.mcps {
                    *by_cat.entry(m.effective_category.as_str()).or_insert(0) += 1;
                }
                let cat_str = by_cat
                    .iter()
                    .map(|(k, v)| format!("{k}={v}"))
                    .collect::<Vec<_>>()
                    .join(", ");
                lines.push(format!("    按用途分布: {cat_str}"));
            }
            let val = json!({ "ok": true, "kind": kind, "snapshot": snap });
            print_output(as_json, &val, &lines.join("\n"));
            Ok(())
        }
        "workbench" => {
            let mut settings = db.get_settings()?;
            let prev = settings.primary_workbench.clone();
            let target = args
                .positionals
                .first()
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty());
            let changed = if let Some(ref mode) = target {
                let normalized = match mode.as_str() {
                    "orca" => "orca",
                    "t3" | "t3code" => "t3",
                    "dual" | "both" => "dual",
                    other => {
                        return Err(format!(
                            "无效工作台模式：{other}（可选：orca, t3, dual）"
                        ));
                    }
                };
                if settings.primary_workbench != normalized {
                    settings.primary_workbench = normalized.to_string();
                    settings.t3_archive_mode = normalized == "orca";
                    db.save_settings(&settings)?;
                    true
                } else {
                    false
                }
            } else {
                false
            };
            let current = settings.primary_workbench.as_str();
            let label = match current {
                "orca" => "Orca 主力（T3 退居历史只读）",
                "t3" => "T3 Code 主力（Orca 退居历史只读）",
                _ => "双开并行（Orca + T3 同时活跃）",
            };
            let val = json!({
                "ok": true,
                "primaryWorkbench": current,
                "previousWorkbench": prev,
                "changed": changed,
                "label": label,
            });
            let text = if target.is_some() {
                format!("主力工作台模式：{}（{}）", label, if changed { "已切换" } else { "已是当前模式" })
            } else {
                format!("当前主力工作台模式：{label} ({current})")
            };
            print_output(as_json, &val, &text);
            Ok(())
        }
        _ => Err(format!("未知 ai 子命令：{sub}\n\n{}", module_help("ai"))),
    }
}
