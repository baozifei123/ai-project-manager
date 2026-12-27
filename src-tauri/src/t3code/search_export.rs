use super::*;
use crate::models::{normalize_display_path, AppSettings, SessionSummaryExtract};
use chrono::Utc;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{OnceLock, RwLock};
use std::time::{Duration, Instant, UNIX_EPOCH};
// ============================================================================
// 7. Full-Text Message Search, Markdown Export & Zero-Token Progress Summary
// ============================================================================

fn extract_centered_snippet(text: &str, needle_lower: &str, radius_chars: usize) -> String {
    let cleaned = text.replace(['\r', '\n'], " ");
    let lower = cleaned.to_lowercase();
    if let Some(byte_pos) = lower.find(needle_lower) {
        let char_pos = lower[..byte_pos].chars().count();
        let needle_chars = needle_lower.chars().count();
        let all_chars: Vec<char> = cleaned.chars().collect();
        let start = char_pos.saturating_sub(radius_chars);
        let end = (char_pos + needle_chars + radius_chars).min(all_chars.len());
        let mut s = String::new();
        if start > 0 {
            s.push('…');
        }
        s.extend(&all_chars[start..end]);
        if end < all_chars.len() {
            s.push('…');
        }
        return s.trim().to_string();
    }
    truncate_chars(cleaned.trim(), radius_chars * 2)
}

