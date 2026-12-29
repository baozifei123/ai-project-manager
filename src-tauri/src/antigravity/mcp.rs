use super::*;
use serde_json::json;

static WRITE: Mutex<()> = Mutex::new(());
const OLD: &str = ".agents/plugins/project-mcps";
const BACKUP: &str = ".ai-pm.bak";

pub fn agy_project_mcp_plugin_name(project: &str) -> String {
    let key = path_key(project);
    let leaf = key.rsplit('\\').next().unwrap_or_default();
    let slug = leaf
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let slug = if slug.is_empty() {
        "project"
    } else {
        &slug[..slug.len().min(48)]
    };
    let hash = key.bytes().fold(0x811c9dc5u32, |h, b| {
        (h ^ u32::from(b)).wrapping_mul(0x01000193)
    });
    format!("ai-pm-{slug}-{:04x}", hash as u16)
}

pub(crate) fn old_dir(project: &str) -> PathBuf {
    Path::new(project).join(OLD)
}
pub fn plugin_rule(project: &str) -> String {
    format!(".agents/plugins/{}/", agy_project_mcp_plugin_name(project))
}
pub(super) fn snapshot_path(home: &Path) -> PathBuf {
    agy_global_mcp_config_path_at(home).with_file_name(".ai-pm-disabled-mcps.json")
}

fn read(path: &Path) -> Result<Value, String> {
    let raw = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(json!({})),
        Err(e) => return Err(e.to_string()),
    };
    let val: Value =
        serde_json::from_str(&raw).map_err(|e| format!("{} JSON 无效: {e}", path.display()))?;
    if !val.is_object() {
        return Err(format!("{} 不是对象", path.display()));
    }
    Ok(val)
}

fn object<'a>(root: &'a mut Value, key: &str) -> Result<&'a mut Map<String, Value>, String> {
    root.as_object_mut()
        .ok_or("配置不是对象")?
        .entry(key)
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| format!("{key} 不是对象"))
}

pub(crate) fn project_entries(project: &str) -> Result<Map<String, Value>, String> {
    let mut config = read(&agy_project_mcp_config_path(project))?;
    let entries = object(&mut config, "mcpServers")?;
    let mut old = read(&old_dir(project).join("mcp_config.json"))?;
    for (name, val) in object(&mut old, "mcpServers")? {
        entries.entry(name.clone()).or_insert_with(|| val.clone());
    }
    Ok(entries.clone())
}
pub(crate) fn disabled_entries(home: &Path, bucket: &str) -> Result<Map<String, Value>, String> {
    Ok(object(&mut read(&snapshot_path(home))?, bucket)?.clone())
}

fn ensure_plugin(project: &str) -> Result<(), String> {
    let dir = agy_project_mcp_plugin_dir(project);
    let old = old_dir(project);
    let root = Path::new(project);
    if old.is_symlink() || dir.is_symlink() {
        return Err("不迁移符号链接插件目录".into());
    }
    add_agy_git_exclude_rule(root, &plugin_rule(project))?;
    if old.is_dir() {
        let merged = project_entries(project)?;
        if dir.exists() {
            let cfg = dir.join("mcp_config.json");
            let mut doc = read(&cfg)?;
            doc["mcpServers"] = Value::Object(merged);
            write_json_atomically_with_backup(&cfg, &doc, BACKUP)?;
            // Preserve conflicting definitions, manifests and auxiliary files verbatim.
            let mut backup = dir.join("legacy-backup");
            let mut suffix = 0;
            while backup.exists() {
                suffix += 1;
                backup = dir.join(format!("legacy-backup-{suffix}"));
            }
            fs::rename(&old, backup).map_err(|e| e.to_string())?;
        } else {
            fs::rename(&old, &dir).map_err(|e| e.to_string())?;
        }
        set_git_exclude_rule(root, &format!("{OLD}/"), false)?;
    }
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("plugin.json");
    let mut manifest = read(&path)?;
    let name = agy_project_mcp_plugin_name(project);
    if manifest["name"] != name {
        manifest["name"] = Value::String(name);
        write_json_atomically_with_backup(&path, &manifest, BACKUP)?;
    }
    Ok(())
}

