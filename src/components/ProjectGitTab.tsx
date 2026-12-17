import {
  AlertTriangle,
  Archive,
  Check,
  Clock,
  DownloadCloud,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  UploadCloud,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, copyTextToClipboard } from "../api";
import { formatRelativeTime } from "../lib/promptBundle";
import type { GitWorkflowSnapshot, ProjectView } from "../types";
import type { ConfirmState } from "./ConfirmModal";

// In-memory only: changing tabs should not reselect files or lose a commit draft.
const gitDrafts = new Map<string, { selectedFiles: string[]; commitMsg: string }>();

const COMMIT_PREFIXES = [
  "feat: ",
  "fix: ",
  "polish: ",
  "refactor: ",
  "docs: ",
  "chore: ",
];

export function ProjectGitTab({
  projectId,
  projectPath,
  onViewUpdated,
  onConfirm,
  onToast,
}: {
  projectId: string;
  projectPath: string;
  onViewUpdated: (updated: ProjectView) => void;
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [snap, setSnap] = useState<GitWorkflowSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);

  // Commit state
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(
    () => new Set(gitDrafts.get(projectId)?.selectedFiles ?? [])
  );
  const [commitMsg, setCommitMsg] = useState(
    () => gitDrafts.get(projectId)?.commitMsg ?? ""
  );
  const hasSelection = useRef(gitDrafts.has(projectId));
  const draftRef = useRef({ selectedFiles: [...selectedFiles], commitMsg });
  draftRef.current = { selectedFiles: [...selectedFiles], commitMsg };

  useEffect(() => () => {
    if (hasSelection.current) gitDrafts.set(projectId, draftRef.current);
  }, [projectId]);

  // Branch create / merge / stash state
  const [newBranchName, setNewBranchName] = useState("");
  const [showNewBranch, setShowNewBranch] = useState(false);
  const [mergeSource, setMergeSource] = useState("");
  const [mergeNoFf, setMergeNoFf] = useState(true);
  const [stashMsg, setStashMsg] = useState("");

  const loadGit = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const data = await api.getGitWorkflow(projectId);
      setSnap(data);
      const available = new Set(data.changedFiles.map((f) => f.path));
      const initialSelection = !hasSelection.current;
      hasSelection.current = true;
      setSelectedFiles((previous) =>
        initialSelection
          ? available
          : new Set([...previous].filter((path) => available.has(path)))
      );
      const otherBranches = data.branches.filter(
        (b) => b !== data.currentBranch
      );
      if (
        otherBranches.length > 0 &&
        (!mergeSource || !otherBranches.includes(mergeSource))
      ) {
        setMergeSource(otherBranches[0]);
      } else if (otherBranches.length === 0) {
        setMergeSource("");
      }
    } catch (err) {
      onToast(`读取 Git 工作流失败: ${String(err)}`, "error");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadGit();
  }, [projectId]);

  if (loading && !snap) {
    return (
      <div className="py-12 text-center text-xs text-[var(--text-muted)]">
        正在读取 Git 分支、变动文件与提交记录...
      </div>
    );
  }
  if (!snap) return null;

  const otherBranches = snap.branches.filter((b) => b !== snap.currentBranch);
  const allSelected =
    snap.changedFiles.length > 0 &&
    snap.changedFiles.every((f) => selectedFiles.has(f.path));

  const toggleAllFiles = () => {
    if (allSelected) setSelectedFiles(new Set());
    else setSelectedFiles(new Set(snap.changedFiles.map((f) => f.path)));
  };

  const toggleFile = (p: string) => {
    setSelectedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(p)) next.delete(p);
      else next.add(p);
      return next;
    });
  };

  const handleCommit = async (pushAfter: boolean) => {
    if (!commitMsg.trim()) {
      onToast("请先填写提交说明", "error");
      return;
    }
    const files = Array.from(selectedFiles);
    if (files.length === 0) {
      onToast("请至少勾选一个变动文件", "error");
      return;
    }
    setBusy(pushAfter ? "commit-push" : "commit");
    try {
      const [msg, updated] = await api.gitCommitChanges(
        projectId,
        files,
        commitMsg.trim(),
        pushAfter
      );
      setCommitMsg("");
      onViewUpdated(updated);
      await loadGit(true);
      onToast(msg, "success");
    } catch (err) {
      onToast(`提交失败: ${String(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const handleCreateBranch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newBranchName.trim()) return;
    setBusy("branch");
    try {
      const [msg, updated] = await api.gitCreateBranch(
        projectId,
        newBranchName.trim()
      );
      setNewBranchName("");
      setShowNewBranch(false);
      onViewUpdated(updated);
      await loadGit(true);
      onToast(msg, "success");
    } catch (err) {
      onToast(`新建分支失败: ${String(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const handleSwitchBranch = async (branch: string) => {
    if (!branch || branch === snap.currentBranch) return;
    setBusy("switch");
    try {
      const [msg, updated] = await api.gitSwitchBranch(projectId, branch);
      onViewUpdated(updated);
      await loadGit(true);
      onToast(msg, "success");
    } catch (err) {
      onToast(`切换分支失败: ${String(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const handleMergeBranch = () => {
    if (!mergeSource) return;
    onConfirm({
      title: `合并分支 ${mergeSource} → ${snap.currentBranch ?? "当前分支"}`,
      description: `将执行 \`git merge ${mergeNoFf ? "--no-ff " : ""}${mergeSource}\`。若出现合并冲突，可在界面中一键中止或交给 Claude 解决。`,
      confirmLabel: "执行合并",
      onConfirm: async () => {
        setBusy("merge");
        try {
          const [res, updated] = await api.gitMergeBranch(
            projectId,
            mergeSource,
            mergeNoFf
          );
          onViewUpdated(updated);
          await loadGit(true);
          if (res.hasConflicts) {
            onToast(
              `合并出现 ${res.conflictedFiles.length} 个冲突文件，请查看顶部冲突提示`,
              "error"
            );
          } else {
            onToast(res.message, "success");
          }
        } catch (err) {
          onToast(`合并失败: ${String(err)}`, "error");
        } finally {
          setBusy(null);
        }
      },
    });
  };

  const handleResolveConflictsWithClaude = async () => {
    try {
      await copyTextToClipboard("/resolving-merge-conflicts");
      await api.openClaudeInitTerminal(projectPath);
      onToast(
        "已打开 Claude 终端并复制 /resolving-merge-conflicts，粘贴回车即可处理冲突",
        "success"
      );
    } catch (err) {
      onToast(`启动终端失败: ${String(err)}`, "error");
    }
  };

  return (
    <div className="space-y-5">
      {/* Top Branch & Sync Bar */}
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4 text-xs">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-1.5 font-medium text-[var(--text-secondary)]">
            <GitBranch className="h-4 w-4 text-[var(--accent)]" />
            当前分支：
          </div>
          <select
            disabled={busy !== null || snap.branches.length === 0}
            value={snap.currentBranch ?? ""}
            onChange={(e) => handleSwitchBranch(e.target.value)}
            className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-mono text-xs font-semibold text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          >
            {snap.branches.length === 0 && (
              <option value="">{snap.currentBranch ?? "未提交"}</option>
            )}
            {snap.branches.map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </select>

          {showNewBranch ? (
            <form
              onSubmit={handleCreateBranch}
              className="flex items-center gap-1.5"
            >
              <input
                autoFocus
                value={newBranchName}
                onChange={(e) => setNewBranchName(e.target.value)}
                placeholder="feat/new-feature"
                className="w-44 rounded-lg border border-[var(--accent)] bg-[var(--surface-base)] px-2.5 py-1 font-mono text-xs text-[var(--text-primary)] focus:outline-none"
              />
              <button
                type="submit"
                disabled={busy !== null}
                className="rounded-lg bg-[var(--accent-solid)] px-2.5 py-1 font-medium text-white hover:bg-[var(--accent-solid-hover)]"
              >
                创建
              </button>
              <button
                type="button"
                onClick={() => setShowNewBranch(false)}
                className="rounded-lg px-2 py-1 text-[var(--text-muted)]"
              >
                取消
              </button>
            </form>
          ) : (
            <button
              onClick={() => setShowNewBranch(true)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
            >
              <Plus className="h-3.5 w-3.5" />
              新建分支
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {snap.behindCount > 0 && (
            <button
              disabled={busy !== null}
              onClick={async () => {
                setBusy("pull");
                try {
                  const [msg, updated] = await api.gitPullRebase(projectId);
                  onViewUpdated(updated);
                  await loadGit(true);
                  onToast(msg, "success");
                } catch (err) {
                  onToast(`拉取失败: ${String(err)}`, "error");
                } finally {
                  setBusy(null);
                }
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/12 px-2.5 py-1.5 font-medium text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
            >
              <DownloadCloud className="h-3.5 w-3.5" />
              拉取 ↓{snap.behindCount}
            </button>
          )}
          {snap.remoteUrl && (
            <button
              disabled={busy !== null}
              onClick={async () => {
                setBusy("push");
                try {
                  const [msg, updated] = await api.runGitPush(projectId);
                  onViewUpdated(updated);
                  await loadGit(true);
                  onToast(msg, "success");
                } catch (err) {
                  onToast(`推送失败: ${String(err)}`, "error");
                } finally {
                  setBusy(null);
                }
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1.5 font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
            >
              <UploadCloud className="h-3.5 w-3.5" />
              推送{snap.aheadCount > 0 ? ` ↑${snap.aheadCount}` : ""}
            </button>
          )}
          <button
            onClick={() => loadGit(true)}
            className="rounded-lg border border-[var(--border-hairline)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
            title="刷新 Git 状态"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>
      </section>

      {/* Merge Conflict Banner */}
      {snap.mergingInProgress && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-500" />
              <div>
                <div className="font-semibold text-rose-700 dark:text-rose-300">
                  正在合并中：存在 {snap.conflictedFiles.length} 个冲突文件
                </div>
                {snap.conflictedFiles.length > 0 && (
                  <div className="mt-1 flex flex-wrap gap-1.5 font-mono text-[11px] text-rose-600 dark:text-rose-300">
                    {snap.conflictedFiles.map((f) => (
                      <span
                        key={f}
                        className="rounded bg-rose-500/15 px-1.5 py-0.5"
                      >
                        {f}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={handleResolveConflictsWithClaude}
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 font-medium text-white hover:bg-[var(--accent-solid-hover)]"
              >
                <Play className="h-3.5 w-3.5" />
                用 Claude 解决冲突
              </button>
              <button
                disabled={busy !== null}
                onClick={() =>
                  onConfirm({
                    title: "中止当前合并",
                    description:
                      "将执行 `git merge --abort` 并回退到合并前的分支状态。",
                    confirmLabel: "中止合并",
                    danger: true,
                    onConfirm: async () => {
                      const [msg, updated] = await api.gitAbortMerge(projectId);
                      onViewUpdated(updated);
                      await loadGit(true);
                      onToast(msg, "info");
                    },
                  })
                }
                className="rounded-lg border border-rose-500/40 px-3 py-1.5 font-medium text-rose-600 hover:bg-rose-500/15 dark:text-rose-300"
              >
                中止合并
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main 2-column Git Workspace */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* Left: Changed Files & Commit */}
        <section className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4 lg:col-span-7">
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
              <GitCommitHorizontal className="h-4 w-4 text-[var(--accent)]" />
              工作区变动（{snap.changedFiles.length} 个文件）
            </h2>
            {snap.changedFiles.length > 0 && (
              <button
                onClick={toggleAllFiles}
                className="text-xs text-[var(--accent)] hover:underline"
              >
                {allSelected ? "取消全选" : "全选变动文件"}
              </button>
            )}
          </div>

          {snap.changedFiles.length === 0 ? (
            <div className="flex items-center justify-center gap-2 rounded-lg border border-dashed border-[var(--border-hairline)] py-8 text-xs text-emerald-600 dark:text-emerald-400">
              <Check className="h-4 w-4" />
              工作区干净，没有未提交改动
            </div>
          ) : (
            <div className="max-h-64 divide-y divide-[var(--border-hairline)] overflow-y-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]">
              {snap.changedFiles.map((f) => (
                <label
                  key={f.path}
                  className="flex cursor-pointer items-center justify-between gap-2 px-3 py-2 text-xs hover:bg-[var(--surface-subtle)]/50"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <input
                      type="checkbox"
                      checked={selectedFiles.has(f.path)}
                      onChange={() => toggleFile(f.path)}
                      className="rounded accent-[var(--accent-solid)]"
                    />
                    <span className="truncate font-mono text-[var(--text-primary)]">
                      {f.path}
                    </span>
                  </div>
                  <span
                    className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                      f.statusLabel === "删除" || f.statusLabel === "冲突"
                        ? "bg-rose-500/15 text-rose-600 dark:text-rose-300"
                        : f.statusLabel === "新增" || f.statusLabel === "未跟踪"
                        ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300"
                        : "bg-amber-500/15 text-amber-600 dark:text-amber-300"
                    }`}
                  >
                    {f.statusLabel}
                  </span>
                </label>
              ))}
            </div>
          )}

          {/* Commit Message Box */}
          <div className="space-y-2 pt-1">
            <div className="flex flex-wrap items-center gap-1">
              <span className="mr-1 text-[11px] text-[var(--text-muted)]">
                快捷前缀：
              </span>
              {COMMIT_PREFIXES.map((prefix) => (
                <button
                  key={prefix}
                  type="button"
                  onClick={() =>
                    setCommitMsg((cur) =>
                      cur.startsWith(prefix) ? cur : `${prefix}${cur}`
                    )
                  }
                  className="rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
                >
                  {prefix.trim()}
                </button>
              ))}
            </div>
            <textarea
              rows={2}
              value={commitMsg}
              onChange={(e) => setCommitMsg(e.target.value)}
              placeholder="输入提交说明（例如：feat: 支持总览表格列宽拖拽与托盘常驻）..."
              className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-2.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] text-[var(--text-muted)]">
                已选 {selectedFiles.size} / {snap.changedFiles.length} 个文件
              </span>
              <div className="flex items-center gap-2">
                <button
                  disabled={
                    busy !== null ||
                    selectedFiles.size === 0 ||
                    !commitMsg.trim()
                  }
                  onClick={() => handleCommit(false)}
                  className="rounded-lg bg-[var(--accent-solid)] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-40"
                >
                  {busy === "commit" ? "提交中..." : "提交 (Commit)"}
                </button>
                {snap.remoteUrl && (
                  <button
                    disabled={
                      busy !== null ||
                      selectedFiles.size === 0 ||
                      !commitMsg.trim()
                    }
                    onClick={() => handleCommit(true)}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-40"
                  >
                    <UploadCloud className="h-3.5 w-3.5" />
                    {busy === "commit-push" ? "提交并推送..." : "提交并推送"}
                  </button>
                )}
              </div>
            </div>
          </div>
        </section>

        {/* Right: Merge + Stash + Commit History */}
        <div className="space-y-5 lg:col-span-5">
          {/* Branch Merge */}
          <section className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4 text-xs">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
              <GitMerge className="h-4 w-4 text-violet-500" />
              分支合并
            </h2>
            {otherBranches.length === 0 ? (
              <p className="text-[var(--text-muted)]">
                当前只有一个本地分支，暂无可合并来源。
              </p>
            ) : (
              <>
                <div className="flex items-center gap-2">
                  <select
                    value={mergeSource}
                    onChange={(e) => setMergeSource(e.target.value)}
                    className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
                  >
                    {otherBranches.map((b) => (
                      <option key={b} value={b}>
                        {b}
                      </option>
                    ))}
                  </select>
                  <span className="text-[var(--text-muted)]">→</span>
                  <span className="rounded bg-[var(--surface-subtle)] px-2 py-1 font-mono font-semibold text-[var(--text-primary)]">
                    {snap.currentBranch}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                    <input
                      type="checkbox"
                      checked={mergeNoFf}
                      onChange={(e) => setMergeNoFf(e.target.checked)}
                      className="rounded accent-violet-600"
                    />
                    保留合并节点（--no-ff）
                  </label>
                  <button
                    disabled={busy !== null || !mergeSource}
                    onClick={handleMergeBranch}
                    className="rounded-lg bg-violet-600 px-3 py-1.5 font-medium text-white hover:bg-violet-700 disabled:opacity-40"
                  >
                    合并到当前分支
                  </button>
                </div>
              </>
            )}
          </section>

          {/* Stash Box */}
          <section className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4 text-xs">
            <div className="flex items-center justify-between">
              <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                <Archive className="h-4 w-4 text-amber-500" />
                暂存箱 (Stash · {snap.stashes.length})
              </h2>
            </div>

            {snap.changedFiles.length > 0 && (
              <div className="flex items-center gap-1.5">
                <input
                  value={stashMsg}
                  onChange={(e) => setStashMsg(e.target.value)}
                  placeholder="可选暂存备注（切分支前临时收起改动）"
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-amber-500 focus:outline-none"
                />
                <button
                  disabled={busy !== null}
                  onClick={async () => {
                    setBusy("stash");
                    try {
                      const [msg, updated] = await api.gitStashPush(
                        projectId,
                        stashMsg.trim() || null
                      );
                      setStashMsg("");
                      onViewUpdated(updated);
                      await loadGit(true);
                      onToast(msg, "success");
                    } catch (err) {
                      onToast(`暂存失败: ${String(err)}`, "error");
                    } finally {
                      setBusy(null);
                    }
                  }}
                  className="shrink-0 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 font-medium text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
                >
                  暂存改动
                </button>
              </div>
            )}

            {snap.stashes.length === 0 ? (
              <p className="text-[11px] text-[var(--text-muted)]">
                暂存箱为空
              </p>
            ) : (
              <div className="max-h-36 space-y-1.5 overflow-y-auto">
                {snap.stashes.map((st) => (
                  <div
                    key={st.reference}
                    className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5"
                  >
                    <div className="min-w-0 flex-1">
                      <span className="mr-1.5 font-mono text-[10px] text-amber-600 dark:text-amber-400">
                        {st.reference}
                      </span>
                      <span className="truncate text-[11px] text-[var(--text-primary)]">
                        {st.message}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        disabled={busy !== null}
                        onClick={async () => {
                          setBusy("pop");
                          try {
                            const [msg, updated] = await api.gitStashPop(
                              projectId,
                              st.reference
                            );
                            onViewUpdated(updated);
                            await loadGit(true);
                            onToast(msg, "success");
                          } catch (err) {
                            onToast(`恢复失败: ${String(err)}`, "error");
                          } finally {
                            setBusy(null);
                          }
                        }}
                        title="恢复并移除该暂存 (git stash pop)"
                        className="rounded p-1 text-emerald-600 hover:bg-emerald-500/10"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                      </button>
                      <button
                        disabled={busy !== null}
                        onClick={async () => {
                          try {
                            const msg = await api.gitStashDrop(
                              projectId,
                              st.reference
                            );
                            await loadGit(true);
                            onToast(msg, "info");
                          } catch (err) {
                            onToast(`丢弃失败: ${String(err)}`, "error");
                          }
                        }}
                        title="丢弃该暂存"
                        className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Recent Commits */}
          <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
            <h2 className="mb-2.5 text-sm font-semibold text-[var(--text-primary)]">
              最近提交历史（近 15 条）
            </h2>
            {snap.recentCommits.length === 0 ? (
              <p className="text-xs text-[var(--text-muted)]">尚无提交历史</p>
            ) : (
              <div className="max-h-64 divide-y divide-[var(--border-hairline)] overflow-y-auto">
                {snap.recentCommits.map((c) => (
                  <div
                    key={c.shortHash}
                    className="flex items-start justify-between gap-2 py-2 text-xs first:pt-0 last:pb-0"
                  >
                    <div className="min-w-0 flex-1">
                      <span className="mr-1.5 rounded bg-[var(--surface-subtle)] px-1 py-0.5 font-mono text-[10px] text-[var(--accent)]">
                        {c.shortHash}
                      </span>
                      <span className="text-[var(--text-primary)]">
                        {c.subject}
                      </span>
                    </div>
                    <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-mono text-[10px] text-[var(--text-muted)]">
                      <Clock className="h-2.5 w-2.5 opacity-60" />
                      {formatRelativeTime(c.timestamp)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
