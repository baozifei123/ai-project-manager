import {
  EyeOff,
  FileBarChart2,
  Flame,
  FolderKanban,
  ListChecks,
  RefreshCw,
  Search,
  Settings,
  AlertCircle,
  Sparkles,
} from "lucide-react";
import type { ProjectView } from "../types";
import { formatRelativeTime, matchesHealthFilter } from "../lib/promptBundle";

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
}: {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  onOpenCommandPalette: () => void;
  projects: ProjectView[];
  stealthHiddenCount: number;
  scanning: boolean;
  lastScannedAt: string | null;
  onRefreshAll: () => void;
}) {
  const nonArchived = projects.filter((p) => p.stage !== "archived");
  const activeCount = projects.filter((p) => p.stage === "active").length;
  const openChangesTotal = projects.reduce(
    (acc, p) => acc + p.openChangeCount + p.inProgressChangeCount,
    0
  );
  const highPriorityTotal = projects.reduce(
    (acc, p) => acc + p.highPriorityCount,
    0
  );
  const missingInitCount = nonArchived.filter((p) =>
    matchesHealthFilter(p, "missing_init")
  ).length;
  const missingBgCount = nonArchived.filter((p) =>
    matchesHealthFilter(p, "missing_bg_isolation")
  ).length;
  const missingCgCount = nonArchived.filter((p) =>
    matchesHealthFilter(p, "missing_codegraph")
  ).length;
  const staleCgCount = nonArchived.filter((p) =>
    matchesHealthFilter(p, "stale_codegraph")
  ).length;
  const missingGhCount = nonArchived.filter((p) =>
    matchesHealthFilter(p, "missing_github")
  ).length;
  const unpushedCount = nonArchived.filter((p) =>
    matchesHealthFilter(p, "unpushed_commits")
  ).length;
  const needsReviewCount = nonArchived.filter((p) =>
    matchesHealthFilter(p, "needs_review")
  ).length;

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
      badge: nonArchived.length,
    },
    {
      id: "pool",
      label: "全局待改池",
      icon: ListChecks,
      badge: openChangesTotal,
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
      label: "扫描与设置",
      icon: Settings,
    },
  ];

  return (
    <aside className="flex h-full w-56 shrink-0 flex-col border-r border-[var(--border-hairline)] bg-[var(--surface-panel)]">
      {/* Brand */}
      <div className="flex items-center gap-2.5 border-b border-[var(--border-hairline)] px-4 py-3.5">
        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-slate-900 text-sky-400 shadow-sm ring-1 ring-sky-400/30 dark:bg-sky-500/15">
          <Sparkles className="h-4 w-4" />
        </div>
        <div className="min-w-0">
          <div className="truncate text-sm font-semibold tracking-tight text-[var(--text-primary)]">
            AI 项目管理器
          </div>
          <div className="text-[11px] text-[var(--text-muted)]">
            工程基建 · 进度 · 需求
          </div>
        </div>
      </div>

      {/* Navigation */}
      <nav className="flex-1 space-y-1 p-2.5">
        <button
          onClick={onOpenCommandPalette}
          className="mb-2 flex w-full items-center justify-between rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-muted)] transition hover:border-sky-500/40 hover:text-[var(--text-primary)]"
        >
          <span className="flex items-center gap-2">
            <Search className="h-3.5 w-3.5" />
            快速跳转...
          </span>
          <kbd className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1 py-0.5 font-mono text-[10px]">
            Ctrl+K
          </kbd>
        </button>

        {navItems.map((item) => {
          const Icon = item.icon;
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              onClick={() => onSelectTab(item.id)}
              className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-sm font-medium transition ${
                active
                  ? "bg-sky-500/12 text-sky-700 dark:text-sky-300"
                  : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              }`}
            >
              <span className="flex items-center gap-2.5">
                <Icon className="h-4 w-4" />
                {item.label}
              </span>
              {item.badge !== undefined && (
                <span
                  className={`rounded-full px-1.5 py-0.5 font-mono text-[11px] ${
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

        {/* Compact Status Summary Card */}
        <div className="mt-5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)]/70 p-3">
          <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            <AlertCircle className="h-3.5 w-3.5" />
            工程基建概览
          </div>
          <div className="space-y-1.5 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-[var(--text-secondary)]">开发中项目</span>
              <span className="font-mono font-semibold text-emerald-600 dark:text-emerald-400">
                {activeCount}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-[var(--text-secondary)]">高优待改项</span>
              <span
                className={`font-mono font-semibold ${
                  highPriorityTotal > 0
                    ? "text-rose-600 dark:text-rose-400"
                    : "text-[var(--text-muted)]"
                }`}
              >
                {highPriorityTotal}
              </span>
            </div>
            <div className="my-1.5 border-t border-[var(--border-hairline)]" />
            <div className="flex items-center justify-between">
              <span className="text-[var(--text-secondary)]">缺 AI Init</span>
              <span className="font-mono text-[var(--text-primary)]">
                {missingInitCount}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-[var(--text-secondary)]">未配 bg:none</span>
              <span className="font-mono text-[var(--text-primary)]">
                {missingBgCount}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-[var(--text-secondary)]">缺 CodeGraph</span>
              <span className="font-mono text-[var(--text-primary)]">
                {missingCgCount}
              </span>
            </div>
            {staleCgCount > 0 && (
              <div className="flex items-center justify-between">
                <span className="text-amber-600 dark:text-amber-400">
                  Graph 滞后
                </span>
                <span className="font-mono font-semibold text-amber-600 dark:text-amber-400">
                  {staleCgCount}
                </span>
              </div>
            )}
            {(missingGhCount > 0 || unpushedCount > 0 || needsReviewCount > 0) && (
              <>
                <div className="my-1.5 border-t border-[var(--border-hairline)]" />
                {missingGhCount > 0 && (
                  <div className="flex items-center justify-between">
                    <span className="text-[var(--text-secondary)]">未推 GitHub</span>
                    <span className="font-mono text-rose-600 dark:text-rose-400">
                      {missingGhCount}
                    </span>
                  </div>
                )}
                {unpushedCount > 0 && (
                  <div className="flex items-center justify-between">
                    <span className="text-[var(--text-secondary)]">待推送提交</span>
                    <span className="font-mono text-amber-600 dark:text-amber-400">
                      {unpushedCount}
                    </span>
                  </div>
                )}
                {needsReviewCount > 0 && (
                  <div className="flex items-center justify-between">
                    <span className="text-[var(--text-secondary)]">待 Review</span>
                    <span className="font-mono text-amber-600 dark:text-amber-400">
                      {needsReviewCount}
                    </span>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </nav>

      {/* Footer Refresh */}
      <div className="border-t border-[var(--border-hairline)] p-3">
        <button
          onClick={onRefreshAll}
          disabled={scanning}
          className="flex w-full items-center justify-center gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--surface-subtle)] disabled:opacity-60"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${scanning ? "animate-spin" : ""}`} />
          {scanning ? "正在扫描..." : "刷新工程状态"}
        </button>
        <div className="mt-1.5 text-center text-[10px] text-[var(--text-muted)]">
          上次扫描：{lastScannedAt ? formatRelativeTime(lastScannedAt) : "—"}
        </div>
      </div>
    </aside>
  );
}
