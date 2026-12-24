import { Copy, Edit3, Play, Plus, Terminal, Trash2 } from "lucide-react";
import type { FormEvent } from "react";
import { api, copyTextToClipboard } from "../../api";
import { formatDateTime } from "../../lib/promptBundle";
import type {
  AiEngine,
  ProgressEntry,
  ProjectView,
  RunbookCommand,
} from "../../types";
import { CompanionCliCard } from "../CompanionCliCard";
import type { ConfirmState } from "../ConfirmModal";

export function ProjectProgressRunbookSidebar({
  view,
  progressEntries,
  detectedCommands,
  progressInput,
  setProgressInput,
  editingProgressId,
  setEditingProgressId,
  editingProgressDraft,
  setEditingProgressDraft,
  showAddCmd,
  setShowAddCmd,
  cmdLabel,
  setCmdLabel,
  cmdText,
  setCmdText,
  defaultAiEngine,
  enabledAiEngines,
  onAddProgress,
  onAddCustomCommand,
  onDeleteCustomCommand,
  onReloadDetail,
  onViewUpdated,
  onProjectUpdated,
  onConfirm,
  onToast,
}: {
  view: ProjectView;
  progressEntries: ProgressEntry[];
  detectedCommands: RunbookCommand[];
  progressInput: string;
  setProgressInput: (v: string) => void;
  editingProgressId: string | null;
  setEditingProgressId: (v: string | null) => void;
  editingProgressDraft: string;
  setEditingProgressDraft: (v: string) => void;
  showAddCmd: boolean;
  setShowAddCmd: (v: boolean | ((prev: boolean) => boolean)) => void;
  cmdLabel: string;
  setCmdLabel: (v: string) => void;
  cmdText: string;
  setCmdText: (v: string) => void;
  defaultAiEngine: AiEngine;
  enabledAiEngines: AiEngine[];
  onAddProgress: () => void;
  onAddCustomCommand: (e: FormEvent) => void;
  onDeleteCustomCommand: (cmdId: string) => void;
  onReloadDetail: () => Promise<void>;
  onViewUpdated: (updated: ProjectView) => void;
  onProjectUpdated: () => void;
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}) {
  return (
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
                onAddProgress();
              }
            }}
            placeholder="记录今日进展、里程碑或踩坑上下文（Ctrl + Enter 提交）..."
            className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-2.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
          />
          <div className="flex justify-end">
            <button
              onClick={onAddProgress}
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
                              await onReloadDetail();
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
                        onChange={(e) => setEditingProgressDraft(e.target.value)}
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
                            await onReloadDetail();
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
              onSubmit={onAddCustomCommand}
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

          {view.customCommands.length === 0 && detectedCommands.length === 0 ? (
            <p className="py-3 text-center text-xs text-[var(--text-muted)]">
              未检测到脚本命令，点右上角「添加命令」可记住启动/打包命令
            </p>
          ) : (
            <div className="max-h-60 space-y-1.5 overflow-y-auto pr-1">
              {[...view.customCommands, ...detectedCommands].map((cmd) => (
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
                            onToast(`已在终端运行：${cmd.command}`, "success")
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
                        onClick={() => onDeleteCustomCommand(cmd.id)}
                        title="删除自定义命令"
                        className="rounded p-1 text-[var(--text-muted)] opacity-0 transition group-hover:opacity-100 hover:bg-rose-500/10 hover:text-rose-500"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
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
            onViewUpdated(updated);
            onProjectUpdated();
          }}
          onToast={onToast}
        />
      )}
    </div>
  );
}
