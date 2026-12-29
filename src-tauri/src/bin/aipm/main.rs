mod cmd_ai;
mod cmd_archive;
mod cmd_cli;
mod cmd_doctor;
mod cmd_fav;
mod cmd_log_stats;
mod cmd_ops;
mod cmd_orca;
mod cmd_project;
mod cmd_search;
mod cmd_sync_stealth;
mod cmd_t3;
mod cmd_todo;
mod common;
mod help;

#[cfg(test)]
mod codex_tests;

use ai_project_manager_lib::db::Database;
use common::{resolve_db_path, ParsedArgs, VERSION};
use help::{module_help, root_help};
use serde_json::json;

/// Top-level modules handled directly without a required subcommand.
#[cfg(test)]
pub(crate) const DIRECT_MODULES: &[&str] = &[
    "archive", "sync", "restore", "search", "doctor", "digest", "report",
];

/// Top-level modules that dispatch to a required subcommand.
#[cfg(test)]
pub(crate) const SUBCOMMAND_MODULES: &[&str] = &[
    "project", "todo", "log", "stats", "stealth", "t3", "orca", "cli", "ai", "backup", "batch", "fav",
];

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
    let preview = parsed_all.has("dry-run")
        && matches!(
            (module, rest.first().map(String::as_str)),
            ("ai", Some("apply-preset")) | ("orca", Some("sync"))
        );
    let db = if preview {
        Database::open_read_only(&db_path)
    } else {
        Database::open(&db_path)
    }
    .map_err(|e| {
        (
            format!("打开数据库失败 ({}): {e}", db_path.display()),
            as_json,
        )
    })?;

    let result = match module {
        "archive" => cmd_archive::handle_archive(&db, &parsed_all, as_json),
        "sync" => cmd_sync_stealth::handle_sync(&db, &parsed_all, as_json),
        "restore" => cmd_sync_stealth::handle_restore(&db, &parsed_all, as_json),
        "search" => cmd_search::handle_search(&db, &parsed_all, as_json),
        "doctor" => cmd_doctor::handle_doctor(&db, &db_path, &parsed_all, as_json),
        "digest" => cmd_ops::handle_digest(&db, &parsed_all, as_json),
        "report" => cmd_ops::handle_report(&db, &parsed_all, as_json),
        "project" | "todo" | "log" | "stats" | "stealth" | "t3" | "orca" | "cli" | "ai" | "backup" | "batch" | "fav" => {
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
                "project" => cmd_project::handle_project(&db, sub, &sub_args, as_json),
                "todo" => cmd_todo::handle_todo(&db, sub, &sub_args, as_json),
                "log" => cmd_log_stats::handle_log(&db, sub, &sub_args, as_json),
                "stats" => cmd_log_stats::handle_stats(&db, sub, &sub_args, as_json),
                "stealth" => cmd_sync_stealth::handle_stealth(&db, sub, &sub_args, as_json),
                "t3" => cmd_t3::handle_t3(&db, sub, &sub_args, as_json),
                "orca" => cmd_orca::handle_orca(&db, sub, &sub_args, as_json),
                "cli" => cmd_cli::handle_cli(&db, sub, &sub_args, as_json),
                "ai" => cmd_ai::handle_ai(&db, sub, &sub_args, as_json),
                "backup" => cmd_ops::handle_backup(&db, &db_path, sub, &sub_args, as_json),
                "batch" => cmd_ops::handle_batch(&db, sub, &sub_args, as_json),
                "fav" => cmd_fav::handle_fav(&db, sub, &sub_args, as_json),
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
