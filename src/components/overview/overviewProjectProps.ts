import { useLayoutEffect, useRef, useCallback } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { ProjectView } from "../../types";
import type { OverviewPageProps } from "../OverviewPage";
import type { GroupByMode, SortKey, ToggleableColKey } from "../../lib/overviewUtils";
import type { ClickVsDoubleClickController } from "../../lib/clickVsDoubleClick";

export interface OverviewProjectProps extends Pick<OverviewPageProps,
  "stealthOverview" | "crossEngineAlerts" | "t3ActivityMap" | "onOpenProject" |
  "onQuickChangePriority" | "onCompleteNextChange" | "onBatchDone" | "onToast" |
  "onOpenEditor" | "onOpenTerminal" | "onRemoveProject" | "onToggleStar"> {
  p: ProjectView;
  isStarred?: boolean;
  checked: boolean;
  inspected: boolean;
  canManualReorder: boolean;
  draggingProjectId: string | null;
  dragOver: boolean;
  rowGesture: ClickVsDoubleClickController<string>;
  setDraggingProjectId: (id: string | null) => void;
  setDragOverProjectId: (id: string | null) => void;
  handleProjectDrop: (target: ProjectView) => Promise<void>;
  openProjectMenu: (project: ProjectView, x: number, y: number) => void;
  batchMode: boolean;
  toggleOne: (id: string) => void;
  sortKey: SortKey;
  groupBy: GroupByMode;
  tagFilter: string | null;
  setTagFilter: Dispatch<SetStateAction<string | null>>;
  claudeEnabled: boolean;
  t3Enabled: boolean;
  archiveBusy: boolean;
  handleArchiveAction: (list: ProjectView[], archive: boolean) => Promise<void>;
}

export interface OverviewRowProps extends OverviewProjectProps, Pick<OverviewPageProps,
  "onStealthChanged" | "onOpenProjectInSessions" | "onQuickChangeStage" |
  "onQuickCaptureForProject"> {
  menuOpen: boolean;
  visibleCols: Record<ToggleableColKey, boolean>;
  onContinueProject?: (project: ProjectView) => void;
}

// Keep event handlers stable while reading the latest selection and drag state.
export function useItemHandler<T extends unknown[], R>(handler: (...args: T) => R) {
  const current = useRef(handler);
  useLayoutEffect(() => { current.current = handler; }, [handler]);
  return useCallback((...args: T) => current.current(...args), []);
}
