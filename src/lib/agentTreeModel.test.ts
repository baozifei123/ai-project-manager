import { describe, expect, it } from "vitest";
import type { AgentTreeNode } from "../types";
import {
  canArchiveTreeNode,
  canSendDirectOrcaReply,
  isSyntheticInlineSubagent,
} from "./agentTreeActions";
import {
  buildLiveZoneForest,
  collectFocusPathIds,
  collectLiveMissionNodes,
  collectVisibleSubtreeIds,
  computeTreeHeadlineStats,
  filterTreeForMissionControl,
  historyBucketKey,
  isQuietFlatSession,
  isRecentFailure,
  layoutScopedStageGraph,
  positionStageGraph,
  normalizeRealLineageRoots,
  partitionProjectSessions,
  pruneTreeByWindow,
  stageEdgeTone,
} from "./agentTreeModel";

const NOW = 1_770_000_000;
const HOUR = 3600;

function makeNode(
  overrides: Partial<AgentTreeNode> & { id: string; kind: AgentTreeNode["kind"] },
): AgentTreeNode {
  return {
    engine: null,
    subEngine: null,
    title: overrides.id,
    subtitle: null,
    roleLabel: null,
    status: "idle",
    unread: false,
    isPinned: false,
    isOrphan: false,
    updatedTs: NOW - 600,
    model: null,
    toolName: null,
    tokensUsed: null,
    contextMaxTokens: null,
    preview: null,
    projectId: null,
    projectName: null,
    projectPath: null,
    projectStage: null,
    projectFocus: null,
    worktreeId: null,
    worktreePath: null,
    branch: null,
    isMainWorktree: null,
    botName: null,
    rawSessionId: null,
    claudeJobId: null,
    t3ThreadId: null,
    codexRolloutPath: null,
    orcaSessionId: null,
    orcaKind: null,
    orcaWorkspaceKind: null,
    orcaTerminalHandle: null,
    orcaOnline: null,
    descendantRunning: 0,
    descendantBlocked: 0,
    descendantUnread: 0,
    descendantFailed: 0,
    descendantTotal: 0,
    children: [],
    ...overrides,
  };
}

