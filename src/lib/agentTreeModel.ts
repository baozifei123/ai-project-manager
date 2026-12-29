import type { AgentTreeNode, AgentTreeStatus, AiEngine } from "../types";

export type TreeWindowPreset = 24 | 168 | null;
export type TreeStatusFilter = "all" | "active" | "blocked" | "chains";

export interface MissionFilterOptions {
  engineFilter: "all" | AiEngine;
  statusFilter: TreeStatusFilter;
  query: string;
}

export interface MissionFilterResult {
  roots: AgentTreeNode[];
  matchedIds: Set<string>;
  autoExpandProjectIds: Set<string>;
  autoExpandHistoryKeys: Set<string>;
  autoExpandNodeIds: Set<string>;
  totalMatched: number;
}

export interface LiveMissionItem {
  node: AgentTreeNode;
  projectId: string;
  projectName: string;
  worktreeTitle: string | null;
  branch: string | null;
  parentTitle: string | null;
  ancestry: AgentTreeNode[];
}

export interface WorktreeSessionBucket {
  worktree: AgentTreeNode;
  featured: AgentTreeNode[];
  quietHistory: AgentTreeNode[];
}

export interface ProjectSessionPartition {
  project: AgentTreeNode;
  worktreeGroups: WorktreeSessionBucket[];
  directFeatured: AgentTreeNode[];
  directQuietHistory: AgentTreeNode[];
  totalFeatured: number;
  totalQuietHistory: number;
  chainCount: number;
}

export interface TreeHeadlineStats {
  projectCount: number;
  agentCount: number;
  subagentCount: number;
  blockedCount: number;
  runningCount: number;
  chainCount: number;
  quietHistoryCount: number;
}

export function historyBucketKey(containerId: string): string {
  return `history:${containerId}`;
}

const RECENT_FAILURE_SECS = 24 * 3600;

export function isLiveStatus(status: AgentTreeStatus): boolean {
  return status === "blocked" || status === "running";
}

/**
 * Only failures from the last 24 hours remain surfaced as attention items;
 * older historical failures settle into quiet history unless explicitly viewed.
 */
export function isRecentFailure(
  node: Pick<AgentTreeNode, "status" | "updatedTs">,
  nowSec: number = Math.floor(Date.now() / 1000),
): boolean {
  return (
    node.status === "failed" &&
    node.updatedTs > 0 &&
    nowSec - node.updatedTs <= RECENT_FAILURE_SECS
  );
}

export function isAttentionNode(
  node: AgentTreeNode,
  nowSec: number = Math.floor(Date.now() / 1000),
): boolean {
  return (
    node.status === "blocked" ||
    node.status === "running" ||
    node.status === "live" ||
    node.unread ||
    isRecentFailure(node, nowSec) ||
    node.descendantBlocked > 0 ||
    node.descendantRunning > 0 ||
    node.descendantUnread > 0
  );
}

/**
 * Quiet flat history = stationary completed/archived/stale-failed session with zero child orchestration chain.
 * Folded by default behind "静止历史".
 */
export function isQuietFlatSession(
  node: AgentTreeNode,
  nowSec: number = Math.floor(Date.now() / 1000),
): boolean {
  if (node.kind !== "agent" && node.kind !== "subagent") return false;
  if (node.children.length > 0) return false;
  return !isAttentionNode(node, nowSec);
}

/**
 * True when an agent owns a real parent -> subagent orchestration chain.
 */
export function isOrchestrationChain(node: AgentTreeNode): boolean {
  return node.kind === "agent" && node.children.length > 0;
}

function statusUrgencyRank(node: AgentTreeNode): number {
  if (node.status === "blocked" || node.descendantBlocked > 0) return 0;
  if (node.status === "running" || node.descendantRunning > 0) return 1;
  if (node.unread || node.status === "live" || node.descendantUnread > 0) return 2;
  if (node.status === "failed") return 3;
  if (node.children.length > 0) return 4;
  return 5;
}

