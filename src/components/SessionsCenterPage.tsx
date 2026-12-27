import { useMemo, useState } from "react";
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

export interface SessionsProjectFilter {
  engine?: AiEngine;
  projectId?: string;
  projectPath: string;
  projectName: string;
  displayMode?: "list" | "tree";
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
  return (
    <section className="relative h-full overflow-hidden" data-testid="sessions-center-page">
      <UnifiedRadarTab
        {...props}
        enabledEngines={enabledEngines}
        onMaintenance={() => setMaintenance(true)}
      />
      {maintenance && <EngineMaintenance {...props} onClose={() => setMaintenance(false)} />}
    </section>
  );
}
