import { isArchived, runArchive } from "../lib/archive";
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ArrowUpToLine,
  BookOpen,
  Check,
  ChevronDown,
  Code2,
  Copy,
  Edit3,
  Eye,
  EyeOff,
  Flag,
  FolderOpen,
  FolderSync,
  GitBranch,
  GripVertical,
  Layers,
  LayoutDashboard,
  Network,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Send,
  SlidersHorizontal,
  Sparkles,
  Tag,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { api, copyTextToClipboard } from "../api";
import {
  buildEnrichedPromptBundle,
  buildInitCreatePrompt,
  buildInitRefreshPrompt,
  formatDateTime,
  formatLag,
  formatRelativeTime,
  readIncludePromptContextPref,
  resolvePrimaryInitDocName,
  writeIncludePromptContextPref,
} from "../lib/promptBundle";
import { effectiveLastActiveTs } from "../lib/overviewUtils";
import {
  buildChangeDraftFromT3Thread,
  lookupT3ActivityForProject,
} from "../lib/sessionLinkage";
import { getProjectStealthStats } from "../lib/stealthUtils";
import { ProjectSessionsStrip } from "./ProjectSessionsStrip";
import { ProjectTokenStrip } from "./ProjectTokenStrip";
import {
  engineDisplayName,
  launchEngineBackground,
  launchEngineContinue,
  launchEngineWithPrompt,
  resolveEffectiveEngine,
} from "../lib/aiEngine";
import {
  KIND_META,
  PRIORITY_META,
  PRIORITY_ORDER,
  PROJECT_KIND_META,
  STAGE_META,
  STAGE_ORDER,
  STATUS_META,
  projectTitle,
  type AgentStealthOverview,
  type AiEngine,
  type ChangeItem,
  type ChangeKind,
  type ChangeStatus,
  type ClaudeSessionInfo,
  type LifecycleStage,
  type Priority,
  type ProjectDetail,
  type ProjectKind,
  type ProjectView,
  type RunbookCommand,
  type T3ProjectActivitySummary,
  type T3ThreadItem,
} from "../types";
import type { ConfirmState } from "./ConfirmModal";
import type { SessionProgressTarget } from "./SessionToProgressModal";
import {
  ChangeStatusBadge,
  HealthIconStrip,
  KindBadge,
  PriorityBadge,
} from "./HealthBadges";
import { ContextMenu, useContextMenu, type ContextMenuEntry } from "./ContextMenu";
import { CompanionCliCard } from "./CompanionCliCard";
const DeliveryPanel = lazy(() =>
  import("./DeliveryPanel").then((m) => ({ default: m.DeliveryPanel }))
);
const ProjectAiConfigTab = lazy(() =>
  import("./ProjectAiConfigTab").then((m) => ({ default: m.ProjectAiConfigTab }))
);
const ProjectDocsMemoryTab = lazy(() =>
  import("./ProjectDocsMemoryTab").then((m) => ({
    default: m.ProjectDocsMemoryTab,
  }))
);
const ProjectGitTab = lazy(() =>
  import("./ProjectGitTab").then((m) => ({ default: m.ProjectGitTab }))
);

export type DetailTab = "overview" | "git_workflow" | "ai_profile" | "docs_memory";

const DETAIL_TAB_KEY_PREFIX = "ai-pm-detail-tab:";

function loadDetailTab(projectId: string): DetailTab {
  try {
    const value = window.sessionStorage.getItem(
      DETAIL_TAB_KEY_PREFIX + projectId
    );
    if (
      value === "git_workflow" ||
      value === "ai_profile" ||
      value === "docs_memory"
    ) {
      return value;
    }
  } catch {
    // ignore storage errors
  }
  return "overview";
}

