export interface FloatingBallSessionLike {
  state: string;
  isLive: boolean;
  isUnread?: boolean;
  isStickyIssue?: boolean;
  needsReply?: boolean;
  updatedAt: string | null;
  startedAt?: string | null;
  resetAt?: string | null;
  failureMessage?: string | null;
  engine: "claude" | "agy" | "t3";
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
    case "pending_decision":
      return 7;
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
        dotClass: "bg-amber-400 shadow-[0_0_6px_#f59e0b]",
        actionClass: "text-amber-300",
        actionLabel: "去确认",
      };
    case "rate_limit_ready":
      return {
        kind,
        dotClass: "bg-emerald-400 shadow-[0_0_6px_#10b981]",
        actionClass: "text-emerald-300 font-semibold",
        actionLabel: "已恢复·重试",
      };
    case "rate_limited": {
      const resetInfo = formatResetClock(s.resetAt, nowMs);
      return {
        kind,
        dotClass: "bg-fuchsia-400 shadow-[0_0_6px_#e879f9]",
        actionClass: "text-fuchsia-300",
        actionLabel: resetInfo ? resetInfo.shortLabel : "额度受限",
      };
    }
    case "failed":
      return {
        kind,
        dotClass: "bg-red-500 shadow-[0_0_6px_#ef4444]",
        actionClass: "text-red-300",
        actionLabel: s.isUnread ? "出错 · 查看" : "待重试",
      };
    case "interrupted":
      return {
        kind,
        dotClass: "bg-amber-400 shadow-[0_0_6px_#f59e0b]",
        actionClass: "text-amber-300",
        actionLabel: "中断 · 查看",
      };
    case "needs_reply":
      return {
        kind,
        dotClass: "bg-orange-400 shadow-[0_0_6px_#fb923c]",
        actionClass: "text-orange-300",
        actionLabel: "待回复",
      };
    case "unread":
      return {
        kind,
        dotClass: "bg-rose-400 shadow-[0_0_6px_#f43f5e]",
        actionClass: "text-rose-300",
        actionLabel: "去查看",
      };
    case "pending_decision":
      return {
        kind,
        dotClass: "bg-amber-300/70",
        actionClass: "text-amber-200/80",
        actionLabel: "待拍板",
      };
    case "working":
      return {
        kind,
        dotClass:
          s.engine === "t3"
            ? "bg-emerald-400 shadow-[0_0_6px_#34d399]"
            : s.engine === "agy"
            ? "bg-indigo-400 shadow-[0_0_6px_#818cf8]"
            : "bg-sky-400 shadow-[0_0_6px_#38bdf8]",
        actionClass: s.engine === "t3" ? "text-emerald-300" : "text-sky-300",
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
