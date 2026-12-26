import { describe, expect, it } from "vitest";
import type { T3DispatchState, T3ThreadEntry } from "../types";
import {
  buildT3DispatchTree,
  deleteDispatchGroup,
  deleteLaunchPreset,
  formatElapsedDuration,
  resolveDispatchControlTarget,
  toggleThreadInDispatchGroup,
  upsertDispatchGroup,
  upsertLaunchPreset,
} from "./t3Dispatch";

function makeThread(overrides: Partial<T3ThreadEntry> = {}): T3ThreadEntry {
  return {
    threadId: "t-1",
    projectId: "p-1",
    projectTitle: "AI项目管理器",
    workspaceRoot: "E:/code/AI项目管理器",
    title: "主控会话",
    provider: "antigravity",
    model: "gemini-4-neon",
    runtimeMode: "full-access",
    interactionMode: "default",
    latestRunStatus: "idle",
    isRunning: false,
    activeSubagentCount: 0,
    activeSubagentTitle: null,
    waitingTaskCount: 0,
    waitingTaskTitle: null,
    isPinned: false,
    pinnedAt: null,
    isArchived: false,
    archivedAt: null,
    isSettled: false,
    settledAt: null,
    isSnoozed: false,
    snoozedUntil: null,
    isSubagent: false,
    branch: "main",
    worktreePath: null,
    itemCount: 4,
    idleDays: 0,
    createdAt: "2026-12-26T10:00:00Z",
    updatedAt: "2026-12-26T11:00:00Z",
    linkedPrUrl: null,
    ...overrides,
  };
}

