import { SessionSplit } from "./SessionSplit";
import { afterArchive } from "../lib/sessionSplit";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { listen } from "@tauri-apps/api/event";
import {
  Archive,
  ArchiveRestore,
  ArrowLeftRight,
  CheckSquare,
  Clock,
  Copy,
  Download,
  Edit3,
  ExternalLink,
  Eye,
  Filter,
  Flame,
  FolderKanban,
  GitBranch,
  Layers,
  List,
  Loader2,
  Minimize2,
  MoreHorizontal,
  Network,
  Pin,
  PinOff,
  Play,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Star,
  StickyNote,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import {
  countSessionViews,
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
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, copyTextToClipboard } from "../api";
import {
  buildBookmarkIndex,
  buildSessionBookmarkInput,
  collectBookmarkTags,
  filterSessionBookmarks,
  findSessionBookmark,
  sessionBookmarkKey,
} from "../lib/bookmarks";
import { normalizeWinPathKey } from "../lib/stealthUtils";
import {
  ENGINE_DOT_CLASS,
  ENGINE_NEUTRAL_PILL_CLASS,
  engineShortTag,
  isWorkbenchActiveInMode,
} from "../lib/aiEngine";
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
  BookmarkRecord,
  CodexSessionEntry,
  OrcaAgentSession,
  OrcaOverview,
  OrcaRateLimitsSnapshot,
  ProjectView,
  SessionSummaryExtract,
  T3Overview,
  T3ThreadBatchAction,
  T3ThreadEntry,
} from "../types";
import { BookmarkEditorModal } from "./BookmarkEditorModal";
import { AgentTreeWorkbench } from "./agent-tree/AgentTreeWorkbench";
import { OrcaSessionPreviewDrawer } from "./orca/OrcaSessionPreviewDrawer";
import type { ConfirmState } from "./ConfirmModal";
import type { CrossEngineRelayTarget } from "./CrossEngineRelayModal";
import { InlineSelectPopover } from "./InlineSelectPopover";
import type { SessionProgressTarget } from "./SessionToProgressModal";
import { StaleArchivePreviewModal } from "./StaleArchivePreviewModal";
import { T3ThreadPreviewDrawer } from "./t3code/T3ThreadPreviewDrawer";

const HEARTBEAT_MS = 60_000;