export function compareMissionNodes(a: AgentTreeNode, b: AgentTreeNode): number {
  const rankDiff = statusUrgencyRank(a) - statusUrgencyRank(b);
  if (rankDiff !== 0) return rankDiff;
  if (b.children.length !== a.children.length) {
    if (a.children.length > 0 && b.children.length === 0) return -1;
    if (b.children.length > 0 && a.children.length === 0) return 1;
  }
  return b.updatedTs - a.updatedTs;
}

/**
 * Strips any synthetic wrapper layer (e.g. virtual root or engine_group) and guarantees
 * pure real lineage: Project -> [Worktree] -> Parent Agent -> Subagent.
 */
export function normalizeRealLineageRoots(roots: readonly AgentTreeNode[]): AgentTreeNode[] {
  const flattenEngineWrappers = (nodes: readonly AgentTreeNode[]): AgentTreeNode[] => {
    const out: AgentTreeNode[] = [];
    for (const node of nodes) {
      const rawKind = node.kind as string;
      if (rawKind === "engine_group" || rawKind === "virtual_root" || node.id === "__root__") {
        out.push(...flattenEngineWrappers(node.children));
      } else {
        out.push({
          ...node,
          children: flattenEngineWrappers(node.children),
        });
      }
    }
    return out;
  };
  return flattenEngineWrappers(roots);
}

function recomputeCounters(node: AgentTreeNode): AgentTreeNode {
  const children = node.children.map(recomputeCounters);
  let descendantRunning = 0;
  let descendantBlocked = 0;
  let descendantUnread = 0;
  let descendantFailed = 0;
  let descendantTotal = 0;

  for (const child of children) {
    descendantRunning += child.descendantRunning + (child.status === "running" ? 1 : 0);
    descendantBlocked += child.descendantBlocked + (child.status === "blocked" ? 1 : 0);
    descendantUnread += child.descendantUnread + (child.unread ? 1 : 0);
    descendantFailed += child.descendantFailed + (child.status === "failed" ? 1 : 0);
    descendantTotal +=
      child.descendantTotal + (child.kind === "agent" || child.kind === "subagent" ? 1 : 0);
  }

  let status = node.status;
  if (node.kind === "project" || node.kind === "worktree") {
    if (descendantBlocked > 0) status = "blocked";
    else if (descendantRunning > 0) status = "running";
    else if (descendantUnread > 0) status = "live";
    else status = "idle";
  }

  return {
    ...node,
    status,
    descendantRunning,
    descendantBlocked,
    descendantUnread,
    descendantFailed,
    descendantTotal,
    children,
  };
}

/**
 * Zero-cost in-memory time window cropping (`24h` | `7d` | `all`).
 * Preserves all active/hot nodes and complete ancestor chains, then recomputes bubbled counters.
 */
export function pruneTreeByWindow(
  roots: readonly AgentTreeNode[],
  windowHours: TreeWindowPreset,
  nowSec: number = Math.floor(Date.now() / 1000),
): AgentTreeNode[] {
  const cleanRoots = normalizeRealLineageRoots(roots);
  if (windowHours === null) {
    return cleanRoots.map(recomputeCounters).sort(compareMissionNodes);
  }

  const minTs = nowSec - windowHours * 3600;
  const pruneNode = (node: AgentTreeNode): AgentTreeNode | null => {
    const keptChildren: AgentTreeNode[] = [];
    for (const child of node.children) {
      const kept = pruneNode(child);
      if (kept) keptChildren.push(kept);
    }

    if (node.kind === "project" || node.kind === "worktree") {
      if (keptChildren.length === 0) return null;
      return { ...node, children: keptChildren };
    }

    const isHot = node.status === "running" || node.status === "blocked" || node.unread;
    const withinWindow = node.updatedTs >= minTs;
    if (!isHot && !withinWindow && keptChildren.length === 0) {
      return null;
    }
    return { ...node, children: keptChildren };
  };

  const out: AgentTreeNode[] = [];
  for (const r of cleanRoots) {
    const kept = pruneNode(r);
    if (kept) out.push(recomputeCounters(kept));
  }
  return out.sort(compareMissionNodes);
}