// Save newly disabled definitions before removing them. Forget restored snapshots only
// after the live file was replaced successfully. A retry is safe after either write fails.
pub(crate) fn edit_mcps<T>(
    home: &Path,
    project: &str,
    scope: &str,
    edit: impl FnOnce(&mut Map<String, Value>, &mut Map<String, Value>) -> Result<T, String>,
) -> Result<T, String> {
    let _guard = WRITE.lock().map_err(|e| e.to_string())?;
    let cfg = agy_mcp_file_for_scope(home, project, scope)?;
    let key = if scope == "project" {
        path_key(project)
    } else {
        "global".into()
    };
    let path = snapshot_path(home);
    let mut snapshots = read(&path)?;
    let mut bucket = object(&mut snapshots, &key)?.clone();
    if scope == "project" {
        ensure_plugin(project)?;
    }
    let mut doc = read(&cfg)?;
    let before = doc.clone();
    let servers = object(&mut doc, "mcpServers")?;
    servers.retain(|name, val| {
        if val["disabled"] == true {
            val.as_object_mut().unwrap().remove("disabled");
            bucket.insert(name.clone(), val.clone());
            false
        } else {
            true
        }
    });
    let result = edit(servers, &mut bucket)?;
    bucket.retain(|name, _| !servers.contains_key(name));
    let stored = object(&mut snapshots, &key)?;
    if bucket.iter().any(|(k, v)| stored.get(k) != Some(v)) {
        stored.extend(bucket.clone());
        fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
        write_json_atomically_with_backup(&path, &snapshots, BACKUP)?;
    }
    if before != doc && (cfg.exists() || doc["mcpServers"] != json!({})) {
        fs::create_dir_all(cfg.parent().unwrap()).map_err(|e| e.to_string())?;
        write_json_atomically_with_backup(&cfg, &doc, BACKUP)?;
    }
    if snapshots[&key] != Value::Object(bucket.clone()) {
        snapshots[&key] = Value::Object(bucket);
        write_json_atomically_with_backup(&path, &snapshots, BACKUP)?;
    }
    Ok(result)
}

pub fn clean_legacy_disabled_at(home: &Path, project: &str) -> Result<(), String> {
    for scope in ["global", "project"] {
        if agy_mcp_file_for_scope(home, project, scope)?.exists()
            || (scope == "project" && old_dir(project).is_dir())
        {
            edit_mcps(home, project, scope, |_, _| Ok(()))?;
        }
    }
    Ok(())
}

pub fn toggle_agy_mcp_server_at(
    home: &Path,
    project: &str,
    scope: &str,
    name: &str,
    enabled: bool,
) -> Result<(), String> {
    let name = name.trim();
    edit_mcps(home, project, scope, |servers, disabled| {
        if enabled {
            if !servers.contains_key(name) {
                let cfg = if let Some(cfg) = disabled.remove(name) {
                    cfg
                } else {
                    let pool = crate::ai_registry::get_cc_switch_mcps_cached(home);
                    sanitize_claude_mcp_to_agy_entry(
                        pool.get(name)
                            .ok_or_else(|| format!("未找到 MCP 服务: {name}"))?,
                    )?
                };
                servers.insert(name.into(), cfg);
            }
        } else if let Some(cfg) = servers.remove(name) {
            disabled.insert(name.into(), cfg);
        } else if !disabled.contains_key(name) {
            return Err(format!("未找到 MCP 服务: {name}"));
        }
        Ok(())
    })
}

pub fn remove_agy_mcp_server_at(
    home: &Path,
    project: &str,
    scope: &str,
    name: &str,
) -> Result<(), String> {
    edit_mcps(home, project, scope, |servers, disabled| {
        servers.remove(name.trim());
        disabled.remove(name.trim());
        Ok(())
    })
}

#[test]
fn physical_disable_and_isolated_migration() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    let proj = home.join("仓库");
    let project = proj.to_str().unwrap();
    let old = old_dir(project);
    fs::create_dir_all(&old).unwrap();
    fs::create_dir_all(proj.join(".git")).unwrap();
    add_agy_git_exclude_rule(&proj, &format!("{OLD}/")).unwrap();
    fs::write(old.join("mcp_config.json"),r#"{"mcpServers":{"old":{"disabled":true,"command":"node"},"test":{"command":"npx","env":{"KEY":"fixture"}}}}"#).unwrap();
    fs::write(
        old.join("plugin.json"),
        r#"{"name":"project-mcps","custom":1}"#,
    )
    .unwrap();
    let profile = inspect_project_agy_profile_at(home, project);
    assert!(profile.needs_plugin_migration && old.is_dir());
    assert_eq!(profile.legacy_disabled_count, 1);
    toggle_agy_mcp_server_at(home, project, "project", "test", false).unwrap();
    let path = agy_project_mcp_config_path(project);
    assert_eq!(read(&path).unwrap()["mcpServers"], json!({}));
    assert!(!old.exists());
    assert!(is_agy_git_excluded(&proj, &plugin_rule(project)));
    assert!(!is_agy_git_excluded(&proj, &format!("{OLD}/")));
    let name = agy_project_mcp_plugin_name(project);
    assert!(name.starts_with("ai-pm-project-") && name.is_ascii());
    assert_ne!(name, agy_project_mcp_plugin_name("Z:/demo/仓库"));
    assert_eq!(
        read(&path.with_file_name("plugin.json")).unwrap(),
        json!({"name":name,"custom":1})
    );
    assert_eq!(disabled_entries(home, &path_key(project)).unwrap().len(), 2);
    toggle_agy_mcp_server_at(home, project, "project", "test", true).unwrap();
    assert_eq!(
        read(&path).unwrap()["mcpServers"]["test"]["env"]["KEY"],
        "fixture"
    );
    remove_agy_mcp_server_at(home, project, "project", "old").unwrap();
    assert!(disabled_entries(home, &path_key(project))
        .unwrap()
        .is_empty());
}

