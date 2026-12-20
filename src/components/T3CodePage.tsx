import { listen } from "@tauri-apps/api/event";
import {
  AlertTriangle,
  ArrowRightLeft,
  FolderKanban,
  GitFork,
  Layers,
  MessageSquare,
  Power,
  RefreshCw,
  Settings2,
  Square,
  X,
} from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { getCachedT3Overview, setCachedT3Overview } from "../lib/pageCache";
import { normalizeWinPathKey } from "../lib/stealthUtils";
import { formatBytesCompact, resolveT3ContextThresholds } from "../lib/t3codeUtils";
import type { SessionsProjectFilter } from "./SessionsCenterPage";
import type {
  AppSettings,
  T3BatchActionReport,
  T3BatchProgressEvent,
  T3Overview,
  T3ProjectBatchAction,
} from "../types";
import type { SessionProgressTarget } from "./SessionToProgressModal";
import { BatchReportModal } from "./t3code/BatchReportModal";

const T3MigrationPane = lazy(() =>
  import("./t3code/T3MigrationPane").then((m) => ({ default: m.T3MigrationPane }))
);
const T3ProjectsPane = lazy(() =>
  import("./t3code/T3ProjectsPane").then((m) => ({ default: m.T3ProjectsPane }))
);
const T3ThreadsPane = lazy(() =>
  import("./t3code/T3ThreadsPane").then((m) => ({ default: m.T3ThreadsPane }))
);
const T3WorktreesPane = lazy(() =>
  import("./t3code/T3WorktreesPane").then((m) => ({ default: m.T3WorktreesPane }))
);

type T3SubTab = "threads" | "projects" | "worktrees";

export type T3ToastFn = (
  msg: string,
  tone?: "info" | "success" | "error",
  action?: { label: string; onClick: () => void }
) => void;

