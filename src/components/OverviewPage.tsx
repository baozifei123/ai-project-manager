import { useDeepBody } from "./SessionSearch";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ArrowUpRight,
  ArrowUpToLine,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Code2,
  Edit3,
  Eye,
  EyeOff,
  Filter,
  FolderOpen,
  FolderPlus,
  GripVertical,
  Layers,
  LayoutGrid,
  MoreHorizontal,
  Network,
  Pin,
  Play,
  Plus,
  RotateCcw,
  Search,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Table as TableIcon,
  Tag,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import {
  Fragment,
  createContext,
  memo,
  useContext,
  Suspense,
  lazy,
  useEffect,
  useLayoutEffect,
  useDeferredValue,
  useMemo,
  useRef,
  useState,
} from "react";
import { api } from "../api";
import {
  preventDoubleClickSelection,
  useClickVsDoubleClick,
} from "../lib/clickVsDoubleClick";
import {
  matchProjectAlertStatus,
  type CrossEngineAlertSummary,
} from "../lib/unifiedRadar";
const BatchApplyPresetModal = lazy(() =>
  import("./ai-config/BatchApplyPresetModal").then((m) => ({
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
  PRIORITY_ORDER,
  PROJECT_KIND_META,
  STAGE_META,
  STAGE_ORDER,
  STATUS_META,
  projectTitle,
  type AgentStealthOverview,
  type AiEngine,
  type LifecycleStage,
  type Priority,
  type ProjectKind,
  type ProjectView,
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
  isClearedSessionsProject,
  isDeletedSessionsProject,
  isGovernanceColsActive,
  isProjectDormant,
  isStealthHiddenProject,
  matchesSavedView,
  sortProjects,
  summarizeProjectHealthAlert,
  tagChipClass,
  type ColKey,
  type GroupByMode,
  type OverviewSavedView,
  type SortKey,
  type ToggleableColKey,
} from "../lib/overviewUtils";
import { NextChangeSwitcher } from "./NextChangePopover";
import {
  matchesHealthFilter,
  type HealthFilter,
} from "../lib/promptBundle";
import { lookupT3ActivityForProject } from "../lib/sessionLinkage";
import { getProjectStealthStats } from "../lib/stealthUtils";
import type { ConfirmState } from "./ConfirmModal";
import {
  CompactHealthDot,
  DeliveryCompactIndicator,
  HealthIconStrip,
  StageBadge,
} from "./HealthBadges";
import { TodayFocusStrip } from "./TodayFocusStrip";
import { OverviewConversationHitsStrip } from "./OverviewConversationHitsStrip";
import { engineShortTag, resolveEffectiveEngine } from "../lib/aiEngine";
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
const HIDE_STEALTH_STORAGE_KEY = "ai-pm-overview-hide-stealth-v2";
const VIEW_MODE_STORAGE_KEY = "ai-pm-overview-view-mode-v1";
const SAVED_VIEWS_STORAGE_KEY = "ai-pm-overview-saved-views-v1";

const OVERVIEW_UI_KEY = "ai-pm-overview-ui-v1";

interface OverviewUiSnapshot {
  search: string;
  stageFilter: LifecycleStage | "all";
  healthFilter: HealthFilter | null;
  attentionOnly?: boolean;
  dormantOnly?: boolean;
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

function loadSavedHideStealth(): boolean {
  try {
    const v = window.localStorage.getItem(HIDE_STEALTH_STORAGE_KEY);
    if (v === "0") return false;
    if (v === "1") return true;
  } catch {}
  return true;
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

interface OverviewPageProps {
  projects: ProjectView[];
  defaultAiEngine?: AiEngine;
  enabledAiEngines?: AiEngine[];
  stealthOverview: AgentStealthOverview | null;
  t3ActivityMap?: Record<string, T3ProjectActivitySummary>;
  crossEngineAlerts?: CrossEngineAlertSummary | null;
  onOpenSessionsRadar?: () => void;
  onStealthChanged: () => void;
  inspectedProjectId?: string | null;
  onOpenProject: (id: string) => void;
  onDeepOpenProject?: (id: string) => void;
  onOpenProjectInSessions?: (p: ProjectView, engine?: AiEngine) => void;
  onQuickChangeStage: (id: string, stage: LifecycleStage) => void;
  onQuickChangePriority: (id: string, priority: Priority) => void;
  onQuickChangeGroup: (id: string, groupName: string | null) => void;
  onQuickChangeProjectKind: (id: string, kind: ProjectKind) => void;
  onTogglePin: (p: ProjectView) => void;
  onToggleProtectProject?: (p: ProjectView) => void;
  onToggleHideProject?: (p: ProjectView) => void;
  showHiddenSection?: boolean;
  onToggleShowHiddenSection?: () => void;
  onCompleteNextChange?: (p: ProjectView) => void;
  onQuickAddChange?: (
    projectId: string,
    title: string,
    priority?: Priority
  ) => Promise<void> | void;
  onNewProject: () => void;
  onAddManualProject: () => void;
  onOpenChangePool: () => void;
  onOpenReport?: () => void;
  onQuickCaptureForProject?: (projectId: string) => void;
  onRemoveProject: (p: ProjectView) => void;
  onOpenExplorer: (path: string) => void;
  onOpenEditor: (path: string) => void;
  onOpenTerminal: (path: string) => void;
  onContinueClaude?: (path: string) => void;
  onConfirm: (cfg: ConfirmState) => void;
  onBatchDone: (fastOnly?: boolean) => void;
  onBatchProjectsLinked?: (
    projectIds: string[],
    opts: { stage?: LifecycleStage; isHidden?: boolean }
  ) => void;
  onRestoreProjectSessions?: (projectId: string) => void;
  onOpenT3Thread?: (threadId: string) => void;
  t3HomeOverride?: string | null;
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
      <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
      <input
        type="text"
        data-search-input
        value={search}
        onKeyDown={searchBody.onKeyDown}
        onChange={(e) => setSearch(e.target.value)}
        placeholder="搜索项目或对话正文..."
        className="h-7 w-48 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] pr-6 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition focus:w-60 focus:border-[var(--accent)] focus:outline-none xl:w-56"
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
  const live = useOverviewSearch(initialUi.search ?? "");
  const search = useDeferredValue(live.search);
  return (
    <OverviewSearchContext.Provider value={live}>
      <OverviewContent {...props} initialUi={initialUi} search={search} setSearch={live.setSearch} />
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
  onOpenSessionsRadar,
  onStealthChanged,
  inspectedProjectId = null,
  onOpenProject,
  onDeepOpenProject,
  onOpenProjectInSessions,
  onQuickChangeStage,
  onQuickChangePriority,
  onQuickChangeGroup,
  onQuickChangeProjectKind: _onQuickChangeProjectKind,
  onTogglePin,
  onToggleProtectProject,
  onToggleHideProject,
  showHiddenSection = false,
  onToggleShowHiddenSection,
  onCompleteNextChange,
  onQuickAddChange,
  onNewProject,
  onAddManualProject,
  onOpenChangePool,
  onOpenReport,
  onQuickCaptureForProject,
  onRemoveProject,
  onOpenExplorer,
  onOpenEditor,
  onOpenTerminal,
  onContinueClaude,
  onConfirm,
  onBatchDone,
  onBatchProjectsLinked,
  onRestoreProjectSessions,
  onOpenT3Thread,
  t3HomeOverride,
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
  const [activeAiOnly, setActiveAiOnly] = useState(false);
  const [compactHealthMode, setCompactHealthMode] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("ai-pm-overview-compact-health-v1") === "1";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem(
        "ai-pm-overview-compact-health-v1",
        compactHealthMode ? "1" : "0"
      );
    } catch {}
  }, [compactHealthMode]);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const tableHeaderScrollRef = useRef<HTMLDivElement | null>(null);
  const tableBodyScrollRef = useRef<HTMLDivElement | null>(null);
  const scrollTopRef = useRef<number>(initialUi.scrollTop ?? 0);
  const scrollRestored = useRef(false);
  const [tableHeaderStuck, setTableHeaderStuck] = useState(
    (initialUi.scrollTop ?? 0) >= 16
  );

  const [stealthBusyPath, setStealthBusyPath] = useState<string | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const filterRef = useRef<HTMLDivElement | null>(null);
  const [displayOpen, setDisplayOpen] = useState(false);
  const displayRef = useRef<HTMLDivElement | null>(null);
  const [rowMenu, setRowMenu] = useState<{
    projectId: string;
    top: number;
    left: number;
    openUp: boolean;
  } | null>(null);
  const [claudeMenu, setClaudeMenu] = useState<{
    project: ProjectView;
    top: number;
    left: number;
    openUp: boolean;
  } | null>(null);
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
  const [contextMenu, setContextMenu] = useState<{
    project: ProjectView;
    x: number;
    y: number;
  } | null>(null);
  const [hideStealthProjects, setHideStealthProjects] = useState<boolean>(
    loadSavedHideStealth
  );
  const [quickAddTarget, setQuickAddTarget] = useState<ProjectView | null>(null);
  const [quickAddTitle, setQuickAddTitle] = useState("");
  const [quickAddPriority, setQuickAddPriority] = useState<Priority>("medium");
  const [quickAddBusy, setQuickAddBusy] = useState(false);

  useEffect(() => {
    if (
      !filterOpen &&
      !displayOpen &&
      !rowMenu &&
      !contextMenu &&
      !groupPicker &&
      !tagPicker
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
      if (rowMenu) {
        const el = e.target as HTMLElement | null;
        if (!el?.closest("[data-row-action-menu]")) {
          setRowMenu(null);
        }
      }
      if (contextMenu) {
        const el = e.target as HTMLElement | null;
        if (!el?.closest("[data-context-menu]")) {
          setContextMenu(null);
        }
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
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setFilterOpen(false);
        setDisplayOpen(false);
        setRowMenu(null);
        setContextMenu(null);
        setGroupPicker(null);
        setTagPicker(null);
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
    rowMenu,
    contextMenu,
    groupPicker,
    tagPicker,
  ]);

  const handleToggleProjectStealth = async (p: ProjectView) => {
    const stats = getProjectStealthStats(stealthOverview, p.path);
    const title = projectTitle(p);
    if (stats.hidden.length > 0 && stats.visible.length === 0) {
      setStealthBusyPath(p.path);
      try {
        const rep = await api.restoreProjectAgentSessions(p.path, null);
        onToast(
          `【${title}】${rep.message}`,
          rep.failed.length > 0 ? "error" : "success"
        );
        onStealthChanged();
      } catch (err) {
        onToast(`恢复失败: ${String(err)}`, "error");
      } finally {
        setStealthBusyPath(null);
      }
      return;
    }

    const runHide = async (forceWorking: boolean) => {
      setStealthBusyPath(p.path);
      try {
        const rep = await api.hideProjectAgentSessions(p.path, forceWorking);
        onToast(
          `【${title}】${rep.message}`,
          rep.failed.length > 0 ? "error" : "success"
        );
        onStealthChanged();
      } catch (err) {
        onToast(`隐身失败: ${String(err)}`, "error");
      } finally {
        setStealthBusyPath(null);
      }
    };

    const nonWorkingCount = stats.visible.length - stats.workingLiveCount;
    if (stats.workingLiveCount > 0 && nonWorkingCount === 0) {
      onConfirm({
        title: `强制中止并隐身「${title}」`,
        description: `该项目在 Agent View 中仅有 ${stats.workingLiveCount} 条正在运行中（working）的会话。\n\n确认要强制中止并隐身吗？（对话记录不会丢失）`,
        confirmLabel: "确认强停并隐身",
        danger: true,
        onConfirm: async () => {
          await runHide(true);
        },
      });
      return;
    }
    await runHide(false);
  };

  const [viewMode, setViewMode] = useState<"table" | "card">(() =>
    loadSavedViewMode(
      initialUi.viewMode === "card" ? "card" : "table"
    )
  );
  const [stageFilter, setStageFilter] = useState<LifecycleStage | "all">(
    initialUi.stageFilter ?? "all"
  );
  const [healthFilter, setHealthFilter] = useState<HealthFilter | null>(
    initialUi.healthFilter ?? null
  );
  const [attentionOnly, setAttentionOnly] = useState<boolean>(
    initialUi.attentionOnly ?? false
  );
  const [dormantOnly, setDormantOnly] = useState<boolean>(
    initialUi.dormantOnly ?? false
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
  const [batchStage, setBatchStage] = useState<LifecycleStage>("active");
  const [batchPriority, setBatchPriority] = useState<Priority>("high");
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
        healthFilter,
        attentionOnly,
        dormantOnly,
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
    healthFilter,
    attentionOnly,
    dormantOnly,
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
    const nextStuck = nextTop >= 16;
    setTableHeaderStuck((prev) => (prev === nextStuck ? prev : nextStuck));
    if (rowMenu && Math.abs(nextTop - scrollTopRef.current) > 4) {
      setRowMenu(null);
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
    if (key === "delivery" && compactHealthMode) return false;
    return visibleCols[key];
  };

  const activeTableCols = useMemo(
    () =>
      (
        [
          ["project", "项目", "text-left"],
          ["priority", "优", "text-center"],
          ["stage", "阶段", "text-left"],
          ["health", compactHealthMode ? "状态" : "环境", "text-left"],
          ["delivery", "交付", "text-left"],
          ["focus", "下一步", "text-left"],
          ["active", "活跃", "text-left"],
          ["changes", "待改", "text-center"],
          ["actions", "", "text-right"],
        ] as const
      ).filter(([key]) => isColVisible(key)),
    [visibleCols, compactHealthMode]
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
      activeTableCols.reduce(
        (sum, [key]) => sum + (colOverrides[key] ?? COL_LIMITS[key].min),
        0
      )
    );
  }, [activeTableCols, colOverrides, batchMode]);

  useLayoutEffect(() => {
    if (tableHeaderScrollRef.current && tableBodyScrollRef.current) {
      tableHeaderScrollRef.current.scrollLeft =
        tableBodyScrollRef.current.scrollLeft;
    }
  }, [activeTableCols, colOverrides, batchMode, viewMode]);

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
      if (p.isHidden) continue;
      if (
        hideStealthProjects &&
        p.stage !== "archived" &&
        isClearedSessionsProject(p, stealthOverview)
      ) {
        continue;
      }
      counts[p.stage] = (counts[p.stage] ?? 0) + 1;
      if (p.stage !== "archived") counts.all += 1;
    }
    return counts;
  }, [projects, hideStealthProjects, stealthOverview]);

  const hiddenZoneProjects = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = projects.filter((p) => {
      const isClearedFiltered =
        hideStealthProjects &&
        !p.isHidden &&
        p.stage !== "archived" &&
        isClearedSessionsProject(p, stealthOverview);
      const isInHiddenZone =
        Boolean(p.isHidden) ||
        (stageFilter === "all" && p.stage === "archived") ||
        isClearedFiltered;
      if (!isInHiddenZone) return false;
      if (!q) return true;
      const hay = [
        p.displayName ?? "",
        p.folderName,
        p.path,
        p.groupName ?? "",
        p.currentFocus,
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
    return sortProjects(list, sortKey, stealthOverview, t3ActivityMap);
  }, [
    projects,
    search,
    stageFilter,
    hideStealthProjects,
    sortKey,
    stealthOverview,
    t3ActivityMap,
  ]);

  const hiddenZoneStealthCount = useMemo(
    () =>
      hideStealthProjects
        ? projects.filter(
            (p) =>
              !p.isHidden &&
              p.stage !== "archived" &&
              isClearedSessionsProject(p, stealthOverview)
          ).length
        : 0,
    [projects, hideStealthProjects, stealthOverview]
  );

  const hiddenZoneTotalCount = useMemo(
    () =>
      projects.filter(
        (p) =>
          Boolean(p.isHidden) ||
          (stageFilter === "all" && p.stage === "archived") ||
          (hideStealthProjects &&
            !p.isHidden &&
            p.stage !== "archived" &&
            isClearedSessionsProject(p, stealthOverview))
      ).length,
    [projects, stageFilter, hideStealthProjects, stealthOverview]
  );

  const includeArchived = stageFilter === "archived";

  const agentCounts = useMemo(() => {
    let live = 0;
    let inView = 0;
    let hidden = 0;
    for (const p of projects) {
      if (p.isHidden) continue;
      if (!includeArchived && p.stage === "archived") continue;
      const stats = getProjectStealthStats(stealthOverview, p.path);
      if (stats.liveCount > 0) live += 1;
      if (stats.visible.length > 0) inView += 1;
      if (stats.hidden.length > 0) hidden += 1;
    }
    return { live, inView, hidden };
  }, [projects, stealthOverview, includeArchived]);

  const summaryStats = useMemo(() => {
    const visibleMain = projects.filter(
      (p) =>
        !p.isHidden &&
        p.stage !== "archived" &&
        !(hideStealthProjects && isClearedSessionsProject(p, stealthOverview))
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
  }, [projects, stageCounts, hideStealthProjects, stealthOverview]);

  useEffect(() => {
    try {
      window.localStorage.setItem(SORT_STORAGE_KEY, sortKey);
    } catch {}
  }, [sortKey]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        HIDE_STEALTH_STORAGE_KEY,
        hideStealthProjects ? "1" : "0"
      );
    } catch {}
  }, [hideStealthProjects]);

  useEffect(() => {
    try {
      window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, viewMode);
    } catch {}
  }, [viewMode]);

  const allTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of projects) {
      if (p.isHidden) continue;
      if (!includeArchived && p.stage === "archived") continue;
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
  }, [projects, includeArchived]);

  const builtinViewCounts = useMemo(() => {
    const main = projects.filter(
      (p) =>
        !p.isHidden &&
        p.stage !== "archived" &&
        !(hideStealthProjects && isClearedSessionsProject(p, stealthOverview))
    );
    const nowSec = Math.floor(Date.now() / 1000);
    return {
      "builtin:all": main.length,
      "builtin:active_core": main.filter((p) => p.stage === "active").length,
      "builtin:live_agents": main.filter(
        (p) => describeProjectActivity(p, stealthOverview, t3ActivityMap).liveTier > 0
      ).length,
      "builtin:needs_attention": main.filter((p) =>
        hasAnyHealthAttention(p)
      ).length,
      "builtin:dormant": main.filter((p) =>
        isProjectDormant(p, stealthOverview, nowSec, 14, t3ActivityMap)
      ).length,
    } as Record<string, number>;
  }, [projects, stealthOverview, t3ActivityMap, hideStealthProjects]);

  const currentViewSnapshot = useMemo(
    () => ({
      search,
      stageFilter,
      healthFilter,
      attentionOnly,
      dormantOnly,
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
      healthFilter,
      attentionOnly,
      dormantOnly,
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
    setHealthFilter(v.healthFilter ?? null);
    setAttentionOnly(Boolean(v.attentionOnly));
    setDormantOnly(Boolean(v.dormantOnly));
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
      healthFilter,
      attentionOnly,
      dormantOnly,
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
      if (p.isHidden) return false;
      if (stageFilter === "all") {
        if (p.stage === "archived") return false;
      } else if (p.stage !== stageFilter) {
        return false;
      }
      if (healthFilter && !matchesHealthFilter(p, healthFilter)) {
        return false;
      }
      if (attentionOnly && !hasAnyHealthAttention(p)) {
        return false;
      }
      if (dormantOnly && !isProjectDormant(p, stealthOverview, nowSec, 14, t3ActivityMap)) {
        return false;
      }
      if (
        temperatureFilter &&
        describeProjectTemperature(p, stealthOverview, nowSec, t3ActivityMap)
          .tier !== temperatureFilter
      ) {
        return false;
      }
      if (activeAiOnly && !matchProjectAlertStatus(p.path, crossEngineAlerts)) {
        return false;
      }
      if (tagFilter && !p.tags.includes(tagFilter)) {
        return false;
      }
      const stats = getProjectStealthStats(stealthOverview, p.path);
      if (
        hideStealthProjects &&
        agentFilter !== "hidden" &&
        isClearedSessionsProject(p, stealthOverview)
      ) {
        return false;
      }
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
    healthFilter,
    attentionOnly,
    dormantOnly,
    temperatureFilter,
    activeAiOnly,
    crossEngineAlerts,
    agentFilter,
    tagFilter,
    hideStealthProjects,
    stealthOverview,
    t3ActivityMap,
    sortKey,
  ]);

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
        rowMenu ||
        contextMenu ||
        groupPicker ||
        tagPicker ||
        saveViewOpen ||
        quickAddTarget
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
    rowMenu,
    contextMenu,
    groupPicker,
    tagPicker,
    saveViewOpen,
    quickAddTarget,
  ]);

  useEffect(() => {
    if (!batchMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (
        filterOpen ||
        displayOpen ||
        rowMenu ||
        contextMenu ||
        groupPicker ||
        tagPicker ||
        saveViewOpen ||
        quickAddTarget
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
    rowMenu,
    contextMenu,
    groupPicker,
    tagPicker,
    saveViewOpen,
    quickAddTarget,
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

  const handleBatchStage = async () => {
    if (selectedList.length === 0) return;
    const ids = selectedList.map((p) => p.id);
    try {
      const rep = await api.batchUpdateStage(ids, batchStage);
      setSelectedIds(new Set());
      onBatchDone(true);
      onToast(
        `批量修改阶段完成：成功 ${rep.succeeded} 个（${STAGE_META[batchStage].label}）`,
        "success"
      );
      if (rep.succeeded > 0) {
        onBatchProjectsLinked?.(ids, { stage: batchStage });
      }
    } catch (err) {
      onToast(`批量改阶段失败: ${String(err)}`, "error");
    }
  };

  const handleBatchPriority = async () => {
    if (selectedList.length === 0) return;
    try {
      const count = await api.batchUpdatePriority(
        selectedList.map((p) => p.id),
        batchPriority
      );
      setSelectedIds(new Set());
      onBatchDone(true);
      onToast(
        `批量设置优先级完成：${count} 个项目设为「${PRIORITY_META[batchPriority].label}」`,
        "success"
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

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Clean 2-Row Linear/Notion-Style Header */}
      <div className="relative z-20 shrink-0 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-5 py-1.5">
        {/* Row 1: Title + Calm Counter on Left; Search + Import + New on Right */}
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-baseline gap-2.5">
            <h1 className="text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
              工作台
            </h1>
            <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
              <span className="font-mono">
                <strong className="text-[var(--text-primary)]">
                  {filtered.length}
                </strong>
                {filtered.length !==
                  (includeArchived
                    ? stageCounts.archived
                    : summaryStats.total) && (
                  <span className="opacity-65">
                    /{includeArchived ? stageCounts.archived : summaryStats.total}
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
                          ? "text-rose-500"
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
            {/* Search */}
            <OverviewSearchInput />

            {/* Fallback manual import (auto-discovery handles everyday projects) */}
            <button
              type="button"
              onClick={onAddManualProject}
              title="手动导入目录（兜底入口：四引擎近期会话与扫描根目录会自动发现）"
              aria-label="手动导入目录"
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <FolderPlus className="h-3.5 w-3.5" />
            </button>

            {/* New Project */}
            <button
              type="button"
              onClick={onNewProject}
              className="pm-btn-primary inline-flex h-7 items-center gap-1 rounded-lg px-3 text-xs font-medium shadow-xs"
            >
              <Plus className="h-3.5 w-3.5" />
              新建
            </button>
          </div>
        </div>

        {/* Row 2: Unified View Tabs (Left) + 4 Compact Tools (Right) */}
        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
          {/* Left: Single Unified View Strip (Built-in + Custom Saved Views) */}
          <div
            data-testid="overview-saved-views-bar"
            className="flex flex-wrap items-center gap-1"
          >
            {BUILTIN_OVERVIEW_VIEWS.map((v) => {
              const active = matchesSavedView(currentViewSnapshot, v);
              const count = builtinViewCounts[v.id];
              const isLive = v.id === "builtin:live_agents";
              return (
                <button
                  key={v.id}
                  type="button"
                  data-testid={`saved-view-${v.id}`}
                  onClick={() => applySavedView(v)}
                  title={
                    v.id === "builtin:dormant"
                      ? "进行中/维护中且超过 14 天无提交且无 AI 对话的项目"
                      : v.id === "builtin:needs_attention"
                      ? "存在 AI Init 滞后、未提交改动、CodeGraph 滞后或待推送/待审查的项目"
                      : undefined
                  }
                  className={`inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[11.5px] font-medium transition ${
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
                  <span>{v.name}</span>
                  {typeof count === "number" && (
                    <span className="font-mono text-[10.5px] opacity-60">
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
                  className={`inline-flex items-center rounded-md border text-[11.5px] font-medium transition ${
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
                    className="rounded-r-md py-0.5 pr-1.5 pl-0.5 text-[var(--text-muted)] opacity-55 transition hover:text-rose-500 hover:opacity-100"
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
          <div className="flex items-center gap-1.5">
            {/* 0. 1-Click Focus vs Governance Table Preset */}
            {viewMode === "table" && (
              <div
                data-testid="overview-cols-preset-switch"
                className="flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px] font-medium"
              >
                <button
                  type="button"
                  data-testid="overview-cols-preset-focus"
                  onClick={() => {
                    setVisibleCols({ ...FOCUS_VISIBLE_COLS });
                    setColOverrides({});
                  }}
                  title="专注列表：5 列极简低噪视图（正常态零徽章，异常单点提醒）"
                  className={`rounded-md px-2 py-0.5 transition ${
                    !governanceColsActive
                      ? "bg-[var(--surface-panel)] text-[var(--accent)] shadow-2xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  专注
                </button>
                <button
                  type="button"
                  data-testid="overview-cols-preset-governance"
                  onClick={() => {
                    setVisibleCols({ ...GOVERNANCE_VISIBLE_COLS });
                    setColOverrides({});
                  }}
                  title="治理全览：展开优先级、阶段、环境健康与交付全列"
                  className={`rounded-md px-2 py-0.5 transition ${
                    governanceColsActive
                      ? "bg-[var(--surface-panel)] text-[var(--accent)] shadow-2xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  治理
                </button>
              </div>
            )}

            {/* 1. View Switch */}
            <div className="flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5">
              <button
                type="button"
                data-testid="view-mode-table"
                onClick={() => setViewMode("table")}
                title="表格视图"
                className={`rounded-md p-1 transition ${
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
                className={`rounded-md p-1 transition ${
                  viewMode === "card"
                    ? "bg-[var(--surface-panel)] text-[var(--accent)] shadow-xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <LayoutGrid className="h-3.5 w-3.5" />
              </button>
            </div>

            {/* 2. Consolidated Filter Popover (Stage + Tags + Agent State + Health/Delivery) */}
            {(() => {
              const filterCount =
                (stageFilter !== "all" ? 1 : 0) +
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
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11.5px] font-medium transition ${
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
                          {STAGE_ORDER.map((st) => {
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
                                !p.isHidden &&
                                !p.isMissing &&
                                (includeArchived || p.stage !== "archived") &&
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
                                  setDormantOnly(false);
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
                              ["live", "对话中", agentCounts.live],
                              ["in_agent_view", "Agent View", agentCounts.inView],
                              ["hidden", "有已隐身", agentCounts.hidden],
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
                                  (includeArchived || p.stage !== "archived") &&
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

                      {(filterCount > 0 || attentionOnly || dormantOnly) && (
                        <div className="border-t border-[var(--border-hairline)] pt-2">
                          <button
                            type="button"
                            onClick={() => {
                              setStageFilter("all");
                              setHealthFilter(null);
                              setAttentionOnly(false);
                              setDormantOnly(false);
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
                hasCustomColWidths ||
                !hideStealthProjects ||
                showHiddenSection;
              return (
                <div className="relative" ref={displayRef}>
                  <button
                    type="button"
                    data-testid="overview-display-btn"
                    onClick={() => {
                      setFilterOpen(false);
                      setDisplayOpen((v) => !v);
                    }}
                    title="排序、分组、列显示与隐藏区设置"
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11.5px] font-medium transition ${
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
                        <span className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--text-secondary)]">
                          <ArrowUpDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                          排序方式
                        </span>
                        <select
                          data-testid="overview-sort-select"
                          value={sortKey}
                          onChange={(e) =>
                            setSortKey(e.target.value as SortKey)
                          }
                          className="cursor-pointer rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                        >
                          <option value="active">最近活跃</option>
                          <option value="manual">手动排序</option>
                          <option value="priority">优先级优先</option>
                          <option value="changes">待改数</option>
                          <option value="updated">最近更新</option>
                          <option value="name">名称 A-Z</option>
                        </select>
                      </div>

                      {/* Group By */}
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--text-secondary)]">
                          <Layers className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                          分组方式
                        </span>
                        <select
                          data-testid="overview-group-select"
                          value={groupBy}
                          onChange={(e) =>
                            setGroupBy(e.target.value as GroupByMode)
                          }
                          className="cursor-pointer rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                        >
                          {GROUP_BY_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </div>

                      {/* Compact vs Expanded Engineering Health Mode */}
                      <div className="border-t border-[var(--border-hairline)] pt-2.5">
                        <button
                          type="button"
                          data-testid="overview-compact-health-toggle"
                          onClick={() => setCompactHealthMode((v) => !v)}
                          title="默认直接展示环境图标与交付列（正常态静默、异常高亮）；开启极简模式后折叠为单点悬停浮层"
                          className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-[11.5px] transition ${
                            compactHealthMode
                              ? "bg-[var(--accent-soft)] font-medium text-[var(--accent)]"
                              : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          <span>极简单点状态模式</span>
                          <span className="font-mono text-[10px]">
                            {compactHealthMode ? "已开启" : "图标直显"}
                          </span>
                        </button>
                      </div>

                      {/* Table Columns (Table mode only) */}
                      {viewMode === "table" && (
                        <div className="border-t border-[var(--border-hairline)] pt-2.5">
                          <div className="mb-1.5 flex items-center justify-between">
                            <span className="text-[10.5px] font-semibold tracking-wider text-[var(--text-muted)] uppercase">
                              显示列
                            </span>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => {
                                  setVisibleCols({ ...FOCUS_VISIBLE_COLS });
                                  setColOverrides({});
                                }}
                                className="text-[11px] text-[var(--accent)] hover:underline"
                              >
                                专注 5 列
                              </button>
                              <span className="text-[var(--border-strong)]">
                                ·
                              </span>
                              <button
                                type="button"
                                onClick={() => {
                                  setVisibleCols({ ...GOVERNANCE_VISIBLE_COLS });
                                  setColOverrides({});
                                }}
                                className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                              >
                                治理全列
                              </button>
                            </div>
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

                      {/* Stealth & Hidden Zone Toggles */}
                      <div className="space-y-1 border-t border-[var(--border-hairline)] pt-2.5">
                        <div className="mb-1 text-[10.5px] font-semibold tracking-wider text-[var(--text-muted)] uppercase">
                          隐身与隐藏区
                        </div>
                        <button
                          type="button"
                          data-testid="overview-hide-stealth-toggle"
                          onClick={() => setHideStealthProjects((v) => !v)}
                          title="自动将全部会话已隐身或已删除的项目收进底部隐藏区（置顶项目与从未对话的新仓库不受影响）"
                          className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-[11.5px] transition ${
                            hideStealthProjects
                              ? "bg-amber-500/12 font-medium text-amber-700 dark:text-amber-300"
                              : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          <span className="inline-flex flex-col items-start text-left">
                            <span className="inline-flex items-center gap-1.5">
                              <EyeOff className="h-3.5 w-3.5" />
                              自动收起已清空会话的项目
                            </span>
                            <span className="pl-5 text-[10px] font-normal text-[var(--text-muted)]">
                              全隐身或已全删，不含新建空仓库与置顶
                            </span>
                          </span>
                          <span
                            className={`h-2 w-2 shrink-0 rounded-full ${
                              hideStealthProjects
                                ? "bg-amber-500"
                                : "bg-[var(--border-strong)]"
                            }`}
                          />
                        </button>
                        {onToggleShowHiddenSection && (
                          <button
                            type="button"
                            data-testid="overview-hidden-zone-toggle"
                            onClick={() => {
                              onToggleShowHiddenSection();
                              setDisplayOpen(false);
                            }}
                            className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-[11.5px] transition ${
                              showHiddenSection
                                ? "bg-[var(--accent-soft)] font-medium text-[var(--accent)]"
                                : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                            }`}
                          >
                            <span className="inline-flex items-center gap-1.5">
                              {showHiddenSection ? (
                                <Eye className="h-3.5 w-3.5" />
                              ) : (
                                <EyeOff className="h-3.5 w-3.5 opacity-75" />
                              )}
                              {showHiddenSection
                                ? "收起底部隐藏区"
                                : "展开底部隐藏与归档区"}
                            </span>
                            {hiddenZoneTotalCount > 0 && (
                              <span className="rounded-full bg-[var(--surface-subtle)] px-1.5 font-mono text-[10px] text-[var(--text-muted)]">
                                {hiddenZoneTotalCount}
                              </span>
                            )}
                          </button>
                        )}
                      </div>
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
              className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11.5px] font-medium transition ${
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
          (stageFilter !== "all" && stageFilter !== "active") ||
          (agentFilter && agentFilter !== "live")) && (
          <div
            data-testid="overview-active-filters-bar"
            className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-[var(--border-hairline)]/60 pt-2 text-[11px]"
          >
            <span className="text-[var(--text-muted)]">已筛选</span>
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
                    ? "Agent View"
                    : "有已隐身会话"}
                </span>
                <X className="h-2.5 w-2.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setStageFilter("all");
                setHealthFilter(null);
                setAttentionOnly(false);
                setDormantOnly(false);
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

      {/* Collapsible 1-line Today Focus Strip */}
      <TodayFocusStrip
        projects={projects}
        defaultAiEngine={defaultAiEngine}
        enabledAiEngines={enabledAiEngines}
        onOpenProject={onOpenProject}
        onOpenChangePool={onOpenChangePool}
        onOpenReport={onOpenReport}
        onQuickCaptureForProject={onQuickCaptureForProject}
        onContinueEngine={(path) => onContinueClaude?.(path)}
        onDataChanged={() => onBatchDone(true)}
        onToast={onToast}
      />

      {/* Active AI filter indicator (Live AI pulse is now unified in the top TitleBar; unmanaged T3 alerts live in the Notification Bell) */}
      {activeAiOnly && (
        <div
          data-testid="overview-live-ai-strip"
          className="mx-6 mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)]/50 px-3 py-1.5 text-[11.5px]"
        >
          <span className="font-medium text-[var(--text-primary)]">
            当前仅显示有活跃 AI 会话或告警的项目
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="overview-active-ai-toggle"
              onClick={() => setActiveAiOnly(false)}
              className="rounded-md border border-[var(--accent-border)] bg-[var(--surface-panel)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent)] transition hover:brightness-95"
            >
              清除筛选 ×
            </button>
            {onOpenSessionsRadar && (
              <button
                type="button"
                onClick={onOpenSessionsRadar}
                className="inline-flex items-center gap-0.5 rounded-md px-2 py-0.5 text-[11px] font-medium text-[var(--accent)] transition hover:bg-[var(--accent-soft)]"
              >
                脉冲雷达
                <ArrowUpRight className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Main Content */}
      <div
        ref={scrollRef}
        onScroll={handleContentScroll}
        className="flex-1 overflow-y-auto px-5 py-2.5"
      >
        {filtered.length === 0 ? (
          <div className="flex h-60 flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-hairline)] text-center">
            <p className="text-sm font-medium text-[var(--text-secondary)]">
              当前筛选条件下没有匹配的项目
            </p>
            {(healthFilter ||
              attentionOnly ||
              dormantOnly ||
              agentFilter ||
              tagFilter ||
              search ||
              stageFilter !== "all") && (
              <button
                onClick={() => {
                  setSearch("");
                  setStageFilter("all");
                  setHealthFilter(null);
                  setAttentionOnly(false);
                  setDormantOnly(false);
                  setAgentFilter(null);
                  setTagFilter(null);
                }}
                className="mt-2 text-xs font-medium text-[var(--accent)] hover:underline"
              >
                重置筛选
              </button>
            )}
          </div>
        ) : viewMode === "table" ? (
          <div
            data-testid="overview-table-card"
            className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]"
          >
            {/* Frozen Header Row: sticks cleanly against outer scrollRef and syncs horizontal scroll with body */}
            <div
              ref={tableHeaderScrollRef}
              onWheel={handleTableHeaderWheel}
              data-testid="overview-table-sticky-header"
              className={`sticky top-0 z-10 overflow-hidden border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] transition-shadow ${
                tableHeaderStuck
                  ? "rounded-t-none shadow-[0_6px_16px_-10px_rgba(15,23,42,0.28)] dark:shadow-[0_6px_18px_-8px_rgba(0,0,0,0.65)]"
                  : "rounded-t-xl"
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
                  <tr className="bg-[var(--surface-subtle)]/45 text-[11px] font-medium text-[var(--text-muted)]">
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
                            ? "sticky right-0 z-10 bg-[var(--surface-panel)]"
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

            {/* Horizontally Scrollable Table Body */}
            <div
              ref={tableBodyScrollRef}
              onScroll={handleTableBodyScroll}
              className="overflow-x-auto rounded-b-xl"
            >
              <table
                data-testid="overview-table"
                style={{ minWidth: `${tableMinWidthPx}px` }}
                className="w-full table-fixed border-collapse text-left text-sm"
              >
                <colgroup>
                  {batchMode && <col style={{ width: "32px" }} />}
                  {activeTableCols.map(([key]) => (
                    <col key={key} style={colStyleFor(key)} />
                  ))}
                </colgroup>
                <tbody className="divide-y divide-[var(--border-hairline)]/70">
                {groups.map((bucket) => {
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
                  return (
                    <Fragment key={bucket.key}>
                      {groupBy !== "none" && (
                        <tr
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
                      )}
                      {!collapsed &&
                        bucket.items.map((p) => {
                          const title = projectTitle(p);
                          const pending =
                            p.openChangeCount + p.inProgressChangeCount;
                          const checked = selectedIds.has(p.id);
                          const stealthStats = getProjectStealthStats(
                            stealthOverview,
                            p.path
                          );
                          const isStealthHiddenOnly =
                            stealthStats.hidden.length > 0 &&
                            stealthStats.visible.length === 0;
                          const menuOpen = rowMenu?.projectId === p.id;
                          const isDragging = draggingProjectId === p.id;
                          const isDragOver =
                            dragOverProjectId === p.id &&
                            draggingProjectId !== p.id;
                          const alertStatus = matchProjectAlertStatus(
                            p.path,
                            crossEngineAlerts
                          );
                          return (
                            <tr
                              key={p.id}
                              data-testid={`overview-row-${p.id}`}
                              draggable={canManualReorder}
                              onDragStart={(e) => {
                                rowGesture.cancel();
                                if (!canManualReorder) return;
                                setDraggingProjectId(p.id);
                                e.dataTransfer.effectAllowed = "move";
                                e.dataTransfer.setData("text/plain", p.id);
                              }}
                              onDragOver={(e) => {
                                if (!canManualReorder || !draggingProjectId) return;
                                e.preventDefault();
                                e.dataTransfer.dropEffect = "move";
                                if (dragOverProjectId !== p.id) {
                                  setDragOverProjectId(p.id);
                                }
                              }}
                              onDragLeave={() => {
                                if (dragOverProjectId === p.id) {
                                  setDragOverProjectId(null);
                                }
                              }}
                              onDrop={(e) => {
                                if (!canManualReorder) return;
                                e.preventDefault();
                                void handleProjectDrop(p);
                              }}
                              onDragEnd={() => {
                                setDraggingProjectId(null);
                                setDragOverProjectId(null);
                              }}
                              onMouseDown={preventDoubleClickSelection}
                              onClick={(e) => rowGesture.handleClick(p.id, e)}
                              onDoubleClick={(e) =>
                                rowGesture.handleDoubleClick(p.id, e)
                              }
                              onContextMenu={(e) => {
                                rowGesture.cancel();
                                e.preventDefault();
                                setRowMenu(null);
                                setGroupPicker(null);
                                const x = Math.min(
                                  e.clientX,
                                  window.innerWidth - 210
                                );
                                const y = Math.min(
                                  e.clientY,
                                  window.innerHeight - 400
                                );
                                setContextMenu({ project: p, x, y });
                              }}
                              className={`group cursor-pointer transition hover:bg-[var(--surface-subtle)]/55 ${
                                alertStatus === "blocked"
                                  ? "border-l-2 border-l-rose-500"
                                  : alertStatus === "redline"
                                  ? "border-l-2 border-l-amber-500"
                                  : alertStatus === "running"
                                  ? "border-l-2 border-l-emerald-500"
                                  : ""
                              } ${
                                checked
                                  ? "bg-[var(--accent-soft)]"
                                  : inspectedProjectId === p.id
                                  ? "bg-[var(--accent-soft)]/70 ring-1 ring-inset ring-[var(--accent-border)]"
                                  : ""
                              } ${isDragging ? "opacity-45" : ""} ${
                                isDragOver
                                  ? "bg-[var(--accent-soft)] ring-1 ring-inset ring-[var(--accent-border)]"
                                  : ""
                              }`}
                            >
                              {batchMode && (
                                <td
                                  className="py-2.5 pr-1 pl-2.5 text-center"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <input
                                    type="checkbox"
                                    data-testid={`overview-batch-checkbox-${p.id}`}
                                    checked={checked}
                                    onChange={() => toggleOne(p.id)}
                                    className="rounded border-[var(--border-hairline)] accent-[var(--accent-solid)]"
                                  />
                                </td>
                              )}

                              {/* Project cell */}
                              <td className="relative overflow-hidden py-2 pr-2 pl-4">
                                {canManualReorder && (
                                  <span
                                    data-testid={`overview-drag-${p.id}`}
                                    onClick={(e) => e.stopPropagation()}
                                    title={
                                      sortKey === "manual"
                                        ? "拖动调整项目顺序"
                                        : "拖动调整项目顺序（自动切换为手动排序）"
                                    }
                                    className={`absolute top-1/2 left-0.5 -translate-y-1/2 cursor-grab text-[var(--text-muted)] transition active:cursor-grabbing ${
                                      sortKey === "manual"
                                        ? "opacity-50 group-hover:opacity-100"
                                        : "opacity-0 group-hover:opacity-55 hover:opacity-100"
                                    }`}
                                  >
                                    <GripVertical className="h-3.5 w-3.5" />
                                  </span>
                                )}
                                <div className="flex min-w-0 items-center gap-1.5">
                                  {!visibleCols.stage && (
                                    <span
                                      title={`阶段：${STAGE_META[p.stage].label}`}
                                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${STAGE_META[p.stage].dotClass}`}
                                    />
                                  )}
                                  {p.isPinned && (
                                    <span
                                      title="已置顶（右键可取消置顶）"
                                      className="inline-flex shrink-0 text-amber-500"
                                    >
                                      <Pin className="h-3 w-3 fill-amber-500" />
                                    </span>
                                  )}
                                  <span
                                    className="truncate text-[13px] font-medium text-[var(--text-primary)] group-hover:text-[var(--accent)]"
                                    title={p.path}
                                  >
                                    {title}
                                  </span>
                                  {p.isMissing && (
                                    <span
                                      title="目录不可访问，点击进入重定位"
                                      className="shrink-0 text-rose-500"
                                    >
                                      <AlertTriangle className="h-3.5 w-3.5" />
                                    </span>
                                  )}
                                  {!p.isMissing &&
                                    !visibleCols.health &&
                                    !visibleCols.delivery &&
                                    (() => {
                                      const focusAlert =
                                        summarizeProjectHealthAlert(
                                          p,
                                          claudeEnabled
                                        );
                                      if (!focusAlert) return null;
                                      return (
                                        <span
                                          data-testid={`project-focus-alert-dot-${p.id}`}
                                          title={focusAlert.summary}
                                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                            focusAlert.severity === "error"
                                              ? "bg-rose-500"
                                              : "bg-amber-400/90"
                                          }`}
                                        />
                                      );
                                    })()}
                                  {claudeEnabled && stealthStats.unreadCount > 0 && (
                                    <button
                                      type="button"
                                      data-testid={`project-unread-dot-${p.id}`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        const target = stealthStats.unreadSessions[0];
                                        if (target) {
                                          api
                                            .openClaudeAttachTerminal(
                                              target.cwd ?? p.path,
                                              target.id,
                                              target.sessionId
                                            )
                                            .then(() => {
                                              onStealthChanged();
                                              onToast(
                                                `已打开刚完成的会话「${target.name || target.id}」`,
                                                "success"
                                              );
                                            })
                                            .catch((err) => onToast(String(err), "error"));
                                        }
                                      }}
                                      title={`有 ${stealthStats.unreadCount} 条刚完成未查看：${stealthStats.unreadSessions
                                        .map((s) => s.name || s.id)
                                        .join("、")}（点击查看并消红点）`}
                                      aria-label={`查看 ${stealthStats.unreadCount} 条刚完成的会话`}
                                      className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full hover:bg-rose-500/15"
                                    >
                                      <span className="h-1.5 w-1.5 rounded-full bg-rose-500" />
                                    </button>
                                  )}
                                  {claudeEnabled && stealthStats.liveCount > 0 && (
                                    <button
                                      type="button"
                                      data-testid={`project-live-dot-${p.id}`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onOpenProjectInSessions?.(p, "claude");
                                      }}
                                      title={
                                        stealthStats.workingLiveCount > 0
                                          ? `Agent 工作中：${stealthStats.workingLiveCount} 个运行中 / 共 ${stealthStats.liveCount} 个在线会话（点击直达会话中心筛选此项目）`
                                          : `Agent 对话中：${stealthStats.liveCount} 个在线会话（点击直达会话中心筛选此项目）`
                                      }
                                      className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/12 px-1.5 py-0 font-mono text-[9.5px] leading-4 font-medium text-emerald-700 transition hover:bg-emerald-500/20 dark:text-emerald-300"
                                    >
                                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                                      {stealthStats.liveCount}
                                    </button>
                                  )}
                                  {t3Enabled && (() => {
                                    const t3Act = lookupT3ActivityForProject(t3ActivityMap, p.path);
                                    if (!t3Act || t3Act.activeThreads === 0) return null;
                                    return (
                                      <button
                                        type="button"
                                        data-testid={`project-t3-dot-${p.id}`}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          onOpenProjectInSessions?.(p, "t3");
                                        }}
                                        title={
                                          t3Act.runningThreads > 0
                                            ? `T3 Code：${t3Act.runningThreads} 条运行中 / 共 ${t3Act.activeThreads} 条活跃线程（点击直达会话中心筛选此项目）`
                                            : `T3 Code：${t3Act.activeThreads} 条活跃线程（点击直达会话中心筛选此项目）`
                                        }
                                        className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--accent-soft)] px-1.5 py-0 font-mono text-[9.5px] leading-4 font-medium text-[var(--accent)] transition hover:bg-[var(--accent-soft-hover)]"
                                      >
                                        <span
                                          className={`h-1.5 w-1.5 rounded-full ${
                                            t3Act.runningThreads > 0
                                              ? "bg-[var(--accent)]"
                                              : "bg-[var(--accent)]/60"
                                          }`}
                                        />
                                        T3·{t3Act.activeThreads}
                                      </button>
                                    );
                                  })()}
                                </div>
                                {((groupBy !== "custom" && p.groupName) ||
                                  p.tags.length > 0) && (
                                  <div className="mt-0.5 flex flex-nowrap items-center gap-1 overflow-hidden">
                                    {groupBy !== "custom" && p.groupName && (
                                      <span
                                        data-testid={`project-group-badge-${p.id}`}
                                        title={`自定义分组：${p.groupName}（右键可调整分组）`}
                                        className="max-w-[84px] shrink-0 truncate rounded bg-[var(--surface-subtle)] px-1.5 py-0 text-[9.5px] leading-[15px] text-[var(--text-muted)]"
                                      >
                                        {p.groupName}
                                      </span>
                                    )}
                                    {p.tags.slice(0, 2).map((t) => (
                                      <button
                                        key={t}
                                        type="button"
                                        data-testid={`project-tag-${p.id}-${t}`}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setTagFilter((cur) =>
                                            cur === t ? null : t
                                          );
                                        }}
                                        title={`点击按标签 #${t} 筛选`}
                                        className={`max-w-[76px] shrink-0 truncate rounded-full border px-1.5 py-0 text-[9.5px] leading-[15px] font-medium transition hover:brightness-95 ${tagChipClass(t)} ${
                                          tagFilter === t
                                            ? "ring-1 ring-[var(--accent)]"
                                            : ""
                                        }`}
                                      >
                                        #{t}
                                      </button>
                                    ))}
                                    {p.tags.length > 2 && (
                                      <span
                                        title={p.tags
                                          .slice(2)
                                          .map((t) => `#${t}`)
                                          .join(" ")}
                                        className="shrink-0 font-mono text-[9.5px] text-[var(--text-muted)]"
                                      >
                                        +{p.tags.length - 2}
                                      </span>
                                    )}
                                  </div>
                                )}
                              </td>

                              {/* Priority Dropdown */}
                              {visibleCols.priority && (
                                <td
                                  className="px-1 py-2.5 text-center"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <select
                                    data-testid={`priority-select-${p.id}`}
                                    aria-label={`${title} 优先级`}
                                    value={p.priority}
                                    onChange={(e) =>
                                      onQuickChangePriority(
                                        p.id,
                                        e.target.value as Priority
                                      )
                                    }
                                    title="选择项目优先级（高 / 中 / 低）"
                                    className={`cursor-pointer rounded-md border px-1 py-0.5 text-[10.5px] font-semibold transition focus:outline-none ${PRIORITY_META[p.priority].badgeClass}`}
                                  >
                                    {PRIORITY_ORDER.map((pr) => (
                                      <option
                                        key={pr}
                                        value={pr}
                                        className="bg-[var(--surface-panel)] text-[var(--text-primary)]"
                                      >
                                        {PRIORITY_META[pr].label}
                                      </option>
                                    ))}
                                  </select>
                                </td>
                              )}

                              {/* Stage */}
                              {visibleCols.stage && (
                                <td
                                  className="overflow-hidden px-1.5 py-2.5"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <div className="inline-flex w-full items-center gap-1 rounded-md px-1 py-0.5 transition hover:bg-[var(--surface-subtle)]">
                                    <span
                                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${STAGE_META[p.stage].dotClass}`}
                                    />
                                    <select
                                      value={p.stage}
                                      onChange={(e) =>
                                        onQuickChangeStage(
                                          p.id,
                                          e.target.value as LifecycleStage
                                        )
                                      }
                                      className="w-full cursor-pointer truncate bg-transparent text-xs text-[var(--text-secondary)] focus:outline-none"
                                    >
                                      {STAGE_ORDER.map((s) => (
                                        <option
                                          key={s}
                                          value={s}
                                          className="bg-[var(--surface-panel)] text-[var(--text-primary)]"
                                        >
                                          {STAGE_META[s].label}
                                        </option>
                                      ))}
                                    </select>
                                  </div>
                                </td>
                              )}

                              {/* Health */}
                              {visibleCols.health && (
                                <td className="overflow-hidden px-1.5 py-2.5">
                                  {compactHealthMode ? (
                                    <CompactHealthDot
                                      project={p}
                                      sessionInfo={
                                        claudeEnabled
                                          ? {
                                              liveCount: stealthStats.liveCount,
                                              hiddenCount: stealthStats.hidden.length,
                                              unreadCount: stealthStats.unreadCount,
                                              isProtected: stealthStats.isProtected,
                                            }
                                          : null
                                      }
                                    />
                                  ) : p.isMissing ? (
                                    <span className="text-xs text-[var(--text-muted)]/50">
                                      —
                                    </span>
                                  ) : p.projectKind === "general" ? (
                                    <span
                                      title="普通项目：不参与 Git / CodeGraph / 交付检查"
                                      className={`inline-flex rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${PROJECT_KIND_META.general.badgeClass}`}
                                    >
                                      {PROJECT_KIND_META.general.label}
                                    </span>
                                  ) : (
                                    <HealthIconStrip
                                      health={p.health}
                                      showBgIsolation={claudeEnabled}
                                    />
                                  )}
                                </td>
                              )}

                              {/* Delivery */}
                              {!compactHealthMode && visibleCols.delivery && (
                                <td className="overflow-hidden px-1.5 py-2.5">
                                  {p.projectKind === "general" ? (
                                    <span className="text-xs text-[var(--text-muted)]/50">
                                      —
                                    </span>
                                  ) : (
                                    <DeliveryCompactIndicator project={p} />
                                  )}
                                </td>
                              )}

                              {/* Next step */}
                              {visibleCols.focus && (
                                <td className="overflow-hidden px-2 py-2.5">
                                  {p.nextChange ? (
                                    <div
                                      className="flex items-center gap-1.5"
                                      title={[
                                        `${PRIORITY_META[p.nextChange.priority].label}优先级 · ${STATUS_META[p.nextChange.status].label}`,
                                        p.currentFocus
                                          ? `项目目标：${p.currentFocus}`
                                          : null,
                                      ]
                                        .filter(Boolean)
                                        .join("\n")}
                                    >
                                      {onCompleteNextChange ? (
                                        <button
                                          type="button"
                                          data-testid={`quick-complete-next-${p.id}`}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            onCompleteNextChange(p);
                                          }}
                                          title="勾选完成此下一步（5 秒内可撤销）"
                                          className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border border-[var(--border-hairline)] text-transparent transition-colors hover:border-emerald-500 hover:bg-emerald-500/15 hover:text-emerald-600 dark:hover:text-emerald-400"
                                        >
                                          <Check className="h-2.5 w-2.5" />
                                        </button>
                                      ) : (
                                        <span
                                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${PRIORITY_META[p.nextChange.priority].dotClass}`}
                                        />
                                      )}
                                      <span className="block min-w-0 flex-1 truncate text-xs text-[var(--text-secondary)]">
                                        {p.nextChange.title}
                                      </span>
                                      <NextChangeSwitcher
                                        project={p}
                                        pendingCount={pending}
                                        onOpenProject={onOpenProject}
                                        onDataChanged={() => onBatchDone(true)}
                                        onToast={onToast}
                                      />
                                      {onQuickAddChange && (
                                        <button
                                          type="button"
                                          data-testid={`quick-add-change-trigger-${p.id}`}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            setQuickAddTarget(p);
                                            setQuickAddTitle("");
                                            setQuickAddPriority("medium");
                                          }}
                                          title="快速新增一条待改项"
                                          className="shrink-0 rounded p-0.5 text-[var(--text-muted)] opacity-0 transition-opacity group-hover:opacity-100 hover:bg-[var(--surface-subtle)] hover:text-[var(--accent)]"
                                        >
                                          <Plus className="h-3 w-3" />
                                        </button>
                                      )}
                                    </div>
                                  ) : (
                                    <div className="flex items-center gap-1.5">
                                      <span className="text-xs text-[var(--text-muted)]/40">
                                        —
                                      </span>
                                      {onQuickAddChange && (
                                        <button
                                          type="button"
                                          data-testid={`quick-add-change-trigger-${p.id}`}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            setQuickAddTarget(p);
                                            setQuickAddTitle("");
                                            setQuickAddPriority("medium");
                                          }}
                                          title="快速记一条待改项"
                                          className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] opacity-0 transition-opacity group-hover:opacity-100 hover:bg-[var(--surface-subtle)] hover:text-[var(--accent)]"
                                        >
                                          <Plus className="h-2.5 w-2.5" />
                                          记待改
                                        </button>
                                      )}
                                    </div>
                                  )}
                                </td>
                              )}

                              {/* Last Active + Unified Temperature Dot (Zero extra columns) */}
                              {visibleCols.active && (() => {
                                const activity = describeProjectActivity(
                                  p,
                                  stealthOverview,
                                  t3ActivityMap
                                );
                                const temp = describeProjectTemperature(
                                  p,
                                  stealthOverview,
                                  Math.floor(Date.now() / 1000),
                                  t3ActivityMap
                                );
                                const hasActivity =
                                  activity.liveState !== "idle" ||
                                  activity.activeTs > 0;
                                const tooltip = [
                                  `温冷状态：${temp.label}（${temp.hint}）`,
                                  ...activity.tooltipLines,
                                ].join("\n");
                                return (
                                  <td className="overflow-hidden px-1.5 py-2.5">
                                    <span
                                      title={tooltip}
                                      className={`inline-flex max-w-full items-center gap-1.5 font-mono text-[11px] ${
                                        activity.liveState !== "idle"
                                          ? "font-medium text-emerald-600 dark:text-emerald-400"
                                          : "text-[var(--text-muted)]"
                                      }`}
                                    >
                                      <span
                                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                          activity.liveState !== "idle"
                                            ? "animate-pulse bg-emerald-500"
                                            : ""
                                        }`}
                                        style={
                                          activity.liveState === "idle"
                                            ? { backgroundColor: temp.dotColor }
                                            : undefined
                                        }
                                      />
                                      <span className="truncate">
                                        {hasActivity ? activity.label : "未动过"}
                                      </span>
                                    </span>
                                  </td>
                                );
                              })()}

                              {/* Pending Changes */}
                              {visibleCols.changes && (
                                <td className="px-1.5 py-2.5 text-center">
                                  {pending > 0 ? (
                                    <span
                                      className={`inline-flex rounded-full px-1.5 py-0.5 font-mono text-[11px] font-medium ${
                                        p.highPriorityCount > 0
                                          ? "bg-rose-500/15 text-rose-600 dark:text-rose-300"
                                          : "bg-[var(--accent-soft)] text-[var(--accent)]"
                                      }`}
                                      title={`待处理 ${p.openChangeCount} · 进行中 ${p.inProgressChangeCount} · 高优 ${p.highPriorityCount}`}
                                    >
                                      {pending}
                                    </span>
                                  ) : (
                                    <span className="font-mono text-[11px] text-[var(--text-muted)]/35">
                                      —
                                    </span>
                                  )}
                                </td>
                              )}

                              {/* Sticky Compact Quick Actions + More Menu */}
                              <td
                                className="sticky right-0 whitespace-nowrap bg-[var(--surface-panel)] py-2.5 pr-2 pl-1 text-right group-hover:bg-[var(--surface-subtle)]"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <div
                                  data-row-action-menu
                                  className={`inline-flex items-center justify-end gap-0.5 transition-opacity duration-150 ${
                                    inspectedProjectId === p.id ||
                                    menuOpen ||
                                    claudeMenu?.project.id === p.id
                                      ? "opacity-100"
                                      : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"
                                  }`}
                                >
                                  {!p.isMissing && (
                                    <>
                                      {onContinueClaude && (
                                        <button
                                          type="button"
                                          data-testid={`quick-continue-claude-${p.id}`}
                                          onClick={(e) => {
                                            if (claudeMenu?.project.id === p.id) {
                                              setClaudeMenu(null);
                                              return;
                                            }
                                            setRowMenu(null);
                                            const rect =
                                              e.currentTarget.getBoundingClientRect();
                                            const openUp =
                                              window.innerHeight - rect.bottom < 250;
                                            setClaudeMenu({
                                              project: p,
                                              top: openUp
                                                ? rect.top - 4
                                                : rect.bottom + 4,
                                              left: Math.min(
                                                window.innerWidth - 244,
                                                Math.max(8, rect.right - 236)
                                              ),
                                              openUp,
                                            });
                                          }}
                                          title="Claude 会话快捷菜单（打开新对话 / 续聊 / 选会话 / 查看刚完成）"
                                          className={`shrink-0 rounded-md p-1 transition hover:bg-emerald-500/12 hover:text-emerald-600 dark:hover:text-emerald-400 ${
                                            menuOpen ||
                                            claudeMenu?.project.id === p.id
                                              ? "text-emerald-600 opacity-100"
                                              : "text-[var(--text-muted)] opacity-55 group-hover:opacity-100"
                                          }`}
                                        >
                                          <Play className="h-3.5 w-3.5" />
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        onClick={() => onOpenEditor(p.path)}
                                        title="打开编辑器"
                                        className={`shrink-0 rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--surface-panel)] hover:text-[var(--accent)] ${
                                          menuOpen
                                            ? "opacity-100"
                                            : "opacity-50 group-hover:opacity-100"
                                        }`}
                                      >
                                        <Code2 className="h-3.5 w-3.5" />
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => onOpenTerminal(p.path)}
                                        title="打开终端"
                                        className={`shrink-0 rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--surface-panel)] hover:text-[var(--text-primary)] ${
                                          menuOpen
                                            ? "opacity-100"
                                            : "opacity-50 group-hover:opacity-100"
                                        }`}
                                      >
                                        <Terminal className="h-3.5 w-3.5" />
                                      </button>
                                    </>
                                  )}
                                  <button
                                    type="button"
                                    data-testid={`row-more-btn-${p.id}`}
                                    onClick={(e) => {
                                      if (rowMenu?.projectId === p.id) {
                                        setRowMenu(null);
                                        return;
                                      }
                                      setContextMenu(null);
                                      setGroupPicker(null);
                                      const rect =
                                        e.currentTarget.getBoundingClientRect();
                                      const menuWidth = 188;
                                      const estHeight = 320;
                                      const openUp =
                                        rect.bottom + estHeight >
                                          window.innerHeight && rect.top > 200;
                                      const left = Math.max(
                                        8,
                                        Math.min(
                                          rect.right - menuWidth,
                                          window.innerWidth - menuWidth - 8
                                        )
                                      );
                                      const top = openUp
                                        ? Math.max(8, rect.top - 6)
                                        : Math.min(
                                            rect.bottom + 6,
                                            window.innerHeight - 24
                                          );
                                      setRowMenu({
                                        projectId: p.id,
                                        top,
                                        left,
                                        openUp,
                                      });
                                    }}
                                    title="更多操作"
                                    className={`shrink-0 rounded-md p-1 transition ${
                                      menuOpen || isStealthHiddenOnly
                                        ? "bg-[var(--surface-subtle)] text-[var(--text-primary)] opacity-100"
                                        : "text-[var(--text-muted)] opacity-60 group-hover:opacity-100 hover:bg-[var(--surface-panel)] hover:text-[var(--text-primary)]"
                                    }`}
                                  >
                                    <MoreHorizontal className="h-3.5 w-3.5" />
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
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
                      {bucket.items.map((p) => {
                        const title = projectTitle(p);
                        const pending =
                          p.openChangeCount + p.inProgressChangeCount;
                        const checked = selectedIds.has(p.id);
                        const stealthStats = getProjectStealthStats(
                          stealthOverview,
                          p.path
                        );
                        const hasAnyAgents =
                          stealthStats.visible.length > 0 ||
                          stealthStats.hidden.length > 0;
                        const isStealthHiddenOnly =
                          stealthStats.hidden.length > 0 &&
                          stealthStats.visible.length === 0;
                        const isDragging = draggingProjectId === p.id;
                        const isDragOver =
                          dragOverProjectId === p.id &&
                          draggingProjectId !== p.id;
                        const alertStatus = matchProjectAlertStatus(
                          p.path,
                          crossEngineAlerts
                        );
                        return (
                          <div
                            key={p.id}
                            data-testid={`overview-card-${p.id}`}
                            draggable={canManualReorder}
                            onDragStart={(e) => {
                              rowGesture.cancel();
                              if (!canManualReorder) return;
                              setDraggingProjectId(p.id);
                              e.dataTransfer.effectAllowed = "move";
                              e.dataTransfer.setData("text/plain", p.id);
                            }}
                            onDragOver={(e) => {
                              if (!canManualReorder || !draggingProjectId) return;
                              e.preventDefault();
                              e.dataTransfer.dropEffect = "move";
                              if (dragOverProjectId !== p.id) {
                                setDragOverProjectId(p.id);
                              }
                            }}
                            onDragLeave={() => {
                              if (dragOverProjectId === p.id) {
                                setDragOverProjectId(null);
                              }
                            }}
                            onDrop={(e) => {
                              if (!canManualReorder) return;
                              e.preventDefault();
                              void handleProjectDrop(p);
                            }}
                            onDragEnd={() => {
                              setDraggingProjectId(null);
                              setDragOverProjectId(null);
                            }}
                            onMouseDown={preventDoubleClickSelection}
                            onClick={(e) => rowGesture.handleClick(p.id, e)}
                            onDoubleClick={(e) =>
                              rowGesture.handleDoubleClick(p.id, e)
                            }
                            onContextMenu={(e) => {
                              rowGesture.cancel();
                              e.preventDefault();
                              const x = Math.min(
                                e.clientX,
                                window.innerWidth - 210
                              );
                              const y = Math.min(
                                e.clientY,
                                window.innerHeight - 400
                              );
                              setContextMenu({ project: p, x, y });
                            }}
                            className={`pm-card pm-card-interactive group relative flex cursor-pointer flex-col justify-between overflow-hidden rounded-xl border p-4 ${
                              alertStatus === "blocked"
                                ? "border-l-2 border-l-rose-500"
                                : alertStatus === "redline"
                                ? "border-l-2 border-l-amber-500"
                                : alertStatus === "running"
                                ? "border-l-2 border-l-emerald-500"
                                : ""
                            } ${
                              checked
                                ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                                : inspectedProjectId === p.id
                                ? "border-[var(--accent)] bg-[var(--accent-soft)]/55 ring-1 ring-[var(--accent-border)]"
                                : isDragOver
                                ? "border-[var(--accent)] ring-1 ring-[var(--accent-border)]"
                                : "border-[var(--border-hairline)]"
                            } ${isDragging ? "opacity-45" : ""}`}
                          >
                            <div>
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  {batchMode && (
                                    <input
                                      type="checkbox"
                                      data-testid={`overview-batch-checkbox-${p.id}`}
                                      checked={checked}
                                      onClick={(e) => e.stopPropagation()}
                                      onChange={() => toggleOne(p.id)}
                                      className="rounded border-[var(--border-hairline)] accent-[var(--accent)]"
                                    />
                                  )}
                                  {canManualReorder && (
                                    <span
                                      data-testid={`overview-drag-${p.id}`}
                                      onClick={(e) => e.stopPropagation()}
                                      title={
                                        sortKey === "manual"
                                          ? "拖动调整项目顺序"
                                          : "拖动调整项目顺序（自动切换为手动排序）"
                                      }
                                      className={`shrink-0 cursor-grab text-[var(--text-muted)] transition active:cursor-grabbing ${
                                        sortKey === "manual"
                                          ? "opacity-55 group-hover:opacity-100"
                                          : "opacity-0 group-hover:opacity-55 hover:opacity-100"
                                      }`}
                                    >
                                      <GripVertical className="h-3.5 w-3.5" />
                                    </span>
                                  )}
                                  <h3
                                    className="truncate text-sm font-semibold text-[var(--text-primary)] group-hover:text-[var(--accent)]"
                                    title={p.path}
                                  >
                                    {title}
                                  </h3>
                                </div>
                                <StageBadge stage={p.stage} />
                              </div>

                              {/* Calm secondary metadata row */}
                              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                                <select
                                  value={p.priority}
                                  onClick={(e) => e.stopPropagation()}
                                  onChange={(e) => {
                                    e.stopPropagation();
                                    onQuickChangePriority(
                                      p.id,
                                      e.target.value as Priority
                                    );
                                  }}
                                  title="选择项目优先级"
                                  className={`shrink-0 cursor-pointer rounded-md border px-1 py-0 text-[10px] leading-4 font-semibold focus:outline-none ${PRIORITY_META[p.priority].badgeClass}`}
                                >
                                  {PRIORITY_ORDER.map((pr) => (
                                    <option
                                      key={pr}
                                      value={pr}
                                      className="bg-[var(--surface-panel)] text-[var(--text-primary)]"
                                    >
                                      {PRIORITY_META[pr].label}
                                    </option>
                                  ))}
                                </select>
                                {stealthStats.isProtected && (
                                  <span
                                    title="受保护项目（防隐身与总览隐藏）"
                                    className="inline-flex shrink-0 text-violet-500"
                                  >
                                    <ShieldCheck className="h-3.5 w-3.5" />
                                  </span>
                                )}
                                {p.groupName && groupBy !== "custom" && (
                                  <span className="max-w-[120px] shrink-0 truncate rounded bg-[var(--surface-subtle)] px-1.5 py-0 text-[10px] leading-4 text-[var(--text-muted)]">
                                    {p.groupName}
                                  </span>
                                )}
                                {stealthStats.hidden.length > 0 ? (
                                  <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-violet-500/12 px-1.5 py-0 font-mono text-[10px] leading-4 font-medium text-violet-700 dark:text-violet-300">
                                    <EyeOff className="h-2.5 w-2.5" />
                                    {stealthStats.hidden.length}
                                  </span>
                                ) : stealthStats.liveCount > 0 ? (
                                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/12 px-1.5 py-0 font-mono text-[10px] leading-4 font-medium text-emerald-700 dark:text-emerald-300">
                                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                                    {stealthStats.liveCount}
                                  </span>
                                ) : null}
                                {t3Enabled && (() => {
                                  const t3Act = lookupT3ActivityForProject(t3ActivityMap, p.path);
                                  if (!t3Act || t3Act.activeThreads === 0) return null;
                                  return (
                                    <span
                                      title={`T3 Code：${t3Act.activeThreads} 条活跃线程`}
                                      className="inline-flex shrink-0 items-center gap-1 rounded-full bg-cyan-500/12 px-1.5 py-0 font-mono text-[10px] leading-4 font-medium text-cyan-700 dark:text-cyan-300"
                                    >
                                      <span className="h-1.5 w-1.5 rounded-full bg-cyan-500" />
                                      T3·{t3Act.activeThreads}
                                    </span>
                                  );
                                })()}
                              </div>

                              {p.tags.length > 0 && (
                                <div className="mt-2 flex flex-wrap items-center gap-1">
                                  {p.tags.slice(0, 4).map((t) => (
                                    <button
                                      key={t}
                                      type="button"
                                      data-testid={`card-project-tag-${p.id}-${t}`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setTagFilter((cur) =>
                                          cur === t ? null : t
                                        );
                                      }}
                                      title={`点击按标签 #${t} 筛选`}
                                      className={`rounded-full border px-1.5 py-0 text-[10px] leading-4 font-medium transition hover:brightness-95 ${tagChipClass(t)} ${
                                        tagFilter === t
                                          ? "ring-1 ring-[var(--accent)]"
                                          : ""
                                      }`}
                                    >
                                      #{t}
                                    </button>
                                  ))}
                                  {p.tags.length > 4 && (
                                    <span className="font-mono text-[10px] text-[var(--text-muted)]">
                                      +{p.tags.length - 4}
                                    </span>
                                  )}
                                </div>
                              )}

                              {p.isMissing ? (
                                <div className="mt-3 flex items-center gap-1.5 text-xs text-rose-500">
                                  <AlertTriangle className="h-3.5 w-3.5" />
                                  路径不可访问
                                </div>
                              ) : compactHealthMode ? (
                                <div className="mt-3 flex items-center justify-between gap-2">
                                  <CompactHealthDot
                                    project={p}
                                    sessionInfo={
                                      claudeEnabled
                                        ? {
                                            liveCount: stealthStats.liveCount,
                                            hiddenCount: stealthStats.hidden.length,
                                            unreadCount: stealthStats.unreadCount,
                                            isProtected: stealthStats.isProtected,
                                          }
                                        : null
                                    }
                                  />
                                </div>
                              ) : (
                                <div className="mt-3 flex items-center justify-between gap-2">
                                  {p.projectKind === "general" ? (
                                    <span
                                      className={`inline-flex rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${PROJECT_KIND_META.general.badgeClass}`}
                                    >
                                      {PROJECT_KIND_META.general.label}
                                    </span>
                                  ) : (
                                    <HealthIconStrip
                                      health={p.health}
                                      showBgIsolation={claudeEnabled}
                                    />
                                  )}
                                  {p.projectKind !== "general" && (
                                    <DeliveryCompactIndicator project={p} />
                                  )}
                                </div>
                              )}

                              <div className="mt-3 line-clamp-2 min-h-[2.25rem] text-xs leading-relaxed text-[var(--text-secondary)]">
                                {p.nextChange ? (
                                  <span
                                    className="flex items-start gap-1.5"
                                    title={[
                                      `${PRIORITY_META[p.nextChange.priority].label}优先级 · ${STATUS_META[p.nextChange.status].label}`,
                                      p.currentFocus
                                        ? `项目目标：${p.currentFocus}`
                                        : null,
                                    ]
                                      .filter(Boolean)
                                      .join("\n")}
                                  >
                                    {onCompleteNextChange ? (
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          onCompleteNextChange(p);
                                        }}
                                        title="勾选完成此下一步（5 秒内可撤销）"
                                        className="mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border border-[var(--border-hairline)] text-transparent transition-colors hover:border-emerald-500 hover:bg-emerald-500/15 hover:text-emerald-600 dark:hover:text-emerald-400"
                                      >
                                        <Check className="h-2.5 w-2.5" />
                                      </button>
                                    ) : (
                                      <span
                                        className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${PRIORITY_META[p.nextChange.priority].dotClass}`}
                                      />
                                    )}
                                    <span className="line-clamp-2 flex-1">
                                      {p.nextChange.title}
                                    </span>
                                    <NextChangeSwitcher
                                      project={p}
                                      pendingCount={pending}
                                      onOpenProject={onOpenProject}
                                      onDataChanged={() => onBatchDone(true)}
                                      onToast={onToast}
                                    />
                                  </span>
                                ) : (
                                  <span className="text-[var(--text-muted)]/60">
                                    暂无待改项
                                  </span>
                                )}
                              </div>
                            </div>

                            <div className="mt-3 flex items-center justify-between border-t border-[var(--border-hairline)]/70 pt-2.5 text-xs">
                              <div className="flex items-center gap-2 text-[var(--text-muted)]">
                                {pending > 0 && (
                                  <span>
                                    待改{" "}
                                    <strong
                                      className={`font-mono ${
                                        p.highPriorityCount > 0
                                          ? "text-rose-500"
                                          : "text-[var(--text-primary)]"
                                      }`}
                                    >
                                      {pending}
                                    </strong>
                                  </span>
                                )}
                                {(() => {
                                  const activity = describeProjectActivity(
                                    p,
                                    stealthOverview,
                                    t3ActivityMap
                                  );
                                  const temp = describeProjectTemperature(
                                    p,
                                    stealthOverview,
                                    Math.floor(Date.now() / 1000),
                                    t3ActivityMap
                                  );
                                  const hasActivity =
                                    activity.liveState !== "idle" ||
                                    activity.activeTs > 0;
                                  const tooltip = [
                                    `温冷状态：${temp.label}（${temp.hint}）`,
                                    ...activity.tooltipLines,
                                  ].join("\n");
                                  return (
                                    <span
                                      title={tooltip}
                                      className={`inline-flex items-center gap-1.5 font-mono text-[11px] ${
                                        activity.liveState !== "idle"
                                          ? "font-medium text-emerald-600 dark:text-emerald-400"
                                          : ""
                                      }`}
                                    >
                                      <span
                                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                          activity.liveState !== "idle"
                                            ? "animate-pulse bg-emerald-500"
                                            : ""
                                        }`}
                                        style={
                                          activity.liveState === "idle"
                                            ? { backgroundColor: temp.dotColor }
                                            : undefined
                                        }
                                      />
                                      {hasActivity ? activity.label : "未动过"}
                                    </span>
                                  );
                                })()}
                              </div>
                              <div
                                className="flex items-center gap-0.5 opacity-60 transition group-hover:opacity-100"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {!p.isMissing && (
                                  <>
                                    <button
                                      onClick={() => onOpenEditor(p.path)}
                                      title="打开编辑器"
                                      className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--accent)]"
                                    >
                                      <Code2 className="h-3.5 w-3.5" />
                                    </button>
                                    <button
                                      onClick={() => onOpenTerminal(p.path)}
                                      title="打开终端"
                                      className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                                    >
                                      <Terminal className="h-3.5 w-3.5" />
                                    </button>
                                  </>
                                )}
                                {hasAnyAgents && (
                                  <button
                                    onClick={() => handleToggleProjectStealth(p)}
                                    disabled={stealthBusyPath === p.path}
                                    title={
                                      isStealthHiddenOnly
                                        ? `恢复隐身的 ${stealthStats.hidden.length} 条会话`
                                        : `隐身在 Agent View 中的 ${stealthStats.visible.length} 条会话`
                                    }
                                    className={`rounded p-1 transition disabled:opacity-50 ${
                                      isStealthHiddenOnly
                                        ? "text-emerald-600 hover:bg-emerald-500/10 dark:text-emerald-400"
                                        : "text-[var(--text-muted)] hover:bg-violet-500/10 hover:text-violet-600 dark:hover:text-violet-300"
                                    }`}
                                  >
                                    {isStealthHiddenOnly ? (
                                      <Eye className="h-3.5 w-3.5" />
                                    ) : (
                                      <EyeOff className="h-3.5 w-3.5" />
                                    )}
                                  </button>
                                )}
                                <button
                                  onClick={() => onRemoveProject(p)}
                                  title="从管理器移除（不删磁盘文件）"
                                  className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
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

        {/* Subtle bottom-of-list link to expand Hidden/Archived Zone when collapsed */}
        {!showHiddenSection &&
          hiddenZoneTotalCount > 0 &&
          onToggleShowHiddenSection && (
            <div className="mt-4 flex justify-center">
              <button
                type="button"
                data-testid="overview-bottom-hidden-link"
                onClick={onToggleShowHiddenSection}
                className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--surface-panel)]/70 px-3 py-1 text-[11px] text-[var(--text-muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                <EyeOff className="h-3 w-3 opacity-75" />
                <span>查看隐藏与归档项目（{hiddenZoneTotalCount}）</span>
              </button>
            </div>
          )}

        {/* Collapsible Hidden & Archived Zone at bottom of Overview */}
        {showHiddenSection && (
          <div
            data-testid="overview-hidden-zone"
            className="pm-card mt-5 overflow-hidden rounded-xl border border-[var(--border-hairline)]"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-subtle)]/55 px-4 py-2.5">
              <div className="flex items-center gap-2 text-xs font-medium text-[var(--text-secondary)]">
                <EyeOff className="h-3.5 w-3.5 opacity-75" />
                <span>总览隐藏区（已隐藏、已隐身、会话已删与已归档）</span>
                <span className="rounded-full bg-[var(--surface-panel)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                  {hiddenZoneProjects.length}
                </span>
              </div>
              <div className="flex items-center gap-3">
                {hiddenZoneStealthCount > 0 && (
                  <button
                    type="button"
                    data-testid="hidden-zone-unfilter-stealth"
                    onClick={() => setHideStealthProjects(false)}
                    className="text-[11px] font-medium text-violet-600 hover:underline dark:text-violet-300"
                  >
                    全部显回主列表（{hiddenZoneStealthCount}）
                  </button>
                )}
                {onToggleShowHiddenSection && (
                  <button
                    type="button"
                    onClick={onToggleShowHiddenSection}
                    className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    收起
                  </button>
                )}
              </div>
            </div>
            {hiddenZoneProjects.length === 0 ? (
              <div className="py-6 text-center text-xs text-[var(--text-muted)]">
                隐藏区为空 — 可右键项目选「在总览中隐藏」，或在「显示」面板开启「自动收起已清空会话的项目」
              </div>
            ) : (
              <div className="divide-y divide-[var(--border-hairline)]">
                {hiddenZoneProjects.map((p) => {
                  const isStealthFiltered =
                    hideStealthProjects &&
                    !p.isHidden &&
                    p.stage !== "archived" &&
                    isStealthHiddenProject(p, stealthOverview);
                  const isDeletedFiltered =
                    hideStealthProjects &&
                    !p.isHidden &&
                    p.stage !== "archived" &&
                    isDeletedSessionsProject(p, stealthOverview);
                  return (
                    <div
                      key={p.id}
                      data-testid={`hidden-zone-row-${p.id}`}
                      onMouseDown={preventDoubleClickSelection}
                      onClick={(e) => rowGesture.handleClick(p.id, e)}
                      onDoubleClick={(e) =>
                        rowGesture.handleDoubleClick(p.id, e)
                      }
                      className={`flex cursor-pointer items-center justify-between gap-3 px-4 py-2.5 text-xs transition hover:bg-[var(--surface-subtle)]/50 ${
                        inspectedProjectId === p.id ? "bg-[var(--accent-soft)]/60" : ""
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-medium text-[var(--text-secondary)]">
                          {projectTitle(p)}
                        </span>
                        {p.isHidden && (
                          <span className="shrink-0 rounded-full border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                            总览隐藏
                          </span>
                        )}
                        {isStealthFiltered && (
                          <span
                            data-testid={`hidden-zone-stealth-badge-${p.id}`}
                            className="shrink-0 rounded-full border border-violet-500/30 bg-violet-500/10 px-1.5 py-0.5 text-[10px] text-violet-700 dark:text-violet-300"
                          >
                            Agent 已隐身
                          </span>
                        )}
                        {isDeletedFiltered && (
                          <span
                            data-testid={`hidden-zone-deleted-badge-${p.id}`}
                            className="shrink-0 rounded-full border border-amber-500/35 bg-amber-500/12 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300"
                          >
                            会话已删 ({p.claudeActivity.sessionCount})
                          </span>
                        )}
                        {p.stage === "archived" && (
                          <span className="shrink-0 rounded-full border border-zinc-500/25 bg-zinc-500/10 px-1.5 py-0.5 text-[10px] text-zinc-500">
                            已归档
                          </span>
                        )}
                        {p.groupName && (
                          <span className="truncate rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                            {p.groupName}
                          </span>
                        )}
                      </div>
                      <div
                        className="flex shrink-0 items-center gap-1.5"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {p.isHidden && onToggleHideProject && (
                          <button
                            type="button"
                            data-testid={`unhide-project-${p.id}`}
                            onClick={() => onToggleHideProject(p)}
                            className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                          >
                            <Eye className="h-3 w-3" />
                            取消隐藏
                          </button>
                        )}
                        {isStealthFiltered && (
                          <button
                            type="button"
                            data-testid={`restore-stealth-project-${p.id}`}
                            disabled={stealthBusyPath === p.path}
                            onClick={() => handleToggleProjectStealth(p)}
                            className="inline-flex items-center gap-1 rounded-md border border-violet-500/35 bg-violet-500/10 px-2 py-1 text-[11px] font-medium text-violet-700 hover:bg-violet-500/20 disabled:opacity-50 dark:text-violet-300"
                          >
                            <Eye className="h-3 w-3" />
                            恢复会话
                          </button>
                        )}
                        {isDeletedFiltered && (
                          <>
                            <button
                              type="button"
                              data-testid={`new-chat-deleted-project-${p.id}`}
                              onClick={() => onOpenTerminal(p.path)}
                              title="在该项目目录打开 Claude 终端开始新对话"
                              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--accent)]"
                            >
                              <Terminal className="h-3 w-3" />
                              新对话
                            </button>
                            <button
                              type="button"
                              data-testid={`restore-deleted-project-${p.id}`}
                              disabled={stealthBusyPath === p.path}
                              onClick={async () => {
                                setStealthBusyPath(p.path);
                                try {
                                  const list = await api.listDeletedAgentSessions(
                                    null,
                                    p.path
                                  );
                                  if (list.length === 0) {
                                    onToast(
                                      `【${projectTitle(p)}】未找到可恢复的已删会话`,
                                      "info"
                                    );
                                    return;
                                  }
                                  const latest = list[0];
                                  const rep =
                                    await api.restoreDeletedAgentSessions(
                                      [latest.jsonlPath],
                                      latest.wasPinned
                                    );
                                  onToast(
                                    `【${projectTitle(p)}】${rep.message}`,
                                    rep.failed.length > 0 ? "error" : "success"
                                  );
                                  onStealthChanged();
                                } catch (err) {
                                  onToast(`恢复会话失败: ${String(err)}`, "error");
                                } finally {
                                  setStealthBusyPath(null);
                                }
                              }}
                              title="恢复该项目最近一条已删除的 Agent View 会话卡片，项目将同步回到主列表"
                              className="inline-flex items-center gap-1 rounded-md border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[11px] font-medium text-amber-700 hover:bg-amber-500/20 disabled:opacity-50 dark:text-amber-300"
                            >
                              <RotateCcw className="h-3 w-3" />
                              恢复会话
                            </button>
                          </>
                        )}
                        {p.stage === "archived" && (
                          <button
                            type="button"
                            onClick={() => onQuickChangeStage(p.id, "active")}
                            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          >
                            恢复进行中
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Floating Batch Action Bar */}
      {selectedList.length > 0 && (
        <div
          data-testid="overview-batch-bar"
          className="shrink-0 border-t border-[var(--accent-border)] bg-[var(--surface-panel)] px-6 py-2.5 shadow-lg"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2">
              <span className="rounded-full bg-[var(--accent-soft)] px-2.5 py-0.5 font-mono font-semibold text-[var(--accent)]">
                已选 {selectedList.length}
              </span>
              <button
                onClick={() => {
                  setSelectedIds(new Set());
                  setBatchMode(false);
                }}
                className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                取消
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <div className="flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5">
                <select
                  value={batchStage}
                  onChange={(e) =>
                    setBatchStage(e.target.value as LifecycleStage)
                  }
                  className="bg-transparent px-1.5 py-0.5 text-xs text-[var(--text-primary)] focus:outline-none"
                >
                  {STAGE_ORDER.map((s) => (
                    <option key={s} value={s}>
                      {STAGE_META[s].label}
                    </option>
                  ))}
                </select>
                <button
                  onClick={handleBatchStage}
                  className="pm-btn-primary rounded-md px-2 py-1 font-medium"
                >
                  改阶段
                </button>
              </div>

              <div className="flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5">
                <select
                  value={batchPriority}
                  onChange={(e) => setBatchPriority(e.target.value as Priority)}
                  className="bg-transparent px-1.5 py-0.5 text-xs text-[var(--text-primary)] focus:outline-none"
                >
                  {PRIORITY_ORDER.map((pr) => (
                    <option key={pr} value={pr}>
                      {PRIORITY_META[pr].label}优先级
                    </option>
                  ))}
                </select>
                <button
                  onClick={handleBatchPriority}
                  className="rounded-md bg-[var(--surface-subtle)] px-2 py-1 font-medium text-[var(--text-primary)] transition hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
                >
                  设优先级
                </button>
              </div>

              <div className="flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5">
                <input
                  value={batchGroupInput}
                  onChange={(e) => setBatchGroupInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleBatchGroup();
                  }}
                  list="overview-batch-groups"
                  placeholder="分组名（留空移出）"
                  className="w-28 bg-transparent px-1.5 py-0.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)]/70 focus:outline-none"
                />
                <datalist id="overview-batch-groups">
                  {existingGroupNames.map((g) => (
                    <option key={g} value={g} />
                  ))}
                </datalist>
                <button
                  onClick={() => handleBatchGroup()}
                  className="rounded-md bg-[var(--surface-subtle)] px-2 py-1 font-medium text-[var(--text-primary)] transition hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
                >
                  设分组
                </button>
              </div>

              <button
                type="button"
                data-testid="overview-batch-mission-btn"
                onClick={() => setBatchMissionOpen(true)}
                className="inline-flex items-center gap-1 rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-2.5 py-1.5 font-medium text-cyan-700 transition hover:bg-cyan-500/20 dark:text-cyan-300"
              >
                <Terminal className="h-3.5 w-3.5" />
                批量派发
              </button>

              <button
                onClick={async () => {
                  try {
                    const rep = await api.batchHideProjectAgentSessions(
                      selectedList.map((p) => p.path),
                      false
                    );
                    onToast(
                      rep.message,
                      rep.failed.length > 0 ? "error" : "success"
                    );
                    onStealthChanged();
                    setSelectedIds(new Set());
                  } catch (err) {
                    onToast(`批量隐身失败: ${String(err)}`, "error");
                  }
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-medium text-[var(--text-primary)] transition hover:bg-[var(--surface-subtle)]"
              >
                <EyeOff className="h-3.5 w-3.5 text-violet-500" />
                隐身
              </button>

              <button
                onClick={async () => {
                  try {
                    const rep = await api.batchRestoreProjectAgentSessions(
                      selectedList.map((p) => p.path),
                      null
                    );
                    onToast(
                      rep.message,
                      rep.failed.length > 0 ? "error" : "success"
                    );
                    onStealthChanged();
                    setSelectedIds(new Set());
                  } catch (err) {
                    onToast(`批量恢复失败: ${String(err)}`, "error");
                  }
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-medium text-[var(--text-primary)] transition hover:bg-[var(--surface-subtle)]"
              >
                <Eye className="h-3.5 w-3.5 text-emerald-500" />
                恢复
              </button>

              <button
                onClick={async () => {
                  try {
                    const [added] = await api.batchAddProtectedProjects(
                      selectedList.map((p) => p.path)
                    );
                    onToast(
                      added > 0
                        ? `已将 ${added} 个项目加入一键隐身保护名单`
                        : "所选项目均已在保护名单中",
                      "success"
                    );
                    onStealthChanged();
                    setSelectedIds(new Set());
                  } catch (err) {
                    onToast(`加入保护名单失败: ${String(err)}`, "error");
                  }
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-medium text-[var(--text-primary)] transition hover:bg-[var(--surface-subtle)]"
              >
                <ShieldCheck className="h-3.5 w-3.5 text-violet-500" />
                加保护
              </button>

              <button
                onClick={() => setBatchPresetOpen(true)}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-medium text-[var(--text-primary)] transition hover:bg-[var(--surface-subtle)]"
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                AI 预设
              </button>

              <button
                onClick={handleBatchBgIsolation}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1.5 font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                写 bg:none
              </button>

              <button
                onClick={async () => {
                  const unprotected = selectedList.filter(
                    (p) => !getProjectStealthStats(stealthOverview, p.path).isProtected
                  );
                  const skippedCount = selectedList.length - unprotected.length;
                  if (unprotected.length === 0) {
                    onToast(
                      `所选 ${skippedCount} 个项目均处于保护中，已自动跳过隐藏`,
                      "info"
                    );
                    return;
                  }
                  try {
                    const targetIds = unprotected.map((p) => p.id);
                    const cnt = await api.batchUpdateHidden(targetIds, true);
                    onToast(
                      skippedCount > 0
                        ? `已隐藏 ${cnt} 个项目，已自动跳过 ${skippedCount} 个受保护项目`
                        : `已将 ${cnt} 个项目移入总览隐藏区`,
                      "success"
                    );
                    setSelectedIds(new Set());
                    onBatchDone(true);
                    if (cnt > 0) {
                      onBatchProjectsLinked?.(targetIds, { isHidden: true });
                    }
                  } catch (err) {
                    onToast(`批量隐藏失败: ${String(err)}`, "error");
                  }
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 font-medium text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
              >
                <EyeOff className="h-3.5 w-3.5" />
                总览隐藏
              </button>

              <button
                onClick={handleBatchCodegraph}
                className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1.5 font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
              >
                <Network className="h-3.5 w-3.5" />
                CodeGraph
              </button>
            </div>
          </div>
        </div>
      )}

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

      {/* Quick Add Change Item Modal */}
      {quickAddTarget && onQuickAddChange && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
          onClick={() => !quickAddBusy && setQuickAddTarget(null)}
        >
          <form
            data-testid="quick-add-change-modal"
            onClick={(e) => e.stopPropagation()}
            onSubmit={async (e) => {
              e.preventDefault();
              if (!quickAddTitle.trim() || quickAddBusy) return;
              setQuickAddBusy(true);
              try {
                await onQuickAddChange(
                  quickAddTarget.id,
                  quickAddTitle.trim(),
                  quickAddPriority
                );
                setQuickAddTarget(null);
                setQuickAddTitle("");
              } finally {
                setQuickAddBusy(false);
              }
            }}
            className="w-full max-w-md rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4 shadow-2xl"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                快速记待改 · {projectTitle(quickAddTarget)}
              </h3>
              <button
                type="button"
                onClick={() => setQuickAddTarget(null)}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <input
              type="text"
              autoFocus
              data-testid="quick-add-change-input"
              value={quickAddTitle}
              onChange={(e) => setQuickAddTitle(e.target.value)}
              placeholder="输入下一步要改的内容，回车立即保存..."
              className="mt-3 w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
            />
            <div className="mt-3 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1 text-[11px]">
                <span className="text-[var(--text-muted)]">优先级：</span>
                {PRIORITY_ORDER.map((pr) => (
                  <button
                    key={pr}
                    type="button"
                    onClick={() => setQuickAddPriority(pr)}
                    className={`rounded-md border px-2 py-0.5 font-medium transition-colors ${
                      quickAddPriority === pr
                        ? PRIORITY_META[pr].badgeClass
                        : "border-[var(--border-hairline)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {PRIORITY_META[pr].label}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setQuickAddTarget(null)}
                  className="rounded-md border border-[var(--border-hairline)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                >
                  取消
                </button>
                <button
                  type="submit"
                  data-testid="quick-add-change-submit"
                  disabled={!quickAddTitle.trim() || quickAddBusy}
                  className="rounded-md bg-[var(--accent-solid)] px-3 py-1 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-50"
                >
                  {quickAddBusy ? "保存中..." : "添加"}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {/* Claude Quick Session Popover (Overview row Play button) */}
      {claudeMenu && (() => {
        const p = claudeMenu.project;
        const st = getProjectStealthStats(stealthOverview, p.path);
        const notable = [
          ...st.blockedSessions.map((s) => ({ s, kind: "blocked" as const })),
          ...st.unreadSessions.map((s) => ({ s, kind: "unread" as const })),
        ].slice(0, 4);
        const latestVisible = st.visible[0] ?? null;
        return (
          <div
            className="fixed inset-0 z-50"
            onClick={() => setClaudeMenu(null)}
          >
            <div
              data-testid={`overview-claude-menu-${p.id}`}
              onClick={(e) => e.stopPropagation()}
              style={
                claudeMenu.openUp
                  ? {
                      left: claudeMenu.left,
                      bottom: Math.max(8, window.innerHeight - claudeMenu.top),
                    }
                  : {
                      left: claudeMenu.left,
                      top: claudeMenu.top,
                    }
              }
              className="pm-popover fixed z-50 w-[236px] overflow-hidden rounded-xl p-1.5 text-left text-xs shadow-xl"
            >
              <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-2 py-1 text-[11px] font-semibold text-[var(--text-primary)]">
                <span className="truncate">{projectTitle(p)}</span>
                <span className="shrink-0 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--accent)]">
                  默认 {engineShortTag(resolveEffectiveEngine(p, { defaultAiEngine, enabledAiEngines }))}
                </span>
              </div>

              {(t3Enabled || agyEnabled || codexEnabled) && (
                <div className="my-1 space-y-0.5 border-b border-[var(--border-hairline)] pb-1">
                  {t3Enabled && (
                    <button
                      type="button"
                      onClick={() => {
                        setClaudeMenu(null);
                        api
                          .openT3Project(p.path, projectTitle(p))
                          .then(() =>
                            onToast(`已在 T3 Code 打开「${projectTitle(p)}」`, "success")
                          )
                          .catch((err) => onToast(String(err), "error"));
                      }}
                      className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-cyan-700 hover:bg-cyan-500/10 dark:text-cyan-300"
                    >
                      <span className="inline-flex items-center gap-1.5 font-medium">
                        <Layers className="h-3.5 w-3.5" />
                        在 T3 Code 打开
                      </span>
                      <span className="font-mono text-[10px] opacity-70">t3 app</span>
                    </button>
                  )}
                  {agyEnabled && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setClaudeMenu(null);
                          api
                            .openAgyInitTerminal(p.path)
                            .then(() =>
                              onToast(`已打开「${projectTitle(p)}」反重力新对话 (agy)`, "success")
                            )
                            .catch((err) => onToast(String(err), "error"));
                        }}
                        className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                      >
                        <span className="inline-flex items-center gap-1.5 font-medium">
                          <Sparkles className="h-3.5 w-3.5" />
                          反重力新对话
                        </span>
                        <span className="font-mono text-[10px] opacity-70">agy</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setClaudeMenu(null);
                          api
                            .openAgyContinueTerminal(p.path)
                            .then(() =>
                              onToast(`已续聊「${projectTitle(p)}」反重力对话 (agy -c)`, "success")
                            )
                            .catch((err) => onToast(String(err), "error"));
                        }}
                        className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                      >
                        <span className="inline-flex items-center gap-1.5 font-medium">
                          <Play className="h-3.5 w-3.5" />
                          反重力续聊最新
                        </span>
                        <span className="font-mono text-[10px] opacity-70">agy -c</span>
                      </button>
                    </>
                  )}
                  {codexEnabled && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setClaudeMenu(null);
                          api
                            .openCodexInitTerminal(p.path)
                            .then(() =>
                              onToast(`已打开「${projectTitle(p)}」Codex 新对话`, "success")
                            )
                            .catch((err) => onToast(String(err), "error"));
                        }}
                        className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-amber-700 hover:bg-amber-500/10 dark:text-amber-300"
                      >
                        <span className="inline-flex items-center gap-1.5 font-medium">
                          <Terminal className="h-3.5 w-3.5" />
                          Codex 新对话
                        </span>
                        <span className="font-mono text-[10px] opacity-70">codex</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setClaudeMenu(null);
                          api
                            .openCodexContinueTerminal(p.path)
                            .then(() =>
                              onToast(`已续聊「${projectTitle(p)}」Codex 对话`, "success")
                            )
                            .catch((err) => onToast(String(err), "error"));
                        }}
                        className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-amber-600 hover:bg-amber-500/10 dark:text-amber-300"
                      >
                        <span className="inline-flex items-center gap-1.5 font-medium">
                          <Play className="h-3.5 w-3.5" />
                          Codex 续聊最新
                        </span>
                        <span className="font-mono text-[10px] opacity-70">resume</span>
                      </button>
                    </>
                  )}
                </div>
              )}

              {claudeEnabled && notable.length > 0 && (
                <div className="my-1 space-y-0.5 border-b border-[var(--border-hairline)] pb-1">
                  {notable.map(({ s, kind }) => (
                    <div
                      key={s.id}
                      className="flex items-center justify-between gap-1 rounded-lg px-2 py-1 hover:bg-[var(--surface-subtle)]"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setClaudeMenu(null);
                          api
                            .openClaudeAttachTerminal(s.cwd ?? p.path, s.id, s.sessionId)
                            .then(() => {
                              onStealthChanged();
                              onToast(`已接入「${s.name || s.id}」`, "success");
                            })
                            .catch((err) => onToast(String(err), "error"));
                        }}
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                      >
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            kind === "blocked"
                              ? "bg-amber-500"
                              : "bg-rose-500"
                          }`}
                        />
                        <span className="truncate font-medium text-[var(--text-primary)]">
                          {s.name || s.id}
                        </span>
                      </button>
                      {kind === "unread" && (
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              await api.markAgentSessionsRead([s.id]);
                              onStealthChanged();
                            } catch {}
                          }}
                          title="标为已读"
                          className="shrink-0 rounded px-1 py-0.5 text-[10px] text-rose-600 hover:bg-rose-500/15 dark:text-rose-300"
                        >
                          已读
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {claudeEnabled && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setClaudeMenu(null);
                      api
                        .openClaudeInitTerminal(p.path)
                        .then(() =>
                          onToast(`已打开「${projectTitle(p)}」新对话`, "success")
                        )
                        .catch((err) => onToast(String(err), "error"));
                    }}
                    className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
                  >
                    <span className="inline-flex items-center gap-1.5 font-medium">
                      <Plus className="h-3.5 w-3.5" />
                      打开新对话
                    </span>
                    <span className="font-mono text-[10px] opacity-70">claude</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setClaudeMenu(null);
                      if (latestVisible) {
                        api
                          .openClaudeAttachTerminal(
                            latestVisible.cwd ?? p.path,
                            latestVisible.id,
                            latestVisible.sessionId
                          )
                          .then(() => {
                            onStealthChanged();
                            onToast(
                              `已接入最新会话「${latestVisible.name || latestVisible.id}」`,
                              "success"
                            );
                          })
                          .catch((err) => onToast(String(err), "error"));
                      } else if (onContinueClaude) {
                        onContinueClaude(p.path);
                      }
                    }}
                    className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                  >
                    <span className="inline-flex items-center gap-1.5 font-medium">
                      <Play className="h-3.5 w-3.5" />
                      续聊最新会话
                    </span>
                    <span className="font-mono text-[10px] opacity-70">
                      {latestVisible ? "attach" : "--continue"}
                    </span>
                  </button>
                </>
              )}

              <button
                type="button"
                onClick={() => {
                  setClaudeMenu(null);
                  api
                    .openClaudeResumePickerTerminal(p.path)
                    .then(() =>
                      onToast(`已打开「${projectTitle(p)}」会话选择器`, "success")
                    )
                    .catch((err) => onToast(String(err), "error"));
                }}
                className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              >
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <Layers className="h-3.5 w-3.5" />
                  选择历史会话
                </span>
                <span className="font-mono text-[10px] opacity-70">--resume</span>
              </button>
            </div>
          </div>
        );
      })()}

      {/* Viewport-Fixed Row Action ("...") Menu — immune to sticky-cell stacking & overflow clipping */}
      {rowMenu &&
        (() => {
          const p = projects.find((item) => item.id === rowMenu.projectId);
          if (!p) return null;
          const stealthStats = getProjectStealthStats(stealthOverview, p.path);
          const hasAnyAgents =
            stealthStats.visible.length > 0 || stealthStats.hidden.length > 0;
          const isStealthHiddenOnly =
            stealthStats.hidden.length > 0 && stealthStats.visible.length === 0;
          return (
            <div
              data-row-action-menu
              data-testid="overview-row-action-menu"
              data-open-up={rowMenu.openUp ? "1" : "0"}
              style={
                rowMenu.openUp
                  ? {
                      left: rowMenu.left,
                      bottom: Math.max(8, window.innerHeight - rowMenu.top),
                    }
                  : {
                      left: rowMenu.left,
                      top: rowMenu.top,
                    }
              }
              className="pm-popover fixed z-50 max-h-[75vh] w-[188px] overflow-y-auto rounded-xl p-1 text-left text-xs shadow-xl"
            >
              {!p.isMissing && onContinueClaude && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setRowMenu(null);
                      api
                        .openClaudeInitTerminal(p.path)
                        .then(() =>
                          onToast(`已打开「${projectTitle(p)}」新对话`, "success")
                        )
                        .catch((err) => onToast(String(err), "error"));
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    打开新对话 (claude)
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setRowMenu(null);
                      onContinueClaude(p.path);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                  >
                    <Play className="h-3.5 w-3.5" />
                    续聊最新会话
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setRowMenu(null);
                      api
                        .openClaudeResumePickerTerminal(p.path)
                        .then(() =>
                          onToast(`已打开「${projectTitle(p)}」会话选择器`, "success")
                        )
                        .catch((err) => onToast(String(err), "error"));
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  >
                    <Layers className="h-3.5 w-3.5" />
                    选择历史会话 (--resume)
                  </button>
                </>
              )}
              {!p.isMissing && (
                <button
                  type="button"
                  onClick={() => {
                    setRowMenu(null);
                    onOpenExplorer(p.path);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  打开目录
                </button>
              )}
              <button
                type="button"
                data-testid={`row-pin-project-${p.id}`}
                onClick={() => {
                  setRowMenu(null);
                  onTogglePin(p);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              >
                <Pin className="h-3.5 w-3.5 text-amber-500" />
                {p.isPinned ? "取消置顶" : "置顶项目"}
              </button>
              <button
                type="button"
                data-testid={`row-tags-project-${p.id}`}
                onClick={() => {
                  const pos = {
                    x: Math.max(8, Math.min(rowMenu.left - 36, window.innerWidth - 248)),
                    y: Math.max(
                      8,
                      Math.min(
                        rowMenu.openUp ? rowMenu.top - 210 : rowMenu.top,
                        window.innerHeight - 250
                      )
                    ),
                  };
                  setRowMenu(null);
                  setTagPickerDraft("");
                  setTagPicker({ projectId: p.id, ...pos });
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              >
                <Tag className="h-3.5 w-3.5 text-[var(--accent)]" />
                管理标签
                {p.tags.length > 0 && (
                  <span className="ml-auto font-mono text-[10px] text-[var(--text-muted)]">
                    {p.tags.length}
                  </span>
                )}
              </button>
              {onToggleProtectProject && (
                <button
                  type="button"
                  data-testid={`row-protect-project-${p.id}`}
                  onClick={() => {
                    setRowMenu(null);
                    onToggleProtectProject(p);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                >
                  {stealthStats.isProtected ? (
                    <>
                      <ShieldCheck className="h-3.5 w-3.5 text-violet-500" />
                      取消保护
                    </>
                  ) : (
                    <>
                      <Shield className="h-3.5 w-3.5 text-violet-500" />
                      保护项目（防隐身）
                    </>
                  )}
                </button>
              )}
              {onToggleHideProject && (
                <button
                  type="button"
                  data-testid={`row-hide-project-${p.id}`}
                  onClick={() => {
                    setRowMenu(null);
                    onToggleHideProject(p);
                  }}
                  className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 ${
                    stealthStats.isProtected
                      ? "text-[var(--text-muted)] opacity-60 hover:bg-[var(--surface-subtle)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <EyeOff className="h-3.5 w-3.5 text-amber-500" />
                  {stealthStats.isProtected
                    ? "已保护（不可隐藏）"
                    : "在总览中隐藏"}
                </button>
              )}
              {onRestoreProjectSessions &&
                (stealthStats.hidden.length > 0 ||
                  Boolean(
                    lookupT3ActivityForProject(t3ActivityMap, p.path)?.isArchived
                  )) && (
                  <button
                    type="button"
                    data-testid={`row-restore-sessions-${p.id}`}
                    onClick={() => {
                      setRowMenu(null);
                      onRestoreProjectSessions(p.id);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    恢复该项目关联会话
                  </button>
                )}
              {hasAnyAgents && (
                <button
                  type="button"
                  disabled={stealthBusyPath === p.path}
                  onClick={() => {
                    setRowMenu(null);
                    handleToggleProjectStealth(p);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  {isStealthHiddenOnly ? (
                    <>
                      <Eye className="h-3.5 w-3.5 text-emerald-500" />
                      恢复隐身会话
                    </>
                  ) : (
                    <>
                      <EyeOff className="h-3.5 w-3.5 text-violet-500" />
                      隐身 Agent 会话
                    </>
                  )}
                </button>
              )}
              {existingGroupNames.length > 0 && (
                <div className="my-1 border-t border-[var(--border-hairline)] pt-1">
                  <div className="px-2 py-0.5 text-[10px] text-[var(--text-muted)]">
                    移入分组
                  </div>
                  {existingGroupNames.slice(0, 5).map((g) => (
                    <button
                      key={g}
                      type="button"
                      onClick={() => {
                        setRowMenu(null);
                        onQuickChangeGroup(p.id, p.groupName === g ? null : g);
                      }}
                      className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1 text-[11px] hover:bg-[var(--surface-subtle)] ${
                        p.groupName === g
                          ? "font-semibold text-[var(--accent)]"
                          : "text-[var(--text-secondary)]"
                      }`}
                    >
                      <span className="truncate">{g}</span>
                      {p.groupName === g && <Check className="h-3 w-3 shrink-0" />}
                    </button>
                  ))}
                </div>
              )}
              <div className="my-1 border-t border-[var(--border-hairline)] pt-1">
                <button
                  type="button"
                  onClick={() => {
                    setRowMenu(null);
                    onRemoveProject(p);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-rose-500 hover:bg-rose-500/10"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  从管理器移除
                </button>
              </div>
            </div>
          );
        })()}

      {/* Right-click Context Menu for Project Row / Card */}
      {contextMenu && (
        <div
          data-context-menu
          data-testid="overview-context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          className="pm-popover fixed z-50 w-48 rounded-xl p-1 text-xs"
        >
          <div className="truncate border-b border-[var(--border-hairline)] px-2.5 py-1.5 text-[11px] font-semibold text-[var(--text-primary)]">
            {projectTitle(contextMenu.project)}
          </div>
          {!contextMenu.project.isMissing && onContinueClaude && (
            <>
              {claudeEnabled && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      const p = contextMenu.project;
                      setContextMenu(null);
                      api
                        .openClaudeInitTerminal(p.path)
                        .then(() =>
                          onToast(`已打开「${projectTitle(p)}」新对话`, "success")
                        )
                        .catch((err) => onToast(String(err), "error"));
                    }}
                    className="mt-0.5 flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    打开新对话 (claude)
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const p = contextMenu.project;
                      setContextMenu(null);
                      api
                        .openClaudeResumePickerTerminal(p.path)
                        .then(() =>
                          onToast(`已打开「${projectTitle(p)}」会话选择器`, "success")
                        )
                        .catch((err) => onToast(String(err), "error"));
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  >
                    <Layers className="h-3.5 w-3.5" />
                    选择历史会话 (--resume)
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => {
                  const p = contextMenu.project;
                  setContextMenu(null);
                  onContinueClaude(p.path);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--accent)] hover:bg-[var(--accent-soft)]"
              >
                <Play className="h-3.5 w-3.5" />
                默认引擎直达 ({engineShortTag(resolveEffectiveEngine(contextMenu.project, { defaultAiEngine, enabledAiEngines }))})
              </button>
              {t3Enabled && (
                <button
                  type="button"
                  onClick={() => {
                    const p = contextMenu.project;
                    setContextMenu(null);
                    api
                      .openT3Project(p.path, projectTitle(p))
                      .then(() =>
                        onToast(`已在 T3 Code 打开「${projectTitle(p)}」`, "success")
                      )
                      .catch((err) => onToast(String(err), "error"));
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-cyan-700 hover:bg-cyan-500/10 dark:text-cyan-300"
                >
                  <Layers className="h-3.5 w-3.5" />
                  在 T3 Code 打开 (t3 app)
                </button>
              )}
              {agyEnabled && (
                <button
                  type="button"
                  onClick={() => {
                    const p = contextMenu.project;
                    setContextMenu(null);
                    api
                      .openAgyInitTerminal(p.path)
                      .then(() =>
                        onToast(`已打开「${projectTitle(p)}」反重力 CLI (agy)`, "success")
                      )
                      .catch((err) => onToast(String(err), "error"));
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  打开反重力 CLI (agy)
                </button>
              )}
              {codexEnabled && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      const p = contextMenu.project;
                      setContextMenu(null);
                      api
                        .openCodexContinueTerminal(p.path)
                        .then(() =>
                          onToast(`已打开「${projectTitle(p)}」Codex CLI`, "success")
                        )
                        .catch((err) => onToast(String(err), "error"));
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-amber-700 hover:bg-amber-500/10 dark:text-amber-300"
                  >
                    <Terminal className="h-3.5 w-3.5" />
                    打开 Codex CLI (codex)
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const p = contextMenu.project;
                      setContextMenu(null);
                      api
                        .openCodexApp(p.path)
                        .then((msg) => onToast(msg, "success"))
                        .catch((err) => onToast(String(err), "error"));
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                  >
                    <ArrowUpRight className="h-3.5 w-3.5" />
                    在 Codex App 中打开
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => {
                  const p = contextMenu.project;
                  setContextMenu(null);
                  Promise.all([
                    api.trustClaudeDirectories([p.path]),
                    api.trustAgyDirectories([p.path]).catch(() => null),
                    api.trustCodexDirectories([p.path]).catch(() => null),
                  ])
                    .then(([rep]) =>
                      onToast(`${rep.message}（已同步反重力与 Codex 信任）`, "success")
                    )
                    .catch((err) => onToast(String(err), "error"));
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-amber-700 hover:bg-amber-500/10 dark:text-amber-300"
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                信任此目录 (Claude + 反重力 + Codex)
              </button>
            </>
          )}
          {!contextMenu.project.isMissing && (
            <>
              <button
                type="button"
                onClick={() => {
                  const p = contextMenu.project;
                  setContextMenu(null);
                  onOpenEditor(p.path);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              >
                <Code2 className="h-3.5 w-3.5" />
                在编辑器中打开
              </button>
              <button
                type="button"
                onClick={() => {
                  const p = contextMenu.project;
                  setContextMenu(null);
                  onOpenTerminal(p.path);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              >
                <Terminal className="h-3.5 w-3.5" />
                打开终端
              </button>
              <button
                type="button"
                onClick={() => {
                  const p = contextMenu.project;
                  setContextMenu(null);
                  onOpenExplorer(p.path);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                打开目录
              </button>
            </>
          )}
          <div className="my-1 border-t border-[var(--border-hairline)]" />
          {onQuickAddChange && (
            <button
              type="button"
              onClick={() => {
                const p = contextMenu.project;
                setContextMenu(null);
                setQuickAddTarget(p);
                setQuickAddTitle("");
                setQuickAddPriority("medium");
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <Plus className="h-3.5 w-3.5 text-[var(--accent)]" />
              快速记待改
            </button>
          )}
          <button
            type="button"
            data-testid="ctx-group-project-btn"
            onClick={() => {
              const p = contextMenu.project;
              const x = Math.max(8, Math.min(contextMenu.x, window.innerWidth - 220));
              const y = Math.max(8, Math.min(contextMenu.y, window.innerHeight - 240));
              setContextMenu(null);
              setGroupPickerDraft("");
              setGroupPicker({ projectId: p.id, x, y });
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <Layers className="h-3.5 w-3.5 text-[var(--accent)]" />
            设置分组
            {contextMenu.project.groupName && (
              <span className="ml-auto max-w-[68px] truncate text-[10px] text-[var(--text-muted)]">
                {contextMenu.project.groupName}
              </span>
            )}
          </button>
          <button
            type="button"
            data-testid="ctx-tags-project-btn"
            onClick={() => {
              const p = contextMenu.project;
              const x = Math.max(8, Math.min(contextMenu.x, window.innerWidth - 248));
              const y = Math.max(8, Math.min(contextMenu.y, window.innerHeight - 250));
              setContextMenu(null);
              setTagPickerDraft("");
              setTagPicker({ projectId: p.id, x, y });
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <Tag className="h-3.5 w-3.5 text-[var(--accent)]" />
            管理标签
          </button>
          <button
            type="button"
            onClick={() => {
              const p = contextMenu.project;
              setContextMenu(null);
              onTogglePin(p);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <Pin className="h-3.5 w-3.5 text-amber-500" />
            {contextMenu.project.isPinned ? "取消置顶" : "置顶项目"}
          </button>
          {canManualReorder &&
            !contextMenu.project.isHidden &&
            (() => {
              const p = contextMenu.project;
              const sameTier = filtered.filter(
                (item) => item.isPinned === p.isPinned
              );
              const tierIdx = sameTier.findIndex((item) => item.id === p.id);
              if (tierIdx < 0 || sameTier.length <= 1) return null;
              const atTop = tierIdx === 0;
              const atBottom = tierIdx === sameTier.length - 1;
              return (
                <>
                  <button
                    type="button"
                    data-testid="ctx-move-top-btn"
                    disabled={atTop}
                    onClick={() => {
                      setContextMenu(null);
                      void handleMoveProject(p, "top");
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ArrowUpToLine className="h-3.5 w-3.5 text-[var(--accent)]" />
                    移至顶部
                  </button>
                  <button
                    type="button"
                    data-testid="ctx-move-up-btn"
                    disabled={atTop}
                    onClick={() => {
                      setContextMenu(null);
                      void handleMoveProject(p, "up");
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ArrowUp className="h-3.5 w-3.5 text-[var(--accent)]" />
                    上移一位
                  </button>
                  <button
                    type="button"
                    data-testid="ctx-move-down-btn"
                    disabled={atBottom}
                    onClick={() => {
                      setContextMenu(null);
                      void handleMoveProject(p, "down");
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ArrowDown className="h-3.5 w-3.5 text-[var(--accent)]" />
                    下移一位
                  </button>
                </>
              );
            })()}
          {onToggleProtectProject && (() => {
            const isProt = getProjectStealthStats(
              stealthOverview,
              contextMenu.project.path
            ).isProtected;
            return (
              <button
                type="button"
                data-testid="ctx-protect-project-btn"
                onClick={() => {
                  const p = contextMenu.project;
                  setContextMenu(null);
                  onToggleProtectProject(p);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              >
                {isProt ? (
                  <>
                    <ShieldCheck className="h-3.5 w-3.5 text-violet-500" />
                    取消项目保护
                  </>
                ) : (
                  <>
                    <Shield className="h-3.5 w-3.5 text-violet-500" />
                    保护项目（防隐身）
                  </>
                )}
              </button>
            );
          })()}
          {onToggleHideProject && (() => {
            const isProt = getProjectStealthStats(
              stealthOverview,
              contextMenu.project.path
            ).isProtected;
            return (
              <button
                type="button"
                data-testid="ctx-hide-project-btn"
                onClick={() => {
                  const p = contextMenu.project;
                  setContextMenu(null);
                  onToggleHideProject(p);
                }}
                className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 ${
                  isProt && !contextMenu.project.isHidden
                    ? "text-[var(--text-muted)] opacity-60 hover:bg-[var(--surface-subtle)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                }`}
              >
                <EyeOff className="h-3.5 w-3.5 text-amber-500" />
                {contextMenu.project.isHidden
                  ? "取消总览隐藏"
                  : isProt
                  ? "已保护（不可隐藏）"
                  : "在总览中隐藏"}
              </button>
            );
          })()}
          {onRestoreProjectSessions && (() => {
            const st = getProjectStealthStats(
              stealthOverview,
              contextMenu.project.path
            );
            const t3Act = lookupT3ActivityForProject(
              t3ActivityMap,
              contextMenu.project.path
            );
            if (st.hidden.length === 0 && !t3Act?.isArchived) return null;
            return (
              <button
                type="button"
                data-testid="ctx-restore-sessions-btn"
                onClick={() => {
                  const p = contextMenu.project;
                  setContextMenu(null);
                  onRestoreProjectSessions(p.id);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                恢复该项目关联会话
              </button>
            );
          })()}
          <div className="my-1 border-t border-[var(--border-hairline)]" />
          <button
            type="button"
            onClick={() => {
              const p = contextMenu.project;
              setContextMenu(null);
              onRemoveProject(p);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-rose-600 hover:bg-rose-500/10 dark:text-rose-400"
          >
            <Trash2 className="h-3.5 w-3.5" />
            从管理器移除
          </button>
        </div>
      )}

      {/* Inline 1-Click Group Picker Popover */}
      {groupPicker && (
        <div
          data-group-picker
          data-testid="inline-group-picker"
          style={{ left: groupPicker.x, top: groupPicker.y }}
          className="pm-popover fixed z-50 w-52 rounded-xl p-2 text-xs"
        >
          <div className="mb-1.5 text-[10.5px] font-medium text-[var(--text-muted)]">
            选择或新建自定义分组
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const clean = groupPickerDraft.trim();
              if (!clean) return;
              onQuickChangeGroup(groupPicker.projectId, clean);
              setGroupPicker(null);
              setGroupPickerDraft("");
            }}
            className="mb-1.5 flex gap-1"
          >
            <input
              type="text"
              autoFocus
              data-testid="inline-group-input"
              value={groupPickerDraft}
              onChange={(e) => setGroupPickerDraft(e.target.value)}
              placeholder="输入新分组名回车..."
              className="min-w-0 flex-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            />
          </form>
          <div className="max-h-40 space-y-0.5 overflow-y-auto">
            {existingGroupNames.map((g) => {
              const targetProj = projects.find(
                (item) => item.id === groupPicker.projectId
              );
              const active = targetProj?.groupName === g;
              return (
                <button
                  key={g}
                  type="button"
                  onClick={() => {
                    onQuickChangeGroup(
                      groupPicker.projectId,
                      active ? null : g
                    );
                    setGroupPicker(null);
                  }}
                  className={`flex w-full items-center justify-between rounded-md px-2 py-1 text-left text-[11px] transition hover:bg-[var(--surface-subtle)] ${
                    active
                      ? "bg-[var(--accent-soft)] font-semibold text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)]"
                  }`}
                >
                  <span className="truncate">{g}</span>
                  {active && <Check className="h-3 w-3 shrink-0 text-[var(--accent)]" />}
                </button>
              );
            })}
            {projects.find((item) => item.id === groupPicker.projectId)
              ?.groupName && (
              <button
                type="button"
                onClick={() => {
                  onQuickChangeGroup(groupPicker.projectId, null);
                  setGroupPicker(null);
                }}
                className="mt-1 flex w-full items-center gap-1 rounded-md border-t border-[var(--border-hairline)] px-2 pt-1.5 pb-1 text-[11px] text-rose-500 hover:bg-rose-500/10"
              >
                <X className="h-3 w-3" />
                清除分组
              </button>
            )}
          </div>
        </div>
      )}

      {/* Inline Quick Tag Picker Popover */}
      {tagPicker &&
        (() => {
          const targetProj = projects.find(
            (item) => item.id === tagPicker.projectId
          );
          if (!targetProj) return null;
          const currentTags = targetProj.tags;
          const addTag = (raw: string) => {
            const clean = raw.trim().replace(/^#+/, "");
            if (!clean) return;
            if (!currentTags.includes(clean)) {
              void handleUpdateProjectTags(targetProj.id, [
                ...currentTags,
                clean,
              ]);
            }
            setTagPickerDraft("");
          };
          const toggleTag = (t: string) => {
            const next = currentTags.includes(t)
              ? currentTags.filter((item) => item !== t)
              : [...currentTags, t];
            void handleUpdateProjectTags(targetProj.id, next);
          };
          return (
            <div
              data-tag-picker
              data-testid="inline-tag-picker"
              style={{ left: tagPicker.x, top: tagPicker.y }}
              className="pm-popover fixed z-50 w-60 rounded-xl p-2.5 text-xs shadow-xl"
            >
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="truncate text-[11px] font-semibold text-[var(--text-primary)]">
                  管理标签 · {projectTitle(targetProj)}
                </span>
                <button
                  type="button"
                  onClick={() => setTagPicker(null)}
                  className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  addTag(tagPickerDraft);
                }}
                className="mb-2 flex gap-1"
              >
                <input
                  type="text"
                  autoFocus
                  data-testid="inline-tag-input"
                  value={tagPickerDraft}
                  onChange={(e) => setTagPickerDraft(e.target.value)}
                  placeholder="输入新标签按回车..."
                  className="min-w-0 flex-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
                <button
                  type="submit"
                  data-testid="inline-tag-submit"
                  disabled={!tagPickerDraft.trim()}
                  className="rounded-md bg-[var(--accent-solid)] px-2 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-40"
                >
                  添加
                </button>
              </form>
              {currentTags.length > 0 && (
                <div className="mb-2">
                  <div className="mb-1 text-[10px] text-[var(--text-muted)]">
                    当前标签（点击移除）
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {currentTags.map((t) => (
                      <button
                        key={t}
                        type="button"
                        data-testid={`tag-picker-current-${t}`}
                        onClick={() => toggleTag(t)}
                        className={`inline-flex items-center gap-0.5 rounded-full border px-2 py-0.5 text-[10.5px] font-medium transition hover:opacity-80 ${tagChipClass(t)}`}
                      >
                        <span>#{t}</span>
                        <X className="h-2.5 w-2.5" />
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {allTags.some((item) => !currentTags.includes(item.tag)) && (
                <div>
                  <div className="mb-1 text-[10px] text-[var(--text-muted)]">
                    常用标签（点击快速添加）
                  </div>
                  <div className="flex max-h-28 flex-wrap gap-1 overflow-y-auto">
                    {allTags
                      .filter((item) => !currentTags.includes(item.tag))
                      .slice(0, 12)
                      .map(({ tag }) => (
                        <button
                          key={tag}
                          type="button"
                          data-testid={`tag-picker-suggest-${tag}`}
                          onClick={() => toggleTag(tag)}
                          className="rounded-full border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                        >
                          + #{tag}
                        </button>
                      ))}
                  </div>
                </div>
              )}
            </div>
          );
        })()}
    </div>
  );
});