pub fn search_t3_messages(
    home_override: Option<&str>,
    query: &str,
    project_id_filter: Option<&str>,
    limit: usize,
) -> Result<Vec<T3MessageSearchHit>, String> {
    search_t3_scoped(
        home_override,
        query,
        project_id_filter,
        limit,
        true,
        Default::default(),
    )
    .map(|r| r.hits)
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct T3SearchResponse {
    pub hits: Vec<T3MessageSearchHit>,
    pub search_mode: String,
    pub truncated: bool,
    pub cancelled: bool,
}

pub(crate) fn search_t3_scoped(
    home: Option<&str>,
    query: &str,
    project: Option<&str>,
    limit: usize,
    deep: bool,
    token: crate::search_control::SearchToken,
) -> Result<T3SearchResponse, String> {
    let result = (|| {
        if token.cancelled() || query.trim().is_empty() {
            return Ok(T3SearchResponse::default());
        }
        let conn = open_state_db_readonly(&resolve_t3_home(home))?;
        let _guard = token.watch(&conn);
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        search_t3_conn(&tx, query.trim(), project, limit, deep, token)
    })();
    if token.cancelled() {
        Ok(T3SearchResponse {
            cancelled: true,
            ..Default::default()
        })
    } else {
        result
    }
}

pub(super) const MESSAGE_WINDOW: usize = 20_000;

pub(super) fn search_t3_conn(
    conn: &Connection,
    q: &str,
    project: Option<&str>,
    limit: usize,
    deep: bool,
    token: crate::search_control::SearchToken,
) -> Result<T3SearchResponse, String> {
    use crate::search_control::{candidates, FTS_CAP};
    let mut result = T3SearchResponse::default();
    let q_lower = q.to_lowercase();
    let max_hits = limit.clamp(1, 80);
    let project = project
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "all");
    let short = q.chars().count() < 3;
    let metadata = short && !deep;
    if !table_exists(conn, "orchestration_v2_projection_threads") {
        return Ok(result);
    }
    let (sql, param) = if metadata {
        result.search_mode = "metadata".into();
        ("SELECT '', t.thread_id, 'thread', t.updated_at, '', t.project_id, t.title, t.archived_at,
             t.payload_json, COALESCE(p.title,'未知项目'), COALESCE(p.workspace_root,'')
          FROM orchestration_v2_projection_threads t
          LEFT JOIN projection_projects p ON p.project_id=t.project_id
          WHERE t.deleted_at IS NULL AND (?2 IS NULL OR t.project_id=?2)
            AND (instr(lower(t.title), ?1) OR instr(lower(t.thread_id), ?1)
              OR instr(lower(p.title), ?1) OR instr(lower(p.workspace_root), ?1))
          ORDER BY t.updated_at DESC LIMIT ?3".to_string(), q_lower.clone())
    } else {
        if !table_exists(conn, "orchestration_v2_projection_messages") {
            return Ok(result);
        }
        let (source, param) = if !short && table_exists(conn, "orchestration_v2_message_search") {
            result.search_mode = "fts".into();
            let (ids, truncated) = candidates(conn,
                "SELECT rowid FROM orchestration_v2_message_search WHERE text MATCH ?1 ORDER BY rowid DESC LIMIT ?2",
                rusqlite::params![format!("\"{}\"", q.replace('"', "\"\"")), FTS_CAP + 1], FTS_CAP)?;
            result.truncated = truncated;
            ("SELECT value AS id FROM json_each(?1)".to_string(), ids)
        } else {
            // No global created_at index in T3. Bound the reverse rowid walk
            // BEFORE applying the date or text predicate (including old non-FTS databases).
            result.search_mode = "recent".into();
            result.truncated = true;
            // SQLite lower() folds ASCII only. Avoid copying entire JSON strings for CJK.
            let payload = if q.bytes().any(|b| b.is_ascii_alphabetic()) {
                "lower(recent.payload_json)"
            } else {
                "recent.payload_json"
            };
            let date_filter = if short {
                "recent.created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-90 days') AND"
            } else {
                ""
            };
            let source = format!("SELECT recent.id FROM (
                SELECT rowid AS id, created_at, payload_json FROM orchestration_v2_projection_messages
                ORDER BY rowid DESC LIMIT {MESSAGE_WINDOW}
            ) recent WHERE {date_filter} instr({payload}, ?1)");
            (source, q_lower.clone())
        };
        // Keep JSON blobs out of the sort, and load payloads only for the selected page.
        (
            format!(
                "WITH page AS MATERIALIZED (
             SELECT m.rowid AS id, m.created_at FROM ({source}) c
             CROSS JOIN orchestration_v2_projection_messages m ON m.rowid=c.id
             CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id=m.thread_id
             WHERE t.deleted_at IS NULL AND (?2 IS NULL OR t.project_id=?2)
             ORDER BY m.created_at DESC LIMIT ?3
          )
          SELECT m.message_id, m.thread_id, m.role, m.created_at, m.payload_json,
                 t.project_id, t.title, t.archived_at, t.payload_json,
                 COALESCE(p.title,'未知项目'), COALESCE(p.workspace_root,'')
          FROM page CROSS JOIN orchestration_v2_projection_messages m ON m.rowid=page.id
          CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id=m.thread_id
          LEFT JOIN projection_projects p ON p.project_id=t.project_id
          ORDER BY page.created_at DESC"
            ),
            param,
        )
    };
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("检索 T3 会话失败: {e}"))?;

    type MsgRow = (
        String,
        String,
        String,
        String,
        String,
        String,
        String,
        Option<String>,
        String,
        String,
        String,
    );

    let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<MsgRow> {
        Ok((
            r.get(0)?,
            r.get(1)?,
            r.get(2)?,
            r.get(3)?,
            r.get(4)?,
            r.get(5)?,
            r.get(6)?,
            r.get(7)?,
            r.get(8)?,
            r.get(9)?,
            r.get(10)?,
        ))
    };

    let rows = stmt
        .query_map(
            rusqlite::params![param, project, if metadata { max_hits } else { 400 }],
            map_row,
        )
        .map_err(|e| e.to_string())?;
    let mut by_thread: HashMap<String, T3MessageSearchHit> = HashMap::new();
    let mut order: Vec<String> = Vec::new();

    for row in rows {
        if token.cancelled() {
            break;
        }
        let (
            message_id,
            thread_id,
            role,
            created_at,
            msg_payload_json,
            project_id,
            thread_title,
            archived_at,
            thread_payload_json,
            project_title,
            workspace_root,
        ) = row.map_err(|e| e.to_string())?;
        let text = if metadata {
            thread_title.clone()
        } else {
            serde_json::from_str::<Value>(&msg_payload_json)
                .ok()
                .and_then(|v| {
                    v.get("text")
                        .and_then(|x| x.as_str())
                        .map(|s| s.to_string())
                        .or_else(|| v.get("content").map(extract_text_from_content))
                })
                .unwrap_or_default()
        };
        if !metadata && (text.is_empty() || !text.to_lowercase().contains(&q_lower)) {
            continue;
        }

        if let Some(existing) = by_thread.get_mut(&thread_id) {
            existing.match_count += 1;
            continue;
        }

        if order.len() >= max_hits {
            continue;
        }

        let tp: Value = serde_json::from_str(&thread_payload_json).unwrap_or(Value::Null);
        let settled_at = tp.get("settledAt").and_then(|v| v.as_str()).unwrap_or("");
        let unsettled_at = tp.get("unsettledAt").and_then(|v| v.as_str()).unwrap_or("");
        let is_settled =
            !settled_at.is_empty() && (unsettled_at.is_empty() || settled_at > unsettled_at);
        let is_archived = archived_at
            .as_deref()
            .map(|s| !s.is_empty())
            .unwrap_or(false);

        order.push(thread_id.clone());
        by_thread.insert(
            thread_id.clone(),
            T3MessageSearchHit {
                thread_id,
                project_id,
                project_title,
                workspace_root: normalize_display_path(&workspace_root),
                thread_title,
                message_id,
                role,
                snippet: extract_centered_snippet(&text, &q_lower, 72),
                matched_at: created_at,
                match_count: 1,
                is_archived,
                is_settled,
            },
        );
    }

    result.hits = order
        .into_iter()
        .filter_map(|tid| by_thread.remove(&tid))
        .collect();
    Ok(result)
}