describe("agentTreeModel", () => {
  it("prunes tree in memory by 24h/7d/all while preserving hot nodes and ancestor chains", () => {
    const oldRunning = makeNode({
      id: "sub-old-running",
      kind: "subagent",
      engine: "orca",
      status: "running",
      updatedTs: NOW - 200 * HOUR,
    });
    const oldParent = makeNode({
      id: "agent-old-parent",
      kind: "agent",
      engine: "orca",
      status: "idle",
      updatedTs: NOW - 200 * HOUR,
      children: [oldRunning],
    });
    const oldIdle = makeNode({
      id: "agent-old-idle",
      kind: "agent",
      engine: "claude",
      status: "idle",
      updatedTs: NOW - 100 * HOUR,
    });
    const recentIdle = makeNode({
      id: "agent-recent-idle",
      kind: "agent",
      engine: "codex",
      status: "idle",
      updatedTs: NOW - 2 * HOUR,
    });
    const project = makeNode({
      id: "project:p1",
      kind: "project",
      projectId: "p1",
      title: "Alpha",
      children: [oldParent, oldIdle, recentIdle],
    });

    const in24h = pruneTreeByWindow([project], 24, NOW);
    expect(in24h).toHaveLength(1);
    expect(in24h[0].children.map((c) => c.id)).toEqual(["agent-old-parent", "agent-recent-idle"]);
    expect(in24h[0].descendantRunning).toBe(1);
    expect(in24h[0].descendantTotal).toBe(3);

    const in7d = pruneTreeByWindow([project], 168, NOW);
    expect(in7d[0].children).toHaveLength(3);

    const all = pruneTreeByWindow([project], null, NOW);
    expect(all[0].children).toHaveLength(3);
  });

  it("strips synthetic virtual_root and engine_group wrappers", () => {
    const agent = makeNode({ id: "a1", kind: "agent", engine: "claude" });
    const fakeEngineGroup = makeNode({
      id: "eg:claude",
      kind: "engine_group" as AgentTreeNode["kind"],
      children: [agent],
    });
    const project = makeNode({
      id: "project:p1",
      kind: "project",
      children: [fakeEngineGroup],
    });
    const fakeRoot = makeNode({
      id: "__root__",
      kind: "project",
      title: "AI 总控台",
      children: [project],
    });

    const normalized = normalizeRealLineageRoots([fakeRoot]);
    expect(normalized).toHaveLength(1);
    expect(normalized[0].id).toBe("project:p1");
    expect(normalized[0].children.map((c) => c.id)).toEqual(["a1"]);
  });

  it("partitions quiet flat history separately from live nodes and orchestration chains", () => {
    const running = makeNode({ id: "a-run", kind: "agent", engine: "orca", status: "running" });
    const chain = makeNode({
      id: "a-chain",
      kind: "agent",
      engine: "claude",
      status: "idle",
      children: [makeNode({ id: "s1", kind: "subagent", engine: "claude", status: "idle" })],
    });
    const quiet1 = makeNode({ id: "a-q1", kind: "agent", engine: "codex", status: "idle" });
    const quiet2 = makeNode({ id: "a-q2", kind: "agent", engine: "agy", status: "archived" });
    const project = makeNode({
      id: "project:p1",
      kind: "project",
      children: [quiet1, chain, quiet2, running],
    });

    expect(isQuietFlatSession(quiet1)).toBe(true);
    expect(isQuietFlatSession(chain)).toBe(false);
    expect(isQuietFlatSession(running)).toBe(false);

    const part = partitionProjectSessions(project);
    expect(part.directFeatured.map((n) => n.id)).toEqual(["a-run", "a-chain"]);
    expect(part.directQuietHistory.map((n) => n.id)).toEqual(["a-q1", "a-q2"]);
    expect(part.chainCount).toBe(1);
    expect(part.totalQuietHistory).toBe(2);
  });

  it("penetrates folded quiet history and collapsed projects on search hit", () => {
    const foldedHit = makeNode({
      id: "a-folded-hit",
      kind: "agent",
      engine: "codex",
      status: "idle",
      title: "修复 SQLite WAL 锁表异常",
    });
    const wt = makeNode({
      id: "wt:feat",
      kind: "worktree",
      title: "feat/db-lock",
      children: [foldedHit],
    });
    const project = makeNode({
      id: "project:p1",
      kind: "project",
      title: "AI项目管理器",
      children: [wt],
    });

    const res = filterTreeForMissionControl([project], {
      engineFilter: "all",
      statusFilter: "all",
      query: "sqlite wal",
    });

    expect(res.roots).toHaveLength(1);
    expect(res.matchedIds.has("a-folded-hit")).toBe(true);
    expect(res.autoExpandProjectIds.has("project:p1")).toBe(true);
    expect(res.autoExpandHistoryKeys.has(historyBucketKey("wt:feat"))).toBe(true);
    expect(res.autoExpandNodeIds.has("wt:feat")).toBe(true);
  });

  it("orders live mission items with blocked before running and builds Plan C live zone cleanly", () => {
    const runNode = makeNode({
      id: "a-run",
      kind: "agent",
      engine: "orca",
      status: "running",
      updatedTs: NOW - 10,
    });
    const blockedSub = makeNode({
      id: "s-blocked",
      kind: "subagent",
      engine: "orca",
      status: "blocked",
      updatedTs: NOW - 60,
    });
    const chainParent = makeNode({
      id: "a-parent",
      kind: "agent",
      engine: "orca",
      status: "idle",
      children: [blockedSub],
    });
    const quiet = makeNode({ id: "a-quiet", kind: "agent", engine: "claude", status: "idle" });
    const p1 = makeNode({
      id: "project:p1",
      kind: "project",
      title: "Mission",
      children: [runNode, chainParent, quiet],
    });

    const live = collectLiveMissionNodes([p1]);
    expect(live.map((i) => i.node.id)).toEqual(["s-blocked", "a-run"]);
    expect(live[0].parentTitle).toBe("a-parent");

    const liveZone = buildLiveZoneForest([p1]);
    expect(liveZone).toHaveLength(1);
    expect(liveZone[0].children.map((c) => c.id)).toEqual(["a-parent", "a-run"]);

    const stats = computeTreeHeadlineStats([p1]);
    expect(stats).toEqual({
      projectCount: 1,
      agentCount: 3,
      subagentCount: 1,
      blockedCount: 1,
      runningCount: 1,
      chainCount: 1,
      quietHistoryCount: 1,
    });
  });

  it("lays out Plan C scoped stage graph without overlap and folds quiet history into capsule", () => {
    const p1 = makeNode({
      id: "project:p1",
      kind: "project",
      children: [
        makeNode({
          id: "a-chain",
          kind: "agent",
          engine: "orca",
          status: "running",
          children: [
            makeNode({ id: "s1", kind: "subagent", engine: "orca", status: "running" }),
            makeNode({ id: "s2", kind: "subagent", engine: "orca", status: "blocked" }),
          ],
        }),
        makeNode({ id: "a-q1", kind: "agent", engine: "claude", status: "idle" }),
        makeNode({ id: "a-q2", kind: "agent", engine: "codex", status: "idle" }),
      ],
    });

    const stage = layoutScopedStageGraph([p1], {
      includeQuietHistory: false,
      unwrapSingleProjectRoot: true,
    });

    // Blocked subagent s2 sorts above running subagent s1 for immediate triage
    expect(stage.nodes.map((n) => n.id)).toEqual(["a-chain", "s2", "s1"]);
    expect(stage.foldedHistory.map((n) => n.id)).toEqual(["a-q1", "a-q2"]);
    expect(stage.edges).toHaveLength(2);

    // Pairwise non-overlap check
    for (let i = 0; i < stage.nodes.length; i++) {
      for (let j = i + 1; j < stage.nodes.length; j++) {
        const a = stage.nodes[i];
        const b = stage.nodes[j];
        const overlapX = a.x < b.x + b.width && a.x + a.width > b.x;
        const overlapY = a.y < b.y + b.height && a.y + a.height > b.y;
        expect(overlapX && overlapY).toBe(false);
      }
    }
  });

  it("blocks direct reply and archive on synthetic inline subagents while allowing independent subagent sessions", () => {
    const orcaInlineSub = makeNode({
      id: "orca-sub:parent-sid:sub-1",
      kind: "subagent",
      engine: "orca",
      orcaSessionId: "parent-sid",
      orcaKind: "chat",
      status: "idle",
    });
    const t3InlineSub = makeNode({
      id: "t3-sub:42",
      kind: "subagent",
      engine: "t3",
      t3ThreadId: "thread-parent",
      status: "idle",
    });
    const claudeInlineSub = makeNode({
      id: "claude-sub:job-1:agent-a",
      kind: "subagent",
      engine: "claude",
      rawSessionId: "session-parent",
      claudeJobId: "job-1",
      status: "idle",
    });
    const orcaIndependentSub = makeNode({
      id: "orca:child-sid",
      kind: "subagent",
      engine: "orca",
      orcaSessionId: "child-sid",
      orcaKind: "chat",
      status: "idle",
    });
    const orcaIndependentRunning = makeNode({
      id: "orca:child-running",
      kind: "subagent",
      engine: "orca",
      orcaSessionId: "child-running",
      orcaKind: "chat",
      status: "running",
    });

    for (const inlineNode of [orcaInlineSub, t3InlineSub, claudeInlineSub]) {
      expect(isSyntheticInlineSubagent(inlineNode)).toBe(true);
      expect(canSendDirectOrcaReply(inlineNode, true)).toBe(false);
      expect(canArchiveTreeNode(inlineNode)).toBe(false);
    }

    expect(isSyntheticInlineSubagent(orcaIndependentSub)).toBe(false);
    expect(canSendDirectOrcaReply(orcaIndependentSub, true)).toBe(true);
    expect(canSendDirectOrcaReply(orcaIndependentSub, false)).toBe(false);
    expect(canArchiveTreeNode(orcaIndependentSub)).toBe(true);

    // Running independent subagent can still receive replies, but cannot be archived while running
    expect(canSendDirectOrcaReply(orcaIndependentRunning, true)).toBe(true);
    expect(canArchiveTreeNode(orcaIndependentRunning)).toBe(false);
  });
});

