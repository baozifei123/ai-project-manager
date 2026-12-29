use super::*;
use crate::{antigravity as agy, codex};
use serde_json::json;
use std::collections::BTreeSet;

#[derive(Default)]
pub struct PresetOptions<'a> {
    pub write: bool,
    pub engines: &'a [String],
}

impl PresetOptions<'_> {
    pub(super) fn includes(&self, engine: &str) -> bool {
        self.engines.is_empty() || self.engines.iter().any(|e| e == engine)
    }
}

type Entries = Map<String, Value>;

#[derive(Default)]
struct Changes {
    add: Entries,
    remove: BTreeSet<String>,
    disable: BTreeSet<String>,
    enable: BTreeSet<String>,
}

impl Changes {
    fn empty(&self) -> bool {
        self.add.is_empty()
            && self.remove.is_empty()
            && self.disable.is_empty()
            && self.enable.is_empty()
    }
}

pub(super) struct McpPlan<'a> {
    home: PathBuf,
    global: PathBuf,
    project: &'a str,
    changes: BTreeMap<&'static str, Changes>,
    warnings: Vec<PresetDiffItem>,
    pub(super) unchanged: BTreeMap<String, usize>,
}

fn diff(section: &str, target: &str, before: &str, after: &str, action: &str) -> PresetDiffItem {
    PresetDiffItem {
        section: section.into(),
        target: target.into(),
        before: before.into(),
        after: after.into(),
        action: action.into(),
    }
}

