import { describe, expect, it } from "vitest";
import type { ExternalSessionItem, T3ProjectEntry, T3ThreadEntry, T3WorktreeEntry } from "../types";
import {
  computeShiftRangeSelection,
  computeSmartCleanupBuckets,
  filterExternalSessions,
  filterT3Projects,
  filterT3Threads,
  formatBytesCompact,
  groupT3ThreadsByProject,
  pickSafeCleanableWorktrees,
} from "./t3codeUtils";

const sampleThreads: T3ThreadEntry[] = [
  {
    threadId: "t1",
    projectId: "p1",
    projectTitle: "Demo",
    workspaceRoot: "E:\\code\\demo",
    title: "修复登录问题",
    provider: "claudeAgent",
    model: "claude-opus-5-5",
    runtimeMode: "full-access",
    interactionMode: "default",
    latestRunStatus: "running",
    isRunning: true,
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
    itemCount: 12,
    idleDays: 0,
    createdAt: "2026-12-07T00:00:00Z",
    updatedAt: "2026-12-07T12:00:00Z",
    linkedPrUrl: null,
  },
  {
    threadId: "t2",
    projectId: "p1",
    projectTitle: "Demo",
    workspaceRoot: "E:\\code\\demo",
    title: "旧版本调研",
    provider: "antigravity",
    model: "gemini-4-neon",
    runtimeMode: "full-access",
    interactionMode: "default",
    latestRunStatus: "completed",
    isRunning: false,
    isPinned: true,
    pinnedAt: "2026-11-20T00:00:00Z",
    isArchived: false,
    archivedAt: null,
    isSettled: true,
    settledAt: "2026-11-24T00:00:00Z",
    isSnoozed: false,
    snoozedUntil: null,
    isSubagent: false,
    branch: null,
    worktreePath: null,
    itemCount: 30,
    idleDays: 14,
    createdAt: "2026-11-20T00:00:00Z",
    updatedAt: "2026-11-23T00:00:00Z",
    linkedPrUrl: null,
  },
  {
    threadId: "t3",
    projectId: "p2",
    projectTitle: "Sub",
    workspaceRoot: "E:\\code\\sub",
    title: "Subagent worker",
    provider: "codex",
    model: null,
    runtimeMode: "full-access",
    interactionMode: "default",
    latestRunStatus: "completed",
    isRunning: false,
    isPinned: false,
    pinnedAt: null,
    isArchived: true,
    archivedAt: "2026-11-29T00:00:00Z",
    isSettled: false,
    settledAt: null,
    isSnoozed: false,
    snoozedUntil: null,
    isSubagent: true,
    branch: null,
    worktreePath: null,
    itemCount: 3,
    idleDays: 9,
    createdAt: "2026-11-28T00:00:00Z",
    updatedAt: "2026-11-28T00:00:00Z",
    linkedPrUrl: null,
  },
];

