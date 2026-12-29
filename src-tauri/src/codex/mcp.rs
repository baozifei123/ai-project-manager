use super::*;
use crate::antigravity::add_agy_git_exclude_rule;

pub const PROJECT_CONFIG: &str = ".codex/config.toml";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexSyncReport {
    pub synced_count: usize,
    pub skipped_count: usize,
    pub sse_skipped: usize,
    pub names: Vec<String>,
    pub message: String,
}

pub(crate) fn mcp_table(cfg: &Value) -> Option<Table> {
    if is_sse(cfg) {
        return None;
    }
    let mut tbl = Table::new();
    if let Some(cmd) = cfg.get("command").and_then(|v| v.as_str()) {
        tbl["command"] = toml_edit::value(cmd);
        if let Some(args) = cfg.get("args").and_then(|v| v.as_array()) {
            let mut arr = Array::new();
            for a in args {
                if let Some(s) = a.as_str() {
                    arr.push(s);
                }
            }
            if !arr.is_empty() {
                tbl["args"] = Item::Value(TomlValue::Array(arr));
            }
        }
        if let Some(env_obj) = cfg.get("env").and_then(|v| v.as_object()) {
            if !env_obj.is_empty() {
                let mut env_tbl = Table::new();
                for (ek, ev) in env_obj {
                    if let Some(s) = ev.as_str() {
                        env_tbl[ek] = toml_edit::value(s);
                    }
                }
                tbl["env"] = Item::Table(env_tbl);
            }
        }
    } else if let Some(url) = cfg.get("url").and_then(|v| v.as_str()) {
        tbl["url"] = toml_edit::value(url);
        if let Some(hdrs) = cfg.get("headers").and_then(|v| v.as_object()) {
            if !hdrs.is_empty() {
                let mut h_tbl = Table::new();
                for (hk, hv) in hdrs {
                    if let Some(s) = hv.as_str() {
                        h_tbl[hk] = toml_edit::value(s);
                    }
                }
                tbl["http_headers"] = Item::Table(h_tbl);
            }
        }
    } else {
        return None;
    }

    Some(tbl)
}

pub(crate) fn is_sse(cfg: &Value) -> bool {
    cfg.get("type")
        .and_then(Value::as_str)
        .is_some_and(|s| s.eq_ignore_ascii_case("sse"))
}

pub(crate) fn raw_mcps(path: &Path) -> Result<serde_json::Map<String, Value>, String> {
    let doc = load_config_doc(path)?;
    let mut root: Value =
        toml_edit::de::from_document(doc).map_err(|_| "无法读取 Codex MCP 配置")?;
    let mut entries = root
        .get_mut("mcp_servers")
        .and_then(Value::as_object_mut)
        .map(std::mem::take)
        .unwrap_or_default();
    for cfg in entries.values_mut().filter_map(Value::as_object_mut) {
        if let Some(h) = cfg.remove("http_headers") {
            cfg.insert("headers".into(), h);
        }
    }
    Ok(entries)
}

pub(crate) fn edit_servers<T>(
    project: Option<&str>,
    global: &Path,
    edit: impl FnOnce(&mut dyn toml_edit::TableLike) -> Result<T, String>,
) -> Result<T, String> {
    let _guard = config_lock().lock().map_err(|e| e.to_string())?;
    let path = if let Some(dir) = project {
        if !Path::new(dir).is_dir() {
            return Err("项目目录不存在".into());
        }
        let path = Path::new(dir).join(PROJECT_CONFIG);
        if path_key(&path.to_string_lossy()) == path_key(&global.to_string_lossy()) {
            return Err("项目配置与全局配置路径冲突".into());
        }
        path
    } else {
        global.to_path_buf()
    };
    let mut doc = load_config_doc(&path)?;
    let before = doc.to_string();
    if doc.get("mcp_servers").is_none() {
        let mut t = Table::new();
        t.set_implicit(true);
        doc["mcp_servers"] = Item::Table(t);
    }
    let result = edit(
        doc["mcp_servers"]
            .as_table_like_mut()
            .ok_or("mcp_servers 不是表")?,
    )?;
    if before != doc.to_string() {
        if let Some(dir) = project {
            add_agy_git_exclude_rule(Path::new(dir), PROJECT_CONFIG)?;
            add_agy_git_exclude_rule(Path::new(dir), ".codex/config.toml.ai-pm.bak")?;
        }
        write_config_doc_safely(&path, &doc)?;
        drop(_guard);
        if let Some(dir) = project {
            if global == codex_config_toml_path() {
                ensure_codex_directory_trusted_quietly(dir);
            } else {
                trust_at(global, &[dir.to_string()])?;
            }
        }
    }
    Ok(result)
}

