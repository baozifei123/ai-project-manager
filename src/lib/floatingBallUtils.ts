import type {
  AiEngine, AppSettings, CodexFloatingBallSession, FloatingBallDisplayMode, FloatingBallThemeMode,
  OrcaFloatingBallSession, OrcaFloatingBallSnapshot, T3FloatingBallSession,
} from "../types";
import { normalizeWinPathKey } from "./stealthUtils";
import { isHostedByOrca } from "./unifiedRadar";

export interface FloatingBallSessionLike {
  children?: FloatingBallSessionLike[];
  state: string;
  isLive: boolean;
  isUnread?: boolean;
  markedUnreadAt?: string | null;
  isStickyIssue?: boolean;
  needsReply?: boolean;
  updatedAt: string | null;
  startedAt?: string | null;
  resetAt?: string | null;
  failureMessage?: string | null;
  activeSubagentCount?: number;
  activeSubagentTitle?: string | null;
  failedSubagentTitle?: string | null;
  waitingTaskCount?: number;
  waitingTaskTitle?: string | null;
  engine: AiEngine;
}

export interface NotableBallSession extends FloatingBallSessionLike {
  children?: NotableBallSession[];
  inlineParentId?: string | null;
  id: string;
  sessionId?: string | null;
  markReadId: string;
  name: string | null;
  cwd: string | null;
  latestRunId?: string | null;
  failureClass?: string | null;
  preview?: string;
  t3Provider?: string;
  activeProviderThreadId?: string | null;
  contextUsedTokens?: number | null;
  contextMaxTokens?: number | null;
  orcaSubAgent?: string | null;
  orcaKind?: string | null;
  orcaWorktreeId?: string | null;
  orcaWorktreePath?: string | null;
  orcaWorkspaceKind?: string | null;
  orcaBotName?: string | null;
  orcaTerminalHandle?: string | null;
  orcaToolName?: string | null;
}

export function orcaBallSession(o: OrcaFloatingBallSession): NotableBallSession {
  return {
    ...orcaBallStatus(o),
    id: o.orcaSessionId,
    markReadId: `orca:${o.orcaSessionId}`,
    name: o.title || o.projectName || o.repoName,
    cwd: o.projectPath || o.worktreePath || null,
    updatedAt: o.updatedTs > 0 ? new Date(o.updatedTs * 1000).toISOString() : null,
    startedAt: o.startedAt ?? null,
    activeSubagentCount: o.activeSubagentCount ?? 0,
    activeSubagentTitle: o.activeSubagentTitle ?? null,
    failedSubagentTitle: o.failedSubagentTitle ?? null,
    engine: "orca" as const,
    preview: o.preview,
    orcaSubAgent: o.subAgent,
    orcaKind: o.kind,
    orcaWorktreeId: o.worktreeId,
    orcaWorktreePath: o.worktreePath,
    orcaWorkspaceKind: o.workspaceKind,
    orcaBotName: o.botName ?? null,
    orcaTerminalHandle: o.terminalHandle,
    orcaToolName: o.toolName ?? null,
    inlineParentId: o.inlineParentId,
    children: o.children?.map(child => {
      const row = orcaBallSession(child);
      // The legacy Orca main row treats waiting as an approval request. For
      // grouped workers, only explicit blocks should wake or notify the user.
      return child.state === "waiting" ? { ...row, state: "waiting" } : row;
    }),
  };
}

export function t3BallSession(t: T3FloatingBallSession): NotableBallSession {
  return {
    id: t.threadId,
    markReadId: `t3:${t.threadId}`,
    name: t.title || t.projectTitle,
    cwd: t.workspaceRoot || null,
    state: t.state,
    isLive: t.isLive,
    isUnread: t.isUnread,
    markedUnreadAt: t.markedUnreadAt ?? null,
    isStickyIssue: Boolean(t.isStickyIssue),
    needsReply: Boolean(t.needsReply),
    updatedAt: t.updatedAt,
    startedAt: t.startedAt ?? null,
    latestRunId: t.latestRunId ?? null,
    failureClass: t.failureClass ?? null,
    failureMessage: t.failureMessage ?? null,
    activeSubagentCount: t.activeSubagentCount,
    activeSubagentTitle: t.activeSubagentTitle,
    failedSubagentTitle: t.failedSubagentTitle,
    waitingTaskCount: t.waitingTaskCount,
    waitingTaskTitle: t.waitingTaskTitle,
    resetAt: t.resetAt ?? null,
    engine: "t3" as const,
    t3Provider: t.provider,
    activeProviderThreadId: t.activeProviderThreadId ?? null,
    contextUsedTokens: t.contextUsedTokens ?? null,
    contextMaxTokens: t.contextMaxTokens ?? null,
    inlineParentId: t.inlineParentId,
    children: t.children?.map(t3BallSession),
  };
}

