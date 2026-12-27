use crate::agent_stealth::{inspect_agent_stealth_state_at, StealthPaths};
use crate::db::Database;
use crate::models::{normalize_display_path, SessionSummaryExtract};
use crate::search_control::{candidates, SearchToken, FTS_CAP};
use rayon::prelude::*;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::io::Write;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_CONTENT_CHARS: usize = 64_000;
const HEAD_CONTENT_CHARS: usize = 44_000;
const TAIL_CONTENT_CHARS: usize = 20_000;
const MAX_JSON_LINE_BYTES: usize = 1_048_576;
const MAX_SINGLE_MSG_CHARS: usize = 1_200;
const DEFAULT_SYNC_DAYS: u32 = 90;
const SESSION_SEARCH_SCHEMA_VERSION: &str = "v3-compact";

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
    /// `"claude"` | `"agy"` | `"codex"`
    #[serde(default = "default_engine_claude")]
    pub engine: String,
}

fn default_engine_claude() -> String {
    "claude".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchResponse {
    #[serde(default)]
    pub search_mode: String,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub cancelled: bool,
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
        "CREATE TABLE IF NOT EXISTS session_search_info (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS session_search_meta (
            jsonl_path TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            short_id TEXT NOT NULL,
            cwd TEXT,
            name TEXT NOT NULL,
            updated_ts INTEGER NOT NULL,
            mtime_ns TEXT NOT NULL,
            file_size INTEGER NOT NULL,
            engine TEXT NOT NULL DEFAULT 'claude',
            archived INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_session_search_meta_updated
            ON session_search_meta(updated_ts DESC);",
    )
    .map_err(|e| format!("初始化会话搜索元数据表失败: {e}"))?;

    // Ensure new columns exist on existing DBs before checking schema version
    let _ = conn.execute(
        "ALTER TABLE session_search_meta ADD COLUMN engine TEXT NOT NULL DEFAULT 'claude'",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE session_search_meta ADD COLUMN archived INTEGER NOT NULL DEFAULT 0",
        [],
    );

    // Existing catalogues stay readable until the background index worker atomically
    // replaces the virtual table. Startup never walks JSONL or recompresses a library.
    if !conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='session_search_fts')",
            [],
            |r| r.get::<_, bool>(0),
        )
        .map_err(|e| e.to_string())?
    {
        create_compact(conn)?;
    }
    Ok(())
}

