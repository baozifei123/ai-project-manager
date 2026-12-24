import {
  FolderPlus,
  FolderSearch,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Square,
  Star,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../../api";
import {
  STAGE_META,
  type LifecycleStage,
  type ScanProgressEvent,
  type ScanRoot,
} from "../../types";
import { WORKBENCH_TEMP_FILTERS } from "../../lib/overviewUtils";
import type { HealthFilter } from "../../lib/promptBundle";
import type { ProjectTemperatureTier } from "../../lib/reportInsights";

export interface OverviewActiveFilterItem {
  id: string;
  label: string;
}

export function buildActiveFilterSummary(params: {
  search: string;
  stageFilter: LifecycleStage | "all";
  starredOnly: boolean;
  attentionOnly: boolean;
  healthFilter: HealthFilter | null;
  healthLabelMap: Record<HealthFilter, string>;
  temperatureFilter: ProjectTemperatureTier | null;
  agentFilter: "live" | "in_agent_view" | "hidden" | null;
  tagFilter: string | null;
}): OverviewActiveFilterItem[] {
  const items: OverviewActiveFilterItem[] = [];
  if (params.search.trim()) {
    items.push({ id: "search", label: `关键词：“${params.search.trim()}”` });
  }
  if (params.starredOnly) {
    items.push({ id: "starred", label: "仅看收藏" });
  }
  if (params.stageFilter !== "all") {
    items.push({
      id: "stage",
      label: `阶段：${STAGE_META[params.stageFilter].label}`,
    });
  }
  if (params.attentionOnly) {
    items.push({ id: "attention", label: "仅看需关注" });
  }
  if (params.healthFilter) {
    items.push({
      id: "health",
      label: `健康：${params.healthLabelMap[params.healthFilter] ?? params.healthFilter}`,
    });
  }
  if (params.temperatureFilter) {
    const tempLabel =
      WORKBENCH_TEMP_FILTERS.find((t) => t.tier === params.temperatureFilter)
        ?.label ?? params.temperatureFilter;
    items.push({ id: "temperature", label: `温冷：${tempLabel}` });
  }
  if (params.agentFilter) {
    const agentLabel =
      params.agentFilter === "live"
        ? "有活跃会话"
        : params.agentFilter === "in_agent_view"
        ? "Claude 活跃"
        : "有已归档会话";
    items.push({ id: "agent", label: `会话：${agentLabel}` });
  }
  if (params.tagFilter) {
    items.push({ id: "tag", label: `标签：#${params.tagFilter}` });
  }
  return items;
}

export function OverviewEmptyState({
  totalProjectCount,
  scanning = false,
  scanCancelling = false,
  scanProgress = null,
  starredOnly,
  search,
  activeFilters,
  onClearAllFilters,
  onScanAll,
  onCancelScan,
  onAddManualProject,
  onNewProject,
  onBatchDone,
  onToast,
}: {
  totalProjectCount: number;
  scanning?: boolean;
  scanCancelling?: boolean;
  scanProgress?: ScanProgressEvent | null;
  starredOnly: boolean;
  search: string;
  activeFilters: OverviewActiveFilterItem[];
  onClearAllFilters: () => void;
  onScanAll?: () => void;
  onCancelScan?: () => void;
  onAddManualProject: () => void;
  onNewProject: () => void;
  onBatchDone: (fastOnly?: boolean) => void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}) {
  const [scanRoots, setScanRoots] = useState<ScanRoot[]>([]);
  const [busyAction, setBusyAction] = useState<"root" | "single" | null>(null);

  useEffect(() => {
    if (totalProjectCount !== 0) return;
    let active = true;
    api
      .listScanRoots()
      .then((list) => {
        if (active) setScanRoots(list);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [totalProjectCount]);

  // 1. True Zero-Project Cold-Start Onboarding Wizard
  if (totalProjectCount === 0) {
    const enabledRoots = scanRoots.filter((r) => r.enabled);

    const handleAddScanRoot = async () => {
      if (busyAction) return;
      setBusyAction("root");
      try {
        const picked = await api.pickDirectory("选择代码扫描根目录（例如 E:\\code）");
        if (!picked) return;
        await api.addScanRoot(picked);
        const refreshed = await api.listScanRoots().catch(() => scanRoots);
        setScanRoots(refreshed);
        onToast(`已添加扫描根目录：${picked}，正在自动扫描…`, "success");
        if (onScanAll) {
          onScanAll();
        } else {
          onBatchDone(false);
        }
      } catch (err) {
        onToast(`添加扫描根目录失败: ${String(err)}`, "error");
      } finally {
        setBusyAction(null);
      }
    };

    const handlePickSingleProject = async () => {
      if (busyAction) return;
      setBusyAction("single");
      try {
        const picked = await api.pickDirectory("选择要纳管的单个项目目录");
        if (!picked) return;
        await api.addManualProject(picked);
        onToast(`已纳管项目目录：${picked}`, "success");
        onBatchDone(false);
      } catch (err) {
        onToast(`纳管项目目录失败: ${String(err)}`, "error");
      } finally {
        setBusyAction(null);
      }
    };

    return (
      <div
        data-testid="overview-zero-onboarding"
        className="mx-auto my-6 max-w-2xl rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-6 shadow-sm"
      >
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)]">
              <Sparkles className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-[var(--text-primary)]">
                30 秒冷启动 · 纳管你的本地 AI 项目
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
                当前工作台还没有纳管任何项目。添加一个代码根目录自动发现一级子目录，或手动选择单个项目，即可统一观测 Git / AI Init / CodeGraph 与四引擎会话。
              </p>
            </div>
          </div>
        </div>

        {/* Live scan status when first-launch scan is running */}
        {scanning && (
          <div
            data-testid="onboarding-scanning-box"
            className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)]/70 px-3.5 py-2.5 text-xs"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--accent)]" />
              <div className="min-w-0 flex-1">
                <div className="font-medium text-[var(--text-primary)]">
                  {scanCancelling
                    ? "正在取消扫描…"
                    : scanProgress?.message || "正在自动扫描根目录与四引擎活跃会话…"}
                </div>
                {scanProgress?.currentPath && (
                  <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                    {scanProgress.currentPath}
                  </div>
                )}
              </div>
            </div>
            {onCancelScan && (
              <button
                type="button"
                disabled={scanCancelling}
                onClick={onCancelScan}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--surface-panel)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-rose-500/40 hover:text-rose-600 disabled:opacity-50"
              >
                <Square className="h-2.5 w-2.5 fill-current" />
                <span>{scanCancelling ? "取消中…" : "取消"}</span>
              </button>
            )}
          </div>
        )}

        {/* Configured Scan Roots summary if any */}
        {enabledRoots.length > 0 && (
          <div className="mt-4 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2.5 text-xs">
            <div className="mb-1 text-[11px] font-medium text-[var(--text-secondary)]">
              已配置 {enabledRoots.length} 个扫描根目录：
            </div>
            <div className="flex flex-wrap gap-1.5">
              {enabledRoots.map((r) => (
                <span
                  key={r.id}
                  className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-primary)]"
                >
                  {r.path}
                </span>
              ))}
            </div>
          </div>
        )}

        {/* 3 Clear Primary Onboarding Actions */}
        <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-3">
          <button
            type="button"
            data-testid="onboarding-add-scan-root"
            disabled={busyAction !== null || scanning}
            onClick={() => void handleAddScanRoot()}
            className="group flex flex-col items-start gap-2 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)]/70 p-3.5 text-left transition hover:bg-[var(--accent-soft-hover)] disabled:opacity-50"
          >
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--accent-solid)] text-white shadow-2xs">
              {busyAction === "root" ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <FolderSearch className="h-4 w-4" />
              )}
            </div>
            <div>
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                一键添加扫描根目录
              </div>
              <p className="mt-0.5 text-[11px] leading-snug text-[var(--text-muted)]">
                选择父级代码目录，自动发现并纳管其一级子项目
              </p>
            </div>
          </button>

          <button
            type="button"
            data-testid="onboarding-add-single-project"
            disabled={busyAction !== null}
            onClick={() => void handlePickSingleProject()}
            className="group flex flex-col items-start gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3.5 text-left transition hover:border-[var(--accent-border)] hover:bg-[var(--surface-subtle)]/70 disabled:opacity-50"
          >
            <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-primary)]">
              {busyAction === "single" ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <FolderPlus className="h-4 w-4" />
              )}
            </div>
            <div>
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                手动纳管单个目录
              </div>
              <p className="mt-0.5 text-[11px] leading-snug text-[var(--text-muted)]">
                直接指定某个本地文件夹加入工作台追踪
              </p>
            </div>
          </button>

          <button
            type="button"
            data-testid="onboarding-scan-now"
            disabled={scanning}
            onClick={() => (onScanAll ? onScanAll() : onBatchDone(false))}
            className="group flex flex-col items-start gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3.5 text-left transition hover:border-[var(--accent-border)] hover:bg-[var(--surface-subtle)]/70 disabled:opacity-50"
          >
            <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] text-emerald-600 dark:text-emerald-400">
              <RefreshCw className={`h-4 w-4 ${scanning ? "animate-spin" : ""}`} />
            </div>
            <div>
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                立即自动扫描
              </div>
              <p className="mt-0.5 text-[11px] leading-snug text-[var(--text-muted)]">
                扫描已配根目录与近 14 天四引擎活跃项目
              </p>
            </div>
          </button>
        </div>

        {/* Quiet secondary utilities + local privacy reassurance */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-3 text-[11px] text-[var(--text-muted)]">
          <span className="inline-flex items-center gap-1.5">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-500" />
            100% 纯本地只读探测 · 绝不上传代码或自动删除目录
          </span>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onAddManualProject}
              className="font-medium text-[var(--text-secondary)] hover:text-[var(--accent)] hover:underline"
            >
              批量导入 / 从会话发现
            </button>
            <button
              type="button"
              onClick={onNewProject}
              className="inline-flex items-center gap-1 font-medium text-[var(--accent)] hover:underline"
            >
              <Plus className="h-3 w-3" />
              新建项目
            </button>
          </div>
        </div>
      </div>
    );
  }

  // 2. Starred-only empty state
  if (starredOnly && !search.trim()) {
    return (
      <div
        data-testid="overview-starred-empty"
        className="flex h-60 flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-hairline)] px-6 text-center"
      >
        <div className="mb-2 flex h-9 w-9 items-center justify-center rounded-full bg-amber-500/12 text-amber-500">
          <Star className="h-4 w-4" />
        </div>
        <p className="text-sm font-medium text-[var(--text-secondary)]">
          暂无已收藏的项目
        </p>
        <p className="mt-1 max-w-md text-xs text-[var(--text-muted)]">
          鼠标悬停任意项目点击 ☆ 即可收藏，不干扰置顶排序且跨归档保留
        </p>
        <button
          type="button"
          data-testid="overview-empty-clear-filters"
          onClick={onClearAllFilters}
          className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-1.5 text-xs font-medium text-[var(--accent)] transition hover:bg-[var(--accent-soft-hover)]"
        >
          <RotateCcw className="h-3 w-3" />
          返回活跃项目
        </button>
      </div>
    );
  }

  // 3. Filtered-empty state (projects exist, but current filter criteria matched none)
  return (
    <div
      data-testid="overview-filtered-empty"
      className="flex min-h-60 flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-hairline)] px-6 py-8 text-center"
    >
      <p className="text-sm font-medium text-[var(--text-secondary)]">
        当前筛选条件下没有匹配的项目（共纳管 {totalProjectCount} 个项目）
      </p>

      {activeFilters.length > 0 && (
        <div
          data-testid="overview-empty-active-criteria"
          className="mt-3 flex max-w-xl flex-wrap items-center justify-center gap-1.5"
        >
          <span className="text-[11px] text-[var(--text-muted)]">生效条件：</span>
          {activeFilters.map((f) => (
            <span
              key={f.id}
              className="rounded-full border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]"
            >
              {f.label}
            </span>
          ))}
        </div>
      )}

      {activeFilters.length > 0 && (
        <button
          type="button"
          data-testid="overview-empty-clear-filters"
          onClick={onClearAllFilters}
          className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3.5 py-1.5 text-xs font-medium text-white shadow-2xs transition hover:bg-[var(--accent-solid-hover)]"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          清空筛选
        </button>
      )}
    </div>
  );
}