function nodeMatchesTerms(node: AgentTreeNode, terms: readonly string[]): boolean {
  if (terms.length === 0) return false;
  const hay = [
    node.title,
    node.subtitle,
    node.roleLabel,
    node.branch,
    node.projectName,
    node.toolName,
    node.model,
    node.preview,
    node.engine,
    node.subEngine,
    node.botName,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return terms.every((t) => hay.includes(t));
}

function matchesStatusFilter(
  node: AgentTreeNode,
  statusFilter: TreeStatusFilter,
  hasSubagentDescendant: boolean,
): boolean {
  if (statusFilter === "all") return true;
  if (statusFilter === "blocked") return node.status === "blocked";
  if (statusFilter === "active") {
    return node.status === "blocked" || node.status === "running" || isRecentFailure(node);
  }
  // chains: keep agents/subagents belonging to a real parent->subagent chain
  return node.kind === "subagent" || hasSubagentDescendant;
}

/**
 * Filters forest by engine, status, and search query, and computes search-penetration
 * expansion sets (`autoExpandProjectIds`, `autoExpandHistoryKeys`, `autoExpandNodeIds`)
 * so matches inside collapsed projects or folded quiet history automatically open & highlight.
 */
export function filterTreeForMissionControl(
  roots: readonly AgentTreeNode[],
  options: MissionFilterOptions,
): MissionFilterResult {
  const terms = options.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hasQuery = terms.length > 0;

  const matchedIds = new Set<string>();
  const autoExpandProjectIds = new Set<string>();
  const autoExpandHistoryKeys = new Set<string>();
  const autoExpandNodeIds = new Set<string>();

  const filterNode = (
    node: AgentTreeNode,
    ancestorMatched: boolean,
    projectRootId: string,
    containerId: string,
    ancestors: string[],
  ): AgentTreeNode | null => {
    const engineOk =
      options.engineFilter === "all" ||
      node.kind === "project" ||
      (node.kind === "worktree" && node.engine === null) ||
      node.engine === options.engineFilter;

    const selfQueryMatch = hasQuery && engineOk && nodeMatchesTerms(node, terms);
    const nextContainerId =
      node.kind === "project" || node.kind === "worktree" ? node.id : containerId;
    const nextAncestors = [...ancestors, node.id];

    const keptChildren: AgentTreeNode[] = [];
    for (const child of node.children) {
      const kept = filterNode(
        child,
        ancestorMatched || selfQueryMatch,
        projectRootId,
        nextContainerId,
        nextAncestors,
      );
      if (kept) keptChildren.push(kept);
    }

    if (node.kind === "project" || node.kind === "worktree") {
      if (keptChildren.length === 0) return null;
      if (selfQueryMatch) {
        matchedIds.add(node.id);
        autoExpandProjectIds.add(projectRootId);
      }
      return { ...node, children: keptChildren };
    }

    if (!engineOk && keptChildren.length === 0) {
      return null;
    }

    const hasSubagentDescendant = keptChildren.length > 0 || node.children.length > 0;
    const statusOk = matchesStatusFilter(node, options.statusFilter, hasSubagentDescendant);
    if (!statusOk && keptChildren.length === 0) {
      return null;
    }

    if (hasQuery && !selfQueryMatch && !ancestorMatched && keptChildren.length === 0) {
      return null;
    }

    if (selfQueryMatch) {
      matchedIds.add(node.id);
      autoExpandProjectIds.add(projectRootId);
      for (const ancId of ancestors) {
        autoExpandNodeIds.add(ancId);
      }
      if (isQuietFlatSession(node)) {
        autoExpandHistoryKeys.add(historyBucketKey(containerId));
      }
    }

    return { ...node, children: keptChildren };
  };

  const out: AgentTreeNode[] = [];
  for (const root of roots) {
    const kept = filterNode(root, false, root.id, root.id, []);
    if (kept) out.push(recomputeCounters(kept));
  }

  return {
    roots: out.sort(compareMissionNodes),
    matchedIds,
    autoExpandProjectIds,
    autoExpandHistoryKeys,
    autoExpandNodeIds,
    totalMatched: matchedIds.size,
  };
}

/**
 * Splits a project's children into featured live/chain sessions vs foldable quiet flat history,
 * preserving real Worktree grouping when present.
 */
export function partitionProjectSessions(project: AgentTreeNode): ProjectSessionPartition {
  const worktreeGroups: WorktreeSessionBucket[] = [];
  const directFeatured: AgentTreeNode[] = [];
  const directQuietHistory: AgentTreeNode[] = [];
  let chainCount = 0;

  for (const child of project.children) {
    if (child.kind === "worktree") {
      const featured: AgentTreeNode[] = [];
      const quietHistory: AgentTreeNode[] = [];
      for (const session of child.children) {
        if (isOrchestrationChain(session)) chainCount += 1;
        if (isQuietFlatSession(session)) {
          quietHistory.push(session);
        } else {
          featured.push(session);
        }
      }
      featured.sort(compareMissionNodes);
      quietHistory.sort((a, b) => b.updatedTs - a.updatedTs);
      worktreeGroups.push({ worktree: child, featured, quietHistory });
    } else {
      if (isOrchestrationChain(child)) chainCount += 1;
      if (isQuietFlatSession(child)) {
        directQuietHistory.push(child);
      } else {
        directFeatured.push(child);
      }
    }
  }

  worktreeGroups.sort((a, b) => {
    const aHot =
      a.worktree.descendantBlocked * 10 + a.worktree.descendantRunning * 5 + a.featured.length;
    const bHot =
      b.worktree.descendantBlocked * 10 + b.worktree.descendantRunning * 5 + b.featured.length;
    if (bHot !== aHot) return bHot - aHot;
    return b.worktree.updatedTs - a.worktree.updatedTs;
  });
  directFeatured.sort(compareMissionNodes);
  directQuietHistory.sort((a, b) => b.updatedTs - a.updatedTs);

  const totalFeatured =
    directFeatured.length + worktreeGroups.reduce((acc, g) => acc + g.featured.length, 0);
  const totalQuietHistory =
    directQuietHistory.length + worktreeGroups.reduce((acc, g) => acc + g.quietHistory.length, 0);

  return {
    project,
    worktreeGroups,
    directFeatured,
    directQuietHistory,
    totalFeatured,
    totalQuietHistory,
    chainCount,
  };
}

/**
 * Collects all live (`blocked` + `running`) agent/subagent nodes across the forest
 * for the pinned Live Battle Strip (Plan A) and live pulse indicators.
 */
export function collectLiveMissionNodes(roots: readonly AgentTreeNode[]): LiveMissionItem[] {
  const items: LiveMissionItem[] = [];
  const walk = (
    node: AgentTreeNode,
    project: AgentTreeNode,
    worktreeTitle: string | null,
    parentTitle: string | null,
    ancestry: AgentTreeNode[],
  ) => {
    const nextAncestry = [...ancestry, node];
    const nextWorktree = node.kind === "worktree" ? node.title : worktreeTitle;
    if ((node.kind === "agent" || node.kind === "subagent") && isLiveStatus(node.status)) {
      items.push({
        node,
        projectId: project.id,
        projectName: project.title,
        worktreeTitle: nextWorktree,
        branch: node.branch ?? null,
        parentTitle: node.kind === "subagent" ? parentTitle : null,
        ancestry: nextAncestry,
      });
    }
    const nextParentTitle =
      node.kind === "agent" || node.kind === "subagent" ? node.title : parentTitle;
    for (const c of node.children) {
      walk(c, project, nextWorktree, nextParentTitle, nextAncestry);
    }
  };

  for (const r of roots) {
    walk(r, r, null, null, []);
  }

  return items.sort((a, b) => {
    const aBlocked = a.node.status === "blocked" ? 0 : 1;
    const bBlocked = b.node.status === "blocked" ? 0 : 1;
    if (aBlocked !== bBlocked) return aBlocked - bBlocked;
    return b.node.updatedTs - a.node.updatedTs;
  });
}

/**
 * Builds the virtual "⚡ 全部活体编排" forest for Plan C:
 * keeps ONLY currently running/blocked/failed nodes AND real parent->subagent chains.
 */
export function buildLiveZoneForest(
  roots: readonly AgentTreeNode[],
  nowSec: number = Math.floor(Date.now() / 1000),
): AgentTreeNode[] {
  const keepBranch = (node: AgentTreeNode, underChain: boolean): AgentTreeNode | null => {
    const isChainRoot = node.kind === "agent" && node.children.length > 0;
    const nextChildren: AgentTreeNode[] = [];
    for (const c of node.children) {
      const kept = keepBranch(c, underChain || isChainRoot);
      if (kept) nextChildren.push(kept);
    }

    if (node.kind === "project" || node.kind === "worktree") {
      if (nextChildren.length === 0) return null;
      return { ...node, children: nextChildren };
    }

    const isHot = isAttentionNode(node, nowSec);
    if (isHot || isChainRoot || underChain || nextChildren.length > 0) {
      return { ...node, children: nextChildren };
    }
    return null;
  };

  const out: AgentTreeNode[] = [];
  for (const r of roots) {
    const kept = keepBranch(r, false);
    if (kept) {
      const sortSubtree = (n: AgentTreeNode): AgentTreeNode => ({
        ...n,
        children: n.children.map(sortSubtree).sort(compareMissionNodes),
      });
      out.push(sortSubtree(recomputeCounters(kept)));
    }
  }
  return out.sort(compareMissionNodes);
}

/**
 * Computes single-source-of-truth headline metrics for the topology top bar.
 */
export function computeTreeHeadlineStats(roots: readonly AgentTreeNode[]): TreeHeadlineStats {
  let agentCount = 0;
  let subagentCount = 0;
  let blockedCount = 0;
  let runningCount = 0;
  let chainCount = 0;
  let quietHistoryCount = 0;

  const walk = (n: AgentTreeNode) => {
    if (n.kind === "agent") {
      agentCount += 1;
      if (n.children.length > 0) chainCount += 1;
      if (isQuietFlatSession(n)) quietHistoryCount += 1;
    } else if (n.kind === "subagent") {
      subagentCount += 1;
    }
    if (n.kind === "agent" || n.kind === "subagent") {
      if (n.status === "blocked") blockedCount += 1;
      else if (n.status === "running") runningCount += 1;
    }
    for (const c of n.children) walk(c);
  };

  for (const r of roots) walk(r);

  return {
    projectCount: roots.length,
    agentCount,
    subagentCount,
    blockedCount,
    runningCount,
    chainCount,
    quietHistoryCount,
  };
}

export function findNodeById(
  roots: readonly AgentTreeNode[],
  id: string | null,
): AgentTreeNode | null {
  if (!id) return null;
  const stack: AgentTreeNode[] = [...roots];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.id === id) return cur;
    for (const c of cur.children) stack.push(c);
  }
  return null;
}

