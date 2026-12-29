use crate::claude_config::write_json_atomically_with_backup;
use crate::models::{normalize_display_path, path_key};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant, UNIX_EPOCH};

static STEALTH_OP_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone)]
pub struct StealthPaths {
    pub jobs_dir: PathBuf,
    pub pins_file: PathBuf,
    pub roster_file: PathBuf,
    pub sessions_dir: PathBuf,
    pub vault_dir: PathBuf,
    pub manifest_file: PathBuf,
    pub projects_dir: PathBuf,
}

impl StealthPaths {
    pub fn from_claude_dir(claude_dir: &Path) -> Self {
        let jobs_dir = claude_dir.join("jobs");
        let pins_file = jobs_dir.join("pins.json");
        let roster_file = claude_dir.join("daemon").join("roster.json");
        let sessions_dir = claude_dir.join("sessions");
        let vault_dir = claude_dir.join("jobs-stealth");
        let manifest_file = vault_dir.join("manifest.json");
        let projects_dir = claude_dir.join("projects");
        Self {
            jobs_dir,
            pins_file,
            roster_file,
            sessions_dir,
            vault_dir,
            manifest_file,
            projects_dir,
        }
    }

    pub fn default_user() -> Result<Self, String> {
        let home =
            crate::claude_config::home_dir().ok_or_else(|| "无法获取用户主目录".to_string())?;
        Ok(Self::from_claude_dir(&home.join(".claude")))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HiddenAgentRecord {
    pub id: String,
    pub session_id: Option<String>,
    pub name: Option<String>,
    pub cwd: Option<String>,
    pub detail: Option<String>,
    pub original_state: String,
    pub was_pinned: bool,
    pub was_live: bool,
    pub hidden_at: String,
    #[serde(default)]
    pub hidden_by_global_toggle: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StealthManifest {
    #[serde(default = "default_manifest_version")]
    pub version: u32,
    #[serde(default)]
    pub stealth_active: bool,
    #[serde(default)]
    pub pin_on_restore: bool,
    #[serde(default)]
    pub auto_hide_enabled: bool,
    #[serde(default = "default_auto_hide_hours")]
    pub auto_hide_hours: u32,
    #[serde(default = "default_true")]
    pub auto_hide_skip_pinned: bool,
    #[serde(default = "default_true")]
    pub auto_hide_skip_live: bool,
    #[serde(default = "default_auto_hide_keep_per_project")]
    pub auto_hide_keep_per_project: u32,
    #[serde(default = "default_auto_hide_protected_stages")]
    pub auto_hide_protected_stages: Vec<String>,
    /// `"keep_recent"` (default: protected stages keep newest N sessions while older excess still hides;
    /// non-protected stages clear to 0) | `"skip_all"` (protected stages skip smart-hide 100%).
    #[serde(default = "default_auto_hide_stage_policy")]
    pub auto_hide_stage_policy: String,
    #[serde(default = "default_true")]
    pub auto_hibernate_enabled: bool,
    #[serde(default = "default_auto_hibernate_minutes")]
    pub auto_hibernate_minutes: u32,
    #[serde(default)]
    pub protected_session_ids: Vec<String>,
    #[serde(default)]
    pub protected_project_paths: Vec<String>,
    #[serde(default)]
    pub session_notes: BTreeMap<String, String>,
    #[serde(default)]
    pub hidden: BTreeMap<String, HiddenAgentRecord>,
}

fn default_manifest_version() -> u32 {
    1
}

fn default_true() -> bool {
    true
}

fn default_auto_hide_hours() -> u32 {
    72
}

fn default_auto_hide_keep_per_project() -> u32 {
    1
}

fn default_auto_hide_protected_stages() -> Vec<String> {
    vec!["active".to_string()]
}

fn default_auto_hide_stage_policy() -> String {
    "keep_recent".to_string()
}

fn normalize_stage_list(stages: &[String]) -> Vec<String> {
    let valid = ["inbox", "active", "standby", "archived"];
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for s in stages {
        let lower = s.trim().to_lowercase();
        if valid.contains(&lower.as_str()) && seen.insert(lower.clone()) {
            out.push(lower);
        }
    }
    out
}

fn normalize_stage_policy(raw: &str) -> String {
    if raw.trim() == "skip_all" {
        "skip_all".to_string()
    } else {
        "keep_recent".to_string()
    }
}

fn default_auto_hibernate_minutes() -> u32 {
    30
}

impl Default for StealthManifest {
    fn default() -> Self {
        Self {
            version: 1,
            stealth_active: false,
            pin_on_restore: false,
            auto_hide_enabled: false,
            auto_hide_hours: default_auto_hide_hours(),
            auto_hide_skip_pinned: true,
            auto_hide_skip_live: true,
            auto_hide_keep_per_project: default_auto_hide_keep_per_project(),
            auto_hide_protected_stages: default_auto_hide_protected_stages(),
            auto_hide_stage_policy: default_auto_hide_stage_policy(),
            auto_hibernate_enabled: true,
            auto_hibernate_minutes: default_auto_hibernate_minutes(),
            protected_session_ids: Vec::new(),
            protected_project_paths: Vec::new(),
            session_notes: BTreeMap::new(),
            hidden: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSessionEntry {
    pub id: String,
    pub session_id: Option<String>,
    pub name: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
    pub cwd: Option<String>,
    pub state: String, // "working" | "blocked" | "done" | "stopped" | "unknown"
    pub tempo: Option<String>,
    pub detail: Option<String>,
    pub updated_at: Option<String>,
    pub created_at: Option<String>,
    #[serde(default)]
    pub completed_at: Option<String>,
    #[serde(skip)]
    pub native_recap_at_ms: Option<i64>,
    #[serde(default)]
    pub is_unread: bool,
    pub is_live: bool,
    pub live_pids: Vec<u32>,
    pub is_pinned: bool,
    pub is_protected_session: bool,
    pub is_protected_by_project: bool,
    pub is_protected: bool,
    #[serde(default)]
    pub fork_parent_session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HiddenAgentEntry {
    #[serde(flatten)]
    pub record: HiddenAgentRecord,
    #[serde(default)]
    pub note: Option<String>,
    pub is_protected: bool,
    pub vault_folder_exists: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStealthOverview {
    pub stealth_active: bool,
    pub pin_on_restore: bool,
    pub auto_hide_enabled: bool,
    pub auto_hide_hours: u32,
    pub auto_hide_skip_pinned: bool,
    pub auto_hide_skip_live: bool,
    pub auto_hide_keep_per_project: u32,
    #[serde(default = "default_auto_hide_protected_stages")]
    pub auto_hide_protected_stages: Vec<String>,
    #[serde(default = "default_auto_hide_stage_policy")]
    pub auto_hide_stage_policy: String,
    #[serde(default = "default_true")]
    pub auto_hibernate_enabled: bool,
    #[serde(default = "default_auto_hibernate_minutes")]
    pub auto_hibernate_minutes: u32,
    pub vault_dir: String,
    pub manifest_path: String,
    pub protected_session_ids: Vec<String>,
    pub protected_project_paths: Vec<String>,
    pub visible_agents: Vec<AgentSessionEntry>,
    pub hidden_agents: Vec<HiddenAgentEntry>,
    pub live_count: usize,
    pub working_live_count: usize,
    #[serde(default)]
    pub idle_live_count: usize,
    pub hidden_count: usize,
    #[serde(default)]
    pub global_hidden_count: usize,
    #[serde(default)]
    pub unread_count: usize,
    #[serde(default)]
    pub agy_sessions: Vec<crate::models::AgySessionEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HibernateReport {
    pub stopped: Vec<String>,
    pub skipped: Vec<String>,
    pub failed: Vec<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedWorkingAgent {
    pub id: String,
    pub name: Option<String>,
    pub cwd: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StealthActionReport {
    pub action: String, // "hide" | "restore" | "noop"
    pub succeeded: Vec<String>,
    pub skipped_working: Vec<SkippedWorkingAgent>,
    pub failed: Vec<String>,
    pub stealth_active: bool,
    pub hidden_count: usize,
    #[serde(default)]
    pub global_hidden_count: usize,
    pub message: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStealthConfigInput {
    pub pin_on_restore: Option<bool>,
    #[serde(default)]
    pub auto_hide_enabled: Option<bool>,
    #[serde(default)]
    pub auto_hide_hours: Option<u32>,
    #[serde(default)]
    pub auto_hide_skip_pinned: Option<bool>,
    #[serde(default)]
    pub auto_hide_skip_live: Option<bool>,
    #[serde(default)]
    pub auto_hide_keep_per_project: Option<u32>,
    #[serde(default)]
    pub auto_hide_protected_stages: Option<Vec<String>>,
    #[serde(default)]
    pub auto_hide_stage_policy: Option<String>,
    #[serde(default)]
    pub auto_hibernate_enabled: Option<bool>,
    #[serde(default)]
    pub auto_hibernate_minutes: Option<u32>,
    pub protected_session_ids: Option<Vec<String>>,
    pub protected_project_paths: Option<Vec<String>>,
}

pub fn validate_job_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 64 {
        return Err(format!("非法的会话 ID: \"{id}\""));
    }
    if id.contains('/')
        || id.contains('\\')
        || id.contains("..")
        || id.starts_with('.')
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(format!("会话 ID 包含非法字符: \"{id}\""));
    }
    Ok(())
}

#[cfg(windows)]
fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(
            desired_access: u32,
            inherit_handle: i32,
            process_id: u32,
        ) -> *mut std::ffi::c_void;
        fn GetExitCodeProcess(handle: *mut std::ffi::c_void, exit_code: *mut u32) -> i32;
        fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
    }

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut exit_code);
        CloseHandle(handle);
        ok != 0 && exit_code == STILL_ACTIVE
    }
}

#[cfg(not(windows))]
fn is_pid_alive(_pid: u32) -> bool {
    false
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ProcessIdentity {
    pid: u32,
    created_at_ms: i64,
    image_name: String,
}

/// Only populated for unambiguous, target-bound process start records.
#[derive(Debug, Clone)]
struct PidOwnershipEvidence {
    started_at_ms: i64,
}

trait ProcessControl {
    fn inspect_process(&self, pid: u32) -> Option<ProcessIdentity>;
    fn terminate_verified(&self, expected: &ProcessIdentity, timeout: Duration) -> Result<(), String>;
}

struct OsProcessControl;

#[cfg(windows)]
mod win_proc {
    use super::ProcessIdentity;
    use std::ffi::c_void;
    use std::path::Path;
    use std::thread;
    use std::time::{Duration, Instant};

    const PROCESS_TERMINATE: u32 = 0x0001;
    const PROCESS_SYNCHRONIZE: u32 = 0x0010_0000;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;
    const WAIT_OBJECT_0: u32 = 0;
    const FILETIME_UNIX_EPOCH_TICKS: u64 = 116_444_736_000_000_000;

    #[repr(C)]
    #[derive(Default, Copy, Clone)]
    struct FileTime {
        low_date_time: u32,
        high_date_time: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(desired_access: u32, inherit_handle: i32, process_id: u32) -> *mut c_void;
        fn GetExitCodeProcess(handle: *mut c_void, exit_code: *mut u32) -> i32;
        fn GetProcessTimes(
            handle: *mut c_void,
            creation: *mut FileTime,
            exit: *mut FileTime,
            kernel: *mut FileTime,
            user: *mut FileTime,
        ) -> i32;
        fn QueryFullProcessImageNameW(
            handle: *mut c_void,
            flags: u32,
            exe_name: *mut u16,
            size: *mut u32,
        ) -> i32;
        fn TerminateProcess(handle: *mut c_void, exit_code: u32) -> i32;
        fn WaitForSingleObject(handle: *mut c_void, millis: u32) -> u32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    unsafe fn inspect_handle(handle: *mut c_void, pid: u32) -> Option<ProcessIdentity> {
        let mut exit_code: u32 = 0;
        if GetExitCodeProcess(handle, &mut exit_code) == 0 || exit_code != STILL_ACTIVE {
            return None;
        }
        let mut creation = FileTime::default();
        let mut exit_t = FileTime::default();
        let mut kernel_t = FileTime::default();
        let mut user_t = FileTime::default();
        if GetProcessTimes(handle, &mut creation, &mut exit_t, &mut kernel_t, &mut user_t) == 0 {
            return None;
        }
        let ticks = ((creation.high_date_time as u64) << 32) | (creation.low_date_time as u64);
        if ticks < FILETIME_UNIX_EPOCH_TICKS {
            return None;
        }
        let created_at_ms = ((ticks - FILETIME_UNIX_EPOCH_TICKS) / 10_000) as i64;

        let mut buf = vec![0u16; 1024];
        let mut len = buf.len() as u32;
        if QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) == 0 || len == 0 {
            return None;
        }
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        let image_name = Path::new(&full)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if image_name.is_empty() {
            return None;
        }
        Some(ProcessIdentity {
            pid,
            created_at_ms,
            image_name,
        })
    }

    pub fn inspect(pid: u32) -> Option<ProcessIdentity> {
        if pid == 0 {
            return None;
        }
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return None;
            }
            let res = inspect_handle(handle, pid);
            CloseHandle(handle);
            res
        }
    }

    pub fn terminate_verified(expected: &ProcessIdentity, timeout: Duration) -> Result<(), String> {
        unsafe {
            let handle = OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE,
                0,
                expected.pid,
            );
            if handle.is_null() {
                return Err(format!("无法打开进程句柄 PID {}", expected.pid));
            }
            let live = inspect_handle(handle, expected.pid);
            let Some(actual) = live else {
                CloseHandle(handle);
                return Ok(());
            };
            if actual.created_at_ms != expected.created_at_ms
                || actual.image_name != expected.image_name
            {
                CloseHandle(handle);
                return Err(format!(
                    "PID {} 身份在终止前发生变化（疑似 PID 复用: {}），已中止",
                    expected.pid, actual.image_name
                ));
            }
            let ok = TerminateProcess(handle, 1);
            if ok == 0 {
                CloseHandle(handle);
                return Err(format!("终止已核验进程 PID {} 失败", expected.pid));
            }
            let wait_ms = timeout.as_millis().min(5000) as u32;
            let waited = WaitForSingleObject(handle, wait_ms);
            CloseHandle(handle);
            if waited == WAIT_OBJECT_0 {
                thread::sleep(Duration::from_millis(120));
                Ok(())
            } else {
                let deadline = Instant::now() + Duration::from_millis(200);
                while Instant::now() < deadline {
                    if inspect(expected.pid)
                        .is_none_or(|cur| cur.created_at_ms != expected.created_at_ms)
                    {
                        return Ok(());
                    }
                    thread::sleep(Duration::from_millis(40));
                }
                Err(format!("等待进程 PID {} 退出超时", expected.pid))
            }
        }
    }
}

impl ProcessControl for OsProcessControl {
    fn inspect_process(&self, pid: u32) -> Option<ProcessIdentity> {
        #[cfg(windows)]
        {
            win_proc::inspect(pid)
        }
        #[cfg(not(windows))]
        {
            let _ = pid;
            None
        }
    }

    fn terminate_verified(&self, expected: &ProcessIdentity, timeout: Duration) -> Result<(), String> {
        #[cfg(windows)]
        {
            win_proc::terminate_verified(expected, timeout)
        }
        #[cfg(not(windows))]
        {
            let _ = (expected, timeout);
            Err("当前平台不支持校验后终止进程".to_string())
        }
    }
}

fn is_claude_runtime_image(image_name: &str) -> bool {
    matches!(
        image_name.to_ascii_lowercase().as_str(),
        "claude.exe" | "claude" | "node.exe" | "node" | "bun.exe" | "bun"
    )
}

fn parse_timestamp_to_ms(val: &Value) -> Option<i64> {
    if let Some(n) = val.as_i64() {
        // Distinguish seconds vs milliseconds
        return if n < 10_000_000_000 { n.checked_mul(1000) } else { Some(n) };
    }
    if let Some(s) = val.as_str() {
        if let Ok(dt) = DateTime::parse_from_rfc3339(s.trim()) {
            return Some(dt.timestamp_millis());
        }
    }
    None
}

fn verify_pid_for_termination<P: ProcessControl>(
    ctrl: &P,
    pid: u32,
    evidence: Option<&PidOwnershipEvidence>,
    state_created_at_ms: Option<i64>,
) -> Result<Option<ProcessIdentity>, String> {
    if pid == 0 || pid == std::process::id() {
        return Ok(None);
    }
    let Some(ident) = ctrl.inspect_process(pid) else {
        return Err(format!("PID {pid} 无法读取进程身份，已跳过终止"));
    };
    if !is_claude_runtime_image(&ident.image_name) {
        return Err(format!(
            "PID {pid} 当前程序为 {}（非 Claude 运行时，疑似 PID 复用），已跳过终止",
            ident.image_name
        ));
    }
    let Some(ev) = evidence else {
        return Err(format!("PID {pid} 缺少匹配任务或会话的启动时间，无法确认归属，已跳过终止"));
    };
    // Some records have second precision. A file's mtime says nothing about process creation.
    if ident.created_at_ms.abs_diff(ev.started_at_ms) > 1_000
        || state_created_at_ms.is_some_and(|t| ident.created_at_ms < t.saturating_sub(60_000))
    {
        return Err(format!("PID {pid} 启动时间与会话记录不匹配（疑似 PID 复用），已跳过终止"));
    }
    Ok(Some(ident))
}

fn terminate_verified_pids_with<P: ProcessControl>(
    ctrl: &P,
    pids: &[u32],
    evidence_by_pid: &HashMap<u32, PidOwnershipEvidence>,
    state_created_at_ms: Option<i64>,
    timeout: Duration,
) -> Result<(), String> {
    let mut errors = Vec::new();
    for &pid in pids {
        match verify_pid_for_termination(ctrl, pid, evidence_by_pid.get(&pid), state_created_at_ms) {
            Ok(Some(ident)) => {
                if let Err(e) = ctrl.terminate_verified(&ident, timeout) {
                    errors.push(e);
                }
            }
            Ok(None) => {}
            Err(reason) => errors.push(reason),
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("；"))
    }
}

/// Cross-process exclusive file lock guarding stealth manifest/vault mutations between GUI & CLI.
struct StealthFileLock {
    #[cfg(windows)]
    file: fs::File,
    #[cfg(not(windows))]
    _file: fs::File,
}

#[cfg(windows)]
impl StealthFileLock {
    fn acquire(vault_dir: &Path) -> Result<Self, String> {
        use std::os::windows::io::AsRawHandle;
        const LOCKFILE_EXCLUSIVE_LOCK: u32 = 0x0000_0002;
        #[repr(C)]
        struct Overlapped {
            internal: usize,
            internal_high: usize,
            offset: u32,
            offset_high: u32,
            event: *mut std::ffi::c_void,
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn LockFileEx(
                file: *mut std::ffi::c_void,
                flags: u32,
                reserved: u32,
                low: u32,
                high: u32,
                overlapped: *mut Overlapped,
            ) -> i32;
        }
        fs::create_dir_all(vault_dir).map_err(|e| format!("创建隐身保险箱目录失败: {e}"))?;
        let lock_path = vault_dir.join(".stealth.lock");
        let file = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&lock_path)
            .map_err(|e| format!("打开隐身跨进程锁失败: {e}"))?;
        let mut ov = Overlapped {
            internal: 0,
            internal_high: 0,
            offset: 0,
            offset_high: 0,
            event: std::ptr::null_mut(),
        };
        let ok = unsafe {
            LockFileEx(
                file.as_raw_handle(),
                LOCKFILE_EXCLUSIVE_LOCK,
                0,
                1,
                0,
                &mut ov,
            )
        };
        if ok == 0 {
            return Err("获取隐身跨进程文件锁失败".to_string());
        }
        Ok(Self { file })
    }
}

#[cfg(windows)]
impl Drop for StealthFileLock {
    fn drop(&mut self) {
        use std::os::windows::io::AsRawHandle;
        #[repr(C)]
        struct Overlapped {
            internal: usize,
            internal_high: usize,
            offset: u32,
            offset_high: u32,
            event: *mut std::ffi::c_void,
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn UnlockFileEx(
                file: *mut std::ffi::c_void,
                reserved: u32,
                low: u32,
                high: u32,
                overlapped: *mut Overlapped,
            ) -> i32;
        }
        let mut ov = Overlapped {
            internal: 0,
            internal_high: 0,
            offset: 0,
            offset_high: 0,
            event: std::ptr::null_mut(),
        };
        unsafe {
            let _ = UnlockFileEx(self.file.as_raw_handle(), 0, 1, 0, &mut ov);
        }
    }
}

#[cfg(not(windows))]
impl StealthFileLock {
    fn acquire(vault_dir: &Path) -> Result<Self, String> {
        fs::create_dir_all(vault_dir).map_err(|e| format!("创建隐身保险箱目录失败: {e}"))?;
        let lock_path = vault_dir.join(".stealth.lock");
        let file = fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(&lock_path)
            .map_err(|e| format!("打开隐身跨进程锁失败: {e}"))?;
        file.lock().map_err(|e| format!("获取隐身跨进程文件锁失败: {e}"))?;
        Ok(Self { _file: file })
    }
}

fn acquire_stealth_write_lock(
    paths: &StealthPaths,
) -> Result<(std::sync::MutexGuard<'static, ()>, StealthFileLock), String> {
    let mem_guard = STEALTH_OP_LOCK
        .lock()
        .map_err(|_| "获取隐身操作锁失败".to_string())?;
    let file_lock = StealthFileLock::acquire(&paths.vault_dir)?;
    Ok((mem_guard, file_lock))
}

/// Strictly distinguishes missing manifest (`Ok(default)`) from unreadable or corrupted
/// manifest (`Err`), preventing silent reset of `was_pinned`, `was_live`, notes, or protections.
fn load_manifest_checked(paths: &StealthPaths) -> Result<StealthManifest, String> {
    match fs::read_to_string(&paths.manifest_file) {
        Ok(raw) => serde_json::from_str::<StealthManifest>(&raw).map_err(|e| {
            format!(
                "隐身清单 {} 格式损坏，已保留原文件未覆盖: {e}",
                paths.manifest_file.display()
            )
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(StealthManifest::default()),
        Err(e) => Err(format!(
            "读取隐身清单 {} 失败: {e}",
            paths.manifest_file.display()
        )),
    }
}

fn load_manifest(paths: &StealthPaths) -> StealthManifest {
    load_manifest_checked(paths).unwrap_or_default()
}

fn save_manifest(paths: &StealthPaths, manifest: &StealthManifest) -> Result<(), String> {
    fs::create_dir_all(&paths.vault_dir).map_err(|e| format!("创建隐身保险箱目录失败: {e}"))?;
    let val = serde_json::to_value(manifest).map_err(|e| format!("序列化隐身清单失败: {e}"))?;
    write_json_atomically_with_backup(&paths.manifest_file, &val, ".ai-pm.bak")?;
    invalidate_stealth_cache();
    Ok(())
}

fn load_pins(paths: &StealthPaths) -> Vec<String> {
    let Ok(raw) = fs::read_to_string(&paths.pins_file) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<String>>(&raw).unwrap_or_default()
}

fn save_pins(paths: &StealthPaths, pins: &[String]) -> Result<(), String> {
    fs::create_dir_all(&paths.jobs_dir).map_err(|e| format!("创建 jobs 目录失败: {e}"))?;
    let val = Value::Array(pins.iter().map(|s| json!(s)).collect());
    write_json_atomically_with_backup(&paths.pins_file, &val, ".ai-pm.bak")?;
    invalidate_stealth_cache();
    Ok(())
}

// Unlike the read-only overview, mutations must never replace an unreadable or
// malformed pins file with an empty list.
fn load_pins_for_update(paths: &StealthPaths) -> Result<Vec<String>, String> {
    match fs::read_to_string(&paths.pins_file) {
        Ok(raw) => serde_json::from_str(&raw)
            .map_err(|e| format!("置顶文件格式无效，已取消修改: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("读取置顶文件失败，已取消修改: {e}")),
    }
}

pub fn set_agent_session_pins_at(
    paths: &StealthPaths,
    ids: &[String],
    pinned: bool,
) -> Result<usize, String> {
    let _guard = acquire_stealth_write_lock(paths)?;
    let mut unique = HashSet::new();
    for id in ids {
        validate_job_id(id)?;
        if !paths.jobs_dir.join(id).join("state.json").is_file() {
            return Err(format!("{id}: 可见会话不存在，已取消置顶操作"));
        }
        unique.insert(id.as_str());
    }
    let mut pins = load_pins_for_update(paths)?;
    let mut changed = 0;
    if pinned {
        for id in ids {
            if unique.remove(id.as_str()) && !pins.iter().any(|p| p == id) {
                pins.push(id.clone());
                changed += 1;
            }
        }
    } else {
        let before = pins.len();
        pins.retain(|id| !unique.contains(id.as_str()));
        changed = before - pins.len();
    }
    if changed > 0 {
        save_pins(paths, &pins)?;
    }
    Ok(changed)
}

pub fn set_agent_session_pins(ids: &[String], pinned: bool) -> Result<usize, String> {
    set_agent_session_pins_at(&StealthPaths::default_user()?, ids, pinned)
}

/// Remove pins from `~/.claude/jobs/pins.json` for visible offline sessions whose state is
/// `stopped`, `done`, or `unknown`. Active/live/working/blocked pinned sessions stay untouched.
pub fn unpin_stopped_agent_sessions_at(paths: &StealthPaths) -> Result<usize, String> {
    let _guard = acquire_stealth_write_lock(paths)?;
    let mut pins = load_pins_for_update(paths)?;
    if pins.is_empty() {
        return Ok(0);
    }
    let (live_by_job, live_by_sid) = collect_live_pid_maps(paths);
    let mut stale_ids = HashSet::new();
    for id in &pins {
        let dir = paths.jobs_dir.join(id);
        if !dir.is_dir() {
            continue;
        }
        let Some(meta) = read_job_state_dir(&dir) else {
            continue;
        };
        let is_live = live_by_job.contains_key(id)
            || meta
                .session_id
                .as_deref()
                .map(|sid| live_by_sid.contains_key(sid))
                .unwrap_or(false);
        if is_live {
            continue;
        }
        if matches!(meta.state.as_str(), "stopped" | "done" | "unknown") {
            stale_ids.insert(id.clone());
        }
    }
    if stale_ids.is_empty() {
        return Ok(0);
    }
    let before = pins.len();
    pins.retain(|id| !stale_ids.contains(id));
    let removed = before.saturating_sub(pins.len());
    if removed > 0 {
        save_pins(paths, &pins)?;
    }
    Ok(removed)
}

pub fn unpin_stopped_agent_sessions() -> Result<usize, String> {
    unpin_stopped_agent_sessions_at(&StealthPaths::default_user()?)
}

/// Remove orphaned pin IDs from `~/.claude/jobs/pins.json` whose job directory no longer exists
/// in either `~/.claude/jobs/` or `~/.claude/jobs-stealth/` (nor in manifest.hidden).
pub fn prune_orphan_agent_pins_at(paths: &StealthPaths) -> Result<usize, String> {
    let _guard = acquire_stealth_write_lock(paths)?;
    let mut pins = load_pins_for_update(paths)?;
    if pins.is_empty() {
        return Ok(0);
    }
    let manifest = load_manifest_checked(paths)?;
    let before = pins.len();
    pins.retain(|id| {
        paths.jobs_dir.join(id).is_dir()
            || paths.vault_dir.join(id).is_dir()
            || manifest.hidden.contains_key(id)
    });
    let removed = before.saturating_sub(pins.len());
    if removed > 0 {
        save_pins(paths, &pins)?;
    }
    Ok(removed)
}

pub fn prune_orphan_agent_pins() -> Result<usize, String> {
    prune_orphan_agent_pins_at(&StealthPaths::default_user()?)
}

type UnifiedLiveSessions = (
    HashMap<String, Vec<u32>>,
    HashMap<String, Vec<u32>>,
    HashMap<String, String>,
    HashMap<String, String>,
);
type JobStateCache = HashMap<PathBuf, (u128, u64, RawJobState)>;
type TimelineDoneCache = HashMap<PathBuf, (u128, u64, Option<String>)>;

/// Single-pass scan of `roster.json` and `~/.claude/sessions/<pid>.json` returning both
/// alive PID maps AND alive session status (`"busy"` / `"idle"`). Eliminates the duplicate
/// `read_dir` + JSON parse + Win32 `OpenProcess` pass on every overview refresh.
fn collect_live_sessions_unified(paths: &StealthPaths) -> UnifiedLiveSessions {
    let mut by_job_id: HashMap<String, Vec<u32>> = HashMap::new();
    let mut by_session_id: HashMap<String, Vec<u32>> = HashMap::new();
    let mut status_by_job: HashMap<String, String> = HashMap::new();
    let mut status_by_sid: HashMap<String, String> = HashMap::new();

    // 1. Daemon roster.json -> workers.<shortId>.{pid, sessionId}
    if let Ok(raw) = fs::read_to_string(&paths.roster_file) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            if let Some(workers) = val.get("workers").and_then(|v| v.as_object()) {
                for (short_id, w) in workers {
                    if let Some(pid) = w.get("pid").and_then(|v| v.as_u64()).map(|n| n as u32) {
                        if is_pid_alive(pid) {
                            let entry = by_job_id.entry(short_id.clone()).or_default();
                            if !entry.contains(&pid) {
                                entry.push(pid);
                            }
                            if let Some(sid) = w.get("sessionId").and_then(|v| v.as_str()) {
                                let se = by_session_id.entry(sid.to_string()).or_default();
                                if !se.contains(&pid) {
                                    se.push(pid);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let upsert_status = |map: &mut HashMap<String, String>, key: String, status: &str| {
        if let Some(existing) = map.get_mut(&key) {
            if status == "busy" {
                *existing = "busy".to_string();
            }
        } else {
            map.insert(key, status.to_string());
        }
    };

    // 2. Single pass over ~/.claude/sessions/<pid>.json -> {pid, jobId, sessionId, status}
    if let Ok(entries) = fs::read_dir(&paths.sessions_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            let Ok(raw) = fs::read_to_string(&p) else {
                continue;
            };
            let Ok(val) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            let Some(pid) = val.get("pid").and_then(|v| v.as_u64()).map(|n| n as u32) else {
                continue;
            };
            if !is_pid_alive(pid) {
                continue;
            }
            if let Some(sid) = val.get("sessionId").and_then(|v| v.as_str()) {
                let se = by_session_id.entry(sid.to_string()).or_default();
                if !se.contains(&pid) {
                    se.push(pid);
                }
                if sid.len() >= 8 {
                    let short = sid[..8].to_string();
                    let je = by_job_id.entry(short).or_default();
                    if !je.contains(&pid) {
                        je.push(pid);
                    }
                }
            }
            if let Some(status) = val
                .get("status")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
            {
                if let Some(jid) = val.get("jobId").and_then(|v| v.as_str()) {
                    upsert_status(&mut status_by_job, jid.trim().to_lowercase(), &status);
                }
                if let Some(sid) = val.get("sessionId").and_then(|v| v.as_str()) {
                    let sid_l = sid.trim().to_lowercase();
                    upsert_status(&mut status_by_sid, sid_l.clone(), &status);
                    if sid_l.len() >= 8 {
                        upsert_status(&mut status_by_job, sid_l[..8].to_string(), &status);
                    }
                }
            }
        }
    }

    (by_job_id, by_session_id, status_by_job, status_by_sid)
}

/// Resolve accurate real-time session state combining `state.json`, `tempo`, PID liveness,
/// and `~/.claude/sessions/<pid>.json` `status` (`busy`/`idle`).
pub fn resolve_effective_job_state(
    raw_state: &str,
    tempo: Option<&str>,
    is_live: bool,
    live_session_status: Option<&str>,
) -> String {
    if is_live {
        let is_busy = live_session_status.is_some_and(|s| s.eq_ignore_ascii_case("busy"));
        let is_active_tempo = tempo.is_some_and(|t| t.eq_ignore_ascii_case("active"));
        if is_busy || is_active_tempo {
            return "working".to_string();
        }
        if raw_state == "blocked" {
            return "blocked".to_string();
        }
        return raw_state.to_string();
    }
    if matches!(raw_state, "working" | "blocked") {
        return "stopped".to_string();
    }
    raw_state.to_string()
}

/// Collect alive PIDs mapped by both short job ID (`daemonShort`) and full `sessionId`.
fn collect_live_pid_maps(paths: &StealthPaths) -> (HashMap<String, Vec<u32>>, HashMap<String, Vec<u32>>) {
    let (by_job_id, by_session_id, _, _) = collect_live_sessions_unified(paths);
    (by_job_id, by_session_id)
}

#[derive(Debug, Clone)]
struct RawJobState {
    session_id: Option<String>,
    name: Option<String>,
    cwd: Option<String>,
    state: String,
    tempo: Option<String>,
    detail: Option<String>,
    created_at: Option<String>,
    updated_at: Option<String>,
    last_terminal_at: Option<String>,
    fork_parent_session_id: Option<String>,
}

fn read_job_state_dir(job_dir: &Path) -> Option<RawJobState> {
    static JOB_STATE_CACHE: std::sync::OnceLock<std::sync::Mutex<JobStateCache>> =
        std::sync::OnceLock::new();

    let state_file = job_dir.join("state.json");
    let meta = fs::metadata(&state_file).ok()?;
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let len = meta.len();

    let cache = JOB_STATE_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some((cm, cl, st)) = guard.get(&state_file) {
            if *cm == mtime_ns && *cl == len {
                return Some(st.clone());
            }
        }
    }

    let raw = fs::read_to_string(&state_file).ok()?;
    let val = serde_json::from_str::<Value>(&raw).ok()?;
    let session_id = val
        .get("resumeSessionId")
        .or_else(|| val.get("sessionId"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let name = val
        .get("name")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let cwd = val
        .get("cwd")
        .or_else(|| val.get("originCwd"))
        .and_then(|v| v.as_str())
        .map(normalize_display_path)
        .filter(|s| !s.is_empty());
    let state = val
        .get("state")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string();
    let tempo = val
        .get("tempo")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let detail = val
        .get("detail")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let created_at = val
        .get("createdAt")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let updated_at = val
        .get("updatedAt")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let last_terminal_at = val
        .get("lastTerminalAt")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let fork_parent_session_id = val
        .get("forkParentSessionId")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let parsed = RawJobState {
        session_id,
        name,
        cwd,
        state,
        tempo,
        detail,
        created_at,
        updated_at,
        last_terminal_at,
        fork_parent_session_id,
    };
    if let Ok(mut guard) = cache.lock() {
        if guard.len() > 2048 {
            guard.clear();
        }
        guard.insert(state_file, (mtime_ns, len, parsed.clone()));
    }
    Some(parsed)
}

/// Read the tail of `jobs/<id>/timeline.jsonl` (up to 16 KB) and return the timestamp (`at`)
/// when the session entered its latest contiguous `"done"` run.
/// This ignores subsequent prompt-echo `"done"` lines (written while Claude prepares the next turn)
/// and avoids false unread re-triggers caused by housekeeping `state.json.updatedAt` drift on detach.
fn read_timeline_done_entered_at(job_dir: &Path) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};
    static TIMELINE_DONE_CACHE: std::sync::OnceLock<std::sync::Mutex<TimelineDoneCache>> =
        std::sync::OnceLock::new();

    let tl_path = job_dir.join("timeline.jsonl");
    let meta = fs::metadata(&tl_path).ok()?;
    let len = meta.len();
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);

    let cache = TIMELINE_DONE_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some((cm, cl, val)) = guard.get(&tl_path) {
            if *cm == mtime_ns && *cl == len {
                return val.clone();
            }
        }
    }

    let mut file = fs::File::open(&tl_path).ok()?;
    let tail_bytes: u64 = 16 * 1024;
    let truncated = len > tail_bytes;
    if truncated {
        let _ = file.seek(SeekFrom::End(-(tail_bytes as i64)));
    }
    let mut raw_bytes = Vec::new();
    file.read_to_end(&mut raw_bytes).ok()?;
    // Byte-safe lossy UTF-8 decoding so seeking into the middle of a multi-byte CJK character never fails
    let decoded = String::from_utf8_lossy(&raw_bytes);
    let slice: &str = if truncated {
        decoded
            .split_once('\n')
            .map(|(_, rest)| rest)
            .unwrap_or(&decoded)
    } else {
        &decoded
    };

    let mut entered_at: Option<String> = None;
    for line in slice.lines().rev() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let st = v.get("state").and_then(Value::as_str).unwrap_or_default();
        if st == "done" {
            if let Some(at) = v
                .get("at")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                // Keep walking backward through contiguous "done" lines to find the first one
                entered_at = Some(at.to_string());
            }
        } else if entered_at.is_some() {
            // Reached the preceding working/blocked state -> we found the exact entry into "done"
            break;
        } else {
            // Latest timeline state isn't "done" yet
            break;
        }
    }
    if let Ok(mut guard) = cache.lock() {
        if guard.len() > 2048 {
            guard.clear();
        }
        guard.insert(tl_path, (mtime_ns, len, entered_at.clone()));
    }
    entered_at
}

fn is_cwd_protected(cwd: Option<&str>, protected_path_keys: &HashSet<String>) -> bool {
    let Some(c) = cwd else {
        return false;
    };
    let key = path_key(c);
    if protected_path_keys.contains(&key) {
        return true;
    }
    // Also match sub-directories of a protected project (e.g., git worktrees or nested packages)
    protected_path_keys.iter().any(|pk| {
        if pk.is_empty() {
            return false;
        }
        let prefix = if pk.ends_with('\\') {
            pk.clone()
        } else {
            format!("{pk}\\")
        };
        key.starts_with(&prefix)
    })
}

fn rename_dir_with_retry(src: &Path, dst: &Path) -> Result<(), String> {
    let mut last_err = None;
    for attempt in 0..12 {
        match fs::rename(src, dst) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                if attempt < 11 {
                    thread::sleep(Duration::from_millis(120));
                }
            }
        }
    }
    Err(format!(
        "移动目录 {} -> {} 失败（文件可能仍被占用）: {}",
        src.display(),
        dst.display(),
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "未知错误".to_string())
    ))
}

fn reconcile_manifest_with_vault(paths: &StealthPaths, manifest: &mut StealthManifest) -> bool {
    let mut changed = false;

    // 1. Remove stale manifest records whose folder is no longer in vault
    let stale_ids: Vec<String> = manifest
        .hidden
        .keys()
        .filter(|id| !paths.vault_dir.join(id).is_dir())
        .cloned()
        .collect();
    for id in stale_ids {
        manifest.hidden.remove(&id);
        changed = true;
    }

    // 2. Discover orphan folders inside vault not tracked in manifest
    if let Ok(entries) = fs::read_dir(&paths.vault_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_dir() {
                continue;
            }
            let Some(name) = entry.file_name().to_str().map(|s| s.to_string()) else {
                continue;
            };
            if validate_job_id(&name).is_err() || manifest.hidden.contains_key(&name) {
                continue;
            }
            if let Some(raw) = read_job_state_dir(&p) {
                manifest.hidden.insert(
                    name.clone(),
                    HiddenAgentRecord {
                        id: name,
                        session_id: raw.session_id,
                        name: raw.name,
                        cwd: raw.cwd,
                        detail: raw.detail,
                        original_state: raw.state,
                        was_pinned: false,
                        was_live: false,
                        hidden_at: Utc::now().to_rfc3339(),
                        hidden_by_global_toggle: false,
                    },
                );
                changed = true;
            }
        }
    }

    if manifest.hidden.is_empty() && manifest.stealth_active {
        manifest.stealth_active = false;
        changed = true;
    }

    changed
}

fn collect_live_pid_evidence(
    paths: &StealthPaths,
    job_id: &str,
    session_id: Option<&str>,
) -> HashMap<u32, PidOwnershipEvidence> {
    let mut evidence = HashMap::new();
    let mut conflicts = HashSet::new();
    let mut record = |worker: Option<&str>, row: &Value| {
        let Some(pid) = row["pid"].as_u64().and_then(|p| u32::try_from(p).ok()) else {
            return;
        };
        let job = row["jobId"].as_str();
        let sid = row["sessionId"].as_str();
        // Never combine another session's timestamp with a stale PID from the roster.
        if worker.is_some_and(|id| id != job_id)
            || job.is_some_and(|id| id != job_id)
            || sid.zip(session_id).is_some_and(|(a, b)| a != b)
        {
            conflicts.insert(pid);
            return;
        }
        let matches_session = sid.is_some_and(|s| !s.is_empty() && Some(s) == session_id);
        if worker.is_none() && job.is_none() && !matches_session {
            return;
        }
        if let Some(started_at_ms) = parse_timestamp_to_ms(&row["startedAt"]) {
            let ev = evidence.entry(pid).or_insert(PidOwnershipEvidence { started_at_ms });
            if ev.started_at_ms.abs_diff(started_at_ms) > 1_000 {
                conflicts.insert(pid);
            }
        }
    };
    if let Ok(raw) = fs::read_to_string(&paths.roster_file) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            if let Some(workers) = val["workers"].as_object() {
                for (id, row) in workers {
                    record(Some(id), row);
                }
            }
        }
    }
    if let Ok(entries) = fs::read_dir(&paths.sessions_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            if let Ok(raw) = fs::read_to_string(p) {
                if let Ok(row) = serde_json::from_str::<Value>(&raw) {
                    record(None, &row);
                }
            }
        }
    }
    evidence.retain(|pid, _| !conflicts.contains(pid));
    evidence
}

