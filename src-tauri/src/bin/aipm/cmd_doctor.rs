use crate::common::{print_output, project_label, resolve_t3_home, ParsedArgs};
use ai_project_manager_lib::antigravity;
use ai_project_manager_lib::claude_config;
use ai_project_manager_lib::cli_toolbox;
use ai_project_manager_lib::codex;
use ai_project_manager_lib::db::Database;
use ai_project_manager_lib::mcp_health::{self, Action};
use ai_project_manager_lib::models::LifecycleStage;
use ai_project_manager_lib::orca;
use ai_project_manager_lib::t3code;
use ai_project_manager_lib::telemetry;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};

const LEGACY_MCP_SERVER_NAME: &str = "ai-project-manager";

fn detect_legacy_json_mcp(json_path: &Path) -> bool {
    let Ok(raw) = fs::read_to_string(json_path) else {
        return false;
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    val.get("mcpServers")
        .and_then(|m| m.as_object())
        .is_some_and(|m| m.contains_key(LEGACY_MCP_SERVER_NAME))
}

fn remove_legacy_json_mcp(json_path: &Path) -> Result<bool, String> {
    if !json_path.is_file() {
        return Ok(false);
    }
    let raw = fs::read_to_string(json_path)
        .map_err(|e| format!("读取 {} 失败: {e}", json_path.display()))?;
    let mut val: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("解析 {} JSON 失败（拒绝覆盖损坏文件）: {e}", json_path.display()))?;
    let removed = val
        .get_mut("mcpServers")
        .and_then(|m| m.as_object_mut())
        .and_then(|m| m.remove(LEGACY_MCP_SERVER_NAME))
        .is_some();
    if !removed {
        return Ok(false);
    }
    claude_config::write_json_atomically_with_backup(json_path, &val, ".ai-pm.bak")?;
    Ok(true)
}

fn detect_legacy_codex_mcp(config_toml: &Path) -> bool {
    let Ok(raw) = fs::read_to_string(config_toml) else {
        return false;
    };
    let Ok(doc) = raw.parse::<toml_edit::DocumentMut>() else {
        return false;
    };
    doc.get("mcp_servers")
        .and_then(|t| t.as_table_like())
        .is_some_and(|t| t.contains_key(LEGACY_MCP_SERVER_NAME))
}

fn handle_clean_legacy_mcp(
    claude_json: Option<&Path>,
    agy_mcp_path: Option<&Path>,
    codex_toml_path: &Path,
    t3_root: &Path,
    dry_run: bool,
    as_json: bool,
) -> Result<(), String> {
    let mut targets: Vec<(&str, PathBuf)> = Vec::new();
    if let Some(p) = claude_json {
        if detect_legacy_json_mcp(p) {
            targets.push(("claude", p.to_path_buf()));
        }
    }
    if let Some(p) = agy_mcp_path {
        if detect_legacy_json_mcp(p) {
            targets.push(("agy", p.to_path_buf()));
        }
    }
    if detect_legacy_codex_mcp(codex_toml_path) {
        targets.push(("codex", codex_toml_path.to_path_buf()));
    }

    if let Some(path) = mcp_health::t3_legacy_path(t3_root)? {
        targets.push(("t3", path));
    }
    if dry_run {
        let items: Vec<Value> = targets
            .iter()
            .map(|(engine, path)| {
                json!({
                    "engine": engine,
                    "configPath": path.to_string_lossy(),
                    "backupPath": format!("{}.ai-pm.bak", path.to_string_lossy()),
                    "action": "remove_legacy_mcp",
                })
            })
            .collect();
        let val = json!({
            "ok": true,
            "dryRun": true,
            "action": "clean_legacy_mcp",
            "serverName": LEGACY_MCP_SERVER_NAME,
            "pendingCount": targets.len(),
            "targets": items,
        });
        let human = if targets.is_empty() {
            "[预演] 未检测到遗留 ai-project-manager MCP 注册项，无需清理".to_string()
        } else {
            let summary: Vec<String> = targets
                .iter()
                .map(|(e, p)| format!("  - [{e}] {}（写入前备份 .ai-pm.bak）", p.display()))
                .collect();
            format!(
                "[预演] 将从 {} 个引擎配置中移除遗留 {} MCP：\n{}",
                targets.len(),
                LEGACY_MCP_SERVER_NAME,
                summary.join("\n")
            )
        };
        print_output(as_json, &val, &human);
        return Ok(());
    }

    let mut cleaned: Vec<Value> = Vec::new();
    let mut errors: Vec<Value> = Vec::new();
    for (engine, path) in &targets {
        let res: Result<bool, String> = match *engine {
            "claude" | "agy" => remove_legacy_json_mcp(path),
            "codex" => codex::remove_codex_mcp_server(LEGACY_MCP_SERVER_NAME).map(|_| true),
            "t3" => t3code::remove_legacy_mcp(t3_root),
            _ => Ok(false),
        };
        match res {
            Ok(true) => cleaned.push(json!({
                "engine": engine,
                "configPath": path.to_string_lossy(),
                "backupPath": format!("{}.ai-pm.bak", path.to_string_lossy()),
            })),
            Ok(false) => {}
            Err(e) => errors.push(json!({
                "engine": engine,
                "configPath": path.to_string_lossy(),
                "error": e,
            })),
        }
    }

    if !errors.is_empty() && cleaned.is_empty() {
        return Err(format!(
            "清理遗留 MCP 失败：{}",
            errors[0]["error"].as_str().unwrap_or("未知错误")
        ));
    }

    let val = json!({
        "ok": errors.is_empty(),
        "dryRun": false,
        "action": "clean_legacy_mcp",
        "serverName": LEGACY_MCP_SERVER_NAME,
        "cleanedCount": cleaned.len(),
        "cleaned": cleaned,
        "errors": errors,
    });
    let human = if targets.is_empty() {
        "未检测到遗留 ai-project-manager MCP 注册项，无需清理".to_string()
    } else if errors.is_empty() {
        format!(
            "已安全移除 {} 个引擎中的遗留 {} MCP（已生成 .ai-pm.bak 备份）",
            cleaned.len(),
            LEGACY_MCP_SERVER_NAME
        )
    } else {
        format!(
            "部分清理完成：成功 {} 个，失败 {} 个",
            cleaned.len(),
            errors.len()
        )
    };
    print_output(as_json, &val, &human);
    Ok(())
}

