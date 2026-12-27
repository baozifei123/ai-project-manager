import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { ENGINE_UI_META } from "../lib/aiEngine";
import {
  ARCHIVE_CHANGED_EVENT,
  resumeSession,
  runArchive,
  type ArchiveToast,
} from "../lib/archive";
import { buildBookmarkIndex, sessionBookmarkKey } from "../lib/bookmarks";
import {
  buildRestoreAllArchivedRequest,
  buildRestoreProjectSnapshotRequest,
  buildSingleSessionArchiveRequest,
  buildSingleSessionRestoreRequest,
  computeProjectSessionsSummary,
  resolvePreferredJumpEngine,
  sortActiveRows,
  sortArchivedRows,
} from "../lib/projectSessions";
import { cwdMatchesProject, getProjectStealthStats } from "../lib/stealthUtils";
import type {
  AgentStealthOverview,
  AiEngine,
  ArchiveSessionKey,
  BookmarkRecord,
  CodexSessionEntry,
  T3ProjectActivitySummary,
  T3ThreadItem,
} from "../types";
import type { SessionProgressTarget } from "./SessionToProgressModal";

export interface ActiveSessionRow {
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

export interface ArchivedSessionRow {
  key: string;
  archiveKey: ArchiveSessionKey;
  engine: AiEngine;
  title: string;
  ts: number | null;
  onResumeAndRestore: () => Promise<void>;
  progressTarget?: SessionProgressTarget;
}

export const ENGINE_BADGE: Record<
  AiEngine,
  { label: string; shortLabel: string; cls: string }
> = {
  t3: { label: ENGINE_UI_META.t3.label, shortLabel: ENGINE_UI_META.t3.shortLabel, cls: ENGINE_UI_META.t3.badgeClass },
  claude: { label: ENGINE_UI_META.claude.label, shortLabel: ENGINE_UI_META.claude.shortLabel, cls: ENGINE_UI_META.claude.badgeClass },
  agy: { label: ENGINE_UI_META.agy.label, shortLabel: ENGINE_UI_META.agy.shortLabel, cls: ENGINE_UI_META.agy.badgeClass },
  codex: { label: ENGINE_UI_META.codex.label, shortLabel: ENGINE_UI_META.codex.shortLabel, cls: ENGINE_UI_META.codex.badgeClass },
  orca: { label: ENGINE_UI_META.orca.label, shortLabel: ENGINE_UI_META.orca.shortLabel, cls: ENGINE_UI_META.orca.badgeClass },
};

function parseIsoEpochSecs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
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

export interface UseProjectSessionsOptions {
  projectId: string;
  projectName: string;
  projectPath: string;
  enabledAiEngines: AiEngine[];
  stealthOverview: AgentStealthOverview | null;
  t3Activity: T3ProjectActivitySummary | null;
  loadT3: boolean;
  onStealthChanged?: () => void;
  onToast: ArchiveToast;
}

export function useProjectSessions({
  projectId,
  projectName,
  projectPath,
  enabledAiEngines,
  stealthOverview,
  t3Activity,
  loadT3,
  onStealthChanged,
  onToast,
}: UseProjectSessionsOptions) {
  const [t3Threads, setT3Threads] = useState<T3ThreadItem[]>([]);
  const [t3Loaded, setT3Loaded] = useState(false);
  const [t3Loading, setT3Loading] = useState(false);
  const [codexSessions, setCodexSessions] = useState<CodexSessionEntry[]>([]);
  const [codexLoading, setCodexLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [bookmarks, setBookmarks] = useState<BookmarkRecord[]>([]);

  const reloadBookmarks = useCallback(async () => {
    try {
      const list = await api.listBookmarks("session");
      setBookmarks(list);
    } catch {
      // Non-fatal
    }
  }, []);

  useEffect(() => {
    void reloadBookmarks();
    const unlisten = listen("bookmarks-changed", () => {
      void reloadBookmarks();
    }).catch(() => undefined);
    return () => {
      void unlisten.then((stop) => stop?.());
    };
  }, [reloadBookmarks]);

  const bookmarkIndex = useMemo(() => buildBookmarkIndex(bookmarks), [bookmarks]);

  const isRowBookmarked = useCallback(
    (row: Pick<ActiveSessionRow, "engine" | "archiveKey">) =>
      bookmarkIndex.has(sessionBookmarkKey(row.engine, row.archiveKey.id)),
    [bookmarkIndex]
  );

  const toggleBookmarkRow = useCallback(
    async (row: Pick<ActiveSessionRow, "engine" | "archiveKey" | "title" | "ts">) => {
      const key = sessionBookmarkKey(row.engine, row.archiveKey.id);
      const existing = bookmarkIndex.get(key);
      try {
        if (existing) {
          await api.removeBookmark(existing.entityKind, existing.entityKey);
          setBookmarks((prev) => prev.filter((b) => b.id !== existing.id));
          onToast("已取消收藏", "info");
        } else {
          const created = await api.upsertBookmark({
            entityKind: "session",
            entityKey: key,
            engine: row.engine,
            rawId: row.archiveKey.id,
            titleSnapshot: row.title || row.archiveKey.id,
            subtitleSnapshot: null,
            projectId,
            projectName,
            projectPath,
            sourceUpdatedAt:
              row.ts && row.ts > 0 ? new Date(row.ts * 1000).toISOString() : null,
          });
          setBookmarks((prev) => [
            created,
            ...prev.filter((b) => b.entityKey !== created.entityKey),
          ]);
          onToast("已加入本地收藏（跨归档常驻）", "success");
        }
      } catch (err) {
        onToast(`收藏操作失败: ${String(err)}`, "error");
      }
    },
    [bookmarkIndex, projectId, projectName, projectPath, onToast]
  );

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
      setT3Loaded(true);
      return;
    }
    setT3Loading(true);
    try {
      const rows = await api.listT3ProjectThreads(projectPath);
      setT3Threads(rows);
      setT3Loaded(true);
    } catch {
      setT3Threads([]);
      setT3Loaded(false);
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

  // Reset per-project loaded data when switching projects
  useEffect(() => {
    setT3Threads([]);
    setT3Loaded(false);
    setCodexSessions([]);
  }, [projectId]);

  useEffect(() => {
    if (loadT3 && t3Enabled) {
      void loadT3Threads();
    }
  }, [
    loadT3,
    t3Enabled,
    loadT3Threads,
    t3Activity?.activeThreads,
    t3Activity?.archivedThreads,
    t3Activity?.lastActiveTs,
  ]);

  useEffect(() => {
    if (codexEnabled) {
      void loadCodexSessions(false);
    } else {
      setCodexSessions([]);
    }
  }, [codexEnabled, loadCodexSessions]);

  useEffect(() => {
    const onCodexChanged = () => {
      codexSessionsCache = null;
      if (codexEnabled) {
        void loadCodexSessions(true);
      }
    };
    const onArchiveChanged = () => {
      codexSessionsCache = null;
      if (codexEnabled) {
        void loadCodexSessions(true);
      }
      if (loadT3 && t3Enabled) {
        void loadT3Threads();
      }
    };
    window.addEventListener("codex-sessions-changed", onCodexChanged);
    window.addEventListener(ARCHIVE_CHANGED_EVENT, onArchiveChanged);
    return () => {
      window.removeEventListener("codex-sessions-changed", onCodexChanged);
      window.removeEventListener(ARCHIVE_CHANGED_EVENT, onArchiveChanged);
    };
  }, [codexEnabled, loadCodexSessions, loadT3, t3Enabled, loadT3Threads]);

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
  const hiddenClaude = claudeEnabled ? stealthStats.hidden : [];

  const refreshAll = useCallback(() => {
    codexSessionsCache = null;
    onStealthChanged?.();
    if (loadT3 && t3Enabled) {
      void loadT3Threads();
    }
    if (codexEnabled) {
      void loadCodexSessions(true);
    }
  }, [
    onStealthChanged,
    loadT3,
    t3Enabled,
    loadT3Threads,
    codexEnabled,
    loadCodexSessions,
  ]);

  const activeRows = useMemo<ActiveSessionRow[]>(() => {
    const rows: ActiveSessionRow[] = [];

    if (t3Enabled) {
      for (const t of activeT3Threads) {
        const isWaiting = t.status === "waiting";
        const isRunning = t.status === "running" || isWaiting;
        rows.push({
          key: `t3:${t.threadId}`,
          archiveKey: { engine: "t3", id: t.threadId },
          engine: "t3",
          title: t.title || t.threadId,
          isRunning,
          isLive: isRunning,
          isPinned: t.pinned,
          ts: parseIsoEpochSecs(t.updatedAt),
          statusLabel: isWaiting
            ? "等待中"
            : isRunning
            ? "运行中"
            : t.pinned
            ? "已置顶"
            : "活跃",
          onResume: () => {
            api
              .focusT3AppWindow(null, projectPath, t.threadId)
              .then(() =>
                onToast(
                  `已在 T3 Code 定位会话「${t.title || projectName}」`,
                  "success"
                )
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

    return sortActiveRows(rows);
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
          await resumeSession(
            "claude",
            h.sessionId || h.id,
            h.cwd || projectPath,
            true,
            h.id
          );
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

    return sortArchivedRows(rows);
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

  const summary = useMemo(
    () =>
      computeProjectSessionsSummary({
        t3Enabled,
        claudeEnabled,
        agyEnabled,
        codexEnabled,
        t3Loaded,
        t3Activity,
        activeT3Count: activeT3Threads.length,
        archivedT3Count: archivedT3Threads.length,
        activeClaudeCount: stealthStats.visible.length,
        archivedClaudeCount: hiddenClaude.length,
        activeAgyCount: agyActiveMatches.length,
        archivedAgyCount: agyArchivedMatches.length,
        activeCodexCount: activeCodexSessions.length,
        archivedCodexCount: archivedCodexSessions.length,
      }),
    [
      t3Enabled,
      claudeEnabled,
      agyEnabled,
      codexEnabled,
      t3Loaded,
      t3Activity,
      activeT3Threads.length,
      archivedT3Threads.length,
      stealthStats.visible.length,
      hiddenClaude.length,
      agyActiveMatches.length,
      agyArchivedMatches.length,
      activeCodexSessions.length,
      archivedCodexSessions.length,
    ]
  );

  const preferredJumpEngine = useMemo(
    () => resolvePreferredJumpEngine({ summary, t3Enabled, t3Activity }),
    [summary, t3Enabled, t3Activity]
  );

  const archiveOne = useCallback(
    async (row: ActiveSessionRow) => {
      setBusyKey(row.key);
      try {
        await runArchive(
          buildSingleSessionArchiveRequest(row.archiveKey),
          onToast,
          refreshAll
        );
      } finally {
        setBusyKey(null);
      }
    },
    [onToast, refreshAll]
  );

  const restoreOne = useCallback(
    async (row: ArchivedSessionRow) => {
      setBusyKey(row.key);
      try {
        await runArchive(
          buildSingleSessionRestoreRequest(row.archiveKey),
          onToast,
          refreshAll
        );
      } finally {
        setBusyKey(null);
      }
    },
    [onToast, refreshAll]
  );

  const resumeAndRestoreOne = useCallback(
    async (row: ArchivedSessionRow) => {
      setBusyKey(row.key);
      try {
        await row.onResumeAndRestore();
      } catch (err) {
        const msg = String(err);
        if (
          row.engine === "t3" &&
          (msg.includes("T3 离线") || msg.includes("服务状态"))
        ) {
          onToast(msg, "error", {
            label: "拉起 T3",
            onClick: () =>
              void api
                .launchT3App()
                .then(() =>
                  onToast("正在拉起 T3 Code，就绪后可重试", "info")
                )
                .catch((e) => onToast(String(e), "error")),
          });
        } else {
          onToast(msg, "error");
        }
      } finally {
        setBusyKey(null);
      }
    },
    [onToast]
  );

  const restoreProjectSnapshot = useCallback(async () => {
    setBusyKey("restore-project");
    try {
      await runArchive(
        buildRestoreProjectSnapshotRequest(projectId),
        onToast,
        refreshAll
      );
    } finally {
      setBusyKey(null);
    }
  }, [projectId, onToast, refreshAll]);

  const restoreAllArchived = useCallback(async () => {
    if (archivedRows.length === 0) return;
    setBusyKey("restore-all");
    try {
      await runArchive(
        buildRestoreAllArchivedRequest(archivedRows.map((r) => r.archiveKey)),
        onToast,
        refreshAll
      );
    } finally {
      setBusyKey(null);
    }
  }, [archivedRows, onToast, refreshAll]);

  return {
    t3Enabled,
    claudeEnabled,
    agyEnabled,
    codexEnabled,
    stealthStats,
    t3Loading,
    codexLoading,
    t3Loaded,
    activeRows,
    archivedRows,
    summary,
    preferredJumpEngine,
    busyKey,
    refreshAll,
    archiveOne,
    restoreOne,
    resumeAndRestoreOne,
    restoreProjectSnapshot,
    restoreAllArchived,
    isRowBookmarked,
    toggleBookmarkRow,
  };
}
