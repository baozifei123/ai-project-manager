use crate::common::{print_output, require_project, ParsedArgs};
use crate::help::module_help;
use ai_project_manager_lib::db::Database;
use ai_project_manager_lib::models::path_key;
use ai_project_manager_lib::orca;
use ai_project_manager_lib::telemetry;
use serde_json::json;

fn effective_orca_override(db: &Database, args: &ParsedArgs) -> Option<String> {
    if let Some(p) = args.get("orca-cli").map(str::trim).filter(|s| !s.is_empty()) {
        return Some(p.to_string());
    }
    db.get_settings()
        .ok()
        .map(|s| s.orca_cli_path.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub fn handle_orca(
    db: &Database,
    sub: &str,
    args: &ParsedArgs,
    as_json: bool,
) -> Result<(), String> {
    let cli_override = effective_orca_override(db, args);
    match sub {
        "status" => {
            let st = orca::get_orca_status(cli_override.as_deref());
            let projects = db.list_projects().unwrap_or_default();
            let ov = orca::get_orca_overview(db, cli_override.as_deref(), &projects, false);
            let val = json!({
                "ok": true,
                "status": st,
                "online": ov.online,
                "fromCache": ov.from_cache,
                "staleSinceTs": ov.stale_since_ts,
                "repoCount": ov.repos.len(),
                "worktreeCount": ov.worktrees.len(),
                "sessionCount": ov.sessions.len(),
            });
            let text = format!(
                "Orca CLI: {} ({}) · 运行状态: {} · Repo {} · Worktree {} · 会话 {}{}",
                if st.available { "已安装" } else { "未检测到" },
                st.resolved_path.as_deref().unwrap_or("-"),
                if st.online { "在线" } else { "离线（ULTE 缓存）" },
                ov.repos.len(),
                ov.worktrees.len(),
                ov.sessions.len(),
                st.error
                    .as_deref()
                    .map(|e| format!(" · 说明: {e}"))
                    .unwrap_or_default()
            );
            print_output(as_json, &val, &text);
            Ok(())
        }
        "list" => {
            let projects = db.list_projects()?;
            let target_proj = if let Some(target) = args.get("project") {
                Some(require_project(&projects, Some(target))?.clone())
            } else {
                None
            };
            let proj_key = target_proj.as_ref().map(|p| path_key(&p.path));
            let state_filter = args
                .get("state")
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty());
            if let Some(ref st) = state_filter {
                if !matches!(st.as_str(), "working" | "blocked" | "waiting" | "done") {
                    return Err(format!(
                        "无效状态过滤：{st}（可选：working, blocked, waiting, done）"
                    ));
                }
            }
            let offline_only = args.has("offline");
            let include_archived = args.has("all") || args.has("include-archived");

            let (online, from_cache, sessions) = if offline_only {
                let rows = telemetry::read_orca_sessions_snapshot(db)?;
                let mapped: Vec<orca::OrcaAgentSession> = rows
                    .into_iter()
                    .map(|r| orca::OrcaAgentSession {
                        orca_session_id: r.orca_session_id,
                        kind: r.kind,
                        sub_agent: r.sub_agent,
                        state: r.state,
                        outcome: r.outcome,
                        unread: r.unread,
                        is_pinned: r.is_pinned,
                        is_archived: r.is_worktree_archived,
                        is_worktree_archived: r.is_worktree_archived,
                        is_local_archived: false,
                        title: r.title,
                        prompt: r.prompt,
                        last_assistant_message: r.last_assistant_message,
                        worktree_id: r.worktree_id.unwrap_or_default(),
                        worktree_path: r.worktree_path.unwrap_or_default(),
                        worktree_name: r.worktree_name.unwrap_or_default(),
                        workspace_kind: r.workspace_kind,
                        bot_name: r.bot_name,
                        is_bot_home: false,
                        is_main_worktree: r.is_main_worktree,
                        repo_id: r.repo_id.unwrap_or_default(),
                        repo_name: r.repo_name.unwrap_or_default(),
                        repo_path: r.repo_path,
                        branch: r.branch,
                        pane_key: r.pane_key,
                        parent_pane_key: r.parent_pane_key,
                        folded_child: false,
                        unlisted: false,
                        interrupted: false,
                        state_started_at: None,
                        tool_name: None,
                        bot_latest_request: None,
                        task_title: None,
                        terminal_handle: None,
                        host_id: "local".into(),
                        updated_ts: r.updated_ts,
                        last_seen_ts: r.last_seen_ts,
                        project_id: None,
                        project_name: None,
                        project_path: None,
                        cached_excerpt: if r.cached_excerpt.is_empty() {
                            None
                        } else {
                            Some(r.cached_excerpt)
                        },
                        children: Vec::new(),
                    })
                    .collect();
                (false, true, mapped)
            } else {
                let ov = orca::get_orca_overview(db, cli_override.as_deref(), &projects, false);
                (ov.online, ov.from_cache, ov.sessions)
            };

            let filtered: Vec<_> = sessions
                .into_iter()
                .filter(|s| include_archived || !s.is_archived)
                .filter(|s| {
                    let Some(ref st) = state_filter else {
                        return true;
                    };
                    s.state.eq_ignore_ascii_case(st)
                })
                .filter(|s| {
                    let Some(ref pk) = proj_key else {
                        return true;
                    };
                    let candidates = [
                        s.project_path.as_deref(),
                        s.repo_path.as_deref(),
                        Some(s.worktree_path.as_str()),
                    ];
                    candidates.into_iter().flatten().any(|p| {
                        let k = path_key(p);
                        k == *pk || k.starts_with(&format!("{pk}\\"))
                    })
                })
                .collect();

            let val = json!({
                "ok": true,
                "online": online,
                "fromCache": from_cache,
                "count": filtered.len(),
                "sessions": filtered,
            });
            let text = if filtered.is_empty() {
                format!(
                    "未找到匹配的 Orca 会话（{}）",
                    if online { "在线" } else { "离线快照" }
                )
            } else {
                let mut lines = vec![format!(
                    "Orca 会话共 {} 条（{}）：",
                    filtered.len(),
                    if online { "在线" } else { "离线快照" }
                )];
                for s in &filtered {
                    let proj = s
                        .project_name
                        .as_deref()
                        .or(if s.repo_name.is_empty() {
                            None
                        } else {
                            Some(s.repo_name.as_str())
                        })
                        .unwrap_or("-");
                    lines.push(format!(
                        "  [{}] ({}/{}) {} | {} | {}",
                        s.state,
                        s.sub_agent,
                        s.kind,
                        s.orca_session_id,
                        proj,
                        s.title
                    ));
                }
                lines.join("\n")
            };
            print_output(as_json, &val, &text);
            Ok(())
        }
        "read" => {
            let sid = args
                .positionals
                .first()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| format!("缺少 Orca Session ID\n\n{}", module_help("orca")))?;
            let limit = args
                .get("limit")
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(20)
                .clamp(1, 100);
            let tr = orca::read_orca_agent_messages(
                Some(db),
                cli_override.as_deref(),
                sid,
                Some(limit),
            )?;
            let val = json!({
                "ok": true,
                "transcript": tr,
            });
            let mut lines = vec![format!(
                "Orca 会话 {} ({}/{}, {}) · {} 条消息：",
                tr.orca_session_id,
                tr.sub_agent,
                tr.kind,
                if tr.online { "在线" } else { "离线快照" },
                tr.messages.len()
            )];
            for m in &tr.messages {
                lines.push(format!("  [{}] {}", m.role, m.text));
            }
            if tr.messages.is_empty() {
                if let Some(ref fb) = tr.fallback_excerpt {
                    lines.push(format!("  {fb}"));
                }
            }
            print_output(as_json, &val, &lines.join("\n"));
            Ok(())
        }
        "sync" => {
            let projects = db.list_projects()?;
            let mut project_ids = Vec::new();
            for target in args.csv("projects") {
                let p = require_project(&projects, Some(&target))?;
                if !project_ids.contains(&p.id) {
                    project_ids.push(p.id.clone());
                }
            }
            let groups = args.csv("group");
            let stage = args.get("stage").map(str::to_string);
            let sync_visibility = args.has("sync-visibility");
            let dry_run = args.has("dry-run");
            let req = orca::OrcaSyncProjectsRequest {
                project_ids,
                stage,
                groups,
                sync_visibility,
                dry_run,
            };
            let report = orca::sync_projects_to_orca(cli_override.as_deref(), &projects, &req)?;
            let val = json!({
                "ok": report.ok,
                "report": report,
            });
            let mut lines = vec![report.message.clone()];
            if !report.added.is_empty() {
                lines.push(format!("  新增: {}", report.added.join(", ")));
            }
            if !report.hidden.is_empty() {
                lines.push(format!("  隐藏: {}", report.hidden.join(", ")));
            }
            if !report.unhidden.is_empty() {
                lines.push(format!("  展开: {}", report.unhidden.join(", ")));
            }
            if !report.skipped_existing.is_empty() {
                lines.push(format!(
                    "  已存在: {}",
                    report.skipped_existing.join(", ")
                ));
            }
            if !report.failed.is_empty() {
                lines.push(format!("  失败: {}", report.failed.join("; ")));
            }
            print_output(as_json, &val, &lines.join("\n"));
            Ok(())
        }
        "quotas" => {
            let snap = orca::get_orca_rate_limits(cli_override.as_deref(), true);
            let val = json!({
                "ok": snap.online,
                "snapshot": snap,
            });
            let mut lines = vec![format!(
                "Orca 实时配额（{}）：",
                if snap.online { "在线" } else { "离线" }
            )];
            for p in &snap.providers {
                let s5 = p
                    .session
                    .as_ref()
                    .map(|w| format!("5h {:.0}%", w.used_percent))
                    .unwrap_or_else(|| "-".into());
                let sw = p
                    .weekly
                    .as_ref()
                    .map(|w| format!("周 {:.0}%", w.used_percent))
                    .unwrap_or_else(|| "-".into());
                let acct = p
                    .account_email
                    .as_deref()
                    .map(|e| format!(" ({e})"))
                    .unwrap_or_default();
                lines.push(format!("  [{}] {}{} · {} · {}", p.status, p.provider, acct, s5, sw));
            }
            if snap.providers.is_empty() {
                lines.push(format!(
                    "  无可用配额读数{}",
                    snap.error
                        .as_deref()
                        .map(|e| format!("：{e}"))
                        .unwrap_or_default()
                ));
            }
            print_output(as_json, &val, &lines.join("\n"));
            Ok(())
        }
        "cleanup" => {
            let action = args
                .positionals
                .first()
                .map(|s| s.trim().to_ascii_lowercase())
                .unwrap_or_else(|| "preview".to_string());
            match action.as_str() {
                "rules" => {
                    let rules = orca::get_orca_cleanup_rules(cli_override.as_deref())?;
                    let val = json!({ "ok": true, "rules": rules });
                    let text = format!(
                        "Orca 自动清理规则：merged={} · unchanged={}({}d) · inactive={}({}d) · bot={} · keepWhen={}",
                        rules.merged,
                        rules.unchanged,
                        rules.unchanged_after_days,
                        rules.inactive,
                        rules.inactive_after_days,
                        rules.bot_workspaces,
                        rules.keep_when
                    );
                    print_output(as_json, &val, &text);
                    Ok(())
                }
                "preview" => {
                    let prev = orca::preview_orca_workspace_cleanup(cli_override.as_deref());
                    let val = json!({ "ok": prev.online, "preview": prev });
                    let mut lines = vec![format!(
                        "Orca Worktree 清理预演：可清理 {} 个 · 保留 {} 个",
                        prev.removable_count, prev.kept_count
                    )];
                    for r in &prev.rows {
                        lines.push(format!(
                            "  [{}] {} / {} ({}) -> {}",
                            r.action, r.repo_name, r.display_name, r.cause, r.path
                        ));
                    }
                    print_output(as_json, &val, &lines.join("\n"));
                    Ok(())
                }
                "run" => {
                    if args.has("dry-run") {
                        let prev = orca::preview_orca_workspace_cleanup(cli_override.as_deref());
                        let val = json!({ "ok": prev.online, "dryRun": true, "preview": prev });
                        print_output(
                            as_json,
                            &val,
                            &format!(
                                "[预演] 将清理 {} 个 Orca Worktree，保留 {} 个",
                                prev.removable_count, prev.kept_count
                            ),
                        );
                        return Ok(());
                    }
                    let res = orca::run_orca_workspace_cleanup(cli_override.as_deref())?;
                    let val = json!({ "ok": res.ok, "result": res });
                    print_output(as_json, &val, &res.message);
                    Ok(())
                }
                other => Err(format!(
                    "未知 cleanup 子动作：{other}（可选：rules, preview, run）"
                )),
            }
        }
        other => Err(format!("未知 orca 子命令：{other}\n\n{}", module_help("orca"))),
    }
}
