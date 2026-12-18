import {
  AlertTriangle,
  Archive,
  ArrowUpRight,
  Award,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Flame,
  FolderPlus,
  Layers,
  LayoutGrid,
  Link2,
  Play,
  RefreshCw,
  Rocket,
  Search,
  ShieldCheck,
  Sparkles,
  Star,
  TrendingUp,
  Trophy,
  Wrench,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, copyTextToClipboard } from "../api";
import { engineShortTag } from "../lib/aiEngine";
import { formatRelativeTime } from "../lib/promptBundle";
import {
  buildGroupRankings,
  buildPortfolioQuadrants,
  filterAndSortProjects,
  filterAndSortSessions,
  formatGroupRankingMarkdown,
  formatProjectRankingMarkdown,
  formatSessionRankingMarkdown,
  formatTokenDeltaBadge,
  getProjectLensScore,
  GROUP_LENSES,
  PROJECT_LENSES,
  SESSION_LENSES,
  VALUE_TIER_OPTIONS,
  valueTierLabel,
  type ArchiveFilterMode,
} from "../lib/rankingMarkdown";
import {
  getCachedRankingsSnapshot,
  invalidatePeriodReportCache,
  invalidateRankingsSnapshotCache,
  invalidateT3OverviewCache,
  setCachedRankingsSnapshot,
} from "../lib/pageCache";
import { formatContextTokensCompact } from "../lib/t3codeUtils";
import type { InsightsDateRange } from "../lib/tokenDiagnostics";
import {
  addDaysIso,
  dayCount,
  formatTokenCount,
  isIsoDate,
  todayIso,
} from "../lib/tokenHeatmap";
import type {
  AppSettings,
  GroupRankingLens,
  GroupRankRecord,
  LensScore,
  LifecycleStage,
  ProjectRankingLens,
  ProjectRankRecord,
  ProjectValueTier,
  RankingsSnapshot,
  SessionDrilldownItem,
  SessionRankingLens,
  SessionRankRecord,
} from "../types";
import type { DetailTab } from "./ProjectDetailPage";

type RangePresetKey = "7d" | "14d" | "30d" | "90d" | "all" | "custom";

const RANGE_PRESETS: { key: RangePresetKey; label: string }[] = [
  { key: "7d", label: "7 天" },
  { key: "14d", label: "14 天" },
  { key: "30d", label: "30 天" },
  { key: "90d", label: "90 天" },
  { key: "all", label: "全部历史" },
  { key: "custom", label: "自定义" },
];

const STAGE_LABEL: Record<LifecycleStage, string> = {
  inbox: "待整理",
  idea: "构思中",
  active: "开发中",
  maintained: "维护中",
  paused: "已暂停",
  archived: "已归档",
};

function gradeBadgeClass(grade: string, isRisk?: boolean): string {
  if (isRisk) {
    if (grade === "高危") {
      return "border-rose-500/45 bg-rose-500/15 text-rose-700 dark:text-rose-300";
    }
    if (grade === "中危") {
      return "border-amber-500/45 bg-amber-500/15 text-amber-700 dark:text-amber-300";
    }
    if (grade === "关注") {
      return "border-sky-500/35 bg-sky-500/12 text-sky-700 dark:text-sky-300";
    }
    return "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
  }
  switch (grade) {
    case "S":
      return "border-amber-500/50 bg-amber-500/18 text-amber-700 dark:text-amber-300";
    case "A":
      return "border-emerald-500/40 bg-emerald-500/14 text-emerald-700 dark:text-emerald-300";
    case "B":
      return "border-sky-500/35 bg-sky-500/12 text-sky-700 dark:text-sky-300";
    case "C":
      return "border-orange-500/35 bg-orange-500/12 text-orange-700 dark:text-orange-300";
    case "D":
      return "border-rose-500/40 bg-rose-500/14 text-rose-700 dark:text-rose-300";
    default:
      return "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)]";
  }
}

function factorToneClass(tone: string): string {
  switch (tone) {
    case "positive":
      return "text-emerald-600 dark:text-emerald-400";
    case "warning":
      return "text-amber-600 dark:text-amber-400";
    case "negative":
      return "text-rose-600 dark:text-rose-400";
    default:
      return "text-[var(--text-muted)]";
  }
}

const TRACK_COLORS = [
  "bg-violet-500",
  "bg-amber-500",
  "bg-emerald-500",
  "bg-sky-500",
  "bg-rose-500",
  "bg-indigo-500",
  "bg-teal-500",
  "bg-zinc-500",
];

export interface RankingsDeepLink {
  target?: "projects" | "groups" | "sessions";
  projectLens?: ProjectRankingLens;
  groupLens?: GroupRankingLens;
  sessionLens?: SessionRankingLens;
  groupFilter?: string;
  nonce: number;
}