fn sanitize_filename_segment(raw: &str, max_chars: usize) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' | '\r' | '\n' | '\t' => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    let mut out = String::new();
    for (i, ch) in trimmed.chars().enumerate() {
        if i >= max_chars {
            break;
        }
        out.push(ch);
    }
    if out.is_empty() {
        "session".to_string()
    } else {
        out
    }
}

fn render_thread_markdown(conn: &Connection, thread_id: &str) -> Result<(String, String, String, String), String> {
    let (title, project_id, provider, created_at, updated_at): (String, String, String, String, String) =
        conn.query_row(
            "SELECT title, project_id, default_provider, created_at, updated_at
             FROM orchestration_v2_projection_threads
             WHERE thread_id = ?1",
            [thread_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .map_err(|e| format!("读取会话元数据失败 ({thread_id}): {e}"))?;

    let (project_title, workspace_root): (String, String) = conn
        .query_row(
            "SELECT title, workspace_root FROM projection_projects WHERE project_id = ?1",
            [&project_id],
            |r| Ok((r.get(0)?, normalize_display_path(&r.get::<_, String>(1)?))),
        )
        .unwrap_or_else(|_| ("未知项目".to_string(), String::new()));

    let mut md = String::new();
    md.push_str(&format!("# {}\n\n", title));
    md.push_str(&format!("- **所属项目**：{}\n", project_title));
    if !workspace_root.is_empty() {
        md.push_str(&format!("- **工作区**：`{}`\n", workspace_root));
    }
    md.push_str(&format!("- **会话 ID**：`{}`\n", thread_id));
    md.push_str(&format!("- **默认引擎**：`{}`\n", provider));
    md.push_str(&format!("- **创建时间**：{}\n", created_at));
    md.push_str(&format!("- **最后更新**：{}\n\n---\n\n", updated_at));

    if table_exists(conn, "orchestration_v2_projection_messages") {
        let mut stmt = conn
            .prepare(
                "SELECT role, created_at, payload_json
                 FROM orchestration_v2_projection_messages
                 WHERE thread_id = ?1
                 ORDER BY created_at ASC",
            )
            .map_err(|e| format!("读取消息失败: {e}"))?;
        let rows = stmt
            .query_map([thread_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2).unwrap_or_default(),
                ))
            })
            .map_err(|e| format!("迭代消息失败: {e}"))?;

        let mut idx = 0usize;
        for (role, ts, pj) in rows.flatten() {
            let text = serde_json::from_str::<Value>(&pj)
                .ok()
                .and_then(|v| {
                    v.get("text")
                        .and_then(|x| x.as_str())
                        .map(|s| s.to_string())
                        .or_else(|| v.get("content").map(extract_text_from_content))
                })
                .unwrap_or_default();
            if text.trim().is_empty() {
                continue;
            }
            idx += 1;
            let label = match role.as_str() {
                "user" => "用户",
                "assistant" => "助手",
                other => other,
            };
            md.push_str(&format!("## {}. {} ({})\n\n{}\n\n", idx, label, ts, text.trim()));
        }
    }

    let date_prefix = created_at.get(..10).unwrap_or("2026-01-01").to_string();
    Ok((date_prefix, project_title, title, md))
}

