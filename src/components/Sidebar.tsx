import { isArchived } from "../lib/archive";
import {
  Blocks,
  ChevronDown,
  ChevronRight,
  FileBarChart2,
  FolderKanban,
  Layers,
  Pin,
  RefreshCw,
  Settings,
  Square,
  Star,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { ENGINE_DOT_CLASS, engineShortTag } from "../lib/aiEngine";
import { formatRelativeTime } from "../lib/promptBundle";
import {
  matchProjectAlertStatus,
  type CrossEngineAlertSummary,
} from "../lib/unifiedRadar";
import { effectiveLastActiveTs } from "../lib/overviewUtils";
import {
  STAGE_META,
  projectTitle,
  type AgentStealthOverview,
  type AiEngine,
  type BookmarkRecord,
  type ProjectView,
  type ScanProgressEvent,
  type T3ProjectActivitySummary,
} from "../types";

export type NavTab =
  | "overview"
  | "pool"
  | "sessions"
  | "report"
  | "assets"
  | "settings";

const PINS_COLLAPSED_KEY = "ai-pm-sidebar-pins-collapsed-v1";
const FAVS_COLLAPSED_KEY = "ai-pm-sidebar-favs-collapsed-v1";

export function Sidebar({
  activeTab,
  selectedProjectId = null,
  inspectedProjectId = null,
  onSelectTab,
  onOpenPinnedProject,
  bookmarkedSessions = [],
  onOpenBookmarkedSession,
  onOpenFavorites,
  updateRadarOutdatedCount = 0,
  projects,
  stealthOverview = null,
  t3ActivityMap = null,
  enabledAiEngines = ["claude", "agy", "t3"],
  stealthHiddenCount,
  stealthUnreadCount = 0,
  crossEngineAlerts = null,
  cliBoundCount = 0,
  cliAlertCount = 0,
  scanning,
  bgRefreshing = false,
  scanCancelling = false,
  scanProgress = null,
  lastScannedAt,
  onRefreshAll,
  onCancelScan,
  collapsed,
}: {
  activeTab: NavTab;
  selectedProjectId?: string | null;
  inspectedProjectId?: string | null;
  onSelectTab: (tab: NavTab) => void;
  onOpenPinnedProject?: (projectId: string) => void;
  bookmarkedSessions?: BookmarkRecord[];
  onOpenBookmarkedSession?: (bookmark: BookmarkRecord) => void;
  onOpenFavorites?: () => void;
  updateRadarOutdatedCount?: number;
  projects: ProjectView[];
  stealthOverview?: AgentStealthOverview | null;
  t3ActivityMap?: Record<string, T3ProjectActivitySummary> | null;
  enabledAiEngines?: AiEngine[];
  stealthHiddenCount: number;
  stealthUnreadCount?: number;
  crossEngineAlerts?: CrossEngineAlertSummary | null;
  cliBoundCount?: number;
  cliAlertCount?: number;
  scanning: boolean;
  bgRefreshing?: boolean;
  scanCancelling?: boolean;
  scanProgress?: ScanProgressEvent | null;
  lastScannedAt: string | null;
  onRefreshAll: () => void;
  onCancelScan?: () => void;
  collapsed: boolean;
}) {
  const [pinsCollapsed, setPinsCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(PINS_COLLAPSED_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [favsCollapsed, setFavsCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(FAVS_COLLAPSED_KEY) === "1";
    } catch {
      return false;
    }
  });

  useEffect(() => {
    try {
      window.localStorage.setItem(PINS_COLLAPSED_KEY, pinsCollapsed ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  }, [pinsCollapsed]);

  useEffect(() => {
    try {
      window.localStorage.setItem(FAVS_COLLAPSED_KEY, favsCollapsed ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  }, [favsCollapsed]);

  const nonArchivedProjects = projects.filter((p) => !isArchived(p));
  const nonArchivedCount = nonArchivedProjects.length;
  const claudeEnabled = enabledAiEngines.includes("claude");
  const sessionAlertCount = crossEngineAlerts
    ? crossEngineAlerts.blockedCount + crossEngineAlerts.redlineCount
    : claudeEnabled
    ? stealthUnreadCount
    : 0;
  const sessionRunningCount = crossEngineAlerts?.runningCount ?? 0;
  const sessionTooltipParts: string[] = [];
  if (crossEngineAlerts) {
    if (crossEngineAlerts.blockedCount > 0) {
      sessionTooltipParts.push(`待介入 ${crossEngineAlerts.blockedCount}`);
    }
    if (crossEngineAlerts.runningCount > 0) {
      sessionTooltipParts.push(`运行中 ${crossEngineAlerts.runningCount}`);
    }
    if (crossEngineAlerts.redlineCount > 0) {
      sessionTooltipParts.push(`上下文红线 ${crossEngineAlerts.redlineCount}`);
    }
  }
  if (stealthHiddenCount > 0) {
    sessionTooltipParts.push(`Claude 已归档 ${stealthHiddenCount}`);
  }
  const sessionTooltip =
    sessionTooltipParts.length > 0
      ? `会话 · ${sessionTooltipParts.join(" · ")}`
      : "会话";

  type NavItemDef = {
    id: NavTab;
    label: string;
    icon: typeof FolderKanban;
    badge?: number;
    badgeTone?: string;
    tooltip?: string;
  };

  const coreNavItems: NavItemDef[] = [
    {
      id: "overview",
      label: "项目",
      icon: FolderKanban,
      tooltip:
        nonArchivedCount > 0
          ? `项目 · 活跃 ${nonArchivedCount} 个`
          : "项目",
    },
    {
      id: "sessions",
      label: "会话",
      icon: Layers,
      badge:
        sessionAlertCount > 0
          ? sessionAlertCount
          : sessionRunningCount > 0
          ? sessionRunningCount
          : undefined,
      badgeTone:
        sessionAlertCount > 0
          ? "bg-rose-500 text-white font-semibold"
          : sessionRunningCount > 0
          ? "bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 font-semibold"
          : undefined,
      tooltip: sessionTooltip,
    },
  ];

  const combinedAssetsAlertCount = updateRadarOutdatedCount + cliAlertCount;
  const assetTooltipParts: string[] = [];
  if (updateRadarOutdatedCount > 0) {
    assetTooltipParts.push(`${updateRadarOutdatedCount} 项资产待更新`);
  }
  if (cliBoundCount > 0) {
    assetTooltipParts.push(`已绑定 ${cliBoundCount} 个项目 CLI`);
  }
  if (cliAlertCount > 0) {
    assetTooltipParts.push(`${cliAlertCount} 个 CLI 需关注`);
  }

  const assetNavItems: NavItemDef[] = [
    {
      id: "report",
      label: "复盘与统计",
      icon: FileBarChart2,
    },
    {
      id: "assets",
      label: "扩展与工具",
      icon: Blocks,
      badge:
        combinedAssetsAlertCount > 0 ? combinedAssetsAlertCount : undefined,
      badgeTone:
        combinedAssetsAlertCount > 0
          ? "border border-[var(--tone-warn-border)] bg-[var(--tone-warn-soft)] text-[var(--tone-warn)] font-semibold"
          : undefined,
      tooltip:
        assetTooltipParts.length > 0
          ? `扩展与工具 · ${assetTooltipParts.join(" · ")}`
          : "扩展与工具（插件 / MCP / Skills / CLI 工具箱）",
    },
  ];

  const settingsNavItem: NavItemDef = {
    id: "settings",
    label: "设置",
    icon: Settings,
  };

  const pinnedProjects = useMemo(() => {
    return projects
      .filter((p) => p.isPinned && !isArchived(p))
      .sort((a, b) => {
        const so = (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
        if (so !== 0) return so;
        return (
          effectiveLastActiveTs(b, stealthOverview, t3ActivityMap) -
          effectiveLastActiveTs(a, stealthOverview, t3ActivityMap)
        );
      })
      .slice(0, 8);
  }, [projects, stealthOverview, t3ActivityMap]);

  const renderNavButton = (item: NavItemDef) => {
    const Icon = item.icon;
    const active = activeTab === item.id && !selectedProjectId;
    const baseTip = item.tooltip ?? item.label;

    if (collapsed) {
      return (
        <button
          key={item.id}
          type="button"
          onClick={() => onSelectTab(item.id)}
          title={`${baseTip}${
            item.badge !== undefined ? ` · ${item.badge}` : ""
          }`}
          aria-label={item.label}
          aria-current={active ? "page" : undefined}
          className={`relative mx-auto flex h-9 w-9 items-center justify-center rounded-lg transition ${
            active
              ? "bg-[var(--accent-soft)] text-[var(--text-primary)] ring-1 ring-[var(--accent-border)]"
              : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          }`}
        >
          <Icon
            className={`h-4 w-4 ${active ? "text-[var(--accent)]" : ""}`}
          />
          {item.badge !== undefined && (
            <span
              className={`absolute -top-0.5 -right-0.5 flex h-[15px] min-w-[15px] items-center justify-center rounded-full px-0.5 font-mono text-[9px] leading-none font-semibold ${
                item.badgeTone ??
                (active
                  ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "bg-[var(--surface-subtle)] text-[var(--text-muted)]")
              }`}
            >
              {item.badge > 99 ? "99" : item.badge}
            </span>
          )}
        </button>
      );
    }

    return (
      <button
        key={item.id}
        type="button"
        onClick={() => onSelectTab(item.id)}
        title={item.tooltip}
        aria-current={active ? "page" : undefined}
        className={`relative flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-[13px] font-medium transition ${
          active
            ? "bg-[var(--accent-soft)] text-[var(--text-primary)] shadow-2xs"
            : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]/80 hover:text-[var(--text-primary)]"
        }`}
      >
        {active && (
          <span
            aria-hidden="true"
            className="absolute top-1.5 bottom-1.5 left-0.5 w-[3px] rounded-full bg-[var(--accent)]"
          />
        )}
        <span className="flex items-center gap-2.5">
          <Icon
            className={`h-3.5 w-3.5 shrink-0 transition-colors ${
              active ? "text-[var(--accent)]" : "opacity-75"
            }`}
          />
          {item.label}
        </span>
        {item.badge !== undefined && (
          <span
            className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] leading-none ${
              item.badgeTone ??
              (active
                ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                : "bg-[var(--surface-subtle)] text-[var(--text-muted)]")
            }`}
          >
            {item.badge}
          </span>
        )}
      </button>
    );
  };

  return (
    <aside
      data-testid="app-sidebar"
      className={`flex h-full shrink-0 flex-col border-r border-[var(--border-hairline)] bg-[var(--surface-sidebar)] transition-[width] duration-200 ${
        collapsed ? "w-14" : "w-52"
      }`}
    >
      {/* Navigation: Core Flow + Assets & Review + Pinned Projects + Settings */}
      <nav
        className={
          collapsed
            ? "flex min-h-0 flex-1 flex-col justify-between overflow-y-auto px-2 py-2.5"
            : "flex min-h-0 flex-1 flex-col justify-between overflow-y-auto px-2.5 py-2.5"
        }
      >
        <div className="space-y-3">
          {/* Group 1: Core Flow */}
          <div data-testid="sidebar-group-core">
            {!collapsed && (
              <div className="mb-1 px-2.5 text-[11px] font-semibold tracking-wider text-[var(--text-muted)] uppercase">
                日常
              </div>
            )}
            <div className={collapsed ? "space-y-1" : "space-y-0.5"}>
              {coreNavItems.map(renderNavButton)}
            </div>
          </div>

          {/* Group 2: Review & Assets */}
          <div
            data-testid="sidebar-group-assets"
            className={
              collapsed
                ? "border-t border-[var(--border-hairline)]/60 pt-2.5"
                : ""
            }
          >
            {!collapsed && (
              <div className="mb-1 px-2.5 text-[11px] font-semibold tracking-wider text-[var(--text-muted)] uppercase">
                统计与扩展
              </div>
            )}
            <div className={collapsed ? "space-y-1" : "space-y-0.5"}>
              {assetNavItems.map(renderNavButton)}
            </div>
          </div>

          {/* Group 3: Collapsible Pinned Projects Quick-Jump */}
          {!collapsed && pinnedProjects.length > 0 && onOpenPinnedProject && (
            <div
              data-testid="sidebar-pinned-section"
              className="border-t border-[var(--border-hairline)]/60 pt-2.5"
            >
              <button
                type="button"
                data-testid="sidebar-pinned-toggle"
                onClick={() => setPinsCollapsed((v) => !v)}
                className="mb-1 flex w-full items-center justify-between px-2 text-[11px] font-semibold tracking-wider text-[var(--text-muted)] uppercase transition hover:text-[var(--text-primary)]"
              >
                <span className="inline-flex items-center gap-1">
                  <Pin className="h-3 w-3 text-[var(--text-muted)]" />
                  置顶项目
                </span>
                {pinsCollapsed ? (
                  <ChevronRight className="h-3 w-3" />
                ) : (
                  <ChevronDown className="h-3 w-3" />
                )}
              </button>

              {!pinsCollapsed && (
                <div className="space-y-0.5">
                  {pinnedProjects.map((p) => {
                    const title = projectTitle(p);
                    const pending = p.openChangeCount + p.inProgressChangeCount;
                    const alertStatus = matchProjectAlertStatus(
                      p.path,
                      crossEngineAlerts
                    );
                    const isActive =
                      selectedProjectId === p.id ||
                      (!selectedProjectId &&
                        activeTab === "overview" &&
                        inspectedProjectId === p.id);
                    const dotCls =
                      alertStatus === "blocked"
                        ? "bg-rose-500"
                        : alertStatus === "redline"
                        ? "bg-amber-500"
                        : alertStatus === "running"
                        ? "bg-emerald-500"
                        : STAGE_META[p.stage].dotClass;

                    return (
                      <button
                        key={p.id}
                        type="button"
                        data-testid={`sidebar-pinned-project-${p.id}`}
                        onClick={() => onOpenPinnedProject(p.id)}
                        title={`${title}${
                          p.nextChange ? `\n下一步：${p.nextChange.title}` : ""
                        }`}
                        className={`flex w-full items-center justify-between gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                          isActive
                            ? "bg-[var(--accent-soft)] font-medium text-[var(--text-primary)]"
                            : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]/80 hover:text-[var(--text-primary)]"
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <span
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotCls}`}
                          />
                          <span className="truncate">{title}</span>
                        </span>
                        {pending > 0 && (
                          <span
                            className={`shrink-0 font-mono text-[10px] ${
                              p.highPriorityCount > 0
                                ? "font-semibold text-[var(--tone-danger)]"
                                : "text-[var(--text-muted)]"
                            }`}
                          >
                            {pending}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Group 4: Collapsible Bookmarked Sessions Quick-Jump */}
          {!collapsed &&
            bookmarkedSessions.length > 0 &&
            onOpenBookmarkedSession && (
              <div
                data-testid="sidebar-favorites-section"
                className="border-t border-[var(--border-hairline)]/60 pt-2.5"
              >
                <div className="mb-1 flex items-center justify-between px-2">
                  <button
                    type="button"
                    data-testid="sidebar-favorites-toggle"
                    onClick={() => setFavsCollapsed((v) => !v)}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold tracking-wider text-[var(--text-muted)] uppercase transition hover:text-[var(--text-primary)]"
                  >
                    <Star className="h-3 w-3 fill-amber-500 text-amber-500" />
                    <span>收藏会话</span>
                    <span className="font-mono text-[10px] opacity-75">
                      {bookmarkedSessions.length}
                    </span>
                    {favsCollapsed ? (
                      <ChevronRight className="h-3 w-3" />
                    ) : (
                      <ChevronDown className="h-3 w-3" />
                    )}
                  </button>
                  {onOpenFavorites && (
                    <button
                      type="button"
                      onClick={onOpenFavorites}
                      className="text-[11px] font-medium text-[var(--accent)] hover:underline"
                    >
                      全部
                    </button>
                  )}
                </div>

                {!favsCollapsed && (
                  <div className="space-y-0.5">
                    {bookmarkedSessions.slice(0, 6).map((bm) => {
                      const eng = (bm.engine || "claude") as AiEngine;
                      return (
                        <button
                          key={bm.id}
                          type="button"
                          data-testid={`sidebar-favorite-${bm.entityKey}`}
                          onClick={() => onOpenBookmarkedSession(bm)}
                          title={`${bm.titleSnapshot}${
                            bm.note ? `\n备注：${bm.note}` : ""
                          }${bm.projectName ? `\n项目：${bm.projectName}` : ""}`}
                          className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)]/80 hover:text-[var(--text-primary)]"
                        >
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-1.5 py-0 font-mono text-[10px] font-medium text-[var(--text-secondary)]">
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${ENGINE_DOT_CLASS[eng]}`}
                            />
                            {engineShortTag(eng)}
                          </span>
                          <span className="min-w-0 flex-1 truncate">
                            {bm.titleSnapshot}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
        </div>

        <div className="mt-2 border-t border-[var(--border-hairline)]/60 pt-1.5">
          {renderNavButton(settingsNavItem)}
        </div>
      </nav>

      {/* Footer */}
      {collapsed ? (
        <div className="flex flex-col items-center gap-1 border-t border-[var(--border-hairline)] py-2">
          <button
            type="button"
            onClick={scanning && onCancelScan ? onCancelScan : onRefreshAll}
            disabled={scanCancelling}
            title={
              scanning
                ? "点击取消当前扫描"
                : bgRefreshing
                ? "正在后台同步活跃项目…（点击立即全量扫描）"
                : lastScannedAt
                ? `刷新全部项目状态（上次扫描：${formatRelativeTime(lastScannedAt)}）`
                : "刷新全部项目状态"
            }
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            {scanning ? (
              <Square className="h-3 w-3 fill-rose-500 text-rose-500" />
            ) : (
              <RefreshCw
                className={`h-3.5 w-3.5 ${
                  bgRefreshing ? "animate-spin text-[var(--accent)]" : ""
                }`}
              />
            )}
          </button>
        </div>
      ) : (
        <div className="flex items-center gap-1 border-t border-[var(--border-hairline)] px-2.5 py-2">
          <button
            type="button"
            onClick={onRefreshAll}
            disabled={scanning}
            title={
              scanning && scanProgress?.message
                ? scanProgress.message
                : bgRefreshing
                ? "正在后台同步活跃项目…（点击立即全量扫描）"
                : lastScannedAt
                ? `上次扫描：${formatRelativeTime(lastScannedAt)}`
                : "刷新全部项目状态"
            }
            className="flex min-w-0 flex-1 items-center justify-between rounded-lg px-2 py-1.5 text-xs text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-75"
          >
            <span className="flex min-w-0 items-center gap-2">
              <RefreshCw
                className={`h-3.5 w-3.5 shrink-0 ${
                  scanning || bgRefreshing ? "animate-spin text-[var(--accent)]" : ""
                }`}
              />
              <span className="truncate">
                {scanning
                  ? scanCancelling
                    ? "取消中..."
                    : scanProgress && scanProgress.totalCount > 0
                    ? `扫描 ${scanProgress.scannedCount}/${scanProgress.totalCount}`
                    : "扫描中..."
                  : "刷新"}
              </span>
            </span>
            {!scanning && (
              <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                {lastScannedAt ? formatRelativeTime(lastScannedAt) : ""}
              </span>
            )}
          </button>
          {scanning && onCancelScan && (
            <button
              type="button"
              disabled={scanCancelling}
              onClick={onCancelScan}
              title="取消当前扫描"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-rose-500/30 bg-rose-500/10 text-rose-600 transition hover:bg-rose-500/20 disabled:opacity-45 dark:text-rose-300"
            >
              <Square className="h-2.5 w-2.5 fill-current" />
            </button>
          )}
        </div>
      )}
    </aside>
  );
}
