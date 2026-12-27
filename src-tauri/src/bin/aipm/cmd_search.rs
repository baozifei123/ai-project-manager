use crate::common::{
    print_output, project_label, require_project, resolve_t3_home, ParsedArgs,
};
use crate::help::module_help;
use ai_project_manager_lib::db::Database;
use ai_project_manager_lib::models::path_key;
use ai_project_manager_lib::session_search;
use ai_project_manager_lib::t3code;
use serde_json::{json, Value};

pub fn handle_search(db: &Database, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    let full_history = args.has("full-history");
    if args.has("rebuild") {
        let stats = session_search::rebuild_session_search_index(db, full_history)?;
        let val = json!({
            "ok": true,
            "action": "rebuild",
            "fullHistory": full_history,
            "totalIndexed": stats.total_indexed,
            "newlyIndexed": stats.newly_indexed,
        });
        print_output(
            as_json,
            &val,
            &format!(
                "已刷新会话检索索引：总计 {} 条，本次新增/更新 {} 条",
                stats.total_indexed, stats.newly_indexed
            ),
        );
        return Ok(());
    }

    let query = args
        .positionals
        .first()
        .map(|s| s.trim().to_string())
        .or_else(|| args.get("query").map(|s| s.trim().to_string()))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("缺少搜索关键词\n\n{}", module_help("search")))?;

    let engine = args
        .get("engine")
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "all".to_string());
    if !matches!(engine.as_str(), "all" | "claude" | "agy" | "codex" | "t3" | "orca") {
        return Err(format!(
            "无效引擎：{engine}（可选：all, claude, agy, codex, t3, orca）"
        ));
    }

    let limit = args
        .get("limit")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(20)
        .clamp(1, 200);

    let projects = db.list_projects()?;
    let target_project = if let Some(target) = args.get("project") {
        Some(require_project(&projects, Some(target))?.clone())
    } else {
        None
    };
    let proj_key = target_project.as_ref().map(|p| path_key(&p.path));
    let proj_prefix = proj_key.as_ref().map(|pk| format!("{pk}\\"));

    // 1. Search Claude / AGY / Codex via SQLite FTS5 index
    let mut session_hits = Vec::new();
    let mut total_indexed = 0usize;
    let mut newly_indexed = 0usize;
    let mut fts_error: Option<String> = None;

    if engine != "t3" {
        let engine_filter = if engine == "all" {
            None
        } else {
            Some(engine.as_str())
        };
        let fetch_limit = if proj_key.is_some() {
            (limit * 4).min(200)
        } else {
            limit
        };
        match session_search::search_claude_sessions(
            db,
            &query,
            fetch_limit,
            full_history,
            engine_filter,
        ) {
            Ok(resp) => {
                total_indexed = resp.total_indexed;
                newly_indexed = resp.newly_indexed;
                session_hits = resp
                    .hits
                    .into_iter()
                    .filter(|h| {
                        let (Some(pk), Some(pfx)) = (&proj_key, &proj_prefix) else {
                            return true;
                        };
                        h.cwd.as_deref().is_some_and(|cwd| {
                            let ck = path_key(cwd);
                            ck == *pk || ck.starts_with(pfx)
                        })
                    })
                    .take(limit)
                    .collect();
            }
            Err(e) => {
                if engine != "all" {
                    return Err(e);
                }
                fts_error = Some(e);
            }
        }
    }

    // 2. Search T3 Code messages
    let mut t3_hits = Vec::new();
    let mut t3_error: Option<String> = None;
    if engine == "all" || engine == "t3" {
        let t3_home = resolve_t3_home(db, args.get("t3-home"));
        let t3_proj_id: Option<String> = if let Some(ref pk) = proj_key {
            t3code::get_t3_overview(t3_home.as_deref(), &projects)
                .ok()
                .and_then(|ov| {
                    ov.projects
                        .into_iter()
                        .find(|tp| path_key(&tp.workspace_root) == *pk)
                        .map(|tp| tp.project_id)
                })
        } else {
            None
        };

        // If user filtered by --project and that project isn't registered in T3, T3 has 0 hits.
        if proj_key.is_some() && t3_proj_id.is_none() {
            // No matching T3 project
        } else {
            match t3code::search_t3_messages(
                t3_home.as_deref(),
                &query,
                t3_proj_id.as_deref(),
                limit,
            ) {
                Ok(hits) => t3_hits = hits,
                Err(e) => {
                    if engine == "t3" {
                        return Err(e);
                    }
                    t3_error = Some(e);
                }
            }
        }
    }

    let total_hits = session_hits.len() + t3_hits.len();
    let val = json!({
        "ok": true,
        "query": query,
        "engine": engine,
        "project": target_project.as_ref().map(|p| json!({
            "id": p.id,
            "name": project_label(p),
            "path": p.path,
        })),
        "limit": limit,
        "fullHistory": full_history,
        "totalIndexed": total_indexed,
        "newlyIndexed": newly_indexed,
        "totalHits": total_hits,
        "sessionHits": session_hits,
        "t3Hits": t3_hits,
        "ftsError": fts_error,
        "t3Error": t3_error,
    });

    let mut lines = Vec::new();
    lines.push(format!(
        "搜索「{query}」(engine={engine}) 命中 {total_hits} 条（会话索引 {} / T3 消息 {}）",
        session_hits.len(),
        t3_hits.len()
    ));
    for h in &session_hits {
        let preview: String = h.snippet.replace(['\r', '\n'], " ").chars().take(120).collect();
        lines.push(format!(
            "  [{}|{}] {} ({}) · {}",
            h.engine, h.card_state, h.name, h.short_id, preview
        ));
    }
    for h in &t3_hits {
        let preview: String = h.snippet.replace(['\r', '\n'], " ").chars().take(120).collect();
        lines.push(format!(
            "  [t3|{}] {} / {} ({}) · {}",
            h.role, h.project_title, h.thread_title, h.thread_id, preview
        ));
    }
    let _ = Value::Null;
    print_output(as_json, &val, &lines.join("\n"));
    Ok(())
}
