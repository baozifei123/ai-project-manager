use ai_project_manager_lib::agent_stealth;
use ai_project_manager_lib::db::Database;
use ai_project_manager_lib::models::{
    path_key, ChangeKind, ChangeStatus, CreateChangeItemInput, LifecycleStage, Priority,
    ProjectRecord, UpdateChangeItemInput, UpdateProjectInput,
};
use ai_project_manager_lib::scanner;
use ai_project_manager_lib::t3code::{
    self, T3ProjectBatchRequest, T3ThreadBatchRequest, T3WorktreeCleanRequest,
};
use ai_project_manager_lib::token_usage_range;
use chrono::{Duration, Local};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

const VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Default)]
struct ParsedArgs {
    positionals: Vec<String>,
    flags: HashMap<String, Vec<String>>,
    bools: HashSet<String>,
}

impl ParsedArgs {
    fn parse(raw: &[String]) -> Self {
        let mut out = Self::default();
        let mut i = 0;
        while i < raw.len() {
            let arg = &raw[i];
            if arg == "--" {
                out.positionals.extend(raw[i + 1..].iter().cloned());
                break;
            }
            if let Some(rest) = arg.strip_prefix("--") {
                if let Some((k, v)) = rest.split_once('=') {
                    out.flags.entry(k.to_string()).or_default().push(v.to_string());
                } else if is_known_bool_flag(rest) {
                    out.bools.insert(rest.to_string());
                } else if i + 1 < raw.len() && !raw[i + 1].starts_with("--") {
                    out.flags
                        .entry(rest.to_string())
                        .or_default()
                        .push(raw[i + 1].clone());
                    i += 1;
                } else {
                    out.bools.insert(rest.to_string());
                }
            } else if arg == "-h" {
                out.bools.insert("help".to_string());
            } else if arg == "-V" {
                out.bools.insert("version".to_string());
            } else {
                out.positionals.push(arg.clone());
            }
            i += 1;
        }
        out
    }

    fn has(&self, k: &str) -> bool {
        self.bools.contains(k) || self.flags.contains_key(k)
    }

    fn get(&self, k: &str) -> Option<&str> {
        self.flags.get(k).and_then(|v| v.last()).map(|s| s.as_str())
    }

    fn csv(&self, k: &str) -> Vec<String> {
        let mut out = Vec::new();
        if let Some(vals) = self.flags.get(k) {
            for v in vals {
                for part in v.split(',') {
                    let s = part.trim();
                    if !s.is_empty() {
                        out.push(s.to_string());
                    }
                }
            }
        }
        out
    }
}

fn is_known_bool_flag(name: &str) -> bool {
    matches!(
        name,
        "json"
            | "help"
            | "version"
            | "dry-run"
            | "all"
            | "hidden"
            | "pin"
            | "unpin"
            | "no-pin"
            | "hide"
            | "unhide"
            | "sync"
            | "global"
            | "restore-claude"
            | "force-working"
            | "archived"
            | "unmanaged"
            | "include-running"
            | "include-pinned"
            | "force-dirty"
    )
}

fn resolve_db_path(override_path: Option<&str>) -> PathBuf {
    if let Some(p) = override_path {
        if !p.trim().is_empty() {
            return PathBuf::from(p.trim());
        }
    }
    if let Ok(custom) = std::env::var("AI_PM_DB_PATH") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom);
        }
    }
    if let Some(roaming) = dirs::data_dir() {
        return roaming.join("com.local.ai-project-manager").join("data.db");
    }
    PathBuf::from("data.db")
}

fn resolve_t3_home(db: &Database, override_path: Option<&str>) -> Option<String> {
    if let Some(p) = override_path {
        let t = p.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    db.get_settings()
        .ok()
        .map(|s| s.t3code_home_path.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn project_label(p: &ProjectRecord) -> String {
    p.display_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&p.folder_name)
        .to_string()
}

fn find_project<'a>(projects: &'a [ProjectRecord], target: Option<&str>) -> Option<&'a ProjectRecord> {
    let raw = target
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            std::env::current_dir()
                .ok()
                .map(|p| p.to_string_lossy().to_string())
        })?;

    // 1. Exact ID match
    if let Some(p) = projects.iter().find(|p| p.id == raw) {
        return Some(p);
    }

    // 2. Exact path or subdirectory match
    let key = path_key(&raw);
    if let Some(p) = projects.iter().find(|p| path_key(&p.path) == key) {
        return Some(p);
    }
    let mut best_sub: Option<&ProjectRecord> = None;
    for p in projects {
        let pk = path_key(&p.path);
        let prefix = format!("{pk}\\");
        if key.starts_with(&prefix)
            && best_sub.is_none_or(|b| pk.len() > path_key(&b.path).len())
        {
            best_sub = Some(p);
        }
    }
    if best_sub.is_some() {
        return best_sub;
    }

    // 3. Exact folder/display name match (case-insensitive)
    let ql = raw.to_lowercase();
    if let Some(p) = projects.iter().find(|p| {
        p.folder_name.to_lowercase() == ql
            || p.display_name
                .as_deref()
                .map(|d| d.to_lowercase() == ql)
                .unwrap_or(false)
    }) {
        return Some(p);
    }

    // 4. Substring match on folder/display name/path
    projects.iter().find(|p| {
        p.folder_name.to_lowercase().contains(&ql)
            || p.display_name
                .as_deref()
                .map(|d| d.to_lowercase().contains(&ql))
                .unwrap_or(false)
            || p.path.to_lowercase().contains(&ql)
    })
}

fn require_project<'a>(
    projects: &'a [ProjectRecord],
    target: Option<&str>,
) -> Result<&'a ProjectRecord, String> {
    find_project(projects, target).ok_or_else(|| match target {
        Some(t) => format!("未找到匹配的项目：{t}"),
        None => "当前目录不在已纳管项目中，请传入项目名称、ID 或路径".to_string(),
    })
}

fn parse_stage(s: &str) -> Result<LifecycleStage, String> {
    match s.trim().to_lowercase().as_str() {
        "active" => Ok(LifecycleStage::Active),
        "idea" => Ok(LifecycleStage::Idea),
        "maintained" => Ok(LifecycleStage::Maintained),
        "inbox" => Ok(LifecycleStage::Inbox),
        "paused" => Ok(LifecycleStage::Paused),
        "archived" => Ok(LifecycleStage::Archived),
        other => Err(format!(
            "无效阶段：{other}（可选：active, idea, maintained, inbox, paused, archived）"
        )),
    }
}

fn parse_priority(s: &str) -> Result<Priority, String> {
    match s.trim().to_lowercase().as_str() {
        "high" => Ok(Priority::High),
        "medium" => Ok(Priority::Medium),
        "low" => Ok(Priority::Low),
        other => Err(format!("无效优先级：{other}（可选：high, medium, low）")),
    }
}

fn parse_kind(s: &str) -> Result<ChangeKind, String> {
    match s.trim().to_lowercase().as_str() {
        "feature" => Ok(ChangeKind::Feature),
        "bug" => Ok(ChangeKind::Bug),
        "polish" | "refactor" => Ok(ChangeKind::Polish),
        "chore" => Ok(ChangeKind::Chore),
        other => Err(format!(
            "无效类型：{other}（可选：feature, bug, polish, chore）"
        )),
    }
}

fn parse_change_status(s: &str) -> Result<ChangeStatus, String> {
    match s.trim().to_lowercase().as_str() {
        "open" => Ok(ChangeStatus::Open),
        "in_progress" | "in-progress" | "doing" => Ok(ChangeStatus::InProgress),
        "done" => Ok(ChangeStatus::Done),
        "dropped" => Ok(ChangeStatus::Dropped),
        other => Err(format!(
            "无效待改状态：{other}（可选：open, in_progress, done, dropped）"
        )),
    }
}

fn print_output(as_json: bool, val: &Value, human: &str) {
    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(val).unwrap_or_else(|_| val.to_string())
        );
    } else if !human.is_empty() {
        println!("{human}");
    } else {
        println!(
            "{}",
            serde_json::to_string_pretty(val).unwrap_or_else(|_| val.to_string())
        );
    }
}

fn root_help() -> &'static str {
    r#"aipm - AI 项目管理器命令行控制面 (v2.13.0)

用法:
  aipm <模块> <子命令> [参数] [--json] [--dry-run]

全局选项:
  --json                 输出结构化 JSON（供 AI Agent / 脚本解析）
  --db <path>            指定 SQLite 数据库路径（默认读取桌面端数据库）
  --t3-home <path>       指定 T3 Code 主目录（默认读取设置或 ~/.t3）
  -h, --help             查看帮助
  -V, --version          查看版本

模块总览:
  project   项目查询/改阶段/置顶/隐藏/纳管/移除/扫描
  todo      待改项（需求/Bug）列表/新增/改状态/删除
  log       项目进展日志记录与查询
  stats     本地 Token 消耗统计
  sync      按项目阶段/隐藏/置顶同步 T3 Code 与 Claude 隐身
  restore   恢复项目的 T3 归档与 Claude 会话快照（自动置顶防复隐）
  stealth   Claude Agent 隐身保险箱查询/隐身/恢复/清理 tmp 缓存
  t3        T3 Code 项目/线程/摘要/Worktree 深度治理
  cli       本机项目伴生 CLI 与 ~/.local/bin 工具台账巡检

查看子模块详细帮助:
  aipm project --help
  aipm todo --help
  aipm log --help
  aipm stealth --help
  aipm t3 --help
  aipm cli --help"#
}

fn module_help(module: &str) -> &'static str {
    match module {
        "project" => {
            r#"aipm project - 项目管理

子命令:
  list    [--stage s1,s2] [--group name] [--priority high|medium|low] [--hidden] [--query q]
  show    [<id|name|path>]                       查看项目详情上下文（默认当前目录）
  update  [<id|name|path>] [--stage ...] [--priority ...] [--group ...] [--name ...]
                           [--focus ...] [--pin|--unpin] [--hide|--unhide] [--sync]
  add     <dir-path> [--stage active|...]        手动纳管本地目录
  remove  <id|name|path> [--dry-run]             从管理器移除并加入忽略名单（绝不删磁盘文件）
  scan                                           运行扫描根目录发现新项目"#
        }
        "todo" => {
            r#"aipm todo - 待改项管理

子命令:
  list    [<id|name|path>] [--global] [--all] [--status open|in_progress|done|dropped] [--priority ...]
  add     <title> [--project <target>] [--desc ...] [--kind feature|bug|polish|chore]
                  [--priority high|medium|low] [--pin]
  status  <change-id> <open|in_progress|done|dropped>
  delete  <change-id> [--dry-run]"#
        }
        "log" => {
            r#"aipm log - 项目进展日志

子命令:
  add     <content> [--project <target>] [--focus <new-goal>]
  list    [<id|name|path>] [--limit 10]"#
        }
        "stats" => {
            r#"aipm stats - 统计分析

子命令:
  tokens  [--days 7] [--from YYYY-MM-DD] [--to YYYY-MM-DD]"#
        }
        "sync" => {
            r#"aipm sync - 工作台 ↔ 会话中心双向无损联动

用法:
  aipm sync [<id|name|path>] [--all] [--pull] [--restore-claude] [--dry-run]

说明:
  - 默认：单项目或 --all 全量三方基线双向同步（AI-PM ↔ T3 Code 置顶/归档/解归档 + 级联 T3 线程快照 + Claude 隐身保险箱）。
  - --pull：仅执行 T3 Code → AI-PM 的反向状态拉取（置顶与归档/恢复同步到 AI-PM，不写 T3）。
  - 默认跳过运行中会话、绝不删除历史对话。建议批量执行前先加 --dry-run 预演。"#
        }
        "restore" => {
            r#"aipm restore - 恢复单个项目的关联会话

用法:
  aipm restore [<id|name|path>]

说明:
  若项目在 T3 中已归档则恢复，并按 project_t3_archive_snapshots 快照精确解归档
  其级联归档的 T3 线程，同时恢复最多 3 条（无快照则兜底最近 1 条）Claude 会话
  且自动置顶防 autoHide 复隐。"#
        }
        "stealth" => {
            r#"aipm stealth - Claude Agent 隐身保险箱与缓存治理

子命令:
  status     [--project <target>]
  hide       [--project <target> | --ids id1,id2] [--force-working] [--dry-run]
  restore    [--project <target> | --ids id1,id2] [--pin|--no-pin]
  clean-tmp  [--dry-run]                         安全清理已停止任务的 tmp/ 缓存"#
        }
        "t3" => {
            r#"aipm t3 - T3 Code 深度治理

子命令:
  status                                         查看 T3 环境与线程/项目统计
  projects        [--archived] [--unmanaged]     列出 T3 项目或未纳管候选目录
  threads         [--project <target>] [--status active|running|settled|archived|all]
                  [--query <q>] [--limit 30]
  thread-action   <archive|unarchive|settle|unsettle|pin|unpin>
                  --ids id1,id2 [--include-running] [--include-pinned] [--dry-run]
  project-action  <archive|unarchive|pin|unpin> --ids id1,id2 [--dry-run]
  summary         <thread-id>                    提取单条 T3 线程摘要
  worktrees scan                                 扫描孤立/陈旧 Worktree 目录
  worktrees clean --paths p1,p2 [--force-dirty] [--dry-run]"#
        }
        "cli" => {
            r#"aipm cli - 项目伴生 CLI 与本机工具台账

子命令:
  list    [--probe]                              列出已绑定项目 CLI、陈旧状态、未归属 ~/.local/bin 工具及第三方 CLI Skill
                                                 加 --probe 时并发实测各命令 --version（默认 0 子进程）"#
        }
        _ => root_help(),
    }
}

