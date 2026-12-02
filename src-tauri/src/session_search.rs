use crate::agent_stealth::{inspect_agent_stealth_state_at, StealthPaths};
use crate::db::Database;
use crate::models::normalize_display_path;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_CONTENT_CHARS: usize = 16_000;
const MAX_LINES_PER_FILE: usize = 600;
const DEFAULT_SYNC_DAYS: u32 = 90;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchHit {
    pub session_id: String,
    pub short_id: String,
    pub jsonl_path: String,
    pub cwd: Option<String>,
    pub name: String,
    pub snippet: String,
    pub updated_ts: i64,
    /// One of: "blocked" | "working" | "live" | "visible" | "hidden" | "deleted"
    pub card_state: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchResponse {
    pub hits: Vec<SessionSearchHit>,
    pub total_indexed: usize,
    pub newly_indexed: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionIndexStats {
    pub total_indexed: usize,
    pub newly_indexed: usize,
}

pub fn init_session_search_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS session_search_meta (
            jsonl_path TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            short_id TEXT NOT NULL,
            cwd TEXT,
            name TEXT NOT NULL,
            updated_ts INTEGER NOT NULL,
            mtime_ns TEXT NOT NULL,
            file_size INTEGER NOT NULL
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS session_search_fts USING fts5(
            jsonl_path UNINDEXED,
            name,
            cwd,
            content,
            tokenize = 'unicode61'
        );",
    )
    .map_err(|e| format!("初始化会话搜索索引表失败: {e}"))
}

fn file_mtime_secs_and_ns(meta: &fs::Metadata) -> (i64, String) {
    match meta.modified().and_then(|t| t.duration_since(UNIX_EPOCH).map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))) {
        Ok(d) => (d.as_secs() as i64, d.as_nanos().to_string()),
        Err(_) => (0, "0".to_string()),
    }
}

fn push_bounded(buf: &mut String, piece: &str) {
    if buf.chars().count() >= MAX_CONTENT_CHARS {
        return;
    }
    let cleaned: String = piece
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if cleaned.is_empty() {
        return;
    }
    if !buf.is_empty() {
        buf.push('\n');
    }
    let remaining = MAX_CONTENT_CHARS.saturating_sub(buf.chars().count());
    let truncated: String = cleaned.chars().take(remaining).collect();
    buf.push_str(&truncated);
}

fn extract_message_text(msg: &Value) -> Option<String> {
    let content = msg.get("content")?;
    if let Some(s) = content.as_str() {
        return Some(s.to_string());
    }
    if let Some(arr) = content.as_array() {
        let mut out = String::new();
        for item in arr {
            if item.get("type").and_then(Value::as_str) == Some("text") {
                if let Some(t) = item.get("text").and_then(Value::as_str) {
                    if !out.is_empty() {
                        out.push(' ');
                    }
                    out.push_str(t);
                }
            }
        }
        if !out.is_empty() {
            return Some(out);
        }
    }
    None
}

struct ExtractedSession {
    session_id: String,
    short_id: String,
    cwd: Option<String>,
    name: String,
    content: String,
}