/// Strictly read-only inspection of Claude Agent stealth state.
/// Reconciles vault folders ONLY in memory; never creates directories, never acquires write locks,
/// and never overwrites a missing or corrupted `manifest.json`.
pub fn inspect_agent_stealth_state_at(paths: &StealthPaths) -> Result<AgentStealthOverview, String> {
    let mut manifest = load_manifest_checked(paths)?;
    reconcile_manifest_with_vault(paths, &mut manifest);

    let pins_vec = load_pins(paths);
    let pins_set: HashSet<String> = pins_vec.into_iter().collect();
    let protected_sessions: HashSet<String> = manifest
        .protected_session_ids
        .iter()
        .cloned()
        .collect();
    let protected_path_keys: HashSet<String> = manifest
        .protected_project_paths
        .iter()
        .map(|p| path_key(p))
        .collect();

    let (by_job_id, by_session_id, status_by_job, status_by_sid) =
        collect_live_sessions_unified(paths);

    let mut visible_agents = Vec::new();
    if let Ok(entries) = fs::read_dir(&paths.jobs_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_dir() {
                continue;
            }
            let Some(id) = entry.file_name().to_str().map(|s| s.to_string()) else {
                continue;
            };
            if validate_job_id(&id).is_err() {
                continue;
            }
            let Some(raw) = read_job_state_dir(&p) else {
                continue;
            };

            let mut pids = by_job_id.get(&id).cloned().unwrap_or_default();
            if let Some(ref sid) = raw.session_id {
                if let Some(extra) = by_session_id.get(sid) {
                    for &pid in extra {
                        if !pids.contains(&pid) {
                            pids.push(pid);
                        }
                    }
                }
            }
            let is_live = !pids.is_empty();
            let live_status = status_by_job
                .get(&id.to_lowercase())
                .or_else(|| {
                    raw.session_id
                        .as_deref()
                        .and_then(|sid| status_by_sid.get(&sid.to_lowercase()))
                })
                .map(String::as_str);
            let effective_state =
                resolve_effective_job_state(&raw.state, raw.tempo.as_deref(), is_live, live_status);
            let is_pinned = pins_set.contains(&id);
            let is_protected_session = protected_sessions.contains(&id);
            let is_protected_by_project =
                is_cwd_protected(raw.cwd.as_deref(), &protected_path_keys);

            let note = manifest.session_notes.get(&id).cloned();
            let completed_at = if effective_state == "done" {
                read_timeline_done_entered_at(&p)
                    .or_else(|| raw.last_terminal_at.clone())
                    .or_else(|| raw.updated_at.clone())
            } else {
                raw.last_terminal_at.clone()
            };
            let native_recap_at_ms = fs::metadata(p.join("recap.trigger"))
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64);
            visible_agents.push(AgentSessionEntry {
                id,
                session_id: raw.session_id,
                name: raw.name,
                note,
                cwd: raw.cwd,
                state: effective_state,
                tempo: raw.tempo,
                detail: raw.detail,
                updated_at: raw.updated_at,
                created_at: raw.created_at,
                completed_at,
                native_recap_at_ms,
                is_unread: false,
                is_live,
                live_pids: pids,
                is_pinned,
                is_protected_session,
                is_protected_by_project,
                is_protected: is_protected_session || is_protected_by_project,
                fork_parent_session_id: raw.fork_parent_session_id,
            });
        }
    }

    // Sort: live first (working > blocked > done), then pinned, then non-done, then newest updatedAt
    visible_agents.sort_by(|a, b| {
        let state_rank = |s: &str| match s {
            "working" => 0,
            "blocked" => 1,
            "stopped" => 2,
            "done" => 3,
            _ => 4,
        };
        b.is_live
            .cmp(&a.is_live)
            .then_with(|| {
                if a.is_live && b.is_live {
                    state_rank(&a.state).cmp(&state_rank(&b.state))
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            .then_with(|| b.is_pinned.cmp(&a.is_pinned))
            .then_with(|| (a.state == "done").cmp(&(b.state == "done")))
            .then_with(|| b.updated_at.cmp(&a.updated_at))
            .then_with(|| a.id.cmp(&b.id))
    });

    let mut hidden_agents: Vec<HiddenAgentEntry> = manifest
        .hidden
        .values()
        .map(|rec| {
            let is_prot = protected_sessions.contains(&rec.id)
                || is_cwd_protected(rec.cwd.as_deref(), &protected_path_keys);
            let vault_folder_exists = paths.vault_dir.join(&rec.id).is_dir();
            let note = manifest.session_notes.get(&rec.id).cloned();
            HiddenAgentEntry {
                record: rec.clone(),
                note,
                is_protected: is_prot,
                vault_folder_exists,
            }
        })
        .collect();
    hidden_agents.sort_by(|a, b| b.record.hidden_at.cmp(&a.record.hidden_at));

    let live_count = visible_agents.iter().filter(|a| a.is_live).count();
    let working_live_count = visible_agents
        .iter()
        .filter(|a| a.is_live && a.state == "working")
        .count();
    let idle_live_count = visible_agents
        .iter()
        .filter(|a| is_hibernate_eligible_entry(a))
        .count();
    let hidden_count = hidden_agents.len();
    let global_hidden_count = hidden_agents
        .iter()
        .filter(|h| h.record.hidden_by_global_toggle)
        .count();

    Ok(AgentStealthOverview {
        stealth_active: manifest.stealth_active,
        pin_on_restore: manifest.pin_on_restore,
        auto_hide_enabled: manifest.auto_hide_enabled,
        auto_hide_hours: manifest.auto_hide_hours.clamp(1, 2160),
        auto_hide_skip_pinned: manifest.auto_hide_skip_pinned,
        auto_hide_skip_live: manifest.auto_hide_skip_live,
        auto_hide_keep_per_project: manifest.auto_hide_keep_per_project.min(10),
        auto_hide_protected_stages: normalize_stage_list(&manifest.auto_hide_protected_stages),
        auto_hide_stage_policy: normalize_stage_policy(&manifest.auto_hide_stage_policy),
        auto_hibernate_enabled: manifest.auto_hibernate_enabled,
        auto_hibernate_minutes: manifest.auto_hibernate_minutes.clamp(5, 720),
        vault_dir: paths.vault_dir.to_string_lossy().to_string(),
        manifest_path: paths.manifest_file.to_string_lossy().to_string(),
        protected_session_ids: manifest.protected_session_ids,
        protected_project_paths: manifest.protected_project_paths,
        visible_agents,
        hidden_agents,
        live_count,
        working_live_count,
        idle_live_count,
        hidden_count,
        global_hidden_count,
        unread_count: 0,
        agy_sessions: Vec::new(),
    })
}

fn parse_rfc3339_ms(raw: Option<&str>) -> Option<i64> {
    let s = raw?.trim();
    if s.is_empty() {
        return None;
    }
    chrono::DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

/// Annotate `overview.visible_agents` with `is_unread` and populate `overview.unread_count`.
/// A visible session in `state == "done"` is unread iff its completion timestamp (`completed_at` / `updated_at`)
/// is strictly newer than `max(baseline_at, watermarks[job_id])`.
pub fn apply_unread_watermarks(
    overview: &mut AgentStealthOverview,
    baseline_at: &str,
    watermarks: &HashMap<String, String>,
) {
    let baseline_ms = parse_rfc3339_ms(Some(baseline_at)).unwrap_or(i64::MAX);
    let mut unread = 0usize;
    for entry in &mut overview.visible_agents {
        if entry.state != "done" {
            entry.is_unread = false;
            continue;
        }
        let done_ms = parse_rfc3339_ms(
            entry
                .completed_at
                .as_deref()
                .or(entry.updated_at.as_deref()),
        );
        let Some(done_ms) = done_ms else {
            entry.is_unread = false;
            continue;
        };
        let mut seen_ms = watermarks
            .get(&entry.id.to_lowercase())
            .and_then(|s| parse_rfc3339_ms(Some(s)))
            .map(|ms| ms.max(baseline_ms))
            .unwrap_or(baseline_ms);
        if let Some(recap_ms) = entry.native_recap_at_ms {
            seen_ms = seen_ms.max(recap_ms);
        }
        entry.is_unread = done_ms > seen_ms;
        if entry.is_unread {
            unread += 1;
        }
    }
    overview.unread_count = unread;
}

type SearchStates = std::sync::Arc<HashMap<String, &'static str>>;

struct CachedStealth {
    at: Instant,
    overview: AgentStealthOverview,
    states: SearchStates,
}

fn stealth_snapshot_cache() -> &'static Mutex<Option<CachedStealth>> {
    static CACHE: Mutex<Option<CachedStealth>> = Mutex::new(None);
    &CACHE
}

pub(crate) fn search_states(ov: &AgentStealthOverview) -> SearchStates {
    let mut states = HashMap::new();
    for h in &ov.hidden_agents {
        states.insert(h.record.id.to_lowercase(), "hidden");
        if let Some(sid) = &h.record.session_id {
            states.insert(sid.to_lowercase(), "hidden");
        }
    }
    for a in &ov.visible_agents {
        let state = if a.state == "blocked" {
            "blocked"
        } else if a.is_live && a.state == "working" {
            "working"
        } else if a.is_live {
            "live"
        } else {
            "visible"
        };
        states.insert(a.id.to_lowercase(), state);
        if let Some(sid) = &a.session_id {
            states.insert(sid.to_lowercase(), state);
        }
    }
    std::sync::Arc::new(states)
}

pub(crate) fn search_snapshot() -> Option<SearchStates> {
    stealth_snapshot_cache()
        .try_lock()
        .ok()?
        .as_ref()
        .map(|cached| cached.states.clone())
}

pub fn invalidate_stealth_cache() {
    if let Ok(mut guard) = stealth_snapshot_cache().lock() {
        *guard = None;
    }
}

pub fn inspect_agent_stealth_state() -> Result<AgentStealthOverview, String> {
    let paths = StealthPaths::default_user()?;
    let ov = inspect_agent_stealth_state_at(&paths)?;
    let snapshot = CachedStealth {
        at: Instant::now(),
        states: search_states(&ov),
        overview: ov.clone(),
    };
    if let Ok(mut guard) = stealth_snapshot_cache().lock() {
        *guard = Some(snapshot);
    }
    Ok(ov)
}

/// Return a cached `AgentStealthOverview` if collected within `max_age`, otherwise scan fresh.
/// Deduplicates overlapping polls from Main Window, Floating Ball, Remote Bot, and Title Watcher.
pub fn inspect_agent_stealth_state_cached(
    max_age: std::time::Duration,
) -> Result<AgentStealthOverview, String> {
    if let Ok(guard) = stealth_snapshot_cache().lock() {
        if let Some(ref cached) = *guard {
            if cached.at.elapsed() <= max_age {
                return Ok(cached.overview.clone());
            }
        }
    }
    inspect_agent_stealth_state()
}

/// Strip Claude Code's leading terminal status spinner/glyph (e.g. `✳ `, `⠐ `, `⠂ `, `● `)
/// and check whether the active terminal window title matches a given Claude session name.
pub fn terminal_title_matches_session_name(title: &str, session_name: &str) -> bool {
    let target = session_name.trim().to_lowercase();
    if target.chars().count() < 2 {
        return false;
    }
    let trimmed = title.trim();
    if trimmed.is_empty() {
        return false;
    }

    // Remove a leading single status symbol / braille spinner followed by whitespace
    // (Claude Code sets titles like "✳ 试算优化" or "⠐ ai管理 claude skills").
    let stripped_body = {
        let mut chars = trimmed.chars();
        match chars.next() {
            Some(first) if !first.is_alphanumeric() => {
                let rest = chars.as_str();
                if rest.starts_with(char::is_whitespace) {
                    rest.trim()
                } else {
                    trimmed
                }
            }
            _ => trimmed,
        }
    };

    let candidate = stripped_body.to_lowercase();
    if candidate == target {
        return true;
    }
    // Terminal title may include prefix/suffix separator, e.g. "Claude - 试算优化"
    for sep in [" - ", " · ", " | ", ": "] {
        if let Some(after) = candidate.rsplit_once(sep).map(|(_, rhs)| rhs.trim()) {
            if after == target {
                return true;
            }
        }
        if let Some(before) = candidate.split_once(sep).map(|(lhs, _)| lhs.trim()) {
            if before == target {
                return true;
            }
        }
    }
    // Handle long session titles truncated by terminal tab title width (>= 6 chars overlap)
    if target.chars().count() >= 6 && candidate.chars().count() >= 6 {
        let cand_clean = candidate.trim_end_matches(['…', '.']);
        if cand_clean.chars().count() >= 6 && target.starts_with(cand_clean) {
            return true;
        }
    }
    false
}

#[cfg(windows)]
fn get_foreground_terminal_title() -> Option<String> {
    #[link(name = "user32")]
    extern "system" {
        fn GetForegroundWindow() -> *mut std::ffi::c_void;
        fn GetWindowTextW(hwnd: *mut std::ffi::c_void, buf: *mut u16, max_count: i32) -> i32;
        fn GetClassNameW(hwnd: *mut std::ffi::c_void, buf: *mut u16, max_count: i32) -> i32;
    }

    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_null() {
            return None;
        }
        let mut class_buf = [0u16; 128];
        let class_len = GetClassNameW(hwnd, class_buf.as_mut_ptr(), class_buf.len() as i32);
        if class_len <= 0 {
            return None;
        }
        let class_name = String::from_utf16_lossy(&class_buf[..class_len as usize]);
        let is_terminal_class = matches!(
            class_name.as_str(),
            "CASCADIA_HOSTING_WINDOW_CLASS" | "ConsoleWindowClass" | "Mintty" | "VirtualConsoleClass"
        ) || class_name.to_lowercase().contains("wezterm")
            || class_name.to_lowercase().contains("alacritty")
            || class_name.to_lowercase().contains("kitty");
        if !is_terminal_class {
            return None;
        }

        let mut title_buf = [0u16; 512];
        let title_len = GetWindowTextW(hwnd, title_buf.as_mut_ptr(), title_buf.len() as i32);
        if title_len <= 0 {
            return None;
        }
        let title = String::from_utf16_lossy(&title_buf[..title_len as usize]);
        let trimmed = title.trim().to_string();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    }
}

#[cfg(not(windows))]
fn get_foreground_terminal_title() -> Option<String> {
    None
}

/// Zero-overhead background watcher that detects when the user views a finished Claude session
/// directly inside native Agent View / Windows Terminal (by matching foreground terminal title),
/// and automatically clears its unread red-dot in SQLite + notifies all windows.
pub(crate) fn foreground_observer(app: tauri::AppHandle, db: crate::db::Database) -> impl FnMut() {
    use tauri::Emitter;
    let mut last_title = String::new();
    let mut last_check = std::time::Instant::now()
        .checked_sub(std::time::Duration::from_secs(20))
        .unwrap_or_else(std::time::Instant::now);
    let mut had_unread = true;
    // Sessions the user was actively looking at in the foreground terminal.
    // When they exit/switch away, stamp a leave watermark (+3s detach grace) on any
    // of those sessions that are in `done` state so detach metadata writes never re-light the dot.
    let mut active_viewed_ids: Vec<String> = Vec::new();
    move || {
        let fg_title_opt = get_foreground_terminal_title();
        let Some(fg_title) = fg_title_opt else {
            if !active_viewed_ids.is_empty() {
                let leave_ids = std::mem::take(&mut active_viewed_ids);
                // Fresh disk inspect on leave so a session that just finished 1-2s ago isn't missed by 3s cache
                if let Ok(ov) = inspect_agent_stealth_state() {
                    let done_leave_ids: Vec<String> = ov
                        .visible_agents
                        .iter()
                        .filter(|a| a.state == "done" && leave_ids.iter().any(|id| id == &a.id))
                        .map(|a| a.id.clone())
                        .collect();
                    if !done_leave_ids.is_empty() {
                        let leave_ts = (Utc::now() + chrono::Duration::seconds(3)).to_rfc3339();
                        let _ = db.mark_agent_sessions_read(&done_leave_ids, &leave_ts);
                        invalidate_stealth_cache();
                        let _ = app.emit("agent-stealth-changed", ());
                    }
                }
            }
            last_title.clear();
            return;
        };
        let title_changed = fg_title != last_title;
        if title_changed && !active_viewed_ids.is_empty() {
            let prev_ids = std::mem::take(&mut active_viewed_ids);
            if let Ok(ov) = inspect_agent_stealth_state() {
                let done_prev_ids: Vec<String> = ov
                    .visible_agents
                    .iter()
                    .filter(|a| a.state == "done" && prev_ids.iter().any(|id| id == &a.id))
                    .map(|a| a.id.clone())
                    .collect();
                if !done_prev_ids.is_empty() {
                    let leave_ts = (Utc::now() + chrono::Duration::seconds(3)).to_rfc3339();
                    let _ = db.mark_agent_sessions_read(&done_prev_ids, &leave_ts);
                    invalidate_stealth_cache();
                    let _ = app.emit("agent-stealth-changed", ());
                }
            }
        }
        let recheck_interval = if had_unread {
            std::time::Duration::from_secs(6)
        } else {
            std::time::Duration::from_secs(15)
        };
        if !title_changed && last_check.elapsed() < recheck_interval {
            return;
        }
        last_title = fg_title.clone();
        last_check = std::time::Instant::now();

        let Ok(mut ov) = inspect_agent_stealth_state_cached(std::time::Duration::from_secs(3)) else {
            return;
        };
        let Ok((baseline, map)) = db.get_unread_watermarks() else {
            return;
        };
        apply_unread_watermarks(&mut ov, &baseline, &map);
        had_unread = ov.unread_count > 0;

        // Track currently focused session(s) even if already marked read
        active_viewed_ids = ov
            .visible_agents
            .iter()
            .filter(|a| {
                a.name
                    .as_deref()
                    .is_some_and(|n| terminal_title_matches_session_name(&fg_title, n))
            })
            .map(|a| a.id.clone())
            .collect();

        if !had_unread {
            return;
        }

        let matched_ids: Vec<String> = ov
            .visible_agents
            .iter()
            .filter(|a| a.is_unread)
            .filter(|a| active_viewed_ids.iter().any(|id| id == &a.id))
            .map(|a| a.id.clone())
            .collect();

        if !matched_ids.is_empty() {
            let now = Utc::now().to_rfc3339();
            if db.mark_agent_sessions_read(&matched_ids, &now).is_ok() {
                invalidate_stealth_cache();
                let _ = app.emit("agent-stealth-changed", ());
            }
        }
    }
}

#[derive(Default)]
struct StealthBatch {
    config: bool,
    t3: bool,
    stealth: bool,
}

impl StealthBatch {
    fn record(&mut self, config: bool, t3: bool) {
        self.config |= config;
        self.t3 |= t3;
        self.stealth |= !config && !t3;
    }
}

#[test]
fn t3_burst_is_isolated_from_stealth() {
    let mut batch = StealthBatch::default();
    batch.record(false, true);
    batch.record(false, true);
    batch.record(true, false);
    assert!(batch.t3 && batch.config && !batch.stealth);
    batch.record(false, false);
    assert!(batch.stealth);
}

/// OS-level filesystem watcher (ReadDirectoryChangesW on Windows via `notify`) for
/// `~/.claude/jobs`, `~/.claude/sessions`, and `~/.gemini/antigravity-cli`.
/// Replaces blind 8-second polling with debounced (~350ms) event-driven cache invalidation & push.
pub fn start_stealth_fs_watcher(app: tauri::AppHandle) {
    let _ = std::thread::Builder::new()
        .name("stealth-fs-watcher".to_string())
        .spawn(move || {
            use notify::{Event, RecursiveMode};
            use std::sync::mpsc;
            use tauri::{Emitter, Manager};

            let Ok(paths) = StealthPaths::default_user() else {
                return;
            };
            let (tx, rx) = mpsc::channel::<notify::Result<Event>>();
            let Ok(mut watcher) = crate::fs_event_hub::Subscription::new(
                move |res| {
                    let _ = tx.send(res);
                },
            ) else {
                return;
            };

            let mut watching_any = false;
            if paths.jobs_dir.is_dir()
                && watcher
                    .watch(&paths.jobs_dir, RecursiveMode::Recursive)
                    .is_ok()
            {
                watching_any = true;
            }
            if paths.sessions_dir.is_dir()
                && watcher
                    .watch(&paths.sessions_dir, RecursiveMode::NonRecursive)
                    .is_ok()
            {
                watching_any = true;
            }
            let mut t3_userdata_watch_dir: Option<PathBuf> = None;
            let mut ai_config_watch_dirs: Vec<PathBuf> = Vec::new();
            if let Some(home) = dirs::home_dir() {
                let agy_cli_dir = home.join(".gemini").join("antigravity-cli");
                if agy_cli_dir.is_dir()
                    && watcher
                        .watch(&agy_cli_dir, RecursiveMode::NonRecursive)
                        .is_ok()
                {
                    watching_any = true;
                }
                let t3_home_override = app
                    .try_state::<crate::db::Database>()
                    .and_then(|db| db.get_settings().ok())
                    .map(|s| s.t3code_home_path)
                    .filter(|s| !s.trim().is_empty());
                let t3_userdata_dir =
                    crate::t3code::resolve_t3_home(t3_home_override.as_deref()).join("userdata");
                if t3_userdata_dir.is_dir()
                    && watcher
                        .watch(&t3_userdata_dir, RecursiveMode::NonRecursive)
                        .is_ok()
                {
                    t3_userdata_watch_dir = Some(t3_userdata_dir);
                    watching_any = true;
                }
                // Watch global AI config directories so external edits (cc-switch / CLI) invalidate caches
                for cfg_dir in [
                    home.join(".gemini").join("config"),
                    home.join(".cc-switch"),
                    crate::codex::codex_home_dir(),
                ] {
                    if cfg_dir.is_dir()
                        && watcher
                            .watch(&cfg_dir, RecursiveMode::NonRecursive)
                            .is_ok()
                    {
                        ai_config_watch_dirs.push(cfg_dir);
                        watching_any = true;
                    }
                }
            }
            if !watching_any {
                return;
            }

            let is_ai_config_event = |ev: &Event| -> bool {
                !ev.paths.is_empty()
                    && ev
                        .paths
                        .iter()
                        .any(|p| ai_config_watch_dirs.iter().any(|d| p.starts_with(d)))
            };

            let is_t3_event = |ev: &Event| -> bool {
                if let Some(ref t3_dir) = t3_userdata_watch_dir {
                    !ev.paths.is_empty() && ev.paths.iter().all(|p| p.starts_with(t3_dir))
                } else {
                    false
                }
            };

            let is_relevant_event = |ev: &Event| -> bool {
                if matches!(ev.kind, notify::EventKind::Access(_)) {
                    return false;
                }
                if is_ai_config_event(ev) {
                    return ev.paths.iter().any(|p| {
                        matches!(
                            p.file_name().and_then(|s| s.to_str()),
                            Some(
                                "mcp_config.json"
                                    | "skills.json"
                                    | "hooks.json"
                                    | "config.json"
                                    | "config.toml"
                                    | "cc-switch.db"
                                    | "cc-switch.db-wal"
                                    | "skill-discovery-cache.json"
                            )
                        )
                    });
                }
                if is_t3_event(ev) {
                    return ev.paths.iter().any(|p| {
                        matches!(
                            p.file_name().and_then(|s| s.to_str()),
                            Some(
                                "statev2.sqlite"
                                    | "statev2.sqlite-wal"
                                    | "state.sqlite"
                                    | "state.sqlite-wal"
                                    | "server-runtime.json"
                            )
                        )
                    });
                }
                true
            };

            // Bounded debounce (350ms quiet window, capped at 1200ms max wait) so rapid
            // streaming WAL/JSONL writes coalesce cleanly without ever starving UI updates.
            const QUIET_WINDOW: std::time::Duration = std::time::Duration::from_millis(350);
            const MAX_COALESCE_WAIT: std::time::Duration = std::time::Duration::from_millis(1200);
            while let Ok(first) = rx.recv() {
                let Ok(ev) = first else {
                    continue;
                };
                if !is_relevant_event(&ev) {
                    continue;
                }
                let batch_started = std::time::Instant::now();
                let mut batch = StealthBatch::default();
                batch.record(is_ai_config_event(&ev), is_t3_event(&ev));
                loop {
                    let elapsed = batch_started.elapsed();
                    if elapsed >= MAX_COALESCE_WAIT {
                        break;
                    }
                    let wait = QUIET_WINDOW.min(MAX_COALESCE_WAIT - elapsed);
                    match rx.recv_timeout(wait) {
                        Ok(Ok(nev)) => {
                            if is_relevant_event(&nev) {
                                batch.record(is_ai_config_event(&nev), is_t3_event(&nev));
                            }
                        }
                        Ok(Err(_)) => continue,
                        Err(_) => break,
                    }
                }
                if batch.config {
                    crate::ai_registry::invalidate_all_ai_config_caches();
                    let _ = app.emit("ai-config-changed", ());
                }
                if batch.t3 || batch.stealth { crate::desktop_events::wake(); }
                if batch.t3 {
                    let _ = app.emit("t3-state-changed", ());
                }
                if batch.stealth {
                    invalidate_stealth_cache();
                    let _ = app.emit("agent-stealth-changed", ());
                }
            }
        });
}

pub fn update_stealth_config_at(
    paths: &StealthPaths,
    input: UpdateStealthConfigInput,
) -> Result<AgentStealthOverview, String> {
    let _guard = acquire_stealth_write_lock(paths)?;
    let mut manifest = load_manifest_checked(paths)?;

    if let Some(pin) = input.pin_on_restore {
        manifest.pin_on_restore = pin;
    }
    if let Some(enabled) = input.auto_hide_enabled {
        manifest.auto_hide_enabled = enabled;
    }
    if let Some(hours) = input.auto_hide_hours {
        manifest.auto_hide_hours = hours.clamp(1, 2160);
    }
    if let Some(skip_pinned) = input.auto_hide_skip_pinned {
        manifest.auto_hide_skip_pinned = skip_pinned;
    }
    if let Some(skip_live) = input.auto_hide_skip_live {
        manifest.auto_hide_skip_live = skip_live;
    }
    if let Some(keep_per_project) = input.auto_hide_keep_per_project {
        manifest.auto_hide_keep_per_project = keep_per_project.min(10);
    }
    if let Some(stages) = input.auto_hide_protected_stages {
        manifest.auto_hide_protected_stages = normalize_stage_list(&stages);
    }
    if let Some(policy) = input.auto_hide_stage_policy {
        manifest.auto_hide_stage_policy = normalize_stage_policy(&policy);
    }
    if let Some(enabled) = input.auto_hibernate_enabled {
        manifest.auto_hibernate_enabled = enabled;
    }
    if let Some(minutes) = input.auto_hibernate_minutes {
        manifest.auto_hibernate_minutes = minutes.clamp(5, 720);
    }
    if let Some(ids) = input.protected_session_ids {
        let mut clean = Vec::new();
        let mut seen = HashSet::new();
        for id in ids {
            let trimmed = id.trim().to_string();
            if validate_job_id(&trimmed).is_ok() && seen.insert(trimmed.clone()) {
                clean.push(trimmed);
            }
        }
        manifest.protected_session_ids = clean;
    }
    if let Some(proj_paths) = input.protected_project_paths {
        let mut clean = Vec::new();
        let mut seen = HashSet::new();
        for raw in proj_paths {
            let norm = normalize_display_path(&raw);
            let key = path_key(&norm);
            if !norm.is_empty() && seen.insert(key) {
                clean.push(norm);
            }
        }
        manifest.protected_project_paths = clean;
    }

    save_manifest(paths, &manifest)?;
    drop(_guard);
    inspect_agent_stealth_state_at(paths)
}

/// Whether a live session is safe to hibernate (`claude stop <id>`):
/// ONLY live sessions whose effective state is `done`, `stopped`, or `failed`.
/// Intentionally decoupled from stealth protection (`is_protected` only prevents hiding from Agent View,
/// whereas hibernation keeps the card & full history intact and merely frees idle RAM).
/// NEVER touches `working` (busy/active) or `blocked` (awaiting user approval) sessions.
pub fn is_hibernate_eligible_entry(entry: &AgentSessionEntry) -> bool {
    entry.is_live && matches!(entry.state.as_str(), "done" | "stopped" | "failed")
}

/// Select live idle sessions eligible for hibernation given `min_idle_minutes` (0 = immediate).
pub fn select_idle_hibernate_candidates(
    agents: &[AgentSessionEntry],
    min_idle_minutes: u32,
    now_ms: i64,
) -> Vec<&AgentSessionEntry> {
    let min_age_ms = (min_idle_minutes as i64) * 60_000;
    agents
        .iter()
        .filter(|a| is_hibernate_eligible_entry(a))
        .filter(|a| {
            if min_age_ms <= 0 {
                return true;
            }
            let ts = parse_rfc3339_ms(
                a.completed_at
                    .as_deref()
                    .or(a.updated_at.as_deref())
                    .or(a.created_at.as_deref()),
            );
            ts.is_some_and(|t| now_ms.saturating_sub(t) >= min_age_ms)
        })
        .collect()
}

pub fn hibernate_idle_agent_sessions(min_idle_minutes: u32) -> Result<HibernateReport, String> {
    let ov = inspect_agent_stealth_state()?;
    let now_ms = Utc::now().timestamp_millis();
    let targets: Vec<(String, Option<String>)> =
        select_idle_hibernate_candidates(&ov.visible_agents, min_idle_minutes, now_ms)
            .into_iter()
            .map(|a| (a.id.clone(), a.cwd.clone()))
            .collect();

    if targets.is_empty() {
        return Ok(HibernateReport {
            stopped: Vec::new(),
            skipped: Vec::new(),
            failed: Vec::new(),
            message: "当前没有可冬眠的空闲活进程会话".to_string(),
        });
    }

    let mut stopped = Vec::new();
    let mut failed = Vec::new();
    for (id, cwd) in targets {
        match crate::actions::stop_claude_job_quietly(&id, cwd.as_deref()) {
            Ok(()) => stopped.push(id),
            Err(err) => failed.push(err),
        }
    }
    invalidate_stealth_cache();
    let message = if failed.is_empty() {
        format!(
            "已冬眠 {} 个空闲会话并释放对应进程与 MCP 内存（对话历史完好保留，随时可续聊）",
            stopped.len()
        )
    } else {
        format!(
            "已冬眠 {} 个空闲会话，{} 个失败：{}",
            stopped.len(),
            failed.len(),
            failed.join("；")
        )
    };
    Ok(HibernateReport {
        stopped,
        skipped: Vec::new(),
        failed,
        message,
    })
}

pub fn hibernate_project_idle_sessions(project_path: &str) -> Result<HibernateReport, String> {
    let target_key = path_key(project_path);
    if target_key.is_empty() {
        return Err("无效的项目路径".to_string());
    }
    let ov = inspect_agent_stealth_state()?;
    let targets: Vec<(String, Option<String>)> = ov
        .visible_agents
        .iter()
        .filter(|a| is_hibernate_eligible_entry(a))
        .filter(|a| {
            a.cwd
                .as_deref()
                .is_some_and(|c| path_key(c) == target_key)
        })
        .map(|a| (a.id.clone(), a.cwd.clone()))
        .collect();

    if targets.is_empty() {
        return Ok(HibernateReport {
            stopped: Vec::new(),
            skipped: Vec::new(),
            failed: Vec::new(),
            message: "该项目下没有可冬眠的空闲活进程会话".to_string(),
        });
    }

    let mut stopped = Vec::new();
    let mut failed = Vec::new();
    for (id, cwd) in targets {
        match crate::actions::stop_claude_job_quietly(&id, cwd.as_deref()) {
            Ok(()) => stopped.push(id),
            Err(err) => failed.push(err),
        }
    }
    invalidate_stealth_cache();
    let message = if failed.is_empty() {
        format!("已冬眠该项目 {} 个空闲会话并释放内存", stopped.len())
    } else {
        format!(
            "已冬眠 {} 个空闲会话，{} 个失败：{}",
            stopped.len(),
            failed.len(),
            failed.join("；")
        )
    };
    Ok(HibernateReport {
        stopped,
        skipped: Vec::new(),
        failed,
        message,
    })
}

pub fn hibernate_single_agent_session(job_id: &str) -> Result<HibernateReport, String> {
    validate_job_id(job_id)?;
    let ov = inspect_agent_stealth_state()?;
    let Some(entry) = ov
        .visible_agents
        .iter()
        .find(|a| a.id.eq_ignore_ascii_case(job_id))
    else {
        return Err("未找到对应的会话".to_string());
    };
    if !entry.is_live {
        return Ok(HibernateReport {
            stopped: Vec::new(),
            skipped: vec![entry.id.clone()],
            failed: Vec::new(),
            message: "该会话进程已处于冬眠状态，无需重复停止".to_string(),
        });
    }
    if entry.state == "working" || entry.state == "blocked" {
        return Err("该会话正在运行中或等待确认，为避免中断任务已拒绝冬眠".to_string());
    }
    crate::actions::stop_claude_job_quietly(&entry.id, entry.cwd.as_deref())?;
    invalidate_stealth_cache();
    Ok(HibernateReport {
        stopped: vec![entry.id.clone()],
        skipped: Vec::new(),
        failed: Vec::new(),
        message: format!(
            "已冬眠会话「{}」并释放内存（历史记录保留，点接入即可唤醒）",
            entry.name.as_deref().unwrap_or(&entry.id)
        ),
    })
}

/// Background scheduler that runs every 5 minutes and automatically hibernates idle
/// completed/failed/stopped Claude sessions older than `auto_hibernate_minutes`.
pub fn start_auto_hibernate_scheduler(app: tauri::AppHandle) {
    use tauri::Emitter;
    std::thread::Builder::new()
        .name("agent-auto-hibernate".to_string())
        .spawn(move || {
            // Wait 90s after app startup before first check so user sees fresh state first
            std::thread::sleep(std::time::Duration::from_secs(90));
            loop {
                if let Ok(paths) = StealthPaths::default_user() {
                    let manifest = load_manifest(&paths);
                    if manifest.auto_hibernate_enabled {
                        let mins = manifest.auto_hibernate_minutes.clamp(5, 720);
                        if let Ok(rep) = hibernate_idle_agent_sessions(mins) {
                            if !rep.stopped.is_empty() {
                                let _ = app.emit("agent-stealth-changed", ());
                            }
                        }
                    }
                }
                std::thread::sleep(std::time::Duration::from_secs(5 * 60));
            }
        })
        .ok();
}

pub fn update_stealth_config(input: UpdateStealthConfigInput) -> Result<AgentStealthOverview, String> {
    let paths = StealthPaths::default_user()?;
    update_stealth_config_at(&paths, input)
}

pub fn set_agent_session_protection_at(
    paths: &StealthPaths,
    ids: &[String],
    protect: bool,
) -> Result<AgentStealthOverview, String> {
    let guard = acquire_stealth_write_lock(paths)?;
    let mut manifest = load_manifest_checked(paths)?;
    for id in ids {
        validate_job_id(id)?;
        if !paths.jobs_dir.join(id).is_dir() && !paths.vault_dir.join(id).is_dir() {
            return Err(format!("{id}: 会话不存在，已取消保护设置"));
        }
    }
    let mut changed = false;
    for id in ids {
        let present = manifest.protected_session_ids.contains(id);
        if protect && !present {
            manifest.protected_session_ids.push(id.clone());
            changed = true;
        } else if !protect && present {
            manifest.protected_session_ids.retain(|existing| existing != id);
            changed = true;
        }
    }
    if changed {
        save_manifest(paths, &manifest)?;
    }
    drop(guard);
    inspect_agent_stealth_state_at(paths)
}

pub fn set_agent_session_protection(
    ids: &[String],
    protect: bool,
) -> Result<AgentStealthOverview, String> {
    set_agent_session_protection_at(&StealthPaths::default_user()?, ids, protect)
}

pub fn hide_agent_sessions_at(
    paths: &StealthPaths,
    ids: &[String],
    force_working: bool,
    by_global_toggle: bool,
) -> Result<StealthActionReport, String> {
    hide_agent_sessions_with_policy(paths, ids, force_working, by_global_toggle, false)
}

fn hide_agent_sessions_with_policy(
    paths: &StealthPaths,
    ids: &[String],
    force_working: bool,
    by_global_toggle: bool,
    skip_all_live: bool,
) -> Result<StealthActionReport, String> {
    let _guard = acquire_stealth_write_lock(paths)?;

    let mut manifest = load_manifest_checked(paths)?;
    reconcile_manifest_with_vault(paths, &mut manifest);
    let mut pins = load_pins_for_update(paths)?;
    let (by_job_id, by_session_id, status_by_job, status_by_sid) =
        collect_live_sessions_unified(paths);
    let protected_paths: HashSet<String> = manifest
        .protected_project_paths
        .iter()
        .map(|path| path_key(path))
        .collect();

    fs::create_dir_all(&paths.vault_dir).map_err(|e| format!("创建隐身保险箱目录失败: {e}"))?;

    let mut succeeded = Vec::new();
    let mut skipped_working = Vec::new();
    let mut failed = Vec::new();
    let mut pins_changed = false;

    let mut dedup = HashSet::new();
    for raw_id in ids {
        let id = raw_id.trim();
        if !dedup.insert(id.to_string()) {
            continue;
        }
        if let Err(e) = validate_job_id(id) {
            failed.push(e);
            continue;
        }

        let src_dir = paths.jobs_dir.join(id);
        let dst_dir = paths.vault_dir.join(id);

        if !src_dir.is_dir() {
            if dst_dir.is_dir() {
                continue; // already hidden
            }
            failed.push(format!("{id}: 在 ~/.claude/jobs 中不存在"));
            continue;
        }
        if dst_dir.exists() {
            failed.push(format!("{id}: 隐身箱中已存在同名目录，已中止避免覆盖"));
            continue;
        }

        let Some(raw) = read_job_state_dir(&src_dir) else {
            failed.push(format!("{id}: 无法读取 state.json"));
            continue;
        };
        if manifest.protected_session_ids.iter().any(|protected| protected == id)
            || is_cwd_protected(raw.cwd.as_deref(), &protected_paths)
        {
            failed.push(format!("{id}: 会话或所属项目受保护，已跳过隐身"));
            continue;
        }

        let mut pids = by_job_id.get(id).cloned().unwrap_or_default();
        if let Some(ref sid) = raw.session_id {
            if let Some(extra) = by_session_id.get(sid) {
                for &pid in extra {
                    if !pids.contains(&pid) {
                        pids.push(pid);
                    }
                }
            }
        }
        let is_live = !pids.is_empty();
        let live_status = status_by_job
            .get(&id.to_lowercase())
            .or_else(|| {
                raw.session_id
                    .as_deref()
                    .and_then(|sid| status_by_sid.get(&sid.to_lowercase()))
            })
            .map(String::as_str);
        let effective_state =
            resolve_effective_job_state(&raw.state, raw.tempo.as_deref(), is_live, live_status);

        // Protect actively working (including live busy/active) AND live blocked sessions unless forced
        let is_active_or_blocked =
            effective_state == "working" || effective_state == "blocked";
        if is_live && (skip_all_live || (is_active_or_blocked && !force_working)) {
            skipped_working.push(SkippedWorkingAgent {
                id: id.to_string(),
                name: raw.name.clone(),
                cwd: raw.cwd.clone(),
            });
            continue;
        }

        if is_live {
            // Prefer graceful `claude stop <id>` before falling back to identity-verified termination.
            let stop_res = crate::actions::stop_claude_job_quietly(id, raw.cwd.as_deref());
            std::thread::sleep(Duration::from_millis(300));
            let remaining: Vec<u32> = pids.iter().copied().filter(|&pid| is_pid_alive(pid)).collect();
            if !remaining.is_empty() {
                // Refresh ownership after the graceful stop, immediately before the fallback.
                let pid_evidence = collect_live_pid_evidence(paths, id, raw.session_id.as_deref());
                let state_created_ms = raw
                    .created_at
                    .as_deref()
                    .and_then(|s| DateTime::parse_from_rfc3339(s.trim()).ok())
                    .map(|dt| dt.timestamp_millis());
                if let Err(reason) = terminate_verified_pids_with(
                    &OsProcessControl,
                    &remaining,
                    &pid_evidence,
                    state_created_ms,
                    Duration::from_millis(2500),
                ) {
                    let stop_note = match stop_res {
                        Ok(()) => String::new(),
                        Err(e) => format!("（优雅停止失败: {e}）"),
                    };
                    failed.push(format!("{id}: {reason}{stop_note}"));
                    continue;
                }
            }
        }

        if let Err(e) = rename_dir_with_retry(&src_dir, &dst_dir) {
            failed.push(format!("{id}: {e}"));
            continue;
        }

        let was_pinned = pins.iter().any(|p| p == id);
        if was_pinned {
            pins.retain(|p| p != id);
            pins_changed = true;
        }

        manifest.hidden.insert(
            id.to_string(),
            HiddenAgentRecord {
                id: id.to_string(),
                session_id: raw.session_id,
                name: raw.name,
                cwd: raw.cwd,
                detail: raw.detail,
                original_state: raw.state,
                was_pinned,
                was_live: is_live,
                hidden_at: Utc::now().to_rfc3339(),
                hidden_by_global_toggle: by_global_toggle,
            },
        );
        succeeded.push(id.to_string());
    }

    if pins_changed {
        save_pins(paths, &pins)?;
    }
    if by_global_toggle && !succeeded.is_empty() {
        manifest.stealth_active = true;
    }
    save_manifest(paths, &manifest)?;

    let message = build_hide_message(succeeded.len(), skipped_working.len(), failed.len());
    Ok(StealthActionReport {
        action: if succeeded.is_empty() {
            "noop".to_string()
        } else {
            "hide".to_string()
        },
        succeeded,
        skipped_working,
        failed,
        stealth_active: manifest.stealth_active,
        hidden_count: manifest.hidden.len(),
        global_hidden_count: manifest
            .hidden
            .values()
            .filter(|r| r.hidden_by_global_toggle)
            .count(),
        message,
    })
}

pub fn hide_agent_sessions(
    ids: &[String],
    force_working: bool,
) -> Result<StealthActionReport, String> {
    let paths = StealthPaths::default_user()?;
    hide_agent_sessions_at(&paths, ids, force_working, false)
}

pub fn restore_agent_sessions_at(
    paths: &StealthPaths,
    ids: &[String],
    pin_after: Option<bool>,
) -> Result<StealthActionReport, String> {
    let _guard = acquire_stealth_write_lock(paths)?;

    let mut manifest = load_manifest_checked(paths)?;
    reconcile_manifest_with_vault(paths, &mut manifest);
    let mut pins = load_pins_for_update(paths)?;
    let should_pin_default = pin_after.unwrap_or(manifest.pin_on_restore);

    fs::create_dir_all(&paths.jobs_dir).map_err(|e| format!("创建 jobs 目录失败: {e}"))?;

    let mut succeeded = Vec::new();
    let mut failed = Vec::new();
    let mut pins_changed = false;

    let mut dedup = HashSet::new();
    for raw_id in ids {
        let id = raw_id.trim();
        if !dedup.insert(id.to_string()) {
            continue;
        }
        if let Err(e) = validate_job_id(id) {
            failed.push(e);
            continue;
        }

        let src_dir = paths.vault_dir.join(id);
        let dst_dir = paths.jobs_dir.join(id);

        if !src_dir.is_dir() {
            if dst_dir.is_dir() {
                // Already restored on disk — clean stale manifest entry
                manifest.hidden.remove(id);
                continue;
            }
            failed.push(format!("{id}: 隐身箱中未找到目录"));
            continue;
        }
        if dst_dir.exists() {
            failed.push(format!("{id}: ~/.claude/jobs 中已存在同名目录，已中止避免覆盖"));
            continue;
        }

        if let Err(e) = rename_dir_with_retry(&src_dir, &dst_dir) {
            failed.push(format!("{id}: {e}"));
            continue;
        }

        // Restore pin policy:
        // - Always preserve original pin (`was_pinned == true`)
        // - When `pin_on_restore` is explicitly enabled, ONLY auto-pin active/live sessions
        //   (`was_live` or `working`/`blocked`). NEVER auto-pin `stopped`/`done`/`unknown`
        //   offline sessions so Claude Agent View's pinned area is never flooded with stopped cards.
        let rec = manifest.hidden.get(id);
        let was_pinned = rec.map(|r| r.was_pinned).unwrap_or(false);
        let deserves_smart_pin = rec
            .map(|r| {
                r.was_live
                    || matches!(r.original_state.as_str(), "working" | "blocked")
            })
            .unwrap_or(false);
        if (was_pinned || (should_pin_default && deserves_smart_pin))
            && !pins.iter().any(|p| p == id)
        {
            pins.push(id.to_string());
            pins_changed = true;
        }

        manifest.hidden.remove(id);
        succeeded.push(id.to_string());
    }

    if pins_changed {
        save_pins(paths, &pins)?;
    }
    if manifest.hidden.is_empty() {
        manifest.stealth_active = false;
    }
    save_manifest(paths, &manifest)?;

    let message = if succeeded.is_empty() && failed.is_empty() {
        "没有需要恢复的隐身会话".to_string()
    } else if failed.is_empty() {
        format!("已恢复 {} 条会话到 Agent View", succeeded.len())
    } else {
        format!(
            "已恢复 {} 条，失败 {} 条",
            succeeded.len(),
            failed.len()
        )
    };

    Ok(StealthActionReport {
        action: if succeeded.is_empty() {
            "noop".to_string()
        } else {
            "restore".to_string()
        },
        succeeded,
        skipped_working: Vec::new(),
        failed,
        stealth_active: manifest.stealth_active,
        hidden_count: manifest.hidden.len(),
        global_hidden_count: manifest
            .hidden
            .values()
            .filter(|r| r.hidden_by_global_toggle)
            .count(),
        message,
    })
}

pub fn restore_agent_sessions(
    ids: &[String],
    pin_after: Option<bool>,
) -> Result<StealthActionReport, String> {
    let paths = StealthPaths::default_user()?;
    restore_agent_sessions_at(&paths, ids, pin_after)
}

pub fn hide_project_agent_sessions_at(
    paths: &StealthPaths,
    project_path: &str,
    force_working: bool,
) -> Result<StealthActionReport, String> {
    let target_key = path_key(project_path);
    if target_key.is_empty() {
        return Err("项目路径不能为空".to_string());
    }
    let mut match_set = HashSet::new();
    match_set.insert(target_key);

    let overview = inspect_agent_stealth_state_at(paths)?;
    let ids: Vec<String> = overview
        .visible_agents
        .iter()
        .filter(|a| !a.is_protected && is_cwd_protected(a.cwd.as_deref(), &match_set))
        .map(|a| a.id.clone())
        .collect();

    if ids.is_empty() {
        return Ok(StealthActionReport {
            action: "noop".to_string(),
            succeeded: Vec::new(),
            skipped_working: Vec::new(),
            failed: Vec::new(),
            stealth_active: overview.stealth_active,
            hidden_count: overview.hidden_count,
            global_hidden_count: overview.global_hidden_count,
            message: "该项目在 Agent View 中没有可见会话".to_string(),
        });
    }

    hide_agent_sessions_at(paths, &ids, force_working, false)
}

pub fn hide_project_agent_sessions(
    project_path: &str,
    force_working: bool,
) -> Result<StealthActionReport, String> {
    let paths = StealthPaths::default_user()?;
    hide_project_agent_sessions_at(&paths, project_path, force_working)
}

pub fn restore_project_agent_sessions_at(
    paths: &StealthPaths,
    project_path: &str,
    pin_after: Option<bool>,
) -> Result<StealthActionReport, String> {
    let target_key = path_key(project_path);
    if target_key.is_empty() {
        return Err("项目路径不能为空".to_string());
    }
    let mut match_set = HashSet::new();
    match_set.insert(target_key);

    let overview = inspect_agent_stealth_state_at(paths)?;
    let ids: Vec<String> = overview
        .hidden_agents
        .iter()
        .filter(|h| is_cwd_protected(h.record.cwd.as_deref(), &match_set))
        .map(|h| h.record.id.clone())
        .collect();

    if ids.is_empty() {
        return Ok(StealthActionReport {
            action: "noop".to_string(),
            succeeded: Vec::new(),
            skipped_working: Vec::new(),
            failed: Vec::new(),
            stealth_active: overview.stealth_active,
            hidden_count: overview.hidden_count,
            global_hidden_count: overview.global_hidden_count,
            message: "该项目当前没有已隐身的会话".to_string(),
        });
    }

    restore_agent_sessions_at(paths, &ids, pin_after)
}

pub fn restore_project_agent_sessions(
    project_path: &str,
    pin_after: Option<bool>,
) -> Result<StealthActionReport, String> {
    let paths = StealthPaths::default_user()?;
    restore_project_agent_sessions_at(&paths, project_path, pin_after)
}

/// Restore a bounded set of hidden Claude Agent sessions for a project:
/// - If `preferred_ids` (from an archive snapshot) matches currently hidden sessions of
///   this project, restore up to `max_count` of those exact IDs.
/// - Otherwise (no snapshot or none left hidden), fall back to restoring ONLY the single
///   most recently hidden session (`1`) so restoring an old project never floods the desktop.
pub fn restore_recent_project_agent_sessions_at(
    paths: &StealthPaths,
    project_path: &str,
    preferred_ids: &[String],
    max_count: usize,
    pin_after: Option<bool>,
) -> Result<StealthActionReport, String> {
    let target_key = path_key(project_path);
    if target_key.is_empty() {
        return Err("项目路径不能为空".to_string());
    }
    let mut match_set = HashSet::new();
    match_set.insert(target_key);

    let overview = inspect_agent_stealth_state_at(paths)?;
    let mut matching: Vec<&HiddenAgentEntry> = overview
        .hidden_agents
        .iter()
        .filter(|h| is_cwd_protected(h.record.cwd.as_deref(), &match_set))
        .collect();

    if matching.is_empty() {
        return Ok(StealthActionReport {
            action: "noop".to_string(),
            succeeded: Vec::new(),
            skipped_working: Vec::new(),
            failed: Vec::new(),
            stealth_active: overview.stealth_active,
            hidden_count: overview.hidden_count,
            global_hidden_count: overview.global_hidden_count,
            message: "该项目当前没有已隐身的会话".to_string(),
        });
    }

    let limit = max_count.max(1);
    let hidden_id_set: HashSet<&str> = matching.iter().map(|h| h.record.id.as_str()).collect();
    let mut chosen: Vec<String> = Vec::new();
    for id in preferred_ids {
        if hidden_id_set.contains(id.as_str()) && !chosen.contains(id) {
            chosen.push(id.clone());
            if chosen.len() >= limit {
                break;
            }
        }
    }

    if chosen.is_empty() {
        // Fallback: restore only the single most recently hidden session
        matching.sort_by(|a, b| {
            b.record
                .hidden_at
                .cmp(&a.record.hidden_at)
                .then_with(|| b.record.id.cmp(&a.record.id))
        });
        if let Some(latest) = matching.first() {
            chosen.push(latest.record.id.clone());
        }
    }

    restore_agent_sessions_at(paths, &chosen, pin_after)
}

pub fn batch_hide_project_agent_sessions_at(
    paths: &StealthPaths,
    project_paths: &[String],
    force_working: bool,
) -> Result<StealthActionReport, String> {
    let match_set: HashSet<String> = project_paths
        .iter()
        .map(|p| path_key(p))
        .filter(|k| !k.is_empty())
        .collect();
    if match_set.is_empty() {
        return Err("未选择有效的项目目录".to_string());
    }

    let overview = inspect_agent_stealth_state_at(paths)?;
    let ids: Vec<String> = overview
        .visible_agents
        .iter()
        .filter(|a| !a.is_protected && is_cwd_protected(a.cwd.as_deref(), &match_set))
        .map(|a| a.id.clone())
        .collect();

    if ids.is_empty() {
        return Ok(StealthActionReport {
            action: "noop".to_string(),
            succeeded: Vec::new(),
            skipped_working: Vec::new(),
            failed: Vec::new(),
            stealth_active: overview.stealth_active,
            hidden_count: overview.hidden_count,
            global_hidden_count: overview.global_hidden_count,
            message: "所选项目在 Agent View 中没有可见会话".to_string(),
        });
    }

    hide_agent_sessions_at(paths, &ids, force_working, false)
}

pub fn batch_hide_project_agent_sessions(
    project_paths: &[String],
    force_working: bool,
) -> Result<StealthActionReport, String> {
    let paths = StealthPaths::default_user()?;
    batch_hide_project_agent_sessions_at(&paths, project_paths, force_working)
}

pub fn batch_restore_project_agent_sessions_at(
    paths: &StealthPaths,
    project_paths: &[String],
    pin_after: Option<bool>,
) -> Result<StealthActionReport, String> {
    let match_set: HashSet<String> = project_paths
        .iter()
        .map(|p| path_key(p))
        .filter(|k| !k.is_empty())
        .collect();
    if match_set.is_empty() {
        return Err("未选择有效的项目目录".to_string());
    }

    let overview = inspect_agent_stealth_state_at(paths)?;
    let ids: Vec<String> = overview
        .hidden_agents
        .iter()
        .filter(|h| is_cwd_protected(h.record.cwd.as_deref(), &match_set))
        .map(|h| h.record.id.clone())
        .collect();

    if ids.is_empty() {
        return Ok(StealthActionReport {
            action: "noop".to_string(),
            succeeded: Vec::new(),
            skipped_working: Vec::new(),
            failed: Vec::new(),
            stealth_active: overview.stealth_active,
            hidden_count: overview.hidden_count,
            global_hidden_count: overview.global_hidden_count,
            message: "所选项目当前没有已隐身的会话".to_string(),
        });
    }

    restore_agent_sessions_at(paths, &ids, pin_after)
}

pub fn batch_restore_project_agent_sessions(
    project_paths: &[String],
    pin_after: Option<bool>,
) -> Result<StealthActionReport, String> {
    let paths = StealthPaths::default_user()?;
    batch_restore_project_agent_sessions_at(&paths, project_paths, pin_after)
}

fn entry_activity_unix_secs(paths: &StealthPaths, entry: &AgentSessionEntry) -> Option<i64> {
    for s in [entry.updated_at.as_deref(), entry.created_at.as_deref()].into_iter().flatten() {
        if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
            return Some(dt.timestamp());
        }
    }
    let dir = paths.jobs_dir.join(&entry.id);
    fs::metadata(&dir)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
}