pub fn export_t3_threads_markdown(
    req: &T3ExportMarkdownRequest,
) -> Result<T3ExportMarkdownReport, String> {
    if req.thread_ids.is_empty() {
        return Err("请至少选择一条要导出的会话".to_string());
    }
    let dest = PathBuf::from(req.destination_path.trim());
    if req.destination_path.trim().is_empty() {
        return Err("导出目标路径不能为空".to_string());
    }

    let t3_home = resolve_t3_home(req.home_override.as_deref());
    let conn = open_state_db_readonly(&t3_home)?;
    let mut written_files = Vec::new();

    if req.merge_into_single_file || req.thread_ids.len() == 1 && dest.extension().is_some() {
        let mut combined = String::new();
        if req.thread_ids.len() > 1 {
            combined.push_str(&format!(
                "# T3 Code 会话批量导出汇总（共 {} 条）\n\n导出时间：{}\n\n---\n\n",
                req.thread_ids.len(),
                Utc::now().to_rfc3339()
            ));
        }
        let mut exported = 0usize;
        for tid in &req.thread_ids {
            if let Ok((_, _, _, md)) = render_thread_markdown(&conn, tid) {
                if exported > 0 {
                    combined.push_str("\n\n========================================\n\n");
                }
                combined.push_str(&md);
                exported += 1;
            }
        }
        if let Some(parent) = dest.parent() {
            let _ = fs::create_dir_all(parent);
        }
        fs::write(&dest, combined).map_err(|e| format!("写入 Markdown 文件失败: {e}"))?;
        let display = normalize_display_path(&dest.to_string_lossy());
        written_files.push(display.clone());
        return Ok(T3ExportMarkdownReport {
            exported_count: exported,
            written_files,
            summary: format!("已导出 {exported} 条会话到 {display}"),
        });
    }

    // Export one file per thread into destination directory
    fs::create_dir_all(&dest).map_err(|e| format!("创建导出目录失败: {e}"))?;
    let mut exported = 0usize;
    let mut used_names: HashSet<String> = HashSet::new();
    for tid in &req.thread_ids {
        if let Ok((date_prefix, proj_title, title, md)) = render_thread_markdown(&conn, tid) {
            let base = format!(
                "{}-{}-{}",
                sanitize_filename_segment(&date_prefix, 12),
                sanitize_filename_segment(&proj_title, 24),
                sanitize_filename_segment(&title, 42)
            );
            let mut candidate = format!("{base}.md");
            let mut n = 2usize;
            while !used_names.insert(candidate.to_lowercase()) || dest.join(&candidate).exists() {
                candidate = format!("{base}-{n}.md");
                n += 1;
            }
            let fp = dest.join(&candidate);
            fs::write(&fp, md).map_err(|e| format!("写入 {} 失败: {e}", fp.display()))?;
            written_files.push(normalize_display_path(&fp.to_string_lossy()));
            exported += 1;
        }
    }

    Ok(T3ExportMarkdownReport {
        exported_count: exported,
        written_files,
        summary: format!(
            "已逐条导出 {exported} 份 Markdown 到 {}",
            normalize_display_path(&dest.to_string_lossy())
        ),
    })
}

pub fn extract_t3_thread_summary(
    home_override: Option<&str>,
    thread_id: &str,
) -> Result<SessionSummaryExtract, String> {
    let preview = get_t3_thread_preview(home_override, thread_id, 24)?;
    let first_user = preview
        .messages
        .iter()
        .find(|m| m.role == "user")
        .map(|m| truncate_chars(m.text.trim(), 220));
    let last_assistant = preview
        .messages
        .iter()
        .rev()
        .find(|m| m.role == "assistant");

    let mut summary_parts = Vec::new();
    if let Some(u) = first_user {
        summary_parts.push(format!("目标需求：{u}"));
    }
    if let Some(a) = last_assistant {
        summary_parts.push(format!("最新结论：{}", truncate_chars(a.text.trim(), 520)));
    }
    if summary_parts.is_empty() {
        summary_parts.push(format!("完成 T3 Code 会话「{}」", preview.title));
    }

    let suggested_focus = format!("跟进：{}", truncate_chars(&preview.title, 48));

    Ok(SessionSummaryExtract {
        session_id: Some(preview.thread_id.clone()),
        job_id: None,
        project_path: if preview.workspace_root.is_empty() {
            None
        } else {
            Some(preview.workspace_root)
        },
        session_name: Some(preview.title),
        summary: summary_parts.join("\n\n"),
        suggested_focus,
        assistant_message_at: last_assistant.map(|m| m.created_at.clone()),
        transcript_path: None,
    })
}

