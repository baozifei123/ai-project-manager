//! Global read-only daily health digest engine & low-frequency desktop scheduler.
//!
//! Aggregates 4 read-only operational dimensions without mutating any repository or external engine:
//! 1. AI asset update radar (cached by default; optional refresh)
//! 2. Companion CLI stale/missing alerts
//! 3. Active / Maintained project delivery readiness alerts
//! 4. Cleanable zombie T3 worktrees

use crate::db::Database;
use crate::models::{LifecycleStage, ProjectView};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DigestDeliveryAlert {
    pub project_id: String,
    pub project_name: String,
    pub path: String,
    pub reasons: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DigestCliAlert {
    pub project_id: String,
    pub project_name: String,
    pub command: String,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalDigestReport {
    pub generated_at: String,
    pub total_issues: usize,
    pub ai_updates_outdated: usize,
    pub ai_updates_checked_at: Option<String>,
    pub cli_alerts: Vec<DigestCliAlert>,
    pub delivery_alerts: Vec<DigestDeliveryAlert>,
    pub cleanable_worktrees: usize,
    pub cleanable_worktree_bytes: u64,
    pub summary: String,
}

pub(crate) fn collect_delivery_alerts_from_views(views: &[ProjectView]) -> Vec<DigestDeliveryAlert> {
    let mut alerts: Vec<DigestDeliveryAlert> = Vec::new();
    for v in views {
        let p = &v.project;
        if p.is_hidden || p.is_missing {
            continue;
        }
        if !matches!(p.stage, LifecycleStage::Active | LifecycleStage::Maintained) {
            continue;
        }
        if !v.delivery.alerts_active {
            continue;
        }
        let mut reasons: Vec<String> = Vec::new();
        if !p.skip_github_check && v.delivery.ahead_count > 0 {
            reasons.push(format!("{} 个提交待推送", v.delivery.ahead_count));
        }
        if !p.skip_version_check && !v.delivery.version_consistent {
            reasons.push("三源版本号不一致".to_string());
        }
        if !p.skip_review_check && v.delivery.needs_review {
            let suffix = v
                .delivery
                .commits_since_review
                .map(|n| format!("{n} 个提交待 Code Review"))
                .unwrap_or_else(|| "待 Code Review".to_string());
            reasons.push(suffix);
        }
        if !reasons.is_empty() {
            let name = p
                .display_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&p.folder_name)
                .to_string();
            alerts.push(DigestDeliveryAlert {
                project_id: p.id.clone(),
                project_name: name,
                path: p.path.clone(),
                reasons,
            });
        }
    }
    alerts
}

pub(crate) fn format_digest_summary(
    ai_updates_outdated: usize,
    cli_alert_count: usize,
    delivery_alert_count: usize,
    cleanable_worktrees: usize,
) -> String {
    let mut parts: Vec<String> = Vec::new();
    if ai_updates_outdated > 0 {
        parts.push(format!("{ai_updates_outdated} 项 AI 资产可更新"));
    }
    if cli_alert_count > 0 {
        parts.push(format!("{cli_alert_count} 个伴生 CLI 需维护"));
    }
    if delivery_alert_count > 0 {
        parts.push(format!("{delivery_alert_count} 个项目有交付提醒"));
    }
    if cleanable_worktrees > 0 {
        parts.push(format!("{cleanable_worktrees} 个空闲 Worktree 可清理"));
    }
    if parts.is_empty() {
        "全局巡检健康：资产最新、CLI 正常、交付就绪且无冗余 Worktree".to_string()
    } else {
        format!("发现待关注项：{}", parts.join(" · "))
    }
}

/// Build a read-only global operational digest across all 4 inspection dimensions.
pub fn build_global_digest(
    db: &Database,
    refresh_updates: bool,
) -> Result<GlobalDigestReport, String> {
    let settings = db.get_settings()?;
    let projects = db.list_projects()?;
    let enabled_t3 = settings
        .enabled_ai_engines
        .iter()
        .any(|e| e.eq_ignore_ascii_case("t3"));

    // 1. AI asset update radar (cache-first unless refresh_updates == true)
    let radar_opt = if refresh_updates {
        crate::ai_updates::check_ai_asset_updates(db, false).ok()
    } else {
        crate::ai_updates::get_global_ai_assets_inventory(db)
            .ok()
            .and_then(|inv| inv.cached_radar)
    };
    let ai_updates_outdated = radar_opt.as_ref().map(|r| r.total_outdated).unwrap_or(0);
    let ai_updates_checked_at = radar_opt.map(|r| r.checked_at);

    // 2. Companion CLI stale/missing alerts (zero subprocesses, mtime + PATH check only)
    let cli_alerts: Vec<DigestCliAlert> = crate::cli_toolbox::get_cli_toolbox_overview(db, false)
        .map(|ov| {
            ov.project_clis
                .into_iter()
                .filter(|c| c.status == "stale" || c.status == "missing")
                .map(|c| DigestCliAlert {
                    project_id: c.project_id,
                    project_name: c.project_name,
                    command: c.config.command,
                    status: c.status,
                })
                .collect()
        })
        .unwrap_or_default();

    // 3. Delivery readiness alerts from persisted SQLite probe snapshot (zero git spawns)
    let views = crate::scanner::load_projects_snapshot(db).unwrap_or_default();
    let delivery_alerts = collect_delivery_alerts_from_views(&views);

    // 4. Cleanable zombie T3 worktrees (safe & non-dirty & non-active only)
    let t3_home = settings.t3code_home_path.trim();
    let t3_home_opt = if t3_home.is_empty() {
        None
    } else {
        Some(t3_home)
    };
    let (cleanable_worktrees, cleanable_worktree_bytes) = if enabled_t3 && !db.is_in_memory() {
        crate::t3code::scan_t3_worktrees(t3_home_opt, &projects)
            .map(|rep| {
                let mut count = 0usize;
                let mut bytes = 0u64;
                for w in rep.entries {
                    if !w.locked_by_safety && w.dirty_count == 0 && w.status != "active" {
                        count += 1;
                        bytes = bytes.saturating_add(w.disk_bytes);
                    }
                }
                (count, bytes)
            })
            .unwrap_or((0, 0))
    } else {
        (0, 0)
    };

    let total_issues =
        ai_updates_outdated + cli_alerts.len() + delivery_alerts.len() + cleanable_worktrees;
    let summary = format_digest_summary(
        ai_updates_outdated,
        cli_alerts.len(),
        delivery_alerts.len(),
        cleanable_worktrees,
    );

    Ok(GlobalDigestReport {
        generated_at: Utc::now().to_rfc3339(),
        total_issues,
        ai_updates_outdated,
        ai_updates_checked_at,
        cli_alerts,
        delivery_alerts,
        cleanable_worktrees,
        cleanable_worktree_bytes,
        summary,
    })
}

/// Low-frequency background digest scheduler (waits 75s post-boot, then every 6h).
/// Emits `"global-digest-ready"` ONLY when actionable issues exist.
pub fn start_daily_digest_scheduler(db: Database, app: tauri::AppHandle) {
    std::thread::spawn(move || {
        use tauri::Emitter;
        std::thread::sleep(Duration::from_secs(75));
        loop {
            if let Ok(report) = build_global_digest(&db, false) {
                if report.total_issues > 0 {
                    let _ = app.emit("global-digest-ready", &report);
                }
            }
            std::thread::sleep(Duration::from_secs(6 * 3600));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summary_formats_healthy_and_multi_issue_states() {
        assert!(format_digest_summary(0, 0, 0, 0).contains("全局巡检健康"));
        let msg = format_digest_summary(2, 1, 3, 4);
        assert!(msg.contains("2 项 AI 资产可更新"));
        assert!(msg.contains("1 个伴生 CLI 需维护"));
        assert!(msg.contains("3 个项目有交付提醒"));
        assert!(msg.contains("4 个空闲 Worktree 可清理"));
    }

    #[test]
    fn digest_runs_cleanly_against_empty_in_memory_db() {
        let db = Database::open_in_memory().unwrap();
        let rep = build_global_digest(&db, false).unwrap();
        assert_eq!(rep.cli_alerts.len(), 0);
        assert_eq!(rep.delivery_alerts.len(), 0);
        assert_eq!(rep.cleanable_worktrees, 0);
    }
}