export const floatingBallEngineTag: Record<AiEngine, string> = {
  claude: "CC", agy: "AGY", t3: "T3", orca: "Orca", codex: "Codex",
};

// The floating window is global. Workbench preference only affects the main window.
export function floatingBallEngines(enabled: readonly AiEngine[], showT3: boolean, showOrca: boolean) {
  const engines = new Set(enabled);
  if (!showT3) engines.delete("t3");
  if (!showOrca) engines.delete("orca");
  return engines;
}

export function floatingBallPollInterval(sessions: readonly FloatingBallSessionLike[]): number {
  const hasLiveActive = sessions.some(s =>
    s.isLive && ["working", "waiting", "blocked"].includes(s.state)
  );
  return hasLiveActive ? 6000 : 45000;
}

export function countFloatingBallEngines(sessions: readonly { engine: AiEngine }[]): number {
  return new Set(sessions.map(s => s.engine)).size;
}

export function floatingBallEngineLabel(engine: AiEngine, provider?: string | null): string {
  if (engine === "claude") return "Claude";
  const label = floatingBallEngineTag[engine];
  if (engine !== "orca" && engine !== "t3") return label;
  switch (provider?.toLowerCase()) {
    case "antigravity":
    case "agy": return `${label}·AGY`;
    case "claudeagent":
    case "claude-code":
    case "claude": return `${label}·Claude`;
    case "codex": return `${label}·Codex`;
    case "gemini": return `${label}·Gemini`;
    default: return label;
  }
}

export function orcaBallStatus(
  o: Pick<OrcaFloatingBallSession, "state" | "outcome" | "unread"> &
    Partial<Pick<OrcaFloatingBallSession, "isStickyIssue" | "needsReply">>
) {
  const isBlocked = o.state === "blocked" || o.state === "waiting";
  const isWorking = o.state === "working";
  const isLive = isBlocked || isWorking;
  const isErr =
    !isLive &&
    (o.state === "failed" ||
      ["error", "failed"].includes(o.outcome?.toLowerCase() ?? ""));
  const isInterrupted = !isLive && !isErr && o.state === "interrupted";
  const isUnread = !isLive && o.unread;
  const needsReply = isUnread && !isErr && !isInterrupted && Boolean(o.needsReply);
  return {
    state: o.state === "idle" || o.state === "rate_limited" ? o.state : isBlocked
      ? "blocked"
      : isWorking
      ? "working"
      : isErr
      ? "failed"
      : isInterrupted
      ? "interrupted"
      : "completed",
    isLive,
    isUnread,
    isStickyIssue: false,
    needsReply,
  };
}

export function nativeCodexSessions(
  sessions: CodexFloatingBallSession[],
  hosted: ReadonlySet<string>,
  orca?: Pick<OrcaFloatingBallSnapshot, "linkedWorktreePaths" | "mainWorktreeFingerprints"> | null,
) {
  return sessions.filter(s => !hosted.has(s.id.toLowerCase()) && !isHostedByOrca({
    nativeEngine: "codex",
    cwd: s.cwd,
    title: s.title,
    updatedTs: Math.floor(Date.parse(s.updatedAt) / 1000),
    linkedWorktreePaths: orca?.linkedWorktreePaths ?? [],
    mainWorktreeFingerprints: orca?.mainWorktreeFingerprints ?? [],
  }));
}

export const ORCA_TRANSIENT_OFFLINE_STATE_TTL_MS = 60_000;

/**
 * Preserves prior state-machine entries (e.g. `orca:*`) across a brief transient offline blip
 * so a session finishing while CLI connectivity momentarily drops still emits its completion
 * or failure notification once connectivity resumes.
 */