pub fn build_project_stage_map(db: &crate::db::Database) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Ok(projects) = db.list_projects() {
        for p in projects {
            let key = path_key(&p.path);
            if !key.is_empty() {
                map.insert(key, p.stage.as_str().to_string());
            }
        }
    }
    map
}

fn resolve_cwd_stage<'a>(
    cwd: Option<&str>,
    stage_by_path: &'a HashMap<String, String>,
) -> Option<&'a str> {
    let key = path_key(cwd?);
    if key.is_empty() {
        return None;
    }
    if let Some(st) = stage_by_path.get(&key) {
        return Some(st.as_str());
    }
    // Longest-prefix match for subdirectories / linked worktrees inside a managed project
    let mut best: Option<(usize, &'a str)> = None;
    for (pk, st) in stage_by_path {
        if key.len() > pk.len()
            && key.starts_with(pk)
            && key.as_bytes()[pk.len()] == b'/'
            && best.map(|(l, _)| pk.len() > l).unwrap_or(true)
        {
            best = Some((pk.len(), st.as_str()));
        }
    }
    best.map(|(_, st)| st)
}

/// Shared candidate selector used by both Smart Hide preview and execution.
/// When `stage_by_path` and `protected_stages` are provided:
/// - `stage_policy == "skip_all"`: sessions belonging to a protected stage are never smart-hidden,
///   while non-protected stages/unmanaged paths have 0 keep quota (can clear cleanly to 0).
/// - `stage_policy == "keep_recent"` (default): protected stages keep at least `keep_per_project.max(1)`
///   newest sessions so active projects never vanish while older excess still hides;
///   non-protected stages (e.g. standby/archived/inbox) & unmanaged dirs get 0 keep quota.
#[allow(clippy::too_many_arguments)]
fn select_smart_hide_candidates_with_stages(
    paths: &StealthPaths,
    visible_agents: &[AgentSessionEntry],
    older_than_hours: u32,
    skip_pinned: bool,
    skip_live: bool,
    keep_per_project: u32,
    stage_by_path: &HashMap<String, String>,
    protected_stages: &[String],
    stage_policy: &str,
) -> Vec<AgentSessionEntry> {
    let hours = older_than_hours.clamp(1, 2160) as i64;
    let cutoff_ts = Utc::now().timestamp() - hours * 3600;
    let keep_n = keep_per_project.min(10) as usize;
    let stage_aware = !protected_stages.is_empty() && !stage_by_path.is_empty();
    let policy_skip_all = stage_aware && stage_policy == "skip_all";
    let protected_stage_set: HashSet<&str> = protected_stages.iter().map(String::as_str).collect();

    let is_entry_stage_protected = |a: &AgentSessionEntry| -> bool {
        if !stage_aware {
            return false;
        }
        resolve_cwd_stage(a.cwd.as_deref(), stage_by_path)
            .is_some_and(|st| protected_stage_set.contains(st))
    };

    let activity_ts: HashMap<&str, Option<i64>> = visible_agents
        .iter()
        .map(|a| (a.id.as_str(), entry_activity_unix_secs(paths, a)))
        .collect();

    let mut kept_by_project_quota: HashSet<String> = HashSet::new();
    let effective_keep_for_protected = if stage_aware {
        if policy_skip_all {
            0
        } else {
            keep_n.max(1)
        }
    } else {
        keep_n
    };

    if effective_keep_for_protected > 0 {
        let mut by_project: HashMap<String, Vec<(&AgentSessionEntry, i64)>> = HashMap::new();
        for a in visible_agents {
            // In stage-aware keep_recent mode, ONLY protected-stage projects receive the keep quota;
            // non-protected stages (standby/archived/inbox/unmanaged) may clear to 0 once stale.
            if stage_aware && !is_entry_stage_protected(a) {
                continue;
            }
            let Some(cwd) = a.cwd.as_deref() else {
                continue;
            };
            let key = path_key(cwd);
            if key.is_empty() {
                continue;
            }
            let ts = activity_ts
                .get(a.id.as_str())
                .copied()
                .flatten()
                .unwrap_or(i64::MIN);
            by_project.entry(key).or_default().push((a, ts));
        }
        for mut group in by_project.into_values() {
            group.sort_by(|(a, ta), (b, tb)| tb.cmp(ta).then_with(|| a.id.cmp(&b.id)));
            for (entry, _) in group.into_iter().take(effective_keep_for_protected) {
                kept_by_project_quota.insert(entry.id.clone());
            }
        }
    }

    let mut candidates = Vec::new();
    for a in visible_agents {
        if a.is_protected {
            continue;
        }
        if policy_skip_all && is_entry_stage_protected(a) {
            continue;
        }
        if skip_live && a.is_live {
            continue;
        }
        if !skip_live && a.is_live && (a.state == "working" || a.state == "blocked") {
            continue;
        }
        if skip_pinned && a.is_pinned {
            continue;
        }
        if kept_by_project_quota.contains(&a.id) {
            continue;
        }
        if let Some(ts) = activity_ts.get(a.id.as_str()).copied().flatten() {
            if ts <= cutoff_ts {
                candidates.push(a.clone());
            }
        }
    }

    candidates
}

