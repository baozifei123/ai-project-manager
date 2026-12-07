import {
  AlertTriangle,
  Copy,
  FolderOpen,
  GitBranch,
  HardDrive,
  Lock,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type MouseEvent } from "react";
import { api, copyTextToClipboard } from "../../api";
import {
  computeShiftRangeSelection,
  formatBytesCompact,
  pickSafeCleanableWorktrees,
} from "../../lib/t3codeUtils";
import type {
  T3BatchActionReport,
  T3WorktreeEntry,
  T3WorktreeScanReport,
} from "../../types";
import type { T3ToastFn } from "../T3CodePage";
import { BatchReportModal } from "./BatchReportModal";
import { T3ContextMenu, type ContextMenuState } from "./T3ContextMenu";

export function T3WorktreesPane({
  homeOverride,
  busy,
  onBusyChange,
  onToast,
}: {
  homeOverride: string | null;
  busy: boolean;
  onBusyChange: (b: boolean) => void;
  onToast: T3ToastFn;
}) {
  const [scan, setScan] = useState<T3WorktreeScanReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const [lastClickedPath, setLastClickedPath] = useState<string | null>(null);
  const [useRecycleBin, setUseRecycleBin] = useState(true);
  const [forceDirty, setForceDirty] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);

  const [pendingReport, setPendingReport] = useState<{
    report: T3BatchActionReport;
    title: string;
    danger: boolean;
    confirmFn?: () => Promise<void>;
  } | null>(null);

  const loadScan = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.scanT3Worktrees(homeOverride);
      setScan(res);
      setSelectedPaths(new Set());
    } catch (err) {
      onToast(`扫描 Worktree 失败: ${String(err)}`, "error");
    } finally {
      setLoading(false);
    }
  }, [homeOverride, onToast]);

  useEffect(() => {
    loadScan();
  }, [loadScan]);

  const selectableOrder = useMemo(
    () =>
      (scan?.entries ?? [])
        .filter((e) => !e.lockedBySafety || forceDirty)
        .map((e) => e.path),
    [scan, forceDirty]
  );

  const handleRowClick = (entry: T3WorktreeEntry, e: MouseEvent) => {
    if (entry.lockedBySafety && !forceDirty) {
      onToast(
        "该 Worktree 已被安全护栏锁定，如需清理请先手动开启“允许解锁风险目录”",
        "info"
      );
      return;
    }
    if (e.shiftKey) {
      e.preventDefault();
      setSelectedPaths((prev) =>
        computeShiftRangeSelection(
          selectableOrder,
          lastClickedPath,
          entry.path,
          prev
        )
      );
      setLastClickedPath(entry.path);
      return;
    }
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(entry.path)) next.delete(entry.path);
      else next.add(entry.path);
      return next;
    });
    setLastClickedPath(entry.path);
  };

  const handleSelectSafe = () => {
    if (!scan) return;
    const safe = pickSafeCleanableWorktrees(scan.entries);
    setSelectedPaths(new Set(safe));
    onToast(`已选中 ${safe.length} 个安全可清理的孤儿/归档 Worktree`, "info");
  };

  const previewCleanPaths = async (paths: string[]) => {
    if (paths.length === 0) {
      onToast("请至少选择一个 Worktree 目录", "info");
      return;
    }
    const req = {
      homeOverride,
      paths,
      useRecycleBin,
      forceDirty,
      dryRun: true,
    };
    try {
      const preview = await api.cleanT3Worktrees(req);
      setPendingReport({
        report: preview,
        title: useRecycleBin
          ? "清理 Worktree（移入 Windows 回收站）"
          : "彻底删除 Worktree（不可恢复）",
        danger: !useRecycleBin || forceDirty,
        confirmFn: async () => {
          onBusyChange(true);
          try {
            const finalReport = await api.cleanT3Worktrees({
              ...req,
              dryRun: false,
            });
            setPendingReport({
              report: finalReport,
              title: "Worktree 清理完成",
              danger: false,
            });
            await loadScan();
            onToast(finalReport.summary, finalReport.failed > 0 ? "error" : "success");
          } catch (err) {
            onToast(`清理失败: ${String(err)}`, "error");
          } finally {
            onBusyChange(false);
          }
        },
      });
    } catch (err) {
      onToast(`预演失败: ${String(err)}`, "error");
    }
  };

  const openContextMenu = (entry: T3WorktreeEntry, e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const isMulti = selectedPaths.has(entry.path) && selectedPaths.size >= 2;
    if (isMulti) {
      const paths = Array.from(selectedPaths);
      setCtxMenu({
        x: e.clientX,
        y: e.clientY,
        header: `已选 ${paths.length} 个 Worktree`,
        items: [
          {
            id: "bw-clean",
            label: `Dry-Run 清理已选 (${paths.length} 个)...`,
            icon: <Trash2 className="h-3.5 w-3.5" />,
            danger: true,
            onClick: () => previewCleanPaths(paths),
          },
        ],
      });
      return;
    }

    setCtxMenu({
      x: e.clientX,
      y: e.clientY,
      header: entry.name,
      items: [
        {
          id: "sw-open",
          label: "在资源管理器中打开",
          icon: <FolderOpen className="h-3.5 w-3.5" />,
          onClick: () =>
            api
              .openInExplorer(entry.path)
              .catch((err) => onToast(String(err), "error")),
        },
        ...(entry.parentRepoPath
          ? [
              {
                id: "sw-parent",
                label: "打开所属父仓库目录",
                icon: <FolderOpen className="h-3.5 w-3.5" />,
                onClick: () =>
                  api
                    .openInExplorer(entry.parentRepoPath!)
                    .catch((err) => onToast(String(err), "error")),
              },
            ]
          : []),
        {
          id: "sw-copy",
          label: "复制目录路径",
          icon: <Copy className="h-3.5 w-3.5" />,
          onClick: () =>
            copyTextToClipboard(entry.path)
              .then(() => onToast("已复制 Worktree 路径", "success"))
              .catch((err) => onToast(String(err), "error")),
        },
        { id: "d1", divider: true },
        {
          id: "sw-clean",
          label: useRecycleBin ? "移入回收站（Dry-Run 预演）..." : "彻底删除（Dry-Run 预演）...",
          icon: <Trash2 className="h-3.5 w-3.5" />,
          danger: true,
          disabled: entry.lockedBySafety && !forceDirty,
          onClick: () => previewCleanPaths([entry.path]),
        },
      ],
    });
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* KPI & Controls */}
      <div className="shrink-0 space-y-2.5 border-b border-[var(--border-hairline)] bg-[var(--surface-base)] px-5 py-3">
        <div className="grid grid-cols-3 gap-2.5 text-xs">
          <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3.5 py-2.5">
            <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
              <HardDrive className="h-3.5 w-3.5" /> 扫描到 Worktree 总占用
            </div>
            <div className="mt-1 font-mono text-base font-semibold text-[var(--text-primary)]">
              {scan
                ? `${scan.entries.length} 个 · ${formatBytesCompact(scan.totalBytes)}`
                : "—"}
            </div>
          </div>
          <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/8 px-3.5 py-2.5">
            <div className="text-[11px] text-emerald-700 dark:text-emerald-300">
              孤儿 / 仅归档可回收空间
            </div>
            <div className="mt-1 font-mono text-base font-semibold text-emerald-700 dark:text-emerald-300">
              {scan
                ? `${scan.orphanCount} 个 · ${formatBytesCompact(scan.orphanBytes)}`
                : "—"}
            </div>
          </div>
          <div className="rounded-xl border border-rose-500/25 bg-rose-500/8 px-3.5 py-2.5">
            <div className="flex items-center gap-1 text-[11px] text-rose-700 dark:text-rose-300">
              <AlertTriangle className="h-3.5 w-3.5" /> 含未提交/未推送风险目录
            </div>
            <div className="mt-1 font-mono text-base font-semibold text-rose-700 dark:text-rose-300">
              {scan ? `${scan.dirtyOrUnpushedCount} 个` : "—"}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-3">
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={useRecycleBin}
                onChange={(e) => setUseRecycleBin(e.target.checked)}
                className="rounded"
              />
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-500" />
              优先移入 Windows 回收站（可随时还原）
            </label>
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-rose-600 dark:text-rose-400">
              <input
                type="checkbox"
                checked={forceDirty}
                onChange={(e) => setForceDirty(e.target.checked)}
                className="rounded"
              />
              允许解锁风险目录（含未提交改动/未推送提交/活跃）
            </label>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={loadScan}
              disabled={loading}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              重新扫描
            </button>
            <button
              type="button"
              onClick={handleSelectSafe}
              disabled={!scan || scan.entries.length === 0}
              className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent)] disabled:opacity-40"
            >
              快选全部安全可清理项
            </button>
            <button
              type="button"
              disabled={busy || selectedPaths.size === 0}
              onClick={() => previewCleanPaths(Array.from(selectedPaths))}
              className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-3 py-1.5 text-[11px] font-semibold text-white transition hover:bg-rose-500 disabled:opacity-40"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Dry-Run 清理 ({selectedPaths.size})
            </button>
          </div>
        </div>
      </div>

      {/* List */}
      <div className="flex-1 overflow-y-auto px-5 py-3">
        {loading ? (
          <div className="flex h-48 items-center justify-center text-xs text-[var(--text-muted)]">
            正在扫描 Worktree 目录与 Git 未提交状态...
          </div>
        ) : !scan || scan.entries.length === 0 ? (
          <div className="flex h-48 flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-[var(--border-hairline)] text-xs text-[var(--text-muted)]">
            <span>当前未发现残留的 T3 Code Worktree 目录</span>
            {scan && (
              <span className="font-mono text-[10px]">
                扫描目录：{scan.worktreesDir}
              </span>
            )}
          </div>
        ) : (
          <div className="space-y-1.5">
            {scan.entries.map((entry) => {
              const checked = selectedPaths.has(entry.path);
              const locked = entry.lockedBySafety && !forceDirty;
              return (
                <div
                  key={entry.path}
                  onClick={(e) => handleRowClick(entry, e)}
                  onContextMenu={(e) => openContextMenu(entry, e)}
                  className={`flex select-none items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 transition ${
                    locked
                      ? "cursor-not-allowed border-rose-500/30 bg-rose-500/5"
                      : checked
                      ? "cursor-pointer border-[var(--accent)] bg-[var(--accent-soft)]/50"
                      : "cursor-pointer border-[var(--border-hairline)] bg-[var(--surface-panel)] hover:border-[var(--border-strong)]"
                  }`}
                >
                  <div className="flex min-w-0 flex-1 items-start gap-3">
                    {locked ? (
                      <Lock className="mt-0.5 h-4 w-4 shrink-0 text-rose-500" />
                    ) : (
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => {}}
                        className="mt-0.5 rounded"
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-semibold text-[var(--text-primary)]">
                          {entry.name}
                        </span>
                        <span
                          className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                            entry.status === "orphan"
                              ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                              : entry.status === "archived_only"
                              ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                              : "bg-sky-500/15 text-sky-700 dark:text-sky-300"
                          }`}
                        >
                          {entry.status === "orphan"
                            ? "孤儿 Worktree"
                            : entry.status === "archived_only"
                            ? "仅关联已归档会话"
                            : "关联活跃会话"}
                        </span>
                        {entry.branch && (
                          <span className="inline-flex items-center gap-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                            <GitBranch className="h-3 w-3" /> {entry.branch}
                          </span>
                        )}
                        {entry.safetyReason && (
                          <span className="rounded-full bg-rose-500/15 px-2 py-0.5 text-[10px] font-semibold text-rose-700 dark:text-rose-300">
                            {entry.safetyReason}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-muted)]">
                        {entry.path}
                      </div>
                      {entry.linkedThreadTitle && (
                        <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                          关联会话：{entry.linkedThreadTitle}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <span className="font-mono text-xs font-medium text-[var(--text-secondary)]">
                      {formatBytesCompact(entry.diskBytes)}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        api
                          .openInExplorer(entry.path)
                          .catch((err) => onToast(String(err), "error"));
                      }}
                      title="在资源管理器中打开"
                      className="rounded-lg border border-[var(--border-hairline)] p-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <T3ContextMenu menu={ctxMenu} onClose={() => setCtxMenu(null)} />

      <BatchReportModal
        report={pendingReport?.report ?? null}
        title={pendingReport?.title ?? ""}
        confirmLabel={useRecycleBin ? "移入回收站" : "确认彻底删除"}
        confirmDanger={pendingReport?.danger}
        executing={busy}
        onConfirmExecute={pendingReport?.confirmFn}
        onClose={() => setPendingReport(null)}
      />
    </div>
  );
}
