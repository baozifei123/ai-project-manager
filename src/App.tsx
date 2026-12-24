import {
  ARCHIVE_CHANGED_EVENT,
  isArchived,
  runArchive,
  staleDays,
  undoRequest,
  type SessionView,
} from "./lib/archive";
import { getProjectStealthStats } from "./lib/stealthUtils";
import {
  buildProjectBookmarkIndex,
  buildProjectBookmarkInput,
} from "./lib/bookmarks";
import { listen } from "@tauri-apps/api/event";
import { X } from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import { McpMonitorBanner } from "./components/ai-config/McpMonitorBanner";
import { PageViewSkeleton } from "./components/Skeletons";
import { TitleBar } from "./components/TitleBar";
import {
  canGoBack,
  canGoForward,
  createNavHistory,
  pushNavEntry,
  stepNavBack,
  stepNavForward,
} from "./lib/navHistory";
import { applyDocumentTheme } from "./lib/themeSync";
import { findLatestUndoToast } from "./lib/undoManager";
import { ConfirmModal, type ConfirmState } from "./components/ConfirmModal";
import { OverviewPage } from "./components/OverviewPage";
import { PageErrorBoundary } from "./components/PageErrorBoundary";
import { QuickCaptureModal } from "./components/QuickCaptureModal";
import {
  CrossEngineRelayModal,
  type CrossEngineRelayTarget,
} from "./components/CrossEngineRelayModal";
import {
  SessionToProgressModal,
  type SessionProgressTarget,
} from "./components/SessionToProgressModal";
import { StaleArchivePreviewModal } from "./components/StaleArchivePreviewModal";
import type { SessionsProjectFilter } from "./components/SessionsCenterPage";
import type { DetailTab } from "./components/ProjectDetailPage";
import { Sidebar, type NavTab } from "./components/Sidebar";
import {
  engineDisplayName,
  getEnabledEngines,
  launchEngineInit,
  launchEngineWithPrompt,
  resolveEffectiveEngine,
} from "./lib/aiEngine";
import { installGlobalContextMenuGuard } from "./lib/contextMenuGuard";
import { clearAllPageCaches, invalidateT3OverviewCache } from "./lib/pageCache";
import { buildEnrichedPromptBundle } from "./lib/promptBundle";
import {
  hasReversibleSessionChanges,
  hasSessionSyncChanges,
  stageSessionLinkageTarget,
  undoSessionLinkageSync,
} from "./lib/sessionLinkage";

const SessionsCenterPage = lazy(() =>
  import("./components/SessionsCenterPage").then((m) => ({
    default: m.SessionsCenterPage,
  }))
);
const BatchImportModal = lazy(() =>
  import("./components/BatchImportModal").then((m) => ({
    default: m.BatchImportModal,
  }))
);
const ChangePoolPage = lazy(() =>
  import("./components/ChangePoolPage").then((m) => ({
    default: m.ChangePoolPage,
  }))
);
const CommandPalette = lazy(() =>
  import("./components/CommandPalette").then((m) => ({
    default: m.CommandPalette,
  }))
);
const NewProjectModal = lazy(() =>
  import("./components/NewProjectModal").then((m) => ({
    default: m.NewProjectModal,
  }))
);
const ProjectDetailPage = lazy(() =>
  import("./components/ProjectDetailPage").then((m) => ({
    default: m.ProjectDetailPage,
  }))
);
const ProjectMissionBlade = lazy(() =>
  import("./components/ProjectMissionBlade").then((m) => ({
    default: m.ProjectMissionBlade,
  }))
);
const ReportPage = lazy(() =>
  import("./components/ReportPage").then((m) => ({ default: m.ReportPage }))
);
const SettingsPage = lazy(() =>
  import("./components/SettingsPage").then((m) => ({ default: m.SettingsPage }))
);
const ShortcutHelpModal = lazy(() =>
  import("./components/ShortcutHelpModal").then((m) => ({
    default: m.ShortcutHelpModal,
  }))
);
const AiAssetsPage = lazy(() =>
  import("./components/AiAssetsPage").then((m) => ({
    default: m.AiAssetsPage,
  }))
);
import { normalizeWinPathKey } from "./lib/stealthUtils";
import { computeCrossEngineAlertSummary } from "./lib/unifiedRadar";
import {
  STAGE_META,
  projectTitle,
  type ActionJobEvent,
  type AgentStealthOverview,
  type AiEngine,
  type AiUpdateRadarReport,
  type AppSettings,
  type AutoDiscoveredProject,
  type BookmarkRecord,
  type ChangeKind,
  type GlobalDigestReport,
  type JobRecord,
  type LifecycleStage,
  type Priority,
  type ProjectView,
  type SpotlightShortcutStatus,
  type StealthActionReport,
  type T3Overview,
  type T3ProjectActivitySummary,
  type UnmanagedT3ProjectCandidate,
  type VisualPreset,
} from "./types";

interface ToastAction {
  label: string;
  onClick: () => void;
}

interface ToastMsg {
  id: number;
  text: string;
  tone: "info" | "success" | "error";
  action?: ToastAction;
  ttlMs: number;
}

const DEFAULT_SETTINGS: AppSettings = {
  editorCommand: 'code "{path}"',
  terminalCommand: 'wt.exe -d "{path}"',
  theme: "system",
  staleThresholdMinutes: 10,
  closeToTray: true,
  launchAtLogin: false,
  releaseKeepVersions: 3,
  stealthShortcutEnabled: true,
  visualPreset: "neutral",
  autoSyncStageToSessions: false,
  autoDiscoverProjects: true,
  autoImportT3Projects: false,
  promptProgressOnSessionClose: true,
  codexDefaultModel: "",
  codexDefaultSandbox: "",
  codexDefaultApproval: "",
};

