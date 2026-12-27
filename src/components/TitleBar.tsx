import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ArrowUpRight,
  Bell,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Copy,
  HardDrive,
  Loader2,
  Minus,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Sparkles,
  Square,
  Terminal,
  X,
  XCircle,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { CrossEngineAlertSummary } from "../lib/unifiedRadar";
import type {
  GlobalDigestReport,
  JobRecord,
  PrimaryWorkbenchMode,
  UnmanagedT3ProjectCandidate,
} from "../types";
import { BrandLogo } from "./BrandLogo";
import type { NavTab } from "./Sidebar";

const TAB_LABELS: Record<NavTab, string> = {
  overview: "项目",
  pool: "待办",
  sessions: "会话",
  report: "复盘与统计",
  assets: "扩展与工具",
  settings: "设置",
};

export interface TmpWarnStats {
  totalBytes: number;
  cleanableDirCount: number;
  skippedLiveCount: number;
}

export interface TitleBarProps {
  activeTab: NavTab;
  selectedProjectTitle: string | null;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  canGoBack: boolean;
  canGoForward: boolean;
  onGoBack: () => void;
  onGoForward: () => void;
  onOpenCommandPalette: () => void;
  onOpenQuickCapture: () => void;
  crossEngineAlerts: CrossEngineAlertSummary | null;
  onOpenSessionsRadar: () => void;
  jobs: JobRecord[];
  onDismissJob: (jobId: string) => void;
  unmanagedT3Projects: UnmanagedT3ProjectCandidate[];
  t3Enabled: boolean;
  primaryWorkbench?: PrimaryWorkbenchMode;
  showWorkbenchSwitcher?: boolean;
  onSwitchPrimaryWorkbench?: (mode: PrimaryWorkbenchMode) => void;
  onAdoptUnmanagedT3: (paths: string[]) => void;
  onOpenBatchImport: () => void;
  onDismissUnmanagedT3: (paths: string[]) => void;
  tmpWarnStats: TmpWarnStats | null;
  tmpCleaning: boolean;
  onRequestCleanTmp: () => void;
  onSnoozeTmpWarn: () => void;
  spotlightConflictMessage?: string | null;
  onOpenDesktopSettings?: () => void;
  globalDigest?: GlobalDigestReport | null;
  onRefreshDigest?: () => void;
  onOpenProjectFromDigest?: (projectId: string) => void;
}

