import {
  Archive,
  ArchiveRestore,
  ArrowLeftRight,
  CheckSquare,
  Clock,
  Eye,
  Flame,
  FolderKanban,
  FolderOpen,
  GitBranch,
  Layers,
  Loader2,
  MoreHorizontal,
  Play,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import {
  isArchived,
  mergeSessionHits,
  filterSessions,
  groupSessions,
  runArchive,
  sessionArchived,
  sessionKey,
  staleDays,
  resumeSession,
  type SessionView,
} from "../lib/archive";
import { useDeepBody, useSessionSearch, SearchHint } from "./SessionSearch";
import type { SessionsProjectFilter } from "./SessionsCenterPage";
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { normalizeWinPathKey } from "../lib/stealthUtils";
import { engineShortTag } from "../lib/aiEngine";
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
import { StaleArchivePreviewModal } from "./StaleArchivePreviewModal";
import { T3ThreadPreviewDrawer } from "./t3code/T3ThreadPreviewDrawer";

const HEARTBEAT_MS = 12_000;

const STATUS_BADGE: Record<RadarSessionStatus, { label: string; cls: string; pulse?: boolean }> = {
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
    label: "已归档",
    cls: "bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/30",
  },
  archived: {
    label: "已归档",
    cls: "bg-zinc-500/10 text-[var(--text-muted)] border-[var(--border-hairline)]",
  },
};

export interface UnifiedRadarTabProps {
  projects: ProjectView[];
  settings: AppSettings;
  enabledEngines: AiEngine[];
  stealthOverview: AgentStealthOverview | null;
  onReloadStealth: (silent?: boolean) => Promise<void>;
  onSettingsSaved?: (s: AppSettings) => void;
  onMaintenance: () => void;
  initialProjectFilter?: SessionsProjectFilter | null;
  onClearInitialProjectFilter?: () => void;
  initialFocusT3ThreadId?: string | null;
  onClearInitialFocusT3Thread?: () => void;
  onInspectProject?: (projectId: string) => void;
  onRecordSessionProgress?: (target: SessionProgressTarget) => void;
  onStartRelay?: (target: CrossEngineRelayTarget) => void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void },
  ) => void;
}