// ============================================================================
// Plan C: Scoped Live Stage Deterministic Graph Layout (5~18 rich cards)
// ============================================================================

export interface StageGraphNode {
  id: string;
  data: AgentTreeNode;
  parentId: string | null;
  depth: number;
  x: number;
  y: number;
  width: number;
  height: number;
  isMatched: boolean;
  side: "left" | "right" | "center";
  collapsed: boolean;
  /** Quiet flat history sessions currently hidden under this project/worktree node */
  hiddenHistoryCount: number;
  /** Total quiet flat history sessions belonging to this project/worktree node */
  totalHistoryCount: number;
  /** Whether this project's quiet history is currently expanded on the canvas */
  historyExpanded: boolean;
}

export interface StageGraphEdge {
  id: string;
  sourceId: string;
  targetId: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  path: string;
  tone: "blocked" | "running" | "failed" | "live" | "idle";
  animated: boolean;
}

export interface StageGraphResult {
  nodes: StageGraphNode[];
  edges: StageGraphEdge[];
  minX: number;
  minY: number;
  foldedHistory: AgentTreeNode[];
  width: number;
  height: number;
}

const STAGE_NODE_SIZE: Record<AgentTreeNode["kind"], { width: number; height: number }> = {
  project: { width: 224, height: 76 },
  worktree: { width: 214, height: 68 },
  agent: { width: 296, height: 112 },
  subagent: { width: 274, height: 102 },
};

