use ai_project_manager_lib::db::Database;
use ai_project_manager_lib::models::{
    path_key, LifecycleStage, T3SyncBaseline, UpdateProjectInput,
};
use ai_project_manager_lib::t3code::{
    clean_t3_worktrees, pull_t3_state_to_ai_pm, scan_t3_worktrees, sync_projects_to_sessions,
    T3WorktreeCleanRequest,
};
use rusqlite::{params, Connection};
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::process::Command;
use tempfile::TempDir;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn run_git(dir: &Path, args: &[&str]) {
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(dir);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = cmd.output().expect("git command should run");
    assert!(
        out.status.success(),
        "git {:?} failed: stdout={}, stderr={}",
        args,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
}

fn init_statev2_db(t3_home: &Path) -> Connection {
    let userdata = t3_home.join("userdata");
    fs::create_dir_all(&userdata).unwrap();
    let db_path = userdata.join("statev2.sqlite");
    let conn = Connection::open(&db_path).unwrap();
    conn.execute_batch(
        r#"
        CREATE TABLE projection_projects (
            project_id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            workspace_root TEXT NOT NULL,
            scripts_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT,
            default_model_selection_json TEXT,
            default_thread_env_mode TEXT,
            auto_pull INTEGER NOT NULL DEFAULT 0,
            pinned_at TEXT,
            archived_at TEXT,
            tracked_folders_json TEXT NOT NULL DEFAULT '[]'
        );
        CREATE TABLE orchestration_v2_projection_threads (
            thread_id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            title TEXT NOT NULL,
            default_provider TEXT NOT NULL,
            runtime_mode TEXT NOT NULL,
            interaction_mode TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            archived_at TEXT,
            deleted_at TEXT,
            payload_json TEXT NOT NULL
        );
        CREATE TABLE orchestration_v2_projection_runs (
            run_id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            status TEXT NOT NULL
        );
        CREATE TABLE orchestration_v2_projection_thread_item_counts (
            thread_id TEXT PRIMARY KEY,
            item_count INTEGER NOT NULL
        );
        CREATE TABLE orchestration_v2_projection_subagents (
            child_thread_id TEXT PRIMARY KEY
        );
        "#,
    )
    .unwrap();
    conn
}

fn insert_t3_project(
    conn: &Connection,
    id: &str,
    title: &str,
    root: &str,
    updated_at: &str,
    pinned_at: Option<&str>,
    archived_at: Option<&str>,
) {
    conn.execute(
        "INSERT INTO projection_projects (
            project_id, title, workspace_root, scripts_json, created_at, updated_at,
            deleted_at, default_model_selection_json, default_thread_env_mode, auto_pull,
            pinned_at, archived_at, tracked_folders_json
        ) VALUES (?1, ?2, ?3, '[]', '2026-01-01T00:00:00Z', ?4, NULL, NULL, 'local', 0, ?5, ?6, '[]')",
        params![id, title, root, updated_at, pinned_at, archived_at],
    )
    .unwrap();
}

#[allow(clippy::too_many_arguments)]
fn insert_t3_thread(
    conn: &Connection,
    thread_id: &str,
    project_id: &str,
    title: &str,
    updated_at: &str,
    archived_at: Option<&str>,
    payload_json: &str,
    run_status: Option<&str>,
) {
    conn.execute(
        "INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (?1, ?2, ?3, 'claudeAgent', 'full-access', 'default', '2026-01-01T00:00:00Z', ?4, ?5, NULL, ?6)",
        params![thread_id, project_id, title, updated_at, archived_at, payload_json],
    )
    .unwrap();
    if let Some(status) = run_status {
        conn.execute(
            "INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status)
             VALUES (?1, ?2, 1, ?3)",
            params![format!("run_{thread_id}"), thread_id, status],
        )
        .unwrap();
    }
}

fn update_stage_and_flags(
    db: &Database,
    id: &str,
    stage: LifecycleStage,
    pinned: bool,
    hidden: bool,
) {
    db.update_project(UpdateProjectInput {
        id: id.to_string(),
        display_name: None,
        stage: Some(stage),
        project_kind: None,
        priority: None,
        tags: None,
        group_name: None,
        is_pinned: Some(pinned),
        is_hidden: Some(hidden),
        current_focus: None,
        skip_github_check: None,
        skip_version_check: None,
        skip_review_check: None,
        custom_commands: None,
        preferred_ai_engine: None,
    })
    .unwrap();
}