fn compact(conn: &Connection) -> bool {
    conn.query_row(
        "SELECT value FROM session_search_info WHERE key='schema_version'",
        [],
        |r| r.get::<_, String>(0),
    )
    .is_ok_and(|v| v == SESSION_SEARCH_SCHEMA_VERSION)
}
fn create_compact(conn: &Connection) -> Result<(), String> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS session_search_content(doc_id INTEGER PRIMARY KEY,content_zlib BLOB NOT NULL);
        CREATE VIRTUAL TABLE IF NOT EXISTS session_search_fts USING fts5(name,cwd,content,content='',contentless_delete=1,detail=column,tokenize='trigram remove_diacritics 1');
        INSERT INTO session_search_fts(session_search_fts,rank) VALUES('automerge',8);").map_err(|e|e.to_string())?;
    conn.execute(
        "INSERT OR REPLACE INTO session_search_info VALUES('schema_version',?1)",
        [SESSION_SEARCH_SCHEMA_VERSION],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn compress(text: &str) -> Result<Vec<u8>, String> {
    let mut enc = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    enc.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    enc.finish().map_err(|e| e.to_string())
}
fn decompress(bytes: &[u8]) -> Result<String, String> {
    let mut body = String::new();
    flate2::read::ZlibDecoder::new(bytes)
        .read_to_string(&mut body)
        .map_err(|e| e.to_string())?;
    Ok(body)
}
fn write_document(
    conn: &Connection,
    id: i64,
    name: &str,
    cwd: &str,
    body: &str,
    z: &[u8],
) -> Result<(), String> {
    conn.execute(
        "INSERT OR REPLACE INTO session_search_content VALUES(?1,?2)",
        params![id, z],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT OR REPLACE INTO session_search_fts(rowid,name,cwd,content) VALUES(?1,?2,?3,?4)",
        params![id, name, cwd, body],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn migrate(db: &Database) -> Result<(), String> {
    // Retain historical entries outside the rolling discovery window. Compress off
    // the write connection, then verify the source generation in the transaction.
    let legacy=db.with_read_conn(|c|{
        if compact(c){return Ok(None);}
        let mut stmt=c.prepare("SELECT m.rowid,m.name,coalesce(m.cwd,''),coalesce(f.content,'') FROM session_search_meta m JOIN session_search_fts f ON m.rowid=f.rowid").map_err(|e|e.to_string())?;
        let rows=stmt.query_map([],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?))).map_err(|e|e.to_string())?;
        Ok(Some(rows.collect::<Result<Vec<_>,_>>().map_err(|e|e.to_string())?))
    })?;
    let Some(rows) = legacy else { return Ok(()) };
    let packed = rows
        .par_iter()
        .map(|r| compress(&r.3))
        .collect::<Result<Vec<_>, _>>()?;
    db.with_conn(|c| {
        let tx = c
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        if compact(&tx) {
            return Ok(());
        }
        let count: i64 = tx
            .query_row("SELECT count(*) FROM session_search_meta", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        if count != rows.len() as i64 {
            // An incomplete legacy index cannot be joined by rowid. Force source extraction.
            tx.execute_batch("DELETE FROM session_search_meta; DROP TABLE session_search_fts;")
                .map_err(|e| e.to_string())?;
            create_compact(&tx)?;
            return tx.commit().map_err(|e| e.to_string());
        }
        tx.execute_batch("DROP TABLE session_search_fts;")
            .map_err(|e| e.to_string())?;
        create_compact(&tx)?;
        for ((id, name, cwd, body), z) in rows.iter().zip(packed) {
            write_document(&tx, *id, name, cwd, body, &z)?;
        }
        tx.execute_batch("INSERT INTO session_search_fts(session_search_fts) VALUES('optimize')")
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())
    })
}

fn file_mtime_secs_and_ns(meta: &fs::Metadata) -> (i64, String) {
    match meta
        .modified()
        .and_then(|t| t.duration_since(UNIX_EPOCH).map_err(std::io::Error::other))
    {
        Ok(d) => (d.as_secs() as i64, d.as_nanos().to_string()),
        Err(_) => (0, "0".to_string()),
    }
}

/// Bounded head + tail text accumulator:
/// - Keeps up to `HEAD_CONTENT_CHARS` from the start of the conversation.
/// - Once head is full, retains the most recent `TAIL_CONTENT_CHARS` in a rolling window
///   so late conclusions in ultra-long sessions remain searchable without bloating SQLite.
#[derive(Clone, Default)]
struct HeadTailContent {
    head: String,
    head_chars: usize,
    tail: VecDeque<(String, usize)>,
    tail_chars: usize,
}

impl HeadTailContent {
    fn push(&mut self, piece: &str) {
        let cleaned: String = piece.split_whitespace().collect::<Vec<_>>().join(" ");
        if cleaned.is_empty() {
            return;
        }
        let clipped: String = cleaned.chars().take(MAX_SINGLE_MSG_CHARS).collect();
        let len = clipped.chars().count();
        if self.head_chars < HEAD_CONTENT_CHARS {
            if !self.head.is_empty() {
                self.head.push('\n');
                self.head_chars += 1;
            }
            let remaining = HEAD_CONTENT_CHARS.saturating_sub(self.head_chars);
            if len <= remaining {
                self.head.push_str(&clipped);
                self.head_chars += len;
            } else {
                for ch in clipped.chars().take(remaining) {
                    self.head.push(ch);
                }
                self.head_chars += remaining;
            }
            return;
        }
        self.tail.push_back((clipped, len));
        self.tail_chars += len + 1;
        while self.tail_chars > TAIL_CONTENT_CHARS && self.tail.len() > 1 {
            if let Some((_, dropped_len)) = self.tail.pop_front() {
                self.tail_chars = self.tail_chars.saturating_sub(dropped_len + 1);
            }
        }
    }

    fn finish(mut self) -> String {
        if self.tail.is_empty() {
            return self.head;
        }
        if !self.head.is_empty() {
            self.head.push('\n');
        }
        for (i, (seg, _)) in self.tail.into_iter().enumerate() {
            if i > 0 {
                self.head.push('\n');
            }
            self.head.push_str(&seg);
        }
        // Final safety guard against exceeding MAX_CONTENT_CHARS
        if self.head.chars().count() > MAX_CONTENT_CHARS {
            self.head.chars().take(MAX_CONTENT_CHARS).collect()
        } else {
            self.head
        }
    }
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
    engine: &'static str,
    archived: bool,
}

fn infer_codex_session_id_from_stem(stem: &str) -> String {
    // Typical Codex rollout stem: rollout-2026-03-14T10-20-30-<uuid>
    if stem.len() >= 36 && stem.is_char_boundary(stem.len() - 36) {
        let tail = &stem[stem.len() - 36..];
        if tail.chars().filter(|&c| c == '-').count() == 4
            && tail.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
        {
            return tail.to_string();
        }
    }
    stem.to_string()
}

#[derive(Clone, Default)]
struct Cursor {
    offset: u64,
    pending: Vec<u8>,
    session_id: String,
    cwd: Option<String>,
    custom_title: Option<String>,
    first_user_prompt: Option<String>,
    content: HeadTailContent,
}
impl Cursor {
    fn claude(&mut self, v: &Value) {
        if let Some(sid) = v.get("sessionId").and_then(Value::as_str) {
            if !sid.trim().is_empty() {
                self.session_id = sid.trim().to_string();
            }
        }
        if self.cwd.is_none() {
            if let Some(c) = v.get("cwd").and_then(Value::as_str) {
                if !c.trim().is_empty() {
                    self.cwd = Some(normalize_display_path(c.trim()));
                }
            }
        }
        let typ = v.get("type").and_then(Value::as_str).unwrap_or("");
        if typ == "custom-title" {
            if let Some(t) = v.get("customTitle").and_then(Value::as_str) {
                let t = t.trim();
                if !t.is_empty() {
                    self.custom_title = Some(t.to_string());
                }
            }
            return;
        }
        if typ == "user" || typ == "assistant" {
            if let Some(msg) = v.get("message") {
                if let Some(text) = extract_message_text(msg) {
                    let t = text.trim();
                    if t.is_empty()
                        || t.starts_with("<system-reminder>")
                        || t.starts_with("<local-command")
                    {
                        return;
                    }
                    if typ == "user" && self.first_user_prompt.is_none() {
                        self.first_user_prompt = Some(t.chars().take(64).collect::<String>());
                    }
                    self.content.push(t);
                }
            }
        }
    }
    fn codex(&mut self, v: &Value) {
        let kind = v.get("type").and_then(Value::as_str).unwrap_or("");
        let Some(payload) = v.get("payload") else {
            return;
        };

        if kind == "session_meta" {
            if let Some(id) = payload.get("id").and_then(Value::as_str) {
                let id = id.trim();
                if !id.is_empty() {
                    self.session_id = id.to_string();
                }
            }
            if self.cwd.is_none() {
                if let Some(c) = payload.get("cwd").and_then(Value::as_str) {
                    if !c.trim().is_empty() {
                        self.cwd = Some(crate::codex::strip_win_verbatim(c));
                    }
                }
            }
        } else if kind == "response_item" {
            let role = payload.get("role").and_then(Value::as_str).unwrap_or("");
            if role != "user" && role != "assistant" {
                return;
            }
            if let Some(text) = crate::codex::extract_codex_text(payload) {
                let t = text.trim();
                if t.is_empty() {
                    return;
                }
                if role == "user" && crate::codex::is_codex_injected_user_boilerplate(t) {
                    return;
                }
                if role == "user" && self.first_user_prompt.is_none() {
                    self.first_user_prompt = Some(t.chars().take(64).collect::<String>());
                }
                self.content.push(t);
            }
        } else if kind == "event_msg" {
            let ptype = payload.get("type").and_then(Value::as_str).unwrap_or("");
            if ptype == "user_message" {
                if let Some(text) = crate::codex::extract_codex_text(payload) {
                    let t = text.trim();
                    if !t.is_empty() && !crate::codex::is_codex_injected_user_boilerplate(t) {
                        if self.first_user_prompt.is_none() {
                            self.first_user_prompt = Some(t.chars().take(64).collect::<String>());
                        }
                        self.content.push(t);
                    }
                }
            } else if ptype == "agent_message" {
                if let Some(text) = crate::codex::extract_codex_text(payload) {
                    let t = text.trim();
                    if !t.is_empty() {
                        self.content.push(t);
                    }
                }
            } else if ptype == "task_complete" {
                if let Some(msg) = payload
                    .get("last_agent_message")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    self.content.push(msg);
                }
            }
        }
    }

    fn parse(&mut self, line: &[u8], codex: bool) -> bool {
        let keys: &[&[u8]] = if codex {
            &[
                b"session_meta",
                b"role",
                b"user_message",
                b"agent_message",
                b"task_complete",
            ]
        } else {
            &[b"message", b"customTitle", b"cwd", b"sessionId"]
        };
        if line.len() > MAX_JSON_LINE_BYTES {
            return true;
        }
        if !line.contains(&b'"')
            || !keys
                .iter()
                .any(|key| memchr::memmem::find(line, key).is_some())
        {
            return false;
        }
        let Ok(v) = serde_json::from_slice::<Value>(line) else {
            return false;
        };
        if codex {
            self.codex(&v);
        } else {
            self.claude(&v);
        }
        true
    }

    fn advance(&mut self, f: &DiscoveredJsonl) -> std::io::Result<u64> {
        let mut file = File::open(&f.path)?;
        file.seek(SeekFrom::Start(self.offset))?;
        let start = self.offset;
        let mut reader = BufReader::with_capacity(
            128 * 1024,
            file.take((f.file_size as u64).saturating_sub(start)),
        );
        let mut line = std::mem::take(&mut self.pending);
        loop {
            let n = reader.read_until(b'\n', &mut line)?;
            if n == 0 {
                break;
            }
            self.offset += n as u64;
            let complete = line.last() == Some(&b'\n');
            if !self.parse(&line, f.engine == "codex") && !complete {
                self.pending = line;
                break;
            }
            line.clear();
        }
        if self.offset != f.file_size as u64 {
            return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof));
        }
        Ok(self.offset - start)
    }
    fn document(&self, f: &DiscoveredJsonl) -> Option<ExtractedSession> {
        let short_id: String = self.session_id.chars().take(8).collect();
        let content = self.content.clone().finish();
        if f.engine == "codex" && content.is_empty() && self.first_user_prompt.is_none() {
            return None;
        }
        let name = self
            .custom_title
            .clone()
            .or_else(|| self.first_user_prompt.clone())
            .unwrap_or_else(|| {
                if f.engine == "codex" {
                    format!("Codex 会话 {short_id}")
                } else {
                    short_id.clone()
                }
            });
        Some(ExtractedSession {
            session_id: self.session_id.clone(),
            short_id,
            cwd: self.cwd.clone(),
            name,
            content,
            engine: f.engine,
            archived: f.archived,
        })
    }
}

struct ActiveFile {
    file: DiscoveredJsonl,
    cursor: Cursor,
    document: Option<ExtractedSession>,
}

#[derive(Default)]
pub(crate) struct ActiveSessionIndex(Mutex<HashMap<String, Arc<ActiveFile>>>);
impl ActiveSessionIndex {
    pub(crate) fn pending(&self) -> bool {
        self.0.lock().is_ok_and(|s| !s.is_empty())
    }
}

#[derive(Clone)]
struct DiscoveredJsonl {
    path: PathBuf,
    mtime_ts: i64,
    mtime_ns: String,
    file_size: i64,
    engine: &'static str,
    archived: bool,
}

fn collect_project_jsonl_files(projects_dir: &Path, max_days: Option<u32>) -> Vec<DiscoveredJsonl> {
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
            if !f_entry.file_type().is_ok_and(|t| t.is_file()) {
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
            let Ok(meta) = fp.metadata() else {
                continue;
            };
            let (mtime_ts, mtime_ns) = file_mtime_secs_and_ns(&meta);
            if let Some(cut) = cutoff_ts {
                if mtime_ts < cut {
                    continue;
                }
            }
            out.push(DiscoveredJsonl {
                path: fp,
                mtime_ts,
                mtime_ns,
                file_size: meta.len() as i64,
                engine: "claude",
                archived: false,
            });
        }
    }
    out
}