// ============================================================================
// 7B. Per-Session Context Telemetry (Read-Only Water-Level Monitoring)
// ============================================================================

#[derive(Debug, Clone)]
pub(super) struct ProviderThreadContextInfo {
    pub(super) provider_thread_id: String,
    pub(super) used_tokens: Option<u64>,
    pub(super) max_tokens: Option<u64>,
    pub(super) native_id: Option<String>,
    pub(super) updated_at: String,
    pub(super) awaited_background_task_count: usize,
    pub(super) awaited_background_task_label: Option<String>,
}

type ClaudeJsonlIndexMap = HashMap<String, PathBuf>;
type ClaudeJsonlCtxEntry = (u64, u64, Option<(u64, u64)>);
type ClaudeJsonlCtxMap = HashMap<PathBuf, ClaudeJsonlCtxEntry>;

static CLAUDE_JSONL_INDEX_CACHE: OnceLock<RwLock<Option<(Instant, ClaudeJsonlIndexMap)>>> =
    OnceLock::new();
static CLAUDE_JSONL_CTX_CACHE: OnceLock<RwLock<ClaudeJsonlCtxMap>> = OnceLock::new();

fn claude_jsonl_index_cache() -> &'static RwLock<Option<(Instant, ClaudeJsonlIndexMap)>> {
    CLAUDE_JSONL_INDEX_CACHE.get_or_init(|| RwLock::new(None))
}

