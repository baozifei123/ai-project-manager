import {
  Copy,
  FileText,
  FolderOpen,
  MoreHorizontal,
  Pin,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api, copyTextToClipboard } from "../api";
import { formatRelativeTime } from "../lib/promptBundle";
import type { RecoverableAgentSession } from "../types";
import type { SessionProgressTarget } from "./SessionToProgressModal";

const DAY_WINDOWS: { value: number | null; label: string }[] = [
  { value: 1, label: "24 小时" },
  { value: 7, label: "7 天" },
  { value: 30, label: "30 天" },
  { value: null, label: "全部历史" },
];

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function leafName(cwd: string | null): string {
  if (!cwd) return "未记录目录";
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? cwd;
}

export function DeletedSessionsPane({
  onRestored,
  onRecordSessionProgress,
  onToast,
}: {
  onRestored: () => Promise<void>;
  onRecordSessionProgress?: (target: SessionProgressTarget) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [days, setDays] = useState<number | null>(30);
  const [sessions, setSessions] = useState<RecoverableAgentSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{
    session: RecoverableAgentSession;
    x: number;
    y: number;
  } | null>(null);

  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", close, true);
    };
  }, [ctxMenu]);

  const openCtxMenu = (
    e: React.MouseEvent,
    session: RecoverableAgentSession
  ) => {
    e.preventDefault();
    e.stopPropagation();
    const x = Math.min(e.clientX, window.innerWidth - 220);
    const y = Math.min(e.clientY, window.innerHeight - 280);
    setCtxMenu({ session, x: Math.max(8, x), y: Math.max(8, y) });
  };

  const loadSessions = async (windowDays: number | null) => {
    setLoading(true);
    try {
      const list = await api.listDeletedAgentSessions(windowDays, null);
      setSessions(list);
      setSelected(new Set());
    } catch (err) {
      onToast(`扫描已删除会话失败: ${String(err)}`, "error");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadSessions(days);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [days]);

  const projectOptions = useMemo(() => {
    const map = new Map<string, { cwd: string; label: string; count: number }>();
    for (const s of sessions) {
      if (!s.cwd) continue;
      const key = s.cwd.toLowerCase();
      const cur = map.get(key);
      if (cur) {
        cur.count += 1;
      } else {
        map.set(key, { cwd: s.cwd, label: leafName(s.cwd), count: 1 });
      }
    }
    return Array.from(map.values()).sort((a, b) => b.count - a.count);
  }, [sessions]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sessions.filter((s) => {
      if (projectFilter !== "all" && (s.cwd ?? "").toLowerCase() !== projectFilter) {
        return false;
      }
      if (!q) return true;
      return (
        s.shortId.toLowerCase().includes(q) ||
        s.name.toLowerCase().includes(q) ||
        (s.firstPrompt ?? "").toLowerCase().includes(q) ||
        (s.lastSummary ?? "").toLowerCase().includes(q) ||
        (s.cwd ?? "").toLowerCase().includes(q)
      );
    });
  }, [sessions, projectFilter, search]);

  const orphanedPinned = useMemo(
    () => sessions.filter((s) => s.wasPinned),
    [sessions]
  );

  const toggleSelect = (path: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const handleRestore = async (paths: string[], pin: boolean, key: string) => {
    if (paths.length === 0) return;
    setBusyKey(key);
    try {
      const rep = await api.restoreDeletedAgentSessions(paths, pin);
      onToast(rep.message, rep.failed.length > 0 ? "error" : "success");
      await Promise.all([loadSessions(days), onRestored()]);
    } catch (err) {
      onToast(`恢复失败: ${String(err)}`, "error");
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="space-y-3" data-testid="deleted-sessions-pane">
      {/* Orphaned pinned banner */}
      {orphanedPinned.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/8 px-4 py-2.5 text-xs">
          <div className="flex items-center gap-2 text-amber-800 dark:text-amber-200">
            <Pin className="h-3.5 w-3.5 shrink-0" />
            <span>
              检测到 <strong className="font-mono">{orphanedPinned.length}</strong> 条原本置顶但卡片已从 Agent View 删除的会话（完整对话历史均完好）
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={async () => {
                setBusyKey("__prune_orphan_pins__");
                try {
                  const removed = await api.pruneOrphanAgentPins();
                  onToast(
                    removed > 0
                      ? `已清理 ${removed} 条失效的原置顶标记（对话历史不受影响）`
                      : "没有需要清理的失效置顶标记",
                    "success"
                  );
                  await Promise.all([loadSessions(days), onRestored()]);
                } catch (err) {
                  onToast(`清理置顶标记失败: ${String(err)}`, "error");
                } finally {
                  setBusyKey(null);
                }
              }}
              title="仅从 pins.json 移除已无卡片的孤儿置顶 ID，绝不删除任何 .jsonl 对话记录"
              className="rounded-lg border border-amber-500/40 bg-[var(--surface-panel)] px-2.5 py-1 text-[11px] font-medium text-amber-800 hover:bg-amber-500/15 disabled:opacity-40 dark:text-amber-200"
            >
              {busyKey === "__prune_orphan_pins__"
                ? "清理中..."
                : "忽略并清理置顶标记"}
            </button>
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() =>
                handleRestore(
                  orphanedPinned.map((s) => s.jsonlPath),
                  true,
                  "__restore_pinned__"
                )
              }
              className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-3 py-1 text-[11px] font-medium text-white hover:bg-amber-700 disabled:opacity-40"
            >
              <RotateCcw className="h-3 w-3" />
              {busyKey === "__restore_pinned__"
                ? "恢复中..."
                : `一键恢复全部原置顶 (${orphanedPinned.length})`}
            </button>
          </div>
        </div>
      )}

      {/* Compact Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3.5 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg bg-[var(--surface-base)] p-0.5 text-[11px]">
            {DAY_WINDOWS.map((w) => (
              <button
                key={String(w.value)}
                type="button"
                onClick={() => setDays(w.value)}
                className={`rounded-md px-2 py-1 font-medium transition ${
                  days === w.value
                    ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {w.label}
              </button>
            ))}
          </div>

          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索标题、提问、ID 或项目路径..."
              className="w-56 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1 pl-8 pr-2.5 text-xs focus:border-[var(--accent)] focus:outline-none"
            />
          </div>

          <select
            value={projectFilter}
            onChange={(e) => setProjectFilter(e.target.value)}
            className="max-w-[200px] rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-xs text-[var(--text-secondary)]"
          >
            <option value="all">全部项目（{sessions.length}）</option>
            {projectOptions.map((opt) => (
              <option key={opt.cwd.toLowerCase()} value={opt.cwd.toLowerCase()}>
                {opt.label} ({opt.count})
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-1.5">
          {selected.size > 0 && (
            <>
              <button
                type="button"
                disabled={busyKey !== null}
                onClick={() =>
                  handleRestore(Array.from(selected), false, "__batch__")
                }
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-40"
              >
                <RotateCcw className="h-3 w-3" />
                恢复已选 ({selected.size})
              </button>
              <button
                type="button"
                disabled={busyKey !== null}
                onClick={() =>
                  handleRestore(Array.from(selected), true, "__batch_pin__")
                }
                className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-700 hover:bg-amber-500/20 disabled:opacity-40 dark:text-amber-300"
              >
                <Pin className="h-3 w-3" />
                恢复并置顶
              </button>
            </>
          )}
          <button
            type="button"
            disabled={loading}
            onClick={() => loadSessions(days)}
            title="重新扫描已删除会话"
            className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] disabled:opacity-40"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {/* Session List */}
      <div className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
        {loading ? (
          <p className="py-10 text-center text-xs text-[var(--text-muted)]">
            正在快速扫描 ~/.claude/projects 历史会话...
          </p>
        ) : filtered.length === 0 ? (
          <p className="py-10 text-center text-xs text-[var(--text-muted)]">
            当前时间范围与筛选下没有已删除且可恢复的会话。
          </p>
        ) : (
          <div className="divide-y divide-[var(--border-hairline)]">
            {filtered.slice(0, 120).map((s) => {
              const checked = selected.has(s.jsonlPath);
              const isRowBusy = busyKey === s.jsonlPath;
              return (
                <div
                  key={s.sessionId}
                  onContextMenu={(e) => openCtxMenu(e, s)}
                  className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs transition hover:bg-[var(--surface-base)]"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleSelect(s.jsonlPath)}
                      className="mt-1 shrink-0 rounded accent-[var(--accent-solid)]"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {s.wasPinned && (
                          <span className="inline-flex items-center gap-0.5 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                            <Pin className="h-2.5 w-2.5" />
                            原置顶
                          </span>
                        )}
                        <span className="truncate font-medium text-[var(--text-primary)]">
                          {s.name}
                        </span>
                        <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                          {s.shortId}
                        </span>
                        <span
                          title={s.cwd ?? undefined}
                          className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]"
                        >
                          {leafName(s.cwd)}
                        </span>
                      </div>
                      {(s.lastSummary || s.firstPrompt) && (
                        <p className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                          {s.lastSummary || s.firstPrompt}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2.5">
                    <span className="hidden font-mono text-[10.5px] text-[var(--text-muted)] sm:inline">
                      {formatBytes(s.fileSize)}
                    </span>
                    <span className="font-mono text-[11px] text-[var(--text-muted)]">
                      {formatRelativeTime(s.updatedTs)}
                    </span>
                    {s.cwd && (
                      <button
                        type="button"
                        onClick={() =>
                          api
                            .openClaudeResumeTerminal(s.cwd!, s.sessionId)
                            .then(() =>
                              onToast(`已启动终端续聊：${s.name}`, "success")
                            )
                            .catch((e) => onToast(String(e), "error"))
                        }
                        title={`直接在终端执行 claude --resume ${s.sessionId}`}
                        className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1.5 text-[var(--text-secondary)] hover:text-[var(--accent)]"
                      >
                        <Play className="h-3 w-3" />
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busyKey !== null}
                      onClick={() =>
                        handleRestore([s.jsonlPath], s.wasPinned, s.jsonlPath)
                      }
                      className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-40"
                    >
                      <RotateCcw className="h-3 w-3" />
                      {isRowBusy ? "恢复中..." : "恢复到 Agent View"}
                    </button>
                    <button
                      type="button"
                      onClick={(e) => openCtxMenu(e, s)}
                      title="更多操作（或直接右键条目）"
                      className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                    >
                      <MoreHorizontal className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
            {filtered.length > 120 && (
              <p className="py-3 text-center text-[11px] text-[var(--text-muted)]">
                已显示前 120 / {filtered.length} 条，请使用搜索框或项目筛选进一步定位。
              </p>
            )}
          </div>
        )}
      </div>

      {ctxMenu && (
        <div
          data-testid="deleted-session-context-menu"
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          onClick={(e) => e.stopPropagation()}
          className="fixed z-50 w-52 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-1.5 text-xs shadow-2xl"
        >
          <button
            type="button"
            onClick={() => {
              const s = ctxMenu.session;
              setCtxMenu(null);
              handleRestore([s.jsonlPath], false, s.jsonlPath);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--accent)] hover:bg-[var(--accent-soft)]"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            恢复卡片到 Agent View
          </button>
          <button
            type="button"
            onClick={() => {
              const s = ctxMenu.session;
              setCtxMenu(null);
              handleRestore([s.jsonlPath], true, s.jsonlPath);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-amber-700 hover:bg-amber-500/10 dark:text-amber-300"
          >
            <Pin className="h-3.5 w-3.5" />
            恢复卡片并置顶
          </button>
          {ctxMenu.session.cwd && (
            <button
              type="button"
              onClick={() => {
                const s = ctxMenu.session;
                setCtxMenu(null);
                api
                  .openClaudeResumeTerminal(s.cwd!, s.sessionId)
                  .then(() => onToast(`已启动终端续聊：${s.name}`, "success"))
                  .catch((e) => onToast(String(e), "error"));
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
            >
              <Play className="h-3.5 w-3.5 text-emerald-500" />
              直接终端续聊 (--resume)
            </button>
          )}
          {onRecordSessionProgress && (
            <button
              type="button"
              onClick={() => {
                const s = ctxMenu.session;
                setCtxMenu(null);
                onRecordSessionProgress({
                  sessionId: s.sessionId,
                  jobId: s.shortId,
                  sessionName: s.name,
                  projectPath: s.cwd,
                });
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
            >
              <FileText className="h-3.5 w-3.5 text-emerald-500" />
              记入进展日志（0 Token）
            </button>
          )}
          <div className="my-1 border-t border-[var(--border-hairline)]" />
          {ctxMenu.session.cwd && (
            <button
              type="button"
              onClick={() => {
                const cwd = ctxMenu.session.cwd!;
                setCtxMenu(null);
                api.openInExplorer(cwd).catch((e) => onToast(String(e), "error"));
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <FolderOpen className="h-3.5 w-3.5" />
              打开项目目录
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              const sid = ctxMenu.session.sessionId;
              setCtxMenu(null);
              copyTextToClipboard(sid)
                .then(() => onToast(`已复制会话 ID：${sid.slice(0, 12)}…`, "success"))
                .catch(() => {});
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <Copy className="h-3.5 w-3.5" />
            复制会话 ID
          </button>
        </div>
      )}
    </div>
  );
}