export function UnifiedRadarTab({
  projects,
  settings,
  enabledEngines,
  stealthOverview,
  onReloadStealth,
  onSettingsSaved,
  onMaintenance,
  initialProjectFilter,
  onClearInitialProjectFilter,
  initialFocusT3ThreadId,
  onClearInitialFocusT3Thread,
  onInspectProject,
  onRecordSessionProgress,
  onStartRelay,
  onToast,
}: UnifiedRadarTabProps) {
  const [t3Overview, setT3Overview] = useState<T3Overview | null>(null);
  const [codexSessions, setCodexSessions] = useState<CodexSessionEntry[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [lastPulseAt, setLastPulseAt] = useState<string>("");
  const [engineFilter, setEngineFilter] = useState<AiEngine | "all">("all");
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);

  // In-place preview & quick-triage state
  const [previewT3Thread, setPreviewT3Thread] = useState<T3ThreadEntry | null>(null);
  const [expandedSessionId, setExpandedSessionId] = useState<string | null>(null);
  const [inlineSummaries, setInlineSummaries] = useState<
    Record<string, { loading?: boolean; data?: SessionSummaryExtract; error?: string }>
  >({});
  const refreshingRef = useRef(false);
  const t3HomeOverride = settings.t3codeHomePath?.trim() || null;
  const contextConfig = useMemo(() => resolveT3ContextThresholds(settings), [settings]);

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
          enabledEngines.includes("t3") || initialFocusT3ThreadId
            ? api
                .getT3Overview(t3HomeOverride)
                .then((res) => setT3Overview(res))
                .catch(() => {})
            : Promise.resolve(),
          enabledEngines.includes("codex")
            ? api
                .listCodexSessions(true)
                .then((res) => setCodexSessions(res))
                .catch(() => {})
            : Promise.resolve(),
        ]);
        const now = new Date();
        setLastPulseAt(
          `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(
            2,
            "0",
          )}:${String(now.getSeconds()).padStart(2, "0")}`,
        );
      } finally {
        refreshingRef.current = false;
        if (!silent) setLoading(false);
      }
    },
    [enabledEngines, onReloadStealth, t3HomeOverride, initialFocusT3ThreadId],
  );

  useEffect(() => {
    void refreshAll(false);
  }, [refreshAll]);

  // Foreground 12s silent heartbeat + focus/event-driven refresh
  useEffect(() => {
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
  }, [refreshAll]);

  const t3ThreadMap = useMemo(() => {
    const map = new Map<string, T3ThreadEntry>();
    for (const th of t3Overview?.threads ?? []) {
      map.set(th.threadId, th);
    }
    return map;
  }, [t3Overview]);

  const body = useDeepBody(query);
  const search = useSessionSearch({
    query,
    scope: "sessions",
    deep: body.deep,
    sessionLimit: 80,
    t3Limit: 60,
    home: t3HomeOverride,
  });
  const { sessions: inventory } = useMemo(
    () =>
      buildUnifiedRadarSessions({
        projects,
        stealthOverview,
        t3Overview,
        codexSessions,
        enabledEngines,
      }),
    [projects, stealthOverview, t3Overview, codexSessions, enabledEngines],
  );

  const sessions = useMemo(
    () => mergeSessionHits(inventory, search.sessionHits, projects, enabledEngines),
    [inventory, search.sessionHits, projects, enabledEngines],
  );
  // Classify T3 context water-level once per session for anomaly pills & badges
  const enriched = useMemo(() => {
    return sessions.map((s) => {
      let ctxStatus: ReturnType<typeof classifyT3ContextStatus> | null = null;
      if (s.engine === "t3" && s.contextUsedTokens != null && s.contextUsedTokens > 0) {
        ctxStatus = classifyT3ContextStatus(
          {
            provider: s.t3Provider ?? "",
            contextUsedTokens: s.contextUsedTokens,
            idleDays: s.idleDays ?? 0,
            isArchived: s.status === "archived",
            isSettled: Boolean(s.isSettled),
          },
          contextConfig,
        );
      }
      return { session: s, ctxStatus };
    });
  }, [sessions, contextConfig]);

  const [view, setView] = useState<SessionView>("desktop");
  const [grouped, setGrouped] = useState(false);
  const [batchMode, setBatchMode] = useState(false);
  const [selected, setSelected] = useState(new Set<string>());
  const [limit, setLimit] = useState(80);
  const [project, setProject] = useState<SessionsProjectFilter | null>(null);
  useEffect(() => {
    if (!initialProjectFilter) return;
    setProject(initialProjectFilter);
    setEngineFilter(initialProjectFilter.engine ?? "all");
    setQuery("");
    const root = normalizeWinPathKey(initialProjectFilter.projectPath);
    const owner = projects.find(p => normalizeWinPathKey(p.path) === root);
    setView(owner && isArchived(owner) ? "archived" : "desktop");
    onClearInitialProjectFilter?.();
  }, [initialProjectFilter, onClearInitialProjectFilter, projects]);
  useEffect(() => {
    if (!initialFocusT3ThreadId) return;
    const thread = t3ThreadMap.get(initialFocusT3ThreadId);
    if (thread) {
      setPreviewT3Thread(thread);
      onClearInitialFocusT3Thread?.();
    }
  }, [initialFocusT3ThreadId, t3ThreadMap, onClearInitialFocusT3Thread]);
  useEffect(() => {
    setSelected(new Set());
    setLimit(80);
  }, [engineFilter, project, view, deferredQuery]);
  const filtered = useMemo(() => {
    const hits = new Set([
      ...search.sessionHits.map((h) => (h.engine ?? "claude") + ":" + h.sessionId),
      ...search.t3Hits.map((h) => "t3:" + h.threadId),
    ]);
    return filterSessions(sessions, view, engineFilter, deferredQuery, project?.projectPath, hits);
  }, [sessions, view, engineFilter, deferredQuery, project, search.sessionHits, search.t3Hits]);
  const byId = useMemo(() => new Map(enriched.map((item) => [item.session.id, item])), [enriched]);
  const groups = useMemo(
    () => groupSessions(filtered.slice(0, limit), grouped),
    [filtered, limit, grouped],
  );
  const chosen = filtered.filter((s) => selected.has(s.id));
  const [busy, setBusy] = useState(false);
  const [stalePreviewOpen, setStalePreviewOpen] = useState(false);
  const act = async (list: UnifiedRadarSession[], archive: boolean, days?: number) => {
    setBusy(true);
    await runArchive(
      {
        archive,
        sessions: list.filter((s) => sessionArchived(s) !== archive).map(sessionKey),
        staleDays: days,
        sessionsOnly: true,
      },
      onToast,
      () => {
        setSelected(new Set());
        void refreshAll(true);
      },
    );
    setBusy(false);
  };
  const handleWakeSession = async (s: UnifiedRadarSession) => {
    try {
      await resumeSession(
        s.engine,
        s.rawId,
        s.projectPath,
        sessionArchived(s),
        s.jobId,
        t3HomeOverride,
      );
      if (sessionArchived(s)) void refreshAll(true);
    } catch (e) {
      const msg = String(e);
      if (s.engine === "t3" && (msg.includes("T3 离线") || msg.includes("服务状态"))) {
        onToast(msg, "error", {
          label: "拉起 T3",
          onClick: () =>
            void api
              .launchT3App()
              .then(() => onToast("正在拉起 T3 Code，就绪后可重试", "info"))
              .catch((err) => onToast(String(err), "error")),
        });
      } else {
        onToast(msg, "error");
      }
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

  const handleDrawerT3Action = async (action: T3ThreadBatchAction, thread: T3ThreadEntry) => {
    try {
      if (action === "archive" || action === "unarchive") {
        await runArchive(
          { archive: action === "archive", sessions: [{ engine: "t3", id: thread.threadId }] },
          onToast,
          () => void refreshAll(true),
        );
        setPreviewT3Thread(null);
        return;
      }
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
    const { session: s, ctxStatus } = item;
    const badge = STATUS_BADGE[s.status];
    const isExpanded = expandedSessionId === s.id;
    const summaryState = inlineSummaries[s.id];

    const saved = sessionArchived(s);
    const enginePillCls =
      s.engine === "t3"
        ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
        : s.engine === "codex"
        ? "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300"
        : s.engine === "agy"
        ? "border-cyan-500/25 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300"
        : "border-violet-500/25 bg-violet-500/10 text-violet-700 dark:text-violet-300";
    return (
      <div
        key={s.id}
        className={`pm-card group rounded-xl border transition ${
          selected.has(s.id)
            ? "border-[var(--accent-border)] bg-[var(--accent-soft)]/35"
            : s.status === "blocked"
            ? "border-rose-500/35 hover:border-rose-500/55"
            : s.status === "running"
            ? "border-emerald-500/30 hover:border-emerald-500/50"
            : "border-[var(--border-hairline)] hover:border-[var(--border-strong)]"
        }`}
      >
        <div
          className={`flex items-start gap-3 px-3.5 py-2.5 sm:items-center ${
            saved ? "opacity-75 hover:opacity-100" : ""
          }`}
        >
          {(batchMode || selected.size > 0) && (
            <input
              type="checkbox"
              disabled={s.indexOnly && !saved}
              aria-label={"选择 " + s.title}
              checked={selected.has(s.id)}
              onChange={() =>
                setSelected((prev) => {
                  const next = new Set(prev);
                  if (next.has(s.id)) next.delete(s.id);
                  else next.add(s.id);
                  return next;
                })
              }
              className="mt-1 rounded border-[var(--border-hairline)] accent-[var(--accent-solid)] sm:mt-0"
            />
          )}
          <span
            className={`inline-flex w-11 shrink-0 items-center justify-center rounded-md border px-1.5 py-0.5 font-mono text-[10.5px] font-semibold ${enginePillCls}`}
          >
            {engineShortTag(s.engine)}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${badge.cls}`}
              >
                {badge.pulse && <span className="h-1.5 w-1.5 rounded-full bg-current" />}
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
                ctxStatus &&
                (() => {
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
                          ? `当前上下文 ${usedLabel}${maxLabel !== "—" ? ` / ${maxLabel}` : ""} · 闲置 ${s.idleDays ?? 0} 天，建议零成本归档`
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

              {s.engine === "codex" && s.codexTokensUsed != null && s.codexTokensUsed > 0 && (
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
            <p className="mt-0.5 truncate text-xs text-[var(--text-secondary)]">{s.preview}</p>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleWakeSession(s)}
              className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-[11.5px] font-medium transition ${
                saved
                  ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                  : "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
              }`}
            >
              <Play className="h-3 w-3" />
              <span>{saved ? "恢复并续聊" : "续聊"}</span>
            </button>
            <button
              type="button"
              disabled={busy || s.status === "running" || (s.indexOnly && !saved)}
              onClick={() => void act([s], !saved)}
              title={
                s.status === "running"
                  ? "运行中的会话不可归档"
                  : saved
                  ? "恢复到活跃桌面"
                  : "归档会话（不删对话记录）"
              }
              className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[11.5px] font-medium transition disabled:opacity-45 ${
                saved
                  ? "border-emerald-500/30 bg-[var(--surface-base)] text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:border-amber-500/40 hover:bg-amber-500/10 hover:text-amber-700 dark:hover:text-amber-300"
              }`}
            >
              {saved ? (
                <ArchiveRestore className="h-3.5 w-3.5" />
              ) : (
                <Archive className="h-3.5 w-3.5" />
              )}
              <span>{saved ? "恢复" : "归档"}</span>
            </button>
            {s.projectId && onInspectProject && (
              <button
                type="button"
                title="查看所属项目"
                onClick={() => onInspectProject(s.projectId!)}
                className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] transition hover:border-[var(--border-strong)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              >
                <FolderOpen className="h-3.5 w-3.5" />
              </button>
            )}
            <details className="relative">
              <summary
                className="inline-flex h-7 w-7 cursor-pointer list-none items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] [&::-webkit-details-marker]:hidden"
                aria-label="更多操作"
              >
                <MoreHorizontal className="h-3.5 w-3.5" />
              </summary>
              <div className="pm-popover absolute right-0 z-20 mt-1 grid w-32 gap-1 rounded-xl p-1.5 shadow-xl">
                <button
                  type="button"
                  onClick={(e) => {
                    e.currentTarget.closest("details")?.removeAttribute("open");
                    void handleQuickPreview(s);
                  }}
                  className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-left text-[11px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                >
                  <Eye className="h-3 w-3" />
                  对话预览
                </button>
                {s.projectId &&
                  onStartRelay &&
                  (() => {
                    const targetProj = projects.find((p) => p.id === s.projectId);
                    if (!targetProj) return null;
                    return (
                      <button
                        type="button"
                        title="跨引擎一键接力：提取此会话摘要与脏文件交给另一引擎继续"
                        onClick={(e) => {
                          e.currentTarget.closest("details")?.removeAttribute("open");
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
                          });
                        }}
                        className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-left text-[11px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
                      >
                        <ArrowLeftRight className="h-3 w-3" />
                        跨引擎接力
                      </button>
                    );
                  })()}
                {onRecordSessionProgress && (
                  <button
                    type="button"
                    title="一键沉淀此会话为项目进展"
                    onClick={(e) => {
                      e.currentTarget.closest("details")?.removeAttribute("open");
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
                      });
                    }}
                    className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-left text-[11px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  >
                    <Sparkles className="h-3 w-3" />
                    沉淀为进展
                  </button>
                )}
              </div>
            </details>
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
              <div className="text-rose-500">提取摘要失败：{summaryState.error}</div>
            ) : summaryState?.data ? (
              <div className="space-y-2">
                {summaryState.data.suggestedFocus && (
                  <div className="flex items-center gap-1.5 text-[11px] text-[var(--accent)]">
                    <Sparkles className="h-3 w-3 shrink-0" />
                    <span className="font-medium">最新焦点：{summaryState.data.suggestedFocus}</span>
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

  const days = staleDays(settings);
  const attentionCount = useMemo(
    () =>
      sessions.filter((s) => s.status === "running" || s.status === "blocked")
        .length,
    [sessions]
  );
  const desktopCount = useMemo(
    () => sessions.filter((s) => !sessionArchived(s)).length,
    [sessions]
  );
  const archivedCount = useMemo(
    () => sessions.filter((s) => sessionArchived(s)).length,
    [sessions]
  );

  return (
    <div className="flex h-full flex-col overflow-hidden text-xs text-[var(--text-secondary)]">
      {/* Crisp 2-Row Header matching OverviewPage visual language */}
      <header className="relative z-20 shrink-0 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-5 py-2">
        {/* Row 1: Title & summary on left; Search + Actions on right */}
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-baseline gap-2.5">
            <h1 className="flex items-center gap-1.5 text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
              <Layers className="h-4 w-4 text-[var(--accent)]" />
              <span>会话中心</span>
            </h1>
            <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
              <span className="font-mono">
                <strong className="text-[var(--text-primary)]">
                  {filtered.length}
                </strong>
                <span className="ml-0.5">条</span>
              </span>
              {attentionCount > 0 && (
                <>
                  <span className="opacity-45">·</span>
                  <span className="inline-flex items-center gap-1 font-medium text-emerald-600 dark:text-emerald-400">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
                    {attentionCount} 活跃
                  </span>
                </>
              )}
              {lastPulseAt && (
                <>
                  <span className="hidden opacity-45 sm:inline">·</span>
                  <button
                    type="button"
                    onClick={() => void refreshAll()}
                    title="立即刷新四引擎会话"
                    className="hidden items-center gap-1 transition hover:text-[var(--accent)] sm:inline-flex"
                  >
                    <RefreshCw
                      className={`h-3 w-3 ${loading ? "animate-spin" : ""}`}
                    />
                    <span className="font-mono text-[11px]">{lastPulseAt}</span>
                  </button>
                </>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <div className="relative w-60 sm:w-72">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                data-search-input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={body.onKeyDown}
                className="h-7 w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] pr-7 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                placeholder="搜四引擎会话（含已归档）..."
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  aria-label="清空搜索"
                  className="absolute top-1/2 right-2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <button
              type="button"
              disabled={busy}
              title={`预览并归档超过 ${days} 天未活跃的非运行中空闲会话（全部引擎）`}
              onClick={() => setStalePreviewOpen(true)}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition hover:border-amber-500/40 hover:bg-amber-500/8 hover:text-amber-700 disabled:opacity-50 dark:hover:text-amber-300"
            >
              <Archive className="h-3.5 w-3.5" />
              <span>归档空闲 ({days}天)</span>
            </button>

            <button
              type="button"
              onClick={onMaintenance}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span>引擎维护</span>
            </button>
          </div>
        </div>

        {/* Row 2: 3-State Tabs + Engine Chips + Project Filter + Grouping */}
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11.5px] font-medium">
              {(
                [
                  ["attention", "待处理/运行中", attentionCount],
                  ["desktop", "活跃桌面", desktopCount],
                  ["archived", "已归档", archivedCount],
                ] as const
              ).map(([v, label, cnt]) => {
                const active = view === v && !query.trim();
                return (
                  <button
                    key={v}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      setView(v);
                      setQuery("");
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-0.5 transition ${
                      active
                        ? "bg-[var(--surface-panel)] text-[var(--accent)] shadow-2xs"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <span>{label}</span>
                    <span className="font-mono text-[10px] opacity-65">
                      {cnt}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-1">
              {(["all" as const, ...enabledEngines]).map((e) => {
                const active = engineFilter === e;
                return (
                  <button
                    key={e}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setEngineFilter(e)}
                    className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                      active
                        ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                        : "text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {e === "all"
                      ? "全部引擎"
                      : e === "claude"
                      ? "Claude"
                      : e === "codex"
                      ? "Codex"
                      : e.toUpperCase()}
                  </button>
                );
              })}
            </div>

            {project && (
              <button
                type="button"
                onClick={() => setProject(null)}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--accent)] transition hover:bg-[var(--accent-soft-hover)]"
              >
                <FolderKanban className="h-3 w-3" />
                <span>{project.projectName}</span>
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              aria-pressed={batchMode}
              onClick={() => {
                setBatchMode((v) => {
                  if (v) setSelected(new Set());
                  return !v;
                });
              }}
              className={`inline-flex h-6 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition ${
                batchMode || selected.size > 0
                  ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              }`}
            >
              <CheckSquare className="h-3 w-3" />
              批量
            </button>
            <div className="flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px] font-medium">
              <button
                type="button"
                aria-pressed={!grouped}
                onClick={() => setGrouped(false)}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 transition ${
                  !grouped
                    ? "bg-[var(--surface-panel)] text-[var(--accent)] shadow-2xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Clock className="h-3 w-3" />
                按时间
              </button>
              <button
                type="button"
                aria-pressed={grouped}
                onClick={() => setGrouped(true)}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 transition ${
                  grouped
                    ? "bg-[var(--surface-panel)] text-[var(--accent)] shadow-2xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <FolderKanban className="h-3 w-3" />
                按项目
              </button>
            </div>
          </div>
        </div>
      </header>

      {search.error && (
        <div className="border-b border-amber-500/20 bg-amber-500/8 px-5 py-1.5 text-[11.5px] text-amber-700 dark:text-amber-300">
          T3 检索暂不可用 · {search.error}
        </div>
      )}
      <SearchHint body={body} truncated={search.truncated} />

      <div className="min-h-0 flex-1 overflow-auto px-5 py-3 pb-24">
        {search.searching || loading ? (
          <div className="flex items-center justify-center gap-2 py-12 text-[var(--text-muted)]">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>正在加载四引擎会话…</span>
          </div>
        ) : (
          <>
            {groups.map((g) => (
              <section key={g.id} className="mb-4 space-y-2">
                {grouped && (
                  <div className="flex items-center gap-2 rounded-lg bg-[var(--surface-subtle)]/70 px-3 py-1.5 text-[11.5px] font-semibold text-[var(--text-primary)]">
                    <FolderKanban className="h-3.5 w-3.5 text-[var(--accent)]" />
                    <span>{g.title}</span>
                    <span className="font-mono text-[10.5px] font-normal text-[var(--text-muted)]">
                      {g.items.length}
                    </span>
                  </div>
                )}
                {g.items.map((s) => renderRow(byId.get(s.id)!))}
              </section>
            ))}
            {filtered.length > limit && (
              <div className="pt-2 text-center">
                <button
                  type="button"
                  onClick={() => setLimit((n) => n + 80)}
                  className="inline-flex h-8 items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-4 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                >
                  加载更多（剩余 {filtered.length - limit} 条）
                </button>
              </div>
            )}
            {!filtered.length && (
              <div className="py-16 text-center text-[var(--text-muted)]">
                {query
                  ? "没有匹配的会话"
                  : view === "attention"
                  ? "当前没有待处理或运行中的会话"
                  : view === "archived"
                  ? "还没有已归档的会话"
                  : "活跃桌面已清空，可通过搜索随时召回历史会话"}
              </div>
            )}
          </>
        )}
      </div>

      {/* Floating Bottom Batch Action Bar */}
      {chosen.length > 0 && (
        <div className="shrink-0 border-t border-[var(--accent-border)] bg-[var(--surface-panel)] px-5 py-2.5 shadow-lg">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2">
              <span className="rounded-full bg-[var(--accent-soft)] px-2.5 py-0.5 font-mono font-semibold text-[var(--accent)]">
                已选 {chosen.length}
              </span>
              <button
                type="button"
                onClick={() =>
                  setSelected(
                    new Set(
                      filtered
                        .filter((s) => !s.indexOnly || sessionArchived(s))
                        .map((s) => s.id)
                    )
                  )
                }
                className="text-[var(--accent)] hover:underline"
              >
                全选当前匹配
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelected(new Set());
                  setBatchMode(false);
                }}
                className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                取消
              </button>
            </div>
            <div className="flex items-center gap-1.5">
              {chosen.some((s) => !sessionArchived(s)) && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void act(chosen, true)}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 font-medium text-amber-700 transition hover:bg-amber-500/20 disabled:opacity-50 dark:text-amber-300"
                >
                  <Archive className="h-3.5 w-3.5" />
                  批量归档
                </button>
              )}
              {chosen.some(sessionArchived) && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void act(chosen, false)}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2.5 font-medium text-emerald-700 transition hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
                >
                  <ArchiveRestore className="h-3.5 w-3.5" />
                  批量恢复
                </button>
              )}
            </div>
          </div>
        </div>
      )}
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
      <StaleArchivePreviewModal
        open={stalePreviewOpen}
        initialDays={days}
        sessionsOnly
        title="归档超期空闲会话"
        onClose={() => setStalePreviewOpen(false)}
        onDaysSaved={(nextDays) => {
          localStorage.setItem("archive-days", String(nextDays));
          void api
            .saveSettings({ ...settings, staleArchiveDays: nextDays })
            .then((saved) => onSettingsSaved?.(saved))
            .catch(() => {});
        }}
        onCompleted={() => {
          setSelected(new Set());
          void refreshAll(true);
        }}
        onToast={onToast}
      />
    </div>
  );
}