fn handle_project(db: &Database, sub: &str, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    match sub {
        "list" | "ls" => {
            let projects = db.list_projects()?;
            let counts = db.project_counts()?;
            let stage_filters: HashSet<String> = args
                .csv("stage")
                .into_iter()
                .map(|s| s.to_lowercase())
                .collect();
            let group_filter = args.get("group").map(|s| s.to_lowercase());
            let priority_filter = args.get("priority").map(|s| s.to_lowercase());
            let query_filter = args.get("query").map(|s| s.to_lowercase());
            let include_hidden = args.has("hidden") || args.has("all");

            let mut items = Vec::new();
            let mut lines = Vec::new();
            for p in projects {
                if !include_hidden && p.is_hidden {
                    continue;
                }
                if !stage_filters.is_empty() && !stage_filters.contains(p.stage.as_str()) {
                    continue;
                }
                if let Some(ref g) = group_filter {
                    if p.group_name.as_deref().unwrap_or("").to_lowercase() != *g {
                        continue;
                    }
                }
                if let Some(ref pr) = priority_filter {
                    if p.priority.as_str() != pr.as_str() {
                        continue;
                    }
                }
                if let Some(ref q) = query_filter {
                    let hit = project_label(&p).to_lowercase().contains(q)
                        || p.folder_name.to_lowercase().contains(q)
                        || p.path.to_lowercase().contains(q)
                        || p.current_focus.to_lowercase().contains(q);
                    if !hit {
                        continue;
                    }
                }
                let c = counts.get(&p.id).cloned().unwrap_or_default();
                let label = project_label(&p);
                lines.push(format!(
                    "[{}] {}{}{} | 待改 {} (进行中 {}) | {}",
                    p.stage.as_str(),
                    if p.is_pinned { "★ " } else { "" },
                    label,
                    if p.is_hidden { " [隐藏]" } else { "" },
                    c.open_changes + c.in_progress_changes,
                    c.in_progress_changes,
                    p.path
                ));
                items.push(json!({
                    "id": p.id,
                    "name": label,
                    "folderName": p.folder_name,
                    "path": p.path,
                    "stage": p.stage.as_str(),
                    "priority": p.priority.as_str(),
                    "groupName": p.group_name,
                    "isPinned": p.is_pinned,
                    "isHidden": p.is_hidden,
                    "currentFocus": p.current_focus,
                    "openChanges": c.open_changes,
                    "inProgressChanges": c.in_progress_changes,
                    "highPriorityChanges": c.high_priority_changes,
                    "updatedAt": p.updated_at,
                }));
            }
            let total = items.len();
            let val = json!({ "ok": true, "total": total, "projects": items });
            let human = if lines.is_empty() {
                "暂无匹配项目".to_string()
            } else {
                format!("共 {total} 个项目：\n{}", lines.join("\n"))
            };
            print_output(as_json, &val, &human);
            Ok(())
        }

        "show" | "status" => {
            let projects = db.list_projects()?;
            let target = args.get("project").or_else(|| args.positionals.first().map(|s| s.as_str()));
            let p = require_project(&projects, target)?;
            let changes = db.list_change_items(&p.id)?;
            let progress = db.list_progress_entries(&p.id)?;
            let active_changes: Vec<_> = changes
                .into_iter()
                .filter(|c| matches!(c.status, ChangeStatus::Open | ChangeStatus::InProgress))
                .collect();
            let recent_progress: Vec<_> = progress.into_iter().take(10).collect();

            let t3_home = resolve_t3_home(db, args.get("t3-home"));
            let t3_map = t3code::list_t3_project_activity_map(t3_home.as_deref(), &projects)
                .unwrap_or_default();
            let t3_act = t3_map.get(&path_key(&p.path));

            let pk = path_key(&p.path);
            let prefix = format!("{pk}\\");
            let stealth_summary = agent_stealth::inspect_agent_stealth_state().ok().map(|ov| {
                let mut vis = 0usize;
                let mut live = 0usize;
                let mut hid = 0usize;
                for a in &ov.visible_agents {
                    if a.cwd.as_deref().is_some_and(|c| {
                        let ck = path_key(c);
                        ck == pk || ck.starts_with(&prefix)
                    }) {
                        vis += 1;
                        if a.is_live {
                            live += 1;
                        }
                    }
                }
                for h in &ov.hidden_agents {
                    if h.record.cwd.as_deref().is_some_and(|c| {
                        let ck = path_key(c);
                        ck == pk || ck.starts_with(&prefix)
                    }) {
                        hid += 1;
                    }
                }
                json!({ "visible": vis, "live": live, "hidden": hid })
            });
            let codex_active_count = ai_project_manager_lib::codex::list_codex_sessions(false)
                .ok()
                .map(|rows| {
                    rows.into_iter()
                        .filter(|s| {
                            s.cwd.as_deref().is_some_and(|c| {
                                let ck = path_key(c);
                                ck == pk || ck.starts_with(&prefix)
                            })
                        })
                        .count()
                })
                .unwrap_or(0);

            let label = project_label(p);
            let val = json!({
                "ok": true,
                "project": {
                    "id": p.id,
                    "name": label,
                    "folderName": p.folder_name,
                    "path": p.path,
                    "stage": p.stage.as_str(),
                    "priority": p.priority.as_str(),
                    "groupName": p.group_name,
                    "isPinned": p.is_pinned,
                    "isHidden": p.is_hidden,
                    "currentFocus": p.current_focus,
                    "tags": p.tags,
                    "updatedAt": p.updated_at,
                },
                "activeChanges": active_changes,
                "recentProgress": recent_progress,
                "claudeStealth": stealth_summary,
                "t3Activity": t3_act,
                "codexSessions": codex_active_count,
            });
            let focus_display = if p.current_focus.trim().is_empty() {
                "未填写"
            } else {
                p.current_focus.as_str()
            };
            let human = format!(
                "{} [{}] ({})\n路径: {}\n目标: {}\n未完成待改: {} 条 · 近期进展: {} 条",
                label,
                p.stage.as_str(),
                p.priority.as_str(),
                p.path,
                focus_display,
                active_changes.len(),
                recent_progress.len(),
            );
            print_output(as_json, &val, &human);
            Ok(())
        }

        "update" => {
            let projects = db.list_projects()?;
            let target = args.get("project").or_else(|| args.positionals.first().map(|s| s.as_str()));
            let p = require_project(&projects, target)?;

            let stage = args.get("stage").map(parse_stage).transpose()?;
            let priority = args.get("priority").map(parse_priority).transpose()?;
            let group_name = args.get("group").map(|s| s.to_string());
            let display_name = args.get("name").map(|s| s.to_string());
            let current_focus = args.get("focus").map(|s| s.to_string());
            let is_pinned = if args.has("pin") {
                Some(true)
            } else if args.has("unpin") {
                Some(false)
            } else {
                None
            };
            let is_hidden = if args.has("hide") {
                Some(true)
            } else if args.has("unhide") {
                Some(false)
            } else {
                None
            };

            if stage.is_none()
                && priority.is_none()
                && group_name.is_none()
                && display_name.is_none()
                && current_focus.is_none()
                && is_pinned.is_none()
                && is_hidden.is_none()
            {
                return Err(
                    "请至少指定一项更新参数（--stage / --priority / --group / --name / --focus / --pin / --unpin / --hide / --unhide）"
                        .to_string(),
                );
            }

            let prev_stage = p.stage.clone();
            let was_hidden = p.is_hidden;
            let updated = db.update_project(UpdateProjectInput {
                id: p.id.clone(),
                display_name,
                stage: stage.clone(),
                project_kind: None,
                priority,
                group_name,
                current_focus,
                tags: None,
                is_pinned,
                is_hidden,
                skip_github_check: None,
                skip_version_check: None,
                skip_review_check: None,
                custom_commands: None,
                preferred_ai_engine: None,
            })?;

            let mut sync_report = None;
            if args.has("sync") {
                let refreshed = db.list_projects()?;
                let t3_home = resolve_t3_home(db, args.get("t3-home"));
                let restore_claude = updated.stage == LifecycleStage::Active
                    && !updated.is_hidden
                    && (was_hidden
                        || matches!(
                            prev_stage,
                            LifecycleStage::Archived | LifecycleStage::Paused
                        ));
                let ids = vec![updated.id.clone()];
                sync_report = Some(t3code::sync_projects_to_sessions(
                    db,
                    None,
                    &refreshed,
                    Some(&ids),
                    restore_claude,
                    t3_home.as_deref(),
                    false,
                )?);
            }

            let label = project_label(&updated);
            let val = json!({
                "ok": true,
                "project": {
                    "id": updated.id,
                    "name": label,
                    "stage": updated.stage.as_str(),
                    "priority": updated.priority.as_str(),
                    "groupName": updated.group_name,
                    "isPinned": updated.is_pinned,
                    "isHidden": updated.is_hidden,
                    "currentFocus": updated.current_focus,
                },
                "syncReport": sync_report,
            });
            let human = match &sync_report {
                Some(sr) => format!(
                    "已更新项目「{}」（阶段: {} · 优先级: {}）\n{}",
                    label,
                    updated.stage.as_str(),
                    updated.priority.as_str(),
                    sr.message
                ),
                None => format!(
                    "已更新项目「{}」（阶段: {} · 优先级: {}）",
                    label,
                    updated.stage.as_str(),
                    updated.priority.as_str()
                ),
            };
            print_output(as_json, &val, &human);
            Ok(())
        }

        "add" => {
            let raw_path = args
                .positionals
                .first()
                .map(|s| s.as_str())
                .ok_or_else(|| "请提供要纳管的目录路径：aipm project add <path>".to_string())?;
            if !Path::new(raw_path).is_dir() {
                return Err(format!("目录不存在：{raw_path}"));
            }
            let _ = db.unignore_path(raw_path);
            let mut rec = db.upsert_discovered_project(raw_path, true)?;
            if let Some(st_raw) = args.get("stage") {
                let st = parse_stage(st_raw)?;
                rec = db.update_project(UpdateProjectInput {
                    id: rec.id.clone(),
                    display_name: None,
                    stage: Some(st),
                    project_kind: None,
                    priority: None,
                    group_name: None,
                    current_focus: None,
                    tags: None,
                    is_pinned: None,
                    is_hidden: None,
                    skip_github_check: None,
                    skip_version_check: None,
                    skip_review_check: None,
                    custom_commands: None,
                    preferred_ai_engine: None,
                })?;
            }
            let val = json!({
                "ok": true,
                "project": {
                    "id": rec.id,
                    "name": project_label(&rec),
                    "path": rec.path,
                    "stage": rec.stage.as_str(),
                }
            });
            print_output(
                as_json,
                &val,
                &format!("已纳管项目「{}」({})", project_label(&rec), rec.path),
            );
            Ok(())
        }

        "remove" => {
            let projects = db.list_projects()?;
            let target = args.get("project").or_else(|| args.positionals.first().map(|s| s.as_str()));
            let p = require_project(&projects, target)?;
            let label = project_label(p);
            if args.has("dry-run") {
                let val = json!({
                    "ok": true,
                    "dryRun": true,
                    "action": "remove_project_from_manager",
                    "project": { "id": p.id, "name": label, "path": p.path },
                    "note": "仅从管理器移除并加入忽略名单，不会删除任何磁盘文件"
                });
                print_output(
                    as_json,
                    &val,
                    &format!("[预演] 将从管理器移除「{label}」({}) 并加入忽略名单（不删磁盘文件）", p.path),
                );
                return Ok(());
            }
            db.remove_project_from_manager(&p.id)?;
            let val = json!({
                "ok": true,
                "removed": { "id": p.id, "name": label, "path": p.path },
                "ignored": true,
            });
            print_output(
                as_json,
                &val,
                &format!("已从管理器移除「{label}」并加入忽略名单（磁盘文件未改动）"),
            );
            Ok(())
        }

        "scan" => {
            let views = scanner::sync_and_scan_all(db)?;
            let val = json!({ "ok": true, "total": views.len() });
            print_output(
                as_json,
                &val,
                &format!("扫描完成，当前共管理 {} 个项目", views.len()),
            );
            Ok(())
        }

        _ => Err(format!(
            "未知 project 子命令：{sub}\n\n{}",
            module_help("project")
        )),
    }
}

