import {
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
  target?: "projects" | "groups" | "sessions";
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
  deepLink?: RankingsDeepLink | null;
  onDeepLinkConsumed?: () => void;
  onInspect: (target: InspectorTarget) => void;
  onOpenT3Thread?: (threadId: string) => void;
  onAdoptedDirectory: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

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
  deepLink,
  onDeepLinkConsumed,
  onInspect,
  onOpenT3Thread,
  onAdoptedDirectory,
  onToast,
}: RankingsViewProps) {
  const [target, setTarget] = useState<"projects" | "groups" | "sessions">(
    "projects"
  );
  const [projectLens, setProjectLens] = useState<ProjectRankingLens>("value");
  const [groupLens, setGroupLens] = useState<GroupRankingLens>("burn");
  const [sessionLens, setSessionLens] = useState<SessionRankingLens>("burn");

  // Project / Group filters (tucked cleanly into Popover)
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

  const [filterOpen, setFilterOpen] = useState<boolean>(false);
  const [unassignedOpen, setUnassignedOpen] = useState<boolean>(false);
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
      if (p.groupName?.trim()) set.add(p.groupName.trim());
    }
    return [...set].sort((a, b) => a.localeCompare(b, "zh-CN"));
  }, [snapshot]);

  const effectiveArchiveMode: ArchiveFilterMode = useMemo(() => {
    if (projectLens === "archived") return "only";
    if (archiveModeOverride) return archiveModeOverride;
    return snapshot?.isAllTime ? "include" : "exclude";
  }, [projectLens, archiveModeOverride, snapshot?.isAllTime]);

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

  const sessionRows = useMemo(() => {
    if (!snapshot) return [];
    return filterAndSortSessions(snapshot.sessions, {
      lens: sessionLens,
      engineFilter: sessionEngine,
      archiveFilter: sessionArchiveFilter,
      onlyGems,
      hideUnassigned,
      search,
      limit: sessionLimit,
    });
  }, [
    snapshot,
    sessionLens,
    sessionEngine,
    sessionArchiveFilter,
    onlyGems,
    hideUnassigned,
    search,
    sessionLimit,
  ]);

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

  const strategicLenses = PROJECT_LENSES.filter((l) => l.group === "strategic");
  const engineeringLenses = PROJECT_LENSES.filter(
    (l) => l.group === "engineering"
  );
  const activeLensDescription =
    target === "projects"
      ? PROJECT_LENSES.find((l) => l.id === projectLens)?.description
      : target === "groups"
      ? GROUP_LENSES.find((l) => l.id === groupLens)?.description
      : SESSION_LENSES.find((l) => l.id === sessionLens)?.description;

  const activeFilterCount =
    target === "sessions"
      ? (sessionEngine !== "all" ? 1 : 0) +
        (sessionArchiveFilter !== "all" ? 1 : 0) +
        (onlyGems ? 1 : 0) +
        (hideUnassigned ? 1 : 0)
      : (archiveModeOverride !== null ? 1 : 0) +
        (groupFilter !== "all" ? 1 : 0) +
        (excludeSandbox ? 1 : 0) +
        (projectLens === "archived" && includeMaintainedInArchived ? 1 : 0);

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

  const totalTokens = snapshot?.summary.totalTokensInRange ?? 0;
  const activeTokens = snapshot?.summary.activeProjectsTokens ?? 0;
  const archivedTokens = snapshot?.summary.archivedProjectsTokens ?? 0;
  const unassignedTokens = snapshot?.summary.unassignedTokens ?? 0;
  const unassignedBuckets = snapshot?.summary.unassignedBuckets ?? [];

  return (
    <div
      data-testid="report-rankings-view"
      className="mx-auto w-full max-w-[1360px] space-y-4"
    >
      {/* 1. Compact Unified Control Surface */}
      <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
        {/* Row 1: Target Switcher + Search + Filter Popover + Export */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
          <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
            <button
              type="button"
              data-testid="rankings-target-projects"
              onClick={() => setTarget("projects")}
              className={`rounded-md px-3 py-1 font-medium transition ${
                target === "projects"
                  ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              项目榜
            </button>
            <button
              type="button"
              data-testid="rankings-target-groups"
              onClick={() => setTarget("groups")}
              className={`rounded-md px-3 py-1 font-medium transition ${
                target === "groups"
                  ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              赛道榜
            </button>
            <button
              type="button"
              data-testid="rankings-target-sessions"
              onClick={() => setTarget("sessions")}
              className={`rounded-md px-3 py-1 font-medium transition ${
                target === "sessions"
                  ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              会话榜
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {groupFilter !== "all" && target === "projects" && (
              <span className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-1 text-xs font-medium text-[var(--accent)]">
                分组：{groupFilter === "__ungrouped__" ? "未分组" : groupFilter}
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
                    ? "搜索会话或项目..."
                    : target === "groups"
                    ? "搜索赛道..."
                    : "搜索项目或分组..."
                }
                className="w-44 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1.5 pr-7 pl-8 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)]"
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

            {/* Understated Filter Popover */}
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
                      {projectLens === "archived" && target === "projects" ? (
                        <label className="flex cursor-pointer items-center justify-between text-[var(--text-secondary)]">
                          <span>同时包含维护中项目</span>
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
                        projectLens !== "potential" && (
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

                      {target === "projects" && availableGroups.length > 0 && (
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
                        <span className="text-[var(--text-secondary)]">展示条数</span>
                        <select
                          value={sessionLimit}
                          onChange={(e) => setSessionLimit(Number(e.target.value))}
                          className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-xs text-[var(--text-primary)]"
                        >
                          <option value={20}>Top 20</option>
                          <option value={50}>Top 50</option>
                          <option value={100}>Top 100</option>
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

        {/* Row 2: Clean Lens Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] px-5 py-2.5 text-xs">
          {target === "projects" ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-1 text-[11px] font-medium text-[var(--text-muted)]">
                战略
              </span>
              {strategicLenses.map((l) => {
                const active = projectLens === l.id;
                const count =
                  l.id === "potential"
                    ? snapshot?.summary.potentialCandidates
                    : l.id === "archived"
                    ? snapshot?.summary.archivedProjects
                    : undefined;
                return (
                  <button
                    key={l.id}
                    type="button"
                    data-testid={`project-lens-${l.id}`}
                    onClick={() => setProjectLens(l.id)}
                    className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                      active
                        ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {l.label}
                    {typeof count === "number" && count > 0 && (
                      <span className="font-mono text-[10.5px] opacity-75">
                        {count}
                      </span>
                    )}
                  </button>
                );
              })}

              <span className="mx-1.5 h-3.5 w-px bg-[var(--border-hairline)]" />

              <span className="mr-1 text-[11px] font-medium text-[var(--text-muted)]">
                工程
              </span>
              {engineeringLenses.map((l) => {
                const active = projectLens === l.id;
                const riskCount =
                  l.id === "risk" ? snapshot?.summary.highRiskProjects : undefined;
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
                    {typeof riskCount === "number" && riskCount > 0 && (
                      <span className="font-mono text-[10.5px] text-rose-500">
                        {riskCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ) : target === "groups" ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {GROUP_LENSES.map((l) => (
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
      </section>

      {/* 2. Compact 1-Line Portfolio Quadrants + 100% Burn Attribution Strip (Projects only) */}
      {target === "projects" && snapshot && (quadrants || totalTokens > 0) && (
        <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-5 py-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-3">
            {/* Compact 4-Quadrant Quick Jumpers */}
            {quadrants && (
              <div className="flex flex-wrap items-center gap-3">
                {(
                  [
                    {
                      label: "核心明星",
                      count: quadrants.stars.length,
                      lens: "value" as const,
                    },
                    {
                      label: "潜力遗珠",
                      count: quadrants.potentials.length,
                      lens: "potential" as const,
                    },
                    {
                      label: "重点盯防",
                      count: quadrants.watch.length,
                      lens: "risk" as const,
                    },
                    {
                      label: "功成归档",
                      count: quadrants.archivedWins.length,
                      lens: "archived" as const,
                    },
                  ] as const
                ).map((q) => (
                  <button
                    key={q.label}
                    type="button"
                    onClick={() => setProjectLens(q.lens)}
                    className={`inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 transition hover:bg-[var(--surface-subtle)] ${
                      projectLens === q.lens
                        ? "font-semibold text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)]"
                    }`}
                  >
                    <span>{q.label}</span>
                    <span className="font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                      {q.count}
                    </span>
                  </button>
                ))}
              </div>
            )}

            {/* 100% Burn Attribution Summary */}
            {totalTokens > 0 && (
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
                    未纳管 {((unassignedTokens * 100) / totalTokens).toFixed(0)}%
                    {unassignedBuckets.length > 0 &&
                      (unassignedOpen ? (
                        <ChevronUp className="h-3 w-3" />
                      ) : (
                        <ChevronDown className="h-3 w-3" />
                      ))}
                  </button>
                )}
              </div>
            )}
          </div>

          {unassignedOpen && unassignedBuckets.length > 0 && (
            <div className="mt-3 grid grid-cols-1 gap-2 border-t border-[var(--border-hairline)] pt-3 md:grid-cols-2">
              {unassignedBuckets.map((b) => (
                <div
                  key={b.cwd ?? b.folderName}
                  className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2"
                >
                  <div className="min-w-0">
                    <div className="truncate font-medium text-[var(--text-primary)]">
                      {b.folderName}
                    </div>
                    <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                      {formatTokenCount(b.totalTokens)} · {b.sessionCount} 会话
                    </div>
                  </div>
                  {b.cwd && (
                    <button
                      type="button"
                      disabled={busyAdoptCwd === b.cwd}
                      onClick={() => void handleAdoptDir(b.cwd!, b.folderName)}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)] disabled:opacity-50"
                    >
                      <FolderPlus className="h-3 w-3" />
                      一键纳管
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* 3. Crisp Fixed-Rhythm Ranked Table (Click row -> Right InspectorDrawer) */}
      <section className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
        {loading && !snapshot ? (
          <div className="space-y-2 p-5">
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <div
                key={i}
                className="h-11 animate-pulse rounded-lg bg-[var(--surface-subtle)]/60"
              />
            ))}
          </div>
        ) : target === "projects" ? (
          projectRows.length === 0 ? (
            <div className="px-5 py-14 text-center text-xs text-[var(--text-muted)]">
              当前口径与筛选条件下暂无项目上榜
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border-hairline)] text-[11px] font-medium text-[var(--text-muted)]">
                    <th className="w-12 py-2.5 pr-2 pl-5">#</th>
                    <th className="px-3 py-2.5">项目</th>
                    <th className="px-3 py-2.5 text-right">评级 / 得分</th>
                    <th className="px-3 py-2.5 text-right">产出与协作</th>
                    <th className="px-3 py-2.5 text-right">算力消耗与占比</th>
                    <th className="w-10 py-2.5 pr-5 pl-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-hairline)]">
                  {projectRows.map((p: ProjectRankRecord, idx) => {
                    const lensScore = getProjectLensScore(p, projectLens);
                    const delta = formatTokenDeltaBadge(p);
                    const barPct =
                      p.periodTokens > 0
                        ? Math.max(4, (p.periodTokens * 100) / maxProjectTokens)
                        : 0;
                    const isRisk = projectLens === "risk";
                    return (
                      <tr
                        key={p.projectId}
                        onClick={() =>
                          onInspect({
                            kind: "project",
                            project: p,
                            reportItem: reportById.get(p.projectId) ?? null,
                            lens: projectLens,
                          })
                        }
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
                            {p.periodCommits} 提交 · {p.sessionCountInRange} 会话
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
                    <th className="px-3 py-2.5 text-right">均分（价值 / ROI）</th>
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
            当前筛选条件下暂无会话上榜
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--border-hairline)] text-[11px] font-medium text-[var(--text-muted)]">
                  <th className="w-12 py-2.5 pr-2 pl-5">#</th>
                  <th className="px-3 py-2.5">会话</th>
                  <th className="px-3 py-2.5">项目 / 引擎</th>
                  <th className="px-3 py-2.5 text-right">评分</th>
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
                        <div className="max-w-[160px] truncate text-[var(--text-secondary)]">
                          {s.projectName || "未归属"}
                        </div>
                        <div className="mt-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                          {engineShortTag(s.engine as AiEngine)}
                        </div>
                      </td>
                      <td className="px-3 py-3 text-right font-mono tabular-nums">
                        <span
                          className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-semibold ${restrainedGradeClass(
                            score.grade,
                            isBloat
                          )}`}
                        >
                          <span>{score.grade}</span>
                          <span>{score.score}</span>
                        </span>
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
          </div>
        )}
      </section>
    </div>
  );
}
