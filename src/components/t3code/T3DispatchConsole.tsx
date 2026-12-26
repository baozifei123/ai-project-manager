import { listen } from "@tauri-apps/api/event";
import {
  AlertTriangle,
  Archive,
  Bookmark,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  FolderPlus,
  GitBranch,
  Layers,
  Loader2,
  MessageSquare,
  Pin,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  Square,
  Trash2,
  User,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api";
import { getCachedT3Overview, setCachedT3Overview } from "../../lib/pageCache";
import { formatRelativeTime } from "../../lib/promptBundle";
import {
  classifyT3ContextStatus,
  DEFAULT_T3_CONTEXT_THRESHOLDS,
  formatContextTokensCompact,
  providerDisplayLabel,
  resolveT3ContextThresholds,
} from "../../lib/t3codeUtils";
import {
  buildT3DispatchTree,
  deleteDispatchGroup,
  deleteLaunchPreset,
  formatElapsedDuration,
  resolveDispatchControlTarget,
  toggleThreadInDispatchGroup,
  upsertDispatchGroup,
  upsertLaunchPreset,
  type DispatchNodeBucket,
  type DispatchRootNode,
  type DispatchSubagentNode,
} from "../../lib/t3Dispatch";
import type {
  AppSettings,
  T3DispatchGroup,
  T3DispatchState,
  T3LaunchPreset,
  T3Overview,
  T3ThreadEntry,
  T3ThreadPreview,
} from "../../types";

export interface T3DispatchConsoleProps {
  settings: AppSettings | null;
  focusThreadId?: string | null;
  onFocusHandled?: () => void;
  standalone?: boolean;
  onPopOutWindow?: (focusThreadId?: string | null) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

const SECTION_META: Record<
  DispatchNodeBucket,
  { label: string; dotCls: string; badgeCls: string }
> = {
  attention: {
    label: "待介入 / 异常",
    dotCls: "bg-[var(--tone-danger)] animate-pulse",
    badgeCls:
      "bg-[var(--tone-danger-soft)] text-[var(--tone-danger)] border-[var(--tone-danger-border)]",
  },
  running: {
    label: "运行中",
    dotCls: "bg-[var(--tone-ok)] animate-pulse",
    badgeCls:
      "bg-[var(--tone-ok-soft)] text-[var(--tone-ok)] border-[var(--tone-ok-border)]",
  },
  recent_done: {
    label: "刚完成 · 24h 待验收",
    dotCls: "bg-[var(--accent)]",
    badgeCls:
      "bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]",
  },
  idle: {
    label: "空闲会话",
    dotCls: "bg-[var(--text-muted)]/60",
    badgeCls:
      "bg-[var(--surface-subtle)] text-[var(--text-muted)] border-[var(--border-hairline)]",
  },
  closed: {
    label: "已收口 / 归档",
    dotCls: "bg-violet-400/70",
    badgeCls:
      "bg-violet-500/10 text-violet-600 dark:text-violet-300 border-violet-500/25",
  },
};

function makeLocalId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function T3DispatchConsole({
  settings,
  focusThreadId,
  onFocusHandled,
  standalone = false,
  onPopOutWindow,
  onToast,
}: T3DispatchConsoleProps) {
  const homeOverride = settings?.t3codeHomePath?.trim() || null;
  const contextConfig = useMemo(
    () =>
      settings ? resolveT3ContextThresholds(settings) : DEFAULT_T3_CONTEXT_THRESHOLDS,
    [settings]
  );

  const [overview, setOverview] = useState<T3Overview | null>(() =>
    getCachedT3Overview(homeOverride)
  );
  const [loading, setLoading] = useState(() => !getCachedT3Overview(homeOverride));
  const [refreshing, setRefreshing] = useState(false);

  const [dispatchState, setDispatchState] = useState<T3DispatchState>({
    groups: [],
    presets: [],
  });

  // Filters & view state
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [bucketFilter, setBucketFilter] = useState<DispatchNodeBucket | "all">("all");
  const [query, setQuery] = useState("");
  const [includeClosed, setIncludeClosed] = useState(false);
  const [idleCollapsed, setIdleCollapsed] = useState(true);
  const [closedCollapsed, setClosedCollapsed] = useState(true);
  const [collapsedParents, setCollapsedParents] = useState<Set<string>>(new Set());

  // Selected thread & live preview
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [preview, setPreview] = useState<T3ThreadPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  // Action busy & composer
  const [actionBusy, setActionBusy] = useState(false);
  const [composerText, setComposerText] = useState("");
  const [groupMenuOpen, setGroupMenuOpen] = useState(false);

  // Modals: launch/preset, group editor, group broadcast
  const [launchModalOpen, setLaunchModalOpen] = useState(false);
  const [launchProjectIds, setLaunchProjectIds] = useState<string[]>([]);
  const [launchTitle, setLaunchTitle] = useState("");
  const [launchPrompt, setLaunchPrompt] = useState("");
  const [launchModelKey, setLaunchModelKey] = useState("");
  const [launchWorktreeBase, setLaunchWorktreeBase] = useState("");
  const [launchBranchPrefix, setLaunchBranchPrefix] = useState("");
  const [presetNameDraft, setPresetNameDraft] = useState("");

  const [groupModalOpen, setGroupModalOpen] = useState(false);
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [groupNameDraft, setGroupNameDraft] = useState("");
  const [groupNoteDraft, setGroupNoteDraft] = useState("");
  const [groupThreadSelection, setGroupThreadSelection] = useState<Set<string>>(
    new Set()
  );

  const [broadcastModalOpen, setBroadcastModalOpen] = useState(false);
  const [broadcastText, setBroadcastText] = useState("");

  // Live 1s clock only when there are running threads/subagents
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const previewSeqRef = useRef(0);

  const loadOverview = useCallback(
    async (silent = false) => {
      if (!silent) {
        if (!getCachedT3Overview(homeOverride)) setLoading(true);
        else setRefreshing(true);
      }
      try {
        const res = await api.getT3Overview(homeOverride);
        setOverview(res);
        setCachedT3Overview(homeOverride, res);
      } catch (err) {
        if (!silent) onToast(`加载 T3 会话失败：${String(err)}`, "error");
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [homeOverride, onToast]
  );

  const loadDispatchState = useCallback(async () => {
    try {
      const state = await api.getT3DispatchState();
      setDispatchState(state);
    } catch {
      // Keep default empty state
    }
  }, []);

  const persistDispatchState = useCallback(
    async (next: T3DispatchState, okMsg?: string) => {
      setDispatchState(next);
      try {
        const saved = await api.saveT3DispatchState(next);
        setDispatchState(saved);
        if (okMsg) onToast(okMsg, "success");
      } catch (err) {
        onToast(`保存调度配置失败：${String(err)}`, "error");
      }
    },
    [onToast]
  );

  useEffect(() => {
    void loadOverview(false);
    void loadDispatchState();
  }, [loadOverview, loadDispatchState]);

  // Auto-refresh on T3 statev2.sqlite change + cross-window dispatch state sync
  useEffect(() => {
    let timer: number | null = null;
    const unlistenState = listen("t3-state-changed", () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void loadOverview(true);
      }, 360);
    });
    const unlistenDispatch = listen<T3DispatchState>(
      "t3-dispatch-state-changed",
      (ev) => {
        if (ev.payload) setDispatchState(ev.payload);
      }
    );
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      unlistenState.then((fn) => fn()).catch(() => {});
      unlistenDispatch.then((fn) => fn()).catch(() => {});
    };
  }, [loadOverview]);

  const activeGroup = useMemo(
    () => dispatchState.groups.find((g) => g.id === activeGroupId) ?? null,
    [dispatchState.groups, activeGroupId]
  );

  const activeGroupSet = useMemo(
    () => (activeGroup ? new Set(activeGroup.threadIds) : null),
    [activeGroup]
  );

  const tree = useMemo(
    () =>
      buildT3DispatchTree(overview?.threads ?? [], nowMs, {
        projectId: projectFilter,
        query,
        groupThreadIds: activeGroupSet,
        includeClosed,
      }),
    [overview?.threads, nowMs, projectFilter, query, activeGroupSet, includeClosed]
  );

  const hasLiveWork =
    tree.summary.runningCount > 0 || tree.summary.activeSubagentCount > 0;

  // Tick elapsed timer every 1s ONLY while live work exists (zero idle polling)
  useEffect(() => {
    if (!hasLiveWork) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasLiveWork]);

  // Apply external focus request (e.g. clicking subagent badge in floating ball)
  useEffect(() => {
    if (!focusThreadId || !overview) return;
    const target = tree.threadMap.get(focusThreadId);
    if (target) {
      if (target.isArchived || target.isSettled) {
        setIncludeClosed(true);
        setClosedCollapsed(false);
      }
      if (target.parentThreadId) {
        setCollapsedParents((prev) => {
          const next = new Set(prev);
          next.delete(target.parentThreadId!);
          return next;
        });
      } else {
        setCollapsedParents((prev) => {
          const next = new Set(prev);
          next.delete(target.threadId);
          return next;
        });
      }
      setSelectedThreadId(target.threadId);
      setActiveGroupId(null);
      setBucketFilter("all");
      setProjectFilter("all");
      onFocusHandled?.();
    }
  }, [focusThreadId, overview, tree.threadMap, onFocusHandled]);

  // Default select highest-priority thread when none is selected
  useEffect(() => {
    if (selectedThreadId && tree.threadMap.has(selectedThreadId)) return;
    const first =
      tree.sections.attention[0] ??
      tree.sections.running[0] ??
      tree.sections.recent_done[0] ??
      tree.roots[0] ??
      null;
    if (first) {
      setSelectedThreadId(first.thread.threadId);
    }
  }, [selectedThreadId, tree]);

  const selectedThread = useMemo(
    () => (selectedThreadId ? tree.threadMap.get(selectedThreadId) ?? null : null),
    [selectedThreadId, tree.threadMap]
  );

  const controlTarget = useMemo(
    () =>
      selectedThread
        ? resolveDispatchControlTarget(selectedThread, tree.threadMap)
        : null,
    [selectedThread, tree.threadMap]
  );

  const selectedParent = useMemo(() => {
    if (!selectedThread?.parentThreadId) return null;
    return tree.threadMap.get(selectedThread.parentThreadId) ?? null;
  }, [selectedThread, tree.threadMap]);

  const loadSelectedPreview = useCallback(
    async (thread: T3ThreadEntry | null, silent = false) => {
      if (!thread) {
        setPreview(null);
        setPreviewError(null);
        return;
      }
      const target = resolveDispatchControlTarget(thread, tree.threadMap);
      if (!target.canDirectPreview) {
        setPreview(null);
        setPreviewError(null);
        setPreviewLoading(false);
        return;
      }
      const seq = ++previewSeqRef.current;
      if (!silent) setPreviewLoading(true);
      setPreviewError(null);
      try {
        const res = await api.getT3ThreadPreview(
          thread.threadId,
          homeOverride,
          20
        );
        if (seq === previewSeqRef.current) {
          setPreview(res);
        }
      } catch (err) {
        if (seq === previewSeqRef.current) {
          setPreviewError(String(err));
        }
      } finally {
        if (seq === previewSeqRef.current) {
          setPreviewLoading(false);
        }
      }
    },
    [homeOverride, tree.threadMap]
  );

  useEffect(() => {
    void loadSelectedPreview(selectedThread, false);
  }, [selectedThread?.threadId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Silently refresh preview whenever selected thread updates
  useEffect(() => {
    if (!selectedThread) return;
    void loadSelectedPreview(selectedThread, true);
  }, [selectedThread?.updatedAt, selectedThread?.itemCount, selectedThread?.latestRunStatus]); // eslint-disable-line react-hooks/exhaustive-deps

  // Pre-fill parent redirect hint only when user switches to a read-only native subagent with empty composer
  useEffect(() => {
    if (!controlTarget) return;
    if (controlTarget.redirectedToParent && controlTarget.prefillPrefix) {
      setComposerText((cur) => {
        const trimmed = cur.trim();
        if (!trimmed || trimmed.startsWith("关于子智能体「")) {
          return controlTarget.prefillPrefix;
        }
        return cur;
      });
    } else {
      setComposerText((cur) =>
        cur.trim().startsWith("关于子智能体「") && cur.trim().endsWith("：")
          ? ""
          : cur
      );
    }
  }, [controlTarget?.targetThreadId, controlTarget?.prefillPrefix, controlTarget?.redirectedToParent]);

  const handleSendMessage = async () => {
    if (!controlTarget || !controlTarget.canSendMessage) return;
    const msg = composerText.trim();
    if (!msg) return;
    setActionBusy(true);
    try {
      const report = await api.runT3ThreadBatch({
        homeOverride,
        threadIds: [controlTarget.targetThreadId],
        action: "send_message",
        skipRunning: false,
        skipPinned: false,
        dryRun: false,
        textArg: msg,
      });
      if (report.succeeded > 0) {
        setComposerText(
          controlTarget.redirectedToParent ? controlTarget.prefillPrefix : ""
        );
        onToast(
          controlTarget.redirectedToParent
            ? `已转向父主会话「${controlTarget.targetTitle}」发送指令`
            : `指令已发送至「${controlTarget.targetTitle}」`,
          "success"
        );
        window.setTimeout(() => {
          void loadOverview(true);
          void loadSelectedPreview(selectedThread, true);
        }, 450);
      } else {
        const reason = report.items[0]?.detail || report.summary;
        onToast(`发送失败：${reason}`, "error");
      }
    } catch (err) {
      onToast(`发送指令出错：${String(err)}`, "error");
    } finally {
      setActionBusy(false);
    }
  };

  const handleInterrupt = async (thread: T3ThreadEntry) => {
    const target = resolveDispatchControlTarget(thread, tree.threadMap);
    if (!target.canInterrupt) return;
    setActionBusy(true);
    try {
      const report = await api.runT3ThreadBatch({
        homeOverride,
        threadIds: [target.targetThreadId],
        action: "interrupt",
        skipRunning: false,
        skipPinned: false,
        dryRun: false,
      });
      if (report.succeeded > 0) {
        onToast(`已发送急停指令：${target.targetTitle}`, "success");
        window.setTimeout(() => void loadOverview(true), 350);
      } else {
        onToast(report.items[0]?.detail || "该会话当前未在运行", "info");
      }
    } catch (err) {
      onToast(`打断失败：${String(err)}`, "error");
    } finally {
      setActionBusy(false);
    }
  };

  const handleCloseThread = async (
    thread: T3ThreadEntry,
    action: "settle" | "archive"
  ) => {
    setActionBusy(true);
    try {
      const report = await api.runT3ThreadBatch({
        homeOverride,
        threadIds: [thread.threadId],
        action,
        skipRunning: false,
        skipPinned: false,
        dryRun: false,
      });
      if (report.succeeded > 0) {
        onToast(
          action === "settle"
            ? `已收口（Settle）：${thread.title}`
            : `已归档：${thread.title}`,
          "success"
        );
        window.setTimeout(() => void loadOverview(true), 300);
      } else {
        onToast(report.items[0]?.detail || report.summary, "info");
      }
    } catch (err) {
      onToast(`操作失败：${String(err)}`, "error");
    } finally {
      setActionBusy(false);
    }
  };

  const handleFocusInT3 = async (thread: T3ThreadEntry) => {
    const target = resolveDispatchControlTarget(thread, tree.threadMap);
    if (!target.canFocusT3) return;
    const focusTarget = tree.threadMap.get(target.targetThreadId) ?? thread;
    try {
      await api.focusT3AppWindow(
        homeOverride,
        focusTarget.workspaceRoot || null,
        focusTarget.threadId
      );
    } catch (err) {
      onToast(`跳转 T3 Code 失败：${String(err)}`, "error");
    }
  };

  // Group operations
  const openCreateGroupModal = (initialThreadId?: string) => {
    setEditingGroupId(null);
    setGroupNameDraft("");
    setGroupNoteDraft("");
    setGroupThreadSelection(
      new Set(initialThreadId ? [initialThreadId] : selectedThreadId ? [selectedThreadId] : [])
    );
    setGroupModalOpen(true);
  };

  const openEditGroupModal = (group: T3DispatchGroup) => {
    setEditingGroupId(group.id);
    setGroupNameDraft(group.name);
    setGroupNoteDraft(group.note ?? "");
    setGroupThreadSelection(new Set(group.threadIds));
    setGroupModalOpen(true);
  };

  const handleSaveGroup = async () => {
    const name = groupNameDraft.trim();
    if (!name) {
      onToast("请填写编组名称", "info");
      return;
    }
    const id = editingGroupId ?? makeLocalId("grp");
    const next = upsertDispatchGroup(dispatchState, {
      id,
      name,
      note: groupNoteDraft.trim() || null,
      threadIds: Array.from(groupThreadSelection),
    });
    await persistDispatchState(
      next,
      editingGroupId ? `已更新编组「${name}」` : `已创建编组「${name}」`
    );
    setActiveGroupId(id);
    setGroupModalOpen(false);
  };

  const handleDeleteGroup = async (group: T3DispatchGroup) => {
    const next = deleteDispatchGroup(dispatchState, group.id);
    if (activeGroupId === group.id) setActiveGroupId(null);
    await persistDispatchState(next, `已删除编组「${group.name}」`);
  };

  const handleGroupBroadcast = async () => {
    if (!activeGroup) return;
    const msg = broadcastText.trim();
    if (!msg) return;
    const targetIds = activeGroup.threadIds.filter((id) => {
      const t = tree.threadMap.get(id);
      return t && !t.isArchived && !t.isSettled && !t.threadId.startsWith("native-subagent:");
    });
    if (targetIds.length === 0) {
      onToast("当前编组没有可发送指令的活跃会话", "info");
      return;
    }
    setActionBusy(true);
    try {
      const report = await api.runT3ThreadBatch({
        homeOverride,
        threadIds: targetIds,
        action: "send_message",
        skipRunning: false,
        skipPinned: false,
        dryRun: false,
        textArg: msg,
      });
      setBroadcastModalOpen(false);
      setBroadcastText("");
      onToast(
        `编组「${activeGroup.name}」已广播：成功 ${report.succeeded}/${report.total}`,
        report.failed > 0 ? "error" : "success"
      );
      window.setTimeout(() => void loadOverview(true), 450);
    } catch (err) {
      onToast(`整组广播失败：${String(err)}`, "error");
    } finally {
      setActionBusy(false);
    }
  };

  const handleGroupSettleAll = async () => {
    if (!activeGroup) return;
    const targetIds = activeGroup.threadIds.filter((id) => {
      const t = tree.threadMap.get(id);
      return t && !t.isSubagent && !t.isArchived && !t.isSettled;
    });
    if (targetIds.length === 0) {
      onToast("该编组内所有主会话均已收口", "info");
      return;
    }
    setActionBusy(true);
    try {
      const report = await api.runT3ThreadBatch({
        homeOverride,
        threadIds: targetIds,
        action: "settle",
        skipRunning: true,
        skipPinned: false,
        dryRun: false,
      });
      onToast(
        `编组「${activeGroup.name}」一键收口：完成 ${report.succeeded}，跳过运行中 ${report.skipped}`,
        report.failed > 0 ? "error" : "success"
      );
      window.setTimeout(() => void loadOverview(true), 400);
    } catch (err) {
      onToast(`整组收口失败：${String(err)}`, "error");
    } finally {
      setActionBusy(false);
    }
  };

  // Launch modal & presets
  const openLaunchModal = () => {
    const defaultProjId =
      projectFilter !== "all"
        ? projectFilter
        : selectedThread?.projectId ?? overview?.projects[0]?.projectId ?? "";
    setLaunchProjectIds(defaultProjId ? [defaultProjId] : []);
    setLaunchTitle("");
    setLaunchPrompt("");
    setLaunchModelKey("");
    setLaunchWorktreeBase("");
    setLaunchBranchPrefix("");
    setPresetNameDraft("");
    setLaunchModalOpen(true);
  };

  const applyPresetToLaunch = (preset: T3LaunchPreset) => {
    if (preset.projectId) setLaunchProjectIds([preset.projectId]);
    setLaunchTitle(preset.titlePrefix ?? "");
    setLaunchPrompt(preset.prompt ?? "");
    setLaunchModelKey(
      preset.provider && preset.model ? `${preset.provider}::${preset.model}` : ""
    );
    setLaunchWorktreeBase(preset.worktreeBase ?? "");
    setLaunchBranchPrefix(preset.branchPrefix ?? "");
    setPresetNameDraft(preset.name);
  };

  const handleSavePreset = async () => {
    const name = presetNameDraft.trim();
    if (!name) {
      onToast("请先输入启动配方名称", "info");
      return;
    }
    const [provider, model] = launchModelKey.includes("::")
      ? launchModelKey.split("::")
      : [undefined, undefined];
    const existing = dispatchState.presets.find((p) => p.name === name);
    const next = upsertLaunchPreset(dispatchState, {
      id: existing?.id ?? makeLocalId("preset"),
      name,
      projectId: launchProjectIds[0] ?? null,
      provider: provider ?? null,
      model: model ?? null,
      worktreeBase: launchWorktreeBase.trim() || null,
      branchPrefix: launchBranchPrefix.trim() || null,
      titlePrefix: launchTitle.trim() || null,
      prompt: launchPrompt,
    });
    await persistDispatchState(next, `已保存启动配方「${name}」`);
  };

  const handleLaunchThreads = async () => {
    if (launchProjectIds.length === 0) {
      onToast("请至少选择一个目标项目", "info");
      return;
    }
    if (!launchPrompt.trim()) {
      onToast("请输入开场任务指令", "info");
      return;
    }
    const [provider, model] = launchModelKey.includes("::")
      ? launchModelKey.split("::")
      : [undefined, undefined];
    setActionBusy(true);
    try {
      const report = await api.runT3BatchStartThreads({
        homeOverride,
        projectIds: launchProjectIds,
        message: launchPrompt.trim(),
        title: launchTitle.trim() || null,
        provider: provider ?? null,
        model: model ?? null,
        worktreeBase: launchWorktreeBase.trim() || null,
        branchPrefix: launchBranchPrefix.trim() || null,
        dryRun: false,
      });
      setLaunchModalOpen(false);
      onToast(
        `已拉起 ${report.succeeded}/${report.total} 个 T3 会话`,
        report.failed > 0 ? "error" : "success"
      );
      window.setTimeout(() => void loadOverview(true), 600);
    } catch (err) {
      onToast(`拉起新会话失败：${String(err)}`, "error");
    } finally {
      setActionBusy(false);
    }
  };

  const toggleParentCollapsed = (parentId: string) => {
    setCollapsedParents((prev) => {
      const next = new Set(prev);
      if (next.has(parentId)) next.delete(parentId);
      else next.add(parentId);
      return next;
    });
  };

  const visibleBuckets: DispatchNodeBucket[] = useMemo(() => {
    if (bucketFilter !== "all") return [bucketFilter];
    return includeClosed
      ? ["attention", "running", "recent_done", "idle", "closed"]
      : ["attention", "running", "recent_done", "idle"];
  }, [bucketFilter, includeClosed]);

  const activeRootChoices = useMemo(
    () =>
      (overview?.threads ?? []).filter(
        (t) => !t.isSubagent && !t.isArchived && !t.isSettled
      ),
    [overview?.threads]
  );

  const renderContextPill = (t: T3ThreadEntry) => {
    if (!t.contextUsedTokens) return null;
    const status = classifyT3ContextStatus(t, contextConfig);
    const label = formatContextTokensCompact(t.contextUsedTokens);
    const pct =
      t.contextMaxTokens && t.contextMaxTokens > 0
        ? `${Math.round((t.contextUsedTokens / t.contextMaxTokens) * 100)}%`
        : label;
    const cls =
      status === "active_critical"
        ? "bg-[var(--tone-danger-soft)] text-[var(--tone-danger)] border-[var(--tone-danger-border)]"
        : status === "active_warn"
          ? "bg-amber-500/15 text-amber-600 dark:text-amber-300 border-amber-500/30"
          : "bg-[var(--surface-subtle)] text-[var(--text-muted)] border-[var(--border-hairline)]";
    return (
      <span
        className={`rounded border px-1 py-0 text-[10px] font-mono ${cls}`}
        title={`上下文占用 ${label}${t.contextMaxTokens ? ` / ${formatContextTokensCompact(t.contextMaxTokens)}` : ""}`}
      >
        {pct}
      </span>
    );
  };

  const renderSubagentRow = (child: DispatchSubagentNode) => {
    const t = child.thread;
    const isSelected = selectedThreadId === t.threadId;
    const elapsed =
      child.bucket === "running"
        ? formatElapsedDuration(t.runStartedAt ?? t.updatedAt, nowMs)
        : null;
    const meta = SECTION_META[child.bucket];

    return (
      <button
        key={t.threadId}
        type="button"
        onClick={() => setSelectedThreadId(t.threadId)}
        className={`group flex w-full items-start gap-2 rounded-lg border py-1.5 pl-2.5 pr-2 text-left transition-colors ${
          isSelected
            ? "border-[var(--accent-border)] bg-[var(--accent-soft)]/70"
            : "border-transparent hover:border-[var(--border-hairline)] hover:bg-[var(--surface-subtle)]/70"
        }`}
      >
        <span className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${meta.dotCls}`} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[12px] font-medium text-[var(--text-primary)]">
              {t.title || "子智能体"}
            </span>
            <span
              className={`shrink-0 rounded px-1 py-0 text-[9px] font-medium ${
                child.isInteractive
                  ? "bg-sky-500/15 text-sky-600 dark:text-sky-300"
                  : "bg-[var(--surface-subtle)] text-[var(--text-muted)]"
              }`}
            >
              {child.isInteractive ? "委托" : "只读"}
            </span>
            {t.subagentRole && (
              <span className="shrink-0 rounded bg-[var(--surface-subtle)] px-1 py-0 text-[9px] text-[var(--text-muted)]">
                {t.subagentRole}
              </span>
            )}
            <span className="ml-auto shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
              {elapsed ?? formatRelativeTime(t.runCompletedAt ?? t.updatedAt)}
            </span>
          </div>
          {t.attentionReason ? (
            <div className="mt-0.5 truncate text-[11px] text-[var(--tone-danger)]">
              {t.attentionReason}
            </div>
          ) : t.latestSummary ? (
            <div className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
              {t.latestSummary}
            </div>
          ) : null}
        </div>
      </button>
    );
  };

  const renderRootNode = (node: DispatchRootNode) => {
    const t = node.thread;
    const isSelected = selectedThreadId === t.threadId;
    const hasChildren = node.children.length > 0;
    const isCollapsed = collapsedParents.has(t.threadId);
    const meta = SECTION_META[node.effectiveBucket];
    const elapsed =
      node.effectiveBucket === "running"
        ? formatElapsedDuration(
            node.earliestActiveStartAt ?? t.runStartedAt ?? t.updatedAt,
            nowMs
          )
        : null;

    return (
      <div key={t.threadId} className="space-y-1">
        <div
          role="button"
          tabIndex={0}
          onClick={() => setSelectedThreadId(t.threadId)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setSelectedThreadId(t.threadId);
            }
          }}
          className={`group flex cursor-pointer items-start gap-1.5 rounded-xl border px-2.5 py-2 transition-colors ${
            isSelected
              ? "border-[var(--accent-border)] bg-[var(--accent-soft)]/80 shadow-xs"
              : "border-[var(--border-hairline)]/60 bg-[var(--surface-panel)] hover:border-[var(--border-strong)]"
          }`}
        >
          {hasChildren ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toggleParentCollapsed(t.threadId);
              }}
              className="mt-0.5 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              title={isCollapsed ? "展开子智能体" : "折叠子智能体"}
            >
              {isCollapsed ? (
                <ChevronRight className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </button>
          ) : (
            <span className="mt-1.5 ml-1 h-2 w-2 shrink-0 rounded-full border border-transparent">
              <span className={`block h-2 w-2 rounded-full ${meta.dotCls}`} />
            </span>
          )}

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              {hasChildren && (
                <span className={`h-2 w-2 shrink-0 rounded-full ${meta.dotCls}`} />
              )}
              <span className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">
                {t.title || "(无标题会话)"}
              </span>
              {t.isPinned && (
                <Pin className="h-3 w-3 shrink-0 text-[var(--accent)]" />
              )}
              <span className="ml-auto shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                {elapsed ? (
                  <span className="inline-flex items-center gap-0.5 font-semibold text-[var(--tone-ok)]">
                    <Clock className="h-2.5 w-2.5" />
                    {elapsed}
                  </span>
                ) : (
                  formatRelativeTime(t.updatedAt)
                )}
              </span>
            </div>

            <div className="mt-1 flex flex-wrap items-center gap-1 text-[10px] text-[var(--text-muted)]">
              <span className="max-w-[110px] truncate rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-medium text-[var(--text-secondary)]">
                {t.projectTitle}
              </span>
              <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5">
                {t.model || providerDisplayLabel(t.provider)}
              </span>
              {renderContextPill(t)}
              {t.branch && (
                <span className="inline-flex max-w-[115px] items-center gap-0.5 truncate rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono">
                  <GitBranch className="h-2.5 w-2.5 shrink-0" />
                  <span className="truncate">{t.branch}</span>
                </span>
              )}
              {hasChildren && (
                <span className="inline-flex items-center gap-0.5 rounded bg-sky-500/15 px-1.5 py-0.5 font-medium text-sky-600 dark:text-sky-300">
                  <Bot className="h-2.5 w-2.5" />
                  {node.runningChildCount > 0
                    ? `${node.runningChildCount}/${node.children.length} 活跃`
                    : `${node.children.length} 子代理`}
                </span>
              )}
            </div>

            {t.attentionReason ? (
              <div className="mt-1 flex items-center gap-1 truncate text-[11px] font-medium text-[var(--tone-danger)]">
                <AlertTriangle className="h-3 w-3 shrink-0" />
                <span className="truncate">{t.attentionReason}</span>
              </div>
            ) : t.latestSummary ? (
              <div className="mt-1 truncate text-[11px] text-[var(--text-muted)]">
                {t.latestSummary}
              </div>
            ) : null}
          </div>
        </div>

        {hasChildren && !isCollapsed && (
          <div className="ml-4 space-y-1 border-l border-[var(--border-hairline)] pl-2.5">
            {node.children.map((child) => renderSubagentRow(child))}
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-[var(--surface-base)] text-[var(--text-primary)]"
      data-testid="t3-dispatch-console"
    >
      {/* Top KPI & Control Bar */}
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-2">
        <div className="flex items-center gap-1.5">
          <span
            className={`h-2 w-2 rounded-full ${
              overview?.env.serverOnline
                ? "bg-[var(--tone-ok)]"
                : "bg-[var(--text-muted)]/50"
            }`}
            title={
              overview?.env.serverOnline ? "T3 Code 服务在线" : "T3 Code 服务离线"
            }
          />
          <button
            type="button"
            onClick={() =>
              setBucketFilter((v) => (v === "attention" ? "all" : "attention"))
            }
            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors ${
              bucketFilter === "attention"
                ? SECTION_META.attention.badgeCls
                : "border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-[var(--text-secondary)] hover:border-[var(--tone-danger-border)]"
            }`}
          >
            待介入
            <span className="font-mono font-semibold">
              {tree.summary.attentionCount}
            </span>
          </button>
          <button
            type="button"
            onClick={() =>
              setBucketFilter((v) => (v === "running" ? "all" : "running"))
            }
            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors ${
              bucketFilter === "running"
                ? SECTION_META.running.badgeCls
                : "border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-[var(--text-secondary)] hover:border-[var(--tone-ok-border)]"
            }`}
          >
            运行中
            <span className="font-mono font-semibold">
              {tree.summary.runningCount}
            </span>
          </button>
          <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]">
            <Bot className="h-3 w-3 text-sky-500" />
            子代理
            <span className="font-mono font-semibold">
              {tree.summary.activeSubagentCount}
            </span>
          </span>
          <button
            type="button"
            onClick={() =>
              setBucketFilter((v) =>
                v === "recent_done" ? "all" : "recent_done"
              )
            }
            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors ${
              bucketFilter === "recent_done"
                ? SECTION_META.recent_done.badgeCls
                : "border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-[var(--text-secondary)] hover:border-[var(--accent-border)]"
            }`}
          >
            24h 待验收
            <span className="font-mono font-semibold">
              {tree.summary.recentDoneCount}
            </span>
          </button>
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜会话 / 子代理 / 分支..."
              className="h-7 w-40 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] pl-7 pr-2 text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>

          <select
            value={projectFilter}
            onChange={(e) => setProjectFilter(e.target.value)}
            className="h-7 max-w-[130px] rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            title="按 T3 项目筛选"
          >
            <option value="all">全部项目</option>
            {(overview?.projects ?? []).map((p) => (
              <option key={p.projectId} value={p.projectId}>
                {p.title}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => setIncludeClosed((v) => !v)}
            className={`h-7 rounded-lg border px-2 text-[11px] transition-colors ${
              includeClosed
                ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
            title="切换是否显示已收口/已归档会话"
          >
            含已收口
          </button>

          <button
            type="button"
            onClick={openLaunchModal}
            className="inline-flex h-7 items-center gap-1 rounded-lg bg-[var(--accent)] px-2.5 text-[11.5px] font-medium text-white shadow-xs hover:opacity-90"
          >
            <Plus className="h-3.5 w-3.5" />
            新开 / 配方
          </button>

          {!standalone && onPopOutWindow && (
            <button
              type="button"
              onClick={() => onPopOutWindow(selectedThreadId)}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              title="弹出独立可置顶盯盘窗"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              独立窗
            </button>
          )}

          <button
            type="button"
            onClick={() => void loadOverview(false)}
            className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            title="立即刷新"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`}
            />
          </button>
        </div>
      </div>

      {/* Main Split: Left Tree + Right Detail & Control */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left Tree Pane */}
        <div className="flex w-[350px] shrink-0 flex-col border-r border-[var(--border-hairline)] bg-[var(--surface-base)]">
          {/* Dispatch Groups Strip */}
          <div className="flex items-center gap-1 overflow-x-auto border-b border-[var(--border-hairline)] bg-[var(--surface-panel)]/60 px-2.5 py-1.5">
            <button
              type="button"
              onClick={() => setActiveGroupId(null)}
              className={`shrink-0 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors ${
                activeGroupId === null
                  ? "bg-[var(--accent)] text-white"
                  : "bg-[var(--surface-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              全部
            </button>
            {dispatchState.groups.map((g) => (
              <button
                key={g.id}
                type="button"
                onClick={() =>
                  setActiveGroupId((cur) => (cur === g.id ? null : g.id))
                }
                className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors ${
                  activeGroupId === g.id
                    ? "bg-[var(--accent)] text-white"
                    : "bg-[var(--surface-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
                title={g.note || `调度编组：${g.name}`}
              >
                <Layers className="h-3 w-3" />
                {g.name}
                <span className="font-mono text-[10px] opacity-80">
                  {g.threadIds.length}
                </span>
              </button>
            ))}
            <button
              type="button"
              onClick={() => openCreateGroupModal()}
              className="inline-flex shrink-0 items-center gap-0.5 rounded-md border border-dashed border-[var(--border-strong)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
              title="新建跨项目/多会话调度编组"
            >
              <FolderPlus className="h-3 w-3" />
              编组
            </button>
          </div>

          {/* Active Group Quick Actions */}
          {activeGroup && (
            <div className="flex items-center gap-1.5 border-b border-[var(--border-hairline)] bg-[var(--accent-soft)]/50 px-2.5 py-1.5 text-[11px]">
              <span className="truncate font-semibold text-[var(--accent)]">
                {activeGroup.name}
              </span>
              <div className="ml-auto flex items-center gap-1">
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => {
                    setBroadcastText("");
                    setBroadcastModalOpen(true);
                  }}
                  className="inline-flex items-center gap-1 rounded bg-[var(--accent)] px-1.5 py-0.5 text-[10.5px] font-medium text-white hover:opacity-90 disabled:opacity-50"
                  title="向编组内所有活跃会话同时发送指令"
                >
                  <Radio className="h-3 w-3" />
                  广播
                </button>
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => void handleGroupSettleAll()}
                  className="inline-flex items-center gap-1 rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-50"
                  title="一键收口（Settle）编组内所有非运行中主会话"
                >
                  <CheckCircle2 className="h-3 w-3" />
                  全收口
                </button>
                <button
                  type="button"
                  onClick={() => openEditGroupModal(activeGroup)}
                  className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-panel)] hover:text-[var(--text-primary)]"
                  title="编辑编组成员"
                >
                  <Bookmark className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={() => void handleDeleteGroup(activeGroup)}
                  className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger)]"
                  title="删除编组"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            </div>
          )}

          {/* Tree Scroll Area */}
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-2.5">
            {loading ? (
              <div className="flex h-40 items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
                <Loader2 className="h-4 w-4 animate-spin" />
                正在读取 T3 会话与子智能体树...
              </div>
            ) : tree.roots.length === 0 ? (
              <div className="flex h-40 flex-col items-center justify-center gap-2 text-center text-xs text-[var(--text-muted)]">
                <MessageSquare className="h-6 w-6 opacity-40" />
                <div>当前筛选条件下没有匹配的 T3 会话</div>
                {bucketFilter !== "all" || activeGroupId || query ? (
                  <button
                    type="button"
                    onClick={() => {
                      setBucketFilter("all");
                      setActiveGroupId(null);
                      setQuery("");
                      setProjectFilter("all");
                    }}
                    className="rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] text-[var(--accent)] hover:bg-[var(--surface-subtle)]"
                  >
                    重置筛选
                  </button>
                ) : null}
              </div>
            ) : (
              visibleBuckets.map((bucket) => {
                const items = tree.sections[bucket];
                if (items.length === 0) return null;
                const meta = SECTION_META[bucket];
                const isFoldable = bucket === "idle" || bucket === "closed";
                const folded =
                  (bucket === "idle" && idleCollapsed && bucketFilter === "all") ||
                  (bucket === "closed" && closedCollapsed && bucketFilter === "all");

                return (
                  <div key={bucket} className="space-y-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        if (bucket === "idle") setIdleCollapsed((v) => !v);
                        if (bucket === "closed") setClosedCollapsed((v) => !v);
                      }}
                      className={`flex w-full items-center gap-1.5 px-1 text-[11px] font-semibold uppercase tracking-wide text-[var(--text-muted)] ${
                        isFoldable ? "cursor-pointer hover:text-[var(--text-primary)]" : "cursor-default"
                      }`}
                    >
                      {isFoldable &&
                        (folded ? (
                          <ChevronRight className="h-3.5 w-3.5" />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5" />
                        ))}
                      <span className={`h-1.5 w-1.5 rounded-full ${meta.dotCls}`} />
                      <span>{meta.label}</span>
                      <span className="ml-auto font-mono text-[10.5px]">
                        {items.length}
                      </span>
                    </button>
                    {!folded && (
                      <div className="space-y-1.5">
                        {items.map((node) => renderRootNode(node))}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Right Detail & Direct Control Pane */}
        <div className="flex min-w-0 flex-1 flex-col bg-[var(--surface-base)]">
          {!selectedThread || !controlTarget ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
              <Sparkles className="h-6 w-6 opacity-40" />
              <span>从左侧选择一个主会话或子智能体，查看实况并直接调度</span>
            </div>
          ) : (
            <>
              {/* Detail Header */}
              <div className="border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-4 py-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                      <span className="font-medium text-[var(--text-secondary)]">
                        {selectedThread.projectTitle}
                      </span>
                      {selectedParent && (
                        <>
                          <span>/</span>
                          <button
                            type="button"
                            onClick={() =>
                              setSelectedThreadId(selectedParent.threadId)
                            }
                            className="truncate text-[var(--accent)] hover:underline"
                          >
                            父会话：{selectedParent.title || selectedParent.threadId.slice(0, 8)}
                          </button>
                        </>
                      )}
                      <span>·</span>
                      <span>
                        {selectedThread.model ||
                          providerDisplayLabel(selectedThread.provider)}
                      </span>
                      {renderContextPill(selectedThread)}
                      {selectedThread.branch && (
                        <span className="inline-flex items-center gap-0.5 font-mono">
                          <GitBranch className="h-3 w-3" />
                          {selectedThread.branch}
                        </span>
                      )}
                    </div>
                    <h3 className="mt-1 truncate text-sm font-semibold text-[var(--text-primary)]">
                      {selectedThread.title || "(无标题会话)"}
                    </h3>
                  </div>

                  {/* Quick Control Action Buttons */}
                  <div className="flex shrink-0 items-center gap-1">
                    {controlTarget.canFocusT3 && (
                      <button
                        type="button"
                        onClick={() => void handleFocusInT3(selectedThread)}
                        className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                        title="跳转至 T3 Code 对应会话"
                      >
                        <ExternalLink className="h-3 w-3" />
                        跳 T3
                      </button>
                    )}

                    {controlTarget.canInterrupt && (
                      <button
                        type="button"
                        disabled={actionBusy}
                        onClick={() => void handleInterrupt(selectedThread)}
                        className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] px-2 text-[11px] font-medium text-[var(--tone-danger)] hover:opacity-90 disabled:opacity-50"
                        title={
                          controlTarget.redirectedToParent
                            ? "打断其父主会话"
                            : "急停打断当前运行"
                        }
                      >
                        <Square className="h-3 w-3 fill-current" />
                        急停
                      </button>
                    )}

                    {controlTarget.canCloseThread && (
                      <>
                        <button
                          type="button"
                          disabled={actionBusy}
                          onClick={() =>
                            void handleCloseThread(selectedThread, "settle")
                          }
                          className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-50"
                          title="标记 Settle 收口"
                        >
                          <CheckCircle2 className="h-3 w-3" />
                          收口
                        </button>
                        <button
                          type="button"
                          disabled={actionBusy}
                          onClick={() =>
                            void handleCloseThread(selectedThread, "archive")
                          }
                          className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-50"
                          title="归档会话"
                        >
                          <Archive className="h-3.5 w-3.5" />
                        </button>
                      </>
                    )}

                    {!selectedThread.isSubagent && (
                      <div className="relative">
                        <button
                          type="button"
                          onClick={() => setGroupMenuOpen((v) => !v)}
                          className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                          title="加入或移出调度编组"
                        >
                          <Layers className="h-3.5 w-3.5" />
                        </button>
                        {groupMenuOpen && (
                          <div className="absolute right-0 top-8 z-30 w-44 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-1.5 shadow-xl">
                            <div className="px-2 py-1 text-[10px] font-semibold text-[var(--text-muted)]">
                              归入调度编组
                            </div>
                            {dispatchState.groups.length === 0 ? (
                              <div className="px-2 py-1.5 text-[11px] text-[var(--text-muted)]">
                                暂无编组
                              </div>
                            ) : (
                              dispatchState.groups.map((g) => {
                                const inGroup = g.threadIds.includes(
                                  selectedThread.threadId
                                );
                                return (
                                  <button
                                    key={g.id}
                                    type="button"
                                    onClick={() => {
                                      const next = toggleThreadInDispatchGroup(
                                        dispatchState,
                                        g.id,
                                        selectedThread.threadId
                                      );
                                      void persistDispatchState(next);
                                      setGroupMenuOpen(false);
                                    }}
                                    className="flex w-full items-center justify-between rounded-lg px-2 py-1 text-left text-[11.5px] hover:bg-[var(--surface-subtle)]"
                                  >
                                    <span className="truncate">{g.name}</span>
                                    {inGroup && (
                                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                                    )}
                                  </button>
                                );
                              })
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                setGroupMenuOpen(false);
                                openCreateGroupModal(selectedThread.threadId);
                              }}
                              className="mt-1 flex w-full items-center gap-1 border-t border-[var(--border-hairline)] px-2 pt-1.5 pb-1 text-[11px] text-[var(--accent)] hover:underline"
                            >
                              <Plus className="h-3 w-3" />
                              新建编组并加入
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* Attention banner */}
                {selectedThread.attentionReason && (
                  <div className="mt-2 flex items-center gap-1.5 rounded-lg border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] px-2.5 py-1.5 text-[11.5px] text-[var(--tone-danger)]">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>{selectedThread.attentionReason}</span>
                  </div>
                )}

                {/* Read-only native subagent redirect notice */}
                {controlTarget.readonlyNotice && (
                  <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-300">
                    <span>{controlTarget.readonlyNotice}</span>
                    {selectedParent && (
                      <button
                        type="button"
                        onClick={() =>
                          setSelectedThreadId(selectedParent.threadId)
                        }
                        className="shrink-0 font-medium underline"
                      >
                        切到父会话
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* Conversation Stream / Live Summary */}
              <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-4 py-3">
                {!controlTarget.canDirectPreview ? (
                  <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4 text-xs">
                    <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]">
                      <Bot className="h-4 w-4 text-sky-500" />
                      原生只读子智能体执行档案
                    </div>
                    <dl className="mt-3 grid grid-cols-2 gap-2 text-[11.5px]">
                      <div>
                        <dt className="text-[var(--text-muted)]">当前状态</dt>
                        <dd className="mt-0.5 font-medium">
                          {selectedThread.subagentStatus ||
                            selectedThread.latestRunStatus}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[var(--text-muted)]">角色 / 类型</dt>
                        <dd className="mt-0.5 font-medium">
                          {selectedThread.subagentRole || "内置子代理"}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[var(--text-muted)]">启动时间</dt>
                        <dd className="mt-0.5 font-mono text-[11px]">
                          {selectedThread.runStartedAt
                            ? formatRelativeTime(selectedThread.runStartedAt)
                            : "—"}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[var(--text-muted)]">更新/完成</dt>
                        <dd className="mt-0.5 font-mono text-[11px]">
                          {formatRelativeTime(
                            selectedThread.runCompletedAt ??
                              selectedThread.updatedAt
                          )}
                        </dd>
                      </div>
                    </dl>
                    {selectedParent && (
                      <div className="mt-3 border-t border-[var(--border-hairline)] pt-3 text-[11.5px] text-[var(--text-muted)]">
                        原生子代理的详细产出汇总在父会话对话中，可在下方直接向父会话追问，或
                        <button
                          type="button"
                          onClick={() =>
                            setSelectedThreadId(selectedParent.threadId)
                          }
                          className="ml-1 font-medium text-[var(--accent)] hover:underline"
                        >
                          查看父会话完整对话 →
                        </button>
                      </div>
                    )}
                  </div>
                ) : previewLoading && !preview ? (
                  <div className="flex h-36 items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    正在加载最新对话输出...
                  </div>
                ) : previewError ? (
                  <div className="rounded-xl border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] p-3 text-xs text-[var(--tone-danger)]">
                    加载预览失败：{previewError}
                  </div>
                ) : !preview || preview.messages.length === 0 ? (
                  <div className="flex h-36 items-center justify-center text-xs text-[var(--text-muted)]">
                    暂无可读对话消息（会话可能刚创建）
                  </div>
                ) : (
                  <>
                    <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                      <span>
                        共 {preview.totalMessages} 条消息（展示最近{" "}
                        {preview.messages.length} 条）
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          void loadSelectedPreview(selectedThread, false)
                        }
                        className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
                      >
                        <RefreshCw
                          className={`h-3 w-3 ${previewLoading ? "animate-spin" : ""}`}
                        />
                        刷新消息
                      </button>
                    </div>
                    {preview.messages.map((m, i) => {
                      const isUser = m.role === "user";
                      return (
                        <div
                          key={`${m.createdAt}-${i}`}
                          className={`rounded-xl border px-3 py-2 text-xs leading-relaxed ${
                            isUser
                              ? "border-[var(--accent-border)]/60 bg-[var(--accent-soft)]/40"
                              : "border-[var(--border-hairline)] bg-[var(--surface-panel)]"
                          }`}
                        >
                          <div className="mb-1 flex items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
                            {isUser ? (
                              <User className="h-3 w-3 text-[var(--accent)]" />
                            ) : (
                              <Bot className="h-3 w-3 text-sky-500" />
                            )}
                            <span className="font-semibold text-[var(--text-secondary)]">
                              {isUser ? "指令" : "智能体"}
                            </span>
                            <span className="ml-auto font-mono">
                              {formatRelativeTime(m.createdAt)}
                            </span>
                          </div>
                          <div className="whitespace-pre-wrap break-words text-[var(--text-primary)]">
                            {m.text}
                          </div>
                        </div>
                      );
                    })}
                  </>
                )}
              </div>

              {/* Bottom Direct Send Composer */}
              <div className="border-t border-[var(--border-hairline)] bg-[var(--surface-panel)] p-3">
                <div className="flex items-end gap-2">
                  <textarea
                    rows={2}
                    value={composerText}
                    disabled={!controlTarget.canSendMessage || actionBusy}
                    onChange={(e) => setComposerText(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                        e.preventDefault();
                        void handleSendMessage();
                      }
                    }}
                    placeholder={
                      controlTarget.redirectedToParent
                        ? `输入指令，将发送至父主会话「${controlTarget.targetTitle}」（Ctrl+Enter 发送）...`
                        : `直接向「${controlTarget.targetTitle}」发指令、纠偏或追问（Ctrl+Enter 发送）...`
                    }
                    className="min-h-[54px] flex-1 resize-none rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)] disabled:opacity-50"
                  />
                  <button
                    type="button"
                    disabled={
                      !controlTarget.canSendMessage ||
                      !composerText.trim() ||
                      actionBusy
                    }
                    onClick={() => void handleSendMessage()}
                    className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3.5 text-xs font-medium text-white shadow-xs hover:opacity-90 disabled:opacity-40"
                  >
                    {actionBusy ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Send className="h-3.5 w-3.5" />
                    )}
                    发送
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Modal 1: Launch New Thread & Saved Presets */}
      {launchModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs">
          <div className="flex max-h-[88vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl">
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
              <div className="text-sm font-semibold">新开调度会话 & 启动配方</div>
              <button
                type="button"
                onClick={() => setLaunchModalOpen(false)}
                className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 overflow-y-auto p-4 text-xs">
              {/* Saved Launch Presets */}
              {dispatchState.presets.length > 0 && (
                <div>
                  <div className="mb-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                    快捷启动配方（点击一键回填）
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {dispatchState.presets.map((pr) => (
                      <div
                        key={pr.id}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] pl-2 pr-1 py-1"
                      >
                        <button
                          type="button"
                          onClick={() => applyPresetToLaunch(pr)}
                          className="text-[11px] font-medium text-[var(--text-primary)] hover:text-[var(--accent)]"
                        >
                          {pr.name}
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void persistDispatchState(
                              deleteLaunchPreset(dispatchState, pr.id),
                              `已删除配方「${pr.name}」`
                            )
                          }
                          className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--tone-danger)]"
                          title="删除配方"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div>
                <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                  目标 T3 项目（可多选并发拉起）
                </label>
                <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-2">
                  {(overview?.projects ?? []).map((p) => {
                    const checked = launchProjectIds.includes(p.projectId);
                    return (
                      <button
                        key={p.projectId}
                        type="button"
                        onClick={() =>
                          setLaunchProjectIds((cur) =>
                            checked
                              ? cur.filter((id) => id !== p.projectId)
                              : [...cur, p.projectId]
                          )
                        }
                        className={`rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                          checked
                            ? "border-[var(--accent)] bg-[var(--accent-soft)] font-medium text-[var(--accent)]"
                            : "border-[var(--border-hairline)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                        }`}
                      >
                        {p.title}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                    会话标题（可选）
                  </label>
                  <input
                    type="text"
                    value={launchTitle}
                    onChange={(e) => setLaunchTitle(e.target.value)}
                    placeholder="如：[Review] 核查接口"
                    className="h-8 w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 text-xs outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                    指定模型（默认跟项目）
                  </label>
                  <select
                    value={launchModelKey}
                    onChange={(e) => setLaunchModelKey(e.target.value)}
                    className="h-8 w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 text-xs outline-none focus:border-[var(--accent)]"
                  >
                    <option value="">跟随项目默认模型</option>
                    {(overview?.availableModels ?? []).map((m) => (
                      <option
                        key={`${m.provider}::${m.model}`}
                        value={`${m.provider}::${m.model}`}
                      >
                        {m.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                    Worktree 基线分支（留空则在主工作区）
                  </label>
                  <input
                    type="text"
                    value={launchWorktreeBase}
                    onChange={(e) => setLaunchWorktreeBase(e.target.value)}
                    placeholder="如：main"
                    className="h-8 w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 text-xs outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                    新分支前缀（可选）
                  </label>
                  <input
                    type="text"
                    value={launchBranchPrefix}
                    onChange={(e) => setLaunchBranchPrefix(e.target.value)}
                    placeholder="如：feat/dispatch"
                    className="h-8 w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 text-xs outline-none focus:border-[var(--accent)]"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                  开场任务指令
                </label>
                <textarea
                  rows={4}
                  value={launchPrompt}
                  onChange={(e) => setLaunchPrompt(e.target.value)}
                  placeholder="写明任务目标、边界与完成标准..."
                  className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-2.5 text-xs outline-none focus:border-[var(--accent)]"
                />
              </div>

              {/* Save current config as preset */}
              <div className="flex items-center gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-2">
                <input
                  type="text"
                  value={presetNameDraft}
                  onChange={(e) => setPresetNameDraft(e.target.value)}
                  placeholder="输入配方名保存上述配置..."
                  className="h-7 flex-1 bg-transparent px-1 text-xs outline-none"
                />
                <button
                  type="button"
                  onClick={() => void handleSavePreset()}
                  className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 text-[11px] font-medium hover:border-[var(--accent)] hover:text-[var(--accent)]"
                >
                  存为配方
                </button>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-[var(--border-hairline)] px-4 py-3">
              <button
                type="button"
                onClick={() => setLaunchModalOpen(false)}
                className="rounded-lg border border-[var(--border-hairline)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => void handleLaunchThreads()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
              >
                {actionBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                立即拉起（{launchProjectIds.length}）
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal 2: Create / Edit Dispatch Group */}
      {groupModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs">
          <div className="flex max-h-[84vh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl">
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
              <div className="text-sm font-semibold">
                {editingGroupId ? "编辑调度编组" : "新建调度编组"}
              </div>
              <button
                type="button"
                onClick={() => setGroupModalOpen(false)}
                className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 overflow-y-auto p-4 text-xs">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                  编组名称
                </label>
                <input
                  type="text"
                  value={groupNameDraft}
                  onChange={(e) => setGroupNameDraft(e.target.value)}
                  placeholder="如：本周重构联调"
                  className="h-8 w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 text-xs outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                  备注（可选）
                </label>
                <input
                  type="text"
                  value={groupNoteDraft}
                  onChange={(e) => setGroupNoteDraft(e.target.value)}
                  placeholder="记录本批次协同目标..."
                  className="h-8 w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 text-xs outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <div className="mb-1 text-[11px] font-medium text-[var(--text-secondary)]">
                  勾选编组内会话（已选 {groupThreadSelection.size} 个）
                </div>
                <div className="max-h-56 space-y-1 overflow-y-auto rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-2">
                  {activeRootChoices.map((t) => {
                    const checked = groupThreadSelection.has(t.threadId);
                    return (
                      <label
                        key={t.threadId}
                        className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1 hover:bg-[var(--surface-subtle)]"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => {
                            setGroupThreadSelection((prev) => {
                              const next = new Set(prev);
                              if (checked) next.delete(t.threadId);
                              else next.add(t.threadId);
                              return next;
                            });
                          }}
                        />
                        <span className="truncate font-medium text-[var(--text-primary)]">
                          {t.title || "(无标题会话)"}
                        </span>
                        <span className="ml-auto shrink-0 text-[10px] text-[var(--text-muted)]">
                          {t.projectTitle}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-[var(--border-hairline)] px-4 py-3">
              <button
                type="button"
                onClick={() => setGroupModalOpen(false)}
                className="rounded-lg border border-[var(--border-hairline)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleSaveGroup()}
                className="rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white hover:opacity-90"
              >
                保存编组
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal 3: Broadcast Message to Active Group */}
      {broadcastModalOpen && activeGroup && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl">
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
              <div className="text-sm font-semibold">
                向编组「{activeGroup.name}」广播指令
              </div>
              <button
                type="button"
                onClick={() => setBroadcastModalOpen(false)}
                className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-4">
              <textarea
                rows={4}
                value={broadcastText}
                onChange={(e) => setBroadcastText(e.target.value)}
                placeholder="输入要同时发给该组所有活跃会话的指令（如：请简短汇报当前进展与阻塞点）..."
                className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-2.5 text-xs outline-none focus:border-[var(--accent)]"
              />
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-[var(--border-hairline)] px-4 py-3">
              <button
                type="button"
                onClick={() => setBroadcastModalOpen(false)}
                className="rounded-lg border border-[var(--border-hairline)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={actionBusy || !broadcastText.trim()}
                onClick={() => void handleGroupBroadcast()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
              >
                {actionBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                发送广播
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