fn handle_todo(db: &Database, sub: &str, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    match sub {
        "list" | "ls" => {
            let projects = db.list_projects()?;
            let include_all = args.has("all");
            let status_filter = args.get("status").map(parse_change_status).transpose()?;
            let priority_filter = args.get("priority").map(parse_priority).transpose()?;
            let target_arg = args.get("project").or_else(|| args.positionals.first().map(|s| s.as_str()));

            if !args.has("global") {
                if let Some(p) = find_project(&projects, target_arg) {
                    let mut items = db.list_change_items(&p.id)?;
                    items.retain(|c| {
                        if let Some(ref st) = status_filter {
                            if &c.status != st {
                                return false;
                            }
                        } else if !include_all
                            && !matches!(c.status, ChangeStatus::Open | ChangeStatus::InProgress)
                        {
                            return false;
                        }
                        if let Some(ref pr) = priority_filter {
                            if &c.priority != pr {
                                return false;
                            }
                        }
                        true
                    });
                    let lines: Vec<String> = items
                        .iter()
                        .map(|c| {
                            format!(
                                "[{}|{}] {}  (id: {})",
                                c.status.as_str(),
                                c.priority.as_str(),
                                c.title,
                                c.id
                            )
                        })
                        .collect();
                    let val = json!({
                        "ok": true,
                        "scope": "project",
                        "projectId": p.id,
                        "projectName": project_label(p),
                        "total": items.len(),
                        "items": items,
                    });
                    let human = if lines.is_empty() {
                        format!("项目「{}」暂无匹配待改项", project_label(p))
                    } else {
                        format!(
                            "项目「{}」共 {} 条待改项：\n{}",
                            project_label(p),
                            lines.len(),
                            lines.join("\n")
                        )
                    };
                    print_output(as_json, &val, &human);
                    return Ok(());
                } else if let Some(t) = target_arg {
                    return Err(format!("未找到匹配的项目：{t}"));
                }
            }

            let mut items = db.list_global_change_items(include_all || status_filter.is_some())?;
            items.retain(|g| {
                if let Some(ref st) = status_filter {
                    if &g.item.status != st {
                        return false;
                    }
                }
                if let Some(ref pr) = priority_filter {
                    if &g.item.priority != pr {
                        return false;
                    }
                }
                true
            });
            let lines: Vec<String> = items
                .iter()
                .map(|g| {
                    format!(
                        "[{}|{}] {} · {}  (id: {})",
                        g.item.status.as_str(),
                        g.item.priority.as_str(),
                        g.project_name,
                        g.item.title,
                        g.item.id
                    )
                })
                .collect();
            let val = json!({
                "ok": true,
                "scope": "global",
                "total": items.len(),
                "items": items,
            });
            let human = if lines.is_empty() {
                "全局暂无匹配待改项".to_string()
            } else {
                format!("全局共 {} 条待改项：\n{}", lines.len(), lines.join("\n"))
            };
            print_output(as_json, &val, &human);
            Ok(())
        }

        "add" => {
            let title = args
                .positionals
                .first()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "请提供待改项标题：aipm todo add \"标题\" [--project <target>]".to_string())?;
            let projects = db.list_projects()?;
            let p = require_project(&projects, args.get("project"))?;
            let kind = args.get("kind").map(parse_kind).transpose()?;
            let priority = args.get("priority").map(parse_priority).transpose()?;
            let created = db.create_change_item(CreateChangeItemInput {
                project_id: p.id.clone(),
                title: title.to_string(),
                description: args.get("desc").map(|s| s.to_string()),
                kind,
                priority,
                tags: None,
                pin_to_top: if args.has("pin") { Some(true) } else { None },
            })?;
            let val = json!({
                "ok": true,
                "projectName": project_label(p),
                "item": created,
            });
            print_output(
                as_json,
                &val,
                &format!(
                    "已在「{}」创建待改项「{}」(id: {})",
                    project_label(p),
                    created.title,
                    created.id
                ),
            );
            Ok(())
        }

        "status" => {
            let id = args
                .positionals
                .first()
                .ok_or_else(|| "请提供待改项 ID 与目标状态：aipm todo status <id> <open|in_progress|done|dropped>".to_string())?;
            let st_str = args
                .positionals
                .get(1)
                .ok_or_else(|| "请提供目标状态：open | in_progress | done | dropped".to_string())?;
            let status = parse_change_status(st_str)?;
            let updated = db.update_change_item(UpdateChangeItemInput {
                id: id.clone(),
                title: None,
                description: None,
                kind: None,
                priority: None,
                status: Some(status),
                tags: None,
            })?;
            let val = json!({ "ok": true, "item": updated });
            print_output(
                as_json,
                &val,
                &format!("已将待改项「{}」更新为 {}", updated.title, updated.status.as_str()),
            );
            Ok(())
        }

        "delete" | "rm" => {
            let id = args
                .positionals
                .first()
                .ok_or_else(|| "请提供待改项 ID：aipm todo delete <id> [--dry-run]".to_string())?;
            if args.has("dry-run") {
                let val = json!({
                    "ok": true,
                    "dryRun": true,
                    "action": "delete_change_item",
                    "id": id,
                });
                print_output(as_json, &val, &format!("[预演] 将删除待改项 {id}"));
                return Ok(());
            }
            db.delete_change_item(id)?;
            let val = json!({ "ok": true, "deletedId": id });
            print_output(as_json, &val, &format!("已删除待改项 {id}"));
            Ok(())
        }

        _ => Err(format!("未知 todo 子命令：{sub}\n\n{}", module_help("todo"))),
    }
}

fn handle_log(db: &Database, sub: &str, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    let projects = db.list_projects()?;
    match sub {
        "add" => {
            let content = args
                .positionals
                .first()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "请提供进展内容：aipm log add \"内容\" [--project <target>]".to_string())?;
            let p = require_project(&projects, args.get("project"))?;
            let entry = db.add_progress_entry(&p.id, content)?;
            if let Some(focus) = args.get("focus") {
                let _ = db.update_project(UpdateProjectInput {
                    id: p.id.clone(),
                    display_name: None,
                    stage: None,
                    project_kind: None,
                    priority: None,
                    group_name: None,
                    current_focus: Some(focus.to_string()),
                    tags: None,
                    is_pinned: None,
                    is_hidden: None,
                    skip_github_check: None,
                    skip_version_check: None,
                    skip_review_check: None,
                    custom_commands: None,
                    preferred_ai_engine: None,
                });
            }
            let val = json!({
                "ok": true,
                "projectName": project_label(p),
                "entry": entry,
            });
            print_output(
                as_json,
                &val,
                &format!("已在「{}」记录进展：{}", project_label(p), entry.content),
            );
            Ok(())
        }

        "list" | "ls" => {
            let target = args.get("project").or_else(|| args.positionals.first().map(|s| s.as_str()));
            let p = require_project(&projects, target)?;
            let limit: usize = args
                .get("limit")
                .and_then(|s| s.parse().ok())
                .unwrap_or(10)
                .clamp(1, 200);
            let entries: Vec<_> = db
                .list_progress_entries(&p.id)?
                .into_iter()
                .take(limit)
                .collect();
            let lines: Vec<String> = entries
                .iter()
                .map(|e| format!("[{}] {}", &e.created_at[..e.created_at.len().min(19)], e.content))
                .collect();
            let val = json!({
                "ok": true,
                "projectId": p.id,
                "projectName": project_label(p),
                "total": entries.len(),
                "entries": entries,
            });
            let human = if lines.is_empty() {
                format!("项目「{}」暂无进展记录", project_label(p))
            } else {
                format!("项目「{}」最近 {} 条进展：\n{}", project_label(p), lines.len(), lines.join("\n"))
            };
            print_output(as_json, &val, &human);
            Ok(())
        }

        _ => Err(format!("未知 log 子命令：{sub}\n\n{}", module_help("log"))),
    }
}

fn handle_stats(db: &Database, sub: &str, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    match sub {
        "tokens" => {
            let today = Local::now().date_naive();
            let days: i64 = args
                .get("days")
                .and_then(|s| s.parse().ok())
                .unwrap_or(7)
                .clamp(1, 365);
            let from = args
                .get("from")
                .map(|s| s.to_string())
                .unwrap_or_else(|| (today - Duration::days(days - 1)).format("%Y-%m-%d").to_string());
            let to = args
                .get("to")
                .map(|s| s.to_string())
                .unwrap_or_else(|| today.format("%Y-%m-%d").to_string());
            let report = token_usage_range::get_token_usage_range(db, &from, &to)?;
            let mut total_tokens: u64 = 0;
            let mut total_messages: u64 = 0;
            let mut total_cost: f64 = 0.0;
            let mut by_project: HashMap<String, (u64, f64)> = HashMap::new();
            for row in &report.rows {
                if row.date.as_str() >= from.as_str() && row.date.as_str() <= to.as_str() {
                    let row_tokens = row.usage.total_tokens();
                    total_tokens += row_tokens;
                    total_messages += row.usage.messages;
                    total_cost += row.usage.cost_usd;
                    let entry = by_project
                        .entry(row.project_name.clone())
                        .or_insert((0, 0.0));
                    entry.0 += row_tokens;
                    entry.1 += row.usage.cost_usd;
                }
            }
            let mut top_projects: Vec<_> = by_project.into_iter().collect();
            top_projects.sort_by_key(|a| std::cmp::Reverse(a.1 .0));
            top_projects.truncate(10);
            let top_json: Vec<Value> = top_projects
                .iter()
                .map(|(name, (toks, cost))| {
                    json!({ "project": name, "totalTokens": toks, "estimatedCostUsd": cost })
                })
                .collect();
            let val = json!({
                "ok": true,
                "startDate": from,
                "endDate": to,
                "totalTokens": total_tokens,
                "totalMessages": total_messages,
                "estimatedCostUsd": total_cost,
                "topProjects": top_json,
                "coverage": report.coverage,
            });
            let human = format!(
                "Token 统计 ({} ~ {})：总计 {} tokens · {} 条消息 · 预估费用 ${:.2}",
                from, to, total_tokens, total_messages, total_cost
            );
            print_output(as_json, &val, &human);
            Ok(())
        }
        _ => Err(format!("未知 stats 子命令：{sub}\n\n{}", module_help("stats"))),
    }
}

fn handle_sync(db: &Database, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    let projects = db.list_projects()?;
    let t3_home = resolve_t3_home(db, args.get("t3-home"));
    let dry_run = args.has("dry-run");
    let restore_claude = args.has("restore-claude");

    if args.has("pull") {
        let rep = t3code::pull_t3_state_to_ai_pm(db, &projects, t3_home.as_deref(), dry_run)?;
        let val = json!({ "ok": rep.errors.is_empty(), "dryRun": dry_run, "mode": "pull", "report": rep });
        print_output(as_json, &val, &rep.message);
        return Ok(());
    }

    let target_ids: Option<Vec<String>> = if args.has("all") {
        None
    } else {
        let target = args.get("project").or_else(|| args.positionals.first().map(|s| s.as_str()));
        let p = require_project(&projects, target)?;
        Some(vec![p.id.clone()])
    };

    let rep = t3code::sync_projects_to_sessions(
        db,
        None,
        &projects,
        target_ids.as_deref(),
        restore_claude,
        t3_home.as_deref(),
        dry_run,
    )?;
    let val = json!({ "ok": rep.errors.is_empty(), "dryRun": dry_run, "report": rep });
    print_output(as_json, &val, &rep.message);
    Ok(())
}

fn handle_restore(db: &Database, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    let projects = db.list_projects()?;
    let target = args.get("project").or_else(|| args.positionals.first().map(|s| s.as_str()));
    let p = require_project(&projects, target)?;
    let t3_home = resolve_t3_home(db, args.get("t3-home"));

    let rep = t3code::restore_project_sessions(db, None, &projects, &p.id, t3_home.as_deref())?;
    let val = json!({ "ok": rep.errors.is_empty(), "projectName": project_label(p), "report": rep });
    print_output(as_json, &val, &rep.message);
    Ok(())
}

fn handle_stealth(db: &Database, sub: &str, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    match sub {
        "status" => {
            let ov = agent_stealth::inspect_agent_stealth_state()?;
            if let Some(target) = args.get("project").or_else(|| args.positionals.first().map(|s| s.as_str())) {
                let projects = db.list_projects()?;
                let p = require_project(&projects, Some(target))?;
                let pk = path_key(&p.path);
                let prefix = format!("{pk}\\");
                let vis: Vec<_> = ov
                    .visible_agents
                    .iter()
                    .filter(|a| {
                        a.cwd.as_deref().is_some_and(|c| {
                            let ck = path_key(c);
                            ck == pk || ck.starts_with(&prefix)
                        })
                    })
                    .collect();
                let hid: Vec<_> = ov
                    .hidden_agents
                    .iter()
                    .filter(|h| {
                        h.record.cwd.as_deref().is_some_and(|c| {
                            let ck = path_key(c);
                            ck == pk || ck.starts_with(&prefix)
                        })
                    })
                    .collect();
                let val = json!({
                    "ok": true,
                    "projectName": project_label(p),
                    "path": p.path,
                    "visibleCount": vis.len(),
                    "hiddenCount": hid.len(),
                    "visibleAgents": vis,
                    "hiddenAgents": hid,
                });
                print_output(
                    as_json,
                    &val,
                    &format!(
                        "项目「{}」Claude 会话：可见 {} 条 · 已隐身 {} 条",
                        project_label(p),
                        vis.len(),
                        hid.len()
                    ),
                );
                return Ok(());
            }
            let live_count = ov.visible_agents.iter().filter(|a| a.is_live).count();
            let val = json!({
                "ok": true,
                "stealthActive": ov.stealth_active,
                "visibleCount": ov.visible_agents.len(),
                "liveCount": live_count,
                "hiddenCount": ov.hidden_count,
                "agyCount": ov.agy_sessions.len(),
                "autoHideEnabled": ov.auto_hide_enabled,
                "autoHideHours": ov.auto_hide_hours,
            });
            print_output(
                as_json,
                &val,
                &format!(
                    "Claude 会话：可见 {}（在线 {}）· 已隐身 {} · AGY 会话 {}",
                    ov.visible_agents.len(),
                    live_count,
                    ov.hidden_count,
                    ov.agy_sessions.len()
                ),
            );
            Ok(())
        }

        "hide" => {
            let force = args.has("force-working");
            let ids = args.csv("ids");
            if !ids.is_empty() {
                if args.has("dry-run") {
                    let val = json!({
                        "ok": true,
                        "dryRun": true,
                        "action": "hide_agent_sessions",
                        "ids": ids,
                        "forceWorking": force,
                    });
                    print_output(
                        as_json,
                        &val,
                        &format!("[预演] 将隐身 {} 条指定 Claude 会话", ids.len()),
                    );
                    return Ok(());
                }
                let rep = agent_stealth::hide_agent_sessions(&ids, force)?;
                let val = json!({ "ok": rep.failed.is_empty(), "report": rep });
                print_output(as_json, &val, &rep.message);
                return Ok(());
            }
            let projects = db.list_projects()?;
            let target = args.get("project").or_else(|| args.positionals.first().map(|s| s.as_str()));
            let p = require_project(&projects, target)?;
            if args.has("dry-run") {
                let ov = agent_stealth::inspect_agent_stealth_state()?;
                let pk = path_key(&p.path);
                let prefix = format!("{pk}\\");
                let candidates: Vec<String> = ov
                    .visible_agents
                    .iter()
                    .filter(|a| {
                        a.cwd.as_deref().is_some_and(|c| {
                            let ck = path_key(c);
                            ck == pk || ck.starts_with(&prefix)
                        }) && (force || !(a.is_live && (a.state == "working" || a.state == "blocked")))
                    })
                    .map(|a| a.id.clone())
                    .collect();
                let val = json!({
                    "ok": true,
                    "dryRun": true,
                    "projectName": project_label(p),
                    "candidateIds": candidates,
                    "forceWorking": force,
                });
                print_output(
                    as_json,
                    &val,
                    &format!(
                        "[预演] 将隐身「{}」的 {} 条 Claude 会话",
                        project_label(p),
                        candidates.len()
                    ),
                );
                return Ok(());
            }
            let rep = agent_stealth::hide_project_agent_sessions(&p.path, force)?;
            let val = json!({ "ok": rep.failed.is_empty(), "report": rep });
            print_output(as_json, &val, &rep.message);
            Ok(())
        }

        "restore" => {
            let pin_after = if args.has("pin") {
                Some(true)
            } else if args.has("no-pin") {
                Some(false)
            } else {
                None
            };
            let ids = args.csv("ids");
            if !ids.is_empty() {
                let rep = agent_stealth::restore_agent_sessions(&ids, pin_after)?;
                let val = json!({ "ok": rep.failed.is_empty(), "report": rep });
                print_output(as_json, &val, &rep.message);
                return Ok(());
            }
            let projects = db.list_projects()?;
            let target = args.get("project").or_else(|| args.positionals.first().map(|s| s.as_str()));
            let p = require_project(&projects, target)?;
            let rep = agent_stealth::restore_project_agent_sessions(&p.path, pin_after)?;
            let val = json!({ "ok": rep.failed.is_empty(), "report": rep });
            print_output(as_json, &val, &rep.message);
            Ok(())
        }

        "clean-tmp" => {
            if args.has("dry-run") {
                let stats = agent_stealth::inspect_jobs_tmp_cache()?;
                let val = json!({ "ok": true, "dryRun": true, "stats": stats });
                print_output(
                    as_json,
                    &val,
                    &format!(
                        "[预演] 可清理 {} 个已停止任务 tmp/ 目录，共 {:.2} MB（跳过 {} 个运行中）",
                        stats.cleanable_dir_count,
                        stats.total_bytes as f64 / 1024.0 / 1024.0,
                        stats.skipped_live_count
                    ),
                );
                return Ok(());
            }
            let rep = agent_stealth::clean_jobs_tmp_cache()?;
            let val = json!({ "ok": true, "report": rep });
            print_output(as_json, &val, &rep.message);
            Ok(())
        }

        _ => Err(format!(
            "未知 stealth 子命令：{sub}\n\n{}",
            module_help("stealth")
        )),
    }
}