fn claude_jsonl_ctx_cache() -> &'static RwLock<ClaudeJsonlCtxMap> {
    CLAUDE_JSONL_CTX_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn find_claude_jsonl_path(session_uuid: &str) -> Option<PathBuf> {
    let key = session_uuid.trim().to_ascii_lowercase();
    if key.is_empty() {
        return None;
    }
    if let Ok(guard) = claude_jsonl_index_cache().read() {
        if let Some((built_at, map)) = guard.as_ref() {
            if built_at.elapsed() < Duration::from_secs(30) {
                return map.get(&key).cloned();
            }
        }
    }

    let mut fresh: HashMap<String, PathBuf> = HashMap::new();
    if let Some(home) = dirs::home_dir() {
        let root = home.join(".claude").join("projects");
        if root.is_dir() {
            if let Ok(proj_dirs) = fs::read_dir(&root) {
                for dir_entry in proj_dirs.flatten() {
                    let p = dir_entry.path();
                    if !p.is_dir() {
                        continue;
                    }
                    if let Ok(files) = fs::read_dir(&p) {
                        for f in files.flatten() {
                            let fp = f.path();
                            if fp.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                                if let Some(stem) = fp.file_stem().and_then(|s| s.to_str()) {
                                    fresh.insert(stem.to_ascii_lowercase(), fp);
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    let found = fresh.get(&key).cloned();
    if let Ok(mut guard) = claude_jsonl_index_cache().write() {
        *guard = Some((Instant::now(), fresh));
    }
    found
}

pub(super) fn read_claude_jsonl_last_context_from_path(path: &Path) -> Option<(u64, u64)> {
    let meta = fs::metadata(path).ok()?;
    let size = meta.len();
    if size == 0 {
        return None;
    }
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);

    if let Ok(guard) = claude_jsonl_ctx_cache().read() {
        if let Some((cm, cs, cached)) = guard.get(path) {
            if *cm == mtime && *cs == size {
                return *cached;
            }
        }
    }

    let mut file = File::open(path).ok()?;
    const TAIL_BYTES: u64 = 192 * 1024;
    let start = size.saturating_sub(TAIL_BYTES);
    let _ = file.seek(SeekFrom::Start(start));
    let mut buf = Vec::with_capacity((size - start) as usize);
    file.read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);

    let mut result: Option<(u64, u64)> = None;
    for line in text.lines().rev() {
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.starts_with('{') || !trimmed.contains("\"usage\"") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let msg = v.get("message").unwrap_or(&v);
        let Some(usage) = msg.get("usage") else {
            continue;
        };
        let input = usage
            .get("input_tokens")
            .and_then(|x| x.as_u64())
            .unwrap_or(0);
        let cache_create = usage
            .get("cache_creation_input_tokens")
            .and_then(|x| x.as_u64())
            .unwrap_or(0);
        let cache_read = usage
            .get("cache_read_input_tokens")
            .and_then(|x| x.as_u64())
            .unwrap_or(0);
        let used = input.saturating_add(cache_create).saturating_add(cache_read);
        if used > 0 {
            let model = msg
                .get("model")
                .and_then(|m| m.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let max_tokens = if model.contains("1m")
                || model.contains("4-5")
                || model.contains("4-6")
                || model.contains("4.5")
                || model.contains("4.6")
                || model.contains("opus-4")
                || model.contains("sonnet-4")
                || model.contains("opus-5")
                || model.contains("sonnet-5")
            {
                1_000_000
            } else {
                200_000
            };
            result = Some((used, max_tokens));
            break;
        }
    }

    if let Ok(mut guard) = claude_jsonl_ctx_cache().write() {
        if guard.len() > 600 {
            guard.clear();
        }
        guard.insert(path.to_path_buf(), (mtime, size, result));
    }
    result
}

fn extract_awaited_background_tasks(parsed: &Value) -> (usize, Option<String>) {
    let Some(tasks) = parsed
        .get("pendingBackgroundTasks")
        .and_then(Value::as_array)
    else {
        return (0, None);
    };
    let mut count = 0usize;
    let mut first_label: Option<String> = None;
    for task in tasks {
        if task.get("awaited").and_then(Value::as_bool) != Some(true) {
            continue;
        }
        count += 1;
        if first_label.is_none() {
            let desc = task
                .get("description")
                .and_then(Value::as_str)
                .and_then(|s| s.lines().map(str::trim).find(|l| !l.is_empty()))
                .or_else(|| {
                    task.get("kind")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                });
            if let Some(raw) = desc {
                let compact = normalize_ws_single(raw);
                let trimmed = if compact.chars().count() > 60 {
                    let mut out: String = compact.chars().take(60).collect();
                    out.push('…');
                    out
                } else {
                    compact
                };
                if !trimmed.is_empty() {
                    first_label = Some(trimmed);
                }
            }
        }
    }
    (count, first_label)
}

pub(super) fn load_t3_provider_thread_contexts(
    conn: &Connection,
) -> (
    HashMap<String, ProviderThreadContextInfo>,
    HashMap<String, ProviderThreadContextInfo>,
) {
    provider_contexts_and_ids(conn, &mut Vec::new())
}

pub(super) struct HostedProvider {
    pub thread: String,
    pub native: String,
    pub updated: String,
    pub active: bool,
}

pub(super) fn provider_contexts_and_ids(
    conn: &Connection, hosted: &mut Vec<HostedProvider>,
) -> (
    HashMap<String, ProviderThreadContextInfo>,
    HashMap<String, ProviderThreadContextInfo>,
) {
    let mut by_pt_id: HashMap<String, ProviderThreadContextInfo> = HashMap::new();
    let mut latest_by_thread: HashMap<String, ProviderThreadContextInfo> = HashMap::new();
    if !table_exists(conn, "orchestration_v2_projection_provider_threads") {
        return (by_pt_id, latest_by_thread);
    }

    let has_pt_id = table_has_column(
        conn,
        "orchestration_v2_projection_provider_threads",
        "provider_thread_id",
    );
    let has_updated = table_has_column(
        conn,
        "orchestration_v2_projection_provider_threads",
        "updated_at",
    );
    let pt_expr = if has_pt_id {
        "COALESCE(provider_thread_id, '')"
    } else {
        "''"
    };
    let updated_expr = if has_updated {
        "COALESCE(updated_at, '')"
    } else {
        "''"
    };
    let active = if table_has_column(conn, "orchestration_v2_projection_provider_threads", "status") {
        "status IN ('running','active','ready')"
    } else { "0" };
    let sql = format!(
        "SELECT {pt_expr}, thread_id, {updated_expr}, payload_json, {active}
         FROM orchestration_v2_projection_provider_threads
         WHERE thread_id IS NOT NULL"
    );

    if let Ok(mut stmt) = conn.prepare(&sql) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2).unwrap_or_default(),
                r.get::<_, String>(3).unwrap_or_default(),
                r.get::<_, bool>(4).unwrap_or(false),
            ))
        }) {
            for (pt_id, tid, updated_at, pj, active) in rows.flatten() {
                let parsed: Value = serde_json::from_str(&pj).unwrap_or(Value::Null);
                let ctx = parsed.get("contextUsage");
                let used_tokens = ctx
                    .and_then(|c| c.get("usedTokens"))
                    .and_then(|v| v.as_u64());
                let max_tokens = ctx
                    .and_then(|c| c.get("maxTokens"))
                    .and_then(|v| v.as_u64());
                let native_id = parsed
                    .get("nativeThreadRef")
                    .and_then(|n| n.get("nativeId"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let (awaited_background_task_count, awaited_background_task_label) =
                    extract_awaited_background_tasks(&parsed);

                if let Some(native) = &native_id {
                    hosted.push(HostedProvider { thread: tid.clone(), native: native.clone(), updated: updated_at.clone(), active });
                }
                let info = ProviderThreadContextInfo {
                    provider_thread_id: pt_id.clone(),
                    used_tokens,
                    max_tokens,
                    native_id,
                    updated_at: updated_at.clone(),
                    awaited_background_task_count,
                    awaited_background_task_label,
                };
                if !pt_id.is_empty() {
                    by_pt_id.insert(pt_id, info.clone());
                }

                let replace_latest = match latest_by_thread.get(&tid) {
                    None => true,
                    Some(prev) => {
                        if !updated_at.is_empty() && !prev.updated_at.is_empty() {
                            ts_gt(&updated_at, &prev.updated_at)
                                || (updated_at == prev.updated_at
                                    && ((info.awaited_background_task_count > 0
                                        && prev.awaited_background_task_count == 0)
                                        || (info.used_tokens.is_some()
                                            && prev.used_tokens.is_none())))
                        } else {
                            (info.awaited_background_task_count > 0
                                && prev.awaited_background_task_count == 0)
                                || (info.used_tokens.is_some() && prev.used_tokens.is_none())
                        }
                    }
                };
                if replace_latest {
                    latest_by_thread.insert(tid, info);
                }
            }
        }
    }

    (by_pt_id, latest_by_thread)
}

pub(super) fn resolve_t3_awaited_background_tasks(
    thread_id: &str,
    active_pt_hint: Option<&str>,
    by_pt_id: &HashMap<String, ProviderThreadContextInfo>,
    latest_by_thread: &HashMap<String, ProviderThreadContextInfo>,
) -> (usize, Option<String>) {
    let matched = active_pt_hint
        .and_then(|pt| by_pt_id.get(pt))
        .or_else(|| latest_by_thread.get(thread_id));
    match matched {
        Some(info) => (
            info.awaited_background_task_count,
            info.awaited_background_task_label.clone(),
        ),
        None => (0, None),
    }
}

pub(super) fn load_t3_active_workflow_waits(
    conn: &Connection,
    now_iso: &str,
) -> HashMap<String, (usize, Option<String>)> {
    let mut out: HashMap<String, (usize, Option<String>)> = HashMap::new();
    if !table_exists(conn, "workflow_waits") || !table_exists(conn, "workflow_runs") {
        return out;
    }
    if !table_has_column(conn, "workflow_waits", "signalled_at")
        || !table_has_column(conn, "workflow_runs", "subject_kind")
        || !table_has_column(conn, "workflow_runs", "subject_key")
    {
        return out;
    }
    let has_ended = table_has_column(conn, "workflow_runs", "ended_at");
    let has_deadline = table_has_column(conn, "workflow_waits", "deadline");
    let has_name = table_has_column(conn, "workflow_waits", "name");
    let ended_clause = if has_ended {
        "AND (r.ended_at IS NULL OR r.ended_at = '')"
    } else {
        ""
    };
    let name_expr = if has_name {
        "COALESCE(w.name, '')"
    } else {
        "''"
    };
    let deadline_expr = if has_deadline {
        "COALESCE(w.deadline, '')"
    } else {
        "''"
    };
    let sql = format!(
        "SELECT r.subject_key, {name_expr}, {deadline_expr}
         FROM workflow_waits w
         INNER JOIN workflow_runs r ON r.run_id = w.run_id
         WHERE (w.signalled_at IS NULL OR w.signalled_at = '')
           AND r.subject_kind = 'thread'
           AND r.subject_key IS NOT NULL
           AND r.subject_key != ''
           {ended_clause}"
    );
    if let Ok(mut stmt) = conn.prepare(&sql) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1).unwrap_or_default(),
                r.get::<_, String>(2).unwrap_or_default(),
            ))
        }) {
            for (tid, name, deadline) in rows.flatten() {
                if !deadline.is_empty() && !now_iso.is_empty() && !ts_gt(&deadline, now_iso) {
                    continue;
                }
                let entry = out.entry(tid).or_insert((0, None));
                entry.0 += 1;
                if entry.1.is_none() {
                    let clean = name.trim();
                    if !clean.is_empty() {
                        entry.1 = Some(clean.to_string());
                    }
                }
            }
        }
    }
    out
}

