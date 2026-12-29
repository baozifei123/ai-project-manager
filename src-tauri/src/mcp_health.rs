//! Static scans never start an MCP. Only the explicit probe collects transport details.
mod monitor;
pub mod probe;
#[cfg(windows)]
mod windows;
use crate::{claude_config, codex, t3code};
pub use monitor::{latest, start_monitor, Notice};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};
use toml_edit::DocumentMut;

const LEGACY: &str = "ai-project-manager";
const ENV_KEYS: [&str; 4] = [
    "NODE_REPL_NODE_MODULE_DIRS",
    "NODE_REPL_NODE_PATH",
    "NODE_REPL_TRUSTED_CODE_PATHS",
    "CODEX_CLI_PATH",
];

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    RepairPaths,
    RemoveT3Legacy,
}

#[derive(Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub rows: Vec<Row>,
    pub warnings: Vec<String>,
    pub path_changes: usize,
    pub applied: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    name: String,
    source: String,
    enabled: bool,
    cc_enabled: Option<bool>,
    issues: Vec<String>,
    action: Option<Action>,
}

#[cfg(windows)]
use windows::installed_root;
#[cfg(not(windows))]
fn installed_root() -> Option<PathBuf> {
    None
}

fn package(root: &Path) -> bool {
    root.is_absolute()
        && root
            .parent()
            .and_then(Path::file_name)
            .is_some_and(|n| n == "WindowsApps")
        && root
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|s| s.starts_with("OpenAI.Codex_") && s.ends_with("__2p2nqsd0c76g0"))
}

fn missing_package_path(value: &str) -> bool {
    value.split(';').any(|part| {
        let path = Path::new(part);
        path.ancestors().any(package) && !path.exists()
    })
}

// Only retarget a missing app package. Never rewrite arbitrary strings, arguments or other env values.
fn retarget(value: &str, installed: Option<&Path>) -> Option<String> {
    let mut parts = Vec::new();
    let mut changed = false;
    for part in value.split(';') {
        let path = Path::new(part);
        if let Some(old) = path.ancestors().find(|p| package(p)) {
            let tail = path.strip_prefix(old).ok()?;
            if tail.starts_with("app/resources") && !path.exists() {
                let candidate = installed?.join(tail);
                if !tail
                    .components()
                    .all(|c| matches!(c, std::path::Component::Normal(_)))
                    || !candidate.exists()
                {
                    return None;
                }
                parts.push(candidate.to_string_lossy().into_owned());
                changed = true;
                continue;
            }
        }
        parts.push(part.to_string());
    }
    changed.then(|| parts.join(";"))
}

fn fix_value(value: &mut toml_edit::Value, root: Option<&Path>) -> usize {
    let Some(next) = value.as_str().and_then(|s| retarget(s, root)) else {
        return 0;
    };
    let decor = value.decor().clone();
    *value = toml_edit::Value::from(next);
    *value.decor_mut() = decor;
    1
}
fn fix_toml(doc: &mut DocumentMut, root: Option<&Path>) -> (usize, usize) {
    let mut notify = 0;
    if let Some(v) = doc
        .get_mut("notify")
        .and_then(|v| v.as_array_mut())
        .and_then(|a| a.get_mut(0))
    {
        if v.as_str()
            .is_some_and(|s| s.ends_with("codex-computer-use.exe"))
        {
            notify = fix_value(v, root);
        }
    }
    let mut count = 0;
    // Item::get_mut may insert a placeholder when the key is absent.
    if let Some(entry) = doc
        .get_mut("mcp_servers")
        .and_then(|v| v.as_table_like_mut())
        .and_then(|t| t.get_mut("node_repl"))
        .and_then(|v| v.as_table_like_mut())
    {
        if let Some(v) = entry.get_mut("command").and_then(|v| v.as_value_mut()) {
            count += fix_value(v, root);
        }
        if let Some(env) = entry.get_mut("env").and_then(|v| v.as_table_like_mut()) {
            for key in ENV_KEYS {
                if let Some(v) = env.get_mut(key).and_then(|v| v.as_value_mut()) {
                    count += fix_value(v, root);
                }
            }
        }
    }
    (count, notify)
}
fn fix_plugin(json: &mut Value, root: Option<&Path>) -> usize {
    let Some(entry) = json.pointer_mut("/mcpServers/cua_repl") else {
        return 0;
    };
    let mut count = 0;
    for key in std::iter::once("/command".to_string()).chain(ENV_KEYS.map(|k| format!("/env/{k}")))
    {
        if let Some(v) = entry.pointer_mut(&key) {
            if let Some(next) = v.as_str().and_then(|s| retarget(s, root)) {
                *v = Value::String(next);
                count += 1;
            }
        }
    }
    count
}

