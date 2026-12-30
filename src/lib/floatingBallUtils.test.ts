import { describe, expect, it } from "vitest";
import {
  applyBallRead,
  ballGroupStatus,
  ballReadSelectors,
  ballReadTargets,
  ballRows,
  ballRowActions,
  reconcileBallGroups,
  ballWindowSize,
  flattenBallSessions,
  pruneExpandedParents,
  shouldNotifyBallSession,
  type NotableBallSession,
  ballTransitionNotice,
  classifyFloatingBallSession,
  collectFloatingBallUrgentKeys,
  countFloatingBallEngines,
  extractSessionProjectLabel,
  floatingBallCompactStatusTag,
  floatingBallEngineLabel,
  floatingBallEngines,
  floatingBallEngineTag,
  floatingBallPollInterval,
  floatingBallRowPresentation,
  floatingBallStatusSublabel,
  formatElapsedCompact,
  formatResetClock,
  hasNewFloatingBallUrgentAlert,
  nativeCodexSessions,
  orcaBallStatus,
  preserveTransientOfflineStates,
  reconcileFloatingBallSessions,
  resolveFloatingBallCollapsedTone,
  resolveFloatingBallThemeTarget,
  resolveOrcaWorktreeReadSelector,
  shouldAutoExpandFloatingBall,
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
  it("monitors both workbenches unless explicitly hidden or disabled", () => {
    const all = ["claude", "agy", "t3", "orca", "codex"] as const;
    expect([...floatingBallEngines(all, true, true)]).toEqual(all);
    expect([...floatingBallEngines(all, false, false)]).toEqual(["claude", "agy", "codex"]);
    expect([...floatingBallEngines(["orca"], true, true)]).toEqual(["orca"]);
    expect([...floatingBallEngines(["t3", "orca"], true, false)]).toEqual(["t3"]);
  });

  it("polls active Orca and Codex every six seconds and lets terminal reminders idle", () => {
    for (const state of ["working", "waiting", "blocked"]) {
      expect(floatingBallPollInterval([mk({ id: "o", engine: "orca", state })])).toBe(6000);
    }
    expect(floatingBallPollInterval([mk({ id: "c", engine: "codex" })])).toBe(6000);
    expect(floatingBallPollInterval([
      mk({ id: "o", engine: "orca", state: "failed", isStickyIssue: true, isLive: false }),
      mk({ id: "c", engine: "codex", state: "completed", isUnread: true, isLive: false }),
    ])).toBe(45000);
  });

  it("counts distinct workbenches, keeping the provider in the detailed label", () => {
    const one = [mk({ id: "a", engine: "orca" }), mk({ id: "b", engine: "orca" })];
    expect(countFloatingBallEngines([])).toBe(0);
    expect(countFloatingBallEngines(one)).toBe(1);
    expect(countFloatingBallEngines([...one, mk({ id: "c", engine: "codex" })])).toBe(2);
    expect(floatingBallEngineTag).toEqual({
      t3: "T3", orca: "Orca", codex: "Codex", claude: "CC", agy: "AGY",
    });
    expect(floatingBallEngineLabel("orca")).toBe("Orca");
    expect(floatingBallEngineLabel("orca", "codex")).toBe("Orca·Codex");
    expect(floatingBallEngineLabel("orca", "agy")).toBe("Orca·AGY");
    expect(floatingBallEngineLabel("t3", "claudeAgent")).toBe("T3·Claude");
  });

  it("keeps Orca activity independent of unread or stale outcomes", () => {
    const orca = (state: string, outcome: string | null = null, unread = true) =>
      mk({ id: "o", engine: "orca", ...orcaBallStatus({ state, outcome, unread }) });
    for (const state of ["waiting", "blocked"]) {
      expect(classifyFloatingBallSession(orca(state))).toBe("blocked");
    }
    expect(floatingBallRowPresentation(orca("working", "error"))).toMatchObject({
      kind: "working", dotClass: "bg-cyan-400", actionLabel: "切窗口",
    });
    expect(orca("done")).toMatchObject({ isLive: false, state: "completed" });
    expect(floatingBallStatusSublabel(orca("done")).label).toBe("刚完成");
    expect(orca("done", "ERROR", false)).toMatchObject({
      isLive: false, isUnread: false, isStickyIssue: false, state: "failed",
    });
    expect(classifyFloatingBallSession(orca("done", "failed", true))).toBe("failed");
    expect(classifyFloatingBallSession(
      mk({ id: "oi", engine: "orca", ...orcaBallStatus({ state: "interrupted", outcome: "cancellation", unread: true }) })
    )).toBe("interrupted");
    expect(classifyFloatingBallSession(
      mk({ id: "or", engine: "orca", ...orcaBallStatus({ state: "done", outcome: "success", unread: true, needsReply: true }) })
    )).toBe("needs_reply");
    // Once read, Orca needsReply no longer stays sticky.
    expect(orcaBallStatus({ state: "done", outcome: "success", unread: false, needsReply: true })).toMatchObject({
      isUnread: false,
      isStickyIssue: false,
      needsReply: false,
    });
    expect(floatingBallRowPresentation(mk({ id: "c", engine: "codex" })).dotClass)
      .toBe("bg-amber-400");
  });

  it("only announces new confirmations and actual terminal transitions", () => {
    expect(ballTransitionNotice("orca", "working", "blocked")).toBe("Orca 等待你的确认");
    expect(ballTransitionNotice("orca", "blocked", "blocked")).toBeNull();
    expect(ballTransitionNotice("orca", "working", "failed")).toBe("Orca 任务执行出错");
    expect(ballTransitionNotice("orca", "working", "interrupted")).toBe("Orca 任务已中断");
    expect(ballTransitionNotice("orca", "working", "completed", true)).toBe("Orca 等待你的回复");
    expect(ballTransitionNotice("orca", "working", "completed")).toBe("Orca 任务已完成");
    expect(ballTransitionNotice("codex", "working", "completed")).toBe("Codex 任务已完成");
    expect(ballTransitionNotice("codex", undefined, "completed")).toBeNull();
    expect(ballTransitionNotice("codex", "completed", "completed")).toBeNull();
  });

  it("deduplicates native Codex before counting or notifying, including Orca main worktrees", () => {
    const session = {
      cwd: "C:/repo", title: "test headline", updatedAt: "2026-12-16T04:00:00Z",
      state: "working" as const, isLive: true, isUnread: false, startedAt: null, preview: "",
    };
    const rows = nativeCodexSessions([
      { ...session, id: "T3-child", cwd: "D:/other" },
      { ...session, id: "linked", cwd: "D:/Orca/workspace/subdir" },
      { ...session, id: "main" },
      { ...session, id: "native", title: "different task" },
    ], new Set(["t3-child"]), {
      linkedWorktreePaths: ["d:\\orca\\workspace"],
      mainWorktreeFingerprints: [{
        orcaSessionId: "orca-id", normalizedCwd: "c:\\repo", prompt: "", subAgent: "codex",
        title: session.title, updatedTs: Date.parse(session.updatedAt) / 1000,
      }],
    });
    expect(rows.map(s => s.id)).toEqual(["native"]);
  });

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

  it("only unsnoozes on newly arrived or escalated urgent alerts, never on decreasing counts", () => {
    const now = Date.parse("2026-12-17T06:00:00Z");
    const a = mk({ id: "a", engine: "orca", state: "completed", isLive: false, isUnread: true });
    const b = mk({ id: "b", engine: "t3", state: "completed", isLive: false, isUnread: true });
    const w = mk({ id: "w", engine: "orca", state: "working", isLive: true });

    const prev = collectFloatingBallUrgentKeys([a, b, w], now);
    expect([...prev].sort()).toEqual(["orca:a:unread", "t3:b:unread"]);

    // Count drops 2 -> 1 (user cleared `a`): must NOT unsnooze
    const fewer = collectFloatingBallUrgentKeys([b, w], now);
    expect(hasNewFloatingBallUrgentAlert(prev, fewer)).toBe(false);

    // Same urgent set + new background working item: must NOT unsnooze
    const extraWorking = collectFloatingBallUrgentKeys(
      [b, w, mk({ id: "w2", engine: "codex", state: "working", isLive: true })],
      now
    );
    expect(hasNewFloatingBallUrgentAlert(fewer, extraWorking)).toBe(false);

    // Existing working item escalates to blocked: MUST unsnooze
    const escalated = collectFloatingBallUrgentKeys(
      [b, { ...w, state: "blocked" }],
      now
    );
    expect(hasNewFloatingBallUrgentAlert(fewer, escalated)).toBe(true);
  });

  it("formats compact 1-line status tags across all floating ball states", () => {
    const now = Date.parse("2026-12-17T06:00:00Z");
    expect(floatingBallCompactStatusTag(mk({ id: "1", state: "blocked", isLive: true }), now).label).toBe("待确认");
    expect(floatingBallCompactStatusTag(mk({ id: "2", state: "failed", isLive: false, isUnread: true }), now).label).toBe("出错");
    expect(floatingBallCompactStatusTag(mk({ id: "3", state: "interrupted", isLive: false, isUnread: true }), now).label).toBe("中断");
    expect(floatingBallCompactStatusTag(mk({ id: "4", state: "completed", isLive: false, isUnread: true, needsReply: true }), now).label).toBe("待回复");
    expect(floatingBallCompactStatusTag(mk({ id: "5", state: "completed", isLive: false, isUnread: true }), now).label).toBe("完成");
    expect(floatingBallCompactStatusTag(mk({ id: "6", state: "working", isLive: true, startedAt: "2026-12-17T05:56:00Z" }), now).label).toBe("4m");
    expect(floatingBallCompactStatusTag(mk({ id: "6b", state: "working", isLive: true, activeSubagentCount: 1, startedAt: "2026-12-17T05:56:00Z" }), now).label).toBe("子代理 · 4m");
    expect(floatingBallCompactStatusTag(mk({ id: "6c", state: "working", isLive: true, activeSubagentCount: 2, startedAt: "2026-12-17T05:56:00Z" }), now).label).toBe("子代理×2 · 4m");
    expect(floatingBallCompactStatusTag(mk({ id: "7", state: "waiting", isLive: true, startedAt: "2026-12-17T05:56:00Z" }), now).label).toBe("等待 4m");
    expect(floatingBallCompactStatusTag(mk({ id: "8", state: "rate_limited", isLive: false, isStickyIssue: true, resetAt: "2026-12-17T05:00:00Z" }), now).label).toBe("可重试");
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
      sortFloatingBallSessions([waiting, working], now).map((x) => x.id)
    ).toEqual(["work1", "wait1"]);
  });

  it("freezes row order and membership while hovered, updating statuses in place until unfrozen", () => {
    const a = mk({ id: "a", engine: "orca", state: "working", isLive: true, updatedAt: "2026-12-17T06:00:00Z" });
    const b = mk({ id: "b", engine: "orca", state: "completed", isLive: false, isUnread: true, updatedAt: "2026-12-17T05:59:00Z" });
    const initial = sortFloatingBallSessions([a, b]);
    expect(initial.map((x) => x.id)).toEqual(["b", "a"]);

    // While hovered: `a` escalates to blocked (higher rank than `b`), `b` disappears, and `c` arrives.
    const aBlocked = { ...a, state: "blocked", isLive: true };
    const cNew = mk({ id: "c", engine: "t3", state: "blocked", isLive: true, updatedAt: "2026-12-17T06:01:00Z" });
    const latest = sortFloatingBallSessions([aBlocked, cNew]);

    const frozenResult = reconcileFloatingBallSessions(initial, latest, true);
    // Exact order & length stay locked while hovered
    expect(frozenResult.map((x) => x.id)).toEqual(["b", "a"]);
    // Existing row `a` still receives its fresh status in place
    expect(frozenResult[1].state).toBe("blocked");

    // Empty displayed list populates immediately even if hovered
    expect(reconcileFloatingBallSessions([], latest, true).map((x) => x.id)).toEqual(["c", "a"]);

    // Once unfrozen (pointer left), order and membership flush to latest snapshot
    const unfrozenResult = reconcileFloatingBallSessions(frozenResult, latest, false);
    expect(unfrozenResult.map((x) => x.id)).toEqual(["c", "a"]);
  });

  it("keeps active mode expanded whenever notable sessions exist unless manually snoozed", () => {
    const orcaOnly = [{ engine: "orca" as const }];

    expect(
      shouldAutoExpandFloatingBall({
        displayMode: "active",
        snoozedCollapsed: false,
        notableSessions: orcaOnly,
      })
    ).toBe(true);

    expect(
      shouldAutoExpandFloatingBall({
        displayMode: "active",
        snoozedCollapsed: true,
        notableSessions: orcaOnly,
      })
    ).toBe(false);

    expect(
      shouldAutoExpandFloatingBall({
        displayMode: "active",
        snoozedCollapsed: false,
        notableSessions: [],
      })
    ).toBe(false);

    expect(
      shouldAutoExpandFloatingBall({
        displayMode: "always",
        snoozedCollapsed: false,
        notableSessions: [],
      })
    ).toBe(true);
  });

  it("only resolves Orca worktree read selector when no sibling unread session remains", () => {
    const s1 = {
      engine: "orca" as const,
      id: "s1",
      isUnread: true,
      orcaWorktreeId: "folder:bot-1",
      orcaWorktreePath: "C:\\bots\\bot-1",
    };
    const s2 = {
      engine: "orca" as const,
      id: "s2",
      isUnread: true,
      orcaWorktreeId: "folder:bot-1",
      orcaWorktreePath: "C:\\bots\\bot-1",
    };
    // Sibling unread still exists -> do not clear worktree sidebar dot yet
    expect(resolveOrcaWorktreeReadSelector(s1, [s1, s2])).toBeNull();
    // Last unread in folder worktree -> return folder:<id> selector
    expect(resolveOrcaWorktreeReadSelector(s1, [s1])).toBe("folder:bot-1");
    // Raw git worktree ID without prefix gets `id:` prefix
    expect(
      resolveOrcaWorktreeReadSelector(
        { engine: "orca", id: "g1", orcaWorktreeId: "repo1::E:\\code\\app" },
        []
      )
    ).toBe("id:repo1::E:\\code\\app");
    // Non-Orca engine returns null
    expect(
      resolveOrcaWorktreeReadSelector(
        { engine: "t3", id: "t1", orcaWorktreeId: "folder:x" },
        []
      )
    ).toBeNull();
  });

  it("preserves prior orca state entries during brief transient offline blips and drops after TTL", () => {
    const prev = new Map<string, string>([
      ["orca:s1", "working"],
      ["orca:s2", "blocked"],
      ["codex:c1", "working"],
    ]);

    const nextWithinTtl = new Map<string, string>([["orca:s2", "completed"]]);
    preserveTransientOfflineStates(prev, nextWithinTtl, "orca:", 10_000, 35_000, 60_000);
    expect(nextWithinTtl.get("orca:s1")).toBe("working");
    expect(nextWithinTtl.get("orca:s2")).toBe("completed");
    expect(nextWithinTtl.has("codex:c1")).toBe(false);

    const nextAfterTtl = new Map<string, string>();
    preserveTransientOfflineStates(prev, nextAfterTtl, "orca:", 10_000, 75_000, 60_000);
    expect(nextAfterTtl.size).toBe(0);
  });
});