describe("free stage", () => {
  const projects = [3, 2, 2, 1].map((count, i) =>
    makeNode({
      kind: "project",
      id: "p" + i,
      children: Array.from({ length: count }, (_, j) =>
        makeNode({ kind: "agent", id: i + "-" + j, status: "running" }),
      ),
    }),
  );
  const graph = layoutScopedStageGraph(projects, { layoutDirection: "bilateral" });
  it("balances unequal subtrees, mirrors edges and avoids overlap", () => {
    expect(graph.nodes[0].side).toBe("center");
    for (const side of ["left", "right"]) {
      expect(graph.nodes.filter((n) => n.side === side && n.depth === 2)).toHaveLength(4);
    }
    for (const [i, a] of graph.nodes.entries()) {
      for (const b of graph.nodes.slice(i + 1)) {
        expect(
          a.x + a.width <= b.x ||
            b.x + b.width <= a.x ||
            a.y + a.height <= b.y ||
            b.y + b.height <= a.y,
        ).toBe(true);
      }
      if (a.parentId) {
        const edge = graph.edges.find((e) => e.targetId === a.id)!;
        expect(edge.x2).toBe(a.x + (a.side === "left" ? a.width : 0));
        expect(edge.x2 < edge.x1).toBe(a.side === "left");
      }
    }
  });
  it("cuts all descendants before measuring and retains the original child count", () => {
    const root = makeNode({
      kind: "project",
      id: "root",
      children: [makeNode({ kind: "worktree", id: "wt", children: projects[0].children })],
    });
    const folded = layoutScopedStageGraph([root], { collapsedIds: new Set(["wt"]) });
    expect(folded.nodes.map((n) => n.id)).toEqual(["root", "wt"]);
    expect(folded.nodes[1].collapsed).toBe(true);
    expect(folded.nodes[1].data.children).toHaveLength(3);
    expect(folded.edges).toHaveLength(1);
    expect(folded.height).toBeLessThan(layoutScopedStageGraph([root]).height);
    expect(layoutScopedStageGraph([root], { collapsedIds: new Set(["root"]) }).nodes).toHaveLength(
      1,
    );
  });
  it("recomputes both Bezier endpoints and bounds after independent moves", () => {
    const edge = graph.edges.find((e) => e.x2 < e.x1)!;
    const moved = positionStageGraph(graph, {
      [edge.sourceId]: { dx: 40, dy: 30 },
      [edge.targetId]: { dx: -1500, dy: 90 },
    });
    const next = moved.edges.find((e) => e.id === edge.id)!;
    expect(next).toMatchObject({
      x1: edge.x1 + 40,
      y1: edge.y1 + 30,
      x2: edge.x2 - 1500,
      y2: edge.y2 + 90,
    });
    expect(next.path.startsWith(`M ${next.x1} ${next.y1} C`)).toBe(true);
    expect(next.path.endsWith(`, ${next.x2} ${next.y2}`)).toBe(true);
    expect(moved.minX).toBeLessThan(0);
  });
});