fn collect_codex_jsonl_files(codex_home: &Path, max_days: Option<u32>) -> Vec<DiscoveredJsonl> {
    let cutoff_ts = max_days.map(|d| {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|x| x.as_secs() as i64)
            .unwrap_or(0);
        now - (d as i64) * 86_400
    });

    let mut out = Vec::new();
    for (root, archived) in [
        (codex_home.join("sessions"), false),
        (codex_home.join("archived_sessions"), true),
    ] {
        if !root.is_dir() {
            continue;
        }
        let mut stack = vec![root];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let fp = entry.path();
                let Ok(kind) = entry.file_type() else {
                    continue;
                };
                if kind.is_dir() {
                    stack.push(fp);
                } else if kind.is_file() && fp.extension().and_then(|s| s.to_str()) == Some("jsonl")
                {
                    let Ok(meta) = fp.metadata() else {
                        continue;
                    };
                    let (mtime_ts, mtime_ns) = file_mtime_secs_and_ns(&meta);
                    if let Some(cut) = cutoff_ts {
                        if mtime_ts < cut {
                            continue;
                        }
                    }
                    out.push(DiscoveredJsonl {
                        path: fp,
                        mtime_ts,
                        mtime_ns,
                        file_size: meta.len() as i64,
                        engine: "codex",
                        archived,
                    });
                }
            }
        }
    }
    out
}

// When a quiet file becomes active again, rehydrate its bounded text and seek
// directly to the durable byte watermark. No source prefix is read twice.
fn resume_cursor(db: &Database, key: &str) -> Option<Cursor> {
    db.with_read_conn(|c|{
        let (session_id,cwd,name,offset,z):(String,Option<String>,String,u64,Vec<u8>)=c.query_row(
            "SELECT session_id,cwd,name,file_size,content_zlib FROM session_search_meta m JOIN session_search_content b ON m.rowid=b.doc_id WHERE jsonl_path=?1",
            [key],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))).map_err(|e|e.to_string())?;
        let mut cursor=Cursor{session_id,cwd,offset,first_user_prompt:Some(name),..Default::default()};
        for line in decompress(&z)?.lines(){cursor.content.push(line);}
        Ok(cursor)
    }).ok()
}

fn extract_delta(
    db: &Database,
    f: DiscoveredJsonl,
    key: &str,
    old: Option<&Arc<ActiveFile>>,
    persisted: Option<&(String, i64)>,
) -> Option<ActiveFile> {
    let stem = f.path.file_stem()?.to_str()?.trim();
    if stem.is_empty() || stem.starts_with("agent-") {
        return None;
    }
    let mut cursor = if let Some(prev) =
        old.filter(|p| p.file.file_size < f.file_size && p.file.engine == f.engine)
    {
        prev.cursor.clone()
    } else {
        persisted
            .filter(|(_, size)| old.is_none() && *size < f.file_size)
            .and_then(|_| resume_cursor(db, key))
            .unwrap_or_else(|| Cursor {
                session_id: if f.engine == "codex" {
                    infer_codex_session_id_from_stem(stem)
                } else {
                    stem.to_owned()
                },
                ..Default::default()
            })
    };
    cursor.advance(&f).ok()?;
    let document = cursor.document(&f);
    Some(ActiveFile {
        file: f,
        cursor,
        document,
    })
}

pub fn sync_session_search_index_with_codex(
    db: &Database,
    projects_dir: &Path,
    codex_home: Option<&Path>,
    max_days: Option<u32>,
) -> Result<SessionIndexStats, String> {
    sync_files(db, projects_dir, codex_home, max_days, None)
}

pub(crate) fn update_streams(
    db: &Database,
    paths: HashSet<PathBuf>,
) -> Result<SessionIndexStats, String> {
    let claude = StealthPaths::default_user()?;
    let codex = crate::codex::codex_home_dir();
    sync_files(
        db,
        &claude.projects_dir,
        Some(&codex),
        Some(DEFAULT_SYNC_DAYS),
        Some(paths),
    )
}

