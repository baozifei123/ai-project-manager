import { describe, expect, it } from "vitest";
import type { AgentTreeNode } from "../types";
import {
  buildRenderForest,
  collectUrgentNodes,
  computeAutoCollapsedProjects,
  filterAgentTreeRoots,
  findNodeAncestryPath,
  layoutAgentTreeForest,
} from "./agentTreeLayout";

function makeNode(overrides: Partial<AgentTreeNode> & { id: string; kind: AgentTreeNode["kind"] }): AgentTreeNode {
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
    updatedTs: 1_765_000_000,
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

describe("agentTreeLayout", () => {
  it("folds excess completed subagents into a +N pill while keeping active/urgent ones", () => {
    const subagents: AgentTreeNode[] = [
      makeNode({ id: "sub-run", kind: "subagent", engine: "agy", status: "running", title: "Live Worker" }),
      makeNode({ id: "sub-idle-1", kind: "subagent", engine: "agy", status: "idle" }),
      makeNode({ id: "sub-idle-2", kind: "subagent", engine: "agy", status: "idle" }),
      makeNode({ id: "sub-idle-3", kind: "subagent", engine: "agy", status: "idle" }),
      makeNode({ id: "sub-idle-4", kind: "subagent", engine: "agy", status: "idle" }),
      makeNode({ id: "sub-idle-5", kind: "subagent", engine: "agy", status: "idle" }),
    ];
    const agent = makeNode({
      id: "agent-1",
      kind: "agent",
      engine: "agy",
      status: "running",
      descendantRunning: 1,
      children: subagents,
    });
    const project = makeNode({
      id: "project:p1",
      kind: "project",
      projectId: "p1",
      status: "running",
      descendantRunning: 2,
      children: [agent],
    });

    const collapsed = buildRenderForest([project], new Set(), new Set(), new Set(), 3);
    const agentRender = collapsed[0].children[0];
    // 1 running + 3 idle + 1 more_pill (+2)
    expect(agentRender.children.map((c) => c.id)).toEqual([
      "sub-run",
      "sub-idle-1",
      "sub-idle-2",
      "sub-idle-3",
      "__more__:agent-1",
    ]);
    expect(agentRender.children[4].moreHiddenCount).toBe(2);

    // Expanding more pill shows all 6 subagents with no pill
    const expanded = buildRenderForest([project], new Set(), new Set(["agent-1"]), new Set(), 3);
    expect(expanded[0].children[0].children).toHaveLength(6);
  });

  it("lays out forest horizontally without overlapping sibling bounding boxes", () => {
    const p1 = makeNode({
      id: "project:p1",
      kind: "project",
      projectId: "p1",
      children: [
        makeNode({
          id: "a1",
          kind: "agent",
          engine: "orca",
          status: "blocked",
          children: [
            makeNode({ id: "s1", kind: "subagent", engine: "orca", status: "blocked" }),
            makeNode({ id: "s2", kind: "subagent", engine: "orca", status: "idle" }),
          ],
        }),
        makeNode({ id: "a2", kind: "agent", engine: "claude", status: "idle" }),
      ],
    });
    const p2 = makeNode({
      id: "project:p2",
      kind: "project",
      projectId: "p2",
      children: [makeNode({ id: "a3", kind: "agent", engine: "codex", status: "running" })],
    });

    const renderRoots = buildRenderForest([p1, p2], new Set(), new Set(), new Set());
    const layout = layoutAgentTreeForest(renderRoots);

    expect(layout.nodes).toHaveLength(7);
    expect(layout.edges).toHaveLength(5);

    // Check pairwise non-overlap
    for (let i = 0; i < layout.nodes.length; i++) {
      for (let j = i + 1; j < layout.nodes.length; j++) {
        const a = layout.nodes[i];
        const b = layout.nodes[j];
        const overlapX = a.x < b.x + b.width && a.x + a.width > b.x;
        const overlapY = a.y < b.y + b.height && a.y + a.height > b.y;
        expect(overlapX && overlapY).toBe(false);
      }
    }

    // Blocked edge should be animated with blocked tone
    const blockedEdge = layout.edges.find((e) => e.targetId === "s1");
    expect(blockedEdge?.tone).toBe("blocked");
    expect(blockedEdge?.animated).toBe(true);
  });

  it("filters by search query while preserving ancestor paths and finds breadcrumbs", () => {
    const target = makeNode({
      id: "sub-target",
      kind: "subagent",
      engine: "t3",
      title: "Fix SQLite Lock",
      status: "running",
    });
    const parent = makeNode({
      id: "agent-main",
      kind: "agent",
      engine: "t3",
      title: "Refactor Backend",
      children: [target],
    });
    const unrelated = makeNode({
      id: "agent-other",
      kind: "agent",
      engine: "claude",
      title: "Update CSS",
    });
    const root = makeNode({
      id: "project:p1",
      kind: "project",
      projectId: "p1",
      title: "AI Manager",
      children: [parent, unrelated],
    });

    const filtered = filterAgentTreeRoots([root], {
      engineFilter: "all",
      focusProjectId: null,
      query: "sqlite",
    });

    expect(filtered.roots).toHaveLength(1);
    expect(filtered.roots[0].children).toHaveLength(1);
    expect(filtered.roots[0].children[0].id).toBe("agent-main");
    expect(filtered.matchedIds.has("sub-target")).toBe(true);

    const path = findNodeAncestryPath(filtered.roots, "sub-target");
    expect(path.map((n) => n.id)).toEqual(["project:p1", "agent-main", "sub-target"]);

    const urgent = collectUrgentNodes(filtered.roots);
    expect(urgent.map((n) => n.id)).toEqual(["sub-target"]);
  });

  it("auto-collapses inactive projects only when node count exceeds threshold", () => {
    const hot = makeNode({
      id: "project:hot",
      kind: "project",
      status: "running",
      descendantRunning: 1,
      children: [makeNode({ id: "h1", kind: "agent", engine: "orca", status: "running" })],
    });
    const quiet = makeNode({
      id: "project:quiet",
      kind: "project",
      status: "idle",
      children: [makeNode({ id: "q1", kind: "agent", engine: "claude", status: "idle" })],
    });

    expect(computeAutoCollapsedProjects([hot, quiet], 10).size).toBe(0);
    const folded = computeAutoCollapsedProjects([hot, quiet], 3);
    expect(folded.has("project:quiet")).toBe(true);
    expect(folded.has("project:hot")).toBe(false);
  });
});
