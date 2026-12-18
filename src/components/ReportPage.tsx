import { listen } from "@tauri-apps/api/event";
import {
  Activity,
  Archive,
  ArrowUpRight,
  BarChart3,
  Calendar,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Code2,
  Columns2,
  Copy,
  Download,
  Eye,
  FileBarChart2,
  GitCommitHorizontal,
  Lightbulb,
  Maximize2,
  MessageSquare,
  Minimize2,
  Pencil,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trophy,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, copyTextToClipboard } from "../api";
import {
  getCachedPeriodReport,
  getCachedRankingsSnapshot,
  invalidatePeriodReportCache,
  invalidateRankingsSnapshotCache,
  setCachedPeriodReport,
  setCachedRankingsSnapshot,
} from "../lib/pageCache";
import { formatRankingsDigestMarkdown } from "../lib/rankingMarkdown";
import {
  buildRetroTrackBreakdown,
  formatRetroMarkdown,
  isNonBriefingMeta,
  isNonBriefingProject,
  RETRO_MODES,
  type RetroMode,
} from "../lib/retroMarkdown";
import {
  buildCrossEngineTopSessions,
  buildProjectRoiRows,
  formatDiagnosticsMarkdown,
  generateTokenDiagnostics,
  type InsightsDateRange,
} from "../lib/tokenDiagnostics";
import {
  addDaysIso,
  dayCount,
  formatTokenCount,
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
} from "../types";
import { AgyQuotaCard } from "./AgyQuotaCard";
import { MarkdownPreview } from "./MarkdownPreview";
import type { DetailTab } from "./ProjectDetailPage";
import { RankingsPanel, type RankingsDeepLink } from "./RankingsPanel";
import { TokenHeatmapCard } from "./TokenHeatmapCard";
import { TokenInsightsPanel } from "./TokenInsightsPanel";

type EditorViewMode = "preview" | "split" | "edit";
type ReportSubTab = "report" | "rankings" | "analytics";
type SharedPresetKey =
  | "1d"
  | "2d"
  | "3d"
  | "7d"
  | "14d"
  | "30d"
  | "all"
  | "custom";

const PRIMARY_PRESETS: { key: SharedPresetKey; label: string; days?: number }[] = [
  { key: "1d", label: "今天", days: 1 },
  { key: "2d", label: "近 2 天", days: 2 },
  { key: "7d", label: "近 7 天", days: 7 },
  { key: "30d", label: "近 30 天", days: 30 },
  { key: "all", label: "全部" },
];

