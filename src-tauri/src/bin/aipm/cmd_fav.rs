use crate::common::{print_output, ParsedArgs};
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
                        let proj = b
                            .project_name
                            .as_deref()
                            .map(|p| format!(" ({p})"))
                            .unwrap_or_default();
                        format!("★ [{}] {}  {}{}{}{}", eng, b.entity_key, b.title_snapshot, proj, tags, note)
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            };
            print_output(as_json, &json!(list), &human);
            Ok(())
        }
        "add" | "set" => {
            let Some(entity_key) = args.positionals.first() else {
                return Err("请提供要收藏的键，例如: aipm fav add claude:<session_id> --title \"标题\"".into());
            };
            let kind = args.get("kind").unwrap_or("session").to_string();
            let (inferred_engine, inferred_raw_id) = if let Some((e, r)) = entity_key.split_once(':') {
                (Some(e.to_string()), Some(r.to_string()))
            } else {
                (args.get("engine").map(str::to_string), Some(entity_key.clone()))
            };
            let tags = args.get("tags").map(|raw| {
                raw.split(',')
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
            });
            let rec = db.upsert_bookmark(UpsertBookmarkInput {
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
            })?;
            print_output(
                as_json,
                &json!(rec),
                &format!("已收藏 ★ {} ({})", rec.title_snapshot, rec.entity_key),
            );
            Ok(())
        }
        "remove" | "rm" | "del" => {
            let Some(entity_key) = args.positionals.first() else {
                return Err("请提供要取消收藏的键，例如: aipm fav remove claude:<session_id>".into());
            };
            let kind = args.get("kind").unwrap_or("session");
            let removed = db.remove_bookmark(kind, entity_key)?;
            let human = if removed {
                format!("已取消收藏: {entity_key}")
            } else {
                format!("未找到收藏项: {entity_key}")
            };
            print_output(
                as_json,
                &json!({ "removed": removed, "entityKind": kind, "entityKey": entity_key }),
                &human,
            );
            Ok(())
        }
        _ => Err(format!("未知 fav 子命令: {sub}\n\n{}", module_help("fav"))),
    }
}