export function preserveTransientOfflineStates(
  prevMap: ReadonlyMap<string, string>,
  nextMap: Map<string, string>,
  prefix: string,
  offlineSinceMs: number | null,
  nowMs: number,
  ttlMs: number = ORCA_TRANSIENT_OFFLINE_STATE_TTL_MS
): void {
  if (offlineSinceMs === null || nowMs - offlineSinceMs > ttlMs) return;
  for (const [key, state] of prevMap.entries()) {
    if (key.startsWith(prefix) && !nextMap.has(key)) {
      nextMap.set(key, state);
    }
  }
}

export function ballTransitionNotice(
  engine: "orca" | "codex",
  prev: string | undefined,
  state: string,
  needsReply?: boolean
) {
  if (state === "blocked" && prev !== "blocked" && engine === "orca") {
    return "Orca 等待你的确认";
  }
  if (prev !== "working") return null;
  if (state === "failed" && engine === "orca") return "Orca 任务执行出错";
  if (state === "interrupted" && engine === "orca") return "Orca 任务已中断";
  if (state === "completed") {
    if (engine === "orca" && needsReply) return "Orca 等待你的回复";
    return `${floatingBallEngineTag[engine]} 任务已完成`;
  }
  return null;
}

export type FloatingBallSessionKind =
  | "blocked"
  | "rate_limit_ready"
  | "rate_limited"
  | "failed"
  | "interrupted"
  | "needs_reply"
  | "unread"
  | "working"
  | "waiting";

export function formatResetClock(
  resetAt?: string | null,
  nowMs: number = Date.now()
): { ready: boolean; shortLabel: string; clockText: string } | null {
  if (!resetAt) return null;
  const ms = Date.parse(resetAt);
  if (!Number.isFinite(ms)) return null;
  const dt = new Date(ms);
  const hh = String(dt.getHours()).padStart(2, "0");
  const mm = String(dt.getMinutes()).padStart(2, "0");
  const clockText = `${hh}:${mm}`;
  if (ms <= nowMs) {
    return { ready: true, shortLabel: "已恢复·重试", clockText };
  }
  return { ready: false, shortLabel: `受限 ${clockText}`, clockText };
}

