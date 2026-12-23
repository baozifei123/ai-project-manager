import { resumeSession, runArchive } from "../lib/archive";
import {
  Archive,
  ArchiveRestore,
  Check,
  Edit3,
  Minimize2,
  Pin,
  PinOff,
  Search,
  Sparkles,
  Terminal,
  Trash2,
} from "lucide-react";
import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { formatRelativeTime } from "../lib/promptBundle";
import { normalizeWinPathKey } from "../lib/stealthUtils";
import { projectTitle, type AgySessionEntry, type ProjectView } from "../types";
import type { ConfirmState } from "./ConfirmModal";
import type { SessionsProjectFilter } from "./SessionsCenterPage";

export function AgySessionsPane({
  sessions,
  projects,
  initialProjectFilter = null,
  onClearInitialProjectFilter,
  onReload,
  onConfirm,
  onToast,
}: {
  sessions: AgySessionEntry[];
  projects: ProjectView[];
  initialProjectFilter?: SessionsProjectFilter | null;
  onClearInitialProjectFilter?: () => void;
  onReload: (silent?: boolean) => Promise<void> | void;
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [filter, setFilter] = useState<"active" | "live" | "pinned" | "archived" | "all">("active");
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");

  useEffect(() => {
    if (!initialProjectFilter) return;
    const leaf =
      initialProjectFilter.projectPath.split(/[\\/]/).filter(Boolean).pop() ||
      initialProjectFilter.projectName;
    setFilter("all");
    setQuery(leaf);
    onClearInitialProjectFilter?.();
  }, [initialProjectFilter, onClearInitialProjectFilter]);

  const projectByPath = useMemo(() => {
    const map = new Map<string, ProjectView>();
    for (const p of projects) {
      map.set(normalizeWinPathKey(p.path), p);
    }
    return map;
  }, [projects]);

  const resolveProjectLabel = (cwd: string | null) => {
    if (!cwd) return "未知工作区";
    const key = normalizeWinPathKey(cwd);
    const exact = projectByPath.get(key);
    if (exact) return projectTitle(exact);
    for (const [pk, proj] of projectByPath.entries()) {
      const prefix = pk.endsWith("\\") ? pk : `${pk}\\`;
      if (key.startsWith(prefix)) return projectTitle(proj);
    }
    return cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd;
  };

  const filtered = useMemo(() => {
    const q = deferredQuery.trim().toLowerCase();
    return sessions
      .filter((s) => {
        if (filter === "active" && s.isArchived) return false;
        if (filter === "archived" && !s.isArchived) return false;
        if (filter === "live" && (!s.isLive || s.isArchived)) return false;
        if (filter === "pinned" && !s.isPinned) return false;
        if (!q) return true;
        return (
          s.name.toLowerCase().includes(q) ||
          s.preview.toLowerCase().includes(q) ||
          (s.cwd ?? "").toLowerCase().includes(q) ||
          (s.note ?? "").toLowerCase().includes(q) ||
          s.id.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        if (Boolean(a.isPinned) !== Boolean(b.isPinned)) {
          return a.isPinned ? -1 : 1;
        }
        if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
        return (b.updatedTs ?? 0) - (a.updatedTs ?? 0);
      });
  }, [sessions, filter, deferredQuery]);

  const activeCount = sessions.filter((s) => !s.isArchived).length;
  const archivedCount = sessions.filter((s) => s.isArchived).length;
  const liveCount = sessions.filter((s) => s.isLive && !s.isArchived).length;
  const pinnedCount = sessions.filter((s) => s.isPinned).length;

  return (
    <div data-testid="agy-sessions-pane" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3.5 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              ["active", `活跃 (${activeCount})`],
              ["live", `运行/待确认 (${liveCount})`],
              ["pinned", `已置顶 (${pinnedCount})`],
              ["archived", `已归档 (${archivedCount})`],
              ["all", `全部 (${sessions.length})`],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setFilter(id)}
              className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                filter === id
                  ? "bg-[var(--accent-solid)] text-white shadow-xs"
                  : "bg-[var(--surface-panel)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            type="text"
            data-search-input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索 Antigravity 会话标题、目录、备注..."
            className="w-60 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] py-1 pr-2.5 pl-8 text-xs text-[var(--text-primary)]"
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] py-12 text-center text-xs text-[var(--text-muted)]">
          暂无匹配的 Antigravity 会话记录（来自 ~/.gemini/antigravity-cli/conversation_summaries.db）。
        </div>
      ) : (
        <div className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
          {filtered.map((s) => {
            const isBlocked = s.isLive && s.state === "blocked";
            const isWorking = s.isLive && s.state === "working";
            const projLabel = resolveProjectLabel(s.cwd);
            return (
              <div
                key={s.id}
                onDoubleClick={() => {
                  resumeSession("agy",s.id,s.cwd,!!s.isArchived)
                    .then(() => {
                      onReload(true);
                      onToast(`已通过 agy -r 接管「${s.name}」`, "success");
                    })
                    .catch((e) => onToast(`接管失败: ${String(e)}`, "error"));
                }}
                className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 text-xs transition hover:bg-[var(--surface-subtle)]/60"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        isBlocked
                          ? "bg-amber-500"
                          : isWorking
                          ? "bg-[var(--accent-solid)]"
                          : s.isUnread
                          ? "bg-rose-500"
                          : "bg-zinc-400"
                      }`}
                    />
                    <span className="inline-flex items-center gap-0.5 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent)]">
                      <Sparkles className="h-2.5 w-2.5" />
                      {s.sourceApp === "desktop" ? "AGY App" : "AGY CLI"}
                    </span>
                    <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]">
                      {projLabel}
                    </span>
                    <span className="truncate font-semibold text-[var(--text-primary)]">
                      {s.isArchived && "[已归档] "}{s.name}
                    </span>
                    {isBlocked && (
                      <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                        等待确认
                      </span>
                    )}
                    {isWorking && (
                      <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent)]">
                        运行中
                      </span>
                    )}
                    {s.isUnread && !s.isLive && (
                      <span className="rounded-full bg-rose-500/15 px-2 py-0.5 text-[10px] font-medium text-rose-600 dark:text-rose-300">
                        刚完成
                      </span>
                    )}
                  </div>

                  {s.preview && (
                    <p className="line-clamp-1 text-[11px] text-[var(--text-muted)]">
                      {s.preview}
                    </p>
                  )}

                  {editingNoteId === s.id ? (
                    <div className="flex items-center gap-1.5 pt-1">
                      <input
                        type="text"
                        value={noteDraft}
                        onChange={(e) => setNoteDraft(e.target.value)}
                        onKeyDown={async (e) => {
                          if (e.key === "Enter") {
                            await api.setAgySessionNote(s.id, noteDraft);
                            setEditingNoteId(null);
                            onReload(true);
                          } else if (e.key === "Escape") {
                            setEditingNoteId(null);
                          }
                        }}
                        placeholder="输入备注，回车保存..."
                        autoFocus
                        className="w-64 rounded border border-[var(--accent-border)] bg-[var(--surface-base)] px-2 py-0.5 text-[11px]"
                      />
                      <button
                        type="button"
                        onClick={async () => {
                          await api.setAgySessionNote(s.id, noteDraft);
                          setEditingNoteId(null);
                          onReload(true);
                        }}
                        className="rounded bg-[var(--accent-solid)] px-2 py-0.5 text-[10.5px] text-white"
                      >
                        保存
                      </button>
                    </div>
                  ) : (
                    s.note && (
                      <div className="text-[11px] text-[var(--accent)]">
                        备注：{s.note}
                      </div>
                    )
                  )}

                  <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-[var(--text-muted)]">
                    <span>ID: {s.shortId}</span>
                    {s.stepCount > 0 && <span>· {s.stepCount} 步</span>}
                    {s.updatedTs && <span>· {formatRelativeTime(s.updatedTs)}</span>}
                    {s.cwd && <span className="truncate">· {s.cwd}</span>}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      resumeSession("agy",s.id,s.cwd,!!s.isArchived)
                        .then(() => {
                          onReload(true);
                          onToast(`已通过 agy -r 接管「${s.name}」`, "success");
                        })
                        .catch((e) => onToast(`接管失败: ${String(e)}`, "error"));
                    }}
                    className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)]"
                    title={`执行 agy -r ${s.id}`}
                  >
                    <Terminal className="h-3 w-3" />
                    {s.isArchived ? "恢复并续聊" : "接管"}
                  </button>

                  {s.isUnread && (
                    <button
                      type="button"
                      onClick={async () => {
                        await api.markAgentSessionsRead([`agy:${s.id}`]);
                        onReload(true);
                      }}
                      title="标为已读"
                      className="rounded-lg border border-[var(--border-hairline)] p-1 text-rose-500 hover:bg-rose-500/10"
                    >
                      <Check className="h-3.5 w-3.5" />
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={async () => {
                      await api.setAgySessionPin(s.id, !s.isPinned);
                      onReload(true);
                    }}
                    title={s.isPinned ? "取消置顶" : "置顶会话"}
                    className={`rounded-lg border border-[var(--border-hairline)] p-1 ${
                      s.isPinned
                        ? "bg-amber-500/15 text-amber-600 dark:text-amber-300"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {s.isPinned ? (
                      <PinOff className="h-3.5 w-3.5" />
                    ) : (
                      <Pin className="h-3.5 w-3.5" />
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setEditingNoteId(s.id);
                      setNoteDraft(s.note ?? "");
                    }}
                    title="编辑备注"
                    className="rounded-lg border border-[var(--border-hairline)] p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    <Edit3 className="h-3.5 w-3.5" />
                  </button>

                  <button
                    type="button"
                    disabled={busyId === s.id || (!s.isArchived && s.isLive)}
                    onClick={async () => {
                      setBusyId(s.id);
                      try {
                        await runArchive(
                          {
                            archive: !s.isArchived,
                            sessions: [{ engine: "agy", id: s.id }],
                            sessionsOnly: !s.isArchived,
                            exact: s.isArchived ? true : undefined,
                          },
                          onToast,
                          () => void onReload(true)
                        );
                      } finally {
                        setBusyId(null);
                      }
                    }}
                    title={
                      s.isArchived
                        ? "恢复到活跃列表（不立即打开终端）"
                        : s.isLive
                        ? "运行中会话不可归档"
                        : "归档该会话（可随时恢复）"
                    }
                    className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium disabled:opacity-40 ${
                      s.isArchived
                        ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                        : "border-[var(--border-hairline)] text-[var(--text-secondary)] hover:border-amber-500/40 hover:text-amber-700 dark:hover:text-amber-300"
                    }`}
                  >
                    {s.isArchived ? (
                      <ArchiveRestore className="h-3 w-3" />
                    ) : (
                      <Archive className="h-3 w-3" />
                    )}
                    {s.isArchived ? "恢复" : "归档"}
                  </button>

                  {s.sourceApp !== "desktop" && (
                    <>
                      <button
                        type="button"
                        disabled={busyId === s.id || s.isLive}
                        onClick={async () => {
                          setBusyId(s.id);
                          try {
                            const out = await api.compactAgyConversation(s.id);
                            onToast(out, "success");
                            onReload(true);
                          } catch (err) {
                            onToast(`压缩失败: ${String(err)}`, "error");
                          } finally {
                            setBusyId(null);
                          }
                        }}
                        title="压缩空闲会话上下文 (agy conversations compact)"
                        className="rounded-lg border border-[var(--border-hairline)] p-1 text-[var(--text-muted)] hover:text-[var(--accent)] disabled:opacity-40"
                      >
                        <Minimize2 className="h-3.5 w-3.5" />
                      </button>

                      <button
                        type="button"
                        disabled={busyId === s.id || s.isLive}
                        onClick={() =>
                          onConfirm({
                            title: `清理 Antigravity 会话「${s.name}」`,
                            description: `将执行 agy conversations clean ${s.id} 清理该历史会话。`,
                            confirmLabel: "确认清理",
                            danger: true,
                            onConfirm: async () => {
                              const out = await api.cleanAgyConversations([s.id]);
                              onToast(out, "success");
                              onReload(true);
                            },
                          })
                        }
                        title="清理会话 (agy conversations clean)"
                        className="rounded-lg border border-[var(--border-hairline)] p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500 disabled:opacity-40"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
