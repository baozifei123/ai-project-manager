import { api } from "../api";
import { invalidateT3OverviewCache } from "./pageCache";
import { normalizeWinPathKey } from "./stealthUtils";
import type {
  LifecycleStage,
  SessionLinkageSyncReport,
  T3ProjectActivitySummary,
} from "../types";

export function stageSessionLinkageTarget(
  stage: LifecycleStage,
  isHidden: boolean
): "archive" | "active" | null {
  if (isHidden || stage === "paused" || stage === "archived") return "archive";
  if (stage === "inbox" || stage === "idea" || stage === "maintained") return null;
  return "active";
}

export function hasReversibleSessionChanges(rep: SessionLinkageSyncReport): boolean {
  return (
    rep.t3Archived > 0 ||
    rep.t3Unarchived > 0 ||
    rep.t3Pinned > 0 ||
    rep.t3Unpinned > 0 ||
    (rep.t3ThreadsArchived ?? 0) > 0 ||
    (rep.t3ThreadsUnarchived ?? 0) > 0 ||
    rep.claudeHidden > 0 ||
    rep.claudeRestored > 0
  );
}

export function hasSessionSyncChanges(rep: SessionLinkageSyncReport): boolean {
  return hasReversibleSessionChanges(rep) || (rep.aiPmUpdated ?? 0) > 0;
}

/**
 * Reverses a previous `syncProjectToSessions` / `syncProjectsBatchToSessions` /
 * `syncAllProjectsToSessions` / `restoreProjectSessions` call using the exact
 * changed IDs recorded in `SessionLinkageSyncReport`.
 */
export async function undoSessionLinkageSync(
  rep: SessionLinkageSyncReport,
  homeOverride?: string | null
): Promise<void> {
  const home = homeOverride?.trim() || null;

  if (rep.t3ArchivedIds.length > 0) {
    await api
      .runT3ProjectBatch({
        homeOverride: home,
        projectIds: rep.t3ArchivedIds,
        action: "unarchive",
        dryRun: false,
      })
      .catch(() => {});
  }
  if (rep.t3UnarchivedIds.length > 0) {
    await api
      .runT3ProjectBatch({
        homeOverride: home,
        projectIds: rep.t3UnarchivedIds,
        action: "archive",
        dryRun: false,
      })
      .catch(() => {});
  }
  if (rep.t3PinnedIds.length > 0) {
    await api
      .runT3ProjectBatch({
        homeOverride: home,
        projectIds: rep.t3PinnedIds,
        action: "unpin",
        dryRun: false,
      })
      .catch(() => {});
  }
  if (rep.t3UnpinnedIds.length > 0) {
    await api
      .runT3ProjectBatch({
        homeOverride: home,
        projectIds: rep.t3UnpinnedIds,
        action: "pin",
        dryRun: false,
      })
      .catch(() => {});
  }
  if ((rep.t3ThreadsArchivedIds?.length ?? 0) > 0) {
    await api
      .runT3ThreadBatch({
        homeOverride: home,
        threadIds: rep.t3ThreadsArchivedIds!,
        action: "unarchive",
        skipRunning: false,
        skipPinned: false,
        dryRun: false,
      })
      .catch(() => {});
  }
  if ((rep.t3ThreadsUnarchivedIds?.length ?? 0) > 0) {
    await api
      .runT3ThreadBatch({
        homeOverride: home,
        threadIds: rep.t3ThreadsUnarchivedIds!,
        action: "archive",
        skipRunning: true,
        skipPinned: false,
        dryRun: false,
      })
      .catch(() => {});
  }
  if (rep.claudeHiddenIds.length > 0) {
    await api.restoreAgentSessions(rep.claudeHiddenIds, null).catch(() => {});
  }
  if (rep.claudeRestoredIds.length > 0) {
    await api.hideAgentSessions(rep.claudeRestoredIds, false).catch(() => {});
  }
  invalidateT3OverviewCache();
}

export function lookupT3ActivityForProject(
  activityMap: Record<string, T3ProjectActivitySummary> | null | undefined,
  projectPath: string
): T3ProjectActivitySummary | null {
  if (!activityMap || !projectPath) return null;
  const winKey = normalizeWinPathKey(projectPath);
  if (!winKey) return null;
  if (activityMap[winKey]) return activityMap[winKey];
  const slashKey = winKey.replace(/\\/g, "/");
  return activityMap[slashKey] ?? null;
}

export function buildChangeDraftFromT3Thread(
  threadTitle: string,
  extractedSummary?: string | null
): { title: string; description: string } {
  const cleanTitle = threadTitle.trim() || "T3 会话任务";
  const summary = (extractedSummary ?? "").trim();
  const description = summary
    ? `[来源：T3 Code 线程]\n${summary.slice(0, 600)}`
    : `[来源：T3 Code 线程] ${cleanTitle}`;
  return {
    title: cleanTitle.slice(0, 120),
    description,
  };
}