fn project_path_hygiene<'a>(paths: impl Iterator<Item = &'a str>) -> Vec<String> {
    let mut seen = std::collections::HashMap::new();
    let mut issues = Vec::new();
    for path in paths {
        let key = ai_project_manager_lib::models::path_key(path);
        if path.trim().replace('/', "\\").starts_with(r"\\?\") {
            issues.push(format!("扩展路径前缀 {path}"));
        }
        if let Some(previous) = seen.insert(key, path) {
            issues.push(format!("重复路径 {previous} / {path}"));
        }
        if ai_project_manager_lib::discovery::is_engine_scratch_path(path) {
            issues.push(format!("引擎临时目录 {path}"));
        }
    }
    issues
}

#[test]
fn path_hygiene_reports_duplicates_and_scratch() {
    let paths = [
        r"\\?\C:\Code",
        r"c:\code",
        r"D:\Documents\codex\a",
        r"E:\.orca\bots",
    ];
    assert_eq!(project_path_hygiene(paths.into_iter()).len(), 4);
}

pub fn handle_doctor(
    db: &Database,
    db_path: &Path,
    args: &ParsedArgs,
    as_json: bool,
) -> Result<(), String> {
    let claude_json = args
        .get("claude-json")
        .map(PathBuf::from)
        .or_else(claude_config::claude_json_path);
    let home = antigravity::home_dir();
    let agy_mcp_path = args
        .get("agy-mcp-json")
        .map(PathBuf::from)
        .or_else(|| home.as_deref().map(antigravity::agy_global_mcp_config_path_at));
    let codex_toml_path = codex::codex_config_toml_path();
    let t3_home = resolve_t3_home(db, args.get("t3-home"));
    let t3_root = t3code::resolve_t3_home(t3_home.as_deref());

    if args.has("probe-mcp") && !args.has("dry-run") {
        let tests = mcp_health::probe::run(t3_home.as_deref())?;
        if let Some(raw_id) = args.get("mcp-probe-id") {
            let id = uuid::Uuid::parse_str(raw_id).map_err(|_| "测试任务编号无效")?;
            let file = fs::File::create_new(mcp_health::probe::reply_file(id))
                .map_err(|_| "无法创建测试结果文件")?;
            return serde_json::to_writer(file, &tests).map_err(|_| "无法保存测试结果".into());
        }
        let lines = tests.iter().map(|r| format!("{} · {} · {:?} ({} ms)",
            r.name, r.source, r.status, r.elapsed_ms)).collect::<Vec<_>>();
        print_output(as_json, &json!({"ok":true,"tests":tests}), &lines.join("\n"));
        return Ok(());
    }

    if args.has("mcp-health") || args.has("repair-codex-paths") || args.has("probe-mcp") {
        let apply = args.has("repair-codex-paths") && !args.has("dry-run") && !args.has("mcp-health");
        let report = mcp_health::check(t3_home.as_deref(), apply.then_some(Action::RepairPaths))?;
        let mut lines = vec![format!("MCP 配置检查 · {} 项 · 可修复路径 {} 处 · 已更新 {} 处",
            report.rows.len(), report.path_changes, report.applied)];
        lines.extend(report.summary());
        print_output(as_json, &json!({"ok":true,"dryRun":!apply,"mcpHealth":report}), &lines.join("\n"));
        return Ok(());
    }

    if args.has("clean-legacy-mcp") {
        return handle_clean_legacy_mcp(
            claude_json.as_deref(),
            agy_mcp_path.as_deref(),
            &codex_toml_path,
            &t3_root,
            args.has("dry-run"),
            as_json,
        );
    }

    if args.has("rebuild-telemetry") {
        let t3_home = resolve_t3_home(db, args.get("t3-home"));
        if args.has("dry-run") {
            let st = telemetry::get_telemetry_status(db)?;
            let val = json!({
                "ok": true,
                "dryRun": true,
                "action": "rebuild_telemetry",
                "current": st,
            });
            print_output(
                as_json,
                &val,
                &format!(
                    "[预演] 将清空并重建遥测事实库（当前：Git {} 仓/{} 提交 · Claude {} 文件 · T3 {} · Codex {} · AGY {} · 约 {:.1} KB）",
                    st.git_repos_indexed,
                    st.git_commits_indexed,
                    st.claude_files_indexed,
                    st.t3_threads_indexed,
                    st.codex_sessions_indexed,
                    st.agy_sessions_indexed,
                    st.estimated_bytes as f64 / 1024.0
                ),
            );
            return Ok(());
        }
        let started = std::time::Instant::now();
        let st = telemetry::rebuild_telemetry(db, t3_home.as_deref())?;
        let elapsed_ms = started.elapsed().as_millis() as u64;
        let has_failed = st.source_statuses.values().any(|s| s.status == "failed");
        let has_stale = st.source_statuses.values().any(|s| s.status == "stale");
        let val = json!({
            "ok": !has_failed,
            "rebuilt": !has_failed,
            "partial": has_failed || has_stale,
            "action": "rebuild_telemetry",
            "elapsedMs": elapsed_ms,
            "sources": st.source_statuses,
            "telemetry": st,
        });
        let orca_note = st
            .source_statuses
            .get("orca")
            .map(|s| format!("Orca {}({})", st.orca_sessions_indexed, s.status))
            .unwrap_or_else(|| format!("Orca {}", st.orca_sessions_indexed));
        print_output(
            as_json,
            &val,
            &format!(
                "已重建 ULTE 遥测事实库（耗时 {} ms）：Git {} 仓/{} 提交 · Claude {} 文件/{} 日桶 · T3 {} · Codex {} · AGY {} · {} · cc-switch {} 小时桶（约 {:.1} KB）",
                elapsed_ms,
                st.git_repos_indexed,
                st.git_commits_indexed,
                st.claude_files_indexed,
                st.claude_daily_rows,
                st.t3_threads_indexed,
                st.codex_sessions_indexed,
                st.agy_sessions_indexed,
                orca_note,
                st.cc_switch_hourly_rows,
                st.estimated_bytes as f64 / 1024.0
            ),
        );
        return Ok(());
    }

    let projects = db.list_projects()?;
    let scan_roots = db.list_scan_roots()?;
    let open_changes = db.list_global_change_items(false)?;
    let db_bytes = fs::metadata(db_path).map(|m| m.len()).unwrap_or(0);

    let active_projects = projects
        .iter()
        .filter(|p| !p.is_hidden && p.stage == LifecycleStage::Active)
        .count();
    let hidden_projects = projects.iter().filter(|p| p.is_archived()).count();
    let missing_projects = projects.iter().filter(|p| p.is_missing).count();

    let managed_pairs: Vec<(String, String)> = projects
        .iter()
        .map(|p| (p.path.clone(), project_label(p)))
        .collect();
    let managed_paths: Vec<String> = projects.iter().map(|p| p.path.clone()).collect();
    let root_paths: Vec<String> = scan_roots.iter().map(|r| r.path.clone()).collect();

    // 1. Claude trust + legacy MCP detection
    let claude_trust = claude_json
        .as_deref()
        .map(|cj| claude_config::inspect_claude_trust_at(cj, &managed_pairs, &root_paths, &[]));
    let claude_trusted = claude_trust
        .as_ref()
        .map(|t| t.total_managed.saturating_sub(t.untrusted_managed_count));
    let legacy_claude_mcp = claude_json
        .as_deref()
        .map(detect_legacy_json_mcp)
        .unwrap_or(false);

    // 2. Antigravity CLI + trust + legacy MCP detection
    let agy_cli = antigravity::get_agy_cli_status();
    let agy_trust = home.as_deref().map(|h| {
        let dirs_in: Vec<(String, String, &'static str)> = managed_pairs
            .iter()
            .map(|(p, l)| (p.clone(), l.clone(), "project"))
            .collect();
        antigravity::inspect_agy_trust_at(h, &dirs_in, &[])
    });
    let legacy_agy_mcp = agy_mcp_path
        .as_deref()
        .map(detect_legacy_json_mcp)
        .unwrap_or(false);

    // 3. Codex CLI + trust + legacy MCP detection
    let codex_cli = codex::get_codex_cli_status();
    let codex_trust = codex::get_codex_trust_overview(&managed_paths);
    let legacy_codex_mcp = detect_legacy_codex_mcp(&codex_toml_path);

    // 4. T3 Code environment
    let legacy_t3 = mcp_health::t3_legacy_path(&t3_root);
    let t3_env = t3code::get_t3_environment_status(t3_home.as_deref());

    // 5. CLI Toolbox overview (0 subprocesses)
    let cli_ov = cli_toolbox::get_cli_toolbox_overview(db, false)?;
    let cli_stale = cli_ov
        .project_clis
        .iter()
        .filter(|c| c.status == "stale")
        .count();
    let cli_missing = cli_ov
        .project_clis
        .iter()
        .filter(|c| c.status == "missing")
        .count();

    let mut warnings: Vec<String> = Vec::new();
    let hygiene = project_path_hygiene(projects.iter().map(|p| p.path.as_str()));
    if !hygiene.is_empty() {
        warnings.push(format!(
            "project_path_hygiene：{}。请备份后人工核对，重新定位或移除重复登记。",
            hygiene.join("、")
        ));
    }
    if missing_projects > 0 {
        warnings.push(format!("{missing_projects} 个已纳管项目本地目录缺失"));
    }
    if cli_stale > 0 {
        warnings.push(format!("{cli_stale} 个项目伴生 CLI 二进制落后于最新源码"));
    }
    if cli_missing > 0 {
        warnings.push(format!(
            "{cli_missing} 个项目伴生 CLI 未在 PATH / ~/.local/bin 中找到"
        ));
    }
    let mut legacy_mcp_engines: Vec<&str> = Vec::new();
    if legacy_claude_mcp {
        legacy_mcp_engines.push("claude");
    }
    if legacy_agy_mcp {
        legacy_mcp_engines.push("agy");
    }
    if legacy_codex_mcp {
        legacy_mcp_engines.push("codex");
    }
    if let Err(e) = &legacy_t3 {
        warnings.push(e.clone());
    }
    let legacy_t3_mcp = matches!(legacy_t3, Ok(Some(_)));
    if legacy_t3_mcp {
        legacy_mcp_engines.push("t3");
    }
    if !legacy_mcp_engines.is_empty() {
        warnings.push(format!(
            "检测到遗留 ai-project-manager MCP 注册项（{}），可执行 `aipm doctor --clean-legacy-mcp --dry-run` 预演清理",
            legacy_mcp_engines.join(", ")
        ));
    }

    let tele_status = telemetry::get_telemetry_status(db).ok();
    let orca_override = db
        .get_settings()
        .ok()
        .map(|s| s.orca_cli_path.trim().to_string())
        .filter(|s| !s.is_empty());
    let orca_cli = orca::get_orca_status(orca_override.as_deref());
    let val = json!({
        "ok": true,
        "projectPathHygiene": hygiene,
        "database": {
            "path": db_path.to_string_lossy(),
            "bytes": db_bytes,
            "projectCount": projects.len(),
            "activeProjectCount": active_projects,
            "hiddenProjectCount": hidden_projects,
            "missingProjectCount": missing_projects,
            "scanRootCount": scan_roots.len(),
            "openTodoCount": open_changes.len(),
        },
        "engines": {
            "claude": {
                "configPath": claude_json.as_ref().map(|p| p.to_string_lossy().to_string()),
                "trustedCount": claude_trusted,
                "untrustedCount": claude_trust.as_ref().map(|t| t.untrusted_managed_count),
                "totalManaged": claude_trust.as_ref().map(|t| t.total_managed),
                "legacyMcpRegistered": legacy_claude_mcp,
            },
            "agy": {
                "available": agy_cli.available,
                "version": agy_cli.version,
                "trustedCount": agy_trust.as_ref().map(|t| t.managed_trusted_count),
                "untrustedCount": agy_trust.as_ref().map(|t| t.managed_untrusted_count),
                "legacyMcpPath": agy_mcp_path.as_ref().map(|p| p.to_string_lossy().to_string()),
                "legacyMcpRegistered": legacy_agy_mcp,
            },
            "codex": {
                "available": codex_cli.available,
                "version": codex_cli.version,
                "trustedCount": codex_trust.managed_trusted_count,
                "untrustedCount": codex_trust.managed_total.saturating_sub(codex_trust.managed_trusted_count),
                "configPath": codex_toml_path.to_string_lossy(),
                "legacyMcpRegistered": legacy_codex_mcp,
            },
            "t3": {
                "t3Home": t3_env.t3_home,
                "legacyMcpRegistered": legacy_t3_mcp,
                "stateDbExists": t3_env.state_db_exists,
                "cliAvailable": t3_env.cli_path.is_some(),
                "desktopInstalled": t3_env.desktop_exe_path.is_some(),
                "serverOnline": t3_env.server_online,
            },
            "orca": {
                "available": orca_cli.available,
                "online": orca_cli.online,
                "resolvedPath": orca_cli.resolved_path,
                "source": orca_cli.source,
                "runtimeId": orca_cli.runtime_id,
                "error": orca_cli.error,
            },
        },
        "cliToolbox": {
            "boundCount": cli_ov.project_clis.len(),
            "staleCount": cli_stale,
            "missingCount": cli_missing,
            "unboundCustomCount": cli_ov.unbound_custom_bins.len(),
        },
        "legacyMcp": {
            "serverName": LEGACY_MCP_SERVER_NAME,
            "engines": legacy_mcp_engines,
        },
        "telemetry": tele_status,
        "warnings": warnings,
    });

    let tele_line = tele_status
        .map(|st| {
            format!(
                "ULTE 遥测库: Git {} 仓/{} 提交 · Claude {} 文件/{} 日桶 · T3 {} · Codex {} · AGY {} · Orca {} · cc-switch {} 小时桶（约 {:.1} KB）",
                st.git_repos_indexed,
                st.git_commits_indexed,
                st.claude_files_indexed,
                st.claude_daily_rows,
                st.t3_threads_indexed,
                st.codex_sessions_indexed,
                st.agy_sessions_indexed,
                st.orca_sessions_indexed,
                st.cc_switch_hourly_rows,
                st.estimated_bytes as f64 / 1024.0
            )
        })
        .unwrap_or_else(|| "ULTE 遥测库: 未初始化".to_string());

    let mut lines = vec![
        format!(
            "DB: {} ({:.1} KB) · 项目 {}（活跃 {} / 隐藏 {} / 缺失 {}）· 未完成待改 {}",
            db_path.display(),
            db_bytes as f64 / 1024.0,
            projects.len(),
            active_projects,
            hidden_projects,
            missing_projects,
            open_changes.len()
        ),
        format!(
            "引擎: Claude(trusted={}/{}) · AGY(available={}) · Codex(available={}, trusted={}/{}) · T3(db={}, cli={}, online={}) · Orca(cli={}, online={})",
            claude_trusted.unwrap_or(0),
            claude_trust.as_ref().map(|t| t.total_managed).unwrap_or(0),
            agy_cli.available,
            codex_cli.available,
            codex_trust.managed_trusted_count,
            codex_trust.managed_total,
            t3_env.state_db_exists,
            t3_env.cli_path.is_some(),
            t3_env.server_online,
            orca_cli.available,
            orca_cli.online
        ),
        format!(
            "CLI Toolbox: 绑定 {}（落后 {} / 缺失 {}）· 未归属 {}",
            cli_ov.project_clis.len(),
            cli_stale,
            cli_missing,
            cli_ov.unbound_custom_bins.len()
        ),
        tele_line,
    ];
    if warnings.is_empty() {
        lines.push("状态: 健康（无告警）".to_string());
    } else {
        for w in &warnings {
            lines.push(format!("  [WARN] {w}"));
        }
    }
    print_output(as_json, &val, &lines.join("\n"));
    Ok(())
}