const STATUS_BADGE: Record<RadarSessionStatus, { label: string; cls: string; pulse?: boolean }> = {
  blocked: {
    label: "待介入",
    cls: "bg-[var(--tone-danger-soft)] text-[var(--tone-danger)] border-[var(--tone-danger-border)]",
    pulse: true,
  },
  running: {
    label: "运行中",
    cls: "bg-[var(--tone-ok-soft)] text-[var(--tone-ok)] border-[var(--tone-ok-border)]",
    pulse: true,
  },
  live: {
    label: "活跃",
    cls: "bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]",
  },
  idle: {
    label: "空闲",
    cls: "bg-[var(--surface-subtle)] text-[var(--text-muted)] border-[var(--border-hairline)]",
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
  initialView?: SessionView | null;
  onClearInitialView?: () => void;
  initialSearchQuery?: string | null;
  onClearInitialSearchQuery?: () => void;
  bookmarks?: BookmarkRecord[];
  onBookmarksChanged?: () => void;
  onInspectProject?: (projectId: string) => void;
  onRecordSessionProgress?: (target: SessionProgressTarget) => void;
  onStartRelay?: (target: CrossEngineRelayTarget) => void;
  onConfirm?: (cfg: ConfirmState) => void;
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
  initialView,
  onClearInitialView,
  initialSearchQuery,
  onClearInitialSearchQuery,
  bookmarks: bookmarksProp,
  onBookmarksChanged,
  onInspectProject,
  onRecordSessionProgress,
  onStartRelay,
  onConfirm,
  onToast,
}: UnifiedRadarTabProps) {
  const [t3Overview, setT3Overview] = useState<T3Overview | null>(null);
  const [codexSessions, setCodexSessions] = useState<CodexSessionEntry[] | null>(null);
  const [orcaOverview, setOrcaOverview] = useState<OrcaOverview | null>(null);
  const [orcaRateLimits, setOrcaRateLimits] = useState<OrcaRateLimitsSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [lastPulseAt, setLastPulseAt] = useState<string>("");
  const [engineFilter, setEngineFilter] = useState<AiEngine | "all">("all");
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);

  // Local session bookmarks (purely local SQLite, cross-archive & offline-safe)
  const [localBookmarks, setLocalBookmarks] = useState<BookmarkRecord[]>(bookmarksProp ?? []);
  const [favTagFilter, setFavTagFilter] = useState<string | null>(null);
  const [editingBookmark, setEditingBookmark] = useState<BookmarkRecord | null>(null);

  useEffect(() => {
    if (bookmarksProp) setLocalBookmarks(bookmarksProp);
  }, [bookmarksProp]);

  const reloadBookmarks = useCallback(async () => {
    try {
      const list = await api.listBookmarks("session");
      setLocalBookmarks(list);
    } catch {
      // Non-fatal
    }
  }, []);

  useEffect(() => {
    if (!bookmarksProp) {
      void reloadBookmarks();
    }
    const unlisten = listen("bookmarks-changed", () => {
      void reloadBookmarks();
      onBookmarksChanged?.();
    }).catch(() => undefined);
    return () => {
      void unlisten.then((stop) => stop?.());
    };
  }, [bookmarksProp, reloadBookmarks, onBookmarksChanged]);

  const bookmarkIndex = useMemo(() => buildBookmarkIndex(localBookmarks), [localBookmarks]);
  const bookmarkTags = useMemo(() => collectBookmarkTags(localBookmarks), [localBookmarks]);

  useEffect(() => {
    if (favTagFilter && !bookmarkTags.some((t) => t.tag === favTagFilter)) {
      setFavTagFilter(null);
    }
  }, [favTagFilter, bookmarkTags]);

  // In-place preview & quick-triage state
  const [expandedSessionId, setExpandedSessionId] = useState<string | null>(null);
  const [inlineSummaries, setInlineSummaries] = useState<
    Record<string, { loading?: boolean; data?: SessionSummaryExtract; error?: string }>
  >({});
  const lastRefresh = useRef(0);
  const refreshingRef = useRef(false);
  const displayModeRef = useRef<"list" | "tree">("list");
  const t3HomeOverride = settings.t3codeHomePath?.trim() || null;
  const contextConfig = useMemo(() => resolveT3ContextThresholds(settings), [settings]);

  const refreshAll = useCallback(
    async (silent = false, reloadStealth = true, domains?: Set<string>) => {
      // In Topology view, avoid duplicate 5-engine list fetches; trigger single-channel tree refresh instead (F4)
      if (displayModeRef.current === "tree") {
        lastRefresh.current = Date.now();
        setTreeRefreshNonce((n) => n + 1);
        const now = new Date();
        setLastPulseAt(
          `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(
            2,
            "0",
          )}:${String(now.getSeconds()).padStart(2, "0")}`,
        );
        return;
      }
      const changed = (key: string) => !domains || domains.has(key);
      if (refreshingRef.current) return;
      refreshingRef.current = true;
      lastRefresh.current = Date.now();
      if (!silent) setLoading(true);
      try {
        await Promise.all([
          reloadStealth && (changed("claude") || changed("agy")) && (enabledEngines.includes("claude") || enabledEngines.includes("agy"))
            ? onReloadStealth(true)
            : Promise.resolve(),
          changed("t3") && (enabledEngines.includes("t3") || initialFocusT3ThreadId)
            ? api
                .getT3Overview(t3HomeOverride)
                .then((res) => setT3Overview(res))
                .catch(() => {})
            : Promise.resolve(),
          changed("codex") && enabledEngines.includes("codex")
            ? api
                .listCodexSessions(true)
                .then((res) => setCodexSessions(res))
                .catch(() => {})
            : Promise.resolve(),
          changed("orca") && enabledEngines.includes("orca")
            ? api
                .getOrcaOverview(!silent)
                .then((res) => setOrcaOverview(res))
                .catch(() => {})
            : Promise.resolve(),
          changed("orca") && enabledEngines.includes("orca") && isWorkbenchActiveInMode("orca", settings)
            ? api
                .getOrcaRateLimits(!silent)
                .then((res) => setOrcaRateLimits(res))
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

  useEffect(() => {
    let disposed = false;
    let debounce: number | undefined;
    const pending = new Set<string>();
    const schedule = () => {
      if (disposed || document.visibilityState !== "visible") return;
      window.clearTimeout(debounce);
      debounce = window.setTimeout(() => {
        debounce = undefined;
        if (refreshingRef.current) schedule();
        else if (document.visibilityState === "visible") {
          void refreshAll(true, true, pending.size ? new Set(pending) : undefined);
          pending.clear();
        }
      }, 600);
    };
    // App already refreshes Claude and Antigravity on window focus.
    const refreshVisible = (event?: Event) => {
      if (document.visibilityState === "visible" && debounce == null &&
          Date.now() - lastRefresh.current >= 15_000) void refreshAll(true, !event);
    };
    const unlisteners = [
      getCurrentWebviewWindow().listen<string[]>("radar-domains", ({ payload }) => {
        for (const key of payload) pending.add(key);
        schedule();
      }).catch(() => undefined),
      ...["t3-state-changed", "orca-state-changed", "archive-changed", "agent-stealth-changed"]
        .map((event) => listen(event, () => {
          if (event === "archive-changed") pending.clear();
          else if (event === "agent-stealth-changed") pending.add("claude").add("agy");
          else pending.add(event.split("-")[0]);
          schedule();
        }).catch(() => undefined)),
    ];
    const timer = window.setInterval(refreshVisible, HEARTBEAT_MS);
    window.addEventListener("focus", refreshVisible);
    window.addEventListener("codex-sessions-changed", schedule);
    return () => {
      disposed = true;
      window.clearTimeout(debounce);
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshVisible);
      window.removeEventListener("codex-sessions-changed", schedule);
      for (const listener of unlisteners) void listener.then((stop) => stop?.());
    };
  }, [refreshAll]);

  const t3ThreadMap = useMemo(() => {
    const map = new Map<string, T3ThreadEntry>();
    for (const th of t3Overview?.threads ?? []) {
      map.set(th.threadId, th);
    }
    return map;
  }, [t3Overview]);

  const orcaSessionMap = useMemo(() => {
    const map = new Map<string, OrcaAgentSession>();
    for (const s of orcaOverview?.sessions ?? []) {
      map.set(s.orcaSessionId, s);
    }
    return map;
  }, [orcaOverview]);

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
        orcaOverview,
        enabledEngines,
      }),
    [projects, stealthOverview, t3Overview, codexSessions, orcaOverview, enabledEngines],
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
  const [displayMode, setDisplayMode] = useState<"list" | "tree">("list");
  displayModeRef.current = displayMode;
  const [treeRefreshNonce, setTreeRefreshNonce] = useState(0);
  const [grouped, setGrouped] = useState(false);
  const [batchMode, setBatchMode] = useState(false);
  const [selected, setSelected] = useState(new Set<string>());
  const [limit, setLimit] = useState(80);
  const [project, setProject] = useState<SessionsProjectFilter | null>(null);
  const focusedTreeProjectId = useMemo(() => {
    if (!project) return null;
    if (project.projectId) return project.projectId;
    const pKey = normalizeWinPathKey(project.projectPath);
    const matched = projects.find((p) => normalizeWinPathKey(p.path) === pKey);
    return matched?.id ?? null;
  }, [project, projects]);
  useEffect(() => {
    if (!initialProjectFilter) return;
    setProject(initialProjectFilter);
    setEngineFilter(initialProjectFilter.engine ?? "all");
    setQuery("");
    setView("all");
    if (initialProjectFilter.displayMode) {
      setDisplayMode(initialProjectFilter.displayMode);
    }
    onClearInitialProjectFilter?.();
  }, [initialProjectFilter, onClearInitialProjectFilter]);
  useEffect(() => {
    if (!initialFocusT3ThreadId) return;
    const thread = t3ThreadMap.get(initialFocusT3ThreadId);
    if (thread) {
      const match = sessions.find(s => s.t3ThreadId === thread.threadId);
      if (!match) return;
      setExpandedSessionId(match.id);
      onClearInitialFocusT3Thread?.();
    }
  }, [sessions, initialFocusT3ThreadId, t3ThreadMap, onClearInitialFocusT3Thread]);
  useEffect(() => {
    if (!initialView) return;
    setView(initialView);
    onClearInitialView?.();
  }, [initialView, onClearInitialView]);
  useEffect(() => {
    if (!initialSearchQuery) return;
    setQuery(initialSearchQuery);
    onClearInitialSearchQuery?.();
  }, [initialSearchQuery, onClearInitialSearchQuery]);
  useEffect(() => {
    setSelected(new Set());
    setLimit(80);
  }, [engineFilter, project, view, deferredQuery]);
  const searchHitSet = useMemo(
    () =>
      new Set([
        ...search.sessionHits.map((h) => (h.engine ?? "claude") + ":" + h.sessionId),
        ...search.t3Hits.map((h) => "t3:" + h.threadId),
      ]),
    [search.sessionHits, search.t3Hits],
  );
  const filteredBookmarks = useMemo(
    () =>
      filterSessionBookmarks(localBookmarks, {
        engine: engineFilter,
        projectPath: project?.projectPath,
        tag: favTagFilter,
        query: deferredQuery,
      }),
    [localBookmarks, engineFilter, project, favTagFilter, deferredQuery],
  );
  const favoritesCount = useMemo(
    () =>
      filterSessionBookmarks(localBookmarks, {
        engine: engineFilter,
        projectPath: project?.projectPath,
      }).length,
    [localBookmarks, engineFilter, project],
  );
  const sessionByBookmarkKey = useMemo(() => {
    const map = new Map<string, (typeof enriched)[number]>();
    for (const item of enriched) {
      const s = item.session;
      map.set(sessionBookmarkKey(s.engine, s.rawId), item);
      if (s.jobId) {
        map.set(sessionBookmarkKey(s.engine, s.jobId), item);
      }
    }
    return map;
  }, [enriched]);
  // In single-workbench mode (Orca / T3 primary), hide the non-primary host's daily cards from
  // the default "all" view unless the user is actively searching or explicitly selects that engine pill.
  const modeSessions = useMemo(() => {
    if (engineFilter !== "all" || deferredQuery.trim().length > 0) {
      return sessions;
    }
    return sessions.filter((s) => isWorkbenchActiveInMode(s.engine, settings));
  }, [sessions, engineFilter, deferredQuery, settings]);
  const filtered = useMemo(
    () =>
      view === "favorites"
        ? []
        : filterSessions(
            modeSessions,
            view,
            engineFilter,
            deferredQuery,
            project?.projectPath,
            searchHitSet,
          ),
    [modeSessions, view, engineFilter, deferredQuery, project, searchHitSet],
  );
  const otherStatusMatches = useMemo(() => {
    if (!deferredQuery.trim() || view === "all" || view === "favorites") return 0;
    const allCount = filterSessions(
      modeSessions,
      "all",
      engineFilter,
      deferredQuery,
      project?.projectPath,
      searchHitSet,
    ).length;
    return Math.max(0, allCount - filtered.length);
  }, [modeSessions, view, engineFilter, deferredQuery, project, searchHitSet, filtered.length]);
  const projectFilterOptions = useMemo(() => {
    const map = new Map<string, { key: string; projectPath: string; projectName: string; count: number }>();
    for (const s of sessions) {
      if (engineFilter !== "all" && s.engine !== engineFilter) continue;
      if (!s.projectPath) continue;
      const matched = s.projectId ? projects.find((p) => p.id === s.projectId) : null;
      const rootPath = matched?.path || s.projectPath;
      const k = normalizeWinPathKey(rootPath);
      const label = s.projectName || rootPath.split(/[\\/]/).filter(Boolean).pop() || rootPath;
      const cur = map.get(k);
      if (cur) cur.count += 1;
      else map.set(k, { key: k, projectPath: rootPath, projectName: label, count: 1 });
    }
    if (project) {
      const k = normalizeWinPathKey(project.projectPath);
      if (!map.has(k)) {
        map.set(k, {
          key: k,
          projectPath: project.projectPath,
          projectName: project.projectName,
          count: 0,
        });
      }
    }
    return Array.from(map.values()).sort(
      (a, b) => b.count - a.count || a.projectName.localeCompare(b.projectName, "zh-CN"),
    );
  }, [sessions, engineFilter, projects, project]);
  const byId = useMemo(() => new Map(enriched.map((item) => [item.session.id, item])), [enriched]);
  const groups = useMemo(
    () => groupSessions(filtered.slice(0, limit), grouped),
    [filtered, limit, grouped],
  );
  const chosen = filtered.filter((s) => selected.has(s.id));
  const [busy, setBusy] = useState(false);
  const readingIds = view === "favorites"
    ? filteredBookmarks.flatMap(bm => {
        const item = sessionByBookmarkKey.get(bm.entityKey) ??
          (bm.engine && bm.rawId ? sessionByBookmarkKey.get(sessionBookmarkKey(bm.engine, bm.rawId)) : undefined);
        return item ? [item.session.id] : [];
      })
    : groups.flatMap(group => group.items.map(item => item.id));
  const active = expandedSessionId ? byId.get(expandedSessionId)?.session : undefined;
  const advance = (id: string) => setExpandedSessionId(current =>
    current === id ? afterArchive(readingIds, id) : current);

  const [stalePreviewOpen, setStalePreviewOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<{ threadId: string; title: string } | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const act = async (list: UnifiedRadarSession[], archive: boolean, days?: number) => {
    setBusy(true);
    const result = await runArchive(
      {
        archive,
        sessions: list.filter((s) => sessionArchived(s) !== archive).map(sessionKey),
        staleDays: days,
        sessionsOnly: archive,
        exact: !archive ? true : undefined,
      },
      onToast,
      () => {
        setSelected(new Set());
        void refreshAll(true);
      },
    );
    if (archive && list.length === 1 && result?.sessions.length) advance(list[0].id);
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
  const handleQuickPreview = (s: UnifiedRadarSession) => {
    if (expandedSessionId === s.id) {
      setExpandedSessionId(null);
      return;
    }
    setExpandedSessionId(s.id);
  };

  useEffect(() => {
    if (!active) return;
    const load = async (s: UnifiedRadarSession) => {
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
    void load(active);
  }, [active?.id]);
  const handleToggleBookmark = async (s: UnifiedRadarSession) => {
    const existing = findSessionBookmark(bookmarkIndex, s);
    try {
      if (existing) {
        await api.removeBookmark(existing.entityKind, existing.entityKey);
        setLocalBookmarks((prev) => prev.filter((b) => b.id !== existing.id));
        onBookmarksChanged?.();
        onToast("已取消收藏", "info");
      } else {
        const created = await api.upsertBookmark(buildSessionBookmarkInput(s));
        setLocalBookmarks((prev) => [
          created,
          ...prev.filter((b) => b.entityKey !== created.entityKey),
        ]);
        onBookmarksChanged?.();
        onToast("已加入本地收藏（跨归档常驻，受超期保护）", "success", {
          label: "写备注/标签",
          onClick: () => setEditingBookmark(created),
        });
      }
    } catch (e) {
      onToast(`收藏操作失败: ${String(e)}`, "error");
    }
  };

  const handleTogglePin = async (s: UnifiedRadarSession) => {
    try {
      if (s.engine === "t3" && s.t3ThreadId) {
        const rep = await api.runT3ThreadBatch({
          homeOverride: t3HomeOverride,
          threadIds: [s.t3ThreadId],
          action: s.isPinned ? "unpin" : "pin",
          skipRunning: false,
          skipPinned: false,
          dryRun: false,
        });
        onToast(rep.failed > 0 ? rep.summary : s.isPinned ? "已取消置顶" : "已置顶会话", rep.failed > 0 ? "error" : "success");
      } else if (s.engine === "agy") {
        await api.setAgySessionPin(s.rawId, !s.isPinned);
        onToast(s.isPinned ? "已取消置顶" : "已置顶会话", "success");
      } else if (s.engine === "claude" && (s.jobId || s.rawId)) {
        await api.setAgentSessionPins([s.jobId || s.rawId], !s.isPinned);
        onToast(s.isPinned ? "已取消置顶" : "已置顶会话", "success");
      }
      await refreshAll(true);
    } catch (e) {
      onToast(`置顶操作失败: ${String(e)}`, "error");
    }
  };

  const handleExportT3Markdown = async (s: UnifiedRadarSession) => {
    if (!s.t3ThreadId) return;
    const safeTitle = (s.title || "t3-session").replace(/[<>:"/\\|?*]/g, "_").slice(0, 48);
    const filePath = await api.pickSaveMarkdownFile(`${safeTitle}.md`);
    if (!filePath) return;
    try {
      const rep = await api.exportT3ThreadsMarkdown({
        homeOverride: t3HomeOverride,
        threadIds: [s.t3ThreadId],
        destinationPath: filePath,
        mergeIntoSingleFile: true,
      });
      onToast(rep.summary, "success");
    } catch (e) {
      onToast(`导出失败: ${String(e)}`, "error");
    }
  };

  const handleDeleteSession = (s: UnifiedRadarSession) => {
    const runDelete = async () => {
      try {
        if (s.engine === "t3" && s.t3ThreadId) {
          const rep = await api.runT3ThreadBatch({
            homeOverride: t3HomeOverride,
            threadIds: [s.t3ThreadId],
            action: "delete",
            skipRunning: true,
            skipPinned: false,
            dryRun: false,
          });
          onToast(rep.summary, rep.failed > 0 ? "error" : "success");
        } else if (s.engine === "agy") {
          const out = await api.cleanAgyConversations([s.rawId]);
          onToast(out || "已清理该 AGY 会话", "success");
        }
        await refreshAll(true);
      } catch (e) {
        onToast(`删除失败: ${String(e)}`, "error");
      }
    };
    if (onConfirm) {
      onConfirm({
        title: `删除会话「${s.title}」`,
        description:
          s.engine === "t3"
            ? "将通过 T3 Code 官方 RPC 永久删除该线程，无法撤销。"
            : "将执行 agy conversations clean 清理该历史会话。",
        confirmLabel: "确认删除",
        danger: true,
        onConfirm: runDelete,
      });
    } else {
      void runDelete();
    }
  };

  const handleSubmitRename = async () => {
    if (!renameTarget) return;
    const next = renameDraft.trim();
    if (!next || next === renameTarget.title) {
      setRenameTarget(null);
      return;
    }
    try {
      const rep = await api.runT3ThreadBatch({
        homeOverride: t3HomeOverride,
        threadIds: [renameTarget.threadId],
        action: "rename_replace",
        textArg: renameTarget.title,
        replaceWith: next,
        skipRunning: false,
        skipPinned: false,
        dryRun: false,
      });
      onToast(rep.failed > 0 ? rep.summary : `已重命名为「${next}」`, rep.failed > 0 ? "error" : "success");
      setRenameTarget(null);
      await refreshAll(true);
    } catch (e) {
      onToast(`重命名失败: ${String(e)}`, "error");
    }
  };

  const handleDrawerT3Action = async (action: T3ThreadBatchAction, thread: T3ThreadEntry) => {
    try {
      if (action === "archive" || action === "unarchive") {
        const result = await runArchive(
          { archive: action === "archive", sessions: [{ engine: "t3", id: thread.threadId }] },
          onToast,
          () => void refreshAll(true),
        );
        if (action === "archive" && result?.sessions.length && active) advance(active.id);
        return;
      }
      const rep = await api.runT3ThreadBatch({
        homeOverride: t3HomeOverride,
        threadIds: [thread.threadId],
        action,
        skipRunning: action !== "interrupt",
      });
      onToast(rep.summary || `操作完成 (${action})`, "success");
      if (action === "delete" && rep.items.some(it => it.status === "ok")) setExpandedSessionId(id => id === active?.id ? null : id);
      await refreshAll(true);
    } catch (e) {
      onToast(String(e), "error");
    }
  };
  const renderRow = (item: (typeof enriched)[number]) => {
    const { session: s, ctxStatus } = item;
    const badge = STATUS_BADGE[s.status];
    const isExpanded = expandedSessionId === s.id;
    const bookmark = findSessionBookmark(bookmarkIndex, s);

    const saved = sessionArchived(s);
    return (
      <div
        key={s.id}
        data-reading={isExpanded}
        onClick={e => {
          if (!(e.target as Element).closest("button,input,details,a,label")) handleQuickPreview(s);
        }}
        className={`pm-lazy-radar group cursor-pointer data-[reading=true]:ring-2 data-[reading=true]:ring-inset data-[reading=true]:ring-[var(--accent)] transition-colors ${
          s.status === "blocked"
            ? "border-l-2 border-l-rose-500"
            : s.status === "running"
            ? "border-l-2 border-l-emerald-500"
            : ""
        } ${
          selected.has(s.id) || isExpanded
            ? "bg-[var(--row-selected)]"
            : s.status === "blocked"
            ? "bg-[var(--tone-danger-soft)]/45 hover:bg-[var(--row-hover)]"
            : "bg-[var(--surface-panel)] hover:bg-[var(--row-hover)]"
        }`}
      >
        <div
          className={`flex flex-wrap items-start gap-3 px-4 py-[var(--row-py)] sm:items-center ${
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
            className={`inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
              s.engine === "orca" && s.orcaSubAgent ? "min-w-16" : "w-16"
            } ${ENGINE_NEUTRAL_PILL_CLASS}`}
          >
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${ENGINE_DOT_CLASS[s.engine]}`} />
            {s.engine === "orca" && s.orcaSubAgent
              ? `Orca·${s.orcaSubAgent === "antigravity" ? "AGY" : s.orcaSubAgent}`
              : engineShortTag(s.engine)}
          </span>
          <div className="min-w-[min(100%,180px)] flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] leading-none font-semibold ${badge.cls}`}
              >
                {badge.pulse && <span className="h-1.5 w-1.5 rounded-full bg-current" />}
                {s.status === "blocked" && <Flame className="h-2.5 w-2.5" />}
                {badge.label}
              </span>

              {s.isPinned && (
                <span className="inline-flex items-center gap-0.5 rounded-md bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[11px] leading-none font-medium text-[var(--text-secondary)]">
                  <Pin className="h-2.5 w-2.5 text-[var(--text-muted)]" />
                  置顶
                </span>
              )}

              {s.projectName && (
                <button
                  type="button"
                  onClick={() => {
                    if (s.projectId && onInspectProject) {
                      onInspectProject(s.projectId);
                    }
                  }}
                  className="rounded-md bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[11px] leading-none font-medium text-[var(--text-primary)] transition hover:text-[var(--accent)]"
                >
                  {s.projectName}
                </button>
              )}

              {s.branch && (
                <span className="inline-flex items-center gap-0.5 font-mono text-[11px] text-[var(--text-muted)]">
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
                        if (ctxStatus === "zombie_bloated") {
                          void act([s], true);
                        } else {
                          void handleWakeSession(s);
                        }
                      }}
                      title={
                        ctxStatus === "zombie_bloated"
                          ? `当前上下文 ${usedLabel}${maxLabel !== "—" ? ` / ${maxLabel}` : ""} · 闲置 ${s.idleDays ?? 0} 天，点击零成本归档`
                          : ctxStatus === "active_critical"
                            ? `当前上下文 ${usedLabel}${maxLabel !== "—" ? ` / ${maxLabel}` : ""} · 已超红线，点击直跳 T3 执行 /compact 或 handoff`
                            : ctxStatus === "active_warn"
                              ? `当前上下文 ${usedLabel}${maxLabel !== "—" ? ` / ${maxLabel}` : ""} · 已达预警线，点击直跳 T3 查看`
                              : `当前上下文 ${usedLabel}${maxLabel !== "—" ? ` / ${maxLabel}` : ""}`
                      }
                      className={`rounded-md border px-1.5 py-0.5 font-mono text-[11px] leading-none font-semibold transition ${
                        ctxStatus === "active_critical"
                          ? "border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] text-[var(--tone-danger)] hover:brightness-95"
                          : ctxStatus === "active_warn"
                            ? "border-[var(--tone-warn-border)] bg-[var(--tone-warn-soft)] text-[var(--tone-warn)] hover:brightness-95"
                            : ctxStatus === "zombie_bloated"
                              ? "border-[var(--border-strong)] bg-[var(--surface-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                              : "border-transparent bg-[var(--surface-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {usedLabel}
                      {ctxStatus === "zombie_bloated" ? " · 僵尸" : ""}
                    </button>
                  );
                })()}

              {s.engine === "codex" && s.codexTokensUsed != null && s.codexTokensUsed > 0 && (
                <span className="rounded-md bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                  {formatTokenCount(s.codexTokensUsed)} tok
                </span>
              )}

              <span className="ml-auto font-mono text-[11px] text-[var(--text-muted)]">
                {s.updatedTs ? formatRelativeTime(s.updatedTs) : ""}
              </span>
            </div>

            <button
              type="button"
              onClick={() => void handleQuickPreview(s)}
              title="点击查看或收起会话详情"
              className="mt-1 flex w-full items-center gap-1.5 text-left"
            >
              <span className="truncate text-[13px] font-semibold text-[var(--text-primary)] transition group-hover:text-[var(--accent)]">
                {s.title}
              </span>
              <Eye className="h-3 w-3 shrink-0 text-[var(--text-muted)] opacity-0 transition group-hover:opacity-100" />
            </button>
            <p className="mt-0.5 truncate text-xs text-[var(--text-secondary)]">{s.preview}</p>
            {bookmark && (bookmark.note || bookmark.tags.length > 0) && (
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                {bookmark.tags.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => {
                      setView("favorites");
                      setFavTagFilter(tag);
                    }}
                    className="inline-flex items-center gap-0.5 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[11px] leading-none font-medium text-[var(--text-secondary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                  >
                    #{tag}
                  </button>
                ))}
                {bookmark.note && (
                  <button
                    type="button"
                    onClick={() => setEditingBookmark(bookmark)}
                    title="点击编辑收藏备注与标签"
                    className="inline-flex max-w-full items-center gap-1 truncate rounded-md bg-[var(--surface-subtle)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] transition hover:text-[var(--accent)]"
                  >
                    <StickyNote className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                    <span className="truncate">{bookmark.note}</span>
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">
            <button
              type="button"
              data-testid={`session-bookmark-${s.id}`}
              onClick={() => void handleToggleBookmark(s)}
              title={bookmark ? "取消收藏（已受超期归档保护）" : "收藏此会话（纯本地沉淀，跨归档保留）"}
              aria-label={bookmark ? "取消收藏" : "收藏会话"}
              className={`inline-flex h-7 w-7 items-center justify-center rounded-lg border transition ${
                bookmark
                  ? "border-amber-500/40 bg-amber-500/12 text-amber-500 hover:bg-amber-500/20"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] hover:border-amber-500/40 hover:text-amber-500"
              }`}
            >
              <Star className={`h-3.5 w-3.5 ${bookmark ? "fill-current" : ""}`} />
            </button>
            {bookmark && (
              <button
                type="button"
                onClick={() => setEditingBookmark(bookmark)}
                title="编辑收藏备注与标签"
                aria-label="编辑收藏备注与标签"
                className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
              >
                <StickyNote className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleWakeSession(s)}
              className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-xs font-medium transition ${
                saved
                  ? "border-[var(--tone-ok-border)] bg-[var(--tone-ok-soft)] text-[var(--tone-ok)] hover:brightness-95"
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
                  ? "取消归档（恢复到活跃列表）"
                  : "归档会话（不删对话记录）"
              }
              className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-xs font-medium transition disabled:opacity-45 ${
                saved
                  ? "border-[var(--tone-ok-border)] bg-[var(--surface-base)] text-[var(--tone-ok)] hover:bg-[var(--tone-ok-soft)]"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:border-[var(--tone-warn-border)] hover:bg-[var(--tone-warn-soft)] hover:text-[var(--tone-warn)]"
              }`}
            >
              {saved ? (
                <ArchiveRestore className="h-3.5 w-3.5" />
              ) : (
                <Archive className="h-3.5 w-3.5" />
              )}
              <span>{saved ? "恢复" : "归档"}</span>
            </button>
            <details className="relative">
              <summary
                className="inline-flex h-7 w-7 cursor-pointer list-none items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] [&::-webkit-details-marker]:hidden"
                aria-label="更多操作"
              >
                <MoreHorizontal className="h-3.5 w-3.5" />
              </summary>
              <div className="pm-popover absolute right-0 z-20 mt-1 grid w-36 gap-1 rounded-xl p-1.5 shadow-xl">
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
                <button
                  type="button"
                  onClick={(e) => {
                    e.currentTarget.closest("details")?.removeAttribute("open");
                    if (bookmark) {
                      setEditingBookmark(bookmark);
                    } else {
                      void handleToggleBookmark(s);
                    }
                  }}
                  className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-left text-[11px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                >
                  <Star className={`h-3 w-3 ${bookmark ? "fill-amber-500 text-amber-500" : ""}`} />
                  {bookmark ? "备注/标签..." : "收藏会话"}
                </button>
                {(s.engine === "t3" || s.engine === "agy" || s.engine === "claude") && !s.indexOnly && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.currentTarget.closest("details")?.removeAttribute("open");
                      void handleTogglePin(s);
                    }}
                    className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-left text-[11px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  >
                    {s.isPinned ? <PinOff className="h-3 w-3" /> : <Pin className="h-3 w-3" />}
                    {s.isPinned ? "取消置顶" : "置顶会话"}
                  </button>
                )}
                {s.engine === "t3" && s.t3ThreadId && (
                  <>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.currentTarget.closest("details")?.removeAttribute("open");
                        setRenameTarget({ threadId: s.t3ThreadId!, title: s.title });
                        setRenameDraft(s.title);
                      }}
                      className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-left text-[11px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                    >
                      <Edit3 className="h-3 w-3" />
                      重命名...
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.currentTarget.closest("details")?.removeAttribute("open");
                        void handleExportT3Markdown(s);
                      }}
                      className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-left text-[11px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                    >
                      <Download className="h-3 w-3" />
                      导出 Markdown
                    </button>
                  </>
                )}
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
                            sourceSessionId: s.sessionId ?? (s.engine === "codex" || s.engine === "agy" ? s.rawId : undefined),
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
                        sessionId: s.sessionId ?? (s.engine === "codex" || s.engine === "agy" ? s.rawId : undefined),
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
                    记进展
                  </button>
                )}
                {s.engine === "codex" && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.currentTarget.closest("details")?.removeAttribute("open");
                      void api
                        .openCodexApp(s.projectPath ?? undefined)
                        .then((msg) => onToast(msg, "success"))
                        .catch((err) => onToast(String(err), "error"));
                    }}
                    className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-left text-[11px] font-medium text-amber-700 transition hover:bg-amber-500/10 dark:text-amber-300"
                  >
                    <ExternalLink className="h-3 w-3" />
                    在 Codex App 打开
                  </button>
                )}
                {s.engine === "agy" && !s.indexOnly && s.status !== "running" && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.currentTarget.closest("details")?.removeAttribute("open");
                      void api
                        .compactAgyConversation(s.rawId)
                        .then((out) => {
                          onToast(out || "已压缩 AGY 会话上下文", "success");
                          void refreshAll(true);
                        })
                        .catch((err) => onToast(`压缩失败: ${String(err)}`, "error"));
                    }}
                    className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-left text-[11px] font-medium text-[var(--accent)] transition hover:bg-[var(--accent-soft)]"
                  >
                    <Minimize2 className="h-3 w-3" />
                    压缩上下文
                  </button>
                )}
                {(s.engine === "t3" || s.engine === "agy") &&
                  !s.indexOnly &&
                  s.status !== "running" && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.currentTarget.closest("details")?.removeAttribute("open");
                        handleDeleteSession(s);
                      }}
                      className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-left text-[11px] font-medium text-rose-600 transition hover:bg-rose-500/10 dark:text-rose-400"
                    >
                      <Trash2 className="h-3 w-3" />
                      删除会话...
                    </button>
                  )}
              </div>
            </details>
          </div>
        </div>

      </div>
    );
  };

  const days = staleDays(settings);
  const viewCounts = useMemo(
    () => countSessionViews(modeSessions, engineFilter, project?.projectPath),
    [modeSessions, engineFilter, project]
  );
  const allCount = viewCounts.all;
  const attentionCount = viewCounts.attention;
  const desktopCount = viewCounts.desktop;
  const renderDetail = (s: UnifiedRadarSession, headerNav: ReactNode) => {
    const orcaSession = s.engine === "orca" ? orcaSessionMap.get(s.rawId) : undefined;
    if (orcaSession) {
      const bm = findSessionBookmark(bookmarkIndex, s);
      return (
        <OrcaSessionPreviewDrawer
          session={orcaSession}
          online={Boolean(orcaOverview?.online)}
          headerActions={headerNav}
          isBookmarked={Boolean(bm)}
          onToggleBookmark={() => {
            if (bm) {
              void api
                .removeBookmark("session", bm.entityKey)
                .then(() => {
                  void reloadBookmarks();
                  onToast("已取消收藏", "info");
                })
                .catch((e) => onToast(String(e), "error"));
            } else {
              void api
                .upsertBookmark(buildSessionBookmarkInput(s))
                .then(() => {
                  void reloadBookmarks();
                  onToast("已加入本地收藏夹", "success");
                })
                .catch((e) => onToast(String(e), "error"));
            }
          }}
          onArchiveToggle={() => {
            void runArchive(
              {
                archive: !orcaSession.isLocalArchived,
                sessions: [{ engine: "orca", id: orcaSession.orcaSessionId }],
                exact: true,
              },
              onToast,
              () => void refreshAll(true, false),
            );
          }}
          onRecordProgress={
            onRecordSessionProgress
              ? (os) => {
                  onRecordSessionProgress({
                    sessionId: os.orcaSessionId,
                    sessionName: os.title,
                    projectPath: os.projectPath || os.repoPath || os.worktreePath,
                    projectId: os.projectId,
                    engine: "orca",
                    isRunning: os.state === "working",
                  });
                }
              : undefined
          }
          onStartRelay={
            onStartRelay
              ? (os) => {
                  const targetProj =
                    (os.projectId ? projects.find((p) => p.id === os.projectId) : null) ||
                    projects.find(
                      (p) =>
                        normalizeWinPathKey(p.path) ===
                        normalizeWinPathKey(os.projectPath || os.repoPath || os.worktreePath),
                    );
                  if (!targetProj) {
                    onToast("该 Orca 会话未归属已纳管项目，无法发起跨引擎接力", "info");
                    return;
                  }
                  onStartRelay({
                    project: targetProj,
                    sourceEngine: "orca",
                    sourceSessionId: os.orcaSessionId,
                    sourceSessionTitle: os.title,
                    sourcePreviewFallback: os.lastAssistantMessage || os.prompt,
                  });
                }
              : undefined
          }
          onRelayToT3={
            onStartRelay && enabledEngines.includes("t3")
              ? (os) => {
                  const targetProj =
                    (os.projectId ? projects.find((p) => p.id === os.projectId) : null) ||
                    projects.find(
                      (p) =>
                        normalizeWinPathKey(p.path) ===
                        normalizeWinPathKey(os.projectPath || os.repoPath || os.worktreePath),
                    );
                  if (!targetProj) {
                    onToast("该 Orca 会话未归属已纳管项目，无法转交 T3", "info");
                    return;
                  }
                  onStartRelay({
                    project: targetProj,
                    sourceEngine: "orca",
                    sourceSessionId: os.orcaSessionId,
                    sourceSessionTitle: os.title,
                    sourcePreviewFallback: os.lastAssistantMessage || os.prompt,
                    preferredTargetEngine: "t3",
                  });
                }
              : undefined
          }
          onSentMessage={() => void refreshAll(true, false)}
          onToast={onToast}
        />
      );
    }
    const thread = s.t3ThreadId && t3ThreadMap.get(s.t3ThreadId);
    if (thread) return (
      <T3ThreadPreviewDrawer
        thread={thread}
        homeOverride={t3HomeOverride}
        headerActions={headerNav}
        onExportMarkdown={async t => {
          try {
            const destinationPath = await api.pickSaveMarkdownFile(t.threadId + ".md");
            if (!destinationPath) return;
            const report = await api.exportT3ThreadsMarkdown({ homeOverride: t3HomeOverride, destinationPath, threadIds: [t.threadId], mergeIntoSingleFile: true });
            onToast(report.summary, "success");
          } catch (e) { onToast(String(e), "error"); }
        }}
        onQuickAction={(action, thread) => void handleDrawerT3Action(action, thread)}
        onRecordProgress={
          onRecordSessionProgress
            ? (th) => {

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
        onRelayToOrca={
          onStartRelay && enabledEngines.includes("orca")
            ? (th) => {
                const targetProj = projects.find(
                  (p) =>
                    normalizeWinPathKey(p.path) ===
                    normalizeWinPathKey(th.workspaceRoot),
                );
                if (!targetProj) {
                  onToast("该 T3 线程未归属已纳管项目，无法发起转交", "info");
                  return;
                }
                onStartRelay({
                  project: targetProj,
                  sourceEngine: "t3",
                  sourceT3ThreadId: th.threadId,
                  sourceSessionTitle: th.title,
                  sourcePreviewFallback: `${th.provider}${th.model ? ` · ${th.model}` : ""}`,
                  preferredTargetEngine: "orca",
                });
              }
            : undefined
        }
        onToast={onToast}
      />
    );
    const summaryState = inlineSummaries[s.id];
    const bookmark = findSessionBookmark(bookmarkIndex, s);
    const summary = summaryState?.data?.summary || s.preview;
    const badge = STATUS_BADGE[s.status];
    return (
      <div className="flex min-h-0 flex-1 flex-col [overflow-wrap:anywhere]">
        <div className="pm-blade-section shrink-0 border-b border-[var(--border-hairline)] px-4 pt-3 pb-2.5">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                <span className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] leading-none font-medium ${ENGINE_NEUTRAL_PILL_CLASS}`}>
                  <span className={`h-1.5 w-1.5 rounded-full ${ENGINE_DOT_CLASS[s.engine]}`} />
                  {engineShortTag(s.engine)}
                </span>
                <span className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] leading-none font-medium ${badge.cls}`}>
                  {badge.label}
                </span>
                <span className="truncate font-medium text-[var(--text-secondary)]">
                  {s.projectName}
                </span>
              </div>
              <h3 className="mt-1 line-clamp-2 text-sm font-semibold tracking-tight text-[var(--text-primary)]" title={s.title}>
                {s.title}
              </h3>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
                <span>更新于 {formatRelativeTime(s.updatedTs)}</span>
                {s.projectPath && (
                  <span className="truncate font-mono text-[10.5px]" title={s.projectPath}>
                    {s.projectPath}
                  </span>
                )}
              </div>
            </div>
            {headerNav}
          </div>
        </div>

        <div key={s.id} className="pm-blade-content-in min-h-0 flex-1 space-y-3 overflow-y-auto bg-[var(--surface-base)] px-4 py-3.5 text-xs">
          <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-3.5">
            <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-[var(--text-secondary)]">
              <span>近期要点</span>
              <button
                type="button"
                disabled={!summary}
                onClick={() => copyTextToClipboard(summary).then(() => onToast("已复制摘要", "success")).catch(e => onToast(String(e), "error"))}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-normal text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-40"
              >
                <Copy className="h-3 w-3" />
                复制摘要
              </button>
            </div>
            {summaryState?.loading ? (
              <div className="space-y-2 py-1" aria-label="正在提取摘要">
                <div className="pm-skeleton h-3 w-4/5 rounded" />
                <div className="pm-skeleton h-3 w-full rounded" />
                <div className="pm-skeleton h-3 w-2/3 rounded" />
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
                <p className="whitespace-pre-wrap leading-relaxed text-[var(--text-primary)]">
                  {summaryState.data.summary || s.preview}
                </p>
              </div>
            ) : (
              <p className="whitespace-pre-wrap leading-relaxed text-[var(--text-primary)]">
                {s.preview || "暂无可预览文本"}
              </p>
            )}
          </div>

          {summaryState?.data && s.preview && summaryState.data.summary !== s.preview && (
            <details className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3.5 py-2.5 text-xs">
              <summary className="cursor-pointer font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
                原始预览
              </summary>
              <p className="mt-2 whitespace-pre-wrap leading-relaxed text-[var(--text-muted)]">
                {s.preview}
              </p>
            </details>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] bg-[var(--surface-panel)] px-4 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => handleWakeSession(s)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] transition hover:border-[var(--accent)]"
            >
              <Play className="h-3 w-3" /> 唤起 / 续聊
            </button>
            {s.projectPath && (
              <button
                type="button"
                onClick={() => api.openInExplorer(s.projectPath!).catch(e => onToast(String(e), "error"))}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] transition hover:border-[var(--accent)]"
              >
                <ExternalLink className="h-3 w-3" /> 打开目录
              </button>
            )}
            {onRecordSessionProgress && (
              <button
                type="button"
                onClick={() => {
                  onRecordSessionProgress({
                    sessionId: s.sessionId ?? (s.engine === "codex" || s.engine === "agy" ? s.rawId : undefined),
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
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent)] transition hover:bg-[var(--accent-soft-hover)]"
              >
                <Sparkles className="h-3 w-3" /> 写入进展
              </button>
            )}
            {onStartRelay && enabledEngines.includes("orca") && s.engine !== "orca" && (
              <button
                type="button"
                onClick={() => {
                  const targetProj =
                    (s.projectId ? projects.find((p) => p.id === s.projectId) : null) ||
                    (s.projectPath
                      ? projects.find(
                          (p) =>
                            normalizeWinPathKey(p.path) ===
                            normalizeWinPathKey(s.projectPath!),
                        )
                      : null);
                  if (!targetProj) {
                    onToast("该会话未归属已纳管项目，无法转交 Orca", "info");
                    return;
                  }
                  onStartRelay({
                    project: targetProj,
                    sourceEngine: s.engine,
                    sourceSessionId: s.sessionId ?? s.rawId,
                    sourceJobId: s.jobId,
                    sourceT3ThreadId: s.t3ThreadId,
                    sourceCodexRolloutPath: s.codexRolloutPath,
                    sourceSessionTitle: s.title,
                    sourcePreviewFallback: summary || s.preview,
                    preferredTargetEngine: "orca",
                  });
                }}
                title="提取此会话摘要并预选 Orca 发起跨引擎接力"
                className="inline-flex items-center gap-1 rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-2.5 py-1 text-[11px] font-medium text-cyan-700 transition hover:bg-cyan-500/20 dark:text-cyan-300"
              >
                <ArrowLeftRight className="h-3 w-3" /> 转交 Orca
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => handleToggleBookmark(s)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] transition hover:border-[var(--accent)]"
            >
              <Star className={`h-3 w-3 ${bookmark ? "fill-amber-500 text-amber-500" : ""}`} />
              {bookmark ? "已收藏" : "收藏"}
            </button>
            {bookmark && (
              <button
                type="button"
                onClick={() => setEditingBookmark(bookmark)}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] transition hover:border-[var(--accent)]"
              >
                <StickyNote className="h-3 w-3" /> 备注
              </button>
            )}
            <button
              type="button"
              disabled={busy || s.status === "running" || (s.indexOnly && !sessionArchived(s))}
              onClick={() => act([s], !sessionArchived(s))}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] transition hover:border-[var(--accent)] disabled:opacity-45"
            >
              {sessionArchived(s) ? <ArchiveRestore className="h-3 w-3" /> : <Archive className="h-3 w-3" />}
              {sessionArchived(s) ? "恢复" : "归档"}
            </button>
          </div>
        </div>
      </div>
    );
  };
  const archivedCount = viewCounts.archived;

  return (
    <div className="flex h-full overflow-hidden text-xs text-[var(--text-secondary)]">
      <SessionSplit
        ids={displayMode === "tree" ? [] : readingIds}
        active={displayMode === "tree" ? null : (active?.id ?? null)}
        select={setExpandedSessionId}
        detail={(headerNav) => (displayMode === "list" && active ? renderDetail(active, headerNav) : null)}
      >
      <div className="flex h-full min-w-0 flex-1 flex-col overflow-hidden">
      {displayMode === "tree" ? (
        <AgentTreeWorkbench
          key={JSON.stringify([[...enabledEngines].sort(), t3HomeOverride, settings.orcaCliPath])}
          orcaCliPath={settings.orcaCliPath}
          projects={projects}
          enabledEngines={enabledEngines}
          engineFilter={engineFilter}
          onEngineFilterChange={setEngineFilter}
          searchQuery={query}
          deferredSearchQuery={deferredQuery}
          onSearchQueryChange={setQuery}
          initialFocusProjectId={focusedTreeProjectId}
          onClearProjectFilter={() => setProject(null)}
          t3HomeOverride={t3HomeOverride}
          refreshTrigger={treeRefreshNonce}
          bookmarkIndex={bookmarkIndex}
          onBookmarksChanged={() => {
            void reloadBookmarks();
            onBookmarksChanged?.();
          }}
          onSwitchToList={() => setDisplayMode("list")}
          onInspectProject={onInspectProject}
          onRecordSessionProgress={onRecordSessionProgress}
          onStartRelay={onStartRelay}
          onToast={onToast}
        />
      ) : (
      <>
      {/* Crisp 2-Row Header matching OverviewPage visual language */}
      <header className="relative z-20 shrink-0 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-[var(--space-page-x)] py-[var(--space-header-py)]">
        {/* Row 1: Title & summary on left; Filter + Actions on right */}
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2.5">
            <h1 className="flex items-center gap-1.5 text-[16px] leading-[22px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
              <Layers className="h-4 w-4 text-[var(--accent)]" />
              <span>会话</span>
            </h1>
            <div className="flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px] font-medium">
              <button
                type="button"
                data-testid="sessions-mode-list"
                aria-pressed={true}
                onClick={() => setDisplayMode("list")}
                className="inline-flex items-center gap-1 rounded-md bg-[var(--surface-panel)] px-2 py-0.5 text-[var(--accent)] shadow-2xs transition"
              >
                <List className="h-3 w-3" />
                列表
              </button>
              <button
                type="button"
                data-testid="sessions-mode-tree"
                aria-pressed={false}
                onClick={() => {
                  setDisplayMode("tree");
                  setExpandedSessionId(null);
                  setTreeRefreshNonce((n) => n + 1);
                }}
                className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[var(--text-muted)] transition hover:text-[var(--text-primary)]"
              >
                <Network className="h-3 w-3" />
                拓扑图
              </button>
            </div>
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
                  <span className="inline-flex items-center gap-1 font-medium text-[var(--tone-ok)]">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
                    {attentionCount} 进行中
                  </span>
                </>
              )}
              {enabledEngines.includes("orca") &&
                isWorkbenchActiveInMode("orca", settings) &&
                orcaRateLimits?.online &&
                orcaRateLimits.providers.some((p) => p.status === "ok") && (
                  <>
                    <span className="opacity-45">·</span>
                    <div className="hidden items-center gap-1.5 sm:inline-flex">
                      {orcaRateLimits.providers
                        .filter((p) => p.status === "ok" && (p.session || p.weekly))
                        .map((p) => {
                          const sPct = p.session ? Math.round(p.session.usedPercent) : null;
                          const wPct = p.weekly ? Math.round(p.weekly.usedPercent) : null;
                          const maxPct = Math.max(sPct ?? 0, wPct ?? 0);
                          const label =
                            p.provider === "antigravity"
                              ? "AGY"
                              : p.provider === "codex"
                              ? "Codex"
                              : p.provider;
                          const cls =
                            maxPct >= 95
                              ? "border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-300"
                              : maxPct >= 80
                              ? "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                              : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)]";
                          return (
                            <span
                              key={p.provider}
                              title={`${p.provider}${p.accountEmail ? ` (${p.accountEmail})` : ""} · 来自 Orca 实时配额`}
                              className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] leading-none ${cls}`}
                            >
                              <span className="font-sans font-medium">{label}</span>
                              {sPct !== null && <span>5h:{sPct}%</span>}
                              {wPct !== null && <span>周:{wPct}%</span>}
                            </span>
                          );
                        })}
                    </div>
                  </>
                )}
              {enabledEngines.includes("orca") &&
                orcaOverview &&
                !orcaOverview.online &&
                orcaOverview.fromCache &&
                (engineFilter === "orca" || orcaOverview.sessions.length > 0) && (
                  <>
                    <span className="opacity-45">·</span>
                    <span
                      title={orcaOverview.error || "Orca 当前离线，展示 ULTE 历史快照"}
                      className="inline-flex items-center gap-1 rounded-md border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400"
                    >
                      Orca 离线（ULTE 快照）
                    </span>
                  </>
                )}
              {lastPulseAt && (
                <>
                  <span className="hidden opacity-45 sm:inline">·</span>
                  <button
                    type="button"
                    onClick={() => void refreshAll()}
                    title="立即刷新五引擎会话"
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
            <div className="relative">
              <Filter className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                data-search-input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={body.onKeyDown}
                className="h-7 w-48 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] pr-7 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-[width,border-color] duration-150 focus:w-64 focus:border-[var(--accent)] focus:outline-none sm:w-56"
                placeholder="筛选当前会话（含已归档）…"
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
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--tone-warn-border)] hover:bg-[var(--tone-warn-soft)] hover:text-[var(--tone-warn)] disabled:opacity-50"
            >
              <Archive className="h-3.5 w-3.5" />
              <span>归档超期 ({days}天)</span>
            </button>

            <button
              type="button"
              onClick={onMaintenance}
              title="引擎工具：Worktree 清理、外部会话迁移、Claude 回收站与全文索引重建"
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span>引擎工具</span>
            </button>
          </div>
        </div>

        {/* Row 2: 4-State Tabs + Engine Chips + Project Select + Grouping */}
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {displayMode === "list" && (
            <div className="flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs font-medium">
              {(
                [
                  ["all", "全部", allCount],
                  ["attention", "进行中", attentionCount],
                  ["desktop", "活跃", desktopCount],
                  ["archived", "已归档", archivedCount],
                  ["favorites", "已收藏", favoritesCount],
                ] as const
              ).map(([v, label, cnt]) => {
                const active = view === v;
                return (
                  <button
                    key={v}
                    type="button"
                    data-testid={`sessions-view-${v}`}
                    aria-pressed={active}
                    onClick={() => setView(v)}
                    className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-0.5 transition ${
                      active
                        ? "bg-[var(--surface-panel)] text-[var(--accent)] shadow-2xs"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {v === "favorites" && (
                      <Star
                        className={`h-3 w-3 ${
                          active || cnt > 0 ? "fill-amber-500 text-amber-500" : ""
                        }`}
                      />
                    )}
                    <span>{label}</span>
                    <span className="font-mono text-[11px] opacity-65">
                      {cnt}
                    </span>
                  </button>
                );
              })}
            </div>
            )}

            <div className="flex flex-wrap items-center gap-1">
              {(["all" as const, ...enabledEngines]).map((e) => {
                const active = engineFilter === e;
                const isHistoryHost =
                  e !== "all" && !isWorkbenchActiveInMode(e, settings);
                return (
                  <button
                    key={e}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setEngineFilter(e)}
                    title={
                      isHistoryHost
                        ? "当前处于单主力模式，点击可随时查看该工作台的历史会话并接力"
                        : undefined
                    }
                    className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                      active
                        ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                        : isHistoryHost
                        ? "text-[var(--text-muted)]/75 hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                        : "text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {e !== "all" && (
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${ENGINE_DOT_CLASS[e]} ${
                          isHistoryHost ? "opacity-55" : ""
                        }`}
                      />
                    )}
                    {e === "all"
                      ? "全部引擎"
                      : e === "claude"
                      ? "Claude"
                      : e === "codex"
                      ? "Codex"
                      : isHistoryHost
                      ? `${e.toUpperCase()}·历史`
                      : e.toUpperCase()}
                  </button>
                );
              })}
            </div>

            <InlineSelectPopover<string>
              ariaLabel="按项目筛选会话"
              title="按项目筛选会话"
              value={project ? normalizeWinPathKey(project.projectPath) : "all"}
              onChange={(val) => {
                if (val === "all") {
                  setProject(null);
                  return;
                }
                const opt = projectFilterOptions.find((o) => o.key === val);
                if (opt) {
                  setProject({
                    projectPath: opt.projectPath,
                    projectName: opt.projectName,
                    nonce: Date.now(),
                  });
                }
              }}
              align="left"
              menuWidth={224}
              maxHeight={288}
              showChevron
              options={[
                { value: "all", label: `全部项目 (${projectFilterOptions.length})` },
                ...projectFilterOptions.map((opt) => ({
                  value: opt.key,
                  label: `${opt.projectName} (${opt.count})`,
                })),
              ]}
              triggerClassName={`group/select inline-flex h-6 max-w-[180px] cursor-pointer items-center justify-between gap-1.5 rounded-lg border px-2 text-[11px] font-medium transition focus:border-[var(--accent)] focus:outline-none ${
                project
                  ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              }`}
            />
          </div>

          {displayMode === "list" && (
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
          )}
        </div>
      </header>

      {search.error && (
        <div className="border-b border-amber-500/20 bg-amber-500/8 px-5 py-1.5 text-[11.5px] text-amber-700 dark:text-amber-300">
          T3 检索暂不可用 · {search.error}
        </div>
      )}
      <SearchHint body={body} truncated={search.truncated} />

      {otherStatusMatches > 0 && (
        <div className="flex items-center justify-between border-b border-[var(--accent-border)] bg-[var(--accent-soft)]/55 px-5 py-1.5 text-[11.5px] text-[var(--text-secondary)]">
          <span>
            其他状态中另有 <strong className="font-mono text-[var(--accent)]">{otherStatusMatches}</strong> 条匹配结果
          </span>
          <button
            type="button"
            onClick={() => setView("all")}
            className="font-medium text-[var(--accent)] hover:underline"
          >
            切到「全部」查看 →
          </button>
        </div>
      )}

      {view === "favorites" && bookmarkTags.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)]/70 px-5 py-2 text-[11px]">
          <span className="inline-flex items-center gap-1 text-[var(--text-muted)]">
            <Tag className="h-3 w-3" />
            标签筛选：
          </span>
          <button
            type="button"
            onClick={() => setFavTagFilter(null)}
            className={`rounded-md border px-2 py-0.5 font-medium transition ${
              favTagFilter === null
                ? "border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-300"
                : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            全部 ({favoritesCount})
          </button>
          {bookmarkTags.map(({ tag, count }) => (
            <button
              key={tag}
              type="button"
              onClick={() => setFavTagFilter((cur) => (cur === tag ? null : tag))}
              className={`rounded-md border px-2 py-0.5 font-medium transition ${
                favTagFilter === tag
                  ? "border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-300"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              #{tag} ({count})
            </button>
          ))}
        </div>
      )}

      <div className="min-w-0 min-h-0 flex-1 overflow-auto overscroll-contain px-[var(--space-page-x)] py-[var(--space-page-y)] pb-24">
        {search.searching || loading ? (
          <div className="flex items-center justify-center gap-2 py-12 text-[var(--text-muted)]">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>正在加载五引擎会话…</span>
          </div>
        ) : view === "favorites" ? (
          filteredBookmarks.length === 0 ? (
            <div className="py-16 text-center text-[var(--text-muted)]">
              <Star className="mx-auto mb-2.5 h-7 w-7 opacity-40" />
              <p className="text-sm font-medium text-[var(--text-primary)]">
                {query || favTagFilter
                  ? "当前筛选条件下没有匹配的收藏会话"
                  : "还没有收藏任何会话"}
              </p>
              <p className="mt-1 text-xs">
                {query || favTagFilter
                  ? "可清空关键词或标签筛选查看全部收藏"
                  : "在任意会话右侧点 ★ 即可一键加入本地收藏，支持备注、标签、跨归档常驻与断链快照防丢失"}
              </p>
            </div>
          ) : (
            <div className="pm-card divide-y divide-[var(--border-hairline)]/70 overflow-hidden rounded-xl border border-[var(--border-hairline)]">
              {filteredBookmarks.map((bm) => {
                const liveItem =
                  sessionByBookmarkKey.get(bm.entityKey) ??
                  (bm.engine && bm.rawId
                    ? sessionByBookmarkKey.get(sessionBookmarkKey(bm.engine, bm.rawId))
                    : undefined);
                if (liveItem) {
                  return renderRow(liveItem);
                }
                const eng = (bm.engine || "claude") as AiEngine;
                return (
                  <div
                    key={bm.id}
                    data-testid={`offline-bookmark-${bm.entityKey}`}
                    className="bg-[var(--surface-panel)] px-4 py-[var(--row-py)] transition-colors hover:bg-[var(--row-hover)]"
                  >
                    <div className="flex items-start gap-3 sm:items-center">
                      <span
                        className={`inline-flex w-16 shrink-0 items-center justify-center gap-1.5 rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${ENGINE_NEUTRAL_PILL_CLASS}`}
                      >
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${ENGINE_DOT_CLASS[eng]}`}
                        />
                        {engineShortTag(eng)}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="inline-flex items-center rounded-md border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[11px] leading-none font-medium text-[var(--text-muted)]">
                            原会话已离线
                          </span>
                          {bm.projectName && (
                            <span className="rounded-md bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[11px] leading-none font-medium text-[var(--text-secondary)]">
                              {bm.projectName}
                            </span>
                          )}
                          <span className="ml-auto font-mono text-[11px] text-[var(--text-muted)]">
                            收藏于 {bm.createdAt.slice(0, 10)}
                          </span>
                        </div>
                        <div className="mt-1 truncate text-[13px] font-semibold text-[var(--text-primary)]">
                          {bm.titleSnapshot}
                        </div>
                        {bm.subtitleSnapshot && (
                          <p className="mt-0.5 truncate text-xs text-[var(--text-secondary)]">
                            {bm.subtitleSnapshot}
                          </p>
                        )}
                        {(bm.note || bm.tags.length > 0) && (
                          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                            {bm.tags.map((tag) => (
                              <button
                                key={tag}
                                type="button"
                                onClick={() => setFavTagFilter(tag)}
                                className="inline-flex items-center gap-0.5 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[11px] leading-none font-medium text-[var(--text-secondary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                              >
                                #{tag}
                              </button>
                            ))}
                            {bm.note && (
                              <button
                                type="button"
                                onClick={() => setEditingBookmark(bm)}
                                className="inline-flex max-w-full items-center gap-1 truncate rounded-md bg-[var(--surface-subtle)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--accent)]"
                              >
                                <StickyNote className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                                <span className="truncate">{bm.note}</span>
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                      <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            const text = [
                              bm.titleSnapshot,
                              bm.note ? `备注: ${bm.note}` : "",
                              bm.subtitleSnapshot ? `摘要: ${bm.subtitleSnapshot}` : "",
                              bm.tags.length > 0 ? `标签: ${bm.tags.map((t) => `#${t}`).join(" ")}` : "",
                            ]
                              .filter(Boolean)
                              .join("\n");
                            void copyTextToClipboard(text).then(() =>
                              onToast("已复制收藏快照摘要", "success")
                            );
                          }}
                          title="复制标题、备注与摘要快照"
                          className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                        >
                          <Copy className="h-3 w-3" />
                          复制快照
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingBookmark(bm)}
                          title="编辑收藏备注与标签"
                          className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                        >
                          <StickyNote className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              await api.removeBookmark(bm.entityKind, bm.entityKey);
                              setLocalBookmarks((prev) => prev.filter((x) => x.id !== bm.id));
                              onBookmarksChanged?.();
                              onToast("已移除该离线收藏", "info");
                            } catch (err) {
                              onToast(`移除失败: ${String(err)}`, "error");
                            }
                          }}
                          title="取消收藏"
                          className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-amber-500/40 bg-amber-500/12 text-amber-500 hover:bg-rose-500/12 hover:text-rose-500"
                        >
                          <Star className="h-3.5 w-3.5 fill-current" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : (
          <>
            <div className="space-y-3">
              {groups.map((g) => (
                <section
                  key={g.id}
                  className="pm-card overflow-hidden rounded-xl border border-[var(--border-hairline)]"
                >
                  {grouped && (
                    <div className="flex items-center gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-subtle)]/70 px-4 py-1.5 text-xs font-semibold text-[var(--text-primary)]">
                      <FolderKanban className="h-3.5 w-3.5 text-[var(--accent)]" />
                      <span>{g.title}</span>
                      <span className="font-mono text-[11px] font-normal text-[var(--text-muted)]">
                        {g.items.length}
                      </span>
                    </div>
                  )}
                  <div className="divide-y divide-[var(--border-hairline)]/70">
                    {g.items.map((s) => renderRow(byId.get(s.id)!))}
                  </div>
                </section>
              ))}
            </div>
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
                  ? "当前标签下没有匹配的会话"
                  : view === "all"
                  ? "暂无五引擎会话记录"
                  : view === "attention"
                  ? "当前没有待处理或运行中的会话"
                  : view === "archived"
                  ? "还没有已归档的会话"
                  : "当前没有活跃会话，可切换到「全部」或「已归档」查看历史会话"}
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
      </>
      )}
      </div>
      </SessionSplit>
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
      <BookmarkEditorModal
        bookmark={editingBookmark}
        onClose={() => setEditingBookmark(null)}
        onSaved={(updated) => {
          setLocalBookmarks((prev) => [
            updated,
            ...prev.filter((b) => b.entityKey !== updated.entityKey),
          ]);
          onBookmarksChanged?.();
        }}
        onRemoved={(removed) => {
          setLocalBookmarks((prev) => prev.filter((b) => b.id !== removed.id));
          onBookmarksChanged?.();
        }}
        onToast={onToast}
      />
      {renameTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs"
          onClick={() => setRenameTarget(null)}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleSubmitRename();
            }}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4 shadow-2xl"
          >
            <div className="mb-2.5 text-sm font-semibold text-[var(--text-primary)]">
              重命名 T3 会话
            </div>
            <input
              type="text"
              autoFocus
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            />
            <div className="mt-3 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRenameTarget(null)}
                className="rounded-lg border border-[var(--border-hairline)] px-3 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={!renameDraft.trim()}
                className="pm-btn-primary rounded-lg px-3 py-1 text-xs font-medium disabled:opacity-45"
              >
                保存
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
