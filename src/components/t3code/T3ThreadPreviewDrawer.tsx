import {
  Archive,
  ArchiveRestore,
  ArrowLeftRight,
  Bot,
  Check,
  Copy,
  Download,
  ExternalLink,
  FileText,
  FolderOpen,
  MessageSquare,
  Pin,
  PinOff,
  Trash2,
  User,
} from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { api, copyTextToClipboard } from "../../api";
import { formatRelativeTime } from "../../lib/promptBundle";
import {
  earlierLimit,
  readLruCache,
  writeLruCache,
} from "../../lib/sessionSplit";
import { isT3ThreadArchived } from "../../lib/t3codeUtils";
import type {
  T3ThreadBatchAction,
  T3ThreadEntry,
  T3ThreadPreview,
} from "../../types";

interface CachedThreadPreview {
  data: T3ThreadPreview;
  limit: number;
}

const PREVIEW_CACHE_MAX = 40;
const threadPreviewCache = new Map<string, CachedThreadPreview>();

function cacheKey(homeOverride: string | null, threadId: string): string {
  return `${homeOverride ?? ""}::${threadId}`;
}

export function T3ThreadPreviewDrawer({
  thread,
  homeOverride,
  headerActions,
  onQuickAction,
  onExportMarkdown,
  onRecordProgress,
  onRelayToOrca,
  onToast,
}: {
  thread: T3ThreadEntry | null;
  homeOverride: string | null;
  headerActions?: ReactNode;
  onQuickAction: (action: T3ThreadBatchAction, thread: T3ThreadEntry) => void;
  onExportMarkdown?: (thread: T3ThreadEntry) => void;
  onRecordProgress?: (thread: T3ThreadEntry) => void;
  onRelayToOrca?: (thread: T3ThreadEntry) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const initialCached = thread
    ? readLruCache(threadPreviewCache, cacheKey(homeOverride, thread.threadId))
    : undefined;

  const [preview, setPreview] = useState<T3ThreadPreview | null>(
    () => initialCached?.data ?? null
  );
  const [loading, setLoading] = useState(() => Boolean(thread && !initialCached));
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [limit, setLimit] = useState(() => initialCached?.limit ?? 24);
  const [retry, setRetry] = useState(0);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const streamRef = useRef<HTMLDivElement>(null);
  const preserveDistanceRef = useRef<number | null>(null);
  const prevThreadIdRef = useRef<string | null>(thread?.threadId ?? null);

  // When switching to another thread, hydrate from LRU cache synchronously so there is zero flash
  useEffect(() => {
    if (!thread) {
      prevThreadIdRef.current = null;
      setPreview(null);
      setLoading(false);
      setLoadingEarlier(false);
      setError(null);
      return;
    }
    if (prevThreadIdRef.current !== thread.threadId) {
      prevThreadIdRef.current = thread.threadId;
      preserveDistanceRef.current = null;
      setError(null);
      setLoadingEarlier(false);
      const cached = readLruCache(
        threadPreviewCache,
        cacheKey(homeOverride, thread.threadId)
      );
      if (cached) {
        setPreview(cached.data);
        setLimit(cached.limit);
        setLoading(false);
      } else {
        setPreview(null);
        setLimit(24);
        setLoading(true);
      }
    }
  }, [thread?.threadId, homeOverride]);

  // Fetch latest preview (silent background refresh when LRU cache already hydrated)
  useEffect(() => {
    if (!thread) return;
    let alive = true;
    const key = cacheKey(homeOverride, thread.threadId);
    const cached = readLruCache(threadPreviewCache, key);
    const isEarlierFetch = Boolean(cached && limit > cached.limit);

    if (isEarlierFetch) {
      setLoadingEarlier(true);
    } else if (!cached) {
      setLoading(true);
    }
    setError(null);

    api
      .getT3ThreadPreview(thread.threadId, homeOverride, limit)
      .then((res) => {
        if (!alive) return;
        writeLruCache(
          threadPreviewCache,
          key,
          { data: res, limit },
          PREVIEW_CACHE_MAX
        );
        const el = streamRef.current;
        if (isEarlierFetch && el) {
          preserveDistanceRef.current = el.scrollHeight - el.scrollTop;
        } else if (!cached) {
          preserveDistanceRef.current = 0;
        } else {
          // Silent refresh: stick to bottom only if user is already near bottom
          const nearBottom =
            !el || el.scrollHeight - (el.scrollTop + el.clientHeight) < 80;
          preserveDistanceRef.current = nearBottom ? 0 : null;
        }
        setPreview(res);
      })
      .catch((err) => {
        if (!alive) return;
        const msg = String(err);
        if (cached) {
          onToast(`刷新聊天记录失败：${msg}`, "error");
        }
        setError(msg);
      })
      .finally(() => {
        if (!alive) return;
        setLoading(false);
        setLoadingEarlier(false);
      });

    return () => {
      alive = false;
    };
  }, [thread?.threadId, homeOverride, limit, retry]);

  // Scroll to bottom on thread switch / initial load, or keep reading anchor after loading earlier messages
  useLayoutEffect(() => {
    const el = streamRef.current;
    if (!el || !preview) return;
    if (preserveDistanceRef.current === null) {
      el.scrollTop = el.scrollHeight;
    } else {
      el.scrollTop = el.scrollHeight - preserveDistanceRef.current;
    }
  }, [preview, thread?.threadId]);

  if (!thread) return null;

  const handleCopyMessage = (messageId: string, text: string) => {
    copyTextToClipboard(text)
      .then(() => {
        setCopiedId(messageId);
        onToast("已复制消息", "success");
        window.setTimeout(() => {
          setCopiedId((cur) => (cur === messageId ? null : cur));
        }, 1600);
      })
      .catch((e) => onToast(String(e), "error"));
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col [overflow-wrap:anywhere]">
      {/* Header matching ProjectMissionBlade rhythm */}
      <div className="pm-blade-section shrink-0 border-b border-[var(--border-hairline)] px-4 pt-3 pb-2.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
              <MessageSquare className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
              <span className="truncate font-medium text-[var(--text-secondary)]">
                {thread.projectTitle}
              </span>
              <span className="opacity-50">·</span>
              <span className="font-mono">{thread.threadId.slice(0, 8)}</span>
            </div>
            <h3
              className="mt-1 line-clamp-2 text-sm font-semibold tracking-tight text-[var(--text-primary)]"
              title={thread.title || "(无标题会话)"}
            >
              {thread.title || "(无标题会话)"}
            </h3>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
              {preview && (
                <span>
                  共 {preview.totalMessages} 条消息（显示最近{" "}
                  {preview.messages.length} 条）
                </span>
              )}
              <span>更新于 {formatRelativeTime(thread.updatedAt)}</span>
            </div>
          </div>
          {headerActions}
        </div>
      </div>

      {/* Messages */}
      <div
        ref={streamRef}
        className="flex-1 space-y-2.5 overflow-y-auto bg-[var(--surface-base)] px-4 py-3.5"
      >
        {preview && preview.totalMessages > preview.messages.length && (
          <div className="flex justify-center pb-1">
            <button
              type="button"
              disabled={loadingEarlier || (!error && limit >= 200)}
              onClick={() =>
                error
                  ? setRetry((n) => n + 1)
                  : setLimit((cur) => earlierLimit(cur))
              }
              className="inline-flex items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-1 text-[11px] font-medium text-[var(--accent)] transition hover:border-[var(--accent-border)] hover:bg-[var(--accent-soft)]/50 disabled:opacity-50"
            >
              {error
                ? "重试加载更早消息"
                : limit >= 200
                  ? "已达单次预览上限"
                  : loadingEarlier
                    ? "正在加载更早消息…"
                    : "加载更早消息"}
              <span className="font-mono text-[10px] text-[var(--text-muted)]">
                ({preview.messages.length}/{preview.totalMessages})
              </span>
            </button>
          </div>
        )}

        {loading && !preview ? (
          <div className="space-y-3 py-2" aria-label="正在加载聊天记录">
            <div className="ml-8 space-y-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-3">
              <div className="pm-skeleton h-2.5 w-20 rounded" />
              <div className="pm-skeleton h-3 w-4/5 rounded" />
            </div>
            <div className="mr-6 space-y-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-3">
              <div className="pm-skeleton h-2.5 w-16 rounded" />
              <div className="pm-skeleton h-3 w-full rounded" />
              <div className="pm-skeleton h-3 w-5/6 rounded" />
              <div className="pm-skeleton h-3 w-2/3 rounded" />
            </div>
            <div className="ml-10 space-y-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-3">
              <div className="pm-skeleton h-2.5 w-24 rounded" />
              <div className="pm-skeleton h-3 w-3/4 rounded" />
            </div>
          </div>
        ) : error && !preview ? (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/8 p-3 text-xs text-rose-600 dark:text-rose-300">
            读取失败：{error}
          </div>
        ) : !preview || preview.messages.length === 0 ? (
          <div className="flex h-40 items-center justify-center rounded-xl border border-dashed border-[var(--border-hairline)] text-xs text-[var(--text-muted)]">
            该会话暂无可预览的文本消息记录
          </div>
        ) : (
          <div key={thread.threadId} className="pm-blade-content-in space-y-2.5">
            {preview.messages.map((m) => {
              const isUser = m.role === "user";
              const isCopied = copiedId === m.messageId;
              return (
                <div
                  key={m.messageId}
                  className={`group rounded-xl border px-3.5 py-2.5 text-xs ${
                    isUser
                      ? "border-[var(--accent-border)] bg-[var(--accent-soft)]/45"
                      : "border-[var(--border-hairline)] bg-[var(--surface-panel)]"
                  }`}
                >
                  <div className="mb-1 flex items-center justify-between gap-2 text-[10px] text-[var(--text-muted)]">
                    <span className="inline-flex items-center gap-1 font-semibold text-[var(--text-secondary)]">
                      {isUser ? (
                        <User className="h-3 w-3 text-[var(--accent)]" />
                      ) : (
                        <Bot className="h-3 w-3 text-emerald-500" />
                      )}
                      {isUser
                        ? "用户"
                        : m.role === "assistant"
                          ? "助手"
                          : m.role}
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleCopyMessage(m.messageId, m.text)}
                        className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px] opacity-0 transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] group-hover:opacity-100 focus:opacity-100"
                      >
                        {isCopied ? (
                          <>
                            <Check className="h-2.5 w-2.5 text-emerald-500" />
                            <span className="text-emerald-600 dark:text-emerald-400">
                              已复制
                            </span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-2.5 w-2.5" />
                            复制
                          </>
                        )}
                      </button>
                      <span>{formatRelativeTime(m.createdAt)}</span>
                    </div>
                  </div>
                  <div className="whitespace-pre-wrap break-words leading-relaxed text-[var(--text-primary)]">
                    {m.text}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Footer quick actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] bg-[var(--surface-panel)] px-4 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() =>
              api
                .focusT3AppWindow(
                  homeOverride,
                  thread.workspaceRoot || null,
                  thread.threadId
                )
                .then((msg) => onToast(msg, "success"))
                .catch((e) => onToast(String(e), "error"))
            }
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] transition hover:border-[var(--accent)]"
          >
            <ExternalLink className="h-3 w-3" /> 在 T3 打开
          </button>
          {thread.workspaceRoot && (
            <button
              type="button"
              onClick={() =>
                api
                  .openInExplorer(thread.workspaceRoot)
                  .catch((e) => onToast(String(e), "error"))
              }
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] transition hover:border-[var(--accent)]"
            >
              <FolderOpen className="h-3 w-3" /> 打开目录
            </button>
          )}
          <button
            type="button"
            onClick={() =>
              copyTextToClipboard(thread.threadId)
                .then(() => onToast("已复制会话 ID", "success"))
                .catch((e) => onToast(String(e), "error"))
            }
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] transition hover:border-[var(--accent)]"
          >
            <Copy className="h-3 w-3" /> 复制 ID
          </button>
          {onExportMarkdown && (
            <button
              type="button"
              onClick={() => onExportMarkdown(thread)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] transition hover:border-[var(--accent)]"
            >
              <Download className="h-3 w-3" /> 导出 MD
            </button>
          )}
          {onRecordProgress && (
            <button
              type="button"
              onClick={() => onRecordProgress(thread)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent)] transition hover:bg-[var(--accent-soft-hover)]"
            >
              <FileText className="h-3 w-3" /> 写入进展
            </button>
          )}
          {onRelayToOrca && (
            <button
              type="button"
              onClick={() => onRelayToOrca(thread)}
              title="提取此 T3 线程摘要并预选 Orca 发起跨引擎接力"
              className="inline-flex items-center gap-1 rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-2.5 py-1 text-[11px] font-medium text-cyan-700 transition hover:bg-cyan-500/20 dark:text-cyan-300"
            >
              <ArrowLeftRight className="h-3 w-3" /> 转交 Orca
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() =>
              onQuickAction(thread.isPinned ? "unpin" : "pin", thread)
            }
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] transition hover:border-[var(--accent)]"
          >
            {thread.isPinned ? (
              <PinOff className="h-3 w-3" />
            ) : (
              <Pin className="h-3 w-3" />
            )}
            {thread.isPinned ? "取消置顶" : "置顶"}
          </button>
          <button
            type="button"
            onClick={() =>
              onQuickAction(
                isT3ThreadArchived(thread) ? "unarchive" : "archive",
                thread
              )
            }
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] transition hover:border-[var(--accent)]"
          >
            {isT3ThreadArchived(thread) ? (
              <ArchiveRestore className="h-3 w-3" />
            ) : (
              <Archive className="h-3 w-3" />
            )}
            {isT3ThreadArchived(thread) ? "恢复" : "归档"}
          </button>
          <button
            type="button"
            onClick={() => onQuickAction("delete", thread)}
            className="inline-flex items-center gap-1 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-600 transition hover:bg-rose-500/20 dark:text-rose-400"
          >
            <Trash2 className="h-3 w-3" /> 删除
          </button>
        </div>
      </div>
    </div>
  );
}
