import { DonutChart } from "../charts";
import { trackColor } from "../../lib/chartUtils";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronRight,
  FolderPlus,
  GitBranch,
  Layers,
  Play,
  Search,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api";
import {
  aggregateOverviewGroups,
  buildAntiAmnesiaBuckets,
  buildDailyTrendSeries,
  buildOverviewProjectRows,
  buildProjectTemperatureSummary,
  computeFocusRhythmSummary,
  computeOverviewHeroKpis,
  filterAndSortOverviewProjects,
  type OverviewProjectFilter,
  type OverviewSortKey,
  type ProjectTemperatureTier,
  type SortDirection,
} from "../../lib/reportInsights";
import { formatCostUsd, formatTokenCount } from "../../lib/tokenHeatmap";
import type {
  PeriodReport,
  ProjectView,
  RankingsSnapshot,
  RetroArchiveRecord,
  SessionDrilldownItem,
  TokenUsageSeriesOverview,
} from "../../types";
import type { DetailTab } from "../ProjectDetailPage";
import type { InspectorTarget } from "./InspectorDrawer";
import { TrendChart } from "./TrendChart";

interface OverviewViewProps {
  projects?: ProjectView[];
  retroArchives?: RetroArchiveRecord[];
  report: PeriodReport | null;
  trendReport: PeriodReport | null;
  rankings: RankingsSnapshot | null;
  tokenSeries: TokenUsageSeriesOverview | null;
  trendStartDate: string;
  trendEndDate: string;
  spanDays: number;
  pinnedDate: string | null;
  loading: boolean;
  t3HomeOverride: string | null;
  triageCount?: number;
  batchRemediationCount?: number;
  onSelectDate: (date: string) => void;
  onInspect: (target: InspectorTarget) => void;
  onOpenProjectDetail?: (projectId: string) => void;
  onOpenProjectTab?: (projectId: string, tab: DetailTab) => void;
  onOpenT3Thread?: (threadId: string) => void;
  onJumpToRankings?: () => void;
  onStartTriage?: () => void;
  onOpenBatchRemediation?: () => void;
  onToggleRetroFlag?: (
    archiveId: string,
    flagId: string,
    done: boolean
  ) => Promise<void>;
  onAdoptedDirectory: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

const FILTER_TABS: { id: OverviewProjectFilter; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "active", label: "活跃" },
  { id: "high_burn", label: "高消耗" },
  { id: "attention", label: "需关注" },
];

type ReminderTab = "unfinished" | "stalled" | "uncommitted" | "unmanaged";

