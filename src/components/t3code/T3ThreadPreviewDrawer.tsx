import {
  Archive,
  ArchiveRestore,
  Bot,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  FileText,
  FolderOpen,
  MessageSquare,
  Pin,
  PinOff,
  RotateCcw,
  Trash2,
  User,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api, copyTextToClipboard } from "../../api";
import { formatRelativeTime } from "../../lib/promptBundle";
import type { T3ThreadBatchAction, T3ThreadEntry, T3ThreadPreview } from "../../types";

export function T3ThreadPreviewDrawer({
  thread,
  homeOverride,
  onClose,
  onQuickAction,
  onExportMarkdown,
  onRecordProgress,
  onToast,
}: {
  thread: T3ThreadEntry | null;
  homeOverride: string | null;
  onClose: () => void;
  onQuickAction: (action: T3ThreadBatchAction, thread: T3ThreadEntry) => void;
  onExportMarkdown?: (thread: T3ThreadEntry) => void;
  onRecordProgress?: (thread: T3ThreadEntry) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [preview, setPreview] = useState<T3ThreadPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!thread) {
      setPreview(null);
      return;
    }
    let alive = true;
    setLoading(true);
    setError(null);
    api
      .getT3ThreadPreview(thread.threadId, homeOverride, 16)
      .then((res) => {
        if (alive) setPreview(res);
      })
      .catch((err) => {
        if (alive) setError(String(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [thread, homeOverride]);

  if (!thread) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/40 backdrop-blur-xs">
      <div className="flex h-full w-full max-w-xl flex-col border-l border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border-hairline)] px-5 py-4">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
              <MessageSquare className="h-3.5 w-3.5 text-[var(--accent)]" />
              <span className="truncate font-medium text-[var(--text-secondary)]">
                {thread.projectTitle}
              </span>
              <span>·</span>
              <span className="font-mono">{thread.threadId.slice(0, 8)}</span>
            </div>
            <h3 className="mt-1 text-sm font-semibold text-[var(--text-primary)]">
              {thread.title || "(无标题会话)"}
            </h3>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
              {preview && <span>共 {preview.totalMessages} 条消息（显示最近 {preview.messages.length} 条）</span>}
              <span>更新于 {formatRelativeTime(thread.updatedAt)}</span>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Messages */}
        <div className="flex-1 space-y-3 overflow-y-auto bg-[var(--surface-base)] px-5 py-4">
          {loading ? (
            <div className="flex h-40 items-center justify-center text-xs text-[var(--text-muted)]">
              正在只读加载最近对话记录...
            </div>
          ) : error ? (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/8 p-3 text-xs text-rose-600 dark:text-rose-300">
              读取失败：{error}
            </div>
          ) : !preview || preview.messages.length === 0 ? (
            <div className="flex h-40 items-center justify-center rounded-xl border border-dashed border-[var(--border-hairline)] text-xs text-[var(--text-muted)]">
              该会话暂无可预览的文本消息记录
            </div>
          ) : (
            preview.messages.map((m) => {
              const isUser = m.role === "user";
              return (
                <div
                  key={m.messageId}
                  className={`rounded-xl border px-3.5 py-2.5 text-xs ${
                    isUser
                      ? "border-[var(--accent-border)] bg-[var(--accent-soft)]/45"
                      : "border-[var(--border-hairline)] bg-[var(--surface-panel)]"
                  }`}
                >
                  <div className="mb-1 flex items-center justify-between text-[10px] text-[var(--text-muted)]">
                    <span className="inline-flex items-center gap-1 font-semibold text-[var(--text-secondary)]">
                      {isUser ? (
                        <User className="h-3 w-3 text-[var(--accent)]" />
                      ) : (
                        <Bot className="h-3 w-3 text-emerald-500" />
                      )}
                      {isUser ? "用户" : m.role === "assistant" ? "助手" : m.role}
                    </span>
                    <span>{formatRelativeTime(m.createdAt)}</span>
                  </div>
                  <div className="whitespace-pre-wrap break-words leading-relaxed text-[var(--text-primary)]">
                    {m.text}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Footer quick actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] bg-[var(--surface-panel)] px-5 py-3 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            {thread.workspaceRoot && (
              <>
                <button
                  type="button"
                  onClick={() =>
                    api
                      .launchT3App(homeOverride, thread.workspaceRoot)
                      .then((msg) => onToast(msg, "success"))
                      .catch((e) => onToast(String(e), "error"))
                  }
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] hover:border-[var(--accent)]"
                >
                  <ExternalLink className="h-3 w-3" /> 在 T3 打开
                </button>
                <button
                  type="button"
                  onClick={() =>
                    api
                      .openInExplorer(thread.workspaceRoot)
                      .catch((e) => onToast(String(e), "error"))
                  }
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] hover:border-[var(--accent)]"
                >
                  <FolderOpen className="h-3 w-3" /> 打开目录
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() =>
                copyTextToClipboard(thread.threadId)
                  .then(() => onToast("已复制会话 ID", "success"))
                  .catch((e) => onToast(String(e), "error"))
              }
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] hover:border-[var(--accent)]"
            >
              <Copy className="h-3 w-3" /> 复制 ID
            </button>
            {onExportMarkdown && (
              <button
                type="button"
                onClick={() => onExportMarkdown(thread)}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] hover:border-[var(--accent)]"
              >
                <Download className="h-3 w-3" /> 导出 MD
              </button>
            )}
            {onRecordProgress && (
              <button
                type="button"
                onClick={() => onRecordProgress(thread)}
                className="inline-flex items-center gap-1 rounded-lg border border-sky-500/35 bg-sky-500/10 px-2.5 py-1 text-[11px] font-medium text-sky-700 hover:bg-sky-500/20 dark:text-sky-300"
              >
                <FileText className="h-3 w-3" /> 写入进展日志
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => onQuickAction(thread.isPinned ? "unpin" : "pin", thread)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] hover:border-[var(--accent)]"
            >
              {thread.isPinned ? <PinOff className="h-3 w-3" /> : <Pin className="h-3 w-3" />}
              {thread.isPinned ? "取消置顶" : "置顶"}
            </button>
            <button
              type="button"
              onClick={() =>
                onQuickAction(thread.isSettled ? "unsettle" : "settle", thread)
              }
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] hover:border-[var(--accent)]"
            >
              {thread.isSettled ? (
                <RotateCcw className="h-3 w-3" />
              ) : (
                <CheckCircle2 className="h-3 w-3" />
              )}
              {thread.isSettled ? "取消 Settle" : "Settle"}
            </button>
            <button
              type="button"
              onClick={() =>
                onQuickAction(thread.isArchived ? "unarchive" : "archive", thread)
              }
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] hover:border-[var(--accent)]"
            >
              {thread.isArchived ? (
                <ArchiveRestore className="h-3 w-3" />
              ) : (
                <Archive className="h-3 w-3" />
              )}
              {thread.isArchived ? "恢复" : "归档"}
            </button>
            <button
              type="button"
              onClick={() => onQuickAction("delete", thread)}
              className="inline-flex items-center gap-1 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-600 hover:bg-rose-500/20 dark:text-rose-400"
            >
              <Trash2 className="h-3 w-3" /> 删除
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
