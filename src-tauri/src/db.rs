use crate::models::{
    normalize_display_path, path_key, AddShowcaseMilestoneInput, AiConfigPreset, AiPresetPayload,
    AppSettings, BackupPayload, BookmarkRecord, ChangeItem, ChangeKind, ChangeStatus,
    CompanionCliConfig, CreateChangeItemInput, FloatingBallPosition, GlobalChangeItem,
    IgnoredDirectory, LifecycleStage, NextChange, Priority, ProgressEntry, ProjectKind,
    ProjectRecord, ProjectSkillProvenance, RetroArchiveRecord, RetroFlagItem, RunbookCommand,
    SaveAiPresetInput, SaveRetroArchiveInput, ScanRoot, ShowcaseMilestoneRecord,
    ShowcaseOverrideRecord, UpdateChangeItemInput, UpdateProjectInput, UpsertBookmarkInput,
    UpsertShowcaseOverrideInput, WindowGeometry,
};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use uuid::Uuid;

fn normalize_fb_max_items(n: u32) -> u32 {
    match n {
        0 => 0,
        1..=20 => n,
        _ => 10,
    }
}

#[derive(Clone)]
pub struct Database {
    conn: Arc<Mutex<Connection>>,
    pub(crate) active_sessions: Arc<crate::session_search::ActiveSessionIndex>,
    /// Dedicated concurrent read-only WAL connection for file-backed DBs so UI reads
    /// never block behind background index/token/cache write transactions.
    read_conn: Option<Arc<Mutex<Connection>>>,
    /// Parent directory of file-backed SQLite DB (AppData root), `None` for in-memory test DBs.
    data_dir: Option<PathBuf>,
    /// True only for `open_in_memory()` test databases so host-OS session discovery stays isolated.
    is_in_memory: bool,
}

#[derive(Debug, Clone, Default)]
pub struct ProjectCounts {
    pub open_changes: u32,
    pub in_progress_changes: u32,
    pub high_priority_changes: u32,
    pub progress_entries: u32,
}

pub type AssetUsageCacheMap = HashMap<(String, String), AssetUsageCacheRow>;

#[derive(Debug, Clone, Default)]
pub struct AssetUsageCacheRow {
    pub asset_kind: String,
    pub asset_id: String,
    pub invoke_count: u64,
    pub mention_count: u64,
    pub session_count: u64,
    pub last_used_at: Option<String>,
    pub scanned_at: String,
}

#[derive(Debug, Clone, Default)]
pub struct AssetTrashRow {
    pub id: String,
    pub asset_kind: String,
    pub asset_id: String,
    pub display_name: String,
    pub category: Option<String>,
    pub original_path: Option<String>,
    pub trash_path: Option<String>,
    pub cc_switch_row_json: Option<String>,
    pub engine_configs_json: Option<String>,
    pub size_bytes: u64,
    pub deleted_at: String,
}

pub type ProjectStringListMap = HashMap<String, Vec<String>>;
pub type PeriodDoneAndProgressMaps = (ProjectStringListMap, ProjectStringListMap);

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenCacheStats {
    pub range_entry_count: u64,
    pub range_bytes: u64,
    pub legacy_entry_count: u64,
    pub legacy_bytes: u64,
}

pub(crate) fn migrate_column(conn: &Connection, sql: &str) -> Result<(), String> {
    match conn.execute(sql, []) {
        Ok(_) => Ok(()),
        Err(rusqlite::Error::SqliteFailure(_, Some(msg)))
            if msg.starts_with("duplicate column name:") => Ok(()),
        Err(e) => Err(format!("迁移失败 {sql}: {e}")),
    }
}

