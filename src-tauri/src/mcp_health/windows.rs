use super::{package, probe::Results};
use std::{
    ffi::OsString,
    fs,
    mem::size_of,
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::PathBuf,
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::{HANDLE, WAIT_OBJECT_0},
    Security::{GetTokenInformation, TokenLinkedToken, TOKEN_LINKED_TOKEN, TOKEN_QUERY},
    Storage::Packaging::Appx::{GetPackagePathByFullName, GetPackagesByPackageFamily},
    System::{JobObjects::*, Threading::*},
    UI::Shell::IsUserAnAdmin,
};

// Read the current user's registered package, not the newest-looking directory on disk.
// During an upgrade zero or multiple matches are possible; wait for an unambiguous one.
pub(super) fn installed_root() -> Option<PathBuf> {
    let family = windows_sys::w!("OpenAI.Codex_2p2nqsd0c76g0");
    let mut names = [null_mut(); 2];
    let mut buf = [0u16; 1024];
    let mut count = names.len() as u32;
    let mut len = buf.len() as u32;
    let mut path = [0u16; 1024];
    let mut size = path.len() as u32;
    // SAFETY: names points into buf and both buffers outlive the second call.
    unsafe {
        if GetPackagesByPackageFamily(
            family,
            &mut count,
            names.as_mut_ptr(),
            &mut len,
            buf.as_mut_ptr(),
        ) != 0
            || count != 1
            || GetPackagePathByFullName(names[0], &mut size, path.as_mut_ptr()) != 0
        {
            return None;
        }
    }
    let end = path.iter().position(|c| *c == 0)?;
    let root = PathBuf::from(OsString::from_wide(&path[..end]));
    (package(&root)
        && root
            .join("app/resources/cua_node/bin/node_repl.exe")
            .is_file())
    .then_some(root)
}

pub(super) fn elevated() -> bool {
    unsafe { IsUserAnAdmin() != 0 }
}

// Do not execute user-configured MCP commands under the desktop application's elevated token.
// Launch only our adjacent CLI, with the normal token. No command or secret crosses the IPC.
pub(super) fn user_probe() -> Result<Results, String> {
    let exe = std::env::current_exe()
        .map_err(|_| "无法定位 aipm")?
        .with_file_name("aipm.exe");
    let id = uuid::Uuid::new_v4();
    let file = super::probe::reply_file(id);
    let app: Vec<_> = exe.as_os_str().encode_wide().chain([0]).collect();
    let mut args: Vec<_> = format!("aipm.exe doctor --probe-mcp --json --mcp-probe-id {id}")
        .encode_utf16()
        .chain([0])
        .collect();
    let err = "无法以普通用户身份启动测试，请在普通终端运行 aipm doctor --probe-mcp --json";
    // SAFETY: each successful handle-producing call transfers ownership once to OwnedHandle.
    let process = unsafe {
        let mut raw = null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw) == 0 {
            return Err(err.into());
        }
        let token = OwnedHandle::from_raw_handle(raw);
        let mut linked = TOKEN_LINKED_TOKEN::default();
        let mut size = 0;
        if GetTokenInformation(
            token.as_raw_handle(),
            TokenLinkedToken,
            (&mut linked as *mut TOKEN_LINKED_TOKEN).cast(),
            size_of::<TOKEN_LINKED_TOKEN>() as u32,
            &mut size,
        ) == 0
        {
            return Err(err.into());
        }
        let limited = OwnedHandle::from_raw_handle(linked.LinkedToken);
        let si = STARTUPINFOW {
            cb: size_of::<STARTUPINFOW>() as u32,
            ..Default::default()
        };
        let mut pi = PROCESS_INFORMATION::default();
        if CreateProcessWithTokenW(
            limited.as_raw_handle(),
            0,
            app.as_ptr(),
            args.as_mut_ptr(),
            CREATE_NO_WINDOW,
            null(),
            null(),
            &si,
            &mut pi,
        ) == 0
        {
            return Err(err.into());
        }
        drop(OwnedHandle::from_raw_handle(pi.hThread));
        OwnedHandle::from_raw_handle(pi.hProcess)
    };
    if unsafe { WaitForSingleObject(process.as_raw_handle(), 120_000) } != WAIT_OBJECT_0 {
        unsafe {
            TerminateProcess(process.as_raw_handle(), 1);
        }
        return Err("连接测试超时，请分批检查服务".into());
    }
    let result = fs::read(&file)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .ok_or_else(|| err.to_string());
    let _ = fs::remove_file(file);
    result
}

// A launcher can spawn another process that also holds the stdio handles.
pub(super) fn job(child: &std::process::Child) -> Option<OwnedHandle> {
    unsafe {
        let raw: HANDLE = CreateJobObjectW(null(), null());
        if raw.is_null() {
            return None;
        }
        let handle = OwnedHandle::from_raw_handle(raw);
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) == 0
            || AssignProcessToJobObject(raw, child.as_raw_handle()) == 0
        {
            return None;
        }
        Some(handle)
    }
}
