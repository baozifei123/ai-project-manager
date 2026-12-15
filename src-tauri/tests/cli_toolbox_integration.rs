use ai_project_manager_lib::cli_toolbox::{
    inspect_cli_toolbox_at, probe_cli_help_in, resolve_command_binary,
};
use ai_project_manager_lib::db::Database;
use ai_project_manager_lib::models::CompanionCliConfig;
use std::fs;
use std::path::Path;
use std::process::Command;
use tempfile::TempDir;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn run_git_with_date(dir: &Path, args: &[&str], commit_date: Option<&str>) {
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(dir);
    if let Some(d) = commit_date {
        cmd.env("GIT_AUTHOR_DATE", d);
        cmd.env("GIT_COMMITTER_DATE", d);
    }
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = cmd.output().expect("git should execute");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
}

fn create_git_repo_with_commit_date(dir: &Path, iso_date: &str) {
    fs::create_dir_all(dir).unwrap();
    run_git_with_date(dir, &["init", "-b", "main"], None);
    fs::write(dir.join("main.rs"), "fn main() {}\n").unwrap();
    run_git_with_date(dir, &["add", "."], None);
    run_git_with_date(
        dir,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-m",
            "init",
        ],
        Some(iso_date),
    );
}

fn write_fake_cli_script(dir: &Path, name: &str, version_text: &str, help_text: &str) {
    #[cfg(windows)]
    {
        let script = format!(
            "@echo off\r\nif \"%1\"==\"--help\" (\r\n  echo {help_text}\r\n  exit /b 0\r\n)\r\necho {version_text}\r\nexit /b 0\r\n"
        );
        fs::write(dir.join(format!("{name}.cmd")), script).unwrap();
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        let script = format!(
            "#!/bin/sh\nif [ \"$1\" = \"--help\" ]; then echo \"{help_text}\"; exit 0; fi\necho \"{version_text}\"\n"
        );
        fs::write(&path, script).unwrap();
        let mut perms = fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&path, perms).unwrap();
    }
}

#[test]
fn resolve_command_binary_blocks_injection_and_prefers_windows_wrappers() {
    let tmp = TempDir::new().unwrap();
    let bin_dir = tmp.path().join("bin");
    fs::create_dir_all(&bin_dir).unwrap();

    // Reject path traversal & shell metacharacters
    for bad in [
        "",
        "   ",
        "..\\evil",
        "tool&calc",
        "tool|cat",
        "tool;ls",
        "tool`whoami`",
    ] {
        assert!(
            resolve_command_binary(bad, &bin_dir).is_none(),
            "must reject dangerous command string: {bad:?}"
        );
    }

    // Bare POSIX shim + .cmd + .exe wrapper priority on Windows
    fs::write(bin_dir.join("xtool"), "#!/bin/sh\n").unwrap();
    fs::write(bin_dir.join("xtool.cmd"), "@echo off\r\n").unwrap();
    let resolved = resolve_command_binary("xtool", &bin_dir).expect("should find xtool");
    #[cfg(windows)]
    assert_eq!(
        resolved.extension().and_then(|e| e.to_str()),
        Some("cmd"),
        "Windows must prefer .cmd wrapper over bare extensionless shim"
    );

    fs::write(bin_dir.join("xtool.exe"), b"MZ").unwrap();
    let resolved2 = resolve_command_binary("xtool", &bin_dir).expect("should find xtool.exe");
    #[cfg(windows)]
    assert_eq!(
        resolved2.extension().and_then(|e| e.to_str()),
        Some("exe"),
        "Windows must prefer .exe over .cmd"
    );
}

