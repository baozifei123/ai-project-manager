import { ScatterPlot, SessionScatterPlot } from "../charts";
import {
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  FolderPlus,
  Play,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, copyTextToClipboard } from "../../api";
import { engineShortTag } from "../../lib/aiEngine";
import { formatRelativeTime } from "../../lib/promptBundle";
import {
  buildGroupRankings,
  filterAndSortProjects,
  filterAndSortSessions,
  formatGroupRankingMarkdown,
  formatProjectRankingMarkdown,
  formatRankingsDigestMarkdown,
  formatSessionRankingMarkdown,
  formatTokenDeltaBadge,
  getProjectLensScore,
  GROUP_LENSES,
  PROJECT_LENSES,
  SESSION_LENSES,
  valueTierLabel,
  type ArchiveFilterMode,
} from "../../lib/rankingMarkdown";
import { formatTokenCount } from "../../lib/tokenHeatmap";
import type {
  AiEngine,
  GroupRankingLens,
  PeriodReport,
  ProjectRankingLens,
  ProjectRankRecord,
  RankingsSnapshot,
  SessionRankingLens,
  SessionRankRecord,
} from "../../types";
import type { InspectorTarget } from "./InspectorDrawer";

export interface RankingsDeepLink {
  target?: "wall" | "projects" | "groups" | "sessions";
  projectLens?: ProjectRankingLens;
  groupLens?: GroupRankingLens;
  sessionLens?: SessionRankingLens;
  groupFilter?: string;
  search?: string;
  nonce: number;
}

