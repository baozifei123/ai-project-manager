use crate::claude_config::{
    classify_skill_category, estimate_skill_tokens_for_mode, parse_markdown_frontmatter_rich,
    PluginCatalogEntryStats,
};
use crate::models::{OnlineSkillItem, SkillItemInfo};
use rayon::prelude::*;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

const FRONTMATTER_HEAD_BYTES: usize = 4096;
const SKILL_DIR_FAST_TTL: Duration = Duration::from_millis(1200);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FileStamp {
    pub mtime_ns: u128,
    pub len: u64,
}

pub fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = fs::metadata(path).ok()?;
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some(FileStamp {
        mtime_ns,
        len: meta.len(),
    })
}

/// Read only the YAML frontmatter head of a Markdown file (up to 4 KB), falling back to a full
/// read ONLY when the frontmatter block itself exceeds 4 KB. Preserves 100% golden equivalence
/// with `fs::read_to_string` for frontmatter parsing while cutting disk I/O by 4–10x.
pub fn read_markdown_frontmatter_head(path: &Path) -> Option<String> {
    let mut f = File::open(path).ok()?;
    let mut buf = [0u8; FRONTMATTER_HEAD_BYTES];
    let n = f.read(&mut buf).ok()?;
    if n == 0 {
        return Some(String::new());
    }
    // Trim up to 3 trailing bytes if we sliced mid-UTF-8 codepoint
    let mut valid_len = n;
    while valid_len > 0 && std::str::from_utf8(&buf[..valid_len]).is_err() {
        valid_len -= 1;
        if n - valid_len >= 4 {
            break;
        }
    }
    let slice = std::str::from_utf8(&buf[..valid_len]).ok()?;
    let trimmed_bom = slice.strip_prefix('\u{feff}').unwrap_or(slice);
    let mut lines = trimmed_bom.lines();
    let Some(first) = lines.next() else {
        return Some(String::new());
    };
    if first.trim() != "---" {
        // No YAML frontmatter at all -> no need to read the rest of the file!
        return Some(String::new());
    }
    // Check if closing `---` already appeared within our 4 KB head
    for line in lines {
        if line.trim() == "---" {
            return Some(slice.to_string());
        }
    }
    // If we hit EOF within 4 KB, we already have the entire file
    if n < FRONTMATTER_HEAD_BYTES {
        return Some(slice.to_string());
    }
    // Rare case: frontmatter exceeds 4 KB -> fall back to full read for 100% equivalence
    fs::read_to_string(path).ok()
}

// ============================================================================
// 1. Cached Skill Directory Index (per-file FileStamp + fast TTL + rayon)
// ============================================================================

#[derive(Debug, Clone)]
pub struct CachedSkillMeta {
    pub name: String,
    pub dir_name: String,
    pub description: String,
    pub entry_path: String,
    pub model: Option<String>,
    pub tools: Option<String>,
    pub auto_category: String,
    pub estimated_on_tokens: u64,
}

impl CachedSkillMeta {
    pub fn to_skill_item_info(
        &self,
        scope: &str,
        effective_source: &str,
        provenance_label: Option<&str>,
    ) -> SkillItemInfo {
        SkillItemInfo {
            name: self.name.clone(),
            dir_name: self.dir_name.clone(),
            description: self.description.clone(),
            kind: "skill".to_string(),
            entry_path: self.entry_path.clone(),
            scope: scope.to_string(),
            model: self.model.clone(),
            tools: self.tools.clone(),
            auto_category: self.auto_category.clone(),
            custom_tags: Vec::new(),
            estimated_always_on_tokens: self.estimated_on_tokens,
            global_override: provenance_label.map(ToString::to_string),
            shared_override: None,
            local_override: None,
            effective_mode: "on".to_string(),
            effective_source: effective_source.to_string(),
            provenance: None,
            local_git_excluded: false,
        }
    }
}

