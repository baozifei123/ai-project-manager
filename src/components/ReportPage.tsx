import { listen } from "@tauri-apps/api/event";
import {
  Calendar,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FileText,
  Layers,
  RefreshCw,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import {
  getCachedPeriodReport,
  getCachedRankingsSnapshot,
  getCachedShowcaseSnapshot,
  invalidatePeriodReportCache,
  invalidateRankingsSnapshotCache,
  invalidateShowcaseSnapshotCache,
  invalidateT3OverviewCache,
  setCachedPeriodReport,
  setCachedRankingsSnapshot,
  setCachedShowcaseSnapshot,
} from "../lib/pageCache";
import {
  applyOptimisticShowcasePatch,
  type OptimisticShowcasePatch,
} from "../lib/showcaseUtils";
import {
  buildTriageQueue,
  getLastMonthRange,
  getLastWeekRange,
  getThisMonthRange,
  getThisWeekRange,
  loadTriageSnoozes,
  saveTriageSnoozes,
  type TriageSnoozeMap,
} from "../lib/reportInsights";
import {
  detectBatchRemediationPlans,
  detectProjectRemediationIssues,
  type ProjectRemediationPlan,
} from "../lib/remediationPrompt";
import type { InsightsDateRange } from "../lib/tokenDiagnostics";
import {
  addDaysIso,
  dayCount,
  isIsoDate,
  todayIso,
  type MetricMode,
} from "../lib/tokenHeatmap";
import type {
  AiEngine,
  AppSettings,
  PeriodReport,
  ProjectView,
  RankingsSnapshot,
  RetroArchiveRecord,
  RetroFlagItem,
  ShowcaseSnapshot,
  TokenSeriesAppFilter,
  TokenSeriesPreset,
  TokenSeriesSource,
  TokenUsageSeriesOverview,
} from "../types";
import type { DetailTab } from "./ProjectDetailPage";
import {
  InspectorDrawer,
  type InspectorTarget,
} from "./report/InspectorDrawer";
import { OverviewView } from "./report/OverviewView";
import { RankingsView, type RankingsDeepLink } from "./report/RankingsView";
import { RemediationPromptModal } from "./report/RemediationPromptModal";
import { RetroModal } from "./report/RetroModal";
import { RetroTriageModal } from "./report/RetroTriageModal";
import { ShowcaseView } from "./report/ShowcaseView";
import { UsageBillingView } from "./report/UsageBillingView";

type ReportTab = "overview" | "showcase" | "rankings" | "usage";
type RangePreset =
  | "1d"
  | "this_week"
  | "7d"
  | "30d"
  | "last_week"
  | "this_month"
  | "last_month"
  | "all"
  | "custom";

const PRIMARY_PRESETS: { key: RangePreset; label: string }[] = [
  { key: "1d", label: "今天" },
  { key: "this_week", label: "本周" },
  { key: "7d", label: "近 7 天" },
  { key: "30d", label: "近 30 天" },
];

const MORE_PRESETS: { key: RangePreset; label: string }[] = [
  { key: "last_week", label: "上周" },
  { key: "this_month", label: "本月" },
  { key: "last_month", label: "上月" },
  { key: "all", label: "全部" },
];

export function ReportPage({
  projects = [],
  settings = null,
  enabledAiEngines = ["claude", "agy", "t3"],
  onOpenProject,
  onInspectProject,
  onOpenProjectTab,
  onOpenSessionsRadar,
  onOpenT3Thread,
  onProjectUpdated,
  onToast,
}: {
  projects?: ProjectView[];
  settings?: AppSettings | null;
  enabledAiEngines?: AiEngine[];
  onOpenProject?: (id: string) => void;
  onInspectProject?: (id: string) => void;
  onOpenProjectTab?: (id: string, tab: DetailTab) => void;
  onOpenSessionsRadar?: () => void;
  onOpenT3Thread?: (threadId: string) => void;
  onProjectUpdated?: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [activeTab, setActiveTab] = useState<ReportTab>(() => {
    try {
      const v = window.localStorage.getItem("ai-pm-report-tab-v3");
      if (
        v === "overview" ||
        v === "showcase" ||
        v === "rankings" ||
        v === "usage"
      ) {
        return v;
      }
    } catch {}
    return "overview";
  });

  const [todayKey, setTodayKey] = useState<string>(() => todayIso());
  useEffect(() => {
    const id = window.setInterval(() => {
      const cur = todayIso();
      setTodayKey((prev) => (prev === cur ? prev : cur));
    }, 60_000);
    return () => window.clearInterval(id);
  }, []);

  const [preset, setPreset] = useState<RangePreset>(() => {
    try {
      const v = window.localStorage.getItem("ai-pm-report-preset-v3");
      if (
        v === "1d" ||
        v === "this_week" ||
        v === "7d" ||
        v === "30d" ||
        v === "last_week" ||
        v === "this_month" ||
        v === "last_month" ||
        v === "all" ||
        v === "custom"
      ) {
        return v;
      }
    } catch {}
    return "7d";
  });
  const [customStart, setCustomStart] = useState<string>(() =>
    addDaysIso(todayIso(), -6)
  );
  const [customEnd, setCustomEnd] = useState<string>(() => todayIso());
  const [customOpen, setCustomOpen] = useState<boolean>(false);
  const [pinnedDate, setPinnedDate] = useState<string | null>(null);
  const [workOnly, setWorkOnly] = useState<boolean>(() => {
    try {
      const v =
        window.localStorage.getItem("ai-pm-report-work-only-v1") ??
        window.localStorage.getItem("ai-pm-retro-exclude-nonwork-v1");
      return v === "1";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem("ai-pm-report-work-only-v1", workOnly ? "1" : "0");
    } catch {}
  }, [workOnly]);
  const [retroModalOpen, setRetroModalOpen] = useState<boolean>(false);
  const [pendingRetroFlags, setPendingRetroFlags] = useState<RetroFlagItem[]>(
    []
  );
  const [triageOpen, setTriageOpen] = useState<boolean>(false);
  const [triageSnoozes, setTriageSnoozes] = useState<TriageSnoozeMap>(() =>
    loadTriageSnoozes()
  );
  const [remediationState, setRemediationState] = useState<{
    open: boolean;
    mode: "single" | "batch";
    plans: ProjectRemediationPlan[];
  }>({ open: false, mode: "single", plans: [] });
  const [inspectorTarget, setInspectorTarget] =
    useState<InspectorTarget | null>(null);
  const [rankingsDeepLink, setRankingsDeepLink] =
    useState<RankingsDeepLink | null>(null);
  const [fullSessionsLoaded, setFullSessionsLoaded] = useState(false);
  const [refreshNonce, setRefreshNonce] = useState<number>(0);
  const [hasPendingActivity, setHasPendingActivity] = useState<boolean>(false);

  // Usage view caliber prefs
  const [tokenSource, setTokenSource] = useState<TokenSeriesSource>("auto");
  const [appFilter, setAppFilter] = useState<TokenSeriesAppFilter>("all");
  const [metricMode, setMetricMode] = useState<MetricMode>("total");

  // Shared snapshots
  const [report, setReport] = useState<PeriodReport | null>(null);
  const [trendReport, setTrendReport] = useState<PeriodReport | null>(null);
  const [rankings, setRankings] = useState<RankingsSnapshot | null>(null);
  const [showcase, setShowcase] = useState<ShowcaseSnapshot | null>(null);
  const [showcaseLoading, setShowcaseLoading] = useState<boolean>(false);
  const [retroArchives, setRetroArchives] = useState<RetroArchiveRecord[]>([]);
  const [tokenSeries, setTokenSeries] =
    useState<TokenUsageSeriesOverview | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [seriesLoading, setSeriesLoading] = useState<boolean>(true);

  useEffect(() => {
    let alive = true;
    void api
      .listRetroArchives(50)
      .then((list) => {
        if (alive) setRetroArchives(list);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [refreshNonce]);

  const handleToggleRetroFlag = useCallback(
    async (archiveId: string, flagId: string, done: boolean) => {
      try {
        const updated = await api.toggleRetroFlag(archiveId, flagId, done);
        setRetroArchives((prev) =>
          prev.map((a) => (a.id === updated.id ? updated : a))
        );
      } catch (err) {
        onToast(`更新复盘待办失败: ${String(err)}`, "error");
      }
    },
    [onToast]
  );

  const coreReqRef = useRef(0);
  const seriesReqRef = useRef(0);
  const showcaseReqRef = useRef(0);
  const customPopoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem("ai-pm-report-tab-v3", activeTab);
      window.localStorage.setItem("ai-pm-report-preset-v3", preset);
    } catch {}
  }, [activeTab, preset]);

  useEffect(() => {
    if (!customOpen) return;
    const onDown = (e: MouseEvent) => {
      if (
        customPopoverRef.current &&
        !customPopoverRef.current.contains(e.target as Node)
      ) {
        setCustomOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [customOpen]);

  // Silent Alt+1 / Alt+2 / Alt+3 / Alt+4 switcher
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.key === "1") {
        e.preventDefault();
        setActiveTab("overview");
      } else if (e.key === "2") {
        e.preventDefault();
        setActiveTab("showcase");
      } else if (e.key === "3") {
        e.preventDefault();
        setActiveTab("rankings");
      } else if (e.key === "4") {
        e.preventDefault();
        setActiveTab("usage");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    void listen("telemetry-dirty", () => {
      setHasPendingActivity(true);
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});
    return () => {
      unlisten?.();
    };
  }, []);

  const baseRange = useMemo<{ startDate: string; endDate: string }>(() => {
    const today = todayKey;
    switch (preset) {
      case "1d":
        return { startDate: today, endDate: today };
      case "this_week":
        return getThisWeekRange(today);
      case "last_week":
        return getLastWeekRange(today);
      case "this_month":
        return getThisMonthRange(today);
      case "last_month":
        return getLastMonthRange(today);
      case "7d":
        return { startDate: addDaysIso(today, -6), endDate: today };
      case "30d":
        return { startDate: addDaysIso(today, -29), endDate: today };
      case "all":
        return { startDate: "all", endDate: today };
      case "custom":
        return { startDate: customStart, endDate: customEnd };
    }
  }, [preset, customStart, customEnd, todayKey]);

  const sharedRange = useMemo<InsightsDateRange>(() => {
    if (pinnedDate && isIsoDate(pinnedDate)) {
      return {
        startDate: pinnedDate,
        endDate: pinnedDate,
        label: pinnedDate,
        isPinnedDay: true,
        preset: "custom",
      };
    }
    const today = todayKey;
    switch (preset) {
      case "1d":
        return { startDate: today, endDate: today, label: "今天", preset: "today" };
      case "this_week": {
        const r = getThisWeekRange(today);
        return { ...r, label: "本周", preset: "custom" };
      }
      case "last_week": {
        const r = getLastWeekRange(today);
        return { ...r, label: "上周", preset: "custom" };
      }
      case "this_month": {
        const r = getThisMonthRange(today);
        return { ...r, label: "本月", preset: "custom" };
      }
      case "last_month": {
        const r = getLastMonthRange(today);
        return { ...r, label: "上月", preset: "custom" };
      }
      case "7d":
        return {
          startDate: addDaysIso(today, -6),
          endDate: today,
          label: "近 7 天",
          preset: "7d",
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
          label: "全部",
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
  }, [pinnedDate, preset, customStart, customEnd, todayKey]);

  const spanDays = useMemo(() => {
    if (sharedRange.startDate === "all") return 0;
    if (isIsoDate(sharedRange.startDate) && isIsoDate(sharedRange.endDate)) {
      return Math.max(1, dayCount(sharedRange.startDate, sharedRange.endDate));
    }
    return 7;
  }, [sharedRange.startDate, sharedRange.endDate]);

  const t3HomeOverride = settings?.t3codeHomePath?.trim() || null;

  useEffect(() => {
    setFullSessionsLoaded(false);
  }, [sharedRange.startDate, sharedRange.endDate, spanDays]);

  const loadCoreData = useCallback(
    async (forceRefresh = false) => {
      const reqId = coreReqRef.current + 1;
      coreReqRef.current = reqId;

      const repKey = `${sharedRange.startDate}|${sharedRange.endDate}`;
      const rankKey = `${sharedRange.startDate}|${sharedRange.endDate}|${t3HomeOverride ?? ""}|${fullSessionsLoaded ? "all" : "300"}`;

      const cachedRep = !forceRefresh ? getCachedPeriodReport(repKey) : null;
      const cachedRank = !forceRefresh ? getCachedRankingsSnapshot(rankKey) : null;

      if (cachedRep) {
        setReport(cachedRep);
        if (!sharedRange.isPinnedDay) setTrendReport(cachedRep);
      }
      if (cachedRank) setRankings(cachedRank);

      if (cachedRep && cachedRank) {
        setLoading(false);
        const repEpoch = cachedRep.telemetryEpoch ?? 0;
        const rankEpoch = cachedRank.telemetryEpoch ?? 0;
        if (repEpoch > 0 && repEpoch === rankEpoch) {
          try {
            const liveEpoch = await api.ensureTelemetryFresh(t3HomeOverride, false);
            if (coreReqRef.current !== reqId) return;
            if (liveEpoch === repEpoch) return;
          } catch {}
        }
      } else {
        setLoading(true);
      }

      try {
        if (forceRefresh) {
          await api.ensureTelemetryFresh(t3HomeOverride, true).catch(() => {});
        }
        const [nextRep, nextRank] = await Promise.all([
          api.generatePeriodReport(spanDays, {
            startDate: sharedRange.startDate,
            endDate: sharedRange.endDate,
          }),
          api.getRankingsSnapshot({
            days: spanDays,
            startDate: sharedRange.startDate,
            endDate: sharedRange.endDate,
            t3HomeOverride,
            sessionLimit: fullSessionsLoaded ? 0 : 300,
          }),
        ]);
        if (coreReqRef.current !== reqId) return;
        setCachedPeriodReport(repKey, nextRep);
        setCachedRankingsSnapshot(rankKey, nextRank);
        setReport(nextRep);
        if (!sharedRange.isPinnedDay) setTrendReport(nextRep);
        setRankings(nextRank);
        setHasPendingActivity(false);
      } catch (err) {
        if (coreReqRef.current !== reqId) return;
        if (!cachedRep) onToast(`加载复盘统计数据失败: ${String(err)}`, "error");
      } finally {
        if (coreReqRef.current === reqId) setLoading(false);
      }
    },
    [
      sharedRange.startDate,
      sharedRange.endDate,
      sharedRange.isPinnedDay,
      spanDays,
      t3HomeOverride,
      fullSessionsLoaded,
      onToast,
    ]
  );

  useEffect(() => {
    void loadCoreData(false);
  }, [loadCoreData]);

  // Keep open InspectorDrawer synchronized after mutations/refreshes
  const syncedInspectorTarget = useMemo<InspectorTarget | null>(() => {
    if (!inspectorTarget || !rankings) return inspectorTarget;
    if (inspectorTarget.kind === "project") {
      const freshProj = rankings.projects.find(
        (p) => p.projectId === inspectorTarget.project.projectId
      );
      const freshRep = report?.projects.find(
        (p) => p.projectId === inspectorTarget.project.projectId
      );
      if (freshProj) {
        return {
          ...inspectorTarget,
          project: freshProj,
          reportItem: freshRep ?? inspectorTarget.reportItem,
        };
      }
      return inspectorTarget;
    }
    const freshSess = rankings.sessions.find(
      (s) => s.id === inspectorTarget.session.id
    );
    return freshSess
      ? { kind: "session", session: freshSess }
      : inspectorTarget;
  }, [inspectorTarget, rankings, report]);

  const seriesQuery = useMemo<{
    preset: TokenSeriesPreset;
    startDate: string | null;
    endDate: string | null;
  }>(() => {
    if (preset === "1d") {
      return { preset: "today", startDate: null, endDate: null };
    }
    if (preset === "30d") {
      return { preset: "30d", startDate: null, endDate: null };
    }
    if (preset === "all") {
      return { preset: "all", startDate: null, endDate: null };
    }
    const start = baseRange.startDate;
    const end =
      baseRange.endDate >= baseRange.startDate
        ? baseRange.endDate
        : baseRange.startDate;
    return {
      preset: "custom",
      startDate: start,
      endDate: end,
    };
  }, [preset, baseRange.startDate, baseRange.endDate]);

  const effectiveSeriesSource: TokenSeriesSource =
    activeTab === "usage" ? tokenSource : "auto";

  const loadTokenSeries = useCallback(async () => {
    const reqId = seriesReqRef.current + 1;
    seriesReqRef.current = reqId;
    setSeriesLoading(true);
    try {
      // Always fetch `appFilter: "all"` at the page level so OverviewView is never silently
      // mutated by UsageBillingView's engine filter; UsageBillingView slices `appFilter` client-side.
      const res = await api.getTokenUsageSeries({
        preset: seriesQuery.preset,
        startDate: seriesQuery.startDate,
        endDate: seriesQuery.endDate,
        source: effectiveSeriesSource,
        appFilter: "all",
      });
      if (seriesReqRef.current !== reqId) return;
      setTokenSeries(res);
    } catch {
      // Non-fatal
    } finally {
      if (seriesReqRef.current === reqId) setSeriesLoading(false);
    }
  }, [seriesQuery, effectiveSeriesSource]);

  useEffect(() => {
    void loadTokenSeries();
  }, [loadTokenSeries, refreshNonce]);

  const loadShowcase = useCallback(
    async (opts?: { forceRefresh?: boolean; silent?: boolean }) => {
      const forceRefresh = Boolean(opts?.forceRefresh);
      const silent = Boolean(opts?.silent);
      const reqId = showcaseReqRef.current + 1;
      showcaseReqRef.current = reqId;
      const key = `${sharedRange.startDate}|${sharedRange.endDate}`;
      const cached = !forceRefresh && !silent ? getCachedShowcaseSnapshot(key) : null;
      if (cached) {
        setShowcase(cached);
        setShowcaseLoading(false);
        return;
      }
      if (!silent) setShowcaseLoading(true);
      try {
        const snap = await api.getShowcaseSnapshot({
          days: spanDays,
          startDate: sharedRange.startDate,
          endDate: sharedRange.endDate,
          includeCoverData: true,
          forceRefresh,
        });
        if (showcaseReqRef.current !== reqId) return;
        setCachedShowcaseSnapshot(key, snap);
        setShowcase(snap);
      } catch (err) {
        if (showcaseReqRef.current === reqId && !silent) {
          onToast(`加载成果榜失败: ${String(err)}`, "error");
        }
      } finally {
        if (showcaseReqRef.current === reqId && !silent) {
          setShowcaseLoading(false);
        }
      }
    },
    [sharedRange.startDate, sharedRange.endDate, spanDays, onToast]
  );

  const handlePatchShowcase = useCallback(
    (patch: OptimisticShowcasePatch) => {
      const key = `${sharedRange.startDate}|${sharedRange.endDate}`;
      setShowcase((prev) => {
        if (!prev) return prev;
        const next = applyOptimisticShowcasePatch(prev, patch);
        setCachedShowcaseSnapshot(key, next);
        return next;
      });
    },
    [sharedRange.startDate, sharedRange.endDate]
  );

  useEffect(() => {
    if (activeTab === "showcase" || retroModalOpen) {
      void loadShowcase({ forceRefresh: false });
    }
  }, [activeTab, retroModalOpen, loadShowcase]);

  const handleGlobalRefresh = () => {
    setHasPendingActivity(false);
    invalidatePeriodReportCache();
    invalidateRankingsSnapshotCache();
    invalidateShowcaseSnapshotCache();
    invalidateT3OverviewCache();
    setRefreshNonce((n) => n + 1);
    void loadCoreData(true);
    if (activeTab === "showcase" || retroModalOpen) {
      void loadShowcase({ forceRefresh: true });
    }
  };

  const handleSelectDate = (date: string) => {
    if (!isIsoDate(date)) return;
    setPinnedDate((prev) => (prev === date ? null : date));
  };

  const shiftCustomRange = (dir: -1 | 1) => {
    const today = todayKey;
    const span =
      isIsoDate(customStart) && isIsoDate(customEnd)
        ? Math.max(1, dayCount(customStart, customEnd))
        : 7;
    let nextEnd = addDaysIso(customEnd, dir * span);
    let nextStart = addDaysIso(customStart, dir * span);
    if (nextEnd > today) {
      nextEnd = today;
      nextStart = addDaysIso(today, -(span - 1));
    }
    if (nextStart < "2020-01-01") nextStart = "2020-01-01";
    setPinnedDate(null);
    setPreset("custom");
    setCustomStart(nextStart);
    setCustomEnd(nextEnd);
  };

  const handleUpdateTriageSnoozes = useCallback((next: TriageSnoozeMap) => {
    setTriageSnoozes(next);
    saveTriageSnoozes(next);
  }, []);

  const triageQueue = useMemo(
    () =>
      buildTriageQueue({
        report,
        rankings,
        projects,
        snoozes: triageSnoozes,
      }),
    [report, rankings, projects, triageSnoozes]
  );

  const batchRemediationPlans = useMemo(
    () =>
      detectBatchRemediationPlans({
        projects,
        rankings,
        report,
      }),
    [projects, rankings, report]
  );

  const openSingleRemediation = useCallback(
    (projectId: string) => {
      const pv = projects.find((p) => p.id === projectId);
      if (!pv) {
        onToast("未找到该项目详情，无法生成整改提示词", "info");
        return;
      }
      const rank =
        rankings?.projects.find((p) => p.projectId === projectId) ?? null;
      const reportItem =
        report?.projects.find((p) => p.projectId === projectId) ?? null;
      const plan = detectProjectRemediationIssues({
        project: pv,
        rank,
        reportItem,
      });
      setRemediationState({ open: true, mode: "single", plans: [plan] });
    },
    [projects, rankings, report, onToast]
  );

  const openBatchRemediation = useCallback(() => {
    if (batchRemediationPlans.length === 0) {
      onToast("当前没有待整改的工程或收尾异常项目", "info");
      return;
    }
    setRemediationState({
      open: true,
      mode: "batch",
      plans: batchRemediationPlans,
    });
  }, [batchRemediationPlans, onToast]);

  const inspectProject = onInspectProject ?? onOpenProject;

  return (
    <div
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--surface-base)]"
      data-testid="report-page"
    >
      {/* Unified Single-Row Top Bar */}
      <header className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-[var(--space-page-x)] py-[var(--space-header-py)]">
        <div className="flex w-full flex-wrap items-center justify-between gap-2.5">
          {/* Left: Page Title + 4 Clearly Bounded Views */}
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-[16px] leading-[22px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
              复盘与统计
            </h1>
            <div className="inline-flex items-center rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
            <button
              type="button"
              data-testid="report-subtab-overview"
              onClick={() => setActiveTab("overview")}
              className={`rounded px-3 py-1 font-medium transition ${
                activeTab === "overview"
                  ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              工作总览
            </button>
            <button
              type="button"
              data-testid="report-subtab-showcase"
              onClick={() => setActiveTab("showcase")}
              className={`rounded px-3 py-1 font-medium transition ${
                activeTab === "showcase"
                  ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              成果榜
            </button>
            <button
              type="button"
              data-testid="report-subtab-rankings"
              onClick={() => setActiveTab("rankings")}
              className={`rounded px-3 py-1 font-medium transition ${
                activeTab === "rankings"
                  ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              排行榜
            </button>
            <button
              type="button"
              data-testid="report-subtab-usage"
              onClick={() => setActiveTab("usage")}
              className={`rounded px-3 py-1 font-medium transition ${
                activeTab === "usage"
                  ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              AI 用量
            </button>
            </div>
          </div>

          {/* Right: Shared Time Range + Refresh + Primary Retro CTA */}
          <div className="flex flex-wrap items-center gap-2">
            {pinnedDate && (
              <span
                data-testid="report-pinned-day-badge"
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 font-mono text-xs font-medium text-[var(--accent)]"
              >
                <Calendar className="h-3 w-3" />
                {pinnedDate}
                <button
                  type="button"
                  onClick={() => setPinnedDate(null)}
                  aria-label="取消单日下钻"
                  className="ml-0.5 rounded p-0.5 hover:bg-black/10 dark:hover:bg-white/10"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            )}

            <div className="relative" ref={customPopoverRef}>
              <div className="inline-flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
                {PRIMARY_PRESETS.map((p) => {
                  const active = !pinnedDate && preset === p.key;
                  return (
                    <button
                      key={p.key}
                      type="button"
                      data-testid={`report-preset-${p.key}`}
                      onClick={() => {
                        setPinnedDate(null);
                        setCustomOpen(false);
                        setPreset(p.key);
                      }}
                      className={`rounded-md px-2.5 py-1 font-medium transition ${
                        active
                          ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {p.label}
                    </button>
                  );
                })}
                {(() => {
                  const isMoreActive =
                    !pinnedDate &&
                    !PRIMARY_PRESETS.some((p) => p.key === preset);
                  const moreLabel =
                    preset === "last_week"
                      ? "上周"
                      : preset === "this_month"
                      ? "本月"
                      : preset === "last_month"
                      ? "上月"
                      : preset === "all"
                      ? "全部"
                      : preset === "custom"
                      ? `${customStart.slice(5)} ~ ${customEnd.slice(5)}`
                      : "更多";
                  return (
                    <button
                      type="button"
                      data-testid="report-preset-more"
                      onClick={() => {
                        if (
                          !customOpen &&
                          isIsoDate(sharedRange.startDate) &&
                          isIsoDate(sharedRange.endDate)
                        ) {
                          setCustomStart(sharedRange.startDate);
                          setCustomEnd(sharedRange.endDate);
                        }
                        setCustomOpen((v) => !v);
                      }}
                      className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                        isMoreActive || customOpen
                          ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <span>{isMoreActive ? moreLabel : "更多"}</span>
                      <ChevronDown className="h-3 w-3 opacity-70" />
                    </button>
                  );
                })()}
              </div>

              {customOpen && (
                <div className="absolute right-0 z-30 mt-1.5 w-[310px] space-y-2.5 rounded-xl border border-[var(--border-strong)] bg-[var(--surface-elevated)] p-3 text-xs shadow-xl">
                  <div className="grid grid-cols-4 gap-1">
                    {MORE_PRESETS.map((mp) => {
                      const active = !pinnedDate && preset === mp.key;
                      return (
                        <button
                          key={mp.key}
                          type="button"
                          data-testid={`report-preset-${mp.key}`}
                          onClick={() => {
                            setPinnedDate(null);
                            setPreset(mp.key);
                            setCustomOpen(false);
                          }}
                          className={`rounded-md border py-1 font-medium transition ${
                            active
                              ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                              : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          {mp.label}
                        </button>
                      );
                    })}
                  </div>
                  <div className="border-t border-[var(--border-hairline)] pt-2.5">
                    <div className="mb-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                      自定义区间与翻周期
                    </div>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        title="上一周期"
                        onClick={() => shiftCustomRange(-1)}
                        className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      >
                        <ChevronLeft className="h-3.5 w-3.5" />
                      </button>
                      <input
                        type="date"
                        aria-label="开始日期"
                        value={customStart}
                        min="2020-01-01"
                        max={customEnd}
                        onChange={(e) => {
                          const v = e.target.value;
                          if (isIsoDate(v) && v <= customEnd) {
                            setPinnedDate(null);
                            setPreset("custom");
                            setCustomStart(v);
                          }
                        }}
                        className="min-w-0 flex-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-1 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)]"
                      />
                      <span className="text-[var(--text-muted)]">~</span>
                      <input
                        type="date"
                        aria-label="结束日期"
                        value={customEnd}
                        min={customStart}
                        max={todayKey}
                        onChange={(e) => {
                          const v =
                            e.target.value > todayKey ? todayKey : e.target.value;
                          if (isIsoDate(v) && v >= customStart) {
                            setPinnedDate(null);
                            setPreset("custom");
                            setCustomEnd(v);
                          }
                        }}
                        className="min-w-0 flex-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-1 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)]"
                      />
                      <button
                        type="button"
                        title="下一周期"
                        disabled={customEnd >= todayKey}
                        onClick={() => shiftCustomRange(1)}
                        className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] disabled:opacity-40"
                      >
                        <ChevronRight className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>

            <button
              type="button"
              data-testid="report-work-only-toggle"
              aria-pressed={workOnly}
              onClick={() => setWorkOnly((v) => !v)}
              title="统一过滤副业/个人沙盒项目（联动成果展示与复盘报告）"
              className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                workOnly
                  ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              仅工作项目
            </button>

            <button
              type="button"
              data-testid="report-global-refresh"
              onClick={handleGlobalRefresh}
              disabled={loading}
              title={
                hasPendingActivity
                  ? "检测到新提交或会话活动，点击刷新"
                  : "刷新统计数据"
              }
              className="relative rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1.5 text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
              />
              {hasPendingActivity && (
                <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-[var(--accent)] ring-2 ring-[var(--surface-panel)]" />
              )}
            </button>

            {triageQueue.length > 0 && (
              <button
                type="button"
                data-testid="report-open-triage-modal"
                onClick={() => setTriageOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-1.5 text-xs font-medium text-[var(--accent)] transition hover:brightness-95"
              >
                <Layers className="h-3.5 w-3.5" />
                复盘过筛
                <span className="font-mono text-[11px]">
                  {triageQueue.length}
                </span>
              </button>
            )}

            <button
              type="button"
              data-testid="report-open-retro-modal"
              onClick={() => {
                setPendingRetroFlags([]);
                setRetroModalOpen(true);
              }}
              className="pm-btn-primary inline-flex h-7 items-center gap-1.5 rounded-md px-3 text-xs font-medium"
            >
              <FileText className="h-3.5 w-3.5" />
              生成复盘
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-[var(--space-page-x)] py-[var(--space-page-y)]">
        {activeTab === "overview" ? (
          <OverviewView
            projects={projects}
            retroArchives={retroArchives}
            report={report}
            trendReport={trendReport ?? report}
            rankings={rankings}
            tokenSeries={tokenSeries}
            trendStartDate={baseRange.startDate}
            trendEndDate={baseRange.endDate}
            spanDays={spanDays}
            pinnedDate={pinnedDate}
            loading={loading}
            t3HomeOverride={t3HomeOverride}
            triageCount={triageQueue.length}
            batchRemediationCount={batchRemediationPlans.length}
            onSelectDate={handleSelectDate}
            onInspect={setInspectorTarget}
            onOpenProjectDetail={inspectProject}
            onOpenProjectTab={onOpenProjectTab}
            onOpenT3Thread={onOpenT3Thread}
            onJumpToRankings={() => setActiveTab("rankings")}
            onStartTriage={() => setTriageOpen(true)}
            onOpenBatchRemediation={openBatchRemediation}
            onToggleRetroFlag={handleToggleRetroFlag}
            onAdoptedDirectory={() => {
              onProjectUpdated?.();
              handleGlobalRefresh();
            }}
            onToast={onToast}
          />
        ) : activeTab === "showcase" ? (
          <ShowcaseView
            snapshot={showcase}
            loading={showcaseLoading}
            rangeLabel={sharedRange.label}
            excludeNonWork={workOnly}
            onOpenProjectDetail={inspectProject}
            onOpenProjectTab={onOpenProjectTab}
            onPatchSnapshot={handlePatchShowcase}
            onMutated={() => {
              // Fast silent reconciliation (~15ms via backend static probe cache)
              void loadShowcase({ forceRefresh: false, silent: true });
            }}
            onToast={onToast}
          />
        ) : activeTab === "rankings" ? (
          <RankingsView
            snapshot={rankings}
            report={report}
            loading={loading}
            t3HomeOverride={t3HomeOverride}
            fullSessionsLoaded={fullSessionsLoaded}
            onRequestFullSessions={() => setFullSessionsLoaded(true)}
            deepLink={rankingsDeepLink}
            onDeepLinkConsumed={() => setRankingsDeepLink(null)}
            onInspect={setInspectorTarget}
            onOpenT3Thread={onOpenT3Thread}
            onAdoptedDirectory={() => {
              onProjectUpdated?.();
              handleGlobalRefresh();
            }}
            onToast={onToast}
          />
        ) : (
          <UsageBillingView
            projects={projects}
            settings={settings}
            enabledAiEngines={enabledAiEngines}
            sharedRange={sharedRange}
            spanDays={spanDays}
            report={report}
            rankings={rankings}
            tokenSeries={tokenSeries}
            tokenSeriesLoading={seriesLoading}
            source={tokenSource}
            appFilter={appFilter}
            mode={metricMode}
            pinnedDate={pinnedDate}
            refreshNonce={refreshNonce}
            onChangeSource={setTokenSource}
            onChangeAppFilter={setAppFilter}
            onChangeMode={setMetricMode}
            onSelectDate={handleSelectDate}
            onInspectProject={inspectProject}
            onOpenProjectTab={onOpenProjectTab}
            onOpenSessionsRadar={onOpenSessionsRadar}
            onOpenT3Thread={onOpenT3Thread}
            onJumpToSessionRankings={(searchTerm) => {
              setRankingsDeepLink({
                target: "sessions",
                sessionLens: "burn",
                search: searchTerm ?? "",
                nonce: Date.now(),
              });
              setActiveTab("rankings");
            }}
            onToast={onToast}
          />
        )}
      </main>

      {/* Shared Right-Side Inspector Drawer */}
      <InspectorDrawer
        target={syncedInspectorTarget}
        projects={projects}
        t3HomeOverride={t3HomeOverride}
        onClose={() => setInspectorTarget(null)}
        onInspectProject={inspectProject}
        onOpenProjectTab={onOpenProjectTab}
        onOpenT3Thread={onOpenT3Thread}
        onOpenRemediation={openSingleRemediation}
        onJumpToProjectSessions={(projectName) => {
          setRankingsDeepLink({
            target: "sessions",
            sessionLens: "burn",
            search: projectName,
            nonce: Date.now(),
          });
          setInspectorTarget(null);
          setActiveTab("rankings");
        }}
        onMutated={() => {
          onProjectUpdated?.();
          handleGlobalRefresh();
        }}
        onToast={onToast}
      />

      {/* 3-Minute Guided Retro Triage Modal */}
      <RetroTriageModal
        open={triageOpen}
        queue={triageQueue}
        snoozes={triageSnoozes}
        t3HomeOverride={t3HomeOverride}
        onClose={() => setTriageOpen(false)}
        onUpdateSnoozes={handleUpdateTriageSnoozes}
        onMutated={() => {
          onProjectUpdated?.();
          handleGlobalRefresh();
        }}
        onFinishWithFlags={(flags) => {
          setTriageOpen(false);
          setPendingRetroFlags(flags);
          setRetroModalOpen(true);
        }}
        onOpenProjectDetail={inspectProject}
        onOpenProjectTab={onOpenProjectTab}
        onOpenT3Thread={onOpenT3Thread}
        onOpenRemediation={openSingleRemediation}
        onToast={onToast}
      />

      {/* AI Remediation Prompt Modal (Single & Batch) */}
      <RemediationPromptModal
        open={remediationState.open}
        mode={remediationState.mode}
        plans={remediationState.plans}
        projects={projects}
        settings={settings}
        enabledAiEngines={enabledAiEngines}
        onClose={() =>
          setRemediationState((prev) => ({ ...prev, open: false }))
        }
        onOpenT3Thread={onOpenT3Thread}
        onToast={onToast}
      />

      {/* Focused Output Modal for Markdown Retro & Archive History */}
      <RetroModal
        open={retroModalOpen}
        onClose={() => {
          setRetroModalOpen(false);
          setPendingRetroFlags([]);
        }}
        report={report}
        rankings={rankings}
        showcase={showcase}
        excludeNonWork={workOnly}
        onChangeExcludeNonWork={setWorkOnly}
        retroArchives={retroArchives}
        initialFlags={pendingRetroFlags}
        sharedRange={sharedRange}
        projects={projects}
        settings={settings}
        enabledAiEngines={enabledAiEngines}
        onArchivesChanged={setRetroArchives}
        onToast={onToast}
      />
    </div>
  );
}
