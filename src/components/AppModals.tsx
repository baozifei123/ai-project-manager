import { Suspense, lazy } from "react";
import { api } from "../api";
import {
  getEnabledEngines,
  launchEngineInit,
  resolveEffectiveEngine,
  resolvePrimaryWorkbench,
} from "../lib/aiEngine";
import { staleDays } from "../lib/archive";
import {
  projectTitle,
  type AgentStealthOverview,
  type AppSettings,
  type BookmarkRecord,
  type ChangeKind,
  type LifecycleStage,
  type Priority,
  type ProjectView,
  type T3ProjectActivitySummary,
} from "../types";
import { ConfirmModal, type ConfirmState } from "./ConfirmModal";
import {
  CrossEngineRelayModal,
  type CrossEngineRelayTarget,
} from "./CrossEngineRelayModal";
import type { DetailTab } from "./ProjectDetailPage";
import { QuickCaptureModal } from "./QuickCaptureModal";
import {
  SessionToProgressModal,
  type SessionProgressTarget,
} from "./SessionToProgressModal";
import type { NavTab } from "./Sidebar";
import { StaleArchivePreviewModal } from "./StaleArchivePreviewModal";

const BatchImportModal = lazy(() =>
  import("./BatchImportModal").then((m) => ({
    default: m.BatchImportModal,
  }))
);
const CommandPalette = lazy(() =>
  import("./CommandPalette").then((m) => ({
    default: m.CommandPalette,
  }))
);
const NewProjectModal = lazy(() =>
  import("./NewProjectModal").then((m) => ({
    default: m.NewProjectModal,
  }))
);
const ShortcutHelpModal = lazy(() =>
  import("./ShortcutHelpModal").then((m) => ({
    default: m.ShortcutHelpModal,
  }))
);

export interface AppModalsProps {
  confirmState: ConfirmState | null;
  onCloseConfirm: () => void;
  quickCaptureOpen: boolean;
  quickCaptureProjectId: string | null;
  selectedProjectId: string | null;
  onCloseQuickCapture: () => void;
  newProjectOpen: boolean;
  onCloseNewProject: () => void;
  relayTarget: CrossEngineRelayTarget | null;
  onCloseRelay: () => void;
  sessionProgressTarget: SessionProgressTarget | null;
  onCloseSessionProgress: () => void;
  paletteOpen: boolean;
  onClosePalette: () => void;
  shortcutHelpOpen: boolean;
  onCloseShortcutHelp: () => void;
  batchImportOpen: boolean;
  onCloseBatchImport: () => void;
  staleArchiveModal: { open: boolean; sessionsOnly: boolean };
  onCloseStaleArchive: () => void;
  projects: ProjectView[];
  settings: AppSettings;
  onSettingsUpdated: (saved: AppSettings) => void;
  stealthOverview: AgentStealthOverview | null;
  t3ActivityMap: Record<string, T3ProjectActivitySummary>;
  sessionBookmarks: BookmarkRecord[];
  starredProjectIds: Set<string>;
  onSelectTab: (tab: NavTab) => void;
  onOpenProject: (id: string) => void;
  onOpenProjectTab: (id: string, tab: DetailTab) => void;
  onOpenT3Thread: (threadId: string) => void;
  onOpenCliToolbox: () => void;
  onOpenAiAssets: () => void;
  onCheckAiUpdates: () => void;
  onOpenShortcuts: () => void;
  onOpenQuickCapture: () => void;
  onAddManualProject: () => void;
  onQuickAddChange: (
    projectId: string,
    title: string,
    priority?: Priority,
    kind?: ChangeKind
  ) => Promise<void>;
  onQuickAddAndDispatch: (
    projectId: string,
    title: string,
    priority?: Priority,
    kind?: ChangeKind
  ) => Promise<void>;
  onQuickChangeStage: (id: string, stage: LifecycleStage) => void;
  onTogglePin: (p: ProjectView) => void;
  onToggleStar: (p: ProjectView) => void;
  onContinueClaude: (path: string) => void;
  onSmartHideStale: () => void;
  onSyncAllSessions: () => void;
  onCycleVisualPreset: () => void;
  onToggleUiDensity: () => void;
  onOpenBookmarkedSession: (bm: BookmarkRecord) => void;
  onOpenFavorites: () => void;
  onSwitchPrimaryWorkbench?: (mode: import("../types").PrimaryWorkbenchMode) => void;
  onScanAll: (silent?: boolean) => Promise<void> | void;
  onScanActive: (runDiscovery?: boolean) => Promise<void> | void;
  onSyncFastSnapshot: () => Promise<void> | void;
  onRefreshSingleProject: (id: string) => Promise<void> | void;
  onBumpRefreshNonce: () => void;
  onLoadStealthOverview: (silent?: boolean) => Promise<void> | void;
  onRefreshT3LinkageState: () => Promise<void> | void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}

