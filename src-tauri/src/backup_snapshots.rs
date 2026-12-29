use crate::{db::Database, models::BackupPayload};
use chrono::{Local, NaiveDate, NaiveDateTime};
use serde::Serialize;
use std::{
    fs,
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;

pub const DEFAULT_KEEP: usize = 14;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupSnapshot {
    pub filename: String,
    pub path: String,
    pub kind: &'static str,
    pub created_at: String,
    pub size_bytes: u64,
    pub project_count: usize,
    pub change_item_count: usize,
    pub progress_count: usize,
}

fn dir(path: &Path) -> Result<PathBuf, String> {
    let root = path.parent().ok_or("数据库目录无效")?.join("backups");
    if root.is_symlink() {
        return Err("快照目录不能是符号链接".into());
    }
    Ok(root)
}

fn kind(name: &str) -> Option<&'static str> {
    let stem = name.strip_suffix(".json")?;
    if let Some(date) = stem.strip_prefix("auto-") {
        let parsed = NaiveDate::parse_from_str(date, "%Y-%m-%d").ok()?;
        return (parsed.format("%Y-%m-%d").to_string() == date).then_some("auto");
    }
    let date = stem.strip_prefix("manual-")?;
    let parsed = NaiveDateTime::parse_from_str(date, "%Y-%m-%d-%H%M%S").ok()?;
    (parsed.format("%Y-%m-%d-%H%M%S").to_string() == date).then_some("manual")
}

fn info(path: &Path, payload: &BackupPayload) -> Result<BackupSnapshot, String> {
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("快照名无效")?;
    Ok(BackupSnapshot {
        filename: name.into(),
        path: path.to_string_lossy().into_owned(),
        kind: kind(name).ok_or("快照名无效")?,
        created_at: payload.exported_at.clone(),
        size_bytes: path.metadata().map_err(|e| e.to_string())?.len(),
        project_count: payload.projects.len(),
        change_item_count: payload.change_items.len(),
        progress_count: payload.progress_entries.len(),
    })
}

fn read(path: &Path, name: &str) -> Result<(BackupSnapshot, BackupPayload), String> {
    kind(name).ok_or("快照名无效")?;
    let file = dir(path)?.join(name);
    if !file
        .symlink_metadata()
        .map_err(|e| e.to_string())?
        .is_file()
    {
        return Err("快照必须是普通文件".into());
    }
    let payload: BackupPayload =
        serde_json::from_slice(&fs::read(&file).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    payload.validate()?;
    Ok((info(&file, &payload)?, payload))
}

pub fn inspect_snapshot(path: &Path, name: &str) -> Result<BackupSnapshot, String> {
    read(path, name).map(|(meta, _)| meta)
}

fn files(root: &Path) -> Result<Vec<String>, String> {
    let mut result = vec![];
    if !root.try_exists().map_err(|e| e.to_string())? {
        return Ok(result);
    }
    for entry in fs::read_dir(root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if kind(&name).is_some() && entry.file_type().map_err(|e| e.to_string())?.is_file() {
            result.push(name);
        }
    }
    Ok(result)
}

pub fn list_backup_snapshots(path: &Path) -> Result<Vec<BackupSnapshot>, String> {
    let mut list = Vec::new();
    for name in files(&dir(path)?)? {
        match inspect_snapshot(path, &name) {
            Ok(meta) => list.push(meta),
            Err(error) => eprintln!("无法读取快照 {name}：{error}"),
        }
    }
    list.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then(b.filename.cmp(&a.filename))
    });
    Ok(list)
}