fn handle_t3(db: &Database, sub: &str, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    let projects = db.list_projects()?;
    let t3_home = resolve_t3_home(db, args.get("t3-home"));

    match sub {
        "status" => {
            let ov = t3code::get_t3_overview(t3_home.as_deref(), &projects)?;
            let val = json!({
                "ok": true,
                "env": ov.env,
                "totalProjects": ov.total_projects,
                "totalThreads": ov.total_threads,
                "activeThreads": ov.active_threads,
                "runningThreads": ov.running_threads,
                "settledThreads": ov.settled_threads,
                "archivedThreads": ov.archived_threads,
                "unregisteredProjects": ov.unregistered_projects.len(),
            });
            print_output(
                as_json,
                &val,
                &format!(
                    "T3 Code：{} 个项目 · {} 条线程（活跃 {} / 运行中 {} / 已结束 {} / 已归档 {}）",
                    ov.total_projects,
                    ov.total_threads,
                    ov.active_threads,
                    ov.running_threads,
                    ov.settled_threads,
                    ov.archived_threads
                ),
            );
            Ok(())
        }

        "projects" => {
            if args.has("unmanaged") {
                let ignored: Vec<String> = db
                    .list_ignored_directories()?
                    .into_iter()
                    .map(|i| i.path)
                    .collect();
                let list = t3code::list_unmanaged_t3_projects(
                    t3_home.as_deref(),
                    &projects,
                    &ignored,
                )?;
                let lines: Vec<String> = list
                    .iter()
                    .map(|c| {
                        format!(
                            "{} | 活跃 {} (运行中 {}) | {}",
                            c.title, c.active_threads, c.running_threads, c.path
                        )
                    })
                    .collect();
                let val = json!({ "ok": true, "total": list.len(), "candidates": list });
                print_output(
                    as_json,
                    &val,
                    &if lines.is_empty() {
                        "暂无未纳管的 T3 活跃项目".to_string()
                    } else {
                        format!("发现 {} 个未纳管 T3 项目：\n{}", lines.len(), lines.join("\n"))
                    },
                );
                return Ok(());
            }
            let ov = t3code::get_t3_overview(t3_home.as_deref(), &projects)?;
            let only_archived = args.has("archived");
            let filtered: Vec<_> = ov
                .projects
                .into_iter()
                .filter(|p| !only_archived || p.is_archived)
                .collect();
            let lines: Vec<String> = filtered
                .iter()
                .map(|p| {
                    format!(
                        "{}{}{} | 活跃 {} (运行中 {}) | id: {} | {}",
                        if p.is_pinned { "★ " } else { "" },
                        p.title,
                        if p.is_archived { " [已归档]" } else { "" },
                        p.active_thread_count,
                        p.running_thread_count,
                        p.project_id,
                        p.workspace_root
                    )
                })
                .collect();
            let val = json!({ "ok": true, "total": filtered.len(), "projects": filtered });
            print_output(
                as_json,
                &val,
                &format!("共 {} 个 T3 项目：\n{}", lines.len(), lines.join("\n")),
            );
            Ok(())
        }

        "threads" => {
            let ov = t3code::get_t3_overview(t3_home.as_deref(), &projects)?;
            let status_filter = args.get("status").unwrap_or("active").to_lowercase();
            let query = args.get("query").map(|s| s.to_lowercase());
            let limit: usize = args
                .get("limit")
                .and_then(|s| s.parse().ok())
                .unwrap_or(30)
                .clamp(1, 500);

            let project_path_key: Option<String> = args
                .get("project")
                .map(|t| {
                    find_project(&projects, Some(t))
                        .map(|p| path_key(&p.path))
                        .unwrap_or_else(|| path_key(t))
                });

            let mut list: Vec<_> = ov
                .threads
                .into_iter()
                .filter(|t| {
                    if t.is_subagent {
                        return false;
                    }
                    if let Some(ref pk) = project_path_key {
                        let wk = path_key(&t.workspace_root);
                        if wk != *pk && t.project_id != *pk {
                            return false;
                        }
                    }
                    match status_filter.as_str() {
                        "active" => !t.is_archived && !t.is_settled,
                        "running" => t.is_running,
                        "settled" => t.is_settled && !t.is_archived,
                        "archived" => t.is_archived,
                        "all" => true,
                        _ => !t.is_archived && !t.is_settled,
                    }
                })
                .filter(|t| {
                    query.as_ref().is_none_or(|q| {
                        t.title.to_lowercase().contains(q)
                            || t.project_title.to_lowercase().contains(q)
                            || t.thread_id.to_lowercase().contains(q)
                    })
                })
                .collect();

            list.truncate(limit);
            let lines: Vec<String> = list
                .iter()
                .map(|t| {
                    format!(
                        "[{}] {} · {}  (id: {})",
                        if t.is_running {
                            "running"
                        } else if t.is_archived {
                            "archived"
                        } else if t.is_settled {
                            "settled"
                        } else {
                            "active"
                        },
                        t.project_title,
                        t.title,
                        t.thread_id
                    )
                })
                .collect();
            let val = json!({ "ok": true, "total": list.len(), "threads": list });
            print_output(
                as_json,
                &val,
                &if lines.is_empty() {
                    "暂无匹配的 T3 线程".to_string()
                } else {
                    format!("共 {} 条 T3 线程：\n{}", lines.len(), lines.join("\n"))
                },
            );
            Ok(())
        }

        "thread-action" => {
            let action = args
                .positionals
                .first()
                .map(|s| s.as_str())
                .ok_or_else(|| {
                    "请提供操作：archive | unarchive | settle | unsettle | pin | unpin".to_string()
                })?;
            if !matches!(
                action,
                "archive" | "unarchive" | "settle" | "unsettle" | "pin" | "unpin"
            ) {
                return Err(format!("不支持的线程操作：{action}"));
            }
            let ids = args.csv("ids");
            if ids.is_empty() {
                return Err("请通过 --ids id1,id2 指定至少一条线程 ID".to_string());
            }
            let req = T3ThreadBatchRequest {
                home_override: t3_home,
                thread_ids: ids,
                action: action.to_string(),
                skip_running: !args.has("include-running"),
                skip_pinned: !args.has("include-pinned"),
                dry_run: args.has("dry-run"),
                text_arg: None,
                replace_with: None,
            };
            let rep = t3code::run_t3_thread_batch(None, &req, &projects)?;
            let val = json!({ "ok": rep.failed == 0, "report": rep });
            let msg = format!(
                "{}T3 thread {}：成功 {} · 跳过 {} · 失败 {}（共 {}）",
                if rep.dry_run { "[预演] " } else { "" },
                rep.action,
                rep.succeeded,
                rep.skipped,
                rep.failed,
                rep.total
            );
            print_output(as_json, &val, &msg);
            Ok(())
        }

        "project-action" => {
            let action = args
                .positionals
                .first()
                .map(|s| s.as_str())
                .ok_or_else(|| "请提供操作：archive | unarchive | pin | unpin".to_string())?;
            if !matches!(action, "archive" | "unarchive" | "pin" | "unpin") {
                return Err(format!("不支持的项目操作：{action}"));
            }
            let ids = args.csv("ids");
            if ids.is_empty() {
                return Err("请通过 --ids id1,id2 指定至少一个 T3 项目 ID".to_string());
            }
            let req = T3ProjectBatchRequest {
                home_override: t3_home,
                project_ids: ids,
                action: action.to_string(),
                force_remove: false,
                default_provider: None,
                default_model: None,
                default_thread_env_mode: None,
                dry_run: args.has("dry-run"),
            };
            let rep = t3code::run_t3_project_batch(Some(db), None, &req, &projects)?;
            let val = json!({ "ok": rep.failed == 0, "report": rep });
            let msg = format!(
                "{}T3 project {}：成功 {} · 跳过 {} · 失败 {}（共 {}）",
                if rep.dry_run { "[预演] " } else { "" },
                rep.action,
                rep.succeeded,
                rep.skipped,
                rep.failed,
                rep.total
            );
            print_output(as_json, &val, &msg);
            Ok(())
        }

        "summary" => {
            let tid = args
                .positionals
                .first()
                .ok_or_else(|| "请提供线程 ID：aipm t3 summary <thread-id>".to_string())?;
            let ext = t3code::extract_t3_thread_summary(t3_home.as_deref(), tid)?;
            let val = json!({ "ok": true, "summary": ext });
            print_output(as_json, &val, &ext.summary);
            Ok(())
        }

        "worktrees" => {
            let wt_sub = args
                .positionals
                .first()
                .map(|s| s.as_str())
                .unwrap_or("scan");
            match wt_sub {
                "scan" => {
                    let rep = t3code::scan_t3_worktrees(t3_home.as_deref(), &projects)?;
                    let val = json!({ "ok": true, "report": rep });
                    print_output(
                        as_json,
                        &val,
                        &format!(
                            "扫描到 {} 个 Worktree（孤立 {} 个 · 共 {:.2} MB）",
                            rep.entries.len(),
                            rep.orphan_count,
                            rep.total_bytes as f64 / 1024.0 / 1024.0
                        ),
                    );
                    Ok(())
                }
                "clean" => {
                    let paths = args.csv("paths");
                    if paths.is_empty() {
                        return Err("请通过 --paths p1,p2 指定要清理的 Worktree 路径".to_string());
                    }
                    let req = T3WorktreeCleanRequest {
                        home_override: t3_home,
                        paths,
                        use_recycle_bin: true,
                        force_dirty: args.has("force-dirty"),
                        dry_run: args.has("dry-run"),
                    };
                    let rep = t3code::clean_t3_worktrees(None, &req, &projects)?;
                    let val = json!({ "ok": rep.failed == 0, "report": rep });
                    let msg = format!(
                        "{}清理 Worktree：成功 {} · 跳过 {} · 失败 {}（共 {}）",
                        if rep.dry_run { "[预演] " } else { "" },
                        rep.succeeded,
                        rep.skipped,
                        rep.failed,
                        rep.total
                    );
                    print_output(as_json, &val, &msg);
                    Ok(())
                }
                other => Err(format!("未知 worktrees 子命令：{other}（可选：scan, clean）")),
            }
        }

        _ => Err(format!("未知 t3 子命令：{sub}\n\n{}", module_help("t3"))),
    }
}

fn handle_cli(db: &Database, sub: &str, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    match sub {
        "list" | "ls" | "status" => {
            let probe = args.has("probe");
            let ov = ai_project_manager_lib::cli_toolbox::get_cli_toolbox_overview(db, probe)?;
            let stale_count = ov.project_clis.iter().filter(|c| c.status == "stale").count();
            let missing_count = ov
                .project_clis
                .iter()
                .filter(|c| c.status == "missing")
                .count();
            let val = json!({
                "ok": true,
                "probedVersions": ov.probed_versions,
                "staleCount": stale_count,
                "missingCount": missing_count,
                "overview": ov,
            });
            let mut lines = Vec::new();
            lines.push(format!(
                "项目伴生 CLI {} 个（落后源码 {} / 未安装 {}）· 待归属 ~/.local/bin {} 个 · 第三方 CLI Skill {} 个",
                ov.project_clis.len(),
                stale_count,
                missing_count,
                ov.unbound_custom_bins.len(),
                ov.third_party_cli_skills.len()
            ));
            for c in &ov.project_clis {
                let ver = c.version.as_deref().unwrap_or("-");
                lines.push(format!(
                    "  [{}] {} ({}) · ver={} · skill={}",
                    c.status,
                    c.config.command,
                    c.project_name,
                    ver,
                    if c.skill_found { "ok" } else { "missing" }
                ));
            }
            print_output(as_json, &val, &lines.join("\n"));
            Ok(())
        }
        _ => Err(format!("未知 cli 子命令：{sub}\n\n{}", module_help("cli"))),
    }
}