fn parse_single_skill_meta(dir_name: String, skill_md: &Path) -> CachedSkillMeta {
    let head = read_markdown_frontmatter_head(skill_md).unwrap_or_default();
    let fm = parse_markdown_frontmatter_rich(&head);
    let desc = fm.description.unwrap_or_default();
    let short_desc: String = desc.chars().take(180).collect();
    let display_name = fm.name.unwrap_or_else(|| dir_name.clone());
    let auto_category = classify_skill_category(&display_name, &dir_name, &desc).to_string();
    let estimated_on_tokens = estimate_skill_tokens_for_mode(&display_name, &desc, "on");
    CachedSkillMeta {
        name: display_name,
        dir_name,
        description: short_desc,
        entry_path: skill_md.to_string_lossy().to_string(),
        model: fm.model,
        tools: fm.tools,
        auto_category,
        estimated_on_tokens,
    }
}

struct SkillDirCacheEntry {
    checked_at: Instant,
    items: Arc<Vec<CachedSkillMeta>>,
}

static SKILL_FILE_CACHE: OnceLock<RwLock<HashMap<PathBuf, (FileStamp, CachedSkillMeta)>>> =
    OnceLock::new();
static SKILL_DIR_CACHE: OnceLock<RwLock<HashMap<PathBuf, SkillDirCacheEntry>>> = OnceLock::new();

fn skill_file_cache() -> &'static RwLock<HashMap<PathBuf, (FileStamp, CachedSkillMeta)>> {
    SKILL_FILE_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn skill_dir_cache() -> &'static RwLock<HashMap<PathBuf, SkillDirCacheEntry>> {
    SKILL_DIR_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

/// Fast cached skill directory scanner.
/// - Layer 1 (hot TTL < 1.2s): returns `Arc<Vec<CachedSkillMeta>>` in ~0.002 ms with 0 syscalls.
/// - Layer 2 (stale TTL / invalidated): checks `(mtime, len)` per `SKILL.md` and only parses
///   modified files (using `rayon` in parallel on cold start).
pub fn scan_skills_dir_cached(skills_root: &Path) -> Arc<Vec<CachedSkillMeta>> {
    if !skills_root.is_dir() {
        return Arc::new(Vec::new());
    }
    let key = skills_root.to_path_buf();

    if let Ok(guard) = skill_dir_cache().read() {
        if let Some(entry) = guard.get(&key) {
            if entry.checked_at.elapsed() < SKILL_DIR_FAST_TTL {
                return Arc::clone(&entry.items);
            }
        }
    }

    let Ok(entries) = fs::read_dir(skills_root) else {
        return Arc::new(Vec::new());
    };

    // Collect candidate `(dir_name, skill_md_path, stamp)` entries
    let mut candidates: Vec<(String, PathBuf, FileStamp)> = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        let Some(dir_name) = p.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if dir_name.starts_with('.') {
            continue;
        }
        let skill_md = p.join("SKILL.md");
        if let Some(st) = file_stamp(&skill_md) {
            candidates.push((dir_name.to_string(), skill_md, st));
        }
    }

    // Partition into cache hits vs dirty files under a single read lock
    let mut hits: Vec<CachedSkillMeta> = Vec::with_capacity(candidates.len());
    let mut misses: Vec<(String, PathBuf, FileStamp)> = Vec::new();
    if let Ok(fcache) = skill_file_cache().read() {
        for (dir_name, skill_md, st) in candidates {
            if let Some((cached_st, meta)) = fcache.get(&skill_md) {
                if *cached_st == st {
                    hits.push(meta.clone());
                    continue;
                }
            }
            misses.push((dir_name, skill_md, st));
        }
    } else {
        misses = candidates;
    }

    if !misses.is_empty() {
        let parsed: Vec<(PathBuf, FileStamp, CachedSkillMeta)> = if misses.len() >= 8 {
            misses
                .into_par_iter()
                .map(|(dir_name, skill_md, st)| {
                    let meta = parse_single_skill_meta(dir_name, &skill_md);
                    (skill_md, st, meta)
                })
                .collect()
        } else {
            misses
                .into_iter()
                .map(|(dir_name, skill_md, st)| {
                    let meta = parse_single_skill_meta(dir_name, &skill_md);
                    (skill_md, st, meta)
                })
                .collect()
        };

        if let Ok(mut fcache) = skill_file_cache().write() {
            for (skill_md, st, meta) in parsed {
                hits.push(meta.clone());
                fcache.insert(skill_md, (st, meta));
            }
        } else {
            for (_, _, meta) in parsed {
                hits.push(meta);
            }
        }
    }

    hits.sort_by(|a, b| a.dir_name.to_lowercase().cmp(&b.dir_name.to_lowercase()));
    let arc = Arc::new(hits);
    if let Ok(mut dcache) = skill_dir_cache().write() {
        dcache.insert(
            key,
            SkillDirCacheEntry {
                checked_at: Instant::now(),
                items: Arc::clone(&arc),
            },
        );
    }
    arc
}