#[test]
fn pull_t3_three_way_sync_converges_without_ping_pong_and_protects_conflicts() {
    let tmp = TempDir::new().unwrap();
    let t3_home = tmp.path().join("t3_home");
    let repo_a = tmp.path().join("repo-archive-from-t3");
    let repo_b = tmp.path().join("repo-pin-from-t3");
    let repo_c = tmp.path().join("repo-conflict-ai-paused");
    let repo_d = tmp.path().join("repo-inbox-neutral");
    for d in [&repo_a, &repo_b, &repo_c, &repo_d] {
        fs::create_dir_all(d).unwrap();
    }

    let db = Database::open_in_memory().unwrap();
    let pa = db
        .upsert_discovered_project(&repo_a.to_string_lossy(), true)
        .unwrap();
    let pb = db
        .upsert_discovered_project(&repo_b.to_string_lossy(), true)
        .unwrap();
    let pc = db
        .upsert_discovered_project(&repo_c.to_string_lossy(), true)
        .unwrap();
    let pd = db
        .upsert_discovered_project(&repo_d.to_string_lossy(), true)
        .unwrap();

    // Repo A: active + pinned in AI-PM; baseline was (archived=false, pinned=true).
    // T3 archived it -> should pull archive=true, pin=false into AI-PM.
    update_stage_and_flags(&db, &pa.id, LifecycleStage::Active, true, false);
    // Repo B: active + unpinned in AI-PM; baseline was (archived=false, pinned=false).
    // T3 pinned it -> should pull pin=true into AI-PM.
    update_stage_and_flags(&db, &pb.id, LifecycleStage::Active, false, false);
    // Repo C: AI-PM changed to standby relative to baseline (archived=false).
    // T3 still has archived=false -> must NOT overwrite AI-PM back to active.
    update_stage_and_flags(&db, &pc.id, LifecycleStage::Standby, false, false);
    // Repo D: inbox (neutral) with NO baseline, T3 has newer updated_at and is NOT archived ->
    // neutral stage must not be overwritten by T3 unarchived state.
    update_stage_and_flags(&db, &pd.id, LifecycleStage::Inbox, false, false);

    let mut baselines = HashMap::new();
    baselines.insert(
        path_key(&pa.path),
        T3SyncBaseline {
            pinned: true,
            archived: false,
        },
    );
    baselines.insert(
        path_key(&pb.path),
        T3SyncBaseline {
            pinned: false,
            archived: false,
        },
    );
    baselines.insert(
        path_key(&pc.path),
        T3SyncBaseline {
            pinned: false,
            archived: false,
        },
    );
    db.save_t3_sync_baselines(&baselines).unwrap();

    let conn = init_statev2_db(&t3_home);
    insert_t3_project(
        &conn,
        "t3_a",
        "Repo A",
        &pa.path,
        "2099-01-01T00:00:00Z",
        None,
        Some("2099-01-01T00:00:00Z"),
    );
    insert_t3_project(
        &conn,
        "t3_b",
        "Repo B",
        &pb.path,
        "2099-01-01T00:00:00Z",
        Some("2099-01-01T00:00:00Z"),
        None,
    );
    insert_t3_project(
        &conn,
        "t3_c",
        "Repo C",
        &pc.path,
        "2099-01-01T00:00:00Z",
        None,
        None,
    );
    insert_t3_project(
        &conn,
        "t3_d",
        "Repo D",
        &pd.path,
        "2099-01-01T00:00:00Z",
        None,
        None,
    );
    drop(conn);

    let t3_home_str = t3_home.to_string_lossy().to_string();
    let projects = db.list_projects().unwrap();

    // 1. Dry-run must preview 2 updates (A and B) without mutating DB or baselines.
    let dry_rep =
        pull_t3_state_to_ai_pm(&db, &projects, Some(&t3_home_str), true).unwrap();
    assert_eq!(dry_rep.ai_pm_updated, 2);
    assert!(dry_rep.ai_pm_updated_ids.contains(&pa.id));
    assert!(dry_rep.ai_pm_updated_ids.contains(&pb.id));
    assert_eq!(
        db.get_project(&pa.id).unwrap().unwrap().stage,
        LifecycleStage::Active,
        "dry_run must not mutate project stage"
    );

    // 2. Real pull applies A & B, protects C, leaves D neutral, and converges baselines.
    let real_rep =
        pull_t3_state_to_ai_pm(&db, &projects, Some(&t3_home_str), false).unwrap();
    assert_eq!(real_rep.ai_pm_updated, 2);
    assert!(real_rep.errors.is_empty());

    let pa_after = db.get_project(&pa.id).unwrap().unwrap();
    assert_eq!(pa_after.stage, LifecycleStage::Archived);
    assert!(!pa_after.is_pinned);

    let pb_after = db.get_project(&pb.id).unwrap().unwrap();
    assert_eq!(pb_after.stage, LifecycleStage::Active);
    assert!(pb_after.is_pinned);

    let pc_after = db.get_project(&pc.id).unwrap().unwrap();
    assert_eq!(
        pc_after.stage,
        LifecycleStage::Standby,
        "AI-PM local standby must not be overwritten by T3 active state"
    );

    let pd_after = db.get_project(&pd.id).unwrap().unwrap();
    assert_eq!(pd_after.stage, LifecycleStage::Inbox);

    // 3. Re-running pull immediately after convergence must produce 0 updates (anti-ping-pong).
    let refreshed = db.list_projects().unwrap();
    let second_rep =
        pull_t3_state_to_ai_pm(&db, &refreshed, Some(&t3_home_str), false).unwrap();
    assert_eq!(
        second_rep.ai_pm_updated, 0,
        "converged baselines must prevent ping-pong updates"
    );
}

