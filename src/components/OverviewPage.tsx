import { OverviewProjectRow } from "./overview/OverviewProjectRow";
import { OverviewProjectCard } from "./overview/OverviewProjectCard";
import { OverviewBatchBar } from "./overview/OverviewBatchBar";
import {
  OverviewArchivedDrawer,
  OverviewArchivedSearchHits,
} from "./overview/OverviewArchivedDrawer";
import { OverviewProjectOverlays } from "./overview/OverviewContextMenu";
import {
  OverviewEmptyState,
  buildActiveFilterSummary,
} from "./overview/OverviewEmptyState";
import { useItemHandler } from "./overview/overviewProjectProps";
import { InlineSelectPopover } from "./InlineSelectPopover";
import { isArchived, runArchive, staleDays } from "../lib/archive";
import { effectiveLastActiveTs } from "../lib/overviewUtils";
import { useDeepBody } from "./SessionSearch";
import {
  Archive,
  ArrowUpDown,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Edit3,
  Filter,
  FolderPlus,
  Layers,
  LayoutGrid,
  Plus,
  SlidersHorizontal,
  Star,
  Table as TableIcon,
  X,
} from "lucide-react";
import {
  createContext,
  memo,
  useContext,
  Suspense,
  lazy,
  useEffect,
  useLayoutEffect,
  useCallback,
  useDeferredValue,
  useMemo,
  useRef,
  useState,
} from "react";
import { api } from "../api";
import {
  useClickVsDoubleClick,
} from "../lib/clickVsDoubleClick";
import type { CrossEngineAlertSummary } from "../lib/unifiedRadar";
// Keep each layout boundary outside the table. Containing individual cells
// or rows invalidates the entire table during scrolling in WebView2.
function BatchedProjectTable({ columns, minWidth, children }: {
  columns: React.ReactElement;
  minWidth: number;
  children: React.ReactElement[];
}) {
  const size = children.length > 100 ? 20 : 100;
  return (
    <div data-testid="overview-table" style={{ minWidth }}>
      {Array.from({ length: Math.ceil(children.length / size) }, (_, index) => {
        const batch = children.slice(index * size, (index + 1) * size);
        return (
          <div
            key={index}
            className="pm-lazy-project"
            style={{ containIntrinsicBlockSize: `auto ${batch.length * 40}px` }}
          >
            <table className="w-full table-fixed border-collapse text-left text-sm">
              {columns}
              <tbody className="divide-y divide-[var(--border-hairline)]/70">
                {batch}
              </tbody>
            </table>
          </div>
        );
      })}
    </div>
  );
}

const BatchApplyPresetModal = lazy(() =>
  import("./ai-config/PresetManagerModal").then((m) => ({
    default: m.BatchApplyPresetModal,
  }))
);
const BatchMissionModal = lazy(() =>
  import("./BatchMissionModal").then((m) => ({
    default: m.BatchMissionModal,
  }))
);
import {
  PRIORITY_META,
  STAGE_META,
  STAGE_ORDER,
  projectTitle,
  type AgentStealthOverview,
  type AiEngine,
  type LifecycleStage,
  type Priority,
  type ProjectView,
  type ScanProgressEvent,
  type T3ProjectActivitySummary,
} from "../types";
import {
  BUILTIN_OVERVIEW_VIEWS,
  COL_LIMITS,
  DEFAULT_VISIBLE_COLS,
  FOCUS_VISIBLE_COLS,
  GOVERNANCE_VISIBLE_COLS,
  GROUP_BY_OPTIONS,
  TOGGLEABLE_COLS,
  WORKBENCH_TEMP_FILTERS,
  buildProjectGroups,
  describeProjectActivity,
  describeProjectTemperature,
  hasAnyHealthAttention,
  isGovernanceColsActive,
  matchesSavedView,
  sortProjects,
  tagChipClass,
  type ColKey,
  type GroupByMode,
  type OverviewSavedView,
  type SortKey,
  type ToggleableColKey,
} from "../lib/overviewUtils";
import {
  matchesHealthFilter,
  type HealthFilter,
} from "../lib/promptBundle";
import { getProjectStealthStats } from "../lib/stealthUtils";
import type { ConfirmState } from "./ConfirmModal";
import { OverviewConversationHitsStrip } from "./OverviewConversationHitsStrip";
import { detectBatchRemediationPlans } from "../lib/remediationPrompt";
import { RemediationPromptModal } from "./report/RemediationPromptModal";
import { resolveEffectiveEngine, launchEngineContinue } from "../lib/aiEngine";
import type { ProjectTemperatureTier } from "../lib/reportInsights";

const HEALTH_GROUPS: {
  title: string;
  items: { id: HealthFilter; label: string }[];
}[] = [
  {
    title: "开发环境",
    items: [
      { id: "missing_init", label: "缺 AI Init" },
      { id: "init_stale", label: "AI Init 需更新" },
      { id: "missing_bg_isolation", label: "未配 bg:none" },
      { id: "missing_codegraph", label: "缺 CodeGraph" },
      { id: "stale_codegraph", label: "索引滞后" },
      { id: "missing_git", label: "缺 Git" },
      { id: "dirty_git", label: "Git 有未提交" },
    ],
  },
  {
    title: "交付与状态",
    items: [
      { id: "missing_github", label: "未推 GitHub" },
      { id: "unpushed_commits", label: "有未推送提交" },
      { id: "needs_review", label: "待 Review" },
      { id: "missing_path", label: "路径失效" },
    ],
  },
];

const HEALTH_LABEL_MAP: Record<HealthFilter, string> = {
  missing_init: "缺 AI Init",
  init_stale: "AI Init 需更新",
  missing_bg_isolation: "未配 bg:none",
  missing_codegraph: "缺 CodeGraph",
  stale_codegraph: "索引滞后",
  missing_git: "缺 Git",
  dirty_git: "Git 有未提交",
  missing_github: "未推 GitHub",
  unpushed_commits: "有未推送提交",
  needs_review: "待 Review",
  missing_path: "路径失效",
};

const COL_WIDTHS_STORAGE_KEY = "ai-pm-overview-col-overrides-v3";
const COL_VISIBLE_STORAGE_KEY = "ai-pm-overview-col-visible-v2";
const GROUP_BY_STORAGE_KEY = "ai-pm-overview-group-by-v1";

function loadSavedColOverrides(): Partial<Record<ColKey, number>> {
  try {
    const raw = window.localStorage.getItem(COL_WIDTHS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Partial<Record<ColKey, number>>;
    const clean: Partial<Record<ColKey, number>> = {};
    (Object.keys(COL_LIMITS) as ColKey[]).forEach((k) => {
      const val = parsed[k];
      if (typeof val === "number" && Number.isFinite(val)) {
        clean[k] = Math.min(
          COL_LIMITS[k].max,
          Math.max(COL_LIMITS[k].min, Math.round(val))
        );
      }
    });
    return clean;
  } catch {
    return {};
  }
}

function loadSavedVisibleCols(): Record<ToggleableColKey, boolean> {
  const base = { ...DEFAULT_VISIBLE_COLS };
  try {
    const raw = window.localStorage.getItem(COL_VISIBLE_STORAGE_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw) as Partial<Record<ToggleableColKey, boolean>>;
    for (const { key } of TOGGLEABLE_COLS) {
      if (typeof parsed[key] === "boolean") {
        base[key] = parsed[key] as boolean;
      }
    }
  } catch {
    // ignore invalid localStorage data
  }
  return base;
}

function loadSavedGroupBy(): GroupByMode {
  try {
    const v = window.localStorage.getItem(GROUP_BY_STORAGE_KEY);
    if (
      v === "none" ||
      v === "custom" ||
      v === "kind" ||
      v === "priority" ||
      v === "stage"
    ) {
      return v;
    }
  } catch {}
  return "none";
}

const SORT_STORAGE_KEY = "ai-pm-overview-sort-v1";
const VIEW_MODE_STORAGE_KEY = "ai-pm-overview-view-mode-v1";
const SAVED_VIEWS_STORAGE_KEY = "ai-pm-overview-saved-views-v1";

const OVERVIEW_UI_KEY = "ai-pm-overview-ui-v1";

interface OverviewUiSnapshot {
  search: string;
  stageFilter: LifecycleStage | "all";
  includeArchived?: boolean;
  starredOnly?: boolean;
  healthFilter: HealthFilter | null;
  attentionOnly?: boolean;
  temperatureFilter?: ProjectTemperatureTier | null;
  agentFilter: "live" | "in_agent_view" | "hidden" | null;
  tagFilter?: string | null;
  viewMode: "table" | "card";
  selectedIds: string[];
  scrollTop: number;
}

function loadSavedViews(): OverviewSavedView[] {
  try {
    const raw = window.localStorage.getItem(SAVED_VIEWS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (v): v is OverviewSavedView =>
          Boolean(v) && typeof v.id === "string" && typeof v.name === "string"
      );
    }
  } catch {}
  return [];
}

function loadSavedViewMode(
  fallback?: "table" | "card"
): "table" | "card" {
  try {
    const v = window.localStorage.getItem(VIEW_MODE_STORAGE_KEY);
    if (v === "table" || v === "card") return v;
  } catch {}
  return fallback ?? "table";
}

function loadOverviewUi(): Partial<OverviewUiSnapshot> {
  try {
    const raw = window.sessionStorage.getItem(OVERVIEW_UI_KEY);
    return raw ? (JSON.parse(raw) as Partial<OverviewUiSnapshot>) : {};
  } catch {
    return {};
  }
}

function loadSavedSort(): SortKey {
  try {
    const v = window.localStorage.getItem(SORT_STORAGE_KEY);
    if (
      v === "active" ||
      v === "manual" ||
      v === "priority" ||
      v === "changes" ||
      v === "updated" ||
      v === "name"
    ) {
      return v;
    }
  } catch {}
  return "active";
}

export interface OverviewPageProps {
  projects: ProjectView[];
  defaultAiEngine?: AiEngine;
  enabledAiEngines?: AiEngine[];
  stealthOverview: AgentStealthOverview | null;
  t3ActivityMap?: Record<string, T3ProjectActivitySummary>;
  crossEngineAlerts?: CrossEngineAlertSummary | null;
  onStealthChanged: () => void;
  inspectedProjectId?: string | null;
  onOpenProject: (id: string) => void;
  onDeepOpenProject?: (id: string) => void;
  onOpenProjectInSessions?: (p: ProjectView, engine?: AiEngine) => void;
  onQuickChangeStage: (id: string, stage: LifecycleStage) => void;
  onQuickChangePriority: (id: string, priority: Priority) => void;
  onQuickChangeGroup: (id: string, groupName: string | null) => void;
  onTogglePin: (p: ProjectView) => void;
  starredProjectIds?: Set<string>;
  onToggleStar?: (p: ProjectView) => void;
  onBatchSetStar?: (targets: ProjectView[], starred: boolean) => Promise<void> | void;
  onToggleProtectProject?: (p: ProjectView) => void;
  onToggleHideProject?: (p: ProjectView) => void;
  onCompleteNextChange?: (p: ProjectView) => void;
  onNewProject: () => void;
  onAddManualProject: () => void;
  onOpenChangePool: () => void;
  onOpenStaleArchive?: () => void;
  onQuickCaptureForProject?: (projectId: string) => void;
  onRemoveProject: (p: ProjectView) => void;
  onOpenExplorer: (path: string) => void;
  onOpenEditor: (path: string) => void;
  onOpenTerminal: (path: string) => void;
  onContinueClaude?: (path: string) => void;
  onConfirm: (cfg: ConfirmState) => void;
  onBatchDone: (fastOnly?: boolean) => void;
  scanning?: boolean;
  scanCancelling?: boolean;
  scanProgress?: ScanProgressEvent | null;
  onScanAll?: () => void;
  onCancelScan?: () => void;
  onBatchProjectsLinked?: (
    projectIds: string[],
    opts: { stage?: LifecycleStage; isHidden?: boolean }
  ) => void;
  onOpenT3Thread?: (threadId: string) => void;
  t3HomeOverride?: string | null;
  staleArchiveDays?: number;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}