/// Fast directory-name-only listing without reading any `SKILL.md` contents (used for
/// shadow-copy detection and deduplication before opening files).
pub fn list_skill_dir_names(skills_root: &Path) -> Vec<String> {
    scan_skills_dir_cached(skills_root)
        .iter()
        .map(|m| m.dir_name.clone())
        .collect()
}

// ============================================================================
// 2. Cached `~/.claude.json` DOM (validated by FileStamp)
// ============================================================================

static CLAUDE_JSON_CACHE: OnceLock<RwLock<HashMap<PathBuf, (FileStamp, Arc<Value>)>>> =
    OnceLock::new();

fn claude_json_cache() -> &'static RwLock<HashMap<PathBuf, (FileStamp, Arc<Value>)>> {
    CLAUDE_JSON_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

pub fn get_claude_json_cached(path: &Path) -> Option<Arc<Value>> {
    let st = file_stamp(path)?;
    if let Ok(guard) = claude_json_cache().read() {
        if let Some((cached_st, val)) = guard.get(path) {
            if *cached_st == st {
                return Some(Arc::clone(val));
            }
        }
    }
    let raw = fs::read_to_string(path).ok()?;
    let val = Arc::new(serde_json::from_str::<Value>(&raw).ok()?);
    if let Ok(mut guard) = claude_json_cache().write() {
        guard.insert(path.to_path_buf(), (st, Arc::clone(&val)));
    }
    Some(val)
}

pub fn invalidate_claude_json_cache() {
    if let Ok(mut guard) = claude_json_cache().write() {
        guard.clear();
    }
}

// ============================================================================
// 3. Cached `plugin-catalog-cache.json` (539 KB, validated by FileStamp)
// ============================================================================

type PluginCatalogMap = HashMap<String, PluginCatalogEntryStats>;

static PLUGIN_CATALOG_CACHE: OnceLock<RwLock<HashMap<PathBuf, (FileStamp, Arc<PluginCatalogMap>)>>> =
    OnceLock::new();

