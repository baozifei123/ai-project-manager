import { useStageCamera, StageMap, readStageSetting, saveStageSetting } from "./StageCamera";
import {
  Archive,
  ChevronRight,
  Focus,
  Globe,
  History,
  Minus,
  PanelBottom,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  RotateCcw,
} from "lucide-react";
const ALL = "__panorama__";
const SETTINGS = "ai-pm:agent-tree-panels:v1";
const FOLD_STORAGE_PREFIX = "ai-pm:agent-tree-fold:v1:";
import {
  ArrowLeftRight,
  Bot,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  FolderKanban,
  GitBranch,
  MessageSquare,
  Plus,
  Terminal,
  X,
  Zap,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { copyTextToClipboard } from "../../api";
import {
  archiveTreeNode,
  buildRelayTargetFromTreeNode,
  canArchiveTreeNode,
  focusAgentTreeNode,
  isSyntheticInlineSubagent,
} from "../../lib/agentTreeActions";
import {
  buildLiveZoneForest,
  collectFocusPathIds,
  collectVisibleSubtreeIds,
  computeTreeHeadlineStats,
  findNodeAncestryPath,
  findNodeById,
  layoutScopedStageGraph,
  partitionProjectSessions,
  type StageGraphEdge,
  type StageGraphNode,
} from "../../lib/agentTreeModel";
import { formatRelativeTime } from "../../lib/promptBundle";
import { STAGE_META, type AgentTreeNode, type LifecycleStage } from "../../types";
import { HighlightSnippet } from "../HighlightSnippet";
import {
  EnginePill,
  NodeCommandInspector,
  STATUS_VISUAL,
  type SharedTreeCommandProps,
} from "./AgentTreeCommandPrimitives";

const LIVE_THEATER_ID = "__live_zone__";

const EDGE_COLOR: Record<StageGraphEdge["tone"], string> = {
  blocked: "#f43f5e",
  running: "#10b981",
  failed: "var(--border-strong)",
  live: "var(--accent)",
  idle: "var(--border-strong)",
};

export interface PlanCScopedStageProps extends SharedTreeCommandProps {
  roots: AgentTreeNode[];
  searchQuery: string;
  matchedIds: ReadonlySet<string>;
  autoExpandProjectIds: ReadonlySet<string>;
}

interface DockState {
  nodeId: string;
  tab: "command" | "dispatch";
  focusReply?: boolean;
}

interface ContextMenuState {
  nodeId: string;
  x: number;
  y: number;
}

interface PersistedFoldState {
  collapsed: string[];
  expandedHistoryProjects: string[];
}

function readFoldState(theaterId: string): {
  collapsed: Set<string>;
  expandedHistoryProjects: Set<string>;
} {
  const saved = readStageSetting<PersistedFoldState>(FOLD_STORAGE_PREFIX + theaterId, {
    collapsed: [],
    expandedHistoryProjects: [],
  });
  return {
    collapsed: new Set(Array.isArray(saved.collapsed) ? saved.collapsed : []),
    expandedHistoryProjects: new Set(
      Array.isArray(saved.expandedHistoryProjects) ? saved.expandedHistoryProjects : [],
    ),
  };
}

export function PlanCScopedStage(props: PlanCScopedStageProps) {
  const {
    roots,
    searchQuery,
    matchedIds,
    autoExpandProjectIds,
    projects,
    orcaOnline,
    t3HomeOverride,
    onInspectProject,
    onStartRelay,
    onRefreshTree,
    onToast,
  } = props;

  const liveZoneRoots = useMemo(() => buildLiveZoneForest(roots), [roots]);
  const liveHeadline = useMemo(() => computeTreeHeadlineStats(liveZoneRoots), [liveZoneRoots]);

  const [activeTheaterId, setActiveTheaterId] = useState<string>(() =>
    liveZoneRoots.length > 0 ? LIVE_THEATER_ID : ALL,
  );
  const [panels, setPanels] = useState(() =>
    readStageSetting(SETTINGS, { hidden: false, right: false, width: 420, height: 310 }),
  );
  useEffect(() => {
    saveStageSetting(SETTINGS, panels);
  }, [panels]);

  const effectiveTheaterId =
    activeTheaterId === ALL || roots.some((r) => r.id === activeTheaterId)
      ? activeTheaterId
      : LIVE_THEATER_ID;
  const panorama = effectiveTheaterId === ALL;
  const live = effectiveTheaterId === LIVE_THEATER_ID;
  const allowBoth = panorama || (live && liveZoneRoots.length > 1);

  const [collapsed, setCollapsed] = useState<Set<string>>(
    () => readFoldState(effectiveTheaterId).collapsed,
  );
  const [expandedHistoryProjects, setExpandedHistoryProjects] = useState<Set<string>>(
    () => readFoldState(effectiveTheaterId).expandedHistoryProjects,
  );
  const [history, setHistory] = useState(false);
  const [directions, setDirections] = useState<Record<string, boolean>>({});
  const [historyPopoverOpen, setHistoryPopoverOpen] = useState(false);
  const [dock, setDock] = useState<DockState | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);

  const stageViewportRef = useRef<HTMLDivElement | null>(null);
  const [stageSize, setStageSize] = useState({ width: 900, height: 540 });
  const bilateral = allowBoth && (directions[effectiveTheaterId] ?? panorama);

  // Restore persisted fold/history state when switching theaters
  const loadedTheaterRef = useRef(effectiveTheaterId);
  useEffect(() => {
    loadedTheaterRef.current = effectiveTheaterId;
    const restored = readFoldState(effectiveTheaterId);
    setDock(null);
    setContextMenu(null);
    setHoveredNodeId(null);
    setHistory(false);
    setCollapsed(restored.collapsed);
    setExpandedHistoryProjects(restored.expandedHistoryProjects);
    setHistoryPopoverOpen(false);
  }, [effectiveTheaterId]);

  // Persist per-theater fold & per-project history expansion state
  useEffect(() => {
    if (loadedTheaterRef.current !== effectiveTheaterId) return;
    saveStageSetting(FOLD_STORAGE_PREFIX + effectiveTheaterId, {
      collapsed: [...collapsed],
      expandedHistoryProjects: [...expandedHistoryProjects],
    });
  }, [effectiveTheaterId, collapsed, expandedHistoryProjects]);

  useEffect(() => {
    if (searchQuery.trim()) {
      setDock(null);
      setContextMenu(null);
      setHistoryPopoverOpen(false);
    }
  }, [searchQuery]);

  // Search penetration: if searching and current theater has no hits, jump to first project with hits
  const lastSearchRef = useRef("");
  useEffect(() => {
    const q = searchQuery.trim();
    if (!q || q === lastSearchRef.current || autoExpandProjectIds.size === 0) {
      lastSearchRef.current = q;
      return;
    }
    lastSearchRef.current = q;
    const firstMatchedProj = roots.find((r) => autoExpandProjectIds.has(r.id));
    if (firstMatchedProj) {
      setActiveTheaterId(firstMatchedProj.id);
    }
  }, [searchQuery, autoExpandProjectIds, roots]);

  // Esc closes Context Menu -> Bottom Dock -> History Popover cleanly
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (contextMenu) {
          setContextMenu(null);
        } else if (dock) {
          setDock(null);
        } else if (historyPopoverOpen) {
          setHistoryPopoverOpen(false);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [contextMenu, dock, historyPopoverOpen]);

  // Measure center stage viewport via ResizeObserver for responsive auto-fit (zero wheel hijack)
  useEffect(() => {
    const el = stageViewportRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ width: rect.width, height: rect.height });
      }
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [roots.length > 0]);

  const liveProjects = useMemo(() => {
    const ids = new Set(liveZoneRoots.map((r) => r.id));
    return roots.filter((r) => ids.has(r.id));
  }, [roots, liveZoneRoots]);
  const currentTheaterRoots = useMemo(() => {
    if (panorama) return roots;
    if (live) return history ? liveProjects : liveZoneRoots;
    const proj = roots.find((r) => r.id === effectiveTheaterId);
    return proj ? [proj] : [];
  }, [effectiveTheaterId, liveZoneRoots, liveProjects, roots, history, live, panorama]);

  const currentProjectObj = useMemo(
    () =>
      effectiveTheaterId === LIVE_THEATER_ID
        ? null
        : (roots.find((r) => r.id === effectiveTheaterId) ?? null),
    [effectiveTheaterId, roots],
  );

  const layoutDirection = bilateral ? "bilateral" : "ltr";
  const effectiveCollapsed = useMemo(
    () => (searchQuery.trim() ? new Set<string>() : collapsed),
    [searchQuery, collapsed],
  );
  const base = useMemo(
    () =>
      layoutScopedStageGraph(currentTheaterRoots, {
        includeQuietHistory: history,
        expandedHistoryProjectIds: expandedHistoryProjects,
        matchedIds,
        layoutDirection,
        collapsedIds: effectiveCollapsed,
        keepEmptyProjects: panorama,
      }),
    [
      currentTheaterRoots,
      history,
      expandedHistoryProjects,
      matchedIds,
      layoutDirection,
      effectiveCollapsed,
      panorama,
    ],
  );
  const quiet = useMemo(() => {
    if (!live && !history && expandedHistoryProjects.size === 0) return base.foldedHistory;
    const list = live ? liveProjects : currentTheaterRoots;
    return layoutScopedStageGraph(list, { matchedIds }).foldedHistory;
  }, [live, history, expandedHistoryProjects.size, base, liveProjects, currentTheaterRoots, matchedIds]);
  const view = useStageCamera(base, stageSize, effectiveTheaterId + ":" + layoutDirection);
  const { camera, graph: stageGraph, anchorNode } = view;

  useEffect(() => {
    if (view.dragging) {
      setHoveredNodeId(null);
      setContextMenu(null);
    }
  }, [view.dragging]);

  const toggleProjectHistory = useCallback(
    (projectId: string, anchorId?: string) => {
      anchorNode(anchorId ?? projectId);
      setExpandedHistoryProjects((old) => {
        const next = new Set(old);
        if (next.has(projectId)) {
          next.delete(projectId);
        } else {
          next.add(projectId);
        }
        return next;
      });
      setCollapsed((old) => {
        if (!old.has(projectId)) return old;
        const next = new Set(old);
        next.delete(projectId);
        return next;
      });
    },
    [anchorNode],
  );

  const toggle = useCallback(
    (node: StageGraphNode) => {
      anchorNode(node.id);
      // Pure-history project card: clicking expands/collapses its quiet history directly on canvas
      if (node.data.kind === "project") {
        const hasVisibleChildren = node.data.children.length > 0;
        const onlyQuietChildren =
          hasVisibleChildren &&
          node.historyExpanded &&
          !history &&
          node.totalHistoryCount > 0 &&
          node.data.children.length === node.totalHistoryCount;
        if (!hasVisibleChildren && node.hiddenHistoryCount > 0) {
          setExpandedHistoryProjects((old) => new Set(old).add(node.id));
          setCollapsed((old) => {
            if (!old.has(node.id)) return old;
            const next = new Set(old);
            next.delete(node.id);
            return next;
          });
          return;
        }
        if (onlyQuietChildren && !node.collapsed) {
          setExpandedHistoryProjects((old) => {
            const next = new Set(old);
            next.delete(node.id);
            return next;
          });
          return;
        }
      }
      setCollapsed((old) => {
        const next = new Set(old);
        if (!next.delete(node.id)) next.add(node.id);
        return next;
      });
    },
    [anchorNode, history],
  );

  const isolateBranch = useCallback(
    (node: StageGraphNode) => {
      anchorNode(node.id);
      const siblingIds = stageGraph.nodes
        .filter((n) => n.parentId === node.parentId && n.id !== node.id && n.data.children.length > 0)
        .map((n) => n.id);
      setCollapsed((old) => {
        const next = new Set(old);
        next.delete(node.id);
        for (const sid of siblingIds) next.add(sid);
        return next;
      });
      if (node.data.kind === "project") {
        setHistory(false);
        setExpandedHistoryProjects((old) => {
          const next = new Set<string>();
          if (node.hiddenHistoryCount > 0 || old.has(node.id)) {
            next.add(node.id);
          }
          return next;
        });
      }
    },
    [anchorNode, stageGraph.nodes],
  );

  const applyLevelPreset = useCallback(
    (preset: "projects" | "active" | "all") => {
      setContextMenu(null);
      setHistoryPopoverOpen(false);
      if (preset === "projects") {
        const projIds = currentTheaterRoots
          .filter((r) => r.kind === "project")
          .map((r) => r.id);
        setHistory(false);
        setExpandedHistoryProjects(new Set());
        setCollapsed(new Set(projIds));
        view.fit();
        return;
      }
      if (preset === "active") {
        setHistory(false);
        setExpandedHistoryProjects(new Set());
        setCollapsed(new Set());
        view.fit();
        return;
      }
      setHistory(true);
      setExpandedHistoryProjects(new Set());
      setCollapsed(new Set());
      view.fit();
    },
    [currentTheaterRoots, view],
  );

  const handleCardContextMenu = useCallback(
    (e: React.MouseEvent, nodeId: string) => {
      e.preventDefault();
      e.stopPropagation();
      const rect = stageViewportRef.current?.getBoundingClientRect();
      if (!rect) return;
      const menuW = 212;
      const menuH = 268;
      const x = Math.max(8, Math.min(rect.width - menuW - 8, e.clientX - rect.left));
      const y = Math.max(48, Math.min(rect.height - menuH - 8, e.clientY - rect.top));
      setContextMenu({ nodeId, x, y });
    },
    [],
  );

  const focusPathIds = useMemo(
    () =>
      view.dragging
        ? null
        : collectFocusPathIds(stageGraph.nodes, hoveredNodeId ?? dock?.nodeId ?? null),
    [view.dragging, stageGraph.nodes, hoveredNodeId, dock?.nodeId],
  );
  const right = panels.right;
  const width = Math.min(stageSize.width * 0.58, Math.max(340, panels.width));
  const height = Math.min(stageSize.height * 0.72, Math.max(220, panels.height));
  const resize = useRef({ x: 0, y: 0, width, height });

  const dockNode = useMemo(() => (dock ? findNodeById(roots, dock.nodeId) : null), [roots, dock]);
  const dockAncestry = useMemo(
    () => (dockNode ? findNodeAncestryPath(roots, dockNode.id) : []),
    [roots, dockNode],
  );

  const handleQuickRelay = useCallback(
    async (node: AgentTreeNode) => {
      const target = buildRelayTargetFromTreeNode(node, projects);
      if (target && onStartRelay) {
        onStartRelay(target);
        return;
      }
      const text = `[跨引擎接力] ${node.title}\n目录: ${node.worktreePath ?? node.projectPath ?? "未绑定"}\n摘要: ${node.preview ?? "—"}`;
      try {
        await copyTextToClipboard(text);
        onToast("节点未归属已纳管项目，已复制接力上下文", "info");
      } catch (e) {
        onToast(String(e), "error");
      }
    },
    [projects, onStartRelay, onToast],
  );

  const focus = useCallback(
    (node: AgentTreeNode) =>
      void focusAgentTreeNode(node, { orcaOnline, t3HomeOverride, onInspectProject, onToast }),
    [orcaOnline, t3HomeOverride, onInspectProject, onToast],
  );
  const layer = useMemo(
    () => (
      <>
        <svg
          width={stageGraph.width}
          height={stageGraph.height}
          className="pointer-events-none absolute inset-0 overflow-visible"
        >
          {stageGraph.edges.map((edge) => {
            const inFocusPath =
              focusPathIds !== null &&
              focusPathIds.has(edge.sourceId) &&
              focusPathIds.has(edge.targetId);
            const dimmed = focusPathIds !== null && !inFocusPath;
            const selectedEdge =
              inFocusPath ||
              (dock !== null && (edge.sourceId === dock.nodeId || edge.targetId === dock.nodeId));
            const isActiveTone = edge.tone === "running" || edge.tone === "blocked";
            const strokeColor =
              inFocusPath && edge.tone === "idle" ? "var(--accent)" : EDGE_COLOR[edge.tone];
            return (
              <g key={edge.id} style={{ opacity: dimmed ? 0.16 : 1 }} className="transition-opacity duration-150">
                {(isActiveTone || inFocusPath) && (
                  <path
                    d={edge.path}
                    fill="none"
                    stroke={strokeColor}
                    strokeWidth={inFocusPath ? 5.5 : 6}
                    strokeLinecap="round"
                    strokeOpacity={inFocusPath ? 0.2 : 0.14}
                  />
                )}
                <path
                  d={edge.path}
                  fill="none"
                  stroke={strokeColor}
                  strokeWidth={selectedEdge ? 2.5 : isActiveTone ? 2.1 : 1.5}
                  strokeLinecap="round"
                  strokeOpacity={inFocusPath ? 1 : edge.tone === "idle" ? 0.62 : 0.96}
                />
                <circle
                  cx={edge.x2}
                  cy={edge.y2}
                  r={isActiveTone || inFocusPath ? 3.5 : 2.8}
                  fill={strokeColor}
                />
              </g>
            );
          })}
        </svg>

        {/* Rich Command Node Cards */}
        {stageGraph.nodes.map((sn) => {
          const inFocusPath = focusPathIds === null || focusPathIds.has(sn.id);
          return (
            <div
              key={sn.id}
              onMouseEnter={() => {
                if (!view.dragging) setHoveredNodeId(sn.id);
              }}
              onMouseLeave={() => {
                setHoveredNodeId((cur) => (cur === sn.id ? null : cur));
              }}
              onContextMenu={(e) => handleCardContextMenu(e, sn.id)}
              className={`absolute ${
                view.dragging
                  ? ""
                  : "transition-[transform,opacity] duration-200 ease-out"
              } ${inFocusPath ? "opacity-100" : "opacity-35"}`}
              style={{
                transform: `translate3d(${sn.x}px,${sn.y}px,0)`,
                width: sn.width,
                height: sn.height,
              }}
            >
              <StageRichCard
                node={sn}
                onToggle={toggle}
                searchQuery={searchQuery}
                isSelected={dock?.nodeId === sn.id}
                isFocused={focusPathIds !== null && focusPathIds.has(sn.id) && hoveredNodeId !== null}
                setDock={setDock}
                focus={focus}
                relay={handleQuickRelay}
              />
            </div>
          );
        })}
      </>
    ),
    [
      stageGraph,
      dock,
      searchQuery,
      toggle,
      focus,
      handleQuickRelay,
      focusPathIds,
      hoveredNodeId,
      view.dragging,
      handleCardContextMenu,
    ],
  );
  const sidebar = useMemo(
    () =>
      !panels.hidden && (
        <aside className="flex w-[220px] shrink-0 flex-col border-r border-[var(--border-hairline)] bg-[var(--surface-sidebar)]">
          {/* Pinned Virtual Theater: ⚡ 全部活体编排 */}
          <div className="shrink-0 border-b border-[var(--border-hairline)] p-2">
            <button
              type="button"
              onClick={() => {
                setActiveTheaterId(LIVE_THEATER_ID);
                setHistoryPopoverOpen(false);
              }}
              className={`flex w-full items-start justify-between gap-2 rounded-xl border px-2.5 py-2 text-left transition ${
                effectiveTheaterId === LIVE_THEATER_ID
                  ? "border-[var(--accent-border)] bg-[var(--accent-soft)] shadow-2xs"
                  : "border-[var(--border-hairline)] bg-[var(--surface-panel)] hover:border-[var(--border-strong)]"
              }`}
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-primary)]">
                  <Zap className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                  <span className="truncate">全部活体编排</span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                  <span>{liveHeadline.chainCount} 编排链</span>
                  <span>·</span>
                  <span>{liveZoneRoots.length} 项目</span>
                </div>
              </div>
              <div className="flex shrink-0 flex-col items-end gap-1">
                {liveHeadline.blockedCount > 0 && (
                  <span className="inline-flex items-center gap-0.5 rounded-full bg-[var(--tone-danger-soft)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--tone-danger)]">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--tone-danger)]" />
                    {liveHeadline.blockedCount}
                  </span>
                )}
                {liveHeadline.runningCount > 0 && (
                  <span className="inline-flex items-center gap-0.5 rounded-full bg-[var(--tone-ok-soft)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--tone-ok)]">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--tone-ok)]" />
                    {liveHeadline.runningCount}
                  </span>
                )}
              </div>
            </button>

            <button
              type="button"
              onClick={() => {
                setActiveTheaterId(ALL);
                setHistoryPopoverOpen(false);
              }}
              className={`mt-1.5 flex w-full items-center justify-between gap-2 rounded-xl border px-2.5 py-2 text-left transition ${
                panorama
                  ? "border-[var(--accent-border)] bg-[var(--accent-soft)] shadow-2xs"
                  : "border-[var(--border-hairline)] bg-[var(--surface-panel)] hover:border-[var(--border-strong)]"
              }`}
            >
              <div className="flex min-w-0 items-center gap-1.5 text-[12px] font-semibold text-[var(--text-primary)]">
                <Globe className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                <span className="truncate">全景自由图谱</span>
              </div>
              <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                {roots.length} 项目
              </span>
            </button>
          </div>

          <div className="flex h-7 shrink-0 items-center justify-between px-3 text-[10.5px] font-semibold text-[var(--text-muted)]">
            <span>项目战区</span>
            <button title="收起战区栏" onClick={() => setPanels({ ...panels, hidden: true })}>
              <PanelLeftClose size={15} />
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3">
            {roots.map((proj) => {
              const active = effectiveTheaterId === proj.id;
              const part = partitionProjectSessions(proj);
              const hasSearchHit =
                searchQuery.trim().length > 0 &&
                (autoExpandProjectIds.has(proj.id) || matchedIds.has(proj.id));
              const stageMeta =
                proj.projectStage && proj.projectStage in STAGE_META
                  ? STAGE_META[proj.projectStage as LifecycleStage]
                  : null;

              return (
                <button
                  key={proj.id}
                  type="button"
                  onClick={() => {
                    setActiveTheaterId(proj.id);
                    setHistoryPopoverOpen(false);
                  }}
                  className={`mb-0.5 flex w-full items-start justify-between gap-1.5 rounded-lg border px-2 py-2 text-left transition ${
                    active
                      ? "border-[var(--accent-border)] bg-[var(--row-selected)]"
                      : hasSearchHit
                        ? "border-[var(--accent-border)]/60 bg-[var(--accent-soft)]/35 hover:bg-[var(--row-hover)]"
                        : "border-transparent hover:bg-[var(--row-hover)]"
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      {stageMeta ? (
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${stageMeta.dotClass}`}
                        />
                      ) : (
                        <FolderKanban className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                      )}
                      <span className="truncate text-[12px] font-medium text-[var(--text-primary)]">
                        {searchQuery.trim() ? (
                          <HighlightSnippet text={proj.title} query={searchQuery} />
                        ) : (
                          proj.title
                        )}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                      <span>{part.totalFeatured} 舞台</span>
                      {part.totalQuietHistory > 0 && <span>· {part.totalQuietHistory} 历史</span>}
                      {hasSearchHit && (
                        <span className="rounded bg-[var(--accent-soft)] px-1 font-medium text-[var(--accent)]">
                          命中
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1 pt-0.5">
                    {proj.descendantBlocked > 0 && (
                      <span className="inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-[var(--tone-danger-soft)] px-1 font-mono text-[10px] font-semibold text-[var(--tone-danger)]">
                        {proj.descendantBlocked}
                      </span>
                    )}
                    {proj.descendantRunning > 0 && (
                      <span className="inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-[var(--tone-ok-soft)] px-1 font-mono text-[10px] font-semibold text-[var(--tone-ok)]">
                        {proj.descendantRunning}
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </aside>
      ),
    [
      panels,
      liveHeadline,
      liveZoneRoots,
      effectiveTheaterId,
      panorama,
      roots,
      searchQuery,
      autoExpandProjectIds,
      matchedIds,
    ],
  );
  if (roots.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
        <Zap className="h-6 w-6 text-[var(--text-muted)]/55" />
        <div className="text-sm font-medium text-[var(--text-primary)]">
          当前筛选条件下暂无战区拓扑
        </div>
        <p className="max-w-sm text-xs text-[var(--text-muted)]">
          请放宽上方时间窗口或清空搜索关键词后查看焦点编排舞台。
        </p>
      </div>
    );
  }

  return (
    <div
      className="flex h-full min-h-0 overflow-hidden bg-[var(--surface-base)]"
      data-testid="agent-tree-plan-c"
    >
      {/* Left 220px Theater Pulse Navigation */}
      {sidebar}
      {/* Center Single-Theater Adaptive Stage */}
      <div
        ref={stageViewportRef}
        className="agent-tree-grid relative min-w-0 flex-1 overflow-hidden"
      >
        <div className="pointer-events-none absolute inset-x-3 top-2 z-10 flex items-start justify-between gap-2 text-[11px]">
          <div className="pointer-events-auto flex min-w-0 items-center gap-2 rounded-lg bg-[var(--surface-panel)] px-2 py-1.5 shadow-sm">
            {panels.hidden && (
              <button
                title="展开战区栏"
                className="shrink-0"
                onClick={() => setPanels({ ...panels, hidden: false })}
              >
                <PanelLeftOpen size={16} />
              </button>
            )}
            <span className="truncate font-semibold">
              {panorama ? "全景自由图谱" : live ? "全部活体编排" : currentProjectObj?.title} ·{" "}
              {stageGraph.nodes.length}
            </span>
            {currentProjectObj?.projectId && onInspectProject && (
              <button
                className="whitespace-nowrap text-[var(--accent)]"
                onClick={() => onInspectProject(currentProjectObj.projectId!)}
              >
                项目详情
              </button>
            )}
          </div>
          <div className="pointer-events-auto flex max-w-[85%] flex-wrap items-center justify-end gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-1 shadow-sm [&_button]:rounded [&_button]:px-1.5 [&_button]:py-0.5 [&_button:hover]:bg-[var(--accent-soft)]">
            {currentTheaterRoots.some((r) => r.kind === "project") && (
              <div className="mr-0.5 flex items-center rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5">
                <button
                  type="button"
                  title="全部收起，仅保留项目节点"
                  onClick={() => applyLevelPreset("projects")}
                  className={
                    !history &&
                    expandedHistoryProjects.size === 0 &&
                    currentTheaterRoots.length > 0 &&
                    currentTheaterRoots.every((r) => collapsed.has(r.id))
                      ? "bg-[var(--accent-soft)] font-medium text-[var(--accent)]"
                      : "text-[var(--text-secondary)]"
                  }
                >
                  仅项目
                </button>
                <button
                  type="button"
                  title="仅展开活跃编排，纯历史项目默认收拢"
                  onClick={() => applyLevelPreset("active")}
                  className={
                    !history && expandedHistoryProjects.size === 0 && collapsed.size === 0
                      ? "bg-[var(--accent-soft)] font-medium text-[var(--accent)]"
                      : "text-[var(--text-secondary)]"
                  }
                >
                  活跃
                </button>
                <button
                  type="button"
                  title="全部展开含所有历史会话"
                  onClick={() => applyLevelPreset("all")}
                  className={
                    history && collapsed.size === 0
                      ? "bg-[var(--accent-soft)] font-medium text-[var(--accent)]"
                      : "text-[var(--text-secondary)]"
                  }
                >
                  全展
                </button>
              </div>
            )}
            {quiet.length > 0 && (
              <>
                <button
                  className="flex items-center"
                  onClick={() => setHistoryPopoverOpen(!historyPopoverOpen)}
                >
                  静止历史 {quiet.length}
                  {historyPopoverOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                </button>
                <button
                  onClick={() => {
                    setHistory(!history);
                    setHistoryPopoverOpen(false);
                    view.fit();
                  }}
                >
                  {history ? "收纳历史" : "铺开历史"}
                </button>
              </>
            )}
            {allowBoth && (
              <button
                onClick={() => setDirections({ ...directions, [effectiveTheaterId]: !bilateral })}
              >
                {bilateral ? "切至单向" : "切至双侧"}
              </button>
            )}
            {view.hasOffsets && <button onClick={view.reset}>重置排版</button>}
            <button title="缩小" onClick={() => view.zoom(1 / 1.2)}>
              −
            </button>
            <button
              title="原始尺寸"
              className="font-mono"
              onClick={() => view.zoom(1 / camera.scale)}
            >
              {Math.round(camera.scale * 100)}%
            </button>
            <button title="放大" onClick={() => view.zoom(1.2)}>
              +
            </button>
            <button onClick={view.fit}>适配一屏</button>
          </div>
        </div>
        {/* Folded Quiet History Corner Drawer/Popover */}
        {historyPopoverOpen && quiet.length > 0 && (
          <div className="pm-popover absolute top-11 right-3.5 z-20 flex max-h-[60%] w-[340px] flex-col overflow-hidden rounded-xl">
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-3 py-2 text-[11.5px] font-semibold text-[var(--text-primary)]">
              <span>静止已完成会话（{quiet.length}）</span>
              <button
                type="button"
                onClick={() => setHistoryPopoverOpen(false)}
                className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="divide-y divide-[var(--border-hairline)]/65 overflow-y-auto">
              {quiet.map((item) => (
                <div
                  key={item.id}
                  onClick={() => {
                    setDock({ nodeId: item.id, tab: "command" });
                    setHistoryPopoverOpen(false);
                  }}
                  className="flex cursor-pointer items-center justify-between gap-2 px-3 py-2 transition hover:bg-[var(--row-hover)]"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <EnginePill engine={item.engine} subEngine={item.subEngine} compact />
                      <span className="font-mono text-[10px] text-[var(--text-muted)]">
                        {item.updatedTs > 0 ? formatRelativeTime(item.updatedTs) : ""}
                      </span>
                    </div>
                    <div className="mt-1 truncate text-[12px] font-medium text-[var(--text-primary)]">
                      {item.title}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void focusAgentTreeNode(item, {
                        orcaOnline,
                        t3HomeOverride,
                        onInspectProject,
                        onToast,
                      });
                    }}
                    className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 text-[10.5px] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                  >
                    <ExternalLink className="h-2.5 w-2.5" />
                    聚焦
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Only this canvas owns the wheel listener */}
        {stageGraph.nodes.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2.5 px-6 text-center">
            <Zap className="h-6 w-6 text-[var(--text-muted)]/55" />
            <div className="text-sm font-medium text-[var(--text-primary)]">
              {effectiveTheaterId === LIVE_THEATER_ID
                ? "当前暂无运行中代理或活跃编排链"
                : "该项目战区当前仅含静止历史会话"}
            </div>
            <p className="max-w-sm text-xs text-[var(--text-muted)]">
              {quiet.length > 0
                ? `该项目下有 ${quiet.length} 条已完成历史会话已安静收纳在右上角胶囊，点击即可浏览。`
                : "可从左侧切入任意项目战区，或放宽顶部时间范围。"}
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {live && roots.length > 0 && (
                <button
                  type="button"
                  onClick={() => setActiveTheaterId(ALL)}
                  className="rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-1.5 text-xs font-medium text-[var(--accent)]"
                >
                  查看全景自由图谱（{roots.length} 项目）
                </button>
              )}
              {quiet.length > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setHistory(true);
                      setHistoryPopoverOpen(false);
                      view.fit();
                    }}
                    className="rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-1.5 text-xs font-medium text-[var(--accent)]"
                  >
                    铺开 {quiet.length} 条历史到画布
                  </button>
                  <button
                    type="button"
                    onClick={() => setHistoryPopoverOpen(true)}
                    className="rounded-lg border border-[var(--border-strong)] bg-[var(--surface-panel)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)]"
                  >
                    列表速览
                  </button>
                </>
              )}
            </div>
          </div>
        ) : (
          <div
            {...view.bindings}
            className="h-full w-full cursor-grab touch-none select-none overflow-hidden active:cursor-grabbing"
            onPointerDownCapture={() => {
              if (contextMenu) setContextMenu(null);
            }}
            onClick={(e) => {
              if (contextMenu) setContextMenu(null);
              if (!(e.target as Element).closest("[data-stage-card]")) setDock(null);
            }}
            onDoubleClick={view.fit}
          >
            <div
              className="relative origin-top-left will-change-transform"
              style={{
                width: stageGraph.width,
                height: stageGraph.height,
                transform: `translate3d(${camera.x}px,${camera.y}px,0) scale(${camera.scale})`,
              }}
            >
              {layer}
            </div>
          </div>
        )}

        {stageGraph.nodes.length > 0 && (stageGraph.nodes.length >= 4 || view.manual) && (
          <StageMap
            graph={stageGraph}
            camera={camera}
            size={stageSize}
            selected={dock?.nodeId}
            onMove={view.setManual}
          />
        )}

        {/* Right-Click Quick Context Menu */}
        {contextMenu &&
          (() => {
            const targetSn = stageGraph.nodes.find((n) => n.id === contextMenu.nodeId);
            if (!targetSn || targetSn.side === "center") return null;
            const node = targetSn.data;
            const isSess = node.kind === "agent" || node.kind === "subagent";
            const canFold =
              node.children.length > 0 ||
              (node.kind === "project" && targetSn.hiddenHistoryCount > 0);
            const subtreeIds = collectVisibleSubtreeIds(stageGraph.nodes, targetSn.id);
            const hasBranchOffset = view.hasBranchOffsets(subtreeIds);
            const hasSiblingsToCollapse = stageGraph.nodes.some(
              (n) =>
                n.parentId === targetSn.parentId &&
                n.id !== targetSn.id &&
                n.data.children.length > 0,
            );
            const canToggleProjHistory =
              node.kind === "project" && targetSn.totalHistoryCount > 0 && !history;
            const archivable = isSess && canArchiveTreeNode(node);

            return (
              <div
                data-testid="agent-tree-context-menu"
                style={{ left: contextMenu.x, top: contextMenu.y }}
                onClick={(e) => e.stopPropagation()}
                onContextMenu={(e) => e.preventDefault()}
                className="pm-popover absolute z-30 w-[212px] overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--surface-panel)] py-1 text-[12px] text-[var(--text-primary)] shadow-[var(--shadow-popover)]"
              >
                <div className="truncate border-b border-[var(--border-hairline)] px-3 py-1.5 text-[10.5px] font-semibold text-[var(--text-muted)]">
                  {node.title}
                </div>
                {canFold && (
                  <button
                    type="button"
                    onClick={() => {
                      toggle(targetSn);
                      setContextMenu(null);
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition hover:bg-[var(--row-hover)]"
                  >
                    {targetSn.collapsed || (node.children.length === 0 && targetSn.hiddenHistoryCount > 0) ? (
                      <>
                        <ChevronRight className="h-3.5 w-3.5 text-[var(--accent)]" />
                        <span>展开下属会话</span>
                      </>
                    ) : (
                      <>
                        <Minus className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                        <span>折叠下属子树</span>
                      </>
                    )}
                  </button>
                )}
                {hasSiblingsToCollapse && (
                  <button
                    type="button"
                    onClick={() => {
                      isolateBranch(targetSn);
                      setContextMenu(null);
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition hover:bg-[var(--row-hover)]"
                  >
                    <Focus className="h-3.5 w-3.5 text-[var(--accent)]" />
                    <span>仅展开此分支</span>
                  </button>
                )}
                {canToggleProjHistory && (
                  <button
                    type="button"
                    onClick={() => {
                      toggleProjectHistory(node.id, targetSn.id);
                      setContextMenu(null);
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition hover:bg-[var(--row-hover)]"
                  >
                    <History className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    <span>
                      {targetSn.historyExpanded
                        ? "隐藏该项目历史"
                        : `展开该项目历史 (+${targetSn.hiddenHistoryCount})`}
                    </span>
                  </button>
                )}
                <div className="my-1 border-t border-[var(--border-hairline)]" />
                <button
                  type="button"
                  onClick={() => {
                    focus(node);
                    setContextMenu(null);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition hover:bg-[var(--row-hover)]"
                >
                  <ExternalLink className="h-3.5 w-3.5 text-[var(--accent)]" />
                  <span>{node.kind === "project" ? "打开项目详情" : "聚焦原宿主窗口"}</span>
                </button>
                {isSess && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setDock({ nodeId: node.id, tab: "dispatch" });
                        setContextMenu(null);
                      }}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition hover:bg-[var(--row-hover)]"
                    >
                      <Plus className="h-3.5 w-3.5 text-[var(--accent)]" />
                      <span>派发子任务</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        void handleQuickRelay(node);
                        setContextMenu(null);
                      }}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition hover:bg-[var(--row-hover)]"
                    >
                      <ArrowLeftRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                      <span>跨引擎接力</span>
                    </button>
                  </>
                )}
                {archivable && (
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null);
                      void archiveTreeNode(node, onToast, () => onRefreshTree(true));
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[var(--tone-warn)] transition hover:bg-[var(--tone-warn-soft)]"
                  >
                    <Archive className="h-3.5 w-3.5" />
                    <span>归档会话</span>
                  </button>
                )}
                {hasBranchOffset && (
                  <>
                    <div className="my-1 border-t border-[var(--border-hairline)]" />
                    <button
                      type="button"
                      onClick={() => {
                        view.resetBranch(subtreeIds);
                        setContextMenu(null);
                      }}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[var(--text-secondary)] transition hover:bg-[var(--row-hover)]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>重置此分支位置</span>
                    </button>
                  </>
                )}
              </div>
            );
          })()}
        {/* Bottom Non-Intrusive Floating Command Dock (Never shifts or squeezes topology) */}
        {dockNode && (
          <div
            data-testid="agent-tree-plan-c-dock"
            style={right ? { width, top: 48 } : { height, left: 12 }}
            className="absolute right-3 bottom-3 z-20 flex flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--surface-panel)] shadow-[var(--shadow-popover)]"
          >
            <div
              className={`absolute z-10 flex touch-none items-center justify-center ${right ? "inset-y-0 left-0 w-2 cursor-ew-resize" : "inset-x-0 top-0 h-2 cursor-ns-resize"}`}
              onPointerDown={(e) => {
                resize.current = { x: e.clientX, y: e.clientY, width, height };
                e.currentTarget.setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => {
                if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
                const d = resize.current;
                setPanels({
                  ...panels,
                  ...(right
                    ? {
                        width: Math.min(
                          stageSize.width * 0.58,
                          Math.max(340, d.width + d.x - e.clientX),
                        ),
                      }
                    : {
                        height: Math.min(
                          stageSize.height * 0.72,
                          Math.max(220, d.height + d.y - e.clientY),
                        ),
                      }),
                });
              }}
            >
              <span
                className={`rounded bg-[var(--border-strong)] ${right ? "h-12 w-1" : "h-1 w-12"}`}
              />
            </div>
            <NodeCommandInspector
              {...props}
              node={dockNode}
              ancestry={dockAncestry}
              mode="dock"
              dockToggle={
                <button
                  className="p-1"
                  title={right ? "切至底部浮层" : "切至右侧抽屉"}
                  onClick={() => setPanels({ ...panels, right: !right })}
                >
                  {right ? <PanelBottom size={16} /> : <PanelRight size={16} />}
                </button>
              }
              initialTab={dock?.tab ?? "command"}
              autoFocusReply={Boolean(dock?.focusReply)}
              onSelectNode={(id) => setDock({ nodeId: id, tab: "command" })}
              onClose={() => setDock(null)}
            />
          </div>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// Rich Command Card with Persistent Micro-Actions & Outer Spawn Anchor
// ============================================================================

const StageRichCard = memo(function StageRichCard({
  node,
  onToggle,
  searchQuery,
  isSelected,
  isFocused,
  setDock,
  focus,
  relay,
}: {
  node: StageGraphNode;
  onToggle: (node: StageGraphNode) => void;
  searchQuery: string;
  isSelected: boolean;
  isFocused: boolean;
  setDock: (state: DockState) => void;
  focus: (node: AgentTreeNode) => void;
  relay: (node: AgentTreeNode) => void;
}) {
  const { data, side, collapsed, isMatched, hiddenHistoryCount, totalHistoryCount } = node;
  // Delay single-click briefly so double-click can focus native host / project detail cleanly.
  const pending = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(pending.current), []);

  const isSession = data.kind === "agent" || data.kind === "subagent";
  const isPureHistoryCollapsed =
    data.kind === "project" && data.children.length === 0 && hiddenHistoryCount > 0;
  const canToggleChildren = data.children.length > 0 || isPureHistoryCollapsed;
  const isEffectivelyCollapsed = collapsed || isPureHistoryCollapsed;
  const collapsedCount = isPureHistoryCollapsed ? hiddenHistoryCount : data.children.length;

  const onCardClick = () => {
    window.clearTimeout(pending.current);
    pending.current = window.setTimeout(() => {
      if (!isSession && canToggleChildren) {
        onToggle(node);
      } else {
        setDock({ nodeId: data.id, tab: "command" });
      }
    }, 200);
  };
  const onReply = () => setDock({ nodeId: data.id, tab: "command", focusReply: true });
  const onDispatch = () => setDock({ nodeId: data.id, tab: "dispatch" });
  const onFocus = () => focus(data);
  const onRelay = () => void relay(data);

  if (side === "center")
    return (
      <div
        data-stage-card={data.id}
        onClick={() => {
          if (data.children.length > 0) onToggle(node);
        }}
        title="点击展开/收起全部项目分支"
        className="absolute inset-0 flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-[var(--accent-border)] bg-[var(--surface-panel)] text-xs font-semibold text-[var(--accent)] shadow-md transition hover:border-[var(--accent)]"
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <Globe size={16} />
        <span>AI 总控台</span>
        {data.children.length > 0 && (
          <span className="rounded-full bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px]">
            {collapsed ? `+${data.children.length}` : `−`}
          </span>
        )}
      </div>
    );

  const st = STATUS_VISUAL[data.status] ?? STATUS_VISUAL.idle;
  const isInlineSub = isSyntheticInlineSubagent(data);
  const hasBlocked = data.status === "blocked" || data.descendantBlocked > 0;
  const hasRunning = data.status === "running" || data.descendantRunning > 0;
  const hasLive = data.status === "live" || data.unread || data.descendantUnread > 0;
  // Never dye ancestor/parent cards from historical descendant failures — mark only self-failed nodes calmly.
  const isSelfFailed = data.status === "failed";

  // High-signal semantic state card surfaces + 3px left accent strip
  // Red is reserved exclusively for active `blocked` nodes needing immediate human intervention.
  const surfaceCls = hasBlocked
    ? "agent-card-blocked"
    : hasRunning
      ? "agent-card-running"
      : hasLive
        ? "agent-card-live"
        : isSelfFailed
          ? "agent-card-failed"
          : "agent-card-idle";

  const accentBarColor = hasBlocked
    ? "bg-rose-500"
    : hasRunning
      ? "bg-emerald-500"
      : hasLive
        ? "bg-[var(--accent)]"
        : isSelfFailed
          ? "bg-amber-500/80"
          : "bg-transparent";

  const selectedRing =
    isSelected || isMatched
      ? "border-[var(--accent)] ring-2 ring-[var(--accent-soft)]"
      : isFocused
        ? "border-[var(--accent-border)]"
        : "";

  const foldKnobTitle = isPureHistoryCollapsed
    ? `点击展开该项目的 ${hiddenHistoryCount} 条历史会话`
    : isEffectivelyCollapsed
      ? `展开 ${collapsedCount} 个下属节点`
      : "折叠下属子树";

  const foldKnob = canToggleChildren && (
    <button
      type="button"
      aria-expanded={!isEffectivelyCollapsed}
      title={foldKnobTitle}
      onClick={(e) => {
        e.stopPropagation();
        onToggle(node);
      }}
      className={`relative flex h-6 min-w-6 items-center justify-center rounded-full border px-1.5 font-mono text-[10.5px] font-semibold shadow-[var(--shadow-card)] transition hover:scale-110 ${
        isEffectivelyCollapsed
          ? hasBlocked
            ? "border-rose-500/60 bg-rose-500 text-white"
            : hasRunning
              ? "border-emerald-500/60 bg-emerald-500 text-white"
              : "border-[var(--accent-border)] bg-[var(--accent-solid)] text-[var(--accent-solid-fg)]"
          : "border-[var(--border-strong)] bg-[var(--surface-panel)] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
      }`}
    >
      {isEffectivelyCollapsed ? `+${collapsedCount}` : <Minus className="h-3 w-3" />}
      {isEffectivelyCollapsed && (hasBlocked || hasRunning) && (
        <span
          className={`pointer-events-none absolute -top-0.5 -right-0.5 h-2 w-2 animate-pulse rounded-full ring-2 ring-[var(--surface-panel)] ${
            hasBlocked ? "bg-rose-400" : "bg-emerald-400"
          }`}
        />
      )}
    </button>
  );

  return (
    <div
      data-stage-card={data.id}
      onClick={onCardClick}
      onDoubleClick={(e) => {
        e.stopPropagation();
        window.clearTimeout(pending.current);
        onFocus();
      }}
      title={
        isSession
          ? "拖动整棵子树 · Alt 拖动单卡 · 单击展开指挥浮层 · 双击直接跳转原宿主 · 右键更多操作"
          : "单击展开/折叠下属会话 · 双击打开项目 · 拖动整棵子树 · 右键更多操作"
      }
      style={{ contain: "layout style" }}
      className={`agent-tree-card group absolute inset-0 flex cursor-grab active:cursor-grabbing flex-col justify-between overflow-visible rounded-xl border px-3.5 py-2 transition-shadow hover:shadow-[var(--shadow-card-hover)] ${surfaceCls} ${selectedRing}`}
    >
      {(hasBlocked || hasRunning || isSelfFailed || hasLive) && (
        <span
          className={`pointer-events-none absolute top-2 bottom-2 left-[3px] w-[3px] rounded-full ${accentBarColor}`}
        />
      )}
      {/* Top identity strip */}
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          {data.kind === "project" && (
            <>
              <FolderKanban className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
              <span className="truncate text-[10px] font-medium text-[var(--text-muted)]">
                项目战区
              </span>
            </>
          )}
          {data.kind === "worktree" && (
            <>
              {data.botName ? (
                <Bot className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
              ) : (
                <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              )}
              <span className="truncate text-[10px] font-medium text-[var(--text-muted)]">
                {data.botName ? "Bot 工作区" : data.isMainWorktree ? "主工作区" : "Worktree"}
              </span>
            </>
          )}
          {isSession && (
            <>
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${st.dot} ${
                  st.pulse ? "animate-pulse" : ""
                }`}
              />
              <EnginePill engine={data.engine} subEngine={data.subEngine} compact />
              {isSelfFailed && (
                <span className="shrink-0 rounded border border-amber-500/35 bg-amber-500/10 px-1 py-0.5 text-[9.5px] font-medium text-amber-600 dark:text-amber-400">
                  异常
                </span>
              )}
              {data.roleLabel && (
                <span className="max-w-[82px] truncate rounded bg-[var(--surface-subtle)] px-1 py-0.5 text-[9.5px] text-[var(--text-secondary)]">
                  {data.roleLabel}
                </span>
              )}
            </>
          )}
        </div>

        <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
          {data.updatedTs > 0 ? formatRelativeTime(data.updatedTs) : ""}
        </span>
      </div>

      {/* Full 2-line title + toolName / excerpt */}
      <div className="my-0.5 min-w-0 flex-1">
        <div className="line-clamp-2 text-[12px] leading-[1.3] font-semibold text-[var(--text-primary)]">
          {searchQuery.trim() ? (
            <HighlightSnippet text={data.title} query={searchQuery} />
          ) : (
            data.title
          )}
        </div>
        {isSession && data.toolName ? (
          <div className="mt-1 inline-flex max-w-full items-center gap-1 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--accent)]">
            <Terminal className="h-2.5 w-2.5 shrink-0" />
            <span className="truncate">{data.toolName}</span>
          </div>
        ) : isSession && data.preview ? (
          <div className="mt-0.5 truncate text-[10.5px] text-[var(--text-muted)]">
            {data.preview}
          </div>
        ) : null}
      </div>

      {/* Persistent micro-action bar (always visible) */}
      {isSession ? (
        <div className="flex items-center justify-between gap-1 border-t border-[var(--border-hairline)]/65 pt-1">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onFocus();
              }}
              className="inline-flex h-5 items-center gap-0.5 rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 text-[10px] font-medium text-[var(--accent)] transition hover:bg-[var(--accent-soft-hover)]"
            >
              <ExternalLink className="h-2.5 w-2.5" />
              聚焦
            </button>
            {!isInlineSub && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onReply();
                }}
                className="inline-flex h-5 items-center gap-0.5 rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 text-[10px] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                <MessageSquare className="h-2.5 w-2.5" />
                回复
              </button>
            )}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onRelay();
              }}
              className="inline-flex h-5 items-center gap-0.5 rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 text-[10px] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              <ArrowLeftRight className="h-2.5 w-2.5" />
              接力
            </button>
          </div>
          {data.children.length > 0 && (
            <span className="font-mono text-[10px] text-[var(--text-muted)]">
              {collapsed ? `已收起 ${data.children.length}` : `${data.children.length} 子节点`}
            </span>
          )}
        </div>
      ) : (
        <div className="flex items-center justify-between gap-1.5 text-[10px] text-[var(--text-muted)]">
          <span className="truncate">
            {isPureHistoryCollapsed
              ? `${hiddenHistoryCount} 条历史 · 点卡展开`
              : hiddenHistoryCount > 0
                ? `${data.children.length} 展示 · +${hiddenHistoryCount} 历史`
                : totalHistoryCount > 0 && node.historyExpanded
                  ? `${data.children.length} 会话 · 点卡收起`
                  : `${data.descendantTotal} 会话`}
          </span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onFocus();
            }}
            className="shrink-0 text-[var(--accent)] hover:underline"
          >
            打开
          </button>
        </div>
      )}

      {/* Mindmap Outer-Edge Controls: Fold/Unfold Knob + Subtask '+' Dispatch Handle */}
      {isSession ? (
        <div
          style={side === "left" ? { left: -13 } : { right: -13 }}
          className="absolute top-1/2 z-10 flex -translate-y-1/2 flex-col items-center gap-1"
        >
          {foldKnob}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onDispatch();
            }}
            title="从该节点派发子任务 / 扩展编排链路 (+ 派发槽位)"
            aria-label="派发子任务"
            className="flex h-6 w-6 items-center justify-center rounded-full border border-[var(--accent-border)] bg-[var(--surface-panel)] text-[var(--accent)] shadow-[var(--shadow-card)] transition hover:scale-110 hover:bg-[var(--accent-solid)] hover:text-[var(--accent-solid-fg)]"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : (
        foldKnob && (
          <div
            style={side === "left" ? { left: -13 } : { right: -13 }}
            className="absolute top-1/2 z-10 -translate-y-1/2"
          >
            {foldKnob}
          </div>
        )
      )}
    </div>
  );
});
