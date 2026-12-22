import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
  MessageSquare,
  Play,
  RefreshCw,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { resumeSession, runArchive } from "../lib/archive";
import { formatRelativeTime } from "../lib/promptBundle";
import { cwdMatchesProject, getProjectStealthStats } from "../lib/stealthUtils";
import type {
  AgentStealthOverview,
  AiEngine,
  ArchiveSessionKey,
  CodexSessionEntry,
  T3ProjectActivitySummary,
  T3ThreadItem,
} from "../types";
import type { SessionProgressTarget } from "./SessionToProgressModal";

interface ActiveSessionRow {
  key: string;
  archiveKey: ArchiveSessionKey;
  engine: AiEngine;
  title: string;
  isRunning: boolean;
  isLive: boolean;
  isPinned: boolean;
  ts: number | null;
  statusLabel: string;
  onResume: () => void;
  progressTarget: SessionProgressTarget;
}

function parseIsoEpochSecs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

const ENGINE_BADGE: Record<AiEngine, { label: string; cls: string }> = {
  t3: {
    label: "T3",
    cls: "border-cyan-500/30 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300",
  },
  claude: {
    label: "CC",
    cls: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  },
  agy: {
    label: "AGY",
    cls: "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]",
  },
  codex: {
    label: "CDX",
    cls: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  },
};

interface ArchivedSessionRow {
  key: string;
  archiveKey: ArchiveSessionKey;
  engine: AiEngine;
  title: string;
  ts: number | null;
  onResumeAndRestore: () => Promise<void>;
  progressTarget?: SessionProgressTarget;
}

let codexSessionsCache: { ts: number; rows: CodexSessionEntry[] } | null = null;
const CODEX_CACHE_TTL_MS = 10_000;

async function fetchCodexSessionsCached(
  force = false
): Promise<CodexSessionEntry[]> {
  const now = Date.now();
  if (
    !force &&
    codexSessionsCache &&
    now - codexSessionsCache.ts < CODEX_CACHE_TTL_MS
  ) {
    return codexSessionsCache.rows;
  }
  const rows = await api.listCodexSessions(true);
  codexSessionsCache = { ts: Date.now(), rows };
  return rows;
}

