import {
  AlertTriangle,
  Archive,
  ArrowLeftRight,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Crosshair,
  Eye,
  EyeOff,
  Flame,
  FolderKanban,
  GitBranch,
  Layers,
  List,
  Loader2,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { engineDisplayName, engineShortTag } from "../lib/aiEngine";
import { formatRelativeTime } from "../lib/promptBundle";
import {
  classifyT3ContextStatus,
  formatContextTokensCompact,
  resolveT3ContextThresholds,
} from "../lib/t3codeUtils";
import { formatTokenCount } from "../lib/tokenHeatmap";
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
  SessionSummaryExtract,
  T3Overview,
  T3ThreadBatchAction,
  T3ThreadEntry,
} from "../types";
import type { CrossEngineRelayTarget } from "./CrossEngineRelayModal";
import type { SessionProgressTarget } from "./SessionToProgressModal";
import { T3ThreadPreviewDrawer } from "./t3code/T3ThreadPreviewDrawer";

const HEARTBEAT_MS = 12_000;

type RadarFocusFilter =
  | "signal"
  | "blocked"
  | "running"
  | "redline"
  | "zombie"
  | "all";

type RadarViewMode = "stream" | "by_project";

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
    cls: "bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]",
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
  onStartRelay?: (target: CrossEngineRelayTarget) => void;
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
  onStartRelay,
  onToast,
}: UnifiedRadarTabProps) {
  const [t3Overview, setT3Overview] = useState<T3Overview | null>(null);
  const [codexSessions, setCodexSessions] = useState<CodexSessionEntry[] | null>(
    null
  );
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [heartbeatOn, setHeartbeatOn] = useState(true);
  const [lastPulseAt, setLastPulseAt] = useState<string>("");
  const [engineFilter, setEngineFilter] = useState<AiEngine | "all">("all");
  const [focusFilter, setFocusFilter] = useState<RadarFocusFilter>("signal");
  const [viewMode, setViewMode] = useState<RadarViewMode>("stream");
  const [showFoldedHistory, setShowFoldedHistory] = useState(false);
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);

  // In-place preview & quick-triage state
  const [previewT3Thread, setPreviewT3Thread] = useState<T3ThreadEntry | null>(
    null
  );
  const [expandedSessionId, setExpandedSessionId] = useState<string | null>(null);
  const [inlineSummaries, setInlineSummaries] = useState<
    Record<string, { loading?: boolean; data?: SessionSummaryExtract; error?: string }>
  >({});
  const [busyActionId, setBusyActionId] = useState<string | null>(null);

  const refreshingRef = useRef(false);
  const t3HomeOverride = settings.t3codeHomePath?.trim() || null;
  const contextConfig = useMemo(
    () => resolveT3ContextThresholds(settings),
    [settings]
  );

  const refreshAll = useCallback(
    async (silent = false) => {
      if (refreshingRef.current) return;
      refreshingRef.current = true;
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
        const now = new Date();
        setLastPulseAt(
          `${String(now.getHours()).padStart(2, "0")}:${String(
            now.getMinutes()
          ).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`
        );
      } finally {
        refreshingRef.current = false;
        if (!silent) setLoading(false);
      }
    },
    [enabledEngines, onReloadStealth, t3HomeOverride]
  );

  useEffect(() => {
    void refreshAll(false);
  }, [refreshAll]);

  // Foreground 12s silent heartbeat + focus/event-driven refresh
  useEffect(() => {
    if (!heartbeatOn) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void refreshAll(true);
      }
    }, HEARTBEAT_MS);
    const onFocus = () => void refreshAll(true);
    const onCodexChanged = () => void refreshAll(true);
    window.addEventListener("focus", onFocus);
    window.addEventListener("codex-sessions-changed", onCodexChanged);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("codex-sessions-changed", onCodexChanged);
    };
  }, [heartbeatOn, refreshAll]);

  const t3ThreadMap = useMemo(() => {
    const map = new Map<string, T3ThreadEntry>();
    for (const th of t3Overview?.threads ?? []) {
      map.set(th.threadId, th);
    }
    return map;
  }, [t3Overview]);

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

  // Classify T3 context water-level once per session for anomaly pills & badges
  const enriched = useMemo(() => {
    return sessions.map((s) => {
      let ctxStatus: ReturnType<typeof classifyT3ContextStatus> | null = null;
      if (
        s.engine === "t3" &&
        s.contextUsedTokens != null &&
        s.contextUsedTokens > 0
      ) {
        ctxStatus = classifyT3ContextStatus(
          {
            provider: s.t3Provider ?? "",
            contextUsedTokens: s.contextUsedTokens,
            idleDays: s.idleDays ?? 0,
            isArchived: s.status === "archived",
            isSettled: Boolean(s.isSettled),
          },
          contextConfig
        );
      }
      const isRedline =
        ctxStatus === "active_critical" || ctxStatus === "active_warn";
      const isZombie = ctxStatus === "zombie_bloated";
      const isSignal =
        s.status === "blocked" ||
        s.status === "running" ||
        s.status === "live" ||
        isRedline ||
        isZombie;
      return { session: s, ctxStatus, isRedline, isZombie, isSignal };
    });
  }, [sessions, contextConfig]);

  const anomalyCounts = useMemo(() => {
    let blocked = 0;
    let running = 0;
    let redline = 0;
    let zombie = 0;
    let signal = 0;
    for (const e of enriched) {
      if (engineFilter !== "all" && e.session.engine !== engineFilter) continue;
      if (e.session.status === "blocked") blocked += 1;
      if (e.session.status === "running") running += 1;
      if (e.isRedline) redline += 1;
      if (e.isZombie) zombie += 1;
      if (e.isSignal) signal += 1;
    }
    return { blocked, running, redline, zombie, signal };
  }, [enriched, engineFilter]);

  const { primaryItems, foldedItems } = useMemo(() => {
    const q = deferredQuery.trim().toLowerCase();
    const base = enriched.filter((e) => {
      const s = e.session;
      if (engineFilter !== "all" && s.engine !== engineFilter) return false;
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        s.preview.toLowerCase().includes(q) ||
        (s.projectName ?? "").toLowerCase().includes(q) ||
        (s.branch ?? "").toLowerCase().includes(q)
      );
    });

    if (focusFilter === "blocked") {
      return {
        primaryItems: base.filter((e) => e.session.status === "blocked"),
        foldedItems: [],
      };
    }
    if (focusFilter === "running") {
      return {
        primaryItems: base.filter((e) => e.session.status === "running"),
        foldedItems: [],
      };
    }
    if (focusFilter === "redline") {
      return {
        primaryItems: base.filter((e) => e.isRedline),
        foldedItems: [],
      };
    }
    if (focusFilter === "zombie") {
      return {
        primaryItems: base.filter((e) => e.isZombie),
        foldedItems: [],
      };
    }
    if (focusFilter === "all") {
      return { primaryItems: base, foldedItems: [] };
    }
    // Default "signal": keep live/running/blocked/redline/zombie upfront, fold idle/hidden/archived
    return {
      primaryItems: base.filter((e) => e.isSignal),
      foldedItems: base.filter((e) => !e.isSignal),
    };
  }, [enriched, engineFilter, focusFilter, deferredQuery]);

  const groupedByProject = useMemo(() => {
    const groups = new Map<
      string,
      {
        key: string;
        projectId: string | null;
        projectName: string;
        items: typeof primaryItems;
      }
    >();
    const list =
      showFoldedHistory && focusFilter === "signal"
        ? [...primaryItems, ...foldedItems]
        : primaryItems;
    for (const item of list) {
      const key = item.session.projectId || item.session.projectName || "__unassigned__";
      const name = item.session.projectName || "未归属项目";
      const existing = groups.get(key);
      if (existing) {
        existing.items.push(item);
      } else {
        groups.set(key, {
          key,
          projectId: item.session.projectId,
          projectName: name,
          items: [item],
        });
      }
    }
    return Array.from(groups.values());
  }, [primaryItems, foldedItems, showFoldedHistory, focusFilter]);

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

  const handleQuickPreview = async (s: UnifiedRadarSession) => {
    if (s.engine === "t3" && s.t3ThreadId) {
      const th = t3ThreadMap.get(s.t3ThreadId);
      if (th) {
        setPreviewT3Thread(th);
        return;
      }
    }
    if (expandedSessionId === s.id) {
      setExpandedSessionId(null);
      return;
    }
    setExpandedSessionId(s.id);
    if (inlineSummaries[s.id]?.data || inlineSummaries[s.id]?.loading) {
      return;
    }
    if (s.engine === "claude" || s.engine === "codex") {
      setInlineSummaries((prev) => ({ ...prev, [s.id]: { loading: true } }));
      try {
        const data =
          s.engine === "claude"
            ? await api.extractSessionSummary(s.sessionId, s.jobId)
            : await api.extractCodexSessionSummary(s.rawId, s.codexRolloutPath);
        setInlineSummaries((prev) => ({ ...prev, [s.id]: { data } }));
      } catch (err) {
        setInlineSummaries((prev) => ({
          ...prev,
          [s.id]: { error: String(err) },
        }));
      }
    }
  };

  const handleSettleT3 = async (s: UnifiedRadarSession) => {
    if (!s.t3ThreadId || busyActionId) return;
    setBusyActionId(s.id);
    try {
      const rep = await api.runT3ThreadBatch({
        homeOverride: t3HomeOverride,
        threadIds: [s.t3ThreadId],
        action: "settle",
        skipRunning: true,
      });
      onToast(rep.summary || `已 Settle 归档线程：${s.title}`, "success");
      await refreshAll(true);
    } catch (e) {
      onToast(`Settle 失败: ${String(e)}`, "error");
    } finally {
      setBusyActionId(null);
    }
  };

  const handleHideClaude = async (s: UnifiedRadarSession) => {
    if (!s.jobId || busyActionId) return;
    setBusyActionId(s.id);
    try {
      const rep = await api.hideAgentSessions([s.jobId], false);
      onToast(rep.message || `已隐身收纳：${s.title}`, "success");
      await refreshAll(true);
    } catch (e) {
      onToast(`隐身失败: ${String(e)}`, "error");
    } finally {
      setBusyActionId(null);
    }
  };

  const handleDrawerT3Action = async (
    action: T3ThreadBatchAction,
    thread: T3ThreadEntry
  ) => {
    try {
      const rep = await api.runT3ThreadBatch({
        homeOverride: t3HomeOverride,
        threadIds: [thread.threadId],
        action,
        skipRunning: action !== "interrupt",
      });
      onToast(rep.summary || `操作完成 (${action})`, "success");
      setPreviewT3Thread(null);
      await refreshAll(true);
    } catch (e) {
      onToast(String(e), "error");
    }
  };

  const renderRow = (item: (typeof enriched)[number]) => {
    const { session: s, ctxStatus, isZombie } = item;
    const badge = STATUS_BADGE[s.status];
    const isExpanded = expandedSessionId === s.id;
    const summaryState = inlineSummaries[s.id];
    const isBusy = busyActionId === s.id;
    const canQuickSettleT3 =
      s.engine === "t3" &&
      Boolean(s.t3ThreadId) &&
      s.status !== "running" &&
      s.status !== "archived" &&
      !s.isSettled &&
      (isZombie || s.status === "idle");
    const canQuickHideClaude =
      s.engine === "claude" &&
      Boolean(s.jobId) &&
      s.status !== "running" &&
      s.status !== "blocked" &&
      s.status !== "hidden";

    return (
      <div
        key={s.id}
        className="pm-card group overflow-hidden rounded-xl border transition hover:border-[var(--border-strong)]"
      >
        <div className="flex items-center gap-3 px-3.5 py-2.5">
          <span className="flex h-8 w-10 shrink-0 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] font-mono text-[11px] font-bold text-[var(--accent)]">
            {engineShortTag(s.engine)}
          </span>

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${badge.cls}`}
              >
                {badge.pulse && (
                  <span className="h-1.5 w-1.5 rounded-full bg-current" />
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
                s.contextUsedTokens > 0 &&
                ctxStatus && (() => {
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
                          ? `当前上下文 ${usedLabel}${maxLabel !== "—" ? ` / ${maxLabel}` : ""} · 闲置 ${s.idleDays ?? 0} 天，建议零成本 Settle 归档`
                          : ctxStatus === "active_critical"
                          ? `当前上下文 ${usedLabel}${maxLabel !== "—" ? ` / ${maxLabel}` : ""} · 已超红线，点击直跳 T3 执行 /compact 或 handoff`
                          : ctxStatus === "active_warn"
                          ? `当前上下文 ${usedLabel}${maxLabel !== "—" ? ` / ${maxLabel}` : ""} · 已达预警线，点击直跳 T3 查看`
                          : `当前上下文 ${usedLabel}${maxLabel !== "—" ? ` / ${maxLabel}` : ""}`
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

              {s.engine === "codex" &&
                s.codexTokensUsed != null &&
                s.codexTokensUsed > 0 && (
                  <span className="rounded-full bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                    {formatTokenCount(s.codexTokensUsed)} tok
                  </span>
                )}

              <span className="ml-auto font-mono text-[10.5px] text-[var(--text-muted)]">
                {s.updatedTs ? formatRelativeTime(s.updatedTs) : ""}
              </span>
            </div>

            <button
              type="button"
              onClick={() => void handleQuickPreview(s)}
              title="点击展开轻量消息预览"
              className="mt-1 flex w-full items-center gap-1.5 text-left"
            >
              <span className="truncate text-[13px] font-semibold text-[var(--text-primary)] transition group-hover:text-[var(--accent)]">
                {s.title}
              </span>
              <Eye className="h-3 w-3 shrink-0 text-[var(--text-muted)] opacity-0 transition group-hover:opacity-100" />
            </button>
            <p className="mt-0.5 truncate text-xs text-[var(--text-secondary)]">
              {s.preview}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {canQuickSettleT3 && (
              <button
                type="button"
                disabled={isBusy}
                title="零成本 Settle 归档此闲置/僵尸线程"
                onClick={() => void handleSettleT3(s)}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-violet-500/30 bg-violet-500/10 px-2 text-[11px] font-medium text-violet-700 transition hover:bg-violet-500/20 disabled:opacity-50 dark:text-violet-300"
              >
                {isBusy ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Archive className="h-3 w-3" />
                )}
                Settle
              </button>
            )}
            {canQuickHideClaude && (
              <button
                type="button"
                disabled={isBusy}
                title="一键迁入 Claude 隐身保险箱（不删原始对话）"
                onClick={() => void handleHideClaude(s)}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 text-[11px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                {isBusy ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <EyeOff className="h-3 w-3" />
                )}
                隐身
              </button>
            )}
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
            {s.projectId && onStartRelay && (() => {
              const targetProj = projects.find((p) => p.id === s.projectId);
              if (!targetProj) return null;
              return (
                <button
                  type="button"
                  title="跨引擎一键接力：提取此会话摘要与脏文件交给另一引擎继续"
                  onClick={() =>
                    onStartRelay({
                      project: targetProj,
                      sourceEngine: s.engine,
                      sourceSessionTitle: s.title,
                      sourceSessionId: s.sessionId ?? (s.engine === "codex" ? s.rawId : undefined),
                      sourceJobId: s.jobId,
                      sourceT3ThreadId: s.t3ThreadId,
                      sourceCodexRolloutPath: s.codexRolloutPath,
                      sourcePreviewFallback: s.preview,
                      isSourceRunning: s.status === "running" || s.status === "blocked",
                    })
                  }
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 text-[11px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                >
                  <ArrowLeftRight className="h-3 w-3" />
                  接力
                </button>
              );
            })()}
            {onRecordSessionProgress && (
              <button
                type="button"
                title="一键沉淀此会话为项目进展"
                onClick={() =>
                  onRecordSessionProgress({
                    sessionId:
                      s.sessionId ?? (s.engine === "codex" ? s.rawId : undefined),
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

        {/* Inline Lightweight Preview Panel for Claude / Codex / AGY */}
        {isExpanded && (
          <div className="border-t border-[var(--border-hairline)] bg-[var(--surface-base)]/60 px-4 py-3 text-xs">
            {summaryState?.loading ? (
              <div className="flex items-center gap-2 text-[var(--text-muted)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                正在提取最近对话摘要…
              </div>
            ) : summaryState?.error ? (
              <div className="text-rose-500">
                提取摘要失败：{summaryState.error}
              </div>
            ) : summaryState?.data ? (
              <div className="space-y-2">
                {summaryState.data.suggestedFocus && (
                  <div className="flex items-center gap-1.5 text-[11px] text-[var(--accent)]">
                    <Sparkles className="h-3 w-3 shrink-0" />
                    <span className="font-medium">
                      最新焦点：{summaryState.data.suggestedFocus}
                    </span>
                  </div>
                )}
                <p className="whitespace-pre-wrap leading-relaxed text-[var(--text-secondary)]">
                  {summaryState.data.summary || s.preview}
                </p>
              </div>
            ) : (
              <div className="space-y-1 text-[var(--text-secondary)]">
                <p className="whitespace-pre-wrap leading-relaxed">{s.preview}</p>
                {s.projectPath && (
                  <p className="font-mono text-[10.5px] text-[var(--text-muted)]">
                    工作目录：{s.projectPath}
                  </p>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      data-testid="unified-radar-tab"
      className="flex h-full flex-col overflow-hidden"
    >
      {/* Top 4-Engine Telemetry Bar */}
      <div className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 py-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Radio className="h-4 w-4 text-[var(--accent)]" />
            <h1 className="text-sm font-semibold text-[var(--text-primary)]">
              四引擎统一实时脉冲
            </h1>
            <button
              type="button"
              onClick={() => setHeartbeatOn((v) => !v)}
              title={
                heartbeatOn
                  ? "点击暂停 12 秒自动心跳刷新"
                  : "点击恢复 12 秒自动心跳刷新"
              }
              className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold transition ${
                heartbeatOn
                  ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)]"
              }`}
            >
              {heartbeatOn ? (
                <>
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                  LIVE 12s{lastPulseAt ? ` · ${lastPulseAt}` : ""}
                </>
              ) : (
                <>
                  <Pause className="h-2.5 w-2.5" />
                  已暂停
                </>
              )}
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1">
              <Search className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜会话 / 项目 / 分支…"
                className="w-32 bg-transparent text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] sm:w-44"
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

            {/* Stream vs Project Grouping Switch */}
            <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setViewMode("stream")}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-medium transition ${
                  viewMode === "stream"
                    ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <List className="h-3 w-3" />
                时间流
              </button>
              <button
                type="button"
                onClick={() => setViewMode("by_project")}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-medium transition ${
                  viewMode === "by_project"
                    ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <FolderKanban className="h-3 w-3" />
                按项目
              </button>
            </div>

            <button
              type="button"
              disabled={loading}
              onClick={() => void refreshAll(false)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-xs text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
              />
              刷新
            </button>

            <button
              type="button"
              disabled={syncing}
              onClick={() => void handleSyncAll()}
              className="pm-btn-primary inline-flex items-center gap-1 rounded-lg px-3 py-1 text-xs font-medium disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`}
              />
              三方同步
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
                          ? "bg-rose-500"
                          : hasRunning
                          ? "bg-emerald-500"
                          : st.active > 0
                          ? "bg-[var(--accent-solid)]"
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

        {/* Anomaly Focus Filter Capsules */}
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {(
            [
              {
                id: "signal",
                label: "活跃与异常",
                count: anomalyCounts.signal,
                tone: "",
              },
              {
                id: "blocked",
                label: "待介入",
                count: anomalyCounts.blocked,
                tone:
                  anomalyCounts.blocked > 0
                    ? "text-rose-600 dark:text-rose-300"
                    : "",
              },
              {
                id: "running",
                label: "运行中",
                count: anomalyCounts.running,
                tone:
                  anomalyCounts.running > 0
                    ? "text-emerald-600 dark:text-emerald-300"
                    : "",
              },
              {
                id: "redline",
                label: "上下文红线/预警",
                count: anomalyCounts.redline,
                tone:
                  anomalyCounts.redline > 0
                    ? "text-amber-700 dark:text-amber-300"
                    : "",
              },
              {
                id: "zombie",
                label: "僵尸待清理",
                count: anomalyCounts.zombie,
                tone:
                  anomalyCounts.zombie > 0
                    ? "text-violet-700 dark:text-violet-300"
                    : "",
              },
              {
                id: "all",
                label: "全部信号",
                count: sessions.length,
                tone: "",
              },
            ] as const
          ).map((pill) => {
            const active = focusFilter === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                onClick={() => setFocusFilter(pill.id)}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                  active
                    ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
                }`}
              >
                {pill.id === "redline" && pill.count > 0 && (
                  <AlertTriangle className="h-3 w-3 text-amber-500" />
                )}
                <span>{pill.label}</span>
                <span className={`font-mono text-[10px] ${active ? "" : pill.tone}`}>
                  {pill.count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Unified Live Stream / Grouped By Project */}
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
        <div className="mx-auto flex max-w-5xl flex-col gap-3">
          {viewMode === "by_project" ? (
            groupedByProject.length === 0 ? (
              <div className="py-16 text-center text-xs text-[var(--text-muted)]">
                当前筛选下暂无活跃脉冲
              </div>
            ) : (
              groupedByProject.map((grp) => (
                <section key={grp.key} className="space-y-1.5">
                  <div className="flex items-center justify-between px-1">
                    <div className="flex items-center gap-2">
                      <Layers className="h-3.5 w-3.5 text-[var(--accent)]" />
                      <span className="text-xs font-semibold text-[var(--text-primary)]">
                        {grp.projectName}
                      </span>
                      <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                        {grp.items.length} 条
                      </span>
                    </div>
                    {grp.projectId && onInspectProject && (
                      <button
                        type="button"
                        onClick={() => onInspectProject(grp.projectId!)}
                        className="text-[11px] font-medium text-[var(--accent)] hover:underline"
                      >
                        打开作战舱 →
                      </button>
                    )}
                  </div>
                  <div className="flex flex-col gap-2">
                    {grp.items.map(renderRow)}
                  </div>
                </section>
              ))
            )
          ) : (
            <>
              <div className="flex flex-col gap-2">
                {primaryItems.map(renderRow)}
              </div>

              {!loading && primaryItems.length === 0 && foldedItems.length === 0 && (
                <div className="py-16 text-center text-xs text-[var(--text-muted)]">
                  当前筛选条件下暂无会话脉冲
                </div>
              )}

              {!loading && primaryItems.length === 0 && foldedItems.length > 0 && (
                <div className="rounded-xl border border-dashed border-[var(--border-hairline)] py-8 text-center text-xs text-[var(--text-muted)]">
                  此刻无运行中、待介入或红线异常会话，下方已折叠 {foldedItems.length} 条历史/空闲会话
                </div>
              )}

              {/* Folded Idle / Hidden / Archived Section */}
              {focusFilter === "signal" && foldedItems.length > 0 && (
                <div className="pt-2">
                  <button
                    type="button"
                    onClick={() => setShowFoldedHistory((v) => !v)}
                    className="flex w-full items-center justify-between rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3.5 py-2 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  >
                    <span className="flex items-center gap-1.5">
                      {showFoldedHistory ? (
                        <ChevronDown className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5" />
                      )}
                      {showFoldedHistory
                        ? "收起空闲 / 隐身 / 归档会话"
                        : `展开其余 ${foldedItems.length} 条空闲 / 隐身 / 归档会话`}
                    </span>
                    <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                      {foldedItems.length}
                    </span>
                  </button>
                  {showFoldedHistory && (
                    <div className="mt-2 flex flex-col gap-2 opacity-90">
                      {foldedItems.map(renderRow)}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Reused T3 Thread Preview Drawer */}
      <T3ThreadPreviewDrawer
        thread={previewT3Thread}
        homeOverride={t3HomeOverride}
        onClose={() => setPreviewT3Thread(null)}
        onQuickAction={(action, thread) => void handleDrawerT3Action(action, thread)}
        onRecordProgress={
          onRecordSessionProgress
            ? (th) => {
                setPreviewT3Thread(null);
                onRecordSessionProgress({
                  t3ThreadId: th.threadId,
                  t3HomeOverride,
                  sessionName: th.title,
                  projectPath: th.workspaceRoot,
                  engine: "t3",
                  isRunning: th.isRunning,
                });
              }
            : undefined
        }
        onToast={onToast}
      />
    </div>
  );
}