fn select_smart_hide_candidates(
    paths: &StealthPaths,
    visible_agents: &[AgentSessionEntry],
    older_than_hours: u32,
    skip_pinned: bool,
    skip_live: bool,
    keep_per_project: u32,
) -> Vec<AgentSessionEntry> {
    let empty = HashMap::new();
    select_smart_hide_candidates_with_stages(
        paths,
        visible_agents,
        older_than_hours,
        skip_pinned,
        skip_live,
        keep_per_project,
        &empty,
        &[],
        "keep_recent",
    )
}

/// Preview stale visible sessions that would be hidden by Smart Hide under the given rules.
pub fn preview_smart_hide_stale_sessions_at(
    paths: &StealthPaths,
    older_than_hours: u32,
    skip_pinned: bool,
    skip_live: bool,
    keep_per_project: u32,
) -> Result<Vec<AgentSessionEntry>, String> {
    let overview = inspect_agent_stealth_state_at(paths)?;
    Ok(select_smart_hide_candidates(
        paths,
        &overview.visible_agents,
        older_than_hours,
        skip_pinned,
        skip_live,
        keep_per_project,
    ))
}

pub fn preview_smart_hide_stale_sessions_with_stages(
    older_than_hours: u32,
    skip_pinned: bool,
    skip_live: bool,
    keep_per_project: u32,
    stage_by_path: &HashMap<String, String>,
) -> Result<Vec<AgentSessionEntry>, String> {
    let paths = StealthPaths::default_user()?;
    let overview = inspect_agent_stealth_state_at(&paths)?;
    Ok(select_smart_hide_candidates_with_stages(
        &paths,
        &overview.visible_agents,
        older_than_hours,
        skip_pinned,
        skip_live,
        keep_per_project,
        stage_by_path,
        &overview.auto_hide_protected_stages,
        &overview.auto_hide_stage_policy,
    ))
}

