import {
  AlertTriangle,
  ArrowUpRight,
  Calendar,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Flame,
  Lightbulb,
  Link2,
  RefreshCw,
  Trophy,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { getCachedPeriodReport, setCachedPeriodReport } from "../lib/pageCache";
import {
  buildCrossEngineTopSessions,
  buildProjectRoiRows,
  generateTokenDiagnostics,
  type DiagnosticAction,
  type InsightsDateRange,
} from "../lib/tokenDiagnostics";
import {
  addDaysIso,
  dayCount,
  isIsoDate,
  todayIso,
} from "../lib/tokenHeatmap";
import type {
  AiEngine,
  AppSettings,
  CodexSessionEntry,
  PeriodReport,
  ProjectRankingLens,
  ProjectView,
  SessionRankingLens,
  T3Overview,
  TokenSessionRank,
} from "../types";
import type { DetailTab } from "./ProjectDetailPage";

type InsightsPresetKey = "today" | "7d" | "14d" | "30d" | "all" | "custom";

const RANGE_OPTIONS: { key: InsightsPresetKey; label: string }[] = [
  { key: "today", label: "今天" },
  { key: "7d", label: "7 天" },
  { key: "14d", label: "14 天" },
  { key: "30d", label: "30 天" },
  { key: "all", label: "全部" },
  { key: "custom", label: "自定义" },
];

export interface TokenInsightsPanelProps {
  projects: ProjectView[];
  settings?: AppSettings | null;
  enabledAiEngines: AiEngine[];
  syncedRange?: InsightsDateRange | null;
  hideLocalRangeControls?: boolean;
  refreshNonce?: number;
  onClearPinnedDay?: () => void;
  onInspectProject?: (id: string) => void;
  onOpenProjectTab?: (id: string, tab: DetailTab) => void;
  onOpenSessionsRadar?: () => void;
  onOpenT3Thread?: (threadId: string) => void;
  onOpenRankings?: (opts: {
    target?: "projects" | "groups" | "sessions";
    projectLens?: ProjectRankingLens;
    sessionLens?: SessionRankingLens;
  }) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

export function TokenInsightsPanel({
  projects,
  settings,
  enabledAiEngines,
  syncedRange,
  hideLocalRangeControls = false,
  refreshNonce = 0,
  onClearPinnedDay,
  onInspectProject,
  onOpenProjectTab,
  onOpenSessionsRadar,
  onOpenT3Thread,
  onOpenRankings,
  onToast,
}: TokenInsightsPanelProps) {
  const [followHeatmap, setFollowHeatmap] = useState<boolean>(true);
  const [localPreset, setLocalPreset] = useState<InsightsPresetKey>("14d");
  const [customStart, setCustomStart] = useState<string>(() =>
    addDaysIso(todayIso(), -13)
  );
  const [customEnd, setCustomEnd] = useState<string>(() => todayIso());
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [claudeSessions, setClaudeSessions] = useState<TokenSessionRank[]>([]);
  const [codexSessions, setCodexSessions] = useState<CodexSessionEntry[]>([]);
  const [t3Overview, setT3Overview] = useState<T3Overview | null>(null);
  const [periodReport, setPeriodReport] = useState<PeriodReport | null>(null);
  const [scannedCount, setScannedCount] = useState(0);
  const requestIdRef = useRef(0);
  const lastRefreshNonceRef = useRef(refreshNonce);
  const prevPinnedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const key = syncedRange?.isPinnedDay
      ? `${syncedRange.startDate}|${syncedRange.endDate}`
      : null;
    if (key && key !== prevPinnedKeyRef.current) {
      setFollowHeatmap(true);
    }
    prevPinnedKeyRef.current = key;
  }, [syncedRange?.isPinnedDay, syncedRange?.startDate, syncedRange?.endDate]);

  const t3HomeOverride = settings?.t3codeHomePath?.trim() || null;

  const activeRange = useMemo<InsightsDateRange>(() => {
    if ((hideLocalRangeControls || followHeatmap) && syncedRange) {
      return syncedRange;
    }
    const today = todayIso();
    switch (localPreset) {
      case "today":
        return { startDate: today, endDate: today, label: "今天", preset: "today" };
      case "7d":
        return {
          startDate: addDaysIso(today, -6),
          endDate: today,
          label: "近 7 天",
          preset: "7d",
        };
      case "14d":
        return {
          startDate: addDaysIso(today, -13),
          endDate: today,
          label: "近 14 天",
          preset: "14d",
        };
      case "30d":
        return {
          startDate: addDaysIso(today, -29),
          endDate: today,
          label: "近 30 天",
          preset: "30d",
        };
      case "all":
        return {
          startDate: "all",
          endDate: today,
          label: "全部历史",
          preset: "all",
        };
      case "custom":
        return {
          startDate: customStart,
          endDate: customEnd,
          label:
            customStart === customEnd
              ? customStart
              : `${customStart} ~ ${customEnd}`,
          preset: "custom",
        };
    }
  }, [followHeatmap, syncedRange, localPreset, customStart, customEnd]);

  const spanDays = useMemo(() => {
    if (activeRange.startDate === "all") return 0;
    if (isIsoDate(activeRange.startDate) && isIsoDate(activeRange.endDate)) {
      return Math.max(1, dayCount(activeRange.startDate, activeRange.endDate));
    }
    return 14;
  }, [activeRange.startDate, activeRange.endDate]);

  const selectLocalPreset = (key: InsightsPresetKey) => {
    setFollowHeatmap(false);
    setLocalPreset(key);
    if (key === "custom") {
      // Seed custom inputs from currently visible active range when switching into custom
      if (isIsoDate(activeRange.startDate) && isIsoDate(activeRange.endDate)) {
        setCustomStart(activeRange.startDate);
        setCustomEnd(activeRange.endDate);
      }
    }
  };

  const shiftCustomRange = (dir: -1 | 1) => {
    const today = todayIso();
    const span =
      isIsoDate(customStart) && isIsoDate(customEnd)
        ? Math.max(1, dayCount(customStart, customEnd))
        : 14;
    let nextEnd = addDaysIso(customEnd, dir * span);
    let nextStart = addDaysIso(customStart, dir * span);
    if (nextEnd > today) {
      nextEnd = today;
      nextStart = addDaysIso(today, -(span - 1));
    }
    if (nextStart < "2020-01-01") {
      nextStart = "2020-01-01";
    }
    setFollowHeatmap(false);
    setLocalPreset("custom");
    setCustomStart(nextStart);
    setCustomEnd(nextEnd);
  };

  const loadAll = useCallback(
    async (forceRefresh = false) => {
      const reqId = requestIdRef.current + 1;
      requestIdRef.current = reqId;
      setLoading(true);
      setLoadError(null);
      try {
        const rangeArg = {
          startDate: activeRange.startDate,
          endDate: activeRange.endDate,
        };
        const reportKey = `${activeRange.startDate}|${activeRange.endDate}`;
        const cachedRep = forceRefresh ? null : getCachedPeriodReport(reportKey);
        let reuseCachedRep = false;
        if (forceRefresh) {
          await api.ensureTelemetryFresh(t3HomeOverride, true).catch(() => -1);
        } else if (cachedRep && (cachedRep.telemetryEpoch ?? 0) > 0) {
          const liveEpoch = await api
            .ensureTelemetryFresh(t3HomeOverride, false)
            .catch(() => -1);
          if (liveEpoch === cachedRep.telemetryEpoch) {
            reuseCachedRep = true;
          }
        }
        let anyError: string | null = null;
        const [board, rep, codex, t3] = await Promise.all([
          api.getTokenSessionLeaderboard(spanDays, 25, rangeArg).catch((e) => {
            anyError = anyError ?? String(e);
            return null;
          }),
          reuseCachedRep && cachedRep
            ? Promise.resolve(cachedRep)
            : api
                .generatePeriodReport(spanDays, rangeArg)
                .then((r) => {
                  setCachedPeriodReport(reportKey, r);
                  return r;
                })
                .catch((e) => {
                  anyError = anyError ?? String(e);
                  return null;
                }),
          enabledAiEngines.includes("codex")
            ? api.listCodexSessions(false).catch(() => [] as CodexSessionEntry[])
            : Promise.resolve([] as CodexSessionEntry[]),
          enabledAiEngines.includes("t3")
            ? api.getT3Overview(t3HomeOverride).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (requestIdRef.current !== reqId) return;
        if (!board && !rep && anyError) {
          setLoadError(anyError);
          onToast(`效能诊断加载失败: ${anyError}`, "error");
        }
        if (board) {
          setClaudeSessions(board.sessions);
          setScannedCount(board.totalSessionsScanned);
        } else {
          setClaudeSessions([]);
          setScannedCount(0);
        }
        setPeriodReport(rep);
        setCodexSessions(codex);
        setT3Overview(t3);
      } finally {
        if (requestIdRef.current === reqId) setLoading(false);
      }
    },
    [
      activeRange.startDate,
      activeRange.endDate,
      spanDays,
      enabledAiEngines,
      t3HomeOverride,
      onToast,
    ]
  );

  useEffect(() => {
    const isExplicitRefresh = refreshNonce !== lastRefreshNonceRef.current;
    lastRefreshNonceRef.current = refreshNonce;
    void loadAll(isExplicitRefresh);
  }, [loadAll, refreshNonce]);

  const crossSessions = useMemo(
    () =>
      buildCrossEngineTopSessions({
        claudeSessions,
        codexSessions,
        t3Overview,
        projects,
        settings,
        days: spanDays || 14,
        startDate: activeRange.startDate,
        endDate: activeRange.endDate,
      }),
    [
      claudeSessions,
      codexSessions,
      t3Overview,
      projects,
      settings,
      spanDays,
      activeRange.startDate,
      activeRange.endDate,
    ]
  );

  const roiRows = useMemo(
    () => buildProjectRoiRows(periodReport, claudeSessions),
    [periodReport, claudeSessions]
  );

  const advices = useMemo(
    () =>
      generateTokenDiagnostics({
        report: periodReport,
        claudeSessions,
        crossSessions,
        roiRows,
        projects,
        rangeLabel: activeRange.label,
      }),
    [periodReport, claudeSessions, crossSessions, roiRows, projects, activeRange.label]
  );

  const handleAction = (action: DiagnosticAction) => {
    if (action.kind === "inspect_project" && action.projectId) {
      onInspectProject?.(action.projectId);
    } else if (action.kind === "open_project_ai" && action.projectId) {
      onOpenProjectTab?.(action.projectId, "ai_profile");
    } else if (action.kind === "open_project_docs" && action.projectId) {
      onOpenProjectTab?.(action.projectId, "docs_memory");
    } else if (action.kind === "focus_t3_thread" && action.t3ThreadId) {
      onOpenT3Thread?.(action.t3ThreadId);
    } else if (action.kind === "open_sessions_radar") {
      onOpenSessionsRadar?.();
    }
  };

  return (
    <div data-testid="token-insights-panel" className="space-y-4">
      {/* Header Bar */}
      <div className="pm-card rounded-2xl border border-[var(--border-hairline)] p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                <Lightbulb className="h-4 w-4 text-amber-500" />
                行动型效能诊断与省流建议
              </h2>
              {followHeatmap && syncedRange ? (
                syncedRange.isPinnedDay ? (
                  <span className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--accent)]">
                    <Calendar className="h-3 w-3" />
                    {syncedRange.label}
                    {onClearPinnedDay && (
                      <button
                        type="button"
                        onClick={onClearPinnedDay}
                        title="取消热力图单日下钻"
                        className="ml-0.5 rounded-full p-0.5 hover:bg-black/10 dark:hover:bg-white/10"
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    )}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]">
                    <Link2 className="h-3 w-3 text-[var(--accent)]" />
                    联动上方 · {syncedRange.label}
                  </span>
                )
              ) : (
                syncedRange && (
                  <button
                    type="button"
                    onClick={() => setFollowHeatmap(true)}
                    className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--accent)] transition hover:brightness-110"
                    title="重新跟随上方热力图的时间段"
                  >
                    <Link2 className="h-3 w-3" />
                    同步上方（{syncedRange.label}）
                  </button>
                )
              )}
            </div>
            <p className="mt-0.5 text-xs text-[var(--text-muted)]">
              当前统计区间{" "}
              <span className="font-mono text-[var(--text-secondary)]">
                {activeRange.startDate === "all"
                  ? `全部历史 ~ ${activeRange.endDate}`
                  : activeRange.startDate === activeRange.endDate
                  ? activeRange.startDate
                  : `${activeRange.startDate} ~ ${activeRange.endDate}`}
              </span>{" "}
              · 已扫描 {scannedCount} 个 Claude 会话
              {(() => {
                const extras: string[] = [];
                if (enabledAiEngines.includes("codex")) extras.push("Codex");
                if (enabledAiEngines.includes("t3")) extras.push("T3");
                return extras.length > 0 ? ` + 区间活跃 ${extras.join(" / ")}` : "";
              })()}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!hideLocalRangeControls && (
            <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
              {RANGE_OPTIONS.map((opt) => {
                const active = !followHeatmap && localPreset === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    data-testid={`insights-range-${opt.key}`}
                    onClick={() => selectLocalPreset(opt.key)}
                    className={`rounded-md px-2 py-1 font-medium transition ${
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
            )}
            {!hideLocalRangeControls && !followHeatmap && localPreset === "custom" && (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  title="上一等长周期"
                  onClick={() => shiftCustomRange(-1)}
                  className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <ChevronLeft className="h-3 w-3" />
                </button>
                <input
                  type="date"
                  data-testid="insights-range-start"
                  aria-label="对话分析开始日期"
                  value={customStart}
                  min="2020-01-01"
                  max={customEnd}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (!isIsoDate(v) || v > customEnd) return;
                    setCustomStart(v);
                  }}
                  className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)] outline-none focus:border-[var(--accent-border)]"
                />
                <span className="text-[10px] text-[var(--text-muted)]">至</span>
                <input
                  type="date"
                  data-testid="insights-range-end"
                  aria-label="对话分析结束日期"
                  value={customEnd}
                  min={customStart}
                  max={todayIso()}
                  onChange={(e) => {
                    const v = e.target.value;
                    const capped = v > todayIso() ? todayIso() : v;
                    if (!isIsoDate(capped) || capped < customStart) return;
                    setCustomEnd(capped);
                  }}
                  className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)] outline-none focus:border-[var(--accent-border)]"
                />
                <button
                  type="button"
                  title="下一等长周期"
                  disabled={customEnd >= todayIso()}
                  onClick={() => shiftCustomRange(1)}
                  className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <ChevronRight className="h-3 w-3" />
                </button>
              </div>
            )}
            {!hideLocalRangeControls && (
              <button
                type="button"
                disabled={loading}
                onClick={() => void loadAll(true)}
                className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] disabled:opacity-50"
                title="重新诊断"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              </button>
            )}
          </div>
        </div>

        {/* Section A: Actionable Local Diagnostics */}
        {loading && advices.length === 0 ? (
          <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
            {[0, 1].map((idx) => (
              <div
                key={idx}
                className="h-24 animate-pulse rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)]/60 p-3.5"
              />
            ))}
          </div>
        ) : loadError && advices.length === 0 ? (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-rose-500/30 bg-rose-500/8 px-3.5 py-2.5 text-xs text-rose-600 dark:text-rose-400">
            <span className="truncate">效能诊断加载失败：{loadError}</span>
            <button
              type="button"
              onClick={() => void loadAll(true)}
              className="shrink-0 rounded-md border border-rose-500/35 px-2 py-0.5 text-[11px] font-semibold hover:bg-rose-500/10"
            >
              重试
            </button>
          </div>
        ) : advices.length === 0 ? (
          <div className="flex items-center gap-2 rounded-xl border border-dashed border-[var(--border-hairline)] bg-[var(--surface-base)]/40 px-4 py-3 text-xs text-[var(--text-muted)]">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500/80" />
            <span>
              当前统计区间（{activeRange.label}）暂无高耗或异常对话记录，切换更大时间窗可查看更多诊断建议。
            </span>
          </div>
        ) : (
        <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
          {advices.map((a) => (
            <div
              key={a.id}
              className={`flex flex-col justify-between gap-2 rounded-xl border p-3.5 ${
                a.severity === "high"
                  ? "border-rose-500/35 bg-rose-500/6"
                  : a.severity === "medium"
                  ? "border-amber-500/35 bg-amber-500/6"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)]/60"
              }`}
            >
              <div>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                    {a.severity === "high" ? (
                      <Flame className="h-3.5 w-3.5 shrink-0 text-rose-500" />
                    ) : a.severity === "medium" ? (
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                    ) : (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                    )}
                    <span>{a.title}</span>
                  </div>
                  <span className="shrink-0 rounded-full bg-[var(--surface-panel)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-secondary)] ring-1 ring-[var(--border-hairline)]">
                    {a.metricBadge}
                  </span>
                </div>
                <p className="mt-1.5 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                  {a.detail}
                </p>
              </div>
              {a.action && (
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => handleAction(a.action!)}
                    className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--accent)] transition hover:brightness-110"
                  >
                    {a.action.label}
                    <ArrowUpRight className="h-3 w-3" />
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
        )}
        {/* Deep links to unified multi-lens Rankings tab */}
        {onOpenRankings && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-3.5">
            <span className="flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
              <Trophy className="h-3.5 w-3.5 text-amber-500" />
              单会话账单与项目 ROI 已统一升级至「榜单与评分」（含价值/潜力/归档复盘与透明算分拆解）：
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  {
                    label: "价值榜",
                    opts: { target: "projects" as const, projectLens: "value" as const },
                  },
                  {
                    label: "潜力遗珠",
                    opts: { target: "projects" as const, projectLens: "potential" as const },
                  },
                  {
                    label: "归档复盘",
                    opts: { target: "projects" as const, projectLens: "archived" as const },
                  },
                  {
                    label: "投入产出 ROI",
                    opts: { target: "projects" as const, projectLens: "roi" as const },
                  },
                  {
                    label: "高耗/膨胀会话",
                    opts: { target: "sessions" as const, sessionLens: "bloat" as const },
                  },
                ]
              ).map((link) => (
                <button
                  key={link.label}
                  type="button"
                  onClick={() => onOpenRankings(link.opts)}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                >
                  {link.label}
                  <ArrowUpRight className="h-3 w-3" />
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