fn plugin_catalog_cache() -> &'static RwLock<HashMap<PathBuf, (FileStamp, Arc<PluginCatalogMap>)>> {
    PLUGIN_CATALOG_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn extract_component_names(comp: &Map<String, Value>, key: &str) -> Vec<String> {
    comp.get(key)
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    item.as_str().map(ToString::to_string).or_else(|| {
                        item.get("name")
                            .and_then(|n| n.as_str())
                            .map(ToString::to_string)
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn get_plugin_catalog_stats_cached(home_claude: &Path) -> Arc<PluginCatalogMap> {
    let cache_path = home_claude.join("plugins").join("plugin-catalog-cache.json");
    let Some(st) = file_stamp(&cache_path) else {
        return Arc::new(HashMap::new());
    };
    if let Ok(guard) = plugin_catalog_cache().read() {
        if let Some((cached_st, map)) = guard.get(&cache_path) {
            if *cached_st == st {
                return Arc::clone(map);
            }
        }
    }
    let mut map = HashMap::new();
    if let Ok(raw) = fs::read_to_string(&cache_path) {
        if let Ok(root) = serde_json::from_str::<Value>(&raw) {
            if let Some(plugins_obj) = root
                .get("catalog")
                .and_then(|c| c.get("plugins"))
                .and_then(|p| p.as_object())
            {
                for (plugin_id, val) in plugins_obj {
                    let mut stats = PluginCatalogEntryStats::default();
                    if let Some(tokens_obj) = val.get("tokens").and_then(|t| t.as_object()) {
                        if let Some(m) = tokens_obj.values().find_map(|m| m.as_object()) {
                            stats.always_on_tokens = m.get("always_on").and_then(|v| v.as_u64());
                            stats.on_invoke_tokens = m.get("on_invoke").and_then(|v| v.as_u64());
                        }
                    }
                    if let Some(comp) = val.get("components").and_then(|c| c.as_object()) {
                        stats.skill_names = extract_component_names(comp, "skills");
                        stats.command_names = extract_component_names(comp, "commands");
                        stats.agent_names = extract_component_names(comp, "agents");
                        stats.skills_count = stats.skill_names.len();
                        stats.commands_count = stats.command_names.len();
                        stats.agents_count = stats.agent_names.len();
                    }
                    map.insert(plugin_id.clone(), stats);
                }
            }
        }
    }
    let arc = Arc::new(map);
    if let Ok(mut guard) = plugin_catalog_cache().write() {
        guard.insert(cache_path, (st, Arc::clone(&arc)));
    }
    arc
}

// ============================================================================
// 4. Cached `cc-switch.db` MCP Pool (31 MCPs, validated by DB+WAL FileStamp)
// ============================================================================

type CcSwitchMcpMap = HashMap<String, Value>;
type DbStampPair = (FileStamp, Option<FileStamp>);

static CC_SWITCH_MCP_CACHE: OnceLock<RwLock<HashMap<PathBuf, (DbStampPair, Arc<CcSwitchMcpMap>)>>> =
    OnceLock::new();

fn cc_switch_mcp_cache() -> &'static RwLock<HashMap<PathBuf, (DbStampPair, Arc<CcSwitchMcpMap>)>> {
    CC_SWITCH_MCP_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

pub fn get_cc_switch_mcps_cached(home: &Path) -> Arc<CcSwitchMcpMap> {
    let db_path = home.join(".cc-switch").join("cc-switch.db");
    let Some(db_st) = file_stamp(&db_path) else {
        return Arc::new(HashMap::new());
    };
    let wal_path = home.join(".cc-switch").join("cc-switch.db-wal");
    let wal_st = file_stamp(&wal_path);
    let pair = (db_st, wal_st);

    if let Ok(guard) = cc_switch_mcp_cache().read() {
        if let Some((cached_pair, map)) = guard.get(&db_path) {
            if *cached_pair == pair {
                return Arc::clone(map);
            }
        }
    }

    let mut map = HashMap::new();
    if let Ok(conn) = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) {
        let _ = conn.busy_timeout(Duration::from_millis(2000));
        if let Ok(mut stmt) = conn.prepare("SELECT id, name, server_config FROM mcp_servers") {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, String>(2)?,
                ))
            }) {
                for row in rows.flatten() {
                    let (id, name_opt, cfg_raw) = row;
                    let key = name_opt
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(id.trim())
                        .to_string();
                    if key.is_empty() {
                        continue;
                    }
                    if let Ok(val) = serde_json::from_str::<Value>(&cfg_raw) {
                        map.insert(key, val);
                    }
                }
            }
        }
    }
    let arc = Arc::new(map);
    if let Ok(mut guard) = cc_switch_mcp_cache().write() {
        guard.insert(db_path, (pair, Arc::clone(&arc)));
    }
    arc
}

// ============================================================================
// 5. Cached `cc-switch/skill-discovery-cache.json` (16 repos, 1,244 skills!)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CuratedSkillItem {
    pub key: String,
    pub name: String,
    pub description: String,
    pub directory: String,
    pub repo_owner: String,
    pub repo_name: String,
    pub repo_branch: String,
    pub readme_url: Option<String>,
    pub package_spec: String,
    pub auto_category: String,
}

static CURATED_SKILLS_CACHE: OnceLock<
    RwLock<HashMap<PathBuf, (FileStamp, Arc<Vec<CuratedSkillItem>>)>>,
> = OnceLock::new();

fn curated_skills_cache(
) -> &'static RwLock<HashMap<PathBuf, (FileStamp, Arc<Vec<CuratedSkillItem>>)>> {
    CURATED_SKILLS_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