pub(super) fn collect_t3_waiting_thread_ids(
    pt_latest_by_thread: &HashMap<String, ProviderThreadContextInfo>,
    workflow_waits: &HashMap<String, (usize, Option<String>)>,
) -> HashSet<String> {
    let mut ids: HashSet<String> = pt_latest_by_thread
        .iter()
        .filter(|(_, info)| info.awaited_background_task_count > 0)
        .map(|(tid, _)| tid.clone())
        .collect();
    for (tid, (cnt, _)) in workflow_waits {
        if *cnt > 0 {
            ids.insert(tid.clone());
        }
    }
    ids
}

pub(super) fn resolve_t3_thread_context(
    thread_id: &str,
    provider: &str,
    active_pt_hint: Option<&str>,
    by_pt_id: &HashMap<String, ProviderThreadContextInfo>,
    latest_by_thread: &HashMap<String, ProviderThreadContextInfo>,
) -> (Option<String>, Option<u64>, Option<u64>) {
    let matched = active_pt_hint
        .and_then(|pt| by_pt_id.get(pt))
        .or_else(|| latest_by_thread.get(thread_id));

    let active_pt_id = active_pt_hint
        .map(|s| s.to_string())
        .or_else(|| matched.map(|m| m.provider_thread_id.clone()));

    let mut used = matched.and_then(|m| m.used_tokens);
    let mut max = matched.and_then(|m| m.max_tokens);

    // Fallback for imported Claude CLI threads (`import:claudeAgent:<uuid>`) or native Claude threads
    // whose T3 provider_thread has not yet written `contextUsage`.
    if used.is_none() {
        let is_claude = provider == "claudeAgent"
            || provider == "claude"
            || thread_id.starts_with("import:claudeAgent:");
        if is_claude {
            let uuid_candidate = thread_id
                .strip_prefix("import:claudeAgent:")
                .map(|s| s.to_string())
                .or_else(|| matched.and_then(|m| m.native_id.clone()));
            if let Some(uuid) = uuid_candidate {
                if let Some(jsonl_path) = find_claude_jsonl_path(&uuid) {
                    if let Some((u, m)) = read_claude_jsonl_last_context_from_path(&jsonl_path) {
                        used = Some(u);
                        if max.is_none() {
                            max = Some(m);
                        }
                    }
                }
            }
        }
    }

    (active_pt_id, used, max)
}

