//! One generation per UI surface and backend. The two palette/overview
//! queries run concurrently and must never invalidate each other.
use rusqlite::Connection;
use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Clone, Copy, Default)]
pub(crate) struct SearchToken {
    generation: Option<&'static AtomicU64>,
    id: u64,
}

impl SearchToken {
    pub fn start(scope: Option<&str>, t3: bool) -> Self {
        static SCOPES: [[AtomicU64; 2]; 6] = [const { [const { AtomicU64::new(0) }; 2] }; 6];
        let index = match scope {
            Some("overview") => 0,
            Some("palette") => 1,
            Some("t3_pane") => 2,
            Some("stealth") => 3,
            Some("codex") => 4,
            Some("sessions") => 5,
            _ => return Self::default(),
        };
        let generation = &SCOPES[index][usize::from(t3)];
        Self {
            generation: Some(generation),
            id: generation.fetch_add(1, Ordering::Relaxed).wrapping_add(1),
        }
    }

    pub fn cancelled(self) -> bool {
        self.generation
            .is_some_and(|g| g.load(Ordering::Relaxed) != self.id)
    }

    pub fn watch(self, conn: &Connection) -> ProgressGuard<'_> {
        if self.generation.is_some() {
            conn.progress_handler(500, Some(move || self.cancelled()));
            ProgressGuard(Some(conn))
        } else {
            ProgressGuard(None)
        }
    }
}

pub(crate) struct ProgressGuard<'a>(Option<&'a Connection>);

impl Drop for ProgressGuard<'_> {
    fn drop(&mut self) {
        if let Some(conn) = self.0 {
            conn.progress_handler(0, None::<fn() -> bool>);
        }
    }
}

pub(crate) const FTS_CAP: usize = 1_500;

// Fetch only rowids, with a lookahead to detect truncation even when all
// candidates are subsequently filtered out by project or engine.
pub(crate) fn candidates(
    conn: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
    cap: usize,
) -> Result<(String, bool), String> {
    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    let mut ids = stmt
        .query_map(params, |r| r.get::<_, i64>(0))
        .map_err(|e| e.to_string())?
        .take(cap + 1)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    let truncated = ids.len() > cap;
    ids.truncate(cap);
    Ok((
        serde_json::to_string(&ids).map_err(|e| e.to_string())?,
        truncated,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interrupt_is_scoped_and_cleared_on_exit() {
        let conn = Connection::open_in_memory().unwrap();
        let old = SearchToken::start(Some("overview"), false);
        let sibling = SearchToken::start(Some("overview"), true);
        let other = SearchToken::start(Some("palette"), false);
        let query = || {
            conn.query_row(
            "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<10000) SELECT max(x) FROM n",
            [], |r| r.get::<_, i64>(0))
        };
        {
            let _guard = old.watch(&conn);
            SearchToken::start(Some("overview"), false);
            assert_eq!(
                query().unwrap_err().sqlite_error_code(),
                Some(rusqlite::ErrorCode::OperationInterrupted)
            );
            assert!(!sibling.cancelled() && !other.cancelled());
        }
        assert_eq!(query().unwrap(), 10000);
    }
}
