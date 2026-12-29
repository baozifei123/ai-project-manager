use crate::common::{print_output, project_label, require_project, ParsedArgs};
use crate::help::module_help;
use ai_project_manager_lib::db::Database;
use ai_project_manager_lib::models::{LifecycleStage, UpdateProjectInput};
use ai_project_manager_lib::rankings::{self, RankingsRequest};
use ai_project_manager_lib::token_usage_series::{self, TokenUsageSeriesQuery};
use chrono::{Duration, Local};
use serde_json::{json, Value};
use std::collections::HashMap;
pub fn handle_log(db: &Database, sub: &str, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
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

pub fn handle_stats(db: &Database, sub: &str, args: &ParsedArgs, as_json: bool) -> Result<(), String> {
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
            let series = token_usage_series::get_token_usage_series(
                db,
                TokenUsageSeriesQuery {
                    preset: "custom".to_string(),
                    start_date: Some(from.clone()),
                    end_date: Some(to.clone()),
                    source: Some("auto".to_string()),
                    app_filter: Some("all".to_string()),
                },
            )?;
            let has_real_cost = series.active_source == "cc_switch";
            let mut total_tokens: u64 = 0;
            let mut total_messages: u64 = 0;
            let mut total_cost: f64 = 0.0;
            let mut any_estimated = false;
            let mut by_project: HashMap<String, (u64, f64)> = HashMap::new();
            for row in &series.rows {
                let row_tokens = row.usage.total_tokens();
                let row_cost = if has_real_cost && row.usage.cost_usd > 0.0 {
                    row.usage.cost_usd
                } else if row_tokens > 0 {
                    any_estimated = true;
                    (row.usage.input_tokens as f64 * 3.0
                        + row.usage.output_tokens as f64 * 15.0
                        + row.usage.cache_creation_tokens as f64 * 3.75
                        + row.usage.cache_read_tokens as f64 * 0.3)
                        / 1_000_000.0
                } else {
                    0.0
                };
                total_tokens += row_tokens;
                total_messages += row.usage.messages;
                total_cost += row_cost;
                let entry = by_project
                    .entry(row.project_name.clone())
                    .or_insert((0, 0.0));
                entry.0 += row_tokens;
                entry.1 += row_cost;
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
                "activeSource": series.active_source,
                "totalTokens": total_tokens,
                "totalMessages": total_messages,
                "estimatedCostUsd": total_cost,
                "costEstimated": any_estimated,
                "topProjects": top_json,
                "coverage": series.coverage,
            });
            let cost_label = if any_estimated {
                format!("预估费用 ~${:.2}", total_cost)
            } else {
                format!("实际费用 ${:.2}", total_cost)
            };
            let human = format!(
                "Token 统计 ({} ~ {})：总计 {} tokens · {} 条消息 · {}",
                from, to, total_tokens, total_messages, cost_label
            );
            print_output(as_json, &val, &human);
            Ok(())
        }
        "rank" | "rankings" | "board" => {
            let target = args
                .get("target")
                .unwrap_or("projects")
                .trim()
                .to_lowercase();
            let is_sessions = matches!(target.as_str(), "session" | "sessions");
            let is_groups = matches!(target.as_str(), "group" | "groups" | "category" | "categories" | "track" | "tracks");
            let default_lens = if is_sessions || is_groups { "burn" } else { "value" };
            let lens = args
                .get("lens")
                .unwrap_or(default_lens)
                .trim()
                .to_lowercase();
            let limit: usize = args
                .get("limit")
                .and_then(|s| s.parse().ok())
                .unwrap_or(20)
                .clamp(1, 200);

            let is_archived_lens = !is_sessions && !is_groups && lens == "archived";
            let all_time = args.has("all") || (is_archived_lens && args.get("days").is_none() && args.get("from").is_none());
            let days_opt = if all_time {
                Some(0)
            } else {
                args.get("days").and_then(|s| s.parse::<u32>().ok())
            };
            let start_date = if all_time {
                Some("all".to_string())
            } else {
                args.get("from")
                    .or_else(|| args.get("since"))
                    .map(|s| s.to_string())
            };
            let end_date = args
                .get("to")
                .or_else(|| args.get("until"))
                .map(|s| s.to_string());

            let snap = rankings::compute_rankings_snapshot(
                db,
                &RankingsRequest {
                    days: days_opt,
                    start_date,
                    end_date,
                    t3_home_override: args.get("t3-home").map(|s| s.to_string()),
                    session_limit: Some(250),
                },
            )?;

            if is_groups {
                let only_archived = args.has("only-archived");
                let include_archived = args.has("include-archived") || snap.is_all_time || only_archived;
                let mut rows = rankings::build_group_rankings(
                    &snap.projects,
                    &lens,
                    include_archived,
                    only_archived,
                );
                rows.truncate(limit);

                let lines: Vec<String> = rows
                    .iter()
                    .enumerate()
                    .map(|(i, g)| {
                        let champs: Vec<String> = g
                            .champions
                            .iter()
                            .map(|c| format!("{}({})", c.project_name, c.metric_label))
                            .collect();
                        let headline = match lens.as_str() {
                            "roi" => format!(
                                "均ROI {}分 · {}提交/{}待改",
                                g.avg_roi_score, g.total_commits, g.total_completed_changes
                            ),
                            "value" => format!(
                                "均价值 {}分 · A/S主力 {}个",
                                g.avg_value_score, g.high_value_count
                            ),
                            "health" => format!(
                                "均工程 {}分 · 中高风险 {}个",
                                g.avg_health_score, g.high_risk_count
                            ),
                            _ => format!(
                                "{} tok ({:.1}%) · {}会话",
                                g.total_tokens, g.burn_share_pct, g.total_sessions
                            ),
                        };
                        format!(
                            "{:>2}. {} ({}个项目) | {} | Top: {}",
                            i + 1,
                            g.group_label,
                            g.project_count,
                            headline,
                            if champs.is_empty() { "—".to_string() } else { champs.join(" / ") }
                        )
                    })
                    .collect();

                let val = json!({
                    "ok": true,
                    "target": "groups",
                    "lens": lens,
                    "startDate": snap.start_date,
                    "endDate": snap.end_date,
                    "elapsedMs": snap.elapsed_ms,
                    "telemetryEpoch": snap.telemetry_epoch,
                    "summary": snap.summary,
                    "items": rows,
                });
                let human = if lines.is_empty() {
                    format!("赛道榜 ({lens}, {} ~ {}) 暂无匹配赛道", snap.start_date, snap.end_date)
                } else {
                    format!(
                        "赛道榜 · 口径 `{}` ({} ~ {}, 共 {} 条赛道):\n{}",
                        lens,
                        snap.start_date,
                        snap.end_date,
                        lines.len(),
                        lines.join("\n")
                    )
                };
                print_output(as_json, &val, &human);
                Ok(())
            } else if is_sessions {
                let engine_filter = args
                    .get("engine")
                    .unwrap_or("all")
                    .trim()
                    .to_lowercase();
                let only_archived = args.has("only-archived");
                let only_gems = args.has("only-gems");
                let hide_unassigned = args.has("hide-unassigned");

                let mut rows: Vec<_> = snap
                    .sessions
                    .into_iter()
                    .filter(|s| engine_filter == "all" || s.engine == engine_filter)
                    .filter(|s| !only_archived || s.is_archived)
                    .filter(|s| !only_gems || s.is_gem)
                    .filter(|s| !hide_unassigned || !s.is_unassigned)
                    .collect();

                match lens.as_str() {
                    "discipline" => rows.sort_by(|a, b| {
                        b.discipline
                            .score
                            .cmp(&a.discipline.score)
                            .then_with(|| b.is_gem.cmp(&a.is_gem))
                            .then_with(|| b.last_active_ts.cmp(&a.last_active_ts))
                    }),
                    "bloat" => rows.sort_by(|a, b| {
                        b.bloat
                            .score
                            .cmp(&a.bloat.score)
                            .then_with(|| b.metric_tokens.cmp(&a.metric_tokens))
                    }),
                    "activity" => rows.sort_by(|a, b| {
                        b.activity_units
                            .cmp(&a.activity_units)
                            .then_with(|| b.last_active_ts.cmp(&a.last_active_ts))
                    }),
                    _ => rows.sort_by(|a, b| {
                        b.metric_tokens
                            .cmp(&a.metric_tokens)
                            .then_with(|| b.activity_units.cmp(&a.activity_units))
                    }),
                }
                rows.truncate(limit);

                let lines: Vec<String> = rows
                    .iter()
                    .enumerate()
                    .map(|(i, s)| {
                        let score_str = match lens.as_str() {
                            "discipline" => format!("[{} {}分] {}", s.discipline.grade, s.discipline.score, s.discipline.verdict),
                            "bloat" => format!("[{} {}分] {}", s.bloat.grade, s.bloat.score, s.bloat.verdict),
                            "activity" => s.activity_unit_label.clone(),
                            _ => format!(
                                "{} tok{}",
                                s.metric_tokens,
                                if s.is_context_window_only { "(窗口)" } else { "" }
                            ),
                        };
                        format!(
                            "{:>2}. [{}] {} | {} | {}{}{}",
                            i + 1,
                            s.engine.to_uppercase(),
                            s.title,
                            s.project_name,
                            score_str,
                            if s.is_archived { " [已归档]" } else { "" },
                            if s.is_gem { " ★" } else { "" }
                        )
                    })
                    .collect();

                let val = json!({
                    "ok": true,
                    "target": "sessions",
                    "lens": lens,
                    "startDate": snap.start_date,
                    "endDate": snap.end_date,
                    "elapsedMs": snap.elapsed_ms,
                    "telemetryEpoch": snap.telemetry_epoch,
                    "summary": snap.summary,
                    "items": rows,
                });
                let human = if lines.is_empty() {
                    format!("会话榜 ({lens}, {} ~ {}) 暂无匹配记录", snap.start_date, snap.end_date)
                } else {
                    format!(
                        "会话榜 · 口径 `{}` ({} ~ {}, Top {}):\n{}",
                        lens,
                        snap.start_date,
                        snap.end_date,
                        lines.len(),
                        lines.join("\n")
                    )
                };
                print_output(as_json, &val, &human);
                Ok(())
            } else {
                let only_archived = args.has("only-archived") || is_archived_lens;
                let include_archived = args.has("include-archived") || snap.is_all_time || only_archived;

                let mut rows: Vec<_> = snap
                    .projects
                    .into_iter()
                    .filter(|p| {
                        if only_archived {
                            p.stage == LifecycleStage::Archived
                        } else if include_archived {
                            true
                        } else {
                            p.stage != LifecycleStage::Archived
                        }
                    })
                    .filter(|p| lens != "potential" || p.potential_eligible)
                    .collect();

                match lens.as_str() {
                    "potential" => rows.sort_by(|a, b| {
                        b.potential
                            .score
                            .cmp(&a.potential.score)
                            .then_with(|| b.potential_signals.cmp(&a.potential_signals))
                    }),
                    "archived" => rows.sort_by(|a, b| {
                        b.archived_retro
                            .score
                            .cmp(&a.archived_retro.score)
                            .then_with(|| b.lifetime_done_changes.cmp(&a.lifetime_done_changes))
                    }),
                    "roi" => rows.sort_by(|a, b| {
                        b.roi
                            .score
                            .cmp(&a.roi.score)
                            .then_with(|| b.period_output_score.cmp(&a.period_output_score))
                    }),
                    "burn" => rows.sort_by(|a, b| {
                        b.period_tokens
                            .cmp(&a.period_tokens)
                            .then_with(|| b.session_count_in_range.cmp(&a.session_count_in_range))
                    }),
                    "health" => rows.sort_by(|a, b| {
                        b.health
                            .score
                            .cmp(&a.health.score)
                            .then_with(|| a.project_name.cmp(&b.project_name))
                    }),
                    "risk" => rows.sort_by(|a, b| {
                        b.risk
                            .score
                            .cmp(&a.risk.score)
                            .then_with(|| b.high_priority_open.cmp(&a.high_priority_open))
                    }),
                    _ => rows.sort_by(|a, b| {
                        b.value
                            .score
                            .cmp(&a.value.score)
                            .then_with(|| b.period_tokens.cmp(&a.period_tokens))
                    }),
                }
                rows.truncate(limit);

                let lines: Vec<String> = rows
                    .iter()
                    .enumerate()
                    .map(|(i, p)| {
                        let badge = match lens.as_str() {
                            "potential" => format!("[{} {}分] {}", p.potential.grade, p.potential.score, p.potential.verdict),
                            "archived" => format!("[{} {}分] {}", p.archived_retro.grade, p.archived_retro.score, p.archived_retro.verdict),
                            "roi" => format!("[{} {}分] {}", p.roi.grade, p.roi.score, p.roi.verdict),
                            "burn" => format!(
                                "{} tok ({:.1}% · C:{} X:{} AGY:{}) · {} 会话",
                                p.period_tokens,
                                p.burn_share_pct,
                                p.period_claude_tokens,
                                p.period_codex_tokens,
                                p.period_agy_tokens,
                                p.session_count_in_range
                            ),
                            "health" => format!("[{} {}分] {}", p.health.grade, p.health.score, p.health.verdict),
                            "risk" => format!("[{} {}分] {}", p.risk.grade, p.risk.score, p.risk.verdict),
                            _ => format!("[{} {}分] {}", p.value.grade, p.value.score, p.value.verdict),
                        };
                        format!(
                            "{:>2}. {} ({}) | {}",
                            i + 1,
                            p.project_name,
                            p.stage.as_str(),
                            badge
                        )
                    })
                    .collect();

                let val = json!({
                    "ok": true,
                    "target": "projects",
                    "lens": lens,
                    "startDate": snap.start_date,
                    "endDate": snap.end_date,
                    "elapsedMs": snap.elapsed_ms,
                    "telemetryEpoch": snap.telemetry_epoch,
                    "summary": snap.summary,
                    "items": rows,
                });
                let human = if lines.is_empty() {
                    format!("项目榜 ({lens}, {} ~ {}) 暂无匹配项目", snap.start_date, snap.end_date)
                } else {
                    format!(
                        "项目榜 · 口径 `{}` ({} ~ {}, Top {}):\n{}",
                        lens,
                        snap.start_date,
                        snap.end_date,
                        lines.len(),
                        lines.join("\n")
                    )
                };
                print_output(as_json, &val, &human);
                Ok(())
            }
        }
        "telemetry" => {
            if args.has("rebuild-telemetry") || args.has("rebuild") {
                let dry_run = args.has("dry-run");
                if dry_run {
                    let st = ai_project_manager_lib::telemetry::get_telemetry_status(db)?;
                    let val = json!({ "ok": true, "dryRun": true, "wouldRebuild": true, "telemetry": st });
                    print_output(
                        as_json,
                        &val,
                        &format!(
                            "[预演] 将清空并重建 ULTE 遥测事实库（当前：Git {} 仓/{} 提交 · Claude {} 文件 · T3 {} · Codex {} · AGY {} · 约 {:.1} KB）",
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
                let st = ai_project_manager_lib::telemetry::rebuild_telemetry(db, args.get("t3-home"))?;
                let ms = started.elapsed().as_millis() as u64;
                let has_failed = st.source_statuses.values().any(|s| s.status == "failed");
                let has_stale = st.source_statuses.values().any(|s| s.status == "stale");
                let val = json!({
                    "ok": !has_failed,
                    "rebuilt": !has_failed,
                    "partial": has_failed || has_stale,
                    "elapsedMs": ms,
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
                        "已重建 ULTE 遥测事实库（{} ms）：Git {} 仓/{} 提交 · Claude {} 文件/{} 日桶 · T3 {} · Codex {} · AGY {} · {} · cc-switch {} 小时桶（约 {:.1} KB）",
                        ms,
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
            let st = ai_project_manager_lib::telemetry::get_telemetry_status(db)?;
            let val = json!({ "ok": true, "telemetry": st });
            print_output(
                as_json,
                &val,
                &format!(
                    "ULTE 遥测库 (epoch #{}, {}): Git {} 仓/{} 提交 · Claude {} 文件/{} 日桶 · T3 {} · Codex {} · AGY {} · cc-switch {} 小时桶（约 {:.1} KB）",
                    st.epoch,
                    st.schema_version,
                    st.git_repos_indexed,
                    st.git_commits_indexed,
                    st.claude_files_indexed,
                    st.claude_daily_rows,
                    st.t3_threads_indexed,
                    st.codex_sessions_indexed,
                    st.agy_sessions_indexed,
                    st.cc_switch_hourly_rows,
                    st.estimated_bytes as f64 / 1024.0
                ),
            );
            Ok(())
        }
        "showcase" => {
            let days_opt: Option<u32> = args
                .get("days")
                .and_then(|s| s.parse::<u32>().ok())
                .map(|d| d.min(3650));
            let is_all = args.has("all");
            let start_date = if is_all {
                Some("all".to_string())
            } else {
                args.get("from")
                    .or_else(|| args.get("since"))
                    .map(|s| s.to_string())
            };
            let end_date = args
                .get("to")
                .or_else(|| args.get("until"))
                .map(|s| s.to_string());
            let category_filter = args
                .get("category")
                .and_then(ai_project_manager_lib::showcase::normalize_showcase_category);
            let kind_filter = args.get("kind").map(|s| s.trim().to_lowercase());
            let period_only = args.has("period-only");
            let include_excluded = args.has("include-excluded");
            let preset = args.get("preset").unwrap_or("portfolio");
            let work_only = preset.eq_ignore_ascii_case("work");
            let format = args.get("format").unwrap_or("text");
            let include_github = args.has("include-github");
            let limit: usize = args
                .get("limit")
                .and_then(|s| s.parse().ok())
                .unwrap_or(50)
                .clamp(1, 500);

            let snap = ai_project_manager_lib::showcase::compute_showcase_snapshot(
                db,
                &ai_project_manager_lib::showcase::ShowcaseRequest {
                    days: days_opt,
                    start_date,
                    end_date,
                    include_cover_data: Some(false),
                    force_refresh: None,
                },
            )?;

            if format.eq_ignore_ascii_case("markdown") && !as_json {
                let md = ai_project_manager_lib::showcase::format_showcase_markdown_cli(
                    &snap,
                    preset,
                    period_only,
                    include_github,
                );
                println!("{md}");
                return Ok(());
            }

            let mut filtered: Vec<_> = snap
                .items
                .iter()
                .filter(|it| include_excluded || it.is_included)
                .filter(|it| !work_only || !it.is_non_work_group)
                .filter(|it| category_filter.is_none_or(|c| it.category == c))
                .filter(|it| kind_filter.as_deref().is_none_or(|k| it.item_kind == k))
                .filter(|it| {
                    !period_only
                        || snap.is_all_time
                        || it.is_new_in_period
                        || it.has_release_in_period
                        || it.has_iteration_in_period
                })
                .cloned()
                .collect();
            filtered.truncate(limit);

            let lines: Vec<String> = filtered
                .iter()
                .enumerate()
                .map(|(i, it)| {
                    let mut tags = vec![ai_project_manager_lib::showcase::showcase_category_label(&it.category).to_string()];
                    if let Some(v) = &it.latest_version {
                        tags.push(v.clone());
                    }
                    if it.release_artifact_count > 0 {
                        tags.push(format!("{}产物", it.release_artifact_count));
                    }
                    if it.has_companion_cli {
                        tags.push("CLI".to_string());
                    }
                    if it.skill_count > 0 {
                        tags.push("Skill".to_string());
                    }
                    let star = if it.is_flagship { "★" } else { " " };
                    let pitch_preview = if it.pitch.is_empty() {
                        "—".to_string()
                    } else {
                        it.pitch.chars().take(48).collect()
                    };
                    format!(
                        "{:>2}. {} {} [{} {}分] ({}) — {}",
                        i + 1,
                        star,
                        it.title,
                        it.maturity_grade,
                        it.maturity_score,
                        tags.join(" · "),
                        pitch_preview
                    )
                })
                .collect();

            let val = json!({
                "ok": true,
                "startDate": snap.start_date,
                "endDate": snap.end_date,
                "elapsedMs": snap.elapsed_ms,
                "summary": snap.summary,
                "items": filtered,
                "shipLogCount": snap.ship_log.len(),
            });
            let human = if lines.is_empty() {
                "成果榜暂无匹配项".to_string()
            } else {
                format!(
                    "个人成果榜（已收录 {} 项，代表作 {} 项，里程碑 {} 条）:\n{}",
                    snap.summary.total_included,
                    snap.summary.flagship_count,
                    snap.summary.total_milestones,
                    lines.join("\n")
                )
            };
            print_output(as_json, &val, &human);
            Ok(())
        }
        _ => Err(format!("未知 stats 子命令：{sub}\n\n{}", module_help("stats"))),
    }
}