fn cc_flags(path: &Path) -> rusqlite::Result<BTreeMap<String, bool>> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let mut stmt = db.prepare("SELECT id, enabled_codex FROM mcp_servers")?;
    let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
    rows.collect()
}

pub(crate) fn is_legacy(server: &Value) -> bool {
    server
        .pointer("/transport/command")
        .or_else(|| server.get("command"))
        .and_then(Value::as_str)
        .and_then(|s| s.rsplit(['/', '\\']).next())
        .is_some_and(|file| file.eq_ignore_ascii_case("ai-pm-mcp.exe") || file == "ai-pm-mcp")
}

pub fn t3_legacy_path(home: &Path) -> Result<Option<PathBuf>, String> {
    let path = home.join("userdata/settings.json");
    if !path.exists() {
        return Ok(None);
    }
    let value = read_json(&path).map_err(|_| "T3 配置无法解析，未执行清理")?;
    Ok(is_legacy(&value["mcpServers"][LEGACY]).then_some(path))
}

fn read_json(path: &Path) -> Result<Value, ()> {
    let raw = fs::read_to_string(path).map_err(|_| ())?;
    serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|_| ())
}

impl Report {
    pub fn summary(&self) -> Vec<String> {
        self.rows
            .iter()
            .map(|r| {
                format!(
                    "{} · {} · {} {}",
                    r.name,
                    r.source,
                    if r.enabled { "启用" } else { "停用" },
                    r.issues.join("，")
                )
            })
            .chain(self.warnings.iter().cloned())
            .collect()
    }

    fn add(
        &mut self,
        name: &str,
        source: &str,
        enabled: bool,
        command: Option<&str>,
        action: Option<Action>,
    ) {
        let mut issues = vec![];
        if enabled && command.is_some_and(|c| Path::new(c).is_absolute() && !Path::new(c).is_file())
        {
            issues.push("启动程序不存在".into());
        }
        if action == Some(Action::RemoveT3Legacy) {
            issues.push("旧版 ai-pm-mcp 已由 aipm CLI 替代".into());
        }
        if action == Some(Action::RepairPaths) {
            issues.push("可更新 Codex 安装路径".into());
        }
        self.rows.push(Row {
            name: name.into(),
            source: source.into(),
            enabled,
            cc_enabled: None,
            issues,
            action,
        });
    }

    fn reconcile(&mut self, flags: BTreeMap<String, bool>) {
        let mut counts = BTreeMap::new();
        for r in &self.rows {
            if r.enabled {
                *counts.entry(r.name.clone()).or_insert(0) += 1;
            }
        }
        for r in &mut self.rows {
            r.cc_enabled = flags.get(&r.name).copied();
            if r.enabled && counts.get(&r.name).copied().unwrap_or(0) > 1 {
                r.issues.push("多个来源启用同名服务，请核对".into());
            }
            if r.enabled && r.cc_enabled == Some(false) {
                r.issues.push("CC Switch 已关闭，其他来源仍启用".into());
            }
        }
        for (name, on) in flags {
            if on && !counts.contains_key(&name) {
                self.warnings
                    .push(format!("CC Switch 已启用 {name}，未检测到对应的启用项"));
            }
        }
        self.rows
            .sort_by_key(|r| (r.issues.is_empty(), !r.enabled, r.name.clone()));
    }
}

fn unchanged(path: &Path, before: &str) -> Result<(), String> {
    if fs::read_to_string(path).ok().as_deref() == Some(before) {
        Ok(())
    } else {
        Err("扫描期间配置已变化，请重新检查".into())
    }
}

fn plugin_file(cache: &Path, key: &str) -> Result<Option<PathBuf>, ()> {
    let (name, market) = key.split_once('@').ok_or(())?;
    if ![name, market].iter().all(|s| {
        !s.is_empty()
            && *s != "."
            && *s != ".."
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
    }) {
        return Err(());
    }
    let base = cache.join(market).join(name);
    if !base.exists() {
        return Ok(None);
    }
    let mut paths = fs::read_dir(&base)
        .map_err(|_| ())?
        .flatten()
        .map(|d| d.path().join(".mcp.json"))
        .filter(|p| p.is_file());
    let Some(path) = paths.next() else {
        return Ok(None);
    };
    if paths.next().is_some()
        || !path
            .canonicalize()
            .map_err(|_| ())?
            .starts_with(cache.canonicalize().map_err(|_| ())?)
    {
        return Err(());
    }
    Ok(Some(path))
}

