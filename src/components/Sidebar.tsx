import {
  EyeOff,
  FileBarChart2,
  Flame,
  FolderKanban,
  ListChecks,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
} from "lucide-react";
import type { ProjectView } from "../types";
import { formatRelativeTime } from "../lib/promptBundle";

export type NavTab =
  | "today"
  | "overview"
  | "pool"
  | "stealth"
  | "report"
  | "settings";

export function Sidebar({
  activeTab,
  onSelectTab,
  onOpenCommandPalette,
  projects,
  stealthHiddenCount,
  scanning,
  lastScannedAt,
  onRefreshAll,
  collapsed,
  onToggleCollapsed,
}: {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  onOpenCommandPalette: () => void;
  projects: ProjectView[];
  stealthHiddenCount: number;
  scanning: boolean;
  lastScannedAt: string | null;
  onRefreshAll: () => void;
  collapsed: boolean;
  onToggleCollapsed: () => void;
}) {
  const nonArchivedCount = projects.filter((p) => p.stage !== "archived").length;
  const openChangesTotal = projects.reduce(
    (acc, p) => acc + p.openChangeCount + p.inProgressChangeCount,
    0
  );
  const highPriorityTotal = projects.reduce(
    (acc, p) => acc + p.highPriorityCount,
    0
  );

  const navItems: {
    id: NavTab;
    label: string;
    icon: typeof FolderKanban;
    badge?: number;
    badgeTone?: string;
  }[] = [
    {
      id: "today",
      label: "今日聚焦",
      icon: Flame,
      badge: highPriorityTotal > 0 ? highPriorityTotal : undefined,
      badgeTone: "bg-rose-500/15 text-rose-600 dark:text-rose-300",
    },
    {
      id: "overview",
      label: "项目总览",
      icon: FolderKanban,
      badge: nonArchivedCount,
    },
    {
      id: "pool",
      label: "待改池",
      icon: ListChecks,
      badge: openChangesTotal > 0 ? openChangesTotal : undefined,
      badgeTone:
        highPriorityTotal > 0
          ? "bg-rose-500/15 text-rose-600 dark:text-rose-300"
          : undefined,
    },
    {
      id: "stealth",
      label: "Agent 隐身",
      icon: EyeOff,
      badge: stealthHiddenCount > 0 ? stealthHiddenCount : undefined,
      badgeTone: "bg-violet-500/15 text-violet-700 dark:text-violet-300",
    },
    {
      id: "report",
      label: "进展复盘",
      icon: FileBarChart2,
    },
    {
      id: "settings",
      label: "设置",
      icon: Settings,
    },
  ];

  return (
    <aside
      className={`flex h-full shrink-0 flex-col border-r border-[var(--border-hairline)] bg-[var(--surface-panel)] transition-[width] duration-200 ${
        collapsed ? "w-14" : "w-52"
      }`}
    >
      {/* Brand + collapse toggle */}
      {collapsed ? (
        <div className="flex justify-center px-2 py-3">
          <button
            onClick={onToggleCollapsed}
            title="展开侧边栏 (Ctrl+B)"
            aria-label="展开侧边栏"
            aria-expanded={false}
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-slate-900 text-sky-400 ring-1 ring-sky-400/25 transition hover:ring-sky-400/60 dark:bg-sky-500/15"
          >
            <Sparkles className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : (
        <div className="flex items-center gap-2.5 px-4 py-4">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-slate-900 text-sky-400 shadow-xs ring-1 ring-sky-400/25 dark:bg-sky-500/15">
            <Sparkles className="h-3.5 w-3.5" />
          </div>
          <span className="min-w-0 flex-1 truncate text-sm font-semibold tracking-tight text-[var(--text-primary)]">
            AI 项目管理器
          </span>
          <button
            onClick={onToggleCollapsed}
            title="收起侧边栏 (Ctrl+B)"
            aria-label="收起侧边栏"
            aria-expanded={true}
            className="rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <PanelLeftClose className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Quick Search */}
      {collapsed ? (
        <div className="flex justify-center pb-2">
          <button
            onClick={onOpenCommandPalette}
            title="快速跳转 (Ctrl+K)"
            aria-label="快速跳转"
            className="flex h-9 w-9 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <Search className="h-4 w-4" />
          </button>
        </div>
      ) : (
        <div className="px-3 pb-2">
          <button
            onClick={onOpenCommandPalette}
            className="flex w-full items-center justify-between rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-muted)] transition hover:border-sky-500/40 hover:text-[var(--text-primary)]"
          >
            <span className="flex items-center gap-2">
              <Search className="h-3.5 w-3.5" />
              快速跳转
            </span>
            <kbd className="rounded bg-[var(--surface-subtle)] px-1 py-0.5 font-mono text-[10px]">
              Ctrl K
            </kbd>
          </button>
        </div>
      )}

      {/* Navigation */}
      <nav
        className={
          collapsed
            ? "flex-1 space-y-1 px-2 py-1"
            : "flex-1 space-y-0.5 px-2.5 py-1"
        }
      >
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = activeTab === item.id;

          if (collapsed) {
            return (
              <button
                key={item.id}
                onClick={() => onSelectTab(item.id)}
                title={`${item.label}${
                  item.badge !== undefined ? ` · ${item.badge}` : ""
                }`}
                aria-label={item.label}
                aria-current={active ? "page" : undefined}
                className={`relative mx-auto flex h-9 w-9 items-center justify-center rounded-lg transition ${
                  active
                    ? "bg-sky-500/12 text-sky-700 dark:text-sky-300"
                    : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Icon className="h-4 w-4" />
                {item.badge !== undefined && (
                  <span
                    className={`absolute -top-0.5 -right-0.5 flex h-[15px] min-w-[15px] items-center justify-center rounded-full px-0.5 font-mono text-[9px] leading-none font-semibold ${
                      item.badgeTone ??
                      (active
                        ? "bg-sky-500/20 text-sky-700 dark:text-sky-300"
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
              className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-[13px] font-medium transition ${
                active
                  ? "bg-sky-500/12 text-sky-700 dark:text-sky-300"
                  : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              }`}
            >
              <span className="flex items-center gap-2.5">
                <Icon className="h-4 w-4 shrink-0 opacity-85" />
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
        })}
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
        <div className="border-t border-[var(--border-hairline)] px-3 py-2.5">
          <button
            onClick={onRefreshAll}
            disabled={scanning}
            title={
              lastScannedAt
                ? `上次扫描：${formatRelativeTime(lastScannedAt)}`
                : "刷新全部项目状态"
            }
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-xs text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-50"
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
        </div>
      )}
    </aside>
  );
}
