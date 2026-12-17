import {
  Archive,
  ArchiveRestore,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Edit3,
  ExternalLink,
  Eye,
  FileSearch,
  FileText,
  FolderKanban,
  FolderOpen,
  GitBranch,
  List,
  Pin,
  PinOff,
  Play,
  PlusCircle,
  RotateCcw,
  Search,
  Send,
  Shield,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState, type MouseEvent } from "react";
import { api, copyTextToClipboard } from "../../api";
import { HighlightSnippet } from "../HighlightSnippet";
import { formatRelativeTime } from "../../lib/promptBundle";
import { buildChangeDraftFromT3Thread } from "../../lib/sessionLinkage";
import {
  classifyT3ContextStatus,
  computeShiftRangeSelection,
  DEFAULT_T3_CONTEXT_THRESHOLDS,
  filterT3Threads,
  formatContextTokensCompact,
  groupT3ThreadsByProject,
  providerDisplayLabel,
  type T3ContextThresholdConfig,
  type ThreadFilterState,
  type ThreadSortKey,
} from "../../lib/t3codeUtils";
import type {
  T3BatchActionReport,
  T3MessageSearchHit,
  T3Overview,
  T3ProjectBatchAction,
  T3ThreadBatchAction,
  T3ThreadBatchRequest,
  T3ThreadEntry,
} from "../../types";
import type { SessionProgressTarget } from "../SessionToProgressModal";
import type { T3ToastFn } from "../T3CodePage";
import { BatchReportModal } from "./BatchReportModal";
import { T3ContextMenu, type ContextMenuState } from "./T3ContextMenu";
import { T3SmartCleanupCard } from "./T3SmartCleanupCard";
import { T3ThreadPreviewDrawer } from "./T3ThreadPreviewDrawer";

const LIGHTWEIGHT_UNDO_MAP: Partial<
  Record<T3ThreadBatchAction, { undo: T3ThreadBatchAction; verb: string }>
> = {
  archive: { undo: "unarchive", verb: "归档" },
  unarchive: { undo: "archive", verb: "恢复" },
  settle: { undo: "unsettle", verb: "Settle" },
  unsettle: { undo: "settle", verb: "取消 Settle" },
  pin: { undo: "unpin", verb: "置顶" },
  unpin: { undo: "pin", verb: "取消置顶" },
};