interface RankingsViewProps {
  snapshot: RankingsSnapshot | null;
  report: PeriodReport | null;
  loading: boolean;
  t3HomeOverride: string | null;
  fullSessionsLoaded?: boolean;
  onRequestFullSessions?: () => void;
  deepLink?: RankingsDeepLink | null;
  onDeepLinkConsumed?: () => void;
  onInspect: (target: InspectorTarget) => void;
  onOpenT3Thread?: (threadId: string) => void;
  onAdoptedDirectory: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

const CURATED_PROJECT_LENS_IDS: ProjectRankingLens[] = [
  "value",
  "burn",
  "roi",
  "potential",
  "risk",
  "archived",
];

const CURATED_GROUP_LENS_IDS: GroupRankingLens[] = ["burn", "roi", "value"];

function restrainedGradeClass(grade: string, isRisk?: boolean): string {
  if (isRisk) {
    if (grade === "高危") {
      return "bg-rose-500/12 text-rose-700 dark:text-rose-400";
    }
    if (grade === "中危") {
      return "bg-amber-500/12 text-amber-700 dark:text-amber-400";
    }
    return "bg-[var(--surface-subtle)] text-[var(--text-secondary)]";
  }
  if (grade === "S" || grade === "A") {
    return "bg-[var(--accent-soft)] text-[var(--accent)]";
  }
  if (grade === "D") {
    return "bg-rose-500/10 text-rose-600 dark:text-rose-400";
  }
  return "bg-[var(--surface-subtle)] text-[var(--text-secondary)]";
}

export function RankingsView({
  snapshot,
  report,
  loading,
  t3HomeOverride,
  fullSessionsLoaded = false,
  onRequestFullSessions,
  deepLink,
  onDeepLinkConsumed,
  onInspect,
  onOpenT3Thread,
  onAdoptedDirectory,
  onToast,
}: RankingsViewProps) {
  const [target, setTarget] = useState<
    "wall" | "projects" | "groups" | "sessions"
  >("wall");
  const [projectLens, setProjectLens] = useState<ProjectRankingLens>("value");
  const [groupLens, setGroupLens] = useState<GroupRankingLens>("burn");
  const [sessionLens, setSessionLens] = useState<SessionRankingLens>("burn");
  const [wallSessionMode, setWallSessionMode] = useState<"bloat" | "burn">(
    "bloat"
  );

  // Filters tucked into Popover
  const [archiveModeOverride, setArchiveModeOverride] =
    useState<ArchiveFilterMode | null>(null);
  const [includeMaintainedInArchived, setIncludeMaintainedInArchived] =
    useState<boolean>(false);
  const [groupFilter, setGroupFilter] = useState<string>("all");
  const [excludeSandbox, setExcludeSandbox] = useState<boolean>(false);
  const [search, setSearch] = useState<string>("");

  // Session filters
  const [sessionEngine, setSessionEngine] = useState<
    "all" | "claude" | "codex" | "t3" | "agy"
  >("all");
  const [sessionArchiveFilter, setSessionArchiveFilter] = useState<
    "all" | "active" | "archived"
  >("all");
  const [onlyGems, setOnlyGems] = useState<boolean>(false);
  const [hideUnassigned, setHideUnassigned] = useState<boolean>(false);
  const [sessionLimit, setSessionLimit] = useState<number>(50);
  const [sessionVisibleCap, setSessionVisibleCap] = useState<number>(100);
  const [showSessionScatter, setShowSessionScatter] = useState<boolean | null>(
    null
  );

  const [filterOpen, setFilterOpen] = useState<boolean>(false);
  const [unassignedOpen, setUnassignedOpen] = useState<boolean>(false);
  const [expandAllUnassigned, setExpandAllUnassigned] =
    useState<boolean>(false);
  const [busyAdoptCwd, setBusyAdoptCwd] = useState<string | null>(null);

  const filterRef = useRef<HTMLDivElement | null>(null);
  const lastLinkNonceRef = useRef<number>(0);

  useEffect(() => {
    if (!filterOpen) return;
    const onDown = (e: MouseEvent) => {
      if (filterRef.current && !filterRef.current.contains(e.target as Node)) {
        setFilterOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [filterOpen]);

  useEffect(() => {
    if (!deepLink || deepLink.nonce === lastLinkNonceRef.current) return;
    lastLinkNonceRef.current = deepLink.nonce;
    if (deepLink.target) setTarget(deepLink.target);
    if (deepLink.projectLens) setProjectLens(deepLink.projectLens);
    if (deepLink.groupLens) setGroupLens(deepLink.groupLens);
    if (deepLink.sessionLens) setSessionLens(deepLink.sessionLens);
    if (deepLink.groupFilter) {
      setGroupFilter(deepLink.groupFilter);
      setSearch("");
    }
    if (typeof deepLink.search === "string") {
      setSearch(deepLink.search);
    }
    onDeepLinkConsumed?.();
  }, [deepLink, onDeepLinkConsumed]);

  const reportById = useMemo(
    () => new Map((report?.projects ?? []).map((p) => [p.projectId, p])),
    [report]
  );

  const availableGroups = useMemo(() => {
    if (!snapshot) return [];
    const set = new Set<string>();
    for (const p of snapshot.projects) {
      if (!p.isHidden && !p.isMissing && p.groupName?.trim()) {
        set.add(p.groupName.trim());
      }
    }
    return [...set].sort((a, b) => a.localeCompare(b, "zh-CN"));
  }, [snapshot]);

  const effectiveArchiveMode: ArchiveFilterMode = useMemo(() => {
    if (target === "projects" && projectLens === "archived") return "only";
    if (archiveModeOverride) return archiveModeOverride;
    return snapshot?.isAllTime ? "include" : "exclude";
  }, [target, projectLens, archiveModeOverride, snapshot?.isAllTime]);

  // Consistent filtered lists shared by both the 6-card Wall and Full Boards
  const wallValueRows = useMemo(
    () =>
      snapshot
        ? filterAndSortProjects(snapshot.projects, {
            lens: "value",
            archiveMode: effectiveArchiveMode,
            groupFilter,
            excludeSandbox,
            search,
          })
        : [],
    [snapshot, effectiveArchiveMode, groupFilter, excludeSandbox, search]
  );

  const wallBurnRows = useMemo(
    () =>
      snapshot
        ? filterAndSortProjects(snapshot.projects, {
            lens: "burn",
            archiveMode: effectiveArchiveMode,
            groupFilter,
            excludeSandbox,
            search,
          })
        : [],
    [snapshot, effectiveArchiveMode, groupFilter, excludeSandbox, search]
  );

  const wallPotentialRows = useMemo(
    () =>
      snapshot
        ? filterAndSortProjects(snapshot.projects, {
            lens: "potential",
            archiveMode: "exclude",
            groupFilter,
            excludeSandbox,
            search,
          })
        : [],
    [snapshot, groupFilter, excludeSandbox, search]
  );

  const wallRiskRows = useMemo(
    () =>
      snapshot
        ? filterAndSortProjects(snapshot.projects, {
            lens: "risk",
            archiveMode: effectiveArchiveMode,
            groupFilter,
            excludeSandbox,
            search,
          })
        : [],
    [snapshot, effectiveArchiveMode, groupFilter, excludeSandbox, search]
  );

  const wallArchivedRows = useMemo(
    () =>
      snapshot
        ? filterAndSortProjects(snapshot.projects, {
            lens: "archived",
            archiveMode: "only",
            includeMaintainedInArchived,
            groupFilter,
            excludeSandbox,
            search,
          })
        : [],
    [
      snapshot,
      includeMaintainedInArchived,
      groupFilter,
      excludeSandbox,
      search,
    ]
  );

  const wallGroupBurnRows = useMemo(
    () =>
      snapshot
        ? buildGroupRankings(snapshot.projects, {
            lens: "burn",
            archiveMode: effectiveArchiveMode,
            excludeSandbox,
            search,
          }).filter((g) => g.totalTokens > 0 || g.totalSessions > 0)
        : [],
    [snapshot, effectiveArchiveMode, excludeSandbox, search]
  );

  const wallBloatSessions = useMemo(
    () =>
      snapshot
        ? filterAndSortSessions(snapshot.sessions, {
            lens: "bloat",
            engineFilter: "all",
            archiveFilter: "all",
            onlyGems: false,
            hideUnassigned: false,
            search,
            limit: 20,
          })
        : [],
    [snapshot, search]
  );

  const wallBurnSessions = useMemo(
    () =>
      snapshot
        ? filterAndSortSessions(snapshot.sessions, {
            lens: "burn",
            engineFilter: "all",
            archiveFilter: "all",
            onlyGems: false,
            hideUnassigned: false,
            search,
            limit: 20,
          })
        : [],
    [snapshot, search]
  );

  const effectiveWallSessionMode =
    wallSessionMode === "bloat" && wallBloatSessions.length === 0
      ? "burn"
      : wallSessionMode;
  const wallSessionList =
    effectiveWallSessionMode === "bloat" ? wallBloatSessions : wallBurnSessions;

  // Full single-board datasets
  const [showScatter, setShowScatter] = useState<boolean | null>(null);
  const projectRows = useMemo(() => {
    if (!snapshot) return [];
    return filterAndSortProjects(snapshot.projects, {
      lens: projectLens,
      archiveMode: effectiveArchiveMode,
      includeMaintainedInArchived,
      groupFilter,
      excludeSandbox,
      search,
    });
  }, [
    snapshot,
    projectLens,
    effectiveArchiveMode,
    includeMaintainedInArchived,
    groupFilter,
    excludeSandbox,
    search,
  ]);

  const scatterExpanded = showScatter ?? projectRows.length >= 3;
  const groupRows = useMemo(() => {
    if (!snapshot) return [];
    return buildGroupRankings(snapshot.projects, {
      lens: groupLens,
      archiveMode:
        archiveModeOverride ?? (snapshot.isAllTime ? "include" : "exclude"),
      excludeSandbox,
      search,
    });
  }, [snapshot, groupLens, archiveModeOverride, excludeSandbox, search]);

  const allFilteredSessions = useMemo(() => {
    if (!snapshot) return [];
    return filterAndSortSessions(snapshot.sessions, {
      lens: sessionLens,
      engineFilter: sessionEngine,
      archiveFilter: sessionArchiveFilter,
      onlyGems,
      hideUnassigned,
      search,
      limit: 0,
    });
  }, [
    snapshot,
    sessionLens,
    sessionEngine,
    sessionArchiveFilter,
    onlyGems,
    hideUnassigned,
    search,
  ]);

  const effectiveSessionCap =
    sessionLimit === 0 ? sessionVisibleCap : sessionLimit;
  const sessionRows = useMemo(
    () => allFilteredSessions.slice(0, effectiveSessionCap),
    [allFilteredSessions, effectiveSessionCap]
  );

  const sessionScatterPoints = useMemo(
    () =>
      allFilteredSessions
        .filter((s) => !s.isContextWindowOnly && s.metricTokens > 0)
        .slice(0, 400)
        .map((s) => ({
          key: s.id,
          label: s.title,
          projectName: s.projectName || "未归属",
          engine: s.engine,
          turns: Math.max(1, s.messages > 0 ? s.messages : s.activityUnits),
          tokens: s.metricTokens,
          bloatScore: s.bloat.score,
          bloatGrade: s.bloat.grade,
          session: s,
        })),
    [allFilteredSessions]
  );
  const sessionScatterExpanded =
    showSessionScatter ?? sessionScatterPoints.length >= 4;

  const curatedProjectLenses = useMemo(
    () =>
      CURATED_PROJECT_LENS_IDS.map((id) =>
        PROJECT_LENSES.find((l) => l.id === id)!
      ).filter(Boolean),
    []
  );
  const curatedGroupLenses = useMemo(
    () =>
      CURATED_GROUP_LENS_IDS.map((id) =>
        GROUP_LENSES.find((l) => l.id === id)!
      ).filter(Boolean),
    []
  );

  const maxProjectTokens = useMemo(
    () => projectRows.reduce((m, p) => Math.max(m, p.periodTokens), 1),
    [projectRows]
  );
  const maxGroupTokens = useMemo(
    () => groupRows.reduce((m, g) => Math.max(m, g.totalTokens), 1),
    [groupRows]
  );
  const maxSessionTokens = useMemo(
    () => sessionRows.reduce((m, s) => Math.max(m, s.metricTokens), 1),
    [sessionRows]
  );

  const activeLensDescription =
    target === "projects"
      ? PROJECT_LENSES.find((l) => l.id === projectLens)?.description
      : target === "groups"
      ? GROUP_LENSES.find((l) => l.id === groupLens)?.description
      : target === "sessions"
      ? SESSION_LENSES.find((l) => l.id === sessionLens)?.description
      : "一屏同看主力资产、算力重投、赛道分布、潜力遗珠、风险与问题会话";

  const activeFilterCount =
    target === "sessions"
      ? (sessionEngine !== "all" ? 1 : 0) +
        (sessionArchiveFilter !== "all" ? 1 : 0) +
        (onlyGems ? 1 : 0) +
        (hideUnassigned ? 1 : 0)
      : (archiveModeOverride !== null ? 1 : 0) +
        (groupFilter !== "all" ? 1 : 0) +
        (excludeSandbox ? 1 : 0) +
        (target === "projects" &&
        projectLens === "archived" &&
        includeMaintainedInArchived
          ? 1
          : 0);

  const handleCopyMarkdown = async () => {
    if (!snapshot) return;
    try {
      const md =
        target === "wall"
          ? formatRankingsDigestMarkdown(snapshot)
          : target === "projects"
          ? formatProjectRankingMarkdown(snapshot, projectLens, projectRows, 20)
          : target === "groups"
          ? formatGroupRankingMarkdown(snapshot, groupLens, groupRows)
          : formatSessionRankingMarkdown(snapshot, sessionLens, sessionRows, 20);
      await copyTextToClipboard(md);
      onToast("已复制当前榜单 Markdown 到剪贴板", "success");
    } catch (err) {
      onToast(`复制失败: ${String(err)}`, "error");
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

  const handleResumeSession = async (
    e: React.MouseEvent,
    s: SessionRankRecord
  ) => {
    e.stopPropagation();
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
      if (!s.projectPath || !s.sessionId) return;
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

  const openFullProjectLens = (lens: ProjectRankingLens) => {
    setProjectLens(lens);
    setTarget("projects");
  };

  const openProjectInspector = (
    p: ProjectRankRecord,
    lens: ProjectRankingLens
  ) => {
    onInspect({
      kind: "project",
      project: p,
      reportItem: reportById.get(p.projectId) ?? null,
      lens,
    });
  };

  const totalTokens = snapshot?.summary.totalTokensInRange ?? 0;
  const activeTokens = snapshot?.summary.activeProjectsTokens ?? 0;
  const archivedTokens = snapshot?.summary.archivedProjectsTokens ?? 0;
  const unassignedTokens = snapshot?.summary.unassignedTokens ?? 0;
  const unassignedBuckets = snapshot?.summary.unassignedBuckets ?? [];

  const isSessionScoredLens =
    sessionLens === "bloat" || sessionLens === "discipline";

  return (
    <div
      data-testid="report-rankings-view"
      className="mx-auto w-full max-w-[1360px] space-y-4"
    >
      {/* 1. Unified Control Surface */}
      <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
          <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
            {(
              [
                ["wall", "多榜总览"],
                ["projects", "项目完整榜"],
                ["groups", "赛道完整榜"],
                ["sessions", "会话完整榜"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                data-testid={`rankings-target-${id}`}
                onClick={() => setTarget(id)}
                className={`rounded-md px-3 py-1 font-medium transition ${
                  target === id
                    ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {groupFilter !== "all" &&
              (target === "projects" || target === "wall") && (
                <span className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-1 text-xs font-medium text-[var(--accent)]">
                  分组：
                  {groupFilter === "__ungrouped__" ? "未分组" : groupFilter}
                  <button
                    type="button"
                    onClick={() => setGroupFilter("all")}
                    className="rounded p-0.5 hover:bg-black/10 dark:hover:bg-white/10"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              )}

            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                data-search-input="true"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={
                  target === "sessions"
                    ? "搜索会话、项目或模型..."
                    : target === "groups"
                    ? "搜索赛道..."
                    : "搜索项目、分组或模型..."
                }
                className="w-48 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1.5 pr-7 pl-8 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)]"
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

            <div className="relative" ref={filterRef}>
              <button
                type="button"
                data-testid="rankings-filter-popover-btn"
                onClick={() => setFilterOpen((v) => !v)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                  activeFilterCount > 0 || filterOpen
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

              {filterOpen && (
                <div className="absolute right-0 z-30 mt-1.5 w-64 space-y-3 rounded-xl border border-[var(--border-strong)] bg-[var(--surface-elevated)] p-3.5 text-xs shadow-xl">
                  {target !== "sessions" ? (
                    <>
                      {target === "projects" && projectLens === "archived" ? (
                        <label className="flex cursor-pointer items-center justify-between text-[var(--text-secondary)]">
                          <span>同时包含待命项目</span>
                          <input
                            type="checkbox"
                            checked={includeMaintainedInArchived}
                            onChange={(e) =>
                              setIncludeMaintainedInArchived(e.target.checked)
                            }
                            className="accent-[var(--accent)]"
                          />
                        </label>
                      ) : (
                        !(target === "projects" && projectLens === "potential") && (
                          <div>
                            <div className="mb-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                              归档项目范围
                            </div>
                            <div className="grid grid-cols-3 gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5">
                              {(
                                [
                                  ["exclude", "不含归档"],
                                  ["include", "含归档"],
                                  ["only", "仅归档"],
                                ] as const
                              ).map(([m, label]) => (
                                <button
                                  key={m}
                                  type="button"
                                  onClick={() => setArchiveModeOverride(m)}
                                  className={`rounded-md py-1 font-medium transition ${
                                    effectiveArchiveMode === m
                                      ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                                      : "text-[var(--text-muted)]"
                                  }`}
                                >
                                  {label}
                                </button>
                              ))}
                            </div>
                          </div>
                        )
                      )}

                      {target !== "groups" && availableGroups.length > 0 && (
                        <div>
                          <div className="mb-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                            按分组筛选
                          </div>
                          <select
                            value={groupFilter}
                            onChange={(e) => setGroupFilter(e.target.value)}
                            className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none"
                          >
                            <option value="all">全部分组</option>
                            {availableGroups.map((g) => (
                              <option key={g} value={g}>
                                {g}
                              </option>
                            ))}
                            <option value="__ungrouped__">未分组</option>
                          </select>
                        </div>
                      )}

                      <label className="flex cursor-pointer items-center justify-between text-[var(--text-secondary)]">
                        <span>排除沙盒与实验项目</span>
                        <input
                          type="checkbox"
                          checked={excludeSandbox}
                          onChange={(e) => setExcludeSandbox(e.target.checked)}
                          className="accent-[var(--accent)]"
                        />
                      </label>
                    </>
                  ) : (
                    <>
                      <div>
                        <div className="mb-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                          引擎筛选
                        </div>
                        <div className="grid grid-cols-5 gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
                          {(
                            [
                              ["all", "全部"],
                              ["claude", "C"],
                              ["codex", "X"],
                              ["t3", "T3"],
                              ["agy", "AGY"],
                            ] as const
                          ).map(([eng, label]) => (
                            <button
                              key={eng}
                              type="button"
                              onClick={() => setSessionEngine(eng)}
                              className={`rounded-md py-1 font-medium transition ${
                                sessionEngine === eng
                                  ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                                  : "text-[var(--text-muted)]"
                              }`}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div>
                        <div className="mb-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                          归档状态
                        </div>
                        <div className="grid grid-cols-3 gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5">
                          {(
                            [
                              ["all", "全部"],
                              ["active", "活跃"],
                              ["archived", "已归档"],
                            ] as const
                          ).map(([st, label]) => (
                            <button
                              key={st}
                              type="button"
                              onClick={() => setSessionArchiveFilter(st)}
                              className={`rounded-md py-1 font-medium transition ${
                                sessionArchiveFilter === st
                                  ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                                  : "text-[var(--text-muted)]"
                              }`}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <label className="flex cursor-pointer items-center justify-between text-[var(--text-secondary)]">
                        <span>仅看精华会话</span>
                        <input
                          type="checkbox"
                          checked={onlyGems}
                          onChange={(e) => setOnlyGems(e.target.checked)}
                          className="accent-[var(--accent)]"
                        />
                      </label>
                      <label className="flex cursor-pointer items-center justify-between text-[var(--text-secondary)]">
                        <span>隐藏未归属会话</span>
                        <input
                          type="checkbox"
                          checked={hideUnassigned}
                          onChange={(e) => setHideUnassigned(e.target.checked)}
                          className="accent-[var(--accent)]"
                        />
                      </label>
                      <div className="flex items-center justify-between">
                        <span className="text-[var(--text-secondary)]">
                          展示条数
                        </span>
                        <select
                          data-testid="rankings-session-limit-select"
                          value={sessionLimit}
                          onChange={(e) => {
                            const next = Number(e.target.value);
                            setSessionLimit(next);
                            if (next === 0) {
                              setSessionVisibleCap(100);
                              if (!fullSessionsLoaded) {
                                onRequestFullSessions?.();
                              }
                            }
                          }}
                          className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-xs text-[var(--text-primary)]"
                        >
                          <option value={20}>Top 20</option>
                          <option value={50}>Top 50</option>
                          <option value={100}>Top 100</option>
                          <option value={300}>Top 300</option>
                          <option value={0}>全部（完整榜）</option>
                        </select>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => void handleCopyMarkdown()}
              disabled={!snapshot}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              <Copy className="h-3.5 w-3.5" />
              复制 MD
            </button>
          </div>
        </div>

        {/* Sub-bar: Lens switcher for single-board views, or burn attribution summary in Wall view */}
        {target !== "wall" ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] px-5 py-2.5 text-xs">
            {target === "sessions" && sessionScatterPoints.length > 0 && (
            <div className="border-b border-[var(--border-hairline)]">
              <button
                type="button"
                aria-expanded={sessionScatterExpanded}
                onClick={() => setShowSessionScatter(!sessionScatterExpanded)}
                className="flex w-full items-center gap-2 px-5 py-3 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
              >
                <ChevronDown
                  className={`size-3.5 transition-transform ${
                    sessionScatterExpanded ? "" : "-rotate-90"
                  }`}
                />
                轮次 × 消耗
                <span className="font-normal text-[var(--text-muted)]">
                  {sessionScatterPoints.length} 条可计量会话
                </span>
              </button>
              {sessionScatterExpanded && (
                <div className="px-5 pb-4">
                  <SessionScatterPlot
                    points={sessionScatterPoints}
                    onSelect={(pt) =>
                      onInspect({ kind: "session", session: pt.session })
                    }
                  />
                </div>
              )}
            </div>
          )}
          {target === "projects" ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {curatedProjectLenses.map((l) => {
                  const active = projectLens === l.id;
                  const count =
                    l.id === "potential"
                      ? wallPotentialRows.length
                      : l.id === "risk"
                      ? wallRiskRows.length
                      : l.id === "archived"
                      ? wallArchivedRows.length
                      : l.id === "burn"
                      ? wallBurnRows.length
                      : undefined;
                  return (
                    <button
                      key={l.id}
                      type="button"
                      data-testid={`project-lens-${l.id}`}
                      onClick={() => setProjectLens(l.id)}
                      className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                        active
                          ? l.isRisk
                            ? "bg-rose-500/12 text-rose-700 dark:text-rose-400"
                            : "bg-[var(--accent-soft)] text-[var(--accent)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {l.label}
                      {typeof count === "number" && count > 0 && (
                        <span
                          className={`font-mono text-[10.5px] ${
                            l.isRisk ? "text-rose-500" : "opacity-75"
                          }`}
                        >
                          {count}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ) : target === "groups" ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {curatedGroupLenses.map((l) => (
                  <button
                    key={l.id}
                    type="button"
                    onClick={() => setGroupLens(l.id)}
                    className={`rounded-md px-2.5 py-1 font-medium transition ${
                      groupLens === l.id
                        ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {l.label}
                  </button>
                ))}
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-1.5">
                {SESSION_LENSES.map((l) => (
                  <button
                    key={l.id}
                    type="button"
                    onClick={() => setSessionLens(l.id)}
                    className={`rounded-md px-2.5 py-1 font-medium transition ${
                      sessionLens === l.id
                        ? l.isRisk
                          ? "bg-rose-500/12 text-rose-700 dark:text-rose-400"
                          : "bg-[var(--accent-soft)] text-[var(--accent)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {l.label}
                  </button>
                ))}
              </div>
            )}

            <span className="hidden text-[11px] text-[var(--text-muted)] xl:inline">
              {activeLensDescription}
            </span>
          </div>
        ) : (
          totalTokens > 0 && (
            <div className="border-t border-[var(--border-hairline)] px-5 py-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] text-[var(--text-muted)]">
                  {activeLensDescription}
                </span>
                <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                  <span>
                    算力去向：活跃{" "}
                    <strong className="font-medium text-[var(--text-primary)]">
                      {((activeTokens * 100) / totalTokens).toFixed(0)}%
                    </strong>
                  </span>
                  {archivedTokens > 0 && (
                    <span>
                      归档 {((archivedTokens * 100) / totalTokens).toFixed(0)}%
                    </span>
                  )}
                  {unassignedTokens > 0 && (
                    <button
                      type="button"
                      onClick={() => setUnassignedOpen((v) => !v)}
                      className="inline-flex items-center gap-0.5 text-amber-600 hover:underline dark:text-amber-400"
                    >
                      未纳管{" "}
                      {((unassignedTokens * 100) / totalTokens).toFixed(0)}%
                      {unassignedBuckets.length > 0 &&
                        (unassignedOpen ? (
                          <ChevronUp className="h-3 w-3" />
                        ) : (
                          <ChevronDown className="h-3 w-3" />
                        ))}
                    </button>
                  )}
                </div>
              </div>

              {unassignedOpen && unassignedBuckets.length > 0 && (
                <div className="mt-3 border-t border-[var(--border-hairline)] pt-3">
                  <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                    {(expandAllUnassigned
                      ? unassignedBuckets
                      : unassignedBuckets.slice(0, 12)
                    ).map((b) => (
                      <div
                        key={b.cwd ?? b.folderName}
                        className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2"
                      >
                        <div className="min-w-0">
                          <div className="truncate font-medium text-[var(--text-primary)]">
                            {b.folderName}
                          </div>
                          <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                            {formatTokenCount(b.totalTokens)} · {b.sessionCount}{" "}
                            会话
                          </div>
                        </div>
                        {b.cwd && (
                          <button
                            type="button"
                            disabled={busyAdoptCwd === b.cwd}
                            onClick={() =>
                              void handleAdoptDir(b.cwd!, b.folderName)
                            }
                            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)] disabled:opacity-50"
                          >
                            <FolderPlus className="h-3 w-3" />
                            一键纳管
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                  {unassignedBuckets.length > 12 && (
                    <div className="mt-2 flex justify-center">
                      <button
                        type="button"
                        onClick={() => setExpandAllUnassigned((v) => !v)}
                        className="text-[11px] font-medium text-[var(--accent)] hover:underline"
                      >
                        {expandAllUnassigned
                          ? "收起未纳管目录"
                          : `展开全部 ${unassignedBuckets.length} 个未纳管目录`}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )
        )}
      </section>

      {/* 2. Multi-Board 6-Card Bento Wall OR Full Single Board */}
      {loading && !snapshot ? (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div
              key={i}
              className="h-64 animate-pulse rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]"
            />
          ))}
        </div>
      ) : target === "wall" ? (
        <section
          data-testid="rankings-bento-wall"
          className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3"
        >
          {/* Card 1: Value Core Top 5 */}
          <div className="flex flex-col rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
              <div className="flex items-baseline gap-2">
                <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                  价值核心 Top 5
                </h3>
                <span className="font-mono text-[11px] text-[var(--text-muted)]">
                  {wallValueRows.length}
                </span>
              </div>
              <button
                type="button"
                onClick={() => openFullProjectLens("value")}
                className="inline-flex items-center gap-0.5 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--accent)]"
              >
                完整榜
                <ArrowRight className="h-3 w-3" />
              </button>
            </div>
            <div className="flex-1 divide-y divide-[var(--border-hairline)]">
              {wallValueRows.length === 0 ? (
                <div className="px-4 py-10 text-center text-xs text-[var(--text-muted)]">
                  暂无上榜项目
                </div>
              ) : (
                wallValueRows.slice(0, 5).map((p, idx) => (
                  <button
                    key={p.projectId}
                    type="button"
                    onClick={() => openProjectInspector(p, "value")}
                    className="group flex w-full items-center justify-between gap-2.5 px-4 py-2.5 text-left text-xs transition hover:bg-[var(--surface-base)]/75"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="w-4 shrink-0 font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                        {idx + 1}
                      </span>
                      <div className="min-w-0">
                        <div className="truncate font-medium text-[var(--text-primary)] group-hover:text-[var(--accent)]">
                          {p.projectName}
                        </div>
                        <div className="truncate text-[10.5px] text-[var(--text-muted)]">
                          {p.value.verdict}
                          {p.groupName ? ` · ${p.groupName}` : ""}
                        </div>
                      </div>
                    </div>
                    <span
                      className={`shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${restrainedGradeClass(
                        p.value.grade
                      )}`}
                    >
                      {p.value.grade} {p.value.score}
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>

          {/* Card 2: Heavy Burn Top 5 */}
          <div className="flex flex-col rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
              <div className="flex items-baseline gap-2">
                <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                  重投入算力 Top 5
                </h3>
                <span className="font-mono text-[11px] text-[var(--text-muted)]">
                  {wallBurnRows.length}
                </span>
              </div>
              <button
                type="button"
                onClick={() => openFullProjectLens("burn")}
                className="inline-flex items-center gap-0.5 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--accent)]"
              >
                完整榜
                <ArrowRight className="h-3 w-3" />
              </button>
            </div>
            <div className="flex-1 divide-y divide-[var(--border-hairline)]">
              {wallBurnRows.length === 0 ? (
                <div className="px-4 py-10 text-center text-xs text-[var(--text-muted)]">
                  本期暂无算力或会话投入
                </div>
              ) : (
                (() => {
                  const topMax = Math.max(1, wallBurnRows[0].periodTokens);
                  return wallBurnRows.slice(0, 5).map((p, idx) => {
                    const pct =
                      p.periodTokens > 0
                        ? Math.max(6, (p.periodTokens * 100) / topMax)
                        : 0;
                    const delta = formatTokenDeltaBadge(p);
                    return (
                      <button
                        key={p.projectId}
                        type="button"
                        onClick={() => openProjectInspector(p, "burn")}
                        className="group flex w-full items-center justify-between gap-2.5 px-4 py-2.5 text-left text-xs transition hover:bg-[var(--surface-base)]/75"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2.5">
                          <span className="w-4 shrink-0 font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                            {idx + 1}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-medium text-[var(--text-primary)] group-hover:text-[var(--accent)]">
                              {p.projectName}
                            </div>
                            {pct > 0 ? (
                              <div className="mt-1 h-1 w-full max-w-[140px] overflow-hidden rounded-full bg-[var(--surface-subtle)]">
                                <div
                                  className="h-full rounded-full bg-[var(--accent)]/75"
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                            ) : (
                              <div className="text-[10.5px] text-[var(--text-muted)]">
                                {p.sessionCountInRange} 次会话
                              </div>
                            )}
                          </div>
                        </div>
                        <div className="shrink-0 text-right font-mono tabular-nums">
                          <div className="text-[11.5px] font-medium text-[var(--text-primary)]">
                            {p.periodTokens > 0
                              ? formatTokenCount(p.periodTokens)
                              : `${p.sessionCountInRange} 会话`}
                          </div>
                          <div className="text-[10px] text-[var(--text-muted)]">
                            {p.burnSharePct > 0
                              ? `${p.burnSharePct.toFixed(0)}%`
                              : ""}
                            {delta ? ` · ${delta.label}` : ""}
                          </div>
                        </div>
                      </button>
                    );
                  });
                })()
              )}
            </div>
          </div>

          {/* Card 3: Track / Group Burn Top 5 */}
          <div className="flex flex-col rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
              <div className="flex items-baseline gap-2">
                <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                  赛道算力 Top 5
                </h3>
                <span className="font-mono text-[11px] text-[var(--text-muted)]">
                  {wallGroupBurnRows.length}
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setGroupLens("burn");
                  setTarget("groups");
                }}
                className="inline-flex items-center gap-0.5 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--accent)]"
              >
                完整榜
                <ArrowRight className="h-3 w-3" />
              </button>
            </div>
            <div className="flex-1 divide-y divide-[var(--border-hairline)]">
              {wallGroupBurnRows.length === 0 ? (
                <div className="px-4 py-10 text-center text-xs text-[var(--text-muted)]">
                  本期暂无活跃赛道
                </div>
              ) : (
                wallGroupBurnRows.slice(0, 5).map((g, idx) => (
                  <button
                    key={g.groupKey}
                    type="button"
                    onClick={() => {
                      setGroupFilter(g.groupKey);
                      setProjectLens("burn");
                      setTarget("projects");
                    }}
                    className="group flex w-full items-center justify-between gap-2.5 px-4 py-2.5 text-left text-xs transition hover:bg-[var(--surface-base)]/75"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="w-4 shrink-0 font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                        {idx + 1}
                      </span>
                      <div className="min-w-0">
                        <div className="truncate font-medium text-[var(--text-primary)] group-hover:text-[var(--accent)]">
                          {g.groupLabel}
                        </div>
                        <div className="truncate text-[10.5px] text-[var(--text-muted)]">
                          {g.projectCount} 项目 · {g.totalCommits} 提交 ·{" "}
                          {g.totalSessions} 会话
                        </div>
                      </div>
                    </div>
                    <div className="shrink-0 text-right font-mono tabular-nums">
                      <div className="text-[11.5px] font-medium text-[var(--text-primary)]">
                        {g.totalTokens > 0
                          ? formatTokenCount(g.totalTokens)
                          : "—"}
                      </div>
                      <div className="text-[10px] text-[var(--text-muted)]">
                        {g.burnSharePct.toFixed(0)}%
                      </div>
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>

          {/* Card 4: Potential Gems Top 5 */}
          <div className="flex flex-col rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
              <div className="flex items-baseline gap-2">
                <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                  潜力遗珠 Top 5
                </h3>
                <span className="font-mono text-[11px] text-[var(--text-muted)]">
                  {wallPotentialRows.length}
                </span>
              </div>
              <button
                type="button"
                onClick={() => openFullProjectLens("potential")}
                className="inline-flex items-center gap-0.5 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--accent)]"
              >
                完整榜
                <ArrowRight className="h-3 w-3" />
              </button>
            </div>
            <div className="flex-1 divide-y divide-[var(--border-hairline)]">
              {wallPotentialRows.length === 0 ? (
                <div className="px-4 py-10 text-center text-xs text-[var(--text-muted)]">
                  当前没有符合条件的低投高潜遗珠
                </div>
              ) : (
                wallPotentialRows.slice(0, 5).map((p, idx) => (
                  <button
                    key={p.projectId}
                    type="button"
                    onClick={() => openProjectInspector(p, "potential")}
                    className="group flex w-full items-center justify-between gap-2.5 px-4 py-2.5 text-left text-xs transition hover:bg-[var(--surface-base)]/75"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="w-4 shrink-0 font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                        {idx + 1}
                      </span>
                      <div className="min-w-0">
                        <div className="truncate font-medium text-[var(--text-primary)] group-hover:text-[var(--accent)]">
                          {p.projectName}
                        </div>
                        <div className="truncate text-[10.5px] text-[var(--text-muted)]">
                          {p.idleDays !== null ? `闲置 ${p.idleDays} 天` : "待启动"}
                          {" · "}未结待改 {p.lifetimeOpenChanges}
                        </div>
                      </div>
                    </div>
                    <span
                      className={`shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${restrainedGradeClass(
                        p.potential.grade
                      )}`}
                    >
                      {p.potential.grade} {p.potential.score}
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>

          {/* Card 5: Risk Warnings Top 5 */}
          <div className="flex flex-col rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
              <div className="flex items-baseline gap-2">
                <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                  风险预警 Top 5
                </h3>
                <span
                  className={`font-mono text-[11px] ${
                    wallRiskRows.length > 0
                      ? "text-rose-500"
                      : "text-[var(--text-muted)]"
                  }`}
                >
                  {wallRiskRows.length}
                </span>
              </div>
              <button
                type="button"
                onClick={() => openFullProjectLens("risk")}
                className="inline-flex items-center gap-0.5 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--accent)]"
              >
                完整榜
                <ArrowRight className="h-3 w-3" />
              </button>
            </div>
            <div className="flex-1 divide-y divide-[var(--border-hairline)]">
              {wallRiskRows.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-1.5 px-4 py-10 text-xs text-[var(--text-muted)]">
                  <CheckCircle2 className="h-5 w-5 text-emerald-500/80" />
                  <span>当前无中高危风险项目</span>
                </div>
              ) : (
                wallRiskRows.slice(0, 5).map((p, idx) => {
                  const topRisk =
                    p.risk.factors.find((f) => f.tone === "negative") ??
                    p.risk.factors.find((f) => f.tone === "warning") ??
                    p.risk.factors[0];
                  return (
                    <button
                      key={p.projectId}
                      type="button"
                      onClick={() => openProjectInspector(p, "risk")}
                      className="group flex w-full items-center justify-between gap-2.5 px-4 py-2.5 text-left text-xs transition hover:bg-[var(--surface-base)]/75"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span className="w-4 shrink-0 font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                          {idx + 1}
                        </span>
                        <div className="min-w-0">
                          <div className="truncate font-medium text-[var(--text-primary)] group-hover:text-[var(--accent)]">
                            {p.projectName}
                          </div>
                          <div className="truncate text-[10.5px] text-[var(--text-muted)]">
                            {topRisk?.label || p.risk.verdict}
                          </div>
                        </div>
                      </div>
                      <span
                        className={`shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${restrainedGradeClass(
                          p.risk.grade,
                          true
                        )}`}
                      >
                        {p.risk.grade} {p.risk.score}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* Card 6: Bloated / High-Burn Sessions Top 5 */}
          <div className="flex flex-col rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-2.5">
              <div className="flex items-center gap-2">
                <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                  问题 / 高耗会话
                </h3>
                <div className="inline-flex rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[10.5px]">
                  <button
                    type="button"
                    onClick={() => setWallSessionMode("bloat")}
                    className={`rounded px-1.5 py-0.5 font-medium transition ${
                      effectiveWallSessionMode === "bloat"
                        ? "bg-[var(--surface-panel)] text-[var(--text-primary)]"
                        : "text-[var(--text-muted)]"
                    }`}
                  >
                    膨胀 {wallBloatSessions.length}
                  </button>
                  <button
                    type="button"
                    onClick={() => setWallSessionMode("burn")}
                    className={`rounded px-1.5 py-0.5 font-medium transition ${
                      effectiveWallSessionMode === "burn"
                        ? "bg-[var(--surface-panel)] text-[var(--text-primary)]"
                        : "text-[var(--text-muted)]"
                    }`}
                  >
                    高耗
                  </button>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSessionLens(effectiveWallSessionMode);
                  setTarget("sessions");
                }}
                className="inline-flex items-center gap-0.5 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--accent)]"
              >
                完整榜
                <ArrowRight className="h-3 w-3" />
              </button>
            </div>
            <div className="flex-1 divide-y divide-[var(--border-hairline)]">
              {wallSessionList.length === 0 ? (
                <div className="px-4 py-10 text-center text-xs text-[var(--text-muted)]">
                  当前范围暂无高耗或膨胀会话
                </div>
              ) : (
                wallSessionList.slice(0, 5).map((s, idx) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => onInspect({ kind: "session", session: s })}
                    className="group flex w-full items-center justify-between gap-2.5 px-4 py-2.5 text-left text-xs transition hover:bg-[var(--surface-base)]/75"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="w-4 shrink-0 font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                        {idx + 1}
                      </span>
                      <div className="min-w-0">
                        <div className="truncate font-medium text-[var(--text-primary)] group-hover:text-[var(--accent)]">
                          {s.title}
                        </div>
                        <div className="flex items-center gap-1.5 truncate text-[10.5px] text-[var(--text-muted)]">
                          <span className="font-mono">
                            {engineShortTag(s.engine as AiEngine)}
                          </span>
                          <span className="truncate">
                            {s.projectName || "未归属"}
                          </span>
                          {s.isContextWindowOnly && (
                            <span className="rounded bg-[var(--surface-subtle)] px-1 text-[9.5px]">
                              窗口
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="shrink-0 text-right font-mono tabular-nums">
                      {effectiveWallSessionMode === "bloat" ? (
                        <span
                          className={`rounded-md px-1.5 py-0.5 text-[11px] font-semibold ${restrainedGradeClass(
                            s.bloat.grade,
                            true
                          )}`}
                        >
                          {s.bloat.grade} {s.bloat.score}
                        </span>
                      ) : (
                        <span className="text-[11.5px] font-medium text-[var(--text-primary)]">
                          {formatTokenCount(s.metricTokens)}
                        </span>
                      )}
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>
        </section>
      ) : (
        /* Full Single-Board Table */
        <section className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
          {target === "projects" && projectRows.length > 0 && (
            <div className="border-b border-[var(--border-hairline)]">
              <button type="button" aria-expanded={scatterExpanded}
                onClick={() => setShowScatter(!scatterExpanded)}
                className="flex w-full items-center gap-2 px-5 py-3 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]">
                <ChevronDown className={`size-3.5 transition-transform ${scatterExpanded ? "" : "-rotate-90"}`} />
                投入 × 产出
                <span className="font-normal text-[var(--text-muted)]">{projectRows.length} 个项目</span>
              </button>
              {scatterExpanded && (
                <div className="px-5 pb-4">
                  <ScatterPlot points={projectRows.map(p => ({
                    key: p.projectId, label: p.projectName, group: p.groupName || "未分组",
                    tokens: p.periodTokens, sessions: p.sessionCountInRange,
                    score: p.value.score, commits: p.periodCommits, project: p,
                  }))} onSelect={point => openProjectInspector(point.project, projectLens)} />
                </div>
              )}
            </div>
          )}
          {target === "sessions" && sessionScatterPoints.length > 0 && (
            <div className="border-b border-[var(--border-hairline)]">
              <button
                type="button"
                aria-expanded={sessionScatterExpanded}
                onClick={() => setShowSessionScatter(!sessionScatterExpanded)}
                className="flex w-full items-center gap-2 px-5 py-3 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
              >
                <ChevronDown
                  className={`size-3.5 transition-transform ${
                    sessionScatterExpanded ? "" : "-rotate-90"
                  }`}
                />
                轮次 × 消耗
                <span className="font-normal text-[var(--text-muted)]">
                  {sessionScatterPoints.length} 条可计量会话
                </span>
              </button>
              {sessionScatterExpanded && (
                <div className="px-5 pb-4">
                  <SessionScatterPlot
                    points={sessionScatterPoints}
                    onSelect={(pt) =>
                      onInspect({ kind: "session", session: pt.session })
                    }
                  />
                </div>
              )}
            </div>
          )}
          {target === "projects" ? (
            projectRows.length === 0 ? (
              <div className="px-5 py-14 text-center text-xs text-[var(--text-muted)]">
                {projectLens === "risk"
                  ? "当前无中高危风险项目，状态良好"
                  : projectLens === "burn"
                  ? "本期暂无产生算力或会话的项目"
                  : "当前口径与筛选条件下暂无项目上榜"}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--border-hairline)] text-[11px] font-medium text-[var(--text-muted)]">
                      <th className="w-12 py-2.5 pr-2 pl-5">#</th>
                      <th className="px-3 py-2.5">项目</th>
                      <th className="px-3 py-2.5 text-right">
                        {projectLens === "burn" ? "算力占比" : "评级 / 得分"}
                      </th>
                      <th className="px-3 py-2.5 text-right">产出与协作</th>
                      <th className="px-3 py-2.5 text-right">算力消耗与变化</th>
                      <th className="w-10 py-2.5 pr-5 pl-2" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-hairline)]">
                    {projectRows.map((p: ProjectRankRecord, idx) => {
                      const lensScore = getProjectLensScore(p, projectLens);
                      const delta = formatTokenDeltaBadge(p);
                      const barPct =
                        p.periodTokens > 0
                          ? Math.max(
                              4,
                              (p.periodTokens * 100) / maxProjectTokens
                            )
                          : 0;
                      const isRisk = projectLens === "risk";
                      return (
                        <tr
                          key={p.projectId}
                          onClick={() => openProjectInspector(p, projectLens)}
                          className="group cursor-pointer transition hover:bg-[var(--surface-base)]/75"
                        >
                          <td className="py-3 pr-2 pl-5 font-mono text-[11.5px] tabular-nums text-[var(--text-muted)]">
                            {idx + 1}
                          </td>
                          <td className="px-3 py-3">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-medium text-[var(--text-primary)] group-hover:text-[var(--accent)]">
                                {p.projectName}
                              </span>
                              {p.groupName && (
                                <span className="text-[11px] text-[var(--text-muted)]">
                                  {p.groupName}
                                </span>
                              )}
                              {p.valueTier && (
                                <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                                  {valueTierLabel(p.valueTier)}
                                </span>
                              )}
                              {p.stage === "archived" && (
                                <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                                  归档
                                </span>
                              )}
                            </div>
                            {lensScore?.verdict && (
                              <div className="mt-0.5 max-w-[420px] truncate text-[11px] text-[var(--text-muted)]">
                                {lensScore.verdict}
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-3 text-right font-mono tabular-nums">
                            {projectLens === "burn" || !lensScore ? (
                              <span className="text-[var(--text-secondary)]">
                                {p.burnSharePct.toFixed(1)}%
                              </span>
                            ) : (
                              <span
                                className={`inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[11px] font-semibold ${restrainedGradeClass(
                                  lensScore.grade,
                                  isRisk
                                )}`}
                              >
                                <span>{lensScore.grade}</span>
                                <span>{lensScore.score}</span>
                              </span>
                            )}
                          </td>
                          <td className="px-3 py-3 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                            <div>
                              {p.periodCommits} 提交 · {p.sessionCountInRange}{" "}
                              会话
                            </div>
                            <div className="mt-0.5 text-[10.5px] text-[var(--text-muted)]">
                              {p.idleDays !== null && p.idleDays >= 7
                                ? `已闲置 ${p.idleDays} 天`
                                : `待改 ${p.lifetimeOpenChanges} · 已完 ${p.lifetimeDoneChanges}`}
                            </div>
                          </td>
                          <td className="px-3 py-3 text-right font-mono tabular-nums">
                            <div className="inline-flex items-baseline gap-2">
                              <span className="text-[var(--text-primary)]">
                                {p.periodTokens > 0
                                  ? formatTokenCount(p.periodTokens)
                                  : "—"}
                              </span>
                              {delta && (
                                <span className="text-[10.5px] text-[var(--text-muted)]">
                                  {delta.label}
                                </span>
                              )}
                            </div>
                            {barPct > 0 && (
                              <div className="mt-1 ml-auto h-1 w-24 overflow-hidden rounded-full bg-[var(--surface-subtle)]">
                                <div
                                  className="h-full rounded-full bg-[var(--accent)]/75"
                                  style={{ width: `${barPct}%` }}
                                />
                              </div>
                            )}
                          </td>
                          <td className="py-3 pr-5 pl-2 text-right">
                            <ChevronRight className="inline h-3.5 w-3.5 text-[var(--text-muted)] opacity-40 transition group-hover:translate-x-0.5 group-hover:opacity-100" />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )
          ) : target === "groups" ? (
            groupRows.length === 0 ? (
              <div className="px-5 py-14 text-center text-xs text-[var(--text-muted)]">
                暂无赛道汇总数据
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--border-hairline)] text-[11px] font-medium text-[var(--text-muted)]">
                      <th className="w-12 py-2.5 pr-2 pl-5">#</th>
                      <th className="px-3 py-2.5">赛道 / 分组</th>
                      <th className="px-3 py-2.5 text-right">
                        均分（价值 / ROI）
                      </th>
                      <th className="px-3 py-2.5 text-right">产出与会话</th>
                      <th className="px-3 py-2.5 text-right">算力消耗与占比</th>
                      <th className="w-10 py-2.5 pr-5 pl-2" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-hairline)]">
                    {groupRows.map((g, idx) => {
                      const barPct =
                        g.totalTokens > 0
                          ? Math.max(4, (g.totalTokens * 100) / maxGroupTokens)
                          : 0;
                      return (
                        <tr
                          key={g.groupKey}
                          onClick={() => {
                            const meta = GROUP_LENSES.find(
                              (l) => l.id === groupLens
                            );
                            if (meta) setProjectLens(meta.mappedProjectLens);
                            setGroupFilter(g.groupKey);
                            setSearch("");
                            setTarget("projects");
                          }}
                          className="group cursor-pointer transition hover:bg-[var(--surface-base)]/75"
                        >
                          <td className="py-3 pr-2 pl-5 font-mono text-[11.5px] tabular-nums text-[var(--text-muted)]">
                            {idx + 1}
                          </td>
                          <td className="px-3 py-3">
                            <div className="flex items-center gap-2">
                              <span className="font-medium text-[var(--text-primary)] group-hover:text-[var(--accent)]">
                                {g.groupLabel}
                              </span>
                              <span className="font-mono text-[11px] text-[var(--text-muted)]">
                                {g.projectCount} 个项目（{g.activeCount} 活跃）
                              </span>
                              {g.highRiskCount > 0 && (
                                <span className="rounded bg-rose-500/10 px-1.5 py-0.5 text-[10px] text-rose-600 dark:text-rose-400">
                                  {g.highRiskCount} 高危
                                </span>
                              )}
                            </div>
                            {g.champions.length > 0 && (
                              <div className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                                代表项目：
                                {g.champions
                                  .slice(0, 3)
                                  .map((c) => c.projectName)
                                  .join(" · ")}
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-3 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                            价值 {Math.round(g.avgValueScore)} · ROI{" "}
                            {Math.round(g.avgRoiScore)}
                          </td>
                          <td className="px-3 py-3 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                            {g.totalCommits} 提交 · {g.totalSessions} 会话
                          </td>
                          <td className="px-3 py-3 text-right font-mono tabular-nums">
                            <div className="inline-flex items-baseline gap-2">
                              <span className="text-[var(--text-primary)]">
                                {g.totalTokens > 0
                                  ? formatTokenCount(g.totalTokens)
                                  : "—"}
                              </span>
                              <span className="text-[10.5px] text-[var(--text-muted)]">
                                {g.burnSharePct.toFixed(1)}%
                              </span>
                            </div>
                            {barPct > 0 && (
                              <div className="mt-1 ml-auto h-1 w-24 overflow-hidden rounded-full bg-[var(--surface-subtle)]">
                                <div
                                  className="h-full rounded-full bg-[var(--accent)]/75"
                                  style={{ width: `${barPct}%` }}
                                />
                              </div>
                            )}
                          </td>
                          <td className="py-3 pr-5 pl-2 text-right">
                            <ChevronRight className="inline h-3.5 w-3.5 text-[var(--text-muted)] opacity-40 transition group-hover:translate-x-0.5 group-hover:opacity-100" />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )
          ) : sessionRows.length === 0 ? (
            <div className="px-5 py-14 text-center text-xs text-[var(--text-muted)]">
              {sessionLens === "bloat"
                ? "当前无中/高危膨胀会话，上下文纪律良好"
                : "当前筛选条件下暂无会话上榜"}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border-hairline)] text-[11px] font-medium text-[var(--text-muted)]">
                    <th className="w-12 py-2.5 pr-2 pl-5">#</th>
                    <th className="px-3 py-2.5">会话</th>
                    <th className="px-3 py-2.5">项目 / 引擎 / 模型</th>
                    <th className="px-3 py-2.5 text-right">
                      {isSessionScoredLens
                        ? sessionLens === "bloat"
                          ? "膨胀风险"
                          : "效率纪律"
                        : sessionLens === "activity"
                        ? "活跃深度"
                        : "口径 / 占比"}
                    </th>
                    <th className="px-3 py-2.5 text-right">消耗与缓存</th>
                    <th className="py-2.5 pr-5 pl-3 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-hairline)]">
                  {sessionRows.map((s, idx) => {
                    const isBloat = sessionLens === "bloat";
                    const score = isBloat ? s.bloat : s.discipline;
                    const barPct =
                      s.metricTokens > 0
                        ? Math.max(4, (s.metricTokens * 100) / maxSessionTokens)
                        : 0;
                    const canResume = Boolean(
                      (s.engine === "t3" && s.t3ThreadId) ||
                        (s.projectPath && s.sessionId)
                    );
                    return (
                      <tr
                        key={s.id}
                        onClick={() => onInspect({ kind: "session", session: s })}
                        className="group cursor-pointer transition hover:bg-[var(--surface-base)]/75"
                      >
                        <td className="py-3 pr-2 pl-5 font-mono text-[11.5px] tabular-nums text-[var(--text-muted)]">
                          {idx + 1}
                        </td>
                        <td className="max-w-[340px] px-3 py-3">
                          <div className="flex items-center gap-2">
                            <span
                              className="truncate font-medium text-[var(--text-primary)] group-hover:text-[var(--accent)]"
                              title={s.title}
                            >
                              {s.title}
                            </span>
                            {s.isGem && (
                              <span className="shrink-0 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent)]">
                                精华
                              </span>
                            )}
                            {s.isArchived && (
                              <span className="shrink-0 rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                                已归档
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                            {s.messages > 0
                              ? `${s.messages} 轮`
                              : `${s.activityUnits} ${s.activityUnitLabel}`}
                            {s.lastActiveTs > 0
                              ? ` · ${formatRelativeTime(
                                  new Date(s.lastActiveTs * 1000).toISOString()
                                )}`
                              : ""}
                          </div>
                        </td>
                        <td className="px-3 py-3">
                          <div className="max-w-[180px] truncate text-[var(--text-secondary)]">
                            {s.projectName || "未归属"}
                          </div>
                          <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                            <span>{engineShortTag(s.engine as AiEngine)}</span>
                            {s.model && (
                              <span className="max-w-[130px] truncate opacity-80">
                                {s.model}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-3 text-right font-mono tabular-nums">
                          {isSessionScoredLens ? (
                            <span
                              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-semibold ${restrainedGradeClass(
                                score.grade,
                                isBloat
                              )}`}
                            >
                              <span>{score.grade}</span>
                              <span>{score.score}</span>
                            </span>
                          ) : sessionLens === "activity" ? (
                            <span className="text-[var(--text-secondary)]">
                              {s.activityUnitLabel}
                            </span>
                          ) : s.isContextWindowOnly ? (
                            <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)]">
                              上下文窗口
                            </span>
                          ) : (
                            <span className="text-[var(--text-secondary)]">
                              {s.burnSharePct > 0
                                ? `${s.burnSharePct.toFixed(1)}%`
                                : "累计"}
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-3 text-right font-mono tabular-nums">
                          <div className="inline-flex items-baseline gap-2">
                            <span className="text-[var(--text-primary)]">
                              {s.metricTokens > 0
                                ? formatTokenCount(s.metricTokens)
                                : "—"}
                            </span>
                            {s.cacheHitRate !== null && (
                              <span className="text-[10.5px] text-[var(--text-muted)]">
                                {Math.round(s.cacheHitRate * 100)}%
                              </span>
                            )}
                          </div>
                          {barPct > 0 && (
                            <div className="mt-1 ml-auto h-1 w-20 overflow-hidden rounded-full bg-[var(--surface-subtle)]">
                              <div
                                className="h-full rounded-full bg-[var(--accent)]/75"
                                style={{ width: `${barPct}%` }}
                              />
                            </div>
                          )}
                        </td>
                        <td className="py-3 pr-5 pl-3 text-right">
                          {canResume ? (
                            <button
                              type="button"
                              onClick={(e) => void handleResumeSession(e, s)}
                              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                            >
                              <Play className="h-2.5 w-2.5" />
                              {s.engine === "t3" ? "聚焦" : "唤起"}
                            </button>
                          ) : (
                            <ChevronRight className="inline h-3.5 w-3.5 text-[var(--text-muted)] opacity-40" />
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {(allFilteredSessions.length > sessionRows.length ||
                (!fullSessionsLoaded &&
                  (snapshot?.sessions.length ?? 0) >= 300)) && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] bg-[var(--surface-base)]/40 px-5 py-3 text-xs">
                  <span className="font-mono text-[11px] text-[var(--text-muted)]">
                    当前展示 {sessionRows.length} / {allFilteredSessions.length}{" "}
                    条
                    {!fullSessionsLoaded &&
                      (snapshot?.sessions.length ?? 0) >= 300 &&
                      "（默认仅拉取 Top 300 保持秒开）"}
                  </span>
                  <div className="flex items-center gap-2">
                    {allFilteredSessions.length > sessionRows.length && (
                      <button
                        type="button"
                        onClick={() => {
                          if (sessionLimit !== 0) {
                            setSessionLimit(0);
                            setSessionVisibleCap(
                              Math.max(100, sessionRows.length + 100)
                            );
                          } else {
                            setSessionVisibleCap((v) => v + 100);
                          }
                        }}
                        className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                      >
                        展开更多 (+100)
                      </button>
                    )}
                    {(!fullSessionsLoaded &&
                      (snapshot?.sessions.length ?? 0) >= 300) ||
                    allFilteredSessions.length > sessionRows.length ? (
                      <button
                        type="button"
                        data-testid="rankings-load-all-sessions"
                        onClick={() => {
                          setSessionLimit(0);
                          setSessionVisibleCap(5000);
                          if (!fullSessionsLoaded) {
                            onRequestFullSessions?.();
                          }
                        }}
                        className="rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent)] transition hover:brightness-95"
                      >
                        {!fullSessionsLoaded &&
                        (snapshot?.sessions.length ?? 0) >= 300
                          ? "拉取完整会话榜"
                          : `显示全部 (${allFilteredSessions.length})`}
                      </button>
                    ) : null}
                  </div>
                </div>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