export function OverviewView({
  projects = [],
  retroArchives = [],
  report,
  trendReport,
  rankings,
  tokenSeries,
  trendStartDate,
  trendEndDate,
  spanDays,
  pinnedDate,
  loading,
  t3HomeOverride,
  triageCount = 0,
  batchRemediationCount = 0,
  onSelectDate,
  onInspect,
  onOpenProjectDetail,
  onOpenProjectTab,
  onOpenT3Thread,
  onJumpToRankings,
  onStartTriage,
  onOpenBatchRemediation,
  onToggleRetroFlag,
  onAdoptedDirectory,
  onToast,
}: OverviewViewProps) {
  const [tableMode, setTableMode] = useState<"projects" | "groups">("projects");
  const [filter, setFilter] = useState<OverviewProjectFilter>("all");
  const [includeArchived, setIncludeArchived] = useState<boolean>(false);
  const [excludeSandbox, setExcludeSandbox] = useState<boolean>(false);
  const [groupFilter, setGroupFilter] = useState<string | null>(null);
  const [trackMetric, setTrackMetric] = useState<"tokens" | "sessions" | "commits">("tokens");
  const [temperatureFilter, setTemperatureFilter] =
    useState<ProjectTemperatureTier | null>(null);
  const [search, setSearch] = useState<string>("");
  const [sortKey, setSortKey] = useState<OverviewSortKey>("tokens");
  const [sortDir, setSortDir] = useState<SortDirection>("desc");
  const [filterMenuOpen, setFilterMenuOpen] = useState<boolean>(false);
  const [reminderTab, setReminderTab] = useState<ReminderTab>("unfinished");
  const [expandReminders, setExpandReminders] = useState<boolean>(false);
  const [busyAdoptCwd, setBusyAdoptCwd] = useState<string | null>(null);
  const [busyFlagId, setBusyFlagId] = useState<string | null>(null);
  const filterMenuRef = useRef<HTMLDivElement | null>(null);
  const reminderSectionRef = useRef<HTMLElement | null>(null);
  const tableSectionRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!filterMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (
        filterMenuRef.current &&
        !filterMenuRef.current.contains(e.target as Node)
      ) {
        setFilterMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [filterMenuOpen]);

  const effectiveTokenSeries = useMemo<TokenUsageSeriesOverview | null>(() => {
    if (!tokenSeries || !pinnedDate) return tokenSeries;
    return {
      ...tokenSeries,
      rows: tokenSeries.rows.filter((r) => r.bucket.startsWith(pinnedDate)),
      previousStartLabel: null,
      previousEndLabel: null,
      previousRows: [],
    };
  }, [tokenSeries, pinnedDate]);

  const rankById = useMemo(
    () => new Map((rankings?.projects ?? []).map((p) => [p.projectId, p])),
    [rankings]
  );
  const reportById = useMemo(
    () => new Map((report?.projects ?? []).map((p) => [p.projectId, p])),
    [report]
  );

  const antiAmnesia = useMemo(
    () => buildAntiAmnesiaBuckets({ report, rankings, projects }),
    [report, rankings, projects]
  );

  // Pick first non-empty reminder tab automatically
  useEffect(() => {
    const order: { key: ReminderTab; count: number }[] = [
      { key: "unfinished", count: antiAmnesia.unfinished.length },
      { key: "stalled", count: antiAmnesia.stalled.length },
      { key: "uncommitted", count: antiAmnesia.uncommitted.length },
      { key: "unmanaged", count: antiAmnesia.unmanaged.length },
    ];
    const current = order.find((o) => o.key === reminderTab);
    if (!current || current.count === 0) {
      const first = order.find((o) => o.count > 0);
      if (first && first.key !== reminderTab) {
        setReminderTab(first.key);
      }
    }
  }, [antiAmnesia, reminderTab]);

  const latestArchiveWithFlags = useMemo(() => {
    return (
      retroArchives.find((a) => a.flags.some((f) => !f.done)) ?? null
    );
  }, [retroArchives]);

  const allProjects = useMemo(
    () =>
      buildOverviewProjectRows({
        report,
        rankings,
        tokenSeries: effectiveTokenSeries,
        projects,
      }),
    [report, rankings, effectiveTokenSeries, projects]
  );

  const temperatureSummary = useMemo(
    () => buildProjectTemperatureSummary(allProjects, excludeSandbox),
    [allProjects, excludeSandbox]
  );

  const scopedProjects = useMemo(
    () =>
      allProjects.filter((p) => {
        if (p.isHidden || p.isMissing) return false;
        if (!includeArchived && p.isArchived) return false;
        if (excludeSandbox && p.isSandbox) return false;
        return true;
      }),
    [allProjects, includeArchived, excludeSandbox]
  );

  const kpis = useMemo(
    () =>
      computeOverviewHeroKpis({
        report,
        rankings,
        tokenSeries: effectiveTokenSeries,
        visibleProjects: scopedProjects,
        antiAmnesia,
        spanDays,
      }),
    [report, rankings, effectiveTokenSeries, scopedProjects, antiAmnesia, spanDays]
  );

  const trendPoints = useMemo(
    () =>
      buildDailyTrendSeries({
        report: trendReport,
        startDate: trendStartDate,
        endDate: trendEndDate,
      }),
    [trendReport, trendStartDate, trendEndDate]
  );

  const focusRhythm = useMemo(
    () =>
      computeFocusRhythmSummary({
        report,
        projectRows: scopedProjects,
        trendPoints,
      }),
    [report, scopedProjects, trendPoints]
  );

  const trackScope = useMemo(
    () =>
      filterAndSortOverviewProjects(allProjects, {
        filter,
        includeArchived,
        excludeSandbox,
        temperatureFilter,
        search,
        sortKey,
        sortDir,
      }),
    [
      allProjects,
      filter,
      includeArchived,
      excludeSandbox,
      temperatureFilter,
      search,
      sortKey,
      sortDir,
    ]
  );

  const projectRows = useMemo(
    () => groupFilter
      ? trackScope.filter(row => (row.isUngrouped ? "__ungrouped__" : row.groupName) === groupFilter)
      : trackScope,
    [trackScope, groupFilter]
  );
  const tracks = useMemo(
    () => aggregateOverviewGroups(trackScope, trackMetric, "desc").map(g => ({
      key: g.groupKey, label: g.groupName, value: g[trackMetric], color: trackColor(g.groupName),
    })),
    [trackScope, trackMetric]
  );
  const groupRows = useMemo(
    () => aggregateOverviewGroups(projectRows, sortKey, sortDir),
    [projectRows, sortKey, sortDir]
  );

  const maxRowTokens = useMemo(
    () => projectRows.reduce((m, r) => Math.max(m, r.tokens), 1),
    [projectRows]
  );

  const attentionProjectCount = useMemo(
    () => scopedProjects.filter((p) => p.needsAttention).length,
    [scopedProjects]
  );

  const newProjects = report?.newProjects ?? [];
  const archivedInPeriod = report?.archivedInPeriod ?? [];
  const projectIdByName = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of rankings?.projects ?? []) {
      map.set(p.projectName, p.projectId);
    }
    return map;
  }, [rankings]);

  const toggleSort = (key: OverviewSortKey) => {
    if (sortKey === key) {
      setSortDir((d) => (d === "desc" ? "asc" : "desc"));
    } else {
      setSortKey(key);
      setSortDir(key === "name" ? "asc" : "desc");
    }
  };

  const renderSortIcon = (key: OverviewSortKey) => {
    if (sortKey !== key) return null;
    return sortDir === "desc" ? (
      <ArrowDown className="h-3 w-3 shrink-0" />
    ) : (
      <ArrowUp className="h-3 w-3 shrink-0" />
    );
  };

  const openProjectInspector = (projectId: string) => {
    const rank = rankById.get(projectId);
    if (rank) {
      onInspect({
        kind: "project",
        project: rank,
        reportItem: reportById.get(projectId) ?? null,
        lens: "value",
      });
    } else {
      onOpenProjectDetail?.(projectId);
    }
  };

  const handleResumeTopSession = async (
    e: React.MouseEvent,
    s: SessionDrilldownItem,
    projectId: string
  ) => {
    e.stopPropagation();
    try {
      if (s.engine === "t3" && s.t3ThreadId) {
        if (onOpenT3Thread) onOpenT3Thread(s.t3ThreadId);
        else await api.focusT3AppWindow(t3HomeOverride, s.projectPath, s.t3ThreadId);
        onToast(`已聚焦 T3 线程：${s.title}`, "success");
        return;
      }
      if (!s.projectPath || !s.sessionId) {
        openProjectInspector(projectId);
        return;
      }
      if (s.engine === "claude") {
        await api.openClaudeSessionSmart(s.projectPath, s.sessionId, null);
        onToast(`已唤起 Claude 会话：${s.title}`, "success");
      } else if (s.engine === "codex") {
        await api.openCodexResumeTerminal(s.projectPath, s.sessionId);
        onToast(`已唤起 Codex 会话：${s.title}`, "success");
      } else if (s.engine === "agy") {
        await api.openAgyResumeTerminal(s.projectPath, s.sessionId);
        onToast(`已唤起 AGY 会话：${s.title}`, "success");
      }
    } catch (err) {
      onToast(String(err), "error");
    }
  };

  const handleAdoptDir = async (cwd: string, folderName: string) => {
    if (busyAdoptCwd) return;
    setBusyAdoptCwd(cwd);
    try {
      await api.addManualProject(cwd);
      onToast(`已纳管目录「${folderName}」`, "success");
      onAdoptedDirectory();
    } catch (err) {
      onToast(`纳管失败: ${String(err)}`, "error");
    } finally {
      setBusyAdoptCwd(null);
    }
  };

  const activeFilterCount =
    (includeArchived ? 1 : 0) + (excludeSandbox ? 1 : 0);

  const engineParts: string[] = [];
  if (kpis.claudeTokens > 0) engineParts.push(`C ${formatTokenCount(kpis.claudeTokens)}`);
  if (kpis.codexTokens > 0) engineParts.push(`X ${formatTokenCount(kpis.codexTokens)}`);
  if (kpis.agyTokens > 0) engineParts.push(`AGY ${formatTokenCount(kpis.agyTokens)}`);

  const totalForgetCount =
    antiAmnesia.unfinished.length +
    antiAmnesia.stalled.length +
    antiAmnesia.uncommitted.length;

  return (
    <div
      data-testid="report-overview-view"
      className="mx-auto w-full max-w-[1360px] space-y-5"
    >
      {/* 0. Pending Flags from Latest Retro Archive (only when open flags exist) */}
      {latestArchiveWithFlags && onToggleRetroFlag && (
        <section
          data-testid="overview-retro-flags-strip"
          className="rounded-xl border border-[var(--accent-border)]/70 bg-[var(--surface-panel)] px-5 py-3 text-xs"
        >
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="font-semibold text-[var(--text-primary)]">
                上期复盘待办
              </span>
              <span className="font-mono text-[11px] text-[var(--text-muted)]">
                {latestArchiveWithFlags.title} · 已核销{" "}
                {latestArchiveWithFlags.flags.filter((f) => f.done).length}/
                {latestArchiveWithFlags.flags.length}
              </span>
            </div>
            <span className="text-[11px] text-[var(--text-muted)]">
              勾选直接核销，点击项目名可在右侧抽屉续接
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {latestArchiveWithFlags.flags.map((flag) => (
              <div
                key={flag.id}
                className={`inline-flex items-center gap-2 rounded-lg border px-2.5 py-1 transition ${
                  flag.done
                    ? "border-[var(--border-hairline)] bg-[var(--surface-base)]/40 text-[var(--text-muted)] line-through opacity-65"
                    : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-primary)]"
                }`}
              >
                <button
                  type="button"
                  disabled={busyFlagId === flag.id}
                  onClick={async () => {
                    setBusyFlagId(flag.id);
                    try {
                      await onToggleRetroFlag(
                        latestArchiveWithFlags.id,
                        flag.id,
                        !flag.done
                      );
                    } finally {
                      setBusyFlagId(null);
                    }
                  }}
                  aria-label={flag.done ? "取消完成" : "标记已完成"}
                  className={`flex h-3.5 w-3.5 items-center justify-center rounded border transition ${
                    flag.done
                      ? "border-[var(--accent)] bg-[var(--accent)] text-white"
                      : "border-[var(--border-strong)] hover:border-[var(--accent)]"
                  }`}
                >
                  {flag.done && <Check className="h-2.5 w-2.5" />}
                </button>
                {flag.projectId ? (
                  <button
                    type="button"
                    onClick={() => openProjectInspector(flag.projectId!)}
                    className="font-medium hover:text-[var(--accent)]"
                  >
                    {flag.text}
                  </button>
                ) : (
                  <span>{flag.text}</span>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 1. 4 Rich Yet Restrained Hero KPI Cards */}
      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-5 py-4">
          <div className="text-xs font-medium text-[var(--text-muted)]">
            实际产出
          </div>
          <div className="mt-2 flex items-baseline gap-2 tabular-nums">
            <span className="text-2xl font-semibold tracking-tight text-[var(--text-primary)]">
              {kpis.commits.toLocaleString()}
            </span>
            <span className="text-xs text-[var(--text-muted)]">次提交</span>
          </div>
          <div className="mt-1.5 truncate text-xs tabular-nums text-[var(--text-muted)]">
            {kpis.activeProjects} 活跃项目
            {(kpis.linesAdded > 0 || kpis.linesDeleted > 0) && (
              <>
                {" · "}
                <span className="text-emerald-600 dark:text-emerald-400">
                  +{kpis.linesAdded.toLocaleString()}
                </span>{" "}
                <span className="text-rose-500">
                  -{kpis.linesDeleted.toLocaleString()}
                </span>
              </>
            )}
          </div>
        </div>

        <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-5 py-4">
          <div className="text-xs font-medium text-[var(--text-muted)]">
            AI 投入
          </div>
          <div className="mt-2 flex items-baseline gap-2 tabular-nums">
            <span className="text-2xl font-semibold tracking-tight text-[var(--text-primary)]">
              {kpis.totalTokens > 0 ? formatTokenCount(kpis.totalTokens) : "0"}
            </span>
            <span className="text-xs text-[var(--text-muted)]">
              {kpis.costUsd > 0
                ? formatCostUsd(kpis.costUsd, kpis.costEstimated)
                : "$0.00"}
            </span>
          </div>
          <div className="mt-1.5 truncate font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
            {engineParts.length > 0 ? engineParts.join(" · ") : "暂无算力记录"}
            {kpis.tokenDeltaPct !== null && (
              <span className="ml-1.5">
                ({kpis.tokenDeltaPct >= 0 ? "+" : ""}
                {kpis.tokenDeltaPct.toFixed(0)}%)
              </span>
            )}
          </div>
        </div>

        <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-5 py-4">
          <div className="text-xs font-medium text-[var(--text-muted)]">
            协作与推进
          </div>
          <div className="mt-2 flex items-baseline gap-2 tabular-nums">
            <span className="text-2xl font-semibold tracking-tight text-[var(--text-primary)]">
              {kpis.sessions.toLocaleString()}
            </span>
            <span className="text-xs text-[var(--text-muted)]">次会话</span>
          </div>
          <div className="mt-1.5 truncate text-xs tabular-nums text-[var(--text-muted)]">
            完成 {kpis.completedChanges} 待改 · {kpis.progressEntries} 日志 ·{" "}
            {kpis.activeDays}/{kpis.spanDays} 天活跃
          </div>
        </div>

        <button
          type="button"
          onClick={() => {
            if (antiAmnesia.totalCount > 0) {
              reminderSectionRef.current?.scrollIntoView({
                behavior: "smooth",
                block: "center",
              });
            } else if (attentionProjectCount > 0) {
              setTableMode("projects");
              setFilter("attention");
            }
          }}
          className={`rounded-xl border bg-[var(--surface-panel)] px-5 py-4 text-left transition ${
            totalForgetCount > 0 || kpis.attentionCount > 0
              ? "border-amber-500/35 hover:border-amber-500/60"
              : "cursor-default border-[var(--border-hairline)]"
          }`}
        >
          <div className="flex items-center justify-between text-xs font-medium text-[var(--text-muted)]">
            <span>防遗忘与风险</span>
            {(totalForgetCount > 0 || kpis.attentionCount > 0) && (
              <span className="h-2 w-2 rounded-full bg-amber-500" />
            )}
          </div>
          <div className="mt-2 flex items-baseline gap-2 tabular-nums">
            <span
              className={`text-2xl font-semibold tracking-tight ${
                totalForgetCount > 0 || kpis.attentionCount > 0
                  ? "text-amber-600 dark:text-amber-400"
                  : "text-[var(--text-primary)]"
              }`}
            >
              {totalForgetCount > 0
                ? totalForgetCount
                : kpis.attentionCount > 0
                ? kpis.attentionCount
                : "健康"}
            </span>
            {(totalForgetCount > 0 || kpis.attentionCount > 0) && (
              <span className="text-xs text-[var(--text-muted)]">
                {totalForgetCount > 0 ? "项待接续" : "项需留意"}
              </span>
            )}
          </div>
          <div className="mt-1.5 truncate text-xs text-[var(--text-muted)]">
            {kpis.attentionSummary ?? "无搁置项目或高危风险"}
          </div>
        </button>
      </section>

      {/* 2. Daily Trend Chart with Dual-Axis Compare & Rhythm Summary */}
      <TrendChart
        points={trendPoints}
        rhythm={focusRhythm}
        pinnedDate={pinnedDate}
        loading={loading}
        onSelectDate={onSelectDate}
      />

      {/* 2.5 Full-Portfolio 6-Tier Temperature Strip (Zero Blind Spots) */}
      {temperatureSummary.total > 0 && (
        <section
          data-testid="overview-temperature-strip"
          className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-5 py-3.5 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
              <span className="font-semibold text-[var(--text-primary)]">
                全项目温冷全景{" "}
                <span className="font-mono text-[11px] font-normal text-[var(--text-muted)]">
                  ({temperatureSummary.total})
                </span>
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                {temperatureSummary.tiers.map((t) => {
                  const selected = temperatureFilter === t.tier;
                  return (
                    <button
                      key={t.tier}
                      type="button"
                      data-testid={`temp-tier-${t.tier}`}
                      disabled={t.count === 0 && !selected}
                      title={`${t.label}：${t.hint}（点击在下方项目表查看全部）`}
                      onClick={() => {
                        const next = selected ? null : t.tier;
                        setTemperatureFilter(next);
                        if (next) {
                          setTableMode("projects");
                          setFilter("all");
                          tableSectionRef.current?.scrollIntoView({
                            behavior: "smooth",
                            block: "nearest",
                          });
                        }
                      }}
                      className={`inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 transition disabled:cursor-default disabled:opacity-40 ${
                        selected
                          ? "bg-[var(--accent-soft)] font-semibold text-[var(--accent)] ring-1 ring-[var(--accent-border)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <span
                        className="h-2 w-2 rounded-full"
                        style={{ backgroundColor: t.color }}
                      />
                      <span>{t.label}</span>
                      <span className="font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                        {t.count}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center gap-2">
              {temperatureFilter && (
                <button
                  type="button"
                  onClick={() => setTemperatureFilter(null)}
                  className="text-[11px] font-medium text-[var(--accent)] hover:underline"
                >
                  清除温层筛选
                </button>
              )}
              {antiAmnesia.totalCount === 0 &&
                batchRemediationCount > 0 &&
                onOpenBatchRemediation && (
                  <button
                    type="button"
                    data-testid="overview-batch-remediation-btn"
                    onClick={onOpenBatchRemediation}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    批量整改提示词 ({batchRemediationCount})
                  </button>
                )}
              {antiAmnesia.totalCount === 0 && triageCount > 0 && onStartTriage && (
                <button
                  type="button"
                  data-testid="overview-start-triage-btn"
                  onClick={onStartTriage}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--accent)] transition hover:brightness-95"
                >
                  <Layers className="h-3.5 w-3.5" />
                  开始过筛 ({triageCount})
                </button>
              )}
            </div>
          </div>

          <div className="mt-2.5 flex h-1.5 w-full gap-0.5 overflow-hidden rounded-full bg-[var(--surface-subtle)]">
            {temperatureSummary.tiers
              .filter((t) => t.count > 0)
              .map((t) => {
                const selected = temperatureFilter === t.tier;
                const dimmed = temperatureFilter !== null && !selected;
                return (
                  <button
                    key={t.tier}
                    type="button"
                    onClick={() => {
                      const next = selected ? null : t.tier;
                      setTemperatureFilter(next);
                      if (next) {
                        setTableMode("projects");
                        setFilter("all");
                      }
                    }}
                    title={`${t.label} · ${t.count} 个项目 (${t.pct.toFixed(0)}%) · ${t.hint}`}
                    style={{
                      width: `${Math.max(t.pct, 1.5)}%`,
                      backgroundColor: t.color,
                    }}
                    className={`h-full transition-opacity ${
                      dimmed
                        ? "opacity-25 hover:opacity-75"
                        : "opacity-90 hover:opacity-100"
                    }`}
                  />
                );
              })}
          </div>
        </section>
      )}

      {/* 3. Anti-Amnesia Radar ("别让自己忘记什么项目") */}
      {antiAmnesia.totalCount > 0 && (
        <section
          ref={reminderSectionRef}
          data-testid="overview-anti-amnesia"
          className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-hairline)] px-5 py-3">
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="text-[13.5px] font-semibold tracking-tight text-[var(--text-primary)]">
                待接续与防遗忘
              </h2>
              <div className="inline-flex flex-wrap rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
                {antiAmnesia.unfinished.length > 0 && (
                  <button
                    type="button"
                    data-testid="reminder-tab-unfinished"
                    onClick={() => {
                      setReminderTab("unfinished");
                      setExpandReminders(false);
                    }}
                    className={`rounded-md px-2.5 py-0.5 font-medium transition ${
                      reminderTab === "unfinished"
                        ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    未收尾现场{" "}
                    <span className="font-mono text-[10.5px]">
                      {antiAmnesia.unfinished.length}
                    </span>
                  </button>
                )}
                {antiAmnesia.stalled.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setReminderTab("stalled");
                      setExpandReminders(false);
                    }}
                    className={`rounded-md px-2.5 py-0.5 font-medium transition ${
                      reminderTab === "stalled"
                        ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    半途搁置{" "}
                    <span className="font-mono text-[10.5px]">
                      {antiAmnesia.stalled.length}
                    </span>
                  </button>
                )}
                {antiAmnesia.uncommitted.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setReminderTab("uncommitted");
                      setExpandReminders(false);
                    }}
                    className={`rounded-md px-2.5 py-0.5 font-medium transition ${
                      reminderTab === "uncommitted"
                        ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    仅聊未落盘{" "}
                    <span className="font-mono text-[10.5px]">
                      {antiAmnesia.uncommitted.length}
                    </span>
                  </button>
                )}
                {antiAmnesia.unmanaged.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setReminderTab("unmanaged");
                      setExpandReminders(false);
                    }}
                    className={`rounded-md px-2.5 py-0.5 font-medium transition ${
                      reminderTab === "unmanaged"
                        ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    未纳管新坑{" "}
                    <span className="font-mono text-[10.5px]">
                      {antiAmnesia.unmanaged.length}
                    </span>
                  </button>
                )}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {batchRemediationCount > 0 && onOpenBatchRemediation && (
                <button
                  type="button"
                  data-testid="overview-batch-remediation-btn"
                  onClick={onOpenBatchRemediation}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  批量整改提示词 ({batchRemediationCount})
                </button>
              )}
              {triageCount > 0 && onStartTriage && (
                <button
                  type="button"
                  data-testid="overview-start-triage-btn"
                  onClick={onStartTriage}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--accent)] transition hover:brightness-95"
                >
                  <Layers className="h-3.5 w-3.5" />
                  开始过筛 ({triageCount})
                </button>
              )}
            </div>
          </div>

          <div className="divide-y divide-[var(--border-hairline)]">
            {reminderTab === "unfinished" &&
              (expandReminders
                ? antiAmnesia.unfinished
                : antiAmnesia.unfinished.slice(0, 5)
              ).map((item) => (
                <div
                  key={item.projectId}
                  onClick={() => openProjectInspector(item.projectId)}
                  className="group flex cursor-pointer items-center justify-between gap-3 px-5 py-2.5 text-xs transition hover:bg-[var(--surface-base)]/75"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="truncate font-medium text-[var(--text-primary)] group-hover:text-[var(--accent)]">
                      {item.projectName}
                    </span>
                    {item.branch && (
                      <span className="shrink-0 font-mono text-[10.5px] text-[var(--text-muted)]">
                        {item.branch}
                      </span>
                    )}
                    <span className="truncate font-mono text-[11px] text-amber-700 dark:text-amber-400">
                      {[
                        item.dirtyCount > 0
                          ? `${item.dirtyCount} 个未提交改动`
                          : null,
                        item.aheadCount > 0
                          ? `${item.aheadCount} 个待推送`
                          : null,
                        item.needsReview ? "待 Review" : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {onOpenProjectTab && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenProjectTab(item.projectId, "git_workflow");
                        }}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                      >
                        <GitBranch className="h-3 w-3" />
                        去 Git 收尾
                      </button>
                    )}
                    <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)] opacity-50 group-hover:opacity-100" />
                  </div>
                </div>
              ))}

            {reminderTab === "stalled" &&
              (expandReminders
                ? antiAmnesia.stalled
                : antiAmnesia.stalled.slice(0, 5)
              ).map((item) => (
                <div
                  key={item.projectId}
                  onClick={() => openProjectInspector(item.projectId)}
                  className="group flex cursor-pointer items-center justify-between gap-3 px-5 py-2.5 text-xs transition hover:bg-[var(--surface-base)]/75"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="truncate font-medium text-[var(--text-primary)] group-hover:text-[var(--accent)]">
                      {item.projectName}
                    </span>
                    {item.groupName && (
                      <span className="shrink-0 text-[11px] text-[var(--text-muted)]">
                        {item.groupName}
                      </span>
                    )}
                    <span className="shrink-0 font-mono text-[11px] text-amber-700 dark:text-amber-400">
                      已闲置 {item.idleDays} 天
                    </span>
                    {(item.inProgressChanges > 0 || item.highPriorityOpen > 0) && (
                      <span className="truncate text-[11px] text-[var(--text-muted)]">
                        {item.inProgressChanges > 0
                          ? `${item.inProgressChanges} 进行中`
                          : ""}
                        {item.inProgressChanges > 0 && item.highPriorityOpen > 0
                          ? " · "
                          : ""}
                        {item.highPriorityOpen > 0
                          ? `${item.highPriorityOpen} 高优待办`
                          : ""}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {item.topSession && (
                      <button
                        type="button"
                        onClick={(e) =>
                          void handleResumeTopSession(
                            e,
                            item.topSession!,
                            item.projectId
                          )
                        }
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                      >
                        <Play className="h-2.5 w-2.5" />
                        续接上次会话
                      </button>
                    )}
                    <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)] opacity-50 group-hover:opacity-100" />
                  </div>
                </div>
              ))}

            {reminderTab === "uncommitted" &&
              (expandReminders
                ? antiAmnesia.uncommitted
                : antiAmnesia.uncommitted.slice(0, 5)
              ).map((item) => (
                <div
                  key={item.projectId}
                  onClick={() => openProjectInspector(item.projectId)}
                  className="group flex cursor-pointer items-center justify-between gap-3 px-5 py-2.5 text-xs transition hover:bg-[var(--surface-base)]/75"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="truncate font-medium text-[var(--text-primary)] group-hover:text-[var(--accent)]">
                      {item.projectName}
                    </span>
                    {item.groupName && (
                      <span className="shrink-0 text-[11px] text-[var(--text-muted)]">
                        {item.groupName}
                      </span>
                    )}
                    <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                      {item.sessions} 次会话
                      {item.tokens > 0
                        ? ` · ${formatTokenCount(item.tokens)}`
                        : ""}{" "}
                      · 0 提交
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {item.topSession && (
                      <button
                        type="button"
                        onClick={(e) =>
                          void handleResumeTopSession(
                            e,
                            item.topSession!,
                            item.projectId
                          )
                        }
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                      >
                        <Play className="h-2.5 w-2.5" />
                        续接对话
                      </button>
                    )}
                    <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)] opacity-50 group-hover:opacity-100" />
                  </div>
                </div>
              ))}

            {reminderTab === "unmanaged" &&
              (expandReminders
                ? antiAmnesia.unmanaged
                : antiAmnesia.unmanaged.slice(0, 5)
              ).map((b) => (
                <div
                  key={b.cwd ?? b.folderName}
                  className="flex items-center justify-between gap-3 px-5 py-2.5 text-xs"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="truncate font-medium text-[var(--text-primary)]">
                      {b.folderName}
                    </span>
                    <span className="font-mono text-[11px] text-[var(--text-muted)]">
                      {formatTokenCount(b.totalTokens)} · {b.sessionCount} 会话
                    </span>
                    {b.cwd && (
                      <span className="hidden truncate font-mono text-[10.5px] text-[var(--text-muted)] md:inline">
                        {b.cwd}
                      </span>
                    )}
                  </div>
                  {b.cwd && (
                    <button
                      type="button"
                      disabled={busyAdoptCwd === b.cwd}
                      onClick={() => void handleAdoptDir(b.cwd!, b.folderName)}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)] disabled:opacity-50"
                    >
                      <FolderPlus className="h-3 w-3" />
                      一键纳管
                    </button>
                  )}
                </div>
              ))}
          </div>

          {((reminderTab === "unfinished" && antiAmnesia.unfinished.length > 5) ||
            (reminderTab === "stalled" && antiAmnesia.stalled.length > 5) ||
            (reminderTab === "uncommitted" && antiAmnesia.uncommitted.length > 5) ||
            (reminderTab === "unmanaged" && antiAmnesia.unmanaged.length > 5)) && (
            <div className="border-t border-[var(--border-hairline)] px-5 py-2 text-center">
              <button
                type="button"
                onClick={() => setExpandReminders((v) => !v)}
                className="text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                {expandReminders ? "收起" : "展开全部"}
              </button>
            </div>
          )}
        </section>
      )}

      {/* 4. Understated Territory Changes Strip (New / Archived in Period) */}
      {(newProjects.length > 0 || archivedInPeriod.length > 0) && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-5 py-2.5 text-xs">
          <span className="font-medium text-[var(--text-muted)]">版图动态</span>
          {newProjects.map((np) => (
            <button
              key={np.projectId}
              type="button"
              onClick={() => openProjectInspector(np.projectId)}
              className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[11.5px] text-[var(--text-primary)] hover:border-[var(--accent-border)]"
            >
              <span className="text-emerald-600 dark:text-emerald-400">新</span>
              <span>{np.projectName}</span>
            </button>
          ))}
          {archivedInPeriod.map((name) => {
            const pid = projectIdByName.get(name);
            return (
              <button
                key={name}
                type="button"
                disabled={!pid}
                onClick={() => pid && openProjectInspector(pid)}
                className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] disabled:cursor-default"
              >
                <span className="text-[var(--text-muted)]">归档</span>
                <span>{name}</span>
              </button>
            );
          })}
        </div>
      )}

      <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-5 py-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-[var(--text-primary)]">赛道精力配比</h3>
          <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
            {([["tokens", "Token"], ["sessions", "会话"], ["commits", "提交"]] as const).map(([key, label]) => (
              <button key={key} type="button" aria-pressed={trackMetric === key}
                onClick={() => setTrackMetric(key)}
                className="rounded-md px-2.5 py-1 text-[var(--text-muted)] aria-pressed:bg-[var(--surface-panel)] aria-pressed:text-[var(--text-primary)] aria-pressed:shadow-2xs">
                {label}
              </button>
            ))}
          </div>
        </div>
        <DonutChart label="赛道精力配比" data={tracks} activeKey={groupFilter}
          sublabel={trackMetric === "tokens" ? "总 Token" : trackMetric === "sessions" ? "总会话" : "总提交"}
          formatValue={trackMetric === "tokens" ? formatTokenCount : undefined}
          onSelect={key => {
            setTableMode("projects");
            setGroupFilter(groupFilter === key ? null : key);
          }} />
      </section>

      {/* 5. Unified Sortable Breakdown Table */}
      <section
        ref={tableSectionRef}
        data-testid="overview-projects-table"
        className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-hairline)] px-5 py-3.5">
          <div className="flex flex-wrap items-center gap-3">
            <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
              <button
                type="button"
                data-testid="overview-table-projects"
                onClick={() => setTableMode("projects")}
                className={`rounded-md px-2.5 py-1 font-medium transition ${
                  tableMode === "projects"
                    ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                按项目
              </button>
              <button
                type="button"
                data-testid="overview-table-groups"
                onClick={() => {
                  setTableMode("groups");
                  setGroupFilter(null);
                }}
                className={`rounded-md px-2.5 py-1 font-medium transition ${
                  tableMode === "groups"
                    ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                按分组
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1">
              {FILTER_TABS.map((t) => {
                const active = filter === t.id;
                const badge =
                  t.id === "attention" && attentionProjectCount > 0
                    ? attentionProjectCount
                    : null;
                return (
                  <button
                    key={t.id}
                    type="button"
                    data-testid={`overview-filter-${t.id}`}
                    onClick={() => setFilter(t.id)}
                    className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition ${
                      active
                        ? "bg-[var(--surface-subtle)] text-[var(--text-primary)]"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {t.label}
                    {badge !== null && (
                      <span className="font-mono text-[10.5px] text-amber-600 dark:text-amber-400">
                        {badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            {groupFilter && tableMode === "projects" && (
              <span className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-xs font-medium text-[var(--accent)]">
                分组：{groupFilter === "__ungrouped__" ? "未分组" : groupFilter}
                <button
                  type="button"
                  onClick={() => setGroupFilter(null)}
                  aria-label="清除赛道筛选"
                  className="rounded p-0.5 hover:bg-black/10 dark:hover:bg-white/10"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            )}

            {temperatureFilter && tableMode === "projects" && (
              <span className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-xs font-medium text-[var(--accent)]">
                温层：
                {temperatureSummary.tiers.find((t) => t.tier === temperatureFilter)
                  ?.label ?? temperatureFilter}
                <button
                  type="button"
                  onClick={() => setTemperatureFilter(null)}
                  className="rounded p-0.5 hover:bg-black/10 dark:hover:bg-white/10"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {onJumpToRankings && (
              <button
                type="button"
                onClick={onJumpToRankings}
                className="hidden items-center gap-1 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--accent)] md:inline-flex"
              >
                看完整排行榜
                <ArrowUpRight className="h-3.5 w-3.5" />
              </button>
            )}

            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                data-search-input="true"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={tableMode === "projects" ? "搜索项目或分组..." : "搜索分组..."}
                className="w-44 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1.5 pr-7 pl-8 text-xs text-[var(--text-primary)] outline-none transition focus:border-[var(--accent-border)]"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  aria-label="清空搜索"
                  className="absolute top-1/2 right-2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>

            <div className="relative" ref={filterMenuRef}>
              <button
                type="button"
                data-testid="overview-filter-menu-btn"
                onClick={() => setFilterMenuOpen((v) => !v)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                  activeFilterCount > 0 || filterMenuOpen
                    ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                筛选
                {activeFilterCount > 0 && (
                  <span className="font-mono text-[10.5px]">
                    {activeFilterCount}
                  </span>
                )}
              </button>

              {filterMenuOpen && (
                <div className="absolute right-0 z-30 mt-1.5 w-52 rounded-xl border border-[var(--border-strong)] bg-[var(--surface-elevated)] p-2.5 text-xs shadow-xl">
                  <label className="flex cursor-pointer items-center justify-between rounded-lg px-2 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]">
                    <span>包含已归档项目</span>
                    <input
                      type="checkbox"
                      checked={includeArchived}
                      onChange={(e) => setIncludeArchived(e.target.checked)}
                      className="accent-[var(--accent)]"
                    />
                  </label>
                  <label className="flex cursor-pointer items-center justify-between rounded-lg px-2 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]">
                    <span>排除沙盒与实验</span>
                    <input
                      type="checkbox"
                      checked={excludeSandbox}
                      onChange={(e) => setExcludeSandbox(e.target.checked)}
                      className="accent-[var(--accent)]"
                    />
                  </label>
                </div>
              )}
            </div>
          </div>
        </div>

        {loading && allProjects.length === 0 ? (
          <div className="space-y-2 p-5">
            {[0, 1, 2, 3, 4].map((i) => (
              <div
                key={i}
                className="h-10 animate-pulse rounded-lg bg-[var(--surface-subtle)]/60"
              />
            ))}
          </div>
        ) : tableMode === "projects" ? (
          projectRows.length === 0 ? (
            <div className="px-5 py-12 text-center text-xs text-[var(--text-muted)]">
              当前筛选条件下暂无匹配项目
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border-hairline)] text-[11px] font-medium text-[var(--text-muted)]">
                    <th className="py-2.5 pr-4 pl-5">
                      <button
                        type="button"
                        onClick={() => toggleSort("name")}
                        className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
                      >
                        项目
                        {renderSortIcon("name")}
                      </button>
                    </th>
                    <th className="px-4 py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() => toggleSort("commits")}
                        className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
                      >
                        提交 / 代码变动
                        {renderSortIcon("commits")}
                      </button>
                    </th>
                    <th className="px-4 py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() => toggleSort("sessions")}
                        className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
                      >
                        会话
                        {renderSortIcon("sessions")}
                      </button>
                    </th>
                    <th className="px-4 py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() => toggleSort("tokens")}
                        className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
                      >
                        Token / 费用
                        {renderSortIcon("tokens")}
                      </button>
                    </th>
                    <th className="py-2.5 pr-5 pl-4 text-right">状态</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-hairline)]">
                  {projectRows.map((row) => {
                    const barPct =
                      row.tokens > 0
                        ? Math.max(4, (row.tokens * 100) / maxRowTokens)
                        : 0;
                    return (
                      <tr
                        key={row.projectId}
                        onClick={() => openProjectInspector(row.projectId)}
                        className="group cursor-pointer transition hover:bg-[var(--surface-base)]/75"
                      >
                        <td className="py-3 pr-4 pl-5">
                          <div className="flex items-center gap-2">
                            <span className="font-medium text-[var(--text-primary)] group-hover:text-[var(--accent)]">
                              {row.projectName}
                            </span>
                            {!row.isUngrouped && (
                              <span className="text-[11px] text-[var(--text-muted)]">
                                {row.groupName}
                              </span>
                            )}
                            {row.isNew && (
                              <span className="rounded bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
                                新
                              </span>
                            )}
                            {row.isArchived && (
                              <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                                归档
                              </span>
                            )}
                          </div>
                        </td>

                        <td className="px-4 py-3 text-right font-mono tabular-nums">
                          {row.commits > 0 ? (
                            <div className="inline-flex items-baseline gap-2">
                              <span className="text-[var(--text-primary)]">
                                {row.commits}
                              </span>
                              {(row.linesAdded > 0 || row.linesDeleted > 0) && (
                                <span className="text-[11px] text-[var(--text-muted)]">
                                  <span className="text-emerald-600 dark:text-emerald-400">
                                    +{row.linesAdded.toLocaleString()}
                                  </span>{" "}
                                  <span className="text-rose-500">
                                    -{row.linesDeleted.toLocaleString()}
                                  </span>
                                </span>
                              )}
                            </div>
                          ) : (
                            <span className="text-[var(--text-muted)]">—</span>
                          )}
                        </td>

                        <td className="px-4 py-3 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                          {row.sessions > 0 ? row.sessions : "—"}
                        </td>

                        <td className="px-4 py-3 text-right font-mono tabular-nums">
                          {row.tokens > 0 ? (
                            <div>
                              <div className="inline-flex items-baseline gap-2">
                                <span className="text-[var(--text-primary)]">
                                  {formatTokenCount(row.tokens)}
                                </span>
                                {row.costUsd > 0 && (
                                  <span className="text-[11px] text-[var(--text-muted)]">
                                    {formatCostUsd(row.costUsd, row.costEstimated)}
                                  </span>
                                )}
                              </div>
                              {barPct > 0 && (
                                <div className="mt-1 ml-auto h-1 w-20 overflow-hidden rounded-full bg-[var(--surface-subtle)]">
                                  <div
                                    className="h-full rounded-full bg-[var(--accent)]/70"
                                    style={{ width: `${barPct}%` }}
                                  />
                                </div>
                              )}
                            </div>
                          ) : (
                            <span className="text-[var(--text-muted)]">—</span>
                          )}
                        </td>

                        <td className="py-3 pr-5 pl-4 text-right">
                          <div className="inline-flex items-center justify-end gap-2">
                            {row.needsAttention ? (
                              <span
                                title={row.attentionReason ?? "需要关注"}
                                className="inline-flex max-w-[150px] items-center gap-1.5 truncate rounded-md bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-400"
                              >
                                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
                                <span className="truncate">
                                  {row.attentionReason ?? "需关注"}
                                </span>
                              </span>
                            ) : row.temperatureTier === "standby" ? (
                              <span className="text-[11px] text-[var(--text-muted)]">
                                待命
                                {row.idleDays !== null ? ` · ${row.idleDays}d` : ""}
                              </span>
                            ) : temperatureFilter === "sleeping" ||
                              temperatureFilter === "frozen" ||
                              row.temperatureTier === "sleeping" ||
                              row.temperatureTier === "frozen" ? (
                              <span className="font-mono text-[11px] text-[var(--text-muted)]">
                                {row.idleDays !== null
                                  ? `闲置 ${row.idleDays}d`
                                  : "从未动过"}
                              </span>
                            ) : row.sessionOnly ? (
                              <span className="text-[11px] text-[var(--text-muted)]">
                                仅对话
                              </span>
                            ) : (
                              <span className="text-[11px] text-[var(--text-muted)]">
                                正常
                              </span>
                            )}
                            <button
                              type="button"
                              title="进入项目详情页"
                              onClick={(e) => {
                                e.stopPropagation();
                                onOpenProjectDetail?.(row.projectId);
                              }}
                              className="rounded p-1 text-[var(--text-muted)] opacity-0 transition hover:bg-[var(--surface-subtle)] hover:text-[var(--accent)] group-hover:opacity-100"
                            >
                              <ArrowUpRight className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )
        ) : groupRows.length === 0 ? (
          <div className="px-5 py-12 text-center text-xs text-[var(--text-muted)]">
            暂无分组汇总数据
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--border-hairline)] text-[11px] font-medium text-[var(--text-muted)]">
                  <th className="py-2.5 pr-4 pl-5">分组</th>
                  <th className="px-4 py-2.5 text-right">项目数</th>
                  <th className="px-4 py-2.5 text-right">
                    <button
                      type="button"
                      onClick={() => toggleSort("commits")}
                      className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
                    >
                      提交 / 代码变动
                      {renderSortIcon("commits")}
                    </button>
                  </th>
                  <th className="px-4 py-2.5 text-right">
                    <button
                      type="button"
                      onClick={() => toggleSort("sessions")}
                      className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
                    >
                      会话
                      {renderSortIcon("sessions")}
                    </button>
                  </th>
                  <th className="py-2.5 pr-5 pl-4 text-right">
                    <button
                      type="button"
                      onClick={() => toggleSort("tokens")}
                      className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
                    >
                      Token / 费用
                      {renderSortIcon("tokens")}
                    </button>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-hairline)]">
                {groupRows.map((g) => (
                  <tr
                    key={g.groupKey}
                    onClick={() => {
                      setGroupFilter(g.groupKey);
                      setTableMode("projects");
                    }}
                    className="group cursor-pointer transition hover:bg-[var(--surface-base)]/75"
                  >
                    <td className="py-3 pr-4 pl-5 font-medium text-[var(--text-primary)] group-hover:text-[var(--accent)]">
                      <span>{g.groupName}</span>
                      {g.attentionCount > 0 && (
                        <span className="ml-2 text-[11px] font-normal text-amber-600 dark:text-amber-400">
                          {g.attentionCount} 项需关注
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                      {g.projectCount}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums">
                      {g.commits > 0 ? (
                        <span className="text-[var(--text-primary)]">
                          {g.commits}
                          {(g.linesAdded > 0 || g.linesDeleted > 0) && (
                            <span className="ml-2 text-[11px] text-[var(--text-muted)]">
                              +{g.linesAdded.toLocaleString()} / -
                              {g.linesDeleted.toLocaleString()}
                            </span>
                          )}
                        </span>
                      ) : (
                        <span className="text-[var(--text-muted)]">—</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                      {g.sessions > 0 ? g.sessions : "—"}
                    </td>
                    <td className="py-3 pr-5 pl-4 text-right font-mono tabular-nums">
                      {g.tokens > 0 ? (
                        <div className="inline-flex items-baseline gap-2">
                          <span className="text-[var(--text-primary)]">
                            {formatTokenCount(g.tokens)}
                          </span>
                          {g.costUsd > 0 && (
                            <span className="text-[11px] text-[var(--text-muted)]">
                              {formatCostUsd(g.costUsd, g.costEstimated)}
                            </span>
                          )}
                        </div>
                      ) : (
                        <span className="text-[var(--text-muted)]">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
