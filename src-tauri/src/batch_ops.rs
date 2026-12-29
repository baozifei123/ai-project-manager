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
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::io::AsRawHandle;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const MAX_CAPTURE_BYTES: usize = 8 * 1024;
const PIPE_JOIN_TIMEOUT: Duration = Duration::from_millis(800);

#[cfg(windows)]
mod win_job {
    use std::ffi::c_void;
    use std::mem::{size_of, zeroed};

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

    #[repr(C)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(security_attrs: *mut c_void, name: *const u16) -> *mut c_void;
        fn SetInformationJobObject(
            job: *mut c_void,
            info_class: u32,
            info: *const c_void,
            info_len: u32,
        ) -> i32;
        fn AssignProcessToJobObject(job: *mut c_void, process: *mut c_void) -> i32;
        fn TerminateJobObject(job: *mut c_void, exit_code: u32) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    pub struct SubtreeJob {
        handle: *mut c_void,
        assigned: bool,
    }

    impl SubtreeJob {
        pub fn attach(process_handle: *mut c_void) -> Option<Self> {
            unsafe {
                let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
                if job.is_null() {
                    return None;
                }
                let mut info: JobObjectExtendedLimitInformation = zeroed();
                info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let set_ok = SetInformationJobObject(
                    job,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    (&info as *const JobObjectExtendedLimitInformation).cast::<c_void>(),
                    size_of::<JobObjectExtendedLimitInformation>() as u32,
                );
                if set_ok == 0 {
                    CloseHandle(job);
                    return None;
                }
                let assigned = AssignProcessToJobObject(job, process_handle) != 0;
                if !assigned {
                    CloseHandle(job);
                    return None;
                }
                Some(Self {
                    handle: job,
                    assigned,
                })
            }
        }

        pub fn terminate_subtree(&self) {
            if self.assigned && !self.handle.is_null() {
                unsafe {
                    TerminateJobObject(self.handle, 1);
                }
            }
        }
    }

    impl Drop for SubtreeJob {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                unsafe {
                    CloseHandle(self.handle);
                }
                self.handle = std::ptr::null_mut();
            }
        }
    }
}

fn spawn_bounded_pipe_reader<R: Read + Send + 'static>(
    mut pipe: R,
) -> mpsc::Receiver<(Vec<u8>, bool)> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut kept = Vec::with_capacity(MAX_CAPTURE_BYTES.min(4096));
        let mut truncated = false;
        let mut chunk = [0u8; 4096];
        loop {
            match pipe.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    if kept.len() < MAX_CAPTURE_BYTES {
                        let remain = MAX_CAPTURE_BYTES - kept.len();
                        let take = n.min(remain);
                        kept.extend_from_slice(&chunk[..take]);
                        if n > take {
                            truncated = true;
                        }
                    } else {
                        truncated = true;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        let _ = tx.send((kept, truncated));
    });
    rx
}

fn format_captured_stream(bytes: &[u8], truncated: bool) -> String {
    let slice = if bytes.len() > MAX_CAPTURE_BYTES {
        &bytes[..MAX_CAPTURE_BYTES]
    } else {
        bytes
    };
    let text = String::from_utf8_lossy(slice).trim_end().to_string();
    if truncated || bytes.len() > MAX_CAPTURE_BYTES {
        format!("{text}\n... [输出已截断，超过 8 KB]")
    } else {
        text
    }
}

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

    #[cfg(windows)]
    let job = win_job::SubtreeJob::attach(child.as_raw_handle());

    let stdout_rx = child.stdout.take().map(spawn_bounded_pipe_reader);
    let stderr_rx = child.stderr.take().map(spawn_bounded_pipe_reader);

    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if start.elapsed() >= timeout {
                    timed_out = true;
                    #[cfg(windows)]
                    {
                        if let Some(ref j) = job {
                            j.terminate_subtree();
                        } else {
                            let _ = Command::new("taskkill")
                                .args(["/PID", &child.id().to_string(), "/T", "/F"])
                                .creation_flags(CREATE_NO_WINDOW)
                                .output();
                        }
                    }
                    let _ = child.kill();
                    let wait_deadline = Instant::now() + PIPE_JOIN_TIMEOUT;
                    while Instant::now() < wait_deadline {
                        if matches!(child.try_wait(), Ok(Some(_)) | Err(_)) {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(20));
                    }
                    break None;
                }
                std::thread::sleep(Duration::from_millis(40));
            }
            Err(_) => break None,
        }
    };

    #[cfg(windows)]
    drop(job);

    let (out_bytes, out_trunc) = stdout_rx
        .and_then(|rx| rx.recv_timeout(PIPE_JOIN_TIMEOUT).ok())
        .unwrap_or_default();
    let (err_bytes, err_trunc) = stderr_rx
        .and_then(|rx| rx.recv_timeout(PIPE_JOIN_TIMEOUT).ok())
        .unwrap_or_default();
    let duration_ms = start.elapsed().as_millis() as u64;
    let stdout = format_captured_stream(&out_bytes, out_trunc);
    let mut stderr = format_captured_stream(&err_bytes, err_trunc);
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

    #[test]
    fn batch_command_timeout_kills_descendant_subtree_and_caps_output_memory() {
        let tmp = std::env::temp_dir().join(format!("ai_pm_batch_p110_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();

        // 1. Timeout must terminate descendant subprocesses (e.g. ping.exe) promptly via Windows Job Object
        #[cfg(windows)]
        {
            let started = Instant::now();
            let (ok, code, duration_ms, _stdout, stderr) =
                run_single_shell_command(&tmp, "ping -n 15 127.0.0.1", Duration::from_millis(800));
            let wall = started.elapsed();
            assert!(!ok);
            assert!(code.is_none());
            assert!(stderr.contains("命令超时"), "expected timeout notice, got: {stderr}");
            assert!(
                wall < Duration::from_secs(4) && duration_ms < 4000,
                "descendant ping.exe must be killed promptly instead of blocking until completion (wall={wall:?}, duration_ms={duration_ms})"
            );
        }

        // 2. Large output (> 32 KiB) must be bounded while streaming and truncated at 8 KiB
        #[cfg(windows)]
        let flood_cmd = "for /L %i in (1,1,400) do @echo 0123456789abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz0123456789";
        #[cfg(not(windows))]
        let flood_cmd = "yes 0123456789abcdefghijklmnopqrstuvwxyz0123456789 | head -n 400";

        let (ok, _code, _ms, stdout, _stderr) =
            run_single_shell_command(&tmp, flood_cmd, Duration::from_secs(10));
        assert!(ok);
        assert!(
            stdout.contains("输出已截断，超过 8 KB"),
            "large output must include 8 KB truncation marker"
        );
        assert!(
            stdout.len() <= MAX_CAPTURE_BYTES + 128,
            "captured stdout must stay bounded near 8 KiB, got {} bytes",
            stdout.len()
        );

        let _ = fs::remove_dir_all(&tmp);
    }
}