/// Engine-aware context bloat classification shared by CLI and tests.
/// Returns `"normal"` | `"active_warn"` | `"active_critical"` | `"zombie_bloated"`.
pub fn classify_t3_context_status(
    provider: &str,
    used_tokens: Option<u64>,
    idle_days: i64,
    is_archived: bool,
    is_settled: bool,
    settings: &AppSettings,
) -> &'static str {
    if is_archived || is_settled {
        return "normal";
    }
    let Some(used) = used_tokens else {
        return "normal";
    };
    let (warn, critical) = if provider.eq_ignore_ascii_case("codex") {
        (
            settings.t3_codex_context_warn_tokens,
            settings.t3_codex_context_critical_tokens,
        )
    } else {
        (
            settings.t3_context_warn_tokens,
            settings.t3_context_critical_tokens,
        )
    };
    if used < warn {
        return "normal";
    }
    if idle_days >= i64::from(settings.t3_context_zombie_idle_days) {
        "zombie_bloated"
    } else if used >= critical {
        "active_critical"
    } else {
        "active_warn"
    }
}

pub fn format_context_tokens_compact(tokens: u64) -> String {
    if tokens >= 1_000_000 {
        format!("{:.2}M", tokens as f64 / 1_000_000.0)
    } else if tokens >= 1_000 {
        format!("{}K", (tokens + 500) / 1_000)
    } else {
        format!("{tokens}")
    }
}

