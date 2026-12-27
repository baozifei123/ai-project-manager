import {
  AlertCircle,
  Bot,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  FolderKanban,
  GitBranch,
  Loader2,
  Maximize2,
  Minus,
  Plus,
  RefreshCw,
  Terminal,
  WifiOff,
  Zap,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { api } from "../../api";
import { ENGINE_DOT_CLASS, engineShortTag } from "../../lib/aiEngine";
import {
  buildRenderForest,
  collectUrgentNodes,
  computeAutoCollapsedProjects,
  filterAgentTreeRoots,
  findNodeAncestryPath,
  layoutAgentTreeForest,
  type EdgeTone,
  type LayoutTreeNode,
} from "../../lib/agentTreeLayout";
import { formatRelativeTime } from "../../lib/promptBundle";
import { formatTokenCount } from "../../lib/tokenHeatmap";
import {
  STAGE_META,
  type AgentTreeNode,
  type AgentTreeSnapshot,
  type AiEngine,
  type LifecycleStage,
  type ProjectView,
} from "../../types";
import type { CrossEngineRelayTarget } from "../CrossEngineRelayModal";
import type { SessionProgressTarget } from "../SessionToProgressModal";
import { AgentTreeDetailDrawer } from "./AgentTreeDetailDrawer";

export type TreeWindowPreset = 24 | 168 | null;

const WINDOW_OPTIONS: { label: string; value: TreeWindowPreset }[] = [
  { label: "24h 态势", value: 24 },
  { label: "近 7 天", value: 168 },
  { label: "全部未归档", value: null },
];

const EDGE_STROKE: Record<EdgeTone, string> = {
  blocked: "var(--tone-danger)",
  running: "var(--tone-ok)",
  failed: "var(--tone-danger)",
  live: "var(--accent)",
  idle: "var(--border-strong)",
};

export interface AgentTreeCanvasProps {
  projects: ProjectView[];
  engineFilter: "all" | AiEngine;
  searchQuery: string;
  initialFocusProjectId?: string | null;
  t3HomeOverride?: string | null;
  refreshTrigger?: number;
  onInspectProject?: (projectId: string) => void;
  onRecordSessionProgress?: (target: SessionProgressTarget) => void;
  onStartRelay?: (target: CrossEngineRelayTarget) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

export function AgentTreeCanvas({
  projects,
  engineFilter,
  searchQuery,
  initialFocusProjectId = null,
  t3HomeOverride,
  refreshTrigger = 0,
  onInspectProject,
  onRecordSessionProgress,
  onStartRelay,
  onToast,
}: AgentTreeCanvasProps) {
  const [windowHours, setWindowHours] = useState<TreeWindowPreset>(24);
  const [snapshot, setSnapshot] = useState<AgentTreeSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [focusProjectId, setFocusProjectId] = useState<string | null>(initialFocusProjectId);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const [expandedMoreIds, setExpandedMoreIds] = useState<Set<string>>(() => new Set());

  // Pan & zoom viewport state
  const [transform, setTransform] = useState({ x: 24, y: 24, scale: 1 });
  const [isPanning, setIsPanning] = useState(false);
  const panStartRef = useRef<{ x: number; y: number; origX: number; origY: number } | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const autoFittedKeyRef = useRef<string>("");

  useEffect(() => {
    setFocusProjectId(initialFocusProjectId ?? null);
  }, [initialFocusProjectId]);

  const fetchSnapshot = useCallback(
    async (force = false) => {
      if (force) setRefreshing(true);
      else if (!snapshot) setLoading(true);
      setError(null);
      try {
        const res = await api.getAgentTreeSnapshot(windowHours, force);
        setSnapshot(res);
        setCollapsedIds((prev) => {
          if (prev.size > 0) return prev;
          return computeAutoCollapsedProjects(res.roots);
        });
      } catch (e) {
        setError(String(e));
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [windowHours],
  );

  useEffect(() => {
    void fetchSnapshot(false);
  }, [fetchSnapshot, refreshTrigger]);

  // Periodic 60s heartbeat aligned with UnifiedRadarTab
  useEffect(() => {
    const timer = window.setInterval(() => {
      void fetchSnapshot(false);
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [fetchSnapshot]);

  // Filter forest according to unified top bar filters + project focus pill
  const filtered = useMemo(() => {
    if (!snapshot) return { roots: [] as AgentTreeNode[], matchedIds: new Set<string>() };
    return filterAgentTreeRoots(snapshot.roots, {
      engineFilter,
      focusProjectId,
      query: searchQuery,
    });
  }, [snapshot, engineFilter, focusProjectId, searchQuery]);

  // Build render tree & deterministic horizontal coordinates
  const renderRoots = useMemo(
    () => buildRenderForest(filtered.roots, collapsedIds, expandedMoreIds, filtered.matchedIds),
    [filtered.roots, collapsedIds, expandedMoreIds, filtered.matchedIds],
  );

  const layout = useMemo(() => layoutAgentTreeForest(renderRoots), [renderRoots]);

  const urgentNodes = useMemo(() => collectUrgentNodes(filtered.roots), [filtered.roots]);

  const selectedAncestry = useMemo(() => {
    if (!selectedNodeId) return [];
    return findNodeAncestryPath(filtered.roots, selectedNodeId);
  }, [filtered.roots, selectedNodeId]);

  const selectedNode =
    selectedAncestry.length > 0 ? selectedAncestry[selectedAncestry.length - 1] : null;

  // Smooth Fit View
  const fitView = useCallback(() => {
    const el = viewportRef.current;
    if (!el || layout.nodes.length === 0) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const scaleX = (rect.width - 48) / Math.max(layout.width, 1);
    const scaleY = (rect.height - 48) / Math.max(layout.height, 1);
    const nextScale = Math.min(1, Math.max(0.42, Math.min(scaleX, scaleY)));
    const nextX = Math.max(24, (rect.width - layout.width * nextScale) / 2);
    const nextY = Math.max(24, (rect.height - layout.height * nextScale) / 2);
    setTransform({ x: nextX, y: nextY, scale: nextScale });
  }, [layout.width, layout.height, layout.nodes.length]);

  // Auto-fit once when switching window or focusing a different project
  useEffect(() => {
    if (layout.nodes.length === 0) return;
    const fitKey = `${windowHours ?? "all"}:${focusProjectId ?? "all"}:${engineFilter}`;
    if (autoFittedKeyRef.current !== fitKey) {
      autoFittedKeyRef.current = fitKey;
      const raf = window.requestAnimationFrame(() => fitView());
      return () => window.cancelAnimationFrame(raf);
    }
  }, [windowHours, focusProjectId, engineFilter, layout.nodes.length, fitView]);

  // Center camera on a specific node (expanding its ancestors if folded)
  const panToNode = useCallback(
    (targetId: string) => {
      const ancestry = findNodeAncestryPath(filtered.roots, targetId);
      if (ancestry.length > 1) {
        const ancestorIds = ancestry.slice(0, -1).map((n) => n.id);
        setCollapsedIds((prev) => {
          let changed = false;
          const next = new Set(prev);
          for (const aid of ancestorIds) {
            if (next.delete(aid)) changed = true;
          }
          return changed ? next : prev;
        });
        setExpandedMoreIds((prev) => {
          const parentId = ancestry[ancestry.length - 2].id;
          if (prev.has(parentId)) return prev;
          const next = new Set(prev);
          next.add(parentId);
          return next;
        });
      }
      setSelectedNodeId(targetId);

      // Defer centering slightly so newly expanded nodes have layout coordinates
      window.requestAnimationFrame(() => {
        const el = viewportRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const placed = layout.nodeMap.get(targetId);
        if (!placed) return;
        setTransform((prev) => {
          const scale = Math.max(prev.scale, 0.85);
          const cx = placed.x + placed.width / 2;
          const cy = placed.y + placed.height / 2;
          return {
            scale,
            x: rect.width / 2 - cx * scale,
            y: rect.height / 2 - cy * scale,
          };
        });
      });
    },
    [filtered.roots, layout.nodeMap],
  );

  // When selectedNodeId changes and wasn't laid out yet (e.g. just uncollapsed), recenter once available
  const pendingCenterRef = useRef<string | null>(null);
  const jumpToNode = useCallback(
    (targetId: string) => {
      pendingCenterRef.current = targetId;
      panToNode(targetId);
    },
    [panToNode],
  );

  useEffect(() => {
    const targetId = pendingCenterRef.current;
    if (!targetId) return;
    const placed = layout.nodeMap.get(targetId);
    const el = viewportRef.current;
    if (!placed || !el) return;
    pendingCenterRef.current = null;
    const rect = el.getBoundingClientRect();
    setTransform((prev) => {
      const scale = Math.max(prev.scale, 0.88);
      return {
        scale,
        x: rect.width / 2 - (placed.x + placed.width / 2) * scale,
        y: rect.height / 2 - (placed.y + placed.height / 2) * scale,
      };
    });
  }, [layout]);

  const toggleCollapse = useCallback((nodeId: string, e?: ReactMouseEvent) => {
    e?.stopPropagation();
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  }, []);

  const expandMoreChildren = useCallback((parentId: string, e?: ReactMouseEvent) => {
    e?.stopPropagation();
    setExpandedMoreIds((prev) => {
      const next = new Set(prev);
      next.add(parentId);
      return next;
    });
  }, []);

  const collapseIdleProjects = useCallback(() => {
    const next = new Set<string>();
    for (const r of filtered.roots) {
      if (r.descendantBlocked === 0 && r.descendantRunning === 0 && r.descendantFailed === 0) {
        next.add(r.id);
      }
    }
    setCollapsedIds(next);
  }, [filtered.roots]);

  const expandAll = useCallback(() => {
    setCollapsedIds(new Set());
  }, []);

  // Mouse pan & zoom handlers
  const handleWheel = (e: ReactWheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    const el = viewportRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pointerX = e.clientX - rect.left;
    const pointerY = e.clientY - rect.top;
    const factor = e.deltaY < 0 ? 1.1 : 0.91;
    setTransform((prev) => {
      const nextScale = Math.min(1.6, Math.max(0.35, prev.scale * factor));
      const worldX = (pointerX - prev.x) / prev.scale;
      const worldY = (pointerY - prev.y) / prev.scale;
      return {
        scale: nextScale,
        x: pointerX - worldX * nextScale,
        y: pointerY - worldY * nextScale,
      };
    });
  };

  const handleMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("[data-tree-node='1']")) return;
    setIsPanning(true);
    panStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      origX: transform.x,
      origY: transform.y,
    };
  };

  const handleMouseMove = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!isPanning || !panStartRef.current) return;
    const dx = e.clientX - panStartRef.current.x;
    const dy = e.clientY - panStartRef.current.y;
    setTransform((prev) => ({
      ...prev,
      x: panStartRef.current!.origX + dx,
      y: panStartRef.current!.origY + dy,
    }));
  };

  const endPan = () => {
    setIsPanning(false);
    panStartRef.current = null;
  };

  const zoomBy = (factor: number) => {
    const el = viewportRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    setTransform((prev) => {
      const nextScale = Math.min(1.6, Math.max(0.35, prev.scale * factor));
      const worldX = (cx - prev.x) / prev.scale;
      const worldY = (cy - prev.y) / prev.scale;
      return {
        scale: nextScale,
        x: cx - worldX * nextScale,
        y: cy - worldY * nextScale,
      };
    });
  };

  const allRootProjects = snapshot?.roots ?? [];

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden" data-testid="agent-tree-canvas">
      {/* Sub-toolbar: window selector + project focus pills + urgent jump bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)]/80 px-4 py-2">
        <div className="flex flex-wrap items-center gap-2">
          {/* Time window selector (Q4) */}
          <div className="inline-flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/70 p-0.5">
            {WINDOW_OPTIONS.map((opt) => {
              const active = windowHours === opt.value;
              return (
                <button
                  key={opt.label}
                  type="button"
                  onClick={() => setWindowHours(opt.value)}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                    active
                      ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          {/* Stats summary */}
          {snapshot && (
            <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
              <span>{filtered.roots.length} 项目</span>
              <span>·</span>
              <span>{snapshot.stats.agentCount} 主会话</span>
              {snapshot.stats.subagentCount > 0 && (
                <>
                  <span>·</span>
                  <span>{snapshot.stats.subagentCount} 子代理</span>
                </>
              )}
            </div>
          )}

          {/* Offline Orca badge (Q9) */}
          {snapshot && !snapshot.orcaOnline && snapshot.orcaFromCache && (
            <span
              className="inline-flex items-center gap-1 rounded-full border border-[var(--tone-warn-border)] bg-[var(--tone-warn-soft)] px-2 py-0.5 text-[11px] text-[var(--tone-warn)]"
              title="Orca 桌面端离线，当前展示的是本地 ULTE 历史快照"
            >
              <WifiOff className="h-3 w-3" />
              Orca 离线快照
            </span>
          )}
        </div>

        {/* Urgent quick-jump strip (Q10) */}
        <div className="flex flex-wrap items-center gap-1.5">
          {urgentNodes.slice(0, 5).map((u) => {
            const isBlocked = u.status === "blocked";
            return (
              <button
                key={u.id}
                type="button"
                onClick={() => jumpToNode(u.id)}
                className={`inline-flex max-w-[180px] items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition hover:brightness-95 ${
                  isBlocked
                    ? "border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] text-[var(--tone-danger)]"
                    : "border-[var(--tone-ok-border)] bg-[var(--tone-ok-soft)] text-[var(--tone-ok)]"
                }`}
                title={`定位到：${u.projectName ? `${u.projectName} / ` : ""}${u.title}`}
              >
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    isBlocked ? "bg-[var(--tone-danger)] animate-pulse" : "bg-[var(--tone-ok)] animate-pulse"
                  }`}
                />
                <span className="truncate">{u.title}</span>
              </button>
            );
          })}
          {urgentNodes.length > 5 && (
            <span className="text-[11px] text-[var(--text-muted)]">
              +{urgentNodes.length - 5} 活跃
            </span>
          )}
        </div>
      </div>

      {/* Project quick-focus pill strip (Q13) */}
      {allRootProjects.length > 1 && (
        <div className="flex items-center gap-1.5 overflow-x-auto border-b border-[var(--border-hairline)] bg-[var(--surface-base)]/60 px-4 py-1.5">
          <button
            type="button"
            onClick={() => setFocusProjectId(null)}
            className={`shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition ${
              focusProjectId === null
                ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
            }`}
          >
            全景（{allRootProjects.length}）
          </button>
          {allRootProjects.map((r) => {
            const key = r.projectId ?? r.id;
            const active = focusProjectId === key || focusProjectId === r.id;
            return (
              <button
                key={r.id}
                type="button"
                onClick={() => setFocusProjectId(active ? null : key)}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] transition ${
                  active
                    ? "border-[var(--accent-border)] bg-[var(--accent-soft)] font-medium text-[var(--accent)]"
                    : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
                }`}
              >
                {r.descendantBlocked > 0 && (
                  <span className="h-1.5 w-1.5 rounded-full bg-[var(--tone-danger)]" />
                )}
                {r.descendantBlocked === 0 && r.descendantRunning > 0 && (
                  <span className="h-1.5 w-1.5 rounded-full bg-[var(--tone-ok)]" />
                )}
                <span className="max-w-[140px] truncate">{r.title}</span>
                <span className="text-[10px] opacity-70">{r.descendantTotal}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Main split: Interactive Canvas + Unified Detail Drawer */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div
          ref={viewportRef}
          onWheel={handleWheel}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={endPan}
          onMouseLeave={endPan}
          className={`agent-tree-grid relative min-w-0 flex-1 overflow-hidden select-none ${
            isPanning ? "cursor-grabbing" : "cursor-grab"
          }`}
        >
          {loading ? (
            <div className="flex h-full items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              正在汇总五引擎 Agent 拓扑…
            </div>
          ) : error ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
              <AlertCircle className="h-6 w-6 text-[var(--tone-danger)]" />
              <div className="text-xs text-[var(--text-primary)]">加载 Agent 拓扑失败</div>
              <div className="max-w-md text-[11px] text-[var(--text-muted)]">{error}</div>
              <button
                type="button"
                onClick={() => void fetchSnapshot(true)}
                className="mt-1 rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 text-xs font-medium text-[var(--accent-solid-fg)]"
              >
                重试
              </button>
            </div>
          ) : layout.nodes.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
              <Zap className="h-6 w-6 text-[var(--text-muted)]/60" />
              <div className="text-sm font-medium text-[var(--text-primary)]">
                当前筛选条件下暂无活跃 Agent 节点
              </div>
              <p className="max-w-sm text-xs text-[var(--text-muted)]">
                {windowHours === 24
                  ? "最近 24 小时内暂无运行或更新的会话，可切换到「近 7 天」或「全部未归档」查看完整拓扑。"
                  : "尝试清空搜索词、切换引擎筛选或切回「全景」视图。"}
              </p>
              {windowHours !== null && (
                <button
                  type="button"
                  onClick={() => setWindowHours(windowHours === 24 ? 168 : null)}
                  className="mt-1 rounded-lg border border-[var(--border-strong)] bg-[var(--surface-panel)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                >
                  切换到{windowHours === 24 ? "近 7 天" : "全部未归档"}
                </button>
              )}
            </div>
          ) : (
            <div
              className="origin-top-left will-change-transform"
              style={{
                width: layout.width,
                height: layout.height,
                transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})`,
              }}
            >
              {/* SVG Edges layer */}
              <svg
                width={layout.width}
                height={layout.height}
                className="pointer-events-none absolute inset-0 overflow-visible"
              >
                {layout.edges.map((edge) => {
                  const isSelectedPath =
                    selectedNodeId !== null &&
                    (edge.sourceId === selectedNodeId || edge.targetId === selectedNodeId);
                  return (
                    <g key={edge.id}>
                      <path
                        d={edge.path}
                        fill="none"
                        stroke={EDGE_STROKE[edge.tone]}
                        strokeWidth={isSelectedPath ? 2.4 : edge.animated ? 2 : 1.5}
                        strokeOpacity={
                          edge.isPillEdge ? 0.5 : edge.tone === "idle" ? 0.7 : 0.92
                        }
                        strokeDasharray={
                          edge.animated ? "6 4" : edge.isPillEdge ? "3 3" : undefined
                        }
                        className={edge.animated ? "agent-tree-edge-flow" : undefined}
                      />
                      <circle
                        cx={edge.x2}
                        cy={edge.y2}
                        r={edge.isPillEdge ? 2.5 : 3}
                        fill={EDGE_STROKE[edge.tone]}
                        fillOpacity={edge.tone === "idle" ? 0.75 : 0.95}
                      />
                    </g>
                  );
                })}
              </svg>

              {/* HTML Node Cards layer */}
              {layout.nodes.map((ln) => (
                <TreeNodeCard
                  key={ln.id}
                  layoutNode={ln}
                  isSelected={selectedNodeId === ln.id}
                  onSelect={() => {
                    if (ln.renderKind === "more_pill" && ln.moreParentId) {
                      expandMoreChildren(ln.moreParentId);
                    } else {
                      setSelectedNodeId(ln.id);
                    }
                  }}
                  onToggleCollapse={(e) => toggleCollapse(ln.id, e)}
                />
              ))}
            </div>
          )}

          {/* Bottom-right floating canvas controls */}
          <div className="absolute right-3.5 bottom-3.5 z-10 flex items-center gap-1 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-glass)] p-1 shadow-[var(--shadow-card)] backdrop-blur-md">
            <button
              type="button"
              onClick={() => zoomBy(0.85)}
              className="rounded-lg p-1.5 text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              title="缩小"
            >
              <Minus className="h-3.5 w-3.5" />
            </button>
            <span className="min-w-[40px] text-center font-mono text-[11px] text-[var(--text-muted)]">
              {Math.round(transform.scale * 100)}%
            </span>
            <button
              type="button"
              onClick={() => zoomBy(1.18)}
              className="rounded-lg p-1.5 text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              title="放大"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
            <div className="mx-0.5 h-4 w-px bg-[var(--border-hairline)]" />
            <button
              type="button"
              onClick={fitView}
              className="rounded-lg p-1.5 text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              title="适配画布 (Fit View)"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={expandAll}
              className="rounded-lg p-1.5 text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              title="展开全部"
            >
              <ChevronsUpDown className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={collapseIdleProjects}
              className="rounded-lg p-1.5 text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              title="折叠空闲项目"
            >
              <ChevronsDownUp className="h-3.5 w-3.5" />
            </button>
            <div className="mx-0.5 h-4 w-px bg-[var(--border-hairline)]" />
            <button
              type="button"
              disabled={refreshing}
              onClick={() => void fetchSnapshot(true)}
              className="rounded-lg p-1.5 text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-50"
              title="强制刷新五引擎拓扑"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>

        {/* Unified Right Detail Drawer (Q14) */}
        {selectedNode && (
          <AgentTreeDetailDrawer
            node={selectedNode}
            ancestry={selectedAncestry}
            projects={projects}
            t3HomeOverride={t3HomeOverride}
            orcaOnline={snapshot?.orcaOnline ?? false}
            onSelectNode={jumpToNode}
            onFocusProject={(pid) => setFocusProjectId(pid)}
            onInspectProject={onInspectProject}
            onRecordSessionProgress={onRecordSessionProgress}
            onStartRelay={onStartRelay}
            onRefreshTree={(force) => void fetchSnapshot(Boolean(force))}
            onClose={() => setSelectedNodeId(null)}
            onToast={onToast}
          />
        )}
      </div>
    </div>
  );
}

// ============================================================================
// Compact High-Signal Node Card (Q10, Q12)
// ============================================================================

function TreeNodeCard({
  layoutNode,
  isSelected,
  onSelect,
  onToggleCollapse,
}: {
  layoutNode: LayoutTreeNode;
  isSelected: boolean;
  onSelect: () => void;
  onToggleCollapse: (e: ReactMouseEvent) => void;
}) {
  const { renderKind, data, x, y, width, height, isCollapsed, totalChildCount, isMatched } =
    layoutNode;

  // `+N 已完成子代理` pill node (Q12)
  if (renderKind === "more_pill") {
    return (
      <button
        type="button"
        data-tree-node="1"
        onClick={onSelect}
        style={{ left: x, top: y, width, height }}
        className="absolute flex items-center justify-center gap-1.5 rounded-full border border-dashed border-[var(--border-strong)] bg-[var(--surface-panel)]/95 px-3 text-[11px] font-medium text-[var(--text-secondary)] shadow-[var(--shadow-card)] transition hover:border-[var(--accent)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
        title="点击在画布上原地展开其余已完成子代理"
      >
        <Plus className="h-3 w-3" />
        <span>+{layoutNode.moreHiddenCount} 已完成子代理</span>
      </button>
    );
  }

  if (!data) return null;

  const hasBlocked = data.status === "blocked" || data.descendantBlocked > 0;
  const hasRunning = data.status === "running" || data.descendantRunning > 0;
  const hasFailed = data.status === "failed" || data.descendantFailed > 0;

  // Border & glow semantics (status bubbles up to collapsed parents!)
  let borderCls = "border-[var(--border-hairline)] hover:border-[var(--border-strong)]";
  if (isSelected) {
    borderCls = "border-[var(--accent)] ring-2 ring-[var(--accent-soft)]";
  } else if (isMatched) {
    borderCls = "border-[var(--accent)] ring-2 ring-[var(--accent-soft)]";
  } else if (hasBlocked) {
    borderCls = "border-[var(--tone-danger-border)] ring-1 ring-[var(--tone-danger-soft)]";
  } else if (hasRunning) {
    borderCls = "border-[var(--tone-ok-border)] ring-1 ring-[var(--tone-ok-soft)]";
  } else if (hasFailed) {
    borderCls = "border-[var(--tone-danger-border)]";
  }

  const stageMeta =
    data.projectStage && data.projectStage in STAGE_META
      ? STAGE_META[data.projectStage as LifecycleStage]
      : null;

  return (
    <div
      data-tree-node="1"
      onClick={onSelect}
      onDoubleClick={totalChildCount > 0 ? onToggleCollapse : undefined}
      style={{ left: x, top: y, width, height }}
      className={`group absolute flex cursor-pointer flex-col justify-between rounded-xl border bg-[var(--surface-panel)] px-3 py-2 shadow-[var(--shadow-card)] transition-shadow hover:shadow-[var(--shadow-card-hover)] ${borderCls}`}
    >
      {/* Top row: identity + status badges */}
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          {renderKind === "project" && (
            <>
              <FolderKanban className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
              {stageMeta && (
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${stageMeta.dotClass}`} />
              )}
              <span className="truncate text-[10px] font-medium text-[var(--text-muted)]">
                {stageMeta?.label ?? "空间"}
              </span>
            </>
          )}

          {renderKind === "worktree" && (
            <>
              {data.botName ? (
                <Bot className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
              ) : (
                <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              )}
              <span className="truncate text-[10px] font-medium text-[var(--text-muted)]">
                {data.botName
                  ? "Bot 工作区"
                  : data.isMainWorktree
                  ? "主工作区"
                  : "Worktree"}
              </span>
            </>
          )}

          {(renderKind === "agent" || renderKind === "subagent") && (
            <>
              {data.engine && (
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    ENGINE_DOT_CLASS[data.engine] ?? "bg-[var(--accent)]"
                  }`}
                />
              )}
              <span className="truncate text-[10px] font-medium text-[var(--text-muted)]">
                {data.engine ? engineShortTag(data.engine) : "Agent"}
                {data.subEngine && data.subEngine !== data.engine ? `·${data.subEngine}` : ""}
              </span>
              {data.roleLabel && (
                <span className="max-w-[78px] truncate rounded bg-[var(--surface-subtle)] px-1 py-0.2 text-[9px] text-[var(--text-secondary)]">
                  {data.roleLabel}
                </span>
              )}
              {data.isOrphan && (
                <span className="rounded bg-[var(--tone-warn-soft)] px-1 text-[9px] text-[var(--tone-warn)]">
                  孤儿
                </span>
              )}
            </>
          )}
        </div>

        {/* Status lamp / bubbled counts */}
        <div className="flex shrink-0 items-center gap-1">
          {renderKind === "project" || renderKind === "worktree" ? (
            <>
              {data.descendantBlocked > 0 && (
                <span className="rounded-full bg-[var(--tone-danger-soft)] px-1.5 py-0.2 text-[10px] font-semibold text-[var(--tone-danger)]">
                  {data.descendantBlocked} 阻塞
                </span>
              )}
              {data.descendantRunning > 0 && (
                <span className="rounded-full bg-[var(--tone-ok-soft)] px-1.5 py-0.2 text-[10px] font-semibold text-[var(--tone-ok)]">
                  {data.descendantRunning} 运行
                </span>
              )}
              {data.descendantBlocked === 0 && data.descendantRunning === 0 && (
                <span className="text-[10px] text-[var(--text-muted)]">
                  {data.descendantTotal}
                </span>
              )}
            </>
          ) : (
            <StatusDot status={data.status} unread={data.unread} />
          )}
        </div>
      </div>

      {/* Title */}
      <div className="truncate text-xs font-semibold text-[var(--text-primary)]" title={data.title}>
        {data.title}
      </div>

      {/* Footer secondary metadata */}
      <div className="flex items-center justify-between gap-2 text-[10px] text-[var(--text-muted)]">
        <span className="flex min-w-0 items-center gap-1 truncate">
          {data.toolName ? (
            <>
              <Terminal className="h-2.5 w-2.5 shrink-0 text-[var(--accent)]" />
              <span className="truncate font-mono text-[var(--accent)]">{data.toolName}</span>
            </>
          ) : data.subtitle ? (
            <span className="truncate">{data.subtitle}</span>
          ) : data.projectFocus && renderKind === "project" ? (
            <span className="truncate">{data.projectFocus}</span>
          ) : (
            <span>&nbsp;</span>
          )}
        </span>
        <span className="shrink-0 font-mono">
          {data.tokensUsed && data.tokensUsed > 0
            ? formatTokenCount(data.tokensUsed)
            : data.updatedTs > 0
            ? formatRelativeTime(new Date(data.updatedTs * 1000).toISOString())
            : ""}
        </span>
      </div>

      {/* Right-side collapse/expand handle */}
      {totalChildCount > 0 && (
        <button
          type="button"
          onClick={onToggleCollapse}
          className={`absolute top-1/2 -right-3 flex h-5 min-w-[20px] -translate-y-1/2 items-center justify-center rounded-full border px-1 text-[10px] font-semibold shadow-xs transition ${
            isCollapsed
              ? hasBlocked
                ? "border-[var(--tone-danger-border)] bg-[var(--tone-danger)] text-white"
                : hasRunning
                ? "border-[var(--tone-ok-border)] bg-[var(--tone-ok)] text-white"
                : "border-[var(--accent-border)] bg-[var(--accent-solid)] text-[var(--accent-solid-fg)]"
              : "border-[var(--border-strong)] bg-[var(--surface-panel)] text-[var(--text-muted)] opacity-0 group-hover:opacity-100"
          }`}
          title={isCollapsed ? `展开 ${totalChildCount} 个子节点` : "折叠子节点"}
        >
          {isCollapsed ? (
            <span>+{data.descendantTotal || totalChildCount}</span>
          ) : (
            <ChevronRight className="h-3 w-3 rotate-180" />
          )}
        </button>
      )}
    </div>
  );
}

function StatusDot({
  status,
  unread,
}: {
  status: AgentTreeNode["status"];
  unread: boolean;
}) {
  if (status === "blocked") {
    return (
      <span className="relative flex h-2.5 w-2.5" title="待介入">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[var(--tone-danger)] opacity-65" />
        <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-[var(--tone-danger)]" />
      </span>
    );
  }
  if (status === "running") {
    return (
      <span className="relative flex h-2.5 w-2.5" title="运行中">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[var(--tone-ok)] opacity-65" />
        <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-[var(--tone-ok)]" />
      </span>
    );
  }
  if (status === "failed") {
    return <span className="h-2 w-2 rounded-full bg-[var(--tone-danger)]" title="异常/失败" />;
  }
  if (unread || status === "live") {
    return <span className="h-2 w-2 rounded-full bg-[var(--accent)]" title="未读 / 活跃" />;
  }
  return <span className="h-2 w-2 rounded-full bg-[var(--text-muted)]/45" title="已完成" />;
}