fn entries(root: &Value) -> Entries {
    root.get("mcpServers")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

fn read_json(path: &Path) -> Result<Value, String> {
    read_settings_object_strict(path).map(Value::Object)
}

fn definition(cfg: &Value) -> bool {
    ["command", "url", "serverUrl"]
        .iter()
        .any(|key| cfg[key].as_str().is_some_and(|v| !v.trim().is_empty()))
}

impl<'a> McpPlan<'a> {
    pub(super) fn new(
        project: &'a str,
        home_override: Option<&Path>,
        preset: &AiConfigPreset,
        align: bool,
        options: &PresetOptions<'_>,
    ) -> Result<Self, String> {
        let home = home_override
            .map(PathBuf::from)
            .or_else(home_dir)
            .ok_or("无法定位用户目录")?;
        let global = home_override
            .map(|h| h.join(".codex/config.toml"))
            .unwrap_or_else(codex::codex_config_toml_path);
        let mut plan = Self {
            home,
            global,
            project,
            changes: BTreeMap::new(),
            warnings: vec![],
            unchanged: BTreeMap::new(),
        };
        let payload = &preset.payload;
        let reset = preset.id == "builtin:reset-global";
        let claude = options.includes("claude") && payload.include_mcp;
        let agy_target =
            options.includes("agy") && (preset.is_builtin || !payload.agy_mcps.is_empty());
        let codex_target =
            options.includes("codex") && (preset.is_builtin || !payload.codex_mcps.is_empty());
        if !claude && !agy_target && !codex_target {
            return Ok(plan);
        }
        let home = &plan.home;
        let cj = read_json(&home.join(".claude.json"))?;
        let mut local = Entries::new();
        let mut disabled = BTreeSet::new();
        for (key, entry) in cj["projects"].as_object().into_iter().flatten() {
            if path_key(key) == path_key(project) {
                local.extend(entries(entry));
                disabled.extend(
                    entry["disabledMcpServers"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(str::to_owned),
                );
            }
        }
        let agy_local = agy::project_entries(project);
        let codex_local = codex::raw_mcps(&Path::new(project).join(codex::PROJECT_CONFIG));
        let codex_global = codex::raw_mcps(&plan.global);
        let snapshots = agy::disabled_entries(home, &path_key(project));
        if agy_target {
            agy_local.as_ref().map_err(Clone::clone)?;
            snapshots.as_ref().map_err(Clone::clone)?;
        }
        if codex_target {
            codex_local.as_ref().map_err(Clone::clone)?;
            codex_global.as_ref().map_err(Clone::clone)?;
        }
        let agy_local = agy_local.unwrap_or_default();
        let snapshots = snapshots.unwrap_or_default();
        let codex_local = codex_local.unwrap_or_default();
        let codex_global = codex_global.unwrap_or_default();

        // Lowest priority first. Only transport definitions participate, never enabled-only overrides.
        let mut sources = codex_global.clone();
        sources.extend(entries(
            &read_json(&agy::agy_global_mcp_config_path_at(home)).unwrap_or_default(),
        ));
        sources.extend(entries(&cj));
        sources.extend(entries(
            &read_json(&Path::new(project).join(".mcp.json")).unwrap_or_default(),
        ));
        sources.extend(load_cc_switch_mcp_configs(Some(home)));
        for map in [&snapshots, &codex_local, &agy_local, &local] {
            sources.extend(
                map.iter()
                    .filter(|(_, v)| definition(v))
                    .map(|(n, v)| (n.clone(), v.clone())),
            );
        }

        for (engine, active, desired, current) in [
            ("mcp", claude, &payload.enabled_local_mcps, &local),
            ("agy", agy_target, &payload.agy_mcps, &agy_local),
            ("codex", codex_target, &payload.codex_mcps, &codex_local),
        ] {
            if !active {
                continue;
            }
            let mut changes = Changes::default();
            let wanted: BTreeSet<_> = desired.iter().cloned().collect();
            if engine == "mcp" {
                let mut target = if align {
                    BTreeSet::new()
                } else {
                    disabled.clone()
                };
                target.extend(payload.disabled_global_mcps.iter().cloned());
                target.retain(|n| !wanted.contains(n));
                changes.disable = target.difference(&disabled).cloned().collect();
                changes.enable = disabled.difference(&target).cloned().collect();
            }
            for name in &wanted {
                if let Some(cfg) = current.get(name) {
                    if engine == "codex" && cfg["enabled"] == false {
                        changes.enable.insert(name.clone());
                        if !definition(cfg) && !codex_global.contains_key(name) {
                            changes.enable.remove(name);
                        } else {
                            continue;
                        }
                    } else if engine == "agy" && cfg["disabled"] == true {
                        let mut cfg = cfg.clone();
                        cfg.as_object_mut().unwrap().remove("disabled");
                        changes.add.insert(name.clone(), cfg);
                        continue;
                    } else {
                        *plan
                            .unchanged
                            .entry(if engine == "mcp" {
                                "claude".into()
                            } else {
                                engine.into()
                            })
                            .or_default() += 1;
                        continue;
                    }
                }
                let Some(cfg) = sources.get(name).filter(|v| definition(v)) else {
                    plan.warnings.push(diff(
                        engine,
                        name,
                        "未找到定义",
                        "missing_source",
                        "missing_source",
                    ));
                    continue;
                };
                if engine != "mcp" && codex::is_sse(cfg) {
                    plan.warnings.push(diff(
                        engine,
                        name,
                        "旧版 SSE",
                        "unsupported_sse",
                        "unsupported_sse",
                    ));
                    continue;
                }
                let mut cfg = cfg.clone();
                if cfg.get("url").is_none() && cfg["serverUrl"].is_string() {
                    cfg["url"] = cfg["serverUrl"].clone();
                }
                let clean = match engine {
                    "mcp" => sanitize_claude_mcp_config(&cfg)?.0,
                    "agy" if snapshots.contains_key(name) => snapshots[name].clone(),
                    "agy" => agy::sanitize_claude_mcp_to_agy_entry(&cfg)?,
                    _ => cfg,
                };
                changes.add.insert(name.clone(), clean);
            }
            if align {
                changes.remove = current
                    .keys()
                    .filter(|n| !wanted.contains(*n))
                    .cloned()
                    .collect();
                if engine == "codex" && !reset {
                    for (n, cfg) in &codex_global {
                        if !wanted.contains(n) && cfg["enabled"] != false {
                            changes.remove.remove(n);
                            if !current
                                .get(n)
                                .is_some_and(|c| c["enabled"] == false && !definition(c))
                            {
                                changes.disable.insert(n.clone());
                            }
                        }
                    }
                }
            }
            plan.changes.insert(engine, changes);
        }
        Ok(plan)
    }

    pub(super) fn preview(&self, profile: &mut ProjectAiProfile, diffs: &mut Vec<PresetDiffItem>) {
        for (&engine, c) in &self.changes {
            if engine == "mcp" {
                for m in &mut profile.global_mcps {
                    if c.disable.contains(&m.name) {
                        m.enabled = false
                    }
                    if c.enable.contains(&m.name) {
                        m.enabled = true
                    }
                }
                profile
                    .local_project_mcps
                    .retain(|m| !c.remove.contains(&m.name));
                for (n, cfg) in &c.add {
                    profile
                        .local_project_mcps
                        .push(summarize_mcp_entry(n, cfg, "local", true));
                }
            }
            for n in c.add.keys() {
                diffs.push(diff(engine, n, "未启用", "项目启用", "set"));
            }
            for n in &c.remove {
                diffs.push(diff(
                    engine,
                    n,
                    "项目配置",
                    if engine == "agy" {
                        "移至快照"
                    } else {
                        "移除覆写"
                    },
                    "clear",
                ));
            }
            for n in &c.enable {
                diffs.push(diff(engine, n, "禁用", "启用", "clear"));
            }
            for n in &c.disable {
                diffs.push(diff(engine, n, "启用", "仅本项目禁用", "set"));
            }
            diffs.extend(
                self.warnings
                    .iter()
                    .filter(|d| d.section == engine)
                    .cloned(),
            );
        }
    }

    pub(super) fn apply(&self) -> Result<(), String> {
        for (&engine, c) in &self.changes {
            match engine {
                "agy" => {
                    if !c.empty()
                        || agy::old_dir(self.project).is_dir()
                        || agy::agy_project_mcp_config_path(self.project).exists()
                    {
                        agy::edit_mcps(&self.home, self.project, "project", |live, snap| {
                            for n in &c.remove {
                                if let Some(cfg) = live.remove(n) {
                                    snap.insert(n.clone(), cfg);
                                }
                            }
                            for (n, v) in &c.add {
                                live.entry(n.clone()).or_insert_with(|| v.clone());
                            }
                            Ok(())
                        })?;
                    }
                }
                "codex" if !c.empty() => {
                    codex::edit_servers(Some(self.project), &self.global, |servers| {
                        for n in &c.remove {
                            servers.remove(n);
                        }
                        for n in &c.disable {
                            let mut entry = toml_edit::Table::new();
                            entry["enabled"] = toml_edit::value(false);
                            servers.insert(n, toml_edit::Item::Table(entry));
                        }
                        for n in &c.enable {
                            if let Some(entry) = servers
                                .get_mut(n)
                                .and_then(toml_edit::Item::as_table_like_mut)
                            {
                                entry.remove("enabled");
                                if entry.is_empty() {
                                    servers.remove(n);
                                }
                            }
                        }
                        for (n, v) in &c.add {
                            if let Some(t) = codex::mcp_table(v) {
                                servers.insert(n, toml_edit::Item::Table(t));
                            }
                        }
                        Ok(())
                    })?
                }
                "mcp" if !c.empty() => self.write_claude(c)?,
                _ => {}
            }
        }
        Ok(())
    }

    fn write_claude(&self, c: &Changes) -> Result<(), String> {
        let path = self.home.join(".claude.json");
        let mut root = read_json(&path)?;
        let projects = root
            .as_object_mut()
            .unwrap()
            .entry("projects")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or("projects 不是对象")?;
        let mut keys: Vec<_> = projects
            .keys()
            .filter(|k| path_key(k) == path_key(self.project))
            .cloned()
            .collect();
        if keys.is_empty() {
            keys.push(to_forward_slash(self.project));
        }
        for key in keys {
            let project = projects
                .entry(key)
                .or_insert_with(|| json!({}))
                .as_object_mut()
                .ok_or("项目配置不是对象")?;
            let live = project
                .entry("mcpServers")
                .or_insert_with(|| json!({}))
                .as_object_mut()
                .ok_or("mcpServers 不是对象")?;
            for n in &c.remove {
                live.remove(n);
            }
            for (n, v) in &c.add {
                live.entry(n.clone()).or_insert_with(|| v.clone());
            }
            let disabled = project
                .entry("disabledMcpServers")
                .or_insert_with(|| json!([]))
                .as_array_mut()
                .ok_or("disabledMcpServers 不是数组")?;
            disabled.retain(|v| !v.as_str().is_some_and(|s| c.enable.contains(s)));
            for n in &c.disable {
                if !disabled.contains(&json!(n)) {
                    disabled.push(json!(n));
                }
            }
        }
        write_json_atomically_with_backup(&path, &root, ".ai-pm.bak")
    }
}

#[test]
fn three_engine_merge_align_reset_and_legacy_scope() {
    use crate::models::SaveAiPresetInput;
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    let db = Database::open_in_memory().unwrap();
    let project = home.join("repo");
    let path = project.to_str().unwrap();
    fs::create_dir_all(project.join(".git")).unwrap();
    fs::create_dir_all(home.join(".codex")).unwrap();
    fs::write(
        home.join(".codex/config.toml"),
        "[mcp_servers.global]\ncommand='global'\n",
    )
    .unwrap();
    fs::write(
        home.join(".claude.json"),
        r#"{"mcpServers":{"shared":{"command":"fallback"}}}"#,
    )
    .unwrap();
    agy::upsert_agy_mcp_server_at(
        home,
        path,
        "project",
        "shared",
        &json!({"command":"local","env":{"KEY":"fixture"}}),
    )
    .unwrap();
    agy::upsert_agy_mcp_server_at(home, path, "project", "extra", &json!({"command":"other"}))
        .unwrap();
    let save = |name: &str, payload: Value| {
        db.save_ai_preset(SaveAiPresetInput {
            id: None,
            name: name.into(),
            description: String::new(),
            payload: serde_json::from_value(payload).unwrap(),
        })
        .unwrap()
    };
    fs::create_dir_all(home.join(".cc-switch")).unwrap();
    let cc = rusqlite::Connection::open(home.join(".cc-switch/cc-switch.db")).unwrap();
    cc.execute_batch(r#"CREATE TABLE mcp_servers(id TEXT, name TEXT, server_config TEXT);
        INSERT INTO mcp_servers VALUES('one','cc','{"command":"cc-switch"}'),('two','shared','{"command":"loses-to-local"}');"#).unwrap();
    fs::write(
        project.join(".mcp.json"),
        r#"{"mcpServers":{"cc":{"command":"loses-to-cc-switch"}}}"#,
    )
    .unwrap();
    let preset = save(
        "three",
        json!({"includeMcp":true,"enabledLocalMcps":["shared"],"agyMcps":["shared"],"codexMcps":["shared","cc"]}),
    );
    let apply = |id: &str, mode: &str| {
        apply_ai_preset_with_home(&db, path, id, "local", mode, Some(home)).unwrap()
    };
    let preview =
        preview_apply_ai_preset_with_home(&db, path, &preset.id, "local", "merge", Some(home))
            .unwrap();
    assert!(preview.diffs.iter().any(|d| d.section == "codex"));
    let config = project.join(".codex/config.toml");
    assert!(!config.exists());
    apply(&preset.id, "merge");
    assert_eq!(
        codex::raw_mcps(&config).unwrap()["cc"]["command"],
        "cc-switch"
    );
    assert_eq!(
        codex::raw_mcps(&config).unwrap()["shared"]["command"],
        "local"
    );
    assert!(agy::project_entries(path).unwrap().contains_key("extra"));
    let legacy = save("legacy", json!({"includeMcp":true}));
    let original = fs::read(&config).unwrap();
    apply(&legacy.id, "align");
    assert_eq!(fs::read(&config).unwrap(), original);
    assert!(agy::project_entries(path).unwrap().contains_key("extra"));
    apply(&preset.id, "align");
    assert!(!agy::project_entries(path).unwrap().contains_key("extra"));
    assert!(agy::disabled_entries(home, &path_key(path))
        .unwrap()
        .contains_key("extra"));
    assert_eq!(
        codex::raw_mcps(&config).unwrap()["global"]["enabled"],
        false
    );
    apply("builtin:reset-global", "merge");
    assert!(agy::project_entries(path).unwrap().is_empty());
    assert!(codex::raw_mcps(&config).unwrap().is_empty());
    assert_eq!(
        codex::raw_mcps(&home.join(".codex/config.toml")).unwrap()["global"]["command"],
        "global"
    );
    let cj = read_json(&home.join(".claude.json")).unwrap();
    assert_eq!(cj["mcpServers"]["shared"]["command"], "fallback");
    assert_eq!(
        cj["projects"][to_forward_slash(path)]["mcpServers"],
        json!({})
    );
}