export interface RankingsPanelProps {
  settings?: AppSettings | null;
  syncedRange?: InsightsDateRange | null;
  /** When true, time range is controlled by ReportPage unified top header (removes duplicate range bar). */
  hideLocalRangeControls?: boolean;
  refreshNonce?: number;
  deepLink?: RankingsDeepLink | null;
  onDeepLinkConsumed?: () => void;
  onInspectProject?: (id: string) => void;
  onOpenProjectTab?: (id: string, tab: DetailTab) => void;
  onOpenT3Thread?: (threadId: string) => void;
  onProjectUpdated?: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

export function RankingsPanel({
  settings,
  syncedRange,
  hideLocalRangeControls = false,
  refreshNonce = 0,
  deepLink,
  onDeepLinkConsumed,
  onInspectProject,
  onOpenProjectTab,
  onOpenT3Thread,
  onProjectUpdated,
  onToast,
}: RankingsPanelProps) {
  const [target, setTarget] = useState<"projects" | "groups" | "sessions">("projects");
  const [projectLens, setProjectLens] = useState<ProjectRankingLens>("value");
  const [groupLens, setGroupLens] = useState<GroupRankingLens>("burn");
  const [sessionLens, setSessionLens] = useState<SessionRankingLens>("burn");

  // Date range state (supports auto-switching to "all" when entering Archived Retro lens)
  const [followHeatmap, setFollowHeatmap] = useState<boolean>(
    hideLocalRangeControls
  );
  const [archivedAutoAll, setArchivedAutoAll] = useState<boolean>(false);
  const [preset, setPreset] = useState<RangePresetKey>("14d");
  const [customStart, setCustomStart] = useState<string>(() =>
    addDaysIso(todayIso(), -13)
  );
  const [customEnd, setCustomEnd] = useState<string>(() => todayIso());
  const savedNonArchivedRangeRef = useRef<{
    followHeatmap: boolean;
    preset: RangePresetKey;
  } | null>(null);

  // Project filters
  const [archiveModeOverride, setArchiveModeOverride] =
    useState<ArchiveFilterMode | null>(null);
  const [includeMaintainedInArchived, setIncludeMaintainedInArchived] =
    useState<boolean>(false);
  const [groupFilter, setGroupFilter] = useState<string>("all");
  const [excludeSandbox, setExcludeSandbox] = useState<boolean>(false);
  const [projectSearch, setProjectSearch] = useState<string>("");
  // Default to compact 1-row summary capsule so Row #1 sits above the fold even at 1024px
  const [showQuadrants, setShowQuadrants] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("ai-pm-rankings-quadrants-v2") === "1";
    } catch {
      return false;
    }
  });
  const [showUnassignedDrawer, setShowUnassignedDrawer] =
    useState<boolean>(false);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);

  // Session filters
  const [sessionEngine, setSessionEngine] = useState<
    "all" | "claude" | "codex" | "t3" | "agy"
  >("all");
  const [sessionArchiveFilter, setSessionArchiveFilter] = useState<
    "all" | "active" | "archived"
  >("all");
  const [onlyGems, setOnlyGems] = useState<boolean>(false);
  const [hideUnassigned, setHideUnassigned] = useState<boolean>(false);
  const [sessionSearch, setSessionSearch] = useState<string>("");
  const [sessionLimit, setSessionLimit] = useState<number>(50);

  // Snapshot & UI state
  const [snapshot, setSnapshot] = useState<RankingsSnapshot | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [updatingTierId, setUpdatingTierId] = useState<string | null>(null);
  const requestIdRef = useRef(0);
  const lastRefreshNonceRef = useRef(refreshNonce);
  const syncedRangeKey = syncedRange
    ? `${syncedRange.startDate}|${syncedRange.endDate}|${syncedRange.isPinnedDay ? 1 : 0}`
    : "";
  const lastSyncedRangeKeyRef = useRef(syncedRangeKey);

  // If user explicitly changes top-bar range while on 归档复盘榜, release archivedAutoAll so top-bar works!
  useEffect(() => {
    if (syncedRangeKey !== lastSyncedRangeKeyRef.current) {
      lastSyncedRangeKeyRef.current = syncedRangeKey;
      setArchivedAutoAll(false);
    }
  }, [syncedRangeKey]);

  const t3HomeOverride = settings?.t3codeHomePath?.trim() || null;

  // Handle external deep link from Retro / Analytics tabs and clear after consuming (prevents hijack!)
  const lastLinkNonceRef = useRef<number>(0);
  useEffect(() => {
    if (!deepLink || deepLink.nonce === lastLinkNonceRef.current) return;
    lastLinkNonceRef.current = deepLink.nonce;
    if (deepLink.target) setTarget(deepLink.target);
    if (deepLink.projectLens) handleSelectProjectLens(deepLink.projectLens);
    if (deepLink.groupLens) setGroupLens(deepLink.groupLens);
    if (deepLink.sessionLens) setSessionLens(deepLink.sessionLens);
    if (deepLink.groupFilter) {
      setGroupFilter(deepLink.groupFilter);
      setProjectSearch("");
    }
    onDeepLinkConsumed?.();
  }, [deepLink, onDeepLinkConsumed]);

  const handleSelectProjectLens = (nextLens: ProjectRankingLens) => {
    setExpandedId(null);
    if (nextLens === "potential") {
      setArchiveModeOverride(null);
    }
    if (nextLens === "archived" && projectLens !== "archived") {
      if (hideLocalRangeControls) {
        setArchivedAutoAll(true);
      } else {
        savedNonArchivedRangeRef.current = { followHeatmap, preset };
        setFollowHeatmap(false);
        setPreset("all");
      }
    } else if (nextLens !== "archived" && projectLens === "archived") {
      if (hideLocalRangeControls) {
        setArchivedAutoAll(false);
      } else {
        const prev = savedNonArchivedRangeRef.current;
        if (prev) {
          setFollowHeatmap(prev.followHeatmap);
          setPreset(prev.preset);
          savedNonArchivedRangeRef.current = null;
        }
      }
    }
    setProjectLens(nextLens);
  };

  const activeRange = useMemo<{
    startDate: string;
    endDate: string;
    days: number;
    label: string;
    isAllTime: boolean;
  }>(() => {
    if (hideLocalRangeControls && archivedAutoAll && target === "projects" && projectLens === "archived") {
      return {
        startDate: "all",
        endDate: todayIso(),
        days: 0,
        label: "全部历史（归档复盘自动切换）",
        isAllTime: true,
      };
    }
    if ((hideLocalRangeControls || followHeatmap) && syncedRange) {
      const isAll = syncedRange.startDate === "all";
      const span =
        isAll || !isIsoDate(syncedRange.startDate) || !isIsoDate(syncedRange.endDate)
          ? 0
          : Math.max(1, dayCount(syncedRange.startDate, syncedRange.endDate));
      return {
        startDate: syncedRange.startDate,
        endDate: syncedRange.endDate,
        days: span,
        label: syncedRange.label,
        isAllTime: isAll,
      };
    }
    const today = todayIso();
    switch (preset) {
      case "7d":
        return {
          startDate: addDaysIso(today, -6),
          endDate: today,
          days: 7,
          label: "近 7 天",
          isAllTime: false,
        };
      case "14d":
        return {
          startDate: addDaysIso(today, -13),
          endDate: today,
          days: 14,
          label: "近 14 天",
          isAllTime: false,
        };
      case "30d":
        return {
          startDate: addDaysIso(today, -29),
          endDate: today,
          days: 30,
          label: "近 30 天",
          isAllTime: false,
        };
      case "90d":
        return {
          startDate: addDaysIso(today, -89),
          endDate: today,
          days: 90,
          label: "近 90 天",
          isAllTime: false,
        };
      case "all":
        return {
          startDate: "all",
          endDate: today,
          days: 0,
          label: "全部历史",
          isAllTime: true,
        };
      case "custom": {
        const span =
          isIsoDate(customStart) && isIsoDate(customEnd)
            ? Math.max(1, dayCount(customStart, customEnd))
            : 14;
        return {
          startDate: customStart,
          endDate: customEnd,
          days: span,
          label:
            customStart === customEnd
              ? customStart
              : `${customStart} ~ ${customEnd}`,
          isAllTime: false,
        };
      }
    }
  }, [
    hideLocalRangeControls,
    archivedAutoAll,
    target,
    projectLens,
    followHeatmap,
    syncedRange,
    preset,
    customStart,
    customEnd,
  ]);

  const effectiveArchiveMode: ArchiveFilterMode = useMemo(() => {
    if (projectLens === "archived") return "only";
    if (archiveModeOverride) return archiveModeOverride;
    return activeRange.isAllTime ? "include" : "exclude";
  }, [projectLens, archiveModeOverride, activeRange.isAllTime]);

  const rangeCacheKey = `${activeRange.startDate}|${activeRange.endDate}|${t3HomeOverride ?? ""}`;

  const loadSnapshot = useCallback(
    async (forceRefresh = false) => {
      const reqId = requestIdRef.current + 1;
      requestIdRef.current = reqId;
      const cached = !forceRefresh
        ? getCachedRankingsSnapshot(rangeCacheKey)
        : null;
      if (cached) {
        setSnapshot(cached);
        setLoading(false);
        if ((cached.telemetryEpoch ?? 0) > 0) {
          try {
            const liveEpoch = await api.ensureTelemetryFresh(t3HomeOverride, false);
            if (requestIdRef.current !== reqId) return;
            if (liveEpoch === cached.telemetryEpoch) {
              return;
            }
          } catch {
            // Fall through to full refresh
          }
        }
      } else {
        setLoading(true);
      }
      try {
        if (forceRefresh) {
          await api.ensureTelemetryFresh(t3HomeOverride, true).catch(() => {});
        }
        const res = await api.getRankingsSnapshot({
          days: activeRange.days,
          startDate: activeRange.startDate,
          endDate: activeRange.endDate,
          t3HomeOverride,
          sessionLimit: 300,
        });
        if (requestIdRef.current !== reqId) return;
        setCachedRankingsSnapshot(rangeCacheKey, res);
        setSnapshot(res);
      } catch (err) {
        if (requestIdRef.current !== reqId) return;
        if (!cached) onToast(`加载榜单数据失败: ${String(err)}`, "error");
      } finally {
        if (requestIdRef.current === reqId) setLoading(false);
      }
    },
    [
      rangeCacheKey,
      activeRange.days,
      activeRange.startDate,
      activeRange.endDate,
      t3HomeOverride,
      onToast,
    ]
  );

  useEffect(() => {
    const isExplicitRefresh = refreshNonce !== lastRefreshNonceRef.current;
    lastRefreshNonceRef.current = refreshNonce;
    void loadSnapshot(isExplicitRefresh);
  }, [loadSnapshot, refreshNonce]);

  const availableGroups = useMemo(() => {
    if (!snapshot) return [];
    const set = new Set<string>();
    for (const p of snapshot.projects) {
      if (p.groupName?.trim()) set.add(p.groupName.trim());
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [snapshot]);

  const quadrants = useMemo(() => {
    if (!snapshot) return null;
    return buildPortfolioQuadrants(snapshot.projects, excludeSandbox);
  }, [snapshot, excludeSandbox]);

  const projectRows = useMemo(() => {
    if (!snapshot) return [];
    return filterAndSortProjects(snapshot.projects, {
      lens: projectLens,
      archiveMode: effectiveArchiveMode,
      includeMaintainedInArchived,
      groupFilter,
      excludeSandbox,
      search: projectSearch,
    });
  }, [
    snapshot,
    projectLens,
    effectiveArchiveMode,
    includeMaintainedInArchived,
    groupFilter,
    excludeSandbox,
    projectSearch,
  ]);

  const groupRows = useMemo(() => {
    if (!snapshot) return [];
    return buildGroupRankings(snapshot.projects, {
      lens: groupLens,
      archiveMode:
        archiveModeOverride ?? (activeRange.isAllTime ? "include" : "exclude"),
      excludeSandbox,
      search: projectSearch,
    });
  }, [
    snapshot,
    groupLens,
    archiveModeOverride,
    activeRange.isAllTime,
    excludeSandbox,
    projectSearch,
  ]);

  const handleDrillIntoGroup = (groupKey: string) => {
    const meta = GROUP_LENSES.find((l) => l.id === groupLens);
    if (meta) handleSelectProjectLens(meta.mappedProjectLens);
    setGroupFilter(groupKey);
    setProjectSearch("");
    setTarget("projects");
    setExpandedId(null);
  };

  const sessionRows = useMemo(() => {
    if (!snapshot) return [];
    return filterAndSortSessions(snapshot.sessions, {
      lens: sessionLens,
      engineFilter: sessionEngine,
      archiveFilter: sessionArchiveFilter,
      onlyGems,
      hideUnassigned,
      search: sessionSearch,
      limit: sessionLimit,
    });
  }, [
    snapshot,
    sessionLens,
    sessionEngine,
    sessionArchiveFilter,
    onlyGems,
    hideUnassigned,
    sessionSearch,
    sessionLimit,
  ]);

  const handleSetValueTier = async (
    projectId: string,
    tier: ProjectValueTier | null
  ) => {
    if (updatingTierId) return;
    setUpdatingTierId(projectId);
    try {
      await api.setProjectValueTier(projectId, tier);
      invalidateRankingsSnapshotCache();
      onProjectUpdated?.();
      await loadSnapshot(true);
      onToast(
        tier ? `已更新价值档位为「${valueTierLabel(tier)}」` : "已恢复自动客观评分",
        "success"
      );
    } catch (err) {
      onToast(`更新价值档位失败: ${String(err)}`, "error");
    } finally {
      setUpdatingTierId(null);
    }
  };

  const handlePromotePotentialProject = async (p: ProjectRankRecord) => {
    if (busyActionId) return;
    setBusyActionId(p.projectId);
    try {
      await api.updateProject({ id: p.projectId, stage: "active" });
      invalidateRankingsSnapshotCache();
      invalidatePeriodReportCache();
      onProjectUpdated?.();
      await loadSnapshot(true);
      onToast(`已将「${p.projectName}」捞起为开发中（Active）`, "success");
    } catch (err) {
      onToast(`切换阶段失败: ${String(err)}`, "error");
    } finally {
      setBusyActionId(null);
    }
  };

  const handleFixRiskProject = (p: ProjectRankRecord) => {
    const keys = new Set(p.risk.factors.map((f) => f.key));
    if (onOpenProjectTab) {
      if (keys.has("dirty_git") || keys.has("needs_review")) {
        onOpenProjectTab(p.projectId, "git_workflow");
        return;
      }
      if (keys.has("ai_init_missing") || keys.has("ai_init_stale")) {
        onOpenProjectTab(p.projectId, "ai_profile");
        return;
      }
    }
    onInspectProject?.(p.projectId);
  };

  const handleArchiveT3Session = async (s: SessionRankRecord) => {
    if (!s.t3ThreadId || busyActionId) return;
    setBusyActionId(s.id);
    try {
      const rep = await api.runT3ThreadBatch({
        homeOverride: t3HomeOverride,
        threadIds: [s.t3ThreadId],
        action: "archive",
        skipRunning: true,
      });
      if (rep.succeeded > 0) {
        onToast(`已归档 T3 线程：${s.title}`, "success");
        invalidateRankingsSnapshotCache();
        invalidateT3OverviewCache();
        await loadSnapshot(true);
      } else {
        onToast(
          rep.items[0]?.detail || "跳过归档（线程可能正在运行中）",
          "info"
        );
      }
    } catch (err) {
      onToast(`归档 T3 线程失败: ${String(err)}`, "error");
    } finally {
      setBusyActionId(null);
    }
  };

  const handleAdoptUnassignedDir = async (cwd: string, folderName: string) => {
    if (busyActionId) return;
    setBusyActionId(cwd);
    try {
      await api.addManualProject(cwd);
      invalidateRankingsSnapshotCache();
      invalidatePeriodReportCache();
      onProjectUpdated?.();
      await loadSnapshot(true);
      onToast(`已纳管目录「${folderName}」`, "success");
    } catch (err) {
      onToast(`纳管失败: ${String(err)}`, "error");
    } finally {
      setBusyActionId(null);
    }
  };

  const toggleQuadrants = () => {
    setShowQuadrants((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem("ai-pm-rankings-quadrants-v2", next ? "1" : "0");
      } catch {}
      return next;
    });
  };

  const handleCopyMarkdown = async () => {
    if (!snapshot) return;
    try {
      const md =
        target === "projects"
          ? formatProjectRankingMarkdown(snapshot, projectLens, projectRows, 20)
          : target === "groups"
          ? formatGroupRankingMarkdown(snapshot, groupLens, groupRows)
          : formatSessionRankingMarkdown(snapshot, sessionLens, sessionRows, 20);
      await copyTextToClipboard(md);
      onToast("已复制当前口径 Markdown 榜单到剪贴板", "success");
    } catch (err) {
      onToast(`复制失败: ${String(err)}`, "error");
    }
  };

  const handleResumeSession = async (
    s: Pick<
      SessionRankRecord | SessionDrilldownItem,
      "engine" | "title" | "t3ThreadId" | "projectPath" | "sessionId"
    >,
    fallbackProjectId?: string | null
  ) => {
    try {
      if (s.engine === "t3" && s.t3ThreadId) {
        if (onOpenT3Thread) {
          onOpenT3Thread(s.t3ThreadId);
        } else {
          await api.focusT3AppWindow(t3HomeOverride, s.projectPath, s.t3ThreadId);
        }
        onToast(`已聚焦 T3 线程：${s.title}`, "success");
        return;
      }
      if (!s.projectPath || !s.sessionId) {
        if (fallbackProjectId) onInspectProject?.(fallbackProjectId);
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
    } catch (e) {
      onToast(String(e), "error");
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
    if (nextStart < "2020-01-01") nextStart = "2020-01-01";
    setFollowHeatmap(false);
    setPreset("custom");
    setCustomStart(nextStart);
    setCustomEnd(nextEnd);
  };

  const activeProjectMeta =
    PROJECT_LENSES.find((l) => l.id === projectLens) ?? PROJECT_LENSES[0];
  const activeGroupMeta =
    GROUP_LENSES.find((l) => l.id === groupLens) ?? GROUP_LENSES[0];
  const activeSessionMeta =
    SESSION_LENSES.find((l) => l.id === sessionLens) ?? SESSION_LENSES[0];

  const strategicLenses = PROJECT_LENSES.filter((l) => l.group === "strategic");
  const engineeringLenses = PROJECT_LENSES.filter(
    (l) => l.group === "engineering"
  );

  return (
    <div data-testid="rankings-panel" className="space-y-4">
      {/* Top Control Card */}
      <div className="pm-card rounded-2xl border border-[var(--border-hairline)] p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                <Trophy className="h-4 w-4 text-amber-500" />
                多口径榜单与评分
              </h2>
              <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
                <button
                  type="button"
                  data-testid="rankings-target-projects"
                  onClick={() => {
                    setTarget("projects");
                    setExpandedId(null);
                  }}
                  className={`rounded-md px-2.5 py-1 font-semibold transition ${
                    target === "projects"
                      ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  项目榜（7 口径）
                </button>
                <button
                  type="button"
                  data-testid="rankings-target-groups"
                  onClick={() => {
                    setTarget("groups");
                    setExpandedId(null);
                  }}
                  className={`rounded-md px-2.5 py-1 font-semibold transition ${
                    target === "groups"
                      ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  赛道榜（{availableGroups.length > 0 ? `${availableGroups.length} 类` : "分类"}）
                </button>
                <button
                  type="button"
                  data-testid="rankings-target-sessions"
                  onClick={() => {
                    setTarget("sessions");
                    setExpandedId(null);
                  }}
                  className={`rounded-md px-2.5 py-1 font-semibold transition ${
                    target === "sessions"
                      ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  会话榜（4 口径）
                </button>
              </div>
              {!hideLocalRangeControls && syncedRange && !followHeatmap && (
                <button
                  type="button"
                  onClick={() => setFollowHeatmap(true)}
                  className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent)] hover:brightness-110"
                  title="同步效能分析页热力图时间区间"
                >
                  <Link2 className="h-3 w-3" />
                  同步热力图（{syncedRange.label}）
                </button>
              )}
              {!hideLocalRangeControls && followHeatmap && syncedRange && (
                <span className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent)]">
                  <Link2 className="h-3 w-3" />
                  联动热力图 · {syncedRange.label}
                  <button
                    type="button"
                    onClick={() => setFollowHeatmap(false)}
                    className="ml-0.5 rounded-full p-0.5 hover:bg-black/10 dark:hover:bg-white/10"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </span>
              )}
              {hideLocalRangeControls &&
                archivedAutoAll &&
                target === "projects" &&
                projectLens === "archived" && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-sky-500/35 bg-sky-500/12 px-2 py-0.5 text-[10.5px] font-medium text-sky-700 dark:text-sky-300">
                    归档榜默认全历史
                    <button
                      type="button"
                      onClick={() => setArchivedAutoAll(false)}
                      title="改为按顶栏时间窗筛选归档项目"
                      className="ml-0.5 inline-flex items-center gap-0.5 rounded-full px-1 text-[10px] underline hover:bg-black/10 dark:hover:bg-white/10"
                    >
                      按顶栏区间
                    </button>
                  </span>
                )}
            </div>
            <p className="mt-1 text-xs text-[var(--text-muted)]">
              纯本地确定性评分（0 额外 Token · 点击任意行展开逐项算分公式）
              {snapshot && (
                <span className="ml-2 font-mono text-[11px] text-[var(--text-secondary)]">
                  · {snapshot.isAllTime ? `全部历史 ~ ${snapshot.endDate}` : `${snapshot.startDate} ~ ${snapshot.endDate}`}
                  {" · "}
                  {snapshot.summary.totalProjects} 项目（含 {snapshot.summary.archivedProjects} 归档）
                  {" · "}
                  {snapshot.summary.totalSessionsInRange} 会话（含 {snapshot.summary.archivedSessionsInRange} 归档）
                </span>
              )}
            </p>
          </div>

          {/* Right Time Range + Export Controls */}
          <div className="flex flex-wrap items-center gap-2">
            {!hideLocalRangeControls && (
            <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
              {RANGE_PRESETS.map((opt) => {
                const active = !followHeatmap && preset === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    data-testid={`rankings-range-${opt.key}`}
                    onClick={() => {
                      setFollowHeatmap(false);
                      setPreset(opt.key);
                      if (opt.key === "custom") {
                        if (isIsoDate(activeRange.startDate) && isIsoDate(activeRange.endDate)) {
                          setCustomStart(activeRange.startDate);
                          setCustomEnd(activeRange.endDate);
                        }
                      }
                    }}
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

            {!hideLocalRangeControls && !followHeatmap && preset === "custom" && (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => shiftCustomRange(-1)}
                  className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <ChevronLeft className="h-3 w-3" />
                </button>
                <input
                  type="date"
                  value={customStart}
                  min="2020-01-01"
                  max={customEnd}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (isIsoDate(v) && v <= customEnd) setCustomStart(v);
                  }}
                  className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]"
                />
                <span className="text-[10px] text-[var(--text-muted)]">至</span>
                <input
                  type="date"
                  value={customEnd}
                  min={customStart}
                  max={todayIso()}
                  onChange={(e) => {
                    const v = e.target.value > todayIso() ? todayIso() : e.target.value;
                    if (isIsoDate(v) && v >= customStart) setCustomEnd(v);
                  }}
                  className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]"
                />
                <button
                  type="button"
                  disabled={customEnd >= todayIso()}
                  onClick={() => shiftCustomRange(1)}
                  className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] disabled:opacity-40"
                >
                  <ChevronRight className="h-3 w-3" />
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={() => void handleCopyMarkdown()}
              disabled={!snapshot}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)] disabled:opacity-50"
            >
              <Copy className="h-3.5 w-3.5" />
              复制 MD
            </button>
            {!hideLocalRangeControls && (
              <button
                type="button"
                disabled={loading}
                onClick={() => {
                  invalidateRankingsSnapshotCache();
                  void loadSnapshot(true);
                }}
                title="重新计算榜单"
                className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              </button>
            )}
          </div>
        </div>

        {/* Lens Selector */}
        {target === "projects" ? (
          <div className="mt-4 space-y-2 border-t border-[var(--border-hairline)] pt-3.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-600 dark:text-amber-400">
                <Sparkles className="h-3 w-3" />
                战略资产
              </span>
              {strategicLenses.map((l) => {
                const active = projectLens === l.id;
                return (
                  <button
                    key={l.id}
                    type="button"
                    data-testid={`project-lens-${l.id}`}
                    onClick={() => handleSelectProjectLens(l.id)}
                    className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                      active
                        ? "border-amber-500/45 bg-amber-500/15 text-amber-700 dark:text-amber-300"
                        : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {l.label}
                    {l.id === "potential" && snapshot && (
                      <span className="ml-1 font-mono text-[10px] opacity-75">
                        {snapshot.summary.potentialCandidates}
                      </span>
                    )}
                    {l.id === "archived" && snapshot && (
                      <span className="ml-1 font-mono text-[10px] opacity-75">
                        {snapshot.summary.archivedProjects}
                      </span>
                    )}
                  </button>
                );
              })}

              <span className="mx-1 h-4 w-px bg-[var(--border-hairline)]" />

              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--accent)]">
                <TrendingUp className="h-3 w-3" />
                效能工程
              </span>
              {engineeringLenses.map((l) => {
                const active = projectLens === l.id;
                return (
                  <button
                    key={l.id}
                    type="button"
                    data-testid={`project-lens-${l.id}`}
                    onClick={() => handleSelectProjectLens(l.id)}
                    className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                      active
                        ? l.isRisk
                          ? "border-rose-500/45 bg-rose-500/15 text-rose-700 dark:text-rose-300"
                          : "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                        : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {l.label}
                    {l.id === "risk" && snapshot && snapshot.summary.highRiskProjects > 0 && (
                      <span className="ml-1 font-mono text-[10px] text-rose-500">
                        {snapshot.summary.highRiskProjects}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--text-muted)]">
              <span>{activeProjectMeta.description}</span>
              <div className="flex flex-wrap items-center gap-2">
                {projectLens === "archived" ? (
                  <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)]">
                    <input
                      type="checkbox"
                      checked={includeMaintainedInArchived}
                      onChange={(e) =>
                        setIncludeMaintainedInArchived(e.target.checked)
                      }
                      className="accent-[var(--accent)]"
                    />
                    同时含维护中项目
                  </label>
                ) : (
                  projectLens !== "potential" && (
                    <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
                      {(
                        [
                          ["exclude", "不含归档"],
                          ["include", "含归档"],
                          ["only", "仅归档"],
                        ] as const
                      ).map(([mode, label]) => (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => setArchiveModeOverride(mode)}
                          className={`rounded-md px-2 py-0.5 font-medium transition ${
                            effectiveArchiveMode === mode
                              ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                              : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  )
                )}

                {availableGroups.length > 0 && (
                  <select
                    aria-label="按分组筛选"
                    value={groupFilter}
                    onChange={(e) => setGroupFilter(e.target.value)}
                    className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)]"
                  >
                    <option value="all">全部分组</option>
                    {availableGroups.map((g) => (
                      <option key={g} value={g}>
                        {g}
                      </option>
                    ))}
                    <option value="__ungrouped__">未分组</option>
                  </select>
                )}

                <label className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)]">
                  <input
                    type="checkbox"
                    checked={excludeSandbox}
                    onChange={(e) => setExcludeSandbox(e.target.checked)}
                    className="accent-[var(--accent)]"
                  />
                  排除沙盒/实验
                </label>

                <button
                  type="button"
                  onClick={toggleQuadrants}
                  title="展开或收起战略四象限鸟瞰卡"
                  className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition ${
                    showQuadrants
                      ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                      : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <LayoutGrid className="h-3 w-3" />
                  四象限
                </button>

                <div className="relative">
                  <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]" />
                  <input
                    type="text"
                    data-search-input="true"
                    value={projectSearch}
                    onChange={(e) => setProjectSearch(e.target.value)}
                    placeholder="筛选项目名 / 分组 / 焦点..."
                    className="w-44 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1 pr-6 pl-6.5 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)]"
                  />
                  {projectSearch && (
                    <button
                      type="button"
                      onClick={() => setProjectSearch("")}
                      aria-label="清空搜索"
                      className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        ) : target === "groups" ? (
          <div className="mt-4 space-y-2 border-t border-[var(--border-hairline)] pt-3.5">
            <div className="flex flex-wrap items-center gap-2">
              {GROUP_LENSES.map((l) => {
                const active = groupLens === l.id;
                return (
                  <button
                    key={l.id}
                    type="button"
                    data-testid={`group-lens-${l.id}`}
                    onClick={() => setGroupLens(l.id)}
                    className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                      active
                        ? "border-violet-500/45 bg-violet-500/15 text-violet-700 dark:text-violet-300"
                        : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {l.label}
                  </button>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--text-muted)]">
              <span>{activeGroupMeta.description}</span>
              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
                  {(
                    [
                      ["exclude", "不含归档"],
                      ["include", "含归档"],
                      ["only", "仅归档"],
                    ] as const
                  ).map(([mode, label]) => {
                    const effMode =
                      archiveModeOverride ??
                      (activeRange.isAllTime ? "include" : "exclude");
                    return (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => setArchiveModeOverride(mode)}
                        className={`rounded-md px-2 py-0.5 font-medium transition ${
                          effMode === mode
                            ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                            : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
                <label className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)]">
                  <input
                    type="checkbox"
                    checked={excludeSandbox}
                    onChange={(e) => setExcludeSandbox(e.target.checked)}
                    className="accent-[var(--accent)]"
                  />
                  排除沙盒/实验
                </label>
                <div className="relative">
                  <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]" />
                  <input
                    type="text"
                    data-search-input="true"
                    value={projectSearch}
                    onChange={(e) => setProjectSearch(e.target.value)}
                    placeholder="搜赛道或项目名..."
                    className="w-40 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1 pr-6 pl-6.5 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)]"
                  />
                  {projectSearch && (
                    <button
                      type="button"
                      onClick={() => setProjectSearch("")}
                      aria-label="清空搜索"
                      className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className="mt-4 space-y-2 border-t border-[var(--border-hairline)] pt-3.5">
            <div className="flex flex-wrap items-center gap-2">
              {SESSION_LENSES.map((l) => {
                const active = sessionLens === l.id;
                return (
                  <button
                    key={l.id}
                    type="button"
                    data-testid={`session-lens-${l.id}`}
                    onClick={() => {
                      setSessionLens(l.id);
                      setExpandedId(null);
                    }}
                    className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                      active
                        ? l.isRisk
                          ? "border-rose-500/45 bg-rose-500/15 text-rose-700 dark:text-rose-300"
                          : "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                        : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {l.label}
                  </button>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--text-muted)]">
              <span>{activeSessionMeta.description}</span>
              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
                  {(
                    [
                      ["all", "全部引擎"],
                      ["claude", "Claude"],
                      ["codex", "Codex"],
                      ["t3", "T3"],
                      ["agy", "AGY"],
                    ] as const
                  ).map(([eng, label]) => (
                    <button
                      key={eng}
                      type="button"
                      onClick={() => setSessionEngine(eng)}
                      className={`rounded-md px-2 py-0.5 font-medium transition ${
                        sessionEngine === eng
                          ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
                  {(
                    [
                      ["all", "全状态"],
                      ["active", "活跃"],
                      ["archived", "仅已归档"],
                    ] as const
                  ).map(([st, label]) => (
                    <button
                      key={st}
                      type="button"
                      onClick={() => setSessionArchiveFilter(st)}
                      className={`rounded-md px-2 py-0.5 font-medium transition ${
                        sessionArchiveFilter === st
                          ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <label className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)]">
                  <input
                    type="checkbox"
                    checked={onlyGems}
                    onChange={(e) => setOnlyGems(e.target.checked)}
                    className="accent-amber-500"
                  />
                  仅看精华
                </label>

                <label className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)]">
                  <input
                    type="checkbox"
                    checked={hideUnassigned}
                    onChange={(e) => setHideUnassigned(e.target.checked)}
                    className="accent-[var(--accent)]"
                  />
                  隐藏未归属
                </label>

                <select
                  value={sessionLimit}
                  onChange={(e) => setSessionLimit(Number(e.target.value))}
                  aria-label="展示条数"
                  className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)]"
                >
                  <option value={20}>Top 20</option>
                  <option value={50}>Top 50</option>
                  <option value={100}>Top 100</option>
                </select>

                <div className="relative">
                  <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]" />
                  <input
                    type="text"
                    data-search-input="true"
                    value={sessionSearch}
                    onChange={(e) => setSessionSearch(e.target.value)}
                    placeholder="搜会话标题 / 项目..."
                    className="w-40 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1 pr-6 pl-6.5 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)]"
                  />
                  {sessionSearch && (
                    <button
                      type="button"
                      onClick={() => setSessionSearch("")}
                      aria-label="清空搜索"
                      className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Portfolio 4-Quadrant Overview: compact 1-row summary capsule by default so Row #1 sits above the fold */}
      {target === "projects" && quadrants && !showQuadrants && (
        <div
          data-testid="rankings-quadrants-compact"
          className="pm-card flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-hairline)] px-3.5 py-2 text-xs"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => handleSelectProjectLens("value")}
              className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/8 px-2.5 py-0.5 text-[11px] font-medium text-amber-700 transition hover:bg-amber-500/15 dark:text-amber-300"
            >
              核心明星 <span className="font-mono font-semibold">{quadrants.stars.length}</span>
            </button>
            <button
              type="button"
              onClick={() => handleSelectProjectLens("potential")}
              className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/8 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700 transition hover:bg-emerald-500/15 dark:text-emerald-300"
            >
              潜力遗珠 <span className="font-mono font-semibold">{quadrants.potentials.length}</span>
            </button>
            <button
              type="button"
              onClick={() => handleSelectProjectLens("risk")}
              className="inline-flex items-center gap-1 rounded-full border border-rose-500/30 bg-rose-500/8 px-2.5 py-0.5 text-[11px] font-medium text-rose-700 transition hover:bg-rose-500/15 dark:text-rose-300"
            >
              重点盯防 <span className="font-mono font-semibold">{quadrants.watch.length}</span>
            </button>
            <button
              type="button"
              onClick={() => handleSelectProjectLens("archived")}
              className="inline-flex items-center gap-1 rounded-full border border-sky-500/30 bg-sky-500/8 px-2.5 py-0.5 text-[11px] font-medium text-sky-700 transition hover:bg-sky-500/15 dark:text-sky-300"
            >
              功成归档 <span className="font-mono font-semibold">{quadrants.archivedWins.length}</span>
            </button>
          </div>
          <button
            type="button"
            onClick={toggleQuadrants}
            className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            展开四象限卡片
            <ChevronDown className="h-3 w-3" />
          </button>
        </div>
      )}

      {target === "projects" && showQuadrants && quadrants && (
        <div
          data-testid="rankings-quadrants"
          className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4"
        >
          {(
            [
              {
                key: "stars",
                title: "核心明星",
                badge: `${quadrants.stars.length}`,
                accent: "text-amber-600 dark:text-amber-400",
                border: "border-amber-500/30 bg-amber-500/5",
                items: quadrants.stars.slice(0, 3),
                scoreOf: (p: ProjectRankRecord) => `${p.value.grade} ${p.value.score}`,
                onClick: () => handleSelectProjectLens("value"),
              },
              {
                key: "potentials",
                title: "潜力遗珠",
                badge: `${quadrants.potentials.length}`,
                accent: "text-emerald-600 dark:text-emerald-400",
                border: "border-emerald-500/30 bg-emerald-500/5",
                items: quadrants.potentials.slice(0, 3),
                scoreOf: (p: ProjectRankRecord) => `${p.potential.grade} ${p.potential.score}`,
                onClick: () => handleSelectProjectLens("potential"),
              },
              {
                key: "watch",
                title: "重点盯防",
                badge: `${quadrants.watch.length}`,
                accent: "text-rose-600 dark:text-rose-400",
                border: "border-rose-500/30 bg-rose-500/5",
                items: quadrants.watch.slice(0, 3),
                scoreOf: (p: ProjectRankRecord) => `风险 ${p.risk.score}`,
                onClick: () => handleSelectProjectLens("risk"),
              },
              {
                key: "archived",
                title: "功成归档",
                badge: `${quadrants.archivedWins.length}`,
                accent: "text-sky-600 dark:text-sky-400",
                border: "border-sky-500/30 bg-sky-500/5",
                items: quadrants.archivedWins.slice(0, 3),
                scoreOf: (p: ProjectRankRecord) => `${p.archivedRetro.grade} ${p.archivedRetro.score}`,
                onClick: () => handleSelectProjectLens("archived"),
              },
            ] as const
          ).map((q) => (
            <button
              key={q.key}
              type="button"
              onClick={q.onClick}
              className={`pm-card flex flex-col gap-1.5 rounded-xl border p-3.5 text-left transition hover:brightness-105 ${q.border}`}
            >
              <div className="flex items-center justify-between">
                <span className={`text-xs font-semibold ${q.accent}`}>
                  {q.title}
                </span>
                <span className="rounded-full bg-[var(--surface-panel)] px-2 py-0.2 font-mono text-[10.5px] font-semibold text-[var(--text-secondary)]">
                  {q.badge}
                </span>
              </div>
              {q.items.length === 0 ? (
                <div className="text-[11px] text-[var(--text-muted)]">暂无</div>
              ) : (
                <div className="space-y-0.5 text-[11px]">
                  {q.items.map((p) => (
                    <div
                      key={p.projectId}
                      className="flex items-center justify-between gap-2"
                    >
                      <span className="truncate text-[var(--text-primary)]">
                        {p.projectName}
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                        {q.scoreOf(p)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </button>
          ))}
        </div>
      )}

      {/* 100% Burn Attribution Strip (Projects view) */}
      {target === "projects" &&
        snapshot &&
        snapshot.summary.totalTokensInRange > 0 && (
          <div
            data-testid="rankings-burn-attribution"
            className="pm-card rounded-xl border border-[var(--border-hairline)] px-4 py-3 text-xs"
          >
            {(() => {
              const total = snapshot.summary.totalTokensInRange;
              const act = snapshot.summary.activeProjectsTokens ?? 0;
              const arch = snapshot.summary.archivedProjectsTokens ?? 0;
              const unas = snapshot.summary.unassignedTokens ?? 0;
              const actPct = (act * 100) / total;
              const archPct = (arch * 100) / total;
              const unasPct = (unas * 100) / total;
              const buckets = snapshot.summary.unassignedBuckets ?? [];
              return (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-[var(--text-primary)]">
                      区间 100% 算力去向（总计 {formatTokenCount(total)} · C:{" "}
                      {formatTokenCount(snapshot.summary.totalClaudeTokens)} / X:{" "}
                      {formatTokenCount(snapshot.summary.totalCodexTokens)} / AGY:{" "}
                      {formatTokenCount(snapshot.summary.totalAgyTokens ?? 0)}）
                    </span>
                    <div className="flex flex-wrap items-center gap-3 font-mono text-[11px]">
                      <button
                        type="button"
                        onClick={() => {
                          if (projectLens === "archived") handleSelectProjectLens("burn");
                          setArchiveModeOverride("exclude");
                        }}
                        className="inline-flex items-center gap-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        <span className="h-2 w-2 rounded-full bg-violet-500" />
                        活跃项目 {formatTokenCount(act)} ({actPct.toFixed(1)}%)
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (projectLens === "potential") {
                            handleSelectProjectLens("archived");
                          } else if (projectLens !== "archived") {
                            setArchiveModeOverride("only");
                          }
                        }}
                        className="inline-flex items-center gap-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        <span className="h-2 w-2 rounded-full bg-sky-500" />
                        已归档 {formatTokenCount(arch)} ({archPct.toFixed(1)}%)
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowUnassignedDrawer((v) => !v)}
                        className="inline-flex items-center gap-1.5 text-amber-600 hover:underline dark:text-amber-400"
                      >
                        <span className="h-2 w-2 rounded-full bg-amber-500" />
                        未纳管目录 {formatTokenCount(unas)} ({unasPct.toFixed(1)}%)
                        {buckets.length > 0 &&
                          (showUnassignedDrawer ? " ▴" : " ▾")}
                      </button>
                    </div>
                  </div>
                  <div className="flex h-2 overflow-hidden rounded-full bg-[var(--surface-base)]">
                    {actPct > 0 && (
                      <div
                        className="bg-violet-500"
                        style={{ width: `${actPct}%` }}
                        title={`活跃项目 ${actPct.toFixed(1)}%`}
                      />
                    )}
                    {archPct > 0 && (
                      <div
                        className="bg-sky-500"
                        style={{ width: `${archPct}%` }}
                        title={`已归档项目 ${archPct.toFixed(1)}%`}
                      />
                    )}
                    {unasPct > 0 && (
                      <div
                        className="bg-amber-500"
                        style={{ width: `${unasPct}%` }}
                        title={`未纳管目录 ${unasPct.toFixed(1)}%`}
                      />
                    )}
                  </div>
                  {showUnassignedDrawer && buckets.length > 0 && (
                    <div className="mt-2 space-y-1.5 border-t border-[var(--border-hairline)] pt-2">
                      <div className="text-[11px] text-[var(--text-muted)]">
                        以下本地目录在区间内产生了算力消耗，但尚未纳入项目管理器（可一键纳管）：
                      </div>
                      <div className="grid grid-cols-1 gap-1.5 md:grid-cols-2">
                        {buckets.map((b) => (
                          <div
                            key={b.cwd ?? b.folderName}
                            className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-[11px]"
                          >
                            <div className="min-w-0">
                              <div className="truncate font-medium text-[var(--text-primary)]">
                                {b.folderName}
                              </div>
                              <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                                {formatTokenCount(b.totalTokens)} · {b.sessionCount} 会话
                                {b.cwd ? ` · ${b.cwd}` : ""}
                              </div>
                            </div>
                            {b.cwd && (
                              <button
                                type="button"
                                disabled={busyActionId === b.cwd}
                                onClick={() =>
                                  void handleAdoptUnassignedDir(
                                    b.cwd!,
                                    b.folderName
                                  )
                                }
                                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--accent)] hover:brightness-110 disabled:opacity-50"
                              >
                                <FolderPlus className="h-3 w-3" />
                                纳管
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              );
            })()}
          </div>
        )}

      {/* Category Track Board (Groups view) */}
      {target === "groups" && (
        <div data-testid="rankings-groups-view" className="space-y-4">
          {/* Top Macro Track Distribution Bar */}
          {groupRows.length > 0 && (
            <div className="pm-card rounded-2xl border border-[var(--border-hairline)] p-4 text-xs">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-[var(--text-primary)]">
                  各业务赛道算力占比（共 {groupRows.length} 条赛道 · 覆盖{" "}
                  {groupRows.reduce((acc, g) => acc + g.projectCount, 0)} 个项目）
                </span>
                <span className="font-mono text-[11px] text-[var(--text-muted)]">
                  合计{" "}
                  {formatTokenCount(
                    groupRows.reduce((acc, g) => acc + g.totalTokens, 0)
                  )}{" "}
                  ·{" "}
                  {groupRows.reduce((acc, g) => acc + g.totalSessions, 0)} 会话
                </span>
              </div>
              <div className="flex h-3 overflow-hidden rounded-full bg-[var(--surface-base)]">
                {groupRows.map((g, i) =>
                  g.burnSharePct > 0 ? (
                    <button
                      key={g.groupKey}
                      type="button"
                      onClick={() => handleDrillIntoGroup(g.groupKey)}
                      className={`${TRACK_COLORS[i % TRACK_COLORS.length]} h-full transition hover:brightness-110`}
                      style={{ width: `${Math.max(1.5, g.burnSharePct)}%` }}
                      title={`${g.groupLabel}: ${formatTokenCount(g.totalTokens)} (${g.burnSharePct.toFixed(1)}%) — 点击查看该赛道全部项目`}
                    />
                  ) : null
                )}
              </div>
              <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 font-mono text-[11px]">
                {groupRows.map((g, i) => (
                  <button
                    key={g.groupKey}
                    type="button"
                    onClick={() => handleDrillIntoGroup(g.groupKey)}
                    className="inline-flex items-center gap-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    <span
                      className={`h-2.5 w-2.5 rounded-full ${TRACK_COLORS[i % TRACK_COLORS.length]}`}
                    />
                    <span className="font-sans font-medium">{g.groupLabel}</span>
                    <span className="text-[var(--text-muted)]">
                      {g.burnSharePct.toFixed(1)}%
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Track Cards Grid */}
          {loading && !snapshot ? (
            <div className="pm-card rounded-2xl border border-[var(--border-hairline)] py-16 text-center text-xs text-[var(--text-muted)]">
              正在按项目分组聚合各赛道指标与冠军…
            </div>
          ) : groupRows.length === 0 ? (
            <div className="pm-card rounded-2xl border border-[var(--border-hairline)] py-14 text-center text-xs text-[var(--text-muted)]">
              当前筛选条件下暂无匹配赛道
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {groupRows.map((g, idx) => (
                <GroupTrackCard
                  key={g.groupKey}
                  rank={idx + 1}
                  colorCls={TRACK_COLORS[idx % TRACK_COLORS.length]}
                  group={g}
                  lens={groupLens}
                  onDrillGroup={() => handleDrillIntoGroup(g.groupKey)}
                  onInspectProject={onInspectProject}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* Main Ranking Table Card (Projects & Sessions views) */}
      {target !== "groups" && (
      <div className="pm-card overflow-hidden rounded-2xl border border-[var(--border-hairline)]">
        {loading && !snapshot ? (
          <div className="py-16 text-center text-xs text-[var(--text-muted)]">
            正在汇总多引擎会话、Git 提交、工程健康与历史归档指标…
          </div>
        ) : target === "projects" ? (
          projectRows.length === 0 ? (
            <div className="py-14 text-center text-xs text-[var(--text-muted)]">
              当前口径与筛选条件下暂无项目记录
              {projectLens === "archived" && !activeRange.isAllTime && (
                <button
                  type="button"
                  onClick={() => {
                    if (hideLocalRangeControls) {
                      setArchivedAutoAll(true);
                    } else {
                      setFollowHeatmap(false);
                      setPreset("all");
                    }
                  }}
                  className="ml-2 font-semibold text-[var(--accent)] underline"
                >
                  切到全部历史
                </button>
              )}
            </div>
          ) : (
            <div className="divide-y divide-[var(--border-hairline)]">
              {projectRows.map((p, idx) => (
                <ProjectRankRow
                  key={p.projectId}
                  rank={idx + 1}
                  project={p}
                  lens={projectLens}
                  isRisk={Boolean(activeProjectMeta.isRisk)}
                  expanded={expandedId === p.projectId}
                  updatingTier={updatingTierId === p.projectId}
                  busyAction={busyActionId === p.projectId}
                  onToggleExpand={() =>
                    setExpandedId((cur) =>
                      cur === p.projectId ? null : p.projectId
                    )
                  }
                  onInspectProject={onInspectProject}
                  onSetValueTier={handleSetValueTier}
                  onPromotePotential={() => void handlePromotePotentialProject(p)}
                  onFixRisk={() => handleFixRiskProject(p)}
                  onResumeSession={(s) => handleResumeSession(s, p.projectId)}
                />
              ))}
            </div>
          )
        ) : sessionRows.length === 0 ? (
          <div className="py-14 text-center text-xs text-[var(--text-muted)]">
            当前区间与筛选条件下暂无会话记录
          </div>
        ) : (
          <div className="divide-y divide-[var(--border-hairline)]">
            {sessionRows.map((s, idx) => (
              <SessionRankRow
                key={s.id}
                rank={idx + 1}
                session={s}
                lens={sessionLens}
                expanded={expandedId === s.id}
                busyAction={busyActionId === s.id}
                onToggleExpand={() =>
                  setExpandedId((cur) => (cur === s.id ? null : s.id))
                }
                onInspectProject={onInspectProject}
                onArchiveT3={() => void handleArchiveT3Session(s)}
                onResume={() => void handleResumeSession(s, s.projectId)}
              />
            ))}
          </div>
        )}
      </div>
      )}
    </div>
  );
}

function GroupTrackCard({
  rank,
  colorCls,
  group: g,
  lens,
  onDrillGroup,
  onInspectProject,
}: {
  rank: number;
  colorCls: string;
  group: GroupRankRecord;
  lens: GroupRankingLens;
  onDrillGroup: () => void;
  onInspectProject?: (id: string) => void;
}) {
  return (
    <div className="pm-card flex flex-col justify-between gap-3 rounded-2xl border border-[var(--border-hairline)] p-4 text-xs transition hover:border-[var(--accent-border)]/70">
      <div className="space-y-2.5">
        {/* Card Header */}
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="font-mono text-xs font-bold text-[var(--text-muted)]">
                #{String(rank).padStart(2, "0")}
              </span>
              <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${colorCls}`} />
              <h3 className="truncate text-sm font-semibold text-[var(--text-primary)]">
                {g.groupLabel}
              </h3>
              <span className="rounded-full border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.2 font-mono text-[10.5px] text-[var(--text-secondary)]">
                {g.projectCount} 个项目
              </span>
            </div>
            {/* Stage distribution strip */}
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
              {g.activeCount > 0 && <span>开发中 {g.activeCount}</span>}
              {g.maintainedCount > 0 && <span>· 维护中 {g.maintainedCount}</span>}
              {g.pausedCount > 0 && <span>· 暂停 {g.pausedCount}</span>}
              {g.archivedCount > 0 && <span>· 已归档 {g.archivedCount}</span>}
              {g.otherCount > 0 && <span>· 构思/待整理 {g.otherCount}</span>}
            </div>
          </div>

          {/* Primary Headline Metric */}
          <div className="shrink-0 text-right font-mono">
            {lens === "burn" && (
              <>
                <div className="text-sm font-bold text-[var(--text-primary)]">
                  {formatTokenCount(g.totalTokens)}
                </div>
                <div className="flex items-center justify-end gap-1 text-[10.5px] text-[var(--text-muted)]">
                  <span>占 {g.burnSharePct.toFixed(1)}%</span>
                  {g.tokenDeltaPct != null && Math.abs(g.tokenDeltaPct) >= 5 && (
                    <span
                      className={
                        g.tokenDeltaPct > 0
                          ? "font-semibold text-rose-500"
                          : "font-semibold text-emerald-500"
                      }
                    >
                      {g.tokenDeltaPct > 0
                        ? `↑${Math.round(g.tokenDeltaPct)}%`
                        : `↓${Math.round(Math.abs(g.tokenDeltaPct))}%`}
                    </span>
                  )}
                </div>
              </>
            )}
            {lens === "roi" && (
              <>
                <div className="text-sm font-bold text-[var(--text-primary)]">
                  均 ROI {g.avgRoiScore}
                </div>
                <div className="text-[10.5px] text-[var(--text-muted)]">
                  {g.totalCommits} 提交 · {g.totalCompletedChanges} 待改
                </div>
              </>
            )}
            {lens === "value" && (
              <>
                <div className="text-sm font-bold text-[var(--text-primary)]">
                  均价值 {g.avgValueScore}
                </div>
                <div className="text-[10.5px] text-[var(--text-muted)]">
                  A/S 主力 {g.highValueCount} 个
                </div>
              </>
            )}
            {lens === "health" && (
              <>
                <div className="text-sm font-bold text-[var(--text-primary)]">
                  均工程 {g.avgHealthScore}
                </div>
                <div className="text-[10.5px] text-[var(--text-muted)]">
                  中高风险 {g.highRiskCount} 个
                </div>
              </>
            )}
          </div>
        </div>

        {/* Secondary KPI Chips */}
        <div className="grid grid-cols-4 gap-1.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)]/60 p-2 text-center font-mono text-[10.5px]">
          <div>
            <div className="text-[9.5px] text-[var(--text-muted)]">算力</div>
            <div className="font-semibold text-[var(--text-primary)]">
              {formatTokenCount(g.totalTokens)}
            </div>
          </div>
          <div>
            <div className="text-[9.5px] text-[var(--text-muted)]">会话</div>
            <div className="font-semibold text-[var(--text-primary)]">
              {g.totalSessions}
            </div>
          </div>
          <div>
            <div className="text-[9.5px] text-[var(--text-muted)]">均价值</div>
            <div className="font-semibold text-[var(--text-primary)]">
              {g.avgValueScore}
            </div>
          </div>
          <div>
            <div className="text-[9.5px] text-[var(--text-muted)]">均ROI</div>
            <div className="font-semibold text-[var(--text-primary)]">
              {g.avgRoiScore}
            </div>
          </div>
        </div>

        {/* In-Track Top 3 Champions */}
        <div className="space-y-1">
          <div className="text-[10.5px] font-medium text-[var(--text-muted)]">
            本赛道 Top {g.champions.length} 冠军
          </div>
          <div className="divide-y divide-[var(--border-hairline)] rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
            {g.champions.map((c, ci) => (
              <div
                key={c.projectId}
                className="flex items-center justify-between gap-2 px-2.5 py-1.5"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <span
                    className={`w-4 shrink-0 font-mono text-[10.5px] font-bold ${
                      ci === 0
                        ? "text-amber-500"
                        : ci === 1
                        ? "text-slate-400"
                        : "text-amber-700 dark:text-amber-600"
                    }`}
                  >
                    {ci + 1}
                  </span>
                  <button
                    type="button"
                    onClick={() => onInspectProject?.(c.projectId)}
                    className="truncate text-left font-medium text-[var(--text-primary)] hover:text-[var(--accent)]"
                  >
                    {c.projectName}
                  </button>
                  <span className="shrink-0 rounded border border-[var(--border-hairline)] px-1 text-[9.5px] text-[var(--text-muted)]">
                    {STAGE_LABEL[c.stage] ?? c.stage}
                  </span>
                </div>
                <span className="shrink-0 font-mono text-[10.5px] text-[var(--text-secondary)]">
                  {c.metricLabel}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Footer Drilldown CTA */}
      <div className="flex justify-end border-t border-[var(--border-hairline)] pt-2">
        <button
          type="button"
          onClick={onDrillGroup}
          className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--accent)] transition hover:brightness-110"
        >
          进入「{g.groupLabel}」全部 {g.projectCount} 个项目
          <ArrowUpRight className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
}

function ProjectRankRow({
  rank,
  project: p,
  lens,
  isRisk,
  expanded,
  updatingTier,
  busyAction,
  onToggleExpand,
  onInspectProject,
  onSetValueTier,
  onPromotePotential,
  onFixRisk,
  onResumeSession,
}: {
  rank: number;
  project: ProjectRankRecord;
  lens: ProjectRankingLens;
  isRisk: boolean;
  expanded: boolean;
  updatingTier: boolean;
  busyAction: boolean;
  onToggleExpand: () => void;
  onInspectProject?: (id: string) => void;
  onSetValueTier: (projectId: string, tier: ProjectValueTier | null) => void;
  onPromotePotential: () => void;
  onFixRisk: () => void;
  onResumeSession: (s: SessionDrilldownItem) => void;
}) {
  const ls: LensScore | null = getProjectLensScore(p, lens);
  const deltaBadge =
    lens === "burn" || lens === "roi" ? formatTokenDeltaBadge(p) : null;
  const rankAccent =
    rank === 1
      ? "text-amber-500 font-bold"
      : rank === 2
      ? "text-slate-400 font-bold"
      : rank === 3
      ? "text-amber-700 dark:text-amber-600 font-bold"
      : "text-[var(--text-muted)]";

  return (
    <div className="transition hover:bg-[var(--surface-subtle)]/35">
      <div
        role="button"
        tabIndex={0}
        onClick={onToggleExpand}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onToggleExpand();
          }
        }}
        className="flex cursor-pointer flex-wrap items-center gap-3 px-4 py-3 text-xs"
      >
        <span className={`w-6 shrink-0 font-mono text-xs ${rankAccent}`}>
          {String(rank).padStart(2, "0")}
        </span>

        {/* Grade / Burn Rank Pill */}
        {ls ? (
          <div className="flex w-20 shrink-0 items-center gap-1.5">
            <span
              className={`inline-flex min-w-[2.2rem] items-center justify-center rounded-md border px-1.5 py-0.5 font-mono text-[11px] font-bold ${gradeBadgeClass(
                ls.grade,
                isRisk
              )}`}
            >
              {ls.grade}
            </span>
            <span className="font-mono text-sm font-bold text-[var(--text-primary)]">
              {ls.score}
            </span>
          </div>
        ) : (
          <div className="w-24 shrink-0 font-mono">
            <div className="text-sm font-bold text-[var(--text-primary)]">
              {formatTokenCount(p.periodTokens)}
            </div>
            <div className="text-[10px] text-[var(--text-muted)]">
              占比 {p.burnSharePct.toFixed(1)}%
            </div>
          </div>
        )}

        {/* Project Name + Badges */}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate font-semibold text-[var(--text-primary)]">
              {p.projectName}
            </span>
            <span className="rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.2 text-[10px] text-[var(--text-muted)]">
              {STAGE_LABEL[p.stage] ?? p.stage}
            </span>
            {p.effectiveKind === "general" && (
              <span className="rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.2 text-[10px] text-sky-700 dark:text-sky-300">
                通用口径
              </span>
            )}
            {p.isMissing && (
              <span className="rounded border border-zinc-500/35 bg-zinc-500/12 px-1.5 py-0.2 text-[10px] text-zinc-600 dark:text-zinc-300">
                目录已离线
              </span>
            )}
            {p.hasCompanionCli && (
              <span className="rounded border border-violet-500/30 bg-violet-500/10 px-1.5 py-0.2 font-mono text-[10px] text-violet-700 dark:text-violet-300">
                CLI:{p.companionCliCommand}
              </span>
            )}
            {ls && (
              <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                · {ls.verdict}
              </span>
            )}
            {lens === "roi" && p.tokenCoverageIncomplete && (
              <span className="rounded border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.2 text-[10px] text-amber-700 dark:text-amber-300">
                部分引擎无 Token · 仅供参考
              </span>
            )}
            {deltaBadge && (
              <span
                title="相对上一等长周期的 Token 环比变化"
                className={`rounded border px-1.5 py-0.2 font-mono text-[10px] font-semibold ${
                  deltaBadge.tone === "up"
                    ? "border-rose-500/30 bg-rose-500/10 text-rose-600 dark:text-rose-300"
                    : deltaBadge.tone === "down"
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-300"
                    : deltaBadge.tone === "new"
                    ? "border-violet-500/35 bg-violet-500/12 text-violet-600 dark:text-violet-300"
                    : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)]"
                }`}
              >
                {deltaBadge.label}
              </span>
            )}
          </div>

          {/* Subtitle metrics tailored to lens */}
          <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
            {lens === "value" && (
              <>
                <span>累计完成 {p.lifetimeDoneChanges}</span>
                <span>· 提交 {p.totalCommits}</span>
                <span>· 进度 {p.lifetimeProgress}</span>
                <span>· 产物 {p.releaseArtifactCount}</span>
              </>
            )}
            {lens === "potential" && (
              <>
                <span>启动信号 {p.potentialSignals}/5</span>
                <span>· 高优待改 {p.highPriorityOpen}</span>
                <span>· 未完待改 {p.lifetimeOpenChanges + p.lifetimeInProgressChanges}</span>
                {p.idleDays != null && <span>· 闲置 {p.idleDays} 天</span>}
                {p.currentFocus && (
                  <span className="truncate font-sans text-[var(--text-secondary)]">
                    · 焦点：{p.currentFocus}
                  </span>
                )}
              </>
            )}
            {lens === "archived" && (
              <>
                <span>
                  闭环 {p.lifetimeDoneChanges}/
                  {p.lifetimeDoneChanges +
                    p.lifetimeOpenChanges +
                    p.lifetimeInProgressChanges}
                </span>
                <span>· 放弃 {p.lifetimeDroppedChanges}</span>
                <span>· 总提交 {p.totalCommits}</span>
                <span>· 产物 {p.releaseArtifactCount}</span>
                {p.latestTag && <span>· {p.latestTag}</span>}
              </>
            )}
            {lens === "roi" && (
              <>
                <span>总耗 {formatTokenCount(p.periodTokens)}</span>
                <span>
                  · 产出 {p.periodOutputScore}（待改{p.periodCompletedChanges}/提交
                  {p.periodCommits}/日志{p.periodProgress}）
                </span>
                {p.tokensPerOutput != null && (
                  <span>· {formatTokenCount(p.tokensPerOutput)}/产出</span>
                )}
                {p.avgCacheHitRate != null && (
                  <span>· 缓存 {(p.avgCacheHitRate * 100).toFixed(0)}%</span>
                )}
              </>
            )}
            {lens === "burn" && (
              <>
                <span>Claude {formatTokenCount(p.periodClaudeTokens)}</span>
                <span>· Codex {formatTokenCount(p.periodCodexTokens)}</span>
                <span>· AGY {formatTokenCount(p.periodAgyTokens ?? 0)}</span>
                <span>· 区间会话 {p.sessionCountInRange}</span>
                <span>· 计费新增 {formatTokenCount(p.periodBilledTokens)}</span>
              </>
            )}
            {lens === "health" && (
              <>
                <span>总提交 {p.totalCommits}</span>
                <span>· 产物 {p.releaseArtifactCount}</span>
                {p.latestTag && <span>· Tag {p.latestTag}</span>}
              </>
            )}
            {lens === "risk" && (
              <>
                <span>高优待改 {p.highPriorityOpen}</span>
                <span>· 区间耗 {formatTokenCount(p.periodTokens)}</span>
                <span>· 区间提交 {p.periodCommits}</span>
              </>
            )}
            {p.enginesWithData.length > 0 && (
              <span className="inline-flex items-center gap-0.5">
                · 引擎:
                {p.enginesWithData.map((e) => (
                  <span
                    key={e}
                    className="rounded bg-[var(--surface-base)] px-1 text-[9.5px] font-bold text-[var(--accent)]"
                  >
                    {engineShortTag(e as "claude" | "codex" | "t3" | "agy")}
                  </span>
                ))}
              </span>
            )}
          </div>
        </div>

        {/* Inline Value Tier Calibration Selector on Value Lens */}
        {lens === "value" && (
          <div
            className="flex shrink-0 items-center gap-1"
            onClick={(e) => e.stopPropagation()}
          >
            <select
              aria-label={`${p.projectName} 价值档位`}
              disabled={updatingTier}
              value={p.valueTier ?? ""}
              onChange={(e) => {
                const raw = e.target.value;
                onSetValueTier(
                  p.projectId,
                  raw ? (raw as ProjectValueTier) : null
                );
              }}
              className={`rounded-md border px-2 py-1 text-[11px] font-medium outline-none ${
                VALUE_TIER_OPTIONS.find(
                  (o) => o.value === (p.valueTier ?? null)
                )?.badgeCls ?? ""
              }`}
              title="轻主观校准：默认按纯客观自动算分，顺手标核心工具即可防止小工具被代码量口径错杀"
            >
              {VALUE_TIER_OPTIONS.map((opt) => (
                <option key={opt.label} value={opt.value ?? ""}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
        )}

        {/* Burn Bar on Burn Lens */}
        {lens === "burn" && (
          <div className="hidden w-28 shrink-0 sm:block">
            <div className="h-2 overflow-hidden rounded-full bg-[var(--surface-base)]">
              <div
                className="h-full rounded-full bg-[var(--accent)]"
                style={{ width: `${Math.max(2, Math.min(100, p.burnSharePct))}%` }}
              />
            </div>
          </div>
        )}

        <div className="flex shrink-0 items-center gap-1.5">
          {lens === "potential" && p.stage !== "active" && (
            <button
              type="button"
              disabled={busyAction}
              onClick={(e) => {
                e.stopPropagation();
                onPromotePotential();
              }}
              title="将该潜力项目切换为开发中（Active）"
              className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/12 px-2 py-1 text-[11px] font-semibold text-emerald-700 transition hover:brightness-110 disabled:opacity-50 dark:text-emerald-300"
            >
              <Rocket className="h-3 w-3" />
              捞起开发
            </button>
          )}
          {lens === "risk" && p.risk.score >= 15 && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onFixRisk();
              }}
              title="直达该项目的风险修复页面（Git / AI 配置）"
              className="inline-flex items-center gap-1 rounded-lg border border-rose-500/35 bg-rose-500/12 px-2 py-1 text-[11px] font-semibold text-rose-700 transition hover:brightness-110 dark:text-rose-300"
            >
              <Wrench className="h-3 w-3" />
              去处理
            </button>
          )}
          {onInspectProject && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onInspectProject(p.projectId);
              }}
              title="打开项目详情"
              className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1.5 text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
            >
              <ArrowUpRight className="h-3.5 w-3.5" />
            </button>
          )}
          <span className="text-[var(--text-muted)]">
            {expanded ? (
              <ChevronUp className="h-4 w-4" />
            ) : (
              <ChevronDown className="h-4 w-4" />
            )}
          </span>
        </div>
      </div>

      {/* Expanded Transparent Factor Breakdown + Project Top 10 Sessions Drilldown */}
      {expanded && (
        <div className="border-t border-[var(--border-hairline)] bg-[var(--surface-base)]/50 px-5 py-3.5 text-xs">
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            {/* Factor Breakdown */}
            <div className="space-y-2 lg:col-span-6">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                  <ShieldCheck className="h-3.5 w-3.5 text-[var(--accent)]" />
                  {ls ? "透明算分拆解" : "投入构成明细"}
                </span>
                {ls && (
                  <span className="font-mono text-[11px] text-[var(--text-muted)]">
                    总计 {ls.score} / 100（{ls.grade} · {ls.verdict}）
                  </span>
                )}
              </div>

              {ls && ls.factors.length > 0 ? (
                <div className="space-y-1.5">
                  {ls.factors.map((f) => (
                    <div
                      key={f.key}
                      className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5"
                    >
                      <div className="min-w-0">
                        <div className="font-medium text-[var(--text-primary)]">
                          {f.label}
                        </div>
                        <div className="text-[10.5px] text-[var(--text-muted)]">
                          {f.detail}
                        </div>
                      </div>
                      <span
                        className={`shrink-0 font-mono text-[11px] font-bold ${factorToneClass(
                          f.tone
                        )}`}
                      >
                        {f.points >= 0 ? `+${f.points}` : f.points}
                        {f.maxPoints > 0 ? ` / ${f.maxPoints}` : ""}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-2.5 font-mono text-[11px] text-[var(--text-secondary)]">
                  Claude: {formatTokenCount(p.periodClaudeTokens)}（{p.claudeSessionsInRange} 会话） · Codex:{" "}
                  {formatTokenCount(p.periodCodexTokens)}（{p.codexSessionsInRange} 会话） · AGY(T3):{" "}
                  {formatTokenCount(p.periodAgyTokens ?? 0)} · T3:{" "}
                  {p.t3SessionsInRange} 线程 · AGY(独立): {p.agySessionsInRange} 会话
                </div>
              )}

              {/* Quick Multi-Lens Snapshot Strip */}
              <div className="flex flex-wrap gap-1.5 pt-1 text-[10.5px]">
                {[
                  ["价值", p.value.grade, p.value.score],
                  ["ROI", p.roi.grade, p.roi.score],
                  ["工程", p.health.grade, p.health.score],
                  ["风险", p.risk.grade, p.risk.score],
                ].map(([label, g, s]) => (
                  <span
                    key={String(label)}
                    className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-0.5 font-mono text-[var(--text-secondary)]"
                  >
                    {label} {g}({s})
                  </span>
                ))}
              </div>
            </div>

            {/* Project Top 10 Sessions Drilldown */}
            <div className="space-y-2 lg:col-span-6">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                  <Layers className="h-3.5 w-3.5 text-violet-500" />
                  该项目区间 Top 会话下钻（{p.topSessions.length}）
                </span>
              </div>
              {p.topSessions.length === 0 ? (
                <div className="rounded-lg border border-dashed border-[var(--border-hairline)] px-3 py-4 text-center text-[11px] text-[var(--text-muted)]">
                  所选时间窗内暂无归属此项目的会话记录
                </div>
              ) : (
                <div className="max-h-56 divide-y divide-[var(--border-hairline)] overflow-y-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
                  {p.topSessions.map((s) => (
                    <div
                      key={s.id}
                      className="flex items-center gap-2 px-2.5 py-2 text-[11px]"
                    >
                      <span className="flex h-5 w-7 shrink-0 items-center justify-center rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] font-mono text-[9.5px] font-bold text-[var(--accent)]">
                        {engineShortTag(s.engine as "claude" | "codex" | "t3" | "agy")}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1">
                          <span className="truncate font-medium text-[var(--text-primary)]">
                            {s.title}
                          </span>
                          {s.isGem && (
                            <Star className="h-3 w-3 shrink-0 fill-amber-400 text-amber-500" />
                          )}
                          {s.isArchived && (
                            <span className="shrink-0 rounded bg-zinc-500/15 px-1 text-[9.5px] text-[var(--text-muted)]">
                              已归档
                            </span>
                          )}
                        </div>
                        <div className="font-mono text-[10px] text-[var(--text-muted)]">
                          {s.metricTokens > 0
                            ? s.isContextWindowOnly
                              ? `${formatContextTokensCompact(s.metricTokens)} 窗口`
                              : formatTokenCount(s.metricTokens)
                            : `${s.activityUnits} 步`}
                          {s.cacheHitRate != null &&
                            ` · 缓存 ${(s.cacheHitRate * 100).toFixed(0)}%`}
                          {s.lastActiveTs > 0 &&
                            ` · ${formatRelativeTime(s.lastActiveTs)}`}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => onResumeSession(s)}
                        title="唤起/聚焦此会话"
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                      >
                        <Play className="h-2.5 w-2.5 fill-current" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function SessionRankRow({
  rank,
  session: s,
  lens,
  expanded,
  busyAction,
  onToggleExpand,
  onInspectProject,
  onArchiveT3,
  onResume,
}: {
  rank: number;
  session: SessionRankRecord;
  lens: SessionRankingLens;
  expanded: boolean;
  busyAction: boolean;
  onToggleExpand: () => void;
  onInspectProject?: (id: string) => void;
  onArchiveT3: () => void;
  onResume: () => void;
}) {
  const ls =
    lens === "discipline" ? s.discipline : lens === "bloat" ? s.bloat : null;
  const isRisk = lens === "bloat";

  return (
    <div className="transition hover:bg-[var(--surface-subtle)]/35">
      <div
        role="button"
        tabIndex={0}
        onClick={onToggleExpand}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onToggleExpand();
          }
        }}
        className="flex cursor-pointer flex-wrap items-center gap-3 px-4 py-3 text-xs"
      >
        <span className="w-6 shrink-0 font-mono text-[11px] font-semibold text-[var(--text-muted)]">
          {String(rank).padStart(2, "0")}
        </span>
        <span className="flex h-6 w-8 shrink-0 items-center justify-center rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] font-mono text-[10px] font-bold text-[var(--accent)]">
          {engineShortTag(s.engine as "claude" | "codex" | "t3" | "agy")}
        </span>

        {ls && (
          <div className="flex w-20 shrink-0 items-center gap-1.5">
            <span
              className={`inline-flex min-w-[2.2rem] items-center justify-center rounded-md border px-1.5 py-0.5 font-mono text-[11px] font-bold ${gradeBadgeClass(
                ls.grade,
                isRisk
              )}`}
            >
              {ls.grade}
            </span>
            <span className="font-mono text-sm font-bold text-[var(--text-primary)]">
              {ls.score}
            </span>
          </div>
        )}

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className="truncate font-medium text-[var(--text-primary)]"
              title={s.title}
            >
              {s.title}
            </span>
            {s.isGem && (
              <span className="inline-flex items-center gap-0.5 rounded border border-amber-500/40 bg-amber-500/12 px-1.5 py-0.2 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                <Award className="h-2.5 w-2.5" />
                精华
              </span>
            )}
            {s.isArchived && (
              <span className="inline-flex items-center gap-0.5 rounded border border-zinc-500/30 bg-zinc-500/10 px-1.5 py-0.2 text-[10px] text-[var(--text-muted)]">
                <Archive className="h-2.5 w-2.5" />
                已归档
              </span>
            )}
            {s.isUnassigned && (
              <span className="rounded border border-[var(--border-hairline)] px-1.5 py-0.2 text-[10px] text-[var(--text-muted)]">
                未归属
              </span>
            )}
            {s.contextStatus && s.contextStatus !== "normal" && (
              <span className="inline-flex items-center gap-0.5 rounded border border-rose-500/35 bg-rose-500/12 px-1.5 py-0.2 text-[10px] font-semibold text-rose-600 dark:text-rose-300">
                {s.contextStatus === "active_critical" ? (
                  <Flame className="h-2.5 w-2.5" />
                ) : (
                  <AlertTriangle className="h-2.5 w-2.5" />
                )}
                {s.contextStatus === "active_critical"
                  ? "上下文红线"
                  : s.contextStatus === "zombie_bloated"
                  ? "僵尸膨胀"
                  : "上下文预警"}
              </span>
            )}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[10.5px] text-[var(--text-muted)]">
            {s.projectId && onInspectProject ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onInspectProject(s.projectId!);
                }}
                className="font-medium text-[var(--text-secondary)] hover:text-[var(--accent)]"
              >
                {s.projectName}
              </button>
            ) : (
              <span>{s.projectName}</span>
            )}
            <span>· {s.activityUnitLabel}</span>
            {s.cacheHitRate != null && (
              <span
                className={
                  s.cacheHitRate < 0.65
                    ? "font-semibold text-rose-500"
                    : "text-emerald-600 dark:text-emerald-400"
                }
              >
                · 缓存 {(s.cacheHitRate * 100).toFixed(0)}%
              </span>
            )}
            {s.lastActiveTs > 0 && (
              <span>· {formatRelativeTime(s.lastActiveTs)}</span>
            )}
            {s.notePreview && (
              <span className="truncate text-[var(--text-secondary)]">
                · 备注：{s.notePreview}
              </span>
            )}
          </div>
        </div>

        <div className="shrink-0 text-right font-mono">
          {lens === "activity" ? (
            <>
              <div className="font-semibold text-[var(--text-primary)]">
                {s.activityUnitLabel}
              </div>
              <div className="text-[10px] text-[var(--text-muted)]">
                {s.metricTokens > 0
                  ? s.isContextWindowOnly
                    ? `${formatContextTokensCompact(s.metricTokens)} 窗口`
                    : formatTokenCount(s.metricTokens)
                  : "无 Token 口径"}
              </div>
            </>
          ) : (
            <>
              <div className="font-semibold text-[var(--text-primary)]">
                {s.metricTokens > 0
                  ? s.isContextWindowOnly
                    ? formatContextTokensCompact(s.metricTokens)
                    : formatTokenCount(s.metricTokens)
                  : "—"}
              </div>
              <div className="text-[10px] text-[var(--text-muted)]">
                {s.isContextWindowOnly
                  ? "窗口口径"
                  : s.engine === "agy"
                  ? "仅步数口径"
                  : s.burnSharePct > 0
                  ? `占比 ${s.burnSharePct.toFixed(1)}%`
                  : "累计"}
              </div>
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {lens === "bloat" &&
            s.engine === "t3" &&
            s.t3ThreadId &&
            !s.isArchived && (
              <button
                type="button"
                disabled={busyAction}
                title="归档该膨胀 T3 线程（自动跳过运行中线程）"
                onClick={(e) => {
                  e.stopPropagation();
                  onArchiveT3();
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-rose-500/35 bg-rose-500/12 px-2 py-1 text-[11px] font-semibold text-rose-700 transition hover:brightness-110 disabled:opacity-50 dark:text-rose-300"
              >
                <Archive className="h-3 w-3" />
                归档
              </button>
            )}
          <button
            type="button"
            title="唤起/定位此会话"
            onClick={(e) => {
              e.stopPropagation();
              onResume();
            }}
            className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
          >
            <Play className="h-3 w-3 fill-current" />
          </button>
          <span className="text-[var(--text-muted)]">
            {expanded ? (
              <ChevronUp className="h-4 w-4" />
            ) : (
              <ChevronDown className="h-4 w-4" />
            )}
          </span>
        </div>
      </div>

      {expanded && (
        <div className="border-t border-[var(--border-hairline)] bg-[var(--surface-base)]/50 px-5 py-3 text-xs">
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <div className="space-y-1.5">
              <div className="font-semibold text-[var(--text-primary)]">
                高效纪律拆解（{s.discipline.grade} · {s.discipline.score} 分 ·{" "}
                {s.discipline.verdict}）
              </div>
              {s.discipline.factors.map((f) => (
                <div
                  key={f.key}
                  className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5"
                >
                  <div>
                    <div className="font-medium text-[var(--text-primary)]">
                      {f.label}
                    </div>
                    <div className="text-[10.5px] text-[var(--text-muted)]">
                      {f.detail}
                    </div>
                  </div>
                  <span
                    className={`font-mono font-bold ${factorToneClass(f.tone)}`}
                  >
                    +{f.points}/{f.maxPoints}
                  </span>
                </div>
              ))}
            </div>
            <div className="space-y-1.5">
              <div className="font-semibold text-[var(--text-primary)]">
                膨胀风险拆解（{s.bloat.grade} · {s.bloat.score} 分 ·{" "}
                {s.bloat.verdict}）
              </div>
              {s.bloat.factors.length === 0 ? (
                <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-3 text-[11px] text-emerald-600 dark:text-emerald-400">
                  未触发任何膨胀或低缓存预警规则
                </div>
              ) : (
                s.bloat.factors.map((f) => (
                  <div
                    key={f.key}
                    className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5"
                  >
                    <div>
                      <div className="font-medium text-[var(--text-primary)]">
                        {f.label}
                      </div>
                      <div className="text-[10.5px] text-[var(--text-muted)]">
                        {f.detail}
                      </div>
                    </div>
                    <span
                      className={`font-mono font-bold ${factorToneClass(f.tone)}`}
                    >
                      +{f.points}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