fn write(root: &Path, name: &str, data: &BackupPayload) -> Result<Option<BackupSnapshot>, String> {
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let file = root.join(name);
    let mut tmp = NamedTempFile::new_in(root).map_err(|e| e.to_string())?;
    serde_json::to_writer(&mut tmp, data).map_err(|e| e.to_string())?;
    tmp.as_file().sync_all().map_err(|e| e.to_string())?;
    match tmp.persist_noclobber(&file) {
        Ok(_) => info(&file, data).map(Some),
        Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

pub fn ensure_daily_snapshot(
    db: &Database,
    path: &Path,
    max_auto_keep: usize,
) -> Result<(), String> {
    let root = dir(path)?;
    let name = Local::now().format("auto-%Y-%m-%d.json").to_string();
    if root.join(&name).try_exists().map_err(|e| e.to_string())? {
        return Ok(());
    }
    if write(&root, &name, &db.export_backup()?)?.is_none() {
        return Ok(());
    }
    let mut names = files(&root)?;
    names.retain(|n| kind(n) == Some("auto"));
    names.sort_unstable();
    for old in names.iter().rev().skip(max_auto_keep.max(1)) {
        fs::remove_file(root.join(old)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn create_manual_snapshot(db: &Database, path: &Path) -> Result<BackupSnapshot, String> {
    let root = dir(path)?;
    let data = db.export_backup()?;
    let now = Local::now();
    // 同秒创建时使用下一个可用文件名，真实时间取自 exportedAt。
    for offset in 0..60 {
        let name = (now + chrono::Duration::seconds(offset))
            .format("manual-%Y-%m-%d-%H%M%S.json")
            .to_string();
        if !root.join(&name).exists() {
            if let Some(meta) = write(&root, &name, &data)? {
                return Ok(meta);
            }
        }
    }
    Err("快照创建过于频繁，请稍后重试".into())
}

pub fn restore_backup_snapshot(
    db: &Database,
    path: &Path,
    name: &str,
) -> Result<BackupSnapshot, String> {
    let (_, data) = read(path, name)?;
    restore_payload(db, path, data)
}

pub fn restore_payload(db: &Database, path: &Path, data: BackupPayload) -> Result<BackupSnapshot, String> {
    data.validate()?;
    let safety = create_manual_snapshot(db, path)?;
    db.import_backup(data)?;
    Ok(safety)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn daily_once_and_prune_auto_only() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("test.db");
        let db = Database::open_in_memory().unwrap();
        let manual = create_manual_snapshot(&db, &path).unwrap();
        let root = dir(&path).unwrap();
        for d in 1..=16 {
            fs::copy(&manual.path, root.join(format!("auto-2000-01-{d:02}.json"))).unwrap();
        }
        ensure_daily_snapshot(&db, &path, 14).unwrap();
        db.upsert_discovered_project("E:/demo", true).unwrap();
        ensure_daily_snapshot(&db, &path, 14).unwrap();
        let list = list_backup_snapshots(&path).unwrap();
        assert_eq!(list.len(), 15);
        assert!(list.iter().all(|m| m.project_count == 0));
        assert!(Path::new(&manual.path).exists());
        assert!(!root.join("auto-2000-01-03.json").exists());
        assert!(root.join("auto-2000-01-04.json").exists());
    }
    #[test]
    fn restore_validates_and_saves_current_data() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("test.db");
        let db = Database::open_in_memory().unwrap();
        for bad in [
            "../auto-2000-01-01.json",
            r"..\auto-2000-01-01.json",
            "x.json",
            "auto-2025-02-30.json",
            "/auto-2000-01-01.json",
        ] {
            assert!(restore_backup_snapshot(&db, &path, bad).is_err());
        }
        assert!(list_backup_snapshots(&path).unwrap().is_empty());
        let mut settings = db.get_settings().unwrap();
        assert!(!settings.auto_archive_idle_sessions);
        settings.auto_archive_idle_sessions = true;
        settings.stale_archive_days = 12;
        settings.prompt_templates = Some(
            serde_json::from_str(r#"[{"id":"1","name":"测试","content":"{{path}}"}]"#).unwrap(),
        );
        db.save_settings(&settings).unwrap();
        let original = create_manual_snapshot(&db, &path).unwrap();
        db.upsert_discovered_project("E:/demo", true).unwrap();
        let safety = restore_backup_snapshot(&db, &path, &original.filename).unwrap();
        assert_eq!(safety.project_count, 1);
        assert!(db.list_projects().unwrap().is_empty());
        let restored = db.get_settings().unwrap();
        assert!(restored.auto_archive_idle_sessions);
        assert_eq!(restored.stale_archive_days, 12);
        assert_eq!(restored.prompt_templates.unwrap()[0].content, "{{path}}");
        restore_backup_snapshot(&db, &path, &safety.filename).unwrap();
        assert_eq!(db.list_projects().unwrap().len(), 1);
    }
}