it("keeps live sessions and quiet chain descendants while toggling standalone history", () => {
  const quiet = makeNode({ id: "quiet", kind: "agent" });
  const chain = makeNode({
    id: "chain",
    kind: "agent",
    children: [makeNode({ id: "sub", kind: "subagent" })],
  });
  const live = makeNode({ id: "live", kind: "agent", status: "live" });
  const project = makeNode({ id: "proj", kind: "project", children: [quiet, chain, live] });
  expect(
    buildLiveZoneForest([project])[0]
      .children.map((n) => n.id)
      .sort(),
  ).toEqual(["chain", "live"]);
  const compact = layoutScopedStageGraph([project]);
  expect(compact.foldedHistory).toEqual([quiet]);
  expect(compact.nodes.map((n) => n.id)).toContain("sub");
  expect(layoutScopedStageGraph([project], { includeQuietHistory: true }).nodes).toHaveLength(5);
});

it("decays old failed sessions out of 24h window and live zone without dyeing ancestors red", () => {
  const staleFailed = makeNode({
    id: "stale-failed",
    kind: "agent",
    engine: "t3",
    status: "failed",
    updatedTs: NOW - 5 * 24 * HOUR,
  });
  const recentFailed = makeNode({
    id: "recent-failed",
    kind: "agent",
    engine: "t3",
    status: "failed",
    updatedTs: NOW - 2 * HOUR,
  });
  const completedWithFailedSub = makeNode({
    id: "completed-parent",
    kind: "agent",
    engine: "t3",
    status: "idle",
    updatedTs: NOW - 1 * HOUR,
    children: [
      makeNode({
        id: "old-failed-sub",
        kind: "subagent",
        engine: "t3",
        status: "failed",
        updatedTs: NOW - 4 * 24 * HOUR,
      }),
    ],
  });
  const project = makeNode({
    id: "proj-f",
    kind: "project",
    children: [staleFailed, recentFailed, completedWithFailedSub],
  });

  // 24h pruning drops stale standalone failures and old failed subagents
  const in24h = pruneTreeByWindow([project], 24, NOW);
  expect(in24h).toHaveLength(1);
  expect(in24h[0].children.map((c) => c.id)).toEqual(["recent-failed", "completed-parent"]);
  expect(in24h[0].status).toBe("idle"); // container never bubbles failed status

  // Live zone keeps recent (<24h) failures and real chains, excludes >24h stale failures
  expect(isRecentFailure(staleFailed, NOW)).toBe(false);
  expect(isRecentFailure(recentFailed, NOW)).toBe(true);
  expect(isQuietFlatSession(staleFailed, NOW)).toBe(true);
  expect(isQuietFlatSession(recentFailed, NOW)).toBe(false);
  const live = buildLiveZoneForest([project], NOW);
  expect(live[0].children.map((c) => c.id).sort()).toEqual(["completed-parent", "recent-failed"]);

  // Edge tone stays neutral for failed nodes (only blocked/running/live highlight edges)
  expect(stageEdgeTone(recentFailed)).toBe("idle");
  expect(stageEdgeTone(in24h[0])).toBe("idle");
});