fn sync_files(
    db: &Database,
    projects_dir: &Path,
    codex_home: Option<&Path>,
    max_days: Option<u32>,
    delta: Option<HashSet<PathBuf>>,
) -> Result<SessionIndexStats, String> {
    // Serialise manual and watcher syncs without holding any telemetry source locks.
    static INDEX_SYNC: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _sync = INDEX_SYNC.lock().map_err(|e| e.to_string())?;
    migrate(db)?;
    let changed_only = delta.is_some();
    let files = if let Some(mut paths) = delta {
        // A later change in another session must not postpone a quiet file's flush.
        paths.extend(
            db.active_sessions
                .0
                .lock()
                .map_err(|e| e.to_string())?
                .values()
                .map(|v| v.file.path.clone()),
        );
        paths
            .into_iter()
            .filter_map(|path| {
                let meta = path.metadata().ok()?;
                let codex = codex_home.filter(|home| path.starts_with(home));
                if codex.is_none() && path.parent()?.parent()? != projects_dir {
                    return None;
                }
                let (mtime_ts, mtime_ns) = file_mtime_secs_and_ns(&meta);
                Some(DiscoveredJsonl {
                    mtime_ts,
                    mtime_ns,
                    file_size: meta.len() as i64,
                    engine: if codex.is_some() { "codex" } else { "claude" },
                    archived: codex.is_some_and(|h| path.starts_with(h.join("archived_sessions"))),
                    path,
                })
            })
            .collect()
    } else if let Some(ch) = codex_home {
        let (mut claude, codex) = rayon::join(
            || collect_project_jsonl_files(projects_dir, max_days),
            || collect_codex_jsonl_files(ch, max_days),
        );
        claude.extend(codex);
        claude
    } else {
        collect_project_jsonl_files(projects_dir, max_days)
    };
    let existing: HashMap<String, (String, i64)> = db.with_read_conn(|conn| {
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

    let mut seen_paths = HashSet::with_capacity(files.len());
    let mut active = db
        .active_sessions
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .clone();
    let mut pending = Vec::new();
    for f in files {
        let key = normalize_display_path(&f.path.to_string_lossy());
        seen_paths.insert(key.clone());
        if let Some(prev) = active.get(&key) {
            if prev.file.mtime_ns == f.mtime_ns && prev.file.file_size == f.file_size {
                continue;
            }
        } else if existing
            .get(&key)
            .is_some_and(|(ns, size)| ns == &f.mtime_ns && *size == f.file_size)
        {
            continue;
        }
        pending.push((key, f));
    }
    active.retain(|k, v| seen_paths.contains(k) || v.file.path.is_file());
    let parsed: Vec<_> = pending
        .into_par_iter()
        .filter_map(|(k, f)| {
            let doc = extract_delta(db, f, &k, active.get(&k), existing.get(&k))?;
            Some((k, Arc::new(doc)))
        })
        .collect();
    let mut newly_indexed = parsed.iter().filter(|(_, v)| v.document.is_some()).count();
    active.extend(parsed);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let quiet = |v: &ActiveFile| {
        now.saturating_sub(v.file.mtime_ns.parse().unwrap_or_default()) >= 60_000_000_000
    };
    *db.active_sessions.0.lock().map_err(|e| e.to_string())? = active.clone();
    let to_upsert = active
        .par_iter()
        .filter(|(_, v)| quiet(v))
        .filter_map(|(k, v)| {
            let doc = v.document.as_ref()?;
            Some(compress(&doc.content).map(|z| (k, v, doc, z)))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let prune_stale = max_days.is_none();
    let total_indexed = db.with_conn(|conn| {
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        for (key, row, ex, z) in &to_upsert {
            let DiscoveredJsonl{mtime_ts,mtime_ns,file_size,..}=&row.file;
            tx.execute(
                "INSERT INTO session_search_meta
                 (jsonl_path, session_id, short_id, cwd, name, updated_ts, mtime_ns, file_size, engine, archived)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                 ON CONFLICT(jsonl_path) DO UPDATE SET
                    session_id = excluded.session_id,
                    short_id = excluded.short_id,
                    cwd = excluded.cwd,
                    name = excluded.name,
                    updated_ts = excluded.updated_ts,
                    mtime_ns = excluded.mtime_ns,
                    file_size = excluded.file_size,
                    engine = excluded.engine,
                    archived = excluded.archived",
                params![
                    key,
                    ex.session_id,
                    ex.short_id,
                    ex.cwd,
                    ex.name,
                    mtime_ts,
                    mtime_ns,
                    file_size,
                    ex.engine,
                    if ex.archived { 1i64 } else { 0i64 }
                ],
            )
            .map_err(|e| e.to_string())?;
            let row_id: i64 = tx
                .query_row(
                    "SELECT rowid FROM session_search_meta WHERE jsonl_path = ?1",
                    params![key],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            write_document(&tx,row_id,&ex.name,ex.cwd.as_deref().unwrap_or_default(),&ex.content,z)?;
        }

        // Index Orca sessions persisted in ULTE `telemetry_orca_sessions`
        let orca_rows = if changed_only {Vec::new()} else {
            let mut stmt = tx
                .prepare(
                    "SELECT orca_session_id, title, repo_path, worktree_path, prompt,
                            last_assistant_message, cached_excerpt, updated_ts, last_seen_ts,
                            is_worktree_archived
                     FROM telemetry_orca_sessions",
                )
                .map_err(|e| e.to_string())?;
            let mapped = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, String>(5)?,
                        r.get::<_, String>(6)?,
                        r.get::<_, i64>(7)?,
                        r.get::<_, i64>(8)?,
                        r.get::<_, i64>(9)?,
                    ))
                })
                .map_err(|e| e.to_string())?;
            mapped.flatten().collect::<Vec<_>>()
        };
        for (oid, title, repo_path, wt_path, prompt, last_msg, excerpt, updated_ts, last_seen_ts, archived) in orca_rows {
            let key = format!("orca:{oid}");
            seen_paths.insert(key.clone());
            let mut body_parts = Vec::new();
            if !prompt.trim().is_empty() {
                body_parts.push(prompt.trim());
            }
            if !last_msg.trim().is_empty() {
                body_parts.push(last_msg.trim());
            }
            if !excerpt.trim().is_empty() {
                body_parts.push(excerpt.trim());
            }
            let content = body_parts.join("\n");
            let sig_size = content.len() as i64;
            use std::hash::{DefaultHasher,Hash,Hasher};
            let sig_ts = if updated_ts>0 {updated_ts} else {last_seen_ts};
            let mut hash=DefaultHasher::new();
            (&title,&repo_path,&wt_path,&content,updated_ts,archived).hash(&mut hash);
            let sig_ns=hash.finish().to_string();
            if let Some((old_ns, old_size)) = existing.get(&key) {
                if old_ns == &sig_ns && *old_size == sig_size {
                    continue;
                }
            }
            let short_id: String = oid.chars().take(8).collect();
            let cwd = repo_path.or(wt_path);
            tx.execute(
                "INSERT INTO session_search_meta (
                    jsonl_path, session_id, short_id, cwd, name, updated_ts, mtime_ns, file_size, engine, archived
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'orca', ?9)
                 ON CONFLICT(jsonl_path) DO UPDATE SET
                    session_id = excluded.session_id,
                    short_id = excluded.short_id,
                    cwd = excluded.cwd,
                    name = excluded.name,
                    updated_ts = excluded.updated_ts,
                    mtime_ns = excluded.mtime_ns,
                    file_size = excluded.file_size,
                    engine = 'orca',
                    archived = excluded.archived",
                params![key, oid, short_id, cwd, title, sig_ts, sig_ns, sig_size, archived],
            )
            .map_err(|e| e.to_string())?;
            let row_id: i64 = tx
                .query_row(
                    "SELECT rowid FROM session_search_meta WHERE jsonl_path = ?1",
                    params![key],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            write_document(&tx,row_id,&title,cwd.as_deref().unwrap_or_default(),&content,&compress(&content)?)?;
            newly_indexed += 1;
        }
        if prune_stale {
            for old_key in existing.keys() {
                if !seen_paths.contains(old_key) {
                    if let Ok(old_rowid) = tx.query_row(
                        "SELECT rowid FROM session_search_meta WHERE jsonl_path = ?1",
                        params![old_key],
                        |r| r.get::<_, i64>(0),
                    ) {
                        tx.execute("DELETE FROM session_search_content WHERE doc_id=?1",[old_rowid]).map_err(|e|e.to_string())?;
                        tx.execute(
                            "DELETE FROM session_search_fts WHERE rowid = ?1",
                            params![old_rowid],
                        ).map_err(|e|e.to_string())?;
                    }
                    let _ = tx.execute(
                        "DELETE FROM session_search_meta WHERE jsonl_path = ?1",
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

    active.retain(|_, v| !quiet(v));
    let hot_only = active
        .iter()
        .filter(|(k, v)| v.document.is_some() && !existing.contains_key(*k))
        .count();
    *db.active_sessions.0.lock().map_err(|e| e.to_string())? = active;
    Ok(SessionIndexStats {
        total_indexed: total_indexed + hot_only,
        newly_indexed,
    })
}

fn build_snippet(content: &str, name: &str, terms: &[String]) -> String {
    let source = if content.is_empty() { name } else { content };
    let lower = source.to_lowercase();
    let center = terms
        .iter()
        .find_map(|t| lower.find(&t.to_lowercase()))
        .map(|i| lower[..i].chars().count())
        .unwrap_or(0);
    let start = center.saturating_sub(36);
    let mut chars = source.chars().skip(start);
    let mut snippet = String::new();
    if start > 0 {
        snippet.push('…');
    }
    snippet.extend(chars.by_ref().take(130));
    if chars.next().is_some() {
        snippet.push('…');
    }
    snippet.replace('\n', " ")
}

type RawSearchRow = (
    String,
    String,
    String,
    Option<String>,
    String,
    i64,
    String,
    String,
    i64,
);

pub fn search_sessions_at(
    db: &Database,
    paths: &StealthPaths,
    codex_home: Option<&Path>,
    query: &str,
    limit: usize,
    full_history: bool,
    engine_filter: Option<&str>,
) -> Result<SessionSearchResponse, String> {
    let max_days = if full_history {
        None
    } else {
        Some(DEFAULT_SYNC_DAYS)
    };
    let stats =
        sync_session_search_index_with_codex(db, &paths.projects_dir, codex_home, max_days)?;
    let mut result = search_index(
        db,
        query,
        limit,
        engine_filter,
        true,
        SearchToken::default(),
        Some(paths),
    )?;
    result.newly_indexed = stats.newly_indexed;
    Ok(result)
}

const SESSION_WINDOW: usize = 1000;

fn search_index(
    db: &Database,
    query: &str,
    limit: usize,
    engine_filter: Option<&str>,
    deep_body: bool,
    token: SearchToken,
    cli_paths: Option<&StealthPaths>,
) -> Result<SessionSearchResponse, String> {
    let terms: Vec<String> = query
        .split_whitespace()
        .take(5)
        .map(str::to_owned)
        .collect();
    // detail=column stores no positions. Intersect individual trigrams,
    // then confirm contiguous substrings before admitting a hit.
    let mut fts = Vec::new();
    for term in &terms {
        let chars: Vec<_> = term.chars().take(66).collect();
        for gram in chars.windows(3) {
            fts.push(format!(
                "\"{}\"",
                gram.iter().collect::<String>().replace('"', "\"\"")
            ));
        }
    }
    fts.sort_unstable();
    fts.dedup();
    let metadata = fts.is_empty() && !deep_body;
    let sql_engine_only = match engine_filter.map(str::trim) {
        Some("claude" | "claude+agy") => Some("claude"),
        Some("codex") => Some("codex"),
        Some("orca") => Some("orca"),
        _ => None,
    };
    let mut result = SessionSearchResponse {
        search_mode: if metadata {
            "metadata"
        } else if fts.is_empty() {
            "recent"
        } else {
            "fts"
        }
        .into(),
        ..Default::default()
    };
    let active = db
        .active_sessions
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .clone();
    let limit = limit.clamp(1, 60);
    let needles = terms.iter().map(|v| v.to_lowercase()).collect::<Vec<_>>();
    let fold = needles
        .iter()
        .any(|n| n.chars().any(|ch| ch.is_lowercase()));
    let matches = |row: &RawSearchRow| {
        let name = row.4.to_lowercase();
        let cwd = row.3.as_deref().unwrap_or_default().to_lowercase();
        let content: std::borrow::Cow<str> = if fold {
            std::borrow::Cow::Owned(row.6.to_lowercase())
        } else {
            std::borrow::Cow::Borrowed(&row.6)
        };
        needles.iter().all(|needle| {
            name.contains(needle)
                || cwd.contains(needle)
                || (!metadata && content.contains(needle))
                || (needle.chars().count() < 3
                    && (row.0.to_lowercase().contains(needle)
                        || row.1.to_lowercase().contains(needle)))
        })
    };
    let mut raw_hits = db.with_read_conn(|conn| {
        if token.cancelled() {
            return Ok(Vec::new());
        }
        let _guard = token.watch(conn);
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        result.total_indexed = tx
            .query_row("SELECT count(*) FROM session_search_meta", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        if !active.is_empty() {
            let mut exists = tx
                .prepare("SELECT 1 FROM session_search_meta WHERE jsonl_path=?1")
                .map_err(|e| e.to_string())?;
            for (key, row) in &active {
                if row.document.is_some() && !exists.exists([key]).map_err(|e| e.to_string())? {
                    result.total_indexed += 1;
                }
            }
        }
        if terms.is_empty() || engine_filter == Some("agy") || result.total_indexed == 0 {
            return Ok(Vec::new());
        }
        let mut values: Vec<rusqlite::types::Value> = Vec::new();
        let mut conditions = vec!["1".to_string()];
        if !metadata {
            let (ids, truncated) = if fts.is_empty() {
                candidates(
                    &tx,
                    "SELECT rowid FROM session_search_meta WHERE (?1 IS NULL OR engine=?1)
                     ORDER BY updated_ts DESC LIMIT ?2",
                    params![sql_engine_only, SESSION_WINDOW + 1],
                    SESSION_WINDOW,
                )?
            } else {
                candidates(
                    &tx,
                    "SELECT rowid FROM session_search_fts WHERE session_search_fts MATCH ?1
                     ORDER BY rowid DESC LIMIT ?2",
                    params![fts.join(" AND "), FTS_CAP + 1],
                    FTS_CAP,
                )?
            };
            result.truncated = truncated;
            values.push(ids.into());
            conditions.push("m.rowid IN (SELECT value FROM json_each(?1))".into());
        }
        if let Some(engine) = sql_engine_only {
            values.push(engine.to_owned().into());
            conditions.push(format!("m.engine = ?{}", values.len()));
        }
        let sql = format!(
            "SELECT session_id,short_id,jsonl_path,cwd,name,updated_ts,rowid,engine,archived
             FROM session_search_meta m WHERE {} ORDER BY updated_ts DESC",
            conditions.join(" AND ")
        );
        let mut stmt = tx.prepare(&sql).map_err(|e| e.to_string())?;
        let mut body = if metadata {
            None
        } else {
            let q = if compact(&tx) {
                "SELECT content_zlib FROM session_search_content WHERE doc_id=?1"
            } else {
                "SELECT content FROM session_search_fts WHERE rowid=?1"
            };
            Some(tx.prepare(q).map_err(|e| e.to_string())?)
        };
        let rows = stmt
            .query_map(
                rusqlite::params_from_iter(values),
                |r| -> rusqlite::Result<(i64, RawSearchRow)> {
                    Ok((
                        r.get(6)?,
                        (
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                            r.get(5)?,
                            String::new(),
                            r.get(7)?,
                            r.get(8)?,
                        ),
                    ))
                },
            )
            .map_err(|e| e.to_string())?;
        let mut hits = Vec::new();
        for candidate in rows {
            if token.cancelled() {
                break;
            }
            let (id, mut row) = candidate.map_err(|e| e.to_string())?;
            if active.contains_key(&row.2) {
                continue;
            }
            if let Some(body) = body.as_mut() {
                let value = body
                    .query_row([id], |r| r.get::<_, rusqlite::types::Value>(0))
                    .map_err(|e| e.to_string())?;
                row.6 = match value {
                    rusqlite::types::Value::Blob(z) => decompress(&z)?,
                    rusqlite::types::Value::Text(s) => s,
                    _ => String::new(),
                };
            }
            if matches(&row) {
                hits.push(row);
                if hits.len() == limit {
                    break;
                }
            }
        }
        Ok(hits)
    })?;
    if !terms.is_empty() && engine_filter != Some("agy") {
        for (key, a) in &active {
            if token.cancelled() {
                break;
            }
            let Some(doc) = &a.document else { continue };
            if sql_engine_only.is_some_and(|e| e != doc.engine) {
                continue;
            }
            let row = (
                doc.session_id.clone(),
                doc.short_id.clone(),
                key.clone(),
                doc.cwd.clone(),
                doc.name.clone(),
                a.file.mtime_ts,
                if metadata {
                    String::new()
                } else {
                    doc.content.clone()
                },
                doc.engine.into(),
                i64::from(doc.archived),
            );
            if matches(&row) {
                raw_hits.push(row);
            }
        }
        raw_hits.sort_by_key(|r| std::cmp::Reverse(r.5));
        raw_hits.truncate(limit);
    }
    if raw_hits.is_empty() || token.cancelled() {
        return Ok(result);
    }

    let snapshot = if matches!(sql_engine_only, Some("codex") | Some("orca")) {
        None
    } else if let Some(paths) = cli_paths {
        inspect_agent_stealth_state_at(paths)
            .ok()
            .map(|ov| crate::agent_stealth::search_states(&ov))
    } else {
        crate::agent_stealth::search_snapshot()
    };
    let hits = raw_hits
        .into_iter()
        .take_while(|_| !token.cancelled())
        .map(
            |(
                session_id,
                short_id,
                jsonl_path,
                cwd,
                name,
                updated_ts,
                content,
                engine,
                archived,
            )| {
                let card_state = if engine == "codex" || engine == "orca" {
                    if archived != 0 {
                        "hidden".to_string()
                    } else {
                        "visible".to_string()
                    }
                } else if let Some(states) = &snapshot {
                    states
                        .get(&session_id.to_lowercase())
                        .or_else(|| states.get(&short_id.to_lowercase()))
                        .copied()
                        .unwrap_or("deleted")
                        .to_string()
                } else {
                    "visible".to_string()
                };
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
                    engine,
                }
            },
        )
        .collect();

    result.hits = hits;
    Ok(result)
}

pub(crate) fn search_desktop(
    db: &Database,
    query: &str,
    limit: usize,
    engine: Option<&str>,
    deep: bool,
    token: SearchToken,
) -> Result<SessionSearchResponse, String> {
    let result = (|| {
        let mut res = search_index(db, query, limit, engine, deep, token, None)?;
        if !token.cancelled()
            && !matches!(engine, Some("claude" | "codex" | "orca"))
            && !query.trim().is_empty()
        {
            let desktop = db.with_read_conn(|c| Ok(c.query_row(
                "SELECT value IN ('true','1') FROM settings WHERE key='include_agy_desktop_sessions'",
                [], |r| r.get::<_,bool>(0)).unwrap_or(false)))?;
            res.hits.extend(crate::antigravity::search_agy_interactive(
                query, limit, desktop, deep, token,
            ));
            res.hits.sort_by_key(|h| std::cmp::Reverse(h.updated_ts));
            res.hits.truncate(limit);
        }
        crate::archive::decorate_hits(db, &mut res.hits)?;
        Ok(res)
    })();
    if token.cancelled() {
        Ok(SessionSearchResponse {
            cancelled: true,
            ..Default::default()
        })
    } else {
        result
    }
}

pub fn search_claude_sessions_at(
    db: &Database,
    paths: &StealthPaths,
    query: &str,
    limit: usize,
    full_history: bool,
) -> Result<SessionSearchResponse, String> {
    search_sessions_at(db, paths, None, query, limit, full_history, Some("claude"))
}

pub fn search_claude_sessions(
    db: &Database,
    query: &str,
    limit: usize,
    full_history: bool,
    engine_filter: Option<&str>,
) -> Result<SessionSearchResponse, String> {
    let paths = StealthPaths::default_user()?;
    let codex_home = crate::codex::codex_home_dir();
    let mut res = search_sessions_at(
        db,
        &paths,
        Some(&codex_home),
        query,
        limit,
        full_history,
        engine_filter,
    )?;
    let include_agy = !matches!(
        engine_filter.map(str::trim),
        Some("claude") | Some("codex") | Some("orca")
    );
    if include_agy {
        let include_desktop = db
            .get_settings()
            .map(|s| s.include_agy_desktop_sessions)
            .unwrap_or(false);
        let agy_hits = crate::antigravity::search_agy_sessions(query, None, limit, include_desktop);
        if !agy_hits.is_empty() {
            res.hits.extend(agy_hits);
            res.hits.sort_by_key(|h| std::cmp::Reverse(h.updated_ts));
            res.hits.truncate(limit);
        }
    }
    crate::archive::decorate_hits(db, &mut res.hits)?;
    Ok(res)
}

pub fn rebuild_session_search_index(
    db: &Database,
    full_history: bool,
) -> Result<SessionIndexStats, String> {
    let paths = StealthPaths::default_user()?;
    let codex_home = crate::codex::codex_home_dir();
    let max_days = if full_history {
        None
    } else {
        Some(DEFAULT_SYNC_DAYS)
    };
    sync_session_search_index_with_codex(db, &paths.projects_dir, Some(&codex_home), max_days)
}

fn strip_xml_blocks(input: &str, tag: &str) -> String {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut out = input.to_string();
    while let Some(start) = out.find(&open) {
        if let Some(end_rel) = out[start..].find(&close) {
            let end = start + end_rel + close.len();
            out.replace_range(start..end, "");
        } else {
            out.truncate(start);
            break;
        }
    }
    out
}

fn clean_assistant_reply_for_summary(raw: &str, max_chars: usize) -> String {
    let s = strip_xml_blocks(raw, "system-reminder");
    let s = strip_xml_blocks(&s, "antml:thinking");
    let mut in_code_fence = false;
    let mut in_insight_box = false;
    let mut lines: Vec<String> = Vec::new();

    for line in s.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") {
            in_code_fence = !in_code_fence;
            continue;
        }
        if in_code_fence {
            continue;
        }
        if trimmed.contains("★ Insight") {
            in_insight_box = true;
            continue;
        }
        if in_insight_box {
            if trimmed.starts_with("───") || trimmed.ends_with("───`") {
                in_insight_box = false;
            }
            continue;
        }
        if trimmed.is_empty() {
            if lines.last().map(|l| !l.is_empty()).unwrap_or(false) {
                lines.push(String::new());
            }
            continue;
        }
        if trimmed == "---" || trimmed == "***" {
            continue;
        }
        lines.push(trimmed.to_string());
    }

    while lines.last().map(|l| l.is_empty()).unwrap_or(false) {
        lines.pop();
    }

    let joined = lines.join("\n").trim().to_string();
    let count = joined.chars().count();
    if count <= max_chars {
        joined
    } else {
        let mut cut: String = joined.chars().take(max_chars.saturating_sub(1)).collect();
        cut = cut.trim_end().to_string();
        cut.push('…');
        cut
    }
}

fn derive_suggested_focus(summary: &str, session_name: Option<&str>) -> String {
    // Prefer an explicit `result:` headline if present (bg sessions often end with one)
    for line in summary.lines().rev() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed
            .strip_prefix("result:")
            .or_else(|| trimmed.strip_prefix("Result:"))
        {
            let clean = rest.trim().trim_matches('`').trim();
            if !clean.is_empty() {
                return clean.chars().take(72).collect();
            }
        }
    }
    for line in summary.lines() {
        let clean = line
            .trim()
            .trim_start_matches(['#', '-', '*', '•', '>', ' '])
            .replace("**", "")
            .replace('`', "");
        let clean = clean.trim();
        if clean.chars().count() >= 4 {
            let first_sentence = clean
                .split(['。', '！', '？', '\n'])
                .next()
                .unwrap_or(clean)
                .trim();
            let chosen = if first_sentence.chars().count() >= 4 {
                first_sentence
            } else {
                clean
            };
            let truncated: String = chosen.chars().take(72).collect();
            return truncated;
        }
    }
    session_name
        .map(|s| s.trim().chars().take(72).collect())
        .unwrap_or_default()
}

type TranscriptMatch = (PathBuf, Option<String>, Option<String>, Option<String>);

fn find_transcript_for_session(
    paths: &StealthPaths,
    session_id: Option<&str>,
    job_id: Option<&str>,
) -> Option<TranscriptMatch> {
    let mut resolved_sid = session_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let mut resolved_name: Option<String> = None;
    let mut resolved_cwd: Option<String> = None;

    let safe_job_id = job_id.map(str::trim).filter(|s| {
        !s.is_empty()
            && s.len() <= 80
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    });

    if let Some(jid) = safe_job_id {
        for base in [&paths.jobs_dir, &paths.vault_dir] {
            let st_path = base.join(jid).join("state.json");
            if let Ok(raw) = fs::read_to_string(&st_path) {
                if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                    if resolved_sid.is_none() {
                        resolved_sid = v
                            .get("sessionId")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string);
                    }
                    if resolved_name.is_none() {
                        resolved_name = v
                            .get("name")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string);
                    }
                    if resolved_cwd.is_none() {
                        resolved_cwd = v
                            .get("cwd")
                            .and_then(Value::as_str)
                            .map(normalize_display_path);
                    }
                }
            }
        }
    }

    let target_sid_lower = resolved_sid.as_deref().map(str::to_lowercase);
    let target_job_lower = safe_job_id.map(str::to_lowercase);

    let mut candidates: Vec<(PathBuf, i64)> = Vec::new();
    let Ok(proj_dirs) = fs::read_dir(&paths.projects_dir) else {
        return None;
    };
    for p_entry in proj_dirs.flatten() {
        let p_dir = p_entry.path();
        if !p_dir.is_dir() {
            continue;
        }
        let Ok(files) = fs::read_dir(&p_dir) else {
            continue;
        };
        for f_entry in files.flatten() {
            let fp = f_entry.path();
            if fp.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            let stem_lower = fp
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or_default()
                .to_lowercase();
            let matched = target_sid_lower
                .as_deref()
                .map(|sid| stem_lower == sid || stem_lower.starts_with(sid))
                .unwrap_or(false)
                || target_job_lower
                    .as_deref()
                    .map(|jid| stem_lower.starts_with(jid))
                    .unwrap_or(false);
            if matched {
                let mtime = f_entry
                    .metadata()
                    .ok()
                    .map(|m| file_mtime_secs_and_ns(&m).0)
                    .unwrap_or(0);
                candidates.push((fp, mtime));
            }
        }
    }
    candidates.sort_by_key(|a| std::cmp::Reverse(a.1));
    let best = candidates.into_iter().next()?.0;
    if resolved_sid.is_none() {
        resolved_sid = best
            .file_stem()
            .and_then(|s| s.to_str())
            .map(str::to_string);
    }
    Some((best, resolved_sid, resolved_name, resolved_cwd))
}

/// Zero-token local summary extractor: reads the session's `.jsonl` transcript directly
/// and distills the final non-empty assistant response into a progress entry draft + focus line.
pub fn extract_session_summary_at(
    paths: &StealthPaths,
    session_id: Option<&str>,
    job_id: Option<&str>,
    max_chars: usize,
) -> Result<SessionSummaryExtract, String> {
    let Some((jsonl_path, resolved_sid, mut session_name, mut project_path)) =
        find_transcript_for_session(paths, session_id, job_id)
    else {
        return Err("未找到该会话对应的本地记录 (.jsonl)".to_string());
    };

    let mut file = File::open(&jsonl_path).map_err(|e| format!("读取会话记录失败: {e}"))?;
    let file_len = file.metadata().map(|m| m.len()).unwrap_or(0);

    let mut last_assistant_text: Option<String> = None;
    let mut last_assistant_at: Option<String> = None;

    // Fast path: scan progressive tail windows (64KB -> 256KB -> 1MB) from EOF in reverse
    // to locate the last assistant reply in <1ms without parsing multi-MB JSONL from byte 0.
    let tail_windows: [u64; 3] = [64 * 1024, 256 * 1024, 1024 * 1024];
    for &win in &tail_windows {
        let start = file_len.saturating_sub(win);
        if file.seek(SeekFrom::Start(start)).is_ok() {
            let mut buf = Vec::with_capacity((file_len - start) as usize);
            if file.read_to_end(&mut buf).is_ok() {
                let text = String::from_utf8_lossy(&buf);
                let mut lines: Vec<&str> = text.lines().collect();
                if start > 0 && !lines.is_empty() {
                    lines.remove(0); // drop potentially truncated first line
                }
                for raw_line in lines.into_iter().rev() {
                    let trimmed = raw_line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    // Cheap pre-filter before full JSON DOM parse
                    let maybe_assistant = trimmed.contains("\"assistant\"");
                    let maybe_title =
                        session_name.is_none() && trimmed.contains("\"custom-title\"");
                    let maybe_cwd = project_path.is_none() && trimmed.contains("\"cwd\"");
                    if !maybe_assistant && !maybe_title && !maybe_cwd {
                        continue;
                    }
                    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                        continue;
                    };
                    if project_path.is_none() {
                        if let Some(cwd) = val.get("cwd").and_then(Value::as_str) {
                            if !cwd.trim().is_empty() {
                                project_path = Some(normalize_display_path(cwd));
                            }
                        }
                    }
                    let typ = val.get("type").and_then(Value::as_str).unwrap_or_default();
                    if typ == "custom-title" && session_name.is_none() {
                        if let Some(t) = val.get("customTitle").and_then(Value::as_str) {
                            if !t.trim().is_empty() {
                                session_name = Some(t.trim().to_string());
                            }
                        }
                    } else if typ == "assistant" && last_assistant_text.is_none() {
                        if let Some(msg) = val.get("message") {
                            if let Some(raw_text) = extract_message_text(msg) {
                                let cleaned =
                                    clean_assistant_reply_for_summary(&raw_text, max_chars);
                                if !cleaned.is_empty() {
                                    last_assistant_text = Some(cleaned);
                                    last_assistant_at = val
                                        .get("timestamp")
                                        .and_then(Value::as_str)
                                        .map(str::to_string);
                                }
                            }
                        }
                    }
                    if last_assistant_text.is_some() && project_path.is_some() {
                        break;
                    }
                }
            }
        }
        if last_assistant_text.is_some() || start == 0 {
            break;
        }
    }

    // Fallback for extreme transcripts where the last assistant message is >1MB before EOF
    if last_assistant_text.is_none() && file_len > 1024 * 1024 {
        let _ = file.seek(SeekFrom::Start(0));
        let reader = BufReader::new(file);
        for line_res in reader.lines() {
            let Ok(line) = line_res else { continue };
            let trimmed = line.trim();
            if !trimmed.contains("\"assistant\"") && !trimmed.contains("\"custom-title\"") {
                continue;
            }
            let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            if project_path.is_none() {
                if let Some(cwd) = val.get("cwd").and_then(Value::as_str) {
                    if !cwd.trim().is_empty() {
                        project_path = Some(normalize_display_path(cwd));
                    }
                }
            }
            let typ = val.get("type").and_then(Value::as_str).unwrap_or_default();
            if typ == "custom-title" {
                if let Some(t) = val.get("customTitle").and_then(Value::as_str) {
                    if !t.trim().is_empty() {
                        session_name = Some(t.trim().to_string());
                    }
                }
                continue;
            }
            if typ == "assistant" {
                if let Some(msg) = val.get("message") {
                    if let Some(raw_text) = extract_message_text(msg) {
                        let cleaned = clean_assistant_reply_for_summary(&raw_text, max_chars);
                        if !cleaned.is_empty() {
                            last_assistant_text = Some(cleaned);
                            last_assistant_at = val
                                .get("timestamp")
                                .and_then(Value::as_str)
                                .map(str::to_string);
                        }
                    }
                }
            }
        }
    }

    let summary = last_assistant_text.ok_or_else(|| "该会话尚无有效的助手回复内容".to_string())?;
    let suggested_focus = derive_suggested_focus(&summary, session_name.as_deref());

    Ok(SessionSummaryExtract {
        session_id: resolved_sid,
        job_id: job_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        project_path,
        session_name,
        summary,
        suggested_focus,
        assistant_message_at: last_assistant_at,
        transcript_path: Some(normalize_display_path(&jsonl_path.to_string_lossy())),
    })
}

