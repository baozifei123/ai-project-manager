import {
  Blocks,
  ChevronDown,
  ChevronRight,
  FileBarChart2,
  FolderKanban,
  Keyboard,
  Layers,
  ListChecks,
  Pin,
  RefreshCw,
  Settings,
  Terminal,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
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
  type ProjectView,
  type T3ProjectActivitySummary,
} from "../types";

export type NavTab =
  | "overview"
  | "pool"
  | "sessions"
  | "report"
  | "cli"
  | "assets"
  | "settings";

const PINS_COLLAPSED_KEY = "ai-pm-sidebar-pins-collapsed-v1";

export function Sidebar({
  activeTab,
  selectedProjectId = null,
  inspectedProjectId = null,
  onSelectTab,
  onOpenPinnedProject,
  onOpenShortcuts,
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
  lastScannedAt,
  onRefreshAll,
  collapsed,
}: {
  activeTab: NavTab;
  selectedProjectId?: string | null;
  inspectedProjectId?: string | null;
  onSelectTab: (tab: NavTab) => void;
  onOpenPinnedProject?: (projectId: string) => void;
  onOpenShortcuts?: () => void;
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
  lastScannedAt: string | null;
  onRefreshAll: () => void;
  collapsed: boolean;
}) {
  const [pinsCollapsed, setPinsCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(PINS_COLLAPSED_KEY) === "1";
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

  const nonArchivedCount = projects.filter(
    (p) => p.stage !== "archived" && !p.isHidden
  ).length;
  const openChangesTotal = projects.reduce(
    (acc, p) => acc + p.openChangeCount + p.inProgressChangeCount,
    0
  );
  const highPriorityTotal = projects.reduce(
    (acc, p) => acc + p.highPriorityCount,
    0
  );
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
    sessionTooltipParts.push(`隐身 ${stealthHiddenCount}`);
  }
  const sessionTooltip =
    sessionTooltipParts.length > 0
      ? `会话中心 · ${sessionTooltipParts.join(" · ")}`
      : "会话中心";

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
      label: "工作台",
      icon: FolderKanban,
      tooltip:
        nonArchivedCount > 0
          ? `工作台 · ${nonArchivedCount} 个活跃项目`
          : "工作台",
    },
    {
      id: "pool",
      label: "待改池",
      icon: ListChecks,
      badge: openChangesTotal > 0 ? openChangesTotal : undefined,
      badgeTone:
        highPriorityTotal > 0
          ? "bg-rose-500/15 text-rose-600 dark:text-rose-300 font-semibold"
          : undefined,
    },
    {
      id: "sessions",
      label: "会话中心",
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

  const assetNavItems: NavItemDef[] = [
    {
      id: "report",
      label: "复盘统计",
      icon: FileBarChart2,
    },
    {
      id: "cli",
      label: "CLI 工具箱",
      icon: Terminal,
      badge: cliAlertCount > 0 ? cliAlertCount : undefined,
      badgeTone:
        cliAlertCount > 0
          ? "bg-amber-500/20 text-amber-700 dark:text-amber-300 font-semibold"
          : undefined,
      tooltip:
        cliBoundCount > 0
          ? `CLI 工具箱 · 已绑定 ${cliBoundCount} 个项目 CLI`
          : "CLI 工具箱",
    },
    {
      id: "assets",
      label: "AI 资产",
      icon: Blocks,
      badge:
        updateRadarOutdatedCount > 0 ? updateRadarOutdatedCount : undefined,
      badgeTone:
        updateRadarOutdatedCount > 0
          ? "bg-amber-500/20 text-amber-700 dark:text-amber-300 font-semibold"
          : undefined,
    },
  ];

  const settingsNavItem: NavItemDef = {
    id: "settings",
    label: "设置",
    icon: Settings,
  };

  const pinnedProjects = useMemo(() => {
    return projects
      .filter((p) => p.isPinned && p.stage !== "archived" && !p.isHidden)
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
        className={`relative flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-[12.5px] font-medium transition ${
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
                ? "bg-sky-500/15 text-sky-700 dark:text-sky-300"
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
              <div className="mb-1 px-2.5 text-[10px] font-semibold tracking-wider text-[var(--text-muted)]/80 uppercase">
                核心流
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
              <div className="mb-1 px-2.5 text-[10px] font-semibold tracking-wider text-[var(--text-muted)]/80 uppercase">
                复盘与资产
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
                className="mb-1 flex w-full items-center justify-between px-2 text-[10px] font-semibold tracking-wider text-[var(--text-muted)]/85 uppercase transition hover:text-[var(--text-primary)]"
              >
                <span className="inline-flex items-center gap-1">
                  <Pin className="h-2.5 w-2.5 text-amber-500" />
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
                        ? "animate-pulse bg-rose-500 shadow-[0_0_5px_rgba(244,63,94,0.8)]"
                        : alertStatus === "redline"
                        ? "bg-amber-500"
                        : alertStatus === "running"
                        ? "animate-pulse bg-emerald-500 shadow-[0_0_5px_rgba(16,185,129,0.7)]"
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
                        className={`flex w-full items-center justify-between gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-[12px] transition ${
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
                                ? "font-semibold text-rose-500 dark:text-rose-400"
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
            onClick={onRefreshAll}
            disabled={scanning}
            title={
              lastScannedAt
                ? `刷新全部项目状态（上次扫描：${formatRelativeTime(lastScannedAt)}）`
                : "刷新全部项目状态"
            }
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${
                scanning ? "animate-spin text-sky-500" : ""
              }`}
            />
          </button>
          {onOpenShortcuts && (
            <button
              type="button"
              data-testid="sidebar-shortcuts-btn"
              onClick={onOpenShortcuts}
              title="快捷键速查表 (?)"
              aria-label="快捷键速查表"
              className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <Keyboard className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      ) : (
        <div className="flex items-center gap-1 border-t border-[var(--border-hairline)] px-2.5 py-2">
          <button
            type="button"
            onClick={onRefreshAll}
            disabled={scanning}
            title={
              lastScannedAt
                ? `上次扫描：${formatRelativeTime(lastScannedAt)}`
                : "刷新全部项目状态"
            }
            className="flex min-w-0 flex-1 items-center justify-between rounded-lg px-2 py-1.5 text-xs text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <span className="flex items-center gap-2">
              <RefreshCw
                className={`h-3.5 w-3.5 ${
                  scanning ? "animate-spin text-sky-500" : ""
                }`}
              />
              {scanning ? "扫描中..." : "刷新"}
            </span>
            <span className="font-mono text-[10px] text-[var(--text-muted)]">
              {lastScannedAt ? formatRelativeTime(lastScannedAt) : ""}
            </span>
          </button>
          {onOpenShortcuts && (
            <button
              type="button"
              data-testid="sidebar-shortcuts-btn"
              onClick={onOpenShortcuts}
              title="快捷键速查表 (?)"
              aria-label="快捷键速查表"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <Keyboard className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}
    </aside>
  );
}
