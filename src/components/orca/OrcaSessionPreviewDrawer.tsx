import {
  Archive,
  ArchiveRestore,
  ArrowLeftRight,
  ExternalLink,
  GitBranch,
  Loader2,
  RefreshCw,
  Send,
  Star,
  StickyNote,
  Terminal,
  WifiOff,
} from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api } from "../../api";
import { ENGINE_DOT_CLASS, ENGINE_NEUTRAL_PILL_CLASS } from "../../lib/aiEngine";
import { formatRelativeTime } from "../../lib/promptBundle";
import type { OrcaAgentSession, OrcaAgentTranscript } from "../../types";

export interface OrcaSessionPreviewDrawerProps {
  session: OrcaAgentSession;
  online: boolean;
  headerActions?: ReactNode;
  isBookmarked?: boolean;
  onToggleBookmark?: () => void;
  onArchiveToggle?: () => void;
  onRecordProgress?: (session: OrcaAgentSession) => void;
  onStartRelay?: (session: OrcaAgentSession) => void;
  onRelayToT3?: (session: OrcaAgentSession) => void;
  onSentMessage?: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

export function OrcaSessionPreviewDrawer({
  session,
  online,
  headerActions,
  isBookmarked,
  onToggleBookmark,
  onArchiveToggle,
  onRecordProgress,
  onStartRelay,
  onRelayToT3,
  onSentMessage,
  onToast,
}: OrcaSessionPreviewDrawerProps) {
  const [transcript, setTranscript] = useState<OrcaAgentTranscript | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [replyText, setReplyText] = useState("");
  const [sending, setSending] = useState(false);
  const [focusing, setFocusing] = useState(false);
  const [markingRead, setMarkingRead] = useState(false);

  const worktreeSelector = session.worktreeId
    ? `id:${session.worktreeId}`
    : session.worktreePath
    ? `path:${session.worktreePath}`
    : null;

  const markReadBestEffort = useCallback(
    async (notify = false) => {
      if (!online || !session.unread || !worktreeSelector) return;
      setMarkingRead(true);
      try {
        await api.markOrcaWorktreeRead(worktreeSelector);
        if (notify) onToast("已同步清除 Orca 侧边栏未读标记", "success");
        onSentMessage?.();
      } catch (e) {
        if (notify) onToast(`清除 Orca 未读失败: ${String(e)}`, "error");
      } finally {
        setMarkingRead(false);
      }
    },
    [online, session.unread, worktreeSelector, onSentMessage, onToast]
  );

  const loadMessages = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await api.readOrcaAgentMessages(session.orcaSessionId, 24);
      setTranscript(res);
    } catch (e) {
      setLoadError(String(e));
    } finally {
      setLoading(false);
    }
  }, [session.orcaSessionId]);

  useEffect(() => {
    setReplyText("");
    void loadMessages();
  }, [loadMessages]);

  const handleFocus = async () => {
    setFocusing(true);
    try {
      const res = await api.focusOrcaSession({
        orcaSessionId: session.orcaSessionId,
        kind: session.kind,
        worktreeId: session.worktreeId || null,
        worktreePath: session.worktreePath || null,
        workspaceKind: session.workspaceKind || null,
        botName: session.botName ?? null,
        terminalHandle: session.terminalHandle || null,
        sessionTitle: session.title || null,
      });
      if (res.detail) {
        onToast(res.detail, "info");
      } else if (!res.ok) {
        onToast("未能找到运行中的 Orca 窗口", "error");
      }
    } catch (e) {
      onToast(String(e), "error");
    } finally {
      setFocusing(false);
    }
  };

  const handleSend = async () => {
    const text = replyText.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      await api.sendOrcaAgentMessage(session.orcaSessionId, text, false);
      setReplyText("");
      onToast("已发送追问到 Orca 会话", "success");
      onSentMessage?.();
      setTimeout(() => {
        void loadMessages();
      }, 600);
    } catch (e) {
      onToast(String(e), "error");
    } finally {
      setSending(false);
    }
  };

  const isChat = session.kind === "chat";
  const statusLabel =
    session.state === "working"
      ? "运行中"
      : session.state === "blocked" || session.state === "waiting"
      ? "待介入"
      : session.unread
      ? "待读"
      : "已完成";
  const statusClass =
    session.state === "working"
      ? "border-sky-500/30 bg-sky-500/10 text-sky-600 dark:text-sky-400"
      : session.state === "blocked" || session.state === "waiting"
      ? "border-rose-500/30 bg-rose-500/10 text-rose-600 dark:text-rose-400"
      : session.unread
      ? "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400"
      : "border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-[var(--text-muted)]";

  return (
    <div className="flex min-h-0 flex-1 flex-col [overflow-wrap:anywhere]">
      {/* Header */}
      <div className="pm-blade-section shrink-0 border-b border-[var(--border-hairline)] px-4 pt-3 pb-2.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
              <span
                className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] leading-none font-medium ${ENGINE_NEUTRAL_PILL_CLASS}`}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${ENGINE_DOT_CLASS.orca}`} />
                Orca · {session.subAgent}
              </span>
              <span
                className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] leading-none font-medium ${statusClass}`}
              >
                {statusLabel}
              </span>
              {!isChat && (
                <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] px-1.5 py-0.5 text-[10px] leading-none">
                  <Terminal className="h-2.5 w-2.5" />
                  Terminal
                </span>
              )}
              {session.isWorktreeArchived && (
                <span className="rounded-md border border-[var(--border-hairline)] px-1.5 py-0.5 text-[10px] leading-none">
                  Orca 已归档
                </span>
              )}
              {!online && (
                <span className="inline-flex items-center gap-1 rounded-md border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] leading-none text-amber-600 dark:text-amber-400">
                  <WifiOff className="h-2.5 w-2.5" />
                  离线快照
                </span>
              )}
            </div>
            <h3 className="mt-1.5 text-sm font-semibold text-[var(--text-primary)] leading-snug">
              {session.title}
            </h3>
            <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-[var(--text-muted)]">
              <span>{session.projectName || session.repoName || "未归属项目"}</span>
              {session.branch && (
                <span className="inline-flex items-center gap-1 font-mono text-[10px]">
                  <GitBranch className="h-3 w-3" />
                  {session.branch}
                </span>
              )}
              {session.updatedTs > 0 && (
                <span>{formatRelativeTime(new Date(session.updatedTs * 1000).toISOString())}</span>
              )}
            </div>
            {session.worktreePath && (
              <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--text-muted)]/80">
                {session.worktreePath}
              </div>
            )}
          </div>
          {headerActions}
        </div>

        {/* Action Bar */}
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={focusing}
            onClick={() => void handleFocus()}
            className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent)] px-2.5 py-1 text-[11px] font-medium text-white hover:opacity-90 disabled:opacity-50"
          >
            {focusing ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <ExternalLink className="h-3 w-3" />
            )}
            唤起 Orca
          </button>
          {online && session.unread && worktreeSelector && (
            <button
              type="button"
              disabled={markingRead}
              onClick={() => void markReadBestEffort(true)}
              title="同步清除 Orca 侧边栏的未读蓝点"
              className="inline-flex items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[11px] font-medium text-amber-700 hover:bg-amber-500/20 disabled:opacity-50 dark:text-amber-300"
            >
              {markingRead ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
              标已读
            </button>
          )}
          {onRecordProgress && (
            <button
              type="button"
              onClick={() => {
                void markReadBestEffort(false);
                onRecordProgress(session);
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
            >
              <StickyNote className="h-3 w-3" />
              记进展
            </button>
          )}
          {onStartRelay && (
            <button
              type="button"
              onClick={() => onStartRelay(session)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
            >
              <ArrowLeftRight className="h-3 w-3" />
              接力
            </button>
          )}
          {onRelayToT3 && (
            <button
              type="button"
              onClick={() => onRelayToT3(session)}
              title="提取此 Orca 会话摘要并预选 T3 Code 发起接力"
              className="inline-flex items-center gap-1 rounded-lg border border-sky-500/40 bg-sky-500/10 px-2 py-1 text-[11px] font-medium text-sky-700 hover:bg-sky-500/20 dark:text-sky-300"
            >
              <ArrowLeftRight className="h-3 w-3" />
              转交 T3
            </button>
          )}
          {onToggleBookmark && (
            <button
              type="button"
              onClick={onToggleBookmark}
              className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] ${
                isBookmarked
                  ? "border-amber-400/50 bg-amber-500/10 text-amber-600 dark:text-amber-400"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
              }`}
            >
              <Star className={`h-3 w-3 ${isBookmarked ? "fill-current" : ""}`} />
              {isBookmarked ? "已收藏" : "收藏"}
            </button>
          )}
          {onArchiveToggle && (
            <button
              type="button"
              onClick={() => {
                if (!session.isLocalArchived) {
                  void markReadBestEffort(false);
                }
                onArchiveToggle();
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
              title="本地软归档（不改写 Orca 状态；归档时同步清除 Orca 未读蓝点）"
            >
              {session.isLocalArchived ? (
                <>
                  <ArchiveRestore className="h-3 w-3" />
                  恢复
                </>
              ) : (
                <>
                  <Archive className="h-3 w-3" />
                  归档
                </>
              )}
            </button>
          )}
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadMessages()}
            className="ml-auto inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2 py-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            title="刷新对话记录"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {/* Transcript body */}
      <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-4 py-3">
        {loading && !transcript && (
          <div className="flex items-center gap-2 py-6 text-xs text-[var(--text-muted)]">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            正在读取 Orca 对话记录...
          </div>
        )}
        {loadError && !transcript && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-300">
            <div>暂无法拉取实时对话：{loadError}</div>
            {(session.lastAssistantMessage || session.cachedExcerpt) && (
              <div className="mt-2 whitespace-pre-wrap text-[var(--text-secondary)]">
                {session.cachedExcerpt || session.lastAssistantMessage}
              </div>
            )}
          </div>
        )}
        {transcript && transcript.messages.length === 0 && (
          <div className="py-6 text-center text-xs text-[var(--text-muted)]">
            {transcript.fallbackExcerpt || session.lastAssistantMessage || "暂无可展示的消息记录"}
          </div>
        )}
        {transcript?.messages.map((m, idx) => {
          const isUser = m.role === "user";
          return (
            <div
              key={idx}
              className={`rounded-lg border px-3 py-2 text-xs leading-relaxed ${
                isUser
                  ? "border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-[var(--text-primary)]"
                  : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-secondary)]"
              }`}
            >
              <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-[var(--text-muted)]">
                {isUser ? "User" : session.subAgent || "Assistant"}
              </div>
              <div className="whitespace-pre-wrap break-words">{m.text}</div>
            </div>
          );
        })}
      </div>

      {/* In-place Chat follow-up composer */}
      <div className="shrink-0 border-t border-[var(--border-hairline)] bg-[var(--surface-panel)] px-4 py-2.5">
        {isChat && online ? (
          <div className="flex items-end gap-2">
            <textarea
              rows={2}
              value={replyText}
              onChange={(e) => setReplyText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
              placeholder="原地向该 Orca Chat 发送追问（Ctrl+Enter 发送）..."
              className="min-h-[48px] flex-1 resize-none rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
            <button
              type="button"
              disabled={sending || !replyText.trim()}
              onClick={() => void handleSend()}
              className="inline-flex h-9 items-center gap-1 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-white hover:opacity-90 disabled:opacity-40"
            >
              {sending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
              发送
            </button>
          </div>
        ) : (
          <div className="text-[11px] text-[var(--text-muted)]">
            {!online
              ? "Orca 当前离线，仅展示本地 ULTE 历史快照；启动 Orca 后可原地追问。"
              : "终端类 Orca 会话不支持 agent send 原地追问，请点击上方「唤起 Orca」切至对应终端。"}
          </div>
        )}
      </div>
    </div>
  );
}