fn extract_session_for_index(path: &Path) -> Option<ExtractedSession> {
    let stem = path.file_stem()?.to_str()?.trim();
    if stem.is_empty() || stem.starts_with("agent-") {
        return None;
    }
    let file = File::open(path).ok()?;
    let reader = BufReader::new(file);

    let mut session_id = stem.to_string();
    let mut cwd: Option<String> = None;
    let mut custom_title: Option<String> = None;
    let mut first_user_prompt: Option<String> = None;
    let mut content = String::new();

    for (idx, line_res) in reader.lines().enumerate() {
        if idx >= MAX_LINES_PER_FILE || content.chars().count() >= MAX_CONTENT_CHARS {
            break;
        }
        let Ok(line) = line_res else { continue };
        if line.len() > 250_000 {
            continue;
        }
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if let Some(sid) = v.get("sessionId").and_then(Value::as_str) {
            if !sid.trim().is_empty() {
                session_id = sid.trim().to_string();
            }
        }
        if cwd.is_none() {
            if let Some(c) = v.get("cwd").and_then(Value::as_str) {
                if !c.trim().is_empty() {
                    cwd = Some(normalize_display_path(c.trim()));
                }
            }
        }
        let typ = v.get("type").and_then(Value::as_str).unwrap_or("");
        if typ == "custom-title" {
            if let Some(t) = v.get("customTitle").and_then(Value::as_str) {
                let t = t.trim();
                if !t.is_empty() {
                    custom_title = Some(t.to_string());
                }
            }
            continue;
        }
        if typ == "user" || typ == "assistant" {
            if let Some(msg) = v.get("message") {
                if let Some(text) = extract_message_text(msg) {
                    let t = text.trim();
                    if t.is_empty()
                        || t.starts_with("<system-reminder>")
                        || t.starts_with("<local-command")
                    {
                        continue;
                    }
                    if typ == "user" && first_user_prompt.is_none() {
                        first_user_prompt = Some(t.chars().take(64).collect::<String>());
                    }
                    // Cap single message contribution to avoid one huge dump crowding out the rest
                    let slice: String = t.chars().take(600).collect();
                    push_bounded(&mut content, &slice);
                }
            }
        }
    }

    let short_id: String = session_id.chars().take(8).collect();
    let name = custom_title
        .or(first_user_prompt)
        .unwrap_or_else(|| short_id.clone());

    Some(ExtractedSession {
        session_id,
        short_id,
        cwd,
        name,
        content,
    })
}

fn collect_project_jsonl_files(projects_dir: &Path, max_days: Option<u32>) -> Vec<(PathBuf, i64, String, i64)> {
    let Ok(proj_entries) = fs::read_dir(projects_dir) else {
        return Vec::new();
    };
    let cutoff_ts = max_days.map(|d| {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|x| x.as_secs() as i64)
            .unwrap_or(0);
        now - (d as i64) * 86_400
    });

    let mut out = Vec::new();
    for p_entry in proj_entries.flatten() {
        let dir_path = p_entry.path();
        if !dir_path.is_dir() {
            continue;
        }
        let Ok(files) = fs::read_dir(&dir_path) else {
            continue;
        };
        for f_entry in files.flatten() {
            let fp = f_entry.path();
            if !fp.is_file() {
                continue;
            }
            if fp.extension().and_then(|s| s.to_str()) != Some("jsonl") {
                continue;
            }
            if let Some(name) = fp.file_name().and_then(|s| s.to_str()) {
                if name.starts_with("agent-") {
                    continue;
                }
            }
            let Ok(meta) = f_entry.metadata() else {
                continue;
            };
            let (mtime_ts, mtime_ns) = file_mtime_secs_and_ns(&meta);
            if let Some(cut) = cutoff_ts {
                if mtime_ts < cut {
                    continue;
                }
            }
            out.push((fp, mtime_ts, mtime_ns, meta.len() as i64));
        }
    }
    out
}