/// Hide stale non-protected visible sessions matching Smart Hide rules.
/// Re-checks live/protected state at execution time inside `hide_agent_sessions_with_policy`.
pub fn smart_hide_stale_sessions_at(
    paths: &StealthPaths,
    older_than_hours: u32,
    skip_pinned: bool,
    skip_live: bool,
    keep_per_project: u32,
) -> Result<StealthActionReport, String> {
    let overview = inspect_agent_stealth_state_at(paths)?;
    let candidates = select_smart_hide_candidates(
        paths,
        &overview.visible_agents,
        older_than_hours,
        skip_pinned,
        skip_live,
        keep_per_project,
    );
    let ids: Vec<String> = candidates.into_iter().map(|a| a.id).collect();

    if ids.is_empty() {
        return Ok(StealthActionReport {
            action: "noop".to_string(),
            succeeded: Vec::new(),
            skipped_working: Vec::new(),
            failed: Vec::new(),
            stealth_active: overview.stealth_active,
            hidden_count: overview.hidden_count,
            global_hidden_count: overview.global_hidden_count,
            message: "没有符合超时条件的会话需要隐身".to_string(),
        });
    }

    hide_agent_sessions_with_policy(paths, &ids, false, false, skip_live)
}

pub fn smart_hide_stale_sessions_with_stages(
    older_than_hours: u32,
    skip_pinned: bool,
    skip_live: bool,
    keep_per_project: u32,
    stage_by_path: &HashMap<String, String>,
) -> Result<StealthActionReport, String> {
    let paths = StealthPaths::default_user()?;
    let overview = inspect_agent_stealth_state_at(&paths)?;
    let candidates = select_smart_hide_candidates_with_stages(
        &paths,
        &overview.visible_agents,
        older_than_hours,
        skip_pinned,
        skip_live,
        keep_per_project,
        stage_by_path,
        &overview.auto_hide_protected_stages,
        &overview.auto_hide_stage_policy,
    );
    let ids: Vec<String> = candidates.into_iter().map(|a| a.id).collect();

    if ids.is_empty() {
        return Ok(StealthActionReport {
            action: "noop".to_string(),
            succeeded: Vec::new(),
            skipped_working: Vec::new(),
            failed: Vec::new(),
            stealth_active: overview.stealth_active,
            hidden_count: overview.hidden_count,
            global_hidden_count: overview.global_hidden_count,
            message: "没有符合超时条件的会话需要隐身".to_string(),
        });
    }

    hide_agent_sessions_with_policy(&paths, &ids, false, false, skip_live)
}

pub fn set_session_note_at(
    paths: &StealthPaths,
    id: &str,
    note: &str,
) -> Result<AgentStealthOverview, String> {
    validate_job_id(id)?;
    let _guard = acquire_stealth_write_lock(paths)?;
    let mut manifest = load_manifest_checked(paths)?;
    let clean: String = note.trim().chars().take(120).collect();
    if clean.is_empty() {
        manifest.session_notes.remove(id);
    } else {
        manifest.session_notes.insert(id.to_string(), clean);
    }
    save_manifest(paths, &manifest)?;
    drop(_guard);
    inspect_agent_stealth_state_at(paths)
}

pub fn set_session_note(id: &str, note: &str) -> Result<AgentStealthOverview, String> {
    let paths = StealthPaths::default_user()?;
    set_session_note_at(&paths, id, note)
}

/// Remove old job-card folders ONLY inside `jobs-stealth/` vault whose `hidden_at` is older than
/// `older_than_days` and not protected. NEVER touches `~/.claude/projects/*.jsonl`.
pub fn prune_hidden_vault_at(
    paths: &StealthPaths,
    older_than_days: u32,
) -> Result<(usize, AgentStealthOverview), String> {
    let days = older_than_days.clamp(1, 3650) as i64;
    let cutoff_ts = Utc::now().timestamp() - days * 86400;
    let _guard = acquire_stealth_write_lock(paths)?;
    let mut manifest = load_manifest_checked(paths)?;
    reconcile_manifest_with_vault(paths, &mut manifest);

    let protected_sessions: HashSet<String> = manifest
        .protected_session_ids
        .iter()
        .cloned()
        .collect();
    let protected_path_keys: HashSet<String> = manifest
        .protected_project_paths
        .iter()
        .map(|p| path_key(p))
        .collect();

    let mut to_remove = Vec::new();
    for (id, rec) in &manifest.hidden {
        if validate_job_id(id).is_err() {
            continue;
        }
        let is_prot = protected_sessions.contains(id)
            || is_cwd_protected(rec.cwd.as_deref(), &protected_path_keys);
        if is_prot {
            continue;
        }
        let hidden_ts = chrono::DateTime::parse_from_rfc3339(&rec.hidden_at)
            .ok()
            .map(|dt| dt.timestamp());
        if hidden_ts.is_some_and(|ts| ts <= cutoff_ts) {
            to_remove.push(id.clone());
        }
    }

    let mut pruned = 0usize;
    for id in to_remove {
        let folder = paths.vault_dir.join(&id);
        if folder.is_dir()
            && fs::remove_dir_all(&folder).is_err() {
                continue;
            }
        manifest.hidden.remove(&id);
        manifest.session_notes.remove(&id);
        pruned += 1;
    }

    if manifest.hidden.is_empty() {
        manifest.stealth_active = false;
    }
    if pruned > 0 {
        save_manifest(paths, &manifest)?;
    }
    drop(_guard);
    let overview = inspect_agent_stealth_state_at(paths)?;
    Ok((pruned, overview))
}

pub fn prune_hidden_vault(older_than_days: u32) -> Result<(usize, AgentStealthOverview), String> {
    let paths = StealthPaths::default_user()?;
    prune_hidden_vault_at(&paths, older_than_days)
}

pub fn batch_add_protected_projects_at(
    paths: &StealthPaths,
    project_paths: &[String],
) -> Result<(usize, AgentStealthOverview), String> {
    let _guard = acquire_stealth_write_lock(paths)?;
    let mut manifest = load_manifest_checked(paths)?;
    let mut existing_keys: HashSet<String> = manifest
        .protected_project_paths
        .iter()
        .map(|p| path_key(p))
        .collect();
    let mut added = 0usize;
    for raw in project_paths {
        let norm = normalize_display_path(raw);
        let key = path_key(&norm);
        if !norm.is_empty() && existing_keys.insert(key) {
            manifest.protected_project_paths.push(norm);
            added += 1;
        }
    }
    if added > 0 {
        save_manifest(paths, &manifest)?;
    }
    drop(_guard);
    let ov = inspect_agent_stealth_state_at(paths)?;
    Ok((added, ov))
}