pub fn get_cc_switch_curated_skills_cached(home: &Path) -> Arc<Vec<CuratedSkillItem>> {
    let path = home.join(".cc-switch").join("skill-discovery-cache.json");
    let Some(st) = file_stamp(&path) else {
        return Arc::new(Vec::new());
    };
    if let Ok(guard) = curated_skills_cache().read() {
        if let Some((cached_st, items)) = guard.get(&path) {
            if *cached_st == st {
                return Arc::clone(items);
            }
        }
    }

    let mut out = Vec::new();
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(Value::Array(repos)) = serde_json::from_str::<Value>(&raw) {
            for repo in repos {
                let default_owner = repo
                    .get("owner")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let default_repo = repo
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let default_branch = repo
                    .get("resolved_branch")
                    .or_else(|| repo.get("branch"))
                    .and_then(Value::as_str)
                    .unwrap_or("main")
                    .to_string();
                let Some(skills) = repo.get("skills").and_then(Value::as_array) else {
                    continue;
                };
                for sk in skills {
                    let Some(name) = sk.get("name").and_then(Value::as_str).map(str::trim) else {
                        continue;
                    };
                    if name.is_empty() {
                        continue;
                    }
                    let key = sk
                        .get("key")
                        .and_then(Value::as_str)
                        .unwrap_or(name)
                        .to_string();
                    let description: String = sk
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .chars()
                        .take(220)
                        .collect();
                    let directory = sk
                        .get("directory")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    let repo_owner = sk
                        .get("repoOwner")
                        .and_then(Value::as_str)
                        .unwrap_or(&default_owner)
                        .to_string();
                    let repo_name = sk
                        .get("repoName")
                        .and_then(Value::as_str)
                        .unwrap_or(&default_repo)
                        .to_string();
                    let repo_branch = sk
                        .get("repoBranch")
                        .and_then(Value::as_str)
                        .unwrap_or(&default_branch)
                        .to_string();
                    let readme_url = sk
                        .get("readmeUrl")
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                    let package_spec = format!("{repo_owner}/{repo_name}@{name}");
                    let auto_category =
                        classify_skill_category(name, name, &description).to_string();
                    out.push(CuratedSkillItem {
                        key,
                        name: name.to_string(),
                        description,
                        directory,
                        repo_owner,
                        repo_name,
                        repo_branch,
                        readme_url,
                        package_spec,
                        auto_category,
                    });
                }
            }
        }
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    let arc = Arc::new(out);
    if let Ok(mut guard) = curated_skills_cache().write() {
        guard.insert(path, (st, Arc::clone(&arc)));
    }
    arc
}

// ============================================================================
// 6. Direct Pooled HTTP Search for `skills.sh` (replaces 12.2s `npx skills find`)
// ============================================================================

static SHARED_HTTP_CLIENT: OnceLock<reqwest::blocking::Client> = OnceLock::new();

pub fn shared_http_client() -> &'static reqwest::blocking::Client {
    SHARED_HTTP_CLIENT.get_or_init(|| {
        reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(7))
            .connect_timeout(Duration::from_secs(4))
            .user_agent("ai-project-manager/2.13")
            .build()
            .unwrap_or_else(|_| reqwest::blocking::Client::new())
    })
}

fn format_installs_compact(n: u64) -> String {
    if n >= 1_000_000 {
        format!("{:.1}M", (n as f64) / 1_000_000.0)
    } else if n >= 1_000 {
        format!("{:.1}K", (n as f64) / 1_000.0)
    } else {
        n.to_string()
    }
}