#[test]
fn inspect_cli_toolbox_classifies_statuses_skills_dedup_and_probes_versions() {
    let tmp = TempDir::new().unwrap();
    let bin_dir = tmp.path().join("local_bin");
    let skill_root = tmp.path().join("skills");
    fs::create_dir_all(&bin_dir).unwrap();
    fs::create_dir_all(&skill_root).unwrap();

    // Create 3 git repos:
    // 1. ready_repo: commit in the past -> binary mtime > commit_ts -> "ready"
    // 2. stale_repo: commit in the future (2099) -> commit_ts > bin_mtime + 60 -> "stale"
    // 3. missing_repo: companion_cli points to non-existent binary -> "missing"
    let ready_repo = tmp.path().join("ready-app");
    let stale_repo = tmp.path().join("stale-app");
    let missing_repo = tmp.path().join("missing-app");
    create_git_repo_with_commit_date(&ready_repo, "2020-01-01T00:00:00Z");
    create_git_repo_with_commit_date(&stale_repo, "2099-01-01T00:00:00Z");
    fs::create_dir_all(&missing_repo).unwrap();

    write_fake_cli_script(&bin_dir, "ready-cli", "ready-cli 1.2.3", "Usage: ready-cli");
    write_fake_cli_script(&bin_dir, "stale-cli", "stale-cli 0.9.0", "Usage: stale-cli");

    // Unbound custom bin + duplicate bare shim + ignored artifacts + system tool
    write_fake_cli_script(&bin_dir, "custom-helper", "custom-helper 2.0.0", "Usage: custom-helper");
    fs::write(bin_dir.join("custom-helper"), "#!/bin/sh\n").unwrap();
    fs::write(bin_dir.join("uv.cmd"), "@echo off\r\necho uv 0.5\r\n").unwrap();
    fs::write(bin_dir.join("junk.bak"), "ignored").unwrap();
    fs::write(bin_dir.join("symbols.pdb"), "ignored").unwrap();
    fs::write(bin_dir.join("notes.json"), "{}").unwrap();

    // Skills:
    // - ready-cli (exact match)
    // - custom-helper-cli (suffix match for unbound custom-helper)
    // - cfa-workpaper-cli (third-party CLI skill -> inferred `cfa`)
    // - cli-hub-meta-skill (meta skill -> must be excluded from third-party list)
    for skill_name in [
        "ready-cli",
        "custom-helper-cli",
        "cfa-workpaper-cli",
        "cli-hub-meta-skill",
    ] {
        let dir = skill_root.join(skill_name);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("SKILL.md"), format!("# {skill_name}\n")).unwrap();
    }

    let db = Database::open_in_memory().unwrap();
    let p_ready = db
        .upsert_discovered_project(&ready_repo.to_string_lossy(), true)
        .unwrap();
    let p_stale = db
        .upsert_discovered_project(&stale_repo.to_string_lossy(), true)
        .unwrap();
    let p_missing = db
        .upsert_discovered_project(&missing_repo.to_string_lossy(), true)
        .unwrap();

    db.set_project_companion_cli(
        &p_ready.id,
        Some(CompanionCliConfig {
            command: "ready-cli".into(),
            install_command: None,
            skill_name: None,
            version_args: Some("--version".into()),
        }),
    )
    .unwrap();
    db.set_project_companion_cli(
        &p_stale.id,
        Some(CompanionCliConfig {
            command: "stale-cli".into(),
            install_command: Some("cargo install --path .".into()),
            skill_name: None,
            version_args: None,
        }),
    )
    .unwrap();
    db.set_project_companion_cli(
        &p_missing.id,
        Some(CompanionCliConfig {
            command: "nonexistent-xyz-9999".into(),
            install_command: None,
            skill_name: None,
            version_args: None,
        }),
    )
    .unwrap();

    let projects = db.list_projects().unwrap();
    let overview = inspect_cli_toolbox_at(&projects, &bin_dir, &[skill_root], true);

    assert!(overview.probed_versions);
    // Ordering must be missing < stale < ready
    let statuses: Vec<&str> = overview
        .project_clis
        .iter()
        .map(|e| e.status.as_str())
        .collect();
    assert_eq!(statuses, vec!["missing", "stale", "ready"]);

    let stale_entry = &overview.project_clis[1];
    assert!(stale_entry.stale_seconds.unwrap_or(0) > 60);
    assert_eq!(stale_entry.version.as_deref(), Some("stale-cli 0.9.0"));

    let ready_entry = &overview.project_clis[2];
    assert!(ready_entry.skill_found);
    assert_eq!(ready_entry.version.as_deref(), Some("ready-cli 1.2.3"));

    // Unbound custom bins: deduplicated (only 1 custom-helper), no junk files, skill matched, version probed
    assert_eq!(overview.unbound_custom_bins.len(), 1);
    let custom = &overview.unbound_custom_bins[0];
    assert_eq!(custom.command, "custom-helper");
    assert_eq!(
        custom.matched_skill_name.as_deref(),
        Some("custom-helper-cli")
    );
    assert_eq!(custom.version.as_deref(), Some("custom-helper 2.0.0"));

    // System tools isolated from custom bins
    assert!(overview.system_bins.iter().any(|b| b.command == "uv"));

    // Third-party CLI skills: cfa-workpaper-cli inferred as `cfa`, cli-hub-meta-skill excluded
    assert_eq!(overview.third_party_cli_skills.len(), 1);
    assert_eq!(
        overview.third_party_cli_skills[0].skill_name,
        "cfa-workpaper-cli"
    );
    assert_eq!(overview.third_party_cli_skills[0].inferred_command, "cfa");
}

#[test]
fn probe_cli_help_in_returns_help_text_and_errors_for_missing_command() {
    let tmp = TempDir::new().unwrap();
    let bin_dir = tmp.path().join("bin");
    fs::create_dir_all(&bin_dir).unwrap();

    write_fake_cli_script(
        &bin_dir,
        "hello-cli",
        "hello-cli 1.0",
        "Usage: hello-cli [OPTIONS]",
    );

    let help = probe_cli_help_in("hello-cli", &bin_dir).expect("should read --help output");
    assert!(
        help.contains("Usage: hello-cli [OPTIONS]"),
        "unexpected help output: {help}"
    );

    let err = probe_cli_help_in("definitely-missing-cmd-9999", &bin_dir)
        .expect_err("missing command should return error");
    assert!(err.contains("未在"));
}
