use super::*;
use tempfile::tempdir;

#[test]
fn cache_filter_requires_positive_evidence() {
    let root = tempdir().unwrap();
    let dir = root.path();
    assert!(!skip_discovery(dir));
    fs::create_dir_all(dir.join("node_modules/.vite")).unwrap();
    fs::create_dir(dir.join(".vite-temp")).unwrap();
    assert!(skip_discovery(dir));
    assert!(skip_discovery(&dir.join("node_modules")));
    fs::write(dir.join(".env"), "hidden").unwrap();
    assert!(!skip_discovery(dir));
    assert!(!skip_discovery(&dir.join("missing")));
}

#[test]
fn linked_worktree_requires_a_matching_git_backlink() {
    let root = tempdir().unwrap();
    let main = root.path().join("主仓库");
    let admin = main.join(".git/worktrees/feature");
    let wt = root.path().join("完全不同的名字");
    fs::create_dir_all(&admin).unwrap();
    fs::create_dir(&wt).unwrap();
    fs::write(
        wt.join(".git"),
        "gitdir: ../主仓库/.git/worktrees/feature\n",
    )
    .unwrap();
    fs::write(admin.join("commondir"), "../..\n").unwrap();
    fs::write(admin.join("HEAD"), "ref: refs/heads/feat/example\n").unwrap();
    assert!(!skip_discovery(&wt));
    fs::write(admin.join("gitdir"), display(&wt.join(".git"))).unwrap();
    assert!(skip_discovery(&wt));
    let links = linked_to(&main);
    assert_eq!(links.len(), 1);
    assert_eq!(links[0].branch, "feat/example");
    assert_eq!(path_key(&links[0].main_path), path_key(&display(&main)));
    assert_eq!(path_key(&links[0].path), path_key(&display(&wt)));
    let db = Database::open_in_memory().unwrap();
    db.upsert_discovered_project(&display(&wt), false).unwrap();
    let row = inspect(&db).unwrap().residues.remove(0);
    assert!(row.recycle_blocked.is_some());
    assert!(clean(&db, row.clone(), true).is_err());
    clean(&db, row, false).unwrap();
    assert!(wt.join(".git").is_file());
    assert_eq!(db.list_ignored_directories().unwrap().len(), 1);
}

#[test]
fn historical_cache_reports_do_not_remove_or_revive_projects() {
    let root = tempdir().unwrap();
    let old = root.path().join("old");
    let real = root.path().join("real");
    fs::create_dir_all(old.join("node_modules")).unwrap();
    fs::create_dir_all(real.join("node_modules")).unwrap();
    fs::write(real.join("README.md"), "work").unwrap();
    let db = Database::open_in_memory().unwrap();
    db.add_scan_root(&display(root.path())).unwrap();
    assert_eq!(crate::scanner::sync_and_scan_all(&db).unwrap().len(), 1);
    let record = db.upsert_discovered_project(&display(&old), false).unwrap();
    assert_eq!(crate::scanner::sync_and_scan_all(&db).unwrap().len(), 2);
    let row = inspect_with(&db, |_| Ok(vec![]))
        .unwrap()
        .residues
        .remove(0);
    assert_eq!(row.project_id.as_deref(), Some(record.id.as_str()));
    assert!(row.protected_reason.is_none());
    assert!(row.recycle_blocked.is_none());
    let protected =
        inspect_with(&db, |_| Ok(vec![path_key(&display(&old.join("child")))])).unwrap();
    assert!(protected.residues[0].protected_reason.is_some());
    fs::write(old.join("new.txt"), "new work").unwrap();
    assert!(clean(&db, row.clone(), true).is_err());
    assert!(clean(&db, row, false).is_err());
    assert!(old.join("new.txt").is_file());
    assert!(db.get_project(&record.id).unwrap().is_some());
}

#[test]
fn never_discard_progress_or_manual_projects() {
    let root = tempdir().unwrap();
    fs::create_dir(root.path().join(".vite")).unwrap();
    let db = Database::open_in_memory().unwrap();
    let p = db
        .upsert_discovered_project(&display(root.path()), false)
        .unwrap();
    db.add_progress_entry(&p.id, "重要记录").unwrap();
    let row = inspect(&db).unwrap().residues.remove(0);
    assert!(row.protected_reason.is_some());
    assert!(clean(&db, row, false).is_err());
    let latest = db.get_project(&p.id).unwrap().unwrap();
    assert!(db.ignore_checked(&p.id, None, Some(&latest)).is_err());
    assert_eq!(db.list_progress_entries(&p.id).unwrap().len(), 1);
    let manual = db
        .upsert_discovered_project(&display(root.path()), true)
        .unwrap();
    assert!(protected(&db, &manual).unwrap().unwrap().contains("手动"));
}

#[cfg(windows)]
#[test]
#[ignore = "explicit smoke test sends a disposable fixture to the Windows recycle bin"]
fn recycle_disposable_fixture() {
    let root = tempdir().unwrap();
    let path = root
        .path()
        .join(format!("AIPM-test-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(path.join("node_modules/.vite")).unwrap();
    let db = Database::open_in_memory().unwrap();
    db.add_scan_root(&display(root.path())).unwrap();
    db.upsert_discovered_project(&display(&path), false)
        .unwrap();
    let row = inspect(&db).unwrap().residues.remove(0);
    assert_eq!(row.path, display(&path));
    println!("fixture {}", row.path);
    clean(&db, row, true).unwrap();
    assert!(!path.exists());
    assert!(db.list_projects().unwrap().is_empty());
    assert_eq!(db.list_ignored_directories().unwrap().len(), 1);
}