export function App() {
  const [activeTab, setActiveTab] = useState<NavTab>("overview");
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(
    null
  );
  const [navHistory, setNavHistory] = useState(() =>
    createNavHistory({ tab: "overview", projectId: null })
  );
  const navSteppingRef = useRef(false);
  const [inspectedProjectId, setInspectedProjectId] = useState<string | null>(
    null
  );
  const [focusT3ThreadId, setFocusT3ThreadId] = useState<string | null>(null);
  const [sessionsProjectFilter, setSessionsProjectFilter] =
    useState<SessionsProjectFilter | null>(null);
  const [sessionsInitialView, setSessionsInitialView] =
    useState<SessionView | null>(null);
  const [sessionsInitialSearch, setSessionsInitialSearch] =
    useState<string | null>(null);
  const [sessionBookmarks, setSessionBookmarks] = useState<BookmarkRecord[]>([]);
  const [projectBookmarks, setProjectBookmarks] = useState<BookmarkRecord[]>([]);
  const starredProjectIds = useMemo(
    () => buildProjectBookmarkIndex(projectBookmarks),
    [projectBookmarks]
  );
  const [detailInitialTab, setDetailInitialTab] = useState<DetailTab | null>(null);
  const [detailInitialTabNonce, setDetailInitialTabNonce] = useState(0);
  const [assetsAutoCheckNonce, setAssetsAutoCheckNonce] = useState(0);
  const [openMcp, setOpenMcp] = useState(false);
  const [openCli, setOpenCli] = useState(false);
  const [cliBadgeStats, setCliBadgeStats] = useState<{
    boundCount: number;
    alertCount: number;
  }>({ boundCount: 0, alertCount: 0 });
  const [cachedUpdateRadar, setCachedUpdateRadar] =
    useState<AiUpdateRadarReport | null>(null);
  const [globalDigest, setGlobalDigest] = useState<GlobalDigestReport | null>(null);
  const [spotlightStatus, setSpotlightStatus] =
    useState<SpotlightShortcutStatus | null>(null);

  // Load 24h local SQLite update radar cache once on startup (zero network calls)
  useEffect(() => {
    let active = true;
    api
      .getCachedAiUpdateRadar()
      .then((rep) => {
        if (active && rep) setCachedUpdateRadar(rep);
      })
      .catch(() => {});
    api
      .getSpotlightShortcutStatus()
      .then((st) => {
        if (active) setSpotlightStatus(st);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  const [projects, setProjects] = useState<ProjectView[]>([]);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [scanning, setScanning] = useState(false);
  const [lastScannedAt, setLastScannedAt] = useState<string | null>(null);
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const [tmpWarnStats, setTmpWarnStats] = useState<{
    totalBytes: number;
    cleanableDirCount: number;
    skippedLiveCount: number;
  } | null>(null);
  const [tmpCleaning, setTmpCleaning] = useState(false);

  // Global desktop right-click guard: suppress WebView2 browser menu on blank/non-editable areas
  // while preserving native copy/paste inside text inputs, selections, and Shift+RightClick escape hatch.
  useEffect(() => installGlobalContextMenuGuard(), []);

  // Quietly inspect stopped jobs' tmp/ cache after startup; gently warn only when >= 2 GiB and not snoozed
  useEffect(() => {
    const TWO_GIB = 2 * 1024 * 1024 * 1024;
    const SNOOZE_KEY = "ai-pm-tmp-alert-snooze-until-v1";
    const timer = window.setTimeout(() => {
      try {
        const until = Number(window.localStorage.getItem(SNOOZE_KEY) ?? "0");
        if (until > Date.now()) return;
      } catch {}
      api
        .inspectJobsTmpCache()
        .then((stats) => {
          if (stats.totalBytes >= TWO_GIB && stats.cleanableDirCount > 0) {
            setTmpWarnStats(stats);
          }
        })
        .catch(() => {});
    }, 4500);
    return () => window.clearTimeout(timer);
  }, []);
  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [toasts, setToasts] = useState<ToastMsg[]>([]);
  const toastsRef = useRef<ToastMsg[]>([]);
  toastsRef.current = toasts;
  const toastTimersRef = useRef<Map<number, number>>(new Map());
  const [bladeWidth, setBladeWidth] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem("ai-pm-blade-width-v1") ?? "0");
      if (Number.isFinite(saved) && saved >= 340 && saved <= 520) {
        return Math.round(saved);
      }
    } catch {}
    return 380;
  });
  const [resizingBlade, setResizingBlade] = useState(false);

  const refreshBookmarks = useCallback(async () => {
    try {
      const list = await api.listBookmarks();
      setSessionBookmarks(list.filter((bm) => bm.entityKind === "session"));
      setProjectBookmarks(list.filter((bm) => bm.entityKind === "project"));
    } catch {
      // Non-fatal
    }
  }, []);

  useEffect(() => {
    void refreshBookmarks();
    const unlisten = listen("bookmarks-changed", () => {
      void refreshBookmarks();
    }).catch(() => undefined);
    return () => {
      void unlisten.then((stop) => stop?.());
    };
  }, [refreshBookmarks]);

  const handleOpenFavoritesTab = useCallback(() => {
    setSelectedProjectId(null);
    setSessionsProjectFilter(null);
    setSessionsInitialSearch(null);
    setSessionsInitialView("favorites");
    setActiveTab("sessions");
  }, []);

  const handleOpenBookmarkedSession = useCallback((bm: BookmarkRecord) => {
    setSelectedProjectId(null);
    setSessionsProjectFilter(null);
    setSessionsInitialView("favorites");
    if (bm.engine === "t3" && bm.rawId) {
      setFocusT3ThreadId(bm.rawId);
      setSessionsInitialSearch(null);
    } else {
      setSessionsInitialSearch(bm.rawId || bm.titleSnapshot);
    }
    setActiveTab("sessions");
  }, []);

  const startBladeResize = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = bladeWidth;
      setResizingBlade(true);
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";
      let latestW = startW;

      const onMove = (ev: MouseEvent) => {
        latestW = Math.min(520, Math.max(340, Math.round(startW - (ev.clientX - startX))));
        setBladeWidth(latestW);
      };
      const onUp = () => {
        setResizingBlade(false);
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        try {
          window.localStorage.setItem("ai-pm-blade-width-v1", String(latestW));
        } catch {}
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [bladeWidth]
  );
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [stealthOverview, setStealthOverview] =
    useState<AgentStealthOverview | null>(null);
  const [stealthLoading, setStealthLoading] = useState(false);
  const [t3ActivityMap, setT3ActivityMap] = useState<
    Record<string, T3ProjectActivitySummary>
  >({});
  const [t3Overview, setT3Overview] = useState<T3Overview | null>(null);
  const [unmanagedT3Projects, setUnmanagedT3Projects] = useState<
    UnmanagedT3ProjectCandidate[]
  >([]);
  const [dismissedT3Keys, setDismissedT3Keys] = useState<Set<string>>(() => {
    try {
      const raw = window.localStorage.getItem("ai-pm-dismissed-t3-projects-v1");
      if (!raw) return new Set();
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return new Set(parsed.filter((s): s is string => typeof s === "string" && s.length > 0));
      }
      return new Set();
    } catch {
      return new Set();
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem(
        "ai-pm-dismissed-t3-projects-v1",
        JSON.stringify(Array.from(dismissedT3Keys))
      );
    } catch {
      // ignore storage quota errors
    }
  }, [dismissedT3Keys]);
  const settingsRef = useRef<AppSettings>(settings);
  settingsRef.current = settings;
  const pullingT3StateRef = useRef(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [staleArchiveModal, setStaleArchiveModal] = useState<{
    open: boolean;
    sessionsOnly: boolean;
  }>({ open: false, sessionsOnly: true });
  const [quickCaptureOpen, setQuickCaptureOpen] = useState(false);
  const [quickCaptureProjectId, setQuickCaptureProjectId] = useState<
    string | null
  >(null);
  const [sessionProgressTarget, setSessionProgressTarget] =
    useState<SessionProgressTarget | null>(null);
  const [relayTarget, setRelayTarget] = useState<CrossEngineRelayTarget | null>(
    null
  );
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [batchImportOpen, setBatchImportOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try {
      return window.localStorage.getItem("ai-pm-sidebar-collapsed") === "1";
    } catch {
      return false;
    }
  });

  const lastScanTimeRef = useRef<number>(0);
  const scanningRef = useRef<boolean>(false);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        "ai-pm-sidebar-collapsed",
        sidebarCollapsed ? "1" : "0"
      );
    } catch {
      // ignore storage quota errors
    }
  }, [sidebarCollapsed]);


  const dismissToast = useCallback((id: number) => {
    const timer = toastTimersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const scheduleToastDismiss = useCallback((id: number, delayMs: number) => {
    const existing = toastTimersRef.current.get(id);
    if (existing !== undefined) {
      window.clearTimeout(existing);
    }
    const timer = window.setTimeout(() => {
      toastTimersRef.current.delete(id);
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, delayMs);
    toastTimersRef.current.set(id, timer);
  }, []);

  const pauseToastTimer = useCallback((id: number) => {
    const existing = toastTimersRef.current.get(id);
    if (existing !== undefined) {
      window.clearTimeout(existing);
      toastTimersRef.current.delete(id);
    }
  }, []);

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      timers.forEach((timer) => window.clearTimeout(timer));
      timers.clear();
    };
  }, []);

  const pushToast = useCallback(
    (
      text: string,
      tone: "info" | "success" | "error" = "info",
      action?: ToastAction
    ) => {
      const id = Date.now() + Math.random();
      const ttlMs = tone === "error" ? 7000 : action ? 5500 : 3600;
      setToasts((prev) => {
        const dropped = prev.slice(0, Math.max(0, prev.length - 2));
        for (const item of dropped) {
          const t = toastTimersRef.current.get(item.id);
          if (t !== undefined) {
            window.clearTimeout(t);
            toastTimersRef.current.delete(item.id);
          }
        }
        return [...prev.slice(-2), { id, text, tone, action, ttlMs }];
      });
      scheduleToastDismiss(id, ttlMs);
    },
    [scheduleToastDismiss]
  );

  const scanAll = useCallback(
    async (silent = false) => {
      if (scanningRef.current) return;
      scanningRef.current = true;
      setScanning(true);
      try {
        const list = await api.scanAllProjects();
        setProjects(list);
        const now = new Date().toISOString();
        setLastScannedAt(now);
        lastScanTimeRef.current = Date.now();
      } catch (err) {
        if (!silent) {
          pushToast(`扫描项目失败: ${String(err)}`, "error");
        }
      } finally {
        scanningRef.current = false;
        setScanning(false);
      }
    },
    [pushToast]
  );

  const syncFastSnapshot = useCallback(async () => {
    try {
      const list = await api.listProjectsFast();
      if (list.length > 0) {
        setProjects(list);
      }
    } catch {
      // Fallback to full scan if fast snapshot is unavailable
    }
  }, []);

  const refreshSingleProject = useCallback(async (projectId: string) => {
    try {
      const updated = await api.refreshProjectView(projectId);
      setProjects((prev) =>
        prev.some((p) => p.id === projectId)
          ? prev.map((p) => (p.id === projectId ? updated : p))
          : [updated, ...prev]
      );
    } catch {
      // ignore transient single-project refresh failure
    }
  }, []);

  const loadStealthOverview = useCallback(
    async (silent = false) => {
      if (!silent) setStealthLoading(true);
      try {
        const ov = await api.getAgentStealthOverview();
        setStealthOverview(ov);
      } catch (err) {
        if (!silent) {
          pushToast(`读取 Agent View 状态失败: ${String(err)}`, "error");
        }
      } finally {
        if (!silent) setStealthLoading(false);
      }
    },
    [pushToast]
  );

  const refreshT3LinkageState = useCallback(async () => {
    const curSettings = settingsRef.current;
    const enabled = getEnabledEngines(curSettings);
    if (!enabled.includes("t3")) {
      setT3ActivityMap({});
      setT3Overview(null);
      setUnmanagedT3Projects([]);
      return;
    }
    const home = curSettings.t3codeHomePath?.trim() || null;
    try {
      if (curSettings.autoSyncStageToSessions && !pullingT3StateRef.current) {
        pullingT3StateRef.current = true;
        try {
          const pullRep = await api.pullT3StateToProjects(home);
          if ((pullRep.aiPmUpdated ?? 0) > 0) {
            await syncFastSnapshot();
            setRefreshNonce((n) => n + 1);
            pushToast(pullRep.message, "info");
          }
        } catch {
          // ignore transient T3 SQLite errors during reverse pull
        } finally {
          pullingT3StateRef.current = false;
        }
      }
      const autoDiscoverOn = curSettings.autoDiscoverProjects ?? true;
      const [actMap, unmanaged, t3Ov] = await Promise.all([
        api.listT3ProjectActivityMap(home).catch(() => ({})),
        autoDiscoverOn
          ? Promise.resolve([])
          : api.listUnmanagedT3Projects(home).catch(() => []),
        api.getT3Overview(home).catch(() => null),
      ]);
      setT3ActivityMap(actMap);
      setT3Overview(t3Ov);
      if (autoDiscoverOn) {
        // Unified auto-discovery handles recent 4-engine sessions automatically;
        // suppress the persistent TitleBar T3 banner to keep the workspace clean.
        setUnmanagedT3Projects([]);
      } else {
        setUnmanagedT3Projects(
          unmanaged.filter((c) => !c.isUserHome && !c.managedParent)
        );
      }
    } catch {
      // ignore transient T3 SQLite errors
    }
  }, [pushToast, syncFastSnapshot]);

  // Initial load: instant SQLite snapshot first, then background full scan
  useEffect(() => {
    api
      .getSettings()
      .then((s) => {
        setSettings(s);
        settingsRef.current = s;
        void refreshT3LinkageState();
      })
      .catch(() => {});
    syncFastSnapshot();
    loadStealthOverview(true);
    scanAll(true);
  }, [scanAll, syncFastSnapshot, loadStealthOverview, refreshT3LinkageState]);

  // Auto silent refresh when returning to the app window:
  // Always refresh Agent Stealth / unread red-dots immediately on focus (no 15s throttle);
  // keep the 15s throttle only for heavier full project scans.
  const lastFocusRefreshRef = useRef<number>(0);
  const lastStealthFocusRef = useRef<number>(0);
  useEffect(() => {
    const triggerRefresh = () => {
      const now = Date.now();
      // Debounce back-to-back WebView2 visibilitychange + focus events within 500ms
      if (now - lastStealthFocusRef.current >= 500) {
        lastStealthFocusRef.current = now;
        loadStealthOverview(true);
      }
      if (now - lastFocusRefreshRef.current < 15_000) return;
      lastFocusRefreshRef.current = now;
      if (now - lastScanTimeRef.current > 15_000) {
        scanAll(true);
        setRefreshNonce((n) => n + 1);
      } else {
        syncFastSnapshot();
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") triggerRefresh();
    };
    window.addEventListener("focus", triggerRefresh);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", triggerRefresh);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [loadStealthOverview, scanAll, syncFastSnapshot]);

  // Keep project list, stealth overview, and T3 activity synced whenever any
  // view restores/archives a project or auto-promotes an archived project via session restore.
  useEffect(() => {
    const onArchiveChanged = () => {
      void syncFastSnapshot();
      void loadStealthOverview(true);
      void refreshT3LinkageState();
    };
    window.addEventListener(ARCHIVE_CHANGED_EVENT, onArchiveChanged);
    return () =>
      window.removeEventListener(ARCHIVE_CHANGED_EVENT, onArchiveChanged);
  }, [syncFastSnapshot, loadStealthOverview, refreshT3LinkageState]);

  // Low-frequency 45s safety fallback poll (real-time changes are pushed via OS notify watcher)
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        loadStealthOverview(true);
      }
    }, 45_000);
    return () => window.clearInterval(timer);
  }, [loadStealthOverview]);

  // Apply theme, visual preset & display density
  useEffect(
    () => applyDocumentTheme(settings),
    [settings.theme, settings.visualPreset, settings.uiDensity]
  );

  const archiveBusy = useRef(false);
  const archiveDays = staleDays(settings);
  useEffect(() => {
    if (!settings.autoArchiveIdleSessions) return;
    const run = async () => {
      if (archiveBusy.current) return;
      archiveBusy.current = true;
      try {
        const report = await api.applyArchiveAction({
          archive: true, staleDays: archiveDays, sessionsOnly: true,
        });
        if (report.sessions.length) {
          invalidateT3OverviewCache();
          const warning = report.errors[0] ? " · " + report.errors[0] : "";
          pushToast("已自动归档 " + report.sessions.length + " 条超期空闲会话" + warning,
            warning ? "info" : "success", {
              label: "撤销",
              onClick: () => void runArchive(undoRequest(report), pushToast, undefined, true),
            });
        } else if (report.errors.length) {
          pushToast("自动归档未完成：" + report.errors[0], "error");
        }
      } catch (err) {
        pushToast("自动归档失败：" + String(err), "error");
      } finally {
        archiveBusy.current = false;
      }
    };
    const initial = window.setTimeout(run, 5_000);
    const timer = window.setInterval(run, 10 * 60_000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, [settings.autoArchiveIdleSessions, archiveDays, pushToast]);

  const handleSelectTab = useCallback(
    (tab: NavTab) => {
      setActiveTab(tab);
      setSelectedProjectId(null);
      if (tab === "sessions") {
        loadStealthOverview(true);
      }
    },
    [loadStealthOverview]
  );

  // Sync navigation history whenever activeTab or selectedProjectId changes
  useEffect(() => {
    if (navSteppingRef.current) {
      navSteppingRef.current = false;
      return;
    }
    setNavHistory((prev) =>
      pushNavEntry(prev, { tab: activeTab, projectId: selectedProjectId })
    );
  }, [activeTab, selectedProjectId]);

  const handleNavBack = useCallback(() => {
    setNavHistory((prev) => {
      const { state, entry } = stepNavBack(prev);
      if (!entry) return prev;
      navSteppingRef.current = true;
      setActiveTab(entry.tab);
      setSelectedProjectId(entry.projectId);
      setDetailInitialTab(null);
      return state;
    });
  }, []);

  const handleNavForward = useCallback(() => {
    setNavHistory((prev) => {
      const { state, entry } = stepNavForward(prev);
      if (!entry) return prev;
      navSteppingRef.current = true;
      setActiveTab(entry.tab);
      setSelectedProjectId(entry.projectId);
      setDetailInitialTab(null);
      return state;
    });
  }, []);

  // Quietly refresh CLI toolbox sidebar badge (zero subprocesses, mtime + PATH check only)
  const refreshCliBadgeStats = useCallback(async () => {
    try {
      const ov = await api.getCliToolboxOverview(false);
      const alertCount = ov.projectClis.filter(
        (b) => b.status === "stale" || b.status === "missing"
      ).length;
      setCliBadgeStats({
        boundCount: ov.projectClis.length,
        alertCount,
      });
    } catch {
      // silent
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void refreshCliBadgeStats();
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [refreshCliBadgeStats]);

  // Global in-app shortcuts: Ctrl+K palette, Ctrl+B sidebar, Ctrl+1..5 tabs, / search
  useEffect(() => {
    const NAV_ORDER: NavTab[] = [
      "overview",
      "sessions",
      "report",
      "assets",
      "settings",
    ];
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      // Never move focus or navigate behind an open modal.
      if (document.querySelector('.fixed.inset-0, [role="dialog"][aria-modal="true"]')) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      const editing = Boolean(
        target?.isContentEditable || tag === "input" || tag === "textarea" || tag === "select"
      );
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if (mod && e.shiftKey && e.key.toLowerCase() === "n") {
        e.preventDefault();
        setQuickCaptureOpen(true);
        return;
      }
      if (mod && !e.shiftKey && !e.altKey && !editing && e.key.toLowerCase() === "z") {
        const undoToast = findLatestUndoToast(toastsRef.current);
        if (undoToast?.action) {
          e.preventDefault();
          const fn = undoToast.action.onClick;
          dismissToast(undoToast.id);
          fn();
          return;
        }
      }
      if (mod && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setSidebarCollapsed((v) => !v);
        return;
      }
      if (e.altKey && !mod && !e.shiftKey && !editing) {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          handleNavBack();
          return;
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          handleNavForward();
          return;
        }
      }
      if (mod && !e.altKey && !e.shiftKey && !editing && /^[1-5]$/.test(e.key)) {
        const idx = Number(e.key) - 1;
        const targetTab = NAV_ORDER[idx];
        if (targetTab) {
          e.preventDefault();
          handleSelectTab(targetTab);
        }
        return;
      }
      if (e.key === "?" && !mod && !e.altKey) {
        if (editing) return;
        e.preventDefault();
        setShortcutHelpOpen((v) => !v);
        return;
      }
      if (e.key === "/" && !mod && !e.altKey) {
        if (editing) return;
        const input = document.querySelector<HTMLInputElement>(
          "[data-search-input]"
        );
        if (input) {
          e.preventDefault();
          input.focus();
          input.select();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [dismissToast, handleNavBack, handleNavForward, handleSelectTab]);

  // Listen to tray menu "refresh", floating-ball "open-quick-capture", and "settings-changed" events
  useEffect(() => {
    let disposed = false;
    let unlistenRefresh: (() => void) | null = null;
    let unlistenCapture: (() => void) | null = null;
    let unlistenSettings: (() => void) | null = null;
    let unlistenOpenT3: (() => void) | null = null;
    let unlistenOpenProgress: (() => void) | null = null;
    let unlistenSpotlightStatus: (() => void) | null = null;
    let unlistenSpotlightAction: (() => void) | null = null;
    listen("tray-refresh", () => {
      scanAll(false);
      setRefreshNonce((n) => n + 1);
    }).then((fn) => {
      if (disposed) fn();
      else unlistenRefresh = fn;
    });
    listen("open-quick-capture", () => {
      setQuickCaptureOpen(true);
    }).then((fn) => {
      if (disposed) fn();
      else unlistenCapture = fn;
    });
    listen("settings-changed", () => {
      api
        .getSettings()
        .then((s) => setSettings(s))
        .catch(() => {});
    }).then((fn) => {
      if (disposed) fn();
      else unlistenSettings = fn;
    });
    listen<string>("floating-ball-open-t3-thread", (ev) => {
      const tid = typeof ev.payload === "string" ? ev.payload : "";
      if (tid) {
        setFocusT3ThreadId(tid);
      }
      setActiveTab("sessions");
      setSelectedProjectId(null);
    }).then((fn) => {
      if (disposed) fn();
      else unlistenOpenT3 = fn;
    });
    listen<SessionProgressTarget>("floating-ball-open-session-progress", (ev) => {
      if (!ev.payload || typeof ev.payload !== "object") return;
      const home = settingsRef.current.t3codeHomePath?.trim() || null;
      setSessionProgressTarget({
        ...ev.payload,
        t3HomeOverride:
          ev.payload.engine === "t3"
            ? ev.payload.t3HomeOverride ?? home
            : ev.payload.t3HomeOverride ?? null,
      });
    }).then((fn) => {
      if (disposed) fn();
      else unlistenOpenProgress = fn;
    });
    listen<SpotlightShortcutStatus>("spotlight-shortcut-status-changed", (ev) => {
      if (!disposed && ev.payload) {
        setSpotlightStatus(ev.payload);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlistenSpotlightStatus = fn;
    });
    listen<Record<string, unknown>>("spotlight-main-action", (ev) => {
      if (disposed || !ev.payload || typeof ev.payload !== "object") return;
      const p = ev.payload;
      const type = String(p.type ?? "");
      if (type === "open_project" && typeof p.projectId === "string") {
        setDetailInitialTab(null);
        setSelectedProjectId(p.projectId);
      } else if (
        type === "open_project_tab" &&
        typeof p.projectId === "string" &&
        typeof p.tab === "string"
      ) {
        setDetailInitialTab(p.tab as DetailTab);
        setDetailInitialTabNonce((n) => n + 1);
        setSelectedProjectId(p.projectId);
      } else if (type === "select_tab" && typeof p.tab === "string") {
        setSelectedProjectId(null);
        if (p.tab === "cli") {
          setOpenCli(true);
          setActiveTab("assets");
        } else {
          setActiveTab(p.tab as NavTab);
        }
      } else if (type === "open_t3_thread" && typeof p.threadId === "string") {
        setFocusT3ThreadId(p.threadId);
        setSelectedProjectId(null);
        setActiveTab("sessions");
      } else if (type === "refresh_all") {
        scanAll(false);
      } else if (type === "batch_import") {
        setBatchImportOpen(true);
      } else if (type === "cycle_preset") {
        const order: VisualPreset[] = ["neutral", "paper", "obsidian", "vanguard"];
        const cur = settingsRef.current.visualPreset ?? "neutral";
        const nextPreset = order[(order.indexOf(cur) + 1) % order.length];
        api
          .saveSettings({ ...settingsRef.current, visualPreset: nextPreset })
          .then((saved) => setSettings(saved))
          .catch(() => {});
      } else if (type === "toggle_floating_ball") {
        const nextEnabled = !(settingsRef.current.floatingBallEnabled ?? true);
        api
          .saveSettings({
            ...settingsRef.current,
            floatingBallEnabled: nextEnabled,
          })
          .then((saved) => setSettings(saved))
          .catch(() => {});
      } else if (type === "smart_hide") {
        setStaleArchiveModal({ open: true, sessionsOnly: true });
      } else if (type === "sync_sessions") {
        const home = settingsRef.current.t3codeHomePath?.trim() || null;
        api
          .syncAllProjectsToSessions(home)
          .then(() => {
            void scanAll(true);
          })
          .catch(() => {});
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlistenSpotlightAction = fn;
    });
    return () => {
      disposed = true;
      if (unlistenRefresh) unlistenRefresh();
      if (unlistenCapture) unlistenCapture();
      if (unlistenSettings) unlistenSettings();
      if (unlistenOpenT3) unlistenOpenT3();
      if (unlistenOpenProgress) unlistenOpenProgress();
      if (unlistenSpotlightStatus) unlistenSpotlightStatus();
      if (unlistenSpotlightAction) unlistenSpotlightAction();
    };
  }, [scanAll]);

  // Listen to tray / global shortcut stealth events
  useEffect(() => {
    let disposed = false;
    let unlistenChanged: (() => void) | null = null;
    let unlistenErr: (() => void) | null = null;
    listen<StealthActionReport | null>("agent-stealth-changed", (event) => {
      const rep = event.payload;
      loadStealthOverview(true);
      if (rep && typeof rep === "object" && typeof rep.message === "string" && rep.message) {
        pushToast(
          rep.message,
          Array.isArray(rep.failed) && rep.failed.length > 0 ? "error" : "success"
        );
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlistenChanged = fn;
    });
    listen<string>("agent-stealth-error", (event) => {
      pushToast(event.payload, "error");
    }).then((fn) => {
      if (disposed) fn();
      else unlistenErr = fn;
    });
    let unlistenT3: (() => void) | null = null;
    let t3Timer: number | null = null;
    const retry = () => void api.retryPendingArchives().catch(()=>{});
    retry();
    const retryTimer = window.setInterval(retry, 60000);
    listen("archive-changed", () => {
      window.dispatchEvent(new Event("codex-sessions-changed"));
      void syncFastSnapshot();
      setRefreshNonce(n=>n+1);
    }).then(fn=>{if(disposed)fn();else unlistenArchive=fn;});
    let unlistenArchive: (()=>void) | undefined;
    listen("t3-state-changed", () => {
      retry();
      invalidateT3OverviewCache();
      if (t3Timer !== null) window.clearTimeout(t3Timer);
      t3Timer = window.setTimeout(() => {
        void refreshT3LinkageState();
      }, 450);
    }).then((fn) => {
      if (disposed) fn();
      else unlistenT3 = fn;
    });
    let unlistenDb: (() => void) | null = null;
    let dbTimer: number | null = null;
    listen("db-external-changed", () => {
      if (dbTimer !== null) window.clearTimeout(dbTimer);
      dbTimer = window.setTimeout(() => {
        void syncFastSnapshot();
        setRefreshNonce((n) => n + 1);
      }, 450);
    }).then((fn) => {
      if (disposed) fn();
      else unlistenDb = fn;
    });
    let unlistenAutoDiscovered: (() => void) | null = null;
    listen<AutoDiscoveredProject[]>("projects-auto-discovered", (ev) => {
      const items = Array.isArray(ev.payload) ? ev.payload : [];
      if (items.length === 0) return;
      void syncFastSnapshot();
      setRefreshNonce((n) => n + 1);
      const preview = items
        .slice(0, 2)
        .map((p) => p.folderName)
        .join("、");
      const suffix = items.length > 2 ? ` 等 ${items.length} 个` : "";
      const idsToUndo = items.map((p) => p.id);
      pushToast(
        `已自动纳管 ${items.length} 个新项目（${preview}${suffix}）`,
        "success",
        {
          label: "撤销并忽略",
          onClick: () => {
            void (async () => {
              let removed = 0;
              for (const id of idsToUndo) {
                try {
                  await api.removeProjectFromManager(id);
                  removed += 1;
                } catch {
                  // ignore individual failure
                }
              }
              await syncFastSnapshot();
              setRefreshNonce((n) => n + 1);
              if (removed > 0) {
                pushToast(
                  `已撤销并永久忽略 ${removed} 个项目（可在设置 → 已忽略目录中恢复）`,
                  "info"
                );
              }
            })();
          },
        }
      );
    }).then((fn) => {
      if (disposed) fn();
      else unlistenAutoDiscovered = fn;
    });
    let unlistenDigest: (() => void) | null = null;
    listen<GlobalDigestReport>("global-digest-ready", (ev) => {
      if (ev.payload) {
        setGlobalDigest(ev.payload);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlistenDigest = fn;
    });
    return () => {
      disposed = true;
      if (t3Timer !== null) window.clearTimeout(t3Timer);
      if (dbTimer !== null) window.clearTimeout(dbTimer);
      if (unlistenChanged) unlistenChanged();
      if (unlistenErr) unlistenErr();
      if (unlistenT3) unlistenT3();
      window.clearInterval(retryTimer);
      unlistenArchive?.();
      if (unlistenDb) unlistenDb();
      if (unlistenAutoDiscovered) unlistenAutoDiscovered();
      if (unlistenDigest) unlistenDigest();
    };
  }, [pushToast, loadStealthOverview, refreshT3LinkageState, syncFastSnapshot]);

  // Listen to Rust background job events (codegraph init / index)
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    listen<ActionJobEvent>("action-job-event", (event) => {
      const ev = event.payload;
      setJobs((prev) => {
        const idx = prev.findIndex((j) => j.jobId === ev.jobId);
        if (idx === -1) {
          return [
            {
              jobId: ev.jobId,
              projectId: ev.projectId,
              projectName: ev.projectName,
              action: ev.action,
              status: ev.status,
              lines: ev.line ? [ev.line] : [],
              message: ev.message,
            },
            ...prev,
          ];
        }
        const next = [...prev];
        const cur = next[idx];
        next[idx] = {
          ...cur,
          status: ev.status,
          lines: ev.line ? [...cur.lines, ev.line].slice(-200) : cur.lines,
          message: ev.message ?? cur.message,
        };
        return next;
      });

      if (ev.status === "succeeded") {
        pushToast(`${ev.projectName}：${ev.action} 执行完成`, "success");
        scanAll(true);
        setRefreshNonce((n) => n + 1);
      } else if (ev.status === "failed") {
        pushToast(
          `${ev.projectName}：${ev.action} 失败（${ev.message ?? "请查看日志"}）`,
          "error"
        );
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });

    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [pushToast, scanAll]);

  const handleLinkageReport = useCallback(
    async (
      rep: Awaited<ReturnType<typeof api.syncProjectToSessions>>,
      home: string | null,
      silentIfNoop: boolean,
      undoToastText = "已撤销本次会话中心联动变更"
    ) => {
      const hasErrs = (rep.errors?.length ?? 0) > 0;
      if (hasSessionSyncChanges(rep)) {
        invalidateT3OverviewCache();
        await Promise.all([
          loadStealthOverview(true),
          refreshT3LinkageState(),
          (rep.aiPmUpdated ?? 0) > 0 ? syncFastSnapshot() : Promise.resolve(),
        ]);
        const undoAction = hasReversibleSessionChanges(rep)
          ? {
              label: "撤销",
              onClick: async () => {
                await undoSessionLinkageSync(rep, home);
                await Promise.all([
                  loadStealthOverview(true),
                  refreshT3LinkageState(),
                ]);
                pushToast(undoToastText, "info");
              },
            }
          : undefined;
        pushToast(rep.message, hasErrs ? "error" : "success", undoAction);
      } else if (hasErrs) {
        pushToast(rep.message, "error");
      } else if (!silentIfNoop) {
        pushToast(rep.message, "info");
      }
    },
    [loadStealthOverview, pushToast, refreshT3LinkageState, syncFastSnapshot]
  );

  const runProjectSessionLinkage = useCallback(
    async (
      projectId: string,
      silentIfNoop = false,
      restoreClaudeOnActive = false
    ) => {
      const home = settingsRef.current.t3codeHomePath?.trim() || null;
      try {
        const rep = await api.syncProjectToSessions(
          projectId,
          home,
          restoreClaudeOnActive
        );
        await handleLinkageReport(rep, home, silentIfNoop);
      } catch (err) {
        pushToast(`同步会话中心失败: ${String(err)}`, "error");
      }
    },
    [handleLinkageReport, pushToast]
  );

  const runBatchProjectsSessionLinkage = useCallback(
    async (
      projectIds: string[],
      opts: { stage?: LifecycleStage; isHidden?: boolean }
    ) => {
      if (!settingsRef.current.autoSyncStageToSessions || projectIds.length === 0) {
        return;
      }
      const home = settingsRef.current.t3codeHomePath?.trim() || null;
      const restoreClaude = opts.stage === "active" && !opts.isHidden;
      try {
        const rep = await api.syncProjectsBatchToSessions(
          projectIds,
          home,
          restoreClaude
        );
        await handleLinkageReport(
          rep,
          home,
          true,
          "已撤销本次批量会话中心联动变更"
        );
      } catch (err) {
        pushToast(`批量同步会话中心失败: ${String(err)}`, "error");
      }
    },
    [handleLinkageReport, pushToast]
  );


  const notifyStageLinkage = useCallback(
    (
      projectId: string,
      title: string,
      nextStage: LifecycleStage,
      prevStage: LifecycleStage | null,
      isHidden: boolean
    ) => {
      const linkTarget = stageSessionLinkageTarget(nextStage, isHidden);
      if (!linkTarget) return;
      const shouldRestoreClaude =
        nextStage === "active" &&
        !isHidden &&
        (prevStage === "archived" || prevStage === "standby");
      if (settingsRef.current.autoSyncStageToSessions) {
        void runProjectSessionLinkage(projectId, true, shouldRestoreClaude);
      } else if (
        linkTarget === "archive" ||
        prevStage === "archived" ||
        prevStage === "standby"
      ) {
        const verb =
          linkTarget === "archive"
            ? "同步归档 T3 / 隐身会话"
            : shouldRestoreClaude
            ? "恢复 T3 与 Claude 会话"
            : "恢复关联 T3 项目";
        pushToast(
          `已切换「${title}」阶段（如需自动联动可在设置中开启）`,
          "success",
          {
            label: verb,
            onClick: () =>
              void runProjectSessionLinkage(
                projectId,
                false,
                shouldRestoreClaude
              ),
          }
        );
      }
      // Non-blocking dirty Git reminder when shelving/archiving a project
      if (
        (nextStage === "standby" || nextStage === "archived") &&
        prevStage !== nextStage
      ) {
        const proj = projects.find((p) => p.id === projectId);
        if (
          proj &&
          !proj.isMissing &&
          proj.health.git.initialized &&
          proj.health.git.state === "dirty"
        ) {
          const count = Math.max(1, proj.health.git.dirtyCount);
          pushToast(
            `「${title}」仍有 ${count} 处未提交 Git 改动`,
            "info",
            {
              label: `暂存 ${count} 处改动`,
              onClick: () => {
                api
                  .gitStashPush(projectId, `搁置项目暂存 (${nextStage})`)
                  .then(([msg]) => {
                    void refreshSingleProject(projectId);
                    setRefreshNonce((n) => n + 1);
                    pushToast(msg || `已暂存「${title}」未提交改动`, "success");
                  })
                  .catch((e) => pushToast(`暂存失败: ${String(e)}`, "error"));
              },
            }
          );
        }
      }
    },
    [projects, pushToast, refreshSingleProject, runProjectSessionLinkage]
  );

  const handleQuickChangeStage = async (id: string, stage: LifecycleStage) => {
    const targetProj = projects.find((p) => p.id === id) ?? null;
    if (targetProj && (stage === "archived" || isArchived(targetProj))) {
      await runArchive(
        {
          archive: stage === "archived",
          projectIds: [id],
          restoreStage: stage === "archived" ? undefined : stage,
        },
        pushToast,
        () => void syncFastSnapshot()
      );
      return;
    }
    const prevStage: LifecycleStage | null = targetProj?.stage ?? null;
    setProjects((prev) =>
      prev.map((p) => (p.id === id ? { ...p, stage } : p))
    );
    try {
      const updated = await api.updateProject({ id, stage });
      setProjects((prev) => prev.map((p) => (p.id === id ? updated : p)));
      if (prevStage && prevStage !== stage) {
        const title = projectTitle(targetProj ?? updated);
        pushToast(`已将「${title}」移至${STAGE_META[stage].label}`, "success", {
          label: "撤销",
          onClick: async () => {
            try {
              const reverted = await api.updateProject({ id, stage: prevStage });
              setProjects((prev) => prev.map((p) => (p.id === id ? reverted : p)));
              pushToast(`已撤回「${title}」阶段更改`, "info");
            } catch (err) {
              pushToast(`撤销失败: ${String(err)}`, "error");
            }
          },
        });
      }
      notifyStageLinkage(
        id,
        projectTitle(targetProj ?? updated),
        stage,
        prevStage,
        Boolean(updated.isHidden)
      );
    } catch (err) {
      if (prevStage !== null) {
        setProjects((prev) =>
          prev.map((p) => (p.id === id ? { ...p, stage: prevStage } : p))
        );
      }
      pushToast(`切换阶段失败: ${String(err)}`, "error");
    }
  };

  const handleQuickChangePriority = async (id: string, priority: Priority) => {
    const prevPriority: Priority | null =
      projects.find((p) => p.id === id)?.priority ?? null;
    setProjects((prev) =>
      prev.map((p) => (p.id === id ? { ...p, priority } : p))
    );
    try {
      const updated = await api.updateProject({ id, priority });
      setProjects((prev) => prev.map((p) => (p.id === id ? updated : p)));
    } catch (err) {
      if (prevPriority !== null) {
        setProjects((prev) =>
          prev.map((p) => (p.id === id ? { ...p, priority: prevPriority } : p))
        );
      }
      pushToast(`切换优先级失败: ${String(err)}`, "error");
    }
  };

  const handleQuickChangeGroup = async (
    id: string,
    groupName: string | null
  ) => {
    const clean = groupName?.trim() ? groupName.trim() : null;
    const existing = projects.find((p) => p.id === id);
    const prevGroup = existing ? existing.groupName : undefined;
    setProjects((prev) =>
      prev.map((p) => (p.id === id ? { ...p, groupName: clean } : p))
    );
    try {
      const updated = await api.updateProject({
        id,
        groupName: clean ?? "",
      });
      setProjects((prev) => prev.map((p) => (p.id === id ? updated : p)));
    } catch (err) {
      if (prevGroup !== undefined) {
        setProjects((prev) =>
          prev.map((p) => (p.id === id ? { ...p, groupName: prevGroup } : p))
        );
      }
      pushToast(`更新分组失败: ${String(err)}`, "error");
    }
  };

  const handleTogglePin = async (p: ProjectView) => {
    const nextPinned = !p.isPinned;
    setProjects((prev) =>
      prev.map((item) =>
        item.id === p.id ? { ...item, isPinned: nextPinned } : item
      )
    );
    try {
      const updated = await api.updateProject({
        id: p.id,
        isPinned: nextPinned,
      });
      setProjects((prev) => prev.map((item) => (item.id === p.id ? updated : item)));
      pushToast(
        nextPinned ? `已置顶「${projectTitle(p)}」` : `已取消置顶「${projectTitle(p)}」`,
        "success",
        {
          label: "撤销",
          onClick: async () => {
            try {
              const reverted = await api.updateProject({
                id: p.id,
                isPinned: !nextPinned,
              });
              setProjects((prev) =>
                prev.map((item) => (item.id === p.id ? reverted : item))
              );
            } catch (err) {
              pushToast(`撤销失败: ${String(err)}`, "error");
            }
          },
        }
      );
      if (settingsRef.current.autoSyncStageToSessions) {
        void runProjectSessionLinkage(p.id, true, false);
      }
    } catch (err) {
      setProjects((prev) =>
        prev.map((item) =>
          item.id === p.id ? { ...item, isPinned: p.isPinned } : item
        )
      );
      pushToast(`切换置顶失败: ${String(err)}`, "error");
    }
  };

  const handleToggleStar = async (p: ProjectView) => {
    const wasStarred = starredProjectIds.has(p.id);
    const nextStarred = !wasStarred;
    const prevSnapshot = projectBookmarks;
    const nowIso = new Date().toISOString();
    const title = projectTitle(p);

    setProjectBookmarks((prev) =>
      nextStarred
        ? [
            {
              id: `optimistic:${p.id}`,
              entityKind: "project",
              entityKey: p.id,
              engine: null,
              rawId: p.id,
              titleSnapshot: title,
              subtitleSnapshot: p.currentFocus?.trim() || null,
              projectId: p.id,
              projectName: title,
              projectPath: p.path,
              sourceUpdatedAt: p.updatedAt || null,
              note: null,
              tags: [],
              createdAt: nowIso,
              updatedAt: nowIso,
            },
            ...prev.filter((bm) => bm.entityKey !== p.id),
          ]
        : prev.filter((bm) => bm.entityKey !== p.id)
    );

    try {
      if (nextStarred) {
        const saved = await api.upsertBookmark(buildProjectBookmarkInput(p));
        setProjectBookmarks((prev) => [
          saved,
          ...prev.filter((bm) => bm.entityKey !== p.id),
        ]);
      } else {
        await api.removeBookmark("project", p.id);
      }
      pushToast(
        nextStarred ? `已收藏「${title}」` : `已取消收藏「${title}」`,
        "success",
        {
          label: "撤销",
          onClick: async () => {
            try {
              if (nextStarred) {
                await api.removeBookmark("project", p.id);
              } else {
                await api.upsertBookmark(buildProjectBookmarkInput(p));
              }
              await refreshBookmarks();
            } catch (err) {
              pushToast(`撤销失败: ${String(err)}`, "error");
            }
          },
        }
      );
    } catch (err) {
      setProjectBookmarks(prevSnapshot);
      pushToast(`切换收藏失败: ${String(err)}`, "error");
    }
  };

  const handleBatchSetStar = async (targets: ProjectView[], starred: boolean) => {
    if (targets.length === 0) return;
    const results = await Promise.allSettled(
      targets.map((p) =>
        starred
          ? api.upsertBookmark(buildProjectBookmarkInput(p))
          : api.removeBookmark("project", p.id)
      )
    );
    const succeeded = results.filter((r) => r.status === "fulfilled").length;
    const failed = results.length - succeeded;
    await refreshBookmarks();
    if (failed > 0) {
      pushToast(
        `${starred ? "收藏" : "取消收藏"}完成 ${succeeded} 个，失败 ${failed} 个`,
        "error"
      );
    } else {
      pushToast(
        starred
          ? `已收藏 ${succeeded} 个项目`
          : `已取消收藏 ${succeeded} 个项目`,
        "success"
      );
    }
  };

  const handleCompleteNextChange = async (p: ProjectView) => {
    const next = p.nextChange;
    if (!next) return;
    const prevStatus = next.status;
    // Optimistically clear nextChange and decrement pending counters
    setProjects((prev) =>
      prev.map((item) => {
        if (item.id !== p.id) return item;
        return {
          ...item,
          nextChange: null,
          openChangeCount:
            prevStatus === "open"
              ? Math.max(0, item.openChangeCount - 1)
              : item.openChangeCount,
          inProgressChangeCount:
            prevStatus === "in_progress"
              ? Math.max(0, item.inProgressChangeCount - 1)
              : item.inProgressChangeCount,
          highPriorityCount:
            next.priority === "high"
              ? Math.max(0, item.highPriorityCount - 1)
              : item.highPriorityCount,
        };
      })
    );
    try {
      await api.updateChangeItem({ id: next.id, status: "done" });
      await refreshSingleProject(p.id);
      pushToast(`已完成「${next.title}」`, "success", {
        label: "撤销",
        onClick: async () => {
          try {
            await api.updateChangeItem({ id: next.id, status: prevStatus });
            await refreshSingleProject(p.id);
            pushToast(`已撤销完成「${next.title}」`, "info");
          } catch (err) {
            pushToast(`撤销失败: ${String(err)}`, "error");
          }
        },
      });
    } catch (err) {
      await refreshSingleProject(p.id);
      pushToast(`标记完成失败: ${String(err)}`, "error");
    }
  };

  const handleQuickAddChange = async (
    projectId: string,
    title: string,
    priority: Priority = "medium",
    kind: ChangeKind = "feature"
  ) => {
    const clean = title.trim();
    if (!clean) return;
    try {
      await api.createChangeItem({
        projectId,
        title: clean,
        kind,
        priority,
      });
      await refreshSingleProject(projectId);
      pushToast(`已新增待改项「${clean}」`, "success");
    } catch (err) {
      pushToast(`新增待改项失败: ${String(err)}`, "error");
    }
  };

  const handleQuickAddAndDispatch = async (
    projectId: string,
    title: string,
    priority: Priority = "medium",
    kind: ChangeKind = "feature"
  ) => {
    const clean = title.trim();
    if (!clean) return;
    try {
      const created = await api.createChangeItem({
        projectId,
        title: clean,
        kind,
        priority,
      });
      await api.updateChangeItem({ id: created.id, status: "in_progress" });
      const proj = projects.find((p) => p.id === projectId) ?? null;
      if (!proj) {
        await refreshSingleProject(projectId);
        pushToast(`已新增待改项「${clean}」`, "success");
        return;
      }
      const engine = resolveEffectiveEngine(proj, settingsRef.current);
      const prompt = await buildEnrichedPromptBundle(proj, [
        { ...created, status: "in_progress" },
      ]);
      await launchEngineWithPrompt(engine, proj.path, prompt, clean);
      await refreshSingleProject(projectId);
      setRefreshNonce((n) => n + 1);
      pushToast(
        engine === "t3"
          ? `已在 T3 Code 派发线程「${clean}」，并标为进行中`
          : `已带上「${clean}」直启 ${engineDisplayName(engine)}，并标为进行中`,
        "success",
        engine === "t3"
          ? {
              label: "打开 T3 查看",
              onClick: () => {
                api
                  .openT3Project(proj.path, projectTitle(proj))
                  .catch((e) => pushToast(String(e), "error"));
              },
            }
          : undefined
      );
    } catch (err) {
      pushToast(`保存并派发失败: ${String(err)}`, "error");
    }
  };

  const handleToggleProtectProject = async (p: ProjectView) => {
    const targetKey = normalizeWinPathKey(p.path);
    const current = stealthOverview?.protectedProjectPaths ?? [];
    const exists = current.some(
      (item) => normalizeWinPathKey(item) === targetKey
    );
    const nextPaths = exists
      ? current.filter((item) => normalizeWinPathKey(item) !== targetKey)
      : [...current, p.path];
    try {
      const updatedOv = await api.updateAgentStealthConfig({
        protectedProjectPaths: nextPaths,
      });
      setStealthOverview(updatedOv);
      pushToast(
        exists
          ? `已取消保护「${projectTitle(p)}」`
          : `已保护「${projectTitle(p)}」（自动跳过 Agent 隐身与总览隐藏）`,
        exists ? "info" : "success"
      );
    } catch (err) {
      pushToast(`更新保护状态失败: ${String(err)}`, "error");
    }
  };

  const handleToggleHideProject = (p: ProjectView) => {
    if (!isArchived(p) && getProjectStealthStats(stealthOverview, p.path).isProtected) {
      pushToast(`「${projectTitle(p)}」已开启项目保护，请先取消保护后再归档`, "info");
      return;
    }
    void runArchive(
      { archive: !isArchived(p), projectIds: [p.id] },
      pushToast,
      () => void syncFastSnapshot()
    );
  };

  const handleOpenProjectInSessions = useCallback(
    (
      project: { path: string; displayName?: string | null; folderName: string },
      engine?: AiEngine
    ) => {
      setSessionsProjectFilter({
        engine,
        projectPath: project.path,
        projectName: project.displayName?.trim() || project.folderName,
        nonce: Date.now(),
      });
      setSelectedProjectId(null);
      setActiveTab("sessions");
    },
    []
  );

  const handleContinueClaude = (path: string) => {
    const matched = projects.find(
      (p) => p.path.toLowerCase() === path.toLowerCase()
    );
    const engine = resolveEffectiveEngine(matched, settings);
    if (engine === "t3") {
      api
        .openT3Project(path, matched?.displayName || matched?.folderName || null)
        .then(() => pushToast("已在 T3 Code 打开项目", "success"))
        .catch((e) => pushToast(`打开 T3 Code 失败: ${String(e)}`, "error"));
      return;
    }
    if (engine === "agy") {
      api
        .openAgyContinueTerminal(path)
        .then(() => pushToast("已启动 Antigravity 续聊终端 (agy -c)", "success"))
        .catch((e) => pushToast(`启动 Antigravity 续聊失败: ${String(e)}`, "error"));
      return;
    }
    if (engine === "codex") {
      api
        .openCodexContinueTerminal(path)
        .then(() =>
          pushToast("已启动 Codex CLI 续聊终端 (codex resume --last)", "success")
        )
        .catch((e) => pushToast(`启动 Codex 续聊失败: ${String(e)}`, "error"));
      return;
    }
    api
      .openClaudeContinueTerminal(path)
      .then(() => pushToast("已启动 Claude 续聊终端", "success"))
      .catch((e) => pushToast(`启动续聊失败: ${String(e)}`, "error"));
  };

  const handleToggleUiDensity = async () => {
    const nextDensity =
      settings.uiDensity === "compact" ? "comfortable" : "compact";
    const nextSettings: AppSettings = { ...settings, uiDensity: nextDensity };
    setSettings(nextSettings);
    try {
      const saved = await api.saveSettings(nextSettings);
      setSettings(saved);
      pushToast(
        nextDensity === "compact" ? "已切换为紧凑显示密度" : "已切换为舒适显示密度",
        "success"
      );
    } catch (err) {
      pushToast(`保存显示密度失败: ${String(err)}`, "error");
    }
  };

  const handleCycleVisualPreset = async () => {
    const order: VisualPreset[] = ["neutral", "paper", "obsidian", "vanguard"];
    const names: Record<VisualPreset, string> = {
      neutral: "精密中性",
      paper: "暖纸柔光",
      obsidian: "深海曜石",
      vanguard: "工业钨钢",
    };
    const cur = settings.visualPreset ?? "neutral";
    const nextPreset = order[(order.indexOf(cur) + 1) % order.length];
    const nextSettings = { ...settings, visualPreset: nextPreset };
    setSettings(nextSettings);
    try {
      const saved = await api.saveSettings(nextSettings);
      setSettings(saved);
      pushToast(`已切换风格预设：${names[nextPreset]}`, "success");
    } catch (err) {
      pushToast(`保存风格预设失败: ${String(err)}`, "error");
    }
  };

  const handleSmartHideFromPalette = () => {
    setStaleArchiveModal({ open: true, sessionsOnly: true });
  };

  const handleSyncAllSessionsFromPalette = async () => {
    const home = settingsRef.current.t3codeHomePath?.trim() || null;
    try {
      const rep = await api.syncAllProjectsToSessions(home);
      await handleLinkageReport(rep, home, false);
    } catch (err) {
      pushToast(`双向同步失败: ${String(err)}`, "error");
    }
  };

  const allGroupNames = Array.from(
    new Set(
      projects
        .map((p) => p.groupName?.trim() ?? "")
        .filter((g) => g.length > 0)
    )
  ).sort((a, b) => a.localeCompare(b, "zh-CN"));

  const handleOpenBatchImport = () => {
    setBatchImportOpen(true);
  };

  const handleRemoveProject = (p: ProjectView) => {
    setConfirmState({
      title: "从管理器删除项目",
      description: `确认从管理器移除「${projectTitle(p)}」吗？\n\n• 将删除管理器中该项目的进度日志与待改项记录；\n• 绝不会删除磁盘上的任何代码文件；\n• 若目录位于扫描根目录下，将自动加入忽略名单以免重新扫入（可在设置中随时恢复）。`,
      confirmLabel: "确认删除记录",
      danger: true,
      onConfirm: async () => {
        try {
          const addedToIgnore = await api.removeProjectFromManager(p.id);
          setProjects((prev) => prev.filter((item) => item.id !== p.id));
          pushToast(
            addedToIgnore
              ? `已从管理器删除「${projectTitle(p)}」并加入忽略名单（磁盘文件未改动）`
              : `已从管理器删除「${projectTitle(p)}」（磁盘文件未改动）`,
            "info"
          );
        } catch (err) {
          pushToast(`操作失败: ${String(err)}`, "error");
        }
      },
    });
  };

  const enabledEngines = useMemo(
    () => getEnabledEngines(settings),
    [settings]
  );

  const crossEngineAlerts = useMemo(
    () =>
      computeCrossEngineAlertSummary({
        stealthOverview,
        t3Overview,
        enabledEngines,
        settings,
      }),
    [stealthOverview, t3Overview, enabledEngines, settings]
  );

  const visibleUnmanagedT3 = useMemo(
    () =>
      unmanagedT3Projects.filter(
        (c) => !dismissedT3Keys.has(normalizeWinPathKey(c.path))
      ),
    [unmanagedT3Projects, dismissedT3Keys]
  );

  const selectedProjectTitle = useMemo(() => {
    if (!selectedProjectId) return null;
    const found = projects.find((p) => p.id === selectedProjectId);
    return found ? projectTitle(found) : null;
  }, [projects, selectedProjectId]);

  const handleAdoptUnmanagedT3 = useCallback(
    async (paths: string[]) => {
      try {
        const rep = await api.adoptT3ProjectsAsActive(paths);
        await Promise.all([scanAll(true), refreshT3LinkageState()]);
        pushToast(
          `已从 T3 Code 导入 ${rep.succeeded} 个项目（进行中）`,
          rep.failed > 0 ? "error" : "success"
        );
      } catch (err) {
        pushToast(`导入失败: ${String(err)}`, "error");
      }
    },
    [pushToast, refreshT3LinkageState, scanAll]
  );

  const handleDismissUnmanagedT3 = useCallback((paths: string[]) => {
    setDismissedT3Keys((prev) => {
      const next = new Set(prev);
      for (const p of paths) next.add(normalizeWinPathKey(p));
      return next;
    });
  }, []);

  const handleRequestCleanTmp = useCallback(() => {
    if (!tmpWarnStats) return;
    const gb = (tmpWarnStats.totalBytes / 1024 / 1024 / 1024).toFixed(2);
    setConfirmState({
      title: `安全清理任务 tmp 缓存（约 ${gb} GB）？`,
      description: `将仅清空 ${tmpWarnStats.cleanableDirCount} 个已停止任务目录内的 tmp/ 临时缓存（跳过 ${tmpWarnStats.skippedLiveCount} 个运行中会话）。所有 Agent View 卡片与 .jsonl 对话记录 100% 保留。`,
      confirmLabel: "安全清理 tmp",
      danger: false,
      onConfirm: async () => {
        setTmpCleaning(true);
        try {
          const rep = await api.cleanJobsTmpCache();
          pushToast(rep.message, "success");
          setTmpWarnStats(null);
        } catch (err) {
          pushToast(`清理 tmp 失败: ${String(err)}`, "error");
        } finally {
          setTmpCleaning(false);
        }
      },
    });
  }, [pushToast, tmpWarnStats]);

  const handleSnoozeTmpWarn = useCallback(() => {
    try {
      window.localStorage.setItem(
        "ai-pm-tmp-alert-snooze-until-v1",
        String(Date.now() + 7 * 86400_000)
      );
    } catch {}
    setTmpWarnStats(null);
  }, []);

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--surface-base)] text-[var(--text-primary)]">
      <TitleBar
        activeTab={activeTab}
        selectedProjectTitle={selectedProjectTitle}
        sidebarCollapsed={sidebarCollapsed}
        onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
        canGoBack={canGoBack(navHistory)}
        canGoForward={canGoForward(navHistory)}
        onGoBack={handleNavBack}
        onGoForward={handleNavForward}
        onOpenCommandPalette={() => setPaletteOpen(true)}
        onOpenQuickCapture={() => setQuickCaptureOpen(true)}
        crossEngineAlerts={crossEngineAlerts}
        onOpenSessionsRadar={() => {
          setSessionsProjectFilter(null);
          handleSelectTab("sessions");
        }}
        jobs={jobs}
        onDismissJob={(jobId) =>
          setJobs((prev) => prev.filter((j) => j.jobId !== jobId))
        }
        unmanagedT3Projects={visibleUnmanagedT3}
        t3Enabled={enabledEngines.includes("t3")}
        onAdoptUnmanagedT3={(paths) => {
          void handleAdoptUnmanagedT3(paths);
        }}
        onOpenBatchImport={handleOpenBatchImport}
        onDismissUnmanagedT3={handleDismissUnmanagedT3}
        tmpWarnStats={tmpWarnStats}
        tmpCleaning={tmpCleaning}
        onRequestCleanTmp={handleRequestCleanTmp}
        onSnoozeTmpWarn={handleSnoozeTmpWarn}
        spotlightConflictMessage={spotlightStatus?.conflictMessage ?? null}
        onOpenDesktopSettings={() => {
          try {
            window.localStorage.setItem("ai-pm-settings-tab-v1", "desktop");
          } catch {}
          handleSelectTab("settings");
        }}
        globalDigest={globalDigest}
        onRefreshDigest={() => {
          api
            .getGlobalDigest(false)
            .then((rep) => {
              setGlobalDigest(rep);
              pushToast(rep.summary, rep.totalIssues > 0 ? "info" : "success");
            })
            .catch((e) => pushToast(`全局巡检失败: ${String(e)}`, "error"));
        }}
        onOpenProjectFromDigest={(projectId) => {
          setSelectedProjectId(projectId);
        }}
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <Sidebar
          activeTab={activeTab}
          selectedProjectId={selectedProjectId}
          inspectedProjectId={inspectedProjectId}
          onSelectTab={handleSelectTab}
          onOpenPinnedProject={(id) => {
            setDetailInitialTab(null);
            setSelectedProjectId(id);
          }}
          bookmarkedSessions={sessionBookmarks}
          onOpenBookmarkedSession={handleOpenBookmarkedSession}
          onOpenFavorites={handleOpenFavoritesTab}
          updateRadarOutdatedCount={cachedUpdateRadar?.totalOutdated ?? 0}
          projects={projects}
          stealthOverview={stealthOverview}
          t3ActivityMap={t3ActivityMap}
          enabledAiEngines={enabledEngines}
          stealthHiddenCount={stealthOverview?.hiddenCount ?? 0}
          stealthUnreadCount={stealthOverview?.unreadCount ?? 0}
          crossEngineAlerts={crossEngineAlerts}
          cliBoundCount={cliBadgeStats.boundCount}
          cliAlertCount={cliBadgeStats.alertCount}
          scanning={scanning}
          lastScannedAt={lastScannedAt}
          onRefreshAll={() => {
            scanAll(false);
            loadStealthOverview(true);
            void refreshCliBadgeStats();
          }}
          collapsed={sidebarCollapsed}
        />

        <main className="pm-workspace-bg flex min-w-0 flex-1 flex-col overflow-hidden">
        <McpMonitorBanner onOpen={() => {
          setAssetsAutoCheckNonce(0);
          setOpenMcp(true);
          handleSelectTab("assets");
        }} />
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <PageErrorBoundary
          resetKey={`${activeTab}:${selectedProjectId ?? ""}`}
          onGoOverview={() => {
            setSelectedProjectId(null);
            setActiveTab("overview");
          }}
          onToast={pushToast}
        >
          <Suspense fallback={<PageViewSkeleton />}>
            {selectedProjectId ? (
              <ProjectDetailPage
                projectId={selectedProjectId}
                allProjects={projects}
                onSwitchProject={(nextId, keepTab) => {
                  setDetailInitialTab(keepTab);
                  setDetailInitialTabNonce((n) => n + 1);
                  setSelectedProjectId(nextId);
                }}
                refreshNonce={refreshNonce}
                initialTab={detailInitialTab}
                initialTabNonce={detailInitialTabNonce}
                backLabel={
                  activeTab === "pool"
                    ? "返回待办"
                    : activeTab === "sessions"
                    ? "返回会话"
                    : activeTab === "report"
                    ? "返回复盘与统计"
                    : activeTab === "assets"
                    ? "返回扩展与工具"
                    : activeTab === "settings"
                    ? "返回设置"
                    : "返回项目列表"
                }
                allGroupNames={allGroupNames}
                defaultAiEngine={settings.defaultAiEngine ?? "claude"}
                enabledAiEngines={getEnabledEngines(settings)}
                stealthOverview={stealthOverview}
                t3ActivityMap={t3ActivityMap}
                onStealthChanged={() => loadStealthOverview(true)}
                onOpenInSessionsCenter={(proj, engine) =>
                  handleOpenProjectInSessions(proj, engine)
                }
                onOpenAiAssets={() => handleSelectTab("assets")}
                isStarred={starredProjectIds.has(selectedProjectId)}
                onToggleStar={handleToggleStar}
                onBack={() => {
                  setSelectedProjectId(null);
                  setDetailInitialTab(null);
                }}
                onProjectUpdated={() => {
                  void refreshSingleProject(selectedProjectId);
                  void refreshCliBadgeStats();
                }}
                onStageChanged={(updatedProj, prevStage) => {
                  setProjects((prev) =>
                    prev.map((p) => (p.id === updatedProj.id ? updatedProj : p))
                  );
                  notifyStageLinkage(
                    updatedProj.id,
                    projectTitle(updatedProj),
                    updatedProj.stage,
                    prevStage,
                    Boolean(updatedProj.isHidden)
                  );
                }}
                onProjectRemoved={() => {
                  const removedId = selectedProjectId;
                  setSelectedProjectId(null);
                  setProjects((prev) => prev.filter((p) => p.id !== removedId));
                }}
                onRecordSessionProgress={setSessionProgressTarget}
                onConfirm={setConfirmState}
                onToast={pushToast}
              />
            ) : activeTab === "overview" ? (
              <div className="relative flex h-full min-h-0 w-full flex-1 overflow-hidden">
                <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                  <OverviewPage
                    projects={projects}
                    defaultAiEngine={settings.defaultAiEngine ?? "claude"}
                    enabledAiEngines={getEnabledEngines(settings)}
                    stealthOverview={stealthOverview}
                    t3ActivityMap={t3ActivityMap}
                    crossEngineAlerts={crossEngineAlerts}
                    onStealthChanged={() => loadStealthOverview(true)}
                    inspectedProjectId={inspectedProjectId}
                    onOpenProject={(id) => setInspectedProjectId(id)}
                    onDeepOpenProject={(id) => {
                      setDetailInitialTab(null);
                      setSelectedProjectId(id);
                    }}
                    onOpenProjectInSessions={handleOpenProjectInSessions}
                    onQuickChangeStage={handleQuickChangeStage}
                    onQuickChangePriority={handleQuickChangePriority}
                    onQuickChangeGroup={handleQuickChangeGroup}
                    onTogglePin={handleTogglePin}
                    starredProjectIds={starredProjectIds}
                    onToggleStar={handleToggleStar}
                    onBatchSetStar={handleBatchSetStar}
                    onToggleProtectProject={handleToggleProtectProject}
                    onToggleHideProject={handleToggleHideProject}
                    onCompleteNextChange={handleCompleteNextChange}
                    onNewProject={() => setNewProjectOpen(true)}
                    onAddManualProject={handleOpenBatchImport}
                    onOpenChangePool={() => setActiveTab("pool")}
                    onOpenStaleArchive={() =>
                      setStaleArchiveModal({ open: true, sessionsOnly: false })
                    }
                    onQuickCaptureForProject={(projectId) => {
                      setQuickCaptureProjectId(projectId);
                      setQuickCaptureOpen(true);
                    }}
                    onRemoveProject={handleRemoveProject}
                    onOpenExplorer={(path) =>
                      api.openInExplorer(path).catch((e) => pushToast(String(e), "error"))
                    }
                    onOpenEditor={(path) =>
                      api.openInEditor(path).catch((e) => pushToast(String(e), "error"))
                    }
                    onOpenTerminal={(path) =>
                      api.openInTerminal(path).catch((e) => pushToast(String(e), "error"))
                    }
                    onContinueClaude={handleContinueClaude}
                    onConfirm={setConfirmState}
                    onBatchDone={(fastOnly?: boolean) =>
                      fastOnly ? syncFastSnapshot() : scanAll(true)
                    }
                    onBatchProjectsLinked={runBatchProjectsSessionLinkage}
                    onOpenT3Thread={(threadId) => {
                      setFocusT3ThreadId(threadId);
                      setActiveTab("sessions");
                      setSelectedProjectId(null);
                    }}
                    t3HomeOverride={settings.t3codeHomePath?.trim() || null}
                    staleArchiveDays={staleDays(settings)}
                    onToast={pushToast}
                  />
                </div>
                {(() => {
                  const inspected = inspectedProjectId
                    ? projects.find((p) => p.id === inspectedProjectId) ?? null
                    : null;
                  if (!inspected) return null;
                  return (
                    <>
                      {/* Narrow/medium screen backdrop (< 1280px) */}
                      <div
                        className="fixed inset-0 z-20 bg-black/25 backdrop-blur-[1px] xl:hidden"
                        onClick={() => setInspectedProjectId(null)}
                      />
                      <div
                        className="pm-blade-in fixed inset-y-0 right-0 z-30 flex w-[min(92vw,380px)] shadow-2xl xl:static xl:z-auto xl:shrink-0 xl:shadow-none"
                        style={{ width: undefined }}
                      >
                        {/* Left-edge drag resizer (wide desktop xl+) */}
                        <div
                          data-testid="mission-blade-resizer"
                          onMouseDown={startBladeResize}
                          onDoubleClick={() => {
                            setBladeWidth(380);
                            try {
                              window.localStorage.setItem("ai-pm-blade-width-v1", "380");
                            } catch {}
                          }}
                          title="拖动调整项目速览宽度（双击恢复默认）"
                          className="group/blade hidden w-1.5 shrink-0 cursor-col-resize items-center justify-center bg-transparent transition hover:bg-[var(--accent-soft)] xl:flex"
                        >
                          <div
                            className={`h-8 w-0.5 rounded-full transition ${
                              resizingBlade
                                ? "h-full bg-[var(--accent)]"
                                : "bg-transparent group-hover/blade:bg-[var(--accent)]/70"
                            }`}
                          />
                        </div>
                        <div
                          className="min-w-0 flex-1 xl:w-[var(--blade-w)]"
                          style={
                            {
                              "--blade-w": `${bladeWidth}px`,
                            } as React.CSSProperties
                          }
                        >
                          <ProjectMissionBlade
                          key={inspected.id}
                          project={inspected}
                          refreshNonce={refreshNonce}
                          defaultAiEngine={settings.defaultAiEngine ?? "claude"}
                          enabledAiEngines={getEnabledEngines(settings)}
                          stealthOverview={stealthOverview}
                          t3ActivityMap={t3ActivityMap}
                          onStealthChanged={() => {
                            void loadStealthOverview(true);
                            void refreshT3LinkageState();
                          }}
                          onClose={() => setInspectedProjectId(null)}
                          onOpenFullDetail={(id, tab) => {
                            setDetailInitialTab(tab ?? null);
                            setDetailInitialTabNonce((n) => n + 1);
                            setSelectedProjectId(id);
                          }}
                          onOpenInSessionsCenter={(proj, engine) =>
                            handleOpenProjectInSessions(proj, engine)
                          }
                          onQuickChangeStage={handleQuickChangeStage}
                          onTogglePin={handleTogglePin}
                          isStarred={starredProjectIds.has(inspected.id)}
                          onToggleStar={handleToggleStar}
                          onRecordSessionProgress={setSessionProgressTarget}
                          onStartRelay={setRelayTarget}
                          onProjectMutated={(id) => {
                            void refreshSingleProject(id);
                          }}
                          onToast={pushToast}
                        />
                        </div>
                      </div>
                    </>
                  );
                })()}
              </div>
            ) : activeTab === "pool" ? (
              <ChangePoolPage
                projects={projects}
                refreshNonce={refreshNonce}
                defaultAiEngine={settings.defaultAiEngine ?? "claude"}
                enabledAiEngines={getEnabledEngines(settings)}
                onOpenProject={(id) => {
                  setSelectedProjectId(id);
                }}
                onQuickCapture={() => {
                  setQuickCaptureProjectId(null);
                  setQuickCaptureOpen(true);
                }}
                onDataChanged={() => syncFastSnapshot()}
                onToast={pushToast}
              />
            ) : activeTab === "sessions" ? (
              <SessionsCenterPage
                projects={projects}
                settings={settings}
                stealthOverview={stealthOverview}
                stealthLoading={stealthLoading}
                initialFocusT3ThreadId={focusT3ThreadId}
                onClearInitialFocusT3Thread={() => setFocusT3ThreadId(null)}
                initialProjectFilter={sessionsProjectFilter}
                onClearInitialProjectFilter={() => setSessionsProjectFilter(null)}
                initialView={sessionsInitialView}
                onClearInitialView={() => setSessionsInitialView(null)}
                initialSearchQuery={sessionsInitialSearch}
                onClearInitialSearchQuery={() => setSessionsInitialSearch(null)}
                bookmarks={sessionBookmarks}
                onBookmarksChanged={() => void refreshBookmarks()}
                onSettingsSaved={(s) => setSettings(s)}
                onReloadStealth={loadStealthOverview}
                onRecordSessionProgress={setSessionProgressTarget}
                onStartRelay={setRelayTarget}
                onInspectProject={(id) => {
                  setSelectedProjectId(null);
                  setActiveTab("overview");
                  setInspectedProjectId(id);
                }}
                onAiPmProjectsChanged={() => scanAll(true)}
                onConfirm={setConfirmState}
                onToast={pushToast}
              />
            ) : activeTab === "report" ? (
              <ReportPage
                projects={projects}
                settings={settings}
                enabledAiEngines={getEnabledEngines(settings)}
                onOpenProject={(id) => {
                  setSelectedProjectId(id);
                }}
                onInspectProject={(id) => {
                  setSelectedProjectId(null);
                  setActiveTab("overview");
                  setInspectedProjectId(id);
                }}
                onOpenProjectTab={(id, tab) => {
                  setDetailInitialTab(tab);
                  setDetailInitialTabNonce((n) => n + 1);
                  setSelectedProjectId(id);
                }}
                onOpenSessionsRadar={() => {
                  setSelectedProjectId(null);
                  setActiveTab("sessions");
                }}
                onOpenT3Thread={(threadId) => {
                  setFocusT3ThreadId(threadId);
                  setSelectedProjectId(null);
                  setActiveTab("sessions");
                }}
                onProjectUpdated={() => {
                  clearAllPageCaches();
                  void scanAll(true);
                }}
                onToast={pushToast}
              />
            ) : activeTab === "assets" ? (
              <AiAssetsPage
                autoCheckNonce={assetsAutoCheckNonce}
                openMcp={openMcp}
                onMcpOpened={() => setOpenMcp(false)}
                openCli={openCli}
                onCliOpened={() => setOpenCli(false)}
                projects={projects}
                settings={settings}
                cliBoundCount={cliBadgeStats.boundCount}
                cliAlertCount={cliBadgeStats.alertCount}
                onOpenProject={(id) => {
                  setSelectedProjectId(id);
                }}
                onProjectUpdated={(id) => {
                  void refreshSingleProject(id);
                  void refreshCliBadgeStats();
                }}
                onSettingsSaved={(s) => {
                  setSettings(s);
                  settingsRef.current = s;
                }}
                onCliBadgeStatsChange={setCliBadgeStats}
                onRadarUpdated={setCachedUpdateRadar}
                onToast={pushToast}
              />
            ) : (
              <SettingsPage
                settings={settings}
                onSettingsSaved={(s) => {
                  setSettings(s);
                  settingsRef.current = s;
                  void refreshT3LinkageState();
                }}
                onRescanRequired={() => scanAll(false)}
                onConfirm={setConfirmState}
                onOpenUpdateRadar={() => handleSelectTab("assets")}
                updateRadarOutdatedCount={cachedUpdateRadar?.totalOutdated ?? 0}
                onToast={pushToast}
              />
            )}
          </Suspense>
        </PageErrorBoundary>
        </div>
      </main>
      </div>

      <ConfirmModal state={confirmState} onClose={() => setConfirmState(null)} />

      <QuickCaptureModal
        open={quickCaptureOpen}
        onClose={() => {
          setQuickCaptureOpen(false);
          setQuickCaptureProjectId(null);
        }}
        projects={projects}
        stealthOverview={stealthOverview}
        t3ActivityMap={t3ActivityMap}
        defaultProjectId={quickCaptureProjectId ?? selectedProjectId}
        defaultAiEngine={settings.defaultAiEngine ?? "claude"}
        enabledAiEngines={getEnabledEngines(settings)}
        onSubmit={handleQuickAddChange}
        onSubmitAndDispatch={handleQuickAddAndDispatch}
      />

      <Suspense fallback={null}>
        {newProjectOpen && (
          <NewProjectModal
            open={newProjectOpen}
            onClose={() => setNewProjectOpen(false)}
            onCreated={async (created, openAfter) => {
              await scanAll(true);
              setActiveTab("overview");
              setSelectedProjectId(created.id);
              pushToast(`已创建并初始化项目：${projectTitle(created)}`, "success");
              if (openAfter === "editor") {
                api
                  .openInEditor(created.path)
                  .catch((e) => pushToast(String(e), "error"));
              } else if (openAfter === "claude") {
                const eff = resolveEffectiveEngine(created, settings);
                launchEngineInit(eff, created.path, projectTitle(created)).catch(
                  (e) => pushToast(String(e), "error")
                );
              }
            }}
            onToast={pushToast}
          />
        )}

        {relayTarget && (
          <CrossEngineRelayModal
            target={relayTarget}
            enabledAiEngines={getEnabledEngines(settings)}
            t3HomeOverride={settings.t3codeHomePath?.trim() || null}
            onClose={() => setRelayTarget(null)}
            onRelayed={(pid, opts) => {
              void refreshSingleProject(pid);
              setRefreshNonce((n) => n + 1);
              if (opts?.closedSource) {
                void loadStealthOverview(true);
                void refreshT3LinkageState();
                window.dispatchEvent(new Event("codex-sessions-changed"));
              }
            }}
            onToast={pushToast}
          />
        )}

        {sessionProgressTarget && (
          <SessionToProgressModal
            target={sessionProgressTarget}
            projects={projects}
            onClose={() => setSessionProgressTarget(null)}
            onSaved={(pid, opts) => {
              refreshSingleProject(pid);
              setRefreshNonce((n) => n + 1);
              if (opts?.closedSession) {
                void loadStealthOverview(true);
                void refreshT3LinkageState();
                window.dispatchEvent(new Event("codex-sessions-changed"));
              }
            }}
            onToast={pushToast}
          />
        )}

        {paletteOpen && (
          <CommandPalette
            open={paletteOpen}
            onClose={() => setPaletteOpen(false)}
            projects={projects}
            stealthOverview={stealthOverview}
            t3ActivityMap={t3ActivityMap}
            defaultAiEngine={settings.defaultAiEngine ?? "claude"}
            enabledAiEngines={getEnabledEngines(settings)}
            onOpenProject={(id) => {
              setDetailInitialTab(null);
              setSelectedProjectId(id);
            }}
            onOpenProjectTab={(id, tab) => {
              setDetailInitialTab(tab);
              setDetailInitialTabNonce((n) => n + 1);
              setSelectedProjectId(id);
            }}
            onContinueClaude={handleContinueClaude}
            onOpenEditor={(path) =>
              api.openInEditor(path).catch((e) => pushToast(String(e), "error"))
            }
            onOpenTerminal={(path) =>
              api.openInTerminal(path).catch((e) => pushToast(String(e), "error"))
            }
            onOpenExplorer={(path) =>
              api.openInExplorer(path).catch((e) => pushToast(String(e), "error"))
            }
            onQuickAddChange={handleQuickAddChange}
            onQuickChangeStage={handleQuickChangeStage}
            onTogglePin={handleTogglePin}
            onSelectTab={(tab) => {
              handleSelectTab(tab);
            }}
            onRefreshAll={() => scanAll(false)}
            onAddManualProject={handleOpenBatchImport}
            onQuickCapture={() => setQuickCaptureOpen(true)}
            onSmartHideStale={handleSmartHideFromPalette}
            onSyncAllSessions={handleSyncAllSessionsFromPalette}
            onCycleVisualPreset={handleCycleVisualPreset}
            onToggleUiDensity={handleToggleUiDensity}
            onToggleFloatingBall={() => {
              const nextEnabled = !(settings.floatingBallEnabled ?? false);
              const nextSettings = { ...settings, floatingBallEnabled: nextEnabled };
              api
                .saveSettings(nextSettings)
                .then((saved) => {
                  setSettings(saved);
                  pushToast(
                    nextEnabled ? "已开启桌面悬浮条" : "已隐藏桌面悬浮条",
                    "success"
                  );
                })
                .catch((e: unknown) => pushToast(String(e), "error"));
            }}
            onOpenShortcuts={() => setShortcutHelpOpen(true)}
            onOpenCliToolbox={() => {
              setOpenCli(true);
              handleSelectTab("assets");
            }}
            onOpenAiAssets={() => {
              handleSelectTab("assets");
            }}
            onCheckAiUpdates={() => {
              handleSelectTab("assets");
              setAssetsAutoCheckNonce((n) => n + 1);
            }}
            onStealthChanged={() => {
              loadStealthOverview(true);
            }}
            onOpenT3Thread={(threadId) => {
              setFocusT3ThreadId(threadId);
              setActiveTab("sessions");
              setSelectedProjectId(null);
            }}
            bookmarks={sessionBookmarks}
            starredProjectIds={starredProjectIds}
            onToggleStar={handleToggleStar}
            onOpenBookmarkedSession={handleOpenBookmarkedSession}
            onOpenFavorites={handleOpenFavoritesTab}
            t3HomeOverride={settings.t3codeHomePath?.trim() || null}
            onToast={pushToast}
          />
        )}

        {shortcutHelpOpen && (
          <ShortcutHelpModal
            open={shortcutHelpOpen}
            onClose={() => setShortcutHelpOpen(false)}
          />
        )}

        {batchImportOpen && (
          <BatchImportModal
            open={batchImportOpen}
            onClose={() => setBatchImportOpen(false)}
            projects={projects}
            stealthOverview={stealthOverview}
            onImported={async () => {
              await scanAll(true);
              await loadStealthOverview(true);
              await refreshT3LinkageState();
            }}
            onToast={pushToast}
          />
        )}
      </Suspense>

      <StaleArchivePreviewModal
        open={staleArchiveModal.open}
        initialDays={staleDays(settings)}
        sessionsOnly={staleArchiveModal.sessionsOnly}
        onClose={() => setStaleArchiveModal((s) => ({ ...s, open: false }))}
        onDaysSaved={(days) => {
          try {
            localStorage.setItem("archive-days", String(days));
          } catch {}
          void api
            .saveSettings({ ...settings, staleArchiveDays: days })
            .then((saved) => setSettings(saved))
            .catch(() => {});
        }}
        onCompleted={() => {
          void syncFastSnapshot();
          void loadStealthOverview(true);
        }}
        onToast={pushToast}
      />

      {/* Refined Frosted Toast Stack — bottom-center so it never covers row right-side actions */}
      {toasts.length > 0 && (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 flex-col items-center gap-2"
        >
          {toasts.map((t) => (
            <div
              key={t.id}
              onMouseEnter={() => pauseToastTimer(t.id)}
              onMouseLeave={() =>
                scheduleToastDismiss(t.id, Math.min(t.ttlMs, 2600))
              }
              className={`pm-glass pm-toast pointer-events-auto flex max-w-[min(90vw,540px)] items-center gap-2.5 rounded-xl border px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] select-text ${
                t.tone === "success"
                  ? "border-emerald-500/35"
                  : t.tone === "error"
                  ? "border-rose-500/45"
                  : "border-[var(--border-hairline)]"
              }`}
            >
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${
                  t.tone === "success"
                    ? "bg-emerald-500"
                    : t.tone === "error"
                    ? "bg-rose-500"
                    : "bg-[var(--accent)]"
                }`}
              />
              <span className="min-w-0 break-words">{t.text}</span>
              {t.action && (
                <button
                  type="button"
                  data-testid="toast-undo-btn"
                  onClick={() => {
                    const fn = t.action!.onClick;
                    dismissToast(t.id);
                    fn();
                  }}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--accent)] transition-colors hover:brightness-110"
                >
                  <span>{t.action.label}</span>
                  {(t.action.label.includes("撤销") ||
                    t.action.label.includes("撤回")) && (
                    <kbd className="rounded border border-[var(--accent-border)] bg-[var(--surface-panel)]/70 px-1 py-0 font-mono text-[9px] leading-tight opacity-85">
                      Ctrl+Z
                    </kbd>
                  )}
                </button>
              )}
              <button
                type="button"
                onClick={() => dismissToast(t.id)}
                aria-label="关闭提示"
                title="关闭"
                className="-mr-1 shrink-0 rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default App;