pub fn sync_session_search_index_at(
    db: &Database,
    projects_dir: &Path,
    max_days: Option<u32>,
) -> Result<SessionIndexStats, String> {
    let files = collect_project_jsonl_files(projects_dir, max_days);
    let existing: HashMap<String, (String, i64)> = db.with_conn(|conn| {
        let mut stmt = conn
            .prepare("SELECT jsonl_path, mtime_ns, file_size FROM session_search_meta")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    (r.get::<_, String>(1)?, r.get::<_, i64>(2)?),
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut map = HashMap::new();
        for row in rows.flatten() {
            map.insert(row.0, row.1);
        }
        Ok(map)
    })?;

    let mut seen_paths: HashSet<String> = HashSet::with_capacity(files.len());
    let mut to_upsert: Vec<(String, i64, String, i64, ExtractedSession)> = Vec::new();

    for (fp, mtime_ts, mtime_ns, file_size) in files {
        let key = normalize_display_path(&fp.to_string_lossy());
        seen_paths.insert(key.clone());
        if let Some((old_ns, old_size)) = existing.get(&key) {
            if old_ns == &mtime_ns && *old_size == file_size {
                continue;
            }
        }
        if let Some(extracted) = extract_session_for_index(&fp) {
            to_upsert.push((key, mtime_ts, mtime_ns, file_size, extracted));
        }
    }

    let prune_stale = max_days.is_none();
    let newly_indexed = to_upsert.len();

    let total_indexed = db.with_conn(|conn| {
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        for (key, mtime_ts, mtime_ns, file_size, ex) in &to_upsert {
            tx.execute(
                "INSERT INTO session_search_meta
                 (jsonl_path, session_id, short_id, cwd, name, updated_ts, mtime_ns, file_size)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(jsonl_path) DO UPDATE SET
                    session_id = excluded.session_id,
                    short_id = excluded.short_id,
                    cwd = excluded.cwd,
                    name = excluded.name,
                    updated_ts = excluded.updated_ts,
                    mtime_ns = excluded.mtime_ns,
                    file_size = excluded.file_size",
                params![
                    key,
                    ex.session_id,
                    ex.short_id,
                    ex.cwd,
                    ex.name,
                    mtime_ts,
                    mtime_ns,
                    file_size
                ],
            )
            .map_err(|e| e.to_string())?;
            tx.execute(
                "DELETE FROM session_search_fts WHERE jsonl_path = ?1",
                params![key],
            )
            .map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO session_search_fts (jsonl_path, name, cwd, content)
                 VALUES (?1, ?2, ?3, ?4)",
                params![
                    key,
                    ex.name,
                    ex.cwd.as_deref().unwrap_or(""),
                    ex.content
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        if prune_stale {
            for old_key in existing.keys() {
                if !seen_paths.contains(old_key) {
                    let _ = tx.execute(
                        "DELETE FROM session_search_meta WHERE jsonl_path = ?1",
                        params![old_key],
                    );
                    let _ = tx.execute(
                        "DELETE FROM session_search_fts WHERE jsonl_path = ?1",
                        params![old_key],
                    );
                }
            }
        }
        tx.commit().map_err(|e| e.to_string())?;

        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM session_search_meta", [], |r| r.get(0))
            .unwrap_or(0);
        Ok(count as usize)
    })?;

    Ok(SessionIndexStats {
        total_indexed,
        newly_indexed,
    })
}

fn build_snippet(content: &str, name: &str, terms: &[String]) -> String {
    let source = if content.is_empty() { name } else { content };
    let chars: Vec<char> = source.chars().collect();
    if chars.is_empty() {
        return String::new();
    }
    let lower_chars: Vec<char> = source.to_lowercase().chars().collect();
    let mut best_pos: Option<usize> = None;

    for term in terms {
        let t_chars: Vec<char> = term.to_lowercase().chars().collect();
        if t_chars.is_empty() || t_chars.len() > lower_chars.len() {
            continue;
        }
        for i in 0..=(lower_chars.len() - t_chars.len()) {
            if lower_chars[i..i + t_chars.len()] == t_chars[..] {
                best_pos = Some(i);
                break;
            }
        }
        if best_pos.is_some() {
            break;
        }
    }

    let center = best_pos.unwrap_or(0);
    let start = center.saturating_sub(36);
    let end = (start + 130).min(chars.len());
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    let slice: String = chars[start..end].iter().collect();
    out.push_str(&slice.replace('\n', " "));
    if end < chars.len() {
        out.push('…');
    }
    out
}

pub fn search_claude_sessions_at(
    db: &Database,
    paths: &StealthPaths,
    query: &str,
    limit: usize,
    full_history: bool,
) -> Result<SessionSearchResponse, String> {
    let max_days = if full_history {
        None
    } else {
        Some(DEFAULT_SYNC_DAYS)
    };
    let stats = sync_session_search_index_at(db, &paths.projects_dir, max_days)?;
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(SessionSearchResponse {
            hits: Vec::new(),
            total_indexed: stats.total_indexed,
            newly_indexed: stats.newly_indexed,
        });
    }

    let terms: Vec<String> = trimmed
        .split_whitespace()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .take(5)
        .collect();
    if terms.is_empty() {
        return Ok(SessionSearchResponse {
            hits: Vec::new(),
            total_indexed: stats.total_indexed,
            newly_indexed: stats.newly_indexed,
        });
    }

    let capped_limit = limit.clamp(1, 50) as i64;
    let raw_hits: Vec<(String, String, String, Option<String>, String, i64, String)> =
        db.with_conn(|conn| {
            // Parameterized multi-term case-insensitive substring match across FTS table joined with meta.
            // Handles CJK 1-2 char words, English identifiers, session IDs, and paths reliably.
            let mut sql = String::from(
                "SELECT m.session_id, m.short_id, m.jsonl_path, m.cwd, m.name, m.updated_ts, f.content
                 FROM session_search_meta m
                 JOIN session_search_fts f ON f.jsonl_path = m.jsonl_path
                 WHERE 1=1",
            );
            let mut param_values: Vec<rusqlite::types::Value> = Vec::new();
            for term in &terms {
                let like_val = format!("%{}%", term.to_lowercase());
                let p_idx = param_values.len() + 1;
                sql.push_str(&format!(
                    " AND (lower(f.name) LIKE ?{p_idx} OR lower(f.cwd) LIKE ?{p_idx} OR lower(f.content) LIKE ?{p_idx} OR lower(m.short_id) LIKE ?{p_idx})"
                ));
                param_values.push(rusqlite::types::Value::Text(like_val));
            }
            let lim_idx = param_values.len() + 1;
            sql.push_str(&format!(" ORDER BY m.updated_ts DESC LIMIT ?{lim_idx}"));
            param_values.push(rusqlite::types::Value::Integer(capped_limit));

            let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(rusqlite::params_from_iter(param_values.iter()), |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, i64>(5)?,
                        r.get::<_, String>(6)?,
                    ))
                })
                .map_err(|e| e.to_string())?;
            let mut out = Vec::new();
            for row in rows.flatten() {
                out.push(row);
            }
            Ok(out)
        })?;

    // Enrich with real-time Agent View / stealth state
    let mut visible_state_by_id: HashMap<String, String> = HashMap::new();
    let mut visible_state_by_sid: HashMap<String, String> = HashMap::new();
    let mut hidden_ids: HashSet<String> = HashSet::new();
    let mut hidden_sids: HashSet<String> = HashSet::new();
    if let Ok(ov) = inspect_agent_stealth_state_at(paths) {
        for a in ov.visible_agents {
            let st = if a.state == "blocked" {
                "blocked"
            } else if a.is_live && a.state == "working" {
                "working"
            } else if a.is_live {
                "live"
            } else {
                "visible"
            }
            .to_string();
            visible_state_by_id.insert(a.id.to_lowercase(), st.clone());
            if let Some(sid) = a.session_id {
                visible_state_by_sid.insert(sid.to_lowercase(), st);
            }
        }
        for h in ov.hidden_agents {
            hidden_ids.insert(h.record.id.to_lowercase());
            if let Some(sid) = h.record.session_id {
                hidden_sids.insert(sid.to_lowercase());
            }
        }
    }

    let hits = raw_hits
        .into_iter()
        .map(|(session_id, short_id, jsonl_path, cwd, name, updated_ts, content)| {
            let sid_l = session_id.to_lowercase();
            let short_l = short_id.to_lowercase();
            let card_state = visible_state_by_sid
                .get(&sid_l)
                .or_else(|| visible_state_by_id.get(&short_l))
                .cloned()
                .unwrap_or_else(|| {
                    if hidden_sids.contains(&sid_l) || hidden_ids.contains(&short_l) {
                        "hidden".to_string()
                    } else {
                        "deleted".to_string()
                    }
                });
            let snippet = build_snippet(&content, &name, &terms);
            SessionSearchHit {
                session_id,
                short_id,
                jsonl_path,
                cwd,
                name,
                snippet,
                updated_ts,
                card_state,
            }
        })
        .collect();

    Ok(SessionSearchResponse {
        hits,
        total_indexed: stats.total_indexed,
        newly_indexed: stats.newly_indexed,
    })
}