export function AppModals({
  confirmState,
  onCloseConfirm,
  quickCaptureOpen,
  quickCaptureProjectId,
  selectedProjectId,
  onCloseQuickCapture,
  newProjectOpen,
  onCloseNewProject,
  relayTarget,
  onCloseRelay,
  sessionProgressTarget,
  onCloseSessionProgress,
  paletteOpen,
  onClosePalette,
  shortcutHelpOpen,
  onCloseShortcutHelp,
  batchImportOpen,
  onCloseBatchImport,
  staleArchiveModal,
  onCloseStaleArchive,
  projects,
  settings,
  onSettingsUpdated,
  stealthOverview,
  t3ActivityMap,
  sessionBookmarks,
  starredProjectIds,
  onSelectTab,
  onOpenProject,
  onOpenProjectTab,
  onOpenT3Thread,
  onOpenCliToolbox,
  onOpenAiAssets,
  onCheckAiUpdates,
  onOpenShortcuts,
  onOpenQuickCapture,
  onAddManualProject,
  onQuickAddChange,
  onQuickAddAndDispatch,
  onQuickChangeStage,
  onTogglePin,
  onToggleStar,
  onContinueClaude,
  onSmartHideStale,
  onSyncAllSessions,
  onCycleVisualPreset,
  onToggleUiDensity,
  onOpenBookmarkedSession,
  onOpenFavorites,
  onSwitchPrimaryWorkbench,
  onScanAll,
  onScanActive,
  onSyncFastSnapshot,
  onRefreshSingleProject,
  onBumpRefreshNonce,
  onLoadStealthOverview,
  onRefreshT3LinkageState,
  onToast,
}: AppModalsProps) {
  const enabledAiEngines = getEnabledEngines(settings);
  const t3HomeOverride = settings.t3codeHomePath?.trim() || null;

  return (
    <>
      <ConfirmModal state={confirmState} onClose={onCloseConfirm} />

      <QuickCaptureModal
        open={quickCaptureOpen}
        onClose={onCloseQuickCapture}
        projects={projects}
        stealthOverview={stealthOverview}
        t3ActivityMap={t3ActivityMap}
        defaultProjectId={quickCaptureProjectId ?? selectedProjectId}
        defaultAiEngine={settings.defaultAiEngine ?? "claude"}
        enabledAiEngines={enabledAiEngines}
        onSubmit={onQuickAddChange}
        onSubmitAndDispatch={onQuickAddAndDispatch}
      />

      <Suspense fallback={null}>
        {newProjectOpen && (
          <NewProjectModal
            open={newProjectOpen}
            onClose={onCloseNewProject}
            onCreated={async (created, openAfter) => {
              await onRefreshSingleProject(created.id);
              onSelectTab("overview");
              onOpenProject(created.id);
              onToast(`已创建并初始化项目：${projectTitle(created)}`, "success");
              if (openAfter === "editor") {
                api
                  .openInEditor(created.path)
                  .catch((e) => onToast(String(e), "error"));
              } else if (openAfter === "claude") {
                const eff = resolveEffectiveEngine(created, settings);
                launchEngineInit(eff, created.path, projectTitle(created)).catch(
                  (e) => onToast(String(e), "error")
                );
              }
            }}
            onToast={onToast}
          />
        )}

        {relayTarget && (
          <CrossEngineRelayModal
            target={relayTarget}
            enabledAiEngines={enabledAiEngines}
            t3HomeOverride={t3HomeOverride}
            onClose={onCloseRelay}
            onRelayed={(pid, opts) => {
              void onRefreshSingleProject(pid);
              onBumpRefreshNonce();
              if (opts?.closedSource) {
                void onLoadStealthOverview(true);
                void onRefreshT3LinkageState();
                window.dispatchEvent(new Event("codex-sessions-changed"));
              }
            }}
            onToast={onToast}
          />
        )}

        {sessionProgressTarget && (
          <SessionToProgressModal
            target={sessionProgressTarget}
            projects={projects}
            onClose={onCloseSessionProgress}
            onSaved={(pid, opts) => {
              void onRefreshSingleProject(pid);
              onBumpRefreshNonce();
              if (opts?.closedSession) {
                void onLoadStealthOverview(true);
                void onRefreshT3LinkageState();
                window.dispatchEvent(new Event("codex-sessions-changed"));
              }
            }}
            onToast={onToast}
          />
        )}

        {paletteOpen && (
          <CommandPalette
            open={paletteOpen}
            onClose={onClosePalette}
            projects={projects}
            stealthOverview={stealthOverview}
            t3ActivityMap={t3ActivityMap}
            defaultAiEngine={settings.defaultAiEngine ?? "claude"}
            enabledAiEngines={enabledAiEngines}
            onOpenProject={onOpenProject}
            onOpenProjectTab={onOpenProjectTab}
            onContinueClaude={onContinueClaude}
            onOpenEditor={(path) =>
              api.openInEditor(path).catch((e) => onToast(String(e), "error"))
            }
            onOpenTerminal={(path) =>
              api.openInTerminal(path).catch((e) => onToast(String(e), "error"))
            }
            onOpenExplorer={(path) =>
              api.openInExplorer(path).catch((e) => onToast(String(e), "error"))
            }
            onQuickAddChange={onQuickAddChange}
            onQuickChangeStage={onQuickChangeStage}
            onTogglePin={onTogglePin}
            onSelectTab={onSelectTab}
            onRefreshAll={() => void onScanAll(false)}
            onAddManualProject={onAddManualProject}
            onQuickCapture={onOpenQuickCapture}
            onSmartHideStale={onSmartHideStale}
            onSyncAllSessions={onSyncAllSessions}
            onCycleVisualPreset={onCycleVisualPreset}
            onToggleUiDensity={onToggleUiDensity}
            onToggleFloatingBall={() => {
              const nextEnabled = !(settings.floatingBallEnabled ?? false);
              const nextSettings = {
                ...settings,
                floatingBallEnabled: nextEnabled,
              };
              api
                .saveSettings(nextSettings)
                .then((saved) => {
                  onSettingsUpdated(saved);
                  onToast(
                    nextEnabled ? "已开启桌面悬浮条" : "已隐藏桌面悬浮条",
                    "success"
                  );
                })
                .catch((e: unknown) => onToast(String(e), "error"));
            }}
            onOpenShortcuts={onOpenShortcuts}
            onOpenCliToolbox={onOpenCliToolbox}
            onOpenAiAssets={onOpenAiAssets}
            onCheckAiUpdates={onCheckAiUpdates}
            onStealthChanged={() => void onLoadStealthOverview(true)}
            onOpenT3Thread={onOpenT3Thread}
            bookmarks={sessionBookmarks}
            starredProjectIds={starredProjectIds}
            onToggleStar={onToggleStar}
            onOpenBookmarkedSession={onOpenBookmarkedSession}
            onOpenFavorites={onOpenFavorites}
            primaryWorkbench={resolvePrimaryWorkbench(settings)}
            onSwitchPrimaryWorkbench={onSwitchPrimaryWorkbench}
            t3HomeOverride={t3HomeOverride}
            onToast={onToast}
          />
        )}

        {shortcutHelpOpen && (
          <ShortcutHelpModal
            open={shortcutHelpOpen}
            onClose={onCloseShortcutHelp}
          />
        )}

        {batchImportOpen && (
          <BatchImportModal
            open={batchImportOpen}
            onClose={onCloseBatchImport}
            projects={projects}
            stealthOverview={stealthOverview}
            onImported={async () => {
              await onScanActive(false);
              await onLoadStealthOverview(true);
              await onRefreshT3LinkageState();
            }}
            onToast={onToast}
          />
        )}
      </Suspense>

      <StaleArchivePreviewModal
        open={staleArchiveModal.open}
        initialDays={staleDays(settings)}
        sessionsOnly={staleArchiveModal.sessionsOnly}
        onClose={onCloseStaleArchive}
        onDaysSaved={(days) => {
          try {
            localStorage.setItem("archive-days", String(days));
          } catch {}
          void api
            .saveSettings({ ...settings, staleArchiveDays: days })
            .then((saved) => onSettingsUpdated(saved))
            .catch(() => {});
        }}
        onCompleted={() => {
          void onSyncFastSnapshot();
          void onLoadStealthOverview(true);
        }}
        onToast={onToast}
      />
    </>
  );
}