fn run() -> Result<(), (String, bool)> {
    let raw_args: Vec<String> = std::env::args().skip(1).collect();
    let global_json = raw_args.iter().any(|a| a == "--json");

    if raw_args.is_empty() || raw_args[0] == "-h" || raw_args[0] == "--help" {
        println!("{}", root_help());
        return Ok(());
    }
    if raw_args[0] == "-V" || raw_args[0] == "--version" {
        if global_json {
            println!("{}", json!({ "name": "aipm", "version": VERSION }));
        } else {
            println!("aipm {VERSION}");
        }
        return Ok(());
    }

    let module = raw_args[0].as_str();
    let rest = &raw_args[1..];
    let parsed_all = ParsedArgs::parse(rest);
    let as_json = parsed_all.has("json");

    if parsed_all.has("help") {
        println!("{}", module_help(module));
        return Ok(());
    }

    let db_path = resolve_db_path(parsed_all.get("db"));
    let db = Database::open(&db_path)
        .map_err(|e| (format!("打开数据库失败 ({}): {e}", db_path.display()), as_json))?;

    let result = match module {
        "sync" => handle_sync(&db, &parsed_all, as_json),
        "restore" => handle_restore(&db, &parsed_all, as_json),
        "project" | "todo" | "log" | "stats" | "stealth" | "t3" | "cli" => {
            if rest.is_empty() {
                println!("{}", module_help(module));
                return Ok(());
            }
            let sub = rest[0].as_str();
            let sub_args = ParsedArgs::parse(&rest[1..]);
            if sub_args.has("help") {
                println!("{}", module_help(module));
                return Ok(());
            }
            match module {
                "project" => handle_project(&db, sub, &sub_args, as_json),
                "todo" => handle_todo(&db, sub, &sub_args, as_json),
                "log" => handle_log(&db, sub, &sub_args, as_json),
                "stats" => handle_stats(&db, sub, &sub_args, as_json),
                "stealth" => handle_stealth(&db, sub, &sub_args, as_json),
                "t3" => handle_t3(&db, sub, &sub_args, as_json),
                "cli" => handle_cli(&db, sub, &sub_args, as_json),
                _ => unreachable!(),
            }
        }
        other => Err(format!("未知模块：{other}\n\n{}", root_help())),
    };

    result.map_err(|e| (e, as_json))
}

fn main() {
    if let Err((err, as_json)) = run() {
        if as_json {
            println!("{}", json!({ "ok": false, "error": err }));
        } else {
            eprintln!("错误: {err}");
        }
        std::process::exit(1);
    }
}

#[cfg(test)]
mod codex_adversarial_tests {
    use ai_project_manager_lib::codex;
    use ai_project_manager_lib::db::Database;
    use ai_project_manager_lib::models::AppSettings;
    use rusqlite::Connection;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::{Mutex, OnceLock};

    static ENV_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

    struct Sandbox {
        dir: PathBuf,
        prev_codex_home: Option<String>,
    }