pub fn extract_session_summary(
    session_id: Option<&str>,
    job_id: Option<&str>,
) -> Result<SessionSummaryExtract, String> {
    let paths = StealthPaths::default_user()?;
    extract_session_summary_at(&paths, session_id, job_id, 650)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn desktop_metadata_uses_only_read_connection_and_never_syncs() {
        let tmp = tempdir().unwrap();
        let db = Database::open(&tmp.path().join("search.db")).unwrap();
        let run =
            |q| search_desktop(&db, q, 20, Some("claude"), false, Default::default()).unwrap();
        assert!(run("项").hits.is_empty());
        db.with_conn(|c| {
            c.execute_batch("DROP TABLE session_search_fts;
                INSERT INTO session_search_meta VALUES ('missing.jsonl','test-id','test','demo','项目',1,'0',0,'claude',0)")
                .unwrap();
            // The write mutex is held and the body table does not exist.
            for q in ["项", "项目", "id", "de"] {
                let r = run(q);
                assert_eq!(r.newly_indexed, 0);
                assert_eq!(r.search_mode, "metadata");
                assert_eq!(r.hits.len(), 1);
            }
            Ok(())
        }).unwrap();
        let stale = SearchToken::start(Some("stealth"), false);
        SearchToken::start(Some("stealth"), false);
        assert!(
            search_desktop(&db, "项目", 20, Some("claude"), false, stale)
                .unwrap()
                .cancelled
        );
    }

    #[test]
    fn desktop_limits_bodies_and_fts_before_fetching_snippets() {
        let db = Database::open_in_memory().unwrap();
        db.with_conn(|c| {
            c.execute_batch(&format!("WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<={FTS_CAP})
                INSERT INTO session_search_meta SELECT x,x,x,'demo','title',x,'0',0,'codex',0 FROM n;
                INSERT INTO session_search_fts(rowid,name,cwd,content)
                    SELECT rowid,name,cwd,CASE WHEN rowid=1 THEN 'const 越界' ELSE 'const 正文' END FROM session_search_meta;"))
                .unwrap();
            for id in 1..=FTS_CAP+1 {
                let z=compress(if id==1{"const 越界"}else{"const 正文"})?;
                c.execute("INSERT INTO session_search_content VALUES (?1,?2)",params![id,z]).unwrap();
            }
            Ok(())
        }).unwrap();
        let run =
            |q, deep| search_desktop(&db, q, 10, Some("codex"), deep, Default::default()).unwrap();
        assert!(run("正文", false).hits.is_empty());
        let recent = run("正文", true);
        assert_eq!(recent.search_mode, "recent");
        assert!(recent.truncated);
        assert_eq!(recent.hits.len(), 10);
        assert!(run("越界", true).hits.is_empty());
        let fts = run("const", false);
        assert!(fts.truncated);
        assert_eq!(fts.hits[0].updated_ts, FTS_CAP as i64 + 1);
        assert!(run("const 越界", false).hits.is_empty());
    }

    #[test]
    fn incremental_index_and_cjk_search_work_with_card_states() {
        let dir = tempdir().unwrap();
        let claude_dir = dir.path().join(".claude");
        let paths = StealthPaths::from_claude_dir(&claude_dir);
        let proj = paths.projects_dir.join("E--code-Alpha");
        fs::create_dir_all(&proj).unwrap();
        fs::create_dir_all(paths.jobs_dir.join("1111aaaa")).unwrap();
        fs::create_dir_all(&paths.sessions_dir).unwrap();
        fs::write(
            paths.jobs_dir.join("1111aaaa").join("state.json"),
            r#"{"state":"blocked","name":"新租赁台账设计","cwd":"E:\\code\\Alpha","sessionId":"1111aaaa-0000-4000-8000-000000000001"}"#,
        )
        .unwrap();
        // Provide a live PID session marker so effective job state stays "blocked" (dead PIDs downgrade to "stopped" -> "visible")
        let pid = std::process::id();
        fs::write(
            paths.sessions_dir.join(format!("{pid}.json")),
            format!(
                r#"{{"pid":{pid},"jobId":"1111aaaa","sessionId":"1111aaaa-0000-4000-8000-000000000001","cwd":"E:\\code\\Alpha"}}"#
            ),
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

    #[test]
    fn extract_session_summary_cleans_reminders_code_and_derives_focus() {
        let dir = tempdir().unwrap();
        let claude_dir = dir.path().join(".claude");
        let paths = StealthPaths::from_claude_dir(&claude_dir);
        let proj = paths.projects_dir.join("E--code-Demo");
        fs::create_dir_all(&proj).unwrap();
        fs::create_dir_all(paths.jobs_dir.join("abcd1234")).unwrap();
        fs::write(
            paths.jobs_dir.join("abcd1234").join("state.json"),
            r#"{"state":"done","name":"缓存命中率优化","cwd":"E:\\code\\Demo","sessionId":"abcd1234-0000-4000-8000-000000000099"}"#,
        )
        .unwrap();
        fs::write(
            proj.join("abcd1234-0000-4000-8000-000000000099.jsonl"),
            concat!(
                r#"{"type":"assistant","timestamp":"2026-12-02T10:00:00Z","message":{"content":[{"type":"tool_use","name":"Read"}]}}"#,
                "\n",
                r#"{"type":"assistant","timestamp":"2026-12-02T10:05:00Z","message":{"content":[{"type":"text","text":"<system-reminder>noise</system-reminder>\n已完成缓存命中率统计模块修复：\n- 对齐了 cc-switch 成本字段\n```rust\nlet x = 1;\n```\nresult: 已完成缓存命中率修复并通过 24 项测试"}]}}"#,
                "\n"
            ),
        )
        .unwrap();

        let extracted = extract_session_summary_at(&paths, None, Some("abcd1234"), 600).unwrap();
        assert_eq!(
            extracted.session_id.as_deref(),
            Some("abcd1234-0000-4000-8000-000000000099")
        );
        assert!(!extracted.summary.contains("noise"));
        assert!(!extracted.summary.contains("let x = 1"));
        assert!(extracted.summary.contains("对齐了 cc-switch 成本字段"));
        assert_eq!(
            extracted.suggested_focus,
            "已完成缓存命中率修复并通过 24 项测试"
        );

        // Regression for P1 #4: path traversal job_id must never read outside jobs/vault
        assert!(extract_session_summary_at(&paths, None, Some("..\\..\\secret"), 600).is_err());
    }

    #[test]
    fn fts5_search_uses_virtual_table_index_and_handles_short_terms() {
        let db = Database::open_in_memory().unwrap();
        let plan: Vec<String> = db
            .with_conn(|conn| {
                let mut stmt = conn
                    .prepare(
                        "EXPLAIN QUERY PLAN
                         SELECT m.session_id FROM session_search_fts f
                         INNER JOIN session_search_meta m ON m.rowid = f.rowid
                         WHERE session_search_fts MATCH '\"融资费用\"'
                         ORDER BY m.updated_ts DESC LIMIT 20",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map([], |r| r.get::<_, String>(3))
                    .map_err(|e| e.to_string())?;
                Ok(rows.flatten().collect())
            })
            .unwrap();
        let joined = plan.join(" | ");
        assert!(
            joined.contains("VIRTUAL TABLE INDEX"),
            "expected FTS5 index usage, got plan: {joined}"
        );
    }
    #[test]
    fn stream_250_mib_only_reads_appended_bytes() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("stream.jsonl");
        let mut w = std::io::BufWriter::new(File::create(&path).unwrap());
        let mut block = vec![b'x'; 128 * 1024];
        block[0] = b'{';
        *block.last_mut().unwrap() = b'\n';
        for _ in 0..2000 {
            w.write_all(&block).unwrap();
        }
        w.flush().unwrap();
        let mut f = DiscoveredJsonl {
            path,
            mtime_ts: 0,
            mtime_ns: String::new(),
            file_size: 250 * 1024 * 1024,
            engine: "claude",
            archived: false,
        };
        let mut cursor = Cursor::default();
        let t = std::time::Instant::now();
        assert_eq!(cursor.advance(&f).unwrap(), 250 * 1024 * 1024);
        let cold = t.elapsed();
        let mut read = 0;
        let t = std::time::Instant::now();
        for piece in [
            r#"{"type":"user","message":{"content":"流式"#,
            "搜索完成\"}}\n",
        ] {
            w.write_all(piece.as_bytes()).unwrap();
            w.flush().unwrap();
            f.file_size += piece.len() as i64;
            let n = cursor.advance(&f).unwrap();
            assert_eq!(n, piece.len() as u64);
            read += n;
        }
        assert!(cursor
            .document(&f)
            .unwrap()
            .content
            .contains("流式搜索完成"));
        println!(
            "PERF JSONL initial={cold:?} append={:?} new_bytes={read} reread=0",
            t.elapsed()
        );
    }

    #[test]
    fn hot_search_no_writes_then_flush_and_verify_exact_trigrams() {
        let dir = tempdir().unwrap();
        let projects = dir.path().join("projects");
        let p = projects.join("demo");
        fs::create_dir_all(&p).unwrap();
        let path = p.join("entry.jsonl");
        let db = Database::open_in_memory().unwrap();
        let sync = || sync_session_search_index_with_codex(&db, &projects, None, None).unwrap();
        let search = |q| {
            search_desktop(&db, q, 10, Some("claude"), true, Default::default())
                .unwrap()
                .hits
        };
        let changes = || db.with_conn(|c| Ok(c.total_changes())).unwrap();
        let initial = changes();
        let mut w = File::create(&path).unwrap();
        w.write_all(
            concat!(
                r#"{"type":"user","message":{"content":"融资费用 ABC BCD"}}"#,
                "\n"
            )
            .as_bytes(),
        )
        .unwrap();
        sync();
        assert_eq!(search("融资费用").len(), 1);
        w.write_all(
            concat!(
                r#"{"type":"assistant","message":{"content":"Delta Search"}}"#,
                "\n"
            )
            .as_bytes(),
        )
        .unwrap();
        sync();
        assert_eq!(changes(), initial);
        assert_eq!(search("费用 Delta").len(), 1);
        w.set_modified(SystemTime::now() - std::time::Duration::from_secs(61))
            .unwrap();
        drop(w);
        sync();
        assert!(!db.active_sessions.pending());
        assert_eq!(search("费用 delta").len(), 1);
        assert_eq!(search("融资费用").len(), 1);
        assert!(search("abcd").is_empty());
        assert_eq!(search("BCD").len(), 1);
        let after = changes();
        sync();
        assert_eq!(changes(), after);
        let mut w = fs::OpenOptions::new().append(true).open(path).unwrap();
        w.write_all(
            concat!(
                r#"{"type":"assistant","message":{"content":"second flush"}}"#,
                "\n"
            )
            .as_bytes(),
        )
        .unwrap();
        sync();
        assert_eq!(search("delta").len(), 1);
        assert_eq!(search("second").len(), 1);
        w.set_modified(SystemTime::now() - std::time::Duration::from_secs(61))
            .unwrap();
        drop(w);
        sync();
        assert_eq!(search("second").len(), 1);
    }

    #[test]
    fn compact_migration_keeps_old_content_and_shrinks_repeated_text() {
        let db = Database::open_in_memory().unwrap();
        let text = "中英文混合 Search text ".repeat(1800);
        let pages = || {
            db.with_conn(|c|c.query_row("SELECT (page_count-freelist_count)*page_size FROM pragma_page_count,pragma_freelist_count,pragma_page_size",[],|r|r.get::<_,i64>(0)).map_err(|e|e.to_string())).unwrap()
        };
        let base = db
            .with_conn(|c| {
                c.execute_batch("DROP TABLE session_search_fts;DROP TABLE session_search_content;")
                    .unwrap();
                Ok(())
            })
            .map(|_| pages())
            .unwrap();
        db.with_conn(|c|{
            c.execute_batch("UPDATE session_search_info SET value='v2-64k-codex';
                CREATE VIRTUAL TABLE session_search_fts USING fts5(name,cwd,content,tokenize='trigram');").unwrap();
            for n in 1..=12{
                c.execute("INSERT INTO session_search_meta VALUES(?1,?1,?1,'','legacy',0,'0',0,'claude',0)",[n]).unwrap();
                c.execute("INSERT INTO session_search_fts(rowid,name,cwd,content) VALUES(?1,'legacy','',?2)",params![n,text]).unwrap();
            }
            Ok(())
        }).unwrap();
        let old = pages();
        migrate(&db).unwrap();
        let new = pages();
        println!("PERF FTS synthetic bytes {} -> {}", old - base, new - base);
        assert!(new < old);
        assert_eq!(
            search_desktop(
                &db,
                "中英文混合 search",
                10,
                Some("claude"),
                false,
                Default::default()
            )
            .unwrap()
            .hits
            .len(),
            10
        );
    }
}
