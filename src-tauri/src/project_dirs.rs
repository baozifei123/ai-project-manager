//! Project discovery is read-only. Only explicit, revalidated cleanup may recycle a directory.
use crate::{
    db::Database,
    models::{path_key, LifecycleStage, Priority, ProjectRecord},
    scanner::resolve_git_dirs,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Worktree {
    pub main_path: String,
    pub path: String,
    pub branch: String,
}

fn display(path: &Path) -> String {
    #[cfg(windows)]
    return crate::codex::strip_win_verbatim(&path.to_string_lossy());
    #[cfg(not(windows))]
    path.to_string_lossy().into_owned()
}

fn backlink(admin: &Path) -> Option<PathBuf> {
    let raw = fs::read_to_string(admin.join("gitdir")).ok()?;
    let dot = admin.join(raw.trim()).canonicalize().ok()?;
    (dot.file_name()? == ".git").then_some(dot)
}

// Require both directions of the registration. A submodule can also have a .git file.
fn linked(path: &Path) -> Option<Worktree> {
    let dot = path.join(".git");
    if !dot.is_file() {
        return None;
    }
    let (admin, common) = resolve_git_dirs(path)?;
    let admin = admin.canonicalize().ok()?;
    let common = common.canonicalize().ok()?;
    if common.file_name()? != ".git"
        || admin.parent()? != common.join("worktrees")
        || backlink(&admin)? != dot.canonicalize().ok()?
    {
        return None;
    }
    let head = fs::read_to_string(admin.join("HEAD")).ok()?;
    let branch = head
        .trim()
        .strip_prefix("ref: refs/heads/")
        .map(str::to_owned)
        .unwrap_or_else(|| head.trim().chars().take(10).collect());
    Some(Worktree {
        main_path: display(common.parent()?),
        path: display(path),
        branch,
    })
}

pub(crate) fn linked_to(main: &Path) -> Vec<Worktree> {
    let Ok(entries) = fs::read_dir(main.join(".git/worktrees")) else {
        return vec![];
    };
    let Ok(root) = main.canonicalize() else {
        return vec![];
    };
    let mut rows: Vec<_> = entries
        .flatten()
        .filter_map(|e| {
            let dot = backlink(&e.path())?;
            let row = linked(dot.parent()?)?;
            (path_key(&row.main_path) == path_key(&display(&root))).then_some(row)
        })
        .collect();
    rows.sort_by(|a, b| a.path.cmp(&b.path));
    rows.dedup_by(|a, b| a.path == b.path);
    rows
}

fn plain_dir(path: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    meta.is_dir() && !meta.is_symlink()
}

fn cache_name(name: &str) -> bool {
    matches!(
        name,
        "node_modules" | ".vite" | ".vite-temp" | "__pycache__" | ".pytest_cache"
    )
}

// Empty folders, files (including hidden ones), links and incomplete reads are never evidence.
fn caches(path: &Path) -> Option<Vec<String>> {
    if !plain_dir(path) {
        return None;
    }
    let mut names = vec![];
    for entry in fs::read_dir(path).ok()? {
        let entry = entry.ok()?;
        let name = entry.file_name().into_string().ok()?;
        if !cache_name(&name)
            || !plain_dir(&entry.path())
            || entry.path().join(".git").try_exists().unwrap_or(true)
        {
            return None;
        }
        names.push(name);
    }
    names.sort();
    (!names.is_empty()).then_some(names)
}

pub(crate) fn skip_discovery(path: &Path) -> bool {
    linked(path).is_some()
        || (!path.join(".git").exists()
            && (path
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(cache_name)
                || caches(path).is_some()))
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Residue {
    pub project_id: Option<String>,
    pub path: String,
    pub entries: Vec<String>,
    pub main_path: Option<String>,
    pub protected_reason: Option<String>,
    pub recycle_blocked: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryReport {
    pub residues: Vec<Residue>,
    pub worktrees: Vec<Worktree>,
    pub unavailable_roots: Vec<String>,
}

fn protected(db: &Database, p: &ProjectRecord) -> Result<Option<String>, String> {
    if p.is_manual
        || !matches!(p.stage, LifecycleStage::Inbox)
        || p.is_pinned
        || p.is_hidden
        || !matches!(p.priority, Priority::Medium)
        || p.display_name.is_some()
        || p.group_name.is_some()
        || !p.tags.is_empty()
        || !p.current_focus.is_empty()
        || !p.custom_commands.is_empty()
        || p.companion_cli.is_some()
        || p.preferred_ai_engine.is_some()
        || p.value_tier.is_some()
        || p.last_reviewed_at.is_some()
        || p.last_init_checked_at.is_some()
        || p.sort_order.is_some()
        || p.skip_github_check
        || p.skip_review_check
        || p.skip_version_check
    {
        return Ok(Some("已手动纳管或设置过项目属性".into()));
    }
    if !db.list_change_items(&p.id)?.is_empty() || !db.list_progress_entries(&p.id)?.is_empty() {
        return Ok(Some("有待改记录或进展日志".into()));
    }
    Ok(None)
}

fn session_paths(db: &Database) -> Result<Vec<String>, String> {
    let home = db.get_settings()?.t3code_home_path;
    let home = home.trim();
    let overview = crate::t3code::get_t3_overview((!home.is_empty()).then_some(home), &[])?;
    let mut paths = Vec::new();
    for t in overview.threads {
        if t.is_running || !t.is_archived {
            paths.push(path_key(&t.workspace_root));
            if let Some(wt) = t.worktree_path {
                paths.push(path_key(&wt));
            }
        }
    }
    for session in crate::codex::list_codex_sessions(false)? {
        if let Some(cwd) = session.cwd {
            paths.push(path_key(&crate::codex::strip_win_verbatim(&cwd)));
        }
    }
    Ok(paths)
}

fn inside(key: &str, parent: &str) -> bool {
    key == parent
        || key
            .strip_prefix(parent)
            .is_some_and(|tail| tail.starts_with('\\'))
}

fn safe_location(path: &Path) -> bool {
    let Some(parent) = path.parent() else {
        return false;
    };
    if !path.is_absolute()
        || !plain_dir(parent)
        || path
            .file_name()
            .and_then(|s| s.to_str())
            .is_none_or(|name| name.starts_with('.') || cache_name(name))
    {
        return false;
    }
    #[cfg(windows)]
    if !matches!(path.components().next(),Some(std::path::Component::Prefix(p)) if matches!(p.kind(),std::path::Prefix::Disk(_)))
    {
        return false;
    }
    path.canonicalize()
        .is_ok_and(|p| path_key(&display(&p)) == path_key(&display(path)))
        && !parent
            .ancestors()
            .any(|a| a.join(".git").try_exists().unwrap_or(true))
}

pub fn inspect(db: &Database) -> Result<DirectoryReport, String> {
    inspect_with(db, session_paths)
}

fn inspect_with(
    db: &Database,
    load_sessions: impl FnOnce(&Database) -> Result<Vec<String>, String>,
) -> Result<DirectoryReport, String> {
    let projects = db.list_projects()?;
    let roots = db.list_scan_roots()?;
    let ignored = db.list_ignored_directories()?;
    let mut paths = BTreeMap::new();
    let mut worktrees = BTreeMap::new();
    let mut unavailable_roots = Vec::new();
    for project in &projects {
        let path = Path::new(&project.path);
        paths.insert(
            path_key(&project.path),
            (path.to_path_buf(), Some(project), false),
        );
        for row in linked_to(path) {
            worktrees.insert(path_key(&row.path), row);
        }
    }
    for root in roots.iter().filter(|r| r.enabled) {
        let Ok(entries) = fs::read_dir(&root.path) else {
            unavailable_roots.push(root.path.clone());
            continue;
        };
        for entry in entries {
            let Ok(entry) = entry else {
                unavailable_roots.push(root.path.clone());
                break;
            };
            let path = entry.path();
            if !path.is_dir() || entry.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            let key = path_key(&display(&path));
            if ignored.iter().any(|i| path_key(&i.path) == key) {
                continue;
            }
            paths.entry(key).or_insert((path, None, false)).2 = true;
        }
    }

    let mut residues = Vec::new();
    let sessions = std::cell::LazyCell::new(|| load_sessions(db));
    for (key, (path, managed, in_root)) in paths {
        let tree = linked(&path);
        let main_path = tree.as_ref().map(|t| t.main_path.clone());
        let (entries, mut recycle_blocked) = if let Some(tree) = tree {
            worktrees.insert(key.clone(), tree);
            if managed.is_none() {
                continue;
            }
            (vec![], Some("工作树由 Git 管理，只可移出独立条目".into()))
        } else if let Some(names) = caches(&path) {
            let reason = if !cfg!(windows)
                || !in_root
                || !safe_location(&path)
                || roots.iter().any(|r| inside(&path_key(&r.path), &key))
                || projects
                    .iter()
                    .any(|p| path_key(&p.path) != key && inside(&path_key(&p.path), &key))
            {
                Some("仅支持启用的扫描根目录下、无嵌套项目或仓库的普通目录".into())
            } else {
                None
            };
            (names, reason)
        } else {
            continue;
        };
        let mut protected_reason = managed.map(|p| protected(db, p)).transpose()?.flatten();
        if protected_reason.is_none() && recycle_blocked.is_none() {
            match &*sessions {
                Err(_) => recycle_blocked = Some("无法核实关联会话".into()),
                Ok(paths) if paths.iter().any(|s| inside(s, &key)) => {
                    protected_reason = Some("关联了未归档的 T3 或 Codex 会话".into())
                }
                _ => {}
            }
        }
        residues.push(Residue {
            project_id: managed.map(|p| p.id.clone()),
            path: display(&path),
            entries,
            main_path,
            protected_reason,
            recycle_blocked,
        });
    }
    Ok(DirectoryReport {
        residues,
        worktrees: worktrees.into_values().collect(),
        unavailable_roots,
    })
}

pub(crate) fn clean(db: &Database, preview: Residue, recycle: bool) -> Result<(), String> {
    let project = match &preview.project_id {
        Some(id) => Some(db.get_project(id)?.ok_or("项目已移出，请重新检测")?),
        None if !recycle => return Err("目录尚未纳管".into()),
        None => None,
    };
    // The UI supplies only a snapshot. Rebuild it from the configured roots and the database.
    let fresh = inspect(db)?
        .residues
        .into_iter()
        .find(|r| r == &preview)
        .ok_or("目录或项目已变化，请重新检测")?;
    if let Some(reason) = fresh.protected_reason {
        return Err(reason);
    }
    if recycle {
        if let Some(reason) = fresh.recycle_blocked {
            return Err(reason);
        }
        let path = Path::new(&fresh.path);
        if !safe_location(path) || caches(path).as_ref() != Some(&fresh.entries) {
            return Err("目录内容已变化，已取消清理".into());
        }
        recycle_directory(path)?;
    }
    if let Some(p) = project {
        db.ignore_checked(&p.id, Some("历史项目清理".into()), Some(&p))
            .map_err(|err| {
                if recycle {
                    format!("目录已移入回收站，项目记录仍保留。{err}")
                } else {
                    err
                }
            })?;
    }
    Ok(())
}

#[cfg(not(windows))]
fn recycle_directory(_: &Path) -> Result<(), String> {
    Err("仅 Windows 支持回收站清理".into())
}

#[cfg(windows)]
fn recycle_directory(path: &Path) -> Result<(), String> {
    use windows::{
        core::HSTRING,
        Win32::{System::Com::*, UI::Shell::*},
    };
    // IFileOperation requires an STA. Never fall back to a permanent delete.
    let name = HSTRING::from(path.as_os_str());
    std::thread::spawn(move || unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        let result = (|| -> windows::core::Result<bool> {
            let op: IFileOperation = CoCreateInstance(&FileOperation, None, CLSCTX_INPROC_SERVER)?;
            let item: IShellItem = SHCreateItemFromParsingName(&name, None)?;
            op.SetOperationFlags(
                FOFX_RECYCLEONDELETE
                    | FOFX_ADDUNDORECORD
                    | FOF_SILENT
                    | FOF_NOERRORUI
                    | FOF_NOCONFIRMATION,
            )?;
            op.DeleteItem(&item, None)?;
            op.PerformOperations()?;
            Ok(!op.GetAnyOperationsAborted()?.as_bool())
        })();
        CoUninitialize();
        result
    })
    .join()
    .map_err(|_| "回收站线程异常")?
    .map_err(|e| format!("移入回收站失败 {e}"))
    .and_then(|ok| {
        if ok && !path.try_exists().unwrap_or(true) {
            Ok(())
        } else {
            Err("目录未移入回收站，已保留项目".into())
        }
    })
}

#[cfg(test)]
mod tests;