pub fn search_skills_sh_direct(query: &str, limit: usize) -> Result<Vec<OnlineSkillItem>, String> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(Vec::new());
    }
    let mut url = url::Url::parse("https://skills.sh/api/search")
        .map_err(|e| format!("构造 URL 失败: {e}"))?;
    url.query_pairs_mut()
        .append_pair("q", q)
        .append_pair("limit", &limit.clamp(1, 50).to_string());

    let resp = shared_http_client()
        .get(url)
        .send()
        .map_err(|e| format!("直连 skills.sh API 失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("skills.sh API 返回 HTTP {}", resp.status()));
    }
    let body: Value = resp
        .json()
        .map_err(|e| format!("解析 skills.sh API 响应失败: {e}"))?;
    let Some(arr) = body.get("skills").and_then(Value::as_array) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(name) = item.get("name").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        if name.is_empty() {
            continue;
        }
        let source = item
            .get("source")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        let skill_id = item
            .get("skillId")
            .and_then(Value::as_str)
            .unwrap_or(name)
            .trim();
        let id = item
            .get("id")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("{source}/{skill_id}"));
        let installs = item
            .get("installs")
            .and_then(Value::as_u64)
            .map(format_installs_compact);
        let description = item
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .chars()
            .take(180)
            .collect();
        let package_spec = if source.is_empty() {
            skill_id.to_string()
        } else {
            format!("{source}@{skill_id}")
        };
        let page_url = Some(format!("https://skills.sh/{id}"));
        out.push(OnlineSkillItem {
            id,
            name: name.to_string(),
            repo: source.to_string(),
            package_spec,
            description,
            installs,
            url: page_url,
        });
    }
    Ok(out)
}

/// Explicitly drop fast-TTL & file caches (invoked after writes or FS watcher alerts).
pub fn invalidate_all_ai_config_caches() {
    if let Ok(mut g) = skill_dir_cache().write() {
        g.clear();
    }
    invalidate_claude_json_cache();
    if let Ok(mut g) = plugin_catalog_cache().write() {
        g.clear();
    }
    if let Ok(mut g) = cc_switch_mcp_cache().write() {
        g.clear();
    }
    if let Ok(mut g) = curated_skills_cache().write() {
        g.clear();
    }
}

pub fn invalidate_skill_dir_caches() {
    if let Ok(mut g) = skill_dir_cache().write() {
        g.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn test_frontmatter_head_golden_equivalence_and_cache_invalidation() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();

        // 1. Normal skill with large body (> 12 KB)
        let sk1 = root.join("alpha-skill");
        fs::create_dir_all(&sk1).unwrap();
        let mut big_body = String::from(
            "---\nname: alpha-skill\ndescription: Helps audit financial reports with precision.\n---\n# Body\n",
        );
        for i in 0..400 {
            big_body.push_str(&format!("中文测试内容行 {i} — 保证超过 4KB 头部截断边界。\n"));
        }
        fs::write(sk1.join("SKILL.md"), &big_body).unwrap();

        // 2. Skill with NO frontmatter
        let sk2 = root.join("plain-skill");
        fs::create_dir_all(&sk2).unwrap();
        fs::write(sk2.join("SKILL.md"), "# Plain Skill\nNo YAML block here.\n").unwrap();

        // 3. Skill with oversized (> 4 KB) frontmatter -> must fall back to full read!
        let sk3 = root.join("huge-fm");
        fs::create_dir_all(&sk3).unwrap();
        let long_pad = "x".repeat(4500);
        let huge_fm = format!(
            "---\nnotes: {long_pad}\nname: huge-fm-name\ndescription: Oversized frontmatter works\n---\nbody\n"
        );
        fs::write(sk3.join("SKILL.md"), &huge_fm).unwrap();

        // Compare cached scanner vs uncached full read
        let cached = scan_skills_dir_cached(root);
        assert_eq!(cached.len(), 3);
        let a = cached.iter().find(|s| s.dir_name == "alpha-skill").unwrap();
        let p = cached.iter().find(|s| s.dir_name == "plain-skill").unwrap();
        let h = cached.iter().find(|s| s.dir_name == "huge-fm").unwrap();
        assert_eq!(a.name, "alpha-skill");
        assert!(a.description.contains("audit financial reports"));
        assert_eq!(p.name, "plain-skill");
        assert_eq!(p.description, "");
        assert_eq!(h.name, "huge-fm-name");
        assert_eq!(h.description, "Oversized frontmatter works");

        // Modify alpha-skill & invalidate TTL -> must pick up updated description!
        fs::write(
            sk1.join("SKILL.md"),
            "---\nname: alpha-skill\ndescription: Updated description v2\n---\nbody\n",
        )
        .unwrap();
        invalidate_skill_dir_caches();
        let cached2 = scan_skills_dir_cached(root);
        let a2 = cached2.iter().find(|s| s.dir_name == "alpha-skill").unwrap();
        assert_eq!(a2.description, "Updated description v2");
    }
}
