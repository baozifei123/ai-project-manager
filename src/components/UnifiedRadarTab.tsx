import { ArrowLeftRight, Eye, Flame, GitBranch, Loader2, Sparkles } from "lucide-react";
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
    label: "[已收纳]",
    cls: "bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/30",
  },
  archived: {
    label: "[已收纳]",
    cls: "bg-zinc-500/10 text-[var(--text-muted)] border-[var(--border-hairline)]",
  },
};

export interface UnifiedRadarTabProps {
  projects: ProjectView[];
  settings: AppSettings;
  enabledEngines: AiEngine[];
  stealthOverview: AgentStealthOverview | null;
  onReloadStealth: (silent?: boolean) => Promise<void>;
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
    return (
      <div key={s.id} className="pm-card rounded-xl border border-[var(--border-hairline)]">
        <div className="desk-row !border-b-0" data-saved={saved}>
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
          />
          <span className="w-12 text-center font-mono text-xs font-bold text-[var(--accent)]">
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

          <button className="desk-btn" onClick={() => void handleWakeSession(s)}>
            {saved ? "恢复并续聊" : "续聊"}
          </button>
          <button
            className="desk-btn"
            disabled={busy || s.status === "running" || (s.indexOnly && !saved)}
            onClick={() => void act([s], !saved)}
          >
            {saved ? "恢复" : "收纳"}
          </button>
          <button
            className="desk-btn"
            disabled={!s.projectId}
            onClick={() => s.projectId && onInspectProject?.(s.projectId)}
          >
            查看所属项目
          </button>
          <details className="relative">
            <summary className="desk-btn cursor-pointer" aria-label="更多操作">
              ···
            </summary>
            <div className="absolute right-0 z-20 grid w-32 gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-2 shadow-lg">
              <button className="desk-btn" onClick={() => void handleQuickPreview(s)}>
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
            </div>
          </details>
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

  const days = staleDays();
  return (
    <div className="flex h-full flex-col overflow-hidden text-xs text-[var(--text-secondary)]">
      <header className="desk-toolbar">
        <input
          data-search-input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={body.onKeyDown}
          className="min-w-48 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2"
          placeholder="搜四引擎会话，含已收纳与近期正文"
        />
        <div className="desk-options">
          {(["attention", "desktop", "archived"] as const).map((v, i) => (
            <button
              key={v}
              aria-pressed={view === v && !query.trim()}
              onClick={() => {
                setView(v);
                setQuery("");
              }}
            >
              {["待处理/运行中", "活跃桌面", "已收纳"][i]}
            </button>
          ))}
        </div>
        <button
          className="desk-btn"
          disabled={busy}
          title={days + " 天，全部引擎"}
          onClick={() => void act([], true, days)}
        >
          一键收纳超期空闲
        </button>
        <button className="desk-btn" onClick={onMaintenance}>
          引擎维护
        </button>
      </header>
      {search.error && <div className="px-6 py-2 text-amber-600">T3 检索暂不可用 · {search.error}</div>}
      <SearchHint body={body} truncated={search.truncated} />
      <div className="flex flex-wrap items-center gap-2 px-5 py-3">
        <div className="desk-options">
          {["all" as const, ...enabledEngines].map((e) => (
            <button key={e} aria-pressed={engineFilter === e} onClick={() => setEngineFilter(e)}>
              {e === "all"
                ? "全部"
                : e === "claude"
                  ? "Claude"
                  : e === "codex"
                    ? "Codex"
                    : e.toUpperCase()}
            </button>
          ))}
        </div>
        {project && (
          <button className="desk-btn" onClick={() => setProject(null)}>
            {project.projectName} ×
          </button>
        )}
        <span>{search.searching || loading ? "正在加载…" : filtered.length + " 条"}</span>
        <button className="ml-auto text-[var(--text-muted)]" onClick={() => void refreshAll()}>
          {lastPulseAt} 刷新
        </button>
        <div className="desk-options">
          <button aria-pressed={!grouped} onClick={() => setGrouped(false)}>
            按时间
          </button>
          <button aria-pressed={grouped} onClick={() => setGrouped(true)}>
            按项目分组
          </button>
        </div>
      </div>
      {chosen.length > 0 && (
        <div className="flex items-center gap-2 px-5 pb-2">
          已选 {chosen.length}
          <button
            className="desk-btn"
            onClick={() =>
              setSelected(
                new Set(filtered.filter((s) => !s.indexOnly || sessionArchived(s)).map((s) => s.id)),
              )
            }
          >
            全选匹配
          </button>
          {chosen.some((s) => !sessionArchived(s)) && (
            <button disabled={busy} className="desk-btn" onClick={() => void act(chosen, true)}>
              批量收纳
            </button>
          )}
          {chosen.some(sessionArchived) && (
            <button disabled={busy} className="desk-btn" onClick={() => void act(chosen, false)}>
              批量恢复
            </button>
          )}
          <button onClick={() => setSelected(new Set())}>清空选择</button>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto px-5 pb-32">
        {groups.map((g) => (
          <section key={g.id} className="mb-4 space-y-2">
            {grouped && (
              <h3 className="py-2 font-semibold">
                {g.title} · {g.items.length}
              </h3>
            )}
            {g.items.map((s) => renderRow(byId.get(s.id)!))}
          </section>
        ))}
        {filtered.length > limit && (
          <button className="desk-btn" onClick={() => setLimit((n) => n + 80)}>
            加载更多
          </button>
        )}
        {!filtered.length && !loading && !search.searching && (
          <div className="py-16 text-center text-[var(--text-muted)]">
            {query ? "没有匹配的会话" : "当前视图没有会话"}
          </div>
        )}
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
