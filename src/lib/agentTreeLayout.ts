import type { AgentTreeNode, AgentTreeNodeKind, AgentTreeStatus, AiEngine } from "../types";

export type RenderNodeKind = AgentTreeNodeKind | "more_pill";

export interface LayoutNodeSize {
  width: number;
  height: number;
}

export const NODE_DIMENSIONS: Record<RenderNodeKind, LayoutNodeSize> = {
  project: { width: 232, height: 70 },
  worktree: { width: 212, height: 58 },
  agent: { width: 256, height: 76 },
  subagent: { width: 236, height: 66 },
  more_pill: { width: 158, height: 38 },
};

export const TREE_LAYOUT_CONFIG = {
  horizontalGap: 68,
  verticalGap: 14,
  forestGap: 40,
  paddingX: 36,
  paddingY: 32,
  defaultVisibleCompletedSubagents: 3,
  autoFoldThreshold: 120,
} as const;

export interface RenderTreeNode {
  id: string;
  renderKind: RenderNodeKind;
  data: AgentTreeNode | null;
  parentId: string | null;
  /** Only set for `more_pill` nodes so clicking expands/collapses sibling subagents */
  moreParentId?: string;
  moreHiddenCount?: number;
  isCollapsed: boolean;
  totalChildCount: number;
  isMatched: boolean;
  children: RenderTreeNode[];
}