#[test]
fn coexistence_preserves_new_definitions_old_files_and_global_bucket() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    let repo = home.join("demo");
    let path = repo.to_str().unwrap();
    fs::create_dir_all(&repo).unwrap();
    let old = old_dir(path);
    let dir = agy_project_mcp_plugin_dir(path);
    upsert_agy_mcp_server_at(home, path, "project", "same", &json!({"command":"new"})).unwrap();
    upsert_agy_mcp_server_at(home, path, "global", "same", &json!({"command":"global"})).unwrap();
    toggle_agy_mcp_server_at(home, path, "global", "same", false).unwrap();
    fs::create_dir_all(&old).unwrap();
    fs::write(
        old.join("mcp_config.json"),
        r#"{"mcpServers":{"same":{"command":"old"},"other":{"command":"node"}}}"#,
    )
    .unwrap();
    fs::write(old.join("custom.txt"), "preserve").unwrap();
    migrate_legacy_agy_project_mcps_at(home, path).unwrap();
    assert!(!old.exists());
    assert!(dir.join("legacy-backup/custom.txt").exists());
    let cfg = project_entries(path).unwrap();
    assert_eq!(cfg["same"]["command"], "new");
    assert_eq!(cfg["other"]["command"], "node");
    assert_eq!(
        disabled_entries(home, "global").unwrap()["same"]["command"],
        "global"
    );
    toggle_agy_mcp_server_at(home, path, "global", "same", true).unwrap();
    assert_eq!(
        read(&agy_global_mcp_config_path_at(home)).unwrap()["mcpServers"]["same"]["command"],
        "global"
    );
}

/// Preserve argument boundaries and never send credential-bearing flags to the editor.
pub(crate) fn display_args(args: &[String]) -> Vec<String> {
    let mut hide_next = false;
    args.iter()
        .map(|arg| {
            let lower = arg.to_ascii_lowercase();
            let hide = hide_next;
            hide_next = matches!(
                lower.as_str(),
                "--header"
                    | "-h"
                    | "bearer"
                    | "--api-key"
                    | "--apikey"
                    | "--api_key"
                    | "--token"
                    | "--password"
                    | "--secret"
                    | "--access-token"
            );
            if hide
                || lower.contains("authorization:")
                || crate::claude_config::sanitize_hook_summary("command", arg)
                    .contains("[REDACTED]")
            {
                "[REDACTED]".into()
            } else if arg.contains("://") {
                sanitize_url_for_edit(arg)
            } else {
                arg.clone()
            }
        })
        .collect()
}

#[test]
fn snapshot_details_mask_arguments_without_overwriting_them_on_edit() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    let project = home.to_str().unwrap();
    let original = json!({"command":"node","args":["--token","fixture-token","https://host/x?key=fixture-key"]});
    upsert_agy_mcp_server_at(home, project, "global", "demo", &original).unwrap();
    toggle_agy_mcp_server_at(home, project, "global", "demo", false).unwrap();
    let profile = inspect_project_agy_profile_at(home, project);
    let item = &profile.global_mcp_details[0];
    assert!(!serde_json::to_string(item).unwrap().contains("fixture-"));
    upsert_agy_mcp_server_at(
        home,
        project,
        "global",
        "demo",
        &json!({"command":"node","args":item.args}),
    )
    .unwrap();
    toggle_agy_mcp_server_at(home, project, "global", "demo", true).unwrap();
    assert_eq!(
        read(&agy_global_mcp_config_path_at(home)).unwrap()["mcpServers"]["demo"],
        original
    );
}