pub fn search_claude_sessions(
    db: &Database,
    query: &str,
    limit: usize,
    full_history: bool,
) -> Result<SessionSearchResponse, String> {
    let paths = StealthPaths::default_user()?;
    search_claude_sessions_at(db, &paths, query, limit, full_history)
}

pub fn rebuild_session_search_index(
    db: &Database,
    full_history: bool,
) -> Result<SessionIndexStats, String> {
    let paths = StealthPaths::default_user()?;
    let max_days = if full_history {
        None
    } else {
        Some(DEFAULT_SYNC_DAYS)
    };
    sync_session_search_index_at(db, &paths.projects_dir, max_days)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn incremental_index_and_cjk_search_work_with_card_states() {
        let dir = tempdir().unwrap();
        let claude_dir = dir.path().join(".claude");
        let paths = StealthPaths::from_claude_dir(&claude_dir);
        let proj = paths.projects_dir.join("E--code-Alpha");
        fs::create_dir_all(&proj).unwrap();
        fs::create_dir_all(paths.jobs_dir.join("1111aaaa")).unwrap();
        fs::write(
            paths.jobs_dir.join("1111aaaa").join("state.json"),
            r#"{"state":"blocked","name":"新租赁台账设计","cwd":"E:\\code\\Alpha","sessionId":"1111aaaa-0000-4000-8000-000000000001"}"#,
        )
        .unwrap();

        fs::write(
            proj.join("1111aaaa-0000-4000-8000-000000000001.jsonl"),
            concat!(
                r#"{"type":"custom-title","sessionId":"1111aaaa-0000-4000-8000-000000000001","customTitle":"新租赁台账设计"}"#,
                "\n",
                r#"{"type":"user","sessionId":"1111aaaa-0000-4000-8000-000000000001","cwd":"E:\\code\\Alpha","message":{"content":"帮我核算使用权资产折旧和未确认融资费用"}}"#,
                "\n"
            ),
        )
        .unwrap();
        fs::write(
            proj.join("2222bbbb-0000-4000-8000-000000000002.jsonl"),
            r#"{"type":"user","sessionId":"2222bbbb-0000-4000-8000-000000000002","cwd":"E:\\code\\Beta","message":{"content":"排查企查查 MCP 无法加载的原因"}}"#,
        )
        .unwrap();

        let db = Database::open_in_memory().unwrap();
        let res1 = search_claude_sessions_at(&db, &paths, "融资费用", 10, false).unwrap();
        assert_eq!(res1.total_indexed, 2);
        assert_eq!(res1.newly_indexed, 2);
        assert_eq!(res1.hits.len(), 1);
        assert_eq!(res1.hits[0].short_id, "1111aaaa");
        assert_eq!(res1.hits[0].card_state, "blocked");
        assert!(res1.hits[0].snippet.contains("融资费用"));

        // Second search reuses cache (newly_indexed == 0) and detects deleted card state
        let res2 = search_claude_sessions_at(&db, &paths, "企查查", 10, false).unwrap();
        assert_eq!(res2.newly_indexed, 0);
        assert_eq!(res2.hits.len(), 1);
        assert_eq!(res2.hits[0].short_id, "2222bbbb");
        assert_eq!(res2.hits[0].card_state, "deleted");
    }
}
