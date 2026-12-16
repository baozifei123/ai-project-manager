import {
  ArrowRight,
  Crosshair,
  Flame,
  GitBranch,
  Play,
  Radio,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { engineDisplayName, engineShortTag } from "../lib/aiEngine";
import { formatRelativeTime } from "../lib/promptBundle";
import {
  classifyT3ContextStatus,
  formatContextTokensCompact,
  resolveT3ContextThresholds,
} from "../lib/t3codeUtils";
import {
  buildUnifiedRadarSessions,
  type RadarSessionStatus,
  type UnifiedRadarSession,
} from "../lib/unifiedRadar";
import type {
  AgentStealthOverview,
  AiEngine,
  AppSettings,
  CodexSessionEntry,
  ProjectView,
  T3Overview,
} from "../types";
import type { SessionProgressTarget } from "./SessionToProgressModal";

const STATUS_BADGE: Record<
  RadarSessionStatus,
  { label: string; cls: string; pulse?: boolean }
> = {
  blocked: {
    label: "待介入",
    cls: "bg-rose-500/15 text-rose-600 dark:text-rose-300 border-rose-500/35",
    pulse: true,
  },
  running: {
    label: "运行中",
    cls: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/35",
    pulse: true,
  },
  live: {
    label: "活跃",
    cls: "bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30",
  },
  idle: {
    label: "空闲",
    cls: "bg-zinc-500/10 text-[var(--text-muted)] border-[var(--border-hairline)]",
  },
  hidden: {
    label: "隐身",
    cls: "bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/30",
  },
  archived: {
    label: "归档",
    cls: "bg-zinc-500/10 text-[var(--text-muted)] border-[var(--border-hairline)]",
  },
};

export interface UnifiedRadarTabProps {
  projects: ProjectView[];
  settings: AppSettings;
  enabledEngines: AiEngine[];
  stealthOverview: AgentStealthOverview | null;
  onReloadStealth: (silent?: boolean) => Promise<void>;
  onSwitchEngineTab: (engine: AiEngine) => void;
  onInspectProject?: (projectId: string) => void;
  onRecordSessionProgress?: (target: SessionProgressTarget) => void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}

export function UnifiedRadarTab({
  projects,
  settings,
  enabledEngines,
  stealthOverview,
  onReloadStealth,
  onSwitchEngineTab,
  onInspectProject,
  onRecordSessionProgress,
  onToast,
}: UnifiedRadarTabProps) {
  const [t3Overview, setT3Overview] = useState<T3Overview | null>(null);
  const [codexSessions, setCodexSessions] = useState<CodexSessionEntry[] | null>(
    null
  );
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [engineFilter, setEngineFilter] = useState<AiEngine | "all">("all");
  const [onlyActive, setOnlyActive] = useState(false);
  const [query, setQuery] = useState("");

  const t3HomeOverride = settings.t3codeHomePath?.trim() || null;
  const contextConfig = useMemo(
    () => resolveT3ContextThresholds(settings),
    [settings]
  );

  const refreshAll = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        await Promise.all([
          enabledEngines.includes("claude") || enabledEngines.includes("agy")
            ? onReloadStealth(true)
            : Promise.resolve(),
          enabledEngines.includes("t3")
            ? api
                .getT3Overview(t3HomeOverride)
                .then((res) => setT3Overview(res))
                .catch(() => {})
            : Promise.resolve(),
          enabledEngines.includes("codex")
            ? api
                .listCodexSessions(false)
                .then((res) => setCodexSessions(res))
                .catch(() => {})
            : Promise.resolve(),
        ]);
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [enabledEngines, onReloadStealth, t3HomeOverride]
  );

  useEffect(() => {
    void refreshAll(false);
  }, [refreshAll]);

  const { sessions, stats } = useMemo(
    () =>
      buildUnifiedRadarSessions({
        projects,
        stealthOverview,
        t3Overview,
        codexSessions,
        enabledEngines,
      }),
    [projects, stealthOverview, t3Overview, codexSessions, enabledEngines]
  );

  const visibleSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sessions.filter((s) => {
      if (engineFilter !== "all" && s.engine !== engineFilter) return false;
      if (
        onlyActive &&
        s.status !== "blocked" &&
        s.status !== "running" &&
        s.status !== "live"
      ) {
        return false;
      }
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        s.preview.toLowerCase().includes(q) ||
        (s.projectName ?? "").toLowerCase().includes(q) ||
        (s.branch ?? "").toLowerCase().includes(q)
      );
    });
  }, [sessions, engineFilter, onlyActive, query]);

  const handleSyncAll = async () => {
    setSyncing(true);
    try {
      const rep = await api.syncAllProjectsToSessions(t3HomeOverride);
      onToast(rep.message || "三方会话状态同步完成", "success");
      await refreshAll(true);
    } catch (e) {
      onToast(`同步失败: ${String(e)}`, "error");
    } finally {
      setSyncing(false);
    }
  };

  const handleWakeSession = async (s: UnifiedRadarSession) => {
    try {
      if (s.engine === "t3") {
        await api.focusT3AppWindow(t3HomeOverride, s.projectPath, s.t3ThreadId);
        onToast(`已聚焦 T3 线程：${s.title}`, "success");
        return;
      }
      if (!s.projectPath) {
        onToast("该会话缺少工作目录，请前往对应引擎标签页查看", "info");
        return;
      }
      if (s.engine === "claude") {
        await api.openClaudeSessionSmart(
          s.projectPath,
          s.sessionId || s.rawId,
          s.jobId
        );
        onToast(`已唤起 Claude 会话：${s.title}`, "success");
      } else if (s.engine === "agy") {
        await api.openAgyResumeTerminal(s.projectPath, s.rawId);
        onToast(`已续聊 Antigravity：${s.title}`, "success");
      } else {
        await api.openCodexResumeTerminal(s.projectPath, s.rawId);
        onToast(`已续聊 Codex：${s.title}`, "success");
      }
    } catch (e) {
      onToast(String(e), "error");
    }
  };

  return (
    <div
      data-testid="unified-radar-tab"
      className="flex h-full flex-col overflow-hidden"
    >
      {/* Top 4-Engine Telemetry Bar */}
      <div className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 py-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Radio className="h-4 w-4 text-[var(--accent)]" />
            <h1 className="text-sm font-semibold text-[var(--text-primary)]">
              四引擎统一实时脉冲
            </h1>
            <span className="rounded-full bg-[var(--surface-subtle)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
              {visibleSessions.length} 条信号
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1">
              <Search className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜会话 / 项目 / 分支…"
                className="w-36 bg-transparent text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] sm:w-48"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={() => setOnlyActive((v) => !v)}
              className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                onlyActive
                  ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
              }`}
            >
              {onlyActive ? "● 仅看活跃/运行" : "○ 全部状态"}
            </button>

            <button
              type="button"
              disabled={loading}
              onClick={() => void refreshAll(false)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-xs text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              刷新
            </button>

            <button
              type="button"
              disabled={syncing}
              onClick={() => void handleSyncAll()}
              className="pm-btn-primary inline-flex items-center gap-1 rounded-lg px-3 py-1 text-xs font-medium disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
              三方状态同步
            </button>
          </div>
        </div>

        {/* Engine KPI Strip */}
        <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
          {enabledEngines.map((eng) => {
            const st = stats[eng];
            const active = engineFilter === eng;
            const hasAlert = st.blocked > 0;
            const hasRunning = st.running > 0;
            return (
              <div
                key={eng}
                onClick={() => setEngineFilter(active ? "all" : eng)}
                className={`flex cursor-pointer items-center justify-between rounded-xl border px-3.5 py-2.5 transition ${
                  active
                    ? "border-[var(--accent)] bg-[var(--accent-soft)] ring-1 ring-[var(--accent-border)]"
                    : "border-[var(--border-hairline)] bg-[var(--surface-base)]/60 hover:border-[var(--border-strong)]"
                }`}
              >
                <div>
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`h-2 w-2 rounded-full ${
                        hasAlert
                          ? "animate-pulse bg-rose-500"
                          : hasRunning
                          ? "animate-pulse bg-emerald-500"
                          : st.active > 0
                          ? "bg-sky-500"
                          : "bg-zinc-400"
                      }`}
                    />
                    <span className="text-xs font-semibold text-[var(--text-primary)]">
                      {engineDisplayName(eng)}
                    </span>
                  </div>
                  <div className="mt-1 flex items-baseline gap-2 font-mono">
                    <span className="text-lg font-bold text-[var(--text-primary)]">
                      {st.total}
                    </span>
                    <span className="text-[11px] text-[var(--text-muted)]">
                      {hasAlert
                        ? `${st.blocked} 待介入`
                        : hasRunning
                        ? `${st.running} 运行中`
                        : `${st.active} 活跃`}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  title={`进入 ${engineDisplayName(eng)} 深度治理工作台`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSwitchEngineTab(eng);
                  }}
                  className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--accent)]"
                >
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
        </div>
      </div>

      {/* Unified Live Stream */}
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
        <div className="mx-auto flex max-w-5xl flex-col gap-2">
          {visibleSessions.map((s) => {
            const badge = STATUS_BADGE[s.status];
            return (
              <div
                key={s.id}
                className="pm-card group flex items-center gap-3 rounded-xl border px-3.5 py-2.5 hover:border-[var(--border-strong)]"
              >
                <span className="flex h-8 w-10 shrink-0 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] font-mono text-[11px] font-bold text-[var(--accent)]">
                  {engineShortTag(s.engine)}
                </span>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${badge.cls}`}
                    >
                      {badge.pulse && (
                        <span className="h-1.5 w-1.5 rounded-full bg-current animate-pulse" />
                      )}
                      {s.status === "blocked" && <Flame className="h-2.5 w-2.5" />}
                      {badge.label}
                    </span>

                    {s.projectName && (
                      <button
                        type="button"
                        onClick={() => {
                          if (s.projectId && onInspectProject) {
                            onInspectProject(s.projectId);
                          }
                        }}
                        className="rounded-md bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-primary)] transition hover:text-[var(--accent)]"
                      >
                        {s.projectName}
                      </button>
                    )}

                    {s.branch && (
                      <span className="inline-flex items-center gap-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                        <GitBranch className="h-3 w-3" />
                        {s.branch}
                      </span>
                    )}

                    {s.engine === "t3" &&
                      s.contextUsedTokens != null &&
                      s.contextUsedTokens > 0 && (() => {
                        const ctxStatus = classifyT3ContextStatus(
                          {
                            provider: s.t3Provider ?? "",
                            contextUsedTokens: s.contextUsedTokens,
                            idleDays: s.idleDays ?? 0,
                            isArchived: s.status === "archived",
                            isSettled: Boolean(s.isSettled),
                          },
                          contextConfig
                        );
                        const usedLabel = formatContextTokensCompact(s.contextUsedTokens);
                        const maxLabel = formatContextTokensCompact(s.contextMaxTokens);
                        return (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleWakeSession(s);
                            }}
                            title={
                              ctxStatus === "zombie_bloated"
                                ? `当前上下文 ${usedLabel}${maxLabel !== "—" ? ` / ${maxLabel}` : ""} · 闲置 ${s.idleDays ?? 0} 天，建议零成本 Settle 归档（点击在 T3 中打开）`
                                : ctxStatus === "active_critical"
                                ? `当前上下文 ${usedLabel}${maxLabel !== "—" ? ` / ${maxLabel}` : ""} · 已超红线，点击直跳 T3 执行 /compact 或 handoff`
                                : ctxStatus === "active_warn"
                                ? `当前上下文 ${usedLabel}${maxLabel !== "—" ? ` / ${maxLabel}` : ""} · 已达预警线，点击直跳 T3 查看`
                                : `当前上下文 ${usedLabel}${maxLabel !== "—" ? ` / ${maxLabel}` : ""}（点击在 T3 中打开）`
                            }
                            className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold transition ${
                              ctxStatus === "active_critical"
                                ? "bg-rose-500/18 text-rose-700 ring-1 ring-rose-500/35 hover:bg-rose-500/30 dark:text-rose-300"
                                : ctxStatus === "active_warn"
                                ? "bg-amber-500/18 text-amber-800 ring-1 ring-amber-500/35 hover:bg-amber-500/30 dark:text-amber-300"
                                : ctxStatus === "zombie_bloated"
                                ? "bg-violet-500/18 text-violet-700 ring-1 ring-violet-500/35 hover:bg-violet-500/30 dark:text-violet-300"
                                : "bg-[var(--surface-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                            }`}
                          >
                            {usedLabel}
                            {ctxStatus === "zombie_bloated" ? " · 僵尸" : ""}
                          </button>
                        );
                      })()}

                    <span className="ml-auto font-mono text-[10.5px] text-[var(--text-muted)]">
                      {s.updatedTs ? formatRelativeTime(s.updatedTs) : ""}
                    </span>
                  </div>

                  <p className="mt-1 truncate text-[13px] font-semibold text-[var(--text-primary)]">
                    {s.title}
                  </p>
                  <p className="mt-0.5 truncate text-xs text-[var(--text-secondary)]">
                    {s.preview}
                  </p>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {s.projectId && onInspectProject && (
                    <button
                      type="button"
                      title="锁定到工作台右侧作战舱"
                      onClick={() => onInspectProject(s.projectId!)}
                      className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--accent)]"
                    >
                      <Crosshair className="h-3.5 w-3.5" />
                    </button>
                  )}
                  {onRecordSessionProgress && (
                    <button
                      type="button"
                      title="一键沉淀此会话为项目进展"
                      onClick={() =>
                        onRecordSessionProgress({
                          sessionId: s.sessionId ?? (s.engine === "codex" ? s.rawId : undefined),
                          jobId: s.jobId,
                          t3ThreadId: s.t3ThreadId,
                          t3HomeOverride,
                          codexRolloutPath: s.codexRolloutPath,
                          sessionName: s.title,
                          projectPath: s.projectPath,
                          projectId: s.projectId,
                          engine: s.engine,
                          isRunning: s.status === "running" || s.status === "blocked",
                        })
                      }
                      className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                    >
                      沉淀
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleWakeSession(s)}
                    className="pm-btn-primary inline-flex h-7 items-center gap-1 rounded-lg px-2.5 text-[11px] font-semibold"
                  >
                    <Play className="h-3 w-3 fill-current" />
                    唤醒
                  </button>
                </div>
              </div>
            );
          })}

          {!loading && visibleSessions.length === 0 && (
            <div className="py-16 text-center text-xs text-[var(--text-muted)]">
              当前筛选条件下暂无会话脉冲
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