export function TitleBar({
  activeTab,
  selectedProjectTitle,
  sidebarCollapsed,
  onToggleSidebar,
  canGoBack,
  canGoForward,
  onGoBack,
  onGoForward,
  onOpenCommandPalette,
  onOpenQuickCapture,
  crossEngineAlerts,
  onOpenSessionsRadar,
  jobs,
  onDismissJob,
  unmanagedT3Projects,
  t3Enabled,
  primaryWorkbench = "dual",
  showWorkbenchSwitcher = false,
  onSwitchPrimaryWorkbench,
  onAdoptUnmanagedT3,
  onOpenBatchImport,
  onDismissUnmanagedT3,
  tmpWarnStats,
  tmpCleaning,
  onRequestCleanTmp,
  onSnoozeTmpWarn,
  spotlightConflictMessage = null,
  onOpenDesktopSettings,
  globalDigest = null,
  onRefreshDigest,
  onOpenProjectFromDigest,
}: TitleBarProps) {
  const [maximized, setMaximized] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [jobsOpen, setJobsOpen] = useState(false);
  const [wbOpen, setWbOpen] = useState(false);
  const notifRef = useRef<HTMLDivElement>(null);
  const jobsRef = useRef<HTMLDivElement>(null);
  const wbRef = useRef<HTMLDivElement>(null);
  const prevFailedJobCountRef = useRef(0);

  useEffect(() => {
    let active = true;
    try {
      const win = getCurrentWindow();
      win
        .isMaximized()
        .then((val) => {
          if (active) setMaximized(val);
        })
        .catch(() => {});
    } catch {
      // non-Tauri test/browser fallback
    }
    let unlisten: (() => void) | null = null;
    try {
      listen<boolean>("main-window-maximized", (ev) => {
        if (active && typeof ev.payload === "boolean") {
          setMaximized(ev.payload);
        }
      })
        .then((fn) => {
          if (!active) fn();
          else unlisten = fn;
        })
        .catch(() => {});
    } catch {
      // ignore
    }
    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, []);

  // Auto-open jobs popover only when a background job newly fails
  useEffect(() => {
    const failedCount = jobs.filter((j) => j.status === "failed").length;
    if (failedCount > prevFailedJobCountRef.current) {
      setJobsOpen(true);
      setNotifOpen(false);
    }
    prevFailedJobCountRef.current = failedCount;
    if (jobs.length === 0) {
      setJobsOpen(false);
    }
  }, [jobs]);

  // Close popovers on outside click / Escape
  useEffect(() => {
    if (!notifOpen && !jobsOpen && !wbOpen) return;
    const onDocDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (notifOpen && notifRef.current && !notifRef.current.contains(target)) {
        setNotifOpen(false);
      }
      if (jobsOpen && jobsRef.current && !jobsRef.current.contains(target)) {
        setJobsOpen(false);
      }
      if (wbOpen && wbRef.current && !wbRef.current.contains(target)) {
        setWbOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setNotifOpen(false);
        setJobsOpen(false);
        setWbOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [notifOpen, jobsOpen, wbOpen]);

  const handleDragMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, a, input, select, [data-no-drag]")) return;
    if (e.detail === 2) {
      try {
        void getCurrentWindow().toggleMaximize();
      } catch {}
      return;
    }
    try {
      void getCurrentWindow().startDragging();
    } catch {}
  };

  const handleMinimize = () => {
    try {
      void getCurrentWindow().minimize();
    } catch {}
  };

  const handleToggleMaximize = () => {
    try {
      void getCurrentWindow().toggleMaximize();
    } catch {}
  };

  const handleClose = () => {
    try {
      void getCurrentWindow().close();
    } catch {}
  };

  const blockedCount = crossEngineAlerts?.blockedCount ?? 0;
  const runningCount = crossEngineAlerts?.runningCount ?? 0;
  const redlineCount = crossEngineAlerts?.redlineCount ?? 0;
  const hasLivePulse = blockedCount > 0 || runningCount > 0 || redlineCount > 0;

  const runningJobsCount = jobs.filter((j) => j.status === "running").length;
  const failedJobsCount = jobs.filter((j) => j.status === "failed").length;

  const showT3Notice = t3Enabled && unmanagedT3Projects.length > 0;
  const hasDigestExtras = Boolean(
    globalDigest &&
      (globalDigest.deliveryAlerts.length > 0 || globalDigest.cleanableWorktrees > 0)
  );
  const notificationCount =
    (showT3Notice ? 1 : 0) +
    (tmpWarnStats ? 1 : 0) +
    (spotlightConflictMessage ? 1 : 0) +
    (hasDigestExtras ? 1 : 0);

  const tabLabel = TAB_LABELS[activeTab];

  return (
    <header
      data-testid="app-titlebar"
      onMouseDown={handleDragMouseDown}
      className="relative z-30 flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-sidebar)] pr-0 pl-2.5 select-none"
    >
      {/* Left Zone: Brand + Sidebar Toggle + History Back/Forward */}
      <div className="flex min-w-0 shrink-0 items-center gap-1.5">
        <div className="flex items-center gap-2 pr-1">
          <BrandLogo adaptive className="h-5 w-5 shrink-0" />
          <span className="hidden text-[13px] font-semibold tracking-tight text-[var(--text-primary)] sm:inline">
            AI 项目管理器
          </span>
        </div>

        <span className="h-3.5 w-px bg-[var(--border-hairline)]" />

        <button
          type="button"
          data-testid="titlebar-toggle-sidebar"
          onClick={onToggleSidebar}
          title={sidebarCollapsed ? "展开侧边栏 (Ctrl+B)" : "收起侧边栏 (Ctrl+B)"}
          aria-label={sidebarCollapsed ? "展开侧边栏" : "收起侧边栏"}
          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
        >
          {sidebarCollapsed ? (
            <PanelLeftOpen className="h-3.5 w-3.5" />
          ) : (
            <PanelLeftClose className="h-3.5 w-3.5" />
          )}
        </button>

        <div className="flex items-center">
          <button
            type="button"
            data-testid="titlebar-nav-back"
            disabled={!canGoBack}
            onClick={onGoBack}
            title="后退 (Alt+←)"
            aria-label="后退"
            className="flex h-7 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:pointer-events-none disabled:opacity-30"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            data-testid="titlebar-nav-forward"
            disabled={!canGoForward}
            onClick={onGoForward}
            title="前进 (Alt+→)"
            aria-label="前进"
            className="flex h-7 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:pointer-events-none disabled:opacity-30"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Center Zone: Ghost Command / Breadcrumb Trigger + Quick Capture */}
      <div className="flex min-w-0 flex-1 items-center justify-center gap-1.5 px-2">
        <button
          type="button"
          data-testid="titlebar-command-pill"
          onClick={onOpenCommandPalette}
          title="打开命令面板与跨项目检索 (Ctrl+K)"
          className="group flex h-7 w-full max-w-[340px] items-center justify-between gap-2 rounded-md border border-[var(--border-hairline)] bg-transparent px-2.5 text-xs text-[var(--text-muted)] transition hover:border-[var(--border-strong)] hover:bg-[var(--surface-panel)] hover:text-[var(--text-primary)]"
        >
          <span className="flex min-w-0 items-center gap-1.5 truncate">
            <Search className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition group-hover:text-[var(--accent)]" />
            {selectedProjectTitle ? (
              <>
                <span className="shrink-0 font-medium text-[var(--text-secondary)]">
                  {tabLabel}
                </span>
                <span className="text-[var(--text-muted)]/50">/</span>
                <span className="truncate font-medium text-[var(--text-primary)]">
                  {selectedProjectTitle}
                </span>
              </>
            ) : (
              <span className="truncate text-[var(--text-muted)]">
                搜索项目、会话或执行命令…
              </span>
            )}
          </span>
          <kbd className="shrink-0 rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 font-mono text-[10px] leading-none text-[var(--text-muted)]">
            Ctrl K
          </kbd>
        </button>

        <button
          type="button"
          data-testid="titlebar-quick-capture"
          onClick={onOpenQuickCapture}
          title="全局快速记待改 (Ctrl+Shift+N)"
          aria-label="快速记待改"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--border-hairline)] bg-transparent text-[var(--text-secondary)] transition hover:border-[var(--accent-border)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Right Zone: Workbench Switcher + Live Pulse + Background Jobs + Notification Center + Native Controls */}
      <div className="flex shrink-0 items-center gap-1">
        {showWorkbenchSwitcher && onSwitchPrimaryWorkbench && (
          <div className="relative" ref={wbRef} data-no-drag>
            <button
              type="button"
              data-testid="titlebar-workbench-switcher"
              onClick={() => {
                setNotifOpen(false);
                setJobsOpen(false);
                setWbOpen((v) => !v);
              }}
              title="切换主力工作台模式（Orca 主力 / T3 主力 / 双开并行）"
              className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium transition ${
                primaryWorkbench === "orca"
                  ? "border-cyan-500/35 bg-cyan-500/10 text-cyan-700 hover:bg-cyan-500/15 dark:text-cyan-300"
                  : primaryWorkbench === "t3"
                  ? "border-sky-500/35 bg-sky-500/10 text-sky-700 hover:bg-sky-500/15 dark:text-sky-300"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  primaryWorkbench === "orca"
                    ? "bg-cyan-500"
                    : primaryWorkbench === "t3"
                    ? "bg-sky-500"
                    : "bg-emerald-500"
                }`}
              />
              <span>
                {primaryWorkbench === "orca"
                  ? "Orca"
                  : primaryWorkbench === "t3"
                  ? "T3"
                  : "双开"}
              </span>
            </button>
            {wbOpen && (
              <div className="absolute right-0 top-full z-50 mt-1.5 w-60 rounded-xl border border-[var(--border-strong)] bg-[var(--surface-panel)] p-1.5 shadow-xl">
                <div className="px-2 py-1 text-[10px] font-medium text-[var(--text-muted)]">
                  主力工作台模式（无损随时换挡）
                </div>
                {(
                  [
                    {
                      id: "orca",
                      label: "Orca 主力",
                      desc: "聚焦 Orca，T3 退居历史只读",
                      dot: "bg-cyan-500",
                    },
                    {
                      id: "t3",
                      label: "T3 Code 主力",
                      desc: "聚焦 T3，Orca 退居历史只读",
                      dot: "bg-sky-500",
                    },
                    {
                      id: "dual",
                      label: "双开并行",
                      desc: "Orca 与 T3 同时监控与提醒",
                      dot: "bg-emerald-500",
                    },
                  ] as const
                ).map((opt) => {
                  const active = primaryWorkbench === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        setWbOpen(false);
                        if (!active) onSwitchPrimaryWorkbench(opt.id);
                      }}
                      className={`flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition ${
                        active
                          ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                          : "text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                      }`}
                    >
                      <span
                        className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${opt.dot}`}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between text-xs font-medium">
                          <span>{opt.label}</span>
                          {active && (
                            <span className="text-[10px] opacity-75">当前</span>
                          )}
                        </div>
                        <div className="text-[10px] text-[var(--text-muted)]">
                          {opt.desc}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Live Four-Engine Pulse Pill (silent when idle) */}
        {hasLivePulse && (
          <button
            type="button"
            data-testid="titlebar-live-pulse"
            onClick={onOpenSessionsRadar}
            title="四引擎实时状态 · 点击直达脉冲雷达"
            className={`inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-medium transition ${
              blockedCount > 0
                ? "border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] text-[var(--tone-danger)] hover:brightness-95"
                : redlineCount > 0
                ? "border-[var(--tone-warn-border)] bg-[var(--tone-warn-soft)] text-[var(--tone-warn)] hover:brightness-95"
                : "border-[var(--tone-ok-border)] bg-[var(--tone-ok-soft)] text-[var(--tone-ok)] hover:brightness-95"
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                blockedCount > 0
                  ? "bg-rose-500"
                  : redlineCount > 0
                  ? "bg-amber-500"
                  : "bg-emerald-500"
              }`}
            />
            {blockedCount > 0 && <span>待介入 {blockedCount}</span>}
            {runningCount > 0 && (
              <span>{blockedCount > 0 ? `· 运行 ${runningCount}` : `运行中 ${runningCount}`}</span>
            )}
            {redlineCount > 0 && blockedCount === 0 && runningCount === 0 && (
              <span>红线 {redlineCount}</span>
            )}
          </button>
        )}

        {/* Background Jobs Pill (replaces bottom-right floating drawer) */}
        {jobs.length > 0 && (
          <div className="relative" ref={jobsRef} data-no-drag>
            <button
              type="button"
              data-testid="titlebar-jobs-btn"
              onClick={() => {
                setNotifOpen(false);
                setJobsOpen((v) => !v);
              }}
              title="后台任务日志"
              className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium transition ${
                failedJobsCount > 0
                  ? "border-rose-500/35 bg-rose-500/10 text-rose-600 dark:text-rose-300"
                  : runningJobsCount > 0
                  ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {runningJobsCount > 0 ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : failedJobsCount > 0 ? (
                <XCircle className="h-3 w-3" />
              ) : (
                <CheckCircle2 className="h-3 w-3 text-emerald-500" />
              )}
              <span className="font-mono text-[11px]">
                {runningJobsCount > 0 ? `${runningJobsCount}` : `${jobs.length}`}
              </span>
            </button>

            {jobsOpen && (
              <div
                data-testid="titlebar-jobs-popover"
                className="pm-popover absolute top-full right-0 z-50 mt-1.5 w-[400px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl"
              >
                <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)]">
                  <span className="inline-flex items-center gap-1.5">
                    <Terminal className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    后台任务（{jobs.length}）
                  </span>
                  <button
                    type="button"
                    onClick={() => setJobsOpen(false)}
                    className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="max-h-72 divide-y divide-[var(--border-hairline)] overflow-y-auto">
                  {jobs.map((job) => (
                    <div key={job.jobId} className="p-3">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2 text-xs">
                          {job.status === "running" && (
                            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]" />
                          )}
                          {job.status === "succeeded" && (
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                          )}
                          {job.status === "failed" && (
                            <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-500" />
                          )}
                          <span className="truncate font-medium text-[var(--text-primary)]">
                            {job.projectName}
                          </span>
                          <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                            {job.action}
                          </span>
                        </div>
                        {job.status !== "running" && (
                          <button
                            type="button"
                            onClick={() => onDismissJob(job.jobId)}
                            className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                            title="关闭记录"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                      {job.message && (
                        <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
                          {job.message}
                        </p>
                      )}
                      {job.lines.length > 0 && (
                        <pre className="mt-2 max-h-28 overflow-y-auto rounded-lg bg-[var(--surface-base)] p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-[var(--text-secondary)]">
                          {job.lines.slice(-16).join("\n")}
                        </pre>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Unified Notification Center Bell */}
        <div className="relative" ref={notifRef} data-no-drag>
          <button
            type="button"
            data-testid="titlebar-notifications-btn"
            onClick={() => {
              setJobsOpen(false);
              setNotifOpen((v) => !v);
            }}
            title={
              notificationCount > 0
                ? `系统提醒 (${notificationCount})`
                : "系统提醒（暂无待处理）"
            }
            aria-label="系统提醒"
            className={`relative flex h-7 w-7 items-center justify-center rounded-md transition ${
              notifOpen
                ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                : notificationCount > 0
                ? "text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                : "text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Bell className="h-3.5 w-3.5" />
            {notificationCount > 0 && (
              <span
                data-testid="titlebar-notifications-badge"
                className="absolute top-1 right-1 flex h-2 w-2 rounded-full bg-amber-500 ring-2 ring-[var(--surface-sidebar)]"
              />
            )}
          </button>

          {notifOpen && (
            <div
              data-testid="titlebar-notifications-popover"
              className="pm-popover absolute top-full right-0 z-50 mt-1.5 w-[380px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl"
            >
              <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-3.5 py-2.5">
                <span className="text-xs font-semibold text-[var(--text-primary)]">
                  系统提醒
                  {notificationCount > 0 && (
                    <span className="ml-1.5 rounded-full bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-700 dark:text-amber-300">
                      {notificationCount}
                    </span>
                  )}
                </span>
                <div className="flex items-center gap-1">
                  {onRefreshDigest && (
                    <button
                      type="button"
                      onClick={() => onRefreshDigest()}
                      title="立即刷新四维全局巡检摘要"
                      className="rounded-md px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                    >
                      立即巡检
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setNotifOpen(false)}
                    className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {notificationCount === 0 ? (
                <div className="px-4 py-7 text-center text-xs text-[var(--text-muted)]">
                  一切正常，暂无待处理的系统提醒
                </div>
              ) : (
                <div className="max-h-[65vh] divide-y divide-[var(--border-hairline)] overflow-y-auto">
                  {hasDigestExtras && globalDigest && (
                    <div
                      data-testid="notif-global-digest"
                      className="space-y-2 p-3.5 text-xs"
                    >
                      <div className="font-medium text-[var(--text-primary)]">
                        每日全局巡检摘要
                      </div>
                      {globalDigest.deliveryAlerts.length > 0 && (
                        <div className="space-y-1">
                          {globalDigest.deliveryAlerts.slice(0, 3).map((d) => (
                            <div
                              key={d.projectId}
                              className="flex items-center justify-between gap-2 text-[11px]"
                            >
                              <span className="truncate text-[var(--text-secondary)]">
                                <strong className="text-[var(--text-primary)]">
                                  {d.projectName}
                                </strong>
                                ：{d.reasons.join("、")}
                              </span>
                              {onOpenProjectFromDigest && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setNotifOpen(false);
                                    onOpenProjectFromDigest(d.projectId);
                                  }}
                                  className="shrink-0 text-[var(--accent)] hover:underline"
                                >
                                  查看
                                </button>
                              )}
                            </div>
                          ))}
                          {globalDigest.deliveryAlerts.length > 3 && (
                            <p className="text-[11px] text-[var(--text-muted)]">
                              其余 {globalDigest.deliveryAlerts.length - 3} 个项目有交付提醒
                            </p>
                          )}
                        </div>
                      )}
                      {globalDigest.cleanableWorktrees > 0 && (
                        <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
                          <span>
                            {globalDigest.cleanableWorktrees} 个空闲 Worktree 可安全回收（约{" "}
                            {(
                              globalDigest.cleanableWorktreeBytes /
                              1024 /
                              1024
                            ).toFixed(1)}{" "}
                            MB）
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setNotifOpen(false);
                              onOpenSessionsRadar();
                            }}
                            className="shrink-0 text-[var(--accent)] hover:underline"
                          >
                            清理
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                  {showT3Notice && (
                    <div
                      data-testid="notif-unmanaged-t3"
                      className="space-y-2 p-3.5 text-xs"
                    >
                      <div className="flex items-start gap-2">
                        <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                        <div className="min-w-0 flex-1">
                          <div className="font-medium text-[var(--text-primary)]">
                            发现 {unmanagedT3Projects.length} 个未托管的 T3 Code 项目
                          </div>
                          <p className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">
                            {unmanagedT3Projects
                              .slice(0, 3)
                              .map((c) => `${c.title || c.folderName} (${c.totalThreads})`)
                              .join("、")}
                            {unmanagedT3Projects.length > 3
                              ? ` 等 ${unmanagedT3Projects.length} 个`
                              : ""}
                          </p>
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 pl-5">
                        <button
                          type="button"
                          data-testid="t3-discovery-adopt-all"
                          onClick={() => {
                            onAdoptUnmanagedT3(unmanagedT3Projects.map((c) => c.path));
                            setNotifOpen(false);
                          }}
                          className="pm-btn-primary rounded-md px-2.5 py-1 text-[11px] font-medium"
                        >
                          一键全部导入
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setNotifOpen(false);
                            onOpenBatchImport();
                          }}
                          className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        >
                          查看选择
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            onDismissUnmanagedT3(unmanagedT3Projects.map((c) => c.path))
                          }
                          className="rounded-md px-1.5 py-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        >
                          暂不提示
                        </button>
                      </div>
                    </div>
                  )}

                  {tmpWarnStats && (
                    <div
                      data-testid="notif-tmp-disk-warn"
                      className="space-y-2 p-3.5 text-xs"
                    >
                      <div className="flex items-start gap-2">
                        <HardDrive className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" />
                        <div className="min-w-0 flex-1">
                          <div className="font-medium text-[var(--text-primary)]">
                            后台任务 <code className="font-mono">tmp/</code> 缓存已占{" "}
                            <span className="font-mono text-amber-600 dark:text-amber-300">
                              {(tmpWarnStats.totalBytes / 1024 / 1024 / 1024).toFixed(2)} GB
                            </span>
                          </div>
                          <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                            {tmpWarnStats.cleanableDirCount} 个已停止任务目录可安全清理，绝不删除卡片与对话历史
                          </p>
                        </div>
                      </div>
                      <div className="flex items-center gap-2 pl-5">
                        <button
                          type="button"
                          disabled={tmpCleaning}
                          onClick={() => {
                            setNotifOpen(false);
                            onRequestCleanTmp();
                          }}
                          className="rounded-lg border border-[var(--tone-warn-border)] bg-[var(--tone-warn-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--tone-warn)] transition hover:brightness-95 disabled:opacity-40"
                        >
                          {tmpCleaning ? "清理中..." : "一键安全清理"}
                        </button>
                        <button
                          type="button"
                          onClick={onSnoozeTmpWarn}
                          className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:underline"
                        >
                          7 天内不再提醒
                        </button>
                      </div>
                    </div>
                  )}

                  {spotlightConflictMessage && (
                    <div
                      data-testid="notif-spotlight-conflict"
                      className="space-y-2 p-3.5 text-xs"
                    >
                      <div className="flex items-start gap-2">
                        <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" />
                        <div className="min-w-0 flex-1">
                          <div className="font-medium text-[var(--text-primary)]">
                            全局轻浮窗热键冲突
                          </div>
                          <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                            {spotlightConflictMessage}
                          </p>
                        </div>
                      </div>
                      {onOpenDesktopSettings && (
                        <div className="pl-5">
                          <button
                            type="button"
                            onClick={() => {
                              setNotifOpen(false);
                              onOpenDesktopSettings();
                            }}
                            className="inline-flex items-center gap-0.5 rounded-md bg-amber-500/15 px-2.5 py-1 text-[11px] font-medium text-amber-700 hover:bg-amber-500/25 dark:text-amber-300"
                          >
                            前往设置换绑
                            <ArrowUpRight className="h-3 w-3" />
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <span className="mx-1 h-3.5 w-px bg-[var(--border-hairline)]" />

        {/* Native Windows-Style Window Controls */}
        <div className="flex h-10 items-stretch">
          <button
            type="button"
            data-testid="window-minimize-btn"
            onClick={handleMinimize}
            title="最小化"
            aria-label="最小化"
            className="flex w-10 items-center justify-center text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <Minus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            data-testid="window-maximize-btn"
            onClick={handleToggleMaximize}
            title={maximized ? "向下还原" : "最大化"}
            aria-label={maximized ? "向下还原" : "最大化"}
            className="flex w-10 items-center justify-center text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            {maximized ? (
              <Copy className="h-3 w-3 -scale-x-100" />
            ) : (
              <Square className="h-3 w-3" />
            )}
          </button>
          <button
            type="button"
            data-testid="window-close-btn"
            onClick={handleClose}
            title="关闭"
            aria-label="关闭"
            className="flex w-11 items-center justify-center text-[var(--text-secondary)] transition hover:bg-rose-600 hover:text-white"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </header>
  );
}