fn inspect(
    home: &Path,
    t3: &Path,
    cc: Option<&Path>,
    root: Option<&Path>,
    apply: bool,
) -> Result<Report, String> {
    collect(home, t3, cc, root, apply, None)
}

fn collect(
    home: &Path,
    t3: &Path,
    cc: Option<&Path>,
    root: Option<&Path>,
    apply: bool,
    mut targets: Option<&mut Vec<probe::Target>>,
) -> Result<Report, String> {
    let mut report = Report::default();
    let path = home.join("config.toml");
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(_) => return Err("无法读取 Codex 配置".into()),
    };
    let mut doc = raw
        .trim_start_matches('\u{feff}')
        .parse::<DocumentMut>()
        .map_err(|_| "Codex TOML 无法解析，未修改任何文件")?;
    let transports = if targets.is_some() {
        toml_edit::de::from_document::<Value>(doc.clone()).map_err(|_| "无法读取 MCP 传输参数")?
    } else {
        Value::Null
    };
    let (repl, notify) = fix_toml(&mut doc, root);
    let changes = repl + notify;
    report.path_changes += changes;
    if doc
        .get("notify")
        .and_then(|v| v.as_array())
        .and_then(|a| a.get(0))
        .and_then(|v| v.as_str())
        .is_some_and(missing_package_path)
    {
        report
            .warnings
            .push("Codex 通知程序路径无效，未找到可确认的替代路径".into());
    }
    if let Some(servers) = doc.get("mcp_servers").and_then(|v| v.as_table_like()) {
        for (name, entry) in servers.iter() {
            let enabled = entry
                .get("enabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            if name == "node_repl"
                && enabled
                && ENV_KEYS.iter().any(|k| {
                    entry
                        .get("env")
                        .and_then(|v| v.get(k))
                        .and_then(|v| v.as_str())
                        .is_some_and(missing_package_path)
                })
            {
                report
                    .warnings
                    .push("node_repl 仍有失效的环境变量路径，请检查 Codex 安装包".into());
            }
            if let Some(out) = targets.as_mut().filter(|_| enabled) {
                out.push(probe::Target::new(
                    name,
                    "Codex",
                    &transports["mcp_servers"][name],
                ));
            }
            report.add(
                name,
                "Codex",
                enabled,
                entry.get("command").and_then(|v| v.as_str()),
                (name == "node_repl" && repl > 0).then_some(Action::RepairPaths),
            );
        }
    }
    if notify > 0 {
        report.add("notify", "Codex", true, None, Some(Action::RepairPaths));
    }
    let mut pending = None;
    if let Some(plugins) = doc.get("plugins").and_then(|v| v.as_table_like()) {
        for (key, entry) in plugins.iter() {
            let enabled = entry
                .get("enabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let file = match plugin_file(&home.join("plugins/cache"), key) {
                Ok(Some(path)) => path,
                Ok(None) => continue,
                Err(()) => {
                    report
                        .warnings
                        .push(format!("插件 {key} 缓存版本不明确或不可读，已跳过"));
                    continue;
                }
            };
            let Some((before, mut data)) = fs::read_to_string(&file).ok().and_then(|raw| {
                serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}'))
                    .ok()
                    .map(|j| (raw, j))
            }) else {
                report
                    .warnings
                    .push(format!("无法读取插件 {key} 的 MCP 配置"));
                continue;
            };
            let count = if key == "unified-computer-use@openai-bundled" {
                fix_plugin(&mut data, root)
            } else {
                0
            };
            report.path_changes += count;
            if let Some(servers) = data.get("mcpServers").and_then(Value::as_object) {
                for (name, server) in servers {
                    let active = enabled
                        && server["enabled"].as_bool().unwrap_or(true)
                        && server["disabled"] != true;
                    if name == "cua_repl"
                        && active
                        && ENV_KEYS
                            .iter()
                            .any(|k| server["env"][*k].as_str().is_some_and(missing_package_path))
                    {
                        report
                            .warnings
                            .push("cua_repl 仍有失效的环境变量路径，请检查 Codex 安装包".into());
                    }
                    if let Some(out) = targets.as_mut().filter(|_| active) {
                        out.push(probe::Target::new(name, key, server));
                    }
                    report.add(
                        name,
                        key,
                        active,
                        server["command"].as_str(),
                        (name == "cua_repl" && count > 0).then_some(Action::RepairPaths),
                    );
                }
            }
            if count > 0 {
                pending = Some((file, before, data));
            }
        }
    }
    let settings = t3.join("userdata/settings.json");
    if settings.exists() {
        match read_json(&settings) {
            Ok(v) => {
                if let Some(servers) = v.get("mcpServers").and_then(Value::as_object) {
                    for (name, server) in servers {
                        let command = server
                            .pointer("/transport/command")
                            .or_else(|| server.get("command"))
                            .and_then(Value::as_str);
                        if let Some(out) = targets.as_mut().filter(|_| server["enabled"] != false) {
                            out.push(probe::Target::new(
                                name,
                                "T3 Code",
                                server.get("transport").unwrap_or(server),
                            ));
                        }
                        report.add(
                            name,
                            "T3 Code",
                            server["enabled"].as_bool().unwrap_or(true),
                            command,
                            (name == LEGACY && is_legacy(server)).then_some(Action::RemoveT3Legacy),
                        );
                    }
                }
            }
            Err(()) => report.warnings.push("无法读取 T3 Code 环境配置".into()),
        }
    }
    let flags = match cc.filter(|p| p.is_file()).map(cc_flags) {
        Some(Ok(flags)) => flags,
        Some(Err(_)) => {
            report
                .warnings
                .push("CC Switch 数据库不可读，未对比开关".into());
            BTreeMap::new()
        }
        None => BTreeMap::new(),
    };
    report.reconcile(flags);
    if apply {
        if let Some((file, before, _)) = &pending {
            unchanged(file, before)?;
        }
        if changes > 0 {
            unchanged(&path, &raw)?;
            codex::write_config_doc_safely(&path, &doc)?;
            report.applied += changes;
        }
        if let Some((file, before, data)) = pending {
            unchanged(&file, &before)
                .and_then(|_| {
                    claude_config::write_json_atomically_with_backup(&file, &data, ".ai-pm.bak")
                })
                .map_err(|e| format!("已更新 {changes} 处 TOML 路径，插件更新失败：{e}"))?;
            report.applied = report.path_changes;
        }
    }
    Ok(report)
}