impl Database {
    /// Preview commands must not initialize or migrate a user's database.
    pub fn open_read_only(db_path: &Path) -> Result<Self, String> {
        let conn = Connection::open_with_flags(db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| e.to_string())?;
        conn.execute_batch("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;")
            .map_err(|e| e.to_string())?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            active_sessions: Default::default(),
            read_conn: None,
            data_dir: db_path.parent().map(Path::to_path_buf),
            is_in_memory: false,
        })
    }

    pub fn open(db_path: &Path) -> Result<Self, String> {
        let data_dir = db_path.parent().map(|p| p.to_path_buf());
        if let Some(parent) = &data_dir {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建数据目录失败: {e}"))?;
        }
        let conn = Connection::open(db_path).map_err(|e| format!("打开数据库失败: {e}"))?;
        let mut db = Self {
            conn: Arc::new(Mutex::new(conn)),
            active_sessions: Default::default(),
            read_conn: None,
            data_dir,
            is_in_memory: false,
        };
        db.init_schema()?;
        // Open concurrent read-only WAL connection after schema + WAL mode are initialized
        if let Ok(rconn) = Connection::open_with_flags(
            db_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) {
            let _ = rconn.execute_batch(
                "PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000; PRAGMA mmap_size = 67108864;",
            );
            db.read_conn = Some(Arc::new(Mutex::new(rconn)));
        }
        Ok(db)
    }

    fn lock_read(&self) -> Result<std::sync::MutexGuard<'_, Connection>, String> {
        if let Some(ref rc) = self.read_conn {
            rc.lock().map_err(|e| e.to_string())
        } else {
            self.conn.lock().map_err(|e| e.to_string())
        }
    }

    pub(crate) fn with_conn<T, F>(&self, f: F) -> Result<T, String>
    where
        F: FnOnce(&mut Connection) -> Result<T, String>,
    {
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| "获取数据库锁失败".to_string())?;
        f(&mut conn)
    }

    pub(crate) fn with_read_conn<T, F>(&self, f: F) -> Result<T, String>
    where
        F: FnOnce(&Connection) -> Result<T, String>,
    {
        let conn = self.lock_read()?;
        f(&conn)
    }

    /// Open an isolated in-memory SQLite database initialized with the full schema (for tests).
    pub fn open_in_memory() -> Result<Self, String> {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        let db = Self {
            conn: Arc::new(Mutex::new(conn)),
            active_sessions: Default::default(),
            read_conn: None,
            data_dir: None,
            is_in_memory: true,
        };
        db.init_schema()?;
        Ok(db)
    }

    pub fn showcase_covers_dir(&self) -> Option<PathBuf> {
        self.data_dir.as_ref().map(|d| d.join("showcase-covers"))
    }

    pub(crate) fn is_in_memory(&self) -> bool {
        self.is_in_memory
    }

    // data_version is connection-relative. Always sample on the shared writer.
    fn data_version(&self) -> Result<i64, String> {
        self.with_conn(|conn| {
            conn.query_row("PRAGMA data_version", [], |row| row.get(0))
                .map_err(|e| e.to_string())
        })
    }

    pub(crate) fn checkpoint_wal_passive_or_truncate(&self) -> Result<(), String> {
        self.with_conn(|conn| {
            conn.execute_batch("PRAGMA optimize").map_err(|e| e.to_string())?;
            let (busy, pages, done): (i64, i64, i64) = conn
                .query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })
                .map_err(|e| e.to_string())?;
            if busy == 0 && pages == done && pages > 0 {
                // Don't stall interactive writers behind a concurrent long-lived reader.
                conn.busy_timeout(std::time::Duration::ZERO).map_err(|e| e.to_string())?;
                let result = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)");
                conn.busy_timeout(std::time::Duration::from_secs(5)).map_err(|e| e.to_string())?;
                result.map_err(|e| e.to_string())?;
            }
            Ok(())
        })
    }

    pub(crate) fn start_maintenance(&self, app: tauri::AppHandle) {
        use tauri::{Emitter, Manager};
        let db = self.clone();
        let mut version = db.data_version().ok();
        let _ = std::thread::Builder::new().name("db-maintenance".into()).spawn(move || {
            let mut last_checkpoint = std::time::Instant::now();
            loop {
                std::thread::sleep(std::time::Duration::from_secs(15));
                if let Ok(next) = db.data_version() {
                    if version.is_some_and(|prev| prev != next) {
                        if let Some(main) = app.get_webview_window("main").filter(|w| w.is_visible().unwrap_or(false)) {
                            let _ = main.emit("db-external-changed", ());
                            version = Some(next);
                        }
                    } else {
                        version = Some(next);
                    }
                }
                if last_checkpoint.elapsed().as_secs() >= 600 {
                    let _ = db.checkpoint_wal_passive_or_truncate();
                    last_checkpoint = std::time::Instant::now();
                }
            }
        });
    }

    fn init_schema(&self) -> Result<(), String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Configure busy_timeout BEFORE journal_mode = WAL or any DDL so concurrent GUI/CLI
        // startup never fails immediately with SQLITE_BUSY. Also retry transient SQLITE_BUSY
        // during simultaneous DELETE -> WAL mode transition (where SQLite rejects simultaneous
        // SHARED -> EXCLUSIVE lock upgrades without waiting for busy_timeout).
        conn.busy_timeout(std::time::Duration::from_secs(5))
            .map_err(|e| format!("设置数据库超时失败: {e}"))?;
        let mut last_err = String::new();
        for attempt in 0..8u64 {
            match Self::init_schema_on(&mut conn) {
                Ok(()) => return Ok(()),
                Err(e) if e.contains("database is locked") || e.contains("database table is locked") => {
                    last_err = e;
                    std::thread::sleep(std::time::Duration::from_millis(25 * (attempt + 1)));
                }
                Err(e) => return Err(e),
            }
        }
        Err(last_err)
    }

    fn init_schema_on(conn: &mut Connection) -> Result<(), String> {
        conn.execute_batch(
            r#"
            PRAGMA busy_timeout = 5000;
            PRAGMA foreign_keys = ON;
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA journal_size_limit = 8388608;
            PRAGMA mmap_size = 67108864;
            PRAGMA temp_store = MEMORY;
            PRAGMA cache_size = -16000;

            CREATE TABLE IF NOT EXISTS showcase_cli_cache (
                id INTEGER PRIMARY KEY, fingerprint TEXT NOT NULL, updated INTEGER NOT NULL, payload TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS showcase_probe_cache (
                project_id TEXT PRIMARY KEY,
                head_sha TEXT NOT NULL,
                manifest_mtime TEXT NOT NULL,
                payload TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS scan_roots (
                id TEXT PRIMARY KEY,
                path TEXT NOT NULL,
                path_key TEXT NOT NULL UNIQUE,
                enabled INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS ignored_directories (
                id TEXT PRIMARY KEY,
                path TEXT NOT NULL,
                path_key TEXT NOT NULL UNIQUE,
                reason TEXT,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS projects (
                id TEXT PRIMARY KEY,
                path TEXT NOT NULL,
                path_key TEXT NOT NULL UNIQUE,
                folder_name TEXT NOT NULL,
                display_name TEXT,
                stage TEXT NOT NULL DEFAULT 'inbox',
                current_focus TEXT NOT NULL DEFAULT '',
                tags_json TEXT NOT NULL DEFAULT '[]',
                is_manual INTEGER NOT NULL DEFAULT 0,
                is_missing INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS progress_entries (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                content TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_progress_project ON progress_entries(project_id, created_at DESC);

            CREATE TABLE IF NOT EXISTS change_items (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                title TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                kind TEXT NOT NULL DEFAULT 'polish',
                priority TEXT NOT NULL DEFAULT 'medium',
                status TEXT NOT NULL DEFAULT 'open',
                tags_json TEXT NOT NULL DEFAULT '[]',
                sort_order INTEGER,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                completed_at TEXT,
                FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_changes_project ON change_items(project_id, status);
            CREATE INDEX IF NOT EXISTS idx_changes_done_completed ON change_items(status, completed_at DESC);
            CREATE INDEX IF NOT EXISTS idx_progress_created ON progress_entries(created_at DESC);

            CREATE TABLE IF NOT EXISTS agy_archived_sessions (
                session_id TEXT PRIMARY KEY, cwd TEXT, archived_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS orca_archived_sessions (
                session_id TEXT PRIMARY KEY, worktree_path TEXT, archived_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS session_read_watermarks (
                job_id TEXT PRIMARY KEY,
                seen_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS skill_custom_tags (
                skill_name TEXT PRIMARY KEY,
                tags_json TEXT NOT NULL DEFAULT '[]',
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS asset_category_overrides (
                asset_kind TEXT NOT NULL,
                asset_id TEXT NOT NULL,
                category TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (asset_kind, asset_id)
            );

            CREATE TABLE IF NOT EXISTS asset_custom_tags (
                asset_kind TEXT NOT NULL,
                asset_id TEXT NOT NULL,
                tags_json TEXT NOT NULL DEFAULT '[]',
                updated_at TEXT NOT NULL,
                PRIMARY KEY (asset_kind, asset_id)
            );

            CREATE TABLE IF NOT EXISTS asset_usage_cache (
                asset_kind TEXT NOT NULL,
                asset_id TEXT NOT NULL,
                invoke_count INTEGER NOT NULL DEFAULT 0,
                mention_count INTEGER NOT NULL DEFAULT 0,
                session_count INTEGER NOT NULL DEFAULT 0,
                last_used_at TEXT,
                scanned_at TEXT NOT NULL,
                PRIMARY KEY (asset_kind, asset_id)
            );

            CREATE TABLE IF NOT EXISTS asset_trash (
                id TEXT PRIMARY KEY,
                asset_kind TEXT NOT NULL,
                asset_id TEXT NOT NULL,
                display_name TEXT NOT NULL,
                category TEXT,
                original_path TEXT,
                trash_path TEXT,
                cc_switch_row_json TEXT,
                engine_configs_json TEXT,
                size_bytes INTEGER NOT NULL DEFAULT 0,
                deleted_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS project_skill_provenance (
                project_key TEXT NOT NULL,
                skill_name TEXT NOT NULL,
                source_kind TEXT NOT NULL,
                source_ref TEXT NOT NULL,
                write_scope TEXT NOT NULL,
                source_mtime INTEGER,
                installed_at TEXT NOT NULL,
                PRIMARY KEY (project_key, skill_name)
            );

            CREATE TABLE IF NOT EXISTS ai_config_presets (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                payload_json TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS agy_session_meta (
                conversation_id TEXT PRIMARY KEY,
                pinned INTEGER NOT NULL DEFAULT 0,
                note TEXT,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS git_graph_cache (
                path_key TEXT PRIMARY KEY,
                fingerprint TEXT NOT NULL,
                payload_json TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS project_probe_snapshots (
                project_id TEXT PRIMARY KEY,
                payload_json TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS retro_archives (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                start_date TEXT NOT NULL,
                end_date TEXT NOT NULL,
                mode TEXT NOT NULL DEFAULT 'workload',
                markdown TEXT NOT NULL DEFAULT '',
                flags_json TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_retro_archives_created
                ON retro_archives(created_at DESC);

            CREATE TABLE IF NOT EXISTS showcase_overrides (
                item_key TEXT PRIMARY KEY,
                item_kind TEXT NOT NULL,
                inclusion TEXT NOT NULL DEFAULT 'auto',
                is_flagship INTEGER NOT NULL DEFAULT 0,
                category TEXT,
                pitch TEXT,
                highlights_json TEXT NOT NULL DEFAULT '[]',
                cover_image TEXT,
                display_name_override TEXT,
                group_override TEXT,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS showcase_milestones (
                id TEXT PRIMARY KEY,
                item_key TEXT NOT NULL,
                date TEXT NOT NULL,
                version TEXT,
                title TEXT NOT NULL,
                detail TEXT,
                created_at TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_showcase_milestones_key_date
                ON showcase_milestones(item_key, date DESC);

            CREATE TABLE IF NOT EXISTS bookmarks (
                id TEXT PRIMARY KEY,
                entity_kind TEXT NOT NULL,
                entity_key TEXT NOT NULL,
                engine TEXT,
                raw_id TEXT,
                title_snapshot TEXT NOT NULL DEFAULT '',
                subtitle_snapshot TEXT,
                project_id TEXT,
                project_name TEXT,
                project_path TEXT,
                source_updated_at TEXT,
                note TEXT,
                tags_json TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                UNIQUE(entity_kind, entity_key)
            );

            CREATE INDEX IF NOT EXISTS idx_bookmarks_kind_updated
                ON bookmarks(entity_kind, updated_at DESC);
            "#,
        )
        .map_err(|e| format!("初始化数据库结构失败: {e}"))?;

        // Idempotent column migrations for v3 Delivery Readiness fields
        let migrations = [
            "ALTER TABLE projects ADD COLUMN last_reviewed_commit TEXT",
            "ALTER TABLE projects ADD COLUMN last_reviewed_at TEXT",
            "ALTER TABLE projects ADD COLUMN skip_github_check INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE projects ADD COLUMN skip_version_check INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE projects ADD COLUMN skip_review_check INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE projects ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE projects ADD COLUMN commands_json TEXT NOT NULL DEFAULT '[]'",
            "ALTER TABLE projects ADD COLUMN project_kind TEXT",
            "ALTER TABLE projects ADD COLUMN priority TEXT NOT NULL DEFAULT 'medium'",
            "ALTER TABLE projects ADD COLUMN group_name TEXT",
            "ALTER TABLE projects ADD COLUMN is_hidden INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE projects ADD COLUMN sort_order INTEGER",
            "ALTER TABLE projects ADD COLUMN last_init_checked_commit TEXT",
            "ALTER TABLE projects ADD COLUMN last_init_checked_at TEXT",
            "ALTER TABLE projects ADD COLUMN preferred_ai_engine TEXT",
            "ALTER TABLE projects ADD COLUMN companion_cli TEXT",
            "ALTER TABLE projects ADD COLUMN value_tier TEXT",
            "ALTER TABLE change_items ADD COLUMN sort_order INTEGER",
        ];
        for sql in migrations {
            migrate_column(conn, sql)?;
        }
        // Idempotent stage consolidation: 6 stages -> 4 stages (inbox / active / standby / archived)
        conn.execute("UPDATE projects SET stage = 'inbox' WHERE stage = 'idea'", []).map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE projects SET stage = 'standby' WHERE stage IN ('maintained', 'paused')",
            [],
        ).map_err(|e| e.to_string())?;
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_projects_pinned_updated ON projects(is_pinned DESC, updated_at DESC)",
            [],
        ).map_err(|e| e.to_string())?;
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_changes_status_order ON change_items(status, sort_order, updated_at DESC)",
            [],
        ).map_err(|e| e.to_string())?;
        Self::backfill_change_item_sort_order(conn)?;
        crate::session_search::init_session_search_schema(conn)?;
        conn.execute("CREATE INDEX IF NOT EXISTS idx_session_archive_lookup ON session_search_meta(engine, session_id)", []).map_err(|e|e.to_string())?;
        crate::telemetry::init_telemetry_schema(conn)?;
        Ok(())
    }

    /// One-time idempotent backfill: freeze legacy ordering (status -> priority -> updated_at DESC)
    /// into `sort_order` for any existing rows whose `sort_order IS NULL`, so upgrading never
    /// unexpectedly flips any project's current "next" item.
    fn backfill_change_item_sort_order(conn: &mut Connection) -> Result<(), String> {
        let missing_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM change_items WHERE sort_order IS NULL",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if missing_count == 0 {
            return Ok(());
        }
        let rows: Vec<(String, String)> = {
            let mut stmt = conn
                .prepare(
                    "SELECT project_id, id
                     FROM change_items
                     ORDER BY
                        project_id ASC,
                        CASE status WHEN 'in_progress' THEN 0 WHEN 'open' THEN 1 WHEN 'done' THEN 2 ELSE 3 END,
                        CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,
                        updated_at DESC,
                        id ASC",
                )
                .map_err(|e| e.to_string())?;
            let mapped = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map_err(|e| e.to_string())?;
            mapped.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
        };
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let mut last_project = String::new();
        let mut order: i64 = 0;
        for (proj_id, id) in rows {
            if proj_id != last_project {
                last_project = proj_id;
                order = 0;
            }
            tx.execute(
                "UPDATE change_items SET sort_order = ?1 WHERE id = ?2 AND sort_order IS NULL",
                params![order, id],
            )
            .map_err(|e| e.to_string())?;
            order += 1;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn seed_default_scan_root_if_empty(&self, default_path: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM scan_roots", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        if count == 0 && Path::new(default_path).is_dir() {
            let norm = normalize_display_path(default_path);
            let now = Utc::now().to_rfc3339();
            conn.execute(
                "INSERT OR IGNORE INTO scan_roots (id, path, path_key, enabled, created_at) VALUES (?1, ?2, ?3, 1, ?4)",
                params![Uuid::new_v4().to_string(), norm, path_key(default_path), now],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub fn list_scan_roots(&self) -> Result<Vec<ScanRoot>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        Self::list_scan_roots_on(&conn)
    }

    fn list_scan_roots_on(conn: &Connection) -> Result<Vec<ScanRoot>, String> {
        let mut stmt = conn
            .prepare("SELECT id, path, enabled, created_at FROM scan_roots ORDER BY created_at ASC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok(ScanRoot {
                    id: row.get(0)?,
                    path: row.get(1)?,
                    enabled: row.get::<_, i64>(2)? != 0,
                    created_at: row.get(3)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn add_scan_root(&self, raw_path: &str) -> Result<ScanRoot, String> {
        let norm = normalize_display_path(raw_path);
        if norm.is_empty() {
            return Err("路径不能为空".to_string());
        }
        let key = path_key(&norm);
        let now = Utc::now().to_rfc3339();
        let id = Uuid::new_v4().to_string();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO scan_roots (id, path, path_key, enabled, created_at) VALUES (?1, ?2, ?3, 1, ?4)
             ON CONFLICT(path_key) DO UPDATE SET path = excluded.path, enabled = 1",
            params![id, norm, key, now],
        )
        .map_err(|e| format!("添加扫描根目录失败: {e}"))?;

        conn.query_row(
            "SELECT id, path, enabled, created_at FROM scan_roots WHERE path_key = ?1",
            params![key],
            |row| {
                Ok(ScanRoot {
                    id: row.get(0)?,
                    path: row.get(1)?,
                    enabled: row.get::<_, i64>(2)? != 0,
                    created_at: row.get(3)?,
                })
            },
        )
        .map_err(|e| e.to_string())
    }

    pub fn toggle_scan_root(&self, id: &str, enabled: bool) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE scan_roots SET enabled = ?1 WHERE id = ?2",
            params![if enabled { 1 } else { 0 }, id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn delete_scan_root(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM scan_roots WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn list_ignored_directories(&self) -> Result<Vec<IgnoredDirectory>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        Self::list_ignored_directories_on(&conn)
    }

    fn list_ignored_directories_on(conn: &Connection) -> Result<Vec<IgnoredDirectory>, String> {
        let mut stmt = conn
            .prepare("SELECT id, path, reason, created_at FROM ignored_directories ORDER BY created_at DESC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok(IgnoredDirectory {
                    id: row.get(0)?,
                    path: row.get(1)?,
                    reason: row.get(2)?,
                    created_at: row.get(3)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn ignore_project(&self, project_id: &str, reason: Option<String>) -> Result<(), String> {
        self.ignore_checked(project_id, reason, None)
    }

    pub(crate) fn ignore_checked(
        &self,
        project_id: &str,
        reason: Option<String>,
        expected: Option<&ProjectRecord>,
    ) -> Result<(), String> {
        let mut writer = self.conn.lock().map_err(|e| e.to_string())?;
        let conn = writer.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        if let Some(project) = expected {
            let safe: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM projects WHERE id = ?1 AND path = ?2 AND updated_at = ?3
                 AND NOT EXISTS(SELECT 1 FROM change_items WHERE project_id = ?1)
                 AND NOT EXISTS(SELECT 1 FROM progress_entries WHERE project_id = ?1))",
                params![project_id, project.path, project.updated_at], |row| row.get(0),
            ).map_err(|e| e.to_string())?;
            if !safe {
                return Err("项目记录已变化，请重新检测".into());
            }
        }
        let proj_path: Option<String> = conn
            .query_row(
                "SELECT path FROM projects WHERE id = ?1",
                params![project_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some(p) = proj_path else {
            return Err("项目不存在".to_string());
        };
        let norm = normalize_display_path(&p);
        let key = path_key(&norm);
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO ignored_directories (id, path, path_key, reason, created_at) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(path_key) DO UPDATE SET reason = excluded.reason",
            params![Uuid::new_v4().to_string(), norm, key, reason, now],
        )
        .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM projects WHERE id = ?1", params![project_id])
            .map_err(|e| e.to_string())?;
        let _ = conn.execute(
            "DELETE FROM bookmarks WHERE entity_kind = 'project' AND entity_key = ?1",
            params![project_id],
        );
        let _ = conn.execute("DELETE FROM telemetry_git_commits WHERE project_id = ?1", params![project_id]);
        let _ = conn.execute("DELETE FROM telemetry_git_heads WHERE project_id = ?1", params![project_id]);
        conn.commit().map_err(|e| e.to_string())?;
        crate::telemetry::bump_telemetry_epoch();
        Ok(())
    }

    pub fn unignore_directory(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM ignored_directories WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn unignore_path(&self, raw_path: &str) -> Result<(), String> {
        let key = path_key(raw_path);
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM ignored_directories WHERE path_key = ?1",
            params![key],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    const PROJECT_SELECT: &'static str =
        "SELECT id, path, folder_name, display_name, stage, current_focus, tags_json, is_manual, is_missing,
                is_pinned, last_reviewed_commit, last_reviewed_at, skip_github_check, skip_version_check, skip_review_check,
                commands_json, created_at, updated_at, project_kind, priority, group_name, is_hidden,
                last_init_checked_commit, last_init_checked_at, sort_order, preferred_ai_engine, companion_cli, value_tier
         FROM projects";

    pub fn list_projects(&self) -> Result<Vec<ProjectRecord>, String> {
        let conn = self.lock_read()?;
        Self::list_projects_on(&conn)
    }

    pub(crate) fn list_projects_on(conn: &Connection) -> Result<Vec<ProjectRecord>, String> {
        let sql = format!("{} ORDER BY is_pinned DESC, updated_at DESC", Self::PROJECT_SELECT);
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], Self::row_to_project)
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn get_project(&self, id: &str) -> Result<Option<ProjectRecord>, String> {
        let conn = self.lock_read()?;
        Self::get_project_on(&conn, id)
    }

    fn get_project_on(conn: &Connection, id: &str) -> Result<Option<ProjectRecord>, String> {
        let sql = format!("{} WHERE id = ?1", Self::PROJECT_SELECT);
        conn.query_row(&sql, params![id], Self::row_to_project)
            .optional()
            .map_err(|e| e.to_string())
    }

    fn row_to_project(row: &rusqlite::Row<'_>) -> rusqlite::Result<ProjectRecord> {
        let stage_str: String = row.get(4)?;
        let tags_json: String = row.get(6)?;
        let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
        let commands_json: String = row.get(15)?;
        let custom_commands: Vec<RunbookCommand> =
            serde_json::from_str(&commands_json).unwrap_or_default();
        let kind_str: Option<String> = row.get(18)?;
        let priority_str: Option<String> = row.get(19)?;
        let group_name: Option<String> = row.get(20)?;
        let is_hidden = row.get::<_, i64>(21).unwrap_or(0) != 0;
        Ok(ProjectRecord {
            id: row.get(0)?,
            path: row.get(1)?,
            folder_name: row.get(2)?,
            display_name: row.get(3)?,
            stage: LifecycleStage::from_str(&stage_str),
            project_kind: kind_str.as_deref().and_then(ProjectKind::from_str),
            priority: priority_str
                .as_deref()
                .map(Priority::from_str)
                .unwrap_or(Priority::Medium),
            group_name: group_name.filter(|s| !s.trim().is_empty()),
            current_focus: row.get(5)?,
            tags,
            is_manual: row.get::<_, i64>(7)? != 0,
            is_missing: row.get::<_, i64>(8)? != 0,
            is_pinned: row.get::<_, i64>(9)? != 0,
            is_hidden,
            sort_order: row.get(24)?,
            last_reviewed_commit: row.get(10)?,
            last_reviewed_at: row.get(11)?,
            last_init_checked_commit: row.get(22)?,
            last_init_checked_at: row.get(23)?,
            skip_github_check: row.get::<_, i64>(12)? != 0,
            skip_version_check: row.get::<_, i64>(13)? != 0,
            skip_review_check: row.get::<_, i64>(14)? != 0,
            custom_commands,
            preferred_ai_engine: row
                .get::<_, Option<String>>(25)
                .unwrap_or(None)
                .filter(|s| matches!(s.as_str(), "claude" | "agy" | "t3" | "codex")),
            companion_cli: row
                .get::<_, Option<String>>(26)
                .unwrap_or(None)
                .and_then(|raw| serde_json::from_str::<CompanionCliConfig>(&raw).ok())
                .filter(|c| !c.command.trim().is_empty()),
            value_tier: row
                .get::<_, Option<String>>(27)
                .unwrap_or(None)
                .and_then(|raw| crate::models::normalize_value_tier(&raw)),
            created_at: row.get(16)?,
            updated_at: row.get(17)?,
        })
    }

    pub fn upsert_discovered_project(&self, raw_path: &str, is_manual: bool) -> Result<ProjectRecord, String> {
        let norm = normalize_display_path(raw_path);
        let key = path_key(&norm);
        let folder_name = Path::new(&norm)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&norm)
            .to_string();
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;

        // If user manually adds an ignored directory, remove it from ignore list
        if is_manual {
            conn.execute(
                "DELETE FROM ignored_directories WHERE path_key = ?1",
                params![key],
            )
            .map_err(|e| e.to_string())?;
        }

        let sql = format!("{} WHERE path_key = ?1", Self::PROJECT_SELECT);
        let existing: Option<ProjectRecord> = conn
            .query_row(&sql, params![key], Self::row_to_project)
            .optional()
            .map_err(|e| e.to_string())?;

        if let Some(mut proj) = existing {
            let need_missing_clear = proj.is_missing;
            let need_manual_upgrade = is_manual && !proj.is_manual;
            if need_missing_clear || need_manual_upgrade || proj.path != norm {
                let new_manual = proj.is_manual || is_manual;
                conn.execute(
                    "UPDATE projects SET path = ?1, folder_name = ?2, is_manual = ?3, is_missing = 0, updated_at = ?4 WHERE id = ?5",
                    params![norm, folder_name, if new_manual { 1 } else { 0 }, now, proj.id],
                )
                .map_err(|e| e.to_string())?;
                proj.path = norm;
                proj.folder_name = folder_name;
                proj.is_manual = new_manual;
                proj.is_missing = false;
                proj.updated_at = now;
            }
            return Ok(proj);
        }

        let id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO projects (id, path, path_key, folder_name, display_name, stage, current_focus, tags_json, is_manual, is_missing, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, NULL, 'inbox', '', '[]', ?5, 0, ?6, ?6)",
            params![id, norm, key, folder_name, if is_manual { 1 } else { 0 }, now],
        )
        .map_err(|e| format!("保存项目失败: {e}"))?;

        Ok(ProjectRecord {
            id,
            path: norm,
            folder_name,
            display_name: None,
            stage: LifecycleStage::Inbox,
            project_kind: None,
            priority: Priority::Medium,
            group_name: None,
            current_focus: String::new(),
            tags: Vec::new(),
            is_manual,
            is_missing: false,
            is_pinned: false,
            is_hidden: false,
            sort_order: None,
            last_reviewed_commit: None,
            last_reviewed_at: None,
            last_init_checked_commit: None,
            last_init_checked_at: None,
            skip_github_check: false,
            skip_version_check: false,
            skip_review_check: false,
            custom_commands: Vec::new(),
            preferred_ai_engine: None,
            companion_cli: None,
            value_tier: None,
            created_at: now.clone(),
            updated_at: now,
        })
    }

    /// Upsert discovered projects with explicit initial stage for newly inserted records.
    /// Existing projects keep their current stage; only missing/path-case drift is refreshed.
    /// Returns only the newly inserted `ProjectRecord`s so callers can surface undoable toasts.
    pub fn upsert_discovered_projects_with_stage(
        &self,
        items: &[(String, LifecycleStage)],
    ) -> Result<Vec<ProjectRecord>, String> {
        if items.is_empty() {
            return Ok(Vec::new());
        }
        let now = Utc::now().to_rfc3339();
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let mut newly_inserted: Vec<ProjectRecord> = Vec::new();
        {
            let mut select_stmt = tx
                .prepare("SELECT id, path, is_missing FROM projects WHERE path_key = ?1")
                .map_err(|e| e.to_string())?;
            let mut update_stmt = tx
                .prepare("UPDATE projects SET path = ?1, folder_name = ?2, is_missing = 0, updated_at = ?3 WHERE id = ?4")
                .map_err(|e| e.to_string())?;
            let mut insert_stmt = tx
                .prepare(
                    "INSERT INTO projects (id, path, path_key, folder_name, display_name, stage, current_focus, tags_json, is_manual, is_missing, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, NULL, ?5, '', '[]', 0, 0, ?6, ?6)",
                )
                .map_err(|e| e.to_string())?;

            for (raw_path, initial_stage) in items {
                let norm = normalize_display_path(raw_path);
                let key = path_key(&norm);
                let folder_name = Path::new(&norm)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(&norm)
                    .to_string();
                let existing: Option<(String, String, i64)> = select_stmt
                    .query_row(params![&key], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                    .optional()
                    .map_err(|e| e.to_string())?;
                if let Some((id, old_path, old_missing)) = existing {
                    if old_missing != 0 || old_path != norm {
                        update_stmt
                            .execute(params![norm, folder_name, now, id])
                            .map_err(|e| e.to_string())?;
                    }
                } else {
                    let id = Uuid::new_v4().to_string();
                    insert_stmt
                        .execute(params![
                            &id,
                            &norm,
                            &key,
                            &folder_name,
                            initial_stage.as_str(),
                            &now
                        ])
                        .map_err(|e| format!("保存项目失败: {e}"))?;
                    newly_inserted.push(ProjectRecord {
                        id,
                        path: norm,
                        folder_name,
                        display_name: None,
                        stage: initial_stage.clone(),
                        project_kind: None,
                        priority: Priority::Medium,
                        group_name: None,
                        current_focus: String::new(),
                        tags: Vec::new(),
                        is_manual: false,
                        is_missing: false,
                        is_pinned: false,
                        is_hidden: false,
                        sort_order: None,
                        last_reviewed_commit: None,
                        last_reviewed_at: None,
                        last_init_checked_commit: None,
                        last_init_checked_at: None,
                        skip_github_check: false,
                        skip_version_check: false,
                        skip_review_check: false,
                        custom_commands: Vec::new(),
                        preferred_ai_engine: None,
                        companion_cli: None,
                        value_tier: None,
                        created_at: now.clone(),
                        updated_at: now.clone(),
                    });
                }
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(newly_inserted)
    }

    pub fn set_project_missing(&self, id: &str, is_missing: bool) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE projects SET is_missing = ?1 WHERE id = ?2",
            params![if is_missing { 1 } else { 0 }, id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn relocate_project(&self, id: &str, new_raw_path: &str) -> Result<ProjectRecord, String> {
        let norm = normalize_display_path(new_raw_path);
        if !Path::new(&norm).is_dir() {
            return Err("目标目录不存在".to_string());
        }
        let key = path_key(&norm);
        let folder_name = Path::new(&norm)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&norm)
            .to_string();
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;

        // Check conflict with another project
        let conflict: Option<String> = conn
            .query_row(
                "SELECT id FROM projects WHERE path_key = ?1 AND id != ?2",
                params![key, id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if conflict.is_some() {
            return Err("该路径已被另一个项目记录占用".to_string());
        }

        conn.execute(
            "UPDATE projects SET path = ?1, path_key = ?2, folder_name = ?3, is_missing = 0, updated_at = ?4 WHERE id = ?5",
            params![norm, key, folder_name, now, id],
        )
        .map_err(|e| e.to_string())?;

        drop(conn);
        crate::telemetry::bump_telemetry_epoch();
        self.get_project(id)?
            .ok_or_else(|| "项目不存在".to_string())
    }

    pub fn update_project(&self, input: UpdateProjectInput) -> Result<ProjectRecord, String> {
        // A concurrent visibility pull must not be undone by an unrelated metadata edit.
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let mut proj = Self::get_project_on(&tx, &input.id)?
            .ok_or_else(|| "项目不存在".to_string())?;

        let previous = (proj.stage.clone(), proj.is_hidden);
        if let Some(dn) = input.display_name {
            let trimmed = dn.trim().to_string();
            proj.display_name = if trimmed.is_empty() { None } else { Some(trimmed) };
        }
        if let Some(stage) = input.stage {
            proj.stage = stage;
        }
        if let Some(kind) = input.project_kind {
            proj.project_kind = Some(kind);
        }
        if let Some(priority) = input.priority {
            proj.priority = priority;
        }
        if let Some(group) = input.group_name {
            let trimmed = group.trim().to_string();
            proj.group_name = if trimmed.is_empty() { None } else { Some(trimmed) };
        }
        if let Some(focus) = input.current_focus {
            proj.current_focus = focus.trim().to_string();
        }
        if let Some(tags) = input.tags {
            let mut clean: Vec<String> = tags
                .into_iter()
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty())
                .collect();
            clean.sort();
            clean.dedup();
            proj.tags = clean;
        }
        if let Some(v) = input.is_pinned {
            proj.is_pinned = v;
        }
        if let Some(v) = input.is_hidden {
            proj.is_hidden = v;
        }
        if let Some(v) = input.skip_github_check {
            proj.skip_github_check = v;
        }
        if let Some(v) = input.skip_version_check {
            proj.skip_version_check = v;
        }
        if let Some(v) = input.skip_review_check {
            proj.skip_review_check = v;
        }
        if let Some(cmds) = input.custom_commands {
            proj.custom_commands = cmds
                .into_iter()
                .filter(|c| !c.command.trim().is_empty())
                .map(|mut c| {
                    if c.id.trim().is_empty() {
                        c.id = Uuid::new_v4().to_string();
                    }
                    c.label = if c.label.trim().is_empty() {
                        c.command.trim().to_string()
                    } else {
                        c.label.trim().to_string()
                    };
                    c.command = c.command.trim().to_string();
                    c.source = "custom".to_string();
                    c
                })
                .collect();
        }
        if let Some(engine_raw) = input.preferred_ai_engine {
            let trimmed = engine_raw.trim().to_lowercase();
            proj.preferred_ai_engine = match trimmed.as_str() {
                "claude" => Some("claude".to_string()),
                "agy" => Some("agy".to_string()),
                "t3" => Some("t3".to_string()),
                "codex" => Some("codex".to_string()),
                _ => None,
            };
        }
        proj.updated_at = Utc::now().to_rfc3339();
        let tags_json = serde_json::to_string(&proj.tags).unwrap_or_else(|_| "[]".to_string());
        let commands_json =
            serde_json::to_string(&proj.custom_commands).unwrap_or_else(|_| "[]".to_string());

        tx.execute(
            "UPDATE projects
             SET display_name = ?1, stage = ?2, current_focus = ?3, tags_json = ?4, is_pinned = ?5,
                 skip_github_check = ?6, skip_version_check = ?7, skip_review_check = ?8, commands_json = ?9,
                 project_kind = ?10, priority = ?11, group_name = ?12, is_hidden = ?13, updated_at = ?14,
                 preferred_ai_engine = ?15
             WHERE id = ?16",
            params![
                proj.display_name,
                proj.stage.as_str(),
                proj.current_focus,
                tags_json,
                if proj.is_pinned { 1 } else { 0 },
                if proj.skip_github_check { 1 } else { 0 },
                if proj.skip_version_check { 1 } else { 0 },
                if proj.skip_review_check { 1 } else { 0 },
                commands_json,
                proj.project_kind.map(|k| k.as_str()),
                proj.priority.as_str(),
                proj.group_name,
                if proj.is_hidden { 1 } else { 0 },
                proj.updated_at,
                proj.preferred_ai_engine,
                proj.id
            ],
        )
        .map_err(|e| e.to_string())?;
        if previous.0 != proj.stage || previous.1 != proj.is_hidden {
            crate::orca::queue_stage_change(&tx, &proj.id)?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        crate::telemetry::bump_telemetry_epoch();
        Ok(proj)
    }

    pub fn set_project_companion_cli(
        &self,
        id: &str,
        cli: Option<CompanionCliConfig>,
    ) -> Result<ProjectRecord, String> {
        let mut proj = self
            .get_project(id)?
            .ok_or_else(|| format!("项目不存在: {id}"))?;
        let cleaned = cli.and_then(|mut c| {
            c.command = c.command.trim().to_string();
            if c.command.is_empty() {
                return None;
            }
            c.install_command = c
                .install_command
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            c.skill_name = c
                .skill_name
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            c.version_args = c
                .version_args
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            Some(c)
        });
        let cli_json = cleaned
            .as_ref()
            .and_then(|c| serde_json::to_string(c).ok());
        proj.companion_cli = cleaned;
        proj.updated_at = Utc::now().to_rfc3339();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE projects SET companion_cli = ?1, updated_at = ?2 WHERE id = ?3",
            params![cli_json, proj.updated_at, proj.id],
        )
        .map_err(|e| e.to_string())?;
        Ok(proj)
    }

    pub fn set_project_value_tier(
        &self,
        id: &str,
        value_tier: Option<String>,
    ) -> Result<ProjectRecord, String> {
        let mut proj = self
            .get_project(id)?
            .ok_or_else(|| format!("项目不存在: {id}"))?;
        let cleaned = value_tier.and_then(|raw| crate::models::normalize_value_tier(&raw));
        proj.value_tier = cleaned.clone();
        proj.updated_at = Utc::now().to_rfc3339();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE projects SET value_tier = ?1, updated_at = ?2 WHERE id = ?3",
            params![cleaned, proj.updated_at, proj.id],
        )
        .map_err(|e| e.to_string())?;
        crate::telemetry::bump_telemetry_epoch();
        Ok(proj)
    }

    /// Aggregate all-time change item status counts and progress entry counts per project
    /// in two indexed queries (used by the multi-lens ranking engine).
    #[allow(clippy::type_complexity)]
    pub fn list_project_lifetime_activity_totals(
        &self,
    ) -> Result<HashMap<String, (u32, u32, u32, u32, u32, u32)>, String> {
        let conn = self.lock_read()?;
        // (done, open, in_progress, dropped, high_open, total_progress)
        let mut out: HashMap<String, (u32, u32, u32, u32, u32, u32)> = HashMap::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT project_id,
                            SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END),
                            SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END),
                            SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END),
                            SUM(CASE WHEN status = 'dropped' THEN 1 ELSE 0 END),
                            SUM(CASE WHEN status IN ('open', 'in_progress') AND priority = 'high' THEN 1 ELSE 0 END)
                     FROM change_items
                     GROUP BY project_id",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1).unwrap_or(0).max(0) as u32,
                        r.get::<_, i64>(2).unwrap_or(0).max(0) as u32,
                        r.get::<_, i64>(3).unwrap_or(0).max(0) as u32,
                        r.get::<_, i64>(4).unwrap_or(0).max(0) as u32,
                        r.get::<_, i64>(5).unwrap_or(0).max(0) as u32,
                    ))
                })
                .map_err(|e| e.to_string())?;
            for row in rows.flatten() {
                out.insert(row.0, (row.1, row.2, row.3, row.4, row.5, 0));
            }
        }
        {
            let mut stmt = conn
                .prepare("SELECT project_id, COUNT(*) FROM progress_entries GROUP BY project_id")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1).unwrap_or(0).max(0) as u32,
                    ))
                })
                .map_err(|e| e.to_string())?;
            for row in rows.flatten() {
                let entry = out.entry(row.0).or_insert((0, 0, 0, 0, 0, 0));
                entry.5 = row.1;
            }
        }
        Ok(out)
    }

    pub fn batch_update_project_hidden(
        &self,
        ids: &[String],
        is_hidden: bool,
    ) -> Result<u32, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let now = Utc::now().to_rfc3339();
        let val = if is_hidden { 1 } else { 0 };
        let mut updated = 0u32;
        for id in ids {
            let n = tx
                .execute(
                    "UPDATE projects SET is_hidden = ?1, updated_at = ?2 WHERE id = ?3 AND is_hidden <> ?1",
                    params![val, now, id],
                )
                .map_err(|e| e.to_string())?;
            if n > 0 {
                crate::orca::queue_stage_change(&tx, id)?;
                updated += 1;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        crate::telemetry::bump_telemetry_epoch();
        Ok(updated)
    }

    pub fn set_project_kind(&self, id: &str, kind: ProjectKind) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE projects SET project_kind = ?1 WHERE id = ?2",
            params![kind.as_str(), id],
        )
        .map_err(|e| e.to_string())?;
        crate::telemetry::bump_telemetry_epoch();
        Ok(())
    }

    pub fn batch_update_project_priority(
        &self,
        ids: &[String],
        priority: Priority,
    ) -> Result<u32, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let now = Utc::now().to_rfc3339();
        let mut updated = 0u32;
        for id in ids {
            let n = tx
                .execute(
                    "UPDATE projects SET priority = ?1, updated_at = ?2 WHERE id = ?3",
                    params![priority.as_str(), now, id],
                )
                .map_err(|e| e.to_string())?;
            updated += n as u32;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(updated)
    }

    pub fn batch_update_project_group(
        &self,
        ids: &[String],
        group_name: Option<&str>,
    ) -> Result<u32, String> {
        let clean = group_name
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let now = Utc::now().to_rfc3339();
        let mut updated = 0u32;
        for id in ids {
            let n = tx
                .execute(
                    "UPDATE projects SET group_name = ?1, updated_at = ?2 WHERE id = ?3",
                    params![clean, now, id],
                )
                .map_err(|e| e.to_string())?;
            updated += n as u32;
        }
        tx.commit().map_err(|e| e.to_string())?;
        crate::telemetry::bump_telemetry_epoch();
        Ok(updated)
    }

    pub fn rename_project_group(&self, old_name: &str, new_name: &str) -> Result<u32, String> {
        let old_trimmed = old_name.trim();
        if old_trimmed.is_empty() {
            return Err("原分组名称不能为空".to_string());
        }
        let clean_new = {
            let t = new_name.trim();
            if t.is_empty() {
                None
            } else {
                Some(t.to_string())
            }
        };
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let n = conn
            .execute(
                "UPDATE projects SET group_name = ?1, updated_at = ?2 WHERE group_name = ?3",
                params![clean_new, now, old_trimmed],
            )
            .map_err(|e| e.to_string())?;
        crate::telemetry::bump_telemetry_epoch();
        Ok(n as u32)
    }

    pub fn mark_project_reviewed(
        &self,
        id: &str,
        commit_sha: &str,
    ) -> Result<ProjectRecord, String> {
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE projects SET last_reviewed_commit = ?1, last_reviewed_at = ?2, updated_at = ?2 WHERE id = ?3",
            params![commit_sha, now, id],
        )
        .map_err(|e| e.to_string())?;
        drop(conn);
        crate::telemetry::bump_telemetry_epoch();
        self.get_project(id)?
            .ok_or_else(|| "项目不存在".to_string())
    }

    pub fn mark_project_init_checked(
        &self,
        id: &str,
        commit_sha: &str,
    ) -> Result<ProjectRecord, String> {
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE projects SET last_init_checked_commit = ?1, last_init_checked_at = ?2, updated_at = ?2 WHERE id = ?3",
            params![commit_sha, now, id],
        )
        .map_err(|e| e.to_string())?;
        drop(conn);
        crate::telemetry::bump_telemetry_epoch();
        self.get_project(id)?
            .ok_or_else(|| "项目不存在".to_string())
    }

    /// Persist a manual ordering of projects (`sort_order = 0, 1, 2, ...`).
    /// Any existing project omitted from `ordered_ids` is preserved cleanly after them.
    pub fn reorder_projects(&self, ordered_ids: &[String]) -> Result<(), String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let existing_ids: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT id FROM projects ORDER BY COALESCE(sort_order, 2147483647) ASC, updated_at DESC")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
        };
        let valid_set: std::collections::HashSet<&str> =
            existing_ids.iter().map(|s| s.as_str()).collect();
        let mut final_order: Vec<String> = Vec::with_capacity(existing_ids.len());
        let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
        for id in ordered_ids {
            if valid_set.contains(id.as_str()) && seen.insert(id.clone()) {
                final_order.push(id.clone());
            }
        }
        for id in existing_ids {
            if seen.insert(id.clone()) {
                final_order.push(id);
            }
        }
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        for (idx, id) in final_order.iter().enumerate() {
            tx.execute(
                "UPDATE projects SET sort_order = ?1 WHERE id = ?2",
                params![idx as i64, id],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn delete_project(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM projects WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        let _ = conn.execute(
            "DELETE FROM bookmarks WHERE entity_kind = 'project' AND entity_key = ?1",
            params![id],
        );
        let _ = conn.execute("DELETE FROM telemetry_git_commits WHERE project_id = ?1", params![id]);
        let _ = conn.execute("DELETE FROM telemetry_git_heads WHERE project_id = ?1", params![id]);
        crate::telemetry::bump_telemetry_epoch();
        Ok(())
    }

    /// Remove a project record from the manager without touching any files on disk.
    /// Always records the path in `ignored_directories` so neither Scan Roots nor
    /// T3 Code auto-discovery immediately resurrects a project the user explicitly deleted.
    /// Manually re-adding or adopting the project later automatically unignores it.
    pub fn remove_project_from_manager(&self, project_id: &str) -> Result<bool, String> {
        self.ignore_project(project_id, Some("用户从管理器删除".to_string()))?;
        Ok(true)
    }

    /// Persist up to 3 recently hidden Claude Agent session IDs for a project so
    /// switching it back to `active` later restores the exact prior sessions instead
    /// of flooding the desktop with all historical hidden sessions.
    pub fn set_project_archive_stealth_snapshot(
        &self,
        project_path: &str,
        ids: &[String],
    ) -> Result<(), String> {
        let key = path_key(project_path);
        if key.is_empty() {
            return Ok(());
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'project_stealth_archive_snapshots'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let mut map: HashMap<String, Vec<String>> = raw
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        let saved = map.entry(key).or_default();
        for id in ids {
            if !id.trim().is_empty() && !saved.contains(id) { saved.push(id.clone()); }
        }
        let serialized = serde_json::to_string(&map).map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('project_stealth_archive_snapshots', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![serialized],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Read the saved Claude Agent stealth snapshot without consuming it.
    pub fn peek_project_archive_stealth_snapshot(
        &self,
        project_path: &str,
    ) -> Result<Vec<String>, String> {
        let key = path_key(project_path);
        if key.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.lock_read()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'project_stealth_archive_snapshots'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let map: HashMap<String, Vec<String>> = raw
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        Ok(map.get(&key).cloned().unwrap_or_default())
    }

    /// Remove only the successfully restored IDs from a project's Claude stealth archive snapshot.
    pub fn consume_project_archive_stealth_snapshot_ids(
        &self,
        project_path: &str,
        restored_ids: &[String],
    ) -> Result<(), String> {
        let key = path_key(project_path);
        if key.is_empty() || restored_ids.is_empty() {
            return Ok(());
        }
        let remove_set: std::collections::HashSet<&str> =
            restored_ids.iter().map(|s| s.as_str()).collect();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'project_stealth_archive_snapshots'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let mut map: HashMap<String, Vec<String>> = raw
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        if let Some(entry) = map.get_mut(&key) {
            entry.retain(|id| !remove_set.contains(id.as_str()));
            if entry.is_empty() {
                map.remove(&key);
            }
            let serialized = serde_json::to_string(&map).map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('project_stealth_archive_snapshots', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![serialized],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// Read and consume the saved Claude Agent stealth snapshot for a project path.
    pub fn take_project_archive_stealth_snapshot(
        &self,
        project_path: &str,
    ) -> Result<Vec<String>, String> {
        let key = path_key(project_path);
        if key.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'project_stealth_archive_snapshots'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let mut map: HashMap<String, Vec<String>> = raw
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        let taken = map.remove(&key).unwrap_or_default();
        if raw.is_some() {
            let serialized = serde_json::to_string(&map).map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('project_stealth_archive_snapshots', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![serialized],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(taken)
    }

    /// Persist (or merge) the exact T3 Code thread IDs archived when a project is
    /// paused / archived / hidden, so reactivating or restoring the project later
    /// unarchives ONLY those exact threads without resurrecting older historical archives.
    pub fn add_project_t3_archive_snapshot(
        &self,
        project_path: &str,
        ids: &[String],
    ) -> Result<(), String> {
        let key = path_key(project_path);
        if key.is_empty() || ids.is_empty() {
            return Ok(());
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'project_t3_archive_snapshots'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let mut map: HashMap<String, Vec<String>> = raw
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        let entry = map.entry(key).or_default();
        for id in ids {
            let clean = id.trim();
            if !clean.is_empty() && !entry.iter().any(|existing| existing == clean) {
                entry.push(clean.to_string());
            }
        }
        if entry.len() > 200 {
            let drain_count = entry.len() - 200;
            entry.drain(0..drain_count);
        }
        let serialized = serde_json::to_string(&map).map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('project_t3_archive_snapshots', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![serialized],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Read and consume the saved T3 Code thread archive snapshot for a project path.
    pub fn take_project_t3_archive_snapshot(
        &self,
        project_path: &str,
    ) -> Result<Vec<String>, String> {
        let key = path_key(project_path);
        if key.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'project_t3_archive_snapshots'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let mut map: HashMap<String, Vec<String>> = raw
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        let taken = map.remove(&key).unwrap_or_default();
        if raw.is_some() {
            let serialized = serde_json::to_string(&map).map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('project_t3_archive_snapshots', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![serialized],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(taken)
    }

    /// Read the saved T3 Code thread archive snapshot without consuming it (used for dry-run previews).
    pub fn peek_project_t3_archive_snapshot(
        &self,
        project_path: &str,
    ) -> Result<Vec<String>, String> {
        let key = path_key(project_path);
        if key.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.lock_read()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'project_t3_archive_snapshots'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let map: HashMap<String, Vec<String>> = raw
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        Ok(map.get(&key).cloned().unwrap_or_default())
    }

    /// Remove only the successfully unarchived IDs from a project's T3 thread archive snapshot.
    /// Keeps failed IDs intact so a failed/offline T3 RPC never loses the snapshot.
    pub fn consume_project_t3_archive_snapshot_ids(
        &self,
        project_path: &str,
        restored_ids: &[String],
    ) -> Result<(), String> {
        let key = path_key(project_path);
        if key.is_empty() || restored_ids.is_empty() {
            return Ok(());
        }
        let remove_set: std::collections::HashSet<&str> =
            restored_ids.iter().map(|s| s.as_str()).collect();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'project_t3_archive_snapshots'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let mut map: HashMap<String, Vec<String>> = raw
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        if let Some(entry) = map.get_mut(&key) {
            entry.retain(|id| !remove_set.contains(id.as_str()));
            if entry.is_empty() {
                map.remove(&key);
            }
            let serialized = serde_json::to_string(&map).map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('project_t3_archive_snapshots', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![serialized],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// Read the 3-way bidirectional sync baseline map (`path_key -> { pinned, archived }`)
    /// used to detect whether AI Project Manager or T3 Code changed a project since last sync.
    pub fn get_t3_sync_baselines(
        &self,
    ) -> Result<HashMap<String, crate::models::T3SyncBaseline>, String> {
        let conn = self.lock_read()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'project_t3_sync_baselines'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        Ok(raw
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default())
    }

    /// Persist the entire 3-way T3 sync baseline map atomically.
    pub fn save_t3_sync_baselines(
        &self,
        map: &HashMap<String, crate::models::T3SyncBaseline>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let serialized = serde_json::to_string(map).map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('project_t3_sync_baselines', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![serialized],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn project_counts(&self) -> Result<HashMap<String, ProjectCounts>, String> {
        let conn = self.lock_read()?;
        let mut map: HashMap<String, ProjectCounts> = HashMap::new();

        {
            let mut stmt = conn
                .prepare(
                    "SELECT project_id,
                            SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END),
                            SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END),
                            SUM(CASE WHEN status IN ('open', 'in_progress') AND priority = 'high' THEN 1 ELSE 0 END)
                     FROM change_items GROUP BY project_id",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, u32>(1)?,
                        r.get::<_, u32>(2)?,
                        r.get::<_, u32>(3)?,
                    ))
                })
                .map_err(|e| e.to_string())?;
            for row in rows {
                let (pid, open_c, prog_c, high_c) = row.map_err(|e| e.to_string())?;
                let entry = map.entry(pid).or_default();
                entry.open_changes = open_c;
                entry.in_progress_changes = prog_c;
                entry.high_priority_changes = high_c;
            }
        }

        {
            let mut stmt = conn
                .prepare("SELECT project_id, COUNT(*) FROM progress_entries GROUP BY project_id")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, u32>(1)?)))
                .map_err(|e| e.to_string())?;
            for row in rows {
                let (pid, cnt) = row.map_err(|e| e.to_string())?;
                map.entry(pid).or_default().progress_entries = cnt;
            }
        }

        Ok(map)
    }

    /// Indexed single-project counts (avoids full-table GROUP BY on single-project refreshes).
    pub fn project_counts_for(&self, project_id: &str) -> Result<ProjectCounts, String> {
        let conn = self.lock_read()?;
        let (open_changes, in_progress_changes, high_priority_changes): (u32, u32, u32) = conn
            .query_row(
                "SELECT
                    COALESCE(SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN status IN ('open', 'in_progress') AND priority = 'high' THEN 1 ELSE 0 END), 0)
                 FROM change_items WHERE project_id = ?1",
                params![project_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .map_err(|e| e.to_string())?;
        let progress_entries: u32 = conn
            .query_row(
                "SELECT COUNT(*) FROM progress_entries WHERE project_id = ?1",
                params![project_id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(ProjectCounts {
            open_changes,
            in_progress_changes,
            high_priority_changes,
            progress_entries,
        })
    }

    /// Batch date-filtered query for period reports (replaces 2P+1 N+1 queries with 2 indexed queries).
    pub fn list_period_new_change_counts_range(
        &self,
        cutoff_iso: &str,
        until_exclusive_iso: Option<&str>,
    ) -> Result<HashMap<String, u32>, String> {
        let conn = self.lock_read()?;
        let mut out: HashMap<String, u32> = HashMap::new();
        if let Some(until_iso) = until_exclusive_iso {
            let mut stmt = conn
                .prepare(
                    "SELECT project_id, COUNT(*)
                     FROM change_items
                     WHERE created_at >= ?1 AND created_at < ?2
                     GROUP BY project_id",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![cutoff_iso, until_iso], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1).unwrap_or(0).max(0) as u32))
                })
                .map_err(|e| e.to_string())?;
            for row in rows.flatten() {
                out.insert(row.0, row.1);
            }
        } else {
            let mut stmt = conn
                .prepare(
                    "SELECT project_id, COUNT(*)
                     FROM change_items
                     WHERE created_at >= ?1
                     GROUP BY project_id",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![cutoff_iso], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1).unwrap_or(0).max(0) as u32))
                })
                .map_err(|e| e.to_string())?;
            for row in rows.flatten() {
                out.insert(row.0, row.1);
            }
        }
        Ok(out)
    }

    pub fn list_period_done_changes_and_progress_range(
        &self,
        cutoff_iso: &str,
        until_exclusive_iso: Option<&str>,
    ) -> Result<PeriodDoneAndProgressMaps, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut done_by_proj: HashMap<String, Vec<String>> = HashMap::new();
        {
            if let Some(until_iso) = until_exclusive_iso {
                let mut stmt = conn
                    .prepare(
                        "SELECT project_id, title
                         FROM change_items
                         WHERE status = 'done' AND completed_at >= ?1 AND completed_at < ?2
                         ORDER BY completed_at DESC",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![cutoff_iso, until_iso], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                    })
                    .map_err(|e| e.to_string())?;
                for row in rows.flatten() {
                    done_by_proj.entry(row.0).or_default().push(row.1);
                }
            } else {
                let mut stmt = conn
                    .prepare(
                        "SELECT project_id, title
                         FROM change_items
                         WHERE status = 'done' AND completed_at >= ?1
                         ORDER BY completed_at DESC",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![cutoff_iso], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                    })
                    .map_err(|e| e.to_string())?;
                for row in rows.flatten() {
                    done_by_proj.entry(row.0).or_default().push(row.1);
                }
            }
        }
        let mut progress_by_proj: HashMap<String, Vec<String>> = HashMap::new();
        {
            if let Some(until_iso) = until_exclusive_iso {
                let mut stmt = conn
                    .prepare(
                        "SELECT project_id, content
                         FROM progress_entries
                         WHERE created_at >= ?1 AND created_at < ?2
                         ORDER BY created_at DESC",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![cutoff_iso, until_iso], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                    })
                    .map_err(|e| e.to_string())?;
                for row in rows.flatten() {
                    progress_by_proj.entry(row.0).or_default().push(row.1);
                }
            } else {
                let mut stmt = conn
                    .prepare(
                        "SELECT project_id, content
                         FROM progress_entries
                         WHERE created_at >= ?1
                         ORDER BY created_at DESC",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![cutoff_iso], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                    })
                    .map_err(|e| e.to_string())?;
                for row in rows.flatten() {
                    progress_by_proj.entry(row.0).or_default().push(row.1);
                }
            }
        }
        Ok((done_by_proj, progress_by_proj))
    }

    pub fn load_git_graph_cache(&self) -> Result<HashMap<String, (String, String)>, String> {
        let conn = self.lock_read()?;
        let mut stmt = conn
            .prepare("SELECT path_key, fingerprint, payload_json FROM git_graph_cache")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    (r.get::<_, String>(1)?, r.get::<_, String>(2)?),
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut map = HashMap::new();
        for row in rows.flatten() {
            map.insert(row.0, row.1);
        }
        Ok(map)
    }

    pub fn upsert_git_graph_cache(&self, entries: &[(String, String, String)]) -> Result<(), String> {
        if entries.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO git_graph_cache (path_key, fingerprint, payload_json)
                     VALUES (?1, ?2, ?3)
                     ON CONFLICT(path_key) DO UPDATE SET
                        fingerprint = excluded.fingerprint,
                        payload_json = excluded.payload_json",
                )
                .map_err(|e| e.to_string())?;
            for (pk, fp, json) in entries {
                stmt.execute(params![pk, fp, json])
                    .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn load_project_probe_snapshots(&self) -> Result<HashMap<String, String>, String> {
        let conn = self.lock_read()?;
        let mut stmt = conn
            .prepare("SELECT project_id, payload_json FROM project_probe_snapshots")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        let mut map = HashMap::new();
        for row in rows.flatten() {
            map.insert(row.0, row.1);
        }
        Ok(map)
    }

    pub fn upsert_project_probe_snapshots(&self, entries: &[(String, String)]) -> Result<(), String> {
        if entries.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO project_probe_snapshots (project_id, payload_json)
                     VALUES (?1, ?2)
                     ON CONFLICT(project_id) DO UPDATE SET
                        payload_json = excluded.payload_json",
                )
                .map_err(|e| e.to_string())?;
            for (pid, json) in entries {
                stmt.execute(params![pid, json])
                    .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Pick the single best "next" change item per project.
    /// Manual `sort_order` takes priority among unfinished items (`open` / `in_progress`),
    /// so row #1 in the project's backlog is always its Overview/Today "下一步".
    pub fn next_changes_map(&self) -> Result<HashMap<String, NextChange>, String> {
        let conn = self.lock_read()?;
        let mut stmt = conn
            .prepare(
                "SELECT project_id, id, title, status, priority
                 FROM change_items
                 WHERE status IN ('open', 'in_progress')
                 ORDER BY
                    COALESCE(sort_order, 2147483647) ASC,
                    updated_at DESC,
                    id ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    NextChange {
                        id: r.get(1)?,
                        title: r.get(2)?,
                        status: ChangeStatus::from_str(&r.get::<_, String>(3)?),
                        priority: Priority::from_str(&r.get::<_, String>(4)?),
                    },
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut map = HashMap::new();
        for row in rows {
            let (project_id, change) = row.map_err(|e| e.to_string())?;
            map.entry(project_id).or_insert(change);
        }
        Ok(map)
    }

    pub fn next_change_for_project(&self, project_id: &str) -> Result<Option<NextChange>, String> {
        let conn = self.lock_read()?;
        conn.query_row(
            "SELECT id, title, status, priority
             FROM change_items
             WHERE project_id = ?1 AND status IN ('open', 'in_progress')
             ORDER BY
                COALESCE(sort_order, 2147483647) ASC,
                updated_at DESC,
                id ASC
             LIMIT 1",
            params![project_id],
            |r| {
                Ok(NextChange {
                    id: r.get(0)?,
                    title: r.get(1)?,
                    status: ChangeStatus::from_str(&r.get::<_, String>(2)?),
                    priority: Priority::from_str(&r.get::<_, String>(3)?),
                })
            },
        )
        .optional()
        .map_err(|e| e.to_string())
    }

    // --- Progress Entries ---

    pub fn list_progress_entries(&self, project_id: &str) -> Result<Vec<ProgressEntry>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, project_id, content, created_at, updated_at
                 FROM progress_entries WHERE project_id = ?1 ORDER BY created_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![project_id], |r| {
                Ok(ProgressEntry {
                    id: r.get(0)?,
                    project_id: r.get(1)?,
                    content: r.get(2)?,
                    created_at: r.get(3)?,
                    updated_at: r.get(4)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn add_progress_entry(&self, project_id: &str, content: &str) -> Result<ProgressEntry, String> {
        let trimmed = content.trim();
        if trimmed.is_empty() {
            return Err("进度内容不能为空".to_string());
        }
        let now = Utc::now().to_rfc3339();
        let entry = ProgressEntry {
            id: Uuid::new_v4().to_string(),
            project_id: project_id.to_string(),
            content: trimmed.to_string(),
            created_at: now.clone(),
            updated_at: now.clone(),
        };
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO progress_entries (id, project_id, content, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![entry.id, entry.project_id, entry.content, entry.created_at, entry.updated_at],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE projects SET updated_at = ?1 WHERE id = ?2",
            params![now, project_id],
        )
        .map_err(|e| e.to_string())?;
        crate::telemetry::bump_telemetry_epoch();
        Ok(entry)
    }

    pub fn update_progress_entry(&self, id: &str, content: &str) -> Result<ProgressEntry, String> {
        let trimmed = content.trim();
        if trimmed.is_empty() {
            return Err("进度内容不能为空".to_string());
        }
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE progress_entries SET content = ?1, updated_at = ?2 WHERE id = ?3",
            params![trimmed, now, id],
        )
        .map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT id, project_id, content, created_at, updated_at FROM progress_entries WHERE id = ?1",
            params![id],
            |r| {
                Ok(ProgressEntry {
                    id: r.get(0)?,
                    project_id: r.get(1)?,
                    content: r.get(2)?,
                    created_at: r.get(3)?,
                    updated_at: r.get(4)?,
                })
            },
        )
        .map_err(|e| e.to_string())
    }

    pub fn delete_progress_entry(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM progress_entries WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        crate::telemetry::bump_telemetry_epoch();
        Ok(())
    }

    // --- Change Items ---

    fn row_to_change_item(row: &rusqlite::Row<'_>) -> rusqlite::Result<ChangeItem> {
        let kind_str: String = row.get(4)?;
        let prio_str: String = row.get(5)?;
        let status_str: String = row.get(6)?;
        let tags_json: String = row.get(7)?;
        let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
        Ok(ChangeItem {
            id: row.get(0)?,
            project_id: row.get(1)?,
            title: row.get(2)?,
            description: row.get(3)?,
            kind: ChangeKind::from_str(&kind_str),
            priority: Priority::from_str(&prio_str),
            status: ChangeStatus::from_str(&status_str),
            tags,
            sort_order: row.get::<_, Option<i64>>(8)?.unwrap_or(0),
            created_at: row.get(9)?,
            updated_at: row.get(10)?,
            completed_at: row.get(11)?,
        })
    }

    pub fn list_change_items(&self, project_id: &str) -> Result<Vec<ChangeItem>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, project_id, title, description, kind, priority, status, tags_json, sort_order, created_at, updated_at, completed_at
                 FROM change_items WHERE project_id = ?1
                 ORDER BY
                    CASE WHEN status IN ('open', 'in_progress') THEN 0 ELSE 1 END,
                    CASE WHEN status IN ('open', 'in_progress') THEN COALESCE(sort_order, 2147483647) ELSE 0 END ASC,
                    COALESCE(completed_at, updated_at) DESC,
                    id ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![project_id], Self::row_to_change_item)
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn list_project_open_changes(&self, project_id: &str) -> Result<Vec<ChangeItem>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, project_id, title, description, kind, priority, status, tags_json, sort_order, created_at, updated_at, completed_at
                 FROM change_items
                 WHERE project_id = ?1 AND status IN ('open', 'in_progress')
                 ORDER BY
                    COALESCE(sort_order, 2147483647) ASC,
                    updated_at DESC,
                    id ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![project_id], Self::row_to_change_item)
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn list_global_change_items(&self, include_closed: bool) -> Result<Vec<GlobalChangeItem>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let where_clause = if include_closed {
            ""
        } else {
            "WHERE c.status IN ('open', 'in_progress')"
        };
        let sql = format!(
            "SELECT c.id, c.project_id, c.title, c.description, c.kind, c.priority, c.status, c.tags_json, c.sort_order, c.created_at, c.updated_at, c.completed_at,
                    COALESCE(p.display_name, p.folder_name), p.path, p.stage
             FROM change_items c
             JOIN projects p ON p.id = c.project_id
             {where_clause}
             ORDER BY
                CASE WHEN c.status IN ('open', 'in_progress') THEN 0 ELSE 1 END,
                CASE c.priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,
                COALESCE(c.sort_order, 2147483647) ASC,
                c.updated_at DESC"
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                let item = Self::row_to_change_item(row)?;
                let project_name: String = row.get(12)?;
                let project_path: String = row.get(13)?;
                let stage_str: String = row.get(14)?;
                Ok(GlobalChangeItem {
                    item,
                    project_name,
                    project_path,
                    project_stage: LifecycleStage::from_str(&stage_str),
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn create_change_item(&self, input: CreateChangeItemInput) -> Result<ChangeItem, String> {
        let title = input.title.trim().to_string();
        if title.is_empty() {
            return Err("待改项标题不能为空".to_string());
        }
        let now = Utc::now().to_rfc3339();
        let kind = input.kind.unwrap_or(ChangeKind::Polish);
        let priority = input.priority.unwrap_or(Priority::Medium);
        let tags: Vec<String> = input
            .tags
            .unwrap_or_default()
            .into_iter()
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .collect();
        let tags_json = serde_json::to_string(&tags).unwrap_or_else(|_| "[]".to_string());
        let pin_to_top = input.pin_to_top.unwrap_or(false);

        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let sort_order: i64 = if pin_to_top {
            let min_order: Option<i64> = conn
                .query_row(
                    "SELECT MIN(sort_order) FROM change_items WHERE project_id = ?1 AND status IN ('open', 'in_progress')",
                    params![input.project_id],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            min_order.map(|m| m - 1).unwrap_or(0)
        } else {
            let max_order: Option<i64> = conn
                .query_row(
                    "SELECT MAX(sort_order) FROM change_items WHERE project_id = ?1 AND status IN ('open', 'in_progress')",
                    params![input.project_id],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            max_order.map(|m| m + 1).unwrap_or(0)
        };

        let item = ChangeItem {
            id: Uuid::new_v4().to_string(),
            project_id: input.project_id.clone(),
            title,
            description: input.description.unwrap_or_default().trim().to_string(),
            kind,
            priority,
            status: ChangeStatus::Open,
            tags,
            sort_order,
            created_at: now.clone(),
            updated_at: now.clone(),
            completed_at: None,
        };
        conn.execute(
            "INSERT INTO change_items (id, project_id, title, description, kind, priority, status, tags_json, sort_order, created_at, updated_at, completed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'open', ?7, ?8, ?9, ?10, NULL)",
            params![
                item.id,
                item.project_id,
                item.title,
                item.description,
                item.kind.as_str(),
                item.priority.as_str(),
                tags_json,
                item.sort_order,
                item.created_at,
                item.updated_at
            ],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE projects SET updated_at = ?1 WHERE id = ?2",
            params![now, input.project_id],
        )
        .map_err(|e| e.to_string())?;
        crate::telemetry::bump_telemetry_epoch();
        Ok(item)
    }

    pub fn update_change_item(&self, input: UpdateChangeItemInput) -> Result<ChangeItem, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut item: ChangeItem = conn
            .query_row(
                "SELECT id, project_id, title, description, kind, priority, status, tags_json, sort_order, created_at, updated_at, completed_at
                 FROM change_items WHERE id = ?1",
                params![input.id],
                Self::row_to_change_item,
            )
            .optional()
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "待改项不存在".to_string())?;

        if let Some(title) = input.title {
            let trimmed = title.trim().to_string();
            if trimmed.is_empty() {
                return Err("待改项标题不能为空".to_string());
            }
            item.title = trimmed;
        }
        if let Some(desc) = input.description {
            item.description = desc.trim().to_string();
        }
        if let Some(kind) = input.kind {
            item.kind = kind;
        }
        if let Some(priority) = input.priority {
            item.priority = priority;
        }
        if let Some(tags) = input.tags {
            let mut clean: Vec<String> = tags
                .into_iter()
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty())
                .collect();
            clean.sort();
            clean.dedup();
            item.tags = clean;
        }
        let now = Utc::now().to_rfc3339();
        if let Some(new_status) = input.status {
            if new_status == ChangeStatus::Done && item.status != ChangeStatus::Done {
                item.completed_at = Some(now.clone());
            } else if new_status != ChangeStatus::Done {
                item.completed_at = None;
            }
            item.status = new_status;
        }
        item.updated_at = now.clone();
        let tags_json = serde_json::to_string(&item.tags).unwrap_or_else(|_| "[]".to_string());

        conn.execute(
            "UPDATE change_items
             SET title = ?1, description = ?2, kind = ?3, priority = ?4, status = ?5, tags_json = ?6, updated_at = ?7, completed_at = ?8
             WHERE id = ?9",
            params![
                item.title,
                item.description,
                item.kind.as_str(),
                item.priority.as_str(),
                item.status.as_str(),
                tags_json,
                item.updated_at,
                item.completed_at,
                item.id
            ],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE projects SET updated_at = ?1 WHERE id = ?2",
            params![now, item.project_id],
        )
        .map_err(|e| e.to_string())?;

        crate::telemetry::bump_telemetry_epoch();
        Ok(item)
    }

    pub fn batch_mark_in_progress(&self, ids: &[String]) -> Result<(), String> {
        if ids.is_empty() {
            return Ok(());
        }
        let now = Utc::now().to_rfc3339();
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        for id in ids {
            tx.execute(
                "UPDATE change_items SET status = 'in_progress', updated_at = ?1 WHERE id = ?2 AND status = 'open'",
                params![now, id],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn batch_mark_done(&self, ids: &[String]) -> Result<u32, String> {
        if ids.is_empty() {
            return Ok(0);
        }
        let now = Utc::now().to_rfc3339();
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let mut count = 0u32;
        for id in ids {
            let n = tx
                .execute(
                    "UPDATE change_items SET status = 'done', completed_at = ?1, updated_at = ?1 WHERE id = ?2 AND status IN ('open', 'in_progress')",
                    params![now, id],
                )
                .map_err(|e| e.to_string())?;
            count += n as u32;
        }
        tx.commit().map_err(|e| e.to_string())?;
        crate::telemetry::bump_telemetry_epoch();
        Ok(count)
    }

    pub fn delete_change_item(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM change_items WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        crate::telemetry::bump_telemetry_epoch();
        Ok(())
    }

    /// Re-insert a recently deleted change item with its exact id, sort_order, and metadata (for Toast Undo).
    pub fn restore_change_item(&self, item: ChangeItem) -> Result<ChangeItem, String> {
        let tags_json = serde_json::to_string(&item.tags).unwrap_or_else(|_| "[]".to_string());
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR REPLACE INTO change_items (id, project_id, title, description, kind, priority, status, tags_json, sort_order, created_at, updated_at, completed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                item.id,
                item.project_id,
                item.title,
                item.description,
                item.kind.as_str(),
                item.priority.as_str(),
                item.status.as_str(),
                tags_json,
                item.sort_order,
                item.created_at,
                item.updated_at,
                item.completed_at
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(item)
    }

    /// Persist a manual ordering of unfinished change items for a project.
    /// Any unfinished item of this project omitted from `ordered_ids` is preserved at the tail.
    pub fn reorder_change_items(
        &self,
        project_id: &str,
        ordered_ids: &[String],
    ) -> Result<Vec<ChangeItem>, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let current_open_ids: Vec<String> = {
            let mut stmt = conn
                .prepare(
                    "SELECT id FROM change_items
                     WHERE project_id = ?1 AND status IN ('open', 'in_progress')
                     ORDER BY COALESCE(sort_order, 2147483647) ASC, updated_at DESC, id ASC",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![project_id], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
        };
        let open_set: std::collections::HashSet<&str> =
            current_open_ids.iter().map(|s| s.as_str()).collect();
        let mut final_order: Vec<String> = Vec::with_capacity(current_open_ids.len());
        let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
        for id in ordered_ids {
            if open_set.contains(id.as_str()) && seen.insert(id.clone()) {
                final_order.push(id.clone());
            }
        }
        for id in current_open_ids {
            if seen.insert(id.clone()) {
                final_order.push(id);
            }
        }
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        for (idx, id) in final_order.iter().enumerate() {
            tx.execute(
                "UPDATE change_items SET sort_order = ?1 WHERE id = ?2 AND project_id = ?3",
                params![idx as i64, id, project_id],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        drop(conn);
        self.list_change_items(project_id)
    }

    /// Move a change item to the #1 slot of its project so it becomes Overview/Today's "下一步".
    /// If the item was closed (`done`/`dropped`), re-opens it as `open`.
    pub fn promote_change_item_to_next(&self, id: &str) -> Result<ChangeItem, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut item: ChangeItem = conn
            .query_row(
                "SELECT id, project_id, title, description, kind, priority, status, tags_json, sort_order, created_at, updated_at, completed_at
                 FROM change_items WHERE id = ?1",
                params![id],
                Self::row_to_change_item,
            )
            .optional()
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "待改项不存在".to_string())?;

        let min_order: Option<i64> = conn
            .query_row(
                "SELECT MIN(sort_order) FROM change_items WHERE project_id = ?1 AND status IN ('open', 'in_progress') AND id != ?2",
                params![item.project_id, item.id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        let new_order = min_order.map(|m| m - 1).unwrap_or(0);
        if item.status == ChangeStatus::Done || item.status == ChangeStatus::Dropped {
            item.status = ChangeStatus::Open;
            item.completed_at = None;
        }
        item.sort_order = new_order;
        let now = Utc::now().to_rfc3339();
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE change_items SET sort_order = ?1, status = ?2, completed_at = ?3 WHERE id = ?4",
            params![item.sort_order, item.status.as_str(), item.completed_at, item.id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE projects SET updated_at = ?1 WHERE id = ?2",
            params![now, item.project_id],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(item)
    }

    // --- Settings ---

    pub fn get_setting(&self, key: &str) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT value FROM settings WHERE key = ?1 LIMIT 1")
            .map_err(|e| e.to_string())?;
        match stmt.query_row(params![key], |r| r.get::<_, String>(0)) {
            Ok(val) => Ok(if val.is_empty() { None } else { Some(val) }),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_settings(&self) -> Result<AppSettings, String> {
        let conn = self.lock_read()?;
        Self::get_settings_on(&conn)
    }

    pub(crate) fn get_settings_on(conn: &Connection) -> Result<AppSettings, String> {
        let mut settings = AppSettings::default();
        let mut has_primary_workbench = false;
        let mut stmt = conn
            .prepare("SELECT key, value FROM settings")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (k, v) = row.map_err(|e| e.to_string())?;
            match k.as_str() {
                "editor_command" => settings.editor_command = v,
                "terminal_command" => settings.terminal_command = v,
                "theme" => settings.theme = v,
                "stale_threshold_minutes" => {
                    if let Ok(mins) = v.parse::<i64>() {
                        settings.stale_threshold_minutes = mins.max(1);
                    }
                }
                "close_to_tray" => settings.close_to_tray = v != "false" && v != "0",
                "launch_at_login" => settings.launch_at_login = v == "true" || v == "1",
                "silent_launch_at_login" => {
                    settings.silent_launch_at_login = v != "false" && v != "0";
                }
                "release_keep_versions" => {
                    if let Ok(n) = v.parse::<u32>() {
                        settings.release_keep_versions = n.clamp(1, 20);
                    }
                }
                "stealth_shortcut_enabled" => {
                    settings.stealth_shortcut_enabled = v != "false" && v != "0";
                }
                "spotlight_shortcut_enabled" => {
                    settings.spotlight_shortcut_enabled = v != "false" && v != "0";
                }
                "spotlight_shortcut" => {
                    let trimmed = v.trim();
                    if !trimmed.is_empty() {
                        settings.spotlight_shortcut = trimmed.to_string();
                    }
                }
                "ui_density" => {
                    settings.ui_density = if v.trim() == "compact" {
                        "compact".to_string()
                    } else {
                        "comfortable".to_string()
                    };
                }
                "subtle_audio_enabled" => {
                    settings.subtle_audio_enabled = v == "true" || v == "1";
                }
                "floating_ball_enabled" => {
                    settings.floating_ball_enabled = v != "false" && v != "0";
                }
                "floating_ball_display_mode" => {
                    settings.floating_ball_display_mode = match v.as_str() {
                        "hover" | "active" | "always" => v,
                        _ => "active".to_string(),
                    };
                }
                "floating_ball_theme" => {
                    settings.floating_ball_theme = match v.trim() {
                        "follow" => "follow".to_string(),
                        "light" => "light".to_string(),
                        _ => "obsidian".to_string(),
                    };
                }
                "floating_ball_max_items" => {
                    if let Ok(n) = v.parse::<u32>() {
                        settings.floating_ball_max_items = normalize_fb_max_items(n);
                    }
                }
                "auto_trust_managed_projects" => {
                    settings.auto_trust_managed_projects = v != "false" && v != "0";
                }
                "visual_preset" => {
                    settings.visual_preset = match v.as_str() {
                        "paper" | "obsidian" | "vanguard" | "neutral" => v,
                        _ => "neutral".to_string(),
                    };
                }
                "extra_skill_dirs_json" => {
                    if let Ok(dirs) = serde_json::from_str::<Vec<String>>(&v) {
                        settings.extra_skill_dirs = dirs
                            .into_iter()
                            .map(|d| d.trim().to_string())
                            .filter(|d| !d.is_empty())
                            .collect();
                    }
                }
                "default_ai_engine" => {
                    settings.default_ai_engine = match v.as_str() {
                        "agy" => "agy".to_string(),
                        "t3" => "t3".to_string(),
                        "codex" => "codex".to_string(),
                        "orca" => "orca".to_string(),
                        _ => "claude".to_string(),
                    };
                }
                "agy_default_mode" => {
                    settings.agy_default_mode = match v.as_str() {
                        "auto" | "accept-edits" | "plan" => v,
                        _ => String::new(),
                    };
                }
                "agy_default_model" => {
                    settings.agy_default_model = v.trim().to_string();
                }
                "agy_default_effort" => {
                    settings.agy_default_effort = match v.as_str() {
                        "low" | "medium" | "high" | "xhigh" | "max" => v,
                        _ => String::new(),
                    };
                }
                "agy_bg_permission_mode" => {
                    settings.agy_bg_permission_mode = match v.as_str() {
                        "skip-permissions" | "default" | "auto" => v,
                        _ => "auto".to_string(),
                    };
                }
                "include_agy_desktop_sessions" => {
                    settings.include_agy_desktop_sessions = v == "true" || v == "1";
                }
                "t3code_home_path" => {
                    settings.t3code_home_path = v.trim().to_string();
                }
                "t3_default_provider" => {
                    settings.t3_default_provider = v.trim().to_string();
                }
                "t3_default_model" => {
                    settings.t3_default_model = v.trim().to_string();
                }
                "codex_default_model" => {
                    settings.codex_default_model = v.trim().to_string();
                }
                "codex_default_sandbox" => {
                    settings.codex_default_sandbox = match v.as_str() {
                        "read-only" | "workspace-write" | "danger-full-access" => v,
                        _ => String::new(),
                    };
                }
                "codex_default_approval" => {
                    settings.codex_default_approval = match v.as_str() {
                        "on-request" | "never" => v,
                        _ => String::new(),
                    };
                }
                "orca_cli_path" => {
                    settings.orca_cli_path = v.trim().to_string();
                }
                "orca_default_agent" => {
                    settings.orca_default_agent = v.trim().to_string();
                }
                "orca_default_surface" => {
                    settings.orca_default_surface = match v.as_str() {
                        "chat" | "terminal" => v,
                        _ => String::new(),
                    };
                }
                "floating_ball_group_children" => {
                    settings.floating_ball_group_children = v != "false" && v != "0";
                }
                "floating_ball_show_orca" => {
                    settings.floating_ball_show_orca = v != "false" && v != "0";
                }
                "orca_auto_sync_stage" => {
                    settings.orca_auto_sync_stage = v != "false" && v != "0";
                }
                "primary_workbench" => {
                    has_primary_workbench = true;
                    settings.primary_workbench = match v.trim().to_ascii_lowercase().as_str() {
                        "orca" => "orca".to_string(),
                        "t3" => "t3".to_string(),
                        _ => "dual".to_string(),
                    };
                }
                "t3_archive_mode" => {
                    settings.t3_archive_mode = v == "true" || v == "1";
                }
                "enabled_ai_engines" => {
                    if let Ok(parsed) = serde_json::from_str::<Vec<String>>(&v) {
                        let mut clean: Vec<String> = Vec::new();
                        for e in parsed {
                            let norm = e.trim().to_ascii_lowercase();
                            if matches!(norm.as_str(), "claude" | "agy" | "t3" | "codex" | "orca")
                                && !clean.contains(&norm)
                            {
                                clean.push(norm);
                            }
                        }
                        if !clean.is_empty() {
                            settings.enabled_ai_engines = clean;
                        }
                    }
                }
                "auto_sync_stage_to_sessions" => {
                    settings.auto_sync_stage_to_sessions = v == "true" || v == "1";
                }
                "auto_discover_projects" => {
                    settings.auto_discover_projects = v != "false" && v != "0";
                }
                "auto_import_t3_projects" => {
                    settings.auto_import_t3_projects = v == "true" || v == "1";
                }
                "prompt_progress_on_session_close" => {
                    settings.prompt_progress_on_session_close = v != "false" && v != "0";
                }
                "t3_context_warn_tokens" => {
                    if let Ok(n) = v.parse::<u64>() {
                        settings.t3_context_warn_tokens = n.clamp(30_000, 1_000_000);
                    }
                }
                "t3_context_critical_tokens" => {
                    if let Ok(n) = v.parse::<u64>() {
                        settings.t3_context_critical_tokens = n.clamp(50_000, 1_000_000);
                    }
                }
                "t3_codex_context_warn_tokens" => {
                    if let Ok(n) = v.parse::<u64>() {
                        settings.t3_codex_context_warn_tokens = n.clamp(30_000, 500_000);
                    }
                }
                "t3_codex_context_critical_tokens" => {
                    if let Ok(n) = v.parse::<u64>() {
                        settings.t3_codex_context_critical_tokens = n.clamp(50_000, 500_000);
                    }
                }
                "t3_context_zombie_idle_days" => {
                    if let Ok(n) = v.parse::<u32>() {
                        settings.t3_context_zombie_idle_days = n.clamp(1, 60);
                    }
                }
                "t3_context_notify_enabled" => {
                    settings.t3_context_notify_enabled = v != "false" && v != "0";
                }
                "auto_archive_idle_sessions" => settings.auto_archive_idle_sessions = v == "true",
                "prompt_templates" => settings.prompt_templates = serde_json::from_str(&v).unwrap_or_default(),
                "stale_archive_days" => {
                    if let Ok(n) = v.parse::<u32>() {
                        settings.stale_archive_days = n.clamp(1, 3650);
                    }
                }
                _ => {}
            }
        }
        if !has_primary_workbench && settings.t3_archive_mode {
            settings.primary_workbench = "orca".to_string();
        }
        settings.t3_archive_mode = settings.primary_workbench == "orca";
        if settings.t3_context_critical_tokens < settings.t3_context_warn_tokens + 10_000 {
            settings.t3_context_critical_tokens =
                (settings.t3_context_warn_tokens + 10_000).min(1_000_000);
        }
        if settings.t3_codex_context_critical_tokens < settings.t3_codex_context_warn_tokens + 10_000
        {
            settings.t3_codex_context_critical_tokens =
                (settings.t3_codex_context_warn_tokens + 10_000).min(500_000);
        }
        Ok(settings)
    }

    pub fn save_settings(&self, settings: &AppSettings) -> Result<AppSettings, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        Self::write_settings(&tx, settings)?;
        tx.commit().map_err(|e| e.to_string())?;
        drop(conn);
        self.get_settings()
    }

    fn write_settings(tx: &rusqlite::Transaction<'_>, settings: &AppSettings) -> Result<(), String> {
        let mut clean_extra_dirs: Vec<String> = Vec::new();
        let mut seen_dirs: HashSet<String> = HashSet::new();
        for d in &settings.extra_skill_dirs {
            let trimmed = d.trim();
            if trimmed.is_empty() {
                continue;
            }
            let norm = normalize_display_path(trimmed);
            if seen_dirs.insert(path_key(&norm)) {
                clean_extra_dirs.push(norm);
            }
        }
        let extra_dirs_json =
            serde_json::to_string(&clean_extra_dirs).unwrap_or_else(|_| "[]".to_string());
        let pairs = [
            ("editor_command", settings.editor_command.clone()),
            ("terminal_command", settings.terminal_command.clone()),
            ("theme", settings.theme.clone()),
            (
                "stale_threshold_minutes",
                settings.stale_threshold_minutes.max(1).to_string(),
            ),
            ("close_to_tray", settings.close_to_tray.to_string()),
            ("launch_at_login", settings.launch_at_login.to_string()),
            (
                "silent_launch_at_login",
                settings.silent_launch_at_login.to_string(),
            ),
            (
                "release_keep_versions",
                settings.release_keep_versions.clamp(1, 20).to_string(),
            ),
            (
                "stealth_shortcut_enabled",
                settings.stealth_shortcut_enabled.to_string(),
            ),
            (
                "spotlight_shortcut_enabled",
                settings.spotlight_shortcut_enabled.to_string(),
            ),
            (
                "spotlight_shortcut",
                if settings.spotlight_shortcut.trim().is_empty() {
                    "Alt+Space".to_string()
                } else {
                    settings.spotlight_shortcut.trim().to_string()
                },
            ),
            (
                "ui_density",
                if settings.ui_density.trim() == "compact" {
                    "compact".to_string()
                } else {
                    "comfortable".to_string()
                },
            ),
            (
                "subtle_audio_enabled",
                settings.subtle_audio_enabled.to_string(),
            ),
            (
                "floating_ball_enabled",
                settings.floating_ball_enabled.to_string(),
            ),
            (
                "floating_ball_display_mode",
                match settings.floating_ball_display_mode.as_str() {
                    "hover" | "active" | "always" => settings.floating_ball_display_mode.clone(),
                    _ => "active".to_string(),
                },
            ),
            (
                "floating_ball_theme",
                match settings.floating_ball_theme.trim() {
                    "follow" => "follow".to_string(),
                    "light" => "light".to_string(),
                    _ => "obsidian".to_string(),
                },
            ),
            (
                "floating_ball_max_items",
                normalize_fb_max_items(settings.floating_ball_max_items).to_string(),
            ),
            (
                "auto_trust_managed_projects",
                settings.auto_trust_managed_projects.to_string(),
            ),
            (
                "visual_preset",
                match settings.visual_preset.as_str() {
                    "paper" | "obsidian" | "vanguard" | "neutral" => settings.visual_preset.clone(),
                    _ => "neutral".to_string(),
                },
            ),
            ("extra_skill_dirs_json", extra_dirs_json),
            (
                "default_ai_engine",
                match settings.default_ai_engine.as_str() {
                    "agy" => "agy".to_string(),
                    "t3" => "t3".to_string(),
                    "codex" => "codex".to_string(),
                    "orca" => "orca".to_string(),
                    _ => "claude".to_string(),
                },
            ),
            (
                "agy_default_mode",
                match settings.agy_default_mode.as_str() {
                    "auto" | "accept-edits" | "plan" => settings.agy_default_mode.clone(),
                    _ => String::new(),
                },
            ),
            ("agy_default_model", settings.agy_default_model.trim().to_string()),
            (
                "agy_default_effort",
                match settings.agy_default_effort.as_str() {
                    "low" | "medium" | "high" | "xhigh" | "max" => {
                        settings.agy_default_effort.clone()
                    }
                    _ => String::new(),
                },
            ),
            (
                "agy_bg_permission_mode",
                match settings.agy_bg_permission_mode.as_str() {
                    "skip-permissions" | "default" | "auto" => {
                        settings.agy_bg_permission_mode.clone()
                    }
                    _ => "auto".to_string(),
                },
            ),
            (
                "include_agy_desktop_sessions",
                settings.include_agy_desktop_sessions.to_string(),
            ),
            ("t3code_home_path", settings.t3code_home_path.trim().to_string()),
            (
                "t3_default_provider",
                settings.t3_default_provider.trim().to_string(),
            ),
            (
                "t3_default_model",
                settings.t3_default_model.trim().to_string(),
            ),
            (
                "codex_default_model",
                settings.codex_default_model.trim().to_string(),
            ),
            (
                "codex_default_sandbox",
                match settings.codex_default_sandbox.as_str() {
                    "read-only" | "workspace-write" | "danger-full-access" => {
                        settings.codex_default_sandbox.clone()
                    }
                    _ => String::new(),
                },
            ),
            (
                "codex_default_approval",
                match settings.codex_default_approval.as_str() {
                    "on-request" | "never" => settings.codex_default_approval.clone(),
                    _ => String::new(),
                },
            ),
            ("orca_cli_path", settings.orca_cli_path.trim().to_string()),
            (
                "orca_default_agent",
                settings.orca_default_agent.trim().to_string(),
            ),
            (
                "orca_default_surface",
                match settings.orca_default_surface.as_str() {
                    "chat" | "terminal" => settings.orca_default_surface.clone(),
                    _ => String::new(),
                },
            ),
            (
                "floating_ball_group_children",
                settings.floating_ball_group_children.to_string(),
            ),
            (
                "floating_ball_show_orca",
                settings.floating_ball_show_orca.to_string(),
            ),
            (
                "orca_auto_sync_stage",
                settings.orca_auto_sync_stage.to_string(),
            ),
            (
                "primary_workbench",
                match settings.primary_workbench.trim().to_ascii_lowercase().as_str() {
                    "orca" => "orca".to_string(),
                    "t3" => "t3".to_string(),
                    _ => "dual".to_string(),
                },
            ),
            (
                "t3_archive_mode",
                (settings.primary_workbench.eq_ignore_ascii_case("orca")).to_string(),
            ),
            (
                "enabled_ai_engines",
                {
                    let mut clean: Vec<String> = Vec::new();
                    for e in &settings.enabled_ai_engines {
                        let norm = e.trim().to_ascii_lowercase();
                        if matches!(norm.as_str(), "claude" | "agy" | "t3" | "codex" | "orca")
                            && !clean.contains(&norm)
                        {
                            clean.push(norm);
                        }
                    }
                    if clean.is_empty() {
                        clean = vec![
                            "claude".to_string(),
                            "agy".to_string(),
                            "t3".to_string(),
                        ];
                    }
                    serde_json::to_string(&clean)
                        .unwrap_or_else(|_| "[\"claude\",\"agy\",\"t3\"]".to_string())
                },
            ),
            (
                "auto_sync_stage_to_sessions",
                settings.auto_sync_stage_to_sessions.to_string(),
            ),
            (
                "auto_discover_projects",
                settings.auto_discover_projects.to_string(),
            ),
            (
                "auto_import_t3_projects",
                settings.auto_import_t3_projects.to_string(),
            ),
            (
                "prompt_progress_on_session_close",
                settings.prompt_progress_on_session_close.to_string(),
            ),
            (
                "t3_context_warn_tokens",
                settings
                    .t3_context_warn_tokens
                    .clamp(30_000, 990_000)
                    .to_string(),
            ),
            (
                "t3_context_critical_tokens",
                settings
                    .t3_context_critical_tokens
                    .clamp(
                        settings.t3_context_warn_tokens.clamp(30_000, 990_000) + 10_000,
                        1_000_000,
                    )
                    .to_string(),
            ),
            (
                "t3_codex_context_warn_tokens",
                settings
                    .t3_codex_context_warn_tokens
                    .clamp(30_000, 490_000)
                    .to_string(),
            ),
            (
                "t3_codex_context_critical_tokens",
                settings
                    .t3_codex_context_critical_tokens
                    .clamp(
                        settings.t3_codex_context_warn_tokens.clamp(30_000, 490_000) + 10_000,
                        500_000,
                    )
                    .to_string(),
            ),
            (
                "t3_context_zombie_idle_days",
                settings
                    .t3_context_zombie_idle_days
                    .clamp(1, 60)
                    .to_string(),
            ),
            (
                "t3_context_notify_enabled",
                settings.t3_context_notify_enabled.to_string(),
            ),
            (
                "auto_archive_idle_sessions",
                settings.auto_archive_idle_sessions.to_string(),
            ),
            ("prompt_templates", serde_json::to_string(&settings.prompt_templates).map_err(|e| e.to_string())?),
            (
                "stale_archive_days",
                settings.stale_archive_days.clamp(1, 3650).to_string(),
            ),
        ];
        for (k, v) in pairs {
            tx.execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![k, v],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// One-time migration: if `codex` CLI is detected on this machine and we have not
    /// already run this auto-enable check, append `"codex"` to `enabled_ai_engines` so
    /// upgraded users see Codex immediately without needing to toggle it manually.
    /// If the user later unchecks `"codex"` in Settings, it will never be re-enabled.
    pub fn auto_enable_codex_once_if_detected(&self, codex_available: bool) -> Result<bool, String> {
        if !codex_available {
            return Ok(false);
        }
        let already_done: bool = {
            let conn = self.conn.lock().map_err(|e| e.to_string())?;
            conn.query_row(
                "SELECT value FROM settings WHERE key = 'codex_auto_enabled_done'",
                [],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .as_deref()
            == Some("1")
        };
        if already_done {
            return Ok(false);
        }
        let mut s = self.get_settings()?;
        let mut changed = false;
        if !s.enabled_ai_engines.iter().any(|e| e == "codex") {
            s.enabled_ai_engines.push("codex".to_string());
            self.save_settings(&s)?;
            changed = true;
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('codex_auto_enabled_done', '1')
             ON CONFLICT(key) DO UPDATE SET value = '1'",
            [],
        )
        .map_err(|e| e.to_string())?;
        Ok(changed)
    }

    /// One-time migration: if `orca` CLI is detected on this machine and we have not
    /// already run this auto-enable check, append `"orca"` to `enabled_ai_engines`.
    /// If the user later unchecks `"orca"` in Settings, it will never be re-enabled.
    pub fn auto_enable_orca_once_if_detected(&self, orca_available: bool) -> Result<bool, String> {
        if !orca_available {
            return Ok(false);
        }
        let already_done: bool = {
            let conn = self.conn.lock().map_err(|e| e.to_string())?;
            conn.query_row(
                "SELECT value FROM settings WHERE key = 'orca_auto_enabled_done'",
                [],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .as_deref()
            == Some("1")
        };
        if already_done {
            return Ok(false);
        }
        let mut s = self.get_settings()?;
        let mut changed = false;
        if !s.enabled_ai_engines.iter().any(|e| e == "orca") {
            s.enabled_ai_engines.push("orca".to_string());
            self.save_settings(&s)?;
            changed = true;
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('orca_auto_enabled_done', '1')
             ON CONFLICT(key) DO UPDATE SET value = '1'",
            [],
        )
        .map_err(|e| e.to_string())?;
        Ok(changed)
    }

    // --- Antigravity Session Meta (Pins & Notes) ---

    pub fn get_agy_session_meta_map(&self) -> Result<HashMap<String, (bool, Option<String>)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT conversation_id, pinned, note FROM agy_session_meta")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)? != 0,
                    r.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut map = HashMap::new();
        for row in rows.flatten() {
            map.insert(row.0, (row.1, row.2));
        }
        Ok(map)
    }

    pub fn set_agy_session_pin(&self, conversation_id: &str, pinned: bool) -> Result<(), String> {
        let cid = conversation_id.trim();
        if cid.is_empty() {
            return Err("无效的会话 ID".to_string());
        }
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO agy_session_meta (conversation_id, pinned, note, updated_at)
             VALUES (?1, ?2, NULL, ?3)
             ON CONFLICT(conversation_id) DO UPDATE SET pinned = excluded.pinned, updated_at = excluded.updated_at",
            params![cid, if pinned { 1 } else { 0 }, now],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn set_agy_session_note(&self, conversation_id: &str, note: Option<&str>) -> Result<(), String> {
        let cid = conversation_id.trim();
        if cid.is_empty() {
            return Err("无效的会话 ID".to_string());
        }
        let clean_note = note
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO agy_session_meta (conversation_id, pinned, note, updated_at)
             VALUES (?1, 0, ?2, ?3)
             ON CONFLICT(conversation_id) DO UPDATE SET note = excluded.note, updated_at = excluded.updated_at",
            params![cid, clean_note, now],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    // --- ULTE Telemetry & Token Cache Stats ---

    pub fn get_token_cache_stats(&self) -> Result<TokenCacheStats, String> {
        let ulte = crate::telemetry::get_telemetry_status(self).unwrap_or_default();
        let ulte_total_entries = ulte
            .git_commits_indexed
            .saturating_add(ulte.claude_files_indexed)
            .saturating_add(ulte.t3_threads_indexed)
            .saturating_add(ulte.codex_sessions_indexed)
            .saturating_add(ulte.agy_sessions_indexed)
            .saturating_add(ulte.cc_switch_hourly_rows);
        Ok(TokenCacheStats {
            range_entry_count: ulte_total_entries,
            range_bytes: ulte.estimated_bytes,
            legacy_entry_count: 0,
            legacy_bytes: 0,
        })
    }

    pub fn clear_token_usage_cache(&self) -> Result<u64, String> {
        crate::telemetry::clear_telemetry_locked(self)
    }

    pub fn get_window_geometry(&self) -> Option<WindowGeometry> {
        let conn = self.conn.lock().ok()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'window_geometry'",
                [],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten();
        raw.and_then(|s| serde_json::from_str::<WindowGeometry>(&s).ok())
    }

    pub fn save_window_geometry(&self, geom: &WindowGeometry) {
        if let Ok(json) = serde_json::to_string(geom) {
            if let Ok(conn) = self.conn.lock() {
                let _ = conn.execute(
                    "INSERT INTO settings (key, value) VALUES ('window_geometry', ?1)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![json],
                );
            }
        }
    }

    pub fn get_floating_ball_position(&self) -> Option<FloatingBallPosition> {
        let conn = self.conn.lock().ok()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'floating_ball_pos'",
                [],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten();
        raw.and_then(|s| serde_json::from_str::<FloatingBallPosition>(&s).ok())
    }

    pub fn get_floating_ball_display_mode(&self) -> String {
        let Ok(conn) = self.conn.lock() else {
            return "active".to_string();
        };
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'floating_ball_display_mode'",
                [],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten();
        match raw.as_deref() {
            Some("hover") => "hover".to_string(),
            Some("always") => "always".to_string(),
            _ => "active".to_string(),
        }
    }

    pub fn set_floating_ball_display_mode(&self, mode: &str) -> Result<String, String> {
        let normalized = match mode.trim() {
            "hover" => "hover",
            "always" => "always",
            _ => "active",
        };
        let conn = self.conn.lock().map_err(|_| "获取数据库锁失败".to_string())?;
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('floating_ball_display_mode', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![normalized],
        )
        .map_err(|e| e.to_string())?;
        Ok(normalized.to_string())
    }

    pub fn get_floating_ball_theme(&self) -> String {
        let Ok(conn) = self.conn.lock() else {
            return "obsidian".to_string();
        };
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'floating_ball_theme'",
                [],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten();
        match raw.as_deref() {
            Some("follow") => "follow".to_string(),
            Some("light") => "light".to_string(),
            _ => "obsidian".to_string(),
        }
    }

    pub fn set_floating_ball_theme(&self, theme: &str) -> Result<String, String> {
        let normalized = match theme.trim() {
            "follow" => "follow",
            "light" => "light",
            _ => "obsidian",
        };
        let conn = self.conn.lock().map_err(|_| "获取数据库锁失败".to_string())?;
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('floating_ball_theme', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![normalized],
        )
        .map_err(|e| e.to_string())?;
        Ok(normalized.to_string())
    }

    pub fn get_floating_ball_two_line(&self) -> bool {
        let Ok(conn) = self.conn.lock() else {
            return false;
        };
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'floating_ball_two_line'",
                [],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten();
        matches!(raw.as_deref(), Some("true") | Some("1"))
    }

    pub fn set_floating_ball_two_line(&self, enabled: bool) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|_| "获取数据库锁失败".to_string())?;
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('floating_ball_two_line', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![if enabled { "true" } else { "false" }],
        )
        .map_err(|e| e.to_string())?;
        Ok(enabled)
    }

    pub fn get_floating_ball_max_items(&self) -> u32 {
        let Ok(conn) = self.conn.lock() else {
            return 4;
        };
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'floating_ball_max_items'",
                [],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten();
        raw.and_then(|s| s.parse::<u32>().ok())
            .map(normalize_fb_max_items)
            .unwrap_or(4)
    }

    pub fn set_floating_ball_max_items(&self, max_items: u32) -> Result<u32, String> {
        let normalized = normalize_fb_max_items(max_items);
        let conn = self.conn.lock().map_err(|_| "获取数据库锁失败".to_string())?;
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('floating_ball_max_items', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![normalized.to_string()],
        )
        .map_err(|e| e.to_string())?;
        Ok(normalized)
    }

    pub fn get_floating_ball_show_t3(&self) -> bool {
        let Ok(conn) = self.conn.lock() else {
            return true;
        };
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'floating_ball_show_t3'",
                [],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten();
        raw.map(|v| v != "false" && v != "0").unwrap_or(true)
    }

    pub fn set_floating_ball_show_t3(&self, enabled: bool) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|_| "获取数据库锁失败".to_string())?;
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('floating_ball_show_t3', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![enabled.to_string()],
        )
        .map_err(|e| e.to_string())?;
        Ok(enabled)
    }

    /// Persistent redline notification watermarks for T3 context bloat alerts.
    /// Map key: `"{threadId}::{activeProviderThreadId}"` -> last notified token count.
    /// Special key `"__baseline_initialized__"` = `1` once first-run silent baseline completes.
    pub fn get_t3_context_alert_watermarks(&self) -> Result<HashMap<String, u64>, String> {
        let raw = self.get_setting("t3_context_alert_watermarks_json")?;
        let Some(raw) = raw else {
            return Ok(HashMap::new());
        };
        Ok(serde_json::from_str::<HashMap<String, u64>>(&raw).unwrap_or_default())
    }

    pub fn save_t3_context_alert_watermarks(
        &self,
        watermarks: &HashMap<String, u64>,
    ) -> Result<(), String> {
        let mut trimmed = watermarks.clone();
        if trimmed.len() > 400 {
            let init_val = trimmed.remove("__baseline_initialized__");
            let mut entries: Vec<(String, u64)> = trimmed.into_iter().collect();
            entries.sort_by_key(|a| std::cmp::Reverse(a.1));
            entries.truncate(399);
            trimmed = entries.into_iter().collect();
            if let Some(v) = init_val {
                trimmed.insert("__baseline_initialized__".to_string(), v);
            }
        }
        let json = serde_json::to_string(&trimmed).map_err(|e| e.to_string())?;
        self.set_setting("t3_context_alert_watermarks_json", &json)
    }

    /// Return `(baseline_at_iso, job_id_lower -> seen_at_iso)` for unread completed session red-dots.
    /// On first run, initializes `unread_baseline_at` to `Utc::now()` so historic completed sessions
    /// don't flood the user with unread dots.
    pub fn get_unread_watermarks(&self) -> Result<(String, HashMap<String, String>), String> {
        let conn = self.conn.lock().map_err(|_| "获取数据库锁失败".to_string())?;
        let baseline: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'unread_baseline_at'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let baseline_at = match baseline {
            Some(v) if !v.trim().is_empty() => v,
            _ => {
                let now = Utc::now().to_rfc3339();
                conn.execute(
                    "INSERT INTO settings (key, value) VALUES ('unread_baseline_at', ?1)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![now],
                )
                .map_err(|e| e.to_string())?;
                now
            }
        };

        let mut stmt = conn
            .prepare("SELECT job_id, seen_at FROM session_read_watermarks")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        let mut map = HashMap::new();
        for row in rows.flatten() {
            map.insert(row.0.to_lowercase(), row.1);
        }
        Ok((baseline_at, map))
    }

    pub fn mark_agent_sessions_read(&self, job_ids: &[String], seen_at: &str) -> Result<(), String> {
        if job_ids.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock().map_err(|_| "获取数据库锁失败".to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        for raw in job_ids {
            let id = raw.trim().to_lowercase();
            if id.is_empty() {
                continue;
            }
            tx.execute(
                "INSERT INTO session_read_watermarks (job_id, seen_at) VALUES (?1, ?2)
                 ON CONFLICT(job_id) DO UPDATE SET seen_at = CASE WHEN excluded.seen_at > session_read_watermarks.seen_at THEN excluded.seen_at ELSE session_read_watermarks.seen_at END",
                params![id, seen_at],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())
    }

    pub fn mark_all_agent_sessions_read(&self, now_iso: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|_| "获取数据库锁失败".to_string())?;
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('unread_baseline_at', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![now_iso],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn save_floating_ball_position(&self, pos: &FloatingBallPosition) {
        if let Ok(json) = serde_json::to_string(pos) {
            if let Ok(conn) = self.conn.lock() {
                let _ = conn.execute(
                    "INSERT INTO settings (key, value) VALUES ('floating_ball_pos', ?1)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![json],
                );
            }
        }
    }

    // --- AI Config Workbench Metadata (Skill Tags, Provenance, Presets) ---

    pub fn list_skill_custom_tags(&self) -> Result<BTreeMap<String, Vec<String>>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        Self::list_skill_custom_tags_on(&conn)
    }

    fn list_skill_custom_tags_on(conn: &Connection) -> Result<BTreeMap<String, Vec<String>>, String> {
        let mut stmt = conn
            .prepare("SELECT skill_name, tags_json FROM skill_custom_tags ORDER BY skill_name ASC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                let name: String = r.get(0)?;
                let json: String = r.get(1)?;
                let tags = serde_json::from_str::<Vec<String>>(&json).unwrap_or_default();
                Ok((name, tags))
            })
            .map_err(|e| e.to_string())?;
        let mut out = BTreeMap::new();
        for row in rows {
            let (name, tags) = row.map_err(|e| e.to_string())?;
            if !tags.is_empty() {
                out.insert(name, tags);
            }
        }
        Ok(out)
    }

    pub fn set_skill_custom_tags(&self, skill_name: &str, tags: &[String]) -> Result<Vec<String>, String> {
        let name = skill_name.trim();
        if name.is_empty() {
            return Err("技能名称不能为空".to_string());
        }
        let mut clean = Vec::new();
        let mut seen = HashSet::new();
        for t in tags {
            let trimmed = t.trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_lowercase()) {
                clean.push(trimmed.chars().take(40).collect::<String>());
            }
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        if clean.is_empty() {
            conn.execute("DELETE FROM skill_custom_tags WHERE skill_name = ?1", params![name])
                .map_err(|e| e.to_string())?;
        } else {
            let json = serde_json::to_string(&clean).unwrap_or_else(|_| "[]".to_string());
            let now = Utc::now().to_rfc3339();
            conn.execute(
                "INSERT INTO skill_custom_tags (skill_name, tags_json, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(skill_name) DO UPDATE SET tags_json = excluded.tags_json, updated_at = excluded.updated_at",
                params![name, json, now],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(clean)
    }

    pub fn list_asset_category_overrides(
        &self,
        asset_kind: &str,
    ) -> Result<BTreeMap<String, String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT asset_id, category FROM asset_category_overrides WHERE asset_kind = ?1 ORDER BY asset_id ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![asset_kind], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        let mut out = BTreeMap::new();
        for row in rows {
            let (id, cat) = row.map_err(|e| e.to_string())?;
            out.insert(id, cat);
        }
        Ok(out)
    }

    pub fn set_asset_category_override(
        &self,
        asset_kind: &str,
        asset_id: &str,
        category: Option<&str>,
    ) -> Result<Option<String>, String> {
        let id = asset_id.trim();
        if id.is_empty() {
            return Err("资产标识不能为空".to_string());
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        match category.map(str::trim).filter(|c| !c.is_empty()) {
            None => {
                conn.execute(
                    "DELETE FROM asset_category_overrides WHERE asset_kind = ?1 AND asset_id = ?2",
                    params![asset_kind, id],
                )
                .map_err(|e| e.to_string())?;
                Ok(None)
            }
            Some(cat) => {
                let now = Utc::now().to_rfc3339();
                conn.execute(
                    "INSERT INTO asset_category_overrides (asset_kind, asset_id, category, updated_at)
                     VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(asset_kind, asset_id) DO UPDATE SET category = excluded.category, updated_at = excluded.updated_at",
                    params![asset_kind, id, cat, now],
                )
                .map_err(|e| e.to_string())?;
                Ok(Some(cat.to_string()))
            }
        }
    }

    pub fn list_asset_custom_tags(
        &self,
        asset_kind: &str,
    ) -> Result<BTreeMap<String, Vec<String>>, String> {
        if asset_kind == "skill" {
            return self.list_skill_custom_tags();
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT asset_id, tags_json FROM asset_custom_tags WHERE asset_kind = ?1 ORDER BY asset_id ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![asset_kind], |r| {
                let id: String = r.get(0)?;
                let json: String = r.get(1)?;
                let tags = serde_json::from_str::<Vec<String>>(&json).unwrap_or_default();
                Ok((id, tags))
            })
            .map_err(|e| e.to_string())?;
        let mut out = BTreeMap::new();
        for row in rows {
            let (id, tags) = row.map_err(|e| e.to_string())?;
            if !tags.is_empty() {
                out.insert(id, tags);
            }
        }
        Ok(out)
    }

    pub fn set_asset_custom_tags(
        &self,
        asset_kind: &str,
        asset_id: &str,
        tags: &[String],
    ) -> Result<Vec<String>, String> {
        if asset_kind == "skill" {
            return self.set_skill_custom_tags(asset_id, tags);
        }
        let id = asset_id.trim();
        if id.is_empty() {
            return Err("资产标识不能为空".to_string());
        }
        let mut clean = Vec::new();
        let mut seen = HashSet::new();
        for t in tags {
            let trimmed = t.trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_lowercase()) {
                clean.push(trimmed.chars().take(40).collect::<String>());
            }
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        if clean.is_empty() {
            conn.execute(
                "DELETE FROM asset_custom_tags WHERE asset_kind = ?1 AND asset_id = ?2",
                params![asset_kind, id],
            )
            .map_err(|e| e.to_string())?;
        } else {
            let json = serde_json::to_string(&clean).unwrap_or_else(|_| "[]".to_string());
            let now = Utc::now().to_rfc3339();
            conn.execute(
                "INSERT INTO asset_custom_tags (asset_kind, asset_id, tags_json, updated_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(asset_kind, asset_id) DO UPDATE SET tags_json = excluded.tags_json, updated_at = excluded.updated_at",
                params![asset_kind, id, json, now],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(clean)
    }

    pub fn list_asset_usage_cache(
        &self,
    ) -> Result<(AssetUsageCacheMap, Option<String>), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT asset_kind, asset_id, invoke_count, mention_count, session_count, last_used_at, scanned_at
                 FROM asset_usage_cache",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok(AssetUsageCacheRow {
                    asset_kind: r.get(0)?,
                    asset_id: r.get(1)?,
                    invoke_count: r.get::<_, i64>(2)?.max(0) as u64,
                    mention_count: r.get::<_, i64>(3)?.max(0) as u64,
                    session_count: r.get::<_, i64>(4)?.max(0) as u64,
                    last_used_at: r.get(5)?,
                    scanned_at: r.get(6)?,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut map = HashMap::new();
        let mut latest_scan: Option<String> = None;
        for row in rows {
            let item = row.map_err(|e| e.to_string())?;
            if latest_scan.as_deref() < Some(item.scanned_at.as_str()) {
                latest_scan = Some(item.scanned_at.clone());
            }
            map.insert((item.asset_kind.clone(), item.asset_id.clone()), item);
        }
        Ok((map, latest_scan))
    }

    pub fn replace_asset_usage_cache(&self, rows: &[AssetUsageCacheRow]) -> Result<(), String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM asset_usage_cache", [])
            .map_err(|e| e.to_string())?;
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO asset_usage_cache
                     (asset_kind, asset_id, invoke_count, mention_count, session_count, last_used_at, scanned_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                )
                .map_err(|e| e.to_string())?;
            for r in rows {
                stmt.execute(params![
                    r.asset_kind,
                    r.asset_id,
                    r.invoke_count as i64,
                    r.mention_count as i64,
                    r.session_count as i64,
                    r.last_used_at,
                    r.scanned_at,
                ])
                .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn list_asset_trash(&self) -> Result<Vec<AssetTrashRow>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, asset_kind, asset_id, display_name, category, original_path, trash_path,
                        cc_switch_row_json, engine_configs_json, size_bytes, deleted_at
                 FROM asset_trash
                 ORDER BY deleted_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok(AssetTrashRow {
                    id: r.get(0)?,
                    asset_kind: r.get(1)?,
                    asset_id: r.get(2)?,
                    display_name: r.get(3)?,
                    category: r.get(4)?,
                    original_path: r.get(5)?,
                    trash_path: r.get(6)?,
                    cc_switch_row_json: r.get(7)?,
                    engine_configs_json: r.get(8)?,
                    size_bytes: r.get::<_, i64>(9)?.max(0) as u64,
                    deleted_at: r.get(10)?,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub fn get_asset_trash(&self, id: &str) -> Result<Option<AssetTrashRow>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, asset_kind, asset_id, display_name, category, original_path, trash_path,
                        cc_switch_row_json, engine_configs_json, size_bytes, deleted_at
                 FROM asset_trash
                 WHERE id = ?1",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query_map(params![id], |r| {
                Ok(AssetTrashRow {
                    id: r.get(0)?,
                    asset_kind: r.get(1)?,
                    asset_id: r.get(2)?,
                    display_name: r.get(3)?,
                    category: r.get(4)?,
                    original_path: r.get(5)?,
                    trash_path: r.get(6)?,
                    cc_switch_row_json: r.get(7)?,
                    engine_configs_json: r.get(8)?,
                    size_bytes: r.get::<_, i64>(9)?.max(0) as u64,
                    deleted_at: r.get(10)?,
                })
            })
            .map_err(|e| e.to_string())?;
        match rows.next() {
            Some(Ok(row)) => Ok(Some(row)),
            Some(Err(e)) => Err(e.to_string()),
            None => Ok(None),
        }
    }

    pub fn insert_asset_trash(&self, row: &AssetTrashRow) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO asset_trash
             (id, asset_kind, asset_id, display_name, category, original_path, trash_path,
              cc_switch_row_json, engine_configs_json, size_bytes, deleted_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                row.id,
                row.asset_kind,
                row.asset_id,
                row.display_name,
                row.category,
                row.original_path,
                row.trash_path,
                row.cc_switch_row_json,
                row.engine_configs_json,
                row.size_bytes as i64,
                row.deleted_at,
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn delete_asset_trash(&self, id: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let n = conn
            .execute("DELETE FROM asset_trash WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        Ok(n > 0)
    }

    pub fn list_project_skill_provenance(
        &self,
        project_path: &str,
    ) -> Result<HashMap<String, ProjectSkillProvenance>, String> {
        let pkey = path_key(project_path);
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT project_key, skill_name, source_kind, source_ref, write_scope, source_mtime, installed_at
                 FROM project_skill_provenance WHERE project_key = ?1",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![pkey], |r| {
                Ok(ProjectSkillProvenance {
                    project_key: r.get(0)?,
                    skill_name: r.get(1)?,
                    source_kind: r.get(2)?,
                    source_ref: r.get(3)?,
                    write_scope: r.get(4)?,
                    source_mtime: r.get(5)?,
                    installed_at: r.get(6)?,
                    has_source_update: false,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut map = HashMap::new();
        for row in rows {
            let p = row.map_err(|e| e.to_string())?;
            map.insert(p.skill_name.clone(), p);
        }
        Ok(map)
    }

    pub fn list_all_project_skill_provenance(&self) -> Result<Vec<ProjectSkillProvenance>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        Self::list_all_project_skill_provenance_on(&conn)
    }

    fn list_all_project_skill_provenance_on(conn: &Connection) -> Result<Vec<ProjectSkillProvenance>, String> {
        let mut stmt = conn
            .prepare(
                "SELECT project_key, skill_name, source_kind, source_ref, write_scope, source_mtime, installed_at
                 FROM project_skill_provenance ORDER BY project_key ASC, skill_name ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok(ProjectSkillProvenance {
                    project_key: r.get(0)?,
                    skill_name: r.get(1)?,
                    source_kind: r.get(2)?,
                    source_ref: r.get(3)?,
                    write_scope: r.get(4)?,
                    source_mtime: r.get(5)?,
                    installed_at: r.get(6)?,
                    has_source_update: false,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn upsert_project_skill_provenance(
        &self,
        project_path: &str,
        skill_name: &str,
        source_kind: &str,
        source_ref: &str,
        write_scope: &str,
        source_mtime: Option<i64>,
    ) -> Result<(), String> {
        let pkey = path_key(project_path);
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO project_skill_provenance (project_key, skill_name, source_kind, source_ref, write_scope, source_mtime, installed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(project_key, skill_name) DO UPDATE SET
               source_kind = excluded.source_kind,
               source_ref = excluded.source_ref,
               write_scope = excluded.write_scope,
               source_mtime = excluded.source_mtime,
               installed_at = excluded.installed_at",
            params![pkey, skill_name, source_kind, source_ref, write_scope, source_mtime, now],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn delete_project_skill_provenance(
        &self,
        project_path: &str,
        skill_name: &str,
    ) -> Result<(), String> {
        let pkey = path_key(project_path);
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM project_skill_provenance WHERE project_key = ?1 AND skill_name = ?2",
            params![pkey, skill_name],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn list_ai_presets(&self) -> Result<Vec<AiConfigPreset>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        Self::list_ai_presets_on(&conn)
    }

    fn list_ai_presets_on(conn: &Connection) -> Result<Vec<AiConfigPreset>, String> {
        let mut stmt = conn
            .prepare(
                "SELECT id, name, description, payload_json, created_at, updated_at
                 FROM ai_config_presets ORDER BY updated_at DESC, name ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                let payload_json: String = r.get(3)?;
                let payload = serde_json::from_str::<AiPresetPayload>(&payload_json)
                    .unwrap_or_default();
                Ok(AiConfigPreset {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    description: r.get(2)?,
                    is_builtin: false,
                    payload,
                    created_at: r.get(4)?,
                    updated_at: r.get(5)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn get_ai_preset(&self, id: &str) -> Result<Option<AiConfigPreset>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT id, name, description, payload_json, created_at, updated_at
             FROM ai_config_presets WHERE id = ?1",
            params![id],
            |r| {
                let payload_json: String = r.get(3)?;
                let payload = serde_json::from_str::<AiPresetPayload>(&payload_json)
                    .unwrap_or_default();
                Ok(AiConfigPreset {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    description: r.get(2)?,
                    is_builtin: false,
                    payload,
                    created_at: r.get(4)?,
                    updated_at: r.get(5)?,
                })
            },
        )
        .optional()
        .map_err(|e| e.to_string())
    }

    pub fn save_ai_preset(&self, input: SaveAiPresetInput) -> Result<AiConfigPreset, String> {
        let name = input.name.trim().to_string();
        if name.is_empty() {
            return Err("预设名称不能为空".to_string());
        }
        let now = Utc::now().to_rfc3339();
        let id = input
            .id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && !s.starts_with("builtin:"))
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let existing_created = self
            .get_ai_preset(&id)?
            .map(|p| p.created_at)
            .unwrap_or_else(|| now.clone());
        let payload_json =
            serde_json::to_string(&input.payload).map_err(|e| format!("序列化预设失败: {e}"))?;
        let preset = AiConfigPreset {
            id: id.clone(),
            name,
            description: input.description.trim().to_string(),
            is_builtin: false,
            payload: input.payload,
            created_at: existing_created.clone(),
            updated_at: now.clone(),
        };
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO ai_config_presets (id, name, description, payload_json, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               description = excluded.description,
               payload_json = excluded.payload_json,
               updated_at = excluded.updated_at",
            params![
                preset.id,
                preset.name,
                preset.description,
                payload_json,
                preset.created_at,
                preset.updated_at
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(preset)
    }

    pub fn delete_ai_preset(&self, id: &str) -> Result<(), String> {
        if id.starts_with("builtin:") {
            return Err("内置建议模板不可删除".to_string());
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM ai_config_presets WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    // --- Retro Archives & Next-Period Flags ---

    fn row_to_retro_archive(r: &rusqlite::Row<'_>) -> rusqlite::Result<RetroArchiveRecord> {
        let flags_raw: String = r.get(6)?;
        let flags: Vec<RetroFlagItem> =
            serde_json::from_str(&flags_raw).unwrap_or_default();
        Ok(RetroArchiveRecord {
            id: r.get(0)?,
            title: r.get(1)?,
            start_date: r.get(2)?,
            end_date: r.get(3)?,
            mode: r.get(4)?,
            markdown: r.get(5)?,
            flags,
            created_at: r.get(7)?,
            updated_at: r.get(8)?,
        })
    }

    pub fn list_retro_archives(&self, limit: usize) -> Result<Vec<RetroArchiveRecord>, String> {
        let conn = self.lock_read()?;
        Self::list_retro_archives_on(&conn, limit.clamp(1, 200) as i64)
    }

    fn list_retro_archives_on(conn: &Connection, cap: i64) -> Result<Vec<RetroArchiveRecord>, String> {
        let mut stmt = conn
            .prepare(
                "SELECT id, title, start_date, end_date, mode, markdown, flags_json, created_at, updated_at
                 FROM retro_archives
                 ORDER BY created_at DESC
                 LIMIT ?1",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![cap], Self::row_to_retro_archive)
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())
    }

    pub fn save_retro_archive(
        &self,
        input: SaveRetroArchiveInput,
    ) -> Result<RetroArchiveRecord, String> {
        let title = input.title.trim().to_string();
        if title.is_empty() {
            return Err("复盘标题不能为空".to_string());
        }
        let now = Utc::now().to_rfc3339();
        let id = input
            .id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string());

        let clean_flags: Vec<RetroFlagItem> = input
            .flags
            .into_iter()
            .filter_map(|mut f| {
                let txt = f.text.trim().to_string();
                if txt.is_empty() {
                    return None;
                }
                if f.id.trim().is_empty() {
                    f.id = Uuid::new_v4().to_string();
                }
                f.text = txt;
                Some(f)
            })
            .collect();
        let flags_json =
            serde_json::to_string(&clean_flags).map_err(|e| format!("序列化 Flag 失败: {e}"))?;
        let mode = match input.mode.trim() {
            "briefing" => "briefing".to_string(),
            "audit" => "audit".to_string(),
            _ => "workload".to_string(),
        };

        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let existing_created: Option<String> = conn
            .query_row(
                "SELECT created_at FROM retro_archives WHERE id = ?1",
                params![&id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let created_at = existing_created.unwrap_or_else(|| now.clone());

        conn.execute(
            "INSERT INTO retro_archives (id, title, start_date, end_date, mode, markdown, flags_json, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(id) DO UPDATE SET
               title = excluded.title,
               start_date = excluded.start_date,
               end_date = excluded.end_date,
               mode = excluded.mode,
               markdown = excluded.markdown,
               flags_json = excluded.flags_json,
               updated_at = excluded.updated_at",
            params![
                id,
                title,
                input.start_date.trim(),
                input.end_date.trim(),
                mode,
                input.markdown,
                flags_json,
                created_at,
                now
            ],
        )
        .map_err(|e| e.to_string())?;

        Ok(RetroArchiveRecord {
            id,
            title,
            start_date: input.start_date.trim().to_string(),
            end_date: input.end_date.trim().to_string(),
            mode,
            markdown: input.markdown,
            flags: clean_flags,
            created_at,
            updated_at: now,
        })
    }

    pub fn toggle_retro_flag(
        &self,
        archive_id: &str,
        flag_id: &str,
        done: bool,
    ) -> Result<RetroArchiveRecord, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut record: RetroArchiveRecord = conn
            .query_row(
                "SELECT id, title, start_date, end_date, mode, markdown, flags_json, created_at, updated_at
                 FROM retro_archives WHERE id = ?1",
                params![archive_id],
                Self::row_to_retro_archive,
            )
            .optional()
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "未找到指定的复盘归档".to_string())?;

        let now = Utc::now().to_rfc3339();
        let mut found = false;
        for f in &mut record.flags {
            if f.id == flag_id {
                f.done = done;
                f.done_at = if done { Some(now.clone()) } else { None };
                found = true;
                break;
            }
        }
        if !found {
            return Err("未找到指定的待接续 Flag".to_string());
        }
        let flags_json =
            serde_json::to_string(&record.flags).map_err(|e| format!("序列化 Flag 失败: {e}"))?;
        record.updated_at = now.clone();
        conn.execute(
            "UPDATE retro_archives SET flags_json = ?1, updated_at = ?2 WHERE id = ?3",
            params![flags_json, now, archive_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(record)
    }

    pub fn delete_retro_archive(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM retro_archives WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    // --- Showcase Curation Overrides & Manual Milestones ---

    fn row_to_showcase_override(r: &rusqlite::Row<'_>) -> rusqlite::Result<ShowcaseOverrideRecord> {
        let highlights_json: String = r.get(6)?;
        let highlights: Vec<String> =
            serde_json::from_str(&highlights_json).unwrap_or_default();
        Ok(ShowcaseOverrideRecord {
            item_key: r.get(0)?,
            item_kind: r.get(1)?,
            inclusion: r.get(2)?,
            is_flagship: r.get::<_, i64>(3)? != 0,
            category: r.get(4)?,
            pitch: r.get(5)?,
            highlights,
            cover_image: r.get(7)?,
            display_name_override: r.get(8)?,
            group_override: r.get(9)?,
            updated_at: r.get(10)?,
        })
    }

    pub fn list_showcase_overrides(&self) -> Result<Vec<ShowcaseOverrideRecord>, String> {
        let conn = self.lock_read()?;
        Self::list_showcase_overrides_on(&conn)
    }

    fn list_showcase_overrides_on(conn: &Connection) -> Result<Vec<ShowcaseOverrideRecord>, String> {
        let mut stmt = conn
            .prepare(
                "SELECT item_key, item_kind, inclusion, is_flagship, category, pitch, highlights_json, cover_image, display_name_override, group_override, updated_at
                 FROM showcase_overrides
                 ORDER BY updated_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], Self::row_to_showcase_override)
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn get_showcase_override(
        &self,
        item_key: &str,
    ) -> Result<Option<ShowcaseOverrideRecord>, String> {
        let conn = self.lock_read()?;
        conn.query_row(
            "SELECT item_key, item_kind, inclusion, is_flagship, category, pitch, highlights_json, cover_image, display_name_override, group_override, updated_at
             FROM showcase_overrides WHERE item_key = ?1",
            params![item_key],
            Self::row_to_showcase_override,
        )
        .optional()
        .map_err(|e| e.to_string())
    }

    pub fn upsert_showcase_override(
        &self,
        input: UpsertShowcaseOverrideInput,
    ) -> Result<ShowcaseOverrideRecord, String> {
        let item_key = input.item_key.trim().to_string();
        if item_key.is_empty() {
            return Err("itemKey 不能为空".to_string());
        }
        let item_kind = match input.item_kind.trim().to_lowercase().as_str() {
            "project" => "project".to_string(),
            "cli" => "cli".to_string(),
            "skill" => "skill".to_string(),
            other => return Err(format!("不支持的成果类型: {other}")),
        };
        let existing = self.get_showcase_override(&item_key)?;
        let inclusion = match input.inclusion.as_deref() {
            Some("include") => "include".to_string(),
            Some("exclude") => "exclude".to_string(),
            Some("auto") => "auto".to_string(),
            Some(other) => return Err(format!("不支持的收录状态: {other}")),
            None => existing
                .as_ref()
                .map(|e| e.inclusion.clone())
                .unwrap_or_else(|| "auto".to_string()),
        };
        let is_flagship = input
            .is_flagship
            .unwrap_or_else(|| existing.as_ref().map(|e| e.is_flagship).unwrap_or(false));
        let category = match input.category {
            Some(Some(raw)) => {
                let norm = crate::showcase::normalize_showcase_category(&raw)
                    .ok_or_else(|| format!("不支持的成果形态: {raw}"))?;
                Some(norm.to_string())
            }
            Some(None) => None,
            None => existing.as_ref().and_then(|e| e.category.clone()),
        };
        let pitch = match input.pitch {
            Some(Some(raw)) => {
                let trimmed = raw.trim().to_string();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.chars().take(240).collect())
                }
            }
            Some(None) => None,
            None => existing.as_ref().and_then(|e| e.pitch.clone()),
        };
        let highlights = match input.highlights {
            Some(list) => list
                .into_iter()
                .map(|s| s.trim().chars().take(80).collect::<String>())
                .filter(|s| !s.is_empty())
                .take(8)
                .collect(),
            None => existing
                .as_ref()
                .map(|e| e.highlights.clone())
                .unwrap_or_default(),
        };
        let cover_image = existing.as_ref().and_then(|e| e.cover_image.clone());
        let display_name_override = match input.display_name_override {
            Some(Some(raw)) => {
                let trimmed = raw.trim().to_string();
                if trimmed.is_empty() { None } else { Some(trimmed.chars().take(80).collect()) }
            }
            Some(None) => None,
            None => existing
                .as_ref()
                .and_then(|e| e.display_name_override.clone()),
        };
        let group_override = match input.group_override {
            Some(Some(raw)) => {
                let trimmed = raw.trim().to_string();
                if trimmed.is_empty() { None } else { Some(trimmed.chars().take(60).collect()) }
            }
            Some(None) => None,
            None => existing.as_ref().and_then(|e| e.group_override.clone()),
        };
        let now = Utc::now().to_rfc3339();
        let highlights_json =
            serde_json::to_string(&highlights).unwrap_or_else(|_| "[]".to_string());

        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO showcase_overrides
                (item_key, item_kind, inclusion, is_flagship, category, pitch, highlights_json, cover_image, display_name_override, group_override, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(item_key) DO UPDATE SET
                item_kind = excluded.item_kind,
                inclusion = excluded.inclusion,
                is_flagship = excluded.is_flagship,
                category = excluded.category,
                pitch = excluded.pitch,
                highlights_json = excluded.highlights_json,
                cover_image = excluded.cover_image,
                display_name_override = excluded.display_name_override,
                group_override = excluded.group_override,
                updated_at = excluded.updated_at",
            params![
                item_key,
                item_kind,
                inclusion,
                if is_flagship { 1 } else { 0 },
                category,
                pitch,
                highlights_json,
                cover_image,
                display_name_override,
                group_override,
                now
            ],
        )
        .map_err(|e| e.to_string())?;
        drop(conn);

        Ok(ShowcaseOverrideRecord {
            item_key,
            item_kind,
            inclusion,
            is_flagship,
            category,
            pitch,
            highlights,
            cover_image,
            display_name_override,
            group_override,
            updated_at: now,
        })
    }

    pub fn set_showcase_cover_filename(
        &self,
        item_key: &str,
        item_kind: &str,
        cover_image: Option<String>,
    ) -> Result<ShowcaseOverrideRecord, String> {
        let key = item_key.trim();
        if key.is_empty() {
            return Err("itemKey 不能为空".to_string());
        }
        let existing = self.get_showcase_override(key)?;
        let kind = existing
            .as_ref()
            .map(|e| e.item_kind.clone())
            .unwrap_or_else(|| item_kind.to_string());
        let inclusion = existing
            .as_ref()
            .map(|e| e.inclusion.clone())
            .unwrap_or_else(|| "auto".to_string());
        let is_flagship = existing.as_ref().map(|e| e.is_flagship).unwrap_or(false);
        let category = existing.as_ref().and_then(|e| e.category.clone());
        let pitch = existing.as_ref().and_then(|e| e.pitch.clone());
        let highlights = existing
            .as_ref()
            .map(|e| e.highlights.clone())
            .unwrap_or_default();
        let display_name_override = existing
            .as_ref()
            .and_then(|e| e.display_name_override.clone());
        let group_override = existing.as_ref().and_then(|e| e.group_override.clone());
        let now = Utc::now().to_rfc3339();
        let highlights_json =
            serde_json::to_string(&highlights).unwrap_or_else(|_| "[]".to_string());

        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO showcase_overrides
                (item_key, item_kind, inclusion, is_flagship, category, pitch, highlights_json, cover_image, display_name_override, group_override, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(item_key) DO UPDATE SET
                cover_image = excluded.cover_image,
                updated_at = excluded.updated_at",
            params![
                key,
                kind,
                inclusion,
                if is_flagship { 1 } else { 0 },
                category,
                pitch,
                highlights_json,
                cover_image,
                display_name_override,
                group_override,
                now
            ],
        )
        .map_err(|e| e.to_string())?;
        drop(conn);

        Ok(ShowcaseOverrideRecord {
            item_key: key.to_string(),
            item_kind: kind,
            inclusion,
            is_flagship,
            category,
            pitch,
            highlights,
            cover_image,
            display_name_override,
            group_override,
            updated_at: now,
        })
    }

    pub fn list_showcase_milestones(&self) -> Result<Vec<ShowcaseMilestoneRecord>, String> {
        let conn = self.lock_read()?;
        Self::list_showcase_milestones_on(&conn)
    }

    fn list_showcase_milestones_on(conn: &Connection) -> Result<Vec<ShowcaseMilestoneRecord>, String> {
        let mut stmt = conn
            .prepare(
                "SELECT id, item_key, date, version, title, detail, created_at
                 FROM showcase_milestones
                 ORDER BY date DESC, created_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok(ShowcaseMilestoneRecord {
                    id: r.get(0)?,
                    item_key: r.get(1)?,
                    date: r.get(2)?,
                    version: r.get(3)?,
                    title: r.get(4)?,
                    detail: r.get(5)?,
                    created_at: r.get(6)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn add_showcase_milestone(
        &self,
        input: AddShowcaseMilestoneInput,
    ) -> Result<ShowcaseMilestoneRecord, String> {
        let item_key = input.item_key.trim().to_string();
        let date = input.date.trim().to_string();
        let title = input.title.trim().to_string();
        if item_key.is_empty() {
            return Err("itemKey 不能为空".to_string());
        }
        if chrono::NaiveDate::parse_from_str(&date, "%Y-%m-%d").is_err() {
            return Err(format!("里程碑日期格式需为 YYYY-MM-DD，当前值: {date}"));
        }
        if title.is_empty() {
            return Err("里程碑标题不能为空".to_string());
        }
        let version = input
            .version
            .map(|v| v.trim().chars().take(40).collect::<String>())
            .filter(|v| !v.is_empty());
        let detail = input
            .detail
            .map(|d| d.trim().chars().take(400).collect::<String>())
            .filter(|d| !d.is_empty());
        let rec = ShowcaseMilestoneRecord {
            id: Uuid::new_v4().to_string(),
            item_key,
            date,
            version,
            title: title.chars().take(120).collect(),
            detail,
            created_at: Utc::now().to_rfc3339(),
        };
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO showcase_milestones (id, item_key, date, version, title, detail, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                rec.id,
                rec.item_key,
                rec.date,
                rec.version,
                rec.title,
                rec.detail,
                rec.created_at
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(rec)
    }

    pub fn delete_showcase_milestone(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM showcase_milestones WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    // --- Bookmarks (Extensible Local Favorites) ---

    fn row_to_bookmark(r: &rusqlite::Row<'_>) -> rusqlite::Result<BookmarkRecord> {
        let tags_raw: String = r.get(12)?;
        let tags: Vec<String> = serde_json::from_str(&tags_raw).unwrap_or_default();
        Ok(BookmarkRecord {
            id: r.get(0)?,
            entity_kind: r.get(1)?,
            entity_key: r.get(2)?,
            engine: r.get(3)?,
            raw_id: r.get(4)?,
            title_snapshot: r.get(5)?,
            subtitle_snapshot: r.get(6)?,
            project_id: r.get(7)?,
            project_name: r.get(8)?,
            project_path: r.get(9)?,
            source_updated_at: r.get(10)?,
            note: r.get(11)?,
            tags,
            created_at: r.get(13)?,
            updated_at: r.get(14)?,
        })
    }

    pub fn list_bookmarks(&self, entity_kind: Option<&str>) -> Result<Vec<BookmarkRecord>, String> {
        let conn = self.lock_read()?;
        Self::list_bookmarks_on(&conn, entity_kind)
    }

    fn list_bookmarks_on(conn: &Connection, entity_kind: Option<&str>) -> Result<Vec<BookmarkRecord>, String> {
        if let Some(kind) = entity_kind.map(str::trim).filter(|k| !k.is_empty()) {
            let mut stmt = conn
                .prepare(
                    "SELECT id, entity_kind, entity_key, engine, raw_id, title_snapshot, subtitle_snapshot,
                            project_id, project_name, project_path, source_updated_at, note, tags_json, created_at, updated_at
                     FROM bookmarks
                     WHERE entity_kind = ?1
                     ORDER BY updated_at DESC, created_at DESC",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![kind], Self::row_to_bookmark)
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
        } else {
            let mut stmt = conn
                .prepare(
                    "SELECT id, entity_kind, entity_key, engine, raw_id, title_snapshot, subtitle_snapshot,
                            project_id, project_name, project_path, source_updated_at, note, tags_json, created_at, updated_at
                     FROM bookmarks
                     ORDER BY updated_at DESC, created_at DESC",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], Self::row_to_bookmark)
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
        }
    }

    pub fn list_bookmarked_session_keys(&self) -> Result<HashSet<String>, String> {
        let conn = self.lock_read()?;
        let mut stmt = conn
            .prepare("SELECT entity_key, engine, raw_id FROM bookmarks WHERE entity_kind = 'session'")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut set = HashSet::new();
        for (ek, eng, rid) in rows.flatten() {
            let trimmed = ek.trim();
            if !trimmed.is_empty() {
                set.insert(trimmed.to_string());
            }
            if let (Some(e), Some(r)) = (eng.as_deref(), rid.as_deref()) {
                let et = e.trim();
                let rt = r.trim();
                if !et.is_empty() && !rt.is_empty() {
                    set.insert(format!("{et}:{rt}"));
                }
            }
        }
        Ok(set)
    }

    pub fn list_starred_project_ids(&self) -> Result<HashSet<String>, String> {
        let conn = self.lock_read()?;
        let mut stmt = conn
            .prepare("SELECT entity_key FROM bookmarks WHERE entity_kind = 'project'")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        let mut set = HashSet::new();
        for ek in rows.flatten() {
            let trimmed = ek.trim();
            if !trimmed.is_empty() {
                set.insert(trimmed.to_string());
            }
        }
        Ok(set)
    }

    pub fn upsert_bookmark(&self, input: UpsertBookmarkInput) -> Result<BookmarkRecord, String> {
        let kind = input.entity_kind.trim().to_ascii_lowercase();
        if kind.is_empty() {
            return Err("entity_kind 不能为空".to_string());
        }
        let key = input.entity_key.trim().to_string();
        if key.is_empty() {
            return Err("entity_key 不能为空".to_string());
        }

        let clean_opt = |v: Option<String>, max_chars: usize| -> Option<String> {
            v.map(|s| s.trim().chars().take(max_chars).collect::<String>())
                .filter(|s| !s.is_empty())
        };

        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let existing: Option<BookmarkRecord> = conn
            .query_row(
                "SELECT id, entity_kind, entity_key, engine, raw_id, title_snapshot, subtitle_snapshot,
                        project_id, project_name, project_path, source_updated_at, note, tags_json, created_at, updated_at
                 FROM bookmarks WHERE entity_kind = ?1 AND entity_key = ?2",
                params![&kind, &key],
                Self::row_to_bookmark,
            )
            .optional()
            .map_err(|e| e.to_string())?;

        let now = Utc::now().to_rfc3339();
        let id = existing
            .as_ref()
            .map(|e| e.id.clone())
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let created_at = existing
            .as_ref()
            .map(|e| e.created_at.clone())
            .unwrap_or_else(|| now.clone());

        let engine = match input.engine {
            Some(v) => clean_opt(v, 32),
            None => existing.as_ref().and_then(|e| e.engine.clone()),
        };
        let raw_id = match input.raw_id {
            Some(v) => clean_opt(v, 200),
            None => existing.as_ref().and_then(|e| e.raw_id.clone()),
        };
        let title_snapshot = match input.title_snapshot {
            Some(t) => {
                let trimmed: String = t.trim().chars().take(240).collect();
                if trimmed.is_empty() {
                    existing
                        .as_ref()
                        .map(|e| e.title_snapshot.clone())
                        .unwrap_or_else(|| key.clone())
                } else {
                    trimmed
                }
            }
            None => existing
                .as_ref()
                .map(|e| e.title_snapshot.clone())
                .unwrap_or_else(|| key.clone()),
        };
        let subtitle_snapshot = match input.subtitle_snapshot {
            Some(v) => clean_opt(v, 400),
            None => existing.as_ref().and_then(|e| e.subtitle_snapshot.clone()),
        };
        let project_id = match input.project_id {
            Some(v) => clean_opt(v, 100),
            None => existing.as_ref().and_then(|e| e.project_id.clone()),
        };
        let project_name = match input.project_name {
            Some(v) => clean_opt(v, 160),
            None => existing.as_ref().and_then(|e| e.project_name.clone()),
        };
        let project_path = match input.project_path {
            Some(v) => clean_opt(v, 500),
            None => existing.as_ref().and_then(|e| e.project_path.clone()),
        };
        let source_updated_at = match input.source_updated_at {
            Some(v) => clean_opt(v, 64),
            None => existing.as_ref().and_then(|e| e.source_updated_at.clone()),
        };
        let note = match input.note {
            Some(v) => clean_opt(v, 500),
            None => existing.as_ref().and_then(|e| e.note.clone()),
        };
        let tags: Vec<String> = match input.tags {
            Some(list) => {
                let mut seen = HashSet::new();
                let mut cleaned = Vec::new();
                for t in list {
                    let s: String = t.trim().chars().take(32).collect();
                    if !s.is_empty() && seen.insert(s.to_lowercase()) {
                        cleaned.push(s);
                    }
                    if cleaned.len() >= 12 {
                        break;
                    }
                }
                cleaned
            }
            None => existing.map(|e| e.tags).unwrap_or_default(),
        };
        let tags_json = serde_json::to_string(&tags).unwrap_or_else(|_| "[]".to_string());

        conn.execute(
            "INSERT INTO bookmarks
                (id, entity_kind, entity_key, engine, raw_id, title_snapshot, subtitle_snapshot,
                 project_id, project_name, project_path, source_updated_at, note, tags_json, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
             ON CONFLICT(entity_kind, entity_key) DO UPDATE SET
                engine = excluded.engine,
                raw_id = excluded.raw_id,
                title_snapshot = excluded.title_snapshot,
                subtitle_snapshot = excluded.subtitle_snapshot,
                project_id = excluded.project_id,
                project_name = excluded.project_name,
                project_path = excluded.project_path,
                source_updated_at = excluded.source_updated_at,
                note = excluded.note,
                tags_json = excluded.tags_json,
                updated_at = excluded.updated_at",
            params![
                id,
                kind,
                key,
                engine,
                raw_id,
                title_snapshot,
                subtitle_snapshot,
                project_id,
                project_name,
                project_path,
                source_updated_at,
                note,
                tags_json,
                created_at,
                now
            ],
        )
        .map_err(|e| e.to_string())?;

        Ok(BookmarkRecord {
            id,
            entity_kind: kind,
            entity_key: key,
            engine,
            raw_id,
            title_snapshot,
            subtitle_snapshot,
            project_id,
            project_name,
            project_path,
            source_updated_at,
            note,
            tags,
            created_at,
            updated_at: now,
        })
    }

    pub fn remove_bookmark(&self, entity_kind: &str, entity_key: &str) -> Result<bool, String> {
        let kind = entity_kind.trim().to_ascii_lowercase();
        let key = entity_key.trim();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let affected = conn
            .execute(
                "DELETE FROM bookmarks WHERE entity_kind = ?1 AND entity_key = ?2",
                params![kind, key],
            )
            .map_err(|e| e.to_string())?;
        Ok(affected > 0)
    }

    // --- Backup Export / Import ---

    const BACKUP_STATE_KEYS: &'static [&'static str] = &[
        "project_t3_sync_baselines",
        "project_orca_sync_baselines",
        "orca_pending_stage_sync_ids",
        "project_t3_archive_snapshots",
        "project_stealth_archive_snapshots",
        "archive_state_v1",
        "codex_auto_enabled_done",
        "orca_auto_enabled_done",
    ];

    pub fn export_backup(&self) -> Result<BackupPayload, String> {
        // Pin all queries to one WAL snapshot, including settings and child rows.
        let mut reader = self.lock_read()?;
        let conn = reader.transaction().map_err(|e| e.to_string())?;
        let settings = Self::get_settings_on(&conn)?;
        let scan_roots = Self::list_scan_roots_on(&conn)?;
        let ignored_directories = Self::list_ignored_directories_on(&conn)?;
        let projects = Self::list_projects_on(&conn)?;
        let skill_custom_tags = Self::list_skill_custom_tags_on(&conn)?;
        let ai_config_presets = Self::list_ai_presets_on(&conn)?;
        let project_skill_provenance = Self::list_all_project_skill_provenance_on(&conn)?;
        let retro_archives = Self::list_retro_archives_on(&conn, -1)?;
        let showcase_overrides = Self::list_showcase_overrides_on(&conn)?;
        let showcase_milestones = Self::list_showcase_milestones_on(&conn)?;
        let bookmarks = Self::list_bookmarks_on(&conn, None)?;

        let progress_entries = {
            let mut stmt = conn
                .prepare("SELECT id, project_id, content, created_at, updated_at FROM progress_entries ORDER BY created_at DESC")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(ProgressEntry {
                        id: r.get(0)?,
                        project_id: r.get(1)?,
                        content: r.get(2)?,
                        created_at: r.get(3)?,
                        updated_at: r.get(4)?,
                    })
                })
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
        };
        let change_items = {
            let mut stmt = conn
                .prepare(
                    "SELECT id, project_id, title, description, kind, priority, status, tags_json, sort_order, created_at, updated_at, completed_at
                     FROM change_items ORDER BY project_id ASC, COALESCE(sort_order, 2147483647) ASC, created_at DESC",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], Self::row_to_change_item)
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
        };

        let keys = serde_json::to_string(Self::BACKUP_STATE_KEYS).map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT key,value FROM settings WHERE key IN (SELECT value FROM json_each(?1))")
            .map_err(|e| e.to_string())?;
        let archive_settings = stmt
            .query_map([keys], |row| Ok((row.get(0)?, row.get(1)?)))
            .and_then(|rows| rows.collect::<Result<_, _>>())
            .map_err(|e| e.to_string())?;
        Ok(BackupPayload {
            archive_settings,
            agy_archived_sessions: crate::archive::agy_rows(&conn)?,
            orca_archived_sessions: crate::archive::orca_rows(&conn)?,
            version: 1,
            exported_at: Utc::now().to_rfc3339(),
            settings,
            scan_roots,
            ignored_directories,
            projects,
            progress_entries,
            change_items,
            skill_custom_tags,
            ai_config_presets,
            project_skill_provenance,
            retro_archives,
            showcase_overrides,
            showcase_milestones,
            bookmarks,
        })
    }

    pub fn import_backup(&self, payload: BackupPayload) -> Result<(), String> {
        payload.validate()?;
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;

        tx.execute_batch(
            "DELETE FROM change_items; DELETE FROM progress_entries; DELETE FROM projects; DELETE FROM ignored_directories; DELETE FROM scan_roots; DELETE FROM settings; DELETE FROM skill_custom_tags; DELETE FROM ai_config_presets; DELETE FROM project_skill_provenance; DELETE FROM retro_archives; DELETE FROM showcase_overrides; DELETE FROM showcase_milestones; DELETE FROM bookmarks;",
        )
        .map_err(|e| e.to_string())?;

        tx.execute("DELETE FROM agy_archived_sessions", []).map_err(|e|e.to_string())?;
        tx.execute("DELETE FROM orca_archived_sessions", []).map_err(|e| e.to_string())?;
        for row in payload.orca_archived_sessions {
            tx.execute("INSERT INTO orca_archived_sessions(session_id,worktree_path,archived_at) VALUES (?1,?2,?3)",
                params![row.session_id,row.worktree_path,row.archived_at]).map_err(|e| e.to_string())?;
        }
        for row in payload.agy_archived_sessions {
            tx.execute("INSERT INTO agy_archived_sessions(session_id,cwd,archived_at) VALUES (?1,?2,?3)",
                params![row.session_id,row.cwd,row.archived_at]).map_err(|e|e.to_string())?;
        }
        for (key,value) in payload.archive_settings {
            if Self::BACKUP_STATE_KEYS.contains(&key.as_str()) {
                tx.execute("INSERT INTO settings(key,value) VALUES (?1,?2)", params![key,value]).map_err(|e|e.to_string())?;
            }
        }
        Self::write_settings(&tx, &payload.settings)?;

        for r in payload.scan_roots {
            let norm = normalize_display_path(&r.path);
            tx.execute(
                "INSERT OR REPLACE INTO scan_roots (id, path, path_key, enabled, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![r.id, norm, path_key(&r.path), if r.enabled { 1 } else { 0 }, r.created_at],
            )
            .map_err(|e| e.to_string())?;
        }

        for ig in payload.ignored_directories {
            let norm = normalize_display_path(&ig.path);
            tx.execute(
                "INSERT OR REPLACE INTO ignored_directories (id, path, path_key, reason, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![ig.id, norm, path_key(&ig.path), ig.reason, ig.created_at],
            )
            .map_err(|e| e.to_string())?;
        }

        for p in payload.projects {
            let norm = normalize_display_path(&p.path);
            let tags_json = serde_json::to_string(&p.tags).unwrap_or_else(|_| "[]".to_string());
            let commands_json =
                serde_json::to_string(&p.custom_commands).unwrap_or_else(|_| "[]".to_string());
            let companion_cli_json = p
                .companion_cli
                .as_ref()
                .and_then(|c| serde_json::to_string(c).ok());
            let value_tier = p
                .value_tier
                .as_deref()
                .and_then(crate::models::normalize_value_tier);
            tx.execute(
                "INSERT OR REPLACE INTO projects (
                    id, path, path_key, folder_name, display_name, stage, current_focus, tags_json,
                    is_manual, is_missing, is_pinned, last_reviewed_commit, last_reviewed_at,
                    last_init_checked_commit, last_init_checked_at,
                    skip_github_check, skip_version_check, skip_review_check, commands_json,
                    project_kind, priority, group_name, is_hidden, sort_order, preferred_ai_engine, companion_cli, value_tier, created_at, updated_at
                 )
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29)",
                params![
                    p.id,
                    norm,
                    path_key(&p.path),
                    p.folder_name,
                    p.display_name,
                    p.stage.as_str(),
                    p.current_focus,
                    tags_json,
                    if p.is_manual { 1 } else { 0 },
                    if p.is_missing { 1 } else { 0 },
                    if p.is_pinned { 1 } else { 0 },
                    p.last_reviewed_commit,
                    p.last_reviewed_at,
                    p.last_init_checked_commit,
                    p.last_init_checked_at,
                    if p.skip_github_check { 1 } else { 0 },
                    if p.skip_version_check { 1 } else { 0 },
                    if p.skip_review_check { 1 } else { 0 },
                    commands_json,
                    p.project_kind.map(|k| k.as_str()),
                    p.priority.as_str(),
                    p.group_name,
                    if p.is_hidden { 1 } else { 0 },
                    p.sort_order,
                    p.preferred_ai_engine,
                    companion_cli_json,
                    value_tier,
                    p.created_at,
                    p.updated_at
                ],
            )
            .map_err(|e| e.to_string())?;
        }

        for e in payload.progress_entries {
            tx.execute(
                "INSERT OR REPLACE INTO progress_entries (id, project_id, content, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![e.id, e.project_id, e.content, e.created_at, e.updated_at],
            )
            .map_err(|e| e.to_string())?;
        }

        for c in payload.change_items {
            let tags_json = serde_json::to_string(&c.tags).unwrap_or_else(|_| "[]".to_string());
            tx.execute(
                "INSERT OR REPLACE INTO change_items (id, project_id, title, description, kind, priority, status, tags_json, sort_order, created_at, updated_at, completed_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                params![
                    c.id,
                    c.project_id,
                    c.title,
                    c.description,
                    c.kind.as_str(),
                    c.priority.as_str(),
                    c.status.as_str(),
                    tags_json,
                    c.sort_order,
                    c.created_at,
                    c.updated_at,
                    c.completed_at
                ],
            )
            .map_err(|e| e.to_string())?;
        }

        let now = Utc::now().to_rfc3339();
        for (skill_name, tags) in payload.skill_custom_tags {
            if tags.is_empty() {
                continue;
            }
            let tags_json = serde_json::to_string(&tags).unwrap_or_else(|_| "[]".to_string());
            tx.execute(
                "INSERT OR REPLACE INTO skill_custom_tags (skill_name, tags_json, updated_at) VALUES (?1, ?2, ?3)",
                params![skill_name, tags_json, now],
            )
            .map_err(|e| e.to_string())?;
        }

        for pr in payload.ai_config_presets {
            if pr.is_builtin {
                continue;
            }
            let payload_json =
                serde_json::to_string(&pr.payload).unwrap_or_else(|_| "{}".to_string());
            tx.execute(
                "INSERT OR REPLACE INTO ai_config_presets (id, name, description, payload_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![pr.id, pr.name, pr.description, payload_json, pr.created_at, pr.updated_at],
            )
            .map_err(|e| e.to_string())?;
        }

        for prov in payload.project_skill_provenance {
            tx.execute(
                "INSERT OR REPLACE INTO project_skill_provenance (project_key, skill_name, source_kind, source_ref, write_scope, source_mtime, installed_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    prov.project_key,
                    prov.skill_name,
                    prov.source_kind,
                    prov.source_ref,
                    prov.write_scope,
                    prov.source_mtime,
                    prov.installed_at
                ],
            )
            .map_err(|e| e.to_string())?;
        }

        for arch in payload.retro_archives {
            let flags_json =
                serde_json::to_string(&arch.flags).unwrap_or_else(|_| "[]".to_string());
            tx.execute(
                "INSERT OR REPLACE INTO retro_archives (id, title, start_date, end_date, mode, markdown, flags_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    arch.id,
                    arch.title,
                    arch.start_date,
                    arch.end_date,
                    arch.mode,
                    arch.markdown,
                    flags_json,
                    arch.created_at,
                    arch.updated_at
                ],
            )
            .map_err(|e| e.to_string())?;
        }

        for ov in payload.showcase_overrides {
            let highlights_json =
                serde_json::to_string(&ov.highlights).unwrap_or_else(|_| "[]".to_string());
            tx.execute(
                "INSERT OR REPLACE INTO showcase_overrides
                    (item_key, item_kind, inclusion, is_flagship, category, pitch, highlights_json, cover_image, display_name_override, group_override, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    ov.item_key,
                    ov.item_kind,
                    ov.inclusion,
                    if ov.is_flagship { 1 } else { 0 },
                    ov.category,
                    ov.pitch,
                    highlights_json,
                    ov.cover_image,
                    ov.display_name_override,
                    ov.group_override,
                    ov.updated_at
                ],
            )
            .map_err(|e| e.to_string())?;
        }

        for ms in payload.showcase_milestones {
            tx.execute(
                "INSERT OR REPLACE INTO showcase_milestones (id, item_key, date, version, title, detail, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    ms.id,
                    ms.item_key,
                    ms.date,
                    ms.version,
                    ms.title,
                    ms.detail,
                    ms.created_at
                ],
            )
            .map_err(|e| e.to_string())?;
        }

        for bm in payload.bookmarks {
            let tags_json =
                serde_json::to_string(&bm.tags).unwrap_or_else(|_| "[]".to_string());
            tx.execute(
                "INSERT OR REPLACE INTO bookmarks
                    (id, entity_kind, entity_key, engine, raw_id, title_snapshot, subtitle_snapshot,
                     project_id, project_name, project_path, source_updated_at, note, tags_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
                params![
                    bm.id,
                    bm.entity_kind,
                    bm.entity_key,
                    bm.engine,
                    bm.raw_id,
                    bm.title_snapshot,
                    bm.subtitle_snapshot,
                    bm.project_id,
                    bm.project_name,
                    bm.project_path,
                    bm.source_updated_at,
                    bm.note,
                    tags_json,
                    bm.created_at,
                    bm.updated_at
                ],
            )
            .map_err(|e| e.to_string())?;
        }

        tx.commit().map_err(|e| e.to_string())?;
        crate::telemetry::mark_all_sources_dirty();
        crate::telemetry::bump_telemetry_epoch();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archive_schema_is_idempotent() {
        let db=Database::open_in_memory().unwrap();
        db.init_schema().unwrap();
        db.init_schema().unwrap();
        assert!(db.with_read_conn(crate::archive::agy_rows).unwrap().is_empty());
    }

    #[test]
    fn test_project_crud_and_backup_roundtrip() {
        let db = Database::open_in_memory().unwrap();
        let root = db.add_scan_root("E:\\code\\").unwrap();
        assert_eq!(root.path, "E:\\code");

        let proj = db.upsert_discovered_project("E:/code/demo", false).unwrap();
        assert_eq!(proj.stage, LifecycleStage::Inbox);
        assert_eq!(proj.folder_name, "demo");

        // Case-insensitive duplicate path should return same project
        let proj_again = db.upsert_discovered_project("e:\\CODE\\DEMO\\", false).unwrap();
        assert_eq!(proj.id, proj_again.id);

        let updated = db
            .update_project(UpdateProjectInput {
                id: proj.id.clone(),
                display_name: Some("示例项目".to_string()),
                stage: Some(LifecycleStage::Active),
                project_kind: Some(ProjectKind::General),
                priority: Some(Priority::High),
                group_name: Some("核心产品".to_string()),
                current_focus: Some("完成核心看板".to_string()),
                tags: Some(vec!["AI".to_string(), "桌面端".to_string()]),
                is_pinned: Some(true),
                is_hidden: Some(true),
                skip_github_check: None,
                skip_version_check: None,
                skip_review_check: None,
                custom_commands: None,
                preferred_ai_engine: None,
            })
            .unwrap();
        assert_eq!(updated.display_name.as_deref(), Some("示例项目"));
        assert_eq!(updated.stage, LifecycleStage::Active);
        assert_eq!(updated.project_kind, Some(ProjectKind::General));
        assert_eq!(updated.priority, Priority::High);
        assert_eq!(updated.group_name.as_deref(), Some("核心产品"));
        assert!(updated.is_hidden);
        assert_eq!(db.batch_update_project_hidden(std::slice::from_ref(&proj.id), false).unwrap(), 1);
        assert!(!db.get_project(&proj.id).unwrap().unwrap().is_hidden);
        assert_eq!(db.batch_update_project_hidden(std::slice::from_ref(&proj.id), true).unwrap(), 1);
        assert!(db.get_project(&proj.id).unwrap().unwrap().is_hidden);

        assert_eq!(db.rename_project_group("核心产品", "主力产品").unwrap(), 1);
        assert_eq!(
            db.get_project(&proj.id).unwrap().unwrap().group_name.as_deref(),
            Some("主力产品")
        );
        assert_eq!(
            db.batch_update_project_priority(std::slice::from_ref(&proj.id), Priority::Low).unwrap(),
            1
        );
        assert_eq!(db.get_project(&proj.id).unwrap().unwrap().priority, Priority::Low);
        assert_eq!(
            db.batch_update_project_priority(std::slice::from_ref(&proj.id), Priority::High).unwrap(),
            1
        );

        db.add_progress_entry(&proj.id, "搭建完成数据库层").unwrap();
        let item = db
            .create_change_item(CreateChangeItemInput {
                project_id: proj.id.clone(),
                title: "修复暗色模式边框对比度".to_string(),
                description: Some("表格分割线在深色模式下偏亮".to_string()),
                kind: Some(ChangeKind::Bug),
                priority: Some(Priority::High),
                tags: Some(vec!["UI".to_string()]),
                pin_to_top: None,
            })
            .unwrap();
        assert_eq!(item.status, ChangeStatus::Open);

        db.batch_mark_in_progress(std::slice::from_ref(&item.id)).unwrap();
        let items = db.list_change_items(&proj.id).unwrap();
        assert_eq!(items[0].status, ChangeStatus::InProgress);

        let next = db
            .next_change_for_project(&proj.id)
            .unwrap()
            .expect("next change");
        assert_eq!(next.id, item.id);
        assert_eq!(next.status, ChangeStatus::InProgress);
        assert_eq!(
            db.next_changes_map()
                .unwrap()
                .get(&proj.id)
                .map(|n| n.id.clone()),
            Some(item.id.clone())
        );

        let done = db
            .update_change_item(UpdateChangeItemInput {
                id: item.id.clone(),
                title: None,
                description: None,
                kind: None,
                priority: None,
                status: Some(ChangeStatus::Done),
                tags: None,
            })
            .unwrap();
        assert!(done.completed_at.is_some());

        let backup = db.export_backup().unwrap();
        let db2 = Database::open_in_memory().unwrap();
        db2.import_backup(backup).unwrap();

        let restored_projects = db2.list_projects().unwrap();
        assert_eq!(restored_projects.len(), 1);
        assert_eq!(restored_projects[0].display_name.as_deref(), Some("示例项目"));
        assert_eq!(restored_projects[0].project_kind, Some(ProjectKind::General));
        assert_eq!(restored_projects[0].priority, Priority::High);
        assert_eq!(restored_projects[0].group_name.as_deref(), Some("主力产品"));
        assert_eq!(db2.list_progress_entries(&proj.id).unwrap().len(), 1);
        assert_eq!(db2.list_change_items(&proj.id).unwrap().len(), 1);

        // Removing a project under a scan root adds it to ignored_directories
        let ignored = db2.remove_project_from_manager(&proj.id).unwrap();
        assert!(ignored);
        assert_eq!(db2.list_projects().unwrap().len(), 0);
        assert_eq!(db2.list_ignored_directories().unwrap().len(), 1);

        // Removing any project (including manual/T3-imported outside scan roots) also
        // adds it to ignored_directories so T3 auto-discovery won't immediately resurrect it.
        let ext = db2.upsert_discovered_project("D:\\external\\side", true).unwrap();
        let ext_ignored = db2.remove_project_from_manager(&ext.id).unwrap();
        assert!(ext_ignored);
        assert_eq!(db2.list_projects().unwrap().len(), 0);
        assert_eq!(db2.list_ignored_directories().unwrap().len(), 2);
    }

    #[test]
    fn test_change_item_manual_order_promote_restore_and_backfill() {
        let db = Database::open_in_memory().unwrap();
        let proj = db.upsert_discovered_project("E:/code/order-demo", true).unwrap();

        let a = db
            .create_change_item(CreateChangeItemInput {
                project_id: proj.id.clone(),
                title: "需求 A（首条）".to_string(),
                description: None,
                kind: Some(ChangeKind::Feature),
                priority: Some(Priority::Low),
                tags: None,
                pin_to_top: None,
            })
            .unwrap();
        let b = db
            .create_change_item(CreateChangeItemInput {
                project_id: proj.id.clone(),
                title: "需求 B（追加到末尾）".to_string(),
                description: None,
                kind: Some(ChangeKind::Bug),
                priority: Some(Priority::High),
                tags: None,
                pin_to_top: None,
            })
            .unwrap();
        // Default creation appends -> A stays #1 even though B is High priority!
        assert_eq!(
            db.next_change_for_project(&proj.id).unwrap().unwrap().id,
            a.id
        );

        // Creating with pin_to_top = true places C at #1 immediately
        let c = db
            .create_change_item(CreateChangeItemInput {
                project_id: proj.id.clone(),
                title: "需求 C（置顶新建）".to_string(),
                description: None,
                kind: Some(ChangeKind::Polish),
                priority: Some(Priority::Medium),
                tags: None,
                pin_to_top: Some(true),
            })
            .unwrap();
        assert_eq!(
            db.next_change_for_project(&proj.id).unwrap().unwrap().id,
            c.id
        );

        // Manual reorder: [B, A, C] -> B becomes Overview's "下一步"
        let reordered = db
            .reorder_change_items(&proj.id, &[b.id.clone(), a.id.clone(), c.id.clone()])
            .unwrap();
        let ids: Vec<String> = reordered.iter().map(|i| i.id.clone()).collect();
        assert_eq!(ids, vec![b.id.clone(), a.id.clone(), c.id.clone()]);
        assert_eq!(
            db.next_change_for_project(&proj.id).unwrap().unwrap().id,
            b.id
        );
        assert_eq!(
            db.next_changes_map().unwrap().get(&proj.id).unwrap().id,
            b.id
        );

        // Editing C's title must NOT hijack B from #1!
        db.update_change_item(UpdateChangeItemInput {
            id: c.id.clone(),
            title: Some("需求 C（已修改）".to_string()),
            description: None,
            kind: None,
            priority: None,
            status: None,
            tags: None,
        })
        .unwrap();
        assert_eq!(
            db.next_change_for_project(&proj.id).unwrap().unwrap().id,
            b.id
        );

        // Promote A to #1 -> A becomes next_change
        db.promote_change_item_to_next(&a.id).unwrap();
        assert_eq!(
            db.next_change_for_project(&proj.id).unwrap().unwrap().id,
            a.id
        );

        // Delete A then restore via Toast Undo -> A returns to #1
        let a_snapshot = db
            .list_project_open_changes(&proj.id)
            .unwrap()
            .into_iter()
            .find(|x| x.id == a.id)
            .unwrap();
        db.delete_change_item(&a.id).unwrap();
        assert_eq!(
            db.next_change_for_project(&proj.id).unwrap().unwrap().id,
            b.id
        );
        db.restore_change_item(a_snapshot).unwrap();
        assert_eq!(
            db.next_change_for_project(&proj.id).unwrap().unwrap().id,
            a.id
        );

        // Backup roundtrip preserves sort_order
        let backup = db.export_backup().unwrap();
        let db2 = Database::open_in_memory().unwrap();
        db2.import_backup(backup).unwrap();
        assert_eq!(
            db2.next_change_for_project(&proj.id).unwrap().unwrap().id,
            a.id
        );

        // Simulate legacy rows with NULL sort_order -> backfill preserves legacy order (in_progress/high first)
        {
            let mut conn = db2.conn.lock().unwrap();
            conn.execute("UPDATE change_items SET sort_order = NULL", [])
                .unwrap();
            Database::backfill_change_item_sort_order(&mut conn).unwrap();
        }
        // B is High priority, C is Medium, A is Low -> backfill puts B first!
        assert_eq!(
            db2.next_change_for_project(&proj.id).unwrap().unwrap().id,
            b.id
        );

        // Batch mark done marks multiple open items done with completed_at
        let done_count = db2
            .batch_mark_done(&[a.id.clone(), b.id.clone()])
            .unwrap();
        assert_eq!(done_count, 2);
        assert_eq!(
            db2.next_change_for_project(&proj.id).unwrap().unwrap().id,
            c.id
        );

        // Project manual reorder persists sort_order and survives backup roundtrip
        let p2 = db2.upsert_discovered_project("E:/code/order-demo-2", true).unwrap();
        let p3 = db2.upsert_discovered_project("E:/code/order-demo-3", true).unwrap();
        db2.reorder_projects(&[p3.id.clone(), proj.id.clone(), p2.id.clone()]).unwrap();
        assert_eq!(db2.get_project(&p3.id).unwrap().unwrap().sort_order, Some(0));
        assert_eq!(db2.get_project(&proj.id).unwrap().unwrap().sort_order, Some(1));
        assert_eq!(db2.get_project(&p2.id).unwrap().unwrap().sort_order, Some(2));
        let bak = db2.export_backup().unwrap();
        let db3 = Database::open_in_memory().unwrap();
        db3.import_backup(bak).unwrap();
        assert_eq!(db3.get_project(&p3.id).unwrap().unwrap().sort_order, Some(0));
        assert_eq!(db3.get_project(&p2.id).unwrap().unwrap().sort_order, Some(2));
    }

    #[test]
    fn test_retro_archive_crud_and_backup_roundtrip() {
        let db = Database::open_in_memory().unwrap();
        let saved = db
            .save_retro_archive(SaveRetroArchiveInput {
                id: None,
                title: "第 51 周复盘".to_string(),
                start_date: "2026-12-14".to_string(),
                end_date: "2026-12-20".to_string(),
                mode: "workload".to_string(),
                markdown: "# 本周复盘\n- 完成核心重构".to_string(),
                flags: vec![
                    RetroFlagItem {
                        id: "f1".to_string(),
                        project_id: Some("p1".to_string()),
                        project_name: Some("AI 项目管理器".to_string()),
                        text: "继续完成复盘闭环".to_string(),
                        done: false,
                        done_at: None,
                    },
                    RetroFlagItem {
                        id: "f2".to_string(),
                        project_id: None,
                        project_name: None,
                        text: "清理闲置分支".to_string(),
                        done: false,
                        done_at: None,
                    },
                ],
            })
            .unwrap();
        assert_eq!(saved.flags.len(), 2);
        assert_eq!(db.list_retro_archives(20).unwrap().len(), 1);

        let toggled = db.toggle_retro_flag(&saved.id, "f1", true).unwrap();
        assert!(toggled.flags[0].done);
        assert!(toggled.flags[0].done_at.is_some());
        assert!(!toggled.flags[1].done);

        // Backup roundtrip preserves retro_archives and flag states
        let bak = db.export_backup().unwrap();
        assert_eq!(bak.retro_archives.len(), 1);
        let db2 = Database::open_in_memory().unwrap();
        db2.import_backup(bak).unwrap();
        let restored = db2.list_retro_archives(20).unwrap();
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].title, "第 51 周复盘");
        assert!(restored[0].flags[0].done);

        db2.delete_retro_archive(&saved.id).unwrap();
        assert!(db2.list_retro_archives(20).unwrap().is_empty());
    }

    #[test]
    fn test_stage_consolidation_migration_and_legacy_aliases() {
        assert_eq!(LifecycleStage::from_str("idea"), LifecycleStage::Inbox);
        assert_eq!(LifecycleStage::from_str("maintained"), LifecycleStage::Standby);
        assert_eq!(LifecycleStage::from_str("paused"), LifecycleStage::Standby);
        assert_eq!(
            serde_json::from_str::<LifecycleStage>("\"idea\"").unwrap(),
            LifecycleStage::Inbox
        );
        assert_eq!(
            serde_json::from_str::<LifecycleStage>("\"maintained\"").unwrap(),
            LifecycleStage::Standby
        );
        assert_eq!(
            serde_json::from_str::<LifecycleStage>("\"paused\"").unwrap(),
            LifecycleStage::Standby
        );

        let dir = std::env::temp_dir().join(format!(
            "ai-pm-stage-mig-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("test.db");

        {
            let db = Database::open(&db_path).unwrap();
            let p_idea = db.upsert_discovered_project(r"E:\demo\p_idea", false).unwrap();
            let p_maint = db.upsert_discovered_project(r"E:\demo\p_maint", false).unwrap();
            let p_pause = db.upsert_discovered_project(r"E:\demo\p_pause", false).unwrap();
            db.with_conn(|c| {
                c.execute("UPDATE projects SET stage = 'idea' WHERE id = ?1", [&p_idea.id])
                    .unwrap();
                c.execute("UPDATE projects SET stage = 'maintained' WHERE id = ?1", [&p_maint.id])
                    .unwrap();
                c.execute("UPDATE projects SET stage = 'paused' WHERE id = ?1", [&p_pause.id])
                    .unwrap();
                Ok(())
            })
            .unwrap();
        }

        // Re-opening runs init_schema idempotent stage consolidation
        let db2 = Database::open(&db_path).unwrap();
        let raw_stages: std::collections::HashMap<String, String> = db2
            .with_conn(|c| {
                let mut stmt = c.prepare("SELECT folder_name, stage FROM projects").unwrap();
                let rows = stmt
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                    .unwrap();
                Ok(rows.filter_map(Result::ok).collect())
            })
            .unwrap();
        assert_eq!(raw_stages.get("p_idea").map(String::as_str), Some("inbox"));
        assert_eq!(raw_stages.get("p_maint").map(String::as_str), Some("standby"));
        assert_eq!(raw_stages.get("p_pause").map(String::as_str), Some("standby"));

        drop(db2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_bookmarks_crud_and_backup_roundtrip() {
        let db = Database::open_in_memory().unwrap();
        let bm = db
            .upsert_bookmark(UpsertBookmarkInput {
                entity_kind: "session".to_string(),
                entity_key: "t3:thr-001".to_string(),
                engine: Some(Some("t3".to_string())),
                raw_id: Some(Some("thr-001".to_string())),
                title_snapshot: Some("重构成果榜与收藏夹设计".to_string()),
                subtitle_snapshot: Some(Some("确定通用收藏模型与防死链快照".to_string())),
                project_id: None,
                project_name: Some(Some("AI项目管理器".to_string())),
                project_path: Some(Some(r"E:\code\AI项目管理器".to_string())),
                source_updated_at: Some(Some("2026-12-23T12:00:00Z".to_string())),
                note: Some(Some("非常清晰的架构讨论".to_string())),
                tags: Some(vec!["架构方案".to_string(), "架构方案".to_string(), "复盘范例".to_string()]),
            })
            .unwrap();
        assert_eq!(bm.tags, vec!["架构方案".to_string(), "复盘范例".to_string()]);
        assert_eq!(bm.note.as_deref(), Some("非常清晰的架构讨论"));

        // Partial update preserves snapshot while updating note
        let updated = db
            .upsert_bookmark(UpsertBookmarkInput {
                entity_kind: "session".to_string(),
                entity_key: "t3:thr-001".to_string(),
                note: Some(Some("更新后的备注".to_string())),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(updated.id, bm.id);
        assert_eq!(updated.title_snapshot, "重构成果榜与收藏夹设计");
        assert_eq!(updated.note.as_deref(), Some("更新后的备注"));
        assert_eq!(updated.tags.len(), 2);

        let keys = db.list_bookmarked_session_keys().unwrap();
        assert!(keys.contains("t3:thr-001"));

        // Backup roundtrip
        let backup = db.export_backup().unwrap();
        assert_eq!(backup.bookmarks.len(), 1);
        let db2 = Database::open_in_memory().unwrap();
        db2.import_backup(backup).unwrap();
        let restored = db2.list_bookmarks(Some("session")).unwrap();
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].note.as_deref(), Some("更新后的备注"));

        assert!(db2.remove_bookmark("session", "t3:thr-001").unwrap());
        assert!(!db2.remove_bookmark("session", "t3:thr-001").unwrap());
        assert!(db2.list_bookmarks(None).unwrap().is_empty());
    }

    #[test]
    fn test_project_bookmarks_and_orphan_cleanup() {
        let db = Database::open_in_memory().unwrap();
        let p1 = db.upsert_discovered_project(r"E:\demo\fav_p1", false).unwrap();
        let p2 = db.upsert_discovered_project(r"E:\demo\fav_p2", false).unwrap();

        db.upsert_bookmark(UpsertBookmarkInput {
            entity_kind: "project".to_string(),
            entity_key: p1.id.clone(),
            title_snapshot: Some("fav_p1".to_string()),
            project_id: Some(Some(p1.id.clone())),
            project_name: Some(Some("fav_p1".to_string())),
            project_path: Some(Some(p1.path.clone())),
            ..Default::default()
        })
        .unwrap();
        db.upsert_bookmark(UpsertBookmarkInput {
            entity_kind: "project".to_string(),
            entity_key: p2.id.clone(),
            title_snapshot: Some("fav_p2".to_string()),
            project_id: Some(Some(p2.id.clone())),
            project_name: Some(Some("fav_p2".to_string())),
            project_path: Some(Some(p2.path.clone())),
            ..Default::default()
        })
        .unwrap();
        db.upsert_bookmark(UpsertBookmarkInput {
            entity_kind: "session".to_string(),
            entity_key: "t3:keep-me".to_string(),
            title_snapshot: Some("keep session".to_string()),
            ..Default::default()
        })
        .unwrap();

        let starred = db.list_starred_project_ids().unwrap();
        assert!(starred.contains(&p1.id));
        assert!(starred.contains(&p2.id));
        assert_eq!(starred.len(), 2);

        // delete_project cleans up its project bookmark only
        db.delete_project(&p1.id).unwrap();
        let starred_after_del = db.list_starred_project_ids().unwrap();
        assert!(!starred_after_del.contains(&p1.id));
        assert!(starred_after_del.contains(&p2.id));
        assert_eq!(db.list_bookmarks(Some("session")).unwrap().len(), 1);

        // remove_project_from_manager (ignore_project) also cleans up its project bookmark
        db.remove_project_from_manager(&p2.id).unwrap();
        assert!(db.list_starred_project_ids().unwrap().is_empty());
        assert_eq!(db.list_bookmarks(Some("session")).unwrap().len(), 1);
    }
}

#[test]
fn writer_data_version_and_wal_limits() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("data.db");
    let db = Database::open(&path).unwrap();
    let before = db.data_version().unwrap();
    db.conn.lock().unwrap().execute_batch("CREATE TABLE probe(n)").unwrap();
    assert_eq!(db.data_version().unwrap(), before);
    Connection::open(&path).unwrap().execute_batch("INSERT INTO probe VALUES (1)").unwrap();
    assert_ne!(db.data_version().unwrap(), before);
    let pragma = |c: &Connection, name: &str| c.query_row(name, [], |r| r.get::<_, i64>(0)).unwrap();
    assert_eq!(pragma(&db.conn.lock().unwrap(), "PRAGMA journal_size_limit"), 8388608);
    assert_eq!(pragma(&db.lock_read().unwrap(), "PRAGMA mmap_size"), 67108864);
    let wal = dir.path().join("data.db-wal");
    let bytes = wal.metadata().unwrap().len();
    db.checkpoint_wal_passive_or_truncate().unwrap();
    println!("WAL {bytes} -> {}", wal.metadata().unwrap().len());
    assert_eq!(wal.metadata().unwrap().len(), 0);
    assert_eq!(pragma(&db.conn.lock().unwrap(), "PRAGMA busy_timeout"), 5000);
}