describe("t3Dispatch tree & control target", () => {
  const nowMs = Date.parse("2026-12-26T12:00:00Z");

  it("nests active and 24h completed subagents under parent and drops stale >24h subagents", () => {
    const parent = makeThread({
      threadId: "parent-1",
      title: "总控指挥官",
      latestRunStatus: "idle",
      isRunning: false,
      updatedAt: "2026-12-26T11:30:00Z",
    });
    const childRunning = makeThread({
      threadId: "thread:delegated-task:c1",
      title: "后端实现子代理",
      isSubagent: true,
      parentThreadId: "parent-1",
      subagentOrigin: "app_owned",
      subagentStatus: "running",
      latestRunStatus: "running",
      isRunning: true,
      runStartedAt: "2026-12-26T11:55:00Z",
      updatedAt: "2026-12-26T11:58:00Z",
    });
    const childRecentDone = makeThread({
      threadId: "native-subagent:parent-1:c2",
      title: "代码调研子代理",
      isSubagent: true,
      parentThreadId: "parent-1",
      subagentOrigin: "native",
      subagentStatus: "completed",
      latestRunStatus: "completed",
      isRunning: false,
      runCompletedAt: "2026-12-26T09:00:00Z",
      updatedAt: "2026-12-26T09:00:00Z",
    });
    const childOld = makeThread({
      threadId: "thread:delegated-task:c3",
      title: "三天前旧子代理",
      isSubagent: true,
      parentThreadId: "parent-1",
      subagentOrigin: "app_owned",
      subagentStatus: "completed",
      latestRunStatus: "completed",
      isRunning: false,
      createdAt: "2026-12-22T08:00:00Z",
      runCompletedAt: "2026-12-22T09:00:00Z",
      updatedAt: "2026-12-22T09:00:00Z",
    });

    const tree = buildT3DispatchTree(
      [parent, childRunning, childRecentDone, childOld],
      nowMs
    );
    expect(tree.roots).toHaveLength(1);
    const root = tree.roots[0];
    expect(root.effectiveBucket).toBe("running");
    expect(root.runningChildCount).toBe(1);
    expect(root.recentDoneChildCount).toBe(1);
    expect(root.children.map((c) => c.thread.threadId)).toEqual([
      "thread:delegated-task:c1",
      "native-subagent:parent-1:c2",
    ]);
    expect(root.children[0].isInteractive).toBe(true);
    expect(root.children[1].isInteractive).toBe(false);
    expect(tree.summary.runningCount).toBe(1);
    expect(tree.summary.activeSubagentCount).toBe(1);
  });

  it("elevates parent bucket to attention when a child fails or awaits approval", () => {
    const parent = makeThread({
      threadId: "parent-2",
      title: "主会话",
      updatedAt: "2026-12-26T11:50:00Z",
    });
    const failedChild = makeThread({
      threadId: "thread:delegated-task:bad",
      title: "单测子代理",
      isSubagent: true,
      parentThreadId: "parent-2",
      subagentOrigin: "app_owned",
      latestRunStatus: "failed",
      needsAttention: true,
      attentionReason: "Cargo 编译失败",
      updatedAt: "2026-12-26T11:55:00Z",
    });

    const tree = buildT3DispatchTree([parent, failedChild], nowMs);
    expect(tree.sections.attention).toHaveLength(1);
    expect(tree.sections.attention[0].attentionChildCount).toBe(1);
    expect(tree.summary.attentionCount).toBe(1);
  });

  it("redirects read-only native subagent control to its parent thread with prefill prefix", () => {
    const parent = makeThread({
      threadId: "parent-9",
      title: "架构总控",
      isRunning: true,
    });
    const nativeChild = makeThread({
      threadId: "native-subagent:parent-9:r1",
      title: "只读探索代理",
      isSubagent: true,
      parentThreadId: "parent-9",
      subagentOrigin: "native",
      isRunning: true,
    });
    const appOwnedChild = makeThread({
      threadId: "thread:delegated-task:d1",
      title: "独立委托代理",
      isSubagent: true,
      parentThreadId: "parent-9",
      subagentOrigin: "app_owned",
      isRunning: true,
    });

    const map = new Map<string, T3ThreadEntry>([
      [parent.threadId, parent],
      [nativeChild.threadId, nativeChild],
      [appOwnedChild.threadId, appOwnedChild],
    ]);

    const nativeTarget = resolveDispatchControlTarget(nativeChild, map);
    expect(nativeTarget.redirectedToParent).toBe(true);
    expect(nativeTarget.targetThreadId).toBe("parent-9");
    expect(nativeTarget.canDirectPreview).toBe(false);
    expect(nativeTarget.prefillPrefix).toContain("只读探索代理");

    const delegatedTarget = resolveDispatchControlTarget(appOwnedChild, map);
    expect(delegatedTarget.redirectedToParent).toBe(false);
    expect(delegatedTarget.targetThreadId).toBe("thread:delegated-task:d1");
    expect(delegatedTarget.canDirectPreview).toBe(true);
    expect(delegatedTarget.canSendMessage).toBe(true);
  });

  it("formats elapsed duration cleanly", () => {
    expect(formatElapsedDuration("2026-12-26T11:59:42Z", nowMs)).toBe("18s");
    expect(formatElapsedDuration("2026-12-26T11:56:05Z", nowMs)).toBe("3m 55s");
    expect(formatElapsedDuration("2026-12-26T10:55:00Z", nowMs)).toBe("1h 05m");
  });

  it("supports group and launch preset state transitions", () => {
    let state: T3DispatchState = { groups: [], presets: [] };
    state = upsertDispatchGroup(
      state,
      { id: "g1", name: "联调批次", threadIds: ["t-1", "t-1"] },
      "2026-12-26T12:00:00Z"
    );
    expect(state.groups[0].threadIds).toEqual(["t-1"]);

    state = toggleThreadInDispatchGroup(state, "g1", "t-2");
    expect(state.groups[0].threadIds).toEqual(["t-1", "t-2"]);

    state = toggleThreadInDispatchGroup(state, "g1", "t-1");
    expect(state.groups[0].threadIds).toEqual(["t-2"]);

    state = upsertLaunchPreset(state, {
      id: "pr1",
      name: "Codex Review",
      projectId: "p-1",
      provider: "codex",
      model: "gpt-5.4",
      prompt: "请审查当前改动",
    });
    expect(state.presets).toHaveLength(1);

    state = deleteDispatchGroup(state, "g1");
    state = deleteLaunchPreset(state, "pr1");
    expect(state.groups).toHaveLength(0);
    expect(state.presets).toHaveLength(0);
  });
});