describe("floating ball child sessions", () => {
  function session(id: string, fields: Partial<NotableBallSession> = {}): NotableBallSession {
    return {
      id, engine: "orca", markReadId: "orca:" + id, name: id, cwd: null,
      state: "working", isLive: true, isUnread: false, updatedAt: null,
      orcaWorktreeId: "main", ...fields,
    };
  }
  const unread = { state: "completed", isLive: false, isUnread: true };
  const urgent = session("urgent", { ...unread, state: "failed" });
  const running = session("running");
  const parent = session("parent", { children: [running, urgent] });
  const open = new Set([parent.markReadId]);

  it("keeps a collapsed alert visible and only expands manually, without changing parent identity", () => {
    for (const state of ["blocked", "failed", "interrupted", "rate_limited"]) {
      const child = session("child", { state, isLive: state === "blocked", isUnread: state !== "blocked" });
      const root = session("parent", { children: [running, child] });
      const { rows } = ballRows([root], false, 4, false, new Set());
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ childCount: 2, open: false, alert: { state } });
      expect(ballGroupStatus(root)).toBe(child);
      expect(root.state).toBe("working");
      expect(sortFloatingBallSessions([running, root])[0]).toBe(root);
    }
  });

  it("counts only roots against maxItems and does not unfold grandchildren", () => {
    const child = session("child", { children: [urgent] });
    const root = session("parent", { children: [running, child] });
    const { rows, parents, overflowCount } = ballRows([root, session("2"), session("3")], false, 2, false, open);
    expect(parents).toHaveLength(2);
    expect(overflowCount).toBe(1);
    expect(rows.map(r => r.session.id)).toEqual(["parent", "child", "running", "2"]);
    expect(rows[1]).toMatchObject({ childCount: 0, open: false });
    expect(flattenBallSessions([root])).toContain(urgent);
    expect(ballGroupStatus(child)).toBe(urgent);
  });

  it("keeps quiet parents under attention filtering and includes unread / reply children", () => {
    const root = session("parent", {
      state: "idle", isLive: false,
      children: [running, urgent, session("waiting", { state: "waiting" }),
        session("done", unread), session("question", { ...unread, needsReply: true })],
    });
    const filtered = ballRows([running, root], true, 4, false, open);
    expect(filtered.actionableSessions).toEqual([root]);
    expect(filtered.rows.map(r => r.session.id)).toEqual(["parent", "urgent", "question", "done"]);
    expect(filtered.rows[0].childCount).toBe(3);
    expect(ballRows([running], true, 4, false, open).effectiveFilterActive).toBe(false);
  });

  it("retains manual folds while the dock stays open and drops empty or removed parents", () => {
    expect(pruneExpandedParents(open, [parent], true)).toBe(open);
    expect(pruneExpandedParents(open, [parent], false).size).toBe(0);
    expect(pruneExpandedParents(open, [], true).size).toBe(0);
    expect(pruneExpandedParents(open, [session("parent")], true).size).toBe(0);
    const quietChildren = session("parent", { ...unread, children: [running] });
    expect(pruneExpandedParents(open, [quietChildren], true, true).size).toBe(0);
  });

  it("sizes children as compact rows, including preview and footer, until the native clamp", () => {
    expect(ballWindowSize(true, 4, 2, false, true, false)).toEqual({ rows: 7, extraHeightPx: 0 });
    expect(ballWindowSize(true, 4, 5, true, true, true)).toEqual({ rows: 5, extraHeightPx: 268 });
    expect(ballWindowSize(false, 4, 5, true, true, true)).toEqual({ rows: 0, extraHeightPx: 0 });
  });

  it("marks a child alone without clearing sibling worktree badges, cascades across roots only on request", () => {
    const cross = session("cross", { ...unread, orcaWorktreeId: "other" });
    const inline = session("inline", { ...unread, inlineParentId: "parent" });
    const root = session("parent", { ...unread, children: [running, urgent, cross, inline] });
    expect(ballReadSelectors([urgent], [root]).size).toBe(0);
    const single = applyBallRead([root], new Set([urgent.markReadId]));
    expect(single[0].isUnread).toBe(true);
    expect(single[0].children?.map(c => c.id)).toEqual(["running", "cross", "inline"]);
    const targets = ballReadTargets(root);
    expect(targets.map(t => t.id)).toEqual(["parent", "urgent", "cross", "inline"]);
    expect(ballReadSelectors(targets, [root])).toEqual(new Set(["id:main", "id:other"]));
    expect(ballReadSelectors(targets, [root, session("sibling", unread)])).toEqual(new Set(["id:other"]));
    const cleared = applyBallRead([root], new Set(targets.map(t => t.markReadId)));
    expect(cleared[0].isUnread).toBe(false);
    expect(cleared[0].children).toEqual([running]);
  });

  it("prunes quiet containers and keeps read rate-limit issues until dismissed", () => {
    const quota = session("quota", { ...unread, state: "rate_limited", isStickyIssue: true });
    const root = session("p", { state: "idle", isLive: false, children: [quota] });
    const ids = new Set([quota.markReadId]);
    const read = applyBallRead([root], ids);
    expect(read[0].children?.[0]).toMatchObject({ isStickyIssue: true, isUnread: false });
    expect(applyBallRead(read, ids, true)).toEqual([]);
  });

  it("routes inline jumps to the parent without exposing standalone actions", () => {
    for (const engine of ["orca", "t3"] as const) {
      const root = session("root", { engine });
      const inline = session("inline", { ...unread, engine, inlineParentId: root.id });
      const independent = session("independent", { ...unread, engine });
      expect(ballRowActions(inline, root)).toMatchObject({
        target: root, focusId: root.id, inline: true, canMarkRead: false, canCloseOut: false,
      });
      expect(ballRowActions(independent, root)).toMatchObject({
        target: independent, focusId: independent.id, inline: false, canMarkRead: true, canCloseOut: false,
      });
      expect(ballRowActions({ ...root, children: [inline] }).canMarkRead).toBe(true);
    }
  });

  it("does not hide orphaned workers or duplicate newly grouped workers under hover freeze", () => {
    expect(reconcileBallGroups([parent], [urgent, running], true)).toEqual([urgent, running]);
    expect(reconcileBallGroups([urgent, running], [parent], true)).toEqual([parent]);
  });

  it("allows child desktop alerts only for blocking, failure and rate limits", () => {
    for (const state of ["completed", "interrupted", "waiting", "working", "needs_reply"]) {
      expect(shouldNotifyBallSession(true, state)).toBe(false);
      expect(shouldNotifyBallSession(false, state)).toBe(true);
    }
    for (const state of ["blocked", "failed", "rate_limited"]) {
      expect(shouldNotifyBallSession(true, state)).toBe(true);
    }
  });
});
