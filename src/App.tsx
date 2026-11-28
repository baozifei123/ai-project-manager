import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { ActionJobDrawer, type JobRecord } from "./components/ActionJobDrawer";
import { AgentStealthPage } from "./components/AgentStealthPage";
import { BatchImportModal } from "./components/BatchImportModal";
import { ChangePoolPage } from "./components/ChangePoolPage";
import { CommandPalette } from "./components/CommandPalette";
import { ConfirmModal, type ConfirmState } from "./components/ConfirmModal";
import { NewProjectModal } from "./components/NewProjectModal";
import { OverviewPage } from "./components/OverviewPage";
import { ProjectDetailPage } from "./components/ProjectDetailPage";
import { ReportPage } from "./components/ReportPage";
import { Sidebar, type NavTab } from "./components/Sidebar";
import { SettingsPage } from "./components/SettingsPage";
import { TodayPage } from "./components/TodayPage";
import {
  projectTitle,
  type ActionJobEvent,
  type AgentStealthOverview,
  type AppSettings,
  type LifecycleStage,
  type ProjectView,
  type StealthActionReport,
} from "./types";

interface ToastMsg {
  id: number;
  text: string;
  tone: "info" | "success" | "error";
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
};

export function App() {
  const [activeTab, setActiveTab] = useState<NavTab>("overview");
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(
    null
  );
  const [projects, setProjects] = useState<ProjectView[]>([]);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [scanning, setScanning] = useState(false);
  const [lastScannedAt, setLastScannedAt] = useState<string | null>(null);
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [toasts, setToasts] = useState<ToastMsg[]>([]);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [stealthOverview, setStealthOverview] =
    useState<AgentStealthOverview | null>(null);
  const [stealthLoading, setStealthLoading] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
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

  const pushToast = useCallback(
    (text: string, tone: "info" | "success" | "error" = "info") => {
      const id = Date.now() + Math.random();
      setToasts((prev) => [...prev.slice(-3), { id, text, tone }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 3600);
    },
    []
  );

  const scanAll = useCallback(
    async (silent = false) => {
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
        setScanning(false);
      }
    },
    [pushToast]
  );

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

  // Initial load
  useEffect(() => {
    api
      .getSettings()
      .then((s) => setSettings(s))
      .catch(() => {});
    loadStealthOverview(true);
    scanAll();
  }, [scanAll, loadStealthOverview]);

  // Apply theme
  useEffect(() => {
    const root = document.documentElement;
    const apply = (dark: boolean) => {
      root.classList.toggle("dark", dark);
    };
    if (settings.theme === "dark") {
      apply(true);
      return;
    }
    if (settings.theme === "light") {
      apply(false);
      return;
    }
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    apply(mq.matches);
    const handler = (e: MediaQueryListEvent) => apply(e.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, [settings.theme]);

  // Lightweight refresh when window regains focus (throttled to 8s)
  useEffect(() => {
    const onFocus = () => {
      if (Date.now() - lastScanTimeRef.current > 8000) {
        scanAll(true);
        loadStealthOverview(true);
        setRefreshNonce((n) => n + 1);
      }
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [scanAll, loadStealthOverview]);

  const handleSelectTab = useCallback(
    (tab: NavTab) => {
      setActiveTab(tab);
      setSelectedProjectId(null);
      if (tab === "stealth") {
        loadStealthOverview(true);
      }
    },
    [loadStealthOverview]
  );

  // Global in-app shortcuts: Ctrl+K palette, Ctrl+B sidebar, Ctrl+1..6 tabs, / search
  useEffect(() => {
    const NAV_ORDER: NavTab[] = [
      "today",
      "overview",
      "pool",
      "stealth",
      "report",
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
      if (mod && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setSidebarCollapsed((v) => !v);
        return;
      }
      if (mod && !e.altKey && !e.shiftKey && !editing && /^[1-6]$/.test(e.key)) {
        const idx = Number(e.key) - 1;
        e.preventDefault();
        handleSelectTab(NAV_ORDER[idx]);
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
  }, [handleSelectTab]);

  // Listen to tray menu "refresh" event
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    listen("tray-refresh", () => {
      scanAll(false);
      setRefreshNonce((n) => n + 1);
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      if (unlisten) unlisten();
    };
  }, [scanAll]);

  // Listen to tray / global shortcut stealth events
  useEffect(() => {
    let unlistenChanged: (() => void) | null = null;
    let unlistenErr: (() => void) | null = null;
    listen<StealthActionReport>("agent-stealth-changed", (event) => {
      const rep = event.payload;
      loadStealthOverview(true);
      pushToast(rep.message, rep.failed.length > 0 ? "error" : "success");
    }).then((fn) => {
      unlistenChanged = fn;
    });
    listen<string>("agent-stealth-error", (event) => {
      pushToast(event.payload, "error");
    }).then((fn) => {
      unlistenErr = fn;
    });
    return () => {
      if (unlistenChanged) unlistenChanged();
      if (unlistenErr) unlistenErr();
    };
  }, [pushToast, loadStealthOverview]);

  // Listen to Rust background job events (codegraph init / index)
  useEffect(() => {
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
      unlisten = fn;
    });

    return () => {
      if (unlisten) unlisten();
    };
  }, [pushToast, scanAll]);

  const handleQuickChangeStage = async (id: string, stage: LifecycleStage) => {
    try {
      const updated = await api.updateProject({ id, stage });
      setProjects((prev) => prev.map((p) => (p.id === id ? updated : p)));
    } catch (err) {
      pushToast(`切换阶段失败: ${String(err)}`, "error");
    }
  };

  const handleTogglePin = async (p: ProjectView) => {
    try {
      const updated = await api.updateProject({
        id: p.id,
        isPinned: !p.isPinned,
      });
      setProjects((prev) => prev.map((item) => (item.id === p.id ? updated : item)));
    } catch (err) {
      pushToast(`切换置顶失败: ${String(err)}`, "error");
    }
  };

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

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[var(--surface-base)] text-[var(--text-primary)]">
      <Sidebar
        activeTab={activeTab}
        onSelectTab={handleSelectTab}
        onOpenCommandPalette={() => setPaletteOpen(true)}
        projects={projects}
        stealthHiddenCount={stealthOverview?.hiddenCount ?? 0}
        scanning={scanning}
        lastScannedAt={lastScannedAt}
        onRefreshAll={() => {
          scanAll(false);
          loadStealthOverview(true);
        }}
        collapsed={sidebarCollapsed}
        onToggleCollapsed={() => setSidebarCollapsed((v) => !v)}
      />

      <main className="min-w-0 flex-1 overflow-hidden">
        {selectedProjectId ? (
          <ProjectDetailPage
            projectId={selectedProjectId}
            refreshNonce={refreshNonce}
            stealthOverview={stealthOverview}
            onStealthChanged={() => loadStealthOverview(true)}
            onBack={() => setSelectedProjectId(null)}
            onProjectUpdated={() => scanAll(true)}
            onProjectRemoved={() => {
              setSelectedProjectId(null);
              scanAll(true);
            }}
            onConfirm={setConfirmState}
            onToast={pushToast}
          />
        ) : activeTab === "today" ? (
          <TodayPage
            projects={projects}
            onOpenProject={(id) => {
              setActiveTab("overview");
              setSelectedProjectId(id);
            }}
            onOpenReport={() => setActiveTab("report")}
            onDataChanged={() => scanAll(true)}
            onToast={pushToast}
          />
        ) : activeTab === "overview" ? (
          <OverviewPage
            projects={projects}
            stealthOverview={stealthOverview}
            onStealthChanged={() => loadStealthOverview(true)}
            onOpenProject={(id) => setSelectedProjectId(id)}
            onQuickChangeStage={handleQuickChangeStage}
            onTogglePin={handleTogglePin}
            onNewProject={() => setNewProjectOpen(true)}
            onAddManualProject={handleOpenBatchImport}
            onOpenChangePool={() => setActiveTab("pool")}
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
            onConfirm={setConfirmState}
            onBatchDone={() => scanAll(true)}
            onToast={pushToast}
          />
        ) : activeTab === "pool" ? (
          <ChangePoolPage
            projects={projects}
            onOpenProject={(id) => {
              setActiveTab("overview");
              setSelectedProjectId(id);
            }}
            onDataChanged={() => scanAll(true)}
            onToast={pushToast}
          />
        ) : activeTab === "stealth" ? (
          <AgentStealthPage
            projects={projects}
            overview={stealthOverview}
            loading={stealthLoading}
            onReloadOverview={loadStealthOverview}
            onConfirm={setConfirmState}
            onToast={pushToast}
          />
        ) : activeTab === "report" ? (
          <ReportPage onToast={pushToast} />
        ) : (
          <SettingsPage
            settings={settings}
            onSettingsSaved={(s) => setSettings(s)}
            onRescanRequired={() => scanAll(false)}
            onConfirm={setConfirmState}
            onToast={pushToast}
          />
        )}
      </main>

      <ConfirmModal state={confirmState} onClose={() => setConfirmState(null)} />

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
            api
              .openClaudeInitTerminal(created.path)
              .catch((e) => pushToast(String(e), "error"));
          }
        }}
        onToast={pushToast}
      />

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        projects={projects}
        onOpenProject={(id) => {
          setActiveTab("overview");
          setSelectedProjectId(id);
        }}
        onSelectTab={(tab) => {
          handleSelectTab(tab);
        }}
        onRefreshAll={() => scanAll(false)}
        onAddManualProject={handleOpenBatchImport}
      />

      <BatchImportModal
        open={batchImportOpen}
        onClose={() => setBatchImportOpen(false)}
        projects={projects}
        stealthOverview={stealthOverview}
        onImported={async () => {
          await scanAll(true);
          await loadStealthOverview(true);
        }}
        onToast={pushToast}
      />

      <ActionJobDrawer
        jobs={jobs}
        onDismiss={(jobId) =>
          setJobs((prev) => prev.filter((j) => j.jobId !== jobId))
        }
      />

      {/* Toast Stack */}
      {toasts.length > 0 && (
        <div className="pointer-events-none fixed top-4 right-4 z-50 flex flex-col gap-2">
          {toasts.map((t) => (
            <div
              key={t.id}
              className={`pointer-events-auto rounded-lg border px-3.5 py-2 text-xs font-medium shadow-lg backdrop-blur-sm ${
                t.tone === "success"
                  ? "border-emerald-500/40 bg-emerald-600 text-white"
                  : t.tone === "error"
                  ? "border-rose-500/40 bg-rose-600 text-white"
                  : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-primary)]"
              }`}
            >
              {t.text}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default App;
