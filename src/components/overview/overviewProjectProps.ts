import { useLayoutEffect, useRef, useCallback } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { ProjectView, Priority } from "../../types";
import type { OverviewPageProps } from "../OverviewPage";
import type { GroupByMode, SortKey, ToggleableColKey } from "../../lib/overviewUtils";
import type { ClickVsDoubleClickController } from "../../lib/clickVsDoubleClick";

type MenuPosition = { top: number; left: number; openUp: boolean };

export interface OverviewProjectProps extends Pick<OverviewPageProps,
  "stealthOverview" | "crossEngineAlerts" | "t3ActivityMap" | "onOpenProject" |
  "onQuickChangePriority" | "onCompleteNextChange" | "onBatchDone" | "onToast" |
  "onOpenEditor" | "onOpenTerminal" | "onRemoveProject"> {
  p: ProjectView;
  checked: boolean;
  inspected: boolean;
  canManualReorder: boolean;
  draggingProjectId: string | null;
  dragOver: boolean;
  rowGesture: ClickVsDoubleClickController<string>;
  setDraggingProjectId: (id: string | null) => void;
  setDragOverProjectId: (id: string | null) => void;
  handleProjectDrop: (target: ProjectView) => Promise<void>;
  setContextMenu: (menu: { project: ProjectView; x: number; y: number } | null) => void;
  batchMode: boolean;
  toggleOne: (id: string) => void;
  sortKey: SortKey;
  groupBy: GroupByMode;
  tagFilter: string | null;
  setTagFilter: Dispatch<SetStateAction<string | null>>;
  compactHealthMode: boolean;
  claudeEnabled: boolean;
  t3Enabled: boolean;
  archiveBusy: boolean;
  handleArchiveAction: (list: ProjectView[], archive: boolean) => Promise<void>;
}

export interface OverviewRowProps extends OverviewProjectProps, Pick<OverviewPageProps,
  "onStealthChanged" | "onOpenProjectInSessions" | "onQuickChangeStage" |
  "onQuickAddChange" | "onContinueClaude"> {
  menuOpen: boolean;
  engineMenuOpen: boolean;
  visibleCols: Record<ToggleableColKey, boolean>;
  setRowMenu: (menu: (MenuPosition & { projectId: string }) | null) => void;
  setClaudeMenu: (menu: (MenuPosition & { project: ProjectView }) | null) => void;
  setGroupPicker: (value: null) => void;
  setQuickAddTitle: (title: string) => void;
  setQuickAddPriority: (priority: Priority) => void;
  setQuickAddTarget: (target: ProjectView) => void;
}

// Keep event handlers stable while reading the latest selection and drag state.
export function useItemHandler<T extends unknown[], R>(handler: (...args: T) => R) {
  const current = useRef(handler);
  useLayoutEffect(() => { current.current = handler; }, [handler]);
  return useCallback((...args: T) => current.current(...args), []);
}