#[test]
fn sync_projects_dry_run_handles_hidden_inbox_running_threads_and_snapshots() {
    let tmp = TempDir::new().unwrap();
    let t3_home = tmp.path().join("t3_home");
    let hidden_inbox_dir = tmp.path().join("hidden-inbox");
    let reactivated_dir = tmp.path().join("reactivated-app");
    fs::create_dir_all(&hidden_inbox_dir).unwrap();
    fs::create_dir_all(&reactivated_dir).unwrap();

    let db = Database::open_in_memory().unwrap();
    let p_hidden = db
        .upsert_discovered_project(&hidden_inbox_dir.to_string_lossy(), true)
        .unwrap();
    let p_active = db
        .upsert_discovered_project(&reactivated_dir.to_string_lossy(), true)
        .unwrap();

    // Hidden inbox project must still archive its T3 project & non-running non-subagent threads.
    update_stage_and_flags(&db, &p_hidden.id, LifecycleStage::Inbox, false, true);
    // Active project whose T3 shell is archived + has a saved thread snapshot.
    update_stage_and_flags(&db, &p_active.id, LifecycleStage::Active, true, false);
    db.add_project_t3_archive_snapshot(&p_active.path, &["th_snap_1".into()])
        .unwrap();

    let conn = init_statev2_db(&t3_home);
    insert_t3_project(
        &conn,
        "t3_hidden",
        "Hidden Inbox",
        &p_hidden.path,
        "2026-01-01T00:00:00Z",
        None,
        None,
    );
    insert_t3_thread(
        &conn,
        "th_idle",
        "t3_hidden",
        "Idle thread",
        "2026-01-02T00:00:00Z",
        None,
        "{}",
        Some("completed"),
    );
    insert_t3_thread(
        &conn,
        "th_running",
        "t3_hidden",
        "Running thread",
        "2026-01-02T00:00:00Z",
        None,
        "{}",
        Some("running"),
    );
    insert_t3_thread(
        &conn,
        "th_sub",
        "t3_hidden",
        "Subagent thread",
        "2026-01-02T00:00:00Z",
        None,
        "{}",
        Some("completed"),
    );
    conn.execute(
        "INSERT INTO orchestration_v2_projection_subagents (child_thread_id) VALUES ('th_sub')",
        [],
    )
    .unwrap();

    insert_t3_project(
        &conn,
        "t3_react",
        "Reactivated",
        &p_active.path,
        "2026-01-01T00:00:00Z",
        None,
        Some("2026-01-02T00:00:00Z"),
    );
    insert_t3_thread(
        &conn,
        "th_snap_1",
        "t3_react",
        "Snapshotted thread",
        "2026-01-02T00:00:00Z",
        Some("2026-01-02T00:00:00Z"),
        "{}",
        Some("completed"),
    );
    insert_t3_thread(
        &conn,
        "th_old_archived",
        "t3_react",
        "Old archived thread",
        "2025-01-01T00:00:00Z",
        Some("2025-01-02T00:00:00Z"),
        "{}",
        Some("completed"),
    );
    drop(conn);

    let t3_home_str = t3_home.to_string_lossy().to_string();
    let projects = db.list_projects().unwrap();
    let target_ids = vec![p_hidden.id.clone(), p_active.id.clone()];

    let rep = sync_projects_to_sessions(
        &db,
        None,
        &projects,
        Some(&target_ids),
        false,
        Some(&t3_home_str),
        true,
    )
    .unwrap();

    assert_eq!(rep.t3_archived, 1, "hidden inbox project must archive in T3");
    assert_eq!(
        rep.t3_threads_archived, 1,
        "only the non-running, non-subagent thread should be queued for archive"
    );
    assert!(
        rep.skipped_running >= 1,
        "running T3 thread must be skipped by default"
    );
    assert_eq!(rep.t3_unarchived, 1);
    assert_eq!(rep.t3_pinned, 1);
    assert_eq!(
        rep.t3_threads_unarchived, 1,
        "only snapshotted thread should be selected for unarchive"
    );

    // Dry-run must peek (not consume) the snapshot!
    assert_eq!(
        db.peek_project_t3_archive_snapshot(&p_active.path).unwrap(),
        vec!["th_snap_1"]
    );
}

