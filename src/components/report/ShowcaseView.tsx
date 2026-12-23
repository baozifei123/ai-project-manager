import {
  Award,
  Calendar,
  Clock,
  ExternalLink,
  EyeOff,
  FolderOpen,
  GitBranch,
  LayoutGrid,
  Package,
  RotateCcw,
  Search,
  Share2,
  SlidersHorizontal,
  Sparkles,
  Star,
  Terminal,
  Trophy,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api";
import {
  computeAllTimeShowcaseMetrics,
  filterAndSortShowcaseItems,
  formatShortDate,
  getPeriodBadgeText,
  getShowcaseCategoryMeta,
  groupShowcaseItems,
  selectFlagshipItems,
  SHOWCASE_CATEGORIES,
  type OptimisticShowcasePatch,
  type ShowcaseShelfGroupBy,
  type ShowcaseSortBy,
  type ShowcaseViewMode,
} from "../../lib/showcaseUtils";
import type {
  ShowcaseCategory,
  ShowcaseInclusion,
  ShowcaseItem,
  ShowcaseItemKind,
  ShowcaseSnapshot,
} from "../../types";
import type { DetailTab } from "../ProjectDetailPage";
import { ShowcaseCurateModal } from "./ShowcaseCurateModal";
import { ShowcaseDetailDrawer } from "./ShowcaseDetailDrawer";
import { ShowcaseExportModal } from "./ShowcaseExportModal";

interface ShowcaseViewProps {
  snapshot: ShowcaseSnapshot | null;
  loading: boolean;
  rangeLabel: string;
  onOpenProjectDetail?: (projectId: string) => void;
  onOpenProjectTab?: (projectId: string, tab: DetailTab) => void;
  onPatchSnapshot?: (patch: OptimisticShowcasePatch) => void;
  onMutated: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

interface PendingUndoRemoval {
  itemKey: string;
  itemKind: ShowcaseItemKind;
  title: string;
  prevInclusion: ShowcaseInclusion;
  prevFlagship: boolean;
}

export function ShowcaseView({
  snapshot,
  loading,
  rangeLabel,
  onOpenProjectDetail,
  onOpenProjectTab,
  onPatchSnapshot,
  onMutated,
  onToast,
}: ShowcaseViewProps) {
  const [viewMode, setViewMode] = useState<ShowcaseViewMode>("board");
  const [sortBy, setSortBy] = useState<ShowcaseSortBy>("maturity");
  const [shelfGroupBy, setShelfGroupBy] =
    useState<ShowcaseShelfGroupBy>("track");
  const [category, setCategory] = useState<ShowcaseCategory | "all">("all");
  const [groupFilter, setGroupFilter] = useState<string>("all");
  const [periodOnly, setPeriodOnly] = useState<boolean>(false);
  const [excludeNonWork, setExcludeNonWork] = useState<boolean>(false);
  const [search, setSearch] = useState<string>("");

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState<boolean>(false);
  const [curateState, setCurateState] = useState<{
    open: boolean;
    tab: "projects" | "skills";
  }>({ open: false, tab: "projects" });
  const [undoRemoval, setUndoRemoval] = useState<PendingUndoRemoval | null>(null);
  const undoTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (undoTimerRef.current !== null) {
        window.clearTimeout(undoTimerRef.current);
      }
    };
  }, []);

  const availableGroups = useMemo(() => {
    if (!snapshot) return [];
    const set = new Set<string>();
    for (const it of snapshot.items) {
      if (it.isIncluded && it.groupName?.trim()) {
        set.add(it.groupName.trim());
      }
    }
    return [...set].sort((a, b) => a.localeCompare(b, "zh-CN"));
  }, [snapshot]);

  const flagshipInfo = useMemo(
    () =>
      snapshot
        ? selectFlagshipItems(snapshot.items)
        : { items: [], isAutoSelected: true },
    [snapshot]
  );

  const isAllTime = Boolean(snapshot?.isAllTime);
  const effectivePeriodOnly = !isAllTime && periodOnly;

  const allTimeMetrics = useMemo(
    () =>
      snapshot
        ? computeAllTimeShowcaseMetrics(snapshot.items)
        : {
            activeCount: 0,
            releasedCount: 0,
            totalCommits: 0,
            totalDoneChanges: 0,
          },
    [snapshot]
  );

  const visibleItems = useMemo(
    () =>
      snapshot
        ? filterAndSortShowcaseItems(snapshot.items, {
            category,
            group: groupFilter,
            periodOnly: effectivePeriodOnly,
            excludeNonWork,
            search,
            sortBy,
          })
        : [],
    [
      snapshot,
      category,
      groupFilter,
      effectivePeriodOnly,
      excludeNonWork,
      search,
      sortBy,
    ]
  );

  const shelfGroups = useMemo(
    () => groupShowcaseItems(visibleItems, shelfGroupBy),
    [visibleItems, shelfGroupBy]
  );

  const filteredShipLog = useMemo(() => {
    if (!snapshot) return [];
    const visibleKeySet = new Set(visibleItems.map((i) => i.itemKey));
    return snapshot.shipLog
      .filter((ev) => visibleKeySet.has(ev.itemKey))
      .filter((ev) => !effectivePeriodOnly || ev.isInPeriod);
  }, [snapshot, visibleItems, effectivePeriodOnly]);

  const selectedItem = useMemo(
    () =>
      selectedKey && snapshot
        ? snapshot.items.find((i) => i.itemKey === selectedKey) ?? null
        : null,
    [selectedKey, snapshot]
  );

  const resolveQuickOpenTarget = (it: ShowcaseItem): string | null => {
    const latestArt = it.artifacts[0]?.fullPath?.trim();
    if (latestArt) return latestArt;
    return it.deliveryDirPath ?? it.projectPath;
  };

  const handleQuickOpenDir = async (
    e: React.MouseEvent,
    it: ShowcaseItem
  ) => {
    e.stopPropagation();
    const target = resolveQuickOpenTarget(it);
    if (!target) return;
    try {
      await api.openInExplorer(target);
    } catch (err) {
      onToast(`打开目录失败: ${String(err)}`, "error");
    }
  };

  const handleQuickToggleFlagship = async (
    e: React.MouseEvent,
    it: ShowcaseItem
  ) => {
    e.stopPropagation();
    const nextFlagship = !it.isFlagship;
    onPatchSnapshot?.({
      itemKey: it.itemKey,
      itemKind: it.itemKind,
      isFlagship: nextFlagship,
    });
    try {
      await api.upsertShowcaseOverride({
        itemKey: it.itemKey,
        itemKind: it.itemKind,
        isFlagship: nextFlagship,
      });
      onToast(
        nextFlagship ? `已将「${it.title}」设为代表作` : "已取消代表作置顶",
        "success"
      );
      onMutated();
    } catch (err) {
      onPatchSnapshot?.({
        itemKey: it.itemKey,
        itemKind: it.itemKind,
        isFlagship: it.isFlagship,
      });
      onToast(`操作失败: ${String(err)}`, "error");
    }
  };

  const handleQuickRemove = async (e: React.MouseEvent, it: ShowcaseItem) => {
    e.stopPropagation();
    const undoInfo: PendingUndoRemoval = {
      itemKey: it.itemKey,
      itemKind: it.itemKind,
      title: it.title,
      prevInclusion: it.inclusion,
      prevFlagship: it.isFlagship,
    };
    onPatchSnapshot?.({
      itemKey: it.itemKey,
      itemKind: it.itemKind,
      inclusion: "exclude",
      isFlagship: false,
    });
    if (selectedKey === it.itemKey) setSelectedKey(null);
    setUndoRemoval(undoInfo);
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
    }
    undoTimerRef.current = window.setTimeout(() => {
      setUndoRemoval(null);
    }, 6500);

    try {
      await api.upsertShowcaseOverride({
        itemKey: it.itemKey,
        itemKind: it.itemKind,
        inclusion: "exclude",
        isFlagship: false,
      });
      onMutated();
    } catch (err) {
      onPatchSnapshot?.({
        itemKey: it.itemKey,
        itemKind: it.itemKind,
        inclusion: it.inclusion,
        isFlagship: it.isFlagship,
      });
      setUndoRemoval(null);
      onToast(`移出失败: ${String(err)}`, "error");
    }
  };

  const handleUndoRemove = async () => {
    if (!undoRemoval) return;
    const info = undoRemoval;
    setUndoRemoval(null);
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    onPatchSnapshot?.({
      itemKey: info.itemKey,
      itemKind: info.itemKind,
      inclusion: info.prevInclusion,
      isFlagship: info.prevFlagship,
    });
    try {
      await api.upsertShowcaseOverride({
        itemKey: info.itemKey,
        itemKind: info.itemKind,
        inclusion: info.prevInclusion,
        isFlagship: info.prevFlagship,
      });
      onToast(`已恢复「${info.title}」到成果榜`, "success");
      onMutated();
    } catch (err) {
      onToast(`撤销失败: ${String(err)}`, "error");
      onMutated();
    }
  };

  const renderShowcaseCard = (it: ShowcaseItem, isHero = false) => {
    const catMeta = getShowcaseCategoryMeta(it.category);
    const periodBadge = getPeriodBadgeText(it);
    return (
      <article
        key={it.itemKey}
        onClick={() => setSelectedKey(it.itemKey)}
        data-testid={`showcase-card-${it.itemKey}`}
        className={`group flex cursor-pointer flex-col overflow-hidden rounded-2xl border bg-[var(--surface-panel)] transition-[border-color,box-shadow,transform] duration-150 hover:-translate-y-0.5 hover:border-[var(--accent-border)] hover:shadow-md ${
          isHero
            ? "border-[var(--accent-border)]/70 ring-1 ring-[var(--accent-soft)]"
            : "border-[var(--border-hairline)]"
        }`}
      >
        {it.coverDataUrl && (
          <div className="relative aspect-[16/9] w-full overflow-hidden border-b border-[var(--border-hairline)] bg-[var(--surface-subtle)]">
            <img
              src={it.coverDataUrl}
              alt={it.title}
              className="h-full w-full object-cover transition duration-300 group-hover:scale-[1.02]"
            />
            {periodBadge && (
              <span className="absolute top-2.5 right-2.5 rounded-full bg-[var(--accent-solid)] px-2 py-0.5 text-[10.5px] font-medium text-white shadow">
                {periodBadge}
              </span>
            )}
          </div>
        )}

        <div className="flex flex-1 flex-col gap-2.5 p-4">
          {/* Top badges row */}
          <div className="flex items-start justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={`rounded-md border px-2 py-0.5 text-[10.5px] font-medium ${catMeta.badgeClass}`}
              >
                {catMeta.label}
              </span>
              {it.latestVersion && (
                <span className="rounded-md bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-primary)]">
                  {it.latestVersion}
                </span>
              )}
              {!it.coverDataUrl && periodBadge && (
                <span className="rounded-md bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--accent)]">
                  {periodBadge}
                </span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1">
              <span
                title={`综合完成度 ${it.maturityScore} 分`}
                className="rounded-md bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--text-secondary)]"
              >
                {it.maturityGrade} · {it.maturityScore}
              </span>
              <button
                type="button"
                onClick={(e) => handleQuickToggleFlagship(e, it)}
                title={it.isFlagship ? "取消代表作置顶" : "置顶为代表作"}
                className={`rounded-md p-1 transition ${
                  it.isFlagship
                    ? "text-amber-500"
                    : "text-[var(--text-muted)] opacity-0 group-hover:opacity-100 hover:text-amber-500"
                }`}
              >
                <Star
                  className={`h-3.5 w-3.5 ${it.isFlagship ? "fill-current" : ""}`}
                />
              </button>
              <button
                type="button"
                data-testid={`showcase-quick-remove-${it.itemKey}`}
                onClick={(e) => handleQuickRemove(e, it)}
                title="移出成果榜（不删项目）"
                className="rounded-md p-1 text-[var(--text-muted)] opacity-0 transition group-hover:opacity-100 hover:bg-rose-500/10 hover:text-rose-500"
              >
                <EyeOff className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {/* Title & Pitch */}
          <div>
            <h3 className="line-clamp-1 text-[14.5px] font-semibold tracking-tight text-[var(--text-primary)] group-hover:text-[var(--accent)]">
              {it.title}
            </h3>
            <p className="mt-1 line-clamp-2 min-h-[34px] text-xs leading-relaxed text-[var(--text-secondary)]">
              {it.pitch || "点此补充一句话对外定位，讲清它解决什么问题"}
            </p>
          </div>

          {/* Highlights */}
          {it.highlights.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {it.highlights.slice(0, 3).map((h) => (
                <span
                  key={h}
                  className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[10.5px] text-[var(--text-primary)]"
                >
                  {h}
                </span>
              ))}
            </div>
          )}

          {/* Ecosystem Stack Badges & Quick Actions */}
          <div className="mt-auto flex items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-2.5 text-[11px]">
            <div className="flex flex-wrap items-center gap-1.5 text-[var(--text-muted)]">
              {it.groupName && (
                <span className="max-w-[96px] truncate rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10.5px]">
                  {it.groupName}
                </span>
              )}
              {it.releaseArtifactCount > 0 && (
                <span
                  title={`${it.releaseArtifactCount} 个交付产物`}
                  className="inline-flex items-center gap-0.5 rounded border border-[var(--border-hairline)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]"
                >
                  <Package className="h-3 w-3" />
                  {it.releaseArtifactCount}
                </span>
              )}
              {it.hasCompanionCli && (
                <span
                  title={`伴生 CLI: ${it.companionCliCommand ?? "已配置"}`}
                  className="inline-flex items-center gap-0.5 rounded border border-emerald-500/25 bg-emerald-500/8 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700 dark:text-emerald-300"
                >
                  <Terminal className="h-2.5 w-2.5" />
                  {it.companionCliCommand ?? "CLI"}
                </span>
              )}
              {it.skillCount > 0 && (
                <span
                  title={`配套 Skill (${it.skillCount})`}
                  className="inline-flex items-center gap-0.5 rounded border border-violet-500/25 bg-violet-500/8 px-1.5 py-0.5 text-[10px] text-violet-700 dark:text-violet-300"
                >
                  <Sparkles className="h-2.5 w-2.5" />
                  Skill
                </span>
              )}
              {it.githubUrl && (
                <span
                  title="已关联 GitHub 仓库"
                  className="inline-flex items-center gap-0.5 text-[10.5px] text-[var(--text-muted)]"
                >
                  <GitBranch className="h-3 w-3" />
                </span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {(() => {
                const openTarget = resolveQuickOpenTarget(it);
                if (!openTarget) return null;
                const isArtifact = Boolean(it.artifacts[0]?.fullPath?.trim());
                return (
                  <button
                    type="button"
                    onClick={(e) => handleQuickOpenDir(e, it)}
                    title={
                      isArtifact
                        ? `定位最新产物：${openTarget}`
                        : `打开交付目录：${openTarget}`
                    }
                    className="rounded-md p-1 text-[var(--text-muted)] opacity-0 transition group-hover:opacity-100 hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                  </button>
                );
              })()}
              <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                {formatShortDate(it.lastShippedTs)}
              </span>
            </div>
          </div>
        </div>
      </article>
    );
  };

  if (loading && !snapshot) {
    return (
      <div className="mx-auto max-w-[1360px] space-y-4">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[1, 2, 3, 4].map((i) => (
            <div
              key={i}
              className="h-20 animate-pulse rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]"
            />
          ))}
        </div>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          {[1, 2, 3, 4, 5, 6].map((i) => (
            <div
              key={i}
              className="h-48 animate-pulse rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]"
            />
          ))}
        </div>
      </div>
    );
  }

  const summary = snapshot?.summary;
  const periodActiveCount =
    (summary?.newInPeriodCount ?? 0) + (summary?.upgradedInPeriodCount ?? 0);

  return (
    <div
      data-testid="showcase-view"
      className="mx-auto w-full max-w-[1360px] space-y-5 pb-8"
    >
      {/* Top KPI & Action Banner */}
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-5 py-4">
        <div className="flex flex-wrap items-center gap-6">
          <div>
            <div className="text-[11px] font-medium text-[var(--text-muted)]">
              个人军火库 · 已收录成果
            </div>
            <div className="mt-0.5 flex items-baseline gap-2">
              <span className="font-mono text-2xl font-bold tracking-tight text-[var(--text-primary)]">
                {summary?.totalIncluded ?? 0}
              </span>
              <span className="text-xs text-[var(--text-muted)]">
                项交付作品
              </span>
            </div>
          </div>

          <div className="h-8 w-px bg-[var(--border-hairline)]" />

          <div className="flex flex-wrap items-center gap-5 text-xs">
            <div>
              <div className="text-[11px] text-[var(--text-muted)]">
                {isAllTime ? "累计动态（全部）" : `本周期动态（${rangeLabel}）`}
              </div>
              <div
                className="mt-0.5 font-medium text-[var(--text-primary)]"
                title={
                  isAllTime
                    ? `正式版本/产物 ${allTimeMetrics.releasedCount} 项 · 累计提交 ${allTimeMetrics.totalCommits} 次 · 已完成待改 ${allTimeMetrics.totalDoneChanges} 项`
                    : undefined
                }
              >
                {isAllTime ? (
                  <>
                    <span className="font-mono text-[var(--accent)]">
                      {allTimeMetrics.activeCount}
                    </span>{" "}
                    项交付/迭代
                    {allTimeMetrics.releasedCount > 0 && (
                      <span className="ml-1 text-[11px] font-normal text-[var(--text-muted)]">
                        （{allTimeMetrics.releasedCount} 项已发版）
                      </span>
                    )}
                  </>
                ) : (
                  <>
                    <span className="font-mono text-[var(--accent)]">
                      {periodActiveCount}
                    </span>{" "}
                    项新增/迭代
                  </>
                )}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-[var(--text-muted)]">
                多端配套覆盖
              </div>
              <div className="mt-0.5 flex items-center gap-2 font-mono text-[11.5px] text-[var(--text-secondary)]">
                <span>安装包 {summary?.withArtifactCount ?? 0}</span>
                <span>·</span>
                <span>CLI {summary?.withCliCount ?? 0}</span>
                <span>·</span>
                <span>Skill {summary?.withSkillCount ?? 0}</span>
              </div>
            </div>
            <div>
              <div className="text-[11px] text-[var(--text-muted)]">
                发版里程碑
              </div>
              <div className="mt-0.5 font-mono text-[11.5px] text-[var(--text-primary)]">
                {summary?.totalMilestones ?? 0} 条记录
              </div>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="showcase-open-curate-skills"
            onClick={() => setCurateState({ open: true, tab: "skills" })}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
          >
            <Sparkles className="h-3.5 w-3.5" />
            收录自研 Skill
          </button>
          <button
            type="button"
            data-testid="showcase-open-curate-projects"
            onClick={() => setCurateState({ open: true, tab: "projects" })}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            管理收录
            {(summary?.candidateCount ?? 0) > 0 && (
              <span className="rounded bg-[var(--surface-subtle)] px-1 font-mono text-[10.5px]">
                +{summary?.candidateCount}
              </span>
            )}
          </button>
          <button
            type="button"
            data-testid="showcase-open-export"
            onClick={() => setExportOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-[var(--accent-solid-hover)]"
          >
            <Share2 className="h-3.5 w-3.5" />
            导出对外展板
          </button>
        </div>
      </section>

      {/* Flagship Hero Strip */}
      {flagshipInfo.items.length > 0 &&
        viewMode === "board" &&
        !effectivePeriodOnly &&
        category === "all" &&
        groupFilter === "all" &&
        !search.trim() && (
          <section className="space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Trophy className="h-4 w-4 text-amber-500" />
                <h2 className="text-xs font-semibold tracking-wide text-[var(--text-primary)] uppercase">
                  代表作精选
                </h2>
                <span className="text-[11px] text-[var(--text-muted)]">
                  {flagshipInfo.isAutoSelected
                    ? "当前按综合完成度自动推选 Top 3 · 点卡片右上角星标可自定义镇店代表作"
                    : `已置顶 ${flagshipInfo.items.length} 项代表作`}
                </span>
              </div>
            </div>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
              {flagshipInfo.items.map((it) => renderShowcaseCard(it, true))}
            </div>
          </section>
        )}

      {/* Unified Filter & View Switcher Toolbar */}
      <section className="space-y-2.5 rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          {/* Left: 3 View Modes */}
          <div className="inline-flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
            {(
              [
                ["board", "成果排榜", Award],
                ["shelf", "分组货架", LayoutGrid],
                ["timeline", "发版时间轴", Clock],
              ] as const
            ).map(([id, label, Icon]) => (
              <button
                key={id}
                type="button"
                data-testid={`showcase-mode-${id}`}
                onClick={() => setViewMode(id)}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 font-medium transition ${
                  viewMode === id
                    ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {label}
              </button>
            ))}
          </div>

          {/* Right: Sort / Shelf Grouping / Period Toggle / Search */}
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {viewMode === "board" && (
              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as ShowcaseSortBy)}
                className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none"
              >
                <option value="maturity">按综合完成度</option>
                <option value="recent">按最近发版</option>
                <option value="depth">按迭代深度</option>
                <option value="name">按名称</option>
              </select>
            )}
            {viewMode === "shelf" && (
              <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5">
                {(
                  [
                    ["track", "按赛道"],
                    ["category", "按形态"],
                  ] as const
                ).map(([g, label]) => (
                  <button
                    key={g}
                    type="button"
                    onClick={() => setShelfGroupBy(g)}
                    className={`rounded-md px-2.5 py-1 font-medium transition ${
                      shelfGroupBy === g
                        ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                        : "text-[var(--text-muted)]"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}

            {availableGroups.length > 0 && (
              <select
                value={groupFilter}
                onChange={(e) => setGroupFilter(e.target.value)}
                className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none"
              >
                <option value="all">全部赛道</option>
                {availableGroups.map((g) => (
                  <option key={g} value={g}>
                    {g}
                  </option>
                ))}
                <option value="__ungrouped__">未分类</option>
              </select>
            )}

            <button
              type="button"
              data-testid="showcase-period-only-toggle"
              disabled={isAllTime}
              title={
                isAllTime
                  ? "当前为「全部」时间口径，已展示全部累计成果；切换为具体周期后可按本周期筛选"
                  : undefined
              }
              onClick={() => setPeriodOnly((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 font-medium transition ${
                isAllTime
                  ? "cursor-not-allowed border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] opacity-55"
                  : effectivePeriodOnly
                  ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Calendar className="h-3.5 w-3.5" />
              仅看本周期产出
            </button>

            <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={excludeNonWork}
                onChange={(e) => setExcludeNonWork(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              仅职场向
            </label>

            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索工具、CLI、亮点..."
                className="w-44 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1.5 pr-7 pl-8 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)]"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  className="absolute top-1/2 right-2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Category Pills */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setCategory("all")}
            className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
              category === "all"
                ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            全部形态（{summary?.totalIncluded ?? 0}）
          </button>
          {SHOWCASE_CATEGORIES.map((c) => {
            const count = summary?.byCategory[c.id] ?? 0;
            if (count === 0 && category !== c.id) return null;
            return (
              <button
                key={c.id}
                type="button"
                onClick={() => setCategory(c.id)}
                className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                  category === c.id
                    ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {c.label}（{count}）
              </button>
            );
          })}
        </div>
      </section>

      {/* Main Content Area */}
      {visibleItems.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border-hairline)] bg-[var(--surface-panel)] py-16 text-center">
          <Trophy className="mx-auto h-8 w-8 text-[var(--text-muted)] opacity-60" />
          <p className="mt-3 text-sm font-medium text-[var(--text-primary)]">
            {effectivePeriodOnly
              ? "当前周期内暂无新增或升级的成果"
              : "当前筛选条件下暂无成果项"}
          </p>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            {effectivePeriodOnly
              ? "可关闭「仅看本周期产出」浏览全部累计军火库，或在「管理收录」中手动纳入项目"
              : "点右上角「管理收录」或「收录自研 Skill」即可自由定制你的成果墙"}
          </p>
          {effectivePeriodOnly && (
            <button
              type="button"
              onClick={() => setPeriodOnly(false)}
              className="mt-4 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3.5 py-1.5 text-xs font-medium text-[var(--accent)]"
            >
              查看全部累计成果
            </button>
          )}
        </div>
      ) : viewMode === "board" ? (
        <section className="space-y-3">
          <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
            <span>全部成果（{visibleItems.length} 项）</span>
            <span>点击任意卡片可展开启动台、编辑定位/亮点/封面与记录里程碑</span>
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {visibleItems.map((it) => renderShowcaseCard(it, false))}
          </div>
        </section>
      ) : viewMode === "shelf" ? (
        <section className="space-y-6">
          {shelfGroups.map((grp) => (
            <div key={grp.key} className="space-y-2.5">
              <div className="flex items-center gap-2">
                <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                  {grp.label}
                </h3>
                <span className="rounded-full bg-[var(--surface-subtle)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                  {grp.items.length}
                </span>
              </div>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {grp.items.map((it) => renderShowcaseCard(it, false))}
              </div>
            </div>
          ))}
        </section>
      ) : (
        /* Ship Log Timeline */
        <section className="rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5">
          <div className="mb-4 flex items-center justify-between">
            <div>
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                发版里程碑时间轴（Ship Log）
              </h3>
              <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                自动聚合 Git 版本 Tag、交付产物与工具上线起点，点任意节点可查看详情或补录手工里程碑
              </p>
            </div>
            <span className="font-mono text-xs text-[var(--text-muted)]">
              共 {filteredShipLog.length} 条
            </span>
          </div>

          {filteredShipLog.length === 0 ? (
            <div className="py-12 text-center text-xs text-[var(--text-muted)]">
              暂无符合筛选条件的发版里程碑记录
            </div>
          ) : (
            <div className="relative space-y-3 border-l-2 border-[var(--border-hairline)] pl-5">
              {filteredShipLog.slice(0, 120).map((ev) => {
                const catMeta = getShowcaseCategoryMeta(ev.category);
                return (
                  <div
                    key={ev.id}
                    onClick={() => setSelectedKey(ev.itemKey)}
                    className="relative cursor-pointer rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] px-4 py-3 transition hover:border-[var(--accent-border)]"
                  >
                    <span
                      className={`absolute top-4 -left-[27px] h-2.5 w-2.5 rounded-full border-2 border-[var(--surface-panel)] ${
                        ev.eventKind === "manual"
                          ? "bg-amber-500"
                          : ev.eventKind === "tag"
                          ? "bg-[var(--accent-solid)]"
                          : ev.eventKind === "artifact"
                          ? "bg-emerald-500"
                          : "bg-violet-500"
                      }`}
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-[11px] font-medium text-[var(--text-muted)]">
                          {ev.date}
                        </span>
                        <span className="text-xs font-semibold text-[var(--text-primary)]">
                          {ev.itemTitle}
                        </span>
                        {ev.version && (
                          <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-primary)]">
                            {ev.version}
                          </span>
                        )}
                        <span
                          className={`rounded border px-1.5 py-0.5 text-[10px] ${catMeta.badgeClass}`}
                        >
                          {catMeta.shortLabel}
                        </span>
                        {ev.isInPeriod && !snapshot?.isAllTime && (
                          <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent)]">
                            本周期
                          </span>
                        )}
                      </div>
                      <span className="inline-flex items-center gap-1 text-[10.5px] text-[var(--text-muted)]">
                        {ev.eventKind === "tag"
                          ? "Git Tag"
                          : ev.eventKind === "artifact"
                          ? "交付产物"
                          : ev.eventKind === "manual"
                          ? "里程碑"
                          : "上线收录"}
                        <ExternalLink className="h-3 w-3 opacity-50" />
                      </span>
                    </div>
                    <div className="mt-1 text-xs text-[var(--text-primary)]">
                      {ev.title}
                    </div>
                    {ev.detail && (
                      <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                        {ev.detail}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Floating 1-Click Undo Bar for Card Quick-Remove */}
      {undoRemoval && (
        <div
          data-testid="showcase-undo-bar"
          className="fixed bottom-6 left-1/2 z-40 flex -translate-x-1/2 items-center gap-3 rounded-xl border border-[var(--border-strong)] bg-[var(--surface-elevated)] px-4 py-2.5 text-xs shadow-2xl"
        >
          <span className="text-[var(--text-primary)]">
            已将「<strong>{undoRemoval.title}</strong>」移出成果榜
          </span>
          <button
            type="button"
            onClick={() => void handleUndoRemove()}
            className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-2.5 py-1 font-medium text-white transition hover:bg-[var(--accent-solid-hover)]"
          >
            <RotateCcw className="h-3 w-3" />
            撤销
          </button>
          <button
            type="button"
            onClick={() => setUndoRemoval(null)}
            aria-label="关闭提示"
            className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Right-Side Detail & Inline Edit Drawer */}
      <ShowcaseDetailDrawer
        item={selectedItem}
        milestones={snapshot?.shipLog ?? []}
        onClose={() => setSelectedKey(null)}
        onOpenProjectDetail={onOpenProjectDetail}
        onOpenProjectTab={onOpenProjectTab}
        onPatchSnapshot={onPatchSnapshot}
        onMutated={onMutated}
        onToast={onToast}
      />

      {/* Curate Projects / CLIs / Standalone Skills Modal */}
      <ShowcaseCurateModal
        open={curateState.open}
        initialTab={curateState.tab}
        snapshot={snapshot}
        onClose={() => setCurateState((prev) => ({ ...prev, open: false }))}
        onPatchSnapshot={onPatchSnapshot}
        onMutated={onMutated}
        onToast={onToast}
      />

      {/* Sanitized Export Modal (Markdown + Single-File HTML) */}
      <ShowcaseExportModal
        open={exportOpen}
        snapshot={snapshot}
        defaultPeriodOnly={effectivePeriodOnly}
        onClose={() => setExportOpen(false)}
        onToast={onToast}
      />
    </div>
  );
}
