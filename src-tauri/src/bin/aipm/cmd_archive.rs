use crate::common::{parse_stage, print_output, resolve_t3_home, ParsedArgs};
use ai_project_manager_lib::{
    archive::{apply_archive_action, ArchiveRequest, SessionKey},
    db::Database,
    models::{path_key, ProjectRecord},
};
use serde_json::json;

pub(super) fn resolve_project(projects: &[ProjectRecord], raw: &str) -> Result<String, String> {
    let path = path_key(raw);
    if let Some(p) = projects
        .iter()
        .find(|p| p.id == raw || path_key(&p.path) == path)
    {
        return Ok(p.id.clone());
    }
    let name = raw.to_lowercase();
    let mut found = projects.iter().filter(|p| {
        p.folder_name.to_lowercase() == name
            || p.display_name
                .as_ref()
                .is_some_and(|s| s.to_lowercase() == name)
    });
    let first = found.next().ok_or_else(|| format!("找不到项目「{raw}」"))?;
    let mut found = found.peekable();
    if found.peek().is_some() {
        let candidates = std::iter::once(first).chain(found)
            .map(|p| format!("{} ({})", p.id, p.path)).collect::<Vec<_>>().join(", ");
        return Err(format!("项目「{raw}」重名，请指定 ID 或完整路径: {candidates}"));
    }
    Ok(first.id.clone())
}

fn request(db: &Database, args: &ParsedArgs) -> Result<ArchiveRequest, String> {
    if !args.positionals.is_empty() {
        return Err("请用 --project 或 --session 指定目标".into());
    }
    for key in &args.bools {
        if !matches!(
            key.as_str(),
            "json" | "dry-run" | "sessions-only" | "restore"
        ) {
            return Err(format!("未知选项或缺少值 --{key}"));
        }
    }
    for (key, values) in &args.flags {
        if !matches!(
            key.as_str(),
            "project" | "session" | "stale-days" | "restore-stage" | "db" | "t3-home"
        ) || values.iter().any(|s| s.trim().is_empty())
        {
            return Err(format!("无效参数 --{key}"));
        }
        if matches!(key.as_str(), "project" | "session")
            && values
                .iter()
                .any(|s| s.split(',').any(|part| part.trim().is_empty()))
        {
            return Err(format!("--{key} 包含空目标"));
        }
    }
    let mut req = ArchiveRequest {
        archive: !args.has("restore"),
        dry_run: args.has("dry-run"),
        sessions_only: args.has("sessions-only"),
        ..Default::default()
    };
    let projects = db.list_projects()?;
    for raw in args.csv("project") {
        let id = resolve_project(&projects, &raw)?;
        if !req.project_ids.contains(&id) {
            req.project_ids.push(id)
        }
    }
    for raw in args.csv("session") {
        let (engine, id) = raw.split_once(':').ok_or("会话格式应为 engine:id")?;
        if !matches!(engine, "t3" | "claude" | "agy" | "codex" | "orca")
            || id.trim().is_empty()
            || id.starts_with('-')
            || id.contains(char::is_whitespace)
        {
            return Err(format!("无效会话「{raw}」"));
        }
        let key = SessionKey {
            engine: engine.into(),
            id: id.into(),
        };
        if !req.sessions.contains(&key) {
            req.sessions.push(key)
        }
    }
    if let Some(days) = args.get("stale-days") {
        if !req.archive {
            return Err("取消归档不能指定 --stale-days".into());
        }
        req.stale_days = Some(
            days.parse::<u32>()
                .ok()
                .filter(|d| (1..=3650).contains(d))
                .ok_or("超期天数应为 1 到 3650")?,
        );
    }
    if let Some(stage) = args.get("restore-stage") {
        if req.archive || !matches!(stage, "inbox" | "active" | "standby") {
            return Err("--restore-stage 需搭配 --restore，可选 inbox、active、standby".into());
        }
        req.restore_stage = Some(parse_stage(stage)?);
    }
    if req.stale_days.is_none()
        && req.sessions.is_empty()
        && (req.project_ids.is_empty() || req.sessions_only)
    {
        return Err(
            "请指定 --project、--session 或 --stale-days；仅会话模式请指定会话或天数".into(),
        );
    }
    Ok(req)
}

pub fn handle_archive(db: &Database, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
    let req = request(db, args)?;
    let dry = req.dry_run;
    let home = resolve_t3_home(db, args.get("t3-home"));
    let report = apply_archive_action(db, home.as_deref(), req)?;
    let human = format!(
        "{}{}项目 {} 个，会话 {} 条，跳过运行中 {} 条、受保护 {} 条{}{}",
        if dry { "预览 · " } else { "" },
        if report.archive {
            "归档"
        } else {
            "取消归档"
        },
        report.project_ids.len(),
        report.sessions.len(),
        report.skipped_running,
        report.skipped_protected,
        if report.t3_offline_pending {
            "，等待 T3 Code 上线"
        } else {
            ""
        },
        report
            .errors
            .iter()
            .map(|e| format!("\n{e}"))
            .collect::<String>()
    );
    let mut value = json!(report);
    value["dryRun"] = json!(dry);
    print_output(as_json, &value, &human);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn args(s: &str) -> ParsedArgs {
        ParsedArgs::parse(&s.split_whitespace().map(str::to_owned).collect::<Vec<_>>())
    }
    #[test]
    fn repeated_csv_flags_and_restore() {
        let db = Database::open_in_memory().unwrap();
        let p = db.upsert_discovered_project("E:/foo", true).unwrap();
        db.upsert_discovered_project("E:/bar", true).unwrap();
        let a=args(&format!("--project foo,E:/BAR --project {} --session claude:a,t3:b --session agy:c,codex:d --restore --restore-stage active --dry-run --json --t3-home D:/t3",p.id));
        let req = request(&db, &a).unwrap();
        assert!(req.dry_run && !req.archive && req.restore_stage.is_some());
        assert_eq!(req.sessions.len(), 4);
        assert_eq!(req.project_ids.len(), 2);
        assert_eq!(a.get("t3-home"), Some("D:/t3"));
        let req = request(&db, &args("--stale-days 7 --sessions-only")).unwrap();
        assert_eq!(req.stale_days, Some(7));
        assert!(req.sessions_only && req.archive);
    }
    #[test]
    fn rejects_ambiguous_or_invalid_targets() {
        let db = Database::open_in_memory().unwrap();
        db.upsert_discovered_project("E:/foo", true).unwrap();
        db.upsert_discovered_project("D:/foo", true).unwrap();
        for input in [
            "",
            "--project foo",
            "--project missing",
            "--session agy:",
            "--session foo:1",
            "--session t3",
            "--restore --stale-days 2",
            "--stale-days 0",
            "--restore --restore-stage archived --session t3:abc",
            "--project --stale-days 1",
            "--stale-days 2 --sessions-onli",
        ] {
            assert!(request(&db, &args(input)).is_err(), "{input}");
        }
    }
    #[test]
    fn dry_run_does_not_change_project() {
        let db = Database::open_in_memory().unwrap();
        let p = db
            .upsert_discovered_project("E:/archive-test", true)
            .unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let req = request(&db, &args("--project archive-test --dry-run")).unwrap();
        let report = apply_archive_action(&db, tmp.path().to_str(), req).unwrap();
        assert_eq!(report.project_ids, std::slice::from_ref(&p.id));
        assert!(!db.get_project(&p.id).unwrap().unwrap().is_archived());
    }
}