export function ProjectDetailPage({
  projectId,
  allProjects = [],
  onSwitchProject,
  refreshNonce,
  initialTab,
  initialTabNonce,
  backLabel = "返回工作台",
  allGroupNames = [],
  defaultAiEngine = "claude",
  enabledAiEngines = ["claude", "agy", "t3"],
  stealthOverview,
  t3ActivityMap,
  onStealthChanged,
  onOpenInSessionsCenter,
  onOpenAiAssets,
  onBack,
  onProjectUpdated,
  onStageChanged,
  onProjectRemoved,
  onRecordSessionProgress,
  onConfirm,
  onToast,
}: {
  projectId: string;
  allProjects?: ProjectView[];
  onSwitchProject?: (nextProjectId: string, keepTab: DetailTab) => void;
  refreshNonce: number;
  initialTab?: DetailTab | null;
  initialTabNonce?: number;
  backLabel?: string;
  allGroupNames?: string[];
  defaultAiEngine?: AiEngine;
  enabledAiEngines?: AiEngine[];
  stealthOverview: AgentStealthOverview | null;
  t3ActivityMap?: Record<string, T3ProjectActivitySummary>;
  onStealthChanged: () => void;
  onOpenInSessionsCenter?: (
    project: ProjectDetail["view"],
    engine?: AiEngine
  ) => void;
  onOpenAiAssets?: () => void;
  onBack: () => void;
  onProjectUpdated: () => void;
  onStageChanged?: (updated: ProjectDetail["view"], prevStage: LifecycleStage) => void;
  onProjectRemoved: () => void;
  onRecordSessionProgress?: (target: SessionProgressTarget) => void;
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}) {
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<DetailTab>(() =>
    initialTab ?? loadDetailTab(projectId)
  );
  const changeCtxMenu = useContextMenu<ChangeItem>();
  const tabOwnerRef = useRef<string | null>(null);
  const [stealthBusy, setStealthBusy] = useState(false);
  const [healthExpanded, setHealthExpanded] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem("ai-pm-detail-env-expanded-v1");
      if (saved === "0") return false;
      if (saved === "1") return true;
    } catch {}
    return false;
  });

  useEffect(() => {
    try {
      window.localStorage.setItem(
        "ai-pm-detail-env-expanded-v1",
        healthExpanded ? "1" : "0"
      );
    } catch {}
  }, [healthExpanded]);

  // Resume session split-button dropdown
  const [resumeMenuOpen, setResumeMenuOpen] = useState(false);
  const [resumeSessions, setResumeSessions] = useState<ClaudeSessionInfo[]>([]);
  const [resumeT3Threads, setResumeT3Threads] = useState<T3ThreadItem[]>([]);
  const [resumeSessionsLoading, setResumeSessionsLoading] = useState(false);
  const resumeMenuRef = useRef<HTMLDivElement>(null);

  // Compact project properties popover (replaces bloated 2nd header row)
  const [metaMenuOpen, setMetaMenuOpen] = useState(false);
  const metaMenuRef = useRef<HTMLDivElement>(null);

  const [batchMode, setBatchMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [useBgWorktree, setUseBgWorktree] = useState(false);
  const [includePromptContext, setIncludePromptContext] = useState<boolean>(() =>
    readIncludePromptContextPref()
  );
  const [bgLaunchBusy, setBgLaunchBusy] = useState(false);

  // Press Escape (when no modal/dropdown/input is focused) to exit batch mode or go back
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      if (resumeMenuOpen || metaMenuOpen || changeCtxMenu.state) return;
      if (
        document.querySelector(
          '.fixed.inset-0, [role="dialog"][aria-modal="true"]'
        )
      ) {
        return;
      }
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      const inputType =
        tag === "input" ? (target as HTMLInputElement).type.toLowerCase() : "";
      const isTextInput =
        tag === "input" &&
        inputType !== "checkbox" &&
        inputType !== "radio" &&
        inputType !== "button";
      if (
        target?.isContentEditable ||
        isTextInput ||
        tag === "textarea" ||
        tag === "select"
      ) {
        return;
      }
      e.preventDefault();
      if (batchMode) {
        setBatchMode(false);
        setSelectedIds(new Set());
        return;
      }
      onBack();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onBack, resumeMenuOpen, metaMenuOpen, changeCtxMenu.state, batchMode]);

  useEffect(() => {
    if (!resumeMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        resumeMenuRef.current &&
        !resumeMenuRef.current.contains(e.target as Node)
      ) {
        setResumeMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setResumeMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [resumeMenuOpen]);

  useEffect(() => {
    if (!metaMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (metaMenuRef.current && !metaMenuRef.current.contains(e.target as Node)) {
        setMetaMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMetaMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [metaMenuOpen]);

  const toggleResumeMenu = () => {
    if (resumeMenuOpen) {
      setResumeMenuOpen(false);
      return;
    }
    setResumeMenuOpen(true);
    setResumeSessionsLoading(true);
    Promise.all([
      api
        .getProjectDocsAndMemory(projectId)
        .then((res) => setResumeSessions(res.recentSessions.slice(0, 8)))
        .catch(() => setResumeSessions([])),
      detail?.view.path
        ? api
            .listT3ProjectThreads(detail.view.path)
            .then((rows) =>
              setResumeT3Threads(
                rows.filter((t) => !t.archived && !t.settled).slice(0, 5)
              )
            )
            .catch(() => setResumeT3Threads([]))
        : Promise.resolve(setResumeT3Threads([])),
    ]).finally(() => setResumeSessionsLoading(false));
  };

  // Editable project metadata
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [focusDraft, setFocusDraft] = useState("");
  const [tagInput, setTagInput] = useState("");

  // Fast-capture Change Item state
  const [newTitle, setNewTitle] = useState("");
  const [newKind, setNewKind] = useState<ChangeKind>("polish");
  const [newPriority, setNewPriority] = useState<Priority>("medium");
  const [newDesc, setNewDesc] = useState("");
  const [newPinToTop, setNewPinToTop] = useState(false);
  const [showNewDesc, setShowNewDesc] = useState(false);
  const [changeFilter, setChangeFilter] = useState<"active" | "all" | "done">(
    "active"
  );
  const [changeQuery, setChangeQuery] = useState("");
  const [draggingChangeId, setDraggingChangeId] = useState<string | null>(null);
  const [dragOverChangeId, setDragOverChangeId] = useState<string | null>(null);
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [editItemDraft, setEditItemDraft] = useState<{
    title: string;
    description: string;
    kind: ChangeKind;
    priority: Priority;
    status: ChangeStatus;
    tagsStr: string;
  } | null>(null);

  // Progress Entry state
  const [progressInput, setProgressInput] = useState("");
  const [editingProgressId, setEditingProgressId] = useState<string | null>(
    null
  );
  const [editingProgressDraft, setEditingProgressDraft] = useState("");

  // Runbook custom command form
  const [showAddCmd, setShowAddCmd] = useState(false);
  const [cmdLabel, setCmdLabel] = useState("");
  const [cmdText, setCmdText] = useState("");

  const loadDetail = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const data = await api.getProjectDetail(projectId);
      setDetail(data);
      setNameDraft(data.view.displayName ?? "");
      setFocusDraft(data.view.currentFocus);
    } catch (err) {
      onToast(`加载项目详情失败: ${String(err)}`, "error");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setBatchMode(false);
    setSelectedIds(new Set());
    setEditingItemId(null);
    setActiveTab(initialTab ?? loadDetailTab(projectId));
    loadDetail();
  }, [projectId]);

  useEffect(() => {
    if (initialTab) {
      setActiveTab(initialTab);
    }
  }, [initialTab, initialTabNonce]);

  // Remember the last sub-tab per project, so returning to a project restores context
  useEffect(() => {
    if (tabOwnerRef.current !== projectId) {
      tabOwnerRef.current = projectId;
      return;
    }
    try {
      window.sessionStorage.setItem(
        DETAIL_TAB_KEY_PREFIX + projectId,
        activeTab
      );
    } catch {
      // ignore storage errors
    }
  }, [activeTab, projectId]);

  useEffect(() => {
    if (!detail || detail.view.id !== projectId) return;
    if (
      (detail.view.isMissing && activeTab !== "overview") ||
      (activeTab === "git_workflow" &&
        (detail.view.projectKind === "general" ||
          !detail.view.health.git.initialized))
    ) {
      setActiveTab("overview");
    }
  }, [detail, projectId, activeTab]);

  useEffect(() => {
    if (refreshNonce > 0) {
      loadDetail(true);
    }
  }, [refreshNonce]);

  const visibleChanges = useMemo(() => {
    if (!detail) return [];
    const q = changeQuery.trim().toLowerCase();
    return detail.changeItems.filter((item) => {
      if (changeFilter === "active") {
        if (item.status !== "open" && item.status !== "in_progress") return false;
      } else if (changeFilter === "done") {
        if (item.status !== "done" && item.status !== "dropped") return false;
      }
      if (q) {
        const hay = `${item.title} ${item.description} ${item.tags.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [detail, changeFilter, changeQuery]);

  const openChanges = useMemo(() => {
    if (!detail) return [];
    return detail.changeItems.filter(
      (item) => item.status === "open" || item.status === "in_progress"
    );
  }, [detail]);

  const firstOpenChangeId = openChanges[0]?.id ?? null;
  const canDragReorder = changeFilter !== "done" && changeQuery.trim() === "";

  if (loading && !detail) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-[var(--text-muted)]">
        正在加载项目详情...
      </div>
    );
  }
  if (!detail) return null;

  const { view, progressEntries, changeItems } = detail;
  const title = projectTitle(view);
  const selectedItems = changeItems.filter((c) => selectedIds.has(c.id));

  const saveDisplayName = async () => {
    setEditingName(false);
    try {
      const updated = await api.updateProject({
        id: view.id,
        displayName: nameDraft,
      });
      setDetail((d) => (d ? { ...d, view: updated } : d));
      onProjectUpdated();
    } catch (err) {
      onToast(`更新别名失败: ${String(err)}`, "error");
    }
  };

  const saveFocus = async () => {
    if (focusDraft.trim() === view.currentFocus.trim()) return;
    try {
      const updated = await api.updateProject({
        id: view.id,
        currentFocus: focusDraft,
      });
      setDetail((d) => (d ? { ...d, view: updated } : d));
      onProjectUpdated();
      onToast("已保存项目目标", "success");
    } catch (err) {
      onToast(`保存项目目标失败: ${String(err)}`, "error");
    }
  };

  const changeStage = async (stage: LifecycleStage) => {
    const prevStage = view.stage;
    if (stage === prevStage && !(stage !== "archived" && isArchived(view))) return;
    if (stage === "archived" || isArchived(view)) {
      await runArchive(
        {
          archive: stage === "archived",
          projectIds: [view.id],
          restoreStage: stage === "archived" ? undefined : stage,
        },
        onToast,
        () => {
          void loadDetail(true);
          onProjectUpdated();
        }
      );
      return;
    }
    try {
      const updated = await api.updateProject({ id: view.id, stage });
      setDetail((d) => (d ? { ...d, view: updated } : d));
      onProjectUpdated();
      onStageChanged?.(updated, prevStage);
    } catch (err) {
      onToast(`切换阶段失败: ${String(err)}`, "error");
    }
  };

  const changeProjectKind = async (projectKind: ProjectKind) => {
    if ((view.projectKind ?? "dev") === projectKind) return;
    try {
      const updated = await api.updateProject({ id: view.id, projectKind });
      setDetail((d) => (d ? { ...d, view: updated } : d));
      onProjectUpdated();
      onToast(
        `已切换为${PROJECT_KIND_META[projectKind].label}项目`,
        "success"
      );
    } catch (err) {
      onToast(`切换项目类型失败: ${String(err)}`, "error");
    }
  };

  const changePriority = async (priority: Priority) => {
    if (view.priority === priority) return;
    try {
      const updated = await api.updateProject({ id: view.id, priority });
      setDetail((d) => (d ? { ...d, view: updated } : d));
      onProjectUpdated();
    } catch (err) {
      onToast(`切换优先级失败: ${String(err)}`, "error");
    }
  };

  const changeGroup = async (groupName: string) => {
    const clean = groupName.trim();
    if (clean === (view.groupName ?? "")) return;
    try {
      const updated = await api.updateProject({
        id: view.id,
        groupName: clean,
      });
      setDetail((d) => (d ? { ...d, view: updated } : d));
      onProjectUpdated();
      onToast(clean ? `已移入分组「${clean}」` : "已移出分组", "success");
    } catch (err) {
      onToast(`更新分组失败: ${String(err)}`, "error");
    }
  };

  const addTag = async () => {
    const clean = tagInput.trim();
    if (!clean) return;
    const next = Array.from(new Set([...view.tags, clean]));
    setTagInput("");
    try {
      const updated = await api.updateProject({ id: view.id, tags: next });
      setDetail((d) => (d ? { ...d, view: updated } : d));
      onProjectUpdated();
    } catch (err) {
      onToast(`添加标签失败: ${String(err)}`, "error");
    }
  };

  const removeTag = async (tag: string) => {
    const next = view.tags.filter((t) => t !== tag);
    try {
      const updated = await api.updateProject({ id: view.id, tags: next });
      setDetail((d) => (d ? { ...d, view: updated } : d));
      onProjectUpdated();
    } catch (err) {
      onToast(`移除标签失败: ${String(err)}`, "error");
    }
  };

  const handleRelocate = async () => {
    const picked = await api.pickDirectory("选择该项目的新目录位置");
    if (!picked) return;
    try {
      const updated = await api.relocateProject(view.id, picked);
      setDetail((d) => (d ? { ...d, view: updated } : d));
      onProjectUpdated();
      onToast("项目路径已重新定位", "success");
    } catch (err) {
      onToast(`重定位失败: ${String(err)}`, "error");
    }
  };

  const handleGitInit = () => {
    onConfirm({
      title: "初始化 Git 仓库",
      description: `将在以下目录执行 \`git init\`：\n${view.path}`,
      confirmLabel: "执行 git init",
      onConfirm: async () => {
        try {
          const [msg, updated] = await api.runGitInit(view.id);
          setDetail((d) => (d ? { ...d, view: updated } : d));
          onProjectUpdated();
          onToast(msg, "success");
        } catch (err) {
          onToast(`git init 失败: ${String(err)}`, "error");
        }
      },
    });
  };

  const handleCreateAiInit = async () => {
    const engine = resolveEffectiveEngine(view, {
      defaultAiEngine,
      enabledAiEngines,
    });
    const prompt = buildInitCreatePrompt(view);
    try {
      await launchEngineWithPrompt(
        engine,
        view.path,
        prompt,
        "初始化 AGENTS.md 项目上下文"
      );
      onToast(
        `已通过 ${engineDisplayName(engine)} 下发 AGENTS.md 初始化指令（含 @AGENTS.md 指针）`,
        "success"
      );
    } catch (err) {
      await copyTextToClipboard(prompt).catch(() => {});
      onToast(
        `启动 ${engineDisplayName(engine)} 失败（已复制初始化指令到剪贴板）: ${String(err)}`,
        "error"
      );
    }
  };

  const handleClaudeInit = async () => {
    try {
      await copyTextToClipboard("/init");
      await api.openClaudeInitTerminal(view.path);
      onToast("已打开 Claude 终端，并将 /init 复制到剪贴板，粘贴回车即可", "success");
    } catch (err) {
      onToast(`启动终端失败: ${String(err)}`, "error");
    }
  };

  const handleRefreshClaudeInit = async () => {
    const engine = resolveEffectiveEngine(view, {
      defaultAiEngine,
      enabledAiEngines,
    });
    const docName = resolvePrimaryInitDocName(view.health.aiInit);
    const prompt = buildInitRefreshPrompt(view);
    try {
      await launchEngineWithPrompt(
        engine,
        view.path,
        prompt,
        `增量刷新 ${docName}`
      );
      onToast(
        `已通过 ${engineDisplayName(engine)} 下发 ${docName} 增量刷新指令（仅更新过时部分，保留手写规则）`,
        "success"
      );
    } catch (err) {
      await copyTextToClipboard(prompt).catch(() => {});
      onToast(
        `启动 ${engineDisplayName(engine)} 增量刷新失败（已复制指令到剪贴板）: ${String(err)}`,
        "error"
      );
    }
  };

  const handleMarkInitChecked = async () => {
    const docName = resolvePrimaryInitDocName(view.health.aiInit);
    try {
      const updated = await api.markProjectInitChecked(view.id);
      setDetail((d) => (d ? { ...d, view: updated } : d));
      onProjectUpdated();
      onToast(`已确认 ${docName} 仍有效，已重置同步基准`, "success");
    } catch (err) {
      onToast(`标记同步失败: ${String(err)}`, "error");
    }
  };

  const handleMigrateToAgentsMd = () => {
    onConfirm({
      title: "将 CLAUDE.md 无损迁移至 AGENTS.md？",
      description: `将把项目根目录现有的 CLAUDE.md 原文完整移为 AGENTS.md（全 AI 通用单一事实来源），并将 CLAUDE.md 更新为一行 \`@AGENTS.md\` 指针（Claude Code 依然自动加载）。\n\n目录：${view.path}`,
      confirmLabel: "确认迁移",
      onConfirm: async () => {
        try {
          const [msg, updated] = await api.migrateClaudeMdToAgentsMd(view.id);
          setDetail((d) => (d ? { ...d, view: updated } : d));
          onProjectUpdated();
          onToast(msg, "success");
        } catch (err) {
          onToast(`迁移失败: ${String(err)}`, "error");
        }
      },
    });
  };

  const handleSetBgIsolationNone = () => {
    const defaultScope =
      view.health.aiInit.bgIsolationSource === ".claude/settings.local.json"
        ? "local"
        : "shared";
    onConfirm({
      title: '配置 worktree.bgIsolation = "none"',
      description: `将以无损 JSON 合并方式写入 \`worktree.bgIsolation: "none"\`（保留该文件内原有其他配置）：\n${view.path}`,
      confirmLabel: "确认写入",
      choices: [
        {
          value: "shared",
          label: ".claude/settings.json（项目共享，默认）",
          description: "团队/多设备共享配置",
        },
        {
          value: "local",
          label: ".claude/settings.local.json（仅本机生效）",
          description: "个人本地配置，不影响仓库共享文件",
        },
      ],
      defaultChoice: defaultScope,
      onConfirm: async (picked) => {
        try {
          const [msg, updated] = await api.setWorktreeBgIsolationNone(
            view.id,
            (picked as "shared" | "local") ?? defaultScope
          );
          setDetail((d) => (d ? { ...d, view: updated } : d));
          onProjectUpdated();
          onToast(msg, "success");
        } catch (err) {
          onToast(`写入失败: ${String(err)}`, "error");
        }
      },
    });
  };

  const handleRemoveBgIsolation = () => {
    onConfirm({
      title: "移除 worktree.bgIsolation 配置",
      description: `将从 ${view.path} 下的 .claude/settings.json / settings.local.json 中移除 worktree.bgIsolation 字段（完整保留文件内其他权限、hooks 等配置）。`,
      confirmLabel: "确认移除",
      danger: true,
      onConfirm: async () => {
        try {
          const [msg, updated] = await api.removeWorktreeBgIsolation(view.id);
          setDetail((d) => (d ? { ...d, view: updated } : d));
          onProjectUpdated();
          onToast(msg, "info");
        } catch (err) {
          onToast(`移除失败: ${String(err)}`, "error");
        }
      },
    });
  };

  const handleAddCustomCommand = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cmdText.trim()) return;
    const nextCmds: RunbookCommand[] = [
      ...view.customCommands,
      {
        id: `custom:${Date.now()}`,
        label: cmdLabel.trim() || cmdText.trim(),
        command: cmdText.trim(),
        source: "custom",
      },
    ];
    try {
      const updated = await api.updateProject({
        id: view.id,
        customCommands: nextCmds,
      });
      setDetail((d) => (d ? { ...d, view: updated } : d));
      setCmdLabel("");
      setCmdText("");
      setShowAddCmd(false);
      onToast("已保存自定义快捷命令", "success");
    } catch (err) {
      onToast(`保存命令失败: ${String(err)}`, "error");
    }
  };

  const handleDeleteCustomCommand = async (id: string) => {
    const nextCmds = view.customCommands.filter((c) => c.id !== id);
    try {
      const updated = await api.updateProject({
        id: view.id,
        customCommands: nextCmds,
      });
      setDetail((d) => (d ? { ...d, view: updated } : d));
    } catch (err) {
      onToast(`删除命令失败: ${String(err)}`, "error");
    }
  };

  const handleCodegraphAction = (mode: "init" | "index") => {
    const cmdText = mode === "init" ? "codegraph init" : "codegraph index";
    onConfirm({
      title: mode === "init" ? "建立 CodeGraph 索引" : "重建 CodeGraph 索引",
      description: `将在后台执行 \`${cmdText}\`，目录：\n${view.path}\n\n执行期间可继续浏览其他项目，右下角可查看实时日志。`,
      confirmLabel: `执行 ${cmdText}`,
      onConfirm: async () => {
        try {
          await api.startCodegraphJob(view.id, mode);
          onToast(`已启动后台任务：${cmdText}`, "info");
        } catch (err) {
          onToast(`启动 CodeGraph 失败: ${String(err)}`, "error");
        }
      },
    });
  };

  const handleAddChangeItem = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!newTitle.trim()) return;
    try {
      await api.createChangeItem({
        projectId: view.id,
        title: newTitle.trim(),
        description: newDesc.trim(),
        kind: newKind,
        priority: newPriority,
        pinToTop: newPinToTop,
      });
      setNewTitle("");
      setNewDesc("");
      setNewPinToTop(false);
      setShowNewDesc(false);
      await loadDetail(true);
      onProjectUpdated();
    } catch (err) {
      onToast(`创建待改项失败: ${String(err)}`, "error");
    }
  };

  const handleReorderOpenChanges = async (nextOpenIds: string[]) => {
    const openMap = new Map(openChanges.map((item) => [item.id, item]));
    const closedItems = changeItems.filter(
      (item) => item.status !== "open" && item.status !== "in_progress"
    );
    const optimisticOpen: ChangeItem[] = [];
    nextOpenIds.forEach((id, idx) => {
      const found = openMap.get(id);
      if (found) optimisticOpen.push({ ...found, sortOrder: idx });
    });
    setDetail((d) =>
      d ? { ...d, changeItems: [...optimisticOpen, ...closedItems] } : d
    );
    try {
      const updated = await api.reorderChangeItems(view.id, nextOpenIds);
      setDetail((d) => (d ? { ...d, changeItems: updated } : d));
      await loadDetail(true);
      onProjectUpdated();
    } catch (err) {
      await loadDetail(true);
      onToast(`保存需求排序失败: ${String(err)}`, "error");
    }
  };

  const handleMoveChange = async (itemId: string, delta: -1 | 1) => {
    const ids = openChanges.map((c) => c.id);
    const idx = ids.indexOf(itemId);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= ids.length) return;
    const next = [...ids];
    [next[idx], next[target]] = [next[target], next[idx]];
    await handleReorderOpenChanges(next);
  };

  const handlePromoteToNext = async (item: ChangeItem) => {
    try {
      await api.promoteChangeItemToNext(item.id);
      await loadDetail(true);
      onProjectUpdated();
      onToast(`已将「${item.title}」设为项目下一步`, "success");
    } catch (err) {
      onToast(`设为下一步失败: ${String(err)}`, "error");
    }
  };

  const handleQuickLaunchSingleClaude = async (item: ChangeItem) => {
    try {
      const engine = resolveEffectiveEngine(view, {
        defaultAiEngine,
        enabledAiEngines,
      });
      const text = await buildEnrichedPromptBundle(view, [item], {
        includeContext: includePromptContext,
        prefetchedProgress: progressEntries,
      });
      const wtBase =
        engine === "t3" && useBgWorktree && view.health.git.initialized
          ? view.health.git.branch || "HEAD"
          : null;
      await launchEngineWithPrompt(engine, view.path, text, item.title, wtBase);
      if (item.status === "open") {
        await api.batchMarkInProgress([item.id]);
      }
      await loadDetail(true);
      onProjectUpdated();
      onToast(
        engine === "t3"
          ? `已在 T3 Code 派发线程「${item.title}」`
          : `已带上「${item.title}」直启 ${engineDisplayName(engine)}`,
        "success",
        engine === "t3"
          ? {
              label: "打开 T3 查看",
              onClick: () => {
                api
                  .openT3Project(view.path, projectTitle(view))
                  .catch((e) => onToast(String(e), "error"));
              },
            }
          : undefined
      );
    } catch (err) {
      onToast(`启动失败: ${String(err)}`, "error");
    }
  };

  const handleLaunchBackgroundItems = async (itemsToRun: ChangeItem[]) => {
    if (itemsToRun.length === 0 || bgLaunchBusy) return;
    setBgLaunchBusy(true);
    try {
      const engine = resolveEffectiveEngine(view, {
        defaultAiEngine,
        enabledAiEngines,
      });
      const text = await buildEnrichedPromptBundle(view, itemsToRun, {
        includeContext: includePromptContext,
        prefetchedProgress: progressEntries,
      });
      const wantWt =
        (engine === "claude" || engine === "t3") &&
        useBgWorktree &&
        view.health.git.initialized;
      const taskName =
        itemsToRun.length === 1
          ? itemsToRun[0].title
          : `${projectTitle(view)} (${itemsToRun.length} 项待改)`;
      const out = await launchEngineBackground(
        engine,
        view.path,
        text,
        wantWt,
        taskName,
        view.health.git.branch || "HEAD"
      );
      await api.batchMarkInProgress(itemsToRun.map((i) => i.id));
      setSelectedIds(new Set());
      await loadDetail(true);
      onProjectUpdated();
      onStealthChanged();
      onToast(
        `已通过 ${engineDisplayName(engine)} 派发「${taskName}」${wantWt ? "（独立 Worktree）" : ""} · ${out.split(/\r?\n/)[0]}`,
        "success",
        engine === "t3"
          ? {
              label: "打开 T3 查看",
              onClick: () => {
                api
                  .openT3Project(view.path, projectTitle(view))
                  .catch((e) => onToast(String(e), "error"));
              },
            }
          : undefined
      );
    } catch (err) {
      onToast(`后台派发失败: ${String(err)}`, "error");
    } finally {
      setBgLaunchBusy(false);
    }
  };

  const handleDeleteChangeItem = async (item: ChangeItem) => {
    const snapshot = { ...item };
    try {
      await api.deleteChangeItem(item.id);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
      await loadDetail(true);
      onProjectUpdated();
      onToast(`已删除「${item.title}」`, "info", {
        label: "撤销",
        onClick: async () => {
          try {
            await api.restoreChangeItem(snapshot);
            await loadDetail(true);
            onProjectUpdated();
            onToast(`已恢复「${snapshot.title}」`, "success");
          } catch (err) {
            onToast(`恢复失败: ${String(err)}`, "error");
          }
        },
      });
    } catch (err) {
      onToast(`删除失败: ${String(err)}`, "error");
    }
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleCopyPrompt = async (markInProgress: boolean) => {
    if (selectedItems.length === 0) return;
    try {
      const text = await buildEnrichedPromptBundle(view, selectedItems, {
        includeContext: includePromptContext,
        prefetchedProgress: progressEntries,
      });
      await copyTextToClipboard(text);
      if (markInProgress) {
        await api.batchMarkInProgress(selectedItems.map((i) => i.id));
        await loadDetail(true);
        onProjectUpdated();
        onToast(
          `已复制 ${selectedItems.length} 条任务 Prompt，并将待处理项标为「进行中」`,
          "success"
        );
      } else {
        onToast(`已复制 ${selectedItems.length} 条任务 Prompt 到剪贴板`, "success");
      }
      setSelectedIds(new Set());
    } catch (err) {
      onToast(`复制失败: ${String(err)}`, "error");
    }
  };

  const handleLaunchClaudeWithPrompt = async () => {
    if (selectedItems.length === 0) return;
    const engine = resolveEffectiveEngine(view, {
      defaultAiEngine,
      enabledAiEngines,
    });
    try {
      const text = await buildEnrichedPromptBundle(view, selectedItems, {
        includeContext: includePromptContext,
        prefetchedProgress: progressEntries,
      });
      const batchTitle =
        selectedItems.length === 1
          ? selectedItems[0].title
          : `处理 ${selectedItems.length} 条待改项`;
      await launchEngineWithPrompt(engine, view.path, text, batchTitle);
      await api.batchMarkInProgress(selectedItems.map((i) => i.id));
      await loadDetail(true);
      onProjectUpdated();
      setSelectedIds(new Set());
      onToast(
        `已带上 ${selectedItems.length} 条任务直启 ${engineDisplayName(engine)}，并标为「进行中」`,
        "success"
      );
    } catch (err) {
      onToast(`直启 ${engineDisplayName(engine)} 失败: ${String(err)}`, "error");
    }
  };

  const startEditItem = (item: ChangeItem) => {
    setEditingItemId(item.id);
    setEditItemDraft({
      title: item.title,
      description: item.description,
      kind: item.kind,
      priority: item.priority,
      status: item.status,
      tagsStr: item.tags.join(", "),
    });
  };

  const saveEditItem = async () => {
    if (!editingItemId || !editItemDraft) return;
    try {
      const tags = editItemDraft.tagsStr
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
      await api.updateChangeItem({
        id: editingItemId,
        title: editItemDraft.title,
        description: editItemDraft.description,
        kind: editItemDraft.kind,
        priority: editItemDraft.priority,
        status: editItemDraft.status,
        tags,
      });
      setEditingItemId(null);
      setEditItemDraft(null);
      await loadDetail(true);
      onProjectUpdated();
    } catch (err) {
      onToast(`更新待改项失败: ${String(err)}`, "error");
    }
  };

  const handleBatchMarkDone = async () => {
    const openSelected = selectedItems.filter(
      (i) => i.status === "open" || i.status === "in_progress"
    );
    if (openSelected.length === 0) return;
    try {
      const n = await api.batchMarkDone(openSelected.map((i) => i.id));
      await loadDetail(true);
      onProjectUpdated();
      setSelectedIds(new Set());
      setBatchMode(false);
      onToast(`已批量完成 ${n} 条待改项`, "success");
    } catch (err) {
      onToast(`批量完成失败: ${String(err)}`, "error");
    }
  };

  const handleToggleCompleteChange = async (item: ChangeItem) => {
    const isClosed = item.status === "done" || item.status === "dropped";
    const prevStatus = item.status;
    const nextStatus: ChangeStatus = isClosed ? "open" : "done";
    try {
      await api.updateChangeItem({ id: item.id, status: nextStatus });
      await loadDetail(true);
      onProjectUpdated();
      if (!isClosed) {
        onToast(`已完成「${item.title}」`, "success", {
          label: "撤销",
          onClick: async () => {
            try {
              await api.updateChangeItem({ id: item.id, status: prevStatus });
              await loadDetail(true);
              onProjectUpdated();
              onToast(`已撤销完成「${item.title}」`, "info");
            } catch (err) {
              onToast(`撤销失败: ${String(err)}`, "error");
            }
          },
        });
      } else {
        onToast(`已重新打开「${item.title}」`, "info");
      }
    } catch (err) {
      onToast(`更新状态失败: ${String(err)}`, "error");
    }
  };

  const cycleStatus = async (item: ChangeItem) => {
    const nextStatus: ChangeStatus =
      item.status === "open"
        ? "in_progress"
        : item.status === "in_progress"
        ? "open"
        : "open";
    try {
      await api.updateChangeItem({
        id: item.id,
        status: nextStatus,
      });
      await loadDetail(true);
      onProjectUpdated();
    } catch (err) {
      onToast(`更新状态失败: ${String(err)}`, "error");
    }
  };

  const handleAddProgress = async () => {
    if (!progressInput.trim()) return;
    try {
      await api.addProgressEntry(view.id, progressInput.trim());
      setProgressInput("");
      await loadDetail(true);
      onProjectUpdated();
    } catch (err) {
      onToast(`记录进度失败: ${String(err)}`, "error");
    }
  };

  const stealthStats = getProjectStealthStats(stealthOverview, view.path);

  const runHideProjectAgents = async (forceWorking: boolean) => {
    setStealthBusy(true);
    try {
      const rep = await api.hideProjectAgentSessions(view.path, forceWorking);
      if (rep.failed.length > 0) {
        onToast(rep.failed.join("；"), "error");
      } else {
        onToast(`【${title}】${rep.message}`, "success");
      }
      onStealthChanged();
    } catch (err) {
      onToast(`隐身失败: ${String(err)}`, "error");
    } finally {
      setStealthBusy(false);
    }
  };

  const handleProjectStealthHide = () => {
    const nonWorkingCount =
      stealthStats.visible.length - stealthStats.workingLiveCount;
    if (stealthStats.workingLiveCount > 0 && nonWorkingCount === 0) {
      onConfirm({
        title: `强制中止并隐身「${title}」的 Agent 会话`,
        description: `该项目在 Agent View 中仅有 ${stealthStats.workingLiveCount} 条正在运行中（working）的会话。\n\n确认强制中止后台进程并隐身吗？（~/.claude/projects/ 对话记录完好保留）`,
        confirmLabel: "确认强停并隐身",
        danger: true,
        onConfirm: async () => {
          await runHideProjectAgents(true);
        },
      });
      return;
    }
    runHideProjectAgents(false);
  };

  const handleProjectStealthRestore = async () => {
    setStealthBusy(true);
    try {
      const rep = await api.restoreProjectAgentSessions(view.path, null);
      if (rep.failed.length > 0) {
        onToast(rep.failed.join("；"), "error");
      } else {
        onToast(`【${title}】${rep.message}`, "success");
      }
      onStealthChanged();
    } catch (err) {
      onToast(`恢复失败: ${String(err)}`, "error");
    } finally {
      setStealthBusy(false);
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Compact Single-Row Header */}
      <div className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              onClick={onBack}
              className="rounded-lg border border-[var(--border-hairline)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              title={`${backLabel} (Esc)`}
            >
              <ArrowLeft className="h-4 w-4" />
            </button>

            {onSwitchProject && allProjects.length > 1 && (
              <select
                data-testid="detail-project-switcher"
                aria-label="同 Tab 跨项目速切"
                title="保持当前 Tab 直接切换至其他项目"
                value={projectId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  if (nextId && nextId !== projectId) {
                    onSwitchProject(nextId, activeTab);
                  }
                }}
                className="max-w-[160px] cursor-pointer truncate rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              >
                {[...allProjects]
                  .filter((p) => !isArchived(p))
                  .sort((a, b) => {
                    if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
                    return (
                      effectiveLastActiveTs(b, stealthOverview, t3ActivityMap) -
                      effectiveLastActiveTs(a, stealthOverview, t3ActivityMap)
                    );
                  })
                  .map((p) => (
                    <option
                      key={p.id}
                      value={p.id}
                      className="bg-[var(--surface-panel)] text-[var(--text-primary)]"
                    >
                      {p.isPinned ? "[置顶] " : ""}
                      {projectTitle(p)}
                    </option>
                  ))}
                {!allProjects.some(
                  (p) => p.id === projectId && !isArchived(p)
                ) && (
                  <option
                    value={projectId}
                    className="bg-[var(--surface-panel)] text-[var(--text-primary)]"
                  >
                    {title}
                  </option>
                )}
              </select>
            )}

            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {editingName ? (
                <div className="flex items-center gap-1.5">
                  <input
                    autoFocus
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") saveDisplayName();
                      if (e.key === "Escape") setEditingName(false);
                    }}
                    placeholder={view.folderName}
                    className="rounded-md border border-[var(--accent)] bg-[var(--surface-base)] px-2 py-0.5 text-sm font-semibold text-[var(--text-primary)] focus:outline-none"
                  />
                  <button
                    onClick={saveDisplayName}
                    className="rounded bg-[var(--accent-solid)] p-1 text-white"
                  >
                    <Check className="h-3.5 w-3.5" />
                  </button>
                </div>
              ) : (
                <h1
                  className="group flex max-w-[260px] cursor-pointer items-center gap-1.5 truncate text-[15px] font-semibold text-[var(--text-primary)] sm:max-w-[360px]"
                  onClick={() => setEditingName(true)}
                  title={`${title} · 点击修改别名`}
                >
                  <span className="truncate">{title}</span>
                  <Edit3 className="h-3 w-3 shrink-0 text-[var(--text-muted)] opacity-0 transition group-hover:opacity-100" />
                </h1>
              )}

              <button
                type="button"
                data-testid="project-detail-archive-btn"
                onClick={() =>
                  void runArchive(
                    { archive: !isArchived(view), projectIds: [view.id] },
                    onToast,
                    () => {
                      void loadDetail(true);
                      onProjectUpdated();
                    }
                  )
                }
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                  isArchived(view)
                    ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                    : "border-amber-500/35 bg-amber-500/10 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
                }`}
              >
                {isArchived(view) ? (
                  <ArchiveRestore className="h-3.5 w-3.5" />
                ) : (
                  <Archive className="h-3.5 w-3.5" />
                )}
                <span>{isArchived(view) ? "恢复到桌面" : "归档项目"}</span>
              </button>
              {/* Compact Properties Popover */}
              <div ref={metaMenuRef} className="relative">
                <button
                  type="button"
                  data-testid="project-properties-trigger"
                  onClick={() => setMetaMenuOpen((v) => !v)}
                  className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] transition ${
                    metaMenuOpen
                      ? "pm-pill-active"
                      : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                  }`}
                >
                  <SlidersHorizontal className="h-3 w-3" />
                  <span>属性</span>
                  {(view.priority === "high" ||
                    view.groupName ||
                    view.tags.length > 0 ||
                    view.projectKind === "general" ||
                    view.preferredAiEngine) && (
                    <span className="max-w-[150px] truncate font-mono text-[10px] text-[var(--text-muted)]">
                      {[
                        view.priority === "high" ? "高优" : null,
                        view.projectKind === "general" ? "普通" : null,
                        view.preferredAiEngine
                          ? engineDisplayName(view.preferredAiEngine)
                          : null,
                        view.groupName || null,
                        view.tags.length > 0 ? `#${view.tags.length}` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  )}
                </button>

                {metaMenuOpen && (
                  <div className="pm-popover absolute top-full left-0 z-40 mt-1.5 w-80 space-y-3 rounded-xl p-3.5 text-xs">
              {!isArchived(view) && <div
                className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 ${STAGE_META[view.stage].selectClass}`}
              >
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${STAGE_META[view.stage].dotClass}`}
                />
                <select
                  value={view.stage}
                  onChange={(e) => changeStage(e.target.value as LifecycleStage)}
                  className="cursor-pointer bg-transparent text-[11.5px] font-medium focus:outline-none"
                >
                  {STAGE_ORDER.filter(s=>s!=="archived").map((s) => (
                    <option
                      key={s}
                      value={s}
                      className="bg-[var(--surface-panel)] text-[var(--text-primary)]"
                    >
                      {STAGE_META[s].label}
                    </option>
                  ))}
                </select>
              </div>}
                    <div>
                      <div className="mb-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                        项目路径
                      </div>
                      <button
                        type="button"
                        onClick={async () => {
                          await copyTextToClipboard(view.path);
                          onToast("已复制项目路径", "success");
                        }}
                        className="flex w-full items-center justify-between gap-2 rounded-md bg-[var(--surface-base)] px-2.5 py-1.5 text-left font-mono text-[11px] text-[var(--text-secondary)] hover:text-[var(--accent)]"
                      >
                        <span className="truncate">{view.path}</span>
                        <Copy className="h-3 w-3 shrink-0 opacity-60" />
                      </button>
                      {!!detail.worktrees?.length && (
                        <details className="mt-2 text-[var(--text-secondary)]">
                          <summary className="cursor-pointer">关联工作树 · {detail.worktrees.length}</summary>
                          <div className="mt-1 max-h-36 overflow-auto">
                            {detail.worktrees.map((wt) => (
                              <button key={wt.path} title={wt.path} type="button"
                                className="block w-full rounded px-2 py-1 text-left hover:bg-[var(--surface-base)]"
                                onClick={() => api.openInExplorer(wt.path).catch((err) => onToast(String(err), "error"))}>
                                <span className="block truncate">{wt.branch}</span>
                                <span className="block truncate font-mono text-[10px] text-[var(--text-muted)]">{wt.path}</span>
                              </button>
                            ))}
                          </div>
                        </details>
                      )}
                    </div>

                    <div className="grid grid-cols-2 gap-2.5">
                      <div>
                        <div className="mb-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                          项目类型
                        </div>
                        <div className="grid grid-cols-2 rounded-md bg-[var(--surface-base)] p-0.5 text-[11px]">
                          {(["dev", "general"] as const).map((kind) => {
                            const active = (view.projectKind ?? "dev") === kind;
                            return (
                              <button
                                key={kind}
                                type="button"
                                onClick={() => changeProjectKind(kind)}
                                className={`rounded py-1 font-medium transition ${
                                  active
                                    ? "bg-[var(--surface-panel)] text-[var(--accent)] shadow-2xs"
                                    : "text-[var(--text-muted)]"
                                }`}
                              >
                                {PROJECT_KIND_META[kind].label}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      <div>
                        <div className="mb-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                          优先级
                        </div>
                        <div className="grid grid-cols-3 rounded-md bg-[var(--surface-base)] p-0.5 text-[11px]">
                          {PRIORITY_ORDER.map((pr) => {
                            const active = view.priority === pr;
                            return (
                              <button
                                key={pr}
                                type="button"
                                onClick={() => changePriority(pr)}
                                className={`rounded py-1 font-medium transition ${
                                  active
                                    ? PRIORITY_META[pr].badgeClass
                                    : "text-[var(--text-muted)]"
                                }`}
                              >
                                {PRIORITY_META[pr].label}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>

                    <div>
                      <div className="mb-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                        自定义分组
                      </div>
                      <div className="flex items-center gap-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px]">
                        <FolderOpen className="h-3 w-3 text-[var(--text-muted)]" />
                        <input
                          key={`grp-${view.id}-${view.groupName ?? ""}`}
                          defaultValue={view.groupName ?? ""}
                          list="detail-project-groups"
                          placeholder="输入或选择分组..."
                          onBlur={(e) => changeGroup(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              (e.target as HTMLInputElement).blur();
                            }
                          }}
                          className="flex-1 bg-transparent text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]/70 focus:outline-none"
                        />
                        <datalist id="detail-project-groups">
                          {allGroupNames.map((g) => (
                            <option key={g} value={g} />
                          ))}
                        </datalist>
                        {view.groupName && (
                          <button
                            type="button"
                            onClick={() => changeGroup("")}
                            title="移出分组"
                            className="text-[var(--text-muted)] hover:text-rose-500"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    </div>

                    <div>
                      <div className="mb-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                        标签
                      </div>
                      <div className="flex flex-wrap items-center gap-1">
                        {view.tags.map((t) => (
                          <span
                            key={t}
                            className="inline-flex items-center gap-1 rounded-full bg-[var(--surface-base)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]"
                          >
                            <Tag className="h-2.5 w-2.5 opacity-60" />
                            {t}
                            <button
                              type="button"
                              onClick={() => removeTag(t)}
                              className="text-[var(--text-muted)] hover:text-rose-500"
                            >
                              <X className="h-2.5 w-2.5" />
                            </button>
                          </span>
                        ))}
                        <input
                          value={tagInput}
                          onChange={(e) => setTagInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") addTag();
                          }}
                          placeholder="+ 新增标签回车"
                          className="w-24 rounded-full border border-dashed border-[var(--border-hairline)] bg-transparent px-2 py-0.5 text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:w-32 focus:border-[var(--accent)] focus:outline-none"
                        />
                      </div>
                    </div>

                    {enabledAiEngines.length > 1 && (
                      <div>
                        <div className="mb-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                          本项目默认 AI 引擎
                        </div>
                        <select
                          data-testid="project-preferred-engine-select"
                          value={view.preferredAiEngine ?? ""}
                          onChange={async (e) => {
                            const val = e.target.value as "" | AiEngine;
                            try {
                              await api.updateProject({
                                id: view.id,
                                preferredAiEngine: val,
                              });
                              await loadDetail(true);
                              onProjectUpdated();
                              onToast(
                                val === ""
                                  ? "已设为跟随全局默认引擎"
                                  : `本项目默认引擎已切为 ${engineDisplayName(val)}`,
                                "success"
                              );
                            } catch (err) {
                              onToast(`更新引擎偏好失败: ${String(err)}`, "error");
                            }
                          }}
                          title="设置本项目默认 AI CLI 引擎"
                          className="w-full rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1.5 text-[11px] font-medium text-[var(--text-primary)]"
                        >
                          <option value="">
                            跟随全局默认 (
                            {(() => {
                              const def = resolveEffectiveEngine(null, {
                                defaultAiEngine,
                                enabledAiEngines,
                              });
                              if (def === "t3") return "T3 Code";
                              if (def === "agy") return "反重力";
                              if (def === "codex") return "Codex";
                              return "Claude";
                            })()}
                            )
                          </option>
                          {enabledAiEngines.includes("claude") && (
                            <option value="claude">Claude Code</option>
                          )}
                          {enabledAiEngines.includes("agy") && (
                            <option value="agy">反重力 CLI (agy)</option>
                          )}
                          {enabledAiEngines.includes("t3") && (
                            <option value="t3">T3 Code</option>
                          )}
                          {enabledAiEngines.includes("codex") && (
                            <option value="codex">Codex CLI</option>
                          )}
                        </select>
                      </div>
                    )}

                    <div className="border-t border-[var(--border-hairline)] pt-2.5">
                      <button
                        type="button"
                        onClick={() => {
                          setMetaMenuOpen(false);
                          onConfirm({
                            title: "从管理器删除项目",
                            description: `确认从管理器移除「${title}」吗？\n\n• 将删除管理器中该项目的进度日志与待改项记录；\n• 绝不会删除磁盘上的任何代码文件；\n• 若目录位于扫描根目录下，将自动加入忽略名单以免重新扫入（可在设置中随时恢复）。`,
                            confirmLabel: "确认删除记录",
                            danger: true,
                            onConfirm: async () => {
                              await api.removeProjectFromManager(view.id);
                              onProjectRemoved();
                            },
                          });
                        }}
                        className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-rose-500/25 bg-rose-500/[0.06] px-2.5 py-1.5 text-[11px] font-medium text-rose-600 transition hover:bg-rose-500/15 dark:text-rose-400"
                        title="从管理器移除该项目（不删磁盘文件）"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        从管理器移除项目（不删磁盘）
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Right Quick Actions */}
          <div className="flex flex-wrap items-center gap-1.5">
            {stealthStats.hidden.length > 0 && (
              <button
                onClick={handleProjectStealthRestore}
                disabled={stealthBusy}
                title="恢复该项目在 Claude Agent View 中被隐身的会话"
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-60"
              >
                <Eye className="h-3.5 w-3.5" />
                恢复 ({stealthStats.hidden.length})
              </button>
            )}
            {stealthStats.visible.length > 0 && (
              <button
                onClick={handleProjectStealthHide}
                disabled={stealthBusy}
                title="将该项目在 Claude Agent View 中的会话全部隐身（运行中任务自动保护）"
                className="inline-flex items-center gap-1.5 rounded-lg border border-violet-500/35 bg-violet-500/10 px-2.5 py-1.5 text-xs font-medium text-violet-700 hover:bg-violet-500/20 disabled:opacity-60 dark:text-violet-300"
              >
                <EyeOff className="h-3.5 w-3.5" />
                隐身
              </button>
            )}
            {!view.isMissing && (
              <>
                <div className="inline-flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5">
                  <button
                    onClick={() =>
                      api
                        .openInExplorer(view.path)
                        .catch((e) => onToast(String(e), "error"))
                    }
                    title="打开目录"
                    className="rounded-md p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                  </button>
                  <button
                    onClick={() =>
                      api
                        .openInEditor(view.path)
                        .catch((e) => onToast(String(e), "error"))
                    }
                    title="在编辑器中打开"
                    className="rounded-md p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--accent)]"
                  >
                    <Code2 className="h-3.5 w-3.5" />
                  </button>
                  <button
                    onClick={() =>
                      api
                        .openInTerminal(view.path)
                        .catch((e) => onToast(String(e), "error"))
                    }
                    title="打开终端"
                    className="rounded-md p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  >
                    <Terminal className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div ref={resumeMenuRef} className="relative inline-flex">
                  {(() => {
                    const effEngine = resolveEffectiveEngine(view, {
                      defaultAiEngine,
                      enabledAiEngines,
                    });
                    const isAgy = effEngine === "agy";
                    const isT3 = effEngine === "t3";
                    const isCodex = effEngine === "codex";
                    return (
                      <>
                        <button
                          onClick={() =>
                            launchEngineContinue(
                              effEngine,
                              view.path,
                              projectTitle(view)
                            )
                              .then(() =>
                                onToast(
                                  isT3
                                    ? `已在 T3 Code 打开「${projectTitle(view)}」`
                                    : isAgy
                                    ? "已启动终端执行 agy --continue"
                                    : isCodex
                                    ? "已启动终端执行 codex resume --last"
                                    : "已启动终端执行 claude --continue",
                                  "success"
                                )
                              )
                              .catch((e) => onToast(String(e), "error"))
                          }
                          title={
                            isT3
                              ? "在 T3 Code 桌面端打开并聚焦该项目（t3 app）"
                              : isAgy
                              ? "打开终端续聊反重力最新对话（agy --continue）"
                              : isCodex
                              ? "打开终端续聊 Codex 最新对话（codex resume --last）"
                              : "打开终端续聊 Claude 最新对话（claude --continue）"
                          }
                          className={`inline-flex items-center gap-1.5 rounded-l-lg border px-2.5 py-1.5 text-xs font-medium ${
                            isT3
                              ? "border-cyan-500/35 bg-cyan-500/10 text-cyan-700 hover:bg-cyan-500/20 dark:text-cyan-300"
                              : isAgy
                              ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
                              : isCodex
                              ? "border-amber-500/35 bg-amber-500/10 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
                              : "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
                          }`}
                        >
                          {isAgy ? (
                            <Sparkles className="h-3.5 w-3.5" />
                          ) : isCodex ? (
                            <Terminal className="h-3.5 w-3.5" />
                          ) : (
                            <Play className="h-3.5 w-3.5" />
                          )}
                          {isT3
                            ? "T3 打开"
                            : isAgy
                            ? "反重力续聊"
                            : isCodex
                            ? "Codex 续聊"
                            : "续聊"}
                        </button>
                        <button
                          onClick={toggleResumeMenu}
                          title="切换引擎或选择指定历史会话"
                          className={`inline-flex items-center rounded-r-lg border border-l-0 px-1.5 py-1.5 ${
                            isT3
                              ? "border-cyan-500/35 bg-cyan-500/10 text-cyan-700 hover:bg-cyan-500/20 dark:text-cyan-300"
                              : isAgy
                              ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
                              : isCodex
                              ? "border-amber-500/35 bg-amber-500/10 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
                              : "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
                          }`}
                        >
                          <ChevronDown className="h-3.5 w-3.5" />
                        </button>
                      </>
                    );
                  })()}

                  {resumeMenuOpen && (
                    <div className="pm-popover absolute top-full right-0 z-40 mt-1.5 w-80 overflow-hidden rounded-xl">
                      {enabledAiEngines.includes("t3") && (
                      <div className="border-b border-[var(--border-hairline)] p-1.5">
                        <div className="px-2.5 pt-1 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-cyan-600 dark:text-cyan-400">
                          T3 Code
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setResumeMenuOpen(false);
                            api
                              .openT3Project(view.path, projectTitle(view))
                              .then(() =>
                                onToast(
                                  `已在 T3 Code 打开「${projectTitle(view)}」`,
                                  "success"
                                )
                              )
                              .catch((e) => onToast(String(e), "error"));
                          }}
                          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-cyan-700 hover:bg-cyan-500/10 dark:text-cyan-300"
                        >
                          <span>在 T3 Code 桌面端打开项目</span>
                          <span className="font-mono text-[10px] opacity-75">
                            t3 app
                          </span>
                        </button>
                        {resumeT3Threads.length > 0 && (
                          <div className="mt-1 space-y-0.5 border-t border-[var(--border-hairline)]/60 pt-1">
                            {resumeT3Threads.map((t) => (
                              <div
                                key={t.threadId}
                                className="flex w-full items-center justify-between gap-1.5 rounded-lg px-2 py-1 text-[11px] hover:bg-[var(--surface-subtle)]"
                              >
                                <button
                                  type="button"
                                  onClick={() => {
                                    setResumeMenuOpen(false);
                                    api
                                      .openT3Project(view.path, projectTitle(view))
                                      .catch((e) => onToast(String(e), "error"));
                                  }}
                                  className="min-w-0 flex-1 truncate text-left text-[var(--text-primary)]"
                                >
                                  {t.title}
                                </button>
                                <button
                                  type="button"
                                  title="将此 T3 线程导入为当前项目的进行中待改项"
                                  onClick={async (e) => {
                                    e.stopPropagation();
                                    setResumeMenuOpen(false);
                                    try {
                                      let summary: string | null = null;
                                      try {
                                        const ext = await api.extractT3ThreadSummary(
                                          t.threadId,
                                          null
                                        );
                                        summary = ext.summary;
                                      } catch {}
                                      const draft = buildChangeDraftFromT3Thread(
                                        t.title,
                                        summary
                                      );
                                      const created = await api.createChangeItem({
                                        projectId: view.id,
                                        title: draft.title,
                                        description: draft.description,
                                        kind: "feature",
                                        priority: "medium",
                                      });
                                      await api.updateChangeItem({
                                        id: created.id,
                                        status: "in_progress",
                                      });
                                      await loadDetail(true);
                                      onProjectUpdated();
                                      onToast(
                                        `已将 T3 线程「${t.title}」导入为待改项`,
                                        "success"
                                      );
                                    } catch (err) {
                                      onToast(`导入失败: ${String(err)}`, "error");
                                    }
                                  }}
                                  className="shrink-0 rounded border border-cyan-500/35 bg-cyan-500/10 px-1.5 py-0.5 text-[10px] font-medium text-cyan-700 hover:bg-cyan-500/20 dark:text-cyan-300"
                                >
                                  +待改
                                </button>
                                <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                                  {t.status}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                      )}
                      {enabledAiEngines.includes("agy") && (
                      <div className="border-b border-[var(--border-hairline)] p-1.5">
                        <div className="px-2.5 pt-1 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--accent)]">
                          反重力 CLI (agy)
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setResumeMenuOpen(false);
                            api
                              .openAgyInitTerminal(view.path)
                              .then(() =>
                                onToast("已在终端打开新反重力对话 (agy)", "success")
                              )
                              .catch((e) => onToast(String(e), "error"));
                          }}
                          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                        >
                          <span>打开新对话 (反重力)</span>
                          <span className="font-mono text-[10px] opacity-75">agy</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setResumeMenuOpen(false);
                            api
                              .openAgyContinueTerminal(view.path)
                              .then(() =>
                                onToast("已启动终端执行 agy --continue", "success")
                              )
                              .catch((e) => onToast(String(e), "error"));
                          }}
                          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                        >
                          <span>续聊最新反重力对话</span>
                          <span className="font-mono text-[10px] text-[var(--text-muted)]">
                            agy -c
                          </span>
                        </button>
                      </div>
                      )}

                      {enabledAiEngines.includes("codex") && (
                      <div className="border-b border-[var(--border-hairline)] p-1.5">
                        <div className="px-2.5 pt-1 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-600 dark:text-amber-400">
                          Codex CLI
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setResumeMenuOpen(false);
                            api
                              .openCodexInitTerminal(view.path)
                              .then(() =>
                                onToast("已在终端打开新 Codex 对话", "success")
                              )
                              .catch((e) => onToast(String(e), "error"));
                          }}
                          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-amber-700 hover:bg-amber-500/10 dark:text-amber-300"
                        >
                          <span>打开新对话 (Codex)</span>
                          <span className="font-mono text-[10px] opacity-75">codex</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setResumeMenuOpen(false);
                            api
                              .openCodexContinueTerminal(view.path)
                              .then(() =>
                                onToast("已启动终端执行 codex resume --last", "success")
                              )
                              .catch((e) => onToast(String(e), "error"));
                          }}
                          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                        >
                          <span>续聊最新 Codex 对话</span>
                          <span className="font-mono text-[10px] text-[var(--text-muted)]">
                            resume --last
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setResumeMenuOpen(false);
                            api
                              .openCodexApp(view.path)
                              .then((msg) => onToast(msg, "success"))
                              .catch((e) => onToast(String(e), "error"));
                          }}
                          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                        >
                          <span>在 Codex App 中打开</span>
                          <span className="font-mono text-[10px] text-[var(--text-muted)]">
                            codex app
                          </span>
                        </button>
                      </div>
                      )}

                      {enabledAiEngines.includes("claude") && (
                      <>
                      <div className="border-b border-[var(--border-hairline)] p-1.5">
                        <div className="px-2.5 pt-1 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--accent)]">
                          Claude Code
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setResumeMenuOpen(false);
                            api
                              .openClaudeInitTerminal(view.path)
                              .then(() =>
                                onToast("已在 Windows Terminal 打开新 Claude 对话", "success")
                              )
                              .catch((e) => onToast(String(e), "error"));
                          }}
                          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
                        >
                          <span>打开新对话 (Claude)</span>
                          <span className="font-mono text-[10px] opacity-75">
                            claude
                          </span>
                        </button>
                        <button
                          onClick={() => {
                            setResumeMenuOpen(false);
                            api
                              .openClaudeContinueTerminal(view.path)
                              .then(() =>
                                onToast(
                                  "已启动终端执行 claude --continue",
                                  "success"
                                )
                              )
                              .catch((e) => onToast(String(e), "error"));
                          }}
                          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                        >
                          <span>续聊最新 Claude 对话</span>
                          <span className="font-mono text-[10px] text-[var(--text-muted)]">
                            --continue
                          </span>
                        </button>
                        <button
                          onClick={() => {
                            setResumeMenuOpen(false);
                            api
                              .openClaudeResumePickerTerminal(view.path)
                              .then(() =>
                                onToast(
                                  "已启动终端打开 claude --resume 选择器",
                                  "success"
                                )
                              )
                              .catch((e) => onToast(String(e), "error"));
                          }}
                          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                        >
                          <span>在终端中交互挑选会话</span>
                          <span className="font-mono text-[10px] text-[var(--text-muted)]">
                            --resume
                          </span>
                        </button>
                      </div>

                      <div className="px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                        最近会话（点击直接续聊）
                      </div>

                      {resumeSessionsLoading ? (
                        <div className="px-3 py-4 text-center text-xs text-[var(--text-muted)]">
                          正在读取会话列表...
                        </div>
                      ) : resumeSessions.length === 0 ? (
                        <div className="px-3 py-4 text-center text-xs text-[var(--text-muted)]">
                          暂无该项目下的本地会话记录
                        </div>
                      ) : (
                        <div className="max-h-64 divide-y divide-[var(--border-hairline)] overflow-y-auto">
                          {resumeSessions.map((s) => {
                            const shortId = s.sessionId.slice(0, 8);
                            const label =
                              s.sessionName || s.firstPrompt || shortId;
                            return (
                              <button
                                key={s.sessionId}
                                onClick={() => {
                                  setResumeMenuOpen(false);
                                  api
                                    .openClaudeSessionSmart(
                                      view.path,
                                      s.sessionId
                                    )
                                    .then((mode) => {
                                      if (mode === "restored_and_attached") {
                                        onStealthChanged();
                                        onToast(
                                          `已还原隐身并接入「${label}」`,
                                          "success"
                                        );
                                      } else if (mode === "attached") {
                                        onToast(
                                          `已接入原会话「${label}」`,
                                          "success"
                                        );
                                      } else {
                                        onToast(`已续聊「${label}」`, "success");
                                      }
                                    })
                                    .catch((e) => onToast(String(e), "error"));
                                }}
                                className="flex w-full flex-col gap-0.5 px-3 py-2 text-left text-xs transition hover:bg-[var(--surface-subtle)]"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="truncate font-medium text-[var(--text-primary)]">
                                    {s.sessionName || s.firstPrompt || shortId}
                                  </span>
                                  <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                                    {formatRelativeTime(s.modifiedTs)}
                                  </span>
                                </div>
                                {s.sessionName && s.firstPrompt && (
                                  <div className="truncate text-[11px] text-[var(--text-muted)]">
                                    {s.firstPrompt}
                                  </div>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      )}
                      </>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}
            <button
              onClick={() => loadDetail(true)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
              title="刷新本项目状态"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Sub-Tabs */}
        <div className="mt-3 flex flex-wrap items-center gap-1 border-t border-[var(--border-hairline)] pt-2.5">
          {(
            [
              ["overview", "工作台", LayoutDashboard, null],
              [
                "git_workflow",
                "Git 工作流",
                GitBranch,
                view.health.git.dirtyCount > 0 ? view.health.git.dirtyCount : null,
              ],
              ["ai_profile", "AI 配置 & 工具", Plug, null],
              [
                "docs_memory",
                "文档与记忆",
                BookOpen,
                view.health.planningArtifacts.length +
                  view.claudeActivity.memoryCount,
              ],
            ] as const
          )
            .filter(
              ([id]) =>
                id !== "git_workflow" || view.projectKind !== "general"
            )
            .map(([id, label, Icon, badge]) => {
            const disabled =
              (view.isMissing && id !== "overview") ||
              (id === "git_workflow" && !view.health.git.initialized);
            const active = (view.isMissing ? "overview" : activeTab) === id;
            return (
              <button
                key={id}
                disabled={disabled}
                title={
                  view.isMissing && id !== "overview"
                    ? "项目路径已失效，请先重新定位目录"
                    : id === "git_workflow" && !view.health.git.initialized
                    ? "请先初始化 Git 仓库"
                    : undefined
                }
                onClick={() => setActiveTab(id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${
                  active
                    ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {label}
                {badge !== null && badge > 0 && (
                  <span className="rounded-full bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                    {badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Scrollable Body */}
      <div className="flex-1 space-y-5 overflow-y-auto p-6">
        {/* Missing Banner */}
        {view.isMissing && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-500/40 bg-rose-500/10 p-4">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-rose-500" />
              <div>
                <div className="text-sm font-semibold text-rose-700 dark:text-rose-300">
                  项目路径已失效（历史进度与待改项已为你安全保留）
                </div>
                <p className="mt-0.5 text-xs text-rose-600/90 dark:text-rose-300/80">
                  如果文件夹被重命名或移动，请点击「重新定位目录」恢复关联。
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={handleRelocate}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)]"
              >
                <FolderSync className="h-3.5 w-3.5" />
                重新定位目录
              </button>
              <button
                onClick={() =>
                  onConfirm({
                    title: "彻底移除失效记录",
                    description: `确认永久删除「${title}」在管理器中的全部进度日志和待改项吗？`,
                    confirmLabel: "删除记录",
                    danger: true,
                    onConfirm: async () => {
                      await api.deleteProject(view.id);
                      onProjectRemoved();
                    },
                  })
                }
                className="rounded-lg border border-rose-500/40 px-3 py-1.5 text-xs font-medium text-rose-600 hover:bg-rose-500/15 dark:text-rose-300"
              >
                移除记录
              </button>
            </div>
          </div>
        )}

        {/* Sub-tab switch */}
        {activeTab === "git_workflow" &&
        !view.isMissing &&
        view.projectKind !== "general" &&
        view.health.git.initialized ? (
          <Suspense
            fallback={
              <div className="py-10 text-center text-xs text-[var(--text-muted)]">
                加载 Git 工作流...
              </div>
            }
          >
            <ProjectGitTab
              key={view.id}
              projectId={view.id}
              projectPath={view.path}
              onViewUpdated={(updated) => {
                setDetail((d) => (d ? { ...d, view: updated } : d));
                onProjectUpdated();
              }}
              onConfirm={onConfirm}
              onToast={onToast}
            />
          </Suspense>
        ) : activeTab === "ai_profile" && !view.isMissing ? (
          <Suspense
            fallback={
              <div className="py-10 text-center text-xs text-[var(--text-muted)]">
                加载 AI 配置...
              </div>
            }
          >
            <ProjectAiConfigTab
              key={view.id}
              projectId={view.id}
              projectPath={view.path}
              defaultEngine={resolveEffectiveEngine(view, {
                defaultAiEngine,
                enabledAiEngines,
              })}
              enabledAiEngines={enabledAiEngines}
              onOpenAiAssets={onOpenAiAssets}
              onConfirm={onConfirm}
              onToast={onToast}
            />
          </Suspense>
        ) : activeTab === "docs_memory" && !view.isMissing ? (
          <Suspense
            fallback={
              <div className="py-10 text-center text-xs text-[var(--text-muted)]">
                加载文档与记忆...
              </div>
            }
          >
            <ProjectDocsMemoryTab
              projectId={view.id}
              projectPath={view.path}
              planningArtifacts={view.health.planningArtifacts}
              stealthOverview={stealthOverview}
              onStealthChanged={onStealthChanged}
              onRecordSessionProgress={onRecordSessionProgress}
              onToast={onToast}
            />
          </Suspense>
        ) : (
          <>
        {/* 30-day Project Token Usage Strip */}
        <ProjectTokenStrip projectId={view.id} refreshNonce={refreshNonce} />

        {/* Collapsible Project Sessions Strip (collapsed by default, lazy-loaded on expand) */}
        {!view.isMissing && (
          <ProjectSessionsStrip
            projectId={view.id}
            projectName={projectTitle(view)}
            projectPath={view.path}
            enabledAiEngines={enabledAiEngines}
            stealthOverview={stealthOverview}
            t3Activity={lookupT3ActivityForProject(t3ActivityMap, view.path)}
            onStealthChanged={onStealthChanged}
            onRecordSessionProgress={onRecordSessionProgress}
            onOpenInSessionsCenter={
              onOpenInSessionsCenter
                ? (engine) => onOpenInSessionsCenter(view, engine)
                : undefined
            }
            onToast={onToast}
          />
        )}

        {/* Engineering Health: compact summary, details on demand */}
        {!view.isMissing && (
          <div className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
            <button
              type="button"
              onClick={() => setHealthExpanded((v) => !v)}
              className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-left transition hover:bg-[var(--surface-subtle)]/50"
            >
              <div className="flex items-center gap-3">
                <span
                  data-testid="detail-env-heading"
                  className="text-xs font-semibold text-[var(--text-secondary)]"
                >
                  {view.projectKind === "general" ? "AI 环境" : "开发环境"}
                </span>
                {view.projectKind === "general" ? (
                  <span className="text-[11px] text-[var(--text-muted)]">
                    {view.health.aiInit.initialized
                      ? `AI 上下文已就绪 (${resolvePrimaryInitDocName(view.health.aiInit)})`
                      : "AI 上下文未初始化"}
                  </span>
                ) : (
                  <HealthIconStrip health={view.health} />
                )}
              </div>
              <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
                {healthExpanded ? "收起" : "查看详情"}
                <ChevronDown
                  className={`h-3.5 w-3.5 transition-transform ${
                    healthExpanded ? "rotate-180" : ""
                  }`}
                />
              </span>
            </button>

            {healthExpanded && (
              <div
                className={`grid grid-cols-1 gap-3 border-t border-[var(--border-hairline)] p-3 ${
                  view.projectKind === "general" ? "" : "md:grid-cols-3"
                }`}
              >
            {/* Git Card (dev projects only) */}
            {view.projectKind !== "general" && (
            <div
              className={`flex flex-col justify-between rounded-xl border border-[var(--border-hairline)] border-l-[3px] bg-[var(--surface-panel)] p-4 ${
                !view.health.git.initialized
                  ? "border-l-rose-500"
                  : view.health.git.state === "dirty"
                  ? "border-l-amber-500"
                  : "border-l-emerald-500"
              }`}
            >
              <div>
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
                    <GitBranch className="h-4 w-4 text-[var(--accent)]" />
                    Git 仓库状态
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 font-mono text-[11px] font-medium ${
                      !view.health.git.initialized
                        ? "bg-rose-500/15 text-rose-600 dark:text-rose-300"
                        : view.health.git.state === "dirty"
                        ? "bg-amber-500/15 text-amber-600 dark:text-amber-300"
                        : "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300"
                    }`}
                  >
                    {!view.health.git.initialized
                      ? "未初始化"
                      : view.health.git.state === "dirty"
                      ? `${view.health.git.dirtyCount} 处未提交`
                      : "工作区干净"}
                  </span>
                </div>
                {view.health.git.initialized ? (
                  <div className="mt-2.5 space-y-1 text-xs text-[var(--text-secondary)]">
                    <div className="flex justify-between">
                      <span className="text-[var(--text-muted)]">当前分支</span>
                      <span className="font-mono font-medium text-[var(--text-primary)]">
                        {view.health.git.branch ?? "—"}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[var(--text-muted)]">远程仓库</span>
                      <span>{view.health.git.hasRemote ? "已关联" : "未关联"}</span>
                    </div>
                    {view.health.git.lastCommitSubject && (
                      <div
                        className="truncate pt-1 text-[11px] text-[var(--text-muted)]"
                        title={view.health.git.lastCommitSubject}
                      >
                        最近提交：{view.health.git.lastCommitSubject}（
                        {formatRelativeTime(view.health.git.lastCommitTs)}）
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="mt-2 text-xs text-[var(--text-muted)]">
                    当前目录尚未执行 git init，建议开启版本控制再让 AI 改代码。
                  </p>
                )}
              </div>
              {!view.health.git.initialized ? (
                <button
                  onClick={handleGitInit}
                  className="mt-3 w-full rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] py-1.5 text-xs font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
                >
                  执行 git init
                </button>
              ) : (
                <button
                  onClick={() => setActiveTab("git_workflow")}
                  className="mt-3 w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                >
                  前往 Git 提交 / 分支 / 合并 →
                </button>
              )}
            </div>
            )}

            {/* AI Init Card */}
            <div
              data-testid="detail-ai-init-card"
              className={`flex flex-col justify-between rounded-xl border border-[var(--border-hairline)] border-l-[3px] bg-[var(--surface-panel)] p-4 ${
                view.health.aiInit.initialized &&
                !view.health.aiInit.stale &&
                view.health.aiInit.bgIsolationNone
                  ? "border-l-emerald-500"
                  : view.health.aiInit.initialized ||
                    view.health.aiInit.hasClaudeDir
                  ? "border-l-amber-500"
                  : "border-l-rose-500"
              }`}
            >
              <div>
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
                    <Sparkles className="h-4 w-4 text-violet-500" />
                    AI Init 上下文
                  </span>
                  <span
                    data-testid="detail-ai-init-status"
                    className={`rounded-full px-2 py-0.5 font-mono text-[11px] font-medium ${
                      view.health.aiInit.initialized && view.health.aiInit.stale
                        ? "bg-amber-500/15 text-amber-600 dark:text-amber-300"
                        : view.health.aiInit.initialized
                        ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300"
                        : view.health.aiInit.hasClaudeDir
                        ? "bg-amber-500/15 text-amber-600 dark:text-amber-300"
                        : "bg-zinc-500/15 text-zinc-500"
                    }`}
                  >
                    {view.health.aiInit.initialized && view.health.aiInit.stale
                      ? "建议更新"
                      : view.health.aiInit.initialized
                      ? "已就绪"
                      : view.health.aiInit.hasClaudeDir
                      ? "仅 .claude/"
                      : "未初始化"}
                  </span>
                </div>
                {view.health.aiInit.initialized && view.health.aiInit.stale && (
                  <div
                    data-testid="detail-ai-init-stale-banner"
                    className="mt-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-300"
                  >
                    {view.health.aiInit.staleReason ?? "近期变动较大，建议增量刷新上下文文档"}
                  </div>
                )}
                <div className="mt-2.5 space-y-1 text-xs">
                  <div className="flex justify-between">
                    <span className="font-mono text-[var(--text-muted)]">AGENTS.md</span>
                    <span
                      className={
                        view.health.aiInit.hasAgentsMd
                          ? "text-emerald-600 dark:text-emerald-400"
                          : "text-[var(--text-muted)]"
                      }
                    >
                      {view.health.aiInit.hasAgentsMd
                        ? view.health.aiInit.agentsMdUpdatedTs
                          ? `主文档 · ${formatRelativeTime(view.health.aiInit.agentsMdUpdatedTs)}`
                          : "存在"
                        : "缺失"}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="font-mono text-[var(--text-muted)]">CLAUDE.md</span>
                    <span
                      title={
                        view.health.aiInit.claudeMdPointsToAgents
                          ? "已通过 @AGENTS.md 引用主文档，Claude Code 与其他 AI 共用同一份规范"
                          : undefined
                      }
                      className={
                        view.health.aiInit.claudeMdPointsToAgents
                          ? "text-cyan-600 dark:text-cyan-400"
                          : view.health.aiInit.hasClaudeMd
                          ? "text-emerald-600 dark:text-emerald-400"
                          : "text-[var(--text-muted)]"
                      }
                    >
                      {view.health.aiInit.claudeMdPointsToAgents
                        ? "→ @AGENTS.md"
                        : view.health.aiInit.hasClaudeMd
                        ? view.health.aiInit.claudeMdUpdatedTs ??
                          view.health.aiInit.initDocUpdatedTs
                          ? `存在 · ${formatRelativeTime(
                              (view.health.aiInit.claudeMdUpdatedTs ??
                                view.health.aiInit.initDocUpdatedTs)!
                            )}`
                          : "存在"
                        : "缺失"}
                    </span>
                  </div>
                  {(enabledAiEngines.includes("agy") ||
                    view.health.aiInit.hasGeminiMd) && (
                    <div className="flex justify-between">
                      <span className="font-mono text-[var(--text-muted)]">GEMINI.md</span>
                      <span
                        className={
                          view.health.aiInit.hasGeminiMd
                            ? "text-[var(--accent)]"
                            : "text-[var(--text-muted)]"
                        }
                      >
                        {view.health.aiInit.hasGeminiMd
                          ? view.health.aiInit.geminiMdUpdatedTs
                            ? `存在 · ${formatRelativeTime(view.health.aiInit.geminiMdUpdatedTs)}`
                            : "存在"
                          : "无"}
                      </span>
                    </div>
                  )}
                  <div className="flex justify-between">
                    <span className="font-mono text-[var(--text-muted)]">.claude/</span>
                    <span
                      className={
                        view.health.aiInit.hasClaudeDir
                          ? "text-[var(--accent)]"
                          : "text-[var(--text-muted)]"
                      }
                    >
                      {view.health.aiInit.hasClaudeDir ? "存在" : "无"}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[var(--text-muted)]">
                      bgIsolation
                    </span>
                    <span
                      title={
                        view.health.aiInit.bgIsolationSource
                          ? `来源：${view.health.aiInit.bgIsolationSource}`
                          : "未在 .claude/settings*.json 中配置"
                      }
                      className={`font-mono ${
                        view.health.aiInit.bgIsolationNone
                          ? "text-emerald-600 dark:text-emerald-400"
                          : view.health.aiInit.bgIsolation
                          ? "text-amber-600 dark:text-amber-400"
                          : "text-[var(--text-muted)]"
                      }`}
                    >
                      {view.health.aiInit.bgIsolation
                        ? `"${view.health.aiInit.bgIsolation}"${
                            view.health.aiInit.bgIsolationSource?.includes("全局")
                              ? " (全局)"
                              : ""
                          }`
                        : "未配置"}
                    </span>
                  </div>
                </div>
              </div>
              <div className="mt-3 flex flex-col gap-1.5">
                {(() => {
                  const primaryDoc = resolvePrimaryInitDocName(view.health.aiInit);
                  const effEngine = resolveEffectiveEngine(view, {
                    defaultAiEngine,
                    enabledAiEngines,
                  });
                  const effLabel = engineDisplayName(effEngine);
                  if (!view.health.aiInit.initialized) {
                    return (
                      <>
                        <button
                          type="button"
                          data-testid="detail-create-agents-init-btn"
                          onClick={handleCreateAiInit}
                          title={`使用当前默认引擎（${effLabel}）扫描仓库并生成通用的 AGENTS.md 与 @AGENTS.md 指针`}
                          className="w-full rounded-lg border border-violet-500/35 bg-violet-500/10 py-1.5 text-xs font-medium text-violet-700 hover:bg-violet-500/20 dark:text-violet-300"
                        >
                          用 {effLabel} 初始化 AGENTS.md
                        </button>
                        {enabledAiEngines.includes("claude") && (
                          <button
                            type="button"
                            onClick={handleClaudeInit}
                            className="text-right text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:underline"
                          >
                            或打开 Claude 终端手动 /init
                          </button>
                        )}
                      </>
                    );
                  }
                  if (view.health.aiInit.stale) {
                    return (
                      <>
                        <div className="flex gap-1.5">
                          <button
                            type="button"
                            data-testid="detail-refresh-init-btn"
                            onClick={handleRefreshClaudeInit}
                            title={`使用 ${effLabel} 增量刷新 ${primaryDoc}，仅更新过时结构与命令，保留手写规则`}
                            className="flex-1 rounded-lg bg-amber-600 py-1.5 text-xs font-medium text-white shadow-2xs transition hover:bg-amber-700"
                          >
                            增量更新 {primaryDoc}
                          </button>
                          <button
                            type="button"
                            data-testid="detail-mark-init-checked-btn"
                            onClick={handleMarkInitChecked}
                            title={`确认当前 ${primaryDoc} 依然准确，将当前 HEAD 记为新的同步基准`}
                            className="shrink-0 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                          >
                            确认仍有效
                          </button>
                        </div>
                        {enabledAiEngines.includes("claude") && (
                          <button
                            type="button"
                            onClick={handleClaudeInit}
                            className="text-right text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:underline"
                          >
                            或打开空白终端手动 /init
                          </button>
                        )}
                      </>
                    );
                  }
                  return (
                    <button
                      type="button"
                      data-testid="detail-refresh-init-btn"
                      onClick={handleRefreshClaudeInit}
                      title={`使用 ${effLabel} 按最新代码增量同步更新 ${primaryDoc}`}
                      className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                    >
                      增量刷新 {primaryDoc}
                    </button>
                  );
                })()}
                {view.health.aiInit.hasClaudeMd && !view.health.aiInit.hasAgentsMd && (
                  <button
                    type="button"
                    data-testid="detail-migrate-agents-btn"
                    onClick={handleMigrateToAgentsMd}
                    title="将现有 CLAUDE.md 无损迁移为 AGENTS.md，并将 CLAUDE.md 改为 @AGENTS.md 指针"
                    className="w-full rounded-lg border border-cyan-500/35 bg-cyan-500/10 py-1.5 text-xs font-medium text-cyan-700 hover:bg-cyan-500/20 dark:text-cyan-300"
                  >
                    迁移至 AGENTS.md（全 AI 通用）
                  </button>
                )}
                <div className="flex gap-1.5">
                  {!view.health.aiInit.bgIsolationNone && (
                    <button
                      onClick={handleSetBgIsolationNone}
                      className="flex-1 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] py-1.5 text-xs font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
                    >
                      写入 bgIsolation: &quot;none&quot;
                    </button>
                  )}
                  {view.health.aiInit.bgIsolation &&
                    view.health.aiInit.bgIsolationSource?.startsWith(
                      ".claude/"
                    ) && (
                      <button
                        onClick={handleRemoveBgIsolation}
                        className={`${
                          view.health.aiInit.bgIsolationNone
                            ? "w-full"
                            : "shrink-0 px-2.5"
                        } rounded-lg border border-rose-500/35 bg-rose-500/8 py-1.5 text-xs font-medium text-rose-600 hover:bg-rose-500/15 dark:text-rose-300`}
                      >
                        移除 bgIsolation
                      </button>
                    )}
                </div>
              </div>
            </div>

            {/* CodeGraph Card (dev projects only) */}
            {view.projectKind !== "general" && (
            <div
              className={`flex flex-col justify-between rounded-xl border border-[var(--border-hairline)] border-l-[3px] bg-[var(--surface-panel)] p-4 ${
                view.health.codegraph.state === "indexed" ||
                view.health.codegraph.state === "indexed_no_git"
                  ? "border-l-emerald-500"
                  : view.health.codegraph.state === "stale"
                  ? "border-l-amber-500"
                  : "border-l-rose-500"
              }`}
            >
              <div>
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
                    <Network className="h-4 w-4 text-emerald-500" />
                    CodeGraph 知识图谱
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 font-mono text-[11px] font-medium ${
                      view.health.codegraph.state === "indexed"
                        ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300"
                        : view.health.codegraph.state === "stale"
                        ? "bg-amber-500/15 text-amber-600 dark:text-amber-300"
                        : view.health.codegraph.state === "indexed_no_git"
                        ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                        : "bg-zinc-500/15 text-zinc-500"
                    }`}
                  >
                    {view.health.codegraph.state === "indexed"
                      ? "已同步"
                      : view.health.codegraph.state === "stale"
                      ? "可能滞后"
                      : view.health.codegraph.state === "indexed_no_git"
                      ? "已索引"
                      : "未建立"}
                  </span>
                </div>
                {view.health.codegraph.exists ? (
                  <div className="mt-2.5 space-y-1 text-xs text-[var(--text-secondary)]">
                    <div className="flex justify-between">
                      <span className="text-[var(--text-muted)]">最近索引</span>
                      <span>
                        {formatRelativeTime(view.health.codegraph.lastIndexedTs)}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[var(--text-muted)]">相对提交</span>
                      <span>
                        {view.health.codegraph.state === "indexed_no_git"
                          ? "无 Git 提交基准"
                          : formatLag(view.health.codegraph.lagSeconds)}
                      </span>
                    </div>
                  </div>
                ) : (
                  <p className="mt-2 text-xs text-[var(--text-muted)]">
                    尚未建立 .codegraph/ 索引，建立后 AI 可一次查询调用链与源码。
                  </p>
                )}
              </div>
              <button
                onClick={() =>
                  handleCodegraphAction(
                    view.health.codegraph.exists ? "index" : "init"
                  )
                }
                className={`mt-3 w-full rounded-lg border py-1.5 text-xs font-medium transition ${
                  view.health.codegraph.state === "stale"
                    ? "border-amber-500/40 bg-amber-500/12 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
                    : "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                }`}
              >
                {view.health.codegraph.exists
                  ? "后台重建索引 (codegraph index)"
                  : "初始化索引 (codegraph init)"}
              </button>
            </div>
            )}
              </div>
            )}
          </div>
        )}

        {/* Delivery Readiness Pipeline & Actions */}
        {!view.isMissing && view.projectKind !== "general" && (
          <Suspense fallback={null}>
            <DeliveryPanel
              view={view}
              onViewUpdated={(updated) => {
                setDetail((d) => (d ? { ...d, view: updated } : d));
                onProjectUpdated();
              }}
              onConfirm={onConfirm}
              onToast={onToast}
            />
          </Suspense>
        )}

        {/* Main 2-Column Workspace */}
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          {/* Left Primary: Focus + Change Items */}
          <div className="space-y-5 lg:col-span-7">
            {/* Current Focus */}
            <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  项目目标
                </span>
                <span className="text-[11px] text-[var(--text-muted)]">
                  失焦或按 Enter 自动保存
                </span>
              </div>
              <input
                type="text"
                value={focusDraft}
                onChange={(e) => setFocusDraft(e.target.value)}
                onBlur={saveFocus}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.currentTarget.blur();
                  }
                }}
                placeholder="写一句这个项目长期要达成的目标..."
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
              />
              <div className="mt-2 flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                <span className="shrink-0">下一步</span>
                {view.nextChange ? (
                  <>
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${PRIORITY_META[view.nextChange.priority].dotClass}`}
                    />
                    <span
                      className="truncate text-[var(--text-secondary)]"
                      title={`${PRIORITY_META[view.nextChange.priority].label}优先级 · ${STATUS_META[view.nextChange.status].label}`}
                    >
                      {view.nextChange.title}
                    </span>
                  </>
                ) : (
                  <span>暂无待改项，可在下方清单添加</span>
                )}
              </div>
            </div>

            {/* Change Items */}
            <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    待改需求清单
                  </h2>
                  <span className="rounded-full bg-[var(--surface-subtle)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-muted)]">
                    {view.openChangeCount + view.inProgressChangeCount} 未完成
                  </span>
                  {canDragReorder && openChanges.length > 1 && (
                    <span className="hidden text-[10.5px] text-[var(--text-muted)] sm:inline">
                      · 拖拽或点击置顶可决定总览「下一步」
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative">
                    <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]" />
                    <input
                      type="text"
                      data-search-input
                      data-testid="detail-change-search"
                      value={changeQuery}
                      onChange={(e) => setChangeQuery(e.target.value)}
                      placeholder="筛选需求..."
                      className="w-32 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1 pr-6 pl-6 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                    />
                    {changeQuery && (
                      <button
                        type="button"
                        onClick={() => setChangeQuery("")}
                        className="absolute top-1/2 right-1.5 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
                    {(
                      [
                        ["active", "未完成"],
                        ["all", "全部"],
                        ["done", "已关闭"],
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        onClick={() => setChangeFilter(id)}
                        className={`rounded-md px-2.5 py-1 font-medium transition ${
                          changeFilter === id
                            ? "bg-[var(--surface-panel)] text-[var(--accent)] shadow-xs"
                            : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <label
                    title="派发任务或复制 Prompt 时，自动附带最近 2 条项目进展摘要及当前未提交 Git 文件清单"
                    className={`inline-flex cursor-pointer items-center gap-1 rounded-lg border px-2 py-1 text-xs transition ${
                      includePromptContext
                        ? "border-[var(--accent-border)] bg-[var(--accent-soft)] font-medium text-[var(--accent)]"
                        : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <input
                      type="checkbox"
                      data-testid="detail-prompt-context-toggle"
                      checked={includePromptContext}
                      onChange={(e) => {
                        const next = e.target.checked;
                        setIncludePromptContext(next);
                        writeIncludePromptContextPref(next);
                      }}
                      className="rounded accent-[var(--accent-solid)]"
                    />
                    带现场
                  </label>
                  <button
                    type="button"
                    data-testid="detail-batch-toggle"
                    onClick={() => {
                      setBatchMode((prev) => {
                        if (prev) setSelectedIds(new Set());
                        return !prev;
                      });
                    }}
                    title="开启或退出批量选择（用于打包 Prompt、批量直启 Claude 或批量标为完成）"
                    className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                      batchMode
                        ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                        : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {batchMode ? "退出批量" : "批量"}
                  </button>
                </div>
              </div>

              {/* Quick Capture Bar */}
              <form
                onSubmit={handleAddChangeItem}
                className="mb-4 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-2.5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Plus className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
                  <input
                    type="text"
                    data-testid="detail-add-change-input"
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                    placeholder="快速记录需要修改的地方，回车直接添加..."
                    className="min-w-[160px] flex-1 bg-transparent text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                  />
                  <label
                    title="勾选后，新增的需求将直接排到第 1 位，作为总览页显示的「下一步」"
                    className={`inline-flex cursor-pointer items-center gap-1 rounded border px-1.5 py-1 text-[11px] transition select-none ${
                      newPinToTop
                        ? "border-[var(--accent-border)] bg-[var(--accent-soft)] font-medium text-[var(--accent)]"
                        : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <input
                      type="checkbox"
                      data-testid="detail-add-pin-next"
                      checked={newPinToTop}
                      onChange={(e) => setNewPinToTop(e.target.checked)}
                      className="rounded accent-[var(--accent-solid)]"
                    />
                    置顶
                  </label>
                  <select
                    value={newKind}
                    onChange={(e) => setNewKind(e.target.value as ChangeKind)}
                    className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-1 text-xs text-[var(--text-secondary)]"
                  >
                    {(Object.keys(KIND_META) as ChangeKind[]).map((k) => (
                      <option key={k} value={k}>
                        {KIND_META[k].label}
                      </option>
                    ))}
                  </select>
                  <select
                    value={newPriority}
                    onChange={(e) => setNewPriority(e.target.value as Priority)}
                    className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-1 text-xs text-[var(--text-secondary)]"
                  >
                    {(Object.keys(PRIORITY_META) as Priority[]).map((p) => (
                      <option key={p} value={p}>
                        {PRIORITY_META[p].label}优
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => setShowNewDesc((v) => !v)}
                    className="rounded border border-[var(--border-hairline)] px-2 py-1 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    {showNewDesc ? "收起详情" : "+ 详情"}
                  </button>
                  <button
                    type="submit"
                    data-testid="detail-add-change-submit"
                    disabled={!newTitle.trim()}
                    className="rounded-md bg-[var(--accent-solid)] px-3 py-1 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-40"
                  >
                    添加
                  </button>
                </div>

                {showNewDesc && (
                  <textarea
                    rows={3}
                    value={newDesc}
                    onChange={(e) => setNewDesc(e.target.value)}
                    placeholder="补充背景、复现步骤、报错日志或期望效果（支持 Markdown）..."
                    className="mt-2 w-full rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                  />
                )}
              </form>

              {/* Selection Action Bar (shown in batch mode) */}
              {(batchMode || selectedItems.length > 0) && (
                <div
                  data-testid="detail-batch-bar"
                  className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-2 text-xs"
                >
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-[var(--accent)]">
                      已勾选 {selectedItems.length} 条待改项
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        const allVisibleIds = visibleChanges.map((c) => c.id);
                        const allSelected =
                          allVisibleIds.length > 0 &&
                          allVisibleIds.every((id) => selectedIds.has(id));
                        setSelectedIds(
                          allSelected ? new Set() : new Set(allVisibleIds)
                        );
                      }}
                      className="text-[11px] text-[var(--accent)] underline-offset-2 hover:underline"
                    >
                      {visibleChanges.length > 0 &&
                      visibleChanges.every((c) => selectedIds.has(c.id))
                        ? "取消全选"
                        : "全选当前"}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedIds(new Set());
                        setBatchMode(false);
                      }}
                      className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      退出批量
                    </button>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {selectedItems.length > 0 && (
                      <>
                        <button
                          onClick={() => handleCopyPrompt(false)}
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--surface-panel)] px-2.5 py-1 font-medium text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                        >
                          <Copy className="h-3.5 w-3.5" />
                          复制 Prompt
                        </button>
                        <button
                          onClick={() => handleCopyPrompt(true)}
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
                        >
                          <Send className="h-3.5 w-3.5" />
                          复制并标为进行中
                        </button>
                        <button
                          data-testid="launch-claude-with-bundle"
                          onClick={handleLaunchClaudeWithPrompt}
                          title="在项目目录打开终端，直接将勾选的待改项作为初始任务发给 Claude"
                          className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-solid)] px-2.5 py-1 font-medium text-white hover:bg-[var(--accent-solid-hover)]"
                        >
                          <Play className="h-3.5 w-3.5" />
                          直启 Claude 执行
                        </button>
                        <button
                          type="button"
                          data-testid="launch-claude-bg-with-bundle"
                          disabled={bgLaunchBusy}
                          onClick={() => handleLaunchBackgroundItems(selectedItems)}
                          title={`无黑窗后台执行（claude --bg${useBgWorktree && view.health.git.initialized ? " --worktree" : ""}），悬浮球实时提醒进度`}
                          className="inline-flex items-center gap-1 rounded-md border border-violet-500/40 bg-violet-500/15 px-2.5 py-1 font-medium text-violet-700 hover:bg-violet-500/25 disabled:opacity-40 dark:text-violet-300"
                        >
                          {bgLaunchBusy ? "派发中..." : "后台派发"}
                        </button>
                        {view.health.git.initialized && (
                          <label
                            title="后台派发时创建独立 Git Worktree 分支 (-w)，允许同项目多任务并行互不覆盖"
                            className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-[var(--text-secondary)]"
                          >
                            <input
                              type="checkbox"
                              checked={useBgWorktree}
                              onChange={(e) => setUseBgWorktree(e.target.checked)}
                              className="rounded accent-violet-600"
                            />
                            -w 隔离
                          </label>
                        )}
                        <button
                          type="button"
                          data-testid="detail-batch-done"
                          onClick={handleBatchMarkDone}
                          className="inline-flex items-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-500/12 px-2.5 py-1 font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                        >
                          <Check className="h-3.5 w-3.5" />
                          批量完成
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )}

              {/* Change Item List */}
              {visibleChanges.length === 0 ? (
                <div className="py-10 text-center text-xs text-[var(--text-muted)]">
                  暂无待改项，直接在上方输入回车即可快速记下一条想法
                </div>
              ) : (
                <div className="divide-y divide-[var(--border-hairline)]">
                  {visibleChanges.map((item) => {
                    const isEditing = editingItemId === item.id && editItemDraft;
                    const checked = selectedIds.has(item.id);
                    const isUnfinished =
                      item.status === "open" || item.status === "in_progress";
                    const openIdx = isUnfinished
                      ? openChanges.findIndex((c) => c.id === item.id)
                      : -1;
                    const isNextItem = item.id === firstOpenChangeId;
                    const rowDraggable =
                      !isEditing && isUnfinished && canDragReorder && openChanges.length > 1;
                    const isDropTarget =
                      dragOverChangeId === item.id &&
                      draggingChangeId !== null &&
                      draggingChangeId !== item.id;
                    return (
                      <div
                        key={item.id}
                        data-testid={`detail-change-row-${item.id}`}
                        draggable={rowDraggable}
                        onContextMenu={(e) => {
                          if (!isEditing) changeCtxMenu.open(e, item);
                        }}
                        onDragStart={(e) => {
                          if (!rowDraggable) return;
                          setDraggingChangeId(item.id);
                          e.dataTransfer.effectAllowed = "move";
                          e.dataTransfer.setData("text/plain", item.id);
                        }}
                        onDragOver={(e) => {
                          if (!rowDraggable || !draggingChangeId || draggingChangeId === item.id) {
                            return;
                          }
                          e.preventDefault();
                          e.dataTransfer.dropEffect = "move";
                          if (dragOverChangeId !== item.id) {
                            setDragOverChangeId(item.id);
                          }
                        }}
                        onDragLeave={() => {
                          if (dragOverChangeId === item.id) {
                            setDragOverChangeId(null);
                          }
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          const fromId =
                            draggingChangeId || e.dataTransfer.getData("text/plain");
                          setDraggingChangeId(null);
                          setDragOverChangeId(null);
                          if (!rowDraggable || !fromId || fromId === item.id) return;
                          const ids = openChanges.map((c) => c.id);
                          const fromIdx = ids.indexOf(fromId);
                          const toIdx = ids.indexOf(item.id);
                          if (fromIdx < 0 || toIdx < 0) return;
                          const next = [...ids];
                          const [moved] = next.splice(fromIdx, 1);
                          next.splice(toIdx, 0, moved);
                          handleReorderOpenChanges(next);
                        }}
                        onDragEnd={() => {
                          setDraggingChangeId(null);
                          setDragOverChangeId(null);
                        }}
                        className={`py-2.5 transition first:pt-0 last:pb-0 ${
                          draggingChangeId === item.id ? "opacity-45" : ""
                        } ${
                          isDropTarget
                            ? "border-t-2 border-t-[var(--accent)] bg-[var(--accent-soft)]"
                            : ""
                        }`}
                      >
                        {isEditing ? (
                          <div className="space-y-2 rounded-lg border border-[var(--accent-border)] bg-[var(--surface-base)] p-3">
                            <input
                              value={editItemDraft.title}
                              onChange={(e) =>
                                setEditItemDraft({
                                  ...editItemDraft,
                                  title: e.target.value,
                                })
                              }
                              className="w-full rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-sm font-medium text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                            />
                            <textarea
                              rows={3}
                              value={editItemDraft.description}
                              onChange={(e) =>
                                setEditItemDraft({
                                  ...editItemDraft,
                                  description: e.target.value,
                                })
                              }
                              placeholder="详细描述..."
                              className="w-full rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                            />
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <select
                                  value={editItemDraft.kind}
                                  onChange={(e) =>
                                    setEditItemDraft({
                                      ...editItemDraft,
                                      kind: e.target.value as ChangeKind,
                                    })
                                  }
                                  className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-xs"
                                >
                                  {(Object.keys(KIND_META) as ChangeKind[]).map(
                                    (k) => (
                                      <option key={k} value={k}>
                                        {KIND_META[k].label}
                                      </option>
                                    )
                                  )}
                                </select>
                                <select
                                  value={editItemDraft.priority}
                                  onChange={(e) =>
                                    setEditItemDraft({
                                      ...editItemDraft,
                                      priority: e.target.value as Priority,
                                    })
                                  }
                                  className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-xs"
                                >
                                  {(
                                    Object.keys(PRIORITY_META) as Priority[]
                                  ).map((p) => (
                                    <option key={p} value={p}>
                                      优先级：{PRIORITY_META[p].label}
                                    </option>
                                  ))}
                                </select>
                                <select
                                  value={editItemDraft.status}
                                  onChange={(e) =>
                                    setEditItemDraft({
                                      ...editItemDraft,
                                      status: e.target.value as ChangeStatus,
                                    })
                                  }
                                  className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-xs"
                                >
                                  {(
                                    Object.keys(STATUS_META) as ChangeStatus[]
                                  ).map((st) => (
                                    <option key={st} value={st}>
                                      {STATUS_META[st].label}
                                    </option>
                                  ))}
                                </select>
                                <input
                                  value={editItemDraft.tagsStr}
                                  onChange={(e) =>
                                    setEditItemDraft({
                                      ...editItemDraft,
                                      tagsStr: e.target.value,
                                    })
                                  }
                                  placeholder="标签，逗号分隔"
                                  className="w-32 rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-xs"
                                />
                              </div>
                              <div className="flex items-center gap-1.5">
                                <button
                                  onClick={() => {
                                    setEditingItemId(null);
                                    setEditItemDraft(null);
                                  }}
                                  className="rounded px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                                >
                                  取消
                                </button>
                                <button
                                  onClick={saveEditItem}
                                  className="rounded bg-[var(--accent-solid)] px-3 py-1 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)]"
                                >
                                  保存
                                </button>
                              </div>
                            </div>
                          </div>
                        ) : (
                          <div className="group flex items-start gap-2">
                            {isUnfinished && openChanges.length > 1 ? (
                              <span
                                data-testid={`change-drag-${item.id}`}
                                title={
                                  canDragReorder
                                    ? "拖拽调整顺序（第 1 条即为总览页显示的「下一步」）"
                                    : "清空筛选关键词后可拖拽排序"
                                }
                                className={`mt-1 shrink-0 ${
                                  canDragReorder
                                    ? "cursor-grab text-[var(--text-muted)]/60 hover:text-[var(--text-primary)] active:cursor-grabbing"
                                    : "cursor-not-allowed text-[var(--text-muted)]/25"
                                }`}
                              >
                                <GripVertical className="h-3.5 w-3.5" />
                              </span>
                            ) : null}
                            {batchMode ? (
                              <input
                                type="checkbox"
                                data-testid={`detail-batch-checkbox-${item.id}`}
                                checked={checked}
                                onChange={() => toggleSelect(item.id)}
                                title="勾选以批量操作"
                                className="mt-1 rounded border-[var(--border-hairline)] accent-[var(--accent-solid)]"
                              />
                            ) : (
                              <button
                                type="button"
                                data-testid={`detail-complete-change-${item.id}`}
                                onClick={() => handleToggleCompleteChange(item)}
                                title={
                                  item.status === "done" || item.status === "dropped"
                                    ? "点击重新打开为待处理"
                                    : "勾选标为已完成（5 秒内可撤销）"
                                }
                                className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors ${
                                  item.status === "done"
                                    ? "border-emerald-500 bg-emerald-500 text-white hover:bg-emerald-600"
                                    : item.status === "dropped"
                                    ? "border-[var(--border-strong)] bg-[var(--surface-subtle)] text-[var(--text-muted)] hover:border-[var(--accent)]"
                                    : "border-[var(--border-strong)]/80 text-transparent hover:border-emerald-500 hover:bg-emerald-500/15 hover:text-emerald-600 dark:hover:text-emerald-400"
                                }`}
                              >
                                <Check className="h-2.5 w-2.5" />
                              </button>
                            )}
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                {isNextItem && (
                                  <span
                                    data-testid={`detail-next-badge-${item.id}`}
                                    title="此项正显示在「项目总览」与「今日聚焦」的下一步列中"
                                    className="inline-flex items-center rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--accent)]"
                                  >
                                    下一步
                                  </span>
                                )}
                                <button
                                  onClick={() => cycleStatus(item)}
                                  title={
                                    item.status === "open"
                                      ? "点击切换为「进行中」"
                                      : item.status === "in_progress"
                                      ? "点击切回「待处理」"
                                      : "点击重新打开为「待处理」"
                                  }
                                  className="cursor-pointer"
                                >
                                  <ChangeStatusBadge status={item.status} />
                                </button>
                                <KindBadge kind={item.kind} />
                                <PriorityBadge priority={item.priority} />
                                <span
                                  className={`text-sm font-medium ${
                                    item.status === "done" ||
                                    item.status === "dropped"
                                      ? "text-[var(--text-muted)] line-through"
                                      : "text-[var(--text-primary)]"
                                  }`}
                                >
                                  {item.title}
                                </span>
                                {item.tags.map((t) => (
                                  <span
                                    key={t}
                                    className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]"
                                  >
                                    #{t}
                                  </span>
                                ))}
                              </div>
                              {item.description && (
                                <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-[var(--text-secondary)]">
                                  {item.description}
                                </p>
                              )}
                              <div className="mt-1 text-[10px] text-[var(--text-muted)]">
                                更新于 {formatRelativeTime(item.updatedAt)}
                                {item.completedAt
                                  ? ` · 完成于 ${formatDateTime(item.completedAt)}`
                                  : ""}
                              </div>
                            </div>

                            <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition group-hover:opacity-100 focus-within:opacity-100">
                              {!isNextItem && (
                                <button
                                  type="button"
                                  data-testid={`promote-next-${item.id}`}
                                  onClick={() => handlePromoteToNext(item)}
                                  title="置顶为总览页显示的「下一步」"
                                  className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
                                >
                                  <ArrowUpToLine className="h-3.5 w-3.5" />
                                </button>
                              )}
                              {isUnfinished && canDragReorder && openIdx > 0 && (
                                <button
                                  type="button"
                                  data-testid={`move-up-${item.id}`}
                                  onClick={() => handleMoveChange(item.id, -1)}
                                  title="上移一位"
                                  className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                                >
                                  <ArrowUp className="h-3.5 w-3.5" />
                                </button>
                              )}
                              {isUnfinished &&
                                canDragReorder &&
                                openIdx >= 0 &&
                                openIdx < openChanges.length - 1 && (
                                  <button
                                    type="button"
                                    data-testid={`move-down-${item.id}`}
                                    onClick={() => handleMoveChange(item.id, 1)}
                                    title="下移一位"
                                    className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                                  >
                                    <ArrowDown className="h-3.5 w-3.5" />
                                  </button>
                                )}
                              {isUnfinished && !view.isMissing && (
                                <>
                                  <button
                                    type="button"
                                    data-testid={`quick-claude-bg-${item.id}`}
                                    disabled={bgLaunchBusy}
                                    onClick={() => handleLaunchBackgroundItems([item])}
                                    title={`后台静默派发（claude --bg${useBgWorktree && view.health.git.initialized ? " --worktree" : ""}）`}
                                    className="rounded px-1.5 py-0.5 text-[10.5px] font-medium text-violet-600 hover:bg-violet-500/12 disabled:opacity-40 dark:text-violet-300"
                                  >
                                    后台
                                  </button>
                                  <button
                                    type="button"
                                    data-testid={`quick-claude-${item.id}`}
                                    onClick={() => handleQuickLaunchSingleClaude(item)}
                                    title="直接带上此条需求启动 Claude 终端执行"
                                    className="rounded p-1 text-[var(--text-muted)] hover:bg-emerald-500/12 hover:text-emerald-600 dark:hover:text-emerald-400"
                                  >
                                    <Play className="h-3.5 w-3.5" />
                                  </button>
                                </>
                              )}
                              <button
                                type="button"
                                onClick={() => startEditItem(item)}
                                title="编辑"
                                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                              >
                                <Edit3 className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                data-testid={`delete-change-${item.id}`}
                                onClick={() => handleDeleteChangeItem(item)}
                                title="删除（5 秒内可撤销）"
                                className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Right Secondary: Progress Log + Planning Artifacts */}
          <div className="space-y-5 lg:col-span-5">
            {/* Progress Log */}
            <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                  进度日志
                </h2>
                <span className="font-mono text-[11px] text-[var(--text-muted)]">
                  {progressEntries.length} 条
                </span>
              </div>

              <div className="mb-4 space-y-2">
                <textarea
                  rows={2}
                  value={progressInput}
                  onChange={(e) => setProgressInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                      handleAddProgress();
                    }
                  }}
                  placeholder="记录今日进展、里程碑或踩坑上下文（Ctrl + Enter 提交）..."
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-2.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                />
                <div className="flex justify-end">
                  <button
                    onClick={handleAddProgress}
                    disabled={!progressInput.trim()}
                    className="rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-40"
                  >
                    记一条进度
                  </button>
                </div>
              </div>

              {progressEntries.length === 0 ? (
                <div className="py-6 text-center text-xs text-[var(--text-muted)]">
                  还没有进度日志
                </div>
              ) : (
                <div className="max-h-96 space-y-3 overflow-y-auto pr-1">
                  {progressEntries.map((entry) => {
                    const isEditing = editingProgressId === entry.id;
                    return (
                      <div
                        key={entry.id}
                        className="group relative border-l-2 border-[var(--accent-border)] pl-3"
                      >
                        <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
                          <span className="font-mono">
                            {formatDateTime(entry.createdAt)}
                          </span>
                          <div className="flex items-center gap-1 opacity-0 transition group-hover:opacity-100">
                            <button
                              onClick={() => {
                                setEditingProgressId(entry.id);
                                setEditingProgressDraft(entry.content);
                              }}
                              className="rounded p-0.5 hover:text-[var(--text-primary)]"
                            >
                              <Edit3 className="h-3 w-3" />
                            </button>
                            <button
                              onClick={() =>
                                onConfirm({
                                  title: "删除进度日志",
                                  description: `确定要删除这条进度日志吗？\n\n${entry.content.slice(0, 100)}`,
                                  confirmLabel: "删除",
                                  danger: true,
                                  onConfirm: async () => {
                                    await api.deleteProgressEntry(entry.id);
                                    await loadDetail(true);
                                    onProjectUpdated();
                                    onToast("已删除进度日志", "info");
                                  },
                                })
                              }
                              title="删除进度日志"
                              className="rounded p-0.5 hover:text-rose-500"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                        {isEditing ? (
                          <div className="mt-1 space-y-1.5">
                            <textarea
                              rows={3}
                              value={editingProgressDraft}
                              onChange={(e) =>
                                setEditingProgressDraft(e.target.value)
                              }
                              className="w-full rounded border border-[var(--accent)] bg-[var(--surface-base)] p-2 text-xs text-[var(--text-primary)] focus:outline-none"
                            />
                            <div className="flex justify-end gap-1.5">
                              <button
                                onClick={() => setEditingProgressId(null)}
                                className="rounded px-2 py-0.5 text-xs text-[var(--text-muted)]"
                              >
                                取消
                              </button>
                              <button
                                onClick={async () => {
                                  await api.updateProgressEntry(
                                    entry.id,
                                    editingProgressDraft
                                  );
                                  setEditingProgressId(null);
                                  await loadDetail(true);
                                }}
                                className="rounded bg-[var(--accent-solid)] px-2.5 py-0.5 text-xs text-white"
                              >
                                保存
                              </button>
                            </div>
                          </div>
                        ) : (
                          <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-[var(--text-primary)]">
                            {entry.content}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Quick Runbook Commands */}
            {!view.isMissing && (
              <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
                <div className="mb-3 flex items-center justify-between">
                  <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                    <Terminal className="h-4 w-4 text-[var(--accent)]" />
                    常用命令速查 (Runbook)
                  </h2>
                  <button
                    onClick={() => setShowAddCmd((v) => !v)}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  >
                    <Plus className="h-3 w-3" />
                    添加命令
                  </button>
                </div>

                {showAddCmd && (
                  <form
                    onSubmit={handleAddCustomCommand}
                    className="mb-3 space-y-2 rounded-lg border border-[var(--accent-border)] bg-[var(--surface-base)] p-2.5 text-xs"
                  >
                    <input
                      value={cmdLabel}
                      onChange={(e) => setCmdLabel(e.target.value)}
                      placeholder="说明（如：本地启动服务）"
                      className="w-full rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 focus:border-[var(--accent)] focus:outline-none"
                    />
                    <input
                      required
                      value={cmdText}
                      onChange={(e) => setCmdText(e.target.value)}
                      placeholder="命令（如：pnpm dev 或 uv run python main.py）"
                      className="w-full rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 font-mono focus:border-[var(--accent)] focus:outline-none"
                    />
                    <div className="flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setShowAddCmd(false)}
                        className="rounded px-2 py-0.5 text-[var(--text-muted)]"
                      >
                        取消
                      </button>
                      <button
                        type="submit"
                        className="rounded bg-[var(--accent-solid)] px-2.5 py-0.5 font-medium text-white hover:bg-[var(--accent-solid-hover)]"
                      >
                        保存
                      </button>
                    </div>
                  </form>
                )}

                {view.customCommands.length === 0 &&
                detail.detectedCommands.length === 0 ? (
                  <p className="py-3 text-center text-xs text-[var(--text-muted)]">
                    未检测到脚本命令，点右上角「添加命令」可记住启动/打包命令
                  </p>
                ) : (
                  <div className="max-h-60 space-y-1.5 overflow-y-auto pr-1">
                    {[...view.customCommands, ...detail.detectedCommands].map(
                      (cmd) => (
                        <div
                          key={cmd.id}
                          className="group flex items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate font-medium text-[var(--text-primary)]">
                                {cmd.label}
                              </span>
                              {cmd.source === "detected" && (
                                <span className="shrink-0 rounded bg-[var(--surface-subtle)] px-1 py-0.5 text-[9px] text-[var(--text-muted)]">
                                  自动识别
                                </span>
                              )}
                            </div>
                            <div
                              className="truncate font-mono text-[11px] text-[var(--text-muted)]"
                              title={cmd.command}
                            >
                              {cmd.command}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-0.5">
                            <button
                              onClick={async () => {
                                await copyTextToClipboard(cmd.command);
                                onToast(`已复制命令：${cmd.command}`, "success");
                              }}
                              title="复制命令"
                              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                            >
                              <Copy className="h-3.5 w-3.5" />
                            </button>
                            <button
                              onClick={() =>
                                api
                                  .runCommandInTerminal(view.id, cmd.command)
                                  .then(() =>
                                    onToast(
                                      `已在终端运行：${cmd.command}`,
                                      "success"
                                    )
                                  )
                                  .catch((e) => onToast(String(e), "error"))
                              }
                              title="在终端中执行该命令"
                              className="rounded p-1 text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                            >
                              <Play className="h-3.5 w-3.5" />
                            </button>
                            {cmd.source === "custom" && (
                              <button
                                onClick={() =>
                                  handleDeleteCustomCommand(cmd.id)
                                }
                                title="删除自定义命令"
                                className="rounded p-1 text-[var(--text-muted)] opacity-0 transition group-hover:opacity-100 hover:bg-rose-500/10 hover:text-rose-500"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        </div>
                      )
                    )}
                  </div>
                )}
              </div>
            )}

            {!view.isMissing && (
              <CompanionCliCard
                view={view}
                defaultAiEngine={defaultAiEngine}
                enabledAiEngines={enabledAiEngines}
                onViewUpdated={(updated) => {
                  setDetail((d) => (d ? { ...d, view: updated } : d));
                  onProjectUpdated();
                }}
                onToast={onToast}
              />
            )}
          </div>
        </div>
          </>
        )}
      </div>

      {changeCtxMenu.state && (() => {
        const item = changeCtxMenu.state.data;
        const resolvePrompt = () =>
          buildEnrichedPromptBundle(view, [item], {
            includeContext: includePromptContext,
            prefetchedProgress: progressEntries,
          });
        const isUnfinished = item.status === "open" || item.status === "in_progress";
        const isNextItem = item.id === firstOpenChangeId;
        const statusOrder: ChangeStatus[] = ["open", "in_progress", "done", "dropped"];

        const dispatchToEngine = async (engine: AiEngine, background = false) => {
          try {
            const prompt = await resolvePrompt();
            if (background) {
              const out = await launchEngineBackground(
                engine,
                view.path,
                prompt,
                false,
                item.title,
                view.health.git.branch || "HEAD"
              );
              await api.batchMarkInProgress([item.id]);
              await loadDetail(true);
              onProjectUpdated();
              onToast(
                `已通过 ${engineDisplayName(engine)} 后台派发「${item.title}」· ${out.split(/\r?\n/)[0]}`,
                "success"
              );
            } else {
              await launchEngineWithPrompt(
                engine,
                view.path,
                prompt,
                item.title
              );
              await api.batchMarkInProgress([item.id]);
              await loadDetail(true);
              onProjectUpdated();
              onToast(`已启动 ${engineDisplayName(engine)} 执行「${item.title}」`, "success");
            }
          } catch (err) {
            onToast(`派发失败: ${String(err)}`, "error");
          }
        };

        const menuItems: ContextMenuEntry[] = [
          {
            type: "header",
            label: item.title,
            badge: STATUS_META[item.status].label,
          },
          { type: "separator" },
        ];

        if (isUnfinished && !view.isMissing) {
          const dispatchEntries: ContextMenuEntry[] = [];
          if (enabledAiEngines.includes("claude")) {
            dispatchEntries.push(
              {
                type: "item",
                id: "detail-dispatch-claude",
                label: "派发给 Claude Code 终端",
                icon: <Play className="h-3.5 w-3.5" />,
                tone: "accent",
                onSelect: () => void dispatchToEngine("claude", false),
              },
              {
                type: "item",
                id: "detail-dispatch-claude-bg",
                label: "Claude 后台静默执行 (--bg)",
                icon: <Send className="h-3.5 w-3.5" />,
                onSelect: () => void dispatchToEngine("claude", true),
              }
            );
          }
          if (enabledAiEngines.includes("agy")) {
            dispatchEntries.push({
              type: "item",
              id: "detail-dispatch-agy",
              label: "派发给反重力 AGY",
              icon: <Sparkles className="h-3.5 w-3.5" />,
              tone: "indigo",
              onSelect: () => void dispatchToEngine("agy", false),
            });
          }
          if (enabledAiEngines.includes("t3")) {
            dispatchEntries.push({
              type: "item",
              id: "detail-dispatch-t3",
              label: "在 T3 Code 新建线程执行",
              icon: <Sparkles className="h-3.5 w-3.5" />,
              onSelect: () => void dispatchToEngine("t3", true),
            });
          }
          if (enabledAiEngines.includes("codex")) {
            dispatchEntries.push(
              {
                type: "item",
                id: "detail-dispatch-codex",
                label: "派发给 Codex CLI",
                icon: <Terminal className="h-3.5 w-3.5" />,
                tone: "warning",
                onSelect: () => void dispatchToEngine("codex", false),
              },
              {
                type: "item",
                id: "detail-dispatch-codex-bg",
                label: "Codex 后台静默执行 (exec)",
                icon: <Send className="h-3.5 w-3.5" />,
                onSelect: () => void dispatchToEngine("codex", true),
              }
            );
          }
          if (dispatchEntries.length > 0) {
            menuItems.push({
              type: "submenu",
              id: "detail-dispatch-ai",
              label: "派发给 AI 执行",
              icon: <Sparkles className="h-3.5 w-3.5" />,
              tone: "accent",
              items: dispatchEntries,
            });
          }
        }

        menuItems.push(
          {
            type: "submenu",
            id: "detail-change-status",
            label: "更改状态",
            icon: <Layers className="h-3.5 w-3.5" />,
            badge: STATUS_META[item.status].label,
            items: statusOrder.map((st) => ({
              type: "item" as const,
              id: `detail-st-${st}`,
              label: STATUS_META[st].label,
              checked: item.status === st,
              onSelect: async () => {
                if (st === item.status) return;
                const prevStatus = item.status;
                try {
                  await api.updateChangeItem({ id: item.id, status: st });
                  await loadDetail(true);
                  onProjectUpdated();
                  onToast(
                    `已将「${item.title}」设为 ${STATUS_META[st].label}`,
                    "success",
                    {
                      label: "撤销",
                      onClick: async () => {
                        await api.updateChangeItem({ id: item.id, status: prevStatus });
                        await loadDetail(true);
                        onProjectUpdated();
                      },
                    }
                  );
                } catch (err) {
                  onToast(`更新状态失败: ${String(err)}`, "error");
                }
              },
            })),
          },
          {
            type: "submenu",
            id: "detail-change-priority",
            label: "设置优先级",
            icon: <Flag className="h-3.5 w-3.5" />,
            badge: PRIORITY_META[item.priority].label,
            items: PRIORITY_ORDER.map((pr) => ({
              type: "item" as const,
              id: `detail-pr-${pr}`,
              label: `${PRIORITY_META[pr].label}优先级`,
              checked: item.priority === pr,
              onSelect: async () => {
                if (pr === item.priority) return;
                const prevPriority = item.priority;
                try {
                  await api.updateChangeItem({ id: item.id, priority: pr });
                  await loadDetail(true);
                  onProjectUpdated();
                  onToast(
                    `已将「${item.title}」设为${PRIORITY_META[pr].label}优先级`,
                    "success",
                    {
                      label: "撤销",
                      onClick: async () => {
                        await api.updateChangeItem({ id: item.id, priority: prevPriority });
                        await loadDetail(true);
                        onProjectUpdated();
                      },
                    }
                  );
                } catch (err) {
                  onToast(`更新优先级失败: ${String(err)}`, "error");
                }
              },
            })),
          }
        );

        if (isUnfinished && !isNextItem) {
          menuItems.push({
            type: "item",
            id: "detail-promote-next",
            label: "置顶为项目「下一步」",
            icon: <ArrowUpToLine className="h-3.5 w-3.5" />,
            onSelect: async () => {
              try {
                await api.promoteChangeItemToNext(item.id);
                await loadDetail(true);
                onProjectUpdated();
                onToast(`已将「${item.title}」设为下一步`, "success");
              } catch (err) {
                onToast(`设为下一步失败: ${String(err)}`, "error");
              }
            },
          });
        }

        menuItems.push(
          { type: "separator" },
          {
            type: "item",
            id: "detail-copy-prompt",
            label: "复制任务 Prompt 包",
            icon: <Copy className="h-3.5 w-3.5" />,
            onSelect: () => {
              resolvePrompt()
                .then((p) => copyTextToClipboard(p))
                .then(() => onToast("已复制任务 Prompt 包", "success"))
                .catch((err) => onToast(String(err), "error"));
            },
          },
          {
            type: "item",
            id: "detail-edit-change",
            label: "编辑待改项",
            icon: <Edit3 className="h-3.5 w-3.5" />,
            onSelect: () => {
              setEditingItemId(item.id);
              setEditItemDraft({
                title: item.title,
                description: item.description,
                kind: item.kind,
                priority: item.priority,
                status: item.status,
                tagsStr: item.tags.join(", "),
              });
            },
          },
          { type: "separator" },
          {
            type: "item",
            id: "detail-delete-change",
            label: "删除待改项",
            icon: <Trash2 className="h-3.5 w-3.5" />,
            tone: "danger",
            onSelect: () => void handleDeleteChangeItem(item),
          }
        );

        return (
          <ContextMenu
            x={changeCtxMenu.state.x}
            y={changeCtxMenu.state.y}
            items={menuItems}
            onClose={changeCtxMenu.close}
          />
        );
      })()}
    </div>
  );
}