const EXTRA_PRESETS: { key: SharedPresetKey; label: string; days?: number }[] = [
  { key: "3d", label: "近 3 天", days: 3 },
  { key: "14d", label: "近 14 天", days: 14 },
  { key: "custom", label: "自定义区间" },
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
  const [subTab, setSubTab] = useState<ReportSubTab>(() => {
    try {
      const v = window.localStorage.getItem("ai-pm-report-subtab-v1");
      if (v === "report" || v === "analytics" || v === "rankings") return v;
    } catch {}
    return "report";
  });
  // Lazy keep-alive: mount tabs on first visit and preserve their filter/scroll state across switches
  const [visitedTabs, setVisitedTabs] = useState<Record<ReportSubTab, boolean>>(() => ({
    report: subTab === "report",
    rankings: subTab === "rankings",
    analytics: subTab === "analytics",
  }));
  useEffect(() => {
    setVisitedTabs((prev) => (prev[subTab] ? prev : { ...prev, [subTab]: true }));
  }, [subTab]);

  // Midnight rollover detector so long-running desktop sessions never stick on yesterday
  const [todayKey, setTodayKey] = useState<string>(() => todayIso());
  useEffect(() => {
    const id = window.setInterval(() => {
      const cur = todayIso();
      setTodayKey((prev) => (prev === cur ? prev : cur));
    }, 60_000);
    return () => window.clearInterval(id);
  }, []);

  // Unified shared time range across all 3 sub-tabs (Q6)
  const [rangePreset, setRangePreset] = useState<SharedPresetKey>(() => {
    try {
      const v = window.localStorage.getItem("ai-pm-report-preset-v2");
      if (
        v === "1d" ||
        v === "2d" ||
        v === "3d" ||
        v === "7d" ||
        v === "14d" ||
        v === "30d" ||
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
  const [heatmapPinnedRange, setHeatmapPinnedRange] =
    useState<InsightsDateRange | null>(null);
  const [clearPinnedDayNonce, setClearPinnedDayNonce] = useState<number>(0);
  const [refreshNonce, setRefreshNonce] = useState<number>(0);
  const [hasPendingActivity, setHasPendingActivity] = useState<boolean>(false);

  // Retro Cockpit state (Q1-Q4, Q8)
  const [retroMode, setRetroMode] = useState<RetroMode>(() => {
    try {
      const v = window.localStorage.getItem("ai-pm-retro-mode-v1");
      if (v === "workload" || v === "briefing" || v === "audit") return v;
    } catch {}
    return "workload";
  });
  const [excludeNonWork, setExcludeNonWork] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem("ai-pm-retro-exclude-nonwork-v1");
      if (saved === "1") return true;
      if (saved === "0") return false;
      return window.localStorage.getItem("ai-pm-retro-mode-v1") === "briefing";
    } catch {
      return false;
    }
  });
  const [showCockpit, setShowCockpit] = useState<boolean>(true);
  const [expandAllWorkload, setExpandAllWorkload] = useState<boolean>(false);
  const [expandAllDays, setExpandAllDays] = useState<boolean>(false);
  const [markdownFullscreen, setMarkdownFullscreen] = useState<boolean>(false);
  const [viewMode, setViewMode] = useState<EditorViewMode>(() => {
    try {
      const v = window.localStorage.getItem("ai-pm-report-view-mode-v2");
      if (v === "preview" || v === "split" || v === "edit") return v;
    } catch {}
    return "preview";
  });

  const [report, setReport] = useState<PeriodReport | null>(null);
  const [markdownDraft, setMarkdownDraft] = useState<string>("");
  const [isDraftDirty, setIsDraftDirty] = useState<boolean>(false);
  const [hasNewerGeneratedDraft, setHasNewerGeneratedDraft] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [appendingDiag, setAppendingDiag] = useState<boolean>(false);
  const [rankingsDeepLink, setRankingsDeepLink] =
    useState<RankingsDeepLink | null>(null);
  const requestIdRef = useRef(0);
  const diagRequestIdRef = useRef(0);
  const lastDraftSourceKeyRef = useRef<string>("");

  useEffect(() => {
    try {
      window.localStorage.setItem("ai-pm-report-subtab-v1", subTab);
      window.localStorage.setItem("ai-pm-report-preset-v2", rangePreset);
      window.localStorage.setItem("ai-pm-retro-mode-v1", retroMode);
      window.localStorage.setItem(
        "ai-pm-retro-exclude-nonwork-v1",
        excludeNonWork ? "1" : "0"
      );
      window.localStorage.setItem("ai-pm-report-view-mode-v2", viewMode);
    } catch {}
  }, [subTab, rangePreset, retroMode, excludeNonWork, viewMode]);

  // Subtle desktop background watcher notification (Q5A: never interrupts reading or editing!)
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    void listen<{ source?: string; ts?: number }>("telemetry-dirty", () => {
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

  // Alt+1 / Alt+2 / Alt+3 quick tab switcher (Q9)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.key === "1") {
        e.preventDefault();
        setSubTab("report");
      } else if (e.key === "2") {
        e.preventDefault();
        setSubTab("rankings");
      } else if (e.key === "3") {
        e.preventDefault();
        setSubTab("analytics");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const sharedRange = useMemo<InsightsDateRange>(() => {
    if (heatmapPinnedRange?.isPinnedDay) {
      return heatmapPinnedRange;
    }
    const today = todayKey;
    switch (rangePreset) {
      case "1d":
        return { startDate: today, endDate: today, label: "今天", preset: "today" };
      case "2d":
        return {
          startDate: addDaysIso(today, -1),
          endDate: today,
          label: "近 2 天",
        };
      case "3d":
        return {
          startDate: addDaysIso(today, -2),
          endDate: today,
          label: "近 3 天",
        };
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
  }, [heatmapPinnedRange, rangePreset, customStart, customEnd, todayKey]);

  const sharedSpanDays = useMemo(() => {
    if (sharedRange.startDate === "all") return 0;
    if (isIsoDate(sharedRange.startDate) && isIsoDate(sharedRange.endDate)) {
      return Math.max(1, dayCount(sharedRange.startDate, sharedRange.endDate));
    }
    return 7;
  }, [sharedRange.startDate, sharedRange.endDate]);

  const reportCacheKey = `${sharedRange.startDate}|${sharedRange.endDate}`;
  const t3HomeOverride = settings?.t3codeHomePath?.trim() || null;

  const loadReport = useCallback(
    async (forceRefresh = false) => {
      const reqId = requestIdRef.current + 1;
      requestIdRef.current = reqId;

      const cached = !forceRefresh
        ? getCachedPeriodReport(reportCacheKey)
        : null;
      if (cached) {
        setReport(cached);
        setLoading(false);
        // Zero-redundant-IPC epoch gate: if ULTE telemetry epoch hasn't moved, cached snapshot is 100% fresh!
        if ((cached.telemetryEpoch ?? 0) > 0) {
          try {
            const liveEpoch = await api.ensureTelemetryFresh(t3HomeOverride, false);
            if (requestIdRef.current !== reqId) return;
            if (liveEpoch === cached.telemetryEpoch) {
              return;
            }
          } catch {
            // Fall through to full fetch if epoch check fails
          }
        }
      } else {
        setLoading(true);
      }

      try {
        if (forceRefresh) {
          await api.ensureTelemetryFresh(t3HomeOverride, true).catch(() => {});
        }
        const res = await api.generatePeriodReport(sharedSpanDays, {
          startDate: sharedRange.startDate,
          endDate: sharedRange.endDate,
        });
        if (requestIdRef.current !== reqId) return;
        setCachedPeriodReport(reportCacheKey, res);
        setReport(res);
        setHasPendingActivity(false);
      } catch (err) {
        if (requestIdRef.current !== reqId) return;
        if (!cached) onToast(`生成复盘报告失败: ${String(err)}`, "error");
      } finally {
        if (requestIdRef.current === reqId) setLoading(false);
      }
    },
    [
      reportCacheKey,
      t3HomeOverride,
      sharedSpanDays,
      sharedRange.startDate,
      sharedRange.endDate,
      onToast,
    ]
  );

  useEffect(() => {
    if (subTab !== "report") return;
    void loadReport(false);
  }, [subTab, loadReport]);

  // Re-generate Markdown draft whenever range, mode, or filter changes;
  // protect manual edits when background revalidation refreshes the SAME range/mode!
  useEffect(() => {
    if (!report) return;
    const sourceKey = `${report.sinceDate}|${report.untilDate}|${retroMode}|${excludeNonWork ? 1 : 0}`;
    const sameSource = lastDraftSourceKeyRef.current === sourceKey;
    if (sameSource && isDraftDirty) {
      setHasNewerGeneratedDraft(true);
      return;
    }
    lastDraftSourceKeyRef.current = sourceKey;
    setMarkdownDraft(
      formatRetroMarkdown(report, retroMode, { excludeNonWork })
    );
    setIsDraftDirty(false);
    setHasNewerGeneratedDraft(false);
  }, [report, retroMode, excludeNonWork, isDraftDirty]);

  const handleResetMarkdownDraft = () => {
    if (!report) return;
    setMarkdownDraft(
      formatRetroMarkdown(report, retroMode, { excludeNonWork })
    );
    setIsDraftDirty(false);
    setHasNewerGeneratedDraft(false);
    onToast("已按最新统计数据重置 Markdown 复盘稿", "info");
  };

  const handleSelectRetroMode = (mode: RetroMode) => {
    setRetroMode(mode);
    if (mode === "briefing") {
      setExcludeNonWork(true);
    } else {
      setExcludeNonWork(false);
    }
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
    setHeatmapPinnedRange(null);
    setClearPinnedDayNonce((n) => n + 1);
    setRangePreset("custom");
    setCustomStart(nextStart);
    setCustomEnd(nextEnd);
  };

  const handleGlobalRefresh = () => {
    setHasPendingActivity(false);
    invalidatePeriodReportCache();
    invalidateRankingsSnapshotCache();
    setRefreshNonce((n) => n + 1);
    if (subTab === "report") {
      void loadReport(true);
    }
  };

  const handleCopy = async () => {
    try {
      await copyTextToClipboard(markdownDraft);
      onToast("已复制 Markdown 复盘报告到剪贴板", "success");
    } catch (err) {
      onToast(`复制失败: ${String(err)}`, "error");
    }
  };

  const handleExport = async () => {
    const defaultName = report
      ? `AI项目复盘-${report.sinceDate}-至-${report.untilDate}.md`
      : "AI项目复盘.md";
    const filePath = await api.pickSaveMarkdownFile(defaultName);
    if (!filePath) return;
    try {
      await api.writeTextFile(filePath, markdownDraft);
      onToast(`已导出报告到 ${filePath}`, "success");
    } catch (err) {
      onToast(`导出失败: ${String(err)}`, "error");
    }
  };

  const handleAppendDiagnostics = async () => {
    if (!report || appendingDiag) return;
    const reqId = diagRequestIdRef.current + 1;
    diagRequestIdRef.current = reqId;
    const expectedKey = `${report.sinceDate}|${report.untilDate}`;
    setAppendingDiag(true);
    try {
      const diagRange = {
        startDate: report.sinceDate,
        endDate: report.untilDate,
      };
      const rankCacheKey = `${sharedRange.startDate}|${sharedRange.endDate}|${t3HomeOverride ?? ""}`;
      const cachedRank = getCachedRankingsSnapshot(rankCacheKey);
      const rankMatchesEpoch =
        cachedRank != null &&
        (report.telemetryEpoch ?? 0) > 0 &&
        cachedRank.telemetryEpoch === report.telemetryEpoch;

      const [board, codex, t3, rankSnap] = await Promise.all([
        api.getTokenSessionLeaderboard(report.days || 7, 20, diagRange).catch(() => null),
        enabledAiEngines.includes("codex")
          ? api.listCodexSessions(false).catch(() => [] as CodexSessionEntry[])
          : Promise.resolve([] as CodexSessionEntry[]),
        enabledAiEngines.includes("t3")
          ? api.getT3Overview(t3HomeOverride).catch(() => null)
          : Promise.resolve(null),
        rankMatchesEpoch
          ? Promise.resolve(cachedRank)
          : api
              .getRankingsSnapshot({
                days: report.days || 7,
                startDate: sharedRange.startDate,
                endDate: sharedRange.endDate,
                t3HomeOverride,
                sessionLimit: 300,
              })
              .then((snap) => {
                setCachedRankingsSnapshot(rankCacheKey, snap);
                return snap;
              })
              .catch(() => null),
      ]);
      // Guard against range switch mid-flight
      if (
        diagRequestIdRef.current !== reqId ||
        `${report.sinceDate}|${report.untilDate}` !== expectedKey
      ) {
        return;
      }
      const claudeSessions = board?.sessions ?? [];
      const cross = buildCrossEngineTopSessions({
        claudeSessions,
        codexSessions: codex,
        t3Overview: t3,
        projects,
        settings,
        days: report.days || 7,
        startDate: report.sinceDate,
        endDate: report.untilDate,
      });
      const roi = buildProjectRoiRows(report, claudeSessions);
      const advices = generateTokenDiagnostics({
        report,
        claudeSessions,
        crossSessions: cross,
        roiRows: roi,
        projects,
        rangeLabel: sharedRange.label,
      });
      const diagSection = formatDiagnosticsMarkdown({
        days: report.days || 7,
        rangeLabel: sharedRange.label,
        advices,
        topSessions: cross,
        roiRows: roi,
      });
      const section = rankSnap
        ? `${formatRankingsDigestMarkdown(rankSnap)}\n\n${diagSection}`
        : diagSection;
      const markers = ["## 多口径榜单与效能摘要", "## Token 效能诊断与省流建议"];
      setMarkdownDraft((prev) => {
        let cut = -1;
        for (const m of markers) {
          const i = prev.indexOf(m);
          if (i >= 0 && (cut < 0 || i < cut)) cut = i;
        }
        const base = cut >= 0 ? prev.slice(0, cut).trimEnd() : prev.trimEnd();
        return `${base}\n\n${section}`;
      });
      setIsDraftDirty(true);
      onToast("已将多口径榜单摘要与效能诊断附入复盘稿", "success");
    } catch (err) {
      if (diagRequestIdRef.current === reqId) {
        onToast(`生成诊断附录失败: ${String(err)}`, "error");
      }
    } finally {
      if (diagRequestIdRef.current === reqId) setAppendingDiag(false);
    }
  };

  const inspectProject = onInspectProject ?? onOpenProject;

  const projectIdByName = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) {
      const label = (p.displayName?.trim() || p.folderName).trim();
      if (label) map.set(label, p.id);
      map.set(p.folderName, p.id);
    }
    return map;
  }, [projects]);

  const visibleRetroProjects = useMemo(() => {
    if (!report) return [];
    return excludeNonWork
      ? report.projects.filter((p) => !isNonBriefingProject(p))
      : report.projects;
  }, [report, excludeNonWork]);

  const visibleNewProjects = useMemo(() => {
    const list = report?.newProjects ?? [];
    return excludeNonWork ? list.filter((np) => !isNonBriefingMeta(np)) : list;
  }, [report, excludeNonWork]);

  const visibleArchivedInPeriod = useMemo(() => {
    const list = report?.archivedInPeriod ?? [];
    if (!excludeNonWork || !report) return list;
    const groupByName = new Map(report.projects.map((p) => [p.projectName, p.groupName]));
    return list.filter(
      (name) => !isNonBriefingMeta({ projectName: name, groupName: groupByName.get(name) })
    );
  }, [report, excludeNonWork]);

  // Reconcile ALL 4 KPI cards with `excludeNonWork` so cockpit totals always equal visible projects!
  const cockpitTotals = useMemo(() => {
    if (!report) {
      return {
        commits: 0,
        linesAdded: 0,
        linesDeleted: 0,
        filesChanged: 0,
        sessions: 0,
        claudeTokens: 0,
        codexTokens: 0,
        agyTokens: 0,
        completedChanges: 0,
        progressEntries: 0,
        newChanges: 0,
        sessionOnlyCount: 0,
      };
    }
    if (!excludeNonWork) {
      return {
        commits: report.totalCommits,
        linesAdded: report.totalLinesAdded ?? 0,
        linesDeleted: report.totalLinesDeleted ?? 0,
        filesChanged: report.totalFilesChanged ?? 0,
        sessions: report.totalSessions ?? 0,
        claudeTokens: report.totalTokens ?? 0,
        codexTokens: report.totalCodexTokens ?? 0,
        agyTokens: report.totalAgyTokens ?? 0,
        completedChanges: report.totalCompletedChanges,
        progressEntries: report.totalProgressEntries,
        newChanges: report.totalNewChanges ?? 0,
        sessionOnlyCount: report.sessionOnlyProjectCount ?? 0,
      };
    }
    return visibleRetroProjects.reduce(
      (acc, p) => {
        acc.commits += p.commitCount;
        acc.linesAdded += p.linesAdded ?? 0;
        acc.linesDeleted += p.linesDeleted ?? 0;
        acc.filesChanged += p.filesChanged ?? 0;
        acc.sessions += p.totalSessions ?? 0;
        acc.claudeTokens += p.tokenTotal ?? 0;
        acc.codexTokens += p.codexTokens ?? 0;
        acc.agyTokens += p.agyTokens ?? 0;
        acc.completedChanges += p.completedChanges.length;
        acc.progressEntries += p.progressEntries.length;
        acc.newChanges += p.newChangesCount ?? 0;
        if (p.sessionOnly) acc.sessionOnlyCount += 1;
        return acc;
      },
      {
        commits: 0,
        linesAdded: 0,
        linesDeleted: 0,
        filesChanged: 0,
        sessions: 0,
        claudeTokens: 0,
        codexTokens: 0,
        agyTokens: 0,
        completedChanges: 0,
        progressEntries: 0,
        newChanges: 0,
        sessionOnlyCount: 0,
      }
    );
  }, [report, excludeNonWork, visibleRetroProjects]);

  const retroTracks = useMemo(
    () => buildRetroTrackBreakdown(visibleRetroProjects),
    [visibleRetroProjects]
  );

  const maxWorkload = useMemo(
    () =>
      visibleRetroProjects.reduce(
        (m, p) => Math.max(m, p.workloadScore ?? 0, 1),
        1
      ),
    [visibleRetroProjects]
  );

  const totalCombinedTokens =
    cockpitTotals.claudeTokens +
    cockpitTotals.codexTokens +
    cockpitTotals.agyTokens;

  const isExtraPresetActive =
    !heatmapPinnedRange?.isPinnedDay &&
    (rangePreset === "3d" || rangePreset === "14d" || rangePreset === "custom");

  const applySharedPreset = (key: SharedPresetKey) => {
    setHeatmapPinnedRange(null);
    setClearPinnedDayNonce((n) => n + 1);
    if (key === "custom" && rangePreset !== "custom") {
      if (isIsoDate(sharedRange.startDate) && isIsoDate(sharedRange.endDate)) {
        setCustomStart(sharedRange.startDate);
        setCustomEnd(sharedRange.endDate);
      }
    }
    setRangePreset(key);
  };

  return (
    <div className="flex h-full flex-col overflow-hidden" data-testid="report-page">
      {/* Unified Header (Q6 + Q9) */}
      <div className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-4">
            <div>
              <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight text-[var(--text-primary)]">
                <FileBarChart2 className="h-5 w-5 text-violet-500" />
                复盘与统计
              </h1>
              <p className="text-[11.5px] text-[var(--text-muted)]">
                顶栏时间窗跨三视角自动联动 · Alt+1/2/3 秒切
              </p>
            </div>

            {/* 3 Sub-Tabs in natural workflow order: Retro -> Rankings -> Token */}
            <div className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1 text-xs">
              <button
                type="button"
                data-testid="report-subtab-report"
                onClick={() => setSubTab("report")}
                title="快捷键 Alt+1"
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
                  subTab === "report"
                    ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <FileBarChart2 className="h-3.5 w-3.5 text-violet-500" />
                工作复盘
              </button>
              <button
                type="button"
                data-testid="report-subtab-rankings"
                onClick={() => setSubTab("rankings")}
                title="快捷键 Alt+2"
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
                  subTab === "rankings"
                    ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Trophy className="h-3.5 w-3.5 text-amber-500" />
                榜单与评分
              </button>
              <button
                type="button"
                data-testid="report-subtab-analytics"
                onClick={() => setSubTab("analytics")}
                title="快捷键 Alt+3"
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
                  subTab === "analytics"
                    ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Activity className="h-3.5 w-3.5 text-[var(--accent)]" />
                Token 与配额
              </button>
            </div>
          </div>

          {/* Compact 1024px-friendly Unified Time Range + Refresh */}
          <div className="flex flex-wrap items-center gap-2">
            {heatmapPinnedRange?.isPinnedDay && (
              <span className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 font-mono text-[11px] font-semibold text-[var(--accent)]">
                <Calendar className="h-3 w-3" />
                单日下钻：{heatmapPinnedRange.label}
                <button
                  type="button"
                  onClick={() => {
                    setHeatmapPinnedRange(null);
                    setClearPinnedDayNonce((n) => n + 1);
                  }}
                  className="ml-0.5 rounded-full p-0.5 hover:bg-black/10 dark:hover:bg-white/10"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            )}

            <div className="inline-flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
              {PRIMARY_PRESETS.map((p) => {
                const active =
                  !heatmapPinnedRange?.isPinnedDay && rangePreset === p.key;
                return (
                  <button
                    key={p.key}
                    type="button"
                    data-testid={`report-preset-${p.key}`}
                    onClick={() => applySharedPreset(p.key)}
                    className={`rounded-md px-2 py-1 font-medium transition ${
                      active
                        ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {p.label}
                  </button>
                );
              })}
              <select
                aria-label="更多时间范围"
                data-testid="report-preset-more"
                value={isExtraPresetActive ? rangePreset : ""}
                onChange={(e) => {
                  const v = e.target.value as SharedPresetKey | "";
                  if (v) applySharedPreset(v);
                }}
                className={`ml-0.5 cursor-pointer rounded-md border-0 bg-transparent px-1.5 py-1 text-xs font-medium outline-none transition ${
                  isExtraPresetActive
                    ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <option value="" disabled>
                  更多 ▾
                </option>
                {EXTRA_PRESETS.map((p) => (
                  <option key={p.key} value={p.key}>
                    {p.label}
                  </option>
                ))}
              </select>
            </div>

            {rangePreset === "custom" && !heatmapPinnedRange?.isPinnedDay && (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  title="上一等长周期"
                  onClick={() => shiftCustomRange(-1)}
                  className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
                <input
                  type="date"
                  data-testid="report-custom-start"
                  aria-label="复盘开始日期"
                  value={customStart}
                  min="2020-01-01"
                  max={customEnd}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (isIsoDate(v) && v <= customEnd) setCustomStart(v);
                  }}
                  className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-1 font-mono text-[11px] text-[var(--text-secondary)] outline-none focus:border-violet-500/60"
                />
                <span className="text-[10px] text-[var(--text-muted)]">至</span>
                <input
                  type="date"
                  data-testid="report-custom-end"
                  aria-label="复盘结束日期"
                  value={customEnd}
                  min={customStart}
                  max={todayKey}
                  onChange={(e) => {
                    const v = e.target.value > todayKey ? todayKey : e.target.value;
                    if (isIsoDate(v) && v >= customStart) setCustomEnd(v);
                  }}
                  className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-1 font-mono text-[11px] text-[var(--text-secondary)] outline-none focus:border-violet-500/60"
                />
                <button
                  type="button"
                  title="下一等长周期"
                  disabled={customEnd >= todayKey}
                  onClick={() => shiftCustomRange(1)}
                  className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {hasPendingActivity && (
              <button
                type="button"
                data-testid="report-telemetry-dirty-pill"
                onClick={handleGlobalRefresh}
                title="后台遥测监听检测到新的 Git 提交或 AI 会话活动，点击立即更新"
                className="inline-flex items-center gap-1.5 rounded-full border border-violet-500/40 bg-violet-500/12 px-2.5 py-1 text-[11px] font-medium text-violet-700 transition hover:bg-violet-500/20 dark:text-violet-300"
              >
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-violet-500" />
                有新活动 · 点击更新
              </button>
            )}

            <button
              type="button"
              data-testid="report-global-refresh"
              onClick={handleGlobalRefresh}
              disabled={loading && subTab === "report"}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
              title={
                report && typeof report.elapsedMs === "number"
                  ? `强制刷新全量指纹校验（上次生成 ${report.elapsedMs} ms · 遥测版本 #${report.telemetryEpoch ?? 0}）`
                  : "强制刷新当前时间区间数据"
              }
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${
                  loading && subTab === "report" ? "animate-spin" : ""
                }`}
              />
              {subTab === "report" &&
                report &&
                typeof report.elapsedMs === "number" && (
                  <span className="font-mono text-[10px] text-[var(--text-muted)]">
                    {report.elapsedMs}ms
                  </span>
                )}
            </button>
          </div>
        </div>
      </div>

      {/* Body: Lazy Keep-Alive panes preserve Rankings/Token filters & scroll state across tab switches */}
      {visitedTabs.rankings && (
        <div
          data-testid="report-rankings-pane"
          className={subTab === "rankings" ? "flex-1 overflow-y-auto p-6" : "hidden"}
        >
          <RankingsPanel
            settings={settings}
            syncedRange={sharedRange}
            hideLocalRangeControls
            refreshNonce={refreshNonce}
            deepLink={rankingsDeepLink}
            onDeepLinkConsumed={() => setRankingsDeepLink(null)}
            onInspectProject={inspectProject}
            onOpenProjectTab={onOpenProjectTab}
            onOpenT3Thread={onOpenT3Thread}
            onProjectUpdated={onProjectUpdated}
            onToast={onToast}
          />
        </div>
      )}

      {visitedTabs.analytics && (
        <div
          data-testid="report-analytics-pane"
          className={
            subTab === "analytics"
              ? "flex-1 space-y-4 overflow-y-auto p-6"
              : "hidden"
          }
        >
          <TokenHeatmapCard
            syncedRange={sharedRange}
            hideLocalRangeControls
            refreshNonce={refreshNonce}
            onOpenProject={(id) => inspectProject?.(id)}
            onEffectiveRangeChange={(r) => {
              if (r?.isPinnedDay) {
                setHeatmapPinnedRange(r);
              } else {
                setHeatmapPinnedRange(null);
              }
            }}
            clearPinnedDayNonce={clearPinnedDayNonce}
          />
          <TokenInsightsPanel
            projects={projects}
            settings={settings}
            enabledAiEngines={enabledAiEngines}
            syncedRange={sharedRange}
            hideLocalRangeControls
            refreshNonce={refreshNonce}
            onClearPinnedDay={() => {
              setHeatmapPinnedRange(null);
              setClearPinnedDayNonce((n) => n + 1);
            }}
            onInspectProject={inspectProject}
            onOpenProjectTab={onOpenProjectTab}
            onOpenSessionsRadar={onOpenSessionsRadar}
            onOpenT3Thread={onOpenT3Thread}
            onOpenRankings={(opts: {
              target?: "projects" | "groups" | "sessions";
              projectLens?: ProjectRankingLens;
              sessionLens?: SessionRankingLens;
            }) => {
              setRankingsDeepLink({ ...opts, nonce: Date.now() });
              setSubTab("rankings");
            }}
            onToast={onToast}
          />
          {enabledAiEngines.includes("agy") && (
            <AgyQuotaCard refreshNonce={refreshNonce} onToast={onToast} />
          )}
        </div>
      )}

      {visitedTabs.report && (
        /* Work Retro Tab (Visual Cockpit + 3 Modes + Clickable Drilldowns + Markdown Preview/Editor) */
        <div
          className={
            subTab === "report"
              ? "flex flex-1 flex-col gap-4 overflow-y-auto p-6"
              : "hidden"
          }
        >
          {/* Retro Mode Switcher Bar */}
          <div className="pm-card flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--border-hairline)] px-4 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
                {RETRO_MODES.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    data-testid={`retro-mode-${m.id}`}
                    onClick={() => handleSelectRetroMode(m.id)}
                    className={`rounded-md px-2.5 py-1 font-medium transition ${
                      retroMode === m.id
                        ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
              <span className="hidden text-[11.5px] text-[var(--text-muted)] xl:inline">
                {RETRO_MODES.find((m) => m.id === retroMode)?.description}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={excludeNonWork}
                  onChange={(e) => setExcludeNonWork(e.target.checked)}
                  className="accent-violet-500"
                />
                过滤副业/沙盒
              </label>
              <button
                type="button"
                onClick={() => setShowCockpit((v) => !v)}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                {showCockpit ? (
                  <>
                    <ChevronUp className="h-3.5 w-3.5" />
                    收起看板
                  </>
                ) : (
                  <>
                    <ChevronDown className="h-3.5 w-3.5" />
                    展开看板
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Visual Retro Cockpit (Q1-Q4 + Q8) */}
          {showCockpit && report && (
            <div data-testid="retro-cockpit" className="space-y-4">
              {/* 4-Card KPI Strip (100% reconciled with excludeNonWork) */}
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <div className="pm-card rounded-xl border border-[var(--border-hairline)] px-4 py-3">
                  <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                    <Sparkles className="h-3.5 w-3.5 text-violet-500" />
                    活跃与版图动态
                  </div>
                  <div className="mt-1 font-mono text-lg font-semibold text-[var(--text-primary)]">
                    {visibleRetroProjects.length} 个项目
                  </div>
                  <div className="mt-0.5 flex flex-wrap gap-2 font-mono text-[10.5px] text-[var(--text-muted)]">
                    <span className="text-emerald-600 dark:text-emerald-400">
                      新增 {visibleNewProjects.length}
                    </span>
                    <span>· 仅对话在途 {cockpitTotals.sessionOnlyCount}</span>
                    <span>· 归档 {visibleArchivedInPeriod.length}</span>
                  </div>
                </div>

                <div className="pm-card rounded-xl border border-[var(--border-hairline)] px-4 py-3">
                  <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                    <Code2 className="h-3.5 w-3.5 text-emerald-500" />
                    代码吞吐（已去锁文件）
                  </div>
                  <div className="mt-1 font-mono text-lg font-semibold text-[var(--text-primary)]">
                    {cockpitTotals.commits} 次提交
                  </div>
                  <div className="mt-0.5 font-mono text-[10.5px]">
                    <span className="text-emerald-600 dark:text-emerald-400">
                      +{cockpitTotals.linesAdded.toLocaleString()}
                    </span>{" "}
                    <span className="text-rose-500">
                      -{cockpitTotals.linesDeleted.toLocaleString()}
                    </span>
                    <span className="text-[var(--text-muted)]">
                      {" "}
                      · {cockpitTotals.filesChanged} 文件
                    </span>
                  </div>
                </div>

                <div className="pm-card rounded-xl border border-[var(--border-hairline)] px-4 py-3">
                  <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                    <MessageSquare className="h-3.5 w-3.5 text-sky-500" />
                    四引擎 AI 协作
                  </div>
                  <div className="mt-1 font-mono text-lg font-semibold text-[var(--text-primary)]">
                    {cockpitTotals.sessions} 次会话
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                    总计 {formatTokenCount(totalCombinedTokens)}（C:{" "}
                    {formatTokenCount(cockpitTotals.claudeTokens)} / X:{" "}
                    {formatTokenCount(cockpitTotals.codexTokens)} / AGY:{" "}
                    {formatTokenCount(cockpitTotals.agyTokens)}）
                  </div>
                </div>

                <div className="pm-card rounded-xl border border-[var(--border-hairline)] px-4 py-3">
                  <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                    <GitCommitHorizontal className="h-3.5 w-3.5 text-amber-500" />
                    需求推进与上下文密度
                  </div>
                  <div className="mt-1 font-mono text-lg font-semibold text-[var(--text-primary)]">
                    完成 {cockpitTotals.completedChanges} · 日志{" "}
                    {cockpitTotals.progressEntries}
                  </div>
                  <div className="mt-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                    新立待改 {cockpitTotals.newChanges} · 日均切{" "}
                    {report.days > 0
                      ? (visibleRetroProjects.length / report.days).toFixed(1)
                      : visibleRetroProjects.length}{" "}
                    项目
                  </div>
                </div>
              </div>

              {/* Territory Changes Strip: New Projects & Newly Archived (Q3, clickable drill-downs) */}
              {(visibleNewProjects.length > 0 ||
                visibleArchivedInPeriod.length > 0) && (
                <div className="pm-card rounded-2xl border border-emerald-500/25 bg-emerald-500/4 px-4 py-3 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                      本期版图变化
                    </span>
                    {visibleNewProjects.map((np) => (
                      <button
                        key={np.projectId}
                        type="button"
                        onClick={() => inspectProject?.(np.projectId)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/35 bg-[var(--surface-panel)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:border-emerald-500/70"
                      >
                        <span className="rounded bg-emerald-500/15 px-1 text-[9.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                          {np.reason}
                        </span>
                        <span>{np.projectName}</span>
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">
                          {np.commitCount > 0 ? `${np.commitCount}提交/+${np.linesAdded}` : `${np.totalSessions}会话`}
                        </span>
                      </button>
                    ))}
                    {visibleArchivedInPeriod.map((name) => {
                      const pid = projectIdByName.get(name);
                      return pid ? (
                        <button
                          key={name}
                          type="button"
                          onClick={() => inspectProject?.(pid)}
                          title="点击查看已归档项目详情"
                          className="inline-flex items-center gap-1 rounded-lg border border-sky-500/30 bg-sky-500/10 px-2 py-1 text-[11px] text-sky-700 transition hover:border-sky-500/65 hover:bg-sky-500/18 dark:text-sky-300"
                        >
                          <Archive className="h-3 w-3" />
                          本期归档：{name}
                        </button>
                      ) : (
                        <span
                          key={name}
                          className="inline-flex items-center gap-1 rounded-lg border border-sky-500/30 bg-sky-500/10 px-2 py-1 text-[11px] text-sky-700 dark:text-sky-300"
                        >
                          <Archive className="h-3 w-3" />
                          本期归档：{name}
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* 2-Column Visual Breakdown: Project Workload Bars + Daily/Track Rhythm */}
              <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
                {/* Left: 4D Project Workload Bars */}
                <div className="pm-card rounded-2xl border border-[var(--border-hairline)] p-4 xl:col-span-7">
                  <div className="mb-3 flex items-center justify-between gap-2">
                    <div>
                      <h3 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                        <BarChart3 className="h-4 w-4 text-violet-500" />
                        各项目四维工作量排行（{visibleRetroProjects.length}）
                      </h3>
                      <p className="text-[11px] text-[var(--text-muted)]">
                        综合代码提交与行吞吐、四引擎会话及推进产出 · 点击项目名直达详情
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setRankingsDeepLink({
                          target: "projects",
                          projectLens: "roi",
                          nonce: Date.now(),
                        });
                        setSubTab("rankings");
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                    >
                      去榜单看评分
                      <ArrowUpRight className="h-3 w-3" />
                    </button>
                  </div>

                  {visibleRetroProjects.length === 0 ? (
                    <div className="py-8 text-center text-xs text-[var(--text-muted)]">
                      所选时间窗内暂无项目活动
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {(expandAllWorkload
                        ? visibleRetroProjects
                        : visibleRetroProjects.slice(0, 10)
                      ).map((p, idx) => {
                        const score = p.workloadScore ?? 0;
                        const pct = Math.max(
                          3,
                          Math.min(100, (score * 100) / maxWorkload)
                        );
                        const tok =
                          (p.tokenTotal ?? 0) +
                          (p.codexTokens ?? 0) +
                          (p.agyTokens ?? 0);
                        return (
                          <div
                            key={p.projectId}
                            className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)]/50 px-3 py-2 text-xs transition hover:border-[var(--accent-border)]/70"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span className="w-5 shrink-0 font-mono text-[10.5px] font-semibold text-[var(--text-muted)]">
                                  {String(idx + 1).padStart(2, "0")}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => inspectProject?.(p.projectId)}
                                  className="truncate font-semibold text-[var(--text-primary)] hover:text-[var(--accent)]"
                                >
                                  {p.projectName}
                                </button>
                                {p.groupName && (
                                  <span className="shrink-0 rounded border border-[var(--border-hairline)] px-1.5 py-0.2 text-[9.5px] text-[var(--text-muted)]">
                                    {p.groupName}
                                  </span>
                                )}
                                {p.isNewProject && (
                                  <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.2 text-[9.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                                    新增
                                  </span>
                                )}
                                {p.sessionOnly && (
                                  <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.2 text-[9.5px] font-medium text-amber-700 dark:text-amber-300">
                                    仅对话在途
                                  </span>
                                )}
                              </div>
                              <div className="flex shrink-0 items-center gap-2 font-mono text-[10.5px] text-[var(--text-secondary)]">
                                {p.commitCount > 0 && (
                                  <span>
                                    {p.commitCount}提交 (
                                    <span className="text-emerald-600 dark:text-emerald-400">
                                      +{p.linesAdded ?? 0}
                                    </span>
                                    /
                                    <span className="text-rose-500">
                                      -{p.linesDeleted ?? 0}
                                    </span>
                                    )
                                  </span>
                                )}
                                {(p.totalSessions ?? 0) > 0 && (
                                  <span>{p.totalSessions}会话</span>
                                )}
                                {tok > 0 && <span>{formatTokenCount(tok)}</span>}
                              </div>
                            </div>
                            <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-[var(--surface-panel)]">
                              <div
                                className={`h-full rounded-full ${
                                  p.sessionOnly
                                    ? "bg-amber-500/80"
                                    : p.isNewProject
                                    ? "bg-emerald-500"
                                    : "bg-violet-500"
                                }`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          </div>
                        );
                      })}
                      {visibleRetroProjects.length > 10 && (
                        <button
                          type="button"
                          onClick={() => setExpandAllWorkload((v) => !v)}
                          className="w-full rounded-lg border border-dashed border-[var(--border-hairline)] py-1.5 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        >
                          {expandAllWorkload
                            ? "收起至 Top 10"
                            : `展开全部 ${visibleRetroProjects.length} 个项目`}
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {/* Right: Daily Rhythm + Track Workload Distribution */}
                <div className="space-y-4 xl:col-span-5">
                  {/* Daily Timeline (expandable + clickable day pin drill-down) */}
                  {(report.dailyActivity ?? []).length > 0 && (
                    <div className="pm-card rounded-2xl border border-[var(--border-hairline)] p-4">
                      <div className="mb-2.5 flex items-center justify-between gap-2">
                        <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                          按日工作节奏（{(report.dailyActivity ?? []).length} 天）
                        </h3>
                        {(report.dailyActivity ?? []).length > 14 && (
                          <button
                            type="button"
                            onClick={() => setExpandAllDays((v) => !v)}
                            className="text-[11px] font-medium text-[var(--accent)] hover:underline"
                          >
                            {expandAllDays
                              ? "仅看近 14 天"
                              : `展开全部 ${(report.dailyActivity ?? []).length} 天`}
                          </button>
                        )}
                      </div>
                      <div className="max-h-60 space-y-1.5 overflow-y-auto pr-1 text-xs">
                        {(() => {
                          const list = [...(report.dailyActivity ?? [])].reverse();
                          const shown = expandAllDays ? list : list.slice(0, 14);
                          const maxDayScore = Math.max(
                            1,
                            ...list.map((d) => d.commitCount * 3 + d.sessionCount)
                          );
                          return shown.map((d) => {
                            const w = Math.max(
                              4,
                              Math.min(
                                100,
                                ((d.commitCount * 3 + d.sessionCount) * 100) /
                                  maxDayScore
                              )
                            );
                            return (
                              <button
                                key={d.date}
                                type="button"
                                onClick={() => {
                                  setHeatmapPinnedRange({
                                    startDate: d.date,
                                    endDate: d.date,
                                    label: d.date,
                                    isPinnedDay: true,
                                    preset: "custom",
                                  });
                                }}
                                title={`点击下钻查看 ${d.date} 单日全貌`}
                                className="block w-full space-y-0.5 rounded-md px-1 py-0.5 text-left transition hover:bg-[var(--surface-base)]/80"
                              >
                                <div className="flex items-center justify-between font-mono text-[10.5px]">
                                  <span className="text-[var(--text-secondary)]">
                                    {d.date}
                                  </span>
                                  <span className="text-[var(--text-muted)]">
                                    {d.activeProjects.length}项目 · {d.commitCount}提交 ·{" "}
                                    {d.sessionCount}会话
                                    {d.tokens > 0
                                      ? ` · ${formatTokenCount(d.tokens)}`
                                      : ""}
                                  </span>
                                </div>
                                <div className="h-1.5 overflow-hidden rounded-full bg-[var(--surface-base)]">
                                  <div
                                    className="h-full rounded-full bg-sky-500"
                                    style={{ width: `${w}%` }}
                                  />
                                </div>
                              </button>
                            );
                          });
                        })()}
                      </div>
                    </div>
                  )}

                  {/* Track Workload Breakdown (clickable drill-down into Rankings) */}
                  {retroTracks.length > 0 && (
                    <div className="pm-card rounded-2xl border border-[var(--border-hairline)] p-4">
                      <div className="mb-2.5 flex items-center justify-between">
                        <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                          按赛道工作量分布
                        </h3>
                        <button
                          type="button"
                          onClick={() => {
                            setRankingsDeepLink({
                              target: "groups",
                              groupLens: "burn",
                              nonce: Date.now(),
                            });
                            setSubTab("rankings");
                          }}
                          className="inline-flex items-center gap-0.5 text-[11px] font-medium text-[var(--accent)] hover:underline"
                        >
                          看赛道榜
                          <ArrowUpRight className="h-3 w-3" />
                        </button>
                      </div>
                      <div className="space-y-2 text-xs">
                        {retroTracks.map((t) => (
                          <button
                            key={t.groupLabel}
                            type="button"
                            onClick={() => {
                              setRankingsDeepLink({
                                target: "projects",
                                projectLens: "burn",
                                groupFilter:
                                  t.groupLabel === "未分类"
                                    ? "__ungrouped__"
                                    : t.groupLabel,
                                nonce: Date.now(),
                              });
                              setSubTab("rankings");
                            }}
                            title={`点击进入榜单查看「${t.groupLabel}」赛道下全部项目`}
                            className="flex w-full items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/50 px-2.5 py-1.5 text-left transition hover:border-[var(--accent-border)] hover:bg-[var(--surface-base)]"
                          >
                            <div className="min-w-0">
                              <span className="font-medium text-[var(--text-primary)]">
                                {t.groupLabel}
                              </span>
                              <span className="ml-1.5 font-mono text-[10px] text-[var(--text-muted)]">
                                {t.projectCount}项
                              </span>
                            </div>
                            <div className="flex shrink-0 items-center gap-1 font-mono text-[10.5px] text-[var(--text-secondary)]">
                              <span>
                                {t.commits}提交 · {t.sessions}会话
                                {t.tokens > 0
                                  ? ` · ${formatTokenCount(t.tokens)}`
                                  : ""}
                              </span>
                              <ArrowUpRight className="h-3 w-3 text-[var(--text-muted)]" />
                            </div>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Markdown Preview / Editor Card: natural height (no trapped 380px nested scroll) + fullscreen mode */}
          <div
            className={
              markdownFullscreen
                ? "fixed inset-4 z-50 flex flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--surface-panel)] shadow-2xl"
                : "pm-card flex flex-col rounded-2xl border border-[var(--border-hairline)]"
            }
          >
            <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 rounded-t-2xl border-b border-[var(--border-hairline)] bg-[var(--surface-panel)]/95 px-4 py-2.5 backdrop-blur-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-[var(--text-primary)]">
                  Markdown 复盘稿（
                  {RETRO_MODES.find((m) => m.id === retroMode)?.label}）
                </span>
                {report && (
                  <span className="font-mono text-[11px] text-[var(--text-muted)]">
                    {report.sinceDate} ~ {report.untilDate}
                  </span>
                )}
                {isDraftDirty && (
                  <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                    已手动编辑
                  </span>
                )}
                {hasNewerGeneratedDraft && (
                  <button
                    type="button"
                    onClick={handleResetMarkdownDraft}
                    className="inline-flex items-center gap-1 rounded-md border border-violet-500/40 bg-violet-500/12 px-2 py-0.5 text-[10.5px] font-medium text-violet-700 hover:bg-violet-500/20 dark:text-violet-300"
                  >
                    <RotateCcw className="h-3 w-3" />
                    数据已更新 · 重置为最新稿
                  </button>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
                  {(
                    [
                      ["preview", "预览", Eye],
                      ["split", "分栏", Columns2],
                      ["edit", "编辑", Pencil],
                    ] as const
                  ).map(([mode, label, Icon]) => (
                    <button
                      key={mode}
                      type="button"
                      data-testid={`report-view-${mode}`}
                      onClick={() => setViewMode(mode)}
                      className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-medium transition ${
                        viewMode === mode
                          ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <Icon className="h-3 w-3" />
                      {label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => void handleAppendDiagnostics()}
                  disabled={loading || appendingDiag || !report}
                  title="把本周期多口径榜单摘要与省流诊断附入 Markdown"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 text-xs font-medium text-amber-700 transition hover:bg-amber-500/18 disabled:opacity-50 dark:text-amber-300"
                >
                  <Lightbulb className="h-3.5 w-3.5" />
                  {appendingDiag ? "生成中..." : "附入榜单与诊断"}
                </button>
                <button
                  type="button"
                  onClick={handleCopy}
                  disabled={loading && !report}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-2.5 py-1 text-xs font-medium text-white shadow-2xs transition hover:bg-violet-700 disabled:opacity-50"
                >
                  <Copy className="h-3.5 w-3.5" />
                  复制 MD
                </button>
                <button
                  type="button"
                  onClick={handleExport}
                  disabled={loading && !report}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                >
                  <Download className="h-3.5 w-3.5" />
                  导出 .md
                </button>
                <button
                  type="button"
                  onClick={() => setMarkdownFullscreen((v) => !v)}
                  title={markdownFullscreen ? "退出全屏" : "全屏阅读/编辑复盘稿"}
                  className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  {markdownFullscreen ? (
                    <Minimize2 className="h-3.5 w-3.5" />
                  ) : (
                    <Maximize2 className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
            </div>

            {loading && !report ? (
              <div className="flex flex-1 items-center justify-center py-16 text-xs text-[var(--text-muted)]">
                正在并发汇总所有项目的 Git 代码增删、四引擎会话、新增项目与待改进展...
              </div>
            ) : (
              <div
                className={`grid ${markdownFullscreen ? "min-h-0 flex-1 overflow-hidden" : ""} ${
                  viewMode === "split"
                    ? "grid-cols-1 lg:grid-cols-2"
                    : "grid-cols-1"
                } ${loading ? "opacity-55 transition-opacity" : ""}`}
              >
                {viewMode !== "preview" && (
                  <textarea
                    data-testid="report-markdown-editor"
                    value={markdownDraft}
                    onChange={(e) => {
                      setMarkdownDraft(e.target.value);
                      setIsDraftDirty(true);
                    }}
                    className={`${
                      markdownFullscreen
                        ? "h-full min-h-0 resize-none overflow-y-auto"
                        : "min-h-[520px] resize-y"
                    } w-full bg-transparent p-4 font-mono text-xs leading-relaxed text-[var(--text-primary)] focus:outline-none ${
                      viewMode === "split"
                        ? "border-b border-[var(--border-hairline)] lg:border-r lg:border-b-0"
                        : ""
                    }`}
                  />
                )}
                {viewMode !== "edit" && (
                  <div
                    data-testid="report-markdown-preview"
                    className={`${
                      markdownFullscreen
                        ? "h-full min-h-0 overflow-y-auto"
                        : "min-h-[320px]"
                    } bg-[var(--surface-base)]/30 p-5`}
                  >
                    <MarkdownPreview content={markdownDraft} />
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
