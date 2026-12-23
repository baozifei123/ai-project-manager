import { describe, expect, it } from "vitest";
import {
  classifyFloatingBallSession,
  extractSessionProjectLabel,
  floatingBallRowPresentation,
  floatingBallStatusSublabel,
  formatElapsedCompact,
  formatResetClock,
  resolveFloatingBallCollapsedTone,
  resolveFloatingBallThemeTarget,
  sortFloatingBallSessions,
  type FloatingBallSessionLike,
} from "./floatingBallUtils";

function mk(
  overrides: Partial<FloatingBallSessionLike> & { id: string }
): FloatingBallSessionLike & { id: string } {
  return {
    state: "working",
    isLive: true,
    isUnread: false,
    needsReply: false,
    updatedAt: "2026-12-16T04:00:00Z",
    engine: "t3",
    ...overrides,
  };
}

describe("floatingBallUtils", () => {
  it("classifies blocked, failed, interrupted, needs_reply, unread, and working states", () => {
    expect(
      classifyFloatingBallSession(mk({ id: "1", state: "blocked", isLive: true }))
    ).toBe("blocked");
    expect(
      classifyFloatingBallSession(
        mk({ id: "2", state: "failed", isLive: false, isUnread: true })
      )
    ).toBe("failed");
    expect(
      classifyFloatingBallSession(
        mk({ id: "3", state: "interrupted", isLive: false, isUnread: true })
      )
    ).toBe("interrupted");
    expect(
      classifyFloatingBallSession(
        mk({
          id: "4",
          state: "completed",
          isLive: false,
          isUnread: true,
          needsReply: true,
        })
      )
    ).toBe("needs_reply");
    expect(
      classifyFloatingBallSession(
        mk({ id: "5", state: "completed", isLive: false, isUnread: true })
      )
    ).toBe("unread");
    expect(
      classifyFloatingBallSession(mk({ id: "6", state: "working", isLive: true }))
    ).toBe("working");
  });

  it("sorts blocked > failed/interrupted > needs_reply > unread > working, tie-breaking by timestamp desc", () => {
    const sorted = sortFloatingBallSessions([
      mk({ id: "working", state: "working", isLive: true, updatedAt: "2026-12-16T05:00:00Z" }),
      mk({ id: "done", state: "completed", isLive: false, isUnread: true, updatedAt: "2026-12-16T04:59:00Z" }),
      mk({
        id: "reply",
        state: "completed",
        isLive: false,
        isUnread: true,
        needsReply: true,
        updatedAt: "2026-12-16T04:50:00Z",
      }),
      mk({ id: "failed", state: "failed", isLive: false, isUnread: true, updatedAt: "2026-12-16T04:40:00Z" }),
      mk({ id: "interrupted", state: "interrupted", isLive: false, isUnread: true, updatedAt: "2026-12-16T04:45:00Z" }),
      mk({ id: "blocked", state: "blocked", isLive: true, updatedAt: "2026-12-16T04:10:00Z" }),
    ]);

    expect(sorted.map((x) => x.id)).toEqual([
      "blocked",
      "interrupted",
      "failed",
      "reply",
      "done",
      "working",
    ]);
  });

  it("returns distinct labels for failed, interrupted, and needs_reply rows", () => {
    expect(
      floatingBallRowPresentation(
        mk({ id: "f", state: "failed", isLive: false, isUnread: true })
      ).actionLabel
    ).toBe("出错 · 查看");
    expect(
      floatingBallRowPresentation(
        mk({ id: "i", state: "interrupted", isLive: false, isUnread: true })
      ).actionLabel
    ).toBe("中断 · 查看");
    expect(
      floatingBallRowPresentation(
        mk({
          id: "r",
          state: "completed",
          isLive: false,
          isUnread: true,
          needsReply: true,
        })
      ).actionLabel
    ).toBe("待回复");
  });

  it("prioritizes collapsed indicator tone: blocked > error > needs_reply > unread > done_pulse > live > stealth > idle", () => {
    const base = {
      blockedCount: 0,
      errorCount: 0,
      needsReplyCount: 0,
      unreadDoneCount: 0,
      recentCompletedPulse: false,
      liveCount: 0,
      hiddenCount: 0,
    };
    expect(
      resolveFloatingBallCollapsedTone({
        ...base,
        blockedCount: 1,
        errorCount: 2,
        needsReplyCount: 3,
        unreadDoneCount: 4,
      })
    ).toEqual({ tone: "blocked", badgeCount: 1 });
    expect(
      resolveFloatingBallCollapsedTone({
        ...base,
        errorCount: 2,
        needsReplyCount: 3,
        unreadDoneCount: 5,
      })
    ).toEqual({ tone: "error", badgeCount: 2 });
    expect(
      resolveFloatingBallCollapsedTone({
        ...base,
        needsReplyCount: 2,
        unreadDoneCount: 4,
      })
    ).toEqual({ tone: "needs_reply", badgeCount: 2 });
    expect(
      resolveFloatingBallCollapsedTone({ ...base, unreadDoneCount: 3 })
    ).toEqual({ tone: "unread", badgeCount: 3 });
    expect(
      resolveFloatingBallCollapsedTone({ ...base, liveCount: 2 })
    ).toEqual({ tone: "live", badgeCount: 0 });
    expect(resolveFloatingBallCollapsedTone(base)).toEqual({
      tone: "idle",
      badgeCount: 0,
    });
    expect(
      resolveFloatingBallCollapsedTone({ ...base, rateLimitedCount: 1 })
    ).toEqual({ tone: "rate_limited", badgeCount: 1 });
    expect(
      resolveFloatingBallCollapsedTone({
        ...base,
        errorCount: 1,
        rateLimitReadyCount: 2,
      })
    ).toEqual({ tone: "rate_limit_ready", badgeCount: 2 });
  });

  it("distinguishes sticky rate_limited vs rate_limit_ready and formats elapsed time", () => {
    const futureNow = Date.parse("2026-12-17T06:00:00Z");
    const afterResetNow = Date.parse("2026-12-17T07:30:00Z");
    const item = mk({
      id: "lim",
      state: "rate_limited",
      isLive: false,
      isUnread: false,
      isStickyIssue: true,
      resetAt: "2026-12-17T07:14:28Z",
    });

    expect(classifyFloatingBallSession(item, futureNow)).toBe("rate_limited");
    expect(floatingBallRowPresentation(item, futureNow).actionLabel).toContain("受限");
    expect(classifyFloatingBallSession(item, afterResetNow)).toBe("rate_limit_ready");
    expect(floatingBallRowPresentation(item, afterResetNow).actionLabel).toBe("已恢复·重试");
    expect(formatResetClock("2026-12-17T07:14:28Z", afterResetNow)?.ready).toBe(true);
    expect(
      formatElapsedCompact("2026-12-17T05:45:00Z", Date.parse("2026-12-17T06:00:00Z"))
    ).toBe("15m");
  });

  it("downgrades seen sticky needs_reply to calm pending_decision ranked after working", () => {
    const working = mk({ id: "w", state: "working", isLive: true });
    const seenDecision = mk({
      id: "dec",
      state: "completed",
      isLive: false,
      isUnread: false,
      isStickyIssue: true,
      needsReply: true,
    });
    expect(classifyFloatingBallSession(seenDecision)).toBe("pending_decision");
    expect(floatingBallRowPresentation(seenDecision).actionLabel).toBe("待拍板");
    expect(sortFloatingBallSessions([seenDecision, working]).map((x) => x.id)).toEqual([
      "w",
      "dec",
    ]);
  });

  it("extracts project leaf labels and resolves independent floating ball theme modes", () => {
    expect(extractSessionProjectLabel("E:\\code\\AI项目管理器\\")).toBe("AI项目管理器");
    expect(extractSessionProjectLabel("/Users/dev/demo-app")).toBe("demo-app");
    expect(extractSessionProjectLabel("C:\\")).toBeNull();
    expect(extractSessionProjectLabel(null)).toBeNull();

    const main = {
      theme: "light" as const,
      visualPreset: "paper" as const,
      uiDensity: "compact" as const,
    };
    expect(resolveFloatingBallThemeTarget("obsidian", main)).toEqual({
      theme: "dark",
      visualPreset: "neutral",
      uiDensity: "comfortable",
    });
    expect(resolveFloatingBallThemeTarget("light", main)).toEqual({
      theme: "light",
      visualPreset: "neutral",
      uiDensity: "comfortable",
    });
    expect(resolveFloatingBallThemeTarget("follow", main)).toEqual({
      theme: "light",
      visualPreset: "paper",
      uiDensity: "comfortable",
    });
  });

  it("shows delegated work and failures on the parent row", () => {
    const now = Date.parse("2026-12-17T06:00:00Z");
    const agent = mk({ id: "parent", activeSubagentCount: 1, startedAt: "2026-12-17T05:56:00Z" });
    expect(floatingBallStatusSublabel(agent, now).label).toBe("子代理 · 4m");
    expect(floatingBallStatusSublabel({ ...agent, activeSubagentCount: 3 }, now).label).toBe("子代理×3 · 4m");
    expect(floatingBallStatusSublabel({ ...agent, startedAt: null }, now).label).toBe("子代理运行中");
    const failed = mk({ id: "parent", state: "failed", isLive: false, isUnread: true, failedSubagentTitle: "Review" });
    expect(floatingBallStatusSublabel(failed).label).toBe("子代理出错");
    expect(floatingBallStatusSublabel({ ...failed, isUnread: false, isStickyIssue: true }).label).toBe("待重试");
    expect(floatingBallStatusSublabel({ ...failed, state: "interrupted" }).label).toBe("子代理中断");
  });

  it("formats concise 2nd-line status sublabels with elapsed time", () => {
    const now = Date.parse("2026-12-17T06:00:00Z");
    const working = mk({
      id: "w1",
      state: "working",
      isLive: true,
      startedAt: "2026-12-17T05:56:00Z",
    });
    expect(floatingBallStatusSublabel(working, now).label).toBe("运行 4m");
    const reply = mk({
      id: "r1",
      state: "completed",
      isLive: false,
      isUnread: true,
      needsReply: true,
    });
    expect(floatingBallStatusSublabel(reply, now).label).toBe("待回复");
    const normalUnread = mk({
      id: "u1",
      state: "completed",
      isLive: false,
      isUnread: true,
    });
    expect(floatingBallStatusSublabel(normalUnread, now).label).toBe("刚完成");
    const manualUnread = mk({
      id: "u2",
      state: "completed",
      isLive: false,
      isUnread: true,
      markedUnreadAt: "2026-12-17T05:59:00Z",
    });
    expect(floatingBallStatusSublabel(manualUnread, now).label).toBe("标记未读");
  });

  it("classifies, styles, sorts, and labels waiting background-task sessions without red dots", () => {
    const now = Date.parse("2026-12-17T06:00:00Z");
    const waiting = mk({
      id: "wait1",
      state: "waiting",
      isLive: true,
      isUnread: false,
      waitingTaskCount: 1,
      waitingTaskTitle: "pnpm build:installer",
      startedAt: "2026-12-17T05:56:00Z",
    });
    const working = mk({ id: "work1", state: "working", isLive: true });
    const pendingDecision = mk({
      id: "dec1",
      state: "completed",
      isLive: false,
      isUnread: false,
      isStickyIssue: true,
      needsReply: true,
    });

    expect(classifyFloatingBallSession(waiting, now)).toBe("waiting");
    // Even if stale flags existed, live waiting never degrades into unread/needs_reply
    expect(
      classifyFloatingBallSession({ ...waiting, isUnread: true, needsReply: true }, now)
    ).toBe("waiting");

    const row = floatingBallRowPresentation(waiting, now);
    expect(row.dotClass).toBe("bg-cyan-400");
    expect(row.actionLabel).toBe("等待中");

    expect(floatingBallStatusSublabel(waiting, now).label).toBe("等待中 · 4m");
    expect(
      floatingBallStatusSublabel({ ...waiting, waitingTaskCount: 2 }, now).label
    ).toBe("等待中×2 · 4m");
    expect(
      floatingBallStatusSublabel({ ...waiting, startedAt: null }, now).label
    ).toBe("等待中 · 后台任务");

    expect(
      sortFloatingBallSessions([pendingDecision, waiting, working], now).map((x) => x.id)
    ).toEqual(["work1", "wait1", "dec1"]);
  });
});