export function stageEdgeTone(node: AgentTreeNode): StageGraphEdge["tone"] {
  if (node.status === "blocked" || node.descendantBlocked > 0) return "blocked";
  if (node.status === "running" || node.descendantRunning > 0) return "running";
  if (node.unread || node.status === "live" || node.descendantUnread > 0) return "live";
  return "idle";
}

/**
 * Measure visible branches before placement in one column or two mirrored columns.
 * Quiet flat history sessions are separated into `foldedHistory` unless `includeQuietHistory` is true,
 * preserving quiet descendants inside real orchestration chains.
 */
export function layoutScopedStageGraph(
  theaterRoots: readonly AgentTreeNode[],
  opts: {
    includeQuietHistory?: boolean;
    expandedHistoryProjectIds?: ReadonlySet<string>;
    matchedIds?: ReadonlySet<string>;
    unwrapSingleProjectRoot?: boolean;
    layoutDirection?: "ltr" | "bilateral";
    collapsedIds?: ReadonlySet<string>;
    keepEmptyProjects?: boolean;
  } = {},
): StageGraphResult {
  const includeQuiet = Boolean(opts.includeQuietHistory);
  const expandedHistoryProjects = opts.expandedHistoryProjectIds;
  const matchedIds = opts.matchedIds ?? new Set<string>();
  const foldedHistory: AgentTreeNode[] = [];
  const hiddenHistoryByContainer = new Map<string, number>();
  const totalHistoryByContainer = new Map<string, number>();

  const bump = (map: Map<string, number>, id: string | null, delta = 1) => {
    if (!id || delta <= 0) return;
    map.set(id, (map.get(id) ?? 0) + delta);
  };

  const filterQuiet = (
    node: AgentTreeNode,
    inChain = false,
    allowQuiet = includeQuiet,
    projectId: string | null = null,
    worktreeId: string | null = null,
  ): AgentTreeNode | null => {
    if (node.kind === "project") {
      const projAllowQuiet = includeQuiet || Boolean(expandedHistoryProjects?.has(node.id));
      const kept: AgentTreeNode[] = [];
      for (const c of node.children) {
        const res = filterQuiet(c, false, projAllowQuiet, node.id, null);
        if (res) kept.push(res);
      }
      if (!kept.length && !opts.keepEmptyProjects) return null;
      return { ...node, children: kept.sort(compareMissionNodes) };
    }

    if (node.kind === "worktree") {
      const kept: AgentTreeNode[] = [];
      for (const c of node.children) {
        const res = filterQuiet(c, false, allowQuiet, projectId, node.id);
        if (res) kept.push(res);
      }
      if (!kept.length) return null;
      return { ...node, children: kept.sort(compareMissionNodes) };
    }

    const isQuietLeaf = !inChain && isQuietFlatSession(node) && !matchedIds.has(node.id);
    if (isQuietLeaf) {
      bump(totalHistoryByContainer, projectId);
      bump(totalHistoryByContainer, worktreeId);
      if (!allowQuiet) {
        bump(hiddenHistoryByContainer, projectId);
        bump(hiddenHistoryByContainer, worktreeId);
        foldedHistory.push(node);
        return null;
      }
    }

    const keptChildren: AgentTreeNode[] = [];
    for (const c of node.children) {
      const res = filterQuiet(c, true, allowQuiet, projectId, worktreeId);
      if (res) keptChildren.push(res);
    }
    return { ...node, children: keptChildren.sort(compareMissionNodes) };
  };

  let visibleRoots: AgentTreeNode[] = [];
  for (const r of theaterRoots) {
    const res = filterQuiet(r);
    if (res) visibleRoots.push(res);
  }

  // In single-project theater, unwrap the project container so Worktrees/Agents take center stage directly
  if (
    opts.unwrapSingleProjectRoot &&
    visibleRoots.length === 1 &&
    visibleRoots[0].kind === "project"
  ) {
    visibleRoots = visibleRoots[0].children;
  }

  const gapX = 64;
  const gapY = 18;
  const forestGap = 34;
  const padX = 28;
  const padY = 24;

  const bilateral = opts.layoutDirection === "bilateral";
  const nodes: StageGraphNode[] = [];
  const measure = (data: AgentTreeNode): Branch => {
    const collapsed = !!opts.collapsedIds?.has(data.id);
    const children = collapsed ? [] : data.children.map(measure);
    const height = Math.max(STAGE_NODE_SIZE[data.kind].height, stackHeight(children, gapY));
    return { data, children, height, collapsed };
  };
  interface Branch {
    data: AgentTreeNode;
    children: Branch[];
    height: number;
    collapsed: boolean;
  }
  function stackHeight(branches: Branch[], gap: number) {
    return branches.reduce((sum, b) => sum + b.height + gap, 0) - (branches.length ? gap : 0);
  }
  // Anchor x is the edge facing the parent. Mirror each generation independently.
  function place(
    branch: Branch,
    parent: StageGraphNode | null,
    anchor: number,
    top: number,
    side: "left" | "right",
  ) {
    const { data, children, height, collapsed } = branch;
    const dim = STAGE_NODE_SIZE[data.kind];
    const left = side === "left";
    const node: StageGraphNode = {
      ...dim,
      data,
      side,
      collapsed,
      id: data.id,
      parentId: parent?.id ?? null,
      depth: parent ? parent.depth + 1 : 0,
      isMatched: matchedIds.has(data.id),
      x: left ? anchor - dim.width : anchor,
      y: top + (height - dim.height) / 2,
      hiddenHistoryCount: hiddenHistoryByContainer.get(data.id) ?? 0,
      totalHistoryCount: totalHistoryByContainer.get(data.id) ?? 0,
      historyExpanded:
        data.kind === "project"
          ? includeQuiet || Boolean(expandedHistoryProjects?.has(data.id))
          : false,
    };
    nodes.push(node);
    let y = top + (height - stackHeight(children, gapY)) / 2;
    for (const child of children) {
      place(child, node, anchor + (left ? -1 : 1) * (dim.width + gapX), y, side);
      y += child.height + gapY;
    }
  }

  const branches = visibleRoots.map(measure);
  const columns = { left: [] as Branch[], right: [] as Branch[] };
  const weights = { left: 0, right: 0 };
  let hub: StageGraphNode | null = null;
  if (bilateral && visibleRoots.length) {
    const id = "__stage_hub__";
    const data = recomputeCounters({
      ...visibleRoots[0],
      id,
      kind: "project",
      title: "AI 总控台",
      children: visibleRoots,
      status: "idle",
      unread: false,
    });
    hub = {
      id,
      data,
      side: "center",
      width: 168,
      height: 54,
      x: -84,
      y: -27,
      depth: 0,
      isMatched: false,
      parentId: null,
      collapsed: !!opts.collapsedIds?.has(id),
      hiddenHistoryCount: 0,
      totalHistoryCount: 0,
      historyExpanded: includeQuiet,
    };
    nodes.push(hub);
    branches.sort((a, b) => b.height - a.height);
  }
  if (!hub?.collapsed) {
    for (const branch of branches) {
      const side = bilateral && weights.left < weights.right ? "left" : "right";
      columns[side].push(branch);
      weights[side] += branch.height + forestGap;
    }
    for (const side of ["left", "right"] as const) {
      let y = -stackHeight(columns[side], forestGap) / 2;
      const x = hub ? (hub.width / 2 + gapX) * (side === "left" ? -1 : 1) : 0;
      for (const branch of columns[side]) {
        place(branch, hub, x, y, side);
        y += branch.height + forestGap;
      }
    }
  }
  const originX = nodes.reduce((v, n) => Math.min(v, n.x), 0) - padX;
  const originY = nodes.reduce((v, n) => Math.min(v, n.y), 0) - padY;
  for (const node of nodes) {
    node.x -= originX;
    node.y -= originY;
  }
  return positionStageGraph(
    { nodes, foldedHistory: foldedHistory.sort((a, b) => b.updatedTs - a.updatedTs) },
    {},
  );
}