    impl Sandbox {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "aipm-adv-{tag}-{}-{}",
                std::process::id(),
                chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
            ));
            fs::create_dir_all(&dir).unwrap();
            let prev_codex_home = std::env::var("CODEX_HOME").ok();
            unsafe {
                std::env::set_var("CODEX_HOME", &dir);
            }
            Self {
                dir,
                prev_codex_home,
            }
        }
    }

    impl Drop for Sandbox {
        fn drop(&mut self) {
            match &self.prev_codex_home {
                Some(v) => unsafe { std::env::set_var("CODEX_HOME", v) },
                None => unsafe { std::env::remove_var("CODEX_HOME") },
            }
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn adv_1_cli_flag_injection_and_exec_arg_invariants() {
        // 1. Session ID flag injection attacks MUST be rejected
        for bad in [
            "",
            "   ",
            "--help",
            "-V",
            "--dangerously-bypass-approvals-and-sandbox",
            "abc; calc.exe",
            "abc\ndef",
            "../../etc/passwd",
            &"a".repeat(101),
        ] {
            assert!(
                codex::validate_codex_session_id(bad).is_err(),
                "must reject malicious session_id: {bad:?}"
            );
        }
        assert_eq!(
            codex::validate_codex_session_id("01a27350-8077-75c3-a08c-57a23c993fbb").unwrap(),
            "01a27350-8077-75c3-a08c-57a23c993fbb"
        );

        // 2. Malicious model values starting with '-' or containing whitespace MUST be dropped
        let mut s = AppSettings {
            codex_default_model: "--dangerously-bypass-approvals-and-sandbox".to_string(),
            codex_default_sandbox: "workspace-write".to_string(),
            codex_default_approval: "never".to_string(),
            ..AppSettings::default()
        };

        let interactive = codex::build_codex_interactive_args(&s);
        assert!(!interactive.iter().any(|a| a == "--model"));
        assert!(interactive.windows(2).any(|w| w == ["--sandbox", "workspace-write"]));
        assert!(interactive.windows(2).any(|w| w == ["--ask-for-approval", "never"]));

        // 3. `codex exec` MUST NEVER receive `--ask-for-approval` (codex-cli exits with code 2!)
        s.codex_default_model = "gpt-5.4".to_string();
        let non_git = std::env::temp_dir();
        let exec_args = codex::build_codex_exec_args(&s, &non_git.to_string_lossy());
        assert!(
            !exec_args.iter().any(|a| a.contains("approval") || a == "-a"),
            "codex exec must never receive --ask-for-approval: {exec_args:?}"
        );
        assert!(exec_args.windows(2).any(|w| w == ["--model", "gpt-5.4"]));
        assert!(exec_args.windows(2).any(|w| w == ["--sandbox", "workspace-write"]));
        assert!(exec_args.iter().any(|a| a == "--skip-git-repo-check"));
    }

    #[test]
    fn adv_2_real_config_toml_lossless_roundtrip_and_hooks_count() {
        let _lock = ENV_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
        let sb = Sandbox::new("real-cfg");

        // Copy real user ~/.codex/config.toml if present, otherwise use complex synthetic replica
        let real_cfg = dirs::home_dir().map(|h| h.join(".codex").join("config.toml"));
        let sample = if let Some(ref p) = real_cfg {
            if p.is_file() {
                fs::read_to_string(p).unwrap()
            } else {
                String::new()
            }
        } else {
            String::new()
        };
        let initial = if sample.is_empty() {
            r#"# Top comment must survive
model = "gpt-5.4"

[projects.'E:\code\demo']
trust_level = "trusted"

[mcp_servers.demo]
command = "npx"
args = ["-y", "demo-mcp"]

[[hooks.SessionStart]]
command = "echo hi"

[[hooks.PostToolUse]]
command = "echo done"

[hooks.state.'C:\Users\me\.codex\hooks.json:stop:0:0']
approved = true

[plugins."plan@openai-bundled"]
enabled = true
"#
            .to_string()
        } else {
            format!("# adversarial-canary-comment-999\n{sample}")
        };

        let cfg_path = sb.dir.join("config.toml");
        fs::write(&cfg_path, &initial).unwrap();

        // 1. Trust a new project + re-trust existing
        let rep = codex::trust_codex_directories(&[r"E:\code\adv-test-proj".to_string()]).unwrap();
        assert_eq!(rep.added_count, 1);
        assert!(sb.dir.join("config.toml.ai-pm.bak").is_file());

        // 2. Update behavior & verify invalid model/sandbox rejected without modifying file
        assert!(codex::update_codex_behavior(Some("--evil"), None, None).is_err());
        assert!(codex::update_codex_behavior(None, Some("invalid-mode"), None).is_err());
        codex::update_codex_behavior(Some("gpt-5.4-codex"), Some("workspace-write"), Some("on-request"))
            .unwrap();

        // 3. Read back profile & verify hooks from [[hooks.*]] are counted, trust detected, and canary intact
        let proj_dir = sb.dir.join("proj");
        fs::create_dir_all(&proj_dir).unwrap();
        let profile = codex::get_project_codex_profile(r"E:\code\adv-test-proj").unwrap();
        assert!(profile.behavior.is_trusted_workspace);
        assert_eq!(profile.behavior.model, "gpt-5.4-codex");
        assert_eq!(profile.behavior.sandbox_mode, "workspace-write");
        assert_eq!(profile.behavior.approval_policy, "on-request");
        assert!(
            profile.hooks_count >= 2,
            "expected hooks from [[hooks.*]] in config.toml to be counted, got {}",
            profile.hooks_count
        );

        let after = fs::read_to_string(&cfg_path).unwrap();
        assert!(
            after.contains("# Top comment must survive")
                || after.contains("# adversarial-canary-comment-999"),
            "lossless comment preservation failed!"
        );
        if initial.contains("[[hooks.SessionStart]]") {
            assert!(after.contains("[[hooks.SessionStart]]"));
        }
        if initial.contains("[plugins.\"plan@openai-bundled\"]") {
            assert!(after.contains("[plugins.\"plan@openai-bundled\"]"));
        }
    }

    #[test]
    fn adv_3_toml_bom_corrupt_inline_table_and_root_drive_trust() {
        let _lock = ENV_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
        let sb = Sandbox::new("toml-edge");
        let cfg_path = sb.dir.join("config.toml");

        // 1. UTF-8 BOM + inline tables + root drive trust
        let bom_toml = "\u{feff}model = \"o3\"\nprojects = { 'E:\\' = { trust_level = \"trusted\" }, 'D:\\untrusted-app' = { trust_level = \"untrusted\" } }\nmcp_servers = { inline_srv = { command = \"node\", args = [\"s.js\"] } }\n";
        fs::write(&cfg_path, bom_toml).unwrap();

        let p_root_child = codex::get_project_codex_profile(r"E:\code\any-child").unwrap();
        assert!(
            p_root_child.behavior.is_trusted_workspace,
            "root drive E:\\ trust must cover E:\\code\\any-child"
        );

        // Upgrade inline table trust_level from untrusted -> trusted
        let rep = codex::trust_codex_directories(&[r"D:\untrusted-app".to_string()]).unwrap();
        assert_eq!(rep.added_count, 1);
        let p_upgraded = codex::get_project_codex_profile(r"D:\untrusted-app").unwrap();
        assert!(p_upgraded.behavior.is_trusted_workspace);

        // Toggle & remove inline MCP table
        codex::toggle_codex_mcp_server("inline_srv", false).unwrap();
        let p_off = codex::get_project_codex_profile(r"D:\untrusted-app").unwrap();
        assert_eq!(p_off.mcp_servers.len(), 1);
        assert!(!p_off.mcp_servers[0].enabled);
        codex::remove_codex_mcp_server("inline_srv").unwrap();
        let p_rm = codex::get_project_codex_profile(r"D:\untrusted-app").unwrap();
        assert!(p_rm.mcp_servers.is_empty());

        // 2. Corrupt config.toml MUST abort write and NEVER overwrite original
        let corrupt = "model = [broken toml {{{";
        fs::write(&cfg_path, corrupt).unwrap();
        assert!(codex::update_codex_behavior(Some("gpt-5.4"), None, None).is_err());
        assert_eq!(fs::read_to_string(&cfg_path).unwrap(), corrupt);
    }

    #[test]
    fn adv_4_rollout_summary_path_traversal_100mb_line_boilerplate_and_long_tail() {
        let _lock = ENV_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
        let sb = Sandbox::new("rollout-adv");

        // 1. Path traversal attack: file outside CODEX_HOME MUST NOT be read
        let outside = std::env::temp_dir().join(format!("aipm-secret-{}.jsonl", std::process::id()));
        fs::write(
            &outside,
            "{\"type\":\"response_item\",\"payload\":{\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"TOP_SECRET_LEAK\"}]}}\n",
        )
        .unwrap();
        let res = codex::extract_codex_session_summary(
            "nonexistent-sid",
            Some(&outside.to_string_lossy()),
        )
        .unwrap();
        let _ = fs::remove_file(&outside);
        assert!(
            !res.summary.contains("TOP_SECRET_LEAK"),
            "path traversal leaked external file: {}",
            res.summary
        );
        assert!(res.transcript_path.is_none());

        // 2. Giant base64 line (>300KB) + AGENTS.md boilerplate + 2,500 intermediate lines + final conclusion
        let sess_dir = sb.dir.join("sessions").join("2026");
        fs::create_dir_all(&sess_dir).unwrap();
        let rollout = sess_dir.join("rollout-test.jsonl");
        let mut buf = String::new();
        buf.push_str("{\"type\":\"session_meta\",\"payload\":{\"id\":\"sid-big-1\",\"cwd\":\"\\\\\\\\?\\\\E:\\\\code\\\\demo\"}}\n");
        buf.push_str("{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"# AGENTS.md instructions for E:\\\\code\\\\demo\\n<INSTRUCTIONS>ignore me\"}]}}\n");
        buf.push_str("{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"<environment_context>win32</environment_context>\"}]}}\n");
        buf.push_str("{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"请帮我修复支付模块的幂等性漏洞\"}]}}\n");
        // Huge 400KB base64 tool output line
        let big_b64 = "A".repeat(400 * 1024);
        buf.push_str(&format!(
            "{{\"type\":\"response_item\",\"payload\":{{\"type\":\"custom_tool_call_output\",\"output\":\"{big_b64}\"}}}}\n"
        ));
        // 2,500 intermediate filler lines (past old 2,000-line cutoff!)
        for i in 0..2500 {
            buf.push_str(&format!(
                "{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"token_count\",\"step\":{i}}}}}\n"
            ));
        }
        buf.push_str("{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"已完成幂等键唯一索引与重试拦截，28 项集成测试全绿。\"}]}}\n");
        fs::write(&rollout, &buf).unwrap();

        let extracted =
            codex::extract_codex_session_summary("sid-big-1", Some(&rollout.to_string_lossy()))
                .unwrap();
        assert!(
            extracted.summary.contains("请帮我修复支付模块的幂等性漏洞"),
            "failed to skip AGENTS.md/environment_context boilerplate: {}",
            extracted.summary
        );
        assert!(
            !extracted.summary.contains("# AGENTS.md instructions"),
            "boilerplate leaked into summary: {}",
            extracted.summary
        );
        assert!(
            extracted
                .summary
                .contains("已完成幂等键唯一索引与重试拦截，28 项集成测试全绿。"),
            "failed to read past 2000-line mark: {}",
            extracted.summary
        );
    }

    #[test]
    fn adv_5_sqlite_schema_drift_and_real_db_read_only_copy() {
        let _lock = ENV_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
        let sb = Sandbox::new("sqlite-adv");

        // 1. Minimal older schema (missing is_pinned, agent_role, tokens_used, git_branch)
        let db_path = sb.dir.join("state_4.sqlite");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE threads (
                    id TEXT PRIMARY KEY,
                    title TEXT,
                    cwd TEXT,
                    archived INTEGER DEFAULT 0,
                    updated_at INTEGER
                );
                INSERT INTO threads VALUES ('t-old-1', '旧版表结构会话', '\\\\?\\E:\\code\\legacy', 0, 1770000000);
                INSERT INTO threads VALUES ('t-old-2', '已归档会话', '\\\\?\\E:\\code\\legacy', 1, 1770000001);",
            )
            .unwrap();
        }
        let active = codex::list_codex_sessions(false).unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].id, "t-old-1");
        assert_eq!(active[0].cwd.as_deref(), Some(r"E:\code\legacy"));

        let all = codex::list_codex_sessions(true).unwrap();
        assert_eq!(all.len(), 2);

        // 2. Copy real state_5.sqlite if present and verify zero panics & verbatim stripped
        if let Some(real_db) = dirs::home_dir().map(|h| h.join(".codex").join("state_5.sqlite")) {
            if real_db.is_file() {
                let copy_dst = sb.dir.join("state_5.sqlite");
                fs::copy(&real_db, &copy_dst).unwrap();
                let real_rows = codex::list_codex_sessions(true).unwrap();
                for r in &real_rows {
                    if let Some(ref c) = r.cwd {
                        assert!(
                            !c.starts_with(r"\\?\"),
                            "verbatim prefix leaked in cwd: {c}"
                        );
                    }
                    if let Some(ref rp) = r.rollout_path {
                        assert!(
                            !rp.starts_with(r"\\?\"),
                            "verbatim prefix leaked in rollout_path: {rp}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn adv_6_auto_enable_codex_once_never_re_enables_after_user_unchecks() {
        let dir = std::env::temp_dir().join(format!(
            "aipm-db-adv-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("test.db");
        let db = Database::open(&db_path).unwrap();

        // Simulate existing pre-Codex user with only claude + t3 enabled
        let mut s = db.get_settings().unwrap();
        s.enabled_ai_engines = vec!["claude".to_string(), "t3".to_string()];
        db.save_settings(&s).unwrap();

        // First boot with codex detected -> auto-enables codex
        assert!(db.auto_enable_codex_once_if_detected(true).unwrap());
        let s2 = db.get_settings().unwrap();
        assert!(s2.enabled_ai_engines.iter().any(|e| e == "codex"));

        // User manually unchecks codex
        let mut s3 = s2.clone();
        s3.enabled_ai_engines.retain(|e| e != "codex");
        db.save_settings(&s3).unwrap();

        // Subsequent boot with codex detected -> MUST NOT re-enable!
        assert!(!db.auto_enable_codex_once_if_detected(true).unwrap());
        let s4 = db.get_settings().unwrap();
        assert!(
            !s4.enabled_ai_engines.iter().any(|e| e == "codex"),
            "codex was unexpectedly re-enabled after user manually unchecked it!"
        );

        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn adv_7_codex_cli_status_respects_dynamic_codex_home() {
        let _lock = ENV_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
        let sb1 = Sandbox::new("home-a");
        let st1 = codex::get_codex_cli_status();
        assert!(
            Path::new(&st1.codex_home)
                .to_string_lossy()
                .to_lowercase()
                .contains("home-a"),
            "expected home-a in {}",
            st1.codex_home
        );
        drop(sb1);

        let sb2 = Sandbox::new("home-b");
        let st2 = codex::get_codex_cli_status();
        assert!(
            Path::new(&st2.codex_home)
                .to_string_lossy()
                .to_lowercase()
                .contains("home-b"),
            "stale cached codex_home returned: {}",
            st2.codex_home
        );
        drop(sb2);
    }

    #[test]
    fn adv_8_t3_archive_snapshot_and_half_archived_project_sync_invariants() {
        use ai_project_manager_lib::models::{LifecycleStage, ProjectRecord, UpdateProjectInput};
        use ai_project_manager_lib::t3code;

        let dir = std::env::temp_dir().join(format!(
            "aipm-t3-link-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let userdata = dir.join("userdata");
        let proj_dir = dir.join("proj-paused");
        let active_dir = dir.join("proj-active");
        fs::create_dir_all(&userdata).unwrap();
        fs::create_dir_all(&proj_dir).unwrap();
        fs::create_dir_all(&active_dir).unwrap();

        let db = Database::open(&dir.join("aipm.db")).unwrap();

        // 1. Test snapshot merge, peek (non-consuming), and take (consuming)
        db.add_project_t3_archive_snapshot(
            &proj_dir.to_string_lossy(),
            &["th-1".to_string(), "th-2".to_string()],
        )
        .unwrap();
        db.add_project_t3_archive_snapshot(
            &proj_dir.to_string_lossy(),
            &["th-2".to_string(), "th-3".to_string()],
        )
        .unwrap();
        assert_eq!(
            db.peek_project_t3_archive_snapshot(&proj_dir.to_string_lossy())
                .unwrap(),
            vec!["th-1", "th-2", "th-3"]
        );
        // Peek does not consume
        assert_eq!(
            db.take_project_t3_archive_snapshot(&proj_dir.to_string_lossy())
                .unwrap(),
            vec!["th-1", "th-2", "th-3"]
        );
        assert!(db
            .peek_project_t3_archive_snapshot(&proj_dir.to_string_lossy())
            .unwrap()
            .is_empty());

        // 2. Build synthetic T3 statev2.sqlite with:
        //    - paused project whose T3 project shell is ALREADY archived,
        //      but has 1 normal active thread, 1 pinned active thread, 1 running thread, 1 already archived thread
        //    - active project with 1 settled thread and 1 active thread
        let t3_db_path = userdata.join("statev2.sqlite");
        {
            let conn = Connection::open(&t3_db_path).unwrap();
            conn.execute_batch(
                r#"
                CREATE TABLE projection_projects (
                    project_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    workspace_root TEXT NOT NULL,
                    scripts_json TEXT NOT NULL DEFAULT '[]',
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
                    runtime_mode TEXT NOT NULL DEFAULT 'full-access',
                    interaction_mode TEXT NOT NULL DEFAULT 'default',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    archived_at TEXT,
                    deleted_at TEXT,
                    payload_json TEXT NOT NULL DEFAULT '{}'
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
                "#,
            )
            .unwrap();
            conn.execute(
                "INSERT INTO projection_projects (project_id, title, workspace_root, archived_at, created_at, updated_at)
                 VALUES ('p-paused', '采购分析', ?1, '2026-12-09T08:00:00Z', '2026-12-01T00:00:00Z', '2026-12-09T08:00:00Z')",
                [proj_dir.to_string_lossy().to_string()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO projection_projects (project_id, title, workspace_root, archived_at, created_at, updated_at)
                 VALUES ('p-active', '活跃项目', ?1, NULL, '2026-12-01T00:00:00Z', '2026-12-10T00:00:00Z')",
                [active_dir.to_string_lossy().to_string()],
            )
            .unwrap();
            conn.execute_batch(
                r#"
                INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, created_at, updated_at, payload_json)
                VALUES ('th-norm', 'p-paused', '普通残留线程', 'claudeAgent', '2026-12-01T00:00:00Z', '2026-12-08T00:00:00Z', '{}');
                INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, created_at, updated_at, payload_json)
                VALUES ('th-pin', 'p-paused', '置顶残留线程', 'claudeAgent', '2026-12-01T00:00:00Z', '2026-12-08T01:00:00Z', '{"pinnedAt":"2026-12-02T00:00:00Z"}');
                INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, created_at, updated_at, payload_json)
                VALUES ('th-run', 'p-paused', '运行中线程', 'claudeAgent', '2026-12-01T00:00:00Z', '2026-12-08T02:00:00Z', '{}');
                INSERT INTO orchestration_v2_projection_runs VALUES ('r1', 'th-run', 1, 'running');
                INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, archived_at, created_at, updated_at, payload_json)
                VALUES ('th-old', 'p-paused', '老归档线程', 'claudeAgent', '2026-12-05T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12-05T00:00:00Z', '{}');

                INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, created_at, updated_at, payload_json)
                VALUES ('th-act-settled', 'p-active', '已结束线程', 'claudeAgent', '2026-12-01T00:00:00Z', '2026-12-10T00:00:00Z', '{"settledAt":"2026-12-10T00:00:00Z"}');
                INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, created_at, updated_at, payload_json)
                VALUES ('th-act-open', 'p-active', '进行中线程', 'claudeAgent', '2026-12-01T00:00:00Z', '2026-12-11T00:00:00Z', '{}');
                "#,
            )
            .unwrap();
        }

        let rec_paused = db
            .upsert_discovered_project(&proj_dir.to_string_lossy(), true)
            .unwrap();
        let rec_paused: ProjectRecord = db
            .update_project(UpdateProjectInput {
                id: rec_paused.id,
                display_name: None,
                stage: Some(LifecycleStage::Paused),
                project_kind: None,
                priority: None,
                tags: None,
                group_name: None,
                is_pinned: None,
                is_hidden: None,
                current_focus: None,
                skip_github_check: None,
                skip_version_check: None,
                skip_review_check: None,
                custom_commands: None,
                preferred_ai_engine: None,
            })
            .unwrap();
        let rec_active = db
            .upsert_discovered_project(&active_dir.to_string_lossy(), true)
            .unwrap();
        let projects = vec![rec_paused, rec_active];

        // Dry-run sync must catch residual non-running threads (including pinned!) on already-archived shell,
        // while safely skipping the running thread!
        let rep = t3code::sync_projects_to_sessions(
            &db,
            None,
            &projects,
            None,
            false,
            Some(&dir.to_string_lossy()),
            true,
        )
        .unwrap();
        assert_eq!(rep.t3_archived, 0, "project shell already archived");
        assert_eq!(
            rep.t3_threads_archived, 2,
            "must archive both normal and pinned residual threads: {rep:?}"
        );
        assert!(rep.t3_threads_archived_ids.contains(&"th-norm".to_string()));
        assert!(rep.t3_threads_archived_ids.contains(&"th-pin".to_string()));
        assert!(!rep.t3_threads_archived_ids.contains(&"th-run".to_string()));
        assert_eq!(rep.skipped_running, 1);

        // Activity map must exclude settled threads AND non-running threads of archived projects
        let act_map = t3code::list_t3_project_activity_map(
            Some(&dir.to_string_lossy()),
            &projects,
        )
        .unwrap();
        let active_key = ai_project_manager_lib::models::path_key(&active_dir.to_string_lossy());
        let paused_key = ai_project_manager_lib::models::path_key(&proj_dir.to_string_lossy());
        assert_eq!(
            act_map.get(&active_key).unwrap().active_threads,
            1,
            "settled thread must not count as active badge"
        );
        assert_eq!(
            act_map.get(&paused_key).unwrap().active_threads,
            1,
            "archived project should only count its 1 still-running thread, not non-running residuals"
        );

        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn adv_9_bidirectional_t3_3way_sync_no_pingpong() {
        use ai_project_manager_lib::models::{
            LifecycleStage, T3SyncBaseline, UpdateProjectInput,
        };
        use ai_project_manager_lib::t3code;

        let dir = std::env::temp_dir().join(format!(
            "aipm-t3-bidir-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let userdata = dir.join("userdata");
        let p1_dir = dir.join("ai-test-area");
        let p2_dir = dir.join("paused-hidden");
        let p3_dir = dir.join("inflight-unpin");
        fs::create_dir_all(&userdata).unwrap();
        fs::create_dir_all(&p1_dir).unwrap();
        fs::create_dir_all(&p2_dir).unwrap();
        fs::create_dir_all(&p3_dir).unwrap();

        let db = Database::open(&dir.join("aipm.db")).unwrap();
        let t3_db_path = userdata.join("statev2.sqlite");

        // Setup AI-PM projects
        let p1 = db.upsert_discovered_project(&p1_dir.to_string_lossy(), true).unwrap();
        let p1 = db
            .update_project(UpdateProjectInput {
                id: p1.id,
                display_name: None,
                stage: Some(LifecycleStage::Active),
                project_kind: None,
                priority: None,
                tags: None,
                group_name: None,
                is_pinned: Some(true),
                is_hidden: Some(false),
                current_focus: None,
                skip_github_check: None,
                skip_version_check: None,
                skip_review_check: None,
                custom_commands: None,
                preferred_ai_engine: None,
            })
            .unwrap();
        let p2 = db.upsert_discovered_project(&p2_dir.to_string_lossy(), true).unwrap();
        let p2 = db
            .update_project(UpdateProjectInput {
                id: p2.id,
                display_name: None,
                stage: Some(LifecycleStage::Paused),
                project_kind: None,
                priority: None,
                tags: None,
                group_name: None,
                is_pinned: Some(false),
                is_hidden: Some(true),
                current_focus: None,
                skip_github_check: None,
                skip_version_check: None,
                skip_review_check: None,
                custom_commands: None,
                preferred_ai_engine: None,
            })
            .unwrap();
        let p3 = db.upsert_discovered_project(&p3_dir.to_string_lossy(), true).unwrap();
        // User JUST unpinned p3 in AI-PM while baseline still thinks it was pinned
        let p3 = db
            .update_project(UpdateProjectInput {
                id: p3.id,
                display_name: None,
                stage: Some(LifecycleStage::Active),
                project_kind: None,
                priority: None,
                tags: None,
                group_name: None,
                is_pinned: Some(false),
                is_hidden: Some(false),
                current_focus: None,
                skip_github_check: None,
                skip_version_check: None,
                skip_review_check: None,
                custom_commands: None,
                preferred_ai_engine: None,
            })
            .unwrap();

        // Record baselines for p2 (archived=true) and p3 (pinned=true); leave p1 WITHOUT baseline
        let mut init_base = std::collections::HashMap::new();
        init_base.insert(
            ai_project_manager_lib::models::path_key(&p2.path),
            T3SyncBaseline {
                pinned: false,
                archived: true,
            },
        );
        init_base.insert(
            ai_project_manager_lib::models::path_key(&p3.path),
            T3SyncBaseline {
                pinned: true,
                archived: false,
            },
        );
        db.save_t3_sync_baselines(&init_base).unwrap();

        // Setup T3 SQLite:
        // - p1: unpinned in T3 with future timestamp (strictly newer than p1.updated_at, like AI测试区!)
        // - p2: unarchived in T3 (flipped from baseline archived=true -> false!)
        // - p3: still pinned in T3 (baseline pinned=true, AI-PM just changed to false -> MUST NOT revert AI-PM!)
        {
            let conn = Connection::open(&t3_db_path).unwrap();
            conn.execute_batch(
                r#"
                CREATE TABLE projection_projects (
                    project_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    workspace_root TEXT NOT NULL,
                    scripts_json TEXT NOT NULL DEFAULT '[]',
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
                    runtime_mode TEXT NOT NULL DEFAULT 'full-access',
                    interaction_mode TEXT NOT NULL DEFAULT 'default',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    archived_at TEXT,
                    deleted_at TEXT,
                    payload_json TEXT NOT NULL DEFAULT '{}'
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
                "#,
            )
            .unwrap();
            conn.execute(
                "INSERT INTO projection_projects (project_id, title, workspace_root, pinned_at, archived_at, created_at, updated_at)
                 VALUES ('t3-p1', 'AI测试区', ?1, NULL, NULL, '2026-12-01T00:00:00Z', '2099-01-01T00:00:00Z')",
                [p1_dir.to_string_lossy().to_string()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO projection_projects (project_id, title, workspace_root, pinned_at, archived_at, created_at, updated_at)
                 VALUES ('t3-p2', '恢复项目', ?1, NULL, NULL, '2026-12-01T00:00:00Z', '2099-01-01T00:00:00Z')",
                [p2_dir.to_string_lossy().to_string()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO projection_projects (project_id, title, workspace_root, pinned_at, archived_at, created_at, updated_at)
                 VALUES ('t3-p3', '防乒乓项目', ?1, '2026-12-01T00:00:00Z', NULL, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')",
                [p3_dir.to_string_lossy().to_string()],
            )
            .unwrap();
        }

        let projects = db.list_projects().unwrap();

        // 1. Full sync dry-run must report pulling p1 & p2 from T3, and pushing unpin on p3 (NOT re-pinning p1!)
        let dry_rep = t3code::sync_projects_to_sessions(
            &db,
            None,
            &projects,
            None,
            false,
            Some(&dir.to_string_lossy()),
            true,
        )
        .unwrap();
        assert_eq!(dry_rep.ai_pm_updated, 2, "dry run should plan pulling p1 & p2: {dry_rep:?}");
        assert_eq!(dry_rep.t3_pinned, 0, "must NOT plan re-pinning p1 in T3: {dry_rep:?}");
        assert_eq!(dry_rep.t3_unpinned, 1, "should plan unpinning p3 in T3: {dry_rep:?}");

        // 2. Real reverse pull updates p1 (unpinned) & p2 (active + unhidden), leaves p3 unpinned!
        let pull_rep = t3code::pull_t3_state_to_ai_pm(
            &db,
            &projects,
            Some(&dir.to_string_lossy()),
            false,
        )
        .unwrap();
        assert_eq!(pull_rep.ai_pm_updated, 2);

        let after = db.list_projects().unwrap();
        let a1 = after.iter().find(|x| x.id == p1.id).unwrap();
        let a2 = after.iter().find(|x| x.id == p2.id).unwrap();
        let a3 = after.iter().find(|x| x.id == p3.id).unwrap();
        assert!(!a1.is_pinned, "p1 must be unpinned from T3");
        assert_eq!(a2.stage, LifecycleStage::Active, "p2 must be unarchived to Active from T3");
        assert!(!a2.is_hidden, "p2 must be unhidden when unarchived from T3");
        assert!(!a3.is_pinned, "p3 in-flight AI-PM unpin MUST NOT be reverted by T3 pull");

        // 3. Re-running pull immediately MUST be a strict 0-op (no ping-pong!)
        let pull_rep_2 = t3code::pull_t3_state_to_ai_pm(
            &db,
            &after,
            Some(&dir.to_string_lossy()),
            false,
        )
        .unwrap();
        assert_eq!(pull_rep_2.ai_pm_updated, 0);

        // 4. Now T3 archives p1 -> pull transitions AI-PM p1 to Archived
        {
            let conn = Connection::open(&t3_db_path).unwrap();
            conn.execute(
                "UPDATE projection_projects SET archived_at = '2099-02-01T00:00:00Z' WHERE project_id = 't3-p1'",
                [],
            )
            .unwrap();
        }
        let pull_rep_3 = t3code::pull_t3_state_to_ai_pm(
            &db,
            &after,
            Some(&dir.to_string_lossy()),
            false,
        )
        .unwrap();
        assert_eq!(pull_rep_3.ai_pm_updated, 1);
        let after3 = db.list_projects().unwrap();
        let a1_arch = after3.iter().find(|x| x.id == p1.id).unwrap();
        assert_eq!(a1_arch.stage, LifecycleStage::Archived);

        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn adv_10_codex_self_mcp_and_trust_overview_invariants() {
        let _lock = ENV_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
        let sb = Sandbox::new("self-mcp-trust");
        let cfg_path = sb.dir.join("config.toml");
        let sample = r#"# Top comment must survive
model = "gpt-5.4"

[plugins.custom]
enabled = true

[mcp_servers.existing_tool]
command = "node"
args = ["server.js"]

[projects.'E:\code\trusted-root']
trust_level = "trusted"
"#;
        fs::write(&cfg_path, sample).unwrap();

        // 1. Before registration
        let (reg0, cmd0, _) = codex::inspect_codex_self_mcp();
        assert!(!reg0);
        assert!(cmd0.is_none());

        // 2. Non-existent binary must fail cleanly without touching config.toml
        let missing_bin = sb.dir.join("missing-mcp.exe");
        let fake_db = sb.dir.join("projects.db");
        assert!(codex::register_codex_self_mcp_with_bin(&missing_bin, &fake_db).is_err());

        // 3. Register with real file preserves comments, plugins, other MCP servers, and writes .ai-pm.bak
        let fake_bin_1 = sb.dir.join("ai-pm-mcp-v1.exe");
        fs::write(&fake_bin_1, b"stub").unwrap();
        codex::register_codex_self_mcp_with_bin(&fake_bin_1, &fake_db).unwrap();

        let (reg1, cmd1, _) = codex::inspect_codex_self_mcp();
        assert!(reg1);
        assert_eq!(cmd1.as_deref(), Some(fake_bin_1.to_string_lossy().as_ref()));
        assert!(sb.dir.join("config.toml.ai-pm.bak").is_file());

        let raw_after_1 = fs::read_to_string(&cfg_path).unwrap();
        assert!(raw_after_1.contains("# Top comment must survive"));
        assert!(raw_after_1.contains("[plugins.custom]"));
        assert!(raw_after_1.contains("[mcp_servers.existing_tool]"));

        // 4. Re-register with v2 updates idempotently
        let fake_bin_2 = sb.dir.join("ai-pm-mcp-v2.exe");
        fs::write(&fake_bin_2, b"stub2").unwrap();
        codex::register_codex_self_mcp_with_bin(&fake_bin_2, &fake_db).unwrap();
        let (reg2, cmd2, _) = codex::inspect_codex_self_mcp();
        assert!(reg2);
        assert_eq!(cmd2.as_deref(), Some(fake_bin_2.to_string_lossy().as_ref()));

        // 5. Trust overview deduplicates paths case-insensitively and honors parent directory inheritance
        let overview = codex::get_codex_trust_overview(&[
            r"E:\code\trusted-root".to_string(),
            r"e:/code/trusted-root/".to_string(), // duplicate
            r"E:\code\trusted-root\child-repo".to_string(), // inherited trust
            r"E:\code\untrusted-repo".to_string(), // untrusted
        ]);
        assert_eq!(overview.managed_total, 3);
        assert_eq!(overview.managed_trusted_count, 2);
        assert_eq!(overview.managed_untrusted_count, 1);
    }

    #[test]
    fn adv_11_t3_3way_sync_neutral_and_paused_preservation() {
        use ai_project_manager_lib::models::{LifecycleStage, UpdateProjectInput};
        use ai_project_manager_lib::t3code;
        use rusqlite::Connection;

        let dir = std::env::temp_dir().join(format!(
            "ai-pm-t3-neutral-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let userdata = dir.join("userdata");
        let p_inbox_dir = dir.join("proj-inbox");
        let p_paused_dir = dir.join("proj-paused");
        fs::create_dir_all(&userdata).unwrap();
        fs::create_dir_all(&p_inbox_dir).unwrap();
        fs::create_dir_all(&p_paused_dir).unwrap();

        let db = Database::open(&dir.join("ai-pm.db")).unwrap();
        let t3_db_path = userdata.join("statev2.sqlite");

        let p_inbox_raw = db
            .upsert_discovered_project(&p_inbox_dir.to_string_lossy(), true)
            .unwrap();
        let p_inbox = db
            .update_project(UpdateProjectInput {
                id: p_inbox_raw.id,
                display_name: None,
                stage: Some(LifecycleStage::Inbox),
                project_kind: None,
                priority: None,
                tags: None,
                group_name: None,
                is_pinned: Some(false),
                is_hidden: Some(false),
                current_focus: None,
                skip_github_check: None,
                skip_version_check: None,
                skip_review_check: None,
                custom_commands: None,
                preferred_ai_engine: None,
            })
            .unwrap();

        let p_paused_raw = db
            .upsert_discovered_project(&p_paused_dir.to_string_lossy(), true)
            .unwrap();
        let p_paused = db
            .update_project(UpdateProjectInput {
                id: p_paused_raw.id,
                display_name: None,
                stage: Some(LifecycleStage::Paused),
                project_kind: None,
                priority: None,
                tags: None,
                group_name: None,
                is_pinned: Some(false),
                is_hidden: Some(false),
                current_focus: None,
                skip_github_check: None,
                skip_version_check: None,
                skip_review_check: None,
                custom_commands: None,
                preferred_ai_engine: None,
            })
            .unwrap();

        {
            let conn = Connection::open(&t3_db_path).unwrap();
            conn.execute_batch(
                r#"
                CREATE TABLE projection_projects (
                    project_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    workspace_root TEXT NOT NULL,
                    scripts_json TEXT NOT NULL DEFAULT '[]',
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
                    runtime_mode TEXT NOT NULL DEFAULT 'full-access',
                    interaction_mode TEXT NOT NULL DEFAULT 'default',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    archived_at TEXT,
                    deleted_at TEXT,
                    payload_json TEXT NOT NULL DEFAULT '{}'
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
                "#,
            )
            .unwrap();
            // proj-inbox is active in T3 (not archived) -> MUST stay Inbox in AI-PM!
            conn.execute(
                "INSERT INTO projection_projects (project_id, title, workspace_root, pinned_at, archived_at, created_at, updated_at)
                 VALUES ('t3-inbox', 'proj-inbox', ?1, NULL, NULL, '2026-12-01T00:00:00Z', '2099-01-01T00:00:00Z')",
                [p_inbox_dir.to_string_lossy().to_string()],
            )
            .unwrap();
            // proj-paused is archived in T3 -> MUST stay Paused (not clobbered to Archived)!
            conn.execute(
                "INSERT INTO projection_projects (project_id, title, workspace_root, pinned_at, archived_at, created_at, updated_at)
                 VALUES ('t3-paused', 'proj-paused', ?1, NULL, '2026-12-02T00:00:00Z', '2026-12-01T00:00:00Z', '2099-01-01T00:00:00Z')",
                [p_paused_dir.to_string_lossy().to_string()],
            )
            .unwrap();
        }

        let projects = db.list_projects().unwrap();
        let pull_1 = t3code::pull_t3_state_to_ai_pm(
            &db,
            &projects,
            Some(&dir.to_string_lossy()),
            false,
        )
        .unwrap();
        assert_eq!(pull_1.ai_pm_updated, 0, "neither Inbox nor Paused should be clobbered: {pull_1:?}");

        let after_1 = db.list_projects().unwrap();
        assert_eq!(
            after_1.iter().find(|x| x.id == p_inbox.id).unwrap().stage,
            LifecycleStage::Inbox
        );
        assert_eq!(
            after_1.iter().find(|x| x.id == p_paused.id).unwrap().stage,
            LifecycleStage::Paused
        );

        // Now user explicitly archives proj-inbox in T3 -> pull should archive it in AI-PM
        // And user unarchives proj-paused in T3 -> pull should restore it to Active in AI-PM
        {
            let conn = Connection::open(&t3_db_path).unwrap();
            conn.execute(
                "UPDATE projection_projects SET archived_at = '2099-02-01T00:00:00Z' WHERE project_id = 't3-inbox'",
                [],
            )
            .unwrap();
            conn.execute(
                "UPDATE projection_projects SET archived_at = NULL WHERE project_id = 't3-paused'",
                [],
            )
            .unwrap();
        }

        let pull_2 = t3code::pull_t3_state_to_ai_pm(
            &db,
            &after_1,
            Some(&dir.to_string_lossy()),
            false,
        )
        .unwrap();
        assert_eq!(pull_2.ai_pm_updated, 2, "both transitions should apply: {pull_2:?}");
        let after_2 = db.list_projects().unwrap();
        assert_eq!(
            after_2.iter().find(|x| x.id == p_inbox.id).unwrap().stage,
            LifecycleStage::Archived
        );
        assert_eq!(
            after_2.iter().find(|x| x.id == p_paused.id).unwrap().stage,
            LifecycleStage::Active
        );

        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn adv_12_codex_and_long_tail_fts5_session_search() {
        use ai_project_manager_lib::agent_stealth::StealthPaths;
        use ai_project_manager_lib::session_search;

        let dir = std::env::temp_dir().join(format!(
            "ai-pm-fts-codex-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let claude_dir = dir.join(".claude");
        let codex_dir = dir.join(".codex");
        let paths = StealthPaths::from_claude_dir(&claude_dir);
        let claude_proj = paths.projects_dir.join("E--code-Audit");
        let codex_active = codex_dir.join("sessions").join("2026").join("12").join("15");
        let codex_arch = codex_dir.join("archived_sessions");
        fs::create_dir_all(&claude_proj).unwrap();
        fs::create_dir_all(&codex_active).unwrap();
        fs::create_dir_all(&codex_arch).unwrap();

        // 1. Long Claude session with >50k filler + >1.2MB garbage line + unique tail conclusion
        let mut long_claude = String::new();
        long_claude.push_str(
            r#"{"type":"user","sessionId":"cccc1111-0000-4000-8000-000000000001","cwd":"E:\\code\\Audit","message":{"content":"开始核对长期应收款账龄表"}}"#,
        );
        long_claude.push('\n');
        let filler_msg = "x".repeat(1100);
        for _ in 0..55 {
            long_claude.push_str(&format!(
                r#"{{"type":"assistant","sessionId":"cccc1111-0000-4000-8000-000000000001","message":{{"content":"{filler_msg}"}}}}"#
            ));
            long_claude.push('\n');
        }
        // Oversized > 1MB single line must be skipped cleanly without OOM or crash
        let huge_blob = "B".repeat(1_150_000);
        long_claude.push_str(&format!(
            r#"{{"type":"assistant","sessionId":"cccc1111-0000-4000-8000-000000000001","message":{{"content":"HUGE_SKIP_TOKEN {huge_blob}"}}}}"#
        ));
        long_claude.push('\n');
        // Late tail conclusion must STILL be indexed via tail rolling buffer!
        long_claude.push_str(
            r#"{"type":"assistant","sessionId":"cccc1111-0000-4000-8000-000000000001","message":{"content":"最终审计结论：已完成重分类调整 UNIQUE_TAIL_VERDICT_987"}}"#,
        );
        long_claude.push('\n');
        fs::write(
            claude_proj.join("cccc1111-0000-4000-8000-000000000001.jsonl"),
            long_claude,
        )
        .unwrap();

        // 2. Active Codex rollout with injected boilerplate + real user/assistant turns
        let codex_active_jsonl = concat!(
            r#"{"type":"session_meta","payload":{"id":"dddd2222-0000-4000-8000-000000000002","cwd":"\\\\?\\E:\\code\\DemoCodex"}}"#,
            "\n",
            r##"{"type":"response_item","payload":{"role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions for E:\\code\\DemoCodex BOILERPLATE_SECRET_XYZ"}]}}"##,
            "\n",
            r#"{"type":"response_item","payload":{"role":"user","content":[{"type":"input_text","text":"<environment_context>ENV_BOILERPLATE_999</environment_context>"}]}}"#,
            "\n",
            r#"{"type":"response_item","payload":{"role":"user","content":[{"type":"input_text","text":"帮我排查 Codex 增量索引的账龄算法"}]}}"#,
            "\n",
            r#"{"type":"event_msg","payload":{"type":"agent_message","message":"已定位到 FIFO 核销边界并修复 CODEX_ACTIVE_FIX_456"}}"#,
            "\n"
        );
        fs::write(
            codex_active.join("rollout-2026-12-15T10-00-00-dddd2222-0000-4000-8000-000000000002.jsonl"),
            codex_active_jsonl,
        )
        .unwrap();

        // 3. Archived Codex rollout
        let codex_arch_jsonl = concat!(
            r#"{"type":"session_meta","payload":{"id":"eeee3333-0000-4000-8000-000000000003","cwd":"E:\\code\\OldCodex"}}"#,
            "\n",
            r#"{"type":"event_msg","payload":{"type":"user_message","message":"归档会话测试 ARCHIVED_CODEX_KEYWORD_777"}}"#,
            "\n"
        );
        fs::write(
            codex_arch.join("rollout-2026-12-10T10-00-00-eeee3333-0000-4000-8000-000000000003.jsonl"),
            codex_arch_jsonl,
        )
        .unwrap();

        let db = Database::open(&dir.join("search.db")).unwrap();

        // A. Tail conclusion in ultra-long Claude session MUST be found
        let tail_res = session_search::search_sessions_at(
            &db,
            &paths,
            Some(&codex_dir),
            "UNIQUE_TAIL_VERDICT_987",
            10,
            false,
            None,
        )
        .unwrap();
        assert_eq!(tail_res.total_indexed, 3);
        assert_eq!(tail_res.hits.len(), 1);
        assert_eq!(tail_res.hits[0].engine, "claude");
        assert!(tail_res.hits[0].snippet.contains("UNIQUE_TAIL_VERDICT_987"));

        // B. Oversized >1MB line MUST be skipped
        let huge_res = session_search::search_sessions_at(
            &db,
            &paths,
            Some(&codex_dir),
            "HUGE_SKIP_TOKEN",
            10,
            false,
            None,
        )
        .unwrap();
        assert!(huge_res.hits.is_empty(), ">1MB line must not be indexed");

        // C. Codex injected boilerplate MUST NOT produce false hits
        for noise in ["BOILERPLATE_SECRET_XYZ", "ENV_BOILERPLATE_999"] {
            let r = session_search::search_sessions_at(
                &db,
                &paths,
                Some(&codex_dir),
                noise,
                10,
                false,
                Some("codex"),
            )
            .unwrap();
            assert!(r.hits.is_empty(), "boilerplate {noise} must never match");
        }

        // D. Active Codex hit has engine="codex", card_state="visible", stripped verbatim cwd
        let codex_res = session_search::search_sessions_at(
            &db,
            &paths,
            Some(&codex_dir),
            "CODEX_ACTIVE_FIX_456",
            10,
            false,
            Some("codex"),
        )
        .unwrap();
        assert_eq!(codex_res.hits.len(), 1);
        assert_eq!(codex_res.hits[0].engine, "codex");
        assert_eq!(codex_res.hits[0].card_state, "visible");
        assert_eq!(codex_res.hits[0].cwd.as_deref(), Some(r"E:\code\DemoCodex"));

        // E. Archived Codex hit has card_state="hidden"
        let arch_res = session_search::search_sessions_at(
            &db,
            &paths,
            Some(&codex_dir),
            "ARCHIVED_CODEX_KEYWORD_777",
            10,
            false,
            Some("codex"),
        )
        .unwrap();
        assert_eq!(arch_res.hits.len(), 1);
        assert_eq!(arch_res.hits[0].card_state, "hidden");

        // F. 2-char CJK query matches BOTH Claude and Codex when unfiltered, and isolates per engine_filter
        let cjk_all = session_search::search_sessions_at(
            &db,
            &paths,
            Some(&codex_dir),
            "账龄",
            10,
            false,
            None,
        )
        .unwrap();
        assert_eq!(cjk_all.hits.len(), 2);
        let cjk_codex_only = session_search::search_sessions_at(
            &db,
            &paths,
            Some(&codex_dir),
            "账龄",
            10,
            false,
            Some("codex"),
        )
        .unwrap();
        assert_eq!(cjk_codex_only.hits.len(), 1);
        assert_eq!(cjk_codex_only.hits[0].engine, "codex");

        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn adv_13_cli_toolbox_discovery_staleness_and_db_roundtrip() {
        use ai_project_manager_lib::cli_toolbox;
        use ai_project_manager_lib::models::CompanionCliConfig;

        let dir = std::env::temp_dir().join(format!(
            "ai-pm-cli-tb-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let local_bin = dir.join("local_bin");
        let skills_dir = dir.join("skills");
        let proj_a_dir = dir.join("proj-a");
        let proj_b_dir = dir.join("proj-b");
        fs::create_dir_all(&local_bin).unwrap();
        fs::create_dir_all(&skills_dir).unwrap();
        fs::create_dir_all(&proj_a_dir).unwrap();
        fs::create_dir_all(&proj_b_dir).unwrap();

        // Populate synthetic ~/.local/bin
        fs::write(local_bin.join("mycli.cmd"), "@echo off\necho mycli 1.2.3\n").unwrap();
        fs::write(local_bin.join("mycli"), "bare-wrapper").unwrap();
        fs::write(local_bin.join("xocr.cmd"), "@echo off\n").unwrap();
        fs::write(local_bin.join("xiaomi_ocr.py"), "# ignored").unwrap();
        fs::write(local_bin.join("python3.12.exe"), b"sys").unwrap();
        fs::write(local_bin.join("uv.exe"), b"sys").unwrap();
        fs::write(local_bin.join("rg.exe"), b"sys").unwrap();
        fs::write(local_bin.join("claude"), b"sys").unwrap();
        fs::write(local_bin.join("mycli.cmd.bak"), b"ignored").unwrap();

        // Populate synthetic skills
        fs::create_dir_all(skills_dir.join("mycli-cli")).unwrap();
        fs::write(skills_dir.join("mycli-cli").join("SKILL.md"), "# mycli").unwrap();
        fs::create_dir_all(skills_dir.join("officecli")).unwrap();
        fs::write(skills_dir.join("officecli").join("SKILL.md"), "# officecli").unwrap();
        fs::create_dir_all(skills_dir.join("cli-hub-meta-skill")).unwrap();
        fs::write(skills_dir.join("cli-hub-meta-skill").join("SKILL.md"), "# meta").unwrap();

        // 1. DB roundtrip for companion_cli
        let db = Database::open(&dir.join("cli.db")).unwrap();
        let pa = db
            .upsert_discovered_project(&proj_a_dir.to_string_lossy(), true)
            .unwrap();
        let pb = db
            .upsert_discovered_project(&proj_b_dir.to_string_lossy(), true)
            .unwrap();

        let saved_a = db
            .set_project_companion_cli(
                &pa.id,
                Some(CompanionCliConfig {
                    command: " mycli ".to_string(),
                    install_command: Some("pnpm build:cli".to_string()),
                    skill_name: None,
                    version_args: None,
                }),
            )
            .unwrap();
        assert_eq!(saved_a.companion_cli.as_ref().unwrap().command, "mycli");

        db.set_project_companion_cli(
            &pb.id,
            Some(CompanionCliConfig {
                command: "nonexistent_tool_xyz_999".to_string(),
                install_command: None,
                skill_name: None,
                version_args: None,
            }),
        )
        .unwrap();

        // 2. Path traversal / injection rejection
        assert!(cli_toolbox::resolve_command_binary("../evil", &local_bin).is_none());
        assert!(cli_toolbox::resolve_command_binary("mycli; calc.exe", &local_bin).is_none());
        assert!(cli_toolbox::resolve_command_binary("mycli", &local_bin).is_some());

        // 3. Fast zero-subprocess inspect
        let projects = db.list_projects().unwrap();
        let ov = cli_toolbox::inspect_cli_toolbox_at(
            &projects,
            &local_bin,
            std::slice::from_ref(&skills_dir),
            false,
        );
        assert_eq!(ov.project_clis.len(), 2);
        // Sorted missing first, then ready
        assert_eq!(ov.project_clis[0].config.command, "nonexistent_tool_xyz_999");
        assert_eq!(ov.project_clis[0].status, "missing");
        assert!(!ov.project_clis[0].skill_found);

        assert_eq!(ov.project_clis[1].config.command, "mycli");
        assert_eq!(ov.project_clis[1].status, "ready");
        assert!(ov.project_clis[1].skill_found, "must auto-match mycli-cli skill");
        assert!(ov.project_clis[1].binary_path.as_deref().unwrap().ends_with("mycli.cmd"));

        // Unbound custom bins should ONLY contain xocr (mycli is bound, python/uv/rg/claude are system, .py/.bak ignored)
        let unbound_cmds: Vec<&str> = ov
            .unbound_custom_bins
            .iter()
            .map(|b| b.command.as_str())
            .collect();
        assert_eq!(unbound_cmds, vec!["xocr"]);
        assert_eq!(ov.system_bins.len(), 4);

        // Third-party CLI skills should contain officecli, NOT cli-hub-meta-skill and NOT paired mycli-cli
        let tp_names: Vec<&str> = ov
            .third_party_cli_skills
            .iter()
            .map(|s| s.skill_name.as_str())
            .collect();
        assert_eq!(tp_names, vec!["officecli"]);

        // 4. Clearing binding removes it cleanly
        let cleared = db.set_project_companion_cli(&pb.id, None).unwrap();
        assert!(cleared.companion_cli.is_none());

        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }
}
