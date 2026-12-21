use crate::common::{
    print_output, project_label, require_project, resolve_t3_home, ParsedArgs,
};
use crate::help::module_help;
use ai_project_manager_lib::agent_stealth;
use ai_project_manager_lib::db::Database;
use ai_project_manager_lib::models::path_key;
use ai_project_manager_lib::t3code;
use serde_json::json;
pub fn handle_sync(db: &Database, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    let projects = db.list_projects()?;
    let t3_home = resolve_t3_home(db, args.get("t3-home"));
    let dry_run = args.has("dry-run");
    let restore_claude = args.has("restore-claude");

    if args.has("pull") {
        let rep = t3code::pull_t3_state_to_ai_pm(db, &projects, t3_home.as_deref(), dry_run)?;
        let val = json!({ "ok": rep.errors.is_empty(), "dryRun": dry_run, "mode": "pull", "report": rep });
        print_output(as_json, &val, &rep.message);
        return Ok(());
    }

    let target_ids: Option<Vec<String>> = if args.has("all") {
        None
    } else {
        let target = args.get("project").or_else(|| args.positionals.first().map(|s| s.as_str()));
        let p = require_project(&projects, target)?;
        Some(vec![p.id.clone()])
    };

    let rep = t3code::sync_projects_to_sessions(
        db,
        None,
        &projects,
        target_ids.as_deref(),
        restore_claude,
        t3_home.as_deref(),
        dry_run,
    )?;
    let val = json!({ "ok": rep.errors.is_empty(), "dryRun": dry_run, "report": rep });
    print_output(as_json, &val, &rep.message);
    Ok(())
}

pub fn handle_restore(db: &Database, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    let projects = db.list_projects()?;
    let target = args.get("project").or_else(|| args.positionals.first().map(|s| s.as_str()));
    let p = require_project(&projects, target)?;
    let t3_home = resolve_t3_home(db, args.get("t3-home"));

    if args.has("dry-run") {
        let val=json!({"ok":true,"dryRun":true,"projectName":project_label(p),"projectId":p.id});
        print_output(as_json,&val,&format!("[预演] 恢复「{}」及随项目收纳的会话",project_label(p)));
        return Ok(());
    }
    let rep = t3code::restore_project_sessions(db, None, &projects, &p.id, t3_home.as_deref())?;
    let val = json!({ "ok": rep.errors.is_empty(), "projectName": project_label(p), "report": rep });
    print_output(as_json, &val, &rep.message);
    Ok(())
}