#[test]
fn worktree_scan_and_clean_enforces_safety_locks_and_path_containment() {
    let tmp = TempDir::new().unwrap();
    let t3_home = tmp.path().join("t3_home");
    let worktrees_root = t3_home.join("worktrees").join("demo-slug");
    fs::create_dir_all(&worktrees_root).unwrap();

    // Create a local bare origin remote and a real parent git repository with an initial commit
    let origin_bare = tmp.path().join("origin.git");
    fs::create_dir_all(&origin_bare).unwrap();
    run_git(&origin_bare, &["init", "--bare"]);

    let main_repo = tmp.path().join("main-repo");
    fs::create_dir_all(&main_repo).unwrap();
    run_git(&main_repo, &["init", "-b", "main"]);
    fs::write(main_repo.join("README.md"), "initial\n").unwrap();
    run_git(&main_repo, &["add", "."]);
    run_git(
        &main_repo,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-m",
            "init",
        ],
    );
    run_git(
        &main_repo,
        &["remote", "add", "origin", &origin_bare.to_string_lossy()],
    );
    run_git(&main_repo, &["push", "-u", "origin", "main"]);

    // Create linked worktrees under <t3_home>/worktrees/demo-slug/
    let wt_active = worktrees_root.join("wt-active");
    let wt_dirty = worktrees_root.join("wt-dirty");
    let wt_clean = worktrees_root.join("wt-clean");
    let wt_no_upstream = worktrees_root.join("wt-no-upstream");
    let wt_detached = worktrees_root.join("wt-detached");
    let wt_corrupt = worktrees_root.join("wt-corrupt");
    run_git(
        &main_repo,
        &[
            "worktree",
            "add",
            "-b",
            "feat/active",
            &wt_active.to_string_lossy(),
        ],
    );
    run_git(
        &main_repo,
        &[
            "worktree",
            "add",
            "-b",
            "feat/dirty",
            &wt_dirty.to_string_lossy(),
        ],
    );
    run_git(
        &main_repo,
        &[
            "worktree",
            "add",
            "-b",
            "feat/clean",
            &wt_clean.to_string_lossy(),
        ],
    );
    // Push wt_clean so it has a real upstream with 0 unpushed commits
    run_git(&wt_clean, &["push", "-u", "origin", "feat/clean"]);

    // Orphan worktree with NO upstream branch (must be locked by safety!)
    run_git(
        &main_repo,
        &[
            "worktree",
            "add",
            "-b",
            "feat/no-upstream",
            &wt_no_upstream.to_string_lossy(),
        ],
    );

    // Orphan worktree in detached HEAD state (must be locked by safety!)
    run_git(
        &main_repo,
        &["worktree", "add", "--detach", &wt_detached.to_string_lossy()],
    );

    // Corrupted .git file where `git status` fails (must fail closed and lock!)
    fs::create_dir_all(&wt_corrupt).unwrap();
    fs::write(wt_corrupt.join(".git"), "gitdir: /nonexistent/broken/gitdir\n").unwrap();

    run_git(&wt_dirty, &["push", "-u", "origin", "feat/dirty"]);
    // Make wt_dirty have uncommitted changes
    fs::write(wt_dirty.join("uncommitted.txt"), "wip").unwrap();

    // Link wt_active to an active (non-archived) T3 thread
    let conn = init_statev2_db(&t3_home);
    insert_t3_project(
        &conn,
        "p_main",
        "Main Repo",
        &main_repo.to_string_lossy(),
        "2026-01-01T00:00:00Z",
        None,
        None,
    );
    let active_payload = serde_json::json!({
        "worktreePath": wt_active.to_string_lossy(),
        "branch": "feat/active"
    })
    .to_string();
    insert_t3_thread(
        &conn,
        "th_wt_active",
        "p_main",
        "Active WT Thread",
        "2026-01-02T00:00:00Z",
        None,
        &active_payload,
        Some("completed"),
    );
    drop(conn);

    let t3_home_str = t3_home.to_string_lossy().to_string();
    let scan = scan_t3_worktrees(Some(&t3_home_str), &[]).unwrap();
    assert_eq!(scan.entries.len(), 6);

    let find_entry = |p: &Path| {
        let k = path_key(&p.to_string_lossy());
        scan.entries
            .iter()
            .find(|e| path_key(&e.path) == k)
            .cloned()
            .expect("worktree entry should be discovered")
    };

    let e_active = find_entry(&wt_active);
    assert_eq!(e_active.status, "active");
    assert!(e_active.locked_by_safety);

    let e_dirty = find_entry(&wt_dirty);
    assert_eq!(e_dirty.status, "orphan");
    assert!(e_dirty.dirty_count >= 1);
    assert!(e_dirty.locked_by_safety);

    let e_clean = find_entry(&wt_clean);
    assert_eq!(e_clean.status, "orphan");
    assert_eq!(e_clean.dirty_count, 0);
    assert_eq!(e_clean.unpushed_count, 0);
    assert!(!e_clean.locked_by_safety);

    let e_no_up = find_entry(&wt_no_upstream);
    assert_eq!(e_no_up.status, "orphan");
    assert!(
        e_no_up.locked_by_safety,
        "branch without upstream must be locked by safety"
    );
    assert!(e_no_up
        .safety_reason
        .as_deref()
        .unwrap_or("")
        .contains("无上游分支"));

    let e_detached = find_entry(&wt_detached);
    assert_eq!(e_detached.status, "orphan");
    assert!(
        e_detached.locked_by_safety,
        "detached HEAD worktree must be locked by safety"
    );
    assert!(e_detached
        .safety_reason
        .as_deref()
        .unwrap_or("")
        .contains("游离 HEAD"));

    let e_corrupt = find_entry(&wt_corrupt);
    assert_eq!(e_corrupt.status, "orphan");
    assert!(
        e_corrupt.locked_by_safety,
        "worktree whose git status probe fails must fail closed and lock"
    );
    assert!(e_corrupt
        .safety_reason
        .as_deref()
        .unwrap_or("")
        .contains("探测失败"));

    run_git(&main_repo, &["config", "status.showUntrackedFiles", "no"]);
    let untracked = wt_clean.join("untracked-probe.txt");
    fs::write(&untracked, "must survive").unwrap();
    let locked = scan_t3_worktrees(Some(&t3_home_str), &[]).unwrap();
    let entry = locked.entries.iter().find(|e| e.name == "wt-clean").unwrap();
    assert!(entry.locked_by_safety && entry.dirty_count == 1);
    for (dry_run, use_recycle_bin) in [(true, false), (false, true), (false, false)] {
        let report = clean_t3_worktrees(None, &T3WorktreeCleanRequest {
            home_override: Some(t3_home_str.clone()), paths: vec![entry.path.clone()],
            force_dirty: false, use_recycle_bin, dry_run,
        }, &[]).unwrap();
        assert_eq!((report.succeeded, report.skipped), (0, 1));
        assert_eq!(fs::read_to_string(&untracked).unwrap(), "must survive");
    }
    fs::remove_file(untracked).unwrap();

    // 1. Clean without force_dirty: must skip active, dirty, no-upstream, detached, corrupt, AND main_repo,
    //    and ONLY delete wt_clean (which is clean + pushed to origin).
    let requested = vec![
        wt_active.to_string_lossy().to_string(),
        wt_dirty.to_string_lossy().to_string(),
        wt_clean.to_string_lossy().to_string(),
        wt_no_upstream.to_string_lossy().to_string(),
        wt_detached.to_string_lossy().to_string(),
        wt_corrupt.to_string_lossy().to_string(),
        main_repo.to_string_lossy().to_string(),
    ];
    let dry_clean = clean_t3_worktrees(
        None,
        &T3WorktreeCleanRequest {
            home_override: Some(t3_home_str.clone()),
            paths: requested.clone(),
            force_dirty: false,
            use_recycle_bin: false,
            dry_run: true,
        },
        &[],
    )
    .unwrap();
    assert_eq!(dry_clean.succeeded, 1);
    assert_eq!(dry_clean.skipped, 6);
    assert!(wt_clean.is_dir(), "dry_run must not delete wt_clean");

    // A running thread appeared after preview. Neither archived flag nor force may override it.
    let conn = Connection::open(t3_home.join("userdata/statev2.sqlite")).unwrap();
    for (id, status) in [("late", "running"), ("old", "completed")] {
        insert_t3_thread(&conn, id, "p_main", id, "2026-01-02", Some("2026-01-03"),
            &serde_json::json!({"worktreePath": wt_clean}).to_string(), Some(status));
    }
    let forced = T3WorktreeCleanRequest {
        home_override: Some(t3_home_str.clone()),
        paths: vec![e_clean.path.clone(), e_corrupt.path.clone(), e_active.path.clone()],
        force_dirty: true, use_recycle_bin: false, dry_run: false,
    };
    assert_eq!(clean_t3_worktrees(None, &forced, &[]).unwrap().skipped, 3);
    conn.execute("UPDATE orchestration_v2_projection_threads SET payload_json='{' WHERE thread_id='late'", []).unwrap();
    assert_eq!(clean_t3_worktrees(None, &forced, &[]).unwrap().skipped, 3);
    conn.execute("DELETE FROM orchestration_v2_projection_threads WHERE thread_id IN ('late','old')", []).unwrap();
    drop(conn);
    let real_clean = clean_t3_worktrees(
        None,
        &T3WorktreeCleanRequest {
            home_override: Some(t3_home_str.clone()),
            paths: requested,
            force_dirty: false,
            use_recycle_bin: false,
            dry_run: false,
        },
        &[],
    )
    .unwrap();
    assert_eq!(real_clean.succeeded, 1);
    assert_eq!(real_clean.skipped, 6);
    assert!(!wt_clean.exists(), "clean pushed orphan worktree should be deleted");
    assert!(wt_active.is_dir(), "active worktree must stay protected");
    assert!(wt_dirty.is_dir(), "dirty worktree must stay protected");
    assert!(wt_no_upstream.is_dir(), "no-upstream worktree must stay protected");
    assert!(wt_detached.is_dir(), "detached HEAD worktree must stay protected");
    assert!(wt_corrupt.is_dir(), "git-probe-failed worktree must stay protected");
    assert!(main_repo.is_dir(), "main repo must NEVER be deleted");

    // 2. Explicit force_dirty=true allows cleaning wt_dirty.
    let force_clean = clean_t3_worktrees(
        None,
        &T3WorktreeCleanRequest {
            home_override: Some(t3_home_str),
            paths: vec![wt_dirty.to_string_lossy().to_string()],
            force_dirty: true,
            use_recycle_bin: false,
            dry_run: false,
        },
        &[],
    )
    .unwrap();
    assert_eq!(force_clean.succeeded, 1);
    assert!(!wt_dirty.exists(), "force_dirty should remove dirty worktree");
}