export interface LayoutTreeNode {
  id: string;
  renderKind: RenderNodeKind;
  data: AgentTreeNode | null;
  parentId: string | null;
  moreParentId?: string;
  moreHiddenCount?: number;
  isCollapsed: boolean;
  totalChildCount: number;
  isMatched: boolean;
  depth: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export type EdgeTone = "blocked" | "running" | "failed" | "live" | "idle";

export interface LayoutTreeEdge {
  id: string;
  sourceId: string;
  targetId: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  path: string;
  tone: EdgeTone;
  animated: boolean;
  isPillEdge: boolean;
}

export interface ForestLayoutResult {
  nodes: LayoutTreeNode[];
  edges: LayoutTreeEdge[];
  width: number;
  height: number;
  nodeMap: Map<string, LayoutTreeNode>;
}

export interface AgentTreeFilterOptions {
  engineFilter: "all" | AiEngine;
  focusProjectId: string | null;
  query: string;
}

export interface FilteredForestResult {
  roots: AgentTreeNode[];
  matchedIds: Set<string>;
}

export function isUrgentStatus(status: AgentTreeStatus, unread?: boolean): boolean {
  return status === "blocked" || status === "running" || status === "failed" || Boolean(unread);
}

export function edgeToneForNode(node: AgentTreeNode | null): EdgeTone {
  if (!node) return "idle";
  if (node.status === "blocked" || node.descendantBlocked > 0) return "blocked";
  if (node.status === "running" || node.descendantRunning > 0) return "running";
  if (node.status === "failed" || node.descendantFailed > 0) return "failed";
  if (node.unread || node.descendantUnread > 0 || node.status === "live") return "live";
  return "idle";
}

function nodeMatchesQuery(node: AgentTreeNode, q: string): boolean {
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
  return hay.includes(q);
}

/**
 * Filters a project forest by single-project focus, engine, and search query.
 * - Engine filter keeps any branch containing at least one matching engine node.
 * - Search query keeps matched nodes along with their full ancestor path and direct subtree.
 */
export function filterAgentTreeRoots(
  roots: readonly AgentTreeNode[],
  options: AgentTreeFilterOptions,
): FilteredForestResult {
  const matchedIds = new Set<string>();
  const q = options.query.trim().toLowerCase();

  const filterNode = (
    node: AgentTreeNode,
    ancestorMatched: boolean,
  ): AgentTreeNode | null => {
    const engineOk =
      options.engineFilter === "all" ||
      node.kind === "project" ||
      (node.kind === "worktree" && node.engine === null) ||
      node.engine === options.engineFilter;

    // For project/worktree containers under an engine filter, rely on surviving children
    const selfQueryMatch = q.length > 0 && nodeMatchesQuery(node, q);
    if (selfQueryMatch && engineOk) {
      matchedIds.add(node.id);
    }

    const nextChildren: AgentTreeNode[] = [];
    for (const child of node.children) {
      const kept = filterNode(child, ancestorMatched || selfQueryMatch);
      if (kept) nextChildren.push(kept);
    }

    if (node.kind === "project" || node.kind === "worktree") {
      if (nextChildren.length === 0) return null;
      return { ...node, children: nextChildren };
    }

    if (!engineOk && nextChildren.length === 0) {
      return null;
    }

    if (q.length > 0 && !selfQueryMatch && !ancestorMatched && nextChildren.length === 0) {
      return null;
    }

    return { ...node, children: nextChildren };
  };

  const out: AgentTreeNode[] = [];
  for (const root of roots) {
    if (options.focusProjectId && root.projectId !== options.focusProjectId && root.id !== options.focusProjectId) {
      continue;
    }
    const kept = filterNode(root, false);
    if (kept) out.push(kept);
  }
  return { roots: out, matchedIds };
}

/**
 * Counts total nodes in a forest.
 */
export function countForestNodes(roots: readonly AgentTreeNode[]): number {
  let count = 0;
  const walk = (n: AgentTreeNode) => {
    count += 1;
    for (const c of n.children) walk(c);
  };
  for (const r of roots) walk(r);
  return count;
}

/**
 * When total nodes exceed `threshold` (Q11), auto-collapses quiet/inactive project roots
 * so large workspaces stay snappy and readable on first open.
 */
export function computeAutoCollapsedProjects(
  roots: readonly AgentTreeNode[],
  threshold: number = TREE_LAYOUT_CONFIG.autoFoldThreshold,
): Set<string> {
  const collapsed = new Set<string>();
  if (countForestNodes(roots) <= threshold) {
    return collapsed;
  }
  for (const root of roots) {
    const isHot =
      root.descendantBlocked > 0 ||
      root.descendantRunning > 0 ||
      root.descendantFailed > 0 ||
      root.descendantUnread > 0 ||
      isUrgentStatus(root.status, root.unread);
    if (!isHot) {
      collapsed.add(root.id);
    }
  }
  return collapsed;
}

/**
 * Converts domain `AgentTreeNode` roots into `RenderTreeNode`s by applying:
 * 1. User collapse state (`collapsedIds`)
 * 2. Completed subagent cap (Q12): keep all urgent/active/branching subagents plus the
 *    most recent `maxCompletedSubagents` idle subagents, folding the rest into a `+N` pill.
 */
export function buildRenderForest(
  roots: readonly AgentTreeNode[],
  collapsedIds: ReadonlySet<string>,
  expandedMoreIds: ReadonlySet<string>,
  matchedIds: ReadonlySet<string>,
  maxCompletedSubagents: number = TREE_LAYOUT_CONFIG.defaultVisibleCompletedSubagents,
): RenderTreeNode[] {
  const convert = (node: AgentTreeNode, parentId: string | null): RenderTreeNode => {
    const isCollapsed = collapsedIds.has(node.id);
    const totalChildCount = node.children.length;

    if (isCollapsed || totalChildCount === 0) {
      return {
        id: node.id,
        renderKind: node.kind,
        data: node,
        parentId,
        isCollapsed,
        totalChildCount,
        isMatched: matchedIds.has(node.id),
        children: [],
      };
    }

    const canFoldCompletedSubagents =
      (node.kind === "agent" || node.kind === "subagent") && !expandedMoreIds.has(node.id);

    if (!canFoldCompletedSubagents) {
      return {
        id: node.id,
        renderKind: node.kind,
        data: node,
        parentId,
        isCollapsed: false,
        totalChildCount,
        isMatched: matchedIds.has(node.id),
        children: node.children.map((c) => convert(c, node.id)),
      };
    }

    const kept: AgentTreeNode[] = [];
    const idleCompleted: AgentTreeNode[] = [];
    for (const c of node.children) {
      const mustKeep =
        c.kind !== "subagent" ||
        isUrgentStatus(c.status, c.unread) ||
        c.descendantBlocked > 0 ||
        c.descendantRunning > 0 ||
        c.descendantFailed > 0 ||
        c.children.length > 0 ||
        matchedIds.has(c.id);
      if (mustKeep) {
        kept.push(c);
      } else {
        idleCompleted.push(c);
      }
    }

    const visibleIdle = idleCompleted.slice(0, maxCompletedSubagents);
    const hiddenCount = Math.max(0, idleCompleted.length - visibleIdle.length);
    const orderedVisible = [...kept, ...visibleIdle];
    const renderChildren: RenderTreeNode[] = orderedVisible.map((c) => convert(c, node.id));

    if (hiddenCount > 0) {
      renderChildren.push({
        id: `__more__:${node.id}`,
        renderKind: "more_pill",
        data: null,
        parentId: node.id,
        moreParentId: node.id,
        moreHiddenCount: hiddenCount,
        isCollapsed: false,
        totalChildCount: 0,
        isMatched: false,
        children: [],
      });
    }

    return {
      id: node.id,
      renderKind: node.kind,
      data: node,
      parentId,
      isCollapsed: false,
      totalChildCount,
      isMatched: matchedIds.has(node.id),
      children: renderChildren,
    };
  };

  return roots.map((r) => convert(r, null));
}

/**
 * Deterministic left-to-right horizontal Tidy-Tree forest layout.
 * Zero external dependencies; guarantees zero node overlaps and vertically centered parents.
 */
export function layoutAgentTreeForest(renderRoots: readonly RenderTreeNode[]): ForestLayoutResult {
  const nodes: LayoutTreeNode[] = [];
  const edges: LayoutTreeEdge[] = [];
  const nodeMap = new Map<string, LayoutTreeNode>();

  const { horizontalGap, verticalGap, forestGap, paddingX, paddingY } = TREE_LAYOUT_CONFIG;

  // Measure subtree height bottom-up
  const subtreeHeight = new Map<string, number>();
  const measure = (node: RenderTreeNode): number => {
    const dim = NODE_DIMENSIONS[node.renderKind];
    if (node.children.length === 0) {
      subtreeHeight.set(node.id, dim.height);
      return dim.height;
    }
    let childrenTotal = 0;
    for (let i = 0; i < node.children.length; i++) {
      if (i > 0) childrenTotal += verticalGap;
      childrenTotal += measure(node.children[i]);
    }
    const h = Math.max(dim.height, childrenTotal);
    subtreeHeight.set(node.id, h);
    return h;
  };

  for (const r of renderRoots) {
    measure(r);
  }

  let maxRight = paddingX;
  let cursorY = paddingY;

  const place = (
    node: RenderTreeNode,
    x: number,
    topY: number,
    depth: number,
  ): LayoutTreeNode => {
    const dim = NODE_DIMENSIONS[node.renderKind];
    const subH = subtreeHeight.get(node.id) ?? dim.height;
    const y = topY + (subH - dim.height) / 2;

    const placed: LayoutTreeNode = {
      id: node.id,
      renderKind: node.renderKind,
      data: node.data,
      parentId: node.parentId,
      moreParentId: node.moreParentId,
      moreHiddenCount: node.moreHiddenCount,
      isCollapsed: node.isCollapsed,
      totalChildCount: node.totalChildCount,
      isMatched: node.isMatched,
      depth,
      x,
      y,
      width: dim.width,
      height: dim.height,
    };

    nodes.push(placed);
    nodeMap.set(placed.id, placed);
    if (x + dim.width > maxRight) {
      maxRight = x + dim.width;
    }

    if (node.children.length > 0) {
      const childX = x + dim.width + horizontalGap;
      let childrenTotal = 0;
      for (let i = 0; i < node.children.length; i++) {
        if (i > 0) childrenTotal += verticalGap;
        childrenTotal += subtreeHeight.get(node.children[i].id) ?? NODE_DIMENSIONS[node.children[i].renderKind].height;
      }
      let childTop = topY + (subH - childrenTotal) / 2;

      for (const child of node.children) {
        const ch = subtreeHeight.get(child.id) ?? NODE_DIMENSIONS[child.renderKind].height;
        const placedChild = place(child, childX, childTop, depth + 1);
        childTop += ch + verticalGap;

        const x1 = placed.x + placed.width;
        const y1 = placed.y + placed.height / 2;
        const x2 = placedChild.x;
        const y2 = placedChild.y + placedChild.height / 2;
        const dx = Math.max(24, (x2 - x1) * 0.5);
        const path = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
        const tone = edgeToneForNode(placedChild.data);
        const animated = tone === "running" || tone === "blocked";

        edges.push({
          id: `${placed.id}->${placedChild.id}`,
          sourceId: placed.id,
          targetId: placedChild.id,
          x1,
          y1,
          x2,
          y2,
          path,
          tone,
          animated,
          isPillEdge: placedChild.renderKind === "more_pill",
        });
      }
    }

    return placed;
  };

  for (let i = 0; i < renderRoots.length; i++) {
    if (i > 0) cursorY += forestGap;
    const root = renderRoots[i];
    const h = subtreeHeight.get(root.id) ?? NODE_DIMENSIONS[root.renderKind].height;
    place(root, paddingX, cursorY, 0);
    cursorY += h;
  }

  return {
    nodes,
    edges,
    width: maxRight + paddingX,
    height: cursorY + paddingY,
    nodeMap,
  };
}

/**
 * Returns the full ancestry chain `[Project, ..., Target]` for breadcrumb navigation (Q14).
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

/**
 * Collects all `blocked` and `running` leaf/agent nodes for the top quick-jump bar (Q10).
 */
export function collectUrgentNodes(roots: readonly AgentTreeNode[]): AgentTreeNode[] {
  const blocked: AgentTreeNode[] = [];
  const running: AgentTreeNode[] = [];
  const walk = (n: AgentTreeNode) => {
    if (n.kind === "agent" || n.kind === "subagent") {
      if (n.status === "blocked") blocked.push(n);
      else if (n.status === "running") running.push(n);
    }
    for (const c of n.children) walk(c);
  };
  for (const r of roots) walk(r);
  return [...blocked, ...running];
}