export function T3ThreadsPane({
  overview,
  contextConfig = DEFAULT_T3_CONTEXT_THRESHOLDS,
  homeOverride,
  initialProjectId,
  onClearInitialProject,
  initialPreviewThreadId,
  onClearInitialPreviewThread,
  onRecordSessionProgress,
  promptProgressOnSessionClose = true,
  onAiPmProjectsChanged,
  onRunProjectCleanup,
  busy,
  onBusyChange,
  onReload,
  onToast,
}: {
  overview: T3Overview;
  contextConfig?: T3ContextThresholdConfig;
  homeOverride: string | null;
  initialProjectId?: string | null;
  onClearInitialProject?: () => void;
  initialPreviewThreadId?: string | null;
  onClearInitialPreviewThread?: () => void;
  onRecordSessionProgress?: (target: SessionProgressTarget) => void;
  promptProgressOnSessionClose?: boolean;
  onAiPmProjectsChanged?: () => Promise<void>;
  onRunProjectCleanup?: (
    ids: string[],
    action: T3ProjectBatchAction,
    title: string,
    danger?: boolean
  ) => void;
  busy: boolean;
  onBusyChange: (b: boolean) => void;
  onReload: () => Promise<void>;
  onToast: T3ToastFn;
}) {
  const [filter, setFilter] = useState<ThreadFilterState>({
    projectId: initialProjectId || "all",
    provider: "all",
    statusFilter: "active",
    minIdleDays: 0,
    hideSubagents: true,
    query: "",
    sortBy: "updated_desc",
  });
  const [viewMode, setViewMode] = useState<"flat" | "grouped">("flat");
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(
    new Set()
  );
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [lastClickedId, setLastClickedId] = useState<string | null>(null);
  const [skipRunning, setSkipRunning] = useState(true);
  const [skipPinned, setSkipPinned] = useState(true);

  // Preview drawer, context menu, full-text search & export
  const [previewThread, setPreviewThread] = useState<T3ThreadEntry | null>(null);
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const [searchMode, setSearchMode] = useState<"title" | "fulltext">("title");
  const [ftsHits, setFtsHits] = useState<T3MessageSearchHit[]>([]);
  const [ftsLoading, setFtsLoading] = useState(false);
  const [exportModalIds, setExportModalIds] = useState<string[] | null>(null);

  // Modals for rename / broadcast / batch-start / dry-run preview
  const [renameTargetIds, setRenameTargetIds] = useState<string[] | null>(null);
  const [renameMode, setRenameMode] = useState<
    "rename_prefix" | "rename_suffix" | "rename_replace"
  >("rename_prefix");
  const [renameText, setRenameText] = useState("");
  const [renameReplaceWith, setRenameReplaceWith] = useState("");

  const [broadcastTargetIds, setBroadcastTargetIds] = useState<string[] | null>(null);
  const [broadcastText, setBroadcastText] = useState("");

  const [batchStartOpen, setBatchStartOpen] = useState(false);
  const [startProjectIds, setStartProjectIds] = useState<Set<string>>(new Set());
  const [startTitle, setStartTitle] = useState("");
  const [startMessage, setStartMessage] = useState("");
  const [startModelKey, setStartModelKey] = useState("");
  const [startWorktreeBase, setStartWorktreeBase] = useState("");
  const [startBranchPrefix, setStartBranchPrefix] = useState("");

  const [pendingReport, setPendingReport] = useState<{
    report: T3BatchActionReport;
    title: string;
    danger: boolean;
    confirmFn?: () => Promise<void>;
  } | null>(null);

  useEffect(() => {
    if (initialProjectId) {
      setFilter((f) => ({
        ...f,
        projectId: initialProjectId,
        statusFilter: "all",
      }));
      onClearInitialProject?.();
    }
  }, [initialProjectId, onClearInitialProject]);

  useEffect(() => {
    if (initialPreviewThreadId) {
      const found = overview.threads.find(
        (t) => t.threadId === initialPreviewThreadId
      );
      if (found) {
        setPreviewThread(found);
      }
      onClearInitialPreviewThread?.();
    }
  }, [initialPreviewThreadId, overview.threads, onClearInitialPreviewThread]);

  // Debounced full-text message search across 20k+ messages
  useEffect(() => {
    if (searchMode !== "fulltext") {
      setFtsHits([]);
      setFtsLoading(false);
      return;
    }
    const q = filter.query.trim();
    if (q.length < 1) {
      setFtsHits([]);
      setFtsLoading(false);
      return;
    }
    let alive = true;
    setFtsLoading(true);
    const timer = window.setTimeout(() => {
      api
        .searchT3Messages(
          q,
          filter.projectId === "all" ? null : filter.projectId,
          40,
          homeOverride
        )
        .then((res) => {
          if (alive) setFtsHits(res);
        })
        .catch((err) => {
          if (alive) {
            setFtsHits([]);
            onToast(`全文检索失败: ${String(err)}`, "error");
          }
        })
        .finally(() => {
          if (alive) setFtsLoading(false);
        });
    }, 240);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [searchMode, filter.query, filter.projectId, homeOverride, onToast]);

  const providers = useMemo(() => {
    const s = new Set<string>();
    overview.threads.forEach((t) => s.add(t.provider));
    return Array.from(s).sort();
  }, [overview.threads]);

  const filtered = useMemo(
    () => filterT3Threads(overview.threads, filter, contextConfig),
    [overview.threads, filter, contextConfig]
  );

  const bloatCounts = useMemo(() => {
    let active = 0;
    let zombie = 0;
    for (const t of overview.threads) {
      if (t.isSubagent) continue;
      const st = classifyT3ContextStatus(t, contextConfig);
      if (st === "active_warn" || st === "active_critical") active += 1;
      else if (st === "zombie_bloated") zombie += 1;
    }
    return { active, zombie };
  }, [overview.threads, contextConfig]);

  const grouped = useMemo(
    () => (viewMode === "grouped" ? groupT3ThreadsByProject(filtered) : []),
    [filtered, viewMode]
  );

  const orderedVisibleIds = useMemo(() => {
    if (viewMode === "grouped") {
      return grouped.flatMap((g) => g.threads.map((t) => t.threadId));
    }
    return filtered.map((t) => t.threadId);
  }, [filtered, grouped, viewMode]);

  const visibleIdSet = useMemo(() => new Set(orderedVisibleIds), [orderedVisibleIds]);

  // Never operate on hidden/filtered-out items!
  const effectiveSelectedIds = useMemo(
    () => Array.from(selectedIds).filter((id) => visibleIdSet.has(id)),
    [selectedIds, visibleIdSet]
  );

  const selectedCount = effectiveSelectedIds.length;
  const allFilteredSelected =
    orderedVisibleIds.length > 0 && selectedCount === orderedVisibleIds.length;

  const handleRowClick = (id: string, e: MouseEvent) => {
    if (e.shiftKey) {
      e.preventDefault();
      setSelectedIds((prev) =>
        computeShiftRangeSelection(orderedVisibleIds, lastClickedId, id, prev)
      );
      setLastClickedId(id);
      return;
    }
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setLastClickedId(id);
  };

  const toggleSelectAllFiltered = () => {
    if (allFilteredSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(orderedVisibleIds));
    }
  };

  const toggleGroupSelection = (ids: string[]) => {
    const allIn = ids.every((id) => selectedIds.has(id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allIn) ids.forEach((id) => next.delete(id));
      else ids.forEach((id) => next.add(id));
      return next;
    });
  };

  const selectStale = (days: number) => {
    const ids = filtered
      .filter((t) => t.idleDays >= days && !t.isRunning && !t.isPinned)
      .map((t) => t.threadId);
    setSelectedIds(new Set(ids));
    onToast(`已选中 ${ids.length} 条闲置 ≥ ${days} 天的非保护会话`, "info");
  };

  const handleExportSingleOrBatch = async (ids: string[]) => {
    if (ids.length === 0) return;
    if (ids.length === 1) {
      const t = overview.threads.find((x) => x.threadId === ids[0]);
      const safeTitle = (t?.title || "t3-session")
        .replace(/[<>:"/\\|?*]/g, "_")
        .slice(0, 48);
      const filePath = await api.pickSaveMarkdownFile(`${safeTitle}.md`);
      if (!filePath) return;
      try {
        const rep = await api.exportT3ThreadsMarkdown({
          homeOverride,
          threadIds: ids,
          destinationPath: filePath,
          mergeIntoSingleFile: true,
        });
        onToast(rep.summary, "success");
      } catch (err) {
        onToast(`导出失败: ${String(err)}`, "error");
      }
      return;
    }
    setExportModalIds(ids);
  };

  const runBatchExport = async (merge: boolean) => {
    const ids = exportModalIds;
    if (!ids || ids.length === 0) return;
    setExportModalIds(null);
    try {
      const dest = merge
        ? await api.pickSaveMarkdownFile(
            `T3会话汇总-${new Date().toISOString().slice(0, 10)}.md`
          )
        : await api.pickDirectory("选择批量导出 Markdown 的目标文件夹");
      if (!dest) return;
      const rep = await api.exportT3ThreadsMarkdown({
        homeOverride,
        threadIds: ids,
        destinationPath: dest,
        mergeIntoSingleFile: merge,
      });
      onToast(rep.summary, "success");
    } catch (err) {
      onToast(`导出失败: ${String(err)}`, "error");
    }
  };

  const triggerRecordProgress = (t: T3ThreadEntry) => {
    onRecordSessionProgress?.({
      t3ThreadId: t.threadId,
      t3HomeOverride: homeOverride,
      sessionName: t.title,
      projectPath: t.workspaceRoot || null,
      engine: "t3",
      isRunning: t.isRunning,
    });
  };

  const handleImportThreadAsChange = async (t: T3ThreadEntry) => {
    const linkedProj = overview.projects.find(
      (p) => p.projectId === t.projectId
    );
    const projectId = linkedProj?.linkedAiPmProjectId;
    if (!projectId) {
      onToast(
        `「${t.projectTitle}」尚未纳管进 AI 项目管理器，请先在项目页将其纳管后再导入待改项`,
        "info"
      );
      return;
    }
    try {
      let summary: string | null = null;
      try {
        const ext = await api.extractT3ThreadSummary(t.threadId, homeOverride);
        summary = ext.summary;
      } catch {}
      const draft = buildChangeDraftFromT3Thread(t.title, summary);
      const created = await api.createChangeItem({
        projectId,
        title: draft.title,
        description: draft.description,
        kind: "feature",
        priority: "medium",
      });
      await api.updateChangeItem({ id: created.id, status: "in_progress" });
      await onAiPmProjectsChanged?.();
      onToast(`已将线程「${t.title}」导入为项目进行中待改项`, "success");
    } catch (err) {
      onToast(`导入待改项失败: ${String(err)}`, "error");
    }
  };

  // Keyboard shortcuts: Ctrl+A select all, Esc clear/close, Delete batch delete
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (document.querySelector(".fixed.inset-0")) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (
        target?.isContentEditable ||
        tag === "input" ||
        tag === "textarea" ||
        tag === "select"
      ) {
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "a") {
        e.preventDefault();
        setSelectedIds(new Set(orderedVisibleIds));
        return;
      }
      if (e.key === "Escape") {
        if (ctxMenu) setCtxMenu(null);
        else if (previewThread) setPreviewThread(null);
        else if (selectedCount > 0) setSelectedIds(new Set());
        return;
      }
      if (e.key === "Delete" && selectedCount > 0 && !busy) {
        e.preventDefault();
        executeThreadAction(effectiveSelectedIds, "delete", "批量删除会话", {
          danger: true,
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  // Layered confirmation: lightweight reversible actions execute immediately with Undo toast;
  // destructive/costly actions show Dry-Run preview modal first.
  const executeThreadAction = async (
    targetIds: string[],
    action: T3ThreadBatchAction,
    title: string,
    opts?: {
      textArg?: string;
      replaceWith?: string;
      danger?: boolean;
      forceSkipGuard?: boolean;
      skipDryRun?: boolean;
    }
  ) => {
    if (targetIds.length === 0) {
      onToast("请先勾选至少一条会话", "info");
      return;
    }
    const isSingle = targetIds.length === 1;
    const isLightweight = Boolean(LIGHTWEIGHT_UNDO_MAP[action]);
    const useImmediate = opts?.skipDryRun ?? isLightweight;

    const baseReq: T3ThreadBatchRequest = {
      homeOverride,
      threadIds: targetIds,
      action,
      skipRunning: opts?.forceSkipGuard ? false : isSingle && action !== "delete" ? false : skipRunning,
      skipPinned: opts?.forceSkipGuard ? false : isSingle && action !== "delete" ? false : skipPinned,
      dryRun: !useImmediate,
      textArg: opts?.textArg ?? null,
      replaceWith: opts?.replaceWith ?? null,
    };

    if (useImmediate) {
      if (!overview.env.serverOnline) {
        onToast("T3 Code 服务当前离线，请先点击顶部「一键拉起 T3 Code」", "error");
        return;
      }
      onBusyChange(true);
      try {
        const finalReport = await api.runT3ThreadBatch({ ...baseReq, dryRun: false });
        if (targetIds.length > 1) {
          setSelectedIds(new Set());
        }
        await onReload();
        const okIds = finalReport.items
          .filter((it) => it.status === "ok")
          .map((it) => it.id);
        const meta = LIGHTWEIGHT_UNDO_MAP[action];
        if (finalReport.failed > 0) {
          setPendingReport({
            report: finalReport,
            title: `${title} · 部分失败`,
            danger: false,
          });
          onToast(finalReport.summary, "error");
        } else if (okIds.length > 0 && meta) {
          const singleClosedThread =
            okIds.length === 1 &&
            (action === "settle" || action === "archive") &&
            promptProgressOnSessionClose &&
            onRecordSessionProgress
              ? overview.threads.find((t) => t.threadId === okIds[0]) ?? null
              : null;

          if (singleClosedThread && singleClosedThread.itemCount > 0) {
            onToast(
              `已${meta.verb}「${singleClosedThread.title}」`,
              "success",
              {
                label: "记入项目进展",
                onClick: () => triggerRecordProgress(singleClosedThread),
              }
            );
          } else {
            onToast(
              `已${meta.verb} ${okIds.length} 条会话${
                finalReport.skipped > 0 ? `（跳过 ${finalReport.skipped} 条）` : ""
              }`,
              "success",
              {
                label: "撤销",
                onClick: () => {
                  executeThreadAction(okIds, meta.undo, `撤销${meta.verb}`, {
                    forceSkipGuard: true,
                    skipDryRun: true,
                  });
                },
              }
            );
          }
        } else {
          onToast(finalReport.summary, "info");
        }
      } catch (err) {
        onToast(`执行失败: ${String(err)}`, "error");
      } finally {
        onBusyChange(false);
      }
      return;
    }

    // Dry-Run preview for high-risk / destructive / costly operations
    try {
      const preview = await api.runT3ThreadBatch({ ...baseReq, dryRun: true });
      setPendingReport({
        report: preview,
        title,
        danger: Boolean(opts?.danger),
        confirmFn: async () => {
          if (!overview.env.serverOnline) {
            onToast("T3 Code 服务当前离线，请先点击顶部「一键拉起 T3 Code」", "error");
            return;
          }
          onBusyChange(true);
          try {
            const finalReport = await api.runT3ThreadBatch({
              ...baseReq,
              dryRun: false,
            });
            setPendingReport({
              report: finalReport,
              title: `${title} · 完成`,
              danger: false,
            });
            setSelectedIds(new Set());
            setPreviewThread(null);
            await onReload();
            onToast(finalReport.summary, finalReport.failed > 0 ? "error" : "success");
          } catch (err) {
            onToast(`批量执行失败: ${String(err)}`, "error");
          } finally {
            onBusyChange(false);
          }
        },
      });
    } catch (err) {
      onToast(`生成预演失败: ${String(err)}`, "error");
    }
  };

  const openThreadContextMenu = (t: T3ThreadEntry, e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const isInMultiSelection =
      selectedIds.has(t.threadId) && effectiveSelectedIds.length >= 2;

    if (isInMultiSelection) {
      const ids = effectiveSelectedIds;
      setCtxMenu({
        x: e.clientX,
        y: e.clientY,
        header: `批量操作已选 ${ids.length} 条会话`,
        items: [
          {
            id: "b-pin",
            label: "批量置顶",
            icon: <Pin className="h-3.5 w-3.5" />,
            onClick: () => executeThreadAction(ids, "pin", "批量置顶会话"),
          },
          {
            id: "b-unpin",
            label: "批量取消置顶",
            icon: <PinOff className="h-3.5 w-3.5" />,
            onClick: () => executeThreadAction(ids, "unpin", "批量取消置顶"),
          },
          {
          id: "s-import-change",
          label: "导入为项目待改项",
          icon: <PlusCircle className="h-3.5 w-3.5" />,
          onClick: () => void handleImportThreadAsChange(t),
        },
        { id: "d1", divider: true },
          {
            id: "b-settle",
            label: "批量 Settle",
            icon: <CheckCircle2 className="h-3.5 w-3.5" />,
            onClick: () => executeThreadAction(ids, "settle", "批量 Settle 会话"),
          },
          {
            id: "b-unsettle",
            label: "批量取消 Settle",
            icon: <RotateCcw className="h-3.5 w-3.5" />,
            onClick: () => executeThreadAction(ids, "unsettle", "批量取消 Settle"),
          },
          {
            id: "b-archive",
            label: "批量归档",
            icon: <Archive className="h-3.5 w-3.5" />,
            onClick: () => executeThreadAction(ids, "archive", "批量归档会话"),
          },
          {
            id: "b-unarchive",
            label: "批量恢复归档",
            icon: <ArchiveRestore className="h-3.5 w-3.5" />,
            onClick: () => executeThreadAction(ids, "unarchive", "批量恢复归档"),
          },
          { id: "d2", divider: true },
          {
            id: "b-rename",
            label: "批量重命名...",
            icon: <Edit3 className="h-3.5 w-3.5" />,
            onClick: () => setRenameTargetIds(ids),
          },
          {
            id: "b-broadcast",
            label: "批量群发指令...",
            icon: <Send className="h-3.5 w-3.5" />,
            onClick: () => setBroadcastTargetIds(ids),
          },
          {
            id: "b-interrupt",
            label: "批量中断运行",
            icon: <Square className="h-3.5 w-3.5" />,
            onClick: () => executeThreadAction(ids, "interrupt", "批量中断运行中会话"),
          },
          {
            id: "b-export",
            label: `批量导出 Markdown (${ids.length} 条)...`,
            icon: <Download className="h-3.5 w-3.5" />,
            onClick: () => handleExportSingleOrBatch(ids),
          },
          { id: "d3", divider: true },
          {
            id: "b-clear",
            label: "清空当前多选",
            icon: <X className="h-3.5 w-3.5" />,
            onClick: () => setSelectedIds(new Set()),
          },
          {
            id: "b-delete",
            label: `批量删除 (${ids.length} 条)...`,
            icon: <Trash2 className="h-3.5 w-3.5" />,
            danger: true,
            onClick: () =>
              executeThreadAction(ids, "delete", "批量删除会话", { danger: true }),
          },
        ],
      });
      return;
    }

    // Single-thread context menu
    setCtxMenu({
      x: e.clientX,
      y: e.clientY,
      header: t.title || "(无标题会话)",
      items: [
        {
          id: "s-preview",
          label: "查看对话内容预览",
          icon: <Eye className="h-3.5 w-3.5" />,
          onClick: () => setPreviewThread(t),
        },
        {
          id: "s-export-md",
          label: "导出为 Markdown...",
          icon: <Download className="h-3.5 w-3.5" />,
          onClick: () => handleExportSingleOrBatch([t.threadId]),
        },
        ...(onRecordSessionProgress
          ? [
              {
                id: "s-progress",
                label: "沉淀为项目进展日志（纳入周报）...",
                icon: <FileText className="h-3.5 w-3.5" />,
                onClick: () => triggerRecordProgress(t),
              },
            ]
          : []),
        {
          id: "s-open-t3",
          label: "在 T3 Code 中打开该会话",
          icon: <ExternalLink className="h-3.5 w-3.5" />,
          onClick: () =>
            api
              .focusT3AppWindow(homeOverride, t.workspaceRoot || null, t.threadId)
              .then((msg) => onToast(msg, "success"))
              .catch((err) => onToast(String(err), "error")),
        },
        ...(t.workspaceRoot
          ? [
              {
                id: "s-open-dir",
                label: "在资源管理器打开目录",
                icon: <FolderOpen className="h-3.5 w-3.5" />,
                onClick: () =>
                  api
                    .openInExplorer(t.workspaceRoot)
                    .catch((err) => onToast(String(err), "error")),
              },
            ]
          : []),
        {
          id: "s-import-change",
          label: "导入为项目待改项",
          icon: <PlusCircle className="h-3.5 w-3.5" />,
          onClick: () => void handleImportThreadAsChange(t),
        },
        { id: "d1", divider: true },
        {
          id: "s-pin",
          label: t.isPinned ? "取消置顶" : "置顶会话",
          icon: t.isPinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />,
          onClick: () =>
            executeThreadAction(
              [t.threadId],
              t.isPinned ? "unpin" : "pin",
              t.isPinned ? "取消置顶" : "置顶会话"
            ),
        },
        {
          id: "s-settle",
          label: t.isSettled ? "取消 Settle（移回活跃）" : "标记 Settle",
          icon: t.isSettled ? (
            <RotateCcw className="h-3.5 w-3.5" />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5" />
          ),
          onClick: () =>
            executeThreadAction(
              [t.threadId],
              t.isSettled ? "unsettle" : "settle",
              t.isSettled ? "取消 Settle" : "标记 Settle"
            ),
        },
        {
          id: "s-archive",
          label: t.isArchived ? "恢复归档" : "归档会话",
          icon: t.isArchived ? (
            <ArchiveRestore className="h-3.5 w-3.5" />
          ) : (
            <Archive className="h-3.5 w-3.5" />
          ),
          onClick: () =>
            executeThreadAction(
              [t.threadId],
              t.isArchived ? "unarchive" : "archive",
              t.isArchived ? "恢复归档" : "归档会话"
            ),
        },
        {
          id: "s-rename",
          label: "重命名...",
          icon: <Edit3 className="h-3.5 w-3.5" />,
          onClick: () => setRenameTargetIds([t.threadId]),
        },
        ...(t.isRunning
          ? [
              {
                id: "s-interrupt",
                label: "中断当前运行",
                icon: <Square className="h-3.5 w-3.5" />,
                onClick: () =>
                  executeThreadAction([t.threadId], "interrupt", "中断运行中会话"),
              },
            ]
          : []),
        { id: "d2", divider: true },
        {
          id: "s-copy-id",
          label: "复制会话 ID",
          icon: <Copy className="h-3.5 w-3.5" />,
          onClick: () =>
            copyTextToClipboard(t.threadId)
              .then(() => onToast("已复制会话 ID", "success"))
              .catch((err) => onToast(String(err), "error")),
        },
        {
          id: "s-filter-proj",
          label: `仅看「${t.projectTitle}」的会话`,
          icon: <FolderKanban className="h-3.5 w-3.5" />,
          onClick: () =>
            setFilter((f) => ({ ...f, projectId: t.projectId, statusFilter: "all" })),
        },
        { id: "d3", divider: true },
        {
          id: "s-delete",
          label: "删除该会话...",
          icon: <Trash2 className="h-3.5 w-3.5" />,
          danger: true,
          onClick: () =>
            executeThreadAction([t.threadId], "delete", "删除会话", {
              danger: true,
              forceSkipGuard: true,
            }),
        },
      ],
    });
  };

  const handlePreviewBatchStart = async () => {
    if (startProjectIds.size === 0 || !startMessage.trim()) {
      onToast("请至少选择一个项目并输入初始指令", "info");
      return;
    }
    const [prov, model] = startModelKey ? startModelKey.split("::") : [null, null];
    const req = {
      homeOverride,
      projectIds: Array.from(startProjectIds),
      message: startMessage.trim(),
      title: startTitle.trim() || null,
      provider: prov || null,
      model: model || null,
      worktreeBase: startWorktreeBase.trim() || null,
      branchPrefix: startBranchPrefix.trim() || null,
      dryRun: true,
    };
    try {
      const preview = await api.runT3BatchStartThreads(req);
      setBatchStartOpen(false);
      setPendingReport({
        report: preview,
        title: "跨项目批量新建会话",
        danger: false,
        confirmFn: async () => {
          if (!overview.env.serverOnline) {
            onToast("T3 Code 服务离线，请先拉起 T3 Code", "error");
            return;
          }
          onBusyChange(true);
          try {
            const finalReport = await api.runT3BatchStartThreads({
              ...req,
              dryRun: false,
            });
            setPendingReport({
              report: finalReport,
              title: "跨项目批量新建会话 · 完成",
              danger: false,
            });
            await onReload();
            onToast(finalReport.summary, finalReport.failed > 0 ? "error" : "success");
          } catch (err) {
            onToast(`批量新建失败: ${String(err)}`, "error");
          } finally {
            onBusyChange(false);
          }
        },
      });
    } catch (err) {
      onToast(`预演失败: ${String(err)}`, "error");
    }
  };

  const renderThreadRow = (t: T3ThreadEntry, showProjectBadge: boolean) => {
    const checked = selectedIds.has(t.threadId);
    const ctxStatus = classifyT3ContextStatus(t, contextConfig);
    const ctxUsedLabel = formatContextTokensCompact(t.contextUsedTokens);
    const ctxMaxLabel = formatContextTokensCompact(t.contextMaxTokens);
    const hasCtx = t.contextUsedTokens != null && t.contextUsedTokens > 0;
    return (
      <div
        key={t.threadId}
        onClick={(e) => handleRowClick(t.threadId, e)}
        onContextMenu={(e) => openThreadContextMenu(t, e)}
        className={`group flex cursor-pointer select-none items-center gap-3 rounded-xl border px-3.5 py-2.5 transition ${
          checked
            ? "border-[var(--accent)] bg-[var(--accent-soft)]/50"
            : "border-[var(--border-hairline)] bg-[var(--surface-panel)] hover:border-[var(--border-strong)]"
        }`}
      >
        <input
          type="checkbox"
          checked={checked}
          onChange={() => {}}
          onClick={(e) => {
            e.stopPropagation();
            handleRowClick(t.threadId, e);
          }}
          className="rounded"
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
              {t.title || "(无标题会话)"}
            </span>
            {t.isRunning && (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                <Play className="h-2.5 w-2.5 fill-current" /> 运行中
              </span>
            )}
            {t.isPinned && (
              <span className="rounded-full bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 dark:text-violet-300">
                已置顶
              </span>
            )}
            {t.isSettled && (
              <span className="rounded-full bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent)]">
                Settled
              </span>
            )}
            {t.isArchived && (
              <span className="rounded-full bg-zinc-500/15 px-1.5 py-0.5 text-[10px] font-medium text-zinc-600 dark:text-zinc-400">
                已归档
              </span>
            )}
            {t.isSubagent && (
              <span className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                Subagent
              </span>
            )}
            {hasCtx && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  api
                    .focusT3AppWindow(homeOverride, t.workspaceRoot || null, t.threadId)
                    .then((msg) => onToast(msg, "success"))
                    .catch((err) => onToast(String(err), "error"));
                }}
                title={
                  ctxStatus === "zombie_bloated"
                    ? `当前上下文 ${ctxUsedLabel}${ctxMaxLabel !== "—" ? ` / ${ctxMaxLabel}` : ""} · 闲置 ${t.idleDays} 天，建议零成本 Settle 归档（点击在 T3 中打开）`
                    : ctxStatus === "active_critical"
                    ? `当前上下文 ${ctxUsedLabel}${ctxMaxLabel !== "—" ? ` / ${ctxMaxLabel}` : ""} · 已超红线，点击直跳 T3 执行 /compact 或 handoff`
                    : ctxStatus === "active_warn"
                    ? `当前上下文 ${ctxUsedLabel}${ctxMaxLabel !== "—" ? ` / ${ctxMaxLabel}` : ""} · 已达预警线，点击直跳 T3 查看`
                    : `当前上下文 ${ctxUsedLabel}${ctxMaxLabel !== "—" ? ` / ${ctxMaxLabel}` : ""}（点击在 T3 中打开）`
                }
                className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold transition ${
                  ctxStatus === "active_critical"
                    ? "bg-rose-500/18 text-rose-700 ring-1 ring-rose-500/35 hover:bg-rose-500/30 dark:text-rose-300"
                    : ctxStatus === "active_warn"
                    ? "bg-amber-500/18 text-amber-800 ring-1 ring-amber-500/35 hover:bg-amber-500/30 dark:text-amber-300"
                    : ctxStatus === "zombie_bloated"
                    ? "bg-violet-500/18 text-violet-700 ring-1 ring-violet-500/35 hover:bg-violet-500/30 dark:text-violet-300"
                    : "bg-[var(--surface-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {ctxUsedLabel}
                {ctxStatus === "zombie_bloated" ? " · 僵尸" : ""}
              </button>
            )}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
            {showProjectBadge && (
              <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-medium text-[var(--text-secondary)]">
                {t.projectTitle}
              </span>
            )}
            <span>
              {providerDisplayLabel(t.provider)}
              {t.model ? ` · ${t.model}` : ""}
            </span>
            {t.branch && (
              <span className="inline-flex items-center gap-0.5 font-mono text-[10px]">
                <GitBranch className="h-3 w-3" /> {t.branch}
              </span>
            )}
            {t.itemCount > 0 && <span>{t.itemCount} 条记录</span>}
            <span>闲置 {t.idleDays} 天</span>
            <span>更新于 {formatRelativeTime(t.updatedAt)}</span>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {/* Hover Quick Preview */}
          <button
            type="button"
            title="预览最近对话内容（防误删）"
            onClick={(e) => {
              e.stopPropagation();
              setPreviewThread(t);
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] opacity-75 transition hover:border-[var(--accent)] hover:text-[var(--accent)] group-hover:opacity-100"
          >
            <Eye className="h-3 w-3" /> 预览
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Smart Cleanup Diagnostic Card */}
      <T3SmartCleanupCard
        overview={overview}
        contextConfig={contextConfig}
        busy={busy}
        onSelectThreadIds={(ids, msg) => {
          setSearchMode("title");
          setFilter((f) => ({
            ...f,
            statusFilter: "all",
            projectId: "all",
            query: "",
            sortBy: "context_desc",
          }));
          setSelectedIds(new Set(ids));
          onToast(msg, "info");
        }}
        onRunThreadCleanup={(ids, action, title, danger) =>
          executeThreadAction(ids, action, title, { danger })
        }
        onRunProjectCleanup={(ids, action, title, danger) =>
          onRunProjectCleanup?.(ids, action, title, danger)
        }
      />

      {/* Filter & Safety Bar */}
      <div className="shrink-0 space-y-2.5 border-b border-[var(--border-hairline)] bg-[var(--surface-base)] px-5 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex min-w-[240px] flex-1 items-center">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              data-search-input
              value={filter.query}
              onChange={(e) => setFilter((f) => ({ ...f, query: e.target.value }))}
              placeholder={
                searchMode === "fulltext"
                  ? "全文检索 2 万+ 条聊天正文关键词..."
                  : "搜索会话标题、项目、分支、模型、ID..."
              }
              className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] py-1.5 pr-24 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
            />
            <button
              type="button"
              onClick={() =>
                setSearchMode((m) => (m === "title" ? "fulltext" : "title"))
              }
              title="切换「搜标题」或「跨全部消息搜正文」"
              className={`absolute right-1 inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10px] font-semibold transition ${
                searchMode === "fulltext"
                  ? "bg-[var(--accent)] text-white"
                  : "bg-[var(--surface-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <FileSearch className="h-3 w-3" />
              {searchMode === "fulltext" ? "搜正文" : "搜标题"}
            </button>
          </div>

          <select
            value={filter.projectId}
            onChange={(e) => setFilter((f) => ({ ...f, projectId: e.target.value }))}
            className="max-w-[170px] rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
          >
            <option value="all">全部项目 ({overview.projects.length})</option>
            {overview.projects.map((p) => (
              <option key={p.projectId} value={p.projectId}>
                {p.title} ({p.threadCount})
              </option>
            ))}
          </select>

          <select
            value={filter.provider}
            onChange={(e) => setFilter((f) => ({ ...f, provider: e.target.value }))}
            className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
          >
            <option value="all">全部引擎</option>
            {providers.map((p) => (
              <option key={p} value={p}>
                {providerDisplayLabel(p)}
              </option>
            ))}
          </select>

          <select
            value={filter.minIdleDays}
            onChange={(e) =>
              setFilter((f) => ({ ...f, minIdleDays: Number(e.target.value) }))
            }
            className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
          >
            <option value={0}>不限闲置</option>
            <option value={3}>闲置 ≥ 3 天</option>
            <option value={7}>闲置 ≥ 7 天</option>
            <option value={14}>闲置 ≥ 14 天</option>
            <option value={30}>闲置 ≥ 30 天</option>
          </select>

          <select
            value={filter.sortBy ?? "updated_desc"}
            onChange={(e) =>
              setFilter((f) => ({ ...f, sortBy: e.target.value as ThreadSortKey }))
            }
            className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
          >
            <option value="updated_desc">按最近更新</option>
            <option value="context_desc">按上下文最大</option>
            <option value="idle_desc">按闲置最久</option>
            <option value="items_desc">按消息最多</option>
            <option value="project_asc">按项目归类</option>
            <option value="title_asc">按标题排序</option>
          </select>

          {/* Flat / Grouped toggle */}
          <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setViewMode("flat")}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-1 ${
                viewMode === "flat"
                  ? "bg-[var(--accent-soft)] font-semibold text-[var(--accent)]"
                  : "text-[var(--text-secondary)]"
              }`}
            >
              <List className="h-3 w-3" /> 平铺
            </button>
            <button
              type="button"
              onClick={() => setViewMode("grouped")}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-1 ${
                viewMode === "grouped"
                  ? "bg-[var(--accent-soft)] font-semibold text-[var(--accent)]"
                  : "text-[var(--text-secondary)]"
              }`}
            >
              <FolderKanban className="h-3 w-3" /> 分组
            </button>
          </div>

          <button
            type="button"
            onClick={() => setBatchStartOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-white transition hover:brightness-110"
          >
            <PlusCircle className="h-3.5 w-3.5" />
            批量新建
          </button>
        </div>

        {/* Status pills + Safety toggles */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1">
            {(
              [
                ["active", `活跃 (${overview.activeThreads})`],
                ["bloated_active", `活跃膨胀 (${bloatCounts.active})`],
                ["bloated_zombie", `僵尸膨胀 (${bloatCounts.zombie})`],
                ["settled", `已 Settle (${overview.settledThreads})`],
                ["running", `运行中 (${overview.runningThreads})`],
                ["pinned", "已置顶"],
                ["archived", `已归档 (${overview.archivedThreads})`],
                ["all", `全部 (${overview.totalThreads})`],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() =>
                  setFilter((f) => ({
                    ...f,
                    statusFilter: val,
                    sortBy:
                      val === "bloated_active" || val === "bloated_zombie"
                        ? "context_desc"
                        : f.sortBy,
                  }))
                }
                className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                  filter.statusFilter === val
                    ? "bg-[var(--accent-soft)] text-[var(--accent)] ring-1 ring-[var(--accent-border)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                }`}
              >
                {label}
              </button>
            ))}

            <button
              type="button"
              onClick={() => selectStale(7)}
              className="ml-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
            >
              快选闲置≥7天
            </button>

            {viewMode === "grouped" && grouped.length > 0 && (
              <button
                type="button"
                onClick={() =>
                  setCollapsedProjects(
                    collapsedProjects.size === grouped.length
                      ? new Set()
                      : new Set(grouped.map((g) => g.projectId))
                  )
                }
                className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] text-[var(--text-secondary)]"
              >
                {collapsedProjects.size === grouped.length ? "全部展开" : "全部折叠"}
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3 text-[11px] text-[var(--text-secondary)]">
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={filter.hideSubagents}
                onChange={(e) =>
                  setFilter((f) => ({ ...f, hideSubagents: e.target.checked }))
                }
              />
              隐藏子代理
            </label>
            <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
              <Shield className="h-3.5 w-3.5" />
              安全护栏:
            </span>
            <label className="inline-flex cursor-pointer items-center gap-1">
              <input
                type="checkbox"
                checked={skipRunning}
                onChange={(e) => setSkipRunning(e.target.checked)}
              />
              保护运行中
            </label>
            <label className="inline-flex cursor-pointer items-center gap-1">
              <input
                type="checkbox"
                checked={skipPinned}
                onChange={(e) => setSkipPinned(e.target.checked)}
              />
              保护已置顶
            </label>
          </div>
        </div>
      </div>

      {/* Batch Action Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-5 py-2">
        <div className="flex items-center gap-2 text-xs">
          <label className="inline-flex cursor-pointer items-center gap-1.5 font-medium text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={allFilteredSelected}
              onChange={toggleSelectAllFiltered}
              className="rounded"
            />
            全选当前 ({filtered.length})
          </label>
          <span className="hidden text-[10px] text-[var(--text-muted)] xl:inline">
            支持 Shift 连选与右键快捷菜单
          </span>
          {selectedCount > 0 && (
            <>
              <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[11px] font-semibold text-[var(--accent)]">
                已选 {selectedCount} 条
              </span>
              <button
                type="button"
                onClick={() => setSelectedIds(new Set())}
                className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                清空
              </button>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={busy || selectedCount === 0}
            onClick={() =>
              executeThreadAction(effectiveSelectedIds, "archive", "批量归档会话")
            }
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:border-[var(--accent)] disabled:opacity-40"
          >
            <Archive className="h-3.5 w-3.5" /> 归档
          </button>
          <button
            type="button"
            disabled={busy || selectedCount === 0}
            onClick={() =>
              executeThreadAction(effectiveSelectedIds, "unarchive", "批量恢复归档")
            }
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:border-[var(--accent)] disabled:opacity-40"
          >
            <ArchiveRestore className="h-3.5 w-3.5" /> 恢复
          </button>
          <button
            type="button"
            disabled={busy || selectedCount === 0}
            onClick={() =>
              executeThreadAction(effectiveSelectedIds, "settle", "批量 Settle 会话")
            }
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:border-[var(--accent)] disabled:opacity-40"
          >
            <CheckCircle2 className="h-3.5 w-3.5" /> Settle
          </button>
          <button
            type="button"
            disabled={busy || selectedCount === 0}
            onClick={() =>
              executeThreadAction(effectiveSelectedIds, "unsettle", "批量取消 Settle")
            }
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:border-[var(--accent)] disabled:opacity-40"
          >
            <RotateCcw className="h-3.5 w-3.5" /> 取消 Settle
          </button>
          <button
            type="button"
            disabled={busy || selectedCount === 0}
            onClick={() =>
              executeThreadAction(effectiveSelectedIds, "pin", "批量置顶会话")
            }
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:border-[var(--accent)] disabled:opacity-40"
          >
            <Pin className="h-3.5 w-3.5" /> 置顶
          </button>
          <button
            type="button"
            disabled={busy || selectedCount === 0}
            onClick={() =>
              executeThreadAction(effectiveSelectedIds, "unpin", "批量取消置顶")
            }
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:border-[var(--accent)] disabled:opacity-40"
          >
            <PinOff className="h-3.5 w-3.5" /> 取消置顶
          </button>
          <button
            type="button"
            disabled={busy || selectedCount === 0}
            onClick={() => setRenameTargetIds(effectiveSelectedIds)}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:border-[var(--accent)] disabled:opacity-40"
          >
            <Edit3 className="h-3.5 w-3.5" /> 重命名
          </button>
          <button
            type="button"
            disabled={busy || selectedCount === 0}
            onClick={() => setBroadcastTargetIds(effectiveSelectedIds)}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-1 text-[11px] font-medium text-[var(--accent)] transition hover:bg-[var(--accent-soft-hover)] disabled:opacity-40"
          >
            <Send className="h-3.5 w-3.5" /> 群发
          </button>
          <button
            type="button"
            disabled={busy || selectedCount === 0}
            onClick={() =>
              executeThreadAction(effectiveSelectedIds, "interrupt", "批量中断运行中会话")
            }
            className="inline-flex items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[11px] font-medium text-amber-700 transition hover:bg-amber-500/20 disabled:opacity-40 dark:text-amber-300"
          >
            <Square className="h-3.5 w-3.5" /> 中断
          </button>
          <button
            type="button"
            disabled={busy || selectedCount === 0}
            onClick={() => handleExportSingleOrBatch(effectiveSelectedIds)}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:border-[var(--accent)] disabled:opacity-40"
          >
            <Download className="h-3.5 w-3.5" /> 导出MD
          </button>
          <button
            type="button"
            disabled={busy || selectedCount === 0}
            onClick={() =>
              executeThreadAction(effectiveSelectedIds, "delete", "批量删除会话", {
                danger: true,
              })
            }
            className="inline-flex items-center gap-1 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2 py-1 text-[11px] font-medium text-rose-700 transition hover:bg-rose-500/20 disabled:opacity-40 dark:text-rose-300"
          >
            <Trash2 className="h-3.5 w-3.5" /> 删除
          </button>
        </div>
      </div>

      {/* Thread List (Full-Text Search Results OR Flat / Grouped) */}
      <div className="flex-1 overflow-y-auto px-5 py-3">
        {searchMode === "fulltext" && filter.query.trim().length > 0 ? (
          ftsLoading ? (
            <div className="flex h-48 items-center justify-center text-xs text-[var(--text-muted)]">
              正在检索全部 T3 Code 对话正文...
            </div>
          ) : ftsHits.length === 0 ? (
            <div className="flex h-48 items-center justify-center rounded-xl border border-dashed border-[var(--border-hairline)] text-xs text-[var(--text-muted)]">
              未在聊天正文中找到包含「{filter.query.trim()}」的会话
            </div>
          ) : (
            <div className="space-y-2">
              <div className="text-[11px] text-[var(--text-muted)]">
                全文正文命中 {ftsHits.length} 个会话（点击卡片直接打开对话预览抽屉）
              </div>
              {ftsHits.map((hit) => {
                const matchedThread = overview.threads.find(
                  (t) => t.threadId === hit.threadId
                );
                return (
                  <div
                    key={hit.threadId}
                    onClick={() => {
                      if (matchedThread) setPreviewThread(matchedThread);
                    }}
                    onContextMenu={(e) => {
                      if (matchedThread) openThreadContextMenu(matchedThread, e);
                    }}
                    className="cursor-pointer rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3.5 py-2.5 transition hover:border-[var(--accent)]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                          {hit.projectTitle}
                        </span>
                        <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                          {hit.threadTitle}
                        </span>
                        <span className="rounded-full bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent)]">
                          命中 {hit.matchCount} 处
                        </span>
                      </div>
                      <span className="text-[10px] text-[var(--text-muted)]">
                        {formatRelativeTime(hit.matchedAt)}
                      </span>
                    </div>
                    <div className="mt-1.5 rounded-lg bg-[var(--surface-base)] px-2.5 py-1.5 font-mono text-[11px] leading-relaxed text-[var(--text-secondary)]">
                      <span className="mr-1.5 rounded bg-[var(--surface-subtle)] px-1 py-0.5 text-[9px] uppercase">
                        {hit.role === "user" ? "用户" : "助手"}
                      </span>
                      <HighlightSnippet text={hit.snippet} query={filter.query} />
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : filtered.length === 0 ? (
          <div className="flex h-48 flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-hairline)] text-xs text-[var(--text-muted)]">
            没有符合当前筛选条件的 T3 Code 会话
          </div>
        ) : viewMode === "flat" ? (
          <div className="space-y-1.5">
            {filtered.map((t) => renderThreadRow(t, true))}
          </div>
        ) : (
          <div className="space-y-3">
            {grouped.map((g) => {
              const collapsed = collapsedProjects.has(g.projectId);
              const groupIds = g.threads.map((t) => t.threadId);
              const selectedInGroup = groupIds.filter((id) => selectedIds.has(id)).length;
              const allInGroup = selectedInGroup === groupIds.length && groupIds.length > 0;
              return (
                <div
                  key={g.projectId}
                  className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)]"
                >
                  <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3.5 py-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={allInGroup}
                        onChange={() => toggleGroupSelection(groupIds)}
                        className="rounded"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setCollapsedProjects((prev) => {
                            const next = new Set(prev);
                            if (next.has(g.projectId)) next.delete(g.projectId);
                            else next.add(g.projectId);
                            return next;
                          })
                        }
                        className="flex min-w-0 items-center gap-1.5 text-left"
                      >
                        {collapsed ? (
                          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                        )}
                        <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                          {g.projectTitle}
                        </span>
                        <span className="rounded-full bg-[var(--surface-subtle)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                          {g.threads.length} 条
                        </span>
                        {g.activeCount > 0 && (
                          <span className="rounded-full bg-emerald-500/12 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
                            活跃 {g.activeCount}
                          </span>
                        )}
                        {selectedInGroup > 0 && (
                          <span className="rounded-full bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--accent)]">
                            已选 {selectedInGroup}
                          </span>
                        )}
                      </button>
                    </div>
                    <span className="hidden truncate font-mono text-[10px] text-[var(--text-muted)] md:inline">
                      {g.workspaceRoot}
                    </span>
                  </div>
                  {!collapsed && (
                    <div className="space-y-1.5 p-2">
                      {g.threads.map((t) => renderThreadRow(t, false))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Rename Modal */}
      {renameTargetIds && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5 shadow-2xl">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                重命名 ({renameTargetIds.length} 条会话)
              </h3>
              <button
                type="button"
                onClick={() => setRenameTargetIds(null)}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 text-xs">
              <div className="flex gap-1.5">
                {(
                  [
                    ["rename_prefix", "加前缀"],
                    ["rename_suffix", "加后缀"],
                    ["rename_replace", "关键词替换"],
                  ] as const
                ).map(([m, label]) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setRenameMode(m)}
                    className={`flex-1 rounded-lg border px-2.5 py-1.5 font-medium ${
                      renameMode === m
                        ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                        : "border-[var(--border-hairline)] text-[var(--text-secondary)]"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <input
                type="text"
                value={renameText}
                onChange={(e) => setRenameText(e.target.value)}
                placeholder={
                  renameMode === "rename_replace"
                    ? "要查找的关键词"
                    : "要追加的文本（如 [已验收] ）"
                }
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs text-[var(--text-primary)]"
              />
              {renameMode === "rename_replace" && (
                <input
                  type="text"
                  value={renameReplaceWith}
                  onChange={(e) => setRenameReplaceWith(e.target.value)}
                  placeholder="替换为（留空则删除匹配词）"
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs text-[var(--text-primary)]"
                />
              )}
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setRenameTargetIds(null)}
                  className="rounded-lg border border-[var(--border-hairline)] px-3 py-1.5 text-[var(--text-secondary)]"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const ids = renameTargetIds;
                    setRenameTargetIds(null);
                    executeThreadAction(ids, renameMode, "批量重命名会话", {
                      textArg: renameText,
                      replaceWith: renameReplaceWith,
                    });
                  }}
                  className="rounded-lg bg-[var(--accent)] px-4 py-1.5 font-semibold text-white"
                >
                  Dry-Run 预演
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Broadcast Message Modal */}
      {broadcastTargetIds && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-lg rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5 shadow-2xl">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                批量群发指令 ({broadcastTargetIds.length} 条会话)
              </h3>
              <button
                type="button"
                onClick={() => setBroadcastTargetIds(null)}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mb-2 text-[11px] text-[var(--text-muted)]">
              将通过官方 <code className="font-mono">t3 thread send</code> 串行发送，安全护栏会默认跳过运行中/已置顶会话。
            </p>
            <textarea
              rows={5}
              value={broadcastText}
              onChange={(e) => setBroadcastText(e.target.value)}
              placeholder="输入要群发给所选会话的指令内容..."
              className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3 text-xs text-[var(--text-primary)]"
            />
            <div className="mt-3 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setBroadcastTargetIds(null)}
                className="rounded-lg border border-[var(--border-hairline)] px-3 py-1.5 text-xs text-[var(--text-secondary)]"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  const ids = broadcastTargetIds;
                  setBroadcastTargetIds(null);
                  executeThreadAction(ids, "send_message", "批量群发指令", {
                    textArg: broadcastText,
                  });
                }}
                className="rounded-lg bg-[var(--accent)] px-4 py-1.5 text-xs font-semibold text-white"
              >
                Dry-Run 预演
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Batch Start Threads Modal */}
      {batchStartOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs">
          <div className="flex max-h-[85vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl">
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-3.5">
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                跨项目批量新建会话
              </h3>
              <button
                type="button"
                onClick={() => setBatchStartOpen(false)}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 space-y-3 overflow-y-auto p-5 text-xs">
              <div>
                <div className="mb-1.5 flex items-center justify-between font-medium text-[var(--text-primary)]">
                  <span>选择目标项目 ({startProjectIds.size})</span>
                  <button
                    type="button"
                    onClick={() =>
                      setStartProjectIds(
                        startProjectIds.size === overview.projects.length
                          ? new Set()
                          : new Set(overview.projects.map((p) => p.projectId))
                      )
                    }
                    className="text-[11px] text-[var(--accent)]"
                  >
                    {startProjectIds.size === overview.projects.length ? "清空" : "全选"}
                  </button>
                </div>
                <div className="max-h-36 space-y-1 overflow-y-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-2">
                  {overview.projects.map((p) => (
                    <label
                      key={p.projectId}
                      className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 hover:bg-[var(--surface-subtle)]"
                    >
                      <input
                        type="checkbox"
                        checked={startProjectIds.has(p.projectId)}
                        onChange={() =>
                          setStartProjectIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(p.projectId)) next.delete(p.projectId);
                            else next.add(p.projectId);
                            return next;
                          })
                        }
                      />
                      <span className="truncate font-medium text-[var(--text-primary)]">
                        {p.title}
                      </span>
                      <span className="truncate text-[10px] text-[var(--text-muted)]">
                        {p.workspaceRoot}
                      </span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                    统一标题（可选）
                  </label>
                  <input
                    type="text"
                    value={startTitle}
                    onChange={(e) => setStartTitle(e.target.value)}
                    placeholder="留空则按消息首行自动生成"
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                    指定模型（可选）
                  </label>
                  <select
                    value={startModelKey}
                    onChange={(e) => setStartModelKey(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs"
                  >
                    <option value="">沿用项目默认模型</option>
                    {overview.availableModels.map((m) => (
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

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                    Worktree 基准分支（可选，留空则在主目录）
                  </label>
                  <input
                    type="text"
                    value={startWorktreeBase}
                    onChange={(e) => setStartWorktreeBase(e.target.value)}
                    placeholder="如 origin/main 或 master"
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                    新分支前缀（可选）
                  </label>
                  <input
                    type="text"
                    value={startBranchPrefix}
                    onChange={(e) => setStartBranchPrefix(e.target.value)}
                    placeholder="如 chore/batch"
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                  初始指令内容 *
                </label>
                <textarea
                  rows={4}
                  value={startMessage}
                  onChange={(e) => setStartMessage(e.target.value)}
                  placeholder="输入发送给每个新会话的首轮指令..."
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-2.5 text-xs"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 border-t border-[var(--border-hairline)] px-5 py-3">
              <button
                type="button"
                onClick={() => setBatchStartOpen(false)}
                className="rounded-lg border border-[var(--border-hairline)] px-3 py-1.5 text-xs text-[var(--text-secondary)]"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handlePreviewBatchStart}
                className="rounded-lg bg-[var(--accent)] px-4 py-1.5 text-xs font-semibold text-white"
              >
                Dry-Run 预演
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Batch Export Choice Modal */}
      {exportModalIds && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5 shadow-2xl">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                批量导出 Markdown ({exportModalIds.length} 条会话)
              </h3>
              <button
                type="button"
                onClick={() => setExportModalIds(null)}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mb-3 text-xs text-[var(--text-secondary)]">
              请选择导出方式（将完整读取每条会话的全部历史消息）：
            </p>
            <div className="grid grid-cols-2 gap-2.5 text-xs">
              <button
                type="button"
                onClick={() => runBatchExport(false)}
                className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3 text-left transition hover:border-[var(--accent)]"
              >
                <div className="font-semibold text-[var(--text-primary)]">
                  逐条输出到文件夹
                </div>
                <div className="mt-1 text-[11px] text-[var(--text-muted)]">
                  按「日期-项目-标题.md」生成独立文件，方便归档进 Obsidian / 知识库
                </div>
              </button>
              <button
                type="button"
                onClick={() => runBatchExport(true)}
                className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3 text-left transition hover:border-[var(--accent)]"
              >
                <div className="font-semibold text-[var(--text-primary)]">
                  合并为 1 份汇总 MD
                </div>
                <div className="mt-1 text-[11px] text-[var(--text-muted)]">
                  把所选会话按分隔线拼入单个 Markdown，适合发给同事或投喂 AI 复盘
                </div>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Context Menu */}
      <T3ContextMenu menu={ctxMenu} onClose={() => setCtxMenu(null)} />

      {/* Thread Content Preview Drawer */}
      <T3ThreadPreviewDrawer
        thread={previewThread}
        homeOverride={homeOverride}
        onClose={() => setPreviewThread(null)}
        onQuickAction={(action, t) =>
          executeThreadAction([t.threadId], action, `操作会话：${t.title}`, {
            danger: action === "delete",
            forceSkipGuard: true,
          })
        }
        onExportMarkdown={(t) => handleExportSingleOrBatch([t.threadId])}
        onRecordProgress={onRecordSessionProgress ? triggerRecordProgress : undefined}
        onToast={onToast}
      />

      {/* Dry-Run & Result Modal */}
      <BatchReportModal
        report={pendingReport?.report ?? null}
        title={pendingReport?.title ?? ""}
        confirmDanger={pendingReport?.danger}
        executing={busy}
        onConfirmExecute={pendingReport?.confirmFn}
        onClose={() => setPendingReport(null)}
      />
    </div>
  );
}