it("supports per-project on-demand history expansion and focus path lineage collection", () => {
  const projA = makeNode({
    id: "project:a",
    kind: "project",
    children: [
      makeNode({ id: "a-q1", kind: "agent", engine: "claude", status: "idle" }),
      makeNode({ id: "a-q2", kind: "agent", engine: "codex", status: "idle" }),
    ],
  });
  const projB = makeNode({
    id: "project:b",
    kind: "project",
    children: [
      makeNode({
        id: "b-run",
        kind: "agent",
        engine: "orca",
        status: "running",
        children: [makeNode({ id: "b-sub", kind: "subagent", engine: "orca", status: "idle" })],
      }),
      makeNode({ id: "b-q1", kind: "agent", engine: "t3", status: "idle" }),
    ],
  });

  // Panoramic smart default: pure-history project A stays collapsed with hiddenHistoryCount=2
  const initial = layoutScopedStageGraph([projA, projB], {
    layoutDirection: "bilateral",
    keepEmptyProjects: true,
  });
  const nodeA0 = initial.nodes.find((n) => n.id === "project:a")!;
  const nodeB0 = initial.nodes.find((n) => n.id === "project:b")!;
  expect(nodeA0.hiddenHistoryCount).toBe(2);
  expect(nodeA0.totalHistoryCount).toBe(2);
  expect(nodeA0.historyExpanded).toBe(false);
  expect(initial.nodes.some((n) => n.id === "a-q1")).toBe(false);
  expect(nodeB0.hiddenHistoryCount).toBe(1);
  expect(initial.nodes.some((n) => n.id === "b-run")).toBe(true);

  // Expanding history ONLY for project A unfolds a-q1/a-q2 without exposing b-q1
  const expandedA = layoutScopedStageGraph([projA, projB], {
    layoutDirection: "bilateral",
    keepEmptyProjects: true,
    expandedHistoryProjectIds: new Set(["project:a"]),
  });
  const nodeA1 = expandedA.nodes.find((n) => n.id === "project:a")!;
  expect(nodeA1.hiddenHistoryCount).toBe(0);
  expect(nodeA1.totalHistoryCount).toBe(2);
  expect(nodeA1.historyExpanded).toBe(true);
  expect(expandedA.nodes.some((n) => n.id === "a-q1")).toBe(true);
  expect(expandedA.nodes.some((n) => n.id === "a-q2")).toBe(true);
  expect(expandedA.nodes.some((n) => n.id === "b-q1")).toBe(false);

  // Focus path on b-run includes hub -> project:b -> b-run -> b-sub, excluding project:a branch
  const focusIds = collectFocusPathIds(expandedA.nodes, "b-run")!;
  expect([...focusIds].sort()).toEqual(["__stage_hub__", "b-run", "b-sub", "project:b"]);
  expect(focusIds.has("project:a")).toBe(false);
  expect(focusIds.has("a-q1")).toBe(false);

  // Visible subtree for project:b includes project:b, b-run, b-sub
  expect(collectVisibleSubtreeIds(expandedA.nodes, "project:b").sort()).toEqual([
    "b-run",
    "b-sub",
    "project:b",
  ]);
});