export function T3CodePage({
  settings,
  onSettingsSaved,
  initialPreviewThreadId,
  onClearInitialPreviewThread,
  initialProjectFilter,
  onClearInitialProjectFilter,
  onRecordSessionProgress,
  onAiPmProjectsChanged,
  onToast,
}: {
  settings: AppSettings;
  onSettingsSaved: (next: AppSettings) => void;
  initialPreviewThreadId?: string | null;
  onClearInitialPreviewThread?: () => void;
  initialProjectFilter?: SessionsProjectFilter | null;
  onClearInitialProjectFilter?: () => void;
  onRecordSessionProgress?: (target: SessionProgressTarget) => void;
  onAiPmProjectsChanged?: () => Promise<void>;
  onToast: T3ToastFn;
}) {
  const contextConfig = useMemo(
    () => resolveT3ContextThresholds(settings),
    [settings]
  );
  const [subTab, setSubTab] = useState<T3SubTab>("threads");
  const [focusProjectId, setFocusProjectId] = useState<string | null>(null);
  const [cleanupReport, setCleanupReport] = useState<{
    report: T3BatchActionReport;
    title: string;
    danger: boolean;
    confirmFn?: () => Promise<void>;
  } | null>(null);
  const homeOverride = settings.t3codeHomePath?.trim() || null;
  const [overview, setOverview] = useState<T3Overview | null>(() =>
    getCachedT3Overview(homeOverride)
  );
  const [loading, setLoading] = useState(() => !getCachedT3Overview(homeOverride));
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<T3BatchProgressEvent | null>(null);
  const [homeConfigOpen, setHomeConfigOpen] = useState(false);
  const [migrationOpen, setMigrationOpen] = useState(false);
  const [homeDraft, setHomeDraft] = useState(settings.t3codeHomePath ?? "");

  const loadOverview = useCallback(
    async (silent = false) => {
      if (!silent && !getCachedT3Overview(homeOverride)) setLoading(true);
      try {
        const res = await api.getT3Overview(homeOverride);
        setOverview(res);
        setCachedT3Overview(homeOverride, res);
      } catch (err) {
        if (!silent) onToast(`加载 T3 Code 数据失败: ${String(err)}`, "error");
      } finally {
        setLoading(false);
      }
    },
    [homeOverride, onToast]
  );

  useEffect(() => {
    const cached = getCachedT3Overview(homeOverride);
    if (cached) {
      setOverview(cached);
      setLoading(false);
      void loadOverview(true);
    } else {
      void loadOverview(false);
    }
  }, [homeOverride, loadOverview]);

  useEffect(() => {
    if (!initialProjectFilter || !overview) return;
    const targetKey = normalizeWinPathKey(initialProjectFilter.projectPath);
    const matched = overview.projects.find(
      (p) => normalizeWinPathKey(p.workspaceRoot) === targetKey
    );
    if (matched) {
      setSubTab("threads");
      setFocusProjectId(matched.projectId);
    } else if (!loading) {
      onToast(
        `T3 Code 中暂无「${initialProjectFilter.projectName}」的关联项目`,
        "info"
      );
    }
    if (matched || !loading) {
      onClearInitialProjectFilter?.();
    }
  }, [
    initialProjectFilter,
    overview,
    loading,
    onClearInitialProjectFilter,
    onToast,
  ]);

  useEffect(() => {
    const unlistenPromise = listen<T3BatchProgressEvent>(
      "t3-batch-progress",
      (event) => {
        setProgress(event.payload);
        if (event.payload.done) {
          window.setTimeout(() => {
            setProgress((cur) =>
              cur && cur.opId === event.payload.opId ? null : cur
            );
          }, 2200);
        }
      }
    );
    return () => {
      unlistenPromise.then((fn) => fn()).catch(() => {});
    };
  }, []);

  // Auto-refresh when backend FS watcher detects T3 state.sqlite changes
  useEffect(() => {
    let timer: number | null = null;
    const unlistenPromise = listen("t3-state-changed", () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void loadOverview(true);
      }, 400);
    });
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      unlistenPromise.then((fn) => fn()).catch(() => {});
    };
  }, [loadOverview]);

  const handleLaunchT3 = async () => {
    try {
      const msg = await api.launchT3App(homeOverride, null);
      onToast(msg, "success");
      window.setTimeout(() => {
        loadOverview();
      }, 3000);
    } catch (err) {
      onToast(String(err), "error");
    }
  };

  const handleSaveCustomHome = async () => {
    try {
      const saved = await api.saveSettings({
        ...settings,
        t3codeHomePath: homeDraft.trim(),
      });
      onSettingsSaved(saved);
      setHomeConfigOpen(false);
      onToast("已更新 T3CODE_HOME 路径设置", "success");
    } catch (err) {
      onToast(`保存设置失败: ${String(err)}`, "error");
    }
  };

  const handleCancelBatch = () => {
    api
      .cancelT3BatchOperation()
      .then(() => onToast("已请求中止当前批量任务（将在当前条完成后停止）", "info"))
      .catch((err) => onToast(String(err), "error"));
  };

  const retriedPreviewThreadRef = useRef<string | null>(null);

  useEffect(() => {
    if (!initialPreviewThreadId) return;
    setSubTab("threads");
    if (
      overview &&
      !overview.threads.some((t) => t.threadId === initialPreviewThreadId) &&
      retriedPreviewThreadRef.current !== initialPreviewThreadId
    ) {
      retriedPreviewThreadRef.current = initialPreviewThreadId;
      loadOverview();
    }
  }, [initialPreviewThreadId, overview, loadOverview]);

  const handleRunProjectCleanup = async (
    ids: string[],
    action: T3ProjectBatchAction,
    title: string,
    danger?: boolean
  ) => {
    if (ids.length === 0) return;
    if (action === "archive") {
      if (!overview?.env.serverOnline) {
        onToast("T3 Code 服务当前离线，请先拉起 T3 Code", "error");
        return;
      }
      setBusy(true);
      try {
        const rep = await api.runT3ProjectBatch({
          homeOverride,
          projectIds: ids,
          action: "archive",
          dryRun: false,
        });
        await loadOverview();
        const okIds = rep.items.filter((i) => i.status === "ok").map((i) => i.id);
        onToast(
          rep.summary,
          rep.failed > 0 ? "error" : "success",
          okIds.length > 0
            ? {
                label: "撤销",
                onClick: () => {
                  api
                    .runT3ProjectBatch({
                      homeOverride,
                      projectIds: okIds,
                      action: "unarchive",
                      dryRun: false,
                    })
                    .then(() => loadOverview())
                    .catch((e) => onToast(String(e), "error"));
                },
              }
            : undefined
        );
      } catch (err) {
        onToast(`清理空项目失败: ${String(err)}`, "error");
      } finally {
        setBusy(false);
      }
      return;
    }

    try {
      const preview = await api.runT3ProjectBatch({
        homeOverride,
        projectIds: ids,
        action,
        forceRemove: false,
        dryRun: true,
      });
      setCleanupReport({
        report: preview,
        title,
        danger: Boolean(danger),
        confirmFn: async () => {
          if (!overview?.env.serverOnline) {
            onToast("T3 Code 服务当前离线，请先拉起 T3 Code", "error");
            return;
          }
          setBusy(true);
          try {
            const finalRep = await api.runT3ProjectBatch({
              homeOverride,
              projectIds: ids,
              action,
              forceRemove: false,
              dryRun: false,
            });
            setCleanupReport({
              report: finalRep,
              title: `${title} · 完成`,
              danger: false,
            });
            await loadOverview();
            onToast(finalRep.summary, finalRep.failed > 0 ? "error" : "success");
          } catch (err) {
            onToast(`执行失败: ${String(err)}`, "error");
          } finally {
            setBusy(false);
          }
        },
      });
    } catch (err) {
      onToast(`生成预演失败: ${String(err)}`, "error");
    }
  };

  const handleJumpToProjectThreads = (projectId: string) => {
    setFocusProjectId(projectId);
    setSubTab("threads");
  };

  const subTabs: {
    id: T3SubTab;
    label: string;
    icon: typeof MessageSquare;
    badge?: number;
  }[] = [
    {
      id: "threads",
      label: "会话管理",
      icon: MessageSquare,
      badge: overview?.totalThreads,
    },
    {
      id: "projects",
      label: "项目管理",
      icon: FolderKanban,
      badge: overview?.totalProjects,
    },
    {
      id: "worktrees",
      label: "Worktree 清理",
      icon: GitFork,
    },
  ];

  return (
    <div className="flex h-full flex-col overflow-hidden" data-testid="t3code-page">
      {/* Top Header */}
      <div className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <Layers className="h-4 w-4 text-[var(--accent)]" />
            <h1 className="text-sm font-semibold tracking-tight text-[var(--text-primary)]">
              T3 Code 批量管理中心
            </h1>
            {overview && (
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                  overview.env.serverOnline
                    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                    : "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    overview.env.serverOnline ? "bg-emerald-500" : "bg-amber-500"
                  }`}
                />
                {overview.env.serverOnline
                  ? `服务在线${
                      overview.env.serverVersion
                        ? ` · v${overview.env.serverVersion}`
                        : ""
                    }`
                  : "服务离线（只读降级模式）"}
              </span>
            )}
            {overview && overview.env.stateDbExists && (
              <span className="rounded-md bg-[var(--surface-subtle)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                statev2.sqlite · {formatBytesCompact(overview.env.stateDbBytes)}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setMigrationOpen(true)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              title="跨工具迁移向导（导入/导出）"
            >
              <ArrowRightLeft className="h-3.5 w-3.5" />
              跨工具迁移
            </button>
            <button
              type="button"
              onClick={() => {
                setHomeDraft(settings.t3codeHomePath ?? "");
                setHomeConfigOpen(true);
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              title="配置自定义 T3CODE_HOME 路径"
            >
              <Settings2 className="h-3.5 w-3.5" />
              路径设置
            </button>
            <button
              type="button"
              onClick={handleLaunchT3}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                overview && !overview.env.serverOnline
                  ? "bg-amber-500 text-white hover:bg-amber-400"
                  : "border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-primary)] hover:border-[var(--accent)]"
              }`}
            >
              <Power className="h-3.5 w-3.5" />
              {overview && !overview.env.serverOnline
                ? "一键拉起 T3 Code"
                : "打开 T3 Code"}
            </button>
            <button
              type="button"
              onClick={() => void loadOverview(false)}
              disabled={loading || busy}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              刷新
            </button>
          </div>
        </div>

        {/* Offline Degraded Banner */}
        {overview && !overview.env.serverOnline && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-800 dark:text-amber-200">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-500" />
              <span>
                T3 Code 本地服务当前未启动：你可以正常<strong>只读浏览全部历史会话/预览消息</strong>与<strong>清理孤儿 Worktree</strong>；执行写操作前请先拉起 T3 Code。
              </span>
            </div>
            <button
              type="button"
              onClick={handleLaunchT3}
              className="shrink-0 rounded-lg bg-amber-500 px-3 py-1 text-[11px] font-semibold text-white hover:bg-amber-400"
            >
              立即拉起 T3 Code
            </button>
          </div>
        )}

        {/* Live Batch Progress Bar */}
        {progress && (
          <div className="mt-3 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)]/60 px-3.5 py-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0 flex-1 truncate font-medium text-[var(--text-primary)]">
                批量执行中 ({progress.completed}/{progress.total})：{progress.currentLabel}
              </div>
              <div className="flex shrink-0 items-center gap-2 text-[11px]">
                <span className="text-emerald-600 dark:text-emerald-400">
                  成功 {progress.succeeded}
                </span>
                <span className="text-amber-600 dark:text-amber-400">
                  跳过 {progress.skipped}
                </span>
                {progress.failed > 0 && (
                  <span className="text-rose-600 dark:text-rose-400">
                    失败 {progress.failed}
                  </span>
                )}
                {!progress.done && (
                  <button
                    type="button"
                    onClick={handleCancelBatch}
                    className="inline-flex items-center gap-1 rounded-md bg-rose-600 px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-rose-500"
                  >
                    <Square className="h-2.5 w-2.5 fill-current" /> 中止
                  </button>
                )}
              </div>
            </div>
            <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-base)]">
              <div
                className="h-full rounded-full bg-[var(--accent)] transition-all duration-200"
                style={{
                  width: `${
                    progress.total > 0
                      ? Math.min(100, Math.round((progress.completed / progress.total) * 100))
                      : 0
                  }%`,
                }}
              />
            </div>
          </div>
        )}

        {/* Sub-Tabs */}
        <div className="mt-3 flex flex-wrap items-center gap-1">
          {subTabs.map((tab) => {
            const Icon = tab.icon;
            const active = subTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSubTab(tab.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                  active
                    ? "bg-[var(--accent-soft)] text-[var(--accent)] ring-1 ring-[var(--accent-border)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {tab.label}
                {tab.badge !== undefined && (
                  <span className="rounded-full bg-[var(--surface-base)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                    {tab.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Main Content */}
      <div className="min-h-0 flex-1 overflow-hidden">
        {loading && !overview ? (
          <div className="flex h-full items-center justify-center text-xs text-[var(--text-muted)]">
            正在读取 T3 Code 本地数据库...
          </div>
        ) : !overview ? (
          <div className="flex h-full items-center justify-center text-xs text-[var(--text-muted)]">
            未能读取 T3 Code 环境信息，请检查 T3CODE_HOME 设置
          </div>
        ) : (
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center text-xs text-[var(--text-muted)]">
                正在加载 T3 Code 面板...
              </div>
            }
          >
            {subTab === "threads" ? (
              <T3ThreadsPane
                overview={overview}
                contextConfig={contextConfig}
                homeOverride={homeOverride}
                initialProjectId={focusProjectId}
                onClearInitialProject={() => setFocusProjectId(null)}
                initialPreviewThreadId={
                  initialPreviewThreadId &&
                  (overview.threads.some((t) => t.threadId === initialPreviewThreadId) ||
                    (!loading && retriedPreviewThreadRef.current === initialPreviewThreadId))
                    ? initialPreviewThreadId
                    : null
                }
                onClearInitialPreviewThread={onClearInitialPreviewThread}
                onRecordSessionProgress={onRecordSessionProgress}
                promptProgressOnSessionClose={
                  settings.promptProgressOnSessionClose ?? true
                }
                onAiPmProjectsChanged={onAiPmProjectsChanged}
                onRunProjectCleanup={handleRunProjectCleanup}
                busy={busy}
                onBusyChange={setBusy}
                onReload={() => loadOverview(true)}
                onToast={onToast}
              />
            ) : subTab === "projects" ? (
              <T3ProjectsPane
                overview={overview}
                homeOverride={homeOverride}
                busy={busy}
                onBusyChange={setBusy}
                onReload={() => loadOverview(true)}
                onAiPmProjectsChanged={onAiPmProjectsChanged}
                onJumpToProjectThreads={handleJumpToProjectThreads}
                onToast={onToast}
              />
            ) : (
              <T3WorktreesPane
                homeOverride={homeOverride}
                busy={busy}
                onBusyChange={setBusy}
                onToast={onToast}
              />
            )}
          </Suspense>
        )}
      </div>

      {/* One-off Cross-Tool Migration Modal (sunk out of primary sub-tabs) */}
      {migrationOpen && overview && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
          onClick={() => setMigrationOpen(false)}
        >
          <div
            className="flex h-[84vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-hairline)] px-5 py-3">
              <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                <ArrowRightLeft className="h-4 w-4 text-[var(--accent)]" />
                跨工具迁移向导
              </div>
              <button
                type="button"
                onClick={() => setMigrationOpen(false)}
                className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              <Suspense
                fallback={
                  <div className="flex items-center justify-center py-16 text-xs text-[var(--text-muted)]">
                    <RefreshCw className="mr-2 h-4 w-4 animate-spin" />
                    加载迁移面板...
                  </div>
                }
              >
                <T3MigrationPane
                  overview={overview}
                  homeOverride={homeOverride}
                  busy={busy}
                  onBusyChange={setBusy}
                  onReload={() => loadOverview(true)}
                  onToast={onToast}
                />
              </Suspense>
            </div>
          </div>
        </div>
      )}

      {/* Custom T3CODE_HOME Modal */}
      {homeConfigOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5 shadow-2xl">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                T3 Code 数据目录（T3CODE_HOME）
              </h3>
              <button
                type="button"
                onClick={() => setHomeConfigOpen(false)}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 text-xs">
              <p className="text-[11px] text-[var(--text-muted)]">
                留空则自动按环境变量 <code className="font-mono">T3CODE_HOME</code> 或默认目录{" "}
                <code className="font-mono">~/.t3</code> 定位。当前生效路径：
                <span className="mt-1 block font-mono text-[var(--text-secondary)]">
                  {overview?.env.t3Home}
                </span>
              </p>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={homeDraft}
                  onChange={(e) => setHomeDraft(e.target.value)}
                  placeholder="留空自动检测，如 C:\Users\you\.t3"
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 font-mono text-xs"
                />
                <button
                  type="button"
                  onClick={async () => {
                    const picked = await api.pickDirectory("选择 T3CODE_HOME 目录");
                    if (picked) setHomeDraft(picked);
                  }}
                  className="shrink-0 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)]"
                >
                  浏览
                </button>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setHomeConfigOpen(false)}
                  className="rounded-lg border border-[var(--border-hairline)] px-3 py-1.5 text-[var(--text-secondary)]"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={handleSaveCustomHome}
                  className="rounded-lg bg-[var(--accent)] px-4 py-1.5 font-semibold text-white"
                >
                  保存并应用
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      <BatchReportModal
        report={cleanupReport?.report ?? null}
        title={cleanupReport?.title ?? ""}
        confirmDanger={cleanupReport?.danger}
        executing={busy}
        onConfirmExecute={cleanupReport?.confirmFn}
        onClose={() => setCleanupReport(null)}
      />
    </div>
  );
}
