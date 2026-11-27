import {
  AlertTriangle,
  ArrowUpDown,
  Clock,
  Code2,
  Eye,
  EyeOff,
  FolderOpen,
  FolderPlus,
  LayoutGrid,
  ListChecks,
  Network,
  Pin,
  Plus,
  Rocket,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Table as TableIcon,
  Terminal,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import {
  STAGE_META,
  STAGE_ORDER,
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
  BgIsolationBadge,
  CodeGraphBadge,
  DeliveryBadges,
  GitBadge,
  InitBadge,
  StageBadge,
} from "./HealthBadges";

const HEALTH_CHIPS: { id: HealthFilter; label: string }[] = [
  { id: "missing_init", label: "缺 Init" },
  { id: "missing_bg_isolation", label: "未配 bg:none" },
  { id: "missing_codegraph", label: "缺 CodeGraph" },
  { id: "stale_codegraph", label: "索引滞后" },
  { id: "missing_git", label: "缺 Git" },
  { id: "dirty_git", label: "Git 有未提交" },
  { id: "missing_github", label: "未推 GitHub" },
  { id: "unpushed_commits", label: "有未推送提交" },
  { id: "needs_review", label: "待 Review" },
  { id: "missing_path", label: "路径失效" },
];

type ColKey =
  | "project"
  | "stage"
  | "health"
  | "delivery"
  | "focus"
  | "active"
  | "changes"
  | "actions";

const COL_LIMITS: Record<ColKey, { defaultWidth: number; min: number; max: number }> = {
  project: { defaultWidth: 210, min: 130, max: 520 },
  stage: { defaultWidth: 102, min: 86, max: 180 },
  health: { defaultWidth: 270, min: 170, max: 480 },
  delivery: { defaultWidth: 165, min: 100, max: 340 },
  focus: { defaultWidth: 200, min: 110, max: 520 },
  active: { defaultWidth: 94, min: 76, max: 180 },
  changes: { defaultWidth: 74, min: 62, max: 130 },
  actions: { defaultWidth: 132, min: 116, max: 200 },
};

const COL_STORAGE_KEY = "ai-pm-overview-col-widths-v1";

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
  const [stealthBusyPath, setStealthBusyPath] = useState<string | null>(null);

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
  const [viewMode, setViewMode] = useState<"table" | "card">("table");
  const [search, setSearch] = useState("");
  const [stageFilter, setStageFilter] = useState<LifecycleStage | "all">("all");
  const [showArchived, setShowArchived] = useState(false);
  const [healthFilter, setHealthFilter] = useState<HealthFilter | null>(null);
  const [sortKey, setSortKey] = useState<SortKey>(loadSavedSort);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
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
      const next = Math.min(max, Math.max(min, Math.round(startW + (ev.clientX - startX))));
      setColWidths((prev) => (prev[key] === next ? prev : { ...prev, [key]: next }));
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

  useEffect(() => {
    try {
      window.localStorage.setItem(SORT_STORAGE_KEY, sortKey);
    } catch {}
  }, [sortKey]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = projects.filter((p) => {
      if (stageFilter === "all") {
        if (!showArchived && p.stage === "archived") return false;
      } else if (p.stage !== stageFilter) {
        return false;
      }
      if (healthFilter && !matchesHealthFilter(p, healthFilter)) {
        return false;
      }
      if (q) {
        const hay = [
          p.displayName ?? "",
          p.folderName,
          p.path,
          p.currentFocus,
          p.tags.join(" "),
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    list.sort((a, b) => {
      // Pinned projects always float to the top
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
  }, [projects, search, stageFilter, showArchived, healthFilter, sortKey]);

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
      (p) => !p.isMissing && !p.health.codegraph.exists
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

  const kpiStats = useMemo(() => {
    const nonArchived = projects.filter((p) => p.stage !== "archived");
    const activeCount = nonArchived.filter((p) => p.stage === "active").length;
    const missingInfra = nonArchived.filter(
      (p) =>
        !p.isMissing &&
        (!p.health.git.initialized ||
          !p.health.aiInit.initialized ||
          !p.health.codegraph.exists)
    ).length;
    const deliveryAttention = nonArchived.filter(
      (p) =>
        matchesHealthFilter(p, "unpushed_commits") ||
        matchesHealthFilter(p, "missing_github") ||
        matchesHealthFilter(p, "needs_review")
    ).length;
    const pendingChanges = nonArchived.reduce(
      (sum, p) => sum + p.openChangeCount + p.inProgressChangeCount,
      0
    );
    const highChanges = nonArchived.reduce(
      (sum, p) => sum + p.highPriorityCount,
      0
    );
    return {
      activeCount,
      missingInfra,
      deliveryAttention,
      pendingChanges,
      highChanges,
    };
  }, [projects]);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Top Toolbar */}
      <div className="shrink-0 space-y-3 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 py-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-[var(--text-primary)]">
              项目总览
            </h1>
            <p className="text-xs text-[var(--text-muted)]">
              共显示 {filtered.length} 个项目（总追踪 {projects.length} 个）
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Search */}
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索项目名、路径、标签、焦点..."
                className="w-56 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1.5 pr-7 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-sky-500 focus:outline-none"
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

            {/* Sort dropdown */}
            <div className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-xs text-[var(--text-secondary)]">
              <ArrowUpDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              <select
                value={sortKey}
                onChange={(e) => setSortKey(e.target.value as SortKey)}
                title="排序方式（置顶项目始终排在最前）"
                className="cursor-pointer bg-transparent text-xs text-[var(--text-primary)] focus:outline-none"
              >
                <option value="active">最近活跃优先</option>
                <option value="changes">待改数优先</option>
                <option value="updated">最近更新时间</option>
                <option value="name">名称 A-Z</option>
              </select>
            </div>

            {/* Table / Card Switch */}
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
                title="重置各列默认宽度（可拖动表头右边缘自由调整列宽）"
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                重置列宽
              </button>
            )}

            {/* Import Existing Dir */}
            <button
              onClick={onAddManualProject}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
            >
              <FolderPlus className="h-3.5 w-3.5 text-sky-500" />
              导入目录
            </button>

            {/* New AI Project Scaffold */}
            <button
              onClick={onNewProject}
              className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white shadow-xs transition hover:bg-emerald-700"
            >
              <Plus className="h-3.5 w-3.5" />
              新建项目
            </button>
          </div>
        </div>

        {/* 4-Card Interactive KPI Filter Strip */}
        <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
          <button
            onClick={() => {
              setHealthFilter(null);
              setStageFilter((cur) => (cur === "active" ? "all" : "active"));
            }}
            className={`flex items-center justify-between rounded-xl border px-3.5 py-2.5 text-left transition ${
              stageFilter === "active" && !healthFilter
                ? "border-emerald-500/50 bg-emerald-500/12 shadow-xs"
                : "border-[var(--border-hairline)] bg-[var(--surface-base)]/80 hover:border-emerald-500/35 hover:bg-emerald-500/5"
            }`}
          >
            <div>
              <div className="text-[11px] font-medium text-[var(--text-muted)]">
                开发中项目
              </div>
              <div className="mt-0.5 font-mono text-lg font-bold text-emerald-600 dark:text-emerald-400">
                {kpiStats.activeCount}
              </div>
            </div>
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
              <Rocket className="h-4 w-4" />
            </div>
          </button>

          <button
            onClick={() => {
              setStageFilter("all");
              setHealthFilter((cur) =>
                cur === "missing_init" ? null : "missing_init"
              );
            }}
            className={`flex items-center justify-between rounded-xl border px-3.5 py-2.5 text-left transition ${
              healthFilter === "missing_init"
                ? "border-violet-500/50 bg-violet-500/12 shadow-xs"
                : "border-[var(--border-hairline)] bg-[var(--surface-base)]/80 hover:border-violet-500/35 hover:bg-violet-500/5"
            }`}
          >
            <div>
              <div className="text-[11px] font-medium text-[var(--text-muted)]">
                基建待补项目
              </div>
              <div className="mt-0.5 font-mono text-lg font-bold text-violet-600 dark:text-violet-400">
                {kpiStats.missingInfra}
              </div>
            </div>
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-violet-500/15 text-violet-600 dark:text-violet-400">
              <Wrench className="h-4 w-4" />
            </div>
          </button>

          <button
            onClick={() => {
              setStageFilter("all");
              setHealthFilter((cur) =>
                cur === "needs_review" ? "unpushed_commits" : cur === "unpushed_commits" ? null : "needs_review"
              );
            }}
            className={`flex items-center justify-between rounded-xl border px-3.5 py-2.5 text-left transition ${
              healthFilter === "needs_review" ||
              healthFilter === "unpushed_commits"
                ? "border-amber-500/50 bg-amber-500/12 shadow-xs"
                : "border-[var(--border-hairline)] bg-[var(--surface-base)]/80 hover:border-amber-500/35 hover:bg-amber-500/5"
            }`}
          >
            <div>
              <div className="text-[11px] font-medium text-[var(--text-muted)]">
                待推送 / 待 Review
              </div>
              <div className="mt-0.5 font-mono text-lg font-bold text-amber-600 dark:text-amber-400">
                {kpiStats.deliveryAttention}
              </div>
            </div>
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-amber-500/15 text-amber-600 dark:text-amber-400">
              <ShieldAlert className="h-4 w-4" />
            </div>
          </button>

          <button
            onClick={onOpenChangePool}
            className="flex items-center justify-between rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)]/80 px-3.5 py-2.5 text-left transition hover:border-sky-500/40 hover:bg-sky-500/5"
          >
            <div>
              <div className="text-[11px] font-medium text-[var(--text-muted)]">
                未完成待改项
                {kpiStats.highChanges > 0 && (
                  <span className="ml-1 text-rose-500">
                    ({kpiStats.highChanges} 高优)
                  </span>
                )}
              </div>
              <div className="mt-0.5 font-mono text-lg font-bold text-sky-600 dark:text-sky-400">
                {kpiStats.pendingChanges}
              </div>
            </div>
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-sky-500/15 text-sky-600 dark:text-sky-400">
              <ListChecks className="h-4 w-4" />
            </div>
          </button>
        </div>

        {/* Stage Pills + Archived Toggle */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              onClick={() => setStageFilter("all")}
              className={`rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                stageFilter === "all"
                  ? "border-sky-500/40 bg-sky-500/12 text-sky-700 dark:text-sky-300"
                  : "border-[var(--border-hairline)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
              }`}
            >
              全部 <span className="ml-0.5 font-mono opacity-75">{stageCounts.all}</span>
            </button>
            {STAGE_ORDER.filter((s) => s !== "archived").map((stage) => {
              const meta = STAGE_META[stage];
              const active = stageFilter === stage;
              return (
                <button
                  key={stage}
                  onClick={() => setStageFilter(stage)}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                    active
                      ? meta.selectClass
                      : "border-[var(--border-hairline)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                  }`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${meta.dotClass}`} />
                  {meta.label}
                  <span className="font-mono opacity-70">{stageCounts[stage]}</span>
                </button>
              );
            })}
          </div>

          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-[var(--text-secondary)] select-none">
            <input
              type="checkbox"
              checked={showArchived || stageFilter === "archived"}
              onChange={(e) => {
                setShowArchived(e.target.checked);
                if (!e.target.checked && stageFilter === "archived") {
                  setStageFilter("all");
                }
              }}
              className="rounded border-[var(--border-hairline)] accent-sky-600"
            />
            显示已归档 ({stageCounts.archived})
          </label>
        </div>

        {/* Health Filter Chips */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-[11px] font-medium text-[var(--text-muted)]">
            基建筛选：
          </span>
          {HEALTH_CHIPS.map((chip) => {
            const active = healthFilter === chip.id;
            const count = projects.filter(
              (p) =>
                (showArchived || p.stage !== "archived") &&
                matchesHealthFilter(p, chip.id)
            ).length;
            return (
              <button
                key={chip.id}
                onClick={() => setHealthFilter(active ? null : chip.id)}
                className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition ${
                  active
                    ? "border-amber-500/50 bg-amber-500/15 text-amber-700 dark:text-amber-300"
                    : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                }`}
              >
                {chip.label}
                <span className="ml-1 font-mono opacity-70">{count}</span>
              </button>
            );
          })}
          {healthFilter && (
            <button
              onClick={() => setHealthFilter(null)}
              className="ml-1 text-[11px] text-sky-600 hover:underline dark:text-sky-400"
            >
              清除筛选
            </button>
          )}
        </div>
      </div>

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto p-5">
        {filtered.length === 0 ? (
          <div className="flex h-64 flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-hairline)] text-center">
            <p className="text-sm font-medium text-[var(--text-secondary)]">
              当前筛选条件下没有匹配的项目
            </p>
            <p className="mt-1 text-xs text-[var(--text-muted)]">
              可清除筛选条件，或在「扫描与设置」中新增扫描根目录
            </p>
          </div>
        ) : viewMode === "table" ? (
          <div className="overflow-x-auto rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-xs">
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
                <tr className="border-b border-[var(--border-hairline)] bg-[var(--surface-subtle)]/50 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  <th className="py-2.5 pr-1 pl-3.5 text-center">
                    <input
                      type="checkbox"
                      checked={allFilteredSelected}
                      onChange={toggleAllFiltered}
                      title="全选当前筛选结果"
                      className="rounded border-[var(--border-hairline)] accent-sky-600"
                    />
                  </th>
                  {(
                    [
                      ["project", "项目", "text-left"],
                      ["stage", "阶段", "text-left"],
                      ["health", "工程基建 (Git / Init / Graph / bg)", "text-left"],
                      ["delivery", "交付状态", "text-left"],
                      ["focus", "当前焦点", "text-left"],
                      ["active", "最近活跃", "text-left"],
                      ["changes", "待改项", "text-center"],
                      ["actions", "快捷操作", "text-right"],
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
                        title="拖动调整列宽（双击重置全部列宽）"
                        className="absolute top-0 right-0 bottom-0 z-10 flex w-2.5 cursor-col-resize items-center justify-center"
                      >
                        <div
                          className={`h-4 w-0.5 rounded-full transition ${
                            resizingCol === key
                              ? "h-full bg-sky-500"
                              : "bg-[var(--border-hairline)] group-hover/col:bg-sky-400"
                          }`}
                        />
                      </div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-hairline)]">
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
                      className={`group cursor-pointer transition hover:bg-[var(--surface-subtle)]/55 ${
                        checked ? "bg-sky-500/6" : ""
                      }`}
                    >
                      <td
                        className="py-2.5 pr-1 pl-3.5 text-center"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleOne(p.id)}
                          className="rounded border-[var(--border-hairline)] accent-sky-600"
                        />
                      </td>
                      <td className="overflow-hidden px-2.5 py-2.5">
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
                              className={`h-3.5 w-3.5 ${
                                p.isPinned ? "fill-amber-500" : ""
                              }`}
                            />
                          </button>
                          <span
                            className="truncate font-medium text-[var(--text-primary)] group-hover:text-sky-600 dark:group-hover:text-sky-400"
                            title={title}
                          >
                            {title}
                          </span>
                          {p.isMissing && (
                            <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-medium text-rose-600 dark:text-rose-300">
                              <AlertTriangle className="h-3 w-3" />
                              失效
                            </span>
                          )}
                          {stealthStats.hidden.length > 0 && (
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                api
                                  .restoreProjectAgentSessions(p.path, null)
                                  .then((rep) => {
                                    onToast(
                                      `【${title}】${rep.message}`,
                                      rep.failed.length > 0 ? "error" : "success"
                                    );
                                    onStealthChanged();
                                  })
                                  .catch((err) =>
                                    onToast(`恢复失败: ${String(err)}`, "error")
                                  );
                              }}
                              title={`该项目有 ${stealthStats.hidden.length} 条 Agent View 会话处于隐身中，点击一键恢复`}
                              className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-violet-500/35 bg-violet-500/12 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 hover:bg-violet-500/20 dark:text-violet-300"
                            >
                              <EyeOff className="h-2.5 w-2.5" />
                              隐身 {stealthStats.hidden.length}
                            </button>
                          )}
                          {p.tags.slice(0, 1).map((tag) => (
                            <span
                              key={tag}
                              className="shrink-0 rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]"
                            >
                              {tag}
                            </span>
                          ))}
                        </div>
                        <div
                          className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-muted)]"
                          title={p.path}
                        >
                          {p.path}
                        </div>
                      </td>

                      <td
                        className="overflow-hidden px-2 py-2.5"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div
                          className={`inline-flex w-full items-center gap-1.5 rounded-full border px-2 py-0.5 transition ${STAGE_META[p.stage].selectClass}`}
                        >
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
                            className="w-full cursor-pointer bg-transparent text-[11px] font-medium focus:outline-none"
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

                      <td className="overflow-hidden px-2 py-2.5">
                        {p.isMissing ? (
                          <span className="text-xs text-[var(--text-muted)]">
                            目录不可访问
                          </span>
                        ) : (
                          <div className="flex flex-wrap items-center gap-1">
                            <GitBadge git={p.health.git} />
                            <InitBadge aiInit={p.health.aiInit} />
                            <CodeGraphBadge codegraph={p.health.codegraph} />
                            <BgIsolationBadge aiInit={p.health.aiInit} />
                          </div>
                        )}
                      </td>

                      <td className="overflow-hidden px-2 py-2.5">
                        <DeliveryBadges project={p} />
                      </td>

                      <td className="overflow-hidden px-2 py-2.5">
                        {p.currentFocus ? (
                          <span
                            className="line-clamp-2 break-words text-xs text-[var(--text-secondary)]"
                            title={p.currentFocus}
                          >
                            {p.currentFocus}
                          </span>
                        ) : (
                          <span className="text-xs text-[var(--text-muted)]/60">
                            —
                          </span>
                        )}
                      </td>

                      <td className="overflow-hidden px-2 py-2.5">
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
                            className="inline-flex max-w-full items-center gap-1 truncate font-mono text-[11px] text-[var(--text-secondary)]"
                          >
                            <Clock className="h-3 w-3 shrink-0 opacity-60" />
                            <span className="truncate">
                              {formatRelativeTime(p.claudeActivity.lastActiveTs)}
                            </span>
                          </span>
                        ) : (
                          <span className="text-xs text-[var(--text-muted)]/50">
                            —
                          </span>
                        )}
                      </td>

                      <td className="px-2 py-2.5 text-center">
                        {pending > 0 ? (
                          <div className="inline-flex items-center gap-1 font-mono text-xs">
                            <span
                              className={`rounded-full px-2 py-0.5 font-semibold ${
                                p.highPriorityCount > 0
                                  ? "bg-rose-500/15 text-rose-600 dark:text-rose-300"
                                  : "bg-sky-500/12 text-sky-700 dark:text-sky-300"
                              }`}
                              title={`待处理 ${p.openChangeCount} · 进行中 ${p.inProgressChangeCount} · 高优 ${p.highPriorityCount}`}
                            >
                              {pending}
                            </span>
                          </div>
                        ) : (
                          <span className="font-mono text-xs text-[var(--text-muted)]/50">
                            0
                          </span>
                        )}
                      </td>

                      <td
                        className="py-2.5 pr-3 pl-1 text-right"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div className="inline-flex items-center gap-0.5 opacity-80 transition group-hover:opacity-100">
                          {!p.isMissing && (
                            <>
                              <button
                                onClick={() => onOpenExplorer(p.path)}
                                title="在资源管理器中打开"
                                className="rounded-md p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                              >
                                <FolderOpen className="h-3.5 w-3.5" />
                              </button>
                              <button
                                onClick={() => onOpenEditor(p.path)}
                                title="用编辑器打开"
                                className="rounded-md p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-sky-600"
                              >
                                <Code2 className="h-3.5 w-3.5" />
                              </button>
                              <button
                                onClick={() => onOpenTerminal(p.path)}
                                title="打开终端"
                                className="rounded-md p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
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
                                  ? `恢复该项目在 Agent View 中隐身的 ${stealthStats.hidden.length} 条会话`
                                  : `隐身该项目在 Agent View 中的 ${stealthStats.visible.length} 条会话`
                              }
                              className={`rounded-md p-1.5 transition disabled:opacity-50 ${
                                isStealthHiddenOnly
                                  ? "text-emerald-600 hover:bg-emerald-500/10 dark:text-emerald-400"
                                  : "text-[var(--text-secondary)] hover:bg-violet-500/10 hover:text-violet-600 dark:hover:text-violet-300"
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
                            title="从管理器删除该项目（不删磁盘文件）"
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
          <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-3">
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
                  className={`group relative flex cursor-pointer flex-col justify-between overflow-hidden rounded-xl border bg-[var(--surface-panel)] p-4 pt-4.5 shadow-xs transition hover:border-sky-500/40 hover:shadow-md ${
                    checked
                      ? "border-sky-500/60 bg-sky-500/5"
                      : "border-[var(--border-hairline)]"
                  }`}
                >
                  <div
                    className={`absolute top-0 right-0 left-0 h-[3px] ${STAGE_META[p.stage].topBarClass}`}
                  />
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 items-start gap-2">
                        <input
                          type="checkbox"
                          checked={checked}
                          onClick={(e) => e.stopPropagation()}
                          onChange={() => toggleOne(p.id)}
                          className="mt-1 rounded border-[var(--border-hairline)] accent-sky-600"
                        />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                onTogglePin(p);
                              }}
                              title={p.isPinned ? "取消置顶" : "置顶项目"}
                              className={`shrink-0 rounded p-0.5 transition ${
                                p.isPinned
                                  ? "text-amber-500"
                                  : "text-[var(--text-muted)]/40 hover:text-amber-500"
                              }`}
                            >
                              <Pin
                                className={`h-3.5 w-3.5 ${
                                  p.isPinned ? "fill-amber-500" : ""
                                }`}
                              />
                            </button>
                            <h3 className="truncate text-sm font-semibold text-[var(--text-primary)] group-hover:text-sky-600 dark:group-hover:text-sky-400">
                              {title}
                            </h3>
                            {stealthStats.hidden.length > 0 && (
                              <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-violet-500/35 bg-violet-500/12 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 dark:text-violet-300">
                                <EyeOff className="h-2.5 w-2.5" />
                                隐身 {stealthStats.hidden.length}
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-muted)]">
                            {p.path}
                          </div>
                        </div>
                      </div>
                      <StageBadge stage={p.stage} />
                    </div>

                    {p.isMissing ? (
                      <div className="mt-3 flex items-center gap-1.5 rounded-lg bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-600 dark:text-rose-300">
                        <AlertTriangle className="h-3.5 w-3.5" />
                        路径已失效，点击进入重定位
                      </div>
                    ) : (
                      <div className="mt-3 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <GitBadge git={p.health.git} />
                          <InitBadge aiInit={p.health.aiInit} />
                          <CodeGraphBadge codegraph={p.health.codegraph} />
                          <BgIsolationBadge aiInit={p.health.aiInit} />
                        </div>
                        <DeliveryBadges project={p} />
                      </div>
                    )}

                    <p className="mt-3 line-clamp-2 min-h-[2rem] text-xs leading-relaxed text-[var(--text-secondary)]">
                      {p.currentFocus || "暂未填写当前焦点"}
                    </p>
                  </div>

                  <div className="mt-3 flex items-center justify-between border-t border-[var(--border-hairline)] pt-2.5 text-xs">
                    <div className="flex items-center gap-2 text-[var(--text-muted)]">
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
                      <span>·</span>
                      <span>
                        日志 <strong className="font-mono">{p.progressCount}</strong>
                      </span>
                      {p.claudeActivity.lastActiveTs && (
                        <>
                          <span>·</span>
                          <span className="inline-flex items-center gap-0.5 font-mono">
                            <Clock className="h-3 w-3 opacity-60" />
                            {formatRelativeTime(p.claudeActivity.lastActiveTs)}
                          </span>
                        </>
                      )}
                    </div>
                    <div
                      className="flex items-center gap-1"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {!p.isMissing && (
                        <>
                          <button
                            onClick={() => onOpenEditor(p.path)}
                            title="用编辑器打开"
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
                              ? `恢复该项目隐身的 ${stealthStats.hidden.length} 条会话`
                              : `隐身该项目在 Agent View 中的 ${stealthStats.visible.length} 条会话`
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
                        title="从管理器删除该项目（不删磁盘文件）"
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
        <div className="shrink-0 border-t border-sky-500/35 bg-[var(--surface-panel)] px-6 py-3 shadow-lg">
          <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2">
              <span className="rounded-full bg-sky-500/15 px-2.5 py-0.5 font-mono font-semibold text-sky-700 dark:text-sky-300">
                已选 {selectedList.length} 个项目
              </span>
              <button
                onClick={() => setSelectedIds(new Set())}
                className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                取消选择
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {/* Batch stage */}
              <div className="flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1">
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
                  className="rounded-md bg-sky-600 px-2.5 py-1 font-medium text-white hover:bg-sky-700"
                >
                  批量改阶段
                </button>
              </div>

              {/* Batch bgIsolation */}
              <button
                onClick={handleBatchBgIsolation}
                className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-1.5 font-medium text-sky-700 hover:bg-sky-500/20 dark:text-sky-300"
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                批量写入 bg:none
              </button>

              {/* Batch codegraph init */}
              <button
                onClick={handleBatchCodegraph}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
              >
                <Network className="h-3.5 w-3.5" />
                批量 codegraph init
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