export function ProjectSessionsStrip({
  projectId,
  projectName,
  projectPath,
  enabledAiEngines,
  stealthOverview,
  t3Activity,
  onStealthChanged,
  onRecordSessionProgress,
  onOpenInSessionsCenter,
  onToast,
}: {
  projectId: string;
  projectName: string;
  projectPath: string;
  enabledAiEngines: AiEngine[];
  stealthOverview: AgentStealthOverview | null;
  t3Activity: T3ProjectActivitySummary | null;
  onStealthChanged: () => void;
  onRecordSessionProgress?: (target: SessionProgressTarget) => void;
  onOpenInSessionsCenter?: (engine?: AiEngine) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [showAllActive, setShowAllActive] = useState(false);
  const [showAllArchived, setShowAllArchived] = useState(false);
  const [inactiveOpen, setInactiveOpen] = useState(false);
  const [t3Threads, setT3Threads] = useState<T3ThreadItem[]>([]);
  const [t3Loading, setT3Loading] = useState(false);
  const [codexSessions, setCodexSessions] = useState<CodexSessionEntry[]>([]);
  const [codexLoading, setCodexLoading] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  const t3Enabled = enabledAiEngines.includes("t3");
  const claudeEnabled = enabledAiEngines.includes("claude");
  const agyEnabled = enabledAiEngines.includes("agy");
  const codexEnabled = enabledAiEngines.includes("codex");

  const stealthStats = useMemo(
    () => getProjectStealthStats(stealthOverview, projectPath),
    [stealthOverview, projectPath]
  );

  const agyMatches = useMemo(() => {
    if (!agyEnabled) return [];
    return (stealthOverview?.agySessions ?? []).filter((s) =>
      cwdMatchesProject(s.cwd, projectPath)
    );
  }, [agyEnabled, stealthOverview?.agySessions, projectPath]);

  const agyActiveMatches = useMemo(
    () => agyMatches.filter((s) => !s.isArchived),
    [agyMatches]
  );
  const agyArchivedMatches = useMemo(
    () => agyMatches.filter((s) => s.isArchived),
    [agyMatches]
  );

  const loadT3Threads = useCallback(async () => {
    if (!t3Enabled) {
      setT3Threads([]);
      return;
    }
    setT3Loading(true);
    try {
      const rows = await api.listT3ProjectThreads(projectPath);
      setT3Threads(rows);
    } catch {
      setT3Threads([]);
    } finally {
      setT3Loading(false);
    }
  }, [t3Enabled, projectPath]);

  const loadCodexSessions = useCallback(
    async (force = false) => {
      if (!codexEnabled) {
        setCodexSessions([]);
        return;
      }
      setCodexLoading(true);
      try {
        const rows = await fetchCodexSessionsCached(force);
        setCodexSessions(
          rows.filter((s) => cwdMatchesProject(s.cwd, projectPath))
        );
      } catch {
        setCodexSessions([]);
      } finally {
        setCodexLoading(false);
      }
    },
    [codexEnabled, projectPath]
  );

  // Reset collapse & lazy data when switching projects
  useEffect(() => {
    setExpanded(false);
    setShowAllActive(false);
    setShowAllArchived(false);
    setInactiveOpen(false);
    setT3Threads([]);
    setCodexSessions([]);
  }, [projectId]);

  useEffect(() => {
    if (expanded && t3Enabled) {
      void loadT3Threads();
    }
  }, [
    expanded,
    t3Enabled,
    loadT3Threads,
    t3Activity?.activeThreads,
    t3Activity?.lastActiveTs,
  ]);

  // Eagerly load Codex sessions (fast cached SQLite read) so collapsed strip header
  // accurately shows the `CDX N` badge even before expansion.
  useEffect(() => {
    if (codexEnabled) {
      void loadCodexSessions(false);
    } else {
      setCodexSessions([]);
    }
  }, [codexEnabled, loadCodexSessions]);

  useEffect(() => {
    const onChanged = () => {
      codexSessionsCache = null;
      if (codexEnabled) {
        void loadCodexSessions(true);
      }
    };
    window.addEventListener("codex-sessions-changed", onChanged);
    return () => window.removeEventListener("codex-sessions-changed", onChanged);
  }, [codexEnabled, loadCodexSessions]);

  const activeT3Threads = useMemo(
    () => t3Threads.filter((t) => !t.archived && !t.settled),
    [t3Threads]
  );
  const archivedT3Threads = useMemo(
    () => t3Threads.filter((t) => Boolean(t.archived || t.settled)),
    [t3Threads]
  );
  const activeCodexSessions = useMemo(
    () => codexSessions.filter((c) => !c.archived),
    [codexSessions]
  );
  const archivedCodexSessions = useMemo(
    () => codexSessions.filter((c) => Boolean(c.archived)),
    [codexSessions]
  );

  const activeRows = useMemo<ActiveSessionRow[]>(() => {
    const rows: ActiveSessionRow[] = [];

    if (t3Enabled) {
      for (const t of activeT3Threads) {
        const isRunning = t.status === "running";
        rows.push({
          key: `t3:${t.threadId}`,
          archiveKey: { engine: "t3", id: t.threadId },
          engine: "t3",
          title: t.title || t.threadId,
          isRunning,
          isLive: isRunning,
          isPinned: t.pinned,
          ts: parseIsoEpochSecs(t.updatedAt),
          statusLabel: isRunning ? "运行中" : t.pinned ? "已置顶" : "活跃",
          onResume: () => {
            api
              .focusT3AppWindow(null, projectPath, t.threadId)
              .then(() =>
                onToast(`已在 T3 Code 定位会话「${t.title || projectName}」`, "success")
              )
              .catch((e) => onToast(String(e), "error"));
          },
          progressTarget: {
            t3ThreadId: t.threadId,
            sessionName: t.title,
            projectId,
            projectPath,
            engine: "t3",
            isRunning,
          },
        });
      }
    }

    if (claudeEnabled) {
      for (const s of stealthStats.visible) {
        const isRunning = s.isLive && s.state === "working";
        const label = s.name?.trim() || s.note?.trim() || s.id;
        rows.push({
          key: `cc:${s.id}`,
          archiveKey: { engine: "claude", id: s.id },
          engine: "claude",
          title: label,
          isRunning,
          isLive: s.isLive,
          isPinned: s.isPinned,
          ts: parseIsoEpochSecs(s.updatedAt ?? s.createdAt),
          statusLabel: isRunning
            ? "工作中"
            : s.isLive
            ? "在线"
            : s.isPinned
            ? "已置顶"
            : s.state || "可见",
          onResume: () => {
            api
              .openClaudeAttachTerminal(projectPath, s.id, s.sessionId)
              .then(() => onToast(`已切回/接管会话「${label}」`, "success"))
              .catch((e) => onToast(String(e), "error"));
          },
          progressTarget: {
            sessionId: s.sessionId ?? null,
            jobId: s.id,
            sessionName: label,
            projectId,
            projectPath,
            engine: "claude",
            isRunning,
          },
        });
      }
    }

    if (agyEnabled) {
      for (const a of agyActiveMatches) {
        const isRunning = a.isLive && a.state === "working";
        const label = a.name?.trim() || a.note?.trim() || a.id;
        rows.push({
          key: `agy:${a.id}`,
          archiveKey: { engine: "agy", id: a.id },
          engine: "agy",
          title: label,
          isRunning,
          isLive: a.isLive,
          isPinned: Boolean(a.isPinned),
          ts: a.updatedTs ?? null,
          statusLabel: isRunning ? "工作中" : a.isLive ? "在线" : "历史",
          onResume: () => {
            api
              .openAgyResumeTerminal(a.cwd || projectPath, a.id)
              .then(() => onToast(`已通过 agy -r 续聊「${label}」`, "success"))
              .catch((e) => onToast(String(e), "error"));
          },
          progressTarget: {
            sessionId: a.id,
            sessionName: label,
            projectId,
            projectPath,
            engine: "agy",
            isRunning,
          },
        });
      }
    }

    if (codexEnabled) {
      for (const c of activeCodexSessions) {
        const label = c.name?.trim() || c.id;
        rows.push({
          key: `codex:${c.id}`,
          archiveKey: { engine: "codex", id: c.id },
          engine: "codex",
          title: label,
          isRunning: false,
          isLive: false,
          isPinned: Boolean(c.isPinned),
          ts: c.updatedTs ?? null,
          statusLabel: c.model ? `Codex · ${c.model}` : "Codex",
          onResume: () => {
            api
              .openCodexResumeTerminal(c.cwd || projectPath, c.id)
              .then(() =>
                onToast(`已通过 codex resume 续聊「${label}」`, "success")
              )
              .catch((e) => onToast(String(e), "error"));
          },
          progressTarget: {
            sessionId: c.id,
            codexRolloutPath: c.rolloutPath ?? null,
            sessionName: label,
            projectId,
            projectPath,
            engine: "codex",
            isRunning: false,
          },
        });
      }
    }

    rows.sort((a, b) => {
      if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
      if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
      if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
      return (b.ts ?? 0) - (a.ts ?? 0);
    });
    return rows;
  }, [
    t3Enabled,
    claudeEnabled,
    agyEnabled,
    codexEnabled,
    activeT3Threads,
    stealthStats.visible,
    agyActiveMatches,
    activeCodexSessions,
    projectId,
    projectName,
    projectPath,
    onToast,
  ]);

  const preferredJumpEngine = useMemo<AiEngine | undefined>(() => {
    if (t3Enabled && (t3Activity?.activeThreads ?? 0) > 0) return "t3";
    if (
      claudeEnabled &&
      (stealthStats.visible.length > 0 || stealthStats.hidden.length > 0)
    ) {
      return "claude";
    }
    if (agyEnabled && agyMatches.length > 0) return "agy";
    if (codexEnabled && codexSessions.length > 0) return "codex";
    if (t3Enabled && t3Activity?.isArchived) return "t3";
    return undefined;
  }, [
    t3Enabled,
    claudeEnabled,
    agyEnabled,
    codexEnabled,
    t3Activity,
    stealthStats.visible.length,
    stealthStats.hidden.length,
    agyMatches.length,
    codexSessions.length,
  ]);

  const hiddenClaude = claudeEnabled ? stealthStats.hidden : [];
  const hasAnySummary =
    (t3Enabled &&
      Boolean(
        (t3Activity && (t3Activity.activeThreads > 0 || t3Activity.isArchived)) ||
          archivedT3Threads.length > 0
      )) ||
    (claudeEnabled &&
      (stealthStats.visible.length > 0 || hiddenClaude.length > 0)) ||
    agyMatches.length > 0 ||
    codexSessions.length > 0;

  const refreshAll = useCallback(() => {
    onStealthChanged();
    void loadT3Threads();
    void loadCodexSessions(true);
  }, [onStealthChanged, loadT3Threads, loadCodexSessions]);

  const archivedRows = useMemo<ArchivedSessionRow[]>(() => {
    const rows: ArchivedSessionRow[] = [];

    if (t3Enabled) {
      for (const t of archivedT3Threads) {
        const label = t.title || t.threadId;
        rows.push({
          key: `t3-arch:${t.threadId}`,
          archiveKey: { engine: "t3", id: t.threadId },
          engine: "t3",
          title: label,
          ts: parseIsoEpochSecs(t.updatedAt),
          onResumeAndRestore: async () => {
            await resumeSession("t3", t.threadId, projectPath, true);
            onToast(`已恢复并在 T3 Code 定位会话「${label}」`, "success");
            refreshAll();
          },
          progressTarget: {
            t3ThreadId: t.threadId,
            sessionName: label,
            projectId,
            projectPath,
            engine: "t3",
          },
        });
      }
    }

    for (const h of hiddenClaude) {
      const label = h.name?.trim() || h.note?.trim() || h.id;
      rows.push({
        key: `cc-arch:${h.id}`,
        archiveKey: { engine: "claude", id: h.id },
        engine: "claude",
        title: label,
        ts: parseIsoEpochSecs(h.hiddenAt),
        onResumeAndRestore: async () => {
          await resumeSession("claude", h.sessionId || h.id, h.cwd || projectPath, true, h.id);
          onToast(`已恢复并续聊「${label}」`, "success");
          refreshAll();
        },
        progressTarget: {
          sessionId: h.sessionId ?? null,
          jobId: h.id,
          sessionName: label,
          projectId,
          projectPath,
          engine: "claude",
        },
      });
    }

    if (codexEnabled) {
      for (const c of archivedCodexSessions) {
        const label = c.name?.trim() || c.id;
        rows.push({
          key: `cdx-arch:${c.id}`,
          archiveKey: { engine: "codex", id: c.id },
          engine: "codex",
          title: label,
          ts: c.updatedTs ?? null,
          onResumeAndRestore: async () => {
            await resumeSession("codex", c.id, c.cwd || projectPath, true);
            onToast(`已恢复并续聊「${label}」`, "success");
            refreshAll();
          },
          progressTarget: {
            sessionId: c.id,
            codexRolloutPath: c.rolloutPath ?? null,
            sessionName: label,
            projectId,
            projectPath,
            engine: "codex",
          },
        });
      }
    }

    for (const a of agyArchivedMatches) {
      const label = a.name?.trim() || a.note?.trim() || a.id;
      rows.push({
        key: `agy-arch:${a.id}`,
        archiveKey: { engine: "agy", id: a.id },
        engine: "agy",
        title: label,
        ts: a.updatedTs ?? null,
        onResumeAndRestore: async () => {
          await resumeSession("agy", a.id, a.cwd || projectPath, true);
          onToast(`已恢复并续聊「${label}」`, "success");
          refreshAll();
        },
        progressTarget: {
          sessionId: a.id,
          sessionName: label,
          projectId,
          projectPath,
          engine: "agy",
        },
      });
    }

    rows.sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));
    return rows;
  }, [
    t3Enabled,
    archivedT3Threads,
    hiddenClaude,
    codexEnabled,
    archivedCodexSessions,
    agyArchivedMatches,
    projectId,
    projectPath,
    onToast,
    refreshAll,
  ]);

  const visibleSlice = showAllActive ? activeRows : activeRows.slice(0, 6);
  const archivedSlice = showAllArchived ? archivedRows : archivedRows.slice(0, 12);
  const archivedCount = archivedRows.length;

  return (
    <div
      data-testid="project-sessions-strip"
      className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]"
    >
      <div className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-2.5">
        <button
          type="button"
          data-testid="project-sessions-strip-toggle"
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5 text-left"
        >
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
            <MessageSquare className="h-3.5 w-3.5 text-cyan-500" />
            关联会话
          </span>

          {!hasAnySummary ? (
            <span className="text-[11px] text-[var(--text-muted)]">
              暂无关联会话
            </span>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              {t3Enabled && t3Activity && t3Activity.activeThreads > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full bg-cyan-500/10 px-2 py-0.5 font-mono text-[10.5px] font-medium text-cyan-700 dark:text-cyan-300">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      t3Activity.runningThreads > 0
                        ? "bg-cyan-500"
                        : "bg-cyan-500/60"
                    }`}
                  />
                  T3 {t3Activity.activeThreads} 活跃
                  {t3Activity.runningThreads > 0
                    ? ` · ${t3Activity.runningThreads} 运行中`
                    : ""}
                </span>
              )}
              {t3Enabled &&
                t3Activity &&
                t3Activity.activeThreads === 0 &&
                t3Activity.isArchived && (
                  <span className="inline-flex items-center rounded-full bg-amber-500/10 px-2 py-0.5 text-[10.5px] text-amber-700 dark:text-amber-300">
                    T3 已归档
                  </span>
                )}
              {claudeEnabled && stealthStats.visible.length > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 font-mono text-[10.5px] font-medium text-emerald-700 dark:text-emerald-300">
                  {stealthStats.liveCount > 0 && (
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                  )}
                  CC {stealthStats.visible.length} 活跃
                  {stealthStats.liveCount > 0
                    ? ` · ${stealthStats.liveCount} 在线`
                    : ""}
                </span>
              )}
              {agyEnabled && agyActiveMatches.length > 0 && (
                <span className="inline-flex items-center rounded-full bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--accent)]">
                  AGY {agyActiveMatches.length}
                </span>
              )}
              {codexEnabled && activeCodexSessions.length > 0 && (
                <span className="inline-flex items-center rounded-full bg-amber-500/10 px-2 py-0.5 font-mono text-[10.5px] font-medium text-amber-700 dark:text-amber-300">
                  CDX {activeCodexSessions.length}
                </span>
              )}
              {archivedCount > 0 && (
                <span className="inline-flex items-center rounded-full bg-amber-500/10 px-2 py-0.5 font-mono text-[10.5px] font-medium text-amber-700 dark:text-amber-300">
                  {archivedCount} 已归档
                </span>
              )}
            </div>
          )}
        </button>

        <div className="flex shrink-0 items-center gap-2">
          {onOpenInSessionsCenter && (
            <button
              type="button"
              data-testid="project-sessions-jump-btn"
              onClick={(e) => {
                e.stopPropagation();
                onOpenInSessionsCenter(preferredJumpEngine);
              }}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
              title="前往会话中心并自动筛选当前项目"
            >
              会话中心
              <ExternalLink className="h-3 w-3" />
            </button>
          )}
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            {expanded ? "收起" : "展开"}
            <ChevronDown
              className={`h-3.5 w-3.5 transition-transform ${
                expanded ? "rotate-180" : ""
              }`}
            />
          </button>
        </div>
      </div>

      {expanded && (
        <div className="border-t border-[var(--border-hairline)] px-4 py-2.5 text-xs">
          {(t3Loading || codexLoading) && activeRows.length === 0 ? (
            <div className="py-3 text-center text-[11px] text-[var(--text-muted)]">
              正在加载该项目关联会话...
            </div>
          ) : activeRows.length === 0 ? (
            <div className="py-2 text-[11px] text-[var(--text-muted)]">
              当前没有活跃会话。
              {archivedCount > 0 ? "可展开下方已归档列表随时恢复或续聊。" : ""}
            </div>
          ) : (
            <div className="divide-y divide-[var(--border-hairline)]/60">
              {visibleSlice.map((row) => {
                const badge = ENGINE_BADGE[row.engine];
                return (
                  <div
                    key={row.key}
                    className="flex items-center justify-between gap-2 py-1.5"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span
                        className={`shrink-0 rounded border px-1.5 py-0.25 font-mono text-[10px] font-semibold ${badge.cls}`}
                      >
                        {badge.label}
                      </span>
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                          row.isRunning
                            ? "bg-emerald-500"
                            : row.isLive
                            ? "bg-[var(--accent-solid)]"
                            : "bg-[var(--text-muted)]/40"
                        }`}
                        title={row.statusLabel}
                      />
                      <span
                        className="min-w-0 truncate text-[12px] text-[var(--text-primary)]"
                        title={row.title}
                      >
                        {row.title}
                      </span>
                      {row.ts && (
                        <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                          {formatRelativeTime(row.ts)}
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={row.onResume}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                        title="打开并续聊该会话"
                      >
                        <Play className="h-2.5 w-2.5" />
                        续聊
                      </button>
                      <button
                        type="button"
                        disabled={row.isRunning || restoringId === row.key}
                        onClick={async () => {
                          setRestoringId(row.key);
                          await runArchive(
                            {
                              archive: true,
                              sessions: [row.archiveKey],
                              sessionsOnly: true,
                            },
                            onToast,
                            refreshAll
                          );
                          setRestoringId(null);
                        }}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:border-amber-500/40 hover:text-amber-700 disabled:opacity-45 dark:hover:text-amber-300"
                        title={
                          row.isRunning
                            ? "运行中的会话不可归档"
                            : "归档该会话（可随时恢复）"
                        }
                      >
                        <Archive className="h-2.5 w-2.5" />
                        归档
                      </button>
                      {onRecordSessionProgress && (
                        <button
                          type="button"
                          onClick={() =>
                            onRecordSessionProgress(row.progressTarget)
                          }
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:border-emerald-500/40 hover:text-emerald-600 dark:hover:text-emerald-300"
                          title="自动提取对话摘要并记入项目进展"
                        >
                          <FileText className="h-2.5 w-2.5" />
                          记进展
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {activeRows.length > 6 && (
            <button
              type="button"
              onClick={() => setShowAllActive((v) => !v)}
              className="mt-1.5 text-[11px] text-[var(--accent)] hover:underline"
            >
              {showAllActive
                ? "仅看最近 6 条"
                : `展开其余 ${activeRows.length - 6} 条活跃会话`}
            </button>
          )}

          {archivedCount > 0 && (
            <div className="mt-2 border-t border-[var(--border-hairline)]/60 pt-2">
              <button
                type="button"
                onClick={() => setInactiveOpen((v) => !v)}
                className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <ChevronRight
                  className={`h-3 w-3 transition-transform ${
                    inactiveOpen ? "rotate-90" : ""
                  }`}
                />
                已归档会话 ({archivedCount})
              </button>

              {inactiveOpen && (
                <div className="mt-1.5 space-y-1 pl-3">
                  {archivedSlice.map((row) => {
                    const badge = ENGINE_BADGE[row.engine];
                    const rowBusy = restoringId === row.key;
                    return (
                      <div
                        key={row.key}
                        className="flex items-center justify-between gap-2 py-1 text-[11px]"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-1.5">
                          <span
                            className={`shrink-0 rounded border px-1 py-0.25 font-mono text-[9.5px] ${badge.cls}`}
                          >
                            {badge.label}·已归档
                          </span>
                          <span
                            className="truncate text-[var(--text-secondary)]"
                            title={row.title}
                          >
                            {row.title}
                          </span>
                          {row.ts && (
                            <span className="shrink-0 font-mono text-[9.5px] text-[var(--text-muted)]">
                              {formatRelativeTime(row.ts)}
                            </span>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            disabled={rowBusy}
                            onClick={async () => {
                              setRestoringId(row.key);
                              try {
                                await row.onResumeAndRestore();
                              } catch (err) {
                                onToast(String(err), "error");
                              } finally {
                                setRestoringId(null);
                              }
                            }}
                            title="恢复该会话并直接打开续聊"
                            className="inline-flex items-center gap-1 rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10.5px] text-[var(--accent)] hover:bg-[var(--accent-soft-hover)] disabled:opacity-50"
                          >
                            <Play className="h-2.5 w-2.5" />
                            恢复并续聊
                          </button>
                          <button
                            type="button"
                            disabled={rowBusy}
                            onClick={async () => {
                              setRestoringId(row.key);
                              await runArchive(
                                {
                                  archive: false,
                                  sessions: [row.archiveKey],
                                  sessionsOnly: true,
                                },
                                onToast,
                                refreshAll
                              );
                              setRestoringId(null);
                            }}
                            title="仅恢复到活跃列表（不立即打开终端/窗口）"
                            className="inline-flex items-center gap-1 rounded border border-emerald-500/35 bg-emerald-500/10 px-1.5 py-0.5 text-[10.5px] text-emerald-700 hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
                          >
                            <ArchiveRestore className="h-2.5 w-2.5" />
                            恢复
                          </button>
                          {onRecordSessionProgress && row.progressTarget && (
                            <button
                              type="button"
                              onClick={() =>
                                onRecordSessionProgress(row.progressTarget!)
                              }
                              className="inline-flex items-center gap-1 rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:text-emerald-600"
                            >
                              <FileText className="h-2.5 w-2.5" />
                              记进展
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                  {archivedRows.length > 12 && (
                    <button
                      type="button"
                      onClick={() => setShowAllArchived((v) => !v)}
                      className="pt-1 text-[11px] text-[var(--accent)] hover:underline"
                    >
                      {showAllArchived
                        ? "仅看最近 12 条已归档"
                        : `展开其余 ${archivedRows.length - 12} 条已归档会话`}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="mt-2.5 flex items-center justify-between border-t border-[var(--border-hairline)]/60 pt-2 text-[11px]">
            <button
              type="button"
              onClick={() => {
                onStealthChanged();
                void loadT3Threads();
                void loadCodexSessions(true);
              }}
              className="inline-flex items-center gap-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              <RefreshCw
                className={`h-3 w-3 ${t3Loading || codexLoading ? "animate-spin" : ""}`}
              />
              刷新列表
            </button>
            {onOpenInSessionsCenter && (
              <button
                type="button"
                onClick={() => onOpenInSessionsCenter(preferredJumpEngine)}
                className="inline-flex items-center gap-1 font-medium text-[var(--accent)] hover:underline"
              >
                去会话中心管理该项目全部会话 →
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
