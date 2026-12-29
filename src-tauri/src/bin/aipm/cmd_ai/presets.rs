use super::*;
use ai_project_manager_lib::{
    ai_discovery::{list_global_ai_presets, run_preset, PresetOptions},
    models::AiConfigPreset,
};

fn counts(p: &AiConfigPreset) -> serde_json::Map<String, Value> {
    let mut counts = serde_json::Map::new();
    let a = &p.payload;
    if a.include_mcp || a.include_skills || a.include_plugins || a.include_behavior {
        counts.insert(
            "claude".into(),
            json!(a.enabled_local_mcps.len() + a.disabled_global_mcps.len()),
        );
    }
    for (engine, names) in [("agy", &a.agy_mcps), ("codex", &a.codex_mcps)] {
        if p.is_builtin || !names.is_empty() {
            counts.insert(engine.into(), json!(names.len()));
        }
    }
    counts
}

pub(super) fn handle(
    db: &Database,
    sub: &str,
    args: &ParsedArgs,
    as_json: bool,
) -> Result<(), String> {
    if sub == "presets" {
        let mut lines = Vec::new();
        let mut rows = Vec::new();
        for preset in list_global_ai_presets(db)? {
            let mcps = counts(&preset);
            lines.push(format!(
                "{}  {}  {}",
                preset.id,
                preset.name,
                mcps.iter()
                    .map(|(e, n)| format!("{e} {n}"))
                    .collect::<Vec<_>>()
                    .join(" / ")
            ));
            rows.push(json!({"id":preset.id,"name":preset.name,"engines":mcps.keys().collect::<Vec<_>>(),"mcpCounts":mcps}));
        }
        print_output(
            as_json,
            &json!({"ok":true,"presets":rows}),
            &lines.join("\n"),
        );
        return Ok(());
    }
    let projects = db.list_projects()?;
    let target = args
        .positionals
        .first()
        .map(String::as_str)
        .or_else(|| args.get("project"))
        .ok_or("请指定项目")?;
    let project = require_project(&projects, Some(target))?;
    let id = args.get("preset").ok_or("请指定 --preset <id|name>")?;
    let mut engines = args.csv("engine");
    if args.has("engine") && engines.is_empty() {
        return Err("请指定引擎".into());
    }
    if engines.is_empty() || engines == ["all"] {
        engines = vec!["claude".into(), "agy".into(), "codex".into()];
    }
    if engines
        .iter()
        .any(|s| !matches!(s.as_str(), "claude" | "agy" | "codex"))
    {
        return Err("无效引擎，请指定 all 或 claude,agy,codex".into());
    }
    let dry = args.has("dry-run");
    let mode = if args.has("mode") {
        args.get("mode").ok_or("请指定模式")?
    } else {
        "merge"
    };
    let preview = run_preset(
        db,
        &project.path,
        id,
        "local",
        mode,
        None,
        PresetOptions {
            write: !dry,
            engines: &engines,
        },
    )?;
    let mut stats = serde_json::Map::new();
    let mut lines = vec![format!(
        "{} {} · {}",
        if dry { "预演" } else { "已套用" },
        preview.preset_name,
        preview.align_mode
    )];
    for engine in engines {
        let mut applied = 0;
        let mut missing = 0;
        let mut sse = 0;
        let mut diffs = Vec::new();
        for d in &preview.diffs {
            let owner = match d.section.as_str() {
                "agy" => "agy",
                "codex" => "codex",
                _ => "claude",
            };
            if engine != owner {
                continue;
            }
            match d.action.as_str() {
                "missing_source" => missing += 1,
                "unsupported_sse" => sse += 1,
                _ => applied += 1,
            }
            diffs.push(d);
            lines.push(format!(
                "{engine}  {}  {} → {}",
                d.target, d.before, d.after
            ));
        }
        let skipped = missing
            + sse
            + preview
                .unchanged_mcps
                .get(&engine)
                .copied()
                .unwrap_or_default();
        lines.push(format!(
            "{engine}  变更 {applied}  跳过 {skipped}  缺失 {missing}  SSE {sse}"
        ));
        stats.insert(engine,json!({"applied":applied,"skipped":skipped,"missingSource":missing,"unsupportedSse":sse,"diffs":diffs}));
    }
    print_output(
        as_json,
        &json!({"ok":true,"dryRun":dry,"mode":preview.align_mode,"presetId":preview.preset_id,"engines":stats,"diffs":preview.diffs}),
        &lines.join("\n"),
    );
    Ok(())
}
