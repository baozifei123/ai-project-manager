//! Controlled cross-project batch command runner (shared by Desktop Batch Mission Modal & `aipm batch`).
//!
//! Safety invariants:
//! - Windows subprocesses ALWAYS use `CREATE_NO_WINDOW`.
//! - Bounded concurrency (1..=4, default 3) so mass execution never starves the machine.
//! - Per-project wall-clock timeout (5..=120s, default 30s) kills hung commands cleanly.
//! - Output truncated to 8 KB per stream per project to prevent memory spikes.
//! - Full `--dry-run` preview mode returns exact targets without executing any subprocess.

use crate::db::Database;
use crate::models::ProjectRecord;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const MAX_CAPTURE_BYTES: usize = 8 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchCommandItemResult {
    pub project_id: String,
    pub project_name: String,
    pub path: String,
    pub ok: bool,
    pub exit_code: Option<i32>,
    pub duration_ms: u64,
    pub stdout: String,
    pub stderr: String,
    #[serde(default)]
    pub skipped_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchCommandReport {
    pub command: String,
    pub dry_run: bool,
    pub total: usize,
    pub succeeded: usize,
    pub failed: usize,
    pub skipped: usize,
    pub results: Vec<BatchCommandItemResult>,
}

fn project_display(p: &ProjectRecord) -> String {
    p.display_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&p.folder_name)
        .to_string()
}

fn truncate_utf8_bytes(bytes: &[u8]) -> String {
    if bytes.len() <= MAX_CAPTURE_BYTES {
        return String::from_utf8_lossy(bytes).trim_end().to_string();
    }
    let slice = &bytes[..MAX_CAPTURE_BYTES];
    let text = String::from_utf8_lossy(slice).trim_end().to_string();
    format!("{text}\n... [输出已截断，超过 8 KB]")
}

fn run_single_shell_command(cwd: &Path, command: &str, timeout: Duration) -> (bool, Option<i32>, u64, String, String) {
    let start = Instant::now();
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", command]).creation_flags(CREATE_NO_WINDOW);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", command]);
        c
    };

    cmd.current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return (
                false,
                None,
                start.elapsed().as_millis() as u64,
                String::new(),
                format!("启动命令失败: {e}"),
            );
        }
    };

    let stdout_handle = child.stdout.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = pipe.read_to_end(&mut buf);
            buf
        })
    });
    let stderr_handle = child.stderr.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = pipe.read_to_end(&mut buf);
            buf
        })
    });

    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if start.elapsed() >= timeout {
                    timed_out = true;
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(40));
            }
            Err(_) => break None,
        }
    };

    let out_bytes = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let err_bytes = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let duration_ms = start.elapsed().as_millis() as u64;
    let stdout = truncate_utf8_bytes(&out_bytes);
    let mut stderr = truncate_utf8_bytes(&err_bytes);
    if timed_out {
        if !stderr.is_empty() {
            stderr.push('\n');
        }
        stderr.push_str(&format!("命令超时（已超过 {} 秒并自动终止）", timeout.as_secs()));
        return (false, None, duration_ms, stdout, stderr);
    }

    let code = status.and_then(|s| s.code());
    let ok = status.map(|s| s.success()).unwrap_or(false);
    (ok, code, duration_ms, stdout, stderr)
}

