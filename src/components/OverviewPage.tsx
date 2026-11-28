import {
  AlertTriangle,
  ArrowUpDown,
  ChevronDown,
  Clock,
  Code2,
  Eye,
  EyeOff,
  FolderOpen,
  FolderPlus,
  LayoutGrid,
  Network,
  Pin,
  Plus,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Table as TableIcon,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import {
  PRIORITY_META,
  PROJECT_KIND_META,
  STAGE_META,
  STAGE_ORDER,
  STATUS_META,
  projectTitle,
  type AgentStealthOverview,
  type LifecycleStage,
  type ProjectView,
} from "../types";
import {
  formatRelativeTime,
  matchesHealthFilter,
  type HealthFilter,
} from "../lib/promptBundle";
import { getProjectStealthStats } from "../lib/stealthUtils";
import type { ConfirmState } from "./ConfirmModal";
import {
  DeliveryCompactIndicator,
  HealthIconStrip,
  StageBadge,
} from "./HealthBadges";

const HEALTH_GROUPS: {
  title: string;
  items: { id: HealthFilter; label: string }[];
}[] = [
  {
    title: "工程基建",
    items: [
      { id: "missing_init", label: "缺 AI Init" },
      { id: "missing_bg_isolation", label: "未配 bg:none" },
      { id: "missing_codegraph", label: "缺 CodeGraph" },
      { id: "stale_codegraph", label: "索引滞后" },
      { id: "missing_git", label: "缺 Git" },
      { id: "dirty_git", label: "Git 有未提交" },
    ],
  },
  {
    title: "交付与状态",
    items: [
      { id: "missing_github", label: "未推 GitHub" },
      { id: "unpushed_commits", label: "有未推送提交" },
      { id: "needs_review", label: "待 Review" },
      { id: "missing_path", label: "路径失效" },
    ],
  },
];

const HEALTH_LABEL_MAP: Record<HealthFilter, string> = {
  missing_init: "缺 AI Init",
  missing_bg_isolation: "未配 bg:none",
  missing_codegraph: "缺 CodeGraph",
  stale_codegraph: "索引滞后",
  missing_git: "缺 Git",
  dirty_git: "Git 有未提交",
  missing_github: "未推 GitHub",
  unpushed_commits: "有未推送提交",
  needs_review: "待 Review",
  missing_path: "路径失效",
};

type ColKey =
  | "project"
  | "stage"
  | "health"
  | "delivery"
  | "focus"
  | "active"
  | "changes"
  | "actions";

const COL_LIMITS: Record<
  ColKey,
  { defaultWidth: number; min: number; max: number }
> = {
  project: { defaultWidth: 240, min: 150, max: 520 },
  stage: { defaultWidth: 92, min: 78, max: 160 },
  health: { defaultWidth: 132, min: 120, max: 220 },
  delivery: { defaultWidth: 120, min: 88, max: 240 },
  focus: { defaultWidth: 250, min: 120, max: 520 },
  active: { defaultWidth: 84, min: 70, max: 150 },
  changes: { defaultWidth: 64, min: 54, max: 110 },
  actions: { defaultWidth: 128, min: 112, max: 180 },
};

const COL_STORAGE_KEY = "ai-pm-overview-col-widths-v2";

function defaultColWidths(): Record<ColKey, number> {
  return {
    project: COL_LIMITS.project.defaultWidth,
    stage: COL_LIMITS.stage.defaultWidth,
    health: COL_LIMITS.health.defaultWidth,
    delivery: COL_LIMITS.delivery.defaultWidth,
    focus: COL_LIMITS.focus.defaultWidth,
    active: COL_LIMITS.active.defaultWidth,
    changes: COL_LIMITS.changes.defaultWidth,
    actions: COL_LIMITS.actions.defaultWidth,
  };
}

function loadSavedColWidths(): Record<ColKey, number> {
  const base = defaultColWidths();
  try {
    const raw = window.localStorage.getItem(COL_STORAGE_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw) as Partial<Record<ColKey, number>>;
    (Object.keys(COL_LIMITS) as ColKey[]).forEach((k) => {
      const val = parsed[k];
      if (typeof val === "number" && Number.isFinite(val)) {
        base[k] = Math.min(
          COL_LIMITS[k].max,
          Math.max(COL_LIMITS[k].min, Math.round(val))
        );
      }
    });
  } catch {
    // ignore invalid localStorage data
  }
  return base;
}

type SortKey = "active" | "changes" | "updated" | "name";
const SORT_STORAGE_KEY = "ai-pm-overview-sort-v1";

const OVERVIEW_UI_KEY = "ai-pm-overview-ui-v1";

interface OverviewUiSnapshot {
  search: string;
  stageFilter: LifecycleStage | "all";
  healthFilter: HealthFilter | null;
  agentFilter: "in_agent_view" | "hidden" | null;
  viewMode: "table" | "card";
  selectedIds: string[];
  scrollTop: number;
}

function loadOverviewUi(): Partial<OverviewUiSnapshot> {
  try {
    const raw = window.sessionStorage.getItem(OVERVIEW_UI_KEY);
    return raw ? (JSON.parse(raw) as Partial<OverviewUiSnapshot>) : {};
  } catch {
    return {};
  }
}

function loadSavedSort(): SortKey {
  try {
    const v = window.localStorage.getItem(SORT_STORAGE_KEY);
    if (v === "active" || v === "changes" || v === "updated" || v === "name") {
      return v;
    }
  } catch {}
  return "active";
}

export function OverviewPage({
  projects,
  stealthOverview,
  onStealthChanged,
  onOpenProject,
  onQuickChangeStage,
  onTogglePin,
  onNewProject,
  onAddManualProject,
  onOpenChangePool,
  onRemoveProject,
  onOpenExplorer,
  onOpenEditor,
  onOpenTerminal,
  onConfirm,
  onBatchDone,
  onToast,
}: {
  projects: ProjectView[];
  stealthOverview: AgentStealthOverview | null;
  onStealthChanged: () => void;
  onOpenProject: (id: string) => void;
  onQuickChangeStage: (id: string, stage: LifecycleStage) => void;
  onTogglePin: (p: ProjectView) => void;
  onNewProject: () => void;
  onAddManualProject: () => void;
  onOpenChangePool: () => void;
  onRemoveProject: (p: ProjectView) => void;
  onOpenExplorer: (path: string) => void;
  onOpenEditor: (path: string) => void;
  onOpenTerminal: (path: string) => void;
  onConfirm: (cfg: ConfirmState) => void;
  onBatchDone: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const initialUiRef = useRef<Partial<OverviewUiSnapshot> | null>(null);
  if (initialUiRef.current === null) {
    initialUiRef.current = loadOverviewUi();
  }
  const initialUi = initialUiRef.current;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrollTopRef = useRef<number>(initialUi.scrollTop ?? 0);
  const scrollRestored = useRef(false);

  const [stealthBusyPath, setStealthBusyPath] = useState<string | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const filterRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!filterOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (filterRef.current && !filterRef.current.contains(e.target as Node)) {
        setFilterOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFilterOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [filterOpen]);

  const handleToggleProjectStealth = async (p: ProjectView) => {
    const stats = getProjectStealthStats(stealthOverview, p.path);
    const title = projectTitle(p);
    if (stats.hidden.length > 0 && stats.visible.length === 0) {
      setStealthBusyPath(p.path);
      try {
        const rep = await api.restoreProjectAgentSessions(p.path, null);
        onToast(
          `【${title}】${rep.message}`,
          rep.failed.length > 0 ? "error" : "success"
        );
        onStealthChanged();
      } catch (err) {
        onToast(`恢复失败: ${String(err)}`, "error");
      } finally {
        setStealthBusyPath(null);
      }
      return;
    }

    const runHide = async (forceWorking: boolean) => {
      setStealthBusyPath(p.path);
      try {
        const rep = await api.hideProjectAgentSessions(p.path, forceWorking);
        onToast(
          `【${title}】${rep.message}`,
          rep.failed.length > 0 ? "error" : "success"
        );
        onStealthChanged();
      } catch (err) {
        onToast(`隐身失败: ${String(err)}`, "error");
      } finally {
        setStealthBusyPath(null);
      }
    };

    const nonWorkingCount = stats.visible.length - stats.workingLiveCount;
    if (stats.workingLiveCount > 0 && nonWorkingCount === 0) {
      onConfirm({
        title: `强制中止并隐身「${title}」`,
        description: `该项目在 Agent View 中仅有 ${stats.workingLiveCount} 条正在运行中（working）的会话。\n\n确认要强制中止并隐身吗？（对话记录不会丢失）`,
        confirmLabel: "确认强停并隐身",
        danger: true,
        onConfirm: async () => {
          await runHide(true);
        },
      });
      return;
    }
    await runHide(false);
  };

  const [viewMode, setViewMode] = useState<"table" | "card">(
    initialUi.viewMode ?? "table"
  );
  const [search, setSearch] = useState(initialUi.search ?? "");
  const [stageFilter, setStageFilter] = useState<LifecycleStage | "all">(
    initialUi.stageFilter ?? "all"
  );
  const [healthFilter, setHealthFilter] = useState<HealthFilter | null>(
    initialUi.healthFilter ?? null
  );
  const [agentFilter, setAgentFilter] = useState<
    "in_agent_view" | "hidden" | null
  >(initialUi.agentFilter ?? null);
  const [sortKey, setSortKey] = useState<SortKey>(loadSavedSort);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(
    () => new Set(initialUi.selectedIds ?? [])
  );
  const [batchStage, setBatchStage] = useState<LifecycleStage>("active");
  const [colWidths, setColWidths] = useState<Record<ColKey, number>>(
    loadSavedColWidths
  );
  const [resizingCol, setResizingCol] = useState<ColKey | null>(null);
  const colWidthsRef = useRef(colWidths);
  colWidthsRef.current = colWidths;

  useEffect(() => {
    try {
      window.localStorage.setItem(COL_STORAGE_KEY, JSON.stringify(colWidths));
    } catch {
      // ignore storage quota errors
    }
  }, [colWidths]);

  // Persist filter/search/selection so navigating into a project and back keeps context
  useEffect(() => {
    const snapshot: OverviewUiSnapshot = {
      search,
      stageFilter,
      healthFilter,
      agentFilter,
      viewMode,
      selectedIds: [...selectedIds],
      scrollTop: scrollTopRef.current,
    };
    try {
      window.sessionStorage.setItem(OVERVIEW_UI_KEY, JSON.stringify(snapshot));
    } catch {
      // ignore storage quota errors
    }
  }, [search, stageFilter, healthFilter, agentFilter, viewMode, selectedIds]);

  // Wait until projects have loaded, otherwise the empty list clamps scrollTop to 0.
  useLayoutEffect(() => {
    if (scrollRestored.current || projects.length === 0 || !scrollRef.current) return;
    scrollRef.current.scrollTop = scrollTopRef.current;
    scrollRestored.current = true;
  }, [projects]);

  const handleContentScroll = (e: React.UIEvent<HTMLDivElement>) => {
    scrollTopRef.current = e.currentTarget.scrollTop;
    try {
      const raw = window.sessionStorage.getItem(OVERVIEW_UI_KEY);
      const snapshot = raw ? JSON.parse(raw) : {};
      snapshot.scrollTop = scrollTopRef.current;
      window.sessionStorage.setItem(OVERVIEW_UI_KEY, JSON.stringify(snapshot));
    } catch {
      // ignore storage quota errors
    }
  };

  const startResize = (key: ColKey, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = colWidthsRef.current[key];
    const { min, max } = COL_LIMITS[key];
    setResizingCol(key);
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";

    const onMove = (ev: MouseEvent) => {
      const next = Math.min(
        max,
        Math.max(min, Math.round(startW + (ev.clientX - startX)))
      );
      setColWidths((prev) =>
        prev[key] === next ? prev : { ...prev, [key]: next }
      );
    };

    const onUp = () => {
      setResizingCol(null);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const resetColWidths = () => setColWidths(defaultColWidths());

  const totalTableWidth =
    36 +
    (Object.keys(COL_LIMITS) as ColKey[]).reduce(
      (sum, k) => sum + colWidths[k],
      0
    );

  const stageCounts = useMemo(() => {
    const counts: Record<string, number> = { all: 0 };
    for (const s of STAGE_ORDER) counts[s] = 0;
    for (const p of projects) {
      counts[p.stage] = (counts[p.stage] ?? 0) + 1;
      if (p.stage !== "archived") counts.all += 1;
    }
    return counts;
  }, [projects]);

  const includeArchived = stageFilter === "archived";

  const agentCounts = useMemo(() => {
    let inView = 0;
    let hidden = 0;
    for (const p of projects) {
      if (!includeArchived && p.stage === "archived") continue;
      const stats = getProjectStealthStats(stealthOverview, p.path);
      if (stats.visible.length > 0) inView += 1;
      if (stats.hidden.length > 0) hidden += 1;
    }
    return { inView, hidden };
  }, [projects, stealthOverview, includeArchived]);

  const summaryStats = useMemo(() => {
    const nonArchived = projects.filter((p) => p.stage !== "archived");
    const pendingChanges = nonArchived.reduce(
      (sum, p) => sum + p.openChangeCount + p.inProgressChangeCount,
      0
    );
    const highChanges = nonArchived.reduce(
      (sum, p) => sum + p.highPriorityCount,
      0
    );
    return {
      total: nonArchived.length,
      active: stageCounts.active ?? 0,
      pendingChanges,
      highChanges,
    };
  }, [projects, stageCounts]);

  useEffect(() => {
    try {
      window.localStorage.setItem(SORT_STORAGE_KEY, sortKey);
    } catch {}
  }, [sortKey]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = projects.filter((p) => {
      if (stageFilter === "all") {
        if (p.stage === "archived") return false;
      } else if (p.stage !== stageFilter) {
        return false;
      }
      if (healthFilter && !matchesHealthFilter(p, healthFilter)) {
        return false;
      }
      if (agentFilter) {
        const stats = getProjectStealthStats(stealthOverview, p.path);
        if (agentFilter === "in_agent_view" && stats.visible.length === 0) {
          return false;
        }
        if (agentFilter === "hidden" && stats.hidden.length === 0) {
          return false;
        }
      }
      if (q) {
        const hay = [
          p.displayName ?? "",
          p.folderName,
          p.path,
          p.currentFocus,
          p.nextChange?.title ?? "",
          p.tags.join(" "),
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    list.sort((a, b) => {
      if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
      switch (sortKey) {
        case "active": {
          const aTs = a.claudeActivity.lastActiveTs ?? 0;
          const bTs = b.claudeActivity.lastActiveTs ?? 0;
          if (aTs !== bTs) return bTs - aTs;
          return b.updatedAt.localeCompare(a.updatedAt);
        }
        case "changes": {
          const aCnt = a.openChangeCount + a.inProgressChangeCount;
          const bCnt = b.openChangeCount + b.inProgressChangeCount;
          if (aCnt !== bCnt) return bCnt - aCnt;
          if (a.highPriorityCount !== b.highPriorityCount) {
            return b.highPriorityCount - a.highPriorityCount;
          }
          return b.updatedAt.localeCompare(a.updatedAt);
        }
        case "name":
          return projectTitle(a).localeCompare(projectTitle(b), "zh-CN");
        case "updated":
        default:
          return b.updatedAt.localeCompare(a.updatedAt);
      }
    });
    return list;
  }, [
    projects,
    search,
    stageFilter,
    healthFilter,
    agentFilter,
    stealthOverview,
    sortKey,
  ]);

  const selectedList = useMemo(
    () => projects.filter((p) => selectedIds.has(p.id)),
    [projects, selectedIds]
  );

  const allFilteredSelected =
    filtered.length > 0 && filtered.every((p) => selectedIds.has(p.id));

  const toggleAllFiltered = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allFilteredSelected) {
        filtered.forEach((p) => next.delete(p.id));
      } else {
        filtered.forEach((p) => next.add(p.id));
      }
      return next;
    });
  };

  const toggleOne = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleBatchStage = async () => {
    if (selectedList.length === 0) return;
    try {
      const rep = await api.batchUpdateStage(
        selectedList.map((p) => p.id),
        batchStage
      );
      setSelectedIds(new Set());
      onBatchDone();
      onToast(
        `批量修改阶段完成：成功 ${rep.succeeded} 个（${STAGE_META[batchStage].label}）`,
        "success"
      );
    } catch (err) {
      onToast(`批量改阶段失败: ${String(err)}`, "error");
    }
  };

  const handleBatchBgIsolation = () => {
    if (selectedList.length === 0) return;
    onConfirm({
      title: `批量写入 worktree.bgIsolation = "none"（${selectedList.length} 个项目）`,
      description:
        "将以无损 JSON 合并方式为所选项目写入该配置（跳过路径失效目录，保留文件内原有其他配置）。请选择写入目标：",
      confirmLabel: "批量写入",
      choices: [
        {
          value: "shared",
          label: ".claude/settings.json（项目共享，默认）",
          description: "与现有项目配置保持一致",
        },
        {
          value: "local",
          label: ".claude/settings.local.json（仅本机生效）",
          description: "不改动仓库共享配置文件",
        },
      ],
      defaultChoice: "shared",
      onConfirm: async (picked) => {
        try {
          const rep = await api.batchSetBgIsolationNone(
            selectedList.map((p) => p.id),
            (picked as "shared" | "local") ?? "shared"
          );
          setSelectedIds(new Set());
          onBatchDone();
          onToast(
            `批量写入完成：成功 ${rep.succeeded}，跳过 ${rep.skipped}，失败 ${rep.failed}`,
            rep.failed > 0 ? "error" : "success"
          );
        } catch (err) {
          onToast(`批量写入失败: ${String(err)}`, "error");
        }
      },
    });
  };

  const handleBatchCodegraph = () => {
    const eligible = selectedList.filter(
      (p) =>
        !p.isMissing &&
        p.projectKind !== "general" &&
        !p.health.codegraph.exists
    );
    if (eligible.length === 0) {
      onToast("所选项目均已建有 CodeGraph 索引或路径失效", "info");
      return;
    }
    onConfirm({
      title: `批量串行执行 codegraph init（${eligible.length} 个项目）`,
      description: `已自动过滤已有索引的项目，将为以下 ${eligible.length} 个项目逐个排队建索引（右下角任务抽屉可查看实时进度）：\n${eligible
        .slice(0, 8)
        .map((p) => `• ${projectTitle(p)}`)
        .join("\n")}${eligible.length > 8 ? `\n...等共 ${eligible.length} 个` : ""}`,
      confirmLabel: "开始排队执行",
      onConfirm: async () => {
        try {
          await api.startBatchCodegraphJob(eligible.map((p) => p.id));
          setSelectedIds(new Set());
          onToast(
            `已启动 ${eligible.length} 个项目的 CodeGraph 串行初始化队列`,
            "info"
          );
        } catch (err) {
          onToast(`启动批量任务失败: ${String(err)}`, "error");
        }
      },
    });
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Calm 2-Layer Header */}
      <div className="shrink-0 space-y-2.5 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 py-3.5">
        {/* Layer 1: Title + Inline Summary + Search/Filter/Actions */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-base font-semibold tracking-tight text-[var(--text-primary)]">
              项目总览
            </h1>
            <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
              <span>
                <strong className="font-mono text-[var(--text-primary)]">
                  {filtered.length}
                </strong>
                {filtered.length !== (includeArchived ? stageCounts.archived : summaryStats.total) && (
                  <span className="font-mono opacity-65">
                    /{includeArchived ? stageCounts.archived : summaryStats.total}
                  </span>
                )}
              </span>
              <span>·</span>
              <button
                onClick={() =>
                  setStageFilter((cur) => (cur === "active" ? "all" : "active"))
                }
                className="transition hover:text-emerald-600 dark:hover:text-emerald-400"
              >
                <strong className="font-mono text-emerald-600 dark:text-emerald-400">
                  {summaryStats.active}
                </strong>{" "}
                进行中
              </button>
              {summaryStats.pendingChanges > 0 && (
                <>
                  <span>·</span>
                  <button
                    onClick={onOpenChangePool}
                    className="transition hover:text-sky-600 dark:hover:text-sky-400"
                  >
                    <strong
                      className={`font-mono ${
                        summaryStats.highChanges > 0
                          ? "text-rose-500"
                          : "text-sky-600 dark:text-sky-400"
                      }`}
                    >
                      {summaryStats.pendingChanges}
                    </strong>{" "}
                    待改
                  </button>
                </>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {/* Search */}
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                data-search-input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索项目..."
                className="w-44 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1.5 pr-6 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition focus:w-56 focus:border-sky-500 focus:outline-none"
              />
              {search && (
                <button
                  onClick={() => setSearch("")}
                  className="absolute top-1/2 right-2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {/* Health & Delivery Filter Popover */}
            <div className="relative" ref={filterRef}>
              <button
                onClick={() => setFilterOpen((v) => !v)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                  healthFilter
                    ? "border-amber-500/45 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                    : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                }`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                <span>{healthFilter ? HEALTH_LABEL_MAP[healthFilter] : "筛选"}</span>
                <ChevronDown className="h-3 w-3 opacity-65" />
              </button>

              {filterOpen && (
                <div className="absolute right-0 z-30 mt-1.5 w-64 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-2 shadow-xl">
                  {HEALTH_GROUPS.map((group, gi) => (
                    <div
                      key={group.title}
                      className={gi > 0 ? "mt-2 border-t border-[var(--border-hairline)] pt-2" : ""}
                    >
                      <div className="px-2 pb-1 text-[10px] font-semibold tracking-wider text-[var(--text-muted)] uppercase">
                        {group.title}
                      </div>
                      <div className="space-y-0.5">
                        {group.items.map((item) => {
                          const active = healthFilter === item.id;
                          const count = projects.filter(
                            (p) =>
                              (includeArchived || p.stage !== "archived") &&
                              matchesHealthFilter(p, item.id)
                          ).length;
                          return (
                            <button
                              key={item.id}
                              onClick={() => {
                                setHealthFilter(active ? null : item.id);
                                setFilterOpen(false);
                              }}
                              className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-xs transition ${
                                active
                                  ? "bg-amber-500/12 font-medium text-amber-700 dark:text-amber-300"
                                  : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                              }`}
                            >
                              <span>{item.label}</span>
                              <span className="font-mono text-[11px] opacity-65">
                                {count}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                  {healthFilter && (
                    <div className="mt-2 border-t border-[var(--border-hairline)] pt-1.5">
                      <button
                        onClick={() => {
                          setHealthFilter(null);
                          setFilterOpen(false);
                        }}
                        className="w-full rounded-lg py-1 text-center text-[11px] font-medium text-sky-600 hover:bg-sky-500/10 dark:text-sky-400"
                      >
                        清除筛选
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Sort */}
            <div className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-xs text-[var(--text-secondary)]">
              <ArrowUpDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              <select
                value={sortKey}
                onChange={(e) => setSortKey(e.target.value as SortKey)}
                title="排序方式（置顶项目始终排在最前）"
                className="cursor-pointer bg-transparent text-xs text-[var(--text-primary)] focus:outline-none"
              >
                <option value="active">最近活跃</option>
                <option value="changes">待改数</option>
                <option value="updated">最近更新</option>
                <option value="name">名称 A-Z</option>
              </select>
            </div>

            {/* View Switch */}
            <div className="flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5">
              <button
                onClick={() => setViewMode("table")}
                title="表格视图"
                className={`rounded-md p-1.5 transition ${
                  viewMode === "table"
                    ? "bg-[var(--surface-panel)] text-sky-600 shadow-xs dark:text-sky-400"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <TableIcon className="h-3.5 w-3.5" />
              </button>
              <button
                onClick={() => setViewMode("card")}
                title="卡片视图"
                className={`rounded-md p-1.5 transition ${
                  viewMode === "card"
                    ? "bg-[var(--surface-panel)] text-sky-600 shadow-xs dark:text-sky-400"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <LayoutGrid className="h-3.5 w-3.5" />
              </button>
            </div>

            {viewMode === "table" && (
              <button
                onClick={resetColWidths}
                title="重置列宽（可拖动表头边缘调整）"
                className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              >
                <RotateCcw className="h-3.5 w-3.5" />
              </button>
            )}

            {/* Batch Import */}
            <button
              onClick={onAddManualProject}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
            >
              <FolderPlus className="h-3.5 w-3.5 text-sky-500" />
              导入
            </button>

            {/* New Project */}
            <button
              onClick={onNewProject}
              className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white shadow-xs transition hover:bg-emerald-700"
            >
              <Plus className="h-3.5 w-3.5" />
              新建
            </button>
          </div>
        </div>

        {/* Layer 2: Stage Tabs + Right-side Agent View Toggles */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-0.5">
            <button
              onClick={() => setStageFilter("all")}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                stageFilter === "all"
                  ? "bg-sky-500/12 text-sky-700 dark:text-sky-300"
                  : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              }`}
            >
              全部
              <span className="ml-1 font-mono text-[10px] opacity-65">
                {stageCounts.all}
              </span>
            </button>
            {STAGE_ORDER.map((stage) => {
              const meta = STAGE_META[stage];
              const active = stageFilter === stage;
              const cnt = stageCounts[stage] ?? 0;
              if (stage === "archived" && cnt === 0 && !active) return null;
              return (
                <button
                  key={stage}
                  onClick={() => setStageFilter(stage)}
                  className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition ${
                    active
                      ? "bg-[var(--surface-subtle)] text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${meta.dotClass} ${
                      active ? "opacity-100" : "opacity-65"
                    }`}
                  />
                  {meta.label}
                  {cnt > 0 && (
                    <span className="font-mono text-[10px] opacity-60">
                      {cnt}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-1.5">
            <button
              onClick={() =>
                setAgentFilter((cur) =>
                  cur === "in_agent_view" ? null : "in_agent_view"
                )
              }
              title="筛选在 Claude Agent View 中有会话记录的项目"
              className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition ${
                agentFilter === "in_agent_view"
                  ? "bg-sky-500/15 text-sky-700 dark:text-sky-300"
                  : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
              }`}
            >
              Agent View
              <span className="font-mono text-[10px] opacity-65">
                {agentCounts.inView}
              </span>
            </button>

            <button
              onClick={() =>
                setAgentFilter((cur) => (cur === "hidden" ? null : "hidden"))
              }
              title="筛选当前已隐身的项目"
              className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition ${
                agentFilter === "hidden"
                  ? "bg-violet-500/15 text-violet-700 dark:text-violet-300"
                  : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
              }`}
            >
              已隐身
              <span className="font-mono text-[10px] opacity-65">
                {agentCounts.hidden}
              </span>
            </button>

            {(healthFilter || agentFilter) && (
              <button
                onClick={() => {
                  setHealthFilter(null);
                  setAgentFilter(null);
                }}
                title="清除所有筛选条件"
                className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Main Content */}
      <div
        ref={scrollRef}
        onScroll={handleContentScroll}
        className="flex-1 overflow-y-auto px-6 py-4"
      >
        {filtered.length === 0 ? (
          <div className="flex h-60 flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-hairline)] text-center">
            <p className="text-sm font-medium text-[var(--text-secondary)]">
              当前筛选条件下没有匹配的项目
            </p>
            {(healthFilter || agentFilter || search || stageFilter !== "all") && (
              <button
                onClick={() => {
                  setSearch("");
                  setStageFilter("all");
                  setHealthFilter(null);
                  setAgentFilter(null);
                }}
                className="mt-2 text-xs font-medium text-sky-600 hover:underline dark:text-sky-400"
              >
                重置筛选
              </button>
            )}
          </div>
        ) : viewMode === "table" ? (
          <div className="overflow-x-auto rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
            <table
              style={{ width: `${totalTableWidth}px`, minWidth: "100%" }}
              className="table-fixed border-collapse text-left text-sm"
            >
              <colgroup>
                <col style={{ width: "36px" }} />
                <col style={{ width: `${colWidths.project}px` }} />
                <col style={{ width: `${colWidths.stage}px` }} />
                <col style={{ width: `${colWidths.health}px` }} />
                <col style={{ width: `${colWidths.delivery}px` }} />
                <col style={{ width: `${colWidths.focus}px` }} />
                <col style={{ width: `${colWidths.active}px` }} />
                <col style={{ width: `${colWidths.changes}px` }} />
                <col style={{ width: `${colWidths.actions}px` }} />
              </colgroup>
              <thead>
                <tr className="border-b border-[var(--border-hairline)] bg-[var(--surface-subtle)]/35 text-[11px] font-medium text-[var(--text-muted)]">
                  <th className="py-2.5 pr-1 pl-3.5 text-center">
                    <input
                      type="checkbox"
                      checked={allFilteredSelected}
                      onChange={toggleAllFiltered}
                      title="全选当前列表"
                      className="rounded border-[var(--border-hairline)] accent-sky-600"
                    />
                  </th>
                  {(
                    [
                      ["project", "项目", "text-left"],
                      ["stage", "阶段", "text-left"],
                      ["health", "基建", "text-left"],
                      ["delivery", "交付", "text-left"],
                      ["focus", "下一步", "text-left"],
                      ["active", "活跃", "text-left"],
                      ["changes", "待改", "text-center"],
                      ["actions", "", "text-right"],
                    ] as const
                  ).map(([key, label, align]) => (
                    <th
                      key={key}
                      className={`group/col relative select-none truncate px-2.5 py-2.5 ${align}`}
                    >
                      <span className="block truncate">{label}</span>
                      <div
                        onMouseDown={(e) => startResize(key, e)}
                        onDoubleClick={resetColWidths}
                        title="拖动调整列宽（双击重置）"
                        className="absolute top-0 right-0 bottom-0 z-10 flex w-2.5 cursor-col-resize items-center justify-center"
                      >
                        <div
                          className={`h-3.5 w-0.5 rounded-full transition ${
                            resizingCol === key
                              ? "h-full bg-sky-500"
                              : "bg-transparent group-hover/col:bg-sky-400/70"
                          }`}
                        />
                      </div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-hairline)]/70">
                {filtered.map((p) => {
                  const title = projectTitle(p);
                  const pending = p.openChangeCount + p.inProgressChangeCount;
                  const checked = selectedIds.has(p.id);
                  const stealthStats = getProjectStealthStats(
                    stealthOverview,
                    p.path
                  );
                  const hasAnyAgents =
                    stealthStats.visible.length > 0 ||
                    stealthStats.hidden.length > 0;
                  const isStealthHiddenOnly =
                    stealthStats.hidden.length > 0 &&
                    stealthStats.visible.length === 0;
                  return (
                    <tr
                      key={p.id}
                      onClick={() => onOpenProject(p.id)}
                      className={`group cursor-pointer transition hover:bg-[var(--surface-subtle)]/50 ${
                        checked ? "bg-sky-500/6" : ""
                      }`}
                    >
                      <td
                        className="py-3 pr-1 pl-3.5 text-center"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleOne(p.id)}
                          className="rounded border-[var(--border-hairline)] accent-sky-600"
                        />
                      </td>

                      {/* Single-line clean project cell (full path in tooltip) */}
                      <td className="overflow-hidden px-2.5 py-3">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              onTogglePin(p);
                            }}
                            title={p.isPinned ? "取消置顶" : "置顶项目"}
                            className={`shrink-0 rounded p-0.5 transition ${
                              p.isPinned
                                ? "text-amber-500"
                                : "text-[var(--text-muted)]/35 opacity-0 group-hover:opacity-100 hover:text-amber-500"
                            }`}
                          >
                            <Pin
                              className={`h-3 w-3 ${
                                p.isPinned ? "fill-amber-500" : ""
                              }`}
                            />
                          </button>
                          <span
                            className="truncate text-[13px] font-medium text-[var(--text-primary)] group-hover:text-sky-600 dark:group-hover:text-sky-400"
                            title={p.path}
                          >
                            {title}
                          </span>
                          {p.isMissing && (
                            <span
                              title="目录不可访问，点击进入重定位"
                              className="shrink-0 text-rose-500"
                            >
                              <AlertTriangle className="h-3.5 w-3.5" />
                            </span>
                          )}
                          {stealthStats.hidden.length > 0 ? (
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                api
                                  .restoreProjectAgentSessions(p.path, null)
                                  .then((rep) => {
                                    onToast(
                                      `【${title}】${rep.message}`,
                                      rep.failed.length > 0
                                        ? "error"
                                        : "success"
                                    );
                                    onStealthChanged();
                                  })
                                  .catch((err) =>
                                    onToast(`恢复失败: ${String(err)}`, "error")
                                  );
                              }}
                              title={`该项目有 ${stealthStats.hidden.length} 条会话处于隐身中，点击恢复`}
                              className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-violet-500/12 px-1.5 py-0.5 font-mono text-[10px] font-medium text-violet-700 hover:bg-violet-500/20 dark:text-violet-300"
                            >
                              <EyeOff className="h-2.5 w-2.5" />
                              {stealthStats.hidden.length}
                            </button>
                          ) : stealthStats.liveCount > 0 ? (
                            <span
                              title={`Claude Agent View 中有 ${stealthStats.liveCount} 个活进程`}
                              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-sky-700 dark:text-sky-300"
                            >
                              <span
                                className={`h-1.5 w-1.5 rounded-full ${
                                  stealthStats.workingLiveCount > 0
                                    ? "animate-pulse bg-emerald-500"
                                    : "bg-sky-500"
                                }`}
                              />
                              {stealthStats.liveCount}
                            </span>
                          ) : stealthStats.activeInViewCount > 0 ? (
                            <span
                              title={`在 Claude Agent View 面板置顶或等待中（${stealthStats.activeInViewCount} 条）`}
                              className="h-2 w-2 shrink-0 rounded-full bg-amber-500/80"
                            />
                          ) : null}
                        </div>
                      </td>

                      {/* Quiet borderless stage selector */}
                      <td
                        className="overflow-hidden px-2 py-3"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div className="inline-flex w-full items-center gap-1.5 rounded-md px-1.5 py-0.5 transition hover:bg-[var(--surface-subtle)]">
                          <span
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${STAGE_META[p.stage].dotClass}`}
                          />
                          <select
                            value={p.stage}
                            onChange={(e) =>
                              onQuickChangeStage(
                                p.id,
                                e.target.value as LifecycleStage
                              )
                            }
                            className="w-full cursor-pointer bg-transparent text-xs text-[var(--text-secondary)] focus:outline-none"
                          >
                            {STAGE_ORDER.map((s) => (
                              <option
                                key={s}
                                value={s}
                                className="bg-[var(--surface-panel)] text-[var(--text-primary)]"
                              >
                                {STAGE_META[s].label}
                              </option>
                            ))}
                          </select>
                        </div>
                      </td>

                      {/* Engineering health, or a quiet kind badge for general projects */}
                      <td className="overflow-hidden px-2 py-3">
                        {p.isMissing ? (
                          <span className="text-xs text-[var(--text-muted)]/50">
                            —
                          </span>
                        ) : p.projectKind === "general" ? (
                          <span
                            title="普通项目：不参与 Git / CodeGraph / 交付检查"
                            className={`inline-flex rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${PROJECT_KIND_META.general.badgeClass}`}
                          >
                            {PROJECT_KIND_META.general.label}
                          </span>
                        ) : (
                          <HealthIconStrip health={p.health} />
                        )}
                      </td>

                      {/* Quiet Delivery Indicator */}
                      <td className="overflow-hidden px-2 py-3">
                        {p.projectKind === "general" ? (
                          <span className="text-xs text-[var(--text-muted)]/50">
                            —
                          </span>
                        ) : (
                          <DeliveryCompactIndicator project={p} />
                        )}
                      </td>

                      {/* Derived next step */}
                      <td className="overflow-hidden px-2.5 py-3">
                        {p.nextChange ? (
                          <span
                            className="flex items-center gap-1.5"
                            title={[
                              `${PRIORITY_META[p.nextChange.priority].label}优先级 · ${STATUS_META[p.nextChange.status].label}`,
                              p.currentFocus ? `项目目标：${p.currentFocus}` : null,
                            ]
                              .filter(Boolean)
                              .join("\n")}
                          >
                            <span
                              className={`h-1.5 w-1.5 shrink-0 rounded-full ${PRIORITY_META[p.nextChange.priority].dotClass}`}
                            />
                            <span className="block truncate text-xs text-[var(--text-secondary)]">
                              {p.nextChange.title}
                            </span>
                          </span>
                        ) : (
                          <span className="text-xs text-[var(--text-muted)]/40">
                            —
                          </span>
                        )}
                      </td>

                      {/* Last Active */}
                      <td className="overflow-hidden px-2 py-3">
                        {p.claudeActivity.lastActiveTs ? (
                          <span
                            title={
                              [
                                p.claudeActivity.sessionCount > 0
                                  ? `本地会话 ${p.claudeActivity.sessionCount} 个`
                                  : null,
                                p.claudeActivity.lastPromptPreview
                                  ? `最近提示：${p.claudeActivity.lastPromptPreview}`
                                  : null,
                              ]
                                .filter(Boolean)
                                .join("\n") || undefined
                            }
                            className="block truncate font-mono text-[11px] text-[var(--text-muted)]"
                          >
                            {formatRelativeTime(p.claudeActivity.lastActiveTs)}
                          </span>
                        ) : (
                          <span className="text-xs text-[var(--text-muted)]/40">
                            —
                          </span>
                        )}
                      </td>

                      {/* Pending Changes */}
                      <td className="px-2 py-3 text-center">
                        {pending > 0 ? (
                          <span
                            className={`inline-flex rounded-full px-1.5 py-0.5 font-mono text-[11px] font-medium ${
                              p.highPriorityCount > 0
                                ? "bg-rose-500/15 text-rose-600 dark:text-rose-300"
                                : "bg-sky-500/10 text-sky-700 dark:text-sky-300"
                            }`}
                            title={`待处理 ${p.openChangeCount} · 进行中 ${p.inProgressChangeCount} · 高优 ${p.highPriorityCount}`}
                          >
                            {pending}
                          </span>
                        ) : (
                          <span className="font-mono text-[11px] text-[var(--text-muted)]/35">
                            —
                          </span>
                        )}
                      </td>

                      {/* Hover-Reveal Quick Actions */}
                      <td
                        className="py-3 pr-3 pl-1 text-right"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div
                          className={`inline-flex items-center gap-0.5 transition ${
                            isStealthHiddenOnly
                              ? "opacity-90"
                              : "opacity-0 group-hover:opacity-100"
                          }`}
                        >
                          {!p.isMissing && (
                            <>
                              <button
                                onClick={() => onOpenExplorer(p.path)}
                                title="打开目录"
                                className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                              >
                                <FolderOpen className="h-3.5 w-3.5" />
                              </button>
                              <button
                                onClick={() => onOpenEditor(p.path)}
                                title="打开编辑器"
                                className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-sky-600"
                              >
                                <Code2 className="h-3.5 w-3.5" />
                              </button>
                              <button
                                onClick={() => onOpenTerminal(p.path)}
                                title="打开终端"
                                className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                              >
                                <Terminal className="h-3.5 w-3.5" />
                              </button>
                            </>
                          )}
                          {hasAnyAgents && (
                            <button
                              onClick={() => handleToggleProjectStealth(p)}
                              disabled={stealthBusyPath === p.path}
                              title={
                                isStealthHiddenOnly
                                  ? `恢复隐身的 ${stealthStats.hidden.length} 条会话`
                                  : `隐身在 Agent View 中的 ${stealthStats.visible.length} 条会话`
                              }
                              className={`rounded-md p-1.5 transition disabled:opacity-50 ${
                                isStealthHiddenOnly
                                  ? "text-emerald-600 hover:bg-emerald-500/10 dark:text-emerald-400"
                                  : "text-[var(--text-muted)] hover:bg-violet-500/10 hover:text-violet-600 dark:hover:text-violet-300"
                              }`}
                            >
                              {isStealthHiddenOnly ? (
                                <Eye className="h-3.5 w-3.5" />
                              ) : (
                                <EyeOff className="h-3.5 w-3.5" />
                              )}
                            </button>
                          )}
                          <button
                            onClick={() => onRemoveProject(p)}
                            title="从管理器移除（不删磁盘文件）"
                            className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {filtered.map((p) => {
              const title = projectTitle(p);
              const pending = p.openChangeCount + p.inProgressChangeCount;
              const checked = selectedIds.has(p.id);
              const stealthStats = getProjectStealthStats(
                stealthOverview,
                p.path
              );
              const hasAnyAgents =
                stealthStats.visible.length > 0 ||
                stealthStats.hidden.length > 0;
              const isStealthHiddenOnly =
                stealthStats.hidden.length > 0 &&
                stealthStats.visible.length === 0;
              return (
                <div
                  key={p.id}
                  onClick={() => onOpenProject(p.id)}
                  className={`group relative flex cursor-pointer flex-col justify-between overflow-hidden rounded-xl border bg-[var(--surface-panel)] p-4 transition hover:border-sky-500/40 hover:shadow-sm ${
                    checked
                      ? "border-sky-500/60 bg-sky-500/5"
                      : "border-[var(--border-hairline)]"
                  }`}
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <input
                          type="checkbox"
                          checked={checked}
                          onClick={(e) => e.stopPropagation()}
                          onChange={() => toggleOne(p.id)}
                          className="rounded border-[var(--border-hairline)] accent-sky-600"
                        />
                        <h3
                          className="truncate text-sm font-semibold text-[var(--text-primary)] group-hover:text-sky-600 dark:group-hover:text-sky-400"
                          title={p.path}
                        >
                          {title}
                        </h3>
                        {stealthStats.hidden.length > 0 ? (
                          <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-violet-500/12 px-1.5 py-0.5 font-mono text-[10px] font-medium text-violet-700 dark:text-violet-300">
                            <EyeOff className="h-2.5 w-2.5" />
                            {stealthStats.hidden.length}
                          </span>
                        ) : stealthStats.liveCount > 0 ? (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-sky-700 dark:text-sky-300">
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                            {stealthStats.liveCount}
                          </span>
                        ) : null}
                      </div>
                      <StageBadge stage={p.stage} />
                    </div>

                    {p.isMissing ? (
                      <div className="mt-3 flex items-center gap-1.5 text-xs text-rose-500">
                        <AlertTriangle className="h-3.5 w-3.5" />
                        路径不可访问
                      </div>
                    ) : (
                      <div className="mt-3 flex items-center justify-between gap-2">
                        {p.projectKind === "general" ? (
                          <span
                            className={`inline-flex rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${PROJECT_KIND_META.general.badgeClass}`}
                          >
                            {PROJECT_KIND_META.general.label}
                          </span>
                        ) : (
                          <HealthIconStrip health={p.health} />
                        )}
                        {p.projectKind !== "general" && (
                          <DeliveryCompactIndicator project={p} />
                        )}
                      </div>
                    )}

                    <p className="mt-3 line-clamp-2 min-h-[2.25rem] text-xs leading-relaxed text-[var(--text-secondary)]">
                      {p.nextChange ? (
                        <span
                          className="flex items-start gap-1.5"
                          title={[
                            `${PRIORITY_META[p.nextChange.priority].label}优先级 · ${STATUS_META[p.nextChange.status].label}`,
                            p.currentFocus
                              ? `项目目标：${p.currentFocus}`
                              : null,
                          ]
                            .filter(Boolean)
                            .join("\n")}
                        >
                          <span
                            className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${PRIORITY_META[p.nextChange.priority].dotClass}`}
                          />
                          <span className="line-clamp-2">
                            {p.nextChange.title}
                          </span>
                        </span>
                      ) : (
                        <span className="text-[var(--text-muted)]/60">
                          暂无待改项
                        </span>
                      )}
                    </p>
                  </div>

                  <div className="mt-3 flex items-center justify-between border-t border-[var(--border-hairline)]/70 pt-2.5 text-xs">
                    <div className="flex items-center gap-2 text-[var(--text-muted)]">
                      {pending > 0 && (
                        <span>
                          待改{" "}
                          <strong
                            className={`font-mono ${
                              p.highPriorityCount > 0
                                ? "text-rose-500"
                                : "text-[var(--text-primary)]"
                            }`}
                          >
                            {pending}
                          </strong>
                        </span>
                      )}
                      {p.claudeActivity.lastActiveTs && (
                        <span className="inline-flex items-center gap-1 font-mono text-[11px]">
                          <Clock className="h-3 w-3 opacity-55" />
                          {formatRelativeTime(p.claudeActivity.lastActiveTs)}
                        </span>
                      )}
                    </div>
                    <div
                      className="flex items-center gap-0.5 opacity-60 transition group-hover:opacity-100"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {!p.isMissing && (
                        <>
                          <button
                            onClick={() => onOpenEditor(p.path)}
                            title="打开编辑器"
                            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-sky-500"
                          >
                            <Code2 className="h-3.5 w-3.5" />
                          </button>
                          <button
                            onClick={() => onOpenTerminal(p.path)}
                            title="打开终端"
                            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                          >
                            <Terminal className="h-3.5 w-3.5" />
                          </button>
                        </>
                      )}
                      {hasAnyAgents && (
                        <button
                          onClick={() => handleToggleProjectStealth(p)}
                          disabled={stealthBusyPath === p.path}
                          title={
                            isStealthHiddenOnly
                              ? `恢复隐身的 ${stealthStats.hidden.length} 条会话`
                              : `隐身在 Agent View 中的 ${stealthStats.visible.length} 条会话`
                          }
                          className={`rounded p-1 transition disabled:opacity-50 ${
                            isStealthHiddenOnly
                              ? "text-emerald-600 hover:bg-emerald-500/10 dark:text-emerald-400"
                              : "text-[var(--text-muted)] hover:bg-violet-500/10 hover:text-violet-600 dark:hover:text-violet-300"
                          }`}
                        >
                          {isStealthHiddenOnly ? (
                            <Eye className="h-3.5 w-3.5" />
                          ) : (
                            <EyeOff className="h-3.5 w-3.5" />
                          )}
                        </button>
                      )}
                      <button
                        onClick={() => onRemoveProject(p)}
                        title="从管理器移除（不删磁盘文件）"
                        className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Floating Batch Action Bar */}
      {selectedList.length > 0 && (
        <div className="shrink-0 border-t border-sky-500/35 bg-[var(--surface-panel)] px-6 py-2.5 shadow-lg">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2">
              <span className="rounded-full bg-sky-500/15 px-2.5 py-0.5 font-mono font-semibold text-sky-700 dark:text-sky-300">
                已选 {selectedList.length}
              </span>
              <button
                onClick={() => setSelectedIds(new Set())}
                className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                取消
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <div className="flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5">
                <select
                  value={batchStage}
                  onChange={(e) =>
                    setBatchStage(e.target.value as LifecycleStage)
                  }
                  className="bg-transparent px-1.5 py-0.5 text-xs text-[var(--text-primary)] focus:outline-none"
                >
                  {STAGE_ORDER.map((s) => (
                    <option key={s} value={s}>
                      {STAGE_META[s].label}
                    </option>
                  ))}
                </select>
                <button
                  onClick={handleBatchStage}
                  className="rounded-md bg-sky-600 px-2 py-1 font-medium text-white hover:bg-sky-700"
                >
                  改阶段
                </button>
              </div>

              <button
                onClick={async () => {
                  try {
                    const rep = await api.batchHideProjectAgentSessions(
                      selectedList.map((p) => p.path),
                      false
                    );
                    onToast(
                      rep.message,
                      rep.failed.length > 0 ? "error" : "success"
                    );
                    onStealthChanged();
                    setSelectedIds(new Set());
                  } catch (err) {
                    onToast(`批量隐身失败: ${String(err)}`, "error");
                  }
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-violet-500/35 bg-violet-500/10 px-2.5 py-1.5 font-medium text-violet-700 hover:bg-violet-500/20 dark:text-violet-300"
              >
                <EyeOff className="h-3.5 w-3.5" />
                隐身
              </button>

              <button
                onClick={async () => {
                  try {
                    const rep = await api.batchRestoreProjectAgentSessions(
                      selectedList.map((p) => p.path),
                      null
                    );
                    onToast(
                      rep.message,
                      rep.failed.length > 0 ? "error" : "success"
                    );
                    onStealthChanged();
                    setSelectedIds(new Set());
                  } catch (err) {
                    onToast(`批量恢复失败: ${String(err)}`, "error");
                  }
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1.5 font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
              >
                <Eye className="h-3.5 w-3.5" />
                恢复
              </button>

              <button
                onClick={async () => {
                  try {
                    const [added] = await api.batchAddProtectedProjects(
                      selectedList.map((p) => p.path)
                    );
                    onToast(
                      added > 0
                        ? `已将 ${added} 个项目加入一键隐身保护名单`
                        : "所选项目均已在保护名单中",
                      "success"
                    );
                    onStealthChanged();
                    setSelectedIds(new Set());
                  } catch (err) {
                    onToast(`加入保护名单失败: ${String(err)}`, "error");
                  }
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
              >
                <ShieldCheck className="h-3.5 w-3.5 text-violet-500" />
                加保护
              </button>

              <button
                onClick={handleBatchBgIsolation}
                className="inline-flex items-center gap-1 rounded-lg border border-sky-500/35 bg-sky-500/10 px-2.5 py-1.5 font-medium text-sky-700 hover:bg-sky-500/20 dark:text-sky-300"
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                写 bg:none
              </button>

              <button
                onClick={handleBatchCodegraph}
                className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1.5 font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
              >
                <Network className="h-3.5 w-3.5" />
                CodeGraph
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