pub fn batch_add_protected_projects(
    project_paths: &[String],
) -> Result<(usize, AgentStealthOverview), String> {
    let paths = StealthPaths::default_user()?;
    batch_add_protected_projects_at(&paths, project_paths)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredAgentDir {
    pub path: String,
    pub folder_name: String,
    pub visible_count: usize,
    pub live_count: usize,
    pub active_in_view_count: usize,
    pub hidden_count: usize,
    pub is_user_home: bool,
    /// Set when this directory lives underneath a project already managed by
    /// the app (e.g. an umbrella folder imported earlier). The UI groups these
    /// separately instead of silently dropping them.
    #[serde(default)]
    pub managed_parent: Option<String>,
}

fn find_managed_ancestor(
    cwd: &str,
    managed_map: &HashMap<String, String>,
) -> Option<String> {
    let key = path_key(cwd);
    let mut best: Option<(&String, &String)> = None;
    for (pk, original) in managed_map {
        if pk.is_empty() || *pk == key {
            continue;
        }
        let prefix = if pk.ends_with('\\') {
            pk.clone()
        } else {
            format!("{pk}\\")
        };
        if key.starts_with(&prefix)
            && best.is_none_or(|(best_key, _)| pk.len() > best_key.len())
        {
            best = Some((pk, original));
        }
    }
    best.map(|(_, original)| original.clone())
}

pub fn list_unmanaged_agent_view_dirs(managed_paths: &[String]) -> Result<Vec<DiscoveredAgentDir>, String> {
    let paths = StealthPaths::default_user()?;
    list_unmanaged_agent_view_dirs_at(&paths, managed_paths)
}

pub fn list_unmanaged_agent_view_dirs_at(
    paths: &StealthPaths,
    managed_paths: &[String],
) -> Result<Vec<DiscoveredAgentDir>, String> {
    let overview = inspect_agent_stealth_state_at(paths)?;
    let managed_map: HashMap<String, String> = managed_paths
        .iter()
        .map(|p| (path_key(p), p.clone()))
        .collect();
    let managed_keys: HashSet<String> = managed_map.keys().cloned().collect();
    let home_key = dirs::home_dir()
        .map(|h| path_key(&h.to_string_lossy()))
        .unwrap_or_default();

    struct Acc {
        path: String,
        visible: usize,
        live: usize,
        active_in_view: usize,
        hidden: usize,
        managed_parent: Option<String>,
    }
    let mut map: HashMap<String, Acc> = HashMap::new();

    for a in &overview.visible_agents {
        let Some(ref cwd) = a.cwd else { continue };
        let key = path_key(cwd);
        if key.is_empty() || managed_keys.contains(&key) {
            continue;
        }
        // Sub-directories of managed projects are still listed, but tagged with
        // their managing ancestor so the UI can tuck them into a muted group.
        let managed_parent = find_managed_ancestor(cwd, &managed_map);
        if !Path::new(cwd).is_dir() {
            continue;
        }
        let acc = map.entry(key).or_insert_with(|| Acc {
            path: cwd.clone(),
            visible: 0,
            live: 0,
            active_in_view: 0,
            hidden: 0,
            managed_parent,
        });
        acc.visible += 1;
        if a.is_live {
            acc.live += 1;
        }
        if a.is_live || a.is_pinned || a.state != "done" {
            acc.active_in_view += 1;
        }
    }

    for h in &overview.hidden_agents {
        let Some(ref cwd) = h.record.cwd else {
            continue;
        };
        let key = path_key(cwd);
        if key.is_empty() || managed_keys.contains(&key) {
            continue;
        }
        let managed_parent = find_managed_ancestor(cwd, &managed_map);
        if !Path::new(cwd).is_dir() {
            continue;
        }
        let acc = map.entry(key).or_insert_with(|| Acc {
            path: cwd.clone(),
            visible: 0,
            live: 0,
            active_in_view: 0,
            hidden: 0,
            managed_parent,
        });
        acc.hidden += 1;
    }

    let mut out: Vec<DiscoveredAgentDir> = map
        .into_iter()
        .map(|(k, acc)| {
            let folder_name = Path::new(&acc.path)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(&acc.path)
                .to_string();
            DiscoveredAgentDir {
                is_user_home: !home_key.is_empty() && k == home_key,
                path: acc.path,
                folder_name,
                visible_count: acc.visible,
                live_count: acc.live,
                active_in_view_count: acc.active_in_view,
                hidden_count: acc.hidden,
                managed_parent: acc.managed_parent,
            }
        })
        .collect();

    out.sort_by(|a, b| {
        a.is_user_home
            .cmp(&b.is_user_home)
            .then_with(|| a.managed_parent.is_some().cmp(&b.managed_parent.is_some()))
            .then_with(|| b.live_count.cmp(&a.live_count))
            .then_with(|| b.active_in_view_count.cmp(&a.active_in_view_count))
            .then_with(|| b.hidden_count.cmp(&a.hidden_count))
            .then_with(|| b.visible_count.cmp(&a.visible_count))
            .then_with(|| a.folder_name.cmp(&b.folder_name))
    });

    Ok(out)
}

/// Global boss-key toggle (Alt+Shift+H / Tray / UI button).
/// Restore sessions previously hidden by this toggle, including legacy protected
/// sessions. Otherwise hide only unprotected, offline sessions; never stop live processes.
pub fn toggle_global_stealth_at(paths: &StealthPaths) -> Result<StealthActionReport, String> {
    let overview = inspect_agent_stealth_state_at(paths)?;

    let global_hidden_ids: Vec<String> = overview
        .hidden_agents
        .iter()
        .filter(|h| h.record.hidden_by_global_toggle)
        .map(|h| h.record.id.clone())
        .collect();

    if !global_hidden_ids.is_empty() {
        let mut report = restore_agent_sessions_at(paths, &global_hidden_ids, None)?;
        // Ensure stealth_active is cleared after explicit global restore
        let _guard = acquire_stealth_write_lock(paths)?;
        let mut m = load_manifest_checked(paths)?;
        if m.stealth_active {
            m.stealth_active = false;
            save_manifest(paths, &m)?;
        }
        report.stealth_active = false;
        return Ok(report);
    }

    let eligible_ids: Vec<String> = overview
        .visible_agents
        .iter()
        .filter(|entry| !entry.is_protected && !entry.is_live)
        .map(|entry| entry.id.clone())
        .collect();
    if eligible_ids.is_empty() {
        return Ok(StealthActionReport {
            action: "noop".to_string(),
            succeeded: Vec::new(),
            skipped_working: Vec::new(),
            failed: Vec::new(),
            stealth_active: overview.stealth_active,
            hidden_count: overview.hidden_count,
            global_hidden_count: overview.global_hidden_count,
            message: "没有可隐身的离线会话；受保护和在线会话均已跳过".to_string(),
        });
    }

    hide_agent_sessions_with_policy(paths, &eligible_ids, false, true, true)
}

pub fn toggle_global_stealth() -> Result<StealthActionReport, String> {
    let paths = StealthPaths::default_user()?;
    toggle_global_stealth_at(&paths)
}

fn build_hide_message(succeeded: usize, skipped_working: usize, failed: usize) -> String {
    let mut parts = Vec::new();
    if succeeded > 0 {
        parts.push(format!("已隐身 {succeeded} 条会话"));
    }
    if skipped_working > 0 {
        parts.push(format!("保护跳过 {skipped_working} 条正在运行的会话"));
    }
    if failed > 0 {
        parts.push(format!("失败 {failed} 条"));
    }
    if parts.is_empty() {
        "没有可隐身的会话".to_string()
    } else {
        parts.join("，")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoverableAgentSession {
    pub short_id: String,
    pub session_id: String,
    pub jsonl_path: String,
    pub cwd: Option<String>,
    pub name: String,
    pub first_prompt: Option<String>,
    pub last_summary: Option<String>,
    pub created_at: Option<String>,
    pub updated_at: String,
    pub updated_ts: i64,
    pub file_size: u64,
    pub was_pinned: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreDeletedReport {
    pub restored: Vec<String>,
    pub skipped: Vec<String>,
    pub failed: Vec<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobsTmpStats {
    pub jobs_tmp_bytes: u64,
    pub vault_tmp_bytes: u64,
    pub total_bytes: u64,
    pub cleanable_dir_count: usize,
    pub skipped_live_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanTmpReport {
    pub freed_bytes: u64,
    pub cleaned_dir_count: usize,
    pub skipped_live_count: usize,
    pub message: String,
}

fn read_head_and_tail_lines(path: &Path, head_limit: usize, tail_limit: usize) -> Option<(Vec<String>, Vec<String>, u64)> {
    let mut file = File::open(path).ok()?;
    let file_size = file.metadata().ok()?.len();
    if file_size == 0 {
        return None;
    }

    let head_len = (file_size as usize).min(head_limit);
    let mut head_buf = vec![0u8; head_len];
    file.read_exact(&mut head_buf).ok()?;
    let head_str = String::from_utf8_lossy(&head_buf);
    let mut head_lines: Vec<String> = head_str.lines().map(|s| s.to_string()).collect();
    // If file exceeds head_limit, drop potentially truncated final line
    if (file_size as usize) > head_limit && head_lines.len() > 1 {
        head_lines.pop();
    }

    let tail_lines = if (file_size as usize) <= head_limit {
        Vec::new()
    } else {
        let start = file_size.saturating_sub(tail_limit as u64);
        file.seek(SeekFrom::Start(start)).ok()?;
        let mut tail_buf = Vec::with_capacity((file_size - start) as usize);
        file.read_to_end(&mut tail_buf).ok()?;
        let tail_str = String::from_utf8_lossy(&tail_buf);
        let mut lines: Vec<String> = tail_str.lines().map(|s| s.to_string()).collect();
        // Drop potentially truncated first line when starting mid-file
        if start > 0 && !lines.is_empty() {
            lines.remove(0);
        }
        lines
    };

    Some((head_lines, tail_lines, file_size))
}

fn extract_message_text(val: &Value) -> Option<String> {
    let content = val
        .get("message")
        .and_then(|m| m.get("content"))
        .or_else(|| val.get("content"))?;
    if let Some(s) = content.as_str() {
        let t = s.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    if let Some(arr) = content.as_array() {
        for item in arr {
            if item.get("type").and_then(|v| v.as_str()) == Some("text") {
                if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                    let trimmed = t.trim();
                    if !trimmed.is_empty() {
                        return Some(trimmed.to_string());
                    }
                }
            }
        }
    }
    None
}

fn clean_snippet(raw: &str, max_chars: usize) -> String {
    let single_line: String = raw
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let clipped: String = single_line.chars().take(max_chars).collect();
    if single_line.chars().count() > max_chars {
        format!("{clipped}…")
    } else {
        clipped
    }
}

fn is_useful_user_prompt(text: &str) -> bool {
    let t = text.trim();
    if t.is_empty() {
        return false;
    }
    if t.starts_with("<system-reminder>")
        || t.starts_with("<local-command-")
        || t.starts_with("<command-name>")
        || t.starts_with("[SYSTEM NOTIFICATION")
        || t.starts_with("Base directory for this skill:")
    {
        return false;
    }
    true
}

struct ParsedTranscriptMeta {
    session_id: String,
    short_id: String,
    cwd: Option<String>,
    custom_title: Option<String>,
    first_prompt: Option<String>,
    last_summary: Option<String>,
    created_at: Option<String>,
    updated_at: String,
    updated_ts: i64,
    file_size: u64,
    has_meaningful_content: bool,
}

fn parse_transcript_head_tail(path: &Path) -> Option<ParsedTranscriptMeta> {
    let stem = path.file_stem()?.to_str()?.trim();
    if stem.len() < 8 || stem.starts_with("agent-") {
        return None;
    }
    let meta = fs::metadata(path).ok()?;
    let mtime_secs = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let fallback_iso = chrono::DateTime::<Utc>::from_timestamp(mtime_secs, 0)
        .map(|dt| dt.to_rfc3339())
        .unwrap_or_else(|| Utc::now().to_rfc3339());

    let (head_lines, tail_lines, file_size) = read_head_and_tail_lines(path, 32 * 1024, 64 * 1024)?;

    let mut session_id = stem.to_string();
    let mut cwd: Option<String> = None;
    let mut custom_title: Option<String> = None;
    let mut first_prompt: Option<String> = None;
    let mut fallback_prompt: Option<String> = None;
    let mut last_summary: Option<String> = None;
    let mut created_at: Option<String> = None;
    let mut updated_at: Option<String> = None;

    let mut process_line = |line: &str, is_tail: bool| {
        let Ok(val) = serde_json::from_str::<Value>(line) else {
            return;
        };
        if let Some(sid) = val.get("sessionId").and_then(|v| v.as_str()).map(str::trim) {
            if sid.len() >= 8 {
                session_id = sid.to_string();
            }
        }
        if let Some(c) = val.get("cwd").and_then(|v| v.as_str()).map(str::trim) {
            if !c.is_empty() {
                cwd = Some(normalize_display_path(c));
            }
        }
        if let Some(ts) = val.get("timestamp").and_then(|v| v.as_str()).map(str::trim) {
            if !ts.is_empty() {
                if created_at.is_none() && !is_tail {
                    created_at = Some(ts.to_string());
                }
                updated_at = Some(ts.to_string());
            }
        }
        let typ = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match typ {
            "custom-title" => {
                if let Some(ct) = val.get("customTitle").and_then(|v| v.as_str()).map(str::trim) {
                    if !ct.is_empty() {
                        custom_title = Some(clean_snippet(ct, 100));
                    }
                }
            }
            "user" => {
                let is_meta = val.get("isMeta").and_then(|v| v.as_bool()).unwrap_or(false);
                if !is_meta {
                    if let Some(txt) = extract_message_text(&val) {
                        if first_prompt.is_none() && is_useful_user_prompt(&txt) {
                            first_prompt = Some(clean_snippet(&txt, 140));
                        } else if fallback_prompt.is_none() && !txt.is_empty() {
                            fallback_prompt = Some(clean_snippet(&txt, 140));
                        }
                    }
                }
            }
            "assistant" => {
                if let Some(txt) = extract_message_text(&val) {
                    if !txt.is_empty() {
                        last_summary = Some(clean_snippet(&txt, 160));
                    }
                }
            }
            "system" if val.get("subtype").and_then(|v| v.as_str()) == Some("away_summary") => {
                if let Some(s) = val
                    .get("summary")
                    .or_else(|| val.get("content"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                {
                    if !s.is_empty() {
                        last_summary = Some(clean_snippet(s, 160));
                    }
                }
            }
            _ => {}
        }
    };

    for l in &head_lines {
        process_line(l, false);
    }
    for l in &tail_lines {
        process_line(l, true);
    }

    let final_prompt = first_prompt.or(fallback_prompt);
    let has_meaningful_content =
        custom_title.is_some() || final_prompt.is_some() || last_summary.is_some();
    let short_id = session_id.chars().take(8).collect::<String>();
    let final_updated_at = updated_at.unwrap_or(fallback_iso);
    let updated_ts = chrono::DateTime::parse_from_rfc3339(&final_updated_at)
        .map(|dt| dt.timestamp())
        .unwrap_or(mtime_secs);

    Some(ParsedTranscriptMeta {
        session_id,
        short_id,
        cwd,
        custom_title,
        first_prompt: final_prompt,
        last_summary,
        created_at,
        updated_at: final_updated_at,
        updated_ts,
        file_size,
        has_meaningful_content,
    })
}

fn cwd_matches_filter(cwd: Option<&str>, project_filter_key: &str) -> bool {
    let Some(c) = cwd else {
        return false;
    };
    let ck = path_key(c);
    if ck == project_filter_key {
        return true;
    }
    let prefix = if project_filter_key.ends_with('\\') {
        project_filter_key.to_string()
    } else {
        format!("{project_filter_key}\\")
    };
    ck.starts_with(&prefix)
}

/// Discover Claude conversations in `~/.claude/projects/*/*.jsonl` that are NOT currently
/// present in `~/.claude/jobs/` or `~/.claude/jobs-stealth/` (e.g. deleted via Ctrl+X in Agent View
/// or cleaned up on disk), highlighting orphaned pinned IDs from `pins.json`.
pub fn list_deleted_agent_sessions_at(
    paths: &StealthPaths,
    days: Option<u32>,
    project_path: Option<&str>,
) -> Result<Vec<RecoverableAgentSession>, String> {
    let mut existing_ids: HashSet<String> = HashSet::new();

    // 1. Existing visible jobs
    if let Ok(entries) = fs::read_dir(&paths.jobs_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_dir() {
                continue;
            }
            if let Some(name) = p.file_name().and_then(|s| s.to_str()) {
                existing_ids.insert(name.to_lowercase());
            }
            if let Some(st) = read_job_state_dir(&p) {
                if let Some(sid) = st.session_id {
                    existing_ids.insert(sid.to_lowercase());
                    if sid.len() >= 8 {
                        existing_ids.insert(sid[..8].to_lowercase());
                    }
                }
            }
        }
    }

    // 2. Hidden vault jobs
    let manifest = load_manifest(paths);
    for (id, rec) in &manifest.hidden {
        existing_ids.insert(id.to_lowercase());
        if let Some(ref sid) = rec.session_id {
            existing_ids.insert(sid.to_lowercase());
            if sid.len() >= 8 {
                existing_ids.insert(sid[..8].to_lowercase());
            }
        }
    }
    if let Ok(entries) = fs::read_dir(&paths.vault_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                if let Some(name) = p.file_name().and_then(|s| s.to_str()) {
                    existing_ids.insert(name.to_lowercase());
                }
            }
        }
    }

    // 3. Orphaned pins from pins.json
    let pinned_set: HashSet<String> = load_pins(paths)
        .into_iter()
        .map(|s| s.to_lowercase())
        .collect();

    let cutoff_ts = days.map(|d| Utc::now().timestamp() - (d.max(1) as i64) * 86_400);
    let proj_filter_key = project_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(path_key);

    let Ok(proj_dirs) = fs::read_dir(&paths.projects_dir) else {
        return Ok(Vec::new());
    };

    let mut out: Vec<RecoverableAgentSession> = Vec::new();
    let mut seen_sessions: HashSet<String> = HashSet::new();

    for proj_entry in proj_dirs.flatten() {
        let pdir = proj_entry.path();
        if !pdir.is_dir() {
            continue;
        }
        let Ok(files) = fs::read_dir(&pdir) else {
            continue;
        };
        for file_entry in files.flatten() {
            let fpath = file_entry.path();
            if !fpath.is_file() {
                continue;
            }
            if fpath.extension().and_then(|s| s.to_str()) != Some("jsonl") {
                continue;
            }
            let Some(stem) = fpath.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if stem.len() < 8 || stem.starts_with("agent-") {
                continue;
            }
            let stem_lower = stem.to_lowercase();
            let short_lower = stem_lower[..8].to_string();
            if existing_ids.contains(&stem_lower) || existing_ids.contains(&short_lower) {
                continue;
            }
            let was_pinned = pinned_set.contains(&short_lower) || pinned_set.contains(&stem_lower);

            // Fast mtime cutoff pre-filter BEFORE opening the file (always keep was_pinned)
            if let Some(cutoff) = cutoff_ts {
                if !was_pinned {
                    let mtime = fs::metadata(&fpath)
                        .ok()
                        .and_then(|m| m.modified().ok())
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_secs() as i64)
                        .unwrap_or(0);
                    if mtime < cutoff {
                        continue;
                    }
                }
            }

            let Some(parsed) = parse_transcript_head_tail(&fpath) else {
                continue;
            };
            if !parsed.has_meaningful_content && !was_pinned {
                continue;
            }
            if let Some(ref fk) = proj_filter_key {
                if !cwd_matches_filter(parsed.cwd.as_deref(), fk) {
                    continue;
                }
            }
            if !seen_sessions.insert(parsed.session_id.to_lowercase()) {
                continue;
            }

            let display_name = parsed
                .custom_title
                .clone()
                .or_else(|| parsed.first_prompt.as_deref().map(|s| clean_snippet(s, 48)))
                .unwrap_or_else(|| parsed.short_id.clone());

            out.push(RecoverableAgentSession {
                short_id: parsed.short_id,
                session_id: parsed.session_id,
                jsonl_path: fpath.to_string_lossy().to_string(),
                cwd: parsed.cwd,
                name: display_name,
                first_prompt: parsed.first_prompt,
                last_summary: parsed.last_summary,
                created_at: parsed.created_at,
                updated_at: parsed.updated_at,
                updated_ts: parsed.updated_ts,
                file_size: parsed.file_size,
                was_pinned,
            });
        }
    }

    out.sort_by(|a, b| {
        b.was_pinned
            .cmp(&a.was_pinned)
            .then_with(|| b.updated_ts.cmp(&a.updated_ts))
            .then_with(|| a.short_id.cmp(&b.short_id))
    });
    Ok(out)
}

pub fn list_deleted_agent_sessions(
    days: Option<u32>,
    project_path: Option<&str>,
) -> Result<Vec<RecoverableAgentSession>, String> {
    let paths = StealthPaths::default_user()?;
    list_deleted_agent_sessions_at(&paths, days, project_path)
}

/// Reconstruct native Claude Code Agent View job card folders under `~/.claude/jobs/<short8>/`
/// from intact `~/.claude/projects/*/*.jsonl` transcripts. Never modifies the `.jsonl` files
/// and refuses to overwrite any existing job folder.
pub fn restore_deleted_agent_sessions_at(
    paths: &StealthPaths,
    jsonl_paths: &[String],
    pin: bool,
) -> Result<RestoreDeletedReport, String> {
    if jsonl_paths.is_empty() {
        return Ok(RestoreDeletedReport {
            restored: Vec::new(),
            skipped: Vec::new(),
            failed: Vec::new(),
            message: "未选择任何会话".to_string(),
        });
    }
    let _guard = acquire_stealth_write_lock(paths)?;

    let canon_projects = fs::canonicalize(&paths.projects_dir)
        .map_err(|e| format!("无法访问 ~/.claude/projects 目录: {e}"))?;
    fs::create_dir_all(&paths.jobs_dir).map_err(|e| format!("创建 jobs 目录失败: {e}"))?;

    let mut pins = if pin {
        load_pins_for_update(paths)?
    } else {
        Vec::new()
    };
    let mut pins_changed = false;
    let manifest = load_manifest_checked(paths)?;

    let mut restored = Vec::new();
    let mut skipped = Vec::new();
    let mut skipped_hidden_count = 0usize;
    let mut failed = Vec::new();

    for raw_path in jsonl_paths {
        let p = Path::new(raw_path.trim());
        let canon = match fs::canonicalize(p) {
            Ok(c) => c,
            Err(e) => {
                failed.push(format!("{raw_path}: 文件不可访问 ({e})"));
                continue;
            }
        };
        if !canon.starts_with(&canon_projects)
            || canon.extension().and_then(|s| s.to_str()) != Some("jsonl")
        {
            failed.push(format!("{raw_path}: 拒绝读取 ~/.claude/projects 之外的文件"));
            continue;
        }
        let Some(parsed) = parse_transcript_head_tail(&canon) else {
            failed.push(format!("{raw_path}: 无法解析会话元数据"));
            continue;
        };
        if let Err(e) = validate_job_id(&parsed.short_id) {
            failed.push(format!("{raw_path}: {e}"));
            continue;
        }

        let target_dir = paths.jobs_dir.join(&parsed.short_id);
        let in_vault = paths.vault_dir.join(&parsed.short_id).exists()
            || manifest.hidden.contains_key(&parsed.short_id);
        if target_dir.exists() {
            skipped.push(parsed.short_id.clone());
            continue;
        }
        if in_vault {
            skipped.push(parsed.short_id.clone());
            skipped_hidden_count += 1;
            continue;
        }

        let name = parsed
            .custom_title
            .clone()
            .or_else(|| parsed.first_prompt.as_deref().map(|s| clean_snippet(s, 48)))
            .unwrap_or_else(|| parsed.short_id.clone());
        let detail = parsed
            .last_summary
            .clone()
            .unwrap_or_else(|| "已从完整对话历史恢复到 Agent View".to_string());
        let intent = parsed.first_prompt.clone().unwrap_or_else(|| name.clone());
        let created_at = parsed
            .created_at
            .clone()
            .unwrap_or_else(|| parsed.updated_at.clone());
        let link_scan_path = normalize_display_path(&canon.to_string_lossy());
        let cwd_val = parsed.cwd.clone().unwrap_or_default();

        let state_obj = json!({
            "state": "done",
            "detail": detail,
            "tempo": "idle",
            "inFlight": {
                "tasks": 0,
                "queued": 0,
                "kinds": [],
                "drainableMonitors": 0
            },
            "tokens": 0,
            "output": { "result": detail },
            "children": null,
            "linkScanOffset": parsed.file_size,
            "linkScanPath": link_scan_path,
            "template": "claude",
            "respawnFlags": ["--agent", "claude"],
            "intent": intent,
            "name": name,
            "nameSource": if parsed.custom_title.is_some() { "user" } else { "auto" },
            "sessionId": parsed.session_id,
            "resumeSessionId": parsed.session_id,
            "daemonShort": parsed.short_id,
            "cliVersion": "2.1.322",
            "cwd": cwd_val,
            "originCwd": cwd_val,
            "bgIsolation": "none",
            "interactiveLineage": true,
            "backend": "daemon",
            "createdAt": created_at,
            "updatedAt": parsed.updated_at,
            "firstTerminalAt": parsed.updated_at,
            "lastTerminalAt": parsed.updated_at
        });

        let timeline_line = format!(
            "{}\n",
            json!({
                "at": parsed.updated_at,
                "state": "done",
                "detail": detail,
                "text": ""
            })
        );

        if let Err(e) = fs::create_dir_all(target_dir.join("tmp")) {
            failed.push(format!("{}: 创建目录失败 ({e})", parsed.short_id));
            continue;
        }
        let state_pretty = match serde_json::to_string_pretty(&state_obj) {
            Ok(mut s) => {
                s.push('\n');
                s
            }
            Err(e) => {
                let _ = fs::remove_dir_all(&target_dir);
                failed.push(format!("{}: 序列化失败 ({e})", parsed.short_id));
                continue;
            }
        };
        if let Err(e) = fs::write(target_dir.join("state.json"), state_pretty)
            .and_then(|_| fs::write(target_dir.join("timeline.jsonl"), timeline_line))
        {
            let _ = fs::remove_dir_all(&target_dir);
            failed.push(format!("{}: 写入卡片文件失败 ({e})", parsed.short_id));
            continue;
        }

        if pin && !pins.iter().any(|x| x.eq_ignore_ascii_case(&parsed.short_id)) {
            pins.push(parsed.short_id.clone());
            pins_changed = true;
        }
        restored.push(parsed.short_id);
    }

    if pins_changed {
        save_pins(paths, &pins)?;
    }

    let mut parts = Vec::new();
    if !restored.is_empty() {
        parts.push(format!("已恢复 {} 条会话到 Agent View", restored.len()));
    }
    let skipped_visible = skipped.len().saturating_sub(skipped_hidden_count);
    if skipped_visible > 0 {
        parts.push(format!("跳过已存在 {} 条", skipped_visible));
    }
    if skipped_hidden_count > 0 {
        parts.push(format!(
            "跳过已在隐身箱中 {} 条（请前往「已隐身」恢复）",
            skipped_hidden_count
        ));
    }
    if !failed.is_empty() {
        parts.push(format!("失败 {} 条", failed.len()));
    }
    let message = if parts.is_empty() {
        "未做更改".to_string()
    } else {
        parts.join("，")
    };

    Ok(RestoreDeletedReport {
        restored,
        skipped,
        failed,
        message,
    })
}

pub fn restore_deleted_agent_sessions(
    jsonl_paths: &[String],
    pin: bool,
) -> Result<RestoreDeletedReport, String> {
    let paths = StealthPaths::default_user()?;
    let rep = restore_deleted_agent_sessions_at(&paths, jsonl_paths, pin)?;
    invalidate_stealth_cache();
    Ok(rep)
}

fn dir_total_bytes(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_symlink() {
            continue;
        }
        if p.is_dir() {
            total = total.saturating_add(dir_total_bytes(&p));
        } else if let Ok(m) = entry.metadata() {
            total = total.saturating_add(m.len());
        }
    }
    total
}

fn scan_tmp_dirs(
    root: &Path,
    live_by_job: &HashMap<String, Vec<u32>>,
    live_by_sid: &HashMap<String, Vec<u32>>,
    clean: bool,
) -> (u64, usize, usize) {
    let Ok(entries) = fs::read_dir(root) else {
        return (0, 0, 0);
    };
    let mut bytes = 0u64;
    let mut cleanable_dirs = 0usize;
    let mut skipped_live = 0usize;

    for entry in entries.flatten() {
        let job_dir = entry.path();
        if !job_dir.is_dir() {
            continue;
        }
        let Some(job_id) = job_dir.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let tmp_dir = job_dir.join("tmp");
        if !tmp_dir.is_dir() {
            continue;
        }
        let is_live = live_by_job.contains_key(job_id)
            || read_job_state_dir(&job_dir)
                .and_then(|st| st.session_id)
                .map(|sid| live_by_sid.contains_key(&sid))
                .unwrap_or(false);
        if is_live {
            skipped_live += 1;
            continue;
        }
        let sz = dir_total_bytes(&tmp_dir);
        if sz == 0 {
            continue;
        }
        if clean {
            // Only remove children inside `tmp/`, keeping `state.json`, `timeline.jsonl` & `tmp/` folder intact
            if let Ok(kids) = fs::read_dir(&tmp_dir) {
                let mut ok_any = false;
                for kid in kids.flatten() {
                    let kp = kid.path();
                    let res = if kp.is_dir() {
                        fs::remove_dir_all(&kp)
                    } else {
                        fs::remove_file(&kp)
                    };
                    if res.is_ok() {
                        ok_any = true;
                    }
                }
                if ok_any {
                    let after = dir_total_bytes(&tmp_dir);
                    bytes = bytes.saturating_add(sz.saturating_sub(after));
                    cleanable_dirs += 1;
                }
            }
        } else {
            bytes = bytes.saturating_add(sz);
            cleanable_dirs += 1;
        }
    }

    (bytes, cleanable_dirs, skipped_live)
}

/// Measure reclaimable `tmp/` cache size inside stopped `~/.claude/jobs/*/tmp` and `jobs-stealth/*/tmp`.
pub fn inspect_jobs_tmp_cache_at(paths: &StealthPaths) -> JobsTmpStats {
    let (live_by_job, live_by_sid) = collect_live_pid_maps(paths);
    let (j_bytes, j_cnt, j_live) = scan_tmp_dirs(&paths.jobs_dir, &live_by_job, &live_by_sid, false);
    let (v_bytes, v_cnt, v_live) =
        scan_tmp_dirs(&paths.vault_dir, &live_by_job, &live_by_sid, false);
    JobsTmpStats {
        jobs_tmp_bytes: j_bytes,
        vault_tmp_bytes: v_bytes,
        total_bytes: j_bytes.saturating_add(v_bytes),
        cleanable_dir_count: j_cnt + v_cnt,
        skipped_live_count: j_live + v_live,
    }
}

pub fn inspect_jobs_tmp_cache() -> Result<JobsTmpStats, String> {
    let paths = StealthPaths::default_user()?;
    Ok(inspect_jobs_tmp_cache_at(&paths))
}

/// Safely clear ONLY the `tmp/` cache inside stopped job folders under `jobs/` and `jobs-stealth/`.
/// Skips all live sessions and NEVER touches `state.json`, `timeline.jsonl`, `pins.json`, or `.jsonl` chats.
pub fn clean_jobs_tmp_cache_at(paths: &StealthPaths) -> Result<CleanTmpReport, String> {
    let _guard = STEALTH_OP_LOCK
        .lock()
        .map_err(|_| "获取隐身操作锁失败".to_string())?;
    let (live_by_job, live_by_sid) = collect_live_pid_maps(paths);
    let (j_bytes, j_cnt, j_live) = scan_tmp_dirs(&paths.jobs_dir, &live_by_job, &live_by_sid, true);
    let (v_bytes, v_cnt, v_live) =
        scan_tmp_dirs(&paths.vault_dir, &live_by_job, &live_by_sid, true);
    let freed = j_bytes.saturating_add(v_bytes);
    let cleaned = j_cnt + v_cnt;
    let skipped = j_live + v_live;
    let mb = freed as f64 / (1024.0 * 1024.0);
    let msg = if cleaned == 0 {
        "没有可清理的已停止任务 tmp 缓存".to_string()
    } else if mb >= 1024.0 {
        format!(
            "已安全清理 {} 个任务的 tmp 缓存，释放 {:.2} GB（所有会话卡片与对话历史完好保留）",
            cleaned,
            mb / 1024.0
        )
    } else {
        format!(
            "已安全清理 {} 个任务的 tmp 缓存，释放 {:.1} MB（所有会话卡片与对话历史完好保留）",
            cleaned, mb
        )
    };
    Ok(CleanTmpReport {
        freed_bytes: freed,
        cleaned_dir_count: cleaned,
        skipped_live_count: skipped,
        message: msg,
    })
}

pub fn clean_jobs_tmp_cache() -> Result<CleanTmpReport, String> {
    let paths = StealthPaths::default_user()?;
    clean_jobs_tmp_cache_at(&paths)
}

#[derive(Debug, Clone, Default)]
pub struct ClaudeSubagentNode {
    pub agent_id: String,
    pub parent_session_id: String,
    pub name: String,
    pub agent_type: Option<String>,
    pub description: Option<String>,
    pub model: Option<String>,
    pub spawn_depth: u32,
    pub updated_ts: i64,
}

/// Lightweight, read-only scanner for Claude Code `subagents/agent-*.meta.json` files
/// scoped strictly to the requested active `session_ids`.
pub fn scan_claude_subagents_for_sessions(
    session_ids: &HashSet<String>,
) -> Vec<ClaudeSubagentNode> {
    if session_ids.is_empty() {
        return Vec::new();
    }
    let Ok(paths) = StealthPaths::default_user() else {
        return Vec::new();
    };
    scan_claude_subagents_at(&paths.projects_dir, session_ids)
}

pub(crate) fn scan_claude_subagents_at(
    projects_dir: &Path,
    session_ids: &HashSet<String>,
) -> Vec<ClaudeSubagentNode> {
    if session_ids.is_empty() || !projects_dir.is_dir() {
        return Vec::new();
    }
    let Ok(slug_dirs) = fs::read_dir(projects_dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut seen: HashSet<(String, String)> = HashSet::new();

    for slug_entry in slug_dirs.flatten() {
        let slug_path = slug_entry.path();
        if !slug_entry
            .file_type()
            .map(|t| t.is_dir())
            .unwrap_or(false)
        {
            continue;
        }
        // Single O(entries) read_dir per slug instead of O(slugs * sessions) stat() syscalls!
        let Ok(children) = fs::read_dir(&slug_path) else {
            continue;
        };
        for child_entry in children.flatten() {
            if !child_entry
                .file_type()
                .map(|t| t.is_dir())
                .unwrap_or(false)
            {
                continue;
            }
            let sid = child_entry.file_name().to_string_lossy().to_string();
            if !session_ids.contains(&sid) {
                continue;
            }
            let subagents_dir = child_entry.path().join("subagents");
            let Ok(files) = fs::read_dir(&subagents_dir) else {
                continue;
            };
            for f in files.flatten() {
                let p = f.path();
                let fname = f.file_name().to_string_lossy().to_string();
                let Some(stem) = fname.strip_suffix(".meta.json") else {
                    continue;
                };
                let agent_id = stem
                    .strip_prefix("agent-")
                    .unwrap_or(stem)
                    .trim()
                    .to_string();
                if agent_id.is_empty() {
                    continue;
                }
                let Ok(raw) = fs::read_to_string(&p) else {
                    continue;
                };
                let val: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
                let agent_type = val
                    .get("agentType")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let description = val
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let raw_name = val
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let model = val
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let spawn_depth = val
                    .get("spawnDepth")
                    .and_then(Value::as_u64)
                    .unwrap_or(1)
                    .max(1) as u32;
                let updated_ts = f
                    .metadata()
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs() as i64)
                    .unwrap_or(0);
                let name = raw_name
                    .or_else(|| description.as_deref().map(|s| s.chars().take(64).collect()))
                    .or_else(|| agent_type.clone())
                    .unwrap_or_else(|| {
                        format!("Subagent {}", agent_id.chars().take(8).collect::<String>())
                    });

                let node = ClaudeSubagentNode {
                    agent_id: agent_id.clone(),
                    parent_session_id: sid.clone(),
                    name,
                    agent_type,
                    description,
                    model,
                    spawn_depth,
                    updated_ts,
                };
                if seen.insert((sid.clone(), agent_id)) {
                    out.push(node);
                }
            }
        }
    }
    out.sort_by_key(|n| std::cmp::Reverse(n.updated_ts));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn subagent_snapshot_observes_in_place_metadata_updates() {
        use std::io::Write;
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("slug/session/subagents");
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("agent-a.meta.json");
        fs::write(&file, r#"{"name":"old"}"#).unwrap();
        let ids = HashSet::from(["session".to_string()]);
        assert_eq!(scan_claude_subagents_at(temp.path(), &ids)[0].name, "old");
        fs::OpenOptions::new().write(true).open(&file).unwrap()
            .write_all(br#"{"name":"new"}"#).unwrap();
        assert_eq!(scan_claude_subagents_at(temp.path(), &ids)[0].name, "new");
    }

    fn make_temp_claude_env() -> (PathBuf, StealthPaths) {
        let root = std::env::temp_dir().join(format!("ai-pm-stealth-test-{}", Uuid::new_v4()));
        let paths = StealthPaths::from_claude_dir(&root);
        fs::create_dir_all(&paths.jobs_dir).unwrap();
        fs::create_dir_all(&paths.sessions_dir).unwrap();
        fs::create_dir_all(paths.roster_file.parent().unwrap()).unwrap();
        (root, paths)
    }

    fn write_job(paths: &StealthPaths, id: &str, name: &str, cwd: &str, state: &str) {
        let dir = paths.jobs_dir.join(id);
        fs::create_dir_all(&dir).unwrap();
        let body = json!({
            "state": state,
            "tempo": if state == "working" { "active" } else { "idle" },
            "name": name,
            "cwd": cwd,
            "sessionId": format!("{id}-0000-0000-0000-000000000000"),
            "resumeSessionId": format!("{id}-0000-0000-0000-000000000000"),
            "updatedAt": "2026-11-27T12:00:00Z",
            "createdAt": "2026-11-27T10:00:00Z",
            "detail": "test detail"
        });
        fs::write(dir.join("state.json"), serde_json::to_string_pretty(&body).unwrap()).unwrap();
        fs::write(dir.join("timeline.jsonl"), "{\"t\":1}\n").unwrap();
    }

    #[test]
    fn discovery_lists_managed_children_without_reimporting_exact_paths() {
        let (root, paths) = make_temp_claude_env();
        let parent = root.join("AI测试区");
        let intermediate = parent.join("软件逆向");
        let child = intermediate.join("小审同学");
        let sibling = root.join("AI测试区-other");
        let missing = parent.join("已删除");
        fs::create_dir_all(&child).unwrap();
        fs::create_dir_all(&sibling).unwrap();

        let parent_path = parent.to_string_lossy().into_owned();
        let intermediate_path = intermediate.to_string_lossy().into_owned();
        let child_path = child.to_string_lossy().into_owned();
        let sibling_path = sibling.to_string_lossy().into_owned();
        write_job(&paths, "10000001", "已管理", &parent_path, "done");
        write_job(&paths, "10000002", "子项目", &child_path, "blocked");
        write_job(&paths, "10000003", "子项目历史", &child_path, "done");
        write_job(&paths, "10000004", "同前缀目录", &sibling_path, "done");
        write_job(
            &paths,
            "10000005",
            "已删除目录",
            &missing.to_string_lossy(),
            "done",
        );
        let hidden =
            hide_agent_sessions_at(&paths, &["10000003".to_string()], false, false).unwrap();
        assert_eq!(hidden.succeeded, vec!["10000003"]);

        let found = list_unmanaged_agent_view_dirs_at(
            &paths,
            &[parent_path.clone(), intermediate_path.clone()],
        )
        .unwrap();
        assert_eq!(found.len(), 2);
        assert!(found.iter().all(|d| d.path != parent_path));
        let nested = found.iter().find(|d| d.path == child_path).unwrap();
        assert_eq!(
            nested.managed_parent.as_deref(),
            Some(intermediate_path.as_str())
        );
        assert_eq!(
            (nested.visible_count, nested.active_in_view_count, nested.hidden_count),
            (1, 1, 1)
        );
        let unrelated = found.iter().find(|d| d.path == sibling_path).unwrap();
        assert!(unrelated.managed_parent.is_none());

        let found_with_child_managed = list_unmanaged_agent_view_dirs_at(
            &paths,
            &[parent_path, intermediate_path, child_path.clone()],
        )
        .unwrap();
        assert!(found_with_child_managed.iter().all(|d| d.path != child_path));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn hide_and_restore_preserves_files_and_pins() {
        let (root, paths) = make_temp_claude_env();
        write_job(&paths, "a1b2c3d4", "测试任务", r"E:\code\secret-app", "blocked");
        save_pins(&paths, &["a1b2c3d4".to_string(), "other123".to_string()]).unwrap();

        let hide_rep = hide_agent_sessions_at(&paths, &["a1b2c3d4".to_string()], false, false).unwrap();
        assert_eq!(hide_rep.action, "hide");
        assert_eq!(hide_rep.succeeded, vec!["a1b2c3d4"]);
        assert!(!paths.jobs_dir.join("a1b2c3d4").exists());
        assert!(paths.vault_dir.join("a1b2c3d4").join("state.json").is_file());
        assert_eq!(load_pins(&paths), vec!["other123"]);

        let overview = inspect_agent_stealth_state_at(&paths).unwrap();
        assert_eq!(overview.hidden_count, 1);
        assert!(overview.hidden_agents[0].record.was_pinned);
        assert!(overview.visible_agents.is_empty());

        // Restore with pin_after = Some(false): still restores pin because was_pinned was true
        let res_rep = restore_agent_sessions_at(&paths, &["a1b2c3d4".to_string()], Some(false)).unwrap();
        assert_eq!(res_rep.action, "restore");
        assert_eq!(res_rep.succeeded, vec!["a1b2c3d4"]);
        assert!(paths.jobs_dir.join("a1b2c3d4").join("timeline.jsonl").is_file());
        assert!(!paths.vault_dir.join("a1b2c3d4").exists());
        assert!(load_pins(&paths).contains(&"a1b2c3d4".to_string()));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn pin_update_waits_for_other_vault_writer_before_reading_pins() {
        let (root, paths) = make_temp_claude_env();
        write_job(&paths, "aa110001", "one", "C:/demo", "stopped");
        let other_writer = StealthFileLock::acquire(&paths.vault_dir).unwrap();
        let other_paths = paths.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        let writer = std::thread::spawn(move || {
            tx.send(set_agent_session_pins_at(&other_paths, &["aa110001".into()], true)).unwrap();
        });
        assert!(matches!(rx.recv_timeout(Duration::from_millis(150)), Err(std::sync::mpsc::RecvTimeoutError::Timeout)));
        save_pins(&paths, &["bb220002".into()]).unwrap();
        drop(other_writer);
        assert_eq!(rx.recv_timeout(Duration::from_secs(10)).unwrap().unwrap(), 1);
        writer.join().unwrap();
        assert_eq!(load_pins(&paths), vec!["bb220002", "aa110001"]);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn session_pins_use_job_ids_preserve_existing_and_reject_corruption() {
        let (root, paths) = make_temp_claude_env();
        write_job(&paths, "abcd0001", "会话一", r"E:\code\A", "done");
        write_job(&paths, "abcd0002", "会话二", r"E:\code\A", "done");
        save_pins(&paths, &["existing".to_string()]).unwrap();
        assert_eq!(set_agent_session_pins_at(&paths, &["abcd0001".into(), "abcd0002".into()], true).unwrap(), 2);
        assert_eq!(load_pins(&paths), vec!["existing", "abcd0001", "abcd0002"]);
        assert!(paths.jobs_dir.join("pins.json.ai-pm.bak").is_file());
        assert_eq!(set_agent_session_pins_at(&paths, &["abcd0001".into()], false).unwrap(), 1);
        assert_eq!(load_pins(&paths), vec!["existing", "abcd0002"]);
        fs::write(&paths.pins_file, "{broken").unwrap();
        assert!(set_agent_session_pins_at(&paths, &["abcd0001".into()], true).is_err());
        assert_eq!(fs::read_to_string(&paths.pins_file).unwrap(), "{broken");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn protection_uses_job_id_for_visible_and_hidden_sessions() {
        let (root, paths) = make_temp_claude_env();
        write_job(&paths, "abcd0011", "可见", r"E:\code\A", "done");
        write_job(&paths, "abcd0012", "隐藏", r"E:\code\A", "done");
        hide_agent_sessions_at(&paths, &["abcd0012".into()], false, false).unwrap();
        let ov = set_agent_session_protection_at(&paths, &["abcd0011".into(), "abcd0012".into()], true).unwrap();
        assert!(ov.visible_agents.iter().any(|entry| entry.id == "abcd0011" && entry.is_protected_session));
        assert!(ov.hidden_agents.iter().any(|entry| entry.record.id == "abcd0012" && entry.is_protected));
        let report = hide_agent_sessions_at(&paths, &["abcd0011".into()], true, false).unwrap();
        assert!(report.succeeded.is_empty());
        assert_eq!(report.failed.len(), 1);
        assert!(paths.jobs_dir.join("abcd0011").is_dir());
        set_agent_session_protection_at(&paths, &["abcd0011".into()], false).unwrap();
        assert_eq!(hide_agent_sessions_at(&paths, &["abcd0011".into()], false, false).unwrap().succeeded, vec!["abcd0011"]);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_path_traversal_ids() {
        assert!(validate_job_id("../evil").is_err());
        assert!(validate_job_id("a\\b").is_err());
        assert!(validate_job_id(".draft-123").is_err());
        assert!(validate_job_id("").is_err());
        assert!(validate_job_id("b9b59717").is_ok());
    }

    #[test]
    fn global_toggle_matches_session_and_project_paths_and_roundtrips() {
        let (root, paths) = make_temp_claude_env();
        write_job(&paths, "1111aaaa", "私密项目会话", r"E:\code\PrivateRepo", "done");
        write_job(&paths, "2222bbbb", "单选保护会话", r"E:\code\PublicRepo", "stopped");
        write_job(&paths, "3333cccc", "普通公开会话", r"E:\code\PublicRepo", "done");

        update_stealth_config_at(
            &paths,
            UpdateStealthConfigInput {
                pin_on_restore: Some(true),
                auto_hide_enabled: None,
                auto_hide_hours: None,
                auto_hide_skip_pinned: None,
                auto_hide_skip_live: None,
                auto_hide_keep_per_project: None,
                auto_hide_protected_stages: None,
                auto_hide_stage_policy: None,
                auto_hibernate_enabled: None,
                auto_hibernate_minutes: None,
                protected_session_ids: Some(vec!["2222bbbb".to_string()]),
                protected_project_paths: Some(vec![r"e:/code/privaterepo/".to_string()]),
            },
        )
        .unwrap();

        // The global toggle hides unprotected offline sessions, never protected ones.
        let r1 = toggle_global_stealth_at(&paths).unwrap();
        assert_eq!(r1.action, "hide");
        assert_eq!(r1.succeeded, vec!["3333cccc"]);
        assert!(r1.stealth_active);
        assert!(!paths.jobs_dir.join("3333cccc").exists());
        assert!(paths.jobs_dir.join("1111aaaa").exists());
        assert!(paths.jobs_dir.join("2222bbbb").exists());

        let r2 = toggle_global_stealth_at(&paths).unwrap();
        assert_eq!(r2.action, "restore");
        assert_eq!(r2.succeeded, vec!["3333cccc"]);
        assert!(!r2.stealth_active);
        assert!(paths.jobs_dir.join("3333cccc").is_dir());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn project_level_hide_and_smart_pin_restore() {
        let (root, paths) = make_temp_claude_env();
        write_job(&paths, "aa110001", "项目历史旧会话", r"E:\code\Alpha", "done");
        write_job(&paths, "aa110002", "项目原置顶会话", r"E:\code\Alpha", "done");
        write_job(&paths, "aa110003", "项目子目录阻塞会话", r"E:\code\Alpha\sub", "blocked");
        write_job(&paths, "aa110004", "项目已停止离线会话", r"E:\code\Alpha", "stopped");
        write_job(&paths, "bb220001", "其他项目会话", r"E:\code\Beta", "done");
        save_pins(&paths, &["aa110002".to_string()]).unwrap();

        let hide_rep = hide_project_agent_sessions_at(&paths, r"e:/code/alpha/", false).unwrap();
        assert_eq!(hide_rep.action, "hide");
        assert_eq!(hide_rep.succeeded.len(), 4);
        assert!(paths.jobs_dir.join("bb220001").is_dir());
        assert!(!paths.jobs_dir.join("aa110001").exists());
        assert!(!paths.jobs_dir.join("aa110002").exists());
        assert!(!paths.jobs_dir.join("aa110003").exists());
        assert!(!paths.jobs_dir.join("aa110004").exists());

        // Even with pin_after = Some(true), stopped & done sessions are NEVER auto-pinned!
        let res_rep =
            restore_project_agent_sessions_at(&paths, r"E:\code\Alpha", Some(true)).unwrap();
        assert_eq!(res_rep.action, "restore");
        assert_eq!(res_rep.succeeded.len(), 4);
        let pins = load_pins(&paths);
        assert!(!pins.contains(&"aa110001".to_string()));
        assert!(!pins.contains(&"aa110004".to_string()));
        assert!(pins.contains(&"aa110002".to_string()));
        assert!(pins.contains(&"aa110003".to_string()));

        // Cleanup command removes pinned stopped/done sessions while keeping blocked/active pins
        save_pins(
            &paths,
            &[
                "aa110002".to_string(),
                "aa110003".to_string(),
                "aa110004".to_string(),
            ],
        )
        .unwrap();
        let removed = unpin_stopped_agent_sessions_at(&paths).unwrap();
        assert_eq!(removed, 2);
        let after_pins = load_pins(&paths);
        assert_eq!(after_pins, vec!["aa110003".to_string()]);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn batch_multi_project_hide_restore_and_protect() {
        let (root, paths) = make_temp_claude_env();
        write_job(&paths, "a1000001", "P1会话", r"E:\code\P1", "done");
        write_job(&paths, "b2000002", "P2会话", r"E:\code\P2", "blocked");
        write_job(&paths, "c3000003", "P3会话", r"E:\code\P3", "done");

        let (added, ov1) = batch_add_protected_projects_at(
            &paths,
            &[r"E:\code\P1".to_string(), r"e:/code/p1/".to_string(), r"E:\code\P2".to_string()],
        )
        .unwrap();
        assert_eq!(added, 2);
        assert_eq!(ov1.protected_project_paths.len(), 2);

        let hide_rep = batch_hide_project_agent_sessions_at(
            &paths,
            &[r"E:\code\P1".to_string(), r"E:\code\P2".to_string()],
            false,
        )
        .unwrap();
        assert_eq!(hide_rep.action, "noop");
        assert!(hide_rep.succeeded.is_empty());
        assert!(hide_rep.failed.is_empty());
        assert!(paths.jobs_dir.join("a1000001").is_dir());
        assert!(paths.jobs_dir.join("b2000002").is_dir());
        assert!(paths.jobs_dir.join("c3000003").is_dir());

        let res_rep = batch_restore_project_agent_sessions_at(
            &paths,
            &[r"E:\code\P1".to_string(), r"E:\code\P2".to_string()],
            None,
        )
        .unwrap();
        assert!(res_rep.succeeded.is_empty());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn protects_live_working_session_unless_forced() {
        let (root, paths) = make_temp_claude_env();
        write_job(&paths, "9999eeee", "正在干活", r"E:\code\ActiveRepo", "working");

        // Use current test process PID as a guaranteed-alive PID in roster.json
        // (and because force_working=false, it will be skipped and NEVER killed)
        let roster = json!({
            "workers": {
                "9999eeee": {
                    "pid": std::process::id(),
                    "sessionId": "9999eeee-0000-0000-0000-000000000000"
                }
            }
        });
        fs::write(&paths.roster_file, serde_json::to_string(&roster).unwrap()).unwrap();

        let rep = hide_agent_sessions_at(&paths, &["9999eeee".to_string()], false, false).unwrap();
        assert_eq!(rep.action, "noop");
        assert!(rep.succeeded.is_empty());
        assert_eq!(rep.skipped_working.len(), 1);
        assert_eq!(rep.skipped_working[0].id, "9999eeee");
        assert!(paths.jobs_dir.join("9999eeee").is_dir());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reconciles_orphan_vault_folder_and_prevents_overwrite_on_restore() {
        let (root, paths) = make_temp_claude_env();
        // Manually place an orphan job folder directly in vault
        let orphan_dir = paths.vault_dir.join("deadbeef");
        fs::create_dir_all(&orphan_dir).unwrap();
        fs::write(
            orphan_dir.join("state.json"),
            r#"{"state":"stopped","name":"孤儿会话","cwd":"E:\\code\\X"}"#,
        )
        .unwrap();

        let ov = inspect_agent_stealth_state_at(&paths).unwrap();
        assert_eq!(ov.hidden_count, 1);
        assert_eq!(ov.hidden_agents[0].record.id, "deadbeef");

        // Create a conflicting destination folder -> restore must refuse without clobbering
        write_job(&paths, "deadbeef", "冲突目录", r"E:\code\X", "done");
        let rep = restore_agent_sessions_at(&paths, &["deadbeef".to_string()], None).unwrap();
        assert!(rep.succeeded.is_empty());
        assert_eq!(rep.failed.len(), 1);
        assert!(paths.vault_dir.join("deadbeef").is_dir());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn smart_hide_notes_and_prune_vault() {
        let (root, paths) = make_temp_claude_env();
        let old_ts = (Utc::now() - chrono::Duration::hours(96)).to_rfc3339();
        let fresh_ts = Utc::now().to_rfc3339();

        let write_ts_job = |id: &str, name: &str, ts: &str| {
            let dir = paths.jobs_dir.join(id);
            fs::create_dir_all(&dir).unwrap();
            let state = json!({
                "id": id,
                "name": name,
                "cwd": r"E:\code\Demo",
                "state": "done",
                "updatedAt": ts,
                "createdAt": ts,
            });
            fs::write(dir.join("state.json"), state.to_string()).unwrap();
        };

        write_ts_job("old11111", "旧会话A", &old_ts);
        write_ts_job("old22222", "旧置顶B", &old_ts);
        write_ts_job("old33333", "旧保护C", &old_ts);
        write_ts_job("new44444", "新会话D", &fresh_ts);
        save_pins(&paths, &["old22222".to_string()]).unwrap();

        update_stealth_config_at(
            &paths,
            UpdateStealthConfigInput {
                pin_on_restore: None,
                auto_hide_enabled: Some(true),
                auto_hide_hours: Some(72),
                auto_hide_skip_pinned: Some(true),
                auto_hide_skip_live: Some(true),
                auto_hide_keep_per_project: Some(1),
                auto_hide_protected_stages: None,
                auto_hide_stage_policy: None,
                auto_hibernate_enabled: None,
                auto_hibernate_minutes: None,
                protected_session_ids: Some(vec!["old33333".to_string()]),
                protected_project_paths: None,
            },
        )
        .unwrap();

        let ov_note = set_session_note_at(&paths, "old11111", "核心排查备注").unwrap();
        assert_eq!(
            ov_note
                .visible_agents
                .iter()
                .find(|a| a.id == "old11111")
                .and_then(|a| a.note.as_deref()),
            Some("核心排查备注")
        );

        let preview = preview_smart_hide_stale_sessions_at(&paths, 72, true, true, 1).unwrap();
        assert_eq!(preview.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(), vec!["old11111"]);

        let rep = smart_hide_stale_sessions_at(&paths, 72, true, true, 1).unwrap();
        assert_eq!(rep.succeeded, vec!["old11111"]);
        assert!(paths.vault_dir.join("old11111").is_dir());
        assert!(paths.jobs_dir.join("old22222").is_dir()); // pinned skipped
        assert!(paths.jobs_dir.join("old33333").is_dir()); // protected skipped
        assert!(paths.jobs_dir.join("new44444").is_dir()); // fresh skipped

        // Backdate hidden_at to 40 days ago and verify vault pruning removes only old unprotected entry
        let mut manifest = load_manifest(&paths);
        if let Some(rec) = manifest.hidden.get_mut("old11111") {
            rec.hidden_at = (Utc::now() - chrono::Duration::days(40)).to_rfc3339();
        }
        save_manifest(&paths, &manifest).unwrap();

        let (pruned, ov_after) = prune_hidden_vault_at(&paths, 30).unwrap();
        assert_eq!(pruned, 1);
        assert_eq!(ov_after.hidden_count, 0);
        assert!(!paths.vault_dir.join("old11111").exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn smart_hide_respects_skip_live_keep_per_project_and_preview_parity() {
        let (root, paths) = make_temp_claude_env();
        let ts_10d = (Utc::now() - chrono::Duration::days(10)).to_rfc3339();
        let ts_5d = (Utc::now() - chrono::Duration::days(5)).to_rfc3339();
        let ts_4d = (Utc::now() - chrono::Duration::days(4)).to_rfc3339();

        let write_ts_job = |id: &str, name: &str, cwd: &str, state: &str, ts: &str| {
            let dir = paths.jobs_dir.join(id);
            fs::create_dir_all(&dir).unwrap();
            let payload = json!({
                "id": id,
                "name": name,
                "cwd": cwd,
                "state": state,
                "updatedAt": ts,
                "createdAt": ts,
            });
            fs::write(dir.join("state.json"), payload.to_string()).unwrap();
        };

        // Project Alpha: 3 stale offline sessions -> keep_per_project=1 keeps newest (a_new), hides a_mid + a_old
        write_ts_job("a1000001", "Alpha 最旧", r"E:\code\Alpha", "done", &ts_10d);
        write_ts_job("a1000002", "Alpha 次旧", r"E:\code\Alpha", "done", &ts_5d);
        write_ts_job("a1000003", "Alpha 较新", r"E:\code\Alpha", "done", &ts_4d);

        // Project Beta: 1 stale live-idle (state="done" but live PID in roster) + 1 stale offline
        write_ts_job("b2000001", "Beta 在线空闲", r"E:\code\Beta", "done", &ts_10d);
        write_ts_job("b2000002", "Beta 离线旧", r"E:\code\Beta", "done", &ts_5d);

        let roster = json!({
            "workers": {
                "b2000001": {
                    "pid": std::process::id(),
                    "sessionId": "b2000001-0000-0000-0000-000000000000"
                }
            }
        });
        fs::write(&paths.roster_file, serde_json::to_string(&roster).unwrap()).unwrap();

        // With keep_per_project = 1 and skip_live = true:
        // Alpha keeps a1000003; candidates are a1000002, a1000001.
        // Beta keeps b2000002 (newest in Beta), and skips b2000001 because skip_live = true!
        let p_keep1 = preview_smart_hide_stale_sessions_at(&paths, 72, true, true, 1).unwrap();
        let mut ids_keep1: Vec<String> = p_keep1.iter().map(|a| a.id.clone()).collect();
        ids_keep1.sort();
        assert_eq!(ids_keep1, vec!["a1000001", "a1000002"]);

        // With keep_per_project = 2 and skip_live = true:
        // Alpha keeps a1000003 + a1000002; only a1000001 is candidate.
        let p_keep2 = preview_smart_hide_stale_sessions_at(&paths, 72, true, true, 2).unwrap();
        assert_eq!(p_keep2.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(), vec!["a1000001"]);

        // With keep_per_project = 0 and skip_live = true:
        // All 3 Alpha + Beta offline b2000002 are candidates; live b2000001 is still skipped!
        let p_keep0 = preview_smart_hide_stale_sessions_at(&paths, 72, true, true, 0).unwrap();
        let mut ids_keep0: Vec<String> = p_keep0.iter().map(|a| a.id.clone()).collect();
        ids_keep0.sort();
        assert_eq!(ids_keep0, vec!["a1000001", "a1000002", "a1000003", "b2000002"]);

        // Execute with keep_per_project = 1, skip_live = true -> exact parity with preview
        let rep = smart_hide_stale_sessions_at(&paths, 72, true, true, 1).unwrap();
        let mut hidden_ids = rep.succeeded.clone();
        hidden_ids.sort();
        assert_eq!(hidden_ids, ids_keep1);
        assert!(paths.jobs_dir.join("a1000003").is_dir());
        assert!(paths.jobs_dir.join("b2000001").is_dir());
        assert!(paths.jobs_dir.join("b2000002").is_dir());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn deleted_sessions_discovery_restore_and_no_overwrite() {
        let (root, paths) = make_temp_claude_env();
        let proj_dir = paths.projects_dir.join("E--code-Alpha");
        fs::create_dir_all(&proj_dir).unwrap();
        fs::create_dir_all(proj_dir.join("subagents")).unwrap();

        // 1. Existing visible job -> must NOT show up as deleted
        write_job(&paths, "1111aaaa", "还在列表中", r"E:\code\Alpha", "done");
        fs::write(
            proj_dir.join("1111aaaa-0000-4000-8000-000000000001.jsonl"),
            r#"{"type":"user","sessionId":"1111aaaa-0000-4000-8000-000000000001","cwd":"E:\\code\\Alpha","timestamp":"2026-12-01T10:00:00Z","message":{"content":"hello"}}"#,
        )
        .unwrap();

        // 2. Deleted pinned session -> must show up first with was_pinned = true & customTitle
        let del_pinned_path = proj_dir.join("2222bbbb-0000-4000-8000-000000000002.jsonl");
        fs::write(
            &del_pinned_path,
            concat!(
                r#"{"type":"custom-title","sessionId":"2222bbbb-0000-4000-8000-000000000002","customTitle":"新租赁台账设计"}"#,
                "\n",
                r#"{"type":"user","sessionId":"2222bbbb-0000-4000-8000-000000000002","cwd":"E:\\code\\Alpha","timestamp":"2026-11-30T10:00:00Z","message":{"content":"帮我设计新租赁台账"}}"#,
                "\n",
                r#"{"type":"assistant","sessionId":"2222bbbb-0000-4000-8000-000000000002","cwd":"E:\\code\\Alpha","timestamp":"2026-11-30T12:00:00Z","message":{"content":[{"type":"text","text":"已完成台账方案设计。"}]}}"#,
                "\n"
            ),
        )
        .unwrap();
        save_pins(&paths, &["2222bbbb".to_string()]).unwrap();

        // 3. Subagent file -> must be ignored
        fs::write(
            proj_dir.join("subagents").join("agent-deadbeef.jsonl"),
            r#"{"type":"user","sessionId":"agent-deadbeef","cwd":"E:\\code\\Alpha","message":{"content":"sub"}}"#,
        )
        .unwrap();

        let deleted = list_deleted_agent_sessions_at(&paths, Some(30), None).unwrap();
        assert_eq!(deleted.len(), 1);
        assert_eq!(deleted[0].short_id, "2222bbbb");
        assert_eq!(deleted[0].name, "新租赁台账设计");
        assert!(deleted[0].was_pinned);
        assert_eq!(deleted[0].last_summary.as_deref(), Some("已完成台账方案设计。"));

        // Restore into ~/.claude/jobs/2222bbbb/
        let rep = restore_deleted_agent_sessions_at(
            &paths,
            &[del_pinned_path.to_string_lossy().to_string()],
            true,
        )
        .unwrap();
        assert_eq!(rep.restored, vec!["2222bbbb"]);
        assert!(paths.jobs_dir.join("2222bbbb").join("state.json").is_file());
        assert!(paths.jobs_dir.join("2222bbbb").join("timeline.jsonl").is_file());
        assert!(paths.jobs_dir.join("2222bbbb").join("tmp").is_dir());

        // Second restore skips existing folder without overwriting
        let rep2 = restore_deleted_agent_sessions_at(
            &paths,
            &[del_pinned_path.to_string_lossy().to_string()],
            false,
        )
        .unwrap();
        assert!(rep2.restored.is_empty());
        assert_eq!(rep2.skipped, vec!["2222bbbb"]);

        // Now no longer listed as deleted
        let deleted_after = list_deleted_agent_sessions_at(&paths, Some(30), None).unwrap();
        assert!(deleted_after.is_empty());

        // Hidden session in jobs-stealth must NOT be duplicated by restore_deleted_agent_sessions
        let hidden_jsonl = proj_dir.join("3333cccc-0000-4000-8000-000000000003.jsonl");
        fs::write(
            &hidden_jsonl,
            r#"{"type":"user","sessionId":"3333cccc-0000-4000-8000-000000000003","cwd":"E:\\code\\Alpha","timestamp":"2026-12-01T10:00:00Z","message":{"content":"hidden chat"}}"#,
        )
        .unwrap();
        fs::create_dir_all(paths.vault_dir.join("3333cccc")).unwrap();
        let rep_hidden = restore_deleted_agent_sessions_at(
            &paths,
            &[hidden_jsonl.to_string_lossy().to_string()],
            false,
        )
        .unwrap();
        assert!(rep_hidden.restored.is_empty());
        assert_eq!(rep_hidden.skipped, vec!["3333cccc"]);
        assert!(!paths.jobs_dir.join("3333cccc").exists());

        // Orphan pin pruning removes only pins absent from both jobs/ and jobs-stealth/
        save_pins(
            &paths,
            &[
                "1111aaaa".to_string(),
                "3333cccc".to_string(),
                "9999dead".to_string(),
            ],
        )
        .unwrap();
        let pruned = prune_orphan_agent_pins_at(&paths).unwrap();
        assert_eq!(pruned, 1);
        let remaining_pins = load_pins(&paths);
        assert_eq!(
            remaining_pins,
            vec!["1111aaaa".to_string(), "3333cccc".to_string()]
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn safe_tmp_cache_inspect_and_clean_preserves_state_and_live() {
        let (root, paths) = make_temp_claude_env();
        write_job(&paths, "cccc3333", "已停止任务", r"E:\code\Alpha", "done");
        let tmp_dir = paths.jobs_dir.join("cccc3333").join("tmp");
        fs::create_dir_all(&tmp_dir).unwrap();
        fs::write(tmp_dir.join("big.bin"), vec![1u8; 4096]).unwrap();

        // Live job whose tmp/ MUST be skipped
        write_job(&paths, "dddd4444", "运行中任务", r"E:\code\Alpha", "working");
        let live_tmp = paths.jobs_dir.join("dddd4444").join("tmp");
        fs::create_dir_all(&live_tmp).unwrap();
        fs::write(live_tmp.join("active.bin"), vec![2u8; 2048]).unwrap();
        let my_pid = std::process::id();
        fs::create_dir_all(paths.roster_file.parent().unwrap()).unwrap();
        fs::write(
            &paths.roster_file,
            json!({ "workers": { "dddd4444": { "pid": my_pid, "sessionId": "dddd4444-full" } } })
                .to_string(),
        )
        .unwrap();

        let stats = inspect_jobs_tmp_cache_at(&paths);
        assert_eq!(stats.total_bytes, 4096);
        assert_eq!(stats.cleanable_dir_count, 1);
        assert_eq!(stats.skipped_live_count, 1);

        let cleaned = clean_jobs_tmp_cache_at(&paths).unwrap();
        assert_eq!(cleaned.freed_bytes, 4096);
        assert_eq!(cleaned.cleaned_dir_count, 1);
        assert_eq!(cleaned.skipped_live_count, 1);
        assert!(paths.jobs_dir.join("cccc3333").join("state.json").is_file());
        assert!(tmp_dir.is_dir());
        assert!(!tmp_dir.join("big.bin").exists());
        assert!(live_tmp.join("active.bin").is_file());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn stealth_roundtrip_preserves_unknown_future_state_json_fields() {
        let (root, paths) = make_temp_claude_env();
        let job_dir = paths.jobs_dir.join("f001cafe");
        fs::create_dir_all(&job_dir).unwrap();
        let future_state = json!({
            "state": "done",
            "name": "协议兼容测试",
            "cwd": r"E:\code\Future",
            "sessionId": "f001cafe-0000-4000-8000-000000000099",
            "futureV3Field": { "nested": [1, 2, 3], "flag": true }
        });
        fs::write(
            job_dir.join("state.json"),
            serde_json::to_string_pretty(&future_state).unwrap(),
        )
        .unwrap();

        let hide_rep =
            hide_agent_sessions_at(&paths, &["f001cafe".to_string()], false, false).unwrap();
        assert_eq!(hide_rep.succeeded, vec!["f001cafe"]);
        let restore_rep =
            restore_agent_sessions_at(&paths, &["f001cafe".to_string()], Some(false)).unwrap();
        assert_eq!(restore_rep.succeeded, vec!["f001cafe"]);

        let after: Value = serde_json::from_str(
            &fs::read_to_string(paths.jobs_dir.join("f001cafe").join("state.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(after["futureV3Field"]["flag"], true);
        assert_eq!(after["futureV3Field"]["nested"][2], 3);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn unread_watermarks_respect_baseline_relight_on_rerun_and_mark_all_read() {
        let (root, paths) = make_temp_claude_env();
        // Old completed job before baseline -> must NOT be unread
        let old_dir = paths.jobs_dir.join("1111aaaa");
        fs::create_dir_all(&old_dir).unwrap();
        fs::write(
            old_dir.join("state.json"),
            json!({
                "state": "done",
                "name": "历史已完成",
                "cwd": r"E:\code\Alpha",
                "updatedAt": "2026-12-01T10:00:00Z",
                "lastTerminalAt": "2026-12-01T10:00:00Z"
            })
            .to_string(),
        )
        .unwrap();

        // Newly completed job after baseline -> MUST be unread
        let new_dir = paths.jobs_dir.join("2222bbbb");
        fs::create_dir_all(&new_dir).unwrap();
        fs::write(
            new_dir.join("state.json"),
            json!({
                "state": "done",
                "name": "刚刚完成",
                "cwd": r"E:\code\Alpha",
                "updatedAt": "2026-12-02T12:00:00Z",
                "lastTerminalAt": "2026-12-02T12:00:00Z"
            })
            .to_string(),
        )
        .unwrap();

        let baseline = "2026-12-02T10:00:00Z";
        let mut watermarks = HashMap::new();
        let mut ov = inspect_agent_stealth_state_at(&paths).unwrap();
        apply_unread_watermarks(&mut ov, baseline, &watermarks);
        assert_eq!(ov.unread_count, 1);
        assert!(ov.visible_agents.iter().any(|a| a.id == "2222bbbb" && a.is_unread));
        assert!(ov.visible_agents.iter().any(|a| a.id == "1111aaaa" && !a.is_unread));

        // Marking 2222bbbb read clears its dot
        watermarks.insert("2222bbbb".to_string(), "2026-12-02T12:05:00Z".to_string());
        apply_unread_watermarks(&mut ov, baseline, &watermarks);
        assert_eq!(ov.unread_count, 0);

        // Re-running 2222bbbb and completing again with newer lastTerminalAt re-lights its dot
        fs::write(
            new_dir.join("state.json"),
            json!({
                "state": "done",
                "name": "刚刚完成",
                "cwd": r"E:\code\Alpha",
                "updatedAt": "2026-12-02T13:00:00Z",
                "lastTerminalAt": "2026-12-02T13:00:00Z"
            })
            .to_string(),
        )
        .unwrap();
        let mut ov2 = inspect_agent_stealth_state_at(&paths).unwrap();
        apply_unread_watermarks(&mut ov2, baseline, &watermarks);
        assert_eq!(ov2.unread_count, 1);

        // Updating baseline ("mark all read") clears everything up to new baseline
        apply_unread_watermarks(&mut ov2, "2026-12-02T13:05:00Z", &watermarks);
        assert_eq!(ov2.unread_count, 0);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn native_agent_view_title_matching_and_recap_trigger_clear_unread() {
        assert!(terminal_title_matches_session_name("✳ 试算优化", "试算优化"));
        assert!(terminal_title_matches_session_name(
            "⠐ ai管理 claude skills",
            "ai管理 claude skills"
        ));
        assert!(terminal_title_matches_session_name(
            "Claude - 试算优化",
            "试算优化"
        ));
        assert!(terminal_title_matches_session_name(
            "✳ 兆丰股份 票据台账…",
            "兆丰股份 票据台账 核查分析"
        ));
        assert!(!terminal_title_matches_session_name(
            "✳ 其他项目",
            "试算优化"
        ));
        assert!(!terminal_title_matches_session_name("试算优化", "a"));

        // Creating recap.trigger with current mtime newer than completedAt clears unread
        let (root, paths) = make_temp_claude_env();
        let job_dir = paths.jobs_dir.join("84eadf19");
        fs::create_dir_all(&job_dir).unwrap();
        fs::write(
            job_dir.join("state.json"),
            json!({
                "state": "done",
                "name": "试算优化",
                "cwd": r"E:\code\试算TB优化",
                "updatedAt": "2026-12-02T11:00:00Z",
                "lastTerminalAt": "2026-12-02T11:00:00Z"
            })
            .to_string(),
        )
        .unwrap();
        let baseline = "2026-12-02T10:00:00Z";
        let watermarks = HashMap::new();
        let mut ov = inspect_agent_stealth_state_at(&paths).unwrap();
        apply_unread_watermarks(&mut ov, baseline, &watermarks);
        assert_eq!(ov.unread_count, 1);

        fs::write(job_dir.join("recap.trigger"), b"").unwrap();
        let mut ov2 = inspect_agent_stealth_state_at(&paths).unwrap();
        apply_unread_watermarks(&mut ov2, baseline, &watermarks);
        assert_eq!(ov2.unread_count, 0);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn idle_hibernate_candidates_never_touch_working_blocked_protected_or_fresh_sessions() {
        let now = parse_rfc3339_ms(Some("2026-12-02T14:00:00Z")).unwrap();
        let make = |id: &str, state: &str, is_live: bool, is_protected: bool, ts: &str| AgentSessionEntry {
            id: id.to_string(),
            session_id: None,
            name: Some(id.to_string()),
            note: None,
            cwd: Some(r"E:\code\Demo".to_string()),
            state: state.to_string(),
            tempo: None,
            detail: None,
            updated_at: Some(ts.to_string()),
            created_at: Some(ts.to_string()),
            completed_at: Some(ts.to_string()),
            native_recap_at_ms: None,
            is_unread: false,
            is_live,
            live_pids: if is_live { vec![1234] } else { vec![] },
            is_pinned: false,
            is_protected_session: is_protected,
            is_protected_by_project: false,
            is_protected,
            fork_parent_session_id: None,
        };

        let agents = vec![
            make("done_old", "done", true, false, "2026-12-02T13:10:00Z"),      // 50m old -> eligible
            make("failed_old", "failed", true, false, "2026-12-02T13:00:00Z"),  // 60m old -> eligible
            make("done_fresh", "done", true, false, "2026-12-02T13:50:00Z"),    // 10m old -> skip for 30m, eligible for 0m
            make("working_old", "working", true, false, "2026-12-02T12:00:00Z"),// NEVER
            make("blocked_old", "blocked", true, false, "2026-12-02T12:00:00Z"),// NEVER
            make("protected_old", "done", true, true, "2026-12-02T12:00:00Z"),  // NEVER
            make("offline_old", "done", false, false, "2026-12-02T12:00:00Z"),  // already stopped
        ];

        let auto_ids: Vec<&str> = select_idle_hibernate_candidates(&agents, 30, now)
            .into_iter()
            .map(|a| a.id.as_str())
            .collect();
        // Protected completed sessions ARE eligible to hibernate (protection only blocks hiding, not RAM release)
        assert_eq!(auto_ids, vec!["done_old", "failed_old", "protected_old"]);

        let manual_ids: Vec<&str> = select_idle_hibernate_candidates(&agents, 0, now)
            .into_iter()
            .map(|a| a.id.as_str())
            .collect();
        assert_eq!(
            manual_ids,
            vec!["done_old", "failed_old", "done_fresh", "protected_old"]
        );
    }

    #[test]
    fn timeline_done_entry_ignores_detach_updated_at_drift_and_prompt_echo() {
        let (root, paths) = make_temp_claude_env();
        let job_dir = paths.jobs_dir.join("2b3add37");
        fs::create_dir_all(&job_dir).unwrap();
        // state.json has NO lastTerminalAt and its updatedAt drifted later after user detached!
        fs::write(
            job_dir.join("state.json"),
            json!({
                "state": "done",
                "name": "ai管理 claude skills",
                "cwd": r"E:\code\AI项目管理器",
                "updatedAt": "2026-12-02T15:28:15.000Z"
            })
            .to_string(),
        )
        .unwrap();
        // timeline.jsonl shows true completion at 15:26:13Z followed by a prompt echo still in "done" at 15:28:08Z
        fs::write(
            job_dir.join("timeline.jsonl"),
            concat!(
                r#"{"at":"2026-12-02T15:20:00.000Z","state":"working","detail":"running"}"#, "\n",
                r#"{"at":"2026-12-02T15:26:13.030Z","state":"done","detail":"finished"}"#, "\n",
                r#"{"at":"2026-12-02T15:28:08.423Z","state":"done","detail":"user follow-up echo"}"#, "\n"
            ),
        )
        .unwrap();

        let baseline = "2026-12-02T14:00:00Z";
        let mut watermarks = HashMap::new();
        // User viewed at 15:27:48Z (after true done 15:26:13Z, BEFORE updatedAt drift & echo!)
        watermarks.insert("2b3add37".to_string(), "2026-12-02T15:27:48.794Z".to_string());

        let mut ov = inspect_agent_stealth_state_at(&paths).unwrap();
        apply_unread_watermarks(&mut ov, baseline, &watermarks);
        assert_eq!(ov.unread_count, 0, "housekeeping updatedAt drift / prompt echo must NOT re-light red dot");

        // Now a genuine new working -> done turn finishes at 15:35:00Z -> MUST re-light red dot!
        fs::write(
            job_dir.join("timeline.jsonl"),
            concat!(
                r#"{"at":"2026-12-02T15:26:13.030Z","state":"done","detail":"finished"}"#, "\n",
                r#"{"at":"2026-12-02T15:30:00.000Z","state":"working","detail":"next turn"}"#, "\n",
                r#"{"at":"2026-12-02T15:35:00.000Z","state":"done","detail":"next turn finished"}"#, "\n"
            ),
        )
        .unwrap();
        let mut ov2 = inspect_agent_stealth_state_at(&paths).unwrap();
        apply_unread_watermarks(&mut ov2, baseline, &watermarks);
        assert_eq!(ov2.unread_count, 1, "genuine new working->done turn must re-light red dot");

        // Regression for P0 #1: >16KB CJK timeline where SeekFrom::End(-16384) splits a 3-byte UTF-8 char
        let mut big_tl = String::new();
        let cjk_pad = "中文测试内容用于制造跨字节截断边界";
        for i in 0..420 {
            big_tl.push_str(&format!(
                r#"{{"at":"2026-12-02T15:00:{:02}.000Z","state":"working","detail":"{cjk_pad} #{i}"}}"#,
                i % 60
            ));
            big_tl.push('\n');
        }
        big_tl.push_str(
            r#"{"at":"2026-12-02T15:26:13.030Z","state":"done","detail":"完成"}"#,
        );
        big_tl.push('\n');
        assert!(big_tl.len() > 20 * 1024);
        // Verify at multiple byte offsets (len, len+1, len+2) so at least one lands mid-UTF-8 char
        for pad in ["", "a", "ab"] {
            let mut variant = pad.to_string();
            variant.push_str(&big_tl);
            fs::write(job_dir.join("timeline.jsonl"), &variant).unwrap();
            assert_eq!(
                read_timeline_done_entered_at(&job_dir).as_deref(),
                Some("2026-12-02T15:26:13.030Z"),
                "must survive mid-UTF-8-char seek at pad={pad:?}"
            );
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn smart_hide_respects_project_lifecycle_stage_keep_recent_and_skip_all() {
        let (root, paths) = make_temp_claude_env();
        let old_ts1 = "2026-01-01T10:00:00Z";
        let old_ts2 = "2026-01-02T10:00:00Z";
        let make = |id: &str, cwd: &str, ts: &str| AgentSessionEntry {
            id: id.to_string(),
            session_id: None,
            name: Some(id.to_string()),
            note: None,
            cwd: Some(cwd.to_string()),
            state: "done".to_string(),
            tempo: None,
            detail: None,
            updated_at: Some(ts.to_string()),
            created_at: Some(ts.to_string()),
            completed_at: Some(ts.to_string()),
            native_recap_at_ms: None,
            is_unread: false,
            is_live: false,
            live_pids: vec![],
            is_pinned: false,
            is_protected_session: false,
            is_protected_by_project: false,
            is_protected: false,
            fork_parent_session_id: None,
        };

        let agents = vec![
            make("act_old", r"E:\code\ActiveProj", old_ts1),
            make("act_newer", r"E:\code\ActiveProj", old_ts2),
            make("standby_only", r"E:\code\StandbyProj", old_ts2),
            make("unmanaged_only", r"E:\code\RandomTmp", old_ts2),
        ];

        let mut stages = HashMap::new();
        stages.insert(path_key(r"E:\code\ActiveProj"), "active".to_string());
        stages.insert(path_key(r"E:\code\StandbyProj"), "standby".to_string());
        let protected = vec!["active".to_string()];

        // Mode A (`keep_recent`, keep=1): active project keeps newest 1 (act_newer) & hides excess (act_old);
        // non-protected standby & unmanaged projects clear completely to 0!
        let keep_recent_ids: Vec<String> = select_smart_hide_candidates_with_stages(
            &paths,
            &agents,
            24,
            true,
            true,
            1,
            &stages,
            &protected,
            "keep_recent",
        )
        .into_iter()
        .map(|a| a.id)
        .collect();
        assert_eq!(keep_recent_ids, vec!["act_old", "standby_only", "unmanaged_only"]);

        // Mode B (`skip_all`): active project skips 100%; standby & unmanaged still clear to 0!
        let skip_all_ids: Vec<String> = select_smart_hide_candidates_with_stages(
            &paths,
            &agents,
            24,
            true,
            true,
            1,
            &stages,
            &protected,
            "skip_all",
        )
        .into_iter()
        .map(|a| a.id)
        .collect();
        assert_eq!(skip_all_ids, vec!["standby_only", "unmanaged_only"]);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn p1_04_process_identity_blocks_reused_pid_and_verifies_claude_runtime() {
        struct FakeProc {
            procs: HashMap<u32, ProcessIdentity>,
            terminated: Mutex<Vec<ProcessIdentity>>,
        }
        impl ProcessControl for FakeProc {
            fn inspect_process(&self, pid: u32) -> Option<ProcessIdentity> {
                self.procs.get(&pid).cloned()
            }
            fn terminate_verified(
                &self,
                expected: &ProcessIdentity,
                _timeout: Duration,
            ) -> Result<(), String> {
                self.terminated.lock().unwrap().push(expected.clone());
                Ok(())
            }
        }

        let mut procs = HashMap::new();
        // PID 1001: reused by unrelated desktop app (notepad.exe)
        procs.insert(
            1001,
            ProcessIdentity {
                pid: 1001,
                created_at_ms: 1_700_000_000_000,
                image_name: "notepad.exe".into(),
            },
        );
        // PID 1002: same runtime image (node.exe), but started much later than session record (reused PID)
        procs.insert(
            1002,
            ProcessIdentity {
                pid: 1002,
                created_at_ms: 1_700_000_500_000,
                image_name: "node.exe".into(),
            },
        );
        // PID 1003: genuine matching claude.exe within start-time tolerance
        procs.insert(
            1003,
            ProcessIdentity {
                pid: 1003,
                created_at_ms: 1_700_000_000_200,
                image_name: "claude.exe".into(),
            },
        );
        // PID 1004: node.exe with no timestamp evidence at all -> must NOT be terminated
        procs.insert(
            1004,
            ProcessIdentity {
                pid: 1004,
                created_at_ms: 1_700_000_002_000,
                image_name: "node.exe".into(),
            },
        );

        let fake = FakeProc {
            procs,
            terminated: Mutex::new(Vec::new()),
        };
        let (root, paths) = make_temp_claude_env();
        fs::write(&paths.roster_file, r#"{"workers":{"abc12345":{"pid":1002,"sessionId":"session-a"}}}"#).unwrap();
        let current = collect_live_pid_evidence(&paths, "abc12345", Some("session-a"));
        let err = terminate_verified_pids_with(&fake, &[1002], &current, Some(1_700_000_000_000), Duration::ZERO);
        assert!(err.unwrap_err().contains("无法确认归属"));
        let session_file = paths.sessions_dir.join("1002.json");
        fs::write(&session_file, r#"{"pid":1002,"sessionId":"other","startedAt":1700000500000}"#).unwrap();
        assert!(!collect_live_pid_evidence(&paths, "abc12345", Some("session-a")).contains_key(&1002));
        fs::write(&session_file, r#"{"pid":1002,"sessionId":"session-a","startedAt":1700000500000}"#).unwrap();
        assert!(collect_live_pid_evidence(&paths, "abc12345", Some("session-a")).contains_key(&1002));
        fs::write(&paths.roster_file, r#"{"workers":{"other":{"pid":1002,"startedAt":1700000500000}}}"#).unwrap();
        assert!(!collect_live_pid_evidence(&paths, "abc12345", Some("session-a")).contains_key(&1002));
        fs::remove_dir_all(root).unwrap();

        let evidence = [1001, 1002, 1003].into_iter()
            .map(|pid| (pid, PidOwnershipEvidence { started_at_ms: 1_700_000_000_000 }))
            .collect();

        let err_non_claude =
            terminate_verified_pids_with(&fake, &[1001], &evidence, None, Duration::from_millis(50));
        assert!(err_non_claude.is_err());
        assert!(err_non_claude.unwrap_err().contains("notepad.exe"));

        let err_reused_time =
            terminate_verified_pids_with(&fake, &[1002], &evidence, None, Duration::from_millis(50));
        assert!(err_reused_time.is_err());
        assert!(err_reused_time.unwrap_err().contains("疑似 PID 复用"));

        let err_no_ev =
            terminate_verified_pids_with(&fake, &[1004], &evidence, None, Duration::from_millis(50));
        assert!(err_no_ev.is_err());
        let unreadable = terminate_verified_pids_with(&fake, &[1005], &evidence, None, Duration::ZERO);
        assert!(unreadable.unwrap_err().contains("无法读取进程身份"));
        assert!(fake.terminated.lock().unwrap().is_empty());

        let ok_res =
            terminate_verified_pids_with(&fake, &[1003], &evidence, None, Duration::from_millis(50));
        assert!(ok_res.is_ok());
        let killed = fake.terminated.lock().unwrap();
        assert_eq!(killed.len(), 1);
        assert_eq!(killed[0].pid, 1003);
        assert_eq!(killed[0].image_name, "claude.exe");
    }

    #[test]
    fn p1_05_read_only_inspect_never_overwrites_missing_or_corrupt_manifest() {
        let (root, paths) = make_temp_claude_env();

        // 1. Orphan vault folder with NO manifest.json: read-only inspect returns in-memory view
        //    and MUST NOT create manifest.json on disk.
        let orphan_dir = paths.vault_dir.join("dead1234");
        fs::create_dir_all(&orphan_dir).unwrap();
        fs::write(
            orphan_dir.join("state.json"),
            r#"{"state":"stopped","name":"孤儿只读","cwd":"E:\\code\\Ro"}"#,
        )
        .unwrap();
        let ov = inspect_agent_stealth_state_at(&paths).unwrap();
        assert_eq!(ov.hidden_count, 1);
        assert!(
            !paths.manifest_file.exists(),
            "read-only inspect must never create manifest.json on disk"
        );

        // 2. Corrupted manifest.json with orphan folder: inspect AND mutations must return Err
        //    and preserve the corrupted manifest byte-for-byte without resetting flags/notes/protections.
        let corrupt = "{corrupt-manifest-bytes";
        fs::write(&paths.manifest_file, corrupt).unwrap();
        assert!(inspect_agent_stealth_state_at(&paths).is_err());
        assert_eq!(fs::read_to_string(&paths.manifest_file).unwrap(), corrupt);

        write_job(&paths, "cafe5678", "可见任务", r"E:\code\Ro", "done");
        assert!(hide_agent_sessions_at(&paths, &["cafe5678".into()], false, false).is_err());
        assert_eq!(
            fs::read_to_string(&paths.manifest_file).unwrap(),
            corrupt,
            "mutating hide must never overwrite corrupted manifest.json with empty defaults"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
