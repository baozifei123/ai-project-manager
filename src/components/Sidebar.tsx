import {
  Blocks,
  FileBarChart2,
  FolderKanban,
  Keyboard,
  Layers,
  ListChecks,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Terminal,
} from "lucide-react";
import { BrandLogo } from "./BrandLogo";
import type { CrossEngineAlertSummary } from "../lib/unifiedRadar";
import type { AiEngine, ProjectView } from "../types";
import { formatRelativeTime } from "../lib/promptBundle";

export type NavTab = "overview" | "pool" | "sessions" | "report" | "cli" | "assets" | "settings";

export function Sidebar({
  activeTab,
  onSelectTab,
  onOpenCommandPalette,
  onOpenQuickCapture,
  onOpenShortcuts,
  updateRadarOutdatedCount = 0,
  projects,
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
  onToggleCollapsed,
}: {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  onOpenCommandPalette: () => void;
  onOpenQuickCapture?: () => void;
  onOpenShortcuts?: () => void;
  updateRadarOutdatedCount?: number;
  projects: ProjectView[];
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
  onToggleCollapsed: () => void;
}) {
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

  const primaryNavItems: {
    id: NavTab;
    label: string;
    icon: typeof FolderKanban;
    badge?: number;
    badgeTone?: string;
    tooltip?: string;
  }[] = [
    {
      id: "overview",
      label: "工作台",
      icon: FolderKanban,
      tooltip: nonArchivedCount > 0 ? `工作台 · ${nonArchivedCount} 个活跃项目` : "工作台",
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
      badge: updateRadarOutdatedCount > 0 ? updateRadarOutdatedCount : undefined,
      badgeTone:
        updateRadarOutdatedCount > 0
          ? "bg-amber-500/20 text-amber-700 dark:text-amber-300 font-semibold"
          : undefined,
    },
  ];

  const settingsNavItem = {
    id: "settings" as NavTab,
    label: "设置",
    icon: Settings,
    badge: undefined as number | undefined,
    badgeTone: undefined as string | undefined,
    tooltip: undefined as string | undefined,
  };

  const renderNavButton = (item: (typeof primaryNavItems)[number]) => {
    const Icon = item.icon;
    const active = activeTab === item.id;
    const baseTip = item.tooltip ?? item.label;

    if (collapsed) {
      return (
        <button
          key={item.id}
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
        onClick={() => onSelectTab(item.id)}
        title={item.tooltip}
        className={`relative flex w-full items-center justify-between rounded-lg px-3 py-2 text-[13px] font-medium transition ${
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
            className={`h-4 w-4 shrink-0 transition-colors ${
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
      className={`flex h-full shrink-0 flex-col border-r border-[var(--border-hairline)] bg-[var(--surface-sidebar)] transition-[width] duration-200 ${
        collapsed ? "w-14" : "w-52"
      }`}
    >
      {/* Brand + collapse toggle */}
      {collapsed ? (
        <div className="flex justify-center px-2 py-3.5">
          <button
            onClick={onToggleCollapsed}
            title="展开侧边栏 (Ctrl+B)"
            aria-label="展开侧边栏"
            aria-expanded={false}
            className="flex h-8 w-8 items-center justify-center rounded-xl transition hover:brightness-110"
          >
            <BrandLogo className="h-8 w-8 drop-shadow-xs" />
          </button>
        </div>
      ) : (
        <div className="flex items-center gap-2.5 px-3.5 py-3.5">
          <BrandLogo className="h-7 w-7 shrink-0 drop-shadow-xs" />
          <span className="min-w-0 flex-1 truncate text-[13.5px] font-semibold tracking-tight text-[var(--text-primary)]">
            AI 项目管理器
          </span>
          <button
            onClick={onToggleCollapsed}
            title="收起侧边栏 (Ctrl+B)"
            aria-label="收起侧边栏"
            aria-expanded={true}
            className="rounded-lg p-1 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <PanelLeftClose className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Quick Search + Global Quick Capture */}
      {collapsed ? (
        <div className="flex flex-col items-center gap-1 pb-2">
          <button
            onClick={onOpenCommandPalette}
            title="快速跳转 (Ctrl+K)"
            aria-label="快速跳转"
            className="flex h-9 w-9 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <Search className="h-4 w-4" />
          </button>
          {onOpenQuickCapture && (
            <button
              type="button"
              data-testid="sidebar-quick-capture-btn"
              onClick={onOpenQuickCapture}
              title="全局快速记待改 (Ctrl+Shift+N)"
              aria-label="快速记待改"
              className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-secondary)] shadow-2xs transition hover:border-sky-500/40 hover:text-sky-600 dark:hover:text-sky-400"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      ) : (
        <div className="flex items-center gap-1.5 px-3 pb-2.5">
          <button
            onClick={onOpenCommandPalette}
            className="flex min-w-0 flex-1 items-center justify-between rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-[var(--text-muted)] shadow-2xs transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            <span className="flex items-center gap-2 truncate">
              <Search className="h-3.5 w-3.5 shrink-0 opacity-75" />
              <span className="truncate">快速跳转</span>
            </span>
            <kbd className="rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1 py-0.5 font-mono text-[10px] leading-none">
              ⌘K
            </kbd>
          </button>
          {onOpenQuickCapture && (
            <button
              type="button"
              data-testid="sidebar-quick-capture-btn"
              onClick={onOpenQuickCapture}
              title="全局快速记待改 (Ctrl+Shift+N)"
              aria-label="快速记待改"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-secondary)] shadow-2xs transition hover:border-sky-500/45 hover:bg-sky-500/8 hover:text-sky-600 dark:hover:text-sky-400"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}

      {/* Navigation: 5 primary workspaces + separated Settings */}
      <nav
        className={
          collapsed
            ? "flex flex-1 flex-col justify-between px-2 py-1"
            : "flex flex-1 flex-col justify-between px-2.5 py-1"
        }
      >
        <div className={collapsed ? "space-y-1" : "space-y-0.5"}>
          {primaryNavItems.map(renderNavButton)}
        </div>
        <div className="border-t border-[var(--border-hairline)]/60 pt-1.5">
          {renderNavButton(settingsNavItem)}
        </div>
      </nav>

      {/* Footer */}
      {collapsed ? (
        <div className="flex flex-col items-center gap-1 border-t border-[var(--border-hairline)] py-2">
          <button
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
          <button
            onClick={onToggleCollapsed}
            title="展开侧边栏 (Ctrl+B)"
            aria-label="展开侧边栏"
            aria-expanded={false}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <PanelLeftOpen className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : (
        <div className="flex items-center gap-1 border-t border-[var(--border-hairline)] px-3 py-2.5">
          <button
            onClick={onRefreshAll}
            disabled={scanning}
            title={
              lastScannedAt
                ? `上次扫描：${formatRelativeTime(lastScannedAt)}`
                : "刷新全部项目状态"
            }
            className="flex min-w-0 flex-1 items-center justify-between rounded-lg px-2.5 py-1.5 text-xs text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-50"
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