function useOverviewSearch(initialSearch: string) {
  const [search, setSearch] = useState(initialSearch);
  const searchBody = useDeepBody(search);
  return { search, setSearch, searchBody };
}

const OverviewSearchContext = createContext<ReturnType<typeof useOverviewSearch> | null>(null);

function OverviewSearchInput() {
  const { search, setSearch, searchBody } = useContext(OverviewSearchContext)!;
  return (
    <div className="relative">
      <Filter className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
      <input
        type="text"
        data-search-input
        value={search}
        onKeyDown={searchBody.onKeyDown}
        onChange={(e) => setSearch(e.target.value)}
        placeholder="筛选当前列表…"
        className="h-7 w-44 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] pr-6 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-[width,border-color] duration-150 focus:w-56 focus:border-[var(--accent)] focus:outline-none"
      />
      {search && (
        <button
          type="button"
          onClick={() => setSearch("")}
          className="absolute top-1/2 right-2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}

function OverviewSearchHits(props: Pick<OverviewPageProps,
  "projects" | "t3HomeOverride" | "onOpenProject" | "onOpenT3Thread" | "onStealthChanged" | "onToast"
>) {
  const { search, searchBody } = useContext(OverviewSearchContext)!;
  return <OverviewConversationHitsStrip {...props} query={search} body={searchBody} />;
}

// Only the input and IPC strip subscribe to live keystrokes. The large table
// and card trees receive the deferred value and skip the urgent render.
export function OverviewPage(props: OverviewPageProps) {
  const [initialUi] = useState(loadOverviewUi);
  const live = useOverviewSearch("");
  const search = useDeferredValue(live.search);
  return (
    <OverviewSearchContext.Provider value={live}>
      <OverviewContent
        {...props}
        initialUi={initialUi}
        search={search}
        setSearch={live.setSearch}
      />
    </OverviewSearchContext.Provider>
  );
}

const OverviewContent = memo(function OverviewContent({
  initialUi,
  search,
  setSearch,
  projects,
  defaultAiEngine = "claude",
  enabledAiEngines = ["claude", "agy", "t3"],
  stealthOverview,
  t3ActivityMap,
  crossEngineAlerts = null,
  onStealthChanged,
  inspectedProjectId = null,
  onOpenProject,
  onDeepOpenProject,
  onOpenProjectInSessions,
  onQuickChangeStage,
  onQuickChangePriority,
  onQuickChangeGroup,
  onTogglePin,
  starredProjectIds,
  onToggleStar,
  onBatchSetStar,
  onToggleProtectProject,
  onToggleHideProject,
  onCompleteNextChange,
  onNewProject,
  onAddManualProject,
  onOpenChangePool,
  onOpenStaleArchive,
  onQuickCaptureForProject,
  onRemoveProject,
  onOpenExplorer,
  onOpenEditor,
  onOpenTerminal,
  onContinueClaude,
  onConfirm,
  onBatchDone,
  scanning = false,
  scanCancelling = false,
  scanProgress = null,
  onScanAll,
  onCancelScan,
  onBatchProjectsLinked,
  onOpenT3Thread,
  t3HomeOverride,
  staleArchiveDays,
  onToast,
}: OverviewPageProps & {
  initialUi: Partial<OverviewUiSnapshot>;
  search: string;
  setSearch: (value: string) => void;
}) {
  const claudeEnabled = enabledAiEngines.includes("claude");
  const agyEnabled = enabledAiEngines.includes("agy");
  const t3Enabled = enabledAiEngines.includes("t3");
  const codexEnabled = enabledAiEngines.includes("codex");
  const rowGesture = useClickVsDoubleClick<string>(
    (id) => onOpenProject(id),
    (id) => (onDeepOpenProject ?? onOpenProject)(id)
  );
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const tableHeaderScrollRef = useRef<HTMLDivElement | null>(null);
  const tableBodyScrollRef = useRef<HTMLDivElement | null>(null);
  const scrollTopRef = useRef<number>(initialUi.scrollTop ?? 0);
  const scrollRestored = useRef(false);
  const [tableHeaderStuck, setTableHeaderStuck] = useState(
    (initialUi.scrollTop ?? 0) > 2
  );
  const [headerScrollbarPad, setHeaderScrollbarPad] = useState(0);

  const [filterOpen, setFilterOpen] = useState(false);
  const filterRef = useRef<HTMLDivElement | null>(null);
  const [displayOpen, setDisplayOpen] = useState(false);
  const displayRef = useRef<HTMLDivElement | null>(null);
  const [projectMenu, setProjectMenu] = useState<{
    project: ProjectView;
    x: number;
    y: number;
  } | null>(null);
  const openProjectMenu = useCallback(
    (project: ProjectView, x: number, y: number) => {
      setFilterOpen(false);
      setDisplayOpen(false);
      setProjectMenu({ project, x, y });
    },
    []
  );
  const [groupPicker, setGroupPicker] = useState<{
    projectId: string;
    x: number;
    y: number;
  } | null>(null);
  const [groupPickerDraft, setGroupPickerDraft] = useState("");
  const [tagPicker, setTagPicker] = useState<{
    projectId: string;
    x: number;
    y: number;
  } | null>(null);
  const [tagPickerDraft, setTagPickerDraft] = useState("");
  const [customViews, setCustomViews] =
    useState<OverviewSavedView[]>(loadSavedViews);
  const [saveViewOpen, setSaveViewOpen] = useState(false);
  const [saveViewName, setSaveViewName] = useState("");
  const [batchPicker, setBatchPicker] = useState<
    "stage" | "priority" | "more" | null
  >(null);

  useEffect(() => {
    if (
      !filterOpen &&
      !displayOpen &&
      !groupPicker &&
      !tagPicker &&
      !batchPicker
    )
      return;
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (filterOpen && filterRef.current && !filterRef.current.contains(target)) {
        setFilterOpen(false);
      }
      if (
        displayOpen &&
        displayRef.current &&
        !displayRef.current.contains(target)
      ) {
        setDisplayOpen(false);
      }
      if (groupPicker) {
        const el = e.target as HTMLElement | null;
        if (!el?.closest("[data-group-picker]")) {
          setGroupPicker(null);
        }
      }
      if (tagPicker) {
        const el = e.target as HTMLElement | null;
        if (!el?.closest("[data-tag-picker]")) {
          setTagPicker(null);
        }
      }
      if (batchPicker) {
        const el = e.target as HTMLElement | null;
        if (!el?.closest("[data-batch-picker]")) {
          setBatchPicker(null);
        }
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setFilterOpen(false);
        setDisplayOpen(false);
        setGroupPicker(null);
        setTagPicker(null);
        setBatchPicker(null);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [
    filterOpen,
    displayOpen,
    groupPicker,
    tagPicker,
    batchPicker,
  ]);

  const [viewMode, setViewMode] = useState<"table" | "card">(() =>
    loadSavedViewMode(
      initialUi.viewMode === "card" ? "card" : "table"
    )
  );
  const [stageFilter, setStageFilter] = useState<LifecycleStage | "all">(
    initialUi.stageFilter && initialUi.stageFilter !== "archived"
      ? initialUi.stageFilter
      : "all"
  );
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [archivedSelectedIds, setArchivedSelectedIds] = useState<Set<string>>(
    () => new Set()
  );
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [showArchivedInMain, setShowArchivedInMain] = useState<boolean>(
    Boolean(initialUi.includeArchived)
  );
  const [starredOnly, setStarredOnly] = useState<boolean>(
    Boolean(initialUi.starredOnly)
  );
  const effectiveStaleDays = staleArchiveDays ?? staleDays();
  const [healthFilter, setHealthFilter] = useState<HealthFilter | null>(
    initialUi.healthFilter ?? null
  );
  const [attentionOnly, setAttentionOnly] = useState<boolean>(
    initialUi.attentionOnly ?? false
  );
  const [temperatureFilter, setTemperatureFilter] =
    useState<ProjectTemperatureTier | null>(
      initialUi.temperatureFilter ?? null
    );
  const [agentFilter, setAgentFilter] = useState<
    "live" | "in_agent_view" | "hidden" | null
  >(initialUi.agentFilter ?? null);
  const [tagFilter, setTagFilter] = useState<string | null>(
    initialUi.tagFilter ?? null
  );
  const [sortKey, setSortKey] = useState<SortKey>(loadSavedSort);
  const [groupBy, setGroupBy] = useState<GroupByMode>(loadSavedGroupBy);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(
    () => new Set()
  );
  const [renamingGroup, setRenamingGroup] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [batchMode, setBatchMode] = useState<boolean>(
    () => (initialUi.selectedIds?.length ?? 0) > 0
  );
  const [selectedIds, setSelectedIds] = useState<Set<string>>(
    () => new Set(initialUi.selectedIds ?? [])
  );
  const [draggingProjectId, setDraggingProjectId] = useState<string | null>(null);
  const [dragOverProjectId, setDragOverProjectId] = useState<string | null>(null);
  const [batchGroupInput, setBatchGroupInput] = useState("");
  const [batchPresetOpen, setBatchPresetOpen] = useState(false);
  const [batchMissionOpen, setBatchMissionOpen] = useState(false);
  const [visibleCols, setVisibleCols] = useState<
    Record<ToggleableColKey, boolean>
  >(loadSavedVisibleCols);
  const [colOverrides, setColOverrides] = useState<
    Partial<Record<ColKey, number>>
  >(loadSavedColOverrides);
  const [resizingCol, setResizingCol] = useState<ColKey | null>(null);
  const colOverridesRef = useRef(colOverrides);
  colOverridesRef.current = colOverrides;

  useEffect(() => {
    try {
      window.localStorage.setItem(
        COL_WIDTHS_STORAGE_KEY,
        JSON.stringify(colOverrides)
      );
    } catch {
      // ignore storage quota errors
    }
  }, [colOverrides]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        COL_VISIBLE_STORAGE_KEY,
        JSON.stringify(visibleCols)
      );
    } catch {}
  }, [visibleCols]);

  useEffect(() => {
    try {
      window.localStorage.setItem(GROUP_BY_STORAGE_KEY, groupBy);
    } catch {}
  }, [groupBy]);

  const pendingUiSave = useRef<(() => void) | null>(null);
  useEffect(() => () => { pendingUiSave.current?.(); }, []);

  // Persist filter/search/selection so navigating into a project and back keeps context
  useEffect(() => {
    const save = () => {
      const snapshot: OverviewUiSnapshot = {
        search,
        stageFilter,
        includeArchived: showArchivedInMain,
        starredOnly,
        healthFilter,
        attentionOnly,
        temperatureFilter,
        agentFilter,
        tagFilter,
        viewMode,
        selectedIds: [...selectedIds],
        scrollTop: scrollTopRef.current,
      };
      try {
        window.sessionStorage.setItem(OVERVIEW_UI_KEY, JSON.stringify(snapshot));
      } catch {
        // ignore storage quota errors
      }
    };
    pendingUiSave.current = save;
    const timer = window.setTimeout(() => {
      save();
      pendingUiSave.current = null;
    }, 300);
    return () => window.clearTimeout(timer);
  }, [
    search,
    stageFilter,
    showArchivedInMain,
    starredOnly,
    healthFilter,
    attentionOnly,
    temperatureFilter,
    agentFilter,
    tagFilter,
    viewMode,
    selectedIds,
  ]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        SAVED_VIEWS_STORAGE_KEY,
        JSON.stringify(customViews)
      );
    } catch {}
  }, [customViews]);

  // Wait until projects have loaded, otherwise the empty list clamps scrollTop to 0.
  useLayoutEffect(() => {
    if (scrollRestored.current || projects.length === 0 || !scrollRef.current) return;
    scrollRef.current.scrollTop = scrollTopRef.current;
    setTableHeaderStuck(scrollRef.current.scrollTop >= 16);
    scrollRestored.current = true;
  }, [projects]);

  const scrollSaveTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (scrollSaveTimerRef.current !== null) {
        window.clearTimeout(scrollSaveTimerRef.current);
      }
    };
  }, []);

  const handleContentScroll = (e: React.UIEvent<HTMLDivElement>) => {
    if (e.currentTarget.clientHeight === 0) return;
    const nextTop = e.currentTarget.scrollTop;
    const nextStuck = nextTop > 2;
    setTableHeaderStuck((prev) => (prev === nextStuck ? prev : nextStuck));
    if (projectMenu && Math.abs(nextTop - scrollTopRef.current) > 4) {
      setProjectMenu(null);
    }
    scrollTopRef.current = nextTop;
    if (scrollSaveTimerRef.current !== null) {
      window.clearTimeout(scrollSaveTimerRef.current);
    }
    scrollSaveTimerRef.current = window.setTimeout(() => {
      scrollSaveTimerRef.current = null;
      try {
        const raw = window.sessionStorage.getItem(OVERVIEW_UI_KEY);
        const snapshot = raw ? JSON.parse(raw) : {};
        snapshot.scrollTop = scrollTopRef.current;
        window.sessionStorage.setItem(OVERVIEW_UI_KEY, JSON.stringify(snapshot));
      } catch {
        // ignore storage quota errors
      }
    }, 250);
  };

  const handleTableBodyScroll = (e: React.UIEvent<HTMLDivElement>) => {
    if (tableHeaderScrollRef.current) {
      tableHeaderScrollRef.current.scrollLeft = e.currentTarget.scrollLeft;
    }
  };

  const handleTableHeaderWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (Math.abs(e.deltaX) > 0 && tableBodyScrollRef.current) {
      tableBodyScrollRef.current.scrollLeft += e.deltaX;
    }
  };

  const startResize = (key: ColKey, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const thEl = (e.currentTarget as HTMLElement).closest("th");
    const measuredW = thEl ? Math.round(thEl.getBoundingClientRect().width) : 0;
    const startW =
      colOverridesRef.current[key] ??
      (measuredW > 0 ? measuredW : COL_LIMITS[key].defaultWidth);
    const { min, max } = COL_LIMITS[key];
    setResizingCol(key);
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";

    const onMove = (ev: MouseEvent) => {
      const next = Math.min(
        max,
        Math.max(min, Math.round(startW + (ev.clientX - startX)))
      );
      setColOverrides((prev) =>
        prev[key] === next ? prev : { ...prev, [key]: next }
      );
    };

    const onUp = () => {
      setResizingCol(null);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const isColVisible = (key: ColKey): boolean => {
    if (key === "project" || key === "actions") return true;
    return visibleCols[key];
  };

  const activeTableCols = useMemo(
    () =>
      (
        [
          ["project", "项目", "text-left"],
          ["priority", "优先级", "text-center"],
          ["stage", "阶段", "text-left"],
          ["health", "环境", "text-left"],
          ["delivery", "交付", "text-left"],
          ["focus", "下一步", "text-left"],
          ["active", "活跃", "text-left"],
          ["changes", "待改", "text-center"],
          ["actions", "", "text-right"],
        ] as const
      ).filter(([key]) => isColVisible(key)),
    [visibleCols]
  );

  const hasCustomColWidths = Object.keys(colOverrides).length > 0;
  const colStyleFor = (key: ColKey): React.CSSProperties => {
    const override = colOverrides[key];
    if (override !== undefined) {
      return { width: `${override}px` };
    }
    const spec = COL_LIMITS[key];
    if (spec.flex) {
      return { minWidth: `${spec.min}px` };
    }
    return { width: `${spec.defaultWidth}px` };
  };

  const tableMinWidthPx = useMemo(() => {
    return (
      (batchMode ? 32 : 0) +
      activeTableCols.reduce((sum, [key]) => {
        const spec = COL_LIMITS[key];
        return sum + (colOverrides[key] ?? (spec.flex ? spec.min : spec.defaultWidth));
      }, 0)
    );
  }, [activeTableCols, colOverrides, batchMode]);

  useLayoutEffect(() => {
    const bodyEl = tableBodyScrollRef.current;
    if (tableHeaderScrollRef.current && bodyEl) {
      tableHeaderScrollRef.current.scrollLeft = bodyEl.scrollLeft;
    }
    if (!bodyEl || viewMode !== "table") {
      setHeaderScrollbarPad(0);
      return;
    }
    const syncPad = () => {
      const sbw = Math.max(0, bodyEl.offsetWidth - bodyEl.clientWidth);
      setHeaderScrollbarPad((prev) => (prev === sbw ? prev : sbw));
    };
    syncPad();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncPad);
    ro.observe(bodyEl);
    return () => ro.disconnect();
  }, [activeTableCols, colOverrides, batchMode, viewMode, projects.length]);

  const colsCustomized = useMemo(
    () =>
      TOGGLEABLE_COLS.some(
        (c) => visibleCols[c.key] !== DEFAULT_VISIBLE_COLS[c.key]
      ),
    [visibleCols]
  );

  const governanceColsActive = useMemo(
    () => isGovernanceColsActive(visibleCols),
    [visibleCols]
  );

  const existingGroupNames = useMemo(
    () =>
      Array.from(
        new Set(
          projects
            .map((p) => p.groupName?.trim() ?? "")
            .filter((g) => g.length > 0)
        )
      ).sort((a, b) => a.localeCompare(b, "zh-CN")),
    [projects]
  );

  const stageCounts = useMemo(() => {
    const counts: Record<string, number> = { all: 0 };
    for (const s of STAGE_ORDER) counts[s] = 0;
    for (const p of projects) {
      if (isArchived(p)) { counts.archived++; continue; }
      counts[p.stage] = (counts[p.stage] ?? 0) + 1;
      counts.all += 1;
    }
    return counts;
  }, [projects, stealthOverview]);


  const agentCounts = useMemo(() => {
    let live = 0;
    let inView = 0;
    let hidden = 0;
    for (const p of projects) {
      if (isArchived(p)) continue;
      const stats = getProjectStealthStats(stealthOverview, p.path);
      if (stats.liveCount > 0) live += 1;
      if (stats.visible.length > 0) inView += 1;
      if (stats.hidden.length > 0) hidden += 1;
    }
    return { live, inView, hidden };
  }, [projects, stealthOverview]);

  const summaryStats = useMemo(() => {
    const visibleMain = projects.filter(
      (p) =>
        !isArchived(p)
    );
    const pendingChanges = visibleMain.reduce(
      (sum, p) => sum + p.openChangeCount + p.inProgressChangeCount,
      0
    );
    const highChanges = visibleMain.reduce(
      (sum, p) => sum + p.highPriorityCount,
      0
    );
    return {
      total: visibleMain.length,
      active: stageCounts.active ?? 0,
      pendingChanges,
      highChanges,
    };
  }, [projects, stageCounts, stealthOverview]);

  useEffect(() => {
    try {
      window.localStorage.setItem(SORT_STORAGE_KEY, sortKey);
    } catch {}
  }, [sortKey]);


  useEffect(() => {
    try {
      window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, viewMode);
    } catch {}
  }, [viewMode]);

  const allTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of projects) {
      if (isArchived(p)) continue;
      for (const raw of p.tags) {
        const t = raw.trim();
        if (!t) continue;
        counts.set(t, (counts.get(t) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort(
        (a, b) => b.count - a.count || a.tag.localeCompare(b.tag, "zh-CN")
      );
  }, [projects]);

  const builtinViewCounts = useMemo(() => {
    const main = projects.filter(
      (p) =>
        !isArchived(p)
    );
    return {
      "builtin:all": main.length,
      "builtin:active_core": main.filter((p) => p.stage === "active").length,
      "builtin:live_agents": main.filter(
        (p) => describeProjectActivity(p, stealthOverview, t3ActivityMap).liveTier > 0
      ).length,
      "builtin:needs_attention": main.filter((p) =>
        hasAnyHealthAttention(p)
      ).length,
      "builtin:starred": projects.filter(
        (p) => Boolean(starredProjectIds?.has(p.id)) && !p.isHidden
      ).length,
      "builtin:everything": projects.length,
    } as Record<string, number>;
  }, [projects, stealthOverview, t3ActivityMap, starredProjectIds]);

  const currentViewSnapshot = useMemo(
    () => ({
      search,
      stageFilter,
      includeArchived: showArchivedInMain,
      starredOnly,
      healthFilter,
      attentionOnly,
      temperatureFilter,
      agentFilter,
      tagFilter,
      groupBy,
      sortKey,
      viewMode,
    }),
    [
      search,
      stageFilter,
      showArchivedInMain,
      starredOnly,
      healthFilter,
      attentionOnly,
      temperatureFilter,
      agentFilter,
      tagFilter,
      groupBy,
      sortKey,
      viewMode,
    ]
  );

  const applySavedView = (v: OverviewSavedView) => {
    setSearch(v.search ?? "");
    setStageFilter(v.stageFilter ?? "all");
    setShowArchivedInMain(Boolean(v.includeArchived));
    setStarredOnly(Boolean(v.starredOnly));
    setHealthFilter(v.healthFilter ?? null);
    setAttentionOnly(Boolean(v.attentionOnly));
    setTemperatureFilter(v.temperatureFilter ?? null);
    setAgentFilter(v.agentFilter ?? null);
    setTagFilter(v.tagFilter ?? null);
    if (v.groupBy !== undefined) setGroupBy(v.groupBy);
    if (v.sortKey !== undefined) setSortKey(v.sortKey);
    if (v.viewMode === "table" || v.viewMode === "card") {
      setViewMode(v.viewMode);
    }
  };

  const handleSaveCurrentView = () => {
    const clean = saveViewName.trim();
    if (!clean) return;
    const view: OverviewSavedView = {
      id: `custom:${Date.now()}`,
      name: clean,
      search: search.trim(),
      stageFilter,
      includeArchived: showArchivedInMain,
      starredOnly,
      healthFilter,
      attentionOnly,
      temperatureFilter,
      agentFilter,
      tagFilter,
      groupBy,
      sortKey,
      viewMode,
    };
    setCustomViews((prev) => [...prev, view]);
    setSaveViewName("");
    setSaveViewOpen(false);
    onToast(`已保存场景视图「${clean}」`, "success");
  };

  const handleDeleteCustomView = (id: string, name: string) => {
    setCustomViews((prev) => prev.filter((v) => v.id !== id));
    onToast(`已删除场景视图「${name}」`, "info");
  };

  const handleUpdateProjectTags = async (
    projectId: string,
    nextTags: string[]
  ) => {
    const dedup = Array.from(
      new Set(nextTags.map((t) => t.trim()).filter(Boolean))
    );
    try {
      await api.updateProject({ id: projectId, tags: dedup });
      onBatchDone(true);
    } catch (err) {
      onToast(`更新标签失败: ${String(err)}`, "error");
    }
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const nowSec = Math.floor(Date.now() / 1000);
    const list = projects.filter((p) => {
      if (starredOnly) {
        if (!starredProjectIds?.has(p.id)) return false;
        if (!q && p.isHidden) return false;
      } else if (!showArchivedInMain && isArchived(p)) {
        return false;
      }
      if (!q && stageFilter !== "all" && p.stage !== stageFilter) return false;
      if (healthFilter && !matchesHealthFilter(p, healthFilter)) {
        return false;
      }
      if (attentionOnly && !hasAnyHealthAttention(p)) {
        return false;
      }
      if (
        temperatureFilter &&
        describeProjectTemperature(p, stealthOverview, nowSec, t3ActivityMap)
          .tier !== temperatureFilter
      ) {
        return false;
      }
      if (tagFilter && !p.tags.includes(tagFilter)) {
        return false;
      }
      const stats = getProjectStealthStats(stealthOverview, p.path);
      if (agentFilter) {
        if (
          agentFilter === "live" &&
          describeProjectActivity(p, stealthOverview, t3ActivityMap).liveTier === 0
        ) {
          return false;
        }
        if (agentFilter === "in_agent_view" && stats.visible.length === 0) {
          return false;
        }
        if (agentFilter === "hidden" && stats.hidden.length === 0) {
          return false;
        }
      }
      if (q) {
        const hay = [
          p.displayName ?? "",
          p.folderName,
          p.path,
          p.groupName ?? "",
          p.currentFocus,
          p.nextChange?.title ?? "",
          p.tags.join(" "),
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return sortProjects(list, sortKey, stealthOverview, t3ActivityMap);
  }, [
    projects,
    search,
    stageFilter,
    showArchivedInMain,
    starredOnly,
    starredProjectIds,
    healthFilter,
    attentionOnly,
    temperatureFilter,
    agentFilter,
    tagFilter,
    stealthOverview,
    t3ActivityMap,
    sortKey,
  ]);

  const continueProject = (p: ProjectView) => {
    const eff = resolveEffectiveEngine(p, { defaultAiEngine, enabledAiEngines });
    void launchEngineContinue(eff, p.path, projectTitle(p))
      .catch((err) => onToast("启动失败：" + String(err), "error"));
  };
  const maintenancePlans = useMemo(() => attentionOnly
    ? detectBatchRemediationPlans({ projects: filtered, rankings: null, report: null })
    : [], [attentionOnly, filtered]);
  const [batchPlans, setBatchPlans] = useState<typeof maintenancePlans>([]);

  const archivedProjects = useMemo(
    () =>
      projects
        .filter(isArchived)
        .sort(
          (a, b) =>
            effectiveLastActiveTs(b, stealthOverview, t3ActivityMap) -
            effectiveLastActiveTs(a, stealthOverview, t3ActivityMap)
        ),
    [projects, stealthOverview, t3ActivityMap]
  );

  const matchedArchivedProjects = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return [];
    return archivedProjects.filter((p) =>
      [
        p.displayName ?? "",
        p.folderName,
        p.path,
        p.groupName ?? "",
        p.currentFocus,
        p.nextChange?.title ?? "",
        p.tags.join(" "),
      ]
        .join(" ")
        .toLowerCase()
        .includes(q)
    );
  }, [archivedProjects, search]);

  const handleArchiveAction = useCallback(
    async (list: ProjectView[], archive: boolean, days?: number) => {
      const targetIds = list
        .filter((p) => isArchived(p) !== archive)
        .map((p) => p.id);
      if (targetIds.length === 0 && !days) return;
      setArchiveBusy(true);
      await runArchive(
        {
          archive,
          projectIds: targetIds,
          staleDays: days,
        },
        onToast,
        () => {
          setSelectedIds(new Set());
          setArchivedSelectedIds(new Set());
          onBatchDone(true);
        }
      );
      setArchiveBusy(false);
    },
    [onToast, onBatchDone]
  );

  const groups = useMemo(
    () => buildProjectGroups(filtered, groupBy),
    [filtered, groupBy]
  );

  const navigableProjects = useMemo(
    () =>
      groups.flatMap((g) =>
        groupBy !== "none" && collapsedGroups.has(g.key) ? [] : g.items
      ),
    [groups, groupBy, collapsedGroups]
  );

  // Keyboard inspection flow: ArrowUp/Down (or J/K) switches right blade, Enter deep-dives
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (
        filterOpen ||
        displayOpen ||
        projectMenu ||
        groupPicker ||
        tagPicker ||
        saveViewOpen ||
        batchPicker
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"]')) return;
      const el = (e.target as HTMLElement | null) ?? (document.activeElement as HTMLElement | null);
      const tag = el?.tagName ?? "";
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        el?.isContentEditable
      ) {
        return;
      }
      if (e.key === "Enter") {
        if (!inspectedProjectId) return;
        if (tag === "BUTTON" || tag === "A") return;
        e.preventDefault();
        (onDeepOpenProject ?? onOpenProject)(inspectedProjectId);
        return;
      }
      if (!e.ctrlKey && !e.metaKey && !e.altKey && inspectedProjectId) {
        const lower = e.key.toLowerCase();
        if (lower === "p") {
          const targetProj = navigableProjects.find(
            (p) => p.id === inspectedProjectId
          );
          if (targetProj) {
            e.preventDefault();
            onTogglePin(targetProj);
            return;
          }
        }
        if (lower === "n" && onQuickCaptureForProject) {
          e.preventDefault();
          onQuickCaptureForProject(inspectedProjectId);
          return;
        }
      }
      const isDown = e.key === "ArrowDown" || e.key === "j" || e.key === "J";
      const isUp = e.key === "ArrowUp" || e.key === "k" || e.key === "K";
      if (!isDown && !isUp) return;
      if (navigableProjects.length === 0) return;
      e.preventDefault();
      const idx = inspectedProjectId
        ? navigableProjects.findIndex((p) => p.id === inspectedProjectId)
        : -1;
      const nextIdx =
        idx < 0
          ? isDown
            ? 0
            : navigableProjects.length - 1
          : isDown
          ? Math.min(navigableProjects.length - 1, idx + 1)
          : Math.max(0, idx - 1);
      const nextProj = navigableProjects[nextIdx];
      if (!nextProj || nextProj.id === inspectedProjectId) return;
      onOpenProject(nextProj.id);
      window.requestAnimationFrame(() => {
        const node = document.querySelector(
          `[data-testid="overview-row-${nextProj.id}"], [data-testid="overview-card-${nextProj.id}"]`
        );
        node?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    navigableProjects,
    inspectedProjectId,
    onOpenProject,
    onDeepOpenProject,
    onTogglePin,
    onQuickCaptureForProject,
    filterOpen,
    displayOpen,
    projectMenu,
    groupPicker,
    tagPicker,
    saveViewOpen,
    batchPicker,
  ]);

  useEffect(() => {
    if (!batchMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (
        filterOpen ||
        displayOpen ||
        projectMenu ||
        groupPicker ||
        tagPicker ||
        saveViewOpen ||
        batchPicker
      ) {
        return;
      }
      setBatchMode(false);
      setSelectedIds(new Set());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    batchMode,
    filterOpen,
    displayOpen,
    projectMenu,
    groupPicker,
    tagPicker,
    saveViewOpen,
    batchPicker,
  ]);

  const toggleBatchMode = () => {
    setBatchMode((prev) => {
      if (prev) setSelectedIds(new Set());
      return !prev;
    });
  };

  const canManualReorder = groupBy === "none";

  const persistVisibleTierReorder = async (
    nextTierIds: string[],
    tierIdSet: Set<string>,
    successMsg?: string
  ) => {
    const fullSorted = sortProjects(projects, sortKey, stealthOverview, t3ActivityMap);
    let cursor = 0;
    const nextFullIds = fullSorted.map((item) =>
      tierIdSet.has(item.id) ? nextTierIds[cursor++] : item.id
    );
    try {
      await api.reorderProjects(nextFullIds);
      const switchedToManual = sortKey !== "manual";
      if (switchedToManual) {
        setSortKey("manual");
      }
      onBatchDone(true);
      onToast(
        switchedToManual
          ? "已切换为「手动排序」并保存顺序"
          : (successMsg ?? "已更新项目顺序"),
        "success"
      );
    } catch (err) {
      onToast(`保存项目排序失败: ${String(err)}`, "error");
    }
  };

  const handleProjectDrop = async (targetProject: ProjectView) => {
    const sourceId = draggingProjectId;
    setDraggingProjectId(null);
    setDragOverProjectId(null);
    if (!canManualReorder || !sourceId || sourceId === targetProject.id) return;
    const sourceProject = filtered.find((item) => item.id === sourceId);
    if (!sourceProject) return;
    if (sourceProject.isPinned !== targetProject.isPinned) {
      onToast("置顶区与普通区各自独立排序；如需跨区请先切换置顶", "info");
      return;
    }
    const sameTier = filtered.filter(
      (item) => item.isPinned === targetProject.isPinned
    );
    const tierIds = sameTier.map((item) => item.id);
    const fromIdx = tierIds.indexOf(sourceId);
    const toIdx = tierIds.indexOf(targetProject.id);
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;
    const nextTierIds = [...tierIds];
    const [moved] = nextTierIds.splice(fromIdx, 1);
    nextTierIds.splice(toIdx, 0, moved);
    await persistVisibleTierReorder(nextTierIds, new Set(tierIds));
  };

  const handleMoveProject = async (
    project: ProjectView,
    direction: "top" | "up" | "down"
  ) => {
    if (!canManualReorder) return;
    const sameTier = filtered.filter(
      (item) => item.isPinned === project.isPinned
    );
    const tierIds = sameTier.map((item) => item.id);
    const idx = tierIds.indexOf(project.id);
    if (idx < 0) return;
    const targetIdx =
      direction === "top" ? 0 : direction === "up" ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= tierIds.length || targetIdx === idx) {
      return;
    }
    const nextTierIds = [...tierIds];
    const [moved] = nextTierIds.splice(idx, 1);
    nextTierIds.splice(targetIdx, 0, moved);
    const label =
      direction === "top"
        ? `已将「${projectTitle(project)}」移至${project.isPinned ? "置顶区" : ""}顶部`
        : direction === "up"
        ? `已将「${projectTitle(project)}」上移一位`
        : `已将「${projectTitle(project)}」下移一位`;
    await persistVisibleTierReorder(nextTierIds, new Set(tierIds), label);
  };

  const toggleGroupCollapsed = (key: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleGroupSelection = (items: ProjectView[]) => {
    const allSelected =
      items.length > 0 && items.every((p) => selectedIds.has(p.id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allSelected) {
        items.forEach((p) => next.delete(p.id));
      } else {
        items.forEach((p) => next.add(p.id));
      }
      return next;
    });
  };

  const handleRenameGroup = async (oldName: string, newName: string) => {
    const trimmed = newName.trim();
    setRenamingGroup(null);
    if (trimmed === oldName) return;
    try {
      const count = await api.renameProjectGroup(oldName, trimmed);
      onBatchDone(true);
      onToast(
        trimmed
          ? `已将分组「${oldName}」重命名为「${trimmed}」（${count} 个项目）`
          : `已解散分组「${oldName}」（${count} 个项目移出分组）`,
        "success"
      );
    } catch (err) {
      onToast(`操作分组失败: ${String(err)}`, "error");
    }
  };

  const selectedList = useMemo(
    () => projects.filter((p) => selectedIds.has(p.id)),
    [projects, selectedIds]
  );

  const allFilteredSelected =
    filtered.length > 0 && filtered.every((p) => selectedIds.has(p.id));

  const toggleAllFiltered = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allFilteredSelected) {
        filtered.forEach((p) => next.delete(p.id));
      } else {
        filtered.forEach((p) => next.add(p.id));
      }
      return next;
    });
  };

  const toggleOne = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleBatchStage = async (nextStage: LifecycleStage) => {
    if (selectedList.length === 0) return;
    setBatchPicker(null);
    const ids = selectedList.map((p) => p.id);
    if (nextStage === "archived") {
      await runArchive({ archive: true, projectIds: ids }, onToast, () => {
        setSelectedIds(new Set());
        onBatchDone(true);
      });
      return;
    }
    const prevSnapshots = selectedList.map((p) => ({ id: p.id, stage: p.stage }));
    try {
      const rep = await api.batchUpdateStage(ids, nextStage);
      setSelectedIds(new Set());
      onBatchDone(true);
      onToast(
        `批量修改阶段完成：成功 ${rep.succeeded} 个（${STAGE_META[nextStage].label}）`,
        "success",
        {
          label: "撤销",
          onClick: async () => {
            try {
              await Promise.all(
                prevSnapshots.map((s) =>
                  api.updateProject({ id: s.id, stage: s.stage })
                )
              );
              onBatchDone(true);
              onToast("已撤销批量阶段修改", "info");
            } catch (err) {
              onToast(`撤销失败: ${String(err)}`, "error");
            }
          },
        }
      );
      if (rep.succeeded > 0) {
        onBatchProjectsLinked?.(ids, { stage: nextStage });
      }
    } catch (err) {
      onToast(`批量改阶段失败: ${String(err)}`, "error");
    }
  };

  const handleBatchPriority = async (nextPriority: Priority) => {
    if (selectedList.length === 0) return;
    setBatchPicker(null);
    const prevSnapshots = selectedList.map((p) => ({
      id: p.id,
      priority: p.priority,
    }));
    try {
      const count = await api.batchUpdatePriority(
        selectedList.map((p) => p.id),
        nextPriority
      );
      setSelectedIds(new Set());
      onBatchDone(true);
      onToast(
        `批量设置优先级完成：${count} 个项目设为「${PRIORITY_META[nextPriority].label}」`,
        "success",
        {
          label: "撤销",
          onClick: async () => {
            try {
              await Promise.all(
                prevSnapshots.map((s) =>
                  api.updateProject({ id: s.id, priority: s.priority })
                )
              );
              onBatchDone(true);
              onToast("已撤销批量优先级修改", "info");
            } catch (err) {
              onToast(`撤销失败: ${String(err)}`, "error");
            }
          },
        }
      );
    } catch (err) {
      onToast(`批量设优先级失败: ${String(err)}`, "error");
    }
  };

  const handleBatchGroup = async (targetGroup?: string | null) => {
    if (selectedList.length === 0) return;
    const raw = targetGroup === undefined ? batchGroupInput : targetGroup;
    const clean = raw?.trim() ? raw.trim() : null;
    try {
      const count = await api.batchUpdateGroup(
        selectedList.map((p) => p.id),
        clean
      );
      setSelectedIds(new Set());
      setBatchGroupInput("");
      onBatchDone(true);
      onToast(
        clean
          ? `已将 ${count} 个项目移入分组「${clean}」`
          : `已将 ${count} 个项目移出分组`,
        "success"
      );
    } catch (err) {
      onToast(`批量分组失败: ${String(err)}`, "error");
    }
  };

  const handleBatchBgIsolation = () => {
    if (selectedList.length === 0) return;
    onConfirm({
      title: `批量写入 worktree.bgIsolation = "none"（${selectedList.length} 个项目）`,
      description:
        "将以无损 JSON 合并方式为所选项目写入该配置（跳过路径失效目录，保留文件内原有其他配置）。请选择写入目标：",
      confirmLabel: "批量写入",
      choices: [
        {
          value: "shared",
          label: ".claude/settings.json（项目共享，默认）",
          description: "与现有项目配置保持一致",
        },
        {
          value: "local",
          label: ".claude/settings.local.json（仅本机生效）",
          description: "不改动仓库共享配置文件",
        },
      ],
      defaultChoice: "shared",
      onConfirm: async (picked) => {
        try {
          const rep = await api.batchSetBgIsolationNone(
            selectedList.map((p) => p.id),
            (picked as "shared" | "local") ?? "shared"
          );
          setSelectedIds(new Set());
          onBatchDone();
          onToast(
            `批量写入完成：成功 ${rep.succeeded}，跳过 ${rep.skipped}，失败 ${rep.failed}`,
            rep.failed > 0 ? "error" : "success"
          );
        } catch (err) {
          onToast(`批量写入失败: ${String(err)}`, "error");
        }
      },
    });
  };

  const handleBatchCodegraph = () => {
    const eligible = selectedList.filter(
      (p) =>
        !p.isMissing &&
        p.projectKind !== "general" &&
        !p.health.codegraph.exists
    );
    if (eligible.length === 0) {
      onToast("所选项目均已建有 CodeGraph 索引或路径失效", "info");
      return;
    }
    onConfirm({
      title: `批量串行执行 codegraph init（${eligible.length} 个项目）`,
      description: `已自动过滤已有索引的项目，将为以下 ${eligible.length} 个项目逐个排队建索引（右下角任务抽屉可查看实时进度）：\n${eligible
        .slice(0, 8)
        .map((p) => `• ${projectTitle(p)}`)
        .join("\n")}${eligible.length > 8 ? `\n...等共 ${eligible.length} 个` : ""}`,
      confirmLabel: "开始排队执行",
      onConfirm: async () => {
        try {
          await api.startBatchCodegraphJob(eligible.map((p) => p.id));
          setSelectedIds(new Set());
          onToast(
            `已启动 ${eligible.length} 个项目的 CodeGraph 串行初始化队列`,
            "info"
          );
        } catch (err) {
          onToast(`启动批量任务失败: ${String(err)}`, "error");
        }
      },
    });
  };

  const itemProps = {
    stealthOverview, crossEngineAlerts, t3ActivityMap, onOpenProject, onQuickChangePriority,
    onCompleteNextChange, onBatchDone, onToast, onOpenEditor, onOpenTerminal, onRemoveProject,
    onToggleStar,
    canManualReorder, draggingProjectId, rowGesture, setDraggingProjectId, setDragOverProjectId,
    openProjectMenu, batchMode, sortKey, groupBy, tagFilter, setTagFilter,
    claudeEnabled, t3Enabled, archiveBusy, handleArchiveAction,
    handleProjectDrop: useItemHandler(handleProjectDrop),
    toggleOne: useItemHandler(toggleOne),
  };
  const rowProps = {
    onStealthChanged, onOpenProjectInSessions, onQuickChangeStage, onQuickCaptureForProject,
    visibleCols,
    onContinueProject: useItemHandler(continueProject),
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      {/* Clean 2-Row Linear/Notion-Style Header */}
      <div className="relative z-20 shrink-0 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-[var(--space-page-x)] py-[var(--space-header-py)]">
        {/* Row 1: Title + Calm Counter on Left; Search + Import + New on Right */}
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-baseline gap-2.5">
            <h1 className="text-[16px] leading-[22px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
              项目
            </h1>
            <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
              <span className="font-mono">
                <strong className="text-[var(--text-primary)]">
                  {filtered.length}
                </strong>
                {filtered.length !==
                  (showArchivedInMain
                    ? projects.length
                    : summaryStats.total) && (
                  <span className="opacity-65">
                    /{showArchivedInMain ? projects.length : summaryStats.total}
                  </span>
                )}
              </span>
              {summaryStats.pendingChanges > 0 && (
                <>
                  <span className="opacity-45">·</span>
                  <button
                    type="button"
                    onClick={onOpenChangePool}
                    className="transition hover:text-[var(--accent)]"
                  >
                    <strong
                      className={`font-mono ${
                        summaryStats.highChanges > 0
                          ? "text-[var(--tone-danger)]"
                          : "text-[var(--accent)]"
                      }`}
                    >
                      {summaryStats.pendingChanges}
                    </strong>{" "}
                    待改
                  </button>
                </>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            {maintenancePlans.length > 0 && (
              <button type="button" data-testid="overview-batch-remediation"
                className="h-7 rounded-lg bg-[var(--accent-soft)] px-2.5 text-xs font-medium text-[var(--accent)] hover:brightness-95"
                onClick={() => setBatchPlans(maintenancePlans)}>
                一键批量整改 ({maintenancePlans.length})
              </button>
            )}
            {/* List Filter */}
            <OverviewSearchInput />

            {/* Fallback manual import (auto-discovery handles everyday projects) */}
            <button
              type="button"
              onClick={onAddManualProject}
              title="手动导入目录（兜底入口：四引擎近期会话与扫描根目录会自动发现）"
              aria-label="手动导入目录"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <FolderPlus className="h-3.5 w-3.5" />
            </button>

            {/* New Project */}
            <button
              type="button"
              onClick={onNewProject}
              className="pm-btn-primary inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-xs font-medium shadow-xs"
            >
              <Plus className="h-3.5 w-3.5" />
              新建
            </button>
          </div>
        </div>

        {/* Row 2: Single-Row Scrollable View Tabs (Left) + Fixed Compact Tools (Right) */}
        <div className="mt-1.5 flex items-center justify-between gap-2">
          {/* Left: Single Unified View Strip (Built-in + Custom Saved Views, never wraps to 3rd row) */}
          <div
            data-testid="overview-saved-views-bar"
            className="pm-no-scrollbar flex min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-x-auto"
          >
            {BUILTIN_OVERVIEW_VIEWS.map((v) => {
              const active = matchesSavedView(currentViewSnapshot, v);
              const count = builtinViewCounts[v.id];
              const isLive = v.id === "builtin:live_agents";
              const isStarView = v.id === "builtin:starred";
              return (
                <button
                  key={v.id}
                  type="button"
                  data-testid={`saved-view-${v.id}`}
                  onClick={() => applySavedView(v)}
                  title={
                    v.id === "builtin:everything"
                      ? "展示全部项目（包含已归档项目）"
                      : v.id === "builtin:all"
                      ? "展示当前未归档的活跃项目"
                      : v.id === "builtin:starred"
                      ? "展示已收藏项目（自动包含已归档项目，不干扰置顶顺序）"
                      : v.id === "builtin:needs_attention"
                      ? "存在 AI Init 滞后、未提交改动、CodeGraph 滞后或待推送/待审查的项目"
                      : undefined
                  }
                  className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium transition ${
                    active
                      ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {isLive && (
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        (count ?? 0) > 0
                          ? "bg-emerald-500"
                          : "bg-[var(--text-muted)]/40"
                      }`}
                    />
                  )}
                  {isStarView && (
                    <Star
                      className={`h-3 w-3 ${
                        active || (count ?? 0) > 0
                          ? "fill-amber-500 text-amber-500"
                          : "text-[var(--text-muted)]/70"
                      }`}
                    />
                  )}
                  <span>{v.name}</span>
                  {typeof count === "number" && (
                    <span className="font-mono text-[11px] opacity-60">
                      {count}
                    </span>
                  )}
                </button>
              );
            })}

            {customViews.map((v) => {
              const active = matchesSavedView(currentViewSnapshot, v);
              return (
                <div
                  key={v.id}
                  className={`inline-flex items-center rounded-lg border text-xs font-medium transition ${
                    active
                      ? "pm-pill-active"
                      : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <button
                    type="button"
                    data-testid={`saved-view-${v.id}`}
                    onClick={() => applySavedView(v)}
                    className="py-0.5 pr-1.5 pl-2"
                  >
                    {v.name}
                  </button>
                  <button
                    type="button"
                    data-testid={`delete-saved-view-${v.id}`}
                    onClick={() => handleDeleteCustomView(v.id, v.name)}
                    title={`删除视图「${v.name}」`}
                    className="rounded-r-lg py-0.5 pr-1.5 pl-0.5 text-[var(--text-muted)] opacity-55 transition hover:text-rose-500 hover:opacity-100"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              );
            })}

            {saveViewOpen ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  handleSaveCurrentView();
                }}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--surface-base)] py-0.5 pr-1 pl-2"
              >
                <input
                  type="text"
                  autoFocus
                  data-testid="save-view-name-input"
                  value={saveViewName}
                  onChange={(e) => setSaveViewName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      setSaveViewOpen(false);
                      setSaveViewName("");
                    }
                  }}
                  placeholder="视图名称..."
                  className="w-24 bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                />
                <button
                  type="submit"
                  data-testid="save-view-submit"
                  disabled={!saveViewName.trim()}
                  className="pm-btn-primary rounded px-2 py-0.5 text-[11px] font-medium disabled:opacity-40"
                >
                  保存
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSaveViewOpen(false);
                    setSaveViewName("");
                  }}
                  className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </form>
            ) : (
              <button
                type="button"
                data-testid="save-view-trigger"
                onClick={() => setSaveViewOpen(true)}
                title="将当前筛选、分组与排序保存为自定义视图"
                className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--accent)]"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {/* Right: Compact Controls — [Focus/Governance Preset] [View Switch] [Filter] [Display] [Batch] */}
          <div className="flex shrink-0 items-center gap-1.5">
            {/* 0. 1-Click Focus vs Governance Table Preset */}
            {viewMode === "table" && (
              <div
                data-testid="overview-cols-preset-switch"
                className="flex h-7 items-center rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px] font-medium"
              >
                <button
                  type="button"
                  data-testid="overview-cols-preset-focus"
                  onClick={() => {
                    setVisibleCols({ ...FOCUS_VISIBLE_COLS });
                    setColOverrides({});
                  }}
                  title="精简列表：5 列低噪视图（正常态零徽章，异常单点提醒）"
                  className={`rounded px-2 py-0.5 transition ${
                    !governanceColsActive
                      ? "bg-[var(--surface-panel)] text-[var(--accent)] shadow-2xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  精简
                </button>
                <button
                  type="button"
                  data-testid="overview-cols-preset-governance"
                  onClick={() => {
                    setVisibleCols({ ...GOVERNANCE_VISIBLE_COLS });
                    setColOverrides({});
                  }}
                  title="完整列表：展开优先级、阶段、环境健康与交付全列"
                  className={`rounded px-2 py-0.5 transition ${
                    governanceColsActive
                      ? "bg-[var(--surface-panel)] text-[var(--accent)] shadow-2xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  完整
                </button>
              </div>
            )}

            {/* 1. View Switch */}
            <div className="flex h-7 items-center rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5">
              <button
                type="button"
                data-testid="view-mode-table"
                onClick={() => setViewMode("table")}
                title="表格视图"
                className={`rounded p-1 transition ${
                  viewMode === "table"
                    ? "bg-[var(--surface-panel)] text-[var(--accent)] shadow-xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <TableIcon className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                data-testid="view-mode-card"
                onClick={() => setViewMode("card")}
                title="卡片视图"
                className={`rounded p-1 transition ${
                  viewMode === "card"
                    ? "bg-[var(--surface-panel)] text-[var(--accent)] shadow-xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <LayoutGrid className="h-3.5 w-3.5" />
              </button>
            </div>

            {/* 2. Consolidated Filter Popover (Stage + Starred + Tags + Agent State + Health/Delivery) */}
            {(() => {
              const filterCount =
                (stageFilter !== "all" ? 1 : 0) +
                (starredOnly ? 1 : 0) +
                (tagFilter ? 1 : 0) +
                (healthFilter ? 1 : 0) +
                (temperatureFilter ? 1 : 0) +
                (agentFilter ? 1 : 0);
              return (
                <div className="relative" ref={filterRef}>
                  <button
                    type="button"
                    data-testid="overview-filter-btn"
                    onClick={() => {
                      setDisplayOpen(false);
                      setFilterOpen((v) => !v);
                    }}
                    className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition ${
                      filterCount > 0
                        ? "pm-pill-active"
                        : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <Filter className="h-3.5 w-3.5" />
                    <span>筛选</span>
                    {filterCount > 0 && (
                      <span className="rounded-full bg-[var(--accent-soft-hover)] px-1.5 font-mono text-[10px] font-semibold">
                        {filterCount}
                      </span>
                    )}
                  </button>

                  {filterOpen && (
                    <div
                      data-testid="overview-filter-popover"
                      className="pm-popover absolute right-0 z-30 mt-1.5 max-h-[75vh] w-[340px] space-y-3 overflow-y-auto rounded-xl p-3 text-xs shadow-xl"
                    >
                      {/* Section 1: Stage */}
                      <div>
                        <div className="mb-1.5 text-[10.5px] font-semibold tracking-wider text-[var(--text-muted)] uppercase">
                          项目阶段
                        </div>
                        <div className="flex flex-wrap gap-1">
                          <button
                            type="button"
                            onClick={() => setStageFilter("all")}
                            className={`rounded-md border px-2 py-1 text-[11px] font-medium transition ${
                              stageFilter === "all"
                                ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                                : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                            }`}
                          >
                            全部 {stageCounts.all}
                          </button>
                          {STAGE_ORDER.filter((st) => st !== "archived").map((st) => {
                            const meta = STAGE_META[st];
                            const cnt = stageCounts[st] ?? 0;
                            const active = stageFilter === st;
                            return (
                              <button
                                key={st}
                                type="button"
                                data-testid={`filter-stage-${st}`}
                                onClick={() =>
                                  setStageFilter(active ? "all" : st)
                                }
                                className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition ${
                                  active
                                    ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                                    : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                                }`}
                              >
                                <span
                                  className={`h-1.5 w-1.5 rounded-full ${meta.dotClass}`}
                                />
                                <span>{meta.label}</span>
                                <span className="font-mono text-[10px] opacity-60">
                                  {cnt}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      {/* Section 1.5: Starred */}
                      <div className="border-t border-[var(--border-hairline)] pt-2.5">
                        <div className="mb-1.5 text-[10.5px] font-semibold tracking-wider text-[var(--text-muted)] uppercase">
                          收藏星标
                        </div>
                        <button
                          type="button"
                          data-testid="filter-starred-only"
                          onClick={() => {
                            const next = !starredOnly;
                            setStarredOnly(next);
                            if (next) setShowArchivedInMain(true);
                          }}
                          className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] font-medium transition ${
                            starredOnly
                              ? "border-amber-500/45 bg-amber-500/12 text-amber-700 dark:text-amber-300"
                              : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                          }`}
                        >
                          <Star
                            className={`h-3 w-3 ${
                              starredOnly
                                ? "fill-amber-500 text-amber-500"
                                : "text-amber-500/80"
                            }`}
                          />
                          <span>仅看已收藏（含已归档）</span>
                          <span className="font-mono text-[10px] opacity-65">
                            {builtinViewCounts["builtin:starred"] ?? 0}
                          </span>
                        </button>
                      </div>

                      {/* Section 2: Project Tags */}
                      {allTags.length > 0 && (
                        <div className="border-t border-[var(--border-hairline)] pt-2.5">
                          <div className="mb-1.5 flex items-center justify-between text-[10.5px] font-semibold tracking-wider text-[var(--text-muted)] uppercase">
                            <span>项目标签</span>
                            {tagFilter && (
                              <button
                                type="button"
                                onClick={() => setTagFilter(null)}
                                className="font-normal text-[var(--accent)] normal-case hover:underline"
                              >
                                清除标签
                              </button>
                            )}
                          </div>
                          <div className="flex flex-wrap gap-1">
                            {allTags.map(({ tag, count }) => {
                              const active = tagFilter === tag;
                              return (
                                <button
                                  key={tag}
                                  type="button"
                                  data-testid={`tag-filter-option-${tag}`}
                                  onClick={() => {
                                    setTagFilter(active ? null : tag);
                                    setFilterOpen(false);
                                  }}
                                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition ${
                                    active
                                      ? `${tagChipClass(tag)} ring-1 ring-[var(--accent)]`
                                      : `${tagChipClass(tag)} opacity-85 hover:opacity-100`
                                  }`}
                                >
                                  <span>#{tag}</span>
                                  <span className="font-mono text-[10px] opacity-70">
                                    {count}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {/* Section 2.5: Temperature Tier */}
                      <div className="border-t border-[var(--border-hairline)] pt-2.5">
                        <div className="mb-1.5 text-[10.5px] font-semibold tracking-wider text-[var(--text-muted)] uppercase">
                          项目温冷
                        </div>
                        <div className="flex flex-wrap gap-1">
                          {WORKBENCH_TEMP_FILTERS.map((tf) => {
                            const active = temperatureFilter === tf.tier;
                            const nowSec = Math.floor(Date.now() / 1000);
                            const count = projects.filter(
                              (p) =>
                                !p.isMissing &&
                                !isArchived(p) &&
                                describeProjectTemperature(
                                  p,
                                  stealthOverview,
                                  nowSec,
                                  t3ActivityMap
                                ).tier === tf.tier
                            ).length;
                            return (
                              <button
                                key={tf.tier}
                                type="button"
                                data-testid={`filter-temp-${tf.tier}`}
                                onClick={() => {
                                  setTemperatureFilter(active ? null : tf.tier);
                                }}
                                className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] font-medium transition ${
                                  active
                                    ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                                    : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                                }`}
                              >
                                <span
                                  className="h-1.5 w-1.5 rounded-full"
                                  style={{ backgroundColor: tf.dotColor }}
                                />
                                <span>{tf.label}</span>
                                <span className="font-mono text-[10px] opacity-60">
                                  {count}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      {/* Section 3: Agent Status */}
                      <div className="border-t border-[var(--border-hairline)] pt-2.5">
                        <div className="mb-1.5 text-[10.5px] font-semibold tracking-wider text-[var(--text-muted)] uppercase">
                          Agent 会话状态
                        </div>
                        <div className="flex flex-wrap gap-1">
                          {(
                            [
                              ["live", "运行中", agentCounts.live],
                              ["in_agent_view", "Claude 活跃", agentCounts.inView],
                              ["hidden", "有已归档会话", agentCounts.hidden],
                            ] as const
                          ).map(([id, label, count]) => {
                            const active = agentFilter === id;
                            return (
                              <button
                                key={id}
                                type="button"
                                data-testid={`filter-agent-${id}`}
                                onClick={() =>
                                  setAgentFilter(active ? null : id)
                                }
                                className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition ${
                                  active
                                    ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                                    : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                                }`}
                              >
                                <span>{label}</span>
                                <span className="font-mono text-[10px] opacity-60">
                                  {count}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      {/* Section 4: Environment & Delivery Health */}
                      {HEALTH_GROUPS.map((group) => (
                        <div
                          key={group.title}
                          className="border-t border-[var(--border-hairline)] pt-2.5"
                        >
                          <div className="mb-1.5 text-[10.5px] font-semibold tracking-wider text-[var(--text-muted)] uppercase">
                            {group.title}
                          </div>
                          <div className="grid grid-cols-2 gap-1">
                            {group.items.map((item) => {
                              const active = healthFilter === item.id;
                              const count = projects.filter(
                                (p) =>
                                  !isArchived(p) &&
                                  matchesHealthFilter(p, item.id)
                              ).length;
                              return (
                                <button
                                  key={item.id}
                                  type="button"
                                  onClick={() => {
                                    setHealthFilter(active ? null : item.id);
                                    setFilterOpen(false);
                                  }}
                                  className={`flex items-center justify-between rounded-lg px-2 py-1 text-[11.5px] transition ${
                                    active
                                      ? "bg-amber-500/15 font-medium text-amber-700 dark:text-amber-300"
                                      : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                                  }`}
                                >
                                  <span className="truncate">{item.label}</span>
                                  <span className="ml-1 font-mono text-[10px] opacity-60">
                                    {count}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      ))}

                      {(filterCount > 0 || attentionOnly) && (
                        <div className="border-t border-[var(--border-hairline)] pt-2">
                          <button
                            type="button"
                            onClick={() => {
                              setStageFilter("all");
                              setHealthFilter(null);
                              setAttentionOnly(false);
                              setTemperatureFilter(null);
                              setAgentFilter(null);
                              setTagFilter(null);
                              setFilterOpen(false);
                            }}
                            className="w-full rounded-lg py-1 text-center text-[11.5px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                          >
                            清除筛选
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })()}

            {/* 3. Consolidated Display Popover (Sort + Group/Kanban + Table Columns + Stealth/Hidden) */}
            {(() => {
              const displayCustomized =
                sortKey !== "active" ||
                groupBy !== "none" ||
                colsCustomized ||
                hasCustomColWidths;
              return (
                <div className="relative" ref={displayRef}>
                  <button
                    type="button"
                    data-testid="overview-display-btn"
                    onClick={() => {
                      setFilterOpen(false);
                      setDisplayOpen((v) => !v);
                    }}
                    title="排序、分组、列显示设置"
                    className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition ${
                      displayCustomized
                        ? "pm-pill-active"
                        : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <SlidersHorizontal className="h-3.5 w-3.5" />
                    <span>显示</span>
                    {displayCustomized && (
                      <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-solid)]" />
                    )}
                  </button>

                  {displayOpen && (
                    <div
                      data-testid="overview-display-popover"
                      className="pm-popover absolute right-0 z-30 mt-1.5 max-h-[78vh] w-72 space-y-3 overflow-y-auto rounded-xl p-3 text-xs shadow-xl"
                    >
                      {/* Sort */}
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
                          <ArrowUpDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                          排序方式
                        </span>
                        <InlineSelectPopover<SortKey>
                          testId="overview-sort-select"
                          ariaLabel="排序方式"
                          value={sortKey}
                          onChange={(next) => setSortKey(next)}
                          align="right"
                          menuWidth={136}
                          showChevron
                          options={[
                            { value: "active", label: "最近活跃" },
                            { value: "manual", label: "手动排序" },
                            { value: "priority", label: "优先级优先" },
                            { value: "changes", label: "待改数" },
                            { value: "updated", label: "最近更新" },
                            { value: "name", label: "名称 A-Z" },
                          ]}
                          triggerClassName="group/select inline-flex cursor-pointer items-center justify-between gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] focus:border-[var(--accent)] focus:outline-none"
                        />
                      </div>

                      {/* Group By */}
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
                          <Layers className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                          分组方式
                        </span>
                        <InlineSelectPopover<GroupByMode>
                          testId="overview-group-select"
                          ariaLabel="分组方式"
                          value={groupBy}
                          onChange={(next) => setGroupBy(next)}
                          align="right"
                          menuWidth={136}
                          showChevron
                          options={GROUP_BY_OPTIONS}
                          triggerClassName="group/select inline-flex cursor-pointer items-center justify-between gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] focus:border-[var(--accent)] focus:outline-none"
                        />
                      </div>

                      {/* Table Columns (Table mode only) */}
                      {viewMode === "table" && (
                        <div className="border-t border-[var(--border-hairline)] pt-2.5">
                          <div className="mb-1.5 flex items-center justify-between">
                            <span className="text-[11px] font-semibold tracking-wider text-[var(--text-muted)] uppercase">
                              显示列
                            </span>
                            {hasCustomColWidths && (
                              <button
                                type="button"
                                onClick={() => setColOverrides({})}
                                className="text-[11px] text-[var(--accent)] hover:underline"
                              >
                                重置列宽
                              </button>
                            )}
                          </div>
                          <div className="flex flex-wrap gap-1">
                            {TOGGLEABLE_COLS.map(({ key, label }) => {
                              const on = visibleCols[key];
                              return (
                                <button
                                  key={key}
                                  type="button"
                                  onClick={() =>
                                    setVisibleCols((prev) => ({
                                      ...prev,
                                      [key]: !prev[key],
                                    }))
                                  }
                                  className={`rounded-md border px-2 py-1 text-[11px] font-medium transition ${
                                    on
                                      ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                                      : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                                  }`}
                                >
                                  {label}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {onOpenStaleArchive && (
                        <div className="border-t border-[var(--border-hairline)] pt-2.5">
                          <button
                            type="button"
                            data-testid="overview-clean-stale-btn"
                            disabled={archiveBusy}
                            onClick={() => {
                              setDisplayOpen(false);
                              onOpenStaleArchive();
                            }}
                            title={`预览并归档超过 ${effectiveStaleDays} 天未活跃且非置顶/非受保护的项目与非运行中会话`}
                            className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-xs text-[var(--text-secondary)] transition hover:bg-[var(--tone-warn-soft)] hover:text-[var(--tone-warn)] disabled:opacity-50"
                          >
                            <span className="inline-flex items-center gap-1.5 font-medium">
                              <Archive className="h-3.5 w-3.5 text-[var(--tone-warn)]" />
                              归档超期项目与会话
                            </span>
                            <span className="font-mono text-[11px] opacity-70">
                              &gt;{effectiveStaleDays}天
                            </span>
                          </button>
                        </div>
                      )}

                    </div>
                  )}
                </div>
              );
            })()}

            {/* 4. Explicit Batch Mode Toggle */}
            <button
              type="button"
              data-testid="overview-batch-toggle"
              onClick={toggleBatchMode}
              title={batchMode ? "退出批量选择（Esc）" : "进入批量选择模式"}
              className={`inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs font-medium transition ${
                batchMode
                  ? "pm-pill-active"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              }`}
            >
              <CheckSquare className="h-3.5 w-3.5" />
              <span>{batchMode ? "退出批量" : "批量"}</span>
            </button>
          </div>
        </div>

        {/* Conditional Active Filter Chips (0px when idle; appears only when secondary filters are active) */}
        {(healthFilter ||
          tagFilter ||
          temperatureFilter ||
          (starredOnly &&
            (stageFilter !== "all" ||
              Boolean(healthFilter) ||
              Boolean(tagFilter) ||
              Boolean(temperatureFilter) ||
              Boolean(agentFilter) ||
              attentionOnly)) ||
          (stageFilter !== "all" && stageFilter !== "active") ||
          (agentFilter && agentFilter !== "live")) && (
          <div
            data-testid="overview-active-filters-bar"
            className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-[var(--border-hairline)]/60 pt-2 text-[11px]"
          >
            <span className="text-[var(--text-muted)]">已筛选</span>
            {starredOnly && (
              <button
                type="button"
                data-testid="overview-starred-filter-clear"
                onClick={() => {
                  setStarredOnly(false);
                  setShowArchivedInMain(false);
                }}
                className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/12 px-2 py-0.5 font-medium text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
              >
                <Star className="h-2.5 w-2.5 fill-amber-500 text-amber-500" />
                <span>仅看收藏</span>
                <X className="h-2.5 w-2.5" />
              </button>
            )}
            {stageFilter !== "all" && stageFilter !== "active" && (
              <button
                type="button"
                onClick={() => setStageFilter("all")}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
              >
                <span>阶段：{STAGE_META[stageFilter].label}</span>
                <X className="h-2.5 w-2.5" />
              </button>
            )}
            {tagFilter && (
              <button
                type="button"
                data-testid="overview-tag-filter-clear"
                onClick={() => setTagFilter(null)}
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium hover:brightness-95 ${tagChipClass(tagFilter)}`}
              >
                <span>#{tagFilter}</span>
                <X className="h-2.5 w-2.5" />
              </button>
            )}
            {healthFilter && (
              <button
                type="button"
                data-testid="active-health-filter-chip"
                onClick={() => setHealthFilter(null)}
                className="inline-flex items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/10 px-2 py-0.5 font-medium text-amber-700 hover:bg-amber-500/18 dark:text-amber-300"
              >
                <span>{HEALTH_LABEL_MAP[healthFilter]}</span>
                <X className="h-2.5 w-2.5" />
              </button>
            )}
            {temperatureFilter && (
              <button
                type="button"
                data-testid="active-temp-filter-chip"
                onClick={() => setTemperatureFilter(null)}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 font-medium text-[var(--accent)] hover:brightness-95"
              >
                <span>
                  温冷：
                  {WORKBENCH_TEMP_FILTERS.find((t) => t.tier === temperatureFilter)
                    ?.label ?? temperatureFilter}
                </span>
                <X className="h-2.5 w-2.5" />
              </button>
            )}
            {agentFilter && agentFilter !== "live" && (
              <button
                type="button"
                onClick={() => setAgentFilter(null)}
                className="inline-flex items-center gap-1 rounded-full border border-violet-500/35 bg-violet-500/10 px-2 py-0.5 font-medium text-violet-700 hover:bg-violet-500/18 dark:text-violet-300"
              >
                <span>
                  {agentFilter === "in_agent_view"
                    ? "Claude 活跃"
                    : "有已归档会话"}
                </span>
                <X className="h-2.5 w-2.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setStageFilter("all");
                setShowArchivedInMain(false);
                setStarredOnly(false);
                setHealthFilter(null);
                setAttentionOnly(false);
                setTemperatureFilter(null);
                setAgentFilter(null);
                setTagFilter(null);
              }}
              className="ml-1 text-[var(--text-muted)] hover:text-[var(--accent)]"
            >
              清除全部
            </button>
          </div>
        )}
      </div>

      {batchPlans.length > 0 && (
        <RemediationPromptModal open mode="batch" plans={batchPlans} projects={projects}
          settings={{ defaultAiEngine, enabledAiEngines }} enabledAiEngines={enabledAiEngines} onOpenT3Thread={onOpenT3Thread}
          onClose={() => setBatchPlans([])} onToast={onToast} />
      )}

      {/* Main Content */}
      <div
        ref={viewMode === "table" && filtered.length > 0 ? undefined : scrollRef}
        onScroll={viewMode === "table" && filtered.length > 0 ? undefined : handleContentScroll}
        className={
          viewMode === "table" && filtered.length > 0
            ? "flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden px-[var(--space-page-x)] py-[var(--space-page-y)]"
            : "min-h-0 flex-1 overflow-y-auto overscroll-contain px-[var(--space-page-x)] py-[var(--space-page-y)]"
        }
      >
        {filtered.length === 0 ? (
          search.trim() && matchedArchivedProjects.length > 0 ? (
            <div className="mb-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/55 px-3.5 py-2 text-xs text-[var(--text-muted)]">
              活跃项目无匹配，已在已归档项目中找到 {matchedArchivedProjects.length} 个项目：
            </div>
          ) : (
            <OverviewEmptyState
              totalProjectCount={projects.length}
              scanning={scanning}
              scanCancelling={scanCancelling}
              scanProgress={scanProgress}
              starredOnly={starredOnly}
              search={search}
              activeFilters={buildActiveFilterSummary({
                search,
                stageFilter,
                starredOnly,
                attentionOnly,
                healthFilter,
                healthLabelMap: HEALTH_LABEL_MAP,
                temperatureFilter,
                agentFilter,
                tagFilter,
              })}
              onClearAllFilters={() => {
                setSearch("");
                setStageFilter("all");
                setShowArchivedInMain(false);
                setStarredOnly(false);
                setHealthFilter(null);
                setAttentionOnly(false);
                setTemperatureFilter(null);
                setAgentFilter(null);
                setTagFilter(null);
              }}
              onScanAll={onScanAll}
              onCancelScan={onCancelScan}
              onAddManualProject={onAddManualProject}
              onNewProject={onNewProject}
              onBatchDone={onBatchDone}
              onToast={onToast}
            />
          )
        ) : viewMode === "table" ? (
          <div
            data-testid="overview-table-card"
            className="pm-card flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-[var(--border-hairline)]"
          >
            {/* Truly Fixed Header Row: sits physically above the scrollable body so rows can never peek behind/above it */}
            <div
              ref={tableHeaderScrollRef}
              onWheel={handleTableHeaderWheel}
              data-testid="overview-table-sticky-header"
              style={
                headerScrollbarPad > 0
                  ? { paddingRight: `${headerScrollbarPad}px` }
                  : undefined
              }
              className={`shrink-0 overflow-hidden border-b border-[var(--border-hairline)] bg-[var(--surface-subtle)] transition-shadow ${
                tableHeaderStuck
                  ? "shadow-[0_6px_14px_-10px_rgba(15,23,42,0.25)] dark:shadow-[0_6px_16px_-8px_rgba(0,0,0,0.65)]"
                  : ""
              }`}
            >
              <table
                style={{ minWidth: `${tableMinWidthPx}px` }}
                className="w-full table-fixed border-collapse text-left text-sm"
              >
                <colgroup>
                  {batchMode && <col style={{ width: "32px" }} />}
                  {activeTableCols.map(([key]) => (
                    <col key={key} style={colStyleFor(key)} />
                  ))}
                </colgroup>
                <thead>
                  <tr className="bg-[var(--surface-subtle)] text-[11px] font-medium text-[var(--text-muted)]">
                    {batchMode && (
                      <th className="py-2 pr-1 pl-2.5 text-center">
                        <input
                          type="checkbox"
                          checked={allFilteredSelected}
                          onChange={toggleAllFiltered}
                          title="全选当前列表"
                          className="rounded border-[var(--border-hairline)] accent-[var(--accent-solid)]"
                        />
                      </th>
                    )}
                    {activeTableCols.map(([key, label, align]) => (
                      <th
                        key={key}
                        className={`group/col relative select-none truncate py-2 ${
                          key === "project" ? "pr-2 pl-4" : "px-2"
                        } ${align} ${
                          key === "actions"
                            ? "sticky right-0 z-10 bg-[var(--surface-subtle)]"
                            : ""
                        }`}
                      >
                        <span className="block truncate">{label}</span>
                        <div
                          onMouseDown={(e) => startResize(key, e)}
                          onDoubleClick={() =>
                            setColOverrides((prev) => {
                              const next = { ...prev };
                              delete next[key];
                              return next;
                            })
                          }
                          title="拖动调整列宽（双击恢复弹性）"
                          className="absolute top-0 right-0 bottom-0 z-10 flex w-2.5 cursor-col-resize items-center justify-center"
                        >
                          <div
                            className={`h-3.5 w-0.5 rounded-full transition ${
                              resizingCol === key
                                ? "h-full bg-[var(--accent-solid)]"
                                : "bg-transparent group-hover/col:bg-[var(--accent-border)]"
                            }`}
                          />
                        </div>
                      </th>
                    ))}
                  </tr>
                </thead>
              </table>
            </div>

            {/* Unified Vertically + Horizontally Scrollable Table Body (eliminates nested scroll traps) */}
            <div
              ref={(el) => {
                tableBodyScrollRef.current = el;
                scrollRef.current = el;
              }}
              onScroll={(e) => {
                handleContentScroll(e);
                handleTableBodyScroll(e);
              }}
              className="min-h-0 flex-1 overflow-auto overscroll-contain rounded-b-xl"
            >
              <BatchedProjectTable minWidth={tableMinWidthPx} columns={
                <colgroup>
                  {batchMode && <col style={{ width: "32px" }} />}
                  {activeTableCols.map(([key]) => (
                    <col key={key} style={colStyleFor(key)} />
                  ))}
                </colgroup>
              }>
                {groups.flatMap((bucket) => {
                  const collapsed =
                    groupBy !== "none" && collapsedGroups.has(bucket.key);
                  const allGroupChecked =
                    bucket.items.length > 0 &&
                    bucket.items.every((item) => selectedIds.has(item.id));
                  const groupPending = bucket.items.reduce(
                    (sum, item) =>
                      sum + item.openChangeCount + item.inProgressChangeCount,
                    0
                  );
                  const isRenaming =
                    bucket.isCustomGroup && renamingGroup === bucket.label;
                  const rows = collapsed ? [] : bucket.items.map((p) => (
                    <OverviewProjectRow key={p.id} p={p} {...itemProps}
                      isStarred={Boolean(starredProjectIds?.has(p.id))}
                      checked={selectedIds.has(p.id)} inspected={inspectedProjectId === p.id}
                      dragOver={dragOverProjectId === p.id}
                      {...rowProps} menuOpen={projectMenu?.project.id === p.id}
                    />
                  ));
                  if (groupBy === "none") return rows;
                  const header = (
                        <tr
                          key={`group-${bucket.key}`}
                          data-testid={`overview-group-header-${bucket.key}`}
                          className="bg-[var(--surface-subtle)]/65 text-xs"
                        >
                          {batchMode && (
                            <td className="py-1.5 pr-1 pl-2.5 text-center">
                              <input
                                type="checkbox"
                                checked={allGroupChecked}
                                onChange={() =>
                                  toggleGroupSelection(bucket.items)
                                }
                                title={`全选「${bucket.label}」分组`}
                                className="rounded border-[var(--border-hairline)] accent-[var(--accent-solid)]"
                              />
                            </td>
                          )}
                          <td
                            colSpan={activeTableCols.length}
                            className="px-2 py-1.5"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-2">
                                <button
                                  onClick={() =>
                                    toggleGroupCollapsed(bucket.key)
                                  }
                                  className="inline-flex items-center gap-1.5 font-semibold text-[var(--text-primary)] hover:text-[var(--accent)]"
                                >
                                  {collapsed ? (
                                    <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                                  ) : (
                                    <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                                  )}
                                  {bucket.dotClass && (
                                    <span
                                      className={`h-2 w-2 rounded-full ${bucket.dotClass}`}
                                    />
                                  )}
                                  {!isRenaming && <span>{bucket.label}</span>}
                                </button>
                                {isRenaming && (
                                  <input
                                    autoFocus
                                    value={renameDraft}
                                    onChange={(e) =>
                                      setRenameDraft(e.target.value)
                                    }
                                    onBlur={() =>
                                      handleRenameGroup(
                                        bucket.label,
                                        renameDraft
                                      )
                                    }
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter") {
                                        handleRenameGroup(
                                          bucket.label,
                                          renameDraft
                                        );
                                      } else if (e.key === "Escape") {
                                        setRenamingGroup(null);
                                      }
                                    }}
                                    className="rounded border border-[var(--accent)] bg-[var(--surface-panel)] px-1.5 py-0.5 text-xs text-[var(--text-primary)] focus:outline-none"
                                  />
                                )}
                                <span className="rounded-full bg-[var(--surface-panel)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                                  {bucket.items.length}
                                </span>
                                {groupPending > 0 && (
                                  <span className="font-mono text-[10px] text-[var(--text-muted)]">
                                    待改 {groupPending}
                                  </span>
                                )}
                              </div>
                              {bucket.isCustomGroup && !isRenaming && (
                                <div className="flex items-center gap-1">
                                  <button
                                    onClick={() => {
                                      setRenamingGroup(bucket.label);
                                      setRenameDraft(bucket.label);
                                    }}
                                    title="重命名分组"
                                    className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-panel)] hover:text-[var(--text-primary)]"
                                  >
                                    <Edit3 className="h-3 w-3" />
                                  </button>
                                  <button
                                    onClick={() =>
                                      handleRenameGroup(bucket.label, "")
                                    }
                                    title="解散分组（项目移回未分组）"
                                    className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                                  >
                                    <X className="h-3 w-3" />
                                  </button>
                                </div>
                              )}
                            </div>
                          </td>
                        </tr>
                  );
                  return [header, ...rows];
                })}
              </BatchedProjectTable>
            </div>
          </div>
        ) : (
          <div className="space-y-5">
            {groups.map((bucket) => {
              const collapsed =
                groupBy !== "none" && collapsedGroups.has(bucket.key);
              const allGroupChecked =
                bucket.items.length > 0 &&
                bucket.items.every((item) => selectedIds.has(item.id));
              return (
                <div key={bucket.key} className="space-y-2.5">
                  {groupBy !== "none" && (
                    <div className="flex items-center justify-between rounded-lg bg-[var(--surface-subtle)]/65 px-3 py-1.5 text-xs">
                      <div className="flex items-center gap-2">
                        {batchMode && (
                          <input
                            type="checkbox"
                            checked={allGroupChecked}
                            onChange={() => toggleGroupSelection(bucket.items)}
                            className="rounded border-[var(--border-hairline)] accent-[var(--accent-solid)]"
                          />
                        )}
                        <button
                          onClick={() => toggleGroupCollapsed(bucket.key)}
                          className="inline-flex items-center gap-1.5 font-semibold text-[var(--text-primary)] hover:text-[var(--accent)]"
                        >
                          {collapsed ? (
                            <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                          ) : (
                            <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                          )}
                          {bucket.dotClass && (
                            <span
                              className={`h-2 w-2 rounded-full ${bucket.dotClass}`}
                            />
                          )}
                          <span>{bucket.label}</span>
                        </button>
                        <span className="rounded-full bg-[var(--surface-panel)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                          {bucket.items.length}
                        </span>
                      </div>
                    </div>
                  )}
                  {!collapsed && (
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                      {bucket.items.map((p) => (
                        <OverviewProjectCard key={p.id} p={p} {...itemProps}
                          isStarred={Boolean(starredProjectIds?.has(p.id))}
                          checked={selectedIds.has(p.id)} inspected={inspectedProjectId === p.id}
                          dragOver={dragOverProjectId === p.id}
                        />
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Secondary bottom strips: Search-recalled Archived Projects, Conversation Hits, and Collapsible Archived Drawer */}
        <div
          className={
            viewMode === "table" && filtered.length > 0
              ? "shrink-0 max-h-[28vh] space-y-2 overflow-y-auto overscroll-contain empty:hidden"
              : "space-y-4 empty:hidden"
          }
        >
        {search.trim() && !showArchivedInMain && (
          <OverviewArchivedSearchHits
            matchedArchivedProjects={matchedArchivedProjects}
            stealthOverview={stealthOverview}
            t3ActivityMap={t3ActivityMap}
            archiveBusy={archiveBusy}
            onOpenProject={onOpenProject}
            onRestore={(targets) => handleArchiveAction(targets, false)}
          />
        )}

        {/* Conversation full-text search hits strip (debounced, scoped) */}
        <OverviewSearchHits
          projects={projects}
          t3HomeOverride={t3HomeOverride}
          onOpenProject={onOpenProject}
          onOpenT3Thread={onOpenT3Thread}
          onStealthChanged={onStealthChanged}
          onToast={onToast}
        />

        {/* Collapsible Archived Projects Drawer (collapsed by default; hidden when main view already includes archived) */}
        {!search.trim() && !showArchivedInMain && (
          <OverviewArchivedDrawer
            archivedProjects={archivedProjects}
            archivedOpen={archivedOpen}
            setArchivedOpen={setArchivedOpen}
            archivedSelectedIds={archivedSelectedIds}
            setArchivedSelectedIds={setArchivedSelectedIds}
            stealthOverview={stealthOverview}
            t3ActivityMap={t3ActivityMap}
            archiveBusy={archiveBusy}
            onOpenProject={onOpenProject}
            onRestore={(targets) => handleArchiveAction(targets, false)}
          />
        )}
        </div>

      </div>

      {/* Floating Batch Action Bar */}
      <OverviewBatchBar
        selectedList={selectedList}
        batchPicker={batchPicker}
        setBatchPicker={setBatchPicker}
        batchGroupInput={batchGroupInput}
        setBatchGroupInput={setBatchGroupInput}
        existingGroupNames={existingGroupNames}
        archiveBusy={archiveBusy}
        starredProjectIds={starredProjectIds}
        onCancelSelection={() => {
          setSelectedIds(new Set());
          setBatchMode(false);
        }}
        onBatchStage={handleBatchStage}
        onBatchPriority={handleBatchPriority}
        onBatchGroup={handleBatchGroup}
        onOpenBatchMission={() => setBatchMissionOpen(true)}
        onArchiveRestore={(targets) => handleArchiveAction(targets, false)}
        onBatchSetStar={onBatchSetStar}
        onClearSelectionOnly={() => setSelectedIds(new Set())}
        onStealthChanged={onStealthChanged}
        onOpenBatchPreset={() => setBatchPresetOpen(true)}
        onBatchBgIsolation={handleBatchBgIsolation}
        onBatchCodegraph={handleBatchCodegraph}
        onToast={onToast}
      />

      {/* Batch Apply AI Preset Modal */}
      {batchPresetOpen && (
        <Suspense fallback={null}>
          <BatchApplyPresetModal
            open={batchPresetOpen}
            projects={selectedList}
            onClose={() => setBatchPresetOpen(false)}
            onApplied={() => {
              setSelectedIds(new Set());
              onBatchDone();
            }}
            onToast={onToast}
          />
        </Suspense>
      )}

      {/* Cross-Project Batch Mission Runner Modal */}
      {batchMissionOpen && (
        <Suspense fallback={null}>
          <BatchMissionModal
            open={batchMissionOpen}
            projects={selectedList}
            defaultAiEngine={defaultAiEngine}
            enabledAiEngines={enabledAiEngines}
            onClose={() => setBatchMissionOpen(false)}
            onToast={onToast}
          />
        </Suspense>
      )}

      <OverviewProjectOverlays
        projectMenu={projectMenu}
        setProjectMenu={setProjectMenu}
        groupPicker={groupPicker}
        setGroupPicker={setGroupPicker}
        groupPickerDraft={groupPickerDraft}
        setGroupPickerDraft={setGroupPickerDraft}
        tagPicker={tagPicker}
        setTagPicker={setTagPicker}
        tagPickerDraft={tagPickerDraft}
        setTagPickerDraft={setTagPickerDraft}
        projects={projects}
        filtered={filtered}
        existingGroupNames={existingGroupNames}
        allTags={allTags}
        defaultAiEngine={defaultAiEngine}
        enabledAiEngines={enabledAiEngines}
        claudeEnabled={claudeEnabled}
        t3Enabled={t3Enabled}
        agyEnabled={agyEnabled}
        codexEnabled={codexEnabled}
        stealthOverview={stealthOverview}
        starredProjectIds={starredProjectIds}
        canManualReorder={canManualReorder}
        continueProject={continueProject}
        onContinueClaude={onContinueClaude}
        onOpenProjectInSessions={onOpenProjectInSessions}
        onOpenEditor={onOpenEditor}
        onOpenTerminal={onOpenTerminal}
        onOpenExplorer={onOpenExplorer}
        onQuickCaptureForProject={onQuickCaptureForProject}
        onQuickChangeGroup={onQuickChangeGroup}
        onUpdateProjectTags={handleUpdateProjectTags}
        onTogglePin={onTogglePin}
        onToggleStar={onToggleStar}
        onMoveProject={handleMoveProject}
        onToggleProtectProject={onToggleProtectProject}
        onToggleHideProject={onToggleHideProject}
        onRemoveProject={onRemoveProject}
        onStealthChanged={onStealthChanged}
        onToast={onToast}
      />
    </div>
  );
});
