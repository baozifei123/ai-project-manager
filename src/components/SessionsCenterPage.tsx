import { Activity, ExternalLink, Network } from "lucide-react";
import { Suspense, lazy, useMemo, useState } from "react";
import { api } from "../api";
import { getEnabledEngines } from "../lib/aiEngine";
import type { SessionView } from "../lib/archive";
import type {
  AgentStealthOverview,
  AiEngine,
  AppSettings,
  AutoHideRunInfo,
  BookmarkRecord,
  ProjectView,
} from "../types";
import type { ConfirmState } from "./ConfirmModal";
import type { CrossEngineRelayTarget } from "./CrossEngineRelayModal";
import type { SessionProgressTarget } from "./SessionToProgressModal";
import { UnifiedRadarTab } from "./UnifiedRadarTab";
import { EngineMaintenance } from "./EngineMaintenance";

const T3DispatchConsole = lazy(() =>
  import("./t3code/T3DispatchConsole").then((m) => ({
    default: m.T3DispatchConsole,
  }))
);

export interface SessionsProjectFilter {
  engine?: AiEngine;
  projectPath: string;
  projectName: string;
  nonce: number;
}

export interface CenterProps {
  projects: ProjectView[];
  settings: AppSettings;
  stealthOverview: AgentStealthOverview | null;
  stealthLoading: boolean;
  lastAutoHideRun?: AutoHideRunInfo | null;
  initialFocusT3ThreadId?: string | null;
  onClearInitialFocusT3Thread?: () => void;
  initialProjectFilter?: SessionsProjectFilter | null;
  onClearInitialProjectFilter?: () => void;
  initialView?: SessionView | null;
  onClearInitialView?: () => void;
  initialSearchQuery?: string | null;
  onClearInitialSearchQuery?: () => void;
  bookmarks?: BookmarkRecord[];
  onBookmarksChanged?: () => void;
  onSettingsSaved: (s: AppSettings) => void;
  onReloadStealth: (silent?: boolean) => Promise<void>;
  onRecordSessionProgress?: (target: SessionProgressTarget) => void;
  onStartRelay?: (target: CrossEngineRelayTarget) => void;
  onInspectProject?: (projectId: string) => void;
  onAiPmProjectsChanged?: () => Promise<void>;
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void },
  ) => void;
}

export function SessionsCenterPage(props: CenterProps) {
  const enabledEngines = useMemo(() => getEnabledEngines(props.settings), [props.settings]);
  const [maintenance, setMaintenance] = useState(false);
  const [activeTab, setActiveTab] = useState<"radar" | "t3-dispatch">("radar");
  const t3Enabled = enabledEngines.includes("t3");

  return (
    <section className="relative flex h-full flex-col overflow-hidden" data-testid="sessions-center-page">
      {t3Enabled && (
        <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-4 py-1.5">
          <div className="inline-flex items-center gap-1 rounded-lg bg-[var(--surface-subtle)] p-0.5">
            <button
              type="button"
              onClick={() => setActiveTab("radar")}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                activeTab === "radar"
                  ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-xs"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Activity className="h-3.5 w-3.5" />
              四引擎脉冲
            </button>
            <button
              type="button"
              data-testid="sessions-center-t3-dispatch-tab"
              onClick={() => setActiveTab("t3-dispatch")}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                activeTab === "t3-dispatch"
                  ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-xs"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Network className="h-3.5 w-3.5 text-sky-500" />
              T3 调度面板
            </button>
          </div>
          <button
            type="button"
            onClick={() => api.openT3DispatchWindow(null).catch(() => {})}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            title="独立可置顶窗口打开 T3 调度面板"
          >
            <ExternalLink className="h-3 w-3" />
            弹出盯盘窗
          </button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-hidden">
        {activeTab === "t3-dispatch" && t3Enabled ? (
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center text-xs text-[var(--text-muted)]">
                正在加载 T3 调度面板...
              </div>
            }
          >
            <T3DispatchConsole
              settings={props.settings}
              focusThreadId={props.initialFocusT3ThreadId}
              onFocusHandled={props.onClearInitialFocusT3Thread}
              onPopOutWindow={(tid) => {
                api.openT3DispatchWindow(tid ?? null).catch(() => {});
              }}
              onToast={(msg, tone) => props.onToast(msg, tone)}
            />
          </Suspense>
        ) : (
          <UnifiedRadarTab
            {...props}
            enabledEngines={enabledEngines}
            onMaintenance={() => setMaintenance(true)}
          />
        )}
      </div>
      {maintenance && <EngineMaintenance {...props} onClose={() => setMaintenance(false)} />}
    </section>
  );
}
