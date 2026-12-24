use crate::common::{print_output, project_label, require_project, ParsedArgs};
use crate::help::module_help;
use ai_project_manager_lib::db::Database;
use ai_project_manager_lib::models::UpsertBookmarkInput;
use serde_json::json;

pub fn handle_fav(
    db: &Database,
    sub: &str,
    args: &ParsedArgs,
    as_json: bool,
) -> Result<(), String> {
    match sub {
        "list" | "ls" => {
            let kind = args.get("kind").filter(|k| !k.eq_ignore_ascii_case("all"));
            let engine_filter = args.get("engine").map(|s| s.to_ascii_lowercase());
            let tag_filter = args.get("tag").map(|s| s.to_lowercase());
            let query = args.get("query").map(|s| s.to_lowercase());

            let mut list = db.list_bookmarks(kind)?;
            if let Some(eng) = &engine_filter {
                list.retain(|b| b.engine.as_deref().map(|e| e.to_ascii_lowercase()) == Some(eng.clone()));
            }
            if let Some(tag) = &tag_filter {
                list.retain(|b| b.tags.iter().any(|t| t.to_lowercase() == *tag));
            }
            if let Some(q) = &query {
                list.retain(|b| {
                    b.title_snapshot.to_lowercase().contains(q)
                        || b.entity_key.to_lowercase().contains(q)
                        || b.note.as_deref().unwrap_or("").to_lowercase().contains(q)
                        || b.subtitle_snapshot.as_deref().unwrap_or("").to_lowercase().contains(q)
                        || b.project_name.as_deref().unwrap_or("").to_lowercase().contains(q)
                        || b.tags.iter().any(|t| t.to_lowercase().contains(q))
                });
            }

            let human = if list.is_empty() {
                "暂无收藏项".to_string()
            } else {
                list.iter()
                    .map(|b| {
                        let eng = b.engine.as_deref().unwrap_or(&b.entity_kind);
                        let tags = if b.tags.is_empty() {
                            String::new()
                        } else {
                            format!(" [{}]", b.tags.join(", "))
                        };
                        let note = b
                            .note
                            .as_deref()
                            .map(|n| format!(" — {n}"))
                            .unwrap_or_default();
                        let proj = if b.entity_kind == "project" {
                            b.project_path
                                .as_deref()
                                .map(|p| format!(" ({p})"))
                                .unwrap_or_default()
                        } else {
                            b.project_name
                                .as_deref()
                                .map(|p| format!(" ({p})"))
                                .unwrap_or_default()
                        };
                        format!("★ [{}] {}  {}{}{}{}", eng, b.entity_key, b.title_snapshot, proj, tags, note)
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            };
            print_output(as_json, &json!(list), &human);
            Ok(())
        }
        "add" | "set" => {
            let kind = args.get("kind").unwrap_or("session").to_ascii_lowercase();
            let tags = args.get("tags").map(|raw| {
                raw.split(',')
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
            });
            let rec = if kind == "project" {
                let projects = db.list_projects()?;
                let target = args
                    .get("project")
                    .or_else(|| args.positionals.first().map(|s| s.as_str()));
                let p = require_project(&projects, target)?;
                let label = project_label(p);
                db.upsert_bookmark(UpsertBookmarkInput {
                    entity_kind: "project".to_string(),
                    entity_key: p.id.clone(),
                    engine: Some(None),
                    raw_id: Some(Some(p.id.clone())),
                    title_snapshot: args
                        .get("title")
                        .map(str::to_string)
                        .or_else(|| Some(label.clone())),
                    subtitle_snapshot: args
                        .get("subtitle")
                        .map(|s| Some(s.to_string()))
                        .or_else(|| {
                            if p.current_focus.trim().is_empty() {
                                None
                            } else {
                                Some(Some(p.current_focus.clone()))
                            }
                        }),
                    project_id: Some(Some(p.id.clone())),
                    project_name: Some(Some(label)),
                    project_path: Some(Some(p.path.clone())),
                    source_updated_at: Some(Some(p.updated_at.clone())),
                    note: args.get("note").map(|s| Some(s.to_string())),
                    tags,
                })?
            } else {
                let Some(entity_key) = args.positionals.first() else {
                    return Err("请提供要收藏的键，例如: aipm fav add claude:<session_id> --title \"标题\"".into());
                };
                let (inferred_engine, inferred_raw_id) =
                    if let Some((e, r)) = entity_key.split_once(':') {
                        (Some(e.to_string()), Some(r.to_string()))
                    } else {
                        (args.get("engine").map(str::to_string), Some(entity_key.clone()))
                    };
                db.upsert_bookmark(UpsertBookmarkInput {
                    entity_kind: kind,
                    entity_key: entity_key.clone(),
                    engine: inferred_engine.map(Some),
                    raw_id: inferred_raw_id.map(Some),
                    title_snapshot: args.get("title").map(str::to_string),
                    subtitle_snapshot: args.get("subtitle").map(|s| Some(s.to_string())),
                    project_id: None,
                    project_name: args.get("project").map(|s| Some(s.to_string())),
                    project_path: args.get("path").map(|s| Some(s.to_string())),
                    source_updated_at: None,
                    note: args.get("note").map(|s| Some(s.to_string())),
                    tags,
                })?
            };
            print_output(
                as_json,
                &json!(rec),
                &format!("已收藏 ★ {} ({})", rec.title_snapshot, rec.entity_key),
            );
            Ok(())
        }
        "remove" | "rm" | "del" => {
            let kind = args.get("kind").unwrap_or("session").to_ascii_lowercase();
            let resolved_key = if kind == "project" {
                let projects = db.list_projects()?;
                let target = args
                    .get("project")
                    .or_else(|| args.positionals.first().map(|s| s.as_str()));
                match require_project(&projects, target) {
                    Ok(p) => p.id.clone(),
                    Err(_) => match target {
                        Some(raw) => raw.to_string(),
                        None => {
                            return Err("请提供要取消收藏的项目（ID/名称/路径），例如: aipm fav remove <项目名> --kind project".into());
                        }
                    },
                }
            } else {
                let Some(entity_key) = args.positionals.first() else {
                    return Err("请提供要取消收藏的键，例如: aipm fav remove claude:<session_id>".into());
                };
                entity_key.clone()
            };
            let removed = db.remove_bookmark(&kind, &resolved_key)?;
            let human = if removed {
                format!("已取消收藏: {resolved_key}")
            } else {
                format!("未找到收藏项: {resolved_key}")
            };
            print_output(
                as_json,
                &json!({ "removed": removed, "entityKind": kind, "entityKey": resolved_key }),
                &human,
            );
            Ok(())
        }
        _ => Err(format!("未知 fav 子命令: {sub}\n\n{}", module_help("fav"))),
    }
}