#[test]
fn worktree_clean_rejects_non_worktree_dot_git_files_and_protects_junction_aliases() {
    let tmp = TempDir::new().unwrap();
    let t3_home = tmp.path().join("t3_home");
    let worktrees_root = t3_home.join("worktrees").join("demo-slug");
    fs::create_dir_all(&worktrees_root).unwrap();

    // Bare origin + main repo
    let origin_bare = tmp.path().join("origin.git");
    fs::create_dir_all(&origin_bare).unwrap();
    run_git(&origin_bare, &["init", "--bare"]);

    let main_repo = tmp.path().join("main-repo");
    fs::create_dir_all(&main_repo).unwrap();
    run_git(&main_repo, &["init", "-b", "main"]);
    fs::write(main_repo.join("README.md"), "init\n").unwrap();
    run_git(&main_repo, &["add", "."]);
    run_git(
        &main_repo,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-m",
            "init",
        ],
    );
    run_git(
        &main_repo,
        &["remote", "add", "origin", &origin_bare.to_string_lossy()],
    );
    run_git(&main_repo, &["push", "-u", "origin", "main"]);

    // 1. Clean pushed worktree inside t3_home/worktrees, accessed by an active thread via junction/symlink alias
    let wt_real = worktrees_root.join("wt-real");
    run_git(
        &main_repo,
        &[
            "worktree",
            "add",
            "-b",
            "feat/aliased",
            &wt_real.to_string_lossy(),
        ],
    );
    run_git(&wt_real, &["push", "-u", "origin", "feat/aliased"]);

    let alias_parent = tmp.path().join("aliases");
    fs::create_dir_all(&alias_parent).unwrap();
    let wt_alias = alias_parent.join("wt-junction");
    #[cfg(windows)]
    {
        let mut cmd = Command::new("cmd");
        cmd.args([
            "/C",
            "mklink",
            "/J",
            &wt_alias.to_string_lossy(),
            &wt_real.to_string_lossy(),
        ]);
        cmd.creation_flags(CREATE_NO_WINDOW);
        let out = cmd.output().expect("mklink /J should run");
        assert!(
            out.status.success(),
            "mklink /J failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
    #[cfg(not(windows))]
    {
        std::os::unix::fs::symlink(&wt_real, &wt_alias).unwrap();
    }

    // 2. External non-worktree directories that happen to have a `.git` FILE:
    //    (a) Git submodule (`gitdir: .../.git/modules/submod`)
    let ext_submodule = tmp.path().join("ext-submodule");
    fs::create_dir_all(main_repo.join(".git").join("modules").join("submod")).unwrap();
    fs::create_dir_all(&ext_submodule).unwrap();
    fs::write(
        ext_submodule.join(".git"),
        format!(
            "gitdir: {}\n",
            main_repo
                .join(".git")
                .join("modules")
                .join("submod")
                .to_string_lossy()
        ),
    )
    .unwrap();

    //    (b) `--separate-git-dir` repository
    let sep_git_dir = tmp.path().join("separate-gitdir");
    let ext_separate = tmp.path().join("ext-separate");
    fs::create_dir_all(&ext_separate).unwrap();
    run_git(
        &ext_separate,
        &[
            "init",
            "-b",
            "main",
            &format!("--separate-git-dir={}", sep_git_dir.to_string_lossy()),
        ],
    );

    //    (c) Forged `.git` file pointing at `wt_real`'s real gitdir, whose reverse `gitdir` points to `wt_real` NOT `ext_forged`
    let ext_forged = tmp.path().join("ext-forged");
    fs::create_dir_all(&ext_forged).unwrap();
    fs::write(
        ext_forged.join(".git"),
        format!(
            "gitdir: {}\n",
            main_repo
                .join(".git")
                .join("worktrees")
                .join("wt-real")
                .to_string_lossy()
        ),
    )
    .unwrap();

    let conn = init_statev2_db(&t3_home);
    insert_t3_project(
        &conn,
        "p_main",
        "Main Repo",
        &main_repo.to_string_lossy(),
        "2026-01-01T00:00:00Z",
        None,
        None,
    );
    // Active thread references the junction alias path!
    insert_t3_thread(
        &conn,
        "th_alias_active",
        "p_main",
        "Active Junction Thread",
        "2026-01-02T00:00:00Z",
        None,
        &serde_json::json!({ "worktreePath": wt_alias.to_string_lossy() }).to_string(),
        Some("completed"),
    );
    // Archived threads reference the 3 non-worktree `.git`-file external dirs
    for (tid, p) in [
        ("th_sub", &ext_submodule),
        ("th_sep", &ext_separate),
        ("th_forge", &ext_forged),
    ] {
        insert_t3_thread(
            &conn,
            tid,
            "p_main",
            tid,
            "2026-01-02T00:00:00Z",
            Some("2026-01-03T00:00:00Z"),
            &serde_json::json!({ "worktreePath": p.to_string_lossy() }).to_string(),
            Some("completed"),
        );
    }
    drop(conn);

    let t3_home_str = t3_home.to_string_lossy().to_string();
    let scan = scan_t3_worktrees(Some(&t3_home_str), &[]).unwrap();

    // Only `wt_real` should be listed (deduplicated with `wt_alias`), and NONE of the 3 forged/submodule/separate dirs!
    assert_eq!(
        scan.entries.len(),
        1,
        "junction alias must dedup with real worktree and non-worktree .git-file dirs must be excluded: {:?}",
        scan.entries.iter().map(|e| &e.path).collect::<Vec<_>>()
    );
    let e_real = &scan.entries[0];
    assert_eq!(
        e_real.status, "active",
        "active thread via junction alias must link to real worktree as active (not orphan)"
    );
    assert!(e_real.locked_by_safety);
    assert_eq!(e_real.linked_thread_id.as_deref(), Some("th_alias_active"));

    // Attempting to clean real path, junction alias, or any of the 3 external non-worktree dirs MUST fail/skip
    let clean_without_force = clean_t3_worktrees(
        None,
        &T3WorktreeCleanRequest {
            home_override: Some(t3_home_str.clone()),
            paths: vec![
                wt_real.to_string_lossy().to_string(),
                wt_alias.to_string_lossy().to_string(),
            ],
            force_dirty: false,
            use_recycle_bin: false,
            dry_run: false,
        },
        &[],
    )
    .unwrap();
    assert_eq!(clean_without_force.succeeded, 0);
    assert_eq!(clean_without_force.skipped, 2);
    assert!(wt_real.is_dir(), "active aliased worktree must not be deleted");

    let clean_external_forced = clean_t3_worktrees(
        None,
        &T3WorktreeCleanRequest {
            home_override: Some(t3_home_str),
            paths: vec![
                ext_submodule.to_string_lossy().to_string(),
                ext_separate.to_string_lossy().to_string(),
                ext_forged.to_string_lossy().to_string(),
            ],
            force_dirty: true,
            use_recycle_bin: false,
            dry_run: false,
        },
        &[],
    )
    .unwrap();
    assert_eq!(clean_external_forced.succeeded, 0);
    assert_eq!(clean_external_forced.skipped, 3);
    assert!(ext_submodule.is_dir(), "submodule must NEVER be deleted");
    assert!(ext_separate.is_dir(), "--separate-git-dir repo must NEVER be deleted");
    assert!(ext_forged.is_dir(), "forged .git dir must NEVER be deleted");
}

#[test]
fn p2_02_worktree_scan_marks_unknown_when_state_db_missing_and_blocks_force_clean() {
    let tmp = TempDir::new().unwrap();
    let t3_home = tmp.path().join("t3_missing_db");
    let worktrees_root = t3_home.join("worktrees").join("demo-slug");
    fs::create_dir_all(&worktrees_root).unwrap();

    // Bare origin + main repo + clean pushed linked worktree, but NO statev2.sqlite!
    let origin_bare = tmp.path().join("origin.git");
    fs::create_dir_all(&origin_bare).unwrap();
    run_git(&origin_bare, &["init", "--bare"]);

    let main_repo = tmp.path().join("main-repo");
    fs::create_dir_all(&main_repo).unwrap();
    run_git(&main_repo, &["init", "-b", "main"]);
    fs::write(main_repo.join("README.md"), "init\n").unwrap();
    run_git(&main_repo, &["add", "."]);
    run_git(
        &main_repo,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-m",
            "init",
        ],
    );
    run_git(
        &main_repo,
        &["remote", "add", "origin", &origin_bare.to_string_lossy()],
    );
    run_git(&main_repo, &["push", "-u", "origin", "main"]);

    let wt_clean = worktrees_root.join("wt-clean");
    run_git(
        &main_repo,
        &[
            "worktree",
            "add",
            "-b",
            "feat/clean",
            &wt_clean.to_string_lossy(),
        ],
    );
    run_git(&wt_clean, &["push", "-u", "origin", "feat/clean"]);

    let t3_home_str = t3_home.to_string_lossy().to_string();
    let scan = scan_t3_worktrees(Some(&t3_home_str), &[]).unwrap();
    let entry = scan
        .entries
        .iter()
        .find(|e| e.name == "wt-clean")
        .expect("wt-clean should be scanned");
    assert_eq!(
        entry.status, "unknown",
        "missing statev2.sqlite must mark worktree as unknown rather than orphan"
    );
    assert!(entry.locked_by_safety);

    // Even with force_dirty = true and permanent delete, unknown state MUST be skipped
    for dry_run in [true, false] {
        let rep = clean_t3_worktrees(
            None,
            &T3WorktreeCleanRequest {
                home_override: Some(t3_home_str.clone()),
                paths: vec![entry.path.clone()],
                force_dirty: true,
                use_recycle_bin: false,
                dry_run,
            },
            &[],
        )
        .unwrap();
        assert_eq!((rep.succeeded, rep.skipped), (0, 1));
        assert!(wt_clean.is_dir(), "unknown worktree must survive force clean");
    }
}
