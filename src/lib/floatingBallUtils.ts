import type { AppSettings, FloatingBallThemeMode } from "../types";

export interface FloatingBallSessionLike {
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
  engine: "claude" | "agy" | "t3" | "orca";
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
  | "waiting"
  | "pending_decision";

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
  if (s.needsReply && s.isStickyIssue) {
    return "pending_decision";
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
    case "pending_decision":
      return 8;
  }
}

export function sortFloatingBallSessions<T extends FloatingBallSessionLike>(
  list: T[],
  nowMs: number = Date.now()
): T[] {
  return [...list].sort((a, b) => {
    const diff =
      floatingBallSessionRank(a, nowMs) - floatingBallSessionRank(b, nowMs);
    if (diff !== 0) return diff;
    const ta = a.updatedAt ? Date.parse(a.updatedAt) : NaN;
    const tb = b.updatedAt ? Date.parse(b.updatedAt) : NaN;
    if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
      return tb - ta;
    }
    return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
  });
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
    case "pending_decision":
      return {
        kind,
        dotClass: "bg-amber-400/70",
        actionClass: "text-amber-700/80 dark:text-amber-200/75",
        actionLabel: "待拍板",
      };
    case "waiting":
      return {
        kind,
        dotClass: "bg-cyan-400",
        actionClass: "text-cyan-600 dark:text-cyan-300",
        actionLabel: "等待中",
      };
    case "working":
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
    case "pending_decision":
      return { label: "待拍板", toneClass: row.actionClass };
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