pub fn change_codex_mcp(
    project: Option<&str>,
    name: &str,
    enabled: Option<bool>,
) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("MCP 名称不能为空".into());
    }
    let global = codex_config_toml_path();
    edit_servers(project, &global, |servers| {
        if let Some(on) = enabled {
            if !servers.contains_key(name) {
                if project.is_none() || !raw_mcps(&global)?.contains_key(name) {
                    return Err(format!("未找到 MCP {name}"));
                }
                let mut entry = Table::new();
                entry["enabled"] = toml_edit::value(on);
                servers.insert(name, Item::Table(entry));
            } else {
                let entry = servers
                    .get_mut(name)
                    .and_then(Item::as_table_like_mut)
                    .ok_or("MCP 配置不是表")?;
                if on {
                    entry.remove("enabled");
                    if entry.is_empty() && project.is_some() {
                        servers.remove(name);
                    }
                } else {
                    entry.insert("enabled", toml_edit::value(false));
                }
            }
        } else if servers.remove(name).is_none() {
            return Err(format!("未找到 MCP {name}"));
        }
        Ok(format!("已更新 Codex MCP「{name}」"))
    })
}

pub fn toggle_codex_mcp_server(name: &str, enabled: bool) -> Result<String, String> {
    change_codex_mcp(None, name, Some(enabled))
}
pub fn remove_codex_mcp_server(name: &str) -> Result<String, String> {
    change_codex_mcp(None, name, None)
}

pub fn sync_selected_claude_mcps_to_codex(
    project: &str,
    selections: &[AgyMcpSyncSelection],
    scope: &str,
    overwrite: bool,
) -> Result<CodexSyncReport, String> {
    let sources = collect_claude_raw_mcp_sources(project);
    let cc = crate::claude_config::home_dir()
        .filter(|_| selections.iter().any(|s| s.source_scope == "cc_switch"))
        .map(|h| crate::ai_registry::get_cc_switch_mcps_cached(&h));
    let target = match scope {
        "project" => Some(project),
        "global" => None,
        _ => return Err("目标范围无效".into()),
    };
    edit_servers(target, &codex_config_toml_path(), |servers| {
        let mut names = Vec::new();
        let mut sse_skipped = 0;
        for sel in selections {
            let cfg = if sel.source_scope == "cc_switch" {
                cc.as_ref().and_then(|m| m.get(&sel.name))
            } else {
                sources.get(&format!("{}::{}", sel.source_scope, sel.name))
            };
            let Some(cfg) = cfg else { continue };
            if is_sse(cfg) {
                sse_skipped += 1;
                continue;
            }
            if !overwrite && servers.contains_key(&sel.name) {
                continue;
            }
            if let Some(tbl) = mcp_table(cfg) {
                servers.insert(&sel.name, Item::Table(tbl));
                names.push(sel.name.clone());
            }
        }
        let synced_count = names.len();
        let skipped_count = selections.len() - synced_count;
        Ok(CodexSyncReport{synced_count,skipped_count,sse_skipped,names,
            message:format!("已写入 {synced_count} 项，跳过 {skipped_count} 项（其中 {sse_skipped} 项使用不支持的 SSE 协议）")})
    })
}