describe("t3codeUtils", () => {
  it("separates truly active threads from settled and archived buckets", () => {
    const active = filterT3Threads(sampleThreads, {
      projectId: "all",
      provider: "all",
      statusFilter: "active",
      minIdleDays: 0,
      hideSubagents: false,
      query: "",
    });
    expect(active.map((t) => t.threadId)).toEqual(["t1"]);

    const settled = filterT3Threads(sampleThreads, {
      projectId: "all",
      provider: "all",
      statusFilter: "settled",
      minIdleDays: 0,
      hideSubagents: false,
      query: "",
    });
    expect(settled.map((t) => t.threadId)).toEqual(["t2"]);

    const archived = filterT3Threads(sampleThreads, {
      projectId: "all",
      provider: "all",
      statusFilter: "archived",
      minIdleDays: 0,
      hideSubagents: false,
      query: "",
    });
    expect(archived.map((t) => t.threadId)).toEqual(["t3"]);
  });

  it("sorts threads and groups by project cleanly", () => {
    const byItems = filterT3Threads(sampleThreads, {
      projectId: "all",
      provider: "all",
      statusFilter: "all",
      minIdleDays: 0,
      hideSubagents: false,
      query: "",
      sortBy: "items_desc",
    });
    expect(byItems.map((t) => t.threadId)).toEqual(["t2", "t1", "t3"]);

    const groups = groupT3ThreadsByProject(sampleThreads);
    expect(groups.length).toBe(2);
    expect(groups[0].projectId).toBe("p1");
    expect(groups[0].threads.length).toBe(2);
    expect(groups[0].activeCount).toBe(1);
  });

  it("computes shift-click range selection accurately", () => {
    const ordered = ["a", "b", "c", "d", "e"];
    const next = computeShiftRangeSelection(ordered, "b", "d", new Set(["b"]));
    expect(Array.from(next)).toEqual(["b", "c", "d"]);

    const rev = computeShiftRangeSelection(ordered, "d", "a", new Set(["d"]));
    expect(Array.from(rev).sort()).toEqual(["a", "b", "c", "d"]);
  });

  it("filters projects by missing path and empty criteria", () => {
    const projects: T3ProjectEntry[] = [
      {
        projectId: "p1",
        title: "Alpha",
        workspaceRoot: "E:\\code\\alpha",
        pathExists: true,
        defaultProvider: "claudeAgent",
        defaultModel: "claude-opus-5-5",
        defaultThreadEnvMode: "local",
        scriptsCount: 1,
        trackedFoldersCount: 0,
        autoPull: false,
        isPinned: false,
        pinnedAt: null,
        isArchived: false,
        archivedAt: null,
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-07T00:00:00Z",
        threadCount: 5,
        activeThreadCount: 5,
        archivedThreadCount: 0,
        runningThreadCount: 1,
        linkedAiPmProjectId: "pm1",
        linkedAiPmProjectName: "Alpha",
      },
      {
        projectId: "p2",
        title: "Ghost",
        workspaceRoot: "E:\\code\\missing",
        pathExists: false,
        defaultProvider: null,
        defaultModel: null,
        defaultThreadEnvMode: null,
        scriptsCount: 0,
        trackedFoldersCount: 0,
        autoPull: false,
        isPinned: false,
        pinnedAt: null,
        isArchived: true,
        archivedAt: "2026-12-02T00:00:00Z",
        createdAt: "2026-11-01T00:00:00Z",
        updatedAt: "2026-12-02T00:00:00Z",
        threadCount: 0,
        activeThreadCount: 0,
        archivedThreadCount: 0,
        runningThreadCount: 0,
        linkedAiPmProjectId: null,
        linkedAiPmProjectName: null,
      },
    ];
    expect(
      filterT3Projects(projects, { statusFilter: "missing_path", query: "" }).map(
        (p) => p.projectId
      )
    ).toEqual(["p2"]);
    expect(
      filterT3Projects(projects, { statusFilter: "empty", query: "" }).map(
        (p) => p.projectId
      )
    ).toEqual(["p2"]);
  });

  it("selects only unlocked orphan/archived worktrees as safe cleanable", () => {
    const entries: T3WorktreeEntry[] = [
      {
        path: "C:\\Users\\u\\.t3\\worktrees\\safe",
        name: "safe",
        parentRepoPath: "E:\\code\\demo",
        branch: "feat/old",
        status: "orphan",
        linkedThreadId: null,
        linkedThreadTitle: null,
        dirtyCount: 0,
        unpushedCount: 0,
        diskBytes: 1024 * 1024 * 5,
        modifiedAt: null,
        lockedBySafety: false,
        safetyReason: null,
        insideT3Worktrees: true,
      },
      {
        path: "C:\\Users\\u\\.t3\\worktrees\\dirty",
        name: "dirty",
        parentRepoPath: "E:\\code\\demo",
        branch: "feat/wip",
        status: "orphan",
        linkedThreadId: null,
        linkedThreadTitle: null,
        dirtyCount: 2,
        unpushedCount: 0,
        diskBytes: 1024 * 1024 * 3,
        modifiedAt: null,
        lockedBySafety: true,
        safetyReason: "2 项未提交改动",
        insideT3Worktrees: true,
      },
    ];
    expect(pickSafeCleanableWorktrees(entries)).toEqual([
      "C:\\Users\\u\\.t3\\worktrees\\safe",
    ]);
  });

  it("filters external sessions and formats byte sizes", () => {
    const sessions: ExternalSessionItem[] = [
      {
        uid: "claude:1",
        source: "claude",
        sessionId: "1",
        title: "Refactor API",
        preview: "done",
        cwd: "E:\\code\\demo",
        filePath: null,
        turnCount: 4,
        updatedAt: null,
        updatedTs: 100,
        alreadyInT3: true,
        matchedT3ProjectId: "p1",
        matchedT3ProjectTitle: "Demo",
        nativeResumeCandidate: true,
      },
      {
        uid: "antigravity:2",
        source: "antigravity",
        sessionId: "2",
        title: "UI polish",
        preview: "in progress",
        cwd: "E:\\code\\demo",
        filePath: null,
        turnCount: 8,
        updatedAt: null,
        updatedTs: 200,
        alreadyInT3: false,
        matchedT3ProjectId: "p1",
        matchedT3ProjectTitle: "Demo",
        nativeResumeCandidate: false,
      },
    ];
    expect(
      filterExternalSessions(sessions, {
        source: "all",
        hideAlreadyInT3: true,
        query: "polish",
      }).map((s) => s.uid)
    ).toEqual(["antigravity:2"]);
    expect(formatBytesCompact(512)).toBe("512 B");
    expect(formatBytesCompact(1536)).toBe("1.5 KB");
    expect(formatBytesCompact(5 * 1024 * 1024)).toBe("5.0 MB");
  });

  it("computes smart cleanup buckets while keeping recent N settled threads per project", () => {
    const mk = (id: string, overrides: Partial<T3ThreadEntry>): T3ThreadEntry => ({
      ...sampleThreads[0],
      threadId: id,
      isRunning: false,
      isPinned: false,
      isArchived: false,
      isSettled: true,
      itemCount: 10,
      idleDays: 10,
      ...overrides,
    });
    const list: T3ThreadEntry[] = [
      mk("tiny1", { itemCount: 1, idleDays: 0, isSettled: false }),
      mk("tiny_pinned", { itemCount: 0, isPinned: true }),
      mk("settled_newest", { updatedAt: "2026-12-06T00:00:00Z", idleDays: 10 }),
      mk("settled_second", { updatedAt: "2026-12-05T00:00:00Z", idleDays: 10 }),
      mk("settled_old", { updatedAt: "2026-11-20T00:00:00Z", idleDays: 18 }),
    ];
    const projs: T3ProjectEntry[] = [
      {
        projectId: "p_empty",
        title: "Empty",
        workspaceRoot: "E:\\code\\empty",
        pathExists: true,
        defaultProvider: null,
        defaultModel: null,
        defaultThreadEnvMode: null,
        scriptsCount: 0,
        trackedFoldersCount: 0,
        autoPull: false,
        isPinned: false,
        pinnedAt: null,
        isArchived: false,
        archivedAt: null,
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
        threadCount: 0,
        activeThreadCount: 0,
        archivedThreadCount: 0,
        runningThreadCount: 0,
        linkedAiPmProjectId: null,
        linkedAiPmProjectName: null,
      },
    ];
    const buckets = computeSmartCleanupBuckets(list, projs, {
      tinyMaxItems: 2,
      tinyMinIdleDays: 0,
      staleSettledDays: 7,
      keepRecentPerProject: 2,
    });
    expect(buckets.tinyThreadIds).toEqual(["tiny1"]);
    expect(buckets.staleSettledThreadIds).toEqual(["settled_old"]);
    expect(buckets.emptyProjectIds).toEqual(["p_empty"]);
  });
});