export type StageOffsets = Record<string, { dx: number; dy: number }>;

export function positionStageGraph(
  base: Pick<StageGraphResult, "nodes" | "foldedHistory">,
  offsets: StageOffsets,
): StageGraphResult {
  const byId = new Map<string, StageGraphNode>();
  const edges: StageGraphEdge[] = [];
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  const nodes = base.nodes.map((n) => {
    const delta = offsets[n.id];
    const node = delta ? { ...n, x: n.x + delta.dx, y: n.y + delta.dy } : n;
    byId.set(n.id, node);
    left = Math.min(left, node.x);
    right = Math.max(right, node.x + node.width);
    top = Math.min(top, node.y);
    bottom = Math.max(bottom, node.y + node.height);
    return node;
  });
  for (const child of nodes) {
    const parent = child.parentId && byId.get(child.parentId);
    if (!parent) continue;
    const mirror = child.side === "left";
    const x1 = parent.x + (mirror ? 0 : parent.width);
    const x2 = child.x + (mirror ? child.width : 0);
    const y1 = parent.y + parent.height / 2;
    const y2 = child.y + child.height / 2;
    const dx = (mirror ? -1 : 1) * Math.max(26, Math.abs(x2 - x1) * 0.48);
    edges.push({
      id: parent.id + "->" + child.id,
      sourceId: parent.id,
      targetId: child.id,
      x1,
      y1,
      x2,
      y2,
      tone: stageEdgeTone(child.data),
      animated: false,
      path: `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`,
    });
  }
  return {
    nodes,
    edges,
    foldedHistory: base.foldedHistory,
    minX: nodes.length ? left - 28 : 0,
    minY: nodes.length ? top - 24 : 0,
    width: nodes.length ? right - left + 56 : 0,
    height: nodes.length ? bottom - top + 48 : 0,
  };
}

