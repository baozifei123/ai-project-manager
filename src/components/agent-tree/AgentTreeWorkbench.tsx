import {
  AlertCircle,
  Filter,
  Layers,
  List,
  Loader2,
  Network,
  RefreshCw,
  WifiOff,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api";
import {
  computeTreeHeadlineStats,
  filterTreeForMissionControl,
  pruneTreeByWindow,
  type TreeStatusFilter,
  type TreeWindowPreset,
} from "../../lib/agentTreeModel";
import { engineShortTag } from "../../lib/aiEngine";
import type {
  AgentTreeSnapshot,
  AiEngine,
  BookmarkRecord,
  ProjectView,
} from "../../types";
import type { CrossEngineRelayTarget } from "../CrossEngineRelayModal";
import { InlineSelectPopover } from "../InlineSelectPopover";
import type { SessionProgressTarget } from "../SessionToProgressModal";
import { PlanCScopedStage } from "./PlanCScopedStage";
import type { TreeToastFn } from "../../lib/agentTreeActions";

const WINDOW_OPTIONS: { label: string; value: TreeWindowPreset }[] = [
  { label: "24h", value: 24 },
  { label: "近7天", value: 168 },
  { label: "全部", value: null },
];

const STATUS_OPTIONS: { label: string; value: TreeStatusFilter }[] = [
  { label: "全部", value: "all" },
  { label: "仅活体", value: "active" },
  { label: "待介入", value: "blocked" },
  { label: "编排链", value: "chains" },
];

/**
 * Module-level Stale-While-Revalidate cache so switching back to Topology paints in 0ms
 * with zero loading spinner flash while refreshing silently in the background.
 */
type TreeEntry = {
  snapshot?: AgentTreeSnapshot;
  latest?: Promise<AgentTreeSnapshot>;
  forced?: Promise<AgentTreeSnapshot>;
};
const trees = new Map<string, TreeEntry>();

export interface AgentTreeWorkbenchProps {
  projects: ProjectView[];
  enabledEngines: AiEngine[];
  engineFilter: "all" | AiEngine;
  onEngineFilterChange: (engine: "all" | AiEngine) => void;
  searchQuery: string;
  deferredSearchQuery?: string;
  onSearchQueryChange: (q: string) => void;
  initialFocusProjectId?: string | null;
  onClearProjectFilter?: () => void;
  orcaCliPath?: string;
  t3HomeOverride?: string | null;
  refreshTrigger?: number;
  bookmarkIndex: Map<string, BookmarkRecord>;
  onBookmarksChanged?: () => void;
  onSwitchToList: () => void;
  onInspectProject?: (projectId: string) => void;
  onRecordSessionProgress?: (target: SessionProgressTarget) => void;
  onStartRelay?: (target: CrossEngineRelayTarget) => void;
  onToast: TreeToastFn;
}

/**
 * Scoped Live Topology Workbench (Plan C):
 * - Single <= 1 layer header bar (zero duplicated project bars or list-only counters)
 * - 0ms SWR warm cache + in-memory 24h / 7d / all slicing (0 backend IPC on window switch)
 * - Driven by UnifiedRadarTab single-channel refreshTrigger (zero duplicate polling timers)
 */
export function AgentTreeWorkbench({
  projects,
  enabledEngines,
  engineFilter,
  onEngineFilterChange,
  searchQuery,
  deferredSearchQuery,
  onSearchQueryChange,
  initialFocusProjectId = null,
  onClearProjectFilter,
  orcaCliPath,
  t3HomeOverride,
  refreshTrigger = 0,
  bookmarkIndex,
  onBookmarksChanged,
  onSwitchToList,
  onInspectProject,
  onRecordSessionProgress,
  onStartRelay,
  onToast,
}: AgentTreeWorkbenchProps) {
  const [windowHours, setWindowHours] = useState<TreeWindowPreset>(24);
  const [statusFilter, setStatusFilter] = useState<TreeStatusFilter>("all");
  const [focusProjectId, setFocusProjectId] = useState<string | null>(initialFocusProjectId);

  const treeKey = JSON.stringify([Array.from(new Set(enabledEngines)).sort(), t3HomeOverride, orcaCliPath]);
  const cachedFullTreeSnapshot = trees.get(treeKey)?.snapshot ?? null;
  const [snapshot, setSnapshot] = useState<AgentTreeSnapshot | null>(() => cachedFullTreeSnapshot);
  const [loading, setLoading] = useState(() => cachedFullTreeSnapshot === null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setFocusProjectId(initialFocusProjectId ?? null);
  }, [initialFocusProjectId]);

  const activeRequest = useRef(0);
  const fetchSnapshot = useCallback(async (force = false) => {
    const request = ++activeRequest.current;
    const entry: TreeEntry = trees.get(treeKey) ?? {};
    trees.set(treeKey, entry);
    if (force || entry.forced) setRefreshing(true);
    else if (!entry.snapshot) setLoading(true);
    setError(null);
    let task = entry.forced;
    try {
      if (!task || force) {
        task = api.getAgentTreeSnapshot(null, force);
        entry.latest = task;
        if (force) entry.forced = task;
      }
      const res = await task;
      if (entry.latest !== task) return;
      entry.snapshot = res;
      if (activeRequest.current === request) setSnapshot(res);
    } catch (e) {
      if (activeRequest.current === request && entry.latest === task && !entry.snapshot) {
        setError(String(e));
      }
    } finally {
      if (entry.forced === task) entry.forced = undefined;
      if (activeRequest.current === request) {
        setLoading(false);
        setRefreshing(false);
      }
      if (trees.size > 8) {
        for (const [key, value] of trees) {
          if (key !== treeKey && !value.forced) trees.delete(key);
          if (trees.size <= 8) break;
        }
      }
    }
  }, [treeKey]);

  useEffect(() => {
    void fetchSnapshot(false);
    return () => { activeRequest.current++; };
  }, [fetchSnapshot, refreshTrigger]);

  const effectiveQuery = deferredSearchQuery ?? searchQuery;

  // Step 1: Zero-cost in-memory time window crop
  const windowedRoots = useMemo(() => {
    if (!snapshot) return [];
    const nowSec = snapshot.generatedAt > 0 ? snapshot.generatedAt : Math.floor(Date.now() / 1000);
    const cropped = pruneTreeByWindow(snapshot.roots, windowHours, nowSec);
    if (!focusProjectId) return cropped;
    return cropped.filter((r) => r.projectId === focusProjectId || r.id === focusProjectId);
  }, [snapshot, windowHours, focusProjectId]);

  // Step 2: Engine + Status + Search Penetration filter
  const missionFiltered = useMemo(
    () =>
      filterTreeForMissionControl(windowedRoots, {
        engineFilter,
        statusFilter,
        query: effectiveQuery,
      }),
    [windowedRoots, engineFilter, statusFilter, effectiveQuery],
  );

  const headline = useMemo(
    () => computeTreeHeadlineStats(missionFiltered.roots),
    [missionFiltered.roots],
  );

  const focusedProjectLabel = useMemo(() => {
    if (!focusProjectId) return null;
    const hit =
      snapshot?.roots.find((r) => r.projectId === focusProjectId || r.id === focusProjectId) ??
      null;
    if (hit) return hit.title;
    const proj = projects.find((p) => p.id === focusProjectId);
    return proj ? proj.displayName || proj.folderName : "单项目";
  }, [focusProjectId, snapshot, projects]);

  const sharedCommandProps = useMemo(
    () => ({
      projects,
      enabledEngines,
      orcaOnline: snapshot?.orcaOnline ?? false,
      t3HomeOverride,
      bookmarkIndex,
      onBookmarksChanged,
      onInspectProject,
      onRecordSessionProgress,
      onStartRelay,
      onRefreshTree: (force?: boolean) => void fetchSnapshot(Boolean(force)),
      onToast,
    }),
    [
      projects,
      enabledEngines,
      snapshot?.orcaOnline,
      t3HomeOverride,
      bookmarkIndex,
      onBookmarksChanged,
      onInspectProject,
      onRecordSessionProgress,
      onStartRelay,
      fetchSnapshot,
      onToast,
    ],
  );

  return (
    <div
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden"
      data-testid="agent-tree-workbench"
    >
      {/* SINGLE <= 1 LAYER TOP COMMAND BAR */}
      <header className="relative z-20 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-[var(--space-page-x)] py-[var(--space-header-py)]">
        {/* Left Cluster: Sessions Title + List/Topology Switch + Optional Project Focus Pill */}
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="flex items-center gap-1.5 text-[15px] leading-[20px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
            <Layers className="h-4 w-4 text-[var(--accent)]" />
            <span>会话</span>
          </h1>

          <div className="flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px] font-medium">
            <button
              type="button"
              data-testid="sessions-mode-list"
              aria-pressed={false}
              onClick={onSwitchToList}
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[var(--text-muted)] transition hover:text-[var(--text-primary)]"
            >
              <List className="h-3 w-3" />
              列表
            </button>
            <button
              type="button"
              data-testid="sessions-mode-tree"
              aria-pressed={true}
              className="inline-flex items-center gap-1 rounded-md bg-[var(--surface-panel)] px-2 py-0.5 text-[var(--accent)] shadow-2xs"
            >
              <Network className="h-3 w-3" />
              拓扑图
            </button>
          </div>

          {focusProjectId && focusedProjectLabel && (
            <button
              type="button"
              onClick={() => {
                setFocusProjectId(null);
                onClearProjectFilter?.();
              }}
              title="点击清除单项目聚焦，恢复全部项目拓扑"
              className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 text-[11px] font-medium text-[var(--accent)] transition hover:bg-[var(--accent-soft-hover)]"
            >
              <span className="max-w-[140px] truncate">{focusedProjectLabel}</span>
              <X className="h-3 w-3" />
            </button>
          )}
        </div>

        {/* Right Cluster: Time Window + Status + Engine + Search + Live Counters + Refresh */}
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="inline-flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px] font-medium">
            {WINDOW_OPTIONS.map((opt) => {
              const active = windowHours === opt.value;
              return (
                <button
                  key={opt.label}
                  type="button"
                  onClick={() => setWindowHours(opt.value)}
                  className={`rounded-md px-2 py-0.5 transition ${
                    active
                      ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <div className="inline-flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px] font-medium">
            {STATUS_OPTIONS.map((opt) => {
              const active = statusFilter === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setStatusFilter(opt.value)}
                  className={`rounded-md px-1.5 py-0.5 transition ${
                    active
                      ? "bg-[var(--surface-panel)] text-[var(--accent)] shadow-2xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <InlineSelectPopover<"all" | AiEngine>
            ariaLabel="按引擎筛选拓扑"
            title="按引擎筛选拓扑"
            value={engineFilter}
            onChange={onEngineFilterChange}
            align="right"
            menuWidth={140}
            showChevron
            options={[
              { value: "all", label: "全部引擎" },
              ...enabledEngines.map((e) => ({
                value: e,
                label: engineShortTag(e),
              })),
            ]}
            triggerClassName={`inline-flex h-6.5 cursor-pointer items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition ${
              engineFilter !== "all"
                ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
            }`}
          />

          <div className="relative">
            <Filter className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              data-search-input
              value={searchQuery}
              onChange={(e) => onSearchQueryChange(e.target.value)}
              className="h-6.5 w-40 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] pr-6 pl-7 text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-[width,border-color] duration-150 focus:w-56 focus:border-[var(--accent)] focus:outline-none"
              placeholder="穿透搜索会话/工具…"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => onSearchQueryChange("")}
                aria-label="清空搜索"
                className="absolute top-1/2 right-1.5 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          {snapshot && (
            <div className="hidden items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)] xl:inline-flex">
              {headline.blockedCount > 0 && (
                <span className="inline-flex items-center gap-1 font-semibold text-rose-600 dark:text-rose-400">
                  <span className="h-1.5 w-1.5 rounded-full bg-rose-500" />
                  {headline.blockedCount}
                </span>
              )}
              {headline.runningCount > 0 && (
                <span className="inline-flex items-center gap-1 font-semibold text-emerald-600 dark:text-emerald-400">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                  {headline.runningCount}
                </span>
              )}
              <span>{headline.projectCount}项</span>
              <span>·</span>
              <span>{headline.chainCount}链</span>
            </div>
          )}

          {snapshot && !snapshot.orcaOnline && snapshot.orcaFromCache && (
            <span
              className="inline-flex h-6.5 items-center gap-1 rounded-lg border border-[var(--tone-warn-border)] bg-[var(--tone-warn-soft)] px-2 text-[10.5px] text-[var(--tone-warn)]"
              title="Orca 桌面端离线，当前展示本地 ULTE 历史快照"
            >
              <WifiOff className="h-3 w-3" />
              离线快照
            </span>
          )}

          <button
            type="button"
            disabled={refreshing}
            onClick={() => void fetchSnapshot(true)}
            title="强制刷新五引擎拓扑快照"
            className="inline-flex h-6.5 w-6.5 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
          </button>
        </div>
      </header>

      {/* Scoped Live Topology Stage */}
      <div className="min-h-0 flex-1 overflow-hidden">
        {loading && !snapshot ? (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
            <Loader2 className="h-4 w-4 animate-spin" />
            正在并行汇总五引擎实时 Agent 血缘拓扑…
          </div>
        ) : error && !snapshot ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
            <AlertCircle className="h-6 w-6 text-[var(--tone-danger)]" />
            <div className="text-xs font-medium text-[var(--text-primary)]">
              加载 Agent 拓扑失败
            </div>
            <div className="max-w-md text-[11px] text-[var(--text-muted)]">{error}</div>
            <button
              type="button"
              onClick={() => void fetchSnapshot(true)}
              className="mt-1 rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 text-xs font-medium text-[var(--accent-solid-fg)]"
            >
              重试
            </button>
          </div>
        ) : (
          <PlanCScopedStage
            {...sharedCommandProps}
            roots={missionFiltered.roots}
            searchQuery={effectiveQuery}
            matchedIds={missionFiltered.matchedIds}
            autoExpandProjectIds={missionFiltered.autoExpandProjectIds}
          />
        )}
      </div>
    </div>
  );
}