/// Execute a shell command across the selected projects with bounded concurrency & timeout.
pub fn run_batch_command_on_projects(
    db: &Database,
    project_ids: &[String],
    command: &str,
    dry_run: bool,
    max_concurrency: usize,
    timeout_secs: u64,
) -> Result<BatchCommandReport, String> {
    let trimmed_cmd = command.trim();
    if trimmed_cmd.is_empty() {
        return Err("批量执行命令不能为空".to_string());
    }

    let all_projects = db.list_projects()?;
    let id_set: HashSet<&str> = project_ids.iter().map(String::as_str).collect();
    let targets: Vec<ProjectRecord> = all_projects
        .into_iter()
        .filter(|p| id_set.contains(p.id.as_str()))
        .collect();

    let total = targets.len();
    if dry_run {
        let mut skipped = 0usize;
        let mut results: Vec<BatchCommandItemResult> = Vec::with_capacity(total);
        for p in targets {
            let exists = Path::new(&p.path).is_dir();
            if !exists {
                skipped += 1;
            }
            results.push(BatchCommandItemResult {
                project_id: p.id.clone(),
                project_name: project_display(&p),
                path: p.path.clone(),
                ok: exists,
                exit_code: None,
                duration_ms: 0,
                stdout: String::new(),
                stderr: String::new(),
                skipped_reason: if exists {
                    None
                } else {
                    Some("目录不存在".to_string())
                },
            });
        }
        return Ok(BatchCommandReport {
            command: trimmed_cmd.to_string(),
            dry_run: true,
            total,
            succeeded: total.saturating_sub(skipped),
            failed: 0,
            skipped,
            results,
        });
    }

    let concurrency = max_concurrency.clamp(1, 4);
    let timeout = Duration::from_secs(timeout_secs.clamp(5, 120));
    let queue: Arc<Mutex<Vec<(usize, ProjectRecord)>>> = Arc::new(Mutex::new(
        targets.into_iter().enumerate().collect::<Vec<_>>(),
    ));
    let out_slots: Arc<Mutex<Vec<Option<BatchCommandItemResult>>>> =
        Arc::new(Mutex::new(vec![None; total]));

    let cmd_owned = trimmed_cmd.to_string();
    let mut handles = Vec::new();
    for _ in 0..concurrency.min(total.max(1)) {
        let q = Arc::clone(&queue);
        let slots = Arc::clone(&out_slots);
        let cmd_str = cmd_owned.clone();
        handles.push(std::thread::spawn(move || loop {
            let next = {
                let mut guard = q.lock().unwrap_or_else(|e| e.into_inner());
                if guard.is_empty() {
                    None
                } else {
                    Some(guard.remove(0))
                }
            };
            let Some((idx, proj)) = next else { break };
            let item = if !Path::new(&proj.path).is_dir() {
                BatchCommandItemResult {
                    project_id: proj.id.clone(),
                    project_name: project_display(&proj),
                    path: proj.path.clone(),
                    ok: false,
                    exit_code: None,
                    duration_ms: 0,
                    stdout: String::new(),
                    stderr: String::new(),
                    skipped_reason: Some("目录不存在".to_string()),
                }
            } else {
                let (ok, exit_code, duration_ms, stdout, stderr) =
                    run_single_shell_command(Path::new(&proj.path), &cmd_str, timeout);
                BatchCommandItemResult {
                    project_id: proj.id.clone(),
                    project_name: project_display(&proj),
                    path: proj.path.clone(),
                    ok,
                    exit_code,
                    duration_ms,
                    stdout,
                    stderr,
                    skipped_reason: None,
                }
            };
            if let Ok(mut guard) = slots.lock() {
                guard[idx] = Some(item);
            }
        }));
    }
    for h in handles {
        let _ = h.join();
    }

    let results: Vec<BatchCommandItemResult> = out_slots
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter_mut()
        .filter_map(|slot| slot.take())
        .collect();

    let mut succeeded = 0usize;
    let mut failed = 0usize;
    let mut skipped = 0usize;
    for r in &results {
        if r.skipped_reason.is_some() {
            skipped += 1;
        } else if r.ok {
            succeeded += 1;
        } else {
            failed += 1;
        }
    }

    Ok(BatchCommandReport {
        command: trimmed_cmd.to_string(),
        dry_run: false,
        total,
        succeeded,
        failed,
        skipped,
        results,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn batch_command_supports_dry_run_execution_and_missing_skip() {
        let tmp = std::env::temp_dir().join(format!("ai_pm_batch_test_{}", uuid::Uuid::new_v4()));
        let dir_a = tmp.join("alpha");
        let dir_missing = tmp.join("missing");
        fs::create_dir_all(&dir_a).unwrap();

        let db = Database::open_in_memory().unwrap();
        let rec_a = db.upsert_discovered_project(&dir_a.to_string_lossy(), true).unwrap();
        let rec_m = db
            .upsert_discovered_project(&dir_missing.to_string_lossy(), true)
            .unwrap();

        let dry = run_batch_command_on_projects(
            &db,
            &[rec_a.id.clone(), rec_m.id.clone()],
            "echo hello-batch",
            true,
            2,
            10,
        )
        .unwrap();
        assert!(dry.dry_run);
        assert_eq!(dry.total, 2);
        assert_eq!(dry.succeeded, 1);
        assert_eq!(dry.skipped, 1);

        let real = run_batch_command_on_projects(
            &db,
            &[rec_a.id.clone(), rec_m.id.clone()],
            "echo hello-batch",
            false,
            2,
            10,
        )
        .unwrap();
        assert!(!real.dry_run);
        assert_eq!(real.succeeded, 1);
        assert_eq!(real.skipped, 1);
        assert_eq!(real.failed, 0);
        let hit_a = real.results.iter().find(|r| r.project_id == rec_a.id).unwrap();
        assert!(hit_a.stdout.contains("hello-batch"));

        let _ = fs::remove_dir_all(&tmp);
    }
}