pub fn handle_stealth(db: &Database, sub: &str, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    match sub {
        "status" => {
            let ov = agent_stealth::inspect_agent_stealth_state()?;
            if let Some(target) = args.get("project").or_else(|| args.positionals.first().map(|s| s.as_str())) {
                let projects = db.list_projects()?;
                let p = require_project(&projects, Some(target))?;
                let pk = path_key(&p.path);
                let prefix = format!("{pk}\\");
                let vis: Vec<_> = ov
                    .visible_agents
                    .iter()
                    .filter(|a| {
                        a.cwd.as_deref().is_some_and(|c| {
                            let ck = path_key(c);
                            ck == pk || ck.starts_with(&prefix)
                        })
                    })
                    .collect();
                let hid: Vec<_> = ov
                    .hidden_agents
                    .iter()
                    .filter(|h| {
                        h.record.cwd.as_deref().is_some_and(|c| {
                            let ck = path_key(c);
                            ck == pk || ck.starts_with(&prefix)
                        })
                    })
                    .collect();
                let val = json!({
                    "ok": true,
                    "projectName": project_label(p),
                    "path": p.path,
                    "visibleCount": vis.len(),
                    "hiddenCount": hid.len(),
                    "visibleAgents": vis,
                    "hiddenAgents": hid,
                });
                print_output(
                    as_json,
                    &val,
                    &format!(
                        "项目「{}」Claude 会话：可见 {} 条 · 已隐身 {} 条",
                        project_label(p),
                        vis.len(),
                        hid.len()
                    ),
                );
                return Ok(());
            }
            let live_count = ov.visible_agents.iter().filter(|a| a.is_live).count();
            let val = json!({
                "ok": true,
                "stealthActive": ov.stealth_active,
                "visibleCount": ov.visible_agents.len(),
                "liveCount": live_count,
                "hiddenCount": ov.hidden_count,
                "agyCount": ov.agy_sessions.len(),
                "autoHideEnabled": ov.auto_hide_enabled,
                "autoHideHours": ov.auto_hide_hours,
            });
            print_output(
                as_json,
                &val,
                &format!(
                    "Claude 会话：可见 {}（在线 {}）· 已隐身 {} · AGY 会话 {}",
                    ov.visible_agents.len(),
                    live_count,
                    ov.hidden_count,
                    ov.agy_sessions.len()
                ),
            );
            Ok(())
        }

        "hide" => {
            let force = args.has("force-working");
            let ids = args.csv("ids");
            if !ids.is_empty() {
                if args.has("dry-run") {
                    let val = json!({
                        "ok": true,
                        "dryRun": true,
                        "action": "hide_agent_sessions",
                        "ids": ids,
                        "forceWorking": force,
                    });
                    print_output(
                        as_json,
                        &val,
                        &format!("[预演] 将隐身 {} 条指定 Claude 会话", ids.len()),
                    );
                    return Ok(());
                }
                let rep = agent_stealth::hide_agent_sessions(&ids, force)?;
                let val = json!({ "ok": rep.failed.is_empty(), "report": rep });
                print_output(as_json, &val, &rep.message);
                return Ok(());
            }
            let projects = db.list_projects()?;
            let target = args.get("project").or_else(|| args.positionals.first().map(|s| s.as_str()));
            let p = require_project(&projects, target)?;
            if args.has("dry-run") {
                let ov = agent_stealth::inspect_agent_stealth_state()?;
                let pk = path_key(&p.path);
                let prefix = format!("{pk}\\");
                let candidates: Vec<String> = ov
                    .visible_agents
                    .iter()
                    .filter(|a| {
                        a.cwd.as_deref().is_some_and(|c| {
                            let ck = path_key(c);
                            ck == pk || ck.starts_with(&prefix)
                        }) && (force || !(a.is_live && (a.state == "working" || a.state == "blocked")))
                    })
                    .map(|a| a.id.clone())
                    .collect();
                let val = json!({
                    "ok": true,
                    "dryRun": true,
                    "projectName": project_label(p),
                    "candidateIds": candidates,
                    "forceWorking": force,
                });
                print_output(
                    as_json,
                    &val,
                    &format!(
                        "[预演] 将隐身「{}」的 {} 条 Claude 会话",
                        project_label(p),
                        candidates.len()
                    ),
                );
                return Ok(());
            }
            let rep = agent_stealth::hide_project_agent_sessions(&p.path, force)?;
            let val = json!({ "ok": rep.failed.is_empty(), "report": rep });
            print_output(as_json, &val, &rep.message);
            Ok(())
        }

        "restore" => {
            let pin_after = if args.has("pin") {
                Some(true)
            } else if args.has("no-pin") {
                Some(false)
            } else {
                None
            };
            let ids = args.csv("ids");
            if !ids.is_empty() {
                let rep = agent_stealth::restore_agent_sessions(&ids, pin_after)?;
                let val = json!({ "ok": rep.failed.is_empty(), "report": rep });
                print_output(as_json, &val, &rep.message);
                return Ok(());
            }
            let projects = db.list_projects()?;
            let target = args.get("project").or_else(|| args.positionals.first().map(|s| s.as_str()));
            let p = require_project(&projects, target)?;
            let rep = agent_stealth::restore_project_agent_sessions(&p.path, pin_after)?;
            let val = json!({ "ok": rep.failed.is_empty(), "report": rep });
            print_output(as_json, &val, &rep.message);
            Ok(())
        }

        "clean-tmp" => {
            if args.has("dry-run") {
                let stats = agent_stealth::inspect_jobs_tmp_cache()?;
                let val = json!({ "ok": true, "dryRun": true, "stats": stats });
                print_output(
                    as_json,
                    &val,
                    &format!(
                        "[预演] 可清理 {} 个已停止任务 tmp/ 目录，共 {:.2} MB（跳过 {} 个运行中）",
                        stats.cleanable_dir_count,
                        stats.total_bytes as f64 / 1024.0 / 1024.0,
                        stats.skipped_live_count
                    ),
                );
                return Ok(());
            }
            let rep = agent_stealth::clean_jobs_tmp_cache()?;
            let val = json!({ "ok": true, "report": rep });
            print_output(as_json, &val, &rep.message);
            Ok(())
        }

        _ => Err(format!(
            "未知 stealth 子命令：{sub}\n\n{}",
            module_help("stealth")
        )),
    }
}

