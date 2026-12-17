export interface FloatingBallSessionLike {
  state: string;
  isLive: boolean;
  isUnread?: boolean;
  needsReply?: boolean;
  updatedAt: string | null;
  engine: "claude" | "agy" | "t3";
}

export type FloatingBallSessionKind =
  | "blocked"
  | "failed"
  | "interrupted"
  | "needs_reply"
  | "unread"
  | "working";

export function classifyFloatingBallSession(
  s: FloatingBallSessionLike
): FloatingBallSessionKind {
  if (s.isLive && s.state === "blocked") return "blocked";
  if (s.isUnread) {
    if (s.state === "failed") return "failed";
    if (s.state === "interrupted") return "interrupted";
    if (s.needsReply) return "needs_reply";
    return "unread";
  }
  return "working";
}

export function floatingBallSessionRank(s: FloatingBallSessionLike): number {
  switch (classifyFloatingBallSession(s)) {
    case "blocked":
      return 0;
    case "failed":
    case "interrupted":
      return 1;
    case "needs_reply":
      return 2;
    case "unread":
      return 3;
    case "working":
      return 4;
  }
}

export function sortFloatingBallSessions<T extends FloatingBallSessionLike>(
  list: T[]
): T[] {
  return [...list].sort((a, b) => {
    const diff = floatingBallSessionRank(a) - floatingBallSessionRank(b);
    if (diff !== 0) return diff;
    const ta = a.updatedAt ? Date.parse(a.updatedAt) : NaN;
    const tb = b.updatedAt ? Date.parse(b.updatedAt) : NaN;
    if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
      return tb - ta;
    }
    return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
  });
}

export function floatingBallRowPresentation(s: FloatingBallSessionLike): {
  kind: FloatingBallSessionKind;
  dotClass: string;
  actionClass: string;
  actionLabel: string;
} {
  const kind = classifyFloatingBallSession(s);
  switch (kind) {
    case "blocked":
      return {
        kind,
        dotClass: "bg-amber-400 shadow-[0_0_6px_#f59e0b]",
        actionClass: "text-amber-300",
        actionLabel: "去确认",
      };
    case "failed":
      return {
        kind,
        dotClass: "bg-red-500 shadow-[0_0_6px_#ef4444]",
        actionClass: "text-red-300",
        actionLabel: "出错 · 查看",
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
  | "error"
  | "needs_reply"
  | "unread"
  | "done_pulse"
  | "live"
  | "stealth"
  | "idle";

export function resolveFloatingBallCollapsedTone(counts: {
  blockedCount: number;
  errorCount: number;
  needsReplyCount: number;
  unreadDoneCount: number;
  recentCompletedPulse: boolean;
  liveCount: number;
  hiddenCount: number;
}): { tone: FloatingBallCollapsedTone; badgeCount: number } {
  if (counts.blockedCount > 0) {
    return { tone: "blocked", badgeCount: counts.blockedCount };
  }
  if (counts.errorCount > 0) {
    return { tone: "error", badgeCount: counts.errorCount };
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
