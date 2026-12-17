import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Copy,
  ExternalLink,
  FolderDown,
  FolderOpen,
  FolderPlus,
  MessageSquare,
  Pin,
  PinOff,
  Search,
  Settings2,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState, type MouseEvent } from "react";
import { api, copyTextToClipboard } from "../../api";
import { computeShiftRangeSelection, filterT3Projects } from "../../lib/t3codeUtils";
import type {
  T3BatchActionReport,
  T3Overview,
  T3ProjectBatchAction,
  T3ProjectBatchRequest,
  T3ProjectEntry,
} from "../../types";
import type { T3ToastFn } from "../T3CodePage";
import { BatchReportModal } from "./BatchReportModal";
import { T3ContextMenu, type ContextMenuState } from "./T3ContextMenu";

const PROJECT_UNDO_MAP: Partial<
  Record<T3ProjectBatchAction, { undo: T3ProjectBatchAction; verb: string }>
> = {
  archive: { undo: "unarchive", verb: "归档项目" },
  unarchive: { undo: "archive", verb: "恢复项目" },
  pin: { undo: "unpin", verb: "置顶项目" },
  unpin: { undo: "pin", verb: "取消置顶项目" },
};

export function T3ProjectsPane({
  overview,
  homeOverride,
  busy,
  onBusyChange,
  onReload,
  onAiPmProjectsChanged,
  onJumpToProjectThreads,
  onToast,
}: {
  overview: T3Overview;
  homeOverride: string | null;
  busy: boolean;
  onBusyChange: (b: boolean) => void;
  onReload: () => Promise<void>;
  onAiPmProjectsChanged?: () => Promise<void>;
  onJumpToProjectThreads: (projectId: string) => void;
  onToast: T3ToastFn;
}) {
  const [mode, setMode] = useState<"registered" | "import">("registered");
  const [statusFilter, setStatusFilter] = useState<
    "all" | "active" | "archived" | "pinned" | "missing_path" | "empty" | "unmanaged"
  >("active");
  const [query, setQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [lastClickedId, setLastClickedId] = useState<string | null>(null);
  const [selectedImportPaths, setSelectedImportPaths] = useState<Set<string>>(
    new Set()
  );
  const [forceRemove, setForceRemove] = useState(false);

  const [defaultsTargetIds, setDefaultsTargetIds] = useState<string[] | null>(
    null
  );
  const [selectedModelKey, setSelectedModelKey] = useState("");
  const [envMode, setEnvMode] = useState<"" | "local" | "worktree">("");
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);

  const [pendingReport, setPendingReport] = useState<{
    report: T3BatchActionReport;
    title: string;
    danger: boolean;
    confirmFn?: () => Promise<void>;
  } | null>(null);

  const filteredProjects = useMemo(() => {
    if (statusFilter === "unmanaged") {
      const q = query.trim().toLowerCase();
      return overview.projects.filter((p) => {
        if (p.linkedAiPmProjectId || !p.pathExists) return false;
        if (!q) return true;
        return `${p.title}\n${p.workspaceRoot}`.toLowerCase().includes(q);
      });
    }
    return filterT3Projects(overview.projects, { statusFilter, query });
  }, [overview.projects, statusFilter, query]);

  const unmanagedCount = useMemo(
    () =>
      overview.projects.filter((p) => !p.linkedAiPmProjectId && p.pathExists).length,
    [overview.projects]
  );

  const handleAdoptToAiPm = async (targetProjects: T3ProjectEntry[]) => {
    const validPaths = targetProjects
      .filter((p) => !p.linkedAiPmProjectId && p.pathExists)
      .map((p) => p.workspaceRoot);
    if (validPaths.length === 0) {
      onToast("所选项目均已纳管进 AI 项目管理器，或本地目录不存在", "info");
      return;
    }
    onBusyChange(true);
    try {
      const rep = await api.batchAddManualProjects(validPaths);
      await onAiPmProjectsChanged?.();
      await onReload();
      onToast(
        `已反向纳管 ${rep.succeeded} 个 T3 项目进 AI 项目管理器${
          rep.skipped > 0 ? `（跳过 ${rep.skipped} 个）` : ""
        }`,
        rep.failed > 0 ? "error" : "success"
      );
    } catch (err) {
      onToast(`反向纳管失败: ${String(err)}`, "error");
    } finally {
      onBusyChange(false);
    }
  };

  const orderedProjectIds = useMemo(
    () => filteredProjects.map((p) => p.projectId),
    [filteredProjects]
  );
  const visibleProjectIdSet = useMemo(
    () => new Set(orderedProjectIds),
    [orderedProjectIds]
  );
  const effectiveSelectedIds = useMemo(
    () => Array.from(selectedIds).filter((id) => visibleProjectIdSet.has(id)),
    [selectedIds, visibleProjectIdSet]
  );

  // Keyboard shortcuts: Ctrl+A select all, Esc clear, Delete remove
  useEffect(() => {
    if (mode !== "registered") return;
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
        setSelectedIds(new Set(orderedProjectIds));
        return;
      }
      if (e.key === "Escape") {
        if (ctxMenu) setCtxMenu(null);
        else if (effectiveSelectedIds.length > 0) setSelectedIds(new Set());
        return;
      }
      if (e.key === "Delete" && effectiveSelectedIds.length > 0 && !busy) {
        e.preventDefault();
        executeProjectAction(
          effectiveSelectedIds,
          "remove",
          "批量移除 T3 项目记录",
          { danger: true }
        );
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const filteredUnregistered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return overview.unregisteredProjects.filter((u) => {
      if (!q) return true;
      return `${u.name}\n${u.path}`.toLowerCase().includes(q);
    });
  }, [overview.unregisteredProjects, query]);

  const handleProjectClick = (id: string, e: MouseEvent) => {
    if (e.shiftKey) {
      e.preventDefault();
      setSelectedIds((prev) =>
        computeShiftRangeSelection(orderedProjectIds, lastClickedId, id, prev)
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

  const executeProjectAction = async (
    targetIds: string[],
    action: T3ProjectBatchAction,
    title: string,
    opts?: {
      danger?: boolean;
      defaultProvider?: string | null;
      defaultModel?: string | null;
      defaultThreadEnvMode?: string | null;
      skipDryRun?: boolean;
    }
  ) => {
    if (targetIds.length === 0) {
      onToast("请至少选择一个 T3 项目", "info");
      return;
    }
    const isLightweight = Boolean(PROJECT_UNDO_MAP[action]);
    const useImmediate = opts?.skipDryRun ?? isLightweight;

    const baseReq: T3ProjectBatchRequest = {
      homeOverride,
      projectIds: targetIds,
      action,
      forceRemove,
      defaultProvider: opts?.defaultProvider ?? null,
      defaultModel: opts?.defaultModel ?? null,
      defaultThreadEnvMode: opts?.defaultThreadEnvMode ?? null,
      dryRun: !useImmediate,
    };

    if (useImmediate) {
      if (!overview.env.serverOnline) {
        onToast("T3 Code 服务当前离线，请先拉起 T3 Code", "error");
        return;
      }
      onBusyChange(true);
      try {
        const finalReport = await api.runT3ProjectBatch({
          ...baseReq,
          dryRun: false,
        });
        if (targetIds.length > 1) setSelectedIds(new Set());
        await onReload();
        const okIds = finalReport.items
          .filter((it) => it.status === "ok")
          .map((it) => it.id);
        const meta = PROJECT_UNDO_MAP[action];
        if (finalReport.failed > 0) {
          setPendingReport({
            report: finalReport,
            title: `${title} · 部分失败`,
            danger: false,
          });
          onToast(finalReport.summary, "error");
        } else if (okIds.length > 0 && meta) {
          onToast(
            `已${meta.verb} ${okIds.length} 个${
              finalReport.skipped > 0 ? `（跳过 ${finalReport.skipped} 个）` : ""
            }`,
            "success",
            {
              label: "撤销",
              onClick: () => {
                executeProjectAction(okIds, meta.undo, `撤销${meta.verb}`, {
                  skipDryRun: true,
                });
              },
            }
          );
        } else {
          onToast(finalReport.summary, "info");
        }
      } catch (err) {
        onToast(`项目操作失败: ${String(err)}`, "error");
      } finally {
        onBusyChange(false);
      }
      return;
    }

    try {
      const preview = await api.runT3ProjectBatch({ ...baseReq, dryRun: true });
      setPendingReport({
        report: preview,
        title,
        danger: Boolean(opts?.danger),
        confirmFn: async () => {
          if (!overview.env.serverOnline) {
            onToast("T3 Code 服务当前离线，请先拉起 T3 Code", "error");
            return;
          }
          onBusyChange(true);
          try {
            const finalReport = await api.runT3ProjectBatch({
              ...baseReq,
              dryRun: false,
            });
            setPendingReport({
              report: finalReport,
              title: `${title} · 完成`,
              danger: false,
            });
            setSelectedIds(new Set());
            await onReload();
            onToast(finalReport.summary, finalReport.failed > 0 ? "error" : "success");
          } catch (err) {
            onToast(`项目批量操作失败: ${String(err)}`, "error");
          } finally {
            onBusyChange(false);
          }
        },
      });
    } catch (err) {
      onToast(`预演失败: ${String(err)}`, "error");
    }
  };

  const openProjectContextMenu = (p: T3ProjectEntry, e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const isMulti =
      selectedIds.has(p.projectId) && effectiveSelectedIds.length >= 2;

    if (isMulti) {
      const ids = effectiveSelectedIds;
      setCtxMenu({
        x: e.clientX,
        y: e.clientY,
        header: `批量操作已选 ${ids.length} 个项目`,
        items: [
          {
            id: "bp-pin",
            label: "批量置顶",
            icon: <Pin className="h-3.5 w-3.5" />,
            onClick: () => executeProjectAction(ids, "pin", "批量置顶 T3 项目"),
          },
          {
            id: "bp-unpin",
            label: "批量取消置顶",
            icon: <PinOff className="h-3.5 w-3.5" />,
            onClick: () => executeProjectAction(ids, "unpin", "批量取消置顶项目"),
          },
          {
            id: "bp-arch",
            label: "批量归档",
            icon: <Archive className="h-3.5 w-3.5" />,
            onClick: () => executeProjectAction(ids, "archive", "批量归档 T3 项目"),
          },
          {
            id: "bp-unarch",
            label: "批量恢复归档",
            icon: <ArchiveRestore className="h-3.5 w-3.5" />,
            onClick: () => executeProjectAction(ids, "unarchive", "批量恢复 T3 项目"),
          },
          { id: "d1", divider: true },
          {
            id: "bp-def",
            label: "批量修改默认配置...",
            icon: <Settings2 className="h-3.5 w-3.5" />,
            onClick: () => setDefaultsTargetIds(ids),
          },
          {
            id: "bp-adopt",
            label: "反向纳管进 AI 项目管理器",
            icon: <FolderDown className="h-3.5 w-3.5" />,
            onClick: () =>
              handleAdoptToAiPm(
                overview.projects.filter((x) => ids.includes(x.projectId))
              ),
          },
          {
            id: "bp-clear",
            label: "清空当前多选",
            icon: <X className="h-3.5 w-3.5" />,
            onClick: () => setSelectedIds(new Set()),
          },
          { id: "d2", divider: true },
          {
            id: "bp-rem",
            label: `批量移除记录 (${ids.length} 个)...`,
            icon: <Trash2 className="h-3.5 w-3.5" />,
            danger: true,
            onClick: () =>
              executeProjectAction(ids, "remove", "批量移除 T3 项目记录", {
                danger: true,
              }),
          },
        ],
      });
      return;
    }

    setCtxMenu({
      x: e.clientX,
      y: e.clientY,
      header: p.title,
      items: [
        {
          id: "sp-threads",
          label: `查看该项目会话 (${p.threadCount})`,
          icon: <MessageSquare className="h-3.5 w-3.5" />,
          onClick: () => onJumpToProjectThreads(p.projectId),
        },
        {
          id: "sp-open-t3",
          label: "在 T3 Code 中打开",
          icon: <ExternalLink className="h-3.5 w-3.5" />,
          onClick: () =>
            api
              .launchT3App(homeOverride, p.workspaceRoot)
              .then((msg) => onToast(msg, "success"))
              .catch((err) => onToast(String(err), "error")),
        },
        {
          id: "sp-open-dir",
          label: "在资源管理器打开目录",
          icon: <FolderOpen className="h-3.5 w-3.5" />,
          disabled: !p.pathExists,
          onClick: () =>
            api
              .openInExplorer(p.workspaceRoot)
              .catch((err) => onToast(String(err), "error")),
        },
        { id: "d1", divider: true },
        {
          id: "sp-pin",
          label: p.isPinned ? "取消置顶" : "置顶项目",
          icon: p.isPinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />,
          onClick: () =>
            executeProjectAction(
              [p.projectId],
              p.isPinned ? "unpin" : "pin",
              p.isPinned ? "取消置顶项目" : "置顶项目"
            ),
        },
        {
          id: "sp-arch",
          label: p.isArchived ? "恢复归档" : "归档项目",
          icon: p.isArchived ? (
            <ArchiveRestore className="h-3.5 w-3.5" />
          ) : (
            <Archive className="h-3.5 w-3.5" />
          ),
          onClick: () =>
            executeProjectAction(
              [p.projectId],
              p.isArchived ? "unarchive" : "archive",
              p.isArchived ? "恢复归档项目" : "归档项目"
            ),
        },
        {
          id: "sp-def",
          label: "修改默认模型 / 模式...",
          icon: <Settings2 className="h-3.5 w-3.5" />,
          onClick: () => setDefaultsTargetIds([p.projectId]),
        },
        ...(!p.linkedAiPmProjectId && p.pathExists
          ? [
              {
                id: "sp-adopt",
                label: "反向纳管进 AI 项目管理器",
                icon: <FolderDown className="h-3.5 w-3.5" />,
                onClick: () => handleAdoptToAiPm([p]),
              },
            ]
          : []),
        { id: "d2", divider: true },
        {
          id: "sp-copy",
          label: "复制工作区路径",
          icon: <Copy className="h-3.5 w-3.5" />,
          onClick: () =>
            copyTextToClipboard(p.workspaceRoot)
              .then(() => onToast("已复制项目路径", "success"))
              .catch((err) => onToast(String(err), "error")),
        },
        { id: "d3", divider: true },
        {
          id: "sp-rem",
          label: "从 T3 Code 移除记录...",
          icon: <Trash2 className="h-3.5 w-3.5" />,
          danger: true,
          onClick: () =>
            executeProjectAction([p.projectId], "remove", "移除 T3 项目记录", {
              danger: true,
            }),
        },
      ],
    });
  };

  const triggerBatchImport = async () => {
    const items = overview.unregisteredProjects
      .filter((u) => selectedImportPaths.has(u.path))
      .map((u) => ({ path: u.path, title: u.name }));
    if (items.length === 0) {
      onToast("请先勾选要导入到 T3 Code 的项目", "info");
      return;
    }
    try {
      const preview = await api.runT3ImportProjects({
        homeOverride,
        items,
        dryRun: true,
      });
      setPendingReport({
        report: preview,
        title: "批量导入 AI 项目管理器项目到 T3 Code",
        danger: false,
        confirmFn: async () => {
          if (!overview.env.serverOnline) {
            onToast("T3 Code 服务当前离线，请先拉起 T3 Code", "error");
            return;
          }
          onBusyChange(true);
          try {
            const finalReport = await api.runT3ImportProjects({
              homeOverride,
              items,
              dryRun: false,
            });
            setPendingReport({
              report: finalReport,
              title: "批量导入项目 · 完成",
              danger: false,
            });
            setSelectedImportPaths(new Set());
            await onReload();
            onToast(finalReport.summary, finalReport.failed > 0 ? "error" : "success");
          } catch (err) {
            onToast(`批量导入失败: ${String(err)}`, "error");
          } finally {
            onBusyChange(false);
          }
        },
      });
    } catch (err) {
      onToast(`预演失败: ${String(err)}`, "error");
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Mode switch + Search */}
      <div className="shrink-0 space-y-2.5 border-b border-[var(--border-hairline)] bg-[var(--surface-base)] px-5 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setMode("registered")}
              className={`rounded-md px-3 py-1 font-medium transition ${
                mode === "registered"
                  ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              已注册 T3 项目 ({overview.projects.length})
            </button>
            <button
              type="button"
              onClick={() => setMode("import")}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 font-medium transition ${
                mode === "import"
                  ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <FolderPlus className="h-3.5 w-3.5" />
              待导入项目 ({overview.unregisteredProjects.length})
            </button>
          </div>

          <div className="relative min-w-[220px] flex-1 max-w-md">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              data-search-input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索项目名、工作区路径、默认模型..."
              className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] py-1.5 pr-3 pl-8 text-xs text-[var(--text-primary)]"
            />
          </div>
        </div>

        {mode === "registered" && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1">
              {(
                [
                  ["active", "活跃"],
                  ["all", "全部"],
                  ["pinned", "已置顶"],
                  ["archived", "已归档"],
                  ["empty", "零会话空项目"],
                  ["unmanaged", `未纳管 (${unmanagedCount})`],
                  ["missing_path", "路径已失效"],
                ] as const
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  onClick={() => setStatusFilter(val)}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                    statusFilter === val
                      ? "bg-[var(--accent-soft)] text-[var(--accent)] ring-1 ring-[var(--accent-border)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-rose-600 dark:text-rose-400">
              <input
                type="checkbox"
                checked={forceRemove}
                onChange={(e) => setForceRemove(e.target.checked)}
                className="rounded"
              />
              移除时允许强制连带清除项目下会话记录（不删磁盘代码）
            </label>
          </div>
        )}
      </div>

      {/* Action bar */}
      {mode === "registered" ? (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-5 py-2">
          <div className="flex items-center gap-2 text-xs">
            <label className="inline-flex cursor-pointer items-center gap-1.5 font-medium text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={
                  orderedProjectIds.length > 0 &&
                  effectiveSelectedIds.length === orderedProjectIds.length
                }
                onChange={() => {
                  if (effectiveSelectedIds.length === orderedProjectIds.length)
                    setSelectedIds(new Set());
                  else setSelectedIds(new Set(orderedProjectIds));
                }}
              />
              全选当前 ({filteredProjects.length})
            </label>
            {effectiveSelectedIds.length > 0 && (
              <>
                <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[11px] font-semibold text-[var(--accent)]">
                  已选 {effectiveSelectedIds.length} 个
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
              disabled={busy || effectiveSelectedIds.length === 0}
              onClick={() =>
                executeProjectAction(effectiveSelectedIds, "archive", "批量归档 T3 项目")
              }
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] font-medium disabled:opacity-40"
            >
              <Archive className="h-3.5 w-3.5" /> 归档
            </button>
            <button
              type="button"
              disabled={busy || effectiveSelectedIds.length === 0}
              onClick={() =>
                executeProjectAction(
                  effectiveSelectedIds,
                  "unarchive",
                  "批量恢复 T3 项目"
                )
              }
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] font-medium disabled:opacity-40"
            >
              <ArchiveRestore className="h-3.5 w-3.5" /> 恢复
            </button>
            <button
              type="button"
              disabled={busy || effectiveSelectedIds.length === 0}
              onClick={() =>
                executeProjectAction(effectiveSelectedIds, "pin", "批量置顶 T3 项目")
              }
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] font-medium disabled:opacity-40"
            >
              <Pin className="h-3.5 w-3.5" /> 置顶
            </button>
            <button
              type="button"
              disabled={busy || effectiveSelectedIds.length === 0}
              onClick={() =>
                executeProjectAction(
                  effectiveSelectedIds,
                  "unpin",
                  "批量取消置顶项目"
                )
              }
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] font-medium disabled:opacity-40"
            >
              <PinOff className="h-3.5 w-3.5" /> 取消置顶
            </button>
            <button
              type="button"
              disabled={busy || effectiveSelectedIds.length === 0}
              onClick={() =>
                handleAdoptToAiPm(
                  overview.projects.filter((x) =>
                    effectiveSelectedIds.includes(x.projectId)
                  )
                )
              }
              className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-700 disabled:opacity-40 dark:text-emerald-300"
            >
              <FolderDown className="h-3.5 w-3.5" /> 反向纳管
            </button>
            <button
              type="button"
              disabled={busy || effectiveSelectedIds.length === 0}
              onClick={() => setDefaultsTargetIds(effectiveSelectedIds)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent)] disabled:opacity-40"
            >
              <Settings2 className="h-3.5 w-3.5" /> 批量改默认配置
            </button>
            <button
              type="button"
              disabled={busy || effectiveSelectedIds.length === 0}
              onClick={() =>
                executeProjectAction(
                  effectiveSelectedIds,
                  "remove",
                  "批量移除 T3 项目记录",
                  { danger: true }
                )
              }
              className="inline-flex items-center gap-1 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-700 disabled:opacity-40 dark:text-rose-300"
            >
              <Trash2 className="h-3.5 w-3.5" /> 移除记录
            </button>
          </div>
        </div>
      ) : (
        <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-5 py-2">
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={
                filteredUnregistered.length > 0 &&
                filteredUnregistered.every((u) => selectedImportPaths.has(u.path))
              }
              onChange={() => {
                const all = filteredUnregistered.every((u) =>
                  selectedImportPaths.has(u.path)
                );
                if (all) setSelectedImportPaths(new Set());
                else
                  setSelectedImportPaths(
                    new Set(
                      filteredUnregistered
                        .filter((u) => u.pathExists)
                        .map((u) => u.path)
                    )
                  );
              }}
            />
            全选有效项目 ({filteredUnregistered.filter((u) => u.pathExists).length})
          </label>
          <button
            type="button"
            disabled={busy || selectedImportPaths.size === 0}
            onClick={triggerBatchImport}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-semibold text-white transition hover:brightness-110 disabled:opacity-40"
          >
            <FolderPlus className="h-3.5 w-3.5" />
            批量导入到 T3 Code ({selectedImportPaths.size})
          </button>
        </div>
      )}

      {/* List */}
      <div className="flex-1 overflow-y-auto px-5 py-3">
        {mode === "registered" ? (
          filteredProjects.length === 0 ? (
            <div className="flex h-48 items-center justify-center rounded-xl border border-dashed border-[var(--border-hairline)] text-xs text-[var(--text-muted)]">
              没有符合条件的 T3 Code 项目
            </div>
          ) : (
            <div className="space-y-1.5">
              {filteredProjects.map((p) => {
                const checked = selectedIds.has(p.projectId);
                return (
                  <div
                    key={p.projectId}
                    onClick={(e) => handleProjectClick(p.projectId, e)}
                    onContextMenu={(e) => openProjectContextMenu(p, e)}
                    className={`flex cursor-pointer select-none items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 transition ${
                      checked
                        ? "border-[var(--accent)] bg-[var(--accent-soft)]/50"
                        : "border-[var(--border-hairline)] bg-[var(--surface-panel)] hover:border-[var(--border-strong)]"
                    }`}
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-3">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => {}}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleProjectClick(p.projectId, e);
                        }}
                        className="mt-0.5 rounded"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                            {p.title}
                          </span>
                          {p.isPinned && (
                            <span className="rounded-full bg-violet-500/15 px-1.5 py-0.5 text-[10px] text-violet-700 dark:text-violet-300">
                              已置顶
                            </span>
                          )}
                          {p.isArchived && (
                            <span className="rounded-full bg-zinc-500/15 px-1.5 py-0.5 text-[10px] text-zinc-500">
                              已归档
                            </span>
                          )}
                          {!p.pathExists && (
                            <span className="inline-flex items-center gap-0.5 rounded-full bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-medium text-rose-600 dark:text-rose-400">
                              <AlertTriangle className="h-2.5 w-2.5" /> 路径不存在
                            </span>
                          )}
                          {p.linkedAiPmProjectName && (
                            <span className="rounded-full bg-emerald-500/12 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
                              已关联 AI 项目管理器
                            </span>
                          )}
                        </div>
                        <div className="mt-1 truncate font-mono text-[11px] text-[var(--text-muted)]">
                          {p.workspaceRoot}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-2.5 text-[11px] text-[var(--text-secondary)]">
                          <span>
                            会话 {p.threadCount}（活跃 {p.activeThreadCount} / 归档{" "}
                            {p.archivedThreadCount}
                            {p.runningThreadCount > 0
                              ? ` / 运行中 ${p.runningThreadCount}`
                              : ""}
                            ）
                          </span>
                          {p.defaultModel && (
                            <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px]">
                              默认模型: {p.defaultModel}
                            </span>
                          )}
                          {p.defaultThreadEnvMode && (
                            <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px]">
                              模式: {p.defaultThreadEnvMode}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onJumpToProjectThreads(p.projectId);
                        }}
                        title="查看该项目的所有会话"
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
                      >
                        <MessageSquare className="h-3 w-3" /> 会话
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          api
                            .launchT3App(homeOverride, p.workspaceRoot)
                            .then((msg) => onToast(msg, "success"))
                            .catch((err) => onToast(String(err), "error"));
                        }}
                        title="在 T3 Code 中打开"
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
                      >
                        <ExternalLink className="h-3 w-3" /> 打开
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : filteredUnregistered.length === 0 ? (
          <div className="flex h-48 items-center justify-center rounded-xl border border-dashed border-[var(--border-hairline)] text-xs text-[var(--text-muted)]">
            AI 项目管理器中的全部本地项目均已注册到 T3 Code
          </div>
        ) : (
          <div className="space-y-1.5">
            {filteredUnregistered.map((u) => {
              const checked = selectedImportPaths.has(u.path);
              return (
                <div
                  key={u.aiPmProjectId}
                  onClick={() => {
                    if (!u.pathExists) return;
                    setSelectedImportPaths((prev) => {
                      const next = new Set(prev);
                      if (next.has(u.path)) next.delete(u.path);
                      else next.add(u.path);
                      return next;
                    });
                  }}
                  className={`flex cursor-pointer items-center gap-3 rounded-xl border px-3.5 py-2.5 transition ${
                    !u.pathExists
                      ? "cursor-not-allowed border-[var(--border-hairline)] opacity-55"
                      : checked
                      ? "border-[var(--accent)] bg-[var(--accent-soft)]/50"
                      : "border-[var(--border-hairline)] bg-[var(--surface-panel)] hover:border-[var(--border-strong)]"
                  }`}
                >
                  <input
                    type="checkbox"
                    disabled={!u.pathExists}
                    checked={checked}
                    onChange={() => {}}
                    className="rounded"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-semibold text-[var(--text-primary)]">
                        {u.name}
                      </span>
                      <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                        {u.stage}
                      </span>
                      {!u.pathExists && (
                        <span className="text-[10px] text-rose-500">目录不存在</span>
                      )}
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-muted)]">
                      {u.path}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Batch Update Project Defaults Modal */}
      {defaultsTargetIds && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5 shadow-2xl">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                批量修改项目默认配置 ({defaultsTargetIds.length} 个项目)
              </h3>
              <button
                type="button"
                onClick={() => setDefaultsTargetIds(null)}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 text-xs">
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                  默认模型（不选则保持不变）
                </label>
                <select
                  value={selectedModelKey}
                  onChange={(e) => setSelectedModelKey(e.target.value)}
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-2 text-xs"
                >
                  <option value="">— 保持各项目原样 —</option>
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
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                  默认会话环境模式
                </label>
                <select
                  value={envMode}
                  onChange={(e) =>
                    setEnvMode(e.target.value as "" | "local" | "worktree")
                  }
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-2 text-xs"
                >
                  <option value="">— 保持原样 —</option>
                  <option value="local">local（直接在项目根目录）</option>
                  <option value="worktree">worktree（每次自动创建独立 Worktree）</option>
                </select>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setDefaultsTargetIds(null)}
                  className="rounded-lg border border-[var(--border-hairline)] px-3 py-1.5 text-[var(--text-secondary)]"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (!selectedModelKey && !envMode) {
                      onToast("请至少选择一项要修改的配置", "info");
                      return;
                    }
                    const [prov, model] = selectedModelKey
                      ? selectedModelKey.split("::")
                      : [null, null];
                    const ids = defaultsTargetIds;
                    setDefaultsTargetIds(null);
                    executeProjectAction(ids, "update_defaults", "批量更新项目默认配置", {
                      defaultProvider: prov || null,
                      defaultModel: model || null,
                      defaultThreadEnvMode: envMode || null,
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

      <T3ContextMenu menu={ctxMenu} onClose={() => setCtxMenu(null)} />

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
