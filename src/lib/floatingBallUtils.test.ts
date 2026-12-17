import { describe, expect, it } from "vitest";
import {
  classifyFloatingBallSession,
  floatingBallRowPresentation,
  resolveFloatingBallCollapsedTone,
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
  });
});