/**
 * Returns the complete lineage focus set (all ancestors + self + all visible descendants)
 * for a hovered/selected stage node so unrelated branches can gently dim.
 */
export function collectFocusPathIds(
  nodes: readonly StageGraphNode[],
  targetId: string | null,
): Set<string> | null {
  if (!targetId) return null;
  const byId = new Map<string, StageGraphNode>();
  for (const n of nodes) byId.set(n.id, n);
  if (!byId.has(targetId)) return null;

  const focused = new Set<string>([targetId]);
  // Walk up ancestors
  let cur = byId.get(targetId);
  while (cur?.parentId) {
    if (focused.has(cur.parentId)) break;
    focused.add(cur.parentId);
    cur = byId.get(cur.parentId);
  }
  // Walk down visible descendants (nodes are emitted parent-before-child)
  const descendants = new Set<string>([targetId]);
  for (const n of nodes) {
    if (n.parentId && descendants.has(n.parentId)) {
      descendants.add(n.id);
      focused.add(n.id);
    }
  }
  return focused;
}

/**
 * Returns `[targetId, ...visibleDescendantIds]` for subtree dragging or branch offset reset.
 */
export function collectVisibleSubtreeIds(
  nodes: readonly StageGraphNode[],
  targetId: string,
): string[] {
  const ids = new Set<string>([targetId]);
  for (const n of nodes) {
    if (n.parentId && ids.has(n.parentId)) {
      ids.add(n.id);
    }
  }
  return [...ids];
}

/**
 * Returns the full ancestry chain `[Project, ..., Target]` for breadcrumb navigation.
 */
export function findNodeAncestryPath(
  roots: readonly AgentTreeNode[],
  targetId: string,
): AgentTreeNode[] {
  const stack: AgentTreeNode[] = [];
  const dfs = (node: AgentTreeNode): boolean => {
    stack.push(node);
    if (node.id === targetId) return true;
    for (const c of node.children) {
      if (dfs(c)) return true;
    }
    stack.pop();
    return false;
  };
  for (const r of roots) {
    if (dfs(r)) return stack;
  }
  return [];
}