pub fn check(t3_override: Option<&str>, action: Option<Action>) -> Result<Report, String> {
    let home = codex::codex_home_dir();
    let t3 = t3code::resolve_t3_home(t3_override);
    let cc = crate::claude_config::home_dir().map(|p| p.join(".cc-switch/cc-switch.db"));
    let root = installed_root();
    let _lock = codex::config_lock()
        .lock()
        .map_err(|_| "获取 Codex 配置锁失败")?;
    let scan = |apply| inspect(&home, &t3, cc.as_deref(), root.as_deref(), apply);
    let applied = match action {
        None => return scan(false),
        Some(Action::RepairPaths) => scan(true)?.applied,
        Some(Action::RemoveT3Legacy) => usize::from(t3code::remove_legacy_mcp(&t3)?),
    };
    if applied > 0 {
        crate::ai_registry::invalidate_all_ai_config_caches();
    }
    let mut report = scan(false)?;
    report.applied = applied;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn write(path: &Path, content: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }

    #[test]
    fn preview_repair_and_rescan_preserve_unrelated_values() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path();
        let old = base.join("WindowsApps/OpenAI.Codex_1_x64__2p2nqsd0c76g0/app/resources");
        let new = base.join("WindowsApps/OpenAI.Codex_2_x64__2p2nqsd0c76g0");
        for file in ["node_repl.exe", "node.exe", "codex-computer-use.exe"] {
            write(&new.join("app/resources").join(file), "fixture");
        }
        let cfg = base.join("config.toml");
        let raw = format!(
            r#"notify = ['{0}/codex-computer-use.exe', 'turn-ended']
[mcp_servers.node_repl]
command = '{0}/node_repl.exe' # keep me
[mcp_servers.node_repl.env]
NODE_REPL_NODE_PATH = '{0}/node.exe'
NODE_REPL_TRUSTED_CODE_PATHS = 'original;{0}/node.exe'
OTHER = '{0}/node.exe'
[plugins."unified-computer-use@openai-bundled"]
enabled = true
"#,
            old.display()
        );
        write(&cfg, &raw);
        let plugin = base.join("plugins/cache/openai-bundled/unified-computer-use/1/.mcp.json");
        let json=json!({"mcpServers":{"cua_repl":{"command":old.join("node_repl.exe"),"env":{"NODE_REPL_NODE_PATH":old.join("node.exe"),"SECRET":"private-value"}}}}).to_string();
        write(&plugin, &json);
        let run = |apply| inspect(base, base, None, Some(&new), apply).unwrap();
        assert_eq!(run(false).path_changes, 6);
        assert!(!base.join("config.toml.ai-pm.bak").exists());
        assert_eq!(fs::read_to_string(&cfg).unwrap(), raw);
        assert_eq!(fs::read_to_string(&plugin).unwrap(), json);
        assert_eq!(run(true).applied, 6);
        assert_eq!(
            fs::read_to_string(base.join("config.toml.ai-pm.bak")).unwrap(),
            raw
        );
        assert_eq!(
            fs::read_to_string(plugin.with_file_name(".mcp.json.ai-pm.bak")).unwrap(),
            json
        );
        let after = fs::read_to_string(cfg).unwrap();
        assert!(after.contains("# keep me") && after.contains("original;"));
        assert!(after.contains(&format!("OTHER = '{}/node.exe'", old.display())));
        assert_eq!(
            read_json(&plugin).unwrap()["mcpServers"]["cua_repl"]["env"]["SECRET"],
            "private-value"
        );
        assert_eq!(run(true).applied, 0);
        assert!(run(false).rows.iter().all(|r| r.issues.is_empty()));
    }

    #[test]
    fn duplicate_sources_and_switch_drift_do_not_expose_secrets() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path();
        write(
            &base.join("config.toml"),
            r#"[mcp_servers.shared]
url="https://example.test/?token=private-value"
[mcp_servers.only]
command="node"
args=["private-value"]
[plugins."p@market"]
enabled=true
"#,
        );
        write(
            &base.join("plugins/cache/market/p/v/.mcp.json"),
            r#"{"mcpServers":{"shared":{},"off":{"enabled":false}}}"#,
        );
        let db = base.join("cc.db");
        Connection::open(&db)
            .unwrap()
            .execute_batch(
                "CREATE TABLE mcp_servers(id TEXT,enabled_codex INTEGER);
            INSERT INTO mcp_servers VALUES ('only',1),('shared',0),('lost',1),('off',0);",
            )
            .unwrap();
        let r = inspect(base, base, Some(&db), None, false).unwrap();
        assert_eq!(r.rows.len(), 4);
        assert_eq!(r.rows.iter().filter(|r| r.issues.len() == 2).count(), 2);
        assert_eq!(r.warnings.len(), 1);
        assert!(r.warnings[0].contains("lost"));
        assert!(!serde_json::to_string(&r).unwrap().contains("private-value"));
    }

    #[test]
    fn only_recognize_retired_binary_in_t3() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("userdata/settings.json");
        for (cmd, legacy) in [
            (r"C:\old\ai-pm-mcp.exe", true),
            ("node", false),
            ("aipm.exe", false),
        ] {
            write(
                &path,
                &json!({"mcpServers":{"ai-project-manager":{"transport":{"command":cmd}}}})
                    .to_string(),
            );
            assert_eq!(t3_legacy_path(tmp.path()).unwrap().is_some(), legacy);
            let report = inspect(tmp.path(), tmp.path(), None, None, false).unwrap();
            assert_eq!(report.rows[0].action.is_some(), legacy);
        }
        write(&path, "{");
        assert!(t3_legacy_path(tmp.path()).is_err());
    }

    #[test]
    fn invalid_or_ambiguous_config_fails_closed() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path();
        write(&base.join("config.toml"), "bad=private-value");
        let err = inspect(base, base, None, None, true).unwrap_err();
        assert!(!err.contains("private-value"));
        assert!(!base.join("config.toml.ai-pm.bak").exists());
        for v in ["a", "b"] {
            write(&base.join(format!("m/p/{v}/.mcp.json")), "{}");
        }
        assert!(plugin_file(base, "p@m").is_err());
        assert!(plugin_file(base, "..@m").is_err());
        assert!(retarget("node", Some(base)).is_none());
        assert!(retarget(
            "C:/WindowsApps/OpenAI.Codex_1_x64__2p2nqsd0c76g0/app/resources/nothing.exe",
            Some(base)
        )
        .is_none());
    }
}