export function formatElapsedCompact(
  startedAt?: string | null,
  nowMs: number = Date.now()
): string | null {
  if (!startedAt) return null;
  const ms = Date.parse(startedAt);
  if (!Number.isFinite(ms) || ms > nowMs + 60_000) return null;
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return "<1m";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h${remMins}m` : `${hrs}h`;
}

export function classifyFloatingBallSession(
  s: FloatingBallSessionLike,
  nowMs: number = Date.now()
): FloatingBallSessionKind {
  if (s.isLive && s.state === "blocked") return "blocked";
  if (s.isLive && s.state === "waiting") return "waiting";
  if (s.state === "rate_limited") {
    const resetInfo = formatResetClock(s.resetAt, nowMs);
    if (resetInfo?.ready) return "rate_limit_ready";
    return "rate_limited";
  }
  if (s.state === "failed" && (s.isUnread || s.isStickyIssue)) {
    return "failed";
  }
  if (s.isUnread) {
    if (s.state === "interrupted") return "interrupted";
    if (s.needsReply) return "needs_reply";
    return "unread";
  }
  return "working";
}

export function floatingBallSessionRank(
  s: FloatingBallSessionLike,
  nowMs: number = Date.now()
): number {
  switch (classifyFloatingBallSession(s, nowMs)) {
    case "blocked":
      return 0;
    case "rate_limit_ready":
      return 1;
    case "failed":
    case "interrupted":
      return 2;
    case "rate_limited":
      return 3;
    case "needs_reply":
      return 4;
    case "unread":
      return 5;
    case "working":
      return 6;
    case "waiting":
      return 7;
  }
}

const URGENT_ALERT_KINDS = new Set<FloatingBallSessionKind>([
  "blocked",
  "rate_limit_ready",
  "failed",
  "interrupted",
  "needs_reply",
  "unread",
]);

export function collectFloatingBallUrgentKeys<
  T extends FloatingBallSessionLike & { engine: AiEngine; id: string }
>(sessions: readonly T[], nowMs: number = Date.now()): Set<string> {
  const keys = new Set<string>();
  for (const s of sessions) {
    const kind = classifyFloatingBallSession(s, nowMs);
    if (URGENT_ALERT_KINDS.has(kind)) {
      keys.add(`${s.engine}:${s.id}:${kind}`);
    }
  }
  return keys;
}

/**
 * Returns true iff `nextKeys` introduces at least one urgent alert not already present in
 * `prevKeys`. Decreasing counts or resolved items never trigger auto-unsnooze.
 */
export function hasNewFloatingBallUrgentAlert(
  prevKeys: ReadonlySet<string>,
  nextKeys: ReadonlySet<string>
): boolean {
  for (const key of nextKeys) {
    if (!prevKeys.has(key)) return true;
  }
  return false;
}

/**
 * Determines whether the floating ball should remain auto-expanded when not hovered.
 * Never auto-hides while tasks, subtasks, or unread items exist — even when Orca is in
 * the foreground (foreground silence applies only to duplicate desktop toast notifications).
 */
export function shouldAutoExpandFloatingBall(params: {
  displayMode: FloatingBallDisplayMode;
  snoozedCollapsed: boolean;
  notableSessions: readonly { engine: AiEngine }[];
}): boolean {
  if (params.snoozedCollapsed) return false;
  if (params.displayMode === "always") return true;
  return params.displayMode === "active" && params.notableSessions.length > 0;
}

function normalizeOrcaWorktreeKey(
  worktreeId?: string | null,
  worktreePath?: string | null
): string | null {
  const id = worktreeId?.trim();
  if (id) return id.toLowerCase();
  return normalizeWinPathKey(worktreePath ?? "") || null;
}

/**
 * Returns the `orca worktree set --read` selector when marking `target` read leaves zero
 * remaining unread Orca sessions in the same worktree.
 */
export function resolveOrcaWorktreeReadSelector(
  target: {
    engine: AiEngine;
    id: string;
    orcaWorktreeId?: string | null;
    orcaWorktreePath?: string | null;
  },
  allSessions: readonly {
    engine: AiEngine;
    id: string;
    isUnread?: boolean;
    orcaWorktreeId?: string | null;
    orcaWorktreePath?: string | null;
  }[]
): string | null {
  if (target.engine !== "orca") return null;
  const targetKey = normalizeOrcaWorktreeKey(
    target.orcaWorktreeId,
    target.orcaWorktreePath
  );
  if (!targetKey) return null;
  const hasOtherUnreadInWorktree = allSessions.some((s) => {
    if (s.engine !== "orca" || s.id === target.id || !s.isUnread) return false;
    return (
      normalizeOrcaWorktreeKey(s.orcaWorktreeId, s.orcaWorktreePath) ===
      targetKey
    );
  });
  if (hasOtherUnreadInWorktree) return null;
  const rawId = target.orcaWorktreeId?.trim();
  if (rawId) {
    const knownPrefix = [
      "id:",
      "identity:",
      "folder:",
      "path:",
      "name:",
      "branch:",
      "issue:",
    ].some((p) => rawId.startsWith(p));
    return knownPrefix ? rawId : `id:${rawId}`;
  }
  const rawPath = target.orcaWorktreePath?.trim();
  return rawPath ? `path:${rawPath}` : null;
}

export function sortFloatingBallSessions<T extends FloatingBallSessionLike>(
  list: T[],
  nowMs: number = Date.now()
): T[] {
  return [...list].sort((a, b) => {
    const diff =
      floatingBallSessionRank(ballGroupStatus(a, nowMs), nowMs) -
      floatingBallSessionRank(ballGroupStatus(b, nowMs), nowMs);
    if (diff !== 0) return diff;
    const ta = a.updatedAt ? Date.parse(a.updatedAt) : NaN;
    const tb = b.updatedAt ? Date.parse(b.updatedAt) : NaN;
    if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
      return tb - ta;
    }
    return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
  });
}

/**
 * Reconciles the displayed floating-ball session list with a freshly sorted snapshot.
 * While `frozen` (pointer hovering over the dock or inline preview open), preserves exact
 * row order and row membership so rows never shift under the cursor, while still refreshing
 * each existing row's status/elapsed/preview fields in place.
 */
export function reconcileFloatingBallSessions<
  T extends FloatingBallSessionLike & { engine: AiEngine; id: string }
>(
  displayed: readonly T[],
  latestSorted: readonly T[],
  frozen: boolean
): T[] {
  if (!frozen || displayed.length === 0) {
    return [...latestSorted];
  }
  const latestByKey = new Map<string, T>();
  for (const item of latestSorted) {
    latestByKey.set(`${item.engine}:${item.id}`, item);
  }
  return displayed.map((prev) => latestByKey.get(`${prev.engine}:${prev.id}`) ?? prev);
}

export function floatingBallRowPresentation(
  s: FloatingBallSessionLike,
  nowMs: number = Date.now()
): {
  kind: FloatingBallSessionKind;
  dotClass: string;
  actionClass: string;
  actionLabel: string;
} {
  const kind = classifyFloatingBallSession(s, nowMs);
  switch (kind) {
    case "blocked":
      return {
        kind,
        dotClass: "bg-amber-400",
        actionClass: "text-amber-600 dark:text-amber-300",
        actionLabel: "去确认",
      };
    case "rate_limit_ready":
      return {
        kind,
        dotClass: "bg-emerald-400",
        actionClass: "text-emerald-600 dark:text-emerald-300",
        actionLabel: "已恢复·重试",
      };
    case "rate_limited": {
      const resetInfo = formatResetClock(s.resetAt, nowMs);
      return {
        kind,
        dotClass: "bg-fuchsia-400",
        actionClass: "text-fuchsia-600 dark:text-fuchsia-300",
        actionLabel: resetInfo ? resetInfo.shortLabel : "额度受限",
      };
    }
    case "failed":
      return {
        kind,
        dotClass: "bg-rose-500",
        actionClass: "text-rose-600 dark:text-rose-300",
        actionLabel: s.isUnread ? "出错 · 查看" : "待重试",
      };
    case "interrupted":
      return {
        kind,
        dotClass: "bg-amber-400",
        actionClass: "text-amber-600 dark:text-amber-300",
        actionLabel: "中断 · 查看",
      };
    case "needs_reply":
      return {
        kind,
        dotClass: "bg-orange-400",
        actionClass: "text-orange-600 dark:text-orange-300",
        actionLabel: "待回复",
      };
    case "unread":
      return {
        kind,
        dotClass: "bg-rose-400",
        actionClass: "text-rose-600 dark:text-rose-300",
        actionLabel: "去查看",
      };
    case "waiting":
      return {
        kind,
        dotClass: "bg-cyan-400",
        actionClass: "text-cyan-600 dark:text-cyan-300",
        actionLabel: "等待中",
      };
    case "working":
      if (s.engine === "orca") {
        return {
          kind, dotClass: "bg-cyan-400", actionLabel: "切窗口",
          actionClass: "text-cyan-600 dark:text-cyan-300",
        };
      }
      if (s.engine === "codex") {
        return {
          kind, dotClass: "bg-amber-400", actionLabel: "接入",
          actionClass: "text-amber-600 dark:text-amber-300",
        };
      }
      return {
        kind,
        dotClass:
          s.engine === "t3"
            ? "bg-emerald-400"
            : s.engine === "agy"
            ? "bg-indigo-400"
            : "bg-sky-400",
        actionClass:
          s.engine === "t3"
            ? "text-emerald-600 dark:text-emerald-300"
            : s.engine === "agy"
            ? "text-indigo-600 dark:text-indigo-300"
            : "text-sky-600 dark:text-sky-300",
        actionLabel: s.engine === "t3" ? "切窗口" : "接入",
      };
  }
}

export type FloatingBallCollapsedTone =
  | "blocked"
  | "rate_limit_ready"
  | "error"
  | "rate_limited"
  | "needs_reply"
  | "unread"
  | "done_pulse"
  | "live"
  | "stealth"
  | "idle";

export function resolveFloatingBallCollapsedTone(counts: {
  blockedCount: number;
  rateLimitReadyCount?: number;
  errorCount: number;
  rateLimitedCount?: number;
  needsReplyCount: number;
  unreadDoneCount: number;
  recentCompletedPulse: boolean;
  liveCount: number;
  hiddenCount: number;
}): { tone: FloatingBallCollapsedTone; badgeCount: number } {
  if (counts.blockedCount > 0) {
    return { tone: "blocked", badgeCount: counts.blockedCount };
  }
  if ((counts.rateLimitReadyCount ?? 0) > 0) {
    return {
      tone: "rate_limit_ready",
      badgeCount: counts.rateLimitReadyCount ?? 0,
    };
  }
  if (counts.errorCount > 0) {
    return { tone: "error", badgeCount: counts.errorCount };
  }
  if ((counts.rateLimitedCount ?? 0) > 0) {
    return { tone: "rate_limited", badgeCount: counts.rateLimitedCount ?? 0 };
  }
  if (counts.needsReplyCount > 0) {
    return { tone: "needs_reply", badgeCount: counts.needsReplyCount };
  }
  if (counts.unreadDoneCount > 0) {
    return { tone: "unread", badgeCount: counts.unreadDoneCount };
  }
  if (counts.recentCompletedPulse) {
    return { tone: "done_pulse", badgeCount: 0 };
  }
  if (counts.liveCount > 0) {
    return { tone: "live", badgeCount: 0 };
  }
  if (counts.hiddenCount > 0) {
    return { tone: "stealth", badgeCount: 0 };
  }
  return { tone: "idle", badgeCount: 0 };
}

/**
 * Extract clean project folder label from a session's working directory.
 */
export function extractSessionProjectLabel(cwd?: string | null): string | null {
  if (!cwd) return null;
  const cleaned = cwd.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return null;
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  const leaf = parts[parts.length - 1];
  if (!leaf || /^[a-zA-Z]:$/.test(leaf)) return null;
  return leaf;
}

/**
 * Compact 2nd-line status sublabel for the 2-line Floating Ball row.
 */
export function floatingBallStatusSublabel(
  s: FloatingBallSessionLike,
  nowMs: number = Date.now()
): { label: string; toneClass: string } {
  const row = floatingBallRowPresentation(s, nowMs);
  switch (row.kind) {
    case "blocked":
      return { label: "待确认", toneClass: row.actionClass };
    case "rate_limit_ready":
      return { label: "额度已恢复", toneClass: row.actionClass };
    case "rate_limited": {
      const resetInfo = formatResetClock(s.resetAt, nowMs);
      return {
        label: resetInfo ? `${resetInfo.clockText} 恢复` : "额度受限",
        toneClass: row.actionClass,
      };
    }
    case "failed":
      return {
        label: !s.isUnread ? "待重试" : s.failedSubagentTitle ? "子代理出错" : "执行出错",
        toneClass: row.actionClass,
      };
    case "interrupted":
      return { label: s.failedSubagentTitle ? "子代理中断" : "已中断", toneClass: row.actionClass };
    case "needs_reply":
      return { label: "待回复", toneClass: row.actionClass };
    case "unread":
      return {
        label: s.markedUnreadAt ? "标记未读" : "刚完成",
        toneClass: row.actionClass,
      };
    case "waiting": {
      const elapsed = formatElapsedCompact(s.startedAt, nowMs);
      const count = s.waitingTaskCount ?? 0;
      const prefix = count > 1 ? `等待中×${count}` : "等待中";
      return {
        label: elapsed ? `${prefix} · ${elapsed}` : `${prefix} · 后台任务`,
        toneClass: row.actionClass,
      };
    }
    case "working": {
      const elapsed = formatElapsedCompact(s.startedAt, nowMs);
      const count = s.activeSubagentCount ?? 0;
      if (count > 0) {
        const agents = count > 1 ? `子代理×${count}` : "子代理";
        return {
          label: elapsed ? `${agents} · ${elapsed}` : `${agents}运行中`,
          toneClass: row.actionClass,
        };
      }
      return {
        label: elapsed ? `运行 ${elapsed}` : "运行中",
        toneClass: row.actionClass,
      };
    }
  }
}

/**
 * Minimal right-aligned status tag for compact 1-line Floating Ball rows.
 */
export function floatingBallCompactStatusTag(
  s: FloatingBallSessionLike,
  nowMs: number = Date.now()
): { label: string; toneClass: string } {
  const row = floatingBallRowPresentation(s, nowMs);
  switch (row.kind) {
    case "blocked":
      return { label: "待确认", toneClass: row.actionClass };
    case "rate_limit_ready":
      return { label: "可重试", toneClass: row.actionClass };
    case "rate_limited": {
      const resetInfo = formatResetClock(s.resetAt, nowMs);
      return {
        label: resetInfo ? `受限 ${resetInfo.clockText}` : "受限",
        toneClass: row.actionClass,
      };
    }
    case "failed":
      return { label: "出错", toneClass: row.actionClass };
    case "interrupted":
      return { label: "中断", toneClass: row.actionClass };
    case "needs_reply":
      return { label: "待回复", toneClass: row.actionClass };
    case "unread":
      return {
        label: s.markedUnreadAt ? "未读" : "完成",
        toneClass: row.actionClass,
      };
    case "waiting": {
      const elapsed = formatElapsedCompact(s.startedAt, nowMs);
      return {
        label: elapsed ? `等待 ${elapsed}` : "等待",
        toneClass: row.actionClass,
      };
    }
    case "working": {
      const elapsed = formatElapsedCompact(s.startedAt, nowMs);
      const count = s.activeSubagentCount ?? 0;
      if (count > 0) {
        const prefix = count > 1 ? `子代理×${count}` : "子代理";
        return {
          label: elapsed ? `${prefix} · ${elapsed}` : prefix,
          toneClass: "text-[var(--fb-text-muted)]",
        };
      }
      if (elapsed) {
        return { label: elapsed, toneClass: "text-[var(--fb-text-muted)]" };
      }
      return { label: "运行中", toneClass: "text-[var(--fb-text-muted)]" };
    }
  }
}

export function resolveFloatingBallThemeTarget(
  ballTheme: FloatingBallThemeMode,
  mainSettings: Pick<AppSettings, "theme" | "visualPreset" | "uiDensity">
): Pick<AppSettings, "theme" | "visualPreset" | "uiDensity"> {
  if (ballTheme === "obsidian") {
    return {
      theme: "dark",
      visualPreset: "neutral",
      uiDensity: "comfortable",
    };
  }
  if (ballTheme === "light") {
    return {
      theme: "light",
      visualPreset: "neutral",
      uiDensity: "comfortable",
    };
  }
  return {
    theme: mainSettings.theme,
    visualPreset: mainSettings.visualPreset ?? "neutral",
    uiDensity: "comfortable",
  };
}

// Children of a child are summary data only. Preserve their original identities
// for watermarks, notifications and quota recovery without rendering a third level.
export function flattenBallSessions<T extends { children?: T[] }>(list: readonly T[]): T[] {
  return list.flatMap(s => [s, ...(s.children ?? []).flatMap(c => [c, ...(c.children ?? [])])]);
}

export function ballGroupStatus(s: FloatingBallSessionLike, nowMs = Date.now()) {
  let lead = s;
  if (!s.children?.length) return s;
  for (const child of flattenBallSessions(s.children)) {
    if (lead.state === "idle" || (child.state !== "idle" &&
        floatingBallSessionRank(child, nowMs) < floatingBallSessionRank(lead, nowMs))) {
      lead = child;
    }
  }
  return lead;
}

export function shouldNotifyBallSession(grouped: boolean, state: string) {
  return !grouped || ["blocked", "failed", "rate_limited"].includes(state);
}

export function ballReadTargets(s: NotableBallSession) {
  return [s, ...flattenBallSessions(s.children ?? []).filter(child => child.isUnread)];
}

export function ballReadSelectors(targets: NotableBallSession[], list: NotableBallSession[]) {
  const marking = new Set(targets.map(s => s.markReadId));
  const remaining = flattenBallSessions(list).filter(s => !marking.has(s.markReadId));
  const selectors = new Set<string>();
  for (const s of targets) {
    if (s.inlineParentId) continue;
    const selector = resolveOrcaWorktreeReadSelector(s, remaining);
    if (selector) selectors.add(selector);
  }
  return selectors;
}

export function applyBallRead(
  list: NotableBallSession[], ids: ReadonlySet<string>, clearSticky = false, keepRows = false
): NotableBallSession[] {
  return list.flatMap(s => {
    const children = s.children && applyBallRead(s.children, ids, clearSticky);
    const marked = ids.has(s.markReadId.toLowerCase());
    const isUnread = !marked && s.isUnread;
    const isStickyIssue = s.isStickyIssue && !(marked && clearSticky);
    if (!keepRows && !s.isLive && !isUnread && !isStickyIssue && !children?.length) return [];
    return [{
      ...s, children, isUnread, isStickyIssue,
      state: marked && !s.isLive && !isStickyIssue && children?.length ? "idle" : s.state,
      markedUnreadAt: marked ? null : s.markedUnreadAt,
    }];
  });
}

// A child may become a root while the pointer is still over the dock. In that
// case the previous frozen membership would either hide it or display it twice.
export function reconcileBallGroups(
  displayed: NotableBallSession[], latest: NotableBallSession[], frozen: boolean
) {
  if (frozen) {
    const oldRoots = new Set(displayed.map(s => s.markReadId));
    const nextRoots = new Set(latest.map(s => s.markReadId));
    const changed = displayed.some(s => s.children?.length && !nextRoots.has(s.markReadId))
      || displayed.some(s => s.children?.some(child => nextRoots.has(child.markReadId)))
      || latest.some(s => s.children?.some(child => oldRoots.has(child.markReadId)));
    if (changed) return latest;
  }
  return reconcileFloatingBallSessions(displayed, latest, frozen);
}

export function ballRowActions(s: NotableBallSession, parent?: NotableBallSession) {
  const inline = Boolean(s.inlineParentId);
  const target = inline && parent ? parent : s;
  const unread = s.isUnread || (!parent && flattenBallSessions(s.children ?? []).some(c => c.isUnread));
  return {
    inline,
    target,
    focusId: s.inlineParentId || target.id,
    canMarkRead: !inline && Boolean(unread),
    canCloseOut: !inline && !parent && !s.children?.length && s.engine !== "orca" && !s.isLive,
  };
}

function ballNeedsAttention(s: NotableBallSession, nowMs: number) {
  const kind = classifyFloatingBallSession(ballGroupStatus(s, nowMs), nowMs);
  return kind !== "working" && kind !== "waiting";
}

export function ballRows(
  sessions: NotableBallSession[], attentionOnly: boolean, maxItems: number,
  showAll: boolean, expandedKeys: ReadonlySet<string>, nowMs = Date.now()
) {
  const actionable = (s: NotableBallSession) => ballNeedsAttention(s, nowMs);
  const actionableSessions = sessions.filter(actionable);
  const effectiveFilterActive = attentionOnly && actionableSessions.length > 0;
  const pool = effectiveFilterActive ? actionableSessions : sessions;
  const parents = maxItems && !showAll ? pool.slice(0, maxItems) : pool;
  const rows: {
    session: NotableBallSession;
    parent?: NotableBallSession;
    childCount: number;
    open: boolean;
    alert?: FloatingBallSessionLike;
  }[] = [];
  for (const session of parents) {
    let children = sortFloatingBallSessions(session.children ?? [], nowMs);
    if (effectiveFilterActive) children = children.filter(actionable);
    const open = children.length > 0 && expandedKeys.has(session.markReadId);
    const lead = children.length ? ballGroupStatus(children[0], nowMs) : undefined;
    const alert = lead && floatingBallSessionRank(lead, nowMs) <= 3 ? lead : undefined;
    rows.push({ session, childCount: children.length, open, alert });
    if (open) {
      for (const child of children) {
        rows.push({ session: child, parent: session, childCount: 0, open: false });
      }
    }
  }
  return {
    rows, parents, actionableSessions, effectiveFilterActive,
    canToggleExpand: maxItems > 0 && pool.length > maxItems,
    overflowCount: pool.length - parents.length,
  };
}

export function pruneExpandedParents(
  prev: Set<string>, sessions: NotableBallSession[], dockOpen: boolean,
  attentionOnly = false, nowMs = Date.now()
) {
  if (!prev.size) return prev;
  const valid = new Set(sessions.filter(s => s.children?.some(child =>
    !attentionOnly || ballNeedsAttention(child, nowMs)
  )).map(s => s.markReadId));
  const next = [...prev].filter(key => dockOpen && valid.has(key));
  return next.length === prev.size ? prev : new Set(next);
}

export function ballWindowSize(
  expanded: boolean, parents: number, children: number, twoLine: boolean, footer: boolean, preview: boolean
) {
  if (!expanded || !parents) return { rows: 0, extraHeightPx: 0 };
  // Native line heights are 46/30 logical px. Children always use compact height.
  return {
    rows: parents + Number(footer) + (twoLine ? 0 : children),
    extraHeightPx: (preview ? 118 : 0) + (twoLine ? children * 30 : 0),
  };
}
