import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Check,
  Copy,
  ExternalLink,
  FileText,
  GitBranch,
  Play,
  RefreshCw,
  Search,
  Terminal,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, copyTextToClipboard } from "../api";
import { formatRelativeTime } from "../lib/promptBundle";
import { normalizeWinPathKey } from "../lib/stealthUtils";
import {
  projectTitle,
  type CodexCliStatus,
  type CodexSessionEntry,
  type ProjectView,
  type SessionSearchHit,
} from "../types";
import { HighlightSnippet } from "./HighlightSnippet";
import type { SessionsProjectFilter } from "./SessionsCenterPage";
import type { SessionProgressTarget } from "./SessionToProgressModal";

function formatTokens(n: number): string {
  if (!n || n <= 0) return "";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M tok`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k tok`;
  return `${n} tok`;
}

export function CodexSessionsPane({
  projects,
  initialProjectFilter = null,
  onClearInitialProjectFilter,
  onRecordSessionProgress,
  onToast,
}: {
  projects: ProjectView[];
  initialProjectFilter?: SessionsProjectFilter | null;
  onClearInitialProjectFilter?: () => void;
  onRecordSessionProgress?: (target: SessionProgressTarget) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [sessions, setSessions] = useState<CodexSessionEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [query, setQuery] = useState("");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [cliStatus, setCliStatus] = useState<CodexCliStatus | null>(null);
  const [ftsHits, setFtsHits] = useState<SessionSearchHit[]>([]);
  const [ftsSearching, setFtsSearching] = useState(false);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    api
      .getCodexCliStatus()
      .then(setCliStatus)
      .catch(() => {});
  }, []);

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setFtsHits([]);
      setFtsSearching(false);
      return;
    }
    let cancelled = false;
    setFtsSearching(true);
    const timer = window.setTimeout(() => {
      api
        .searchClaudeSessions(q, 30, includeArchived, "codex")
        .then((res) => {
          if (!cancelled) setFtsHits(res.hits);
        })
        .catch(() => {
          if (!cancelled) setFtsHits([]);
        })
        .finally(() => {
          if (!cancelled) setFtsSearching(false);
        });
    }, 240);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, includeArchived]);

  const ftsHitById = useMemo(() => {
    const map = new Map<string, SessionSearchHit>();
    for (const h of ftsHits) {
      map.set(h.sessionId.toLowerCase(), h);
    }
    return map;
  }, [ftsHits]);

  const loadSessions = useCallback(
    async (withArchived: boolean, silent = false) => {
      const seq = ++reqSeqRef.current;
      if (!silent) setLoading(true);
      try {
        const list = await api.listCodexSessions(withArchived);
        if (seq !== reqSeqRef.current) return;
        setSessions(list);
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        onToast(`读取 Codex 会话失败: ${String(err)}`, "error");
      } finally {
        if (seq === reqSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [onToast]
  );

  useEffect(() => {
    void loadSessions(includeArchived);
  }, [includeArchived, loadSessions]);

  useEffect(() => {
    const onChanged = () => {
      void loadSessions(includeArchived, true);
    };
    window.addEventListener("codex-sessions-changed", onChanged);
    return () => window.removeEventListener("codex-sessions-changed", onChanged);
  }, [includeArchived, loadSessions]);

  useEffect(() => {
    if (!initialProjectFilter) return;
    const leaf =
      initialProjectFilter.projectPath.split(/[\\/]/).filter(Boolean).pop() ||
      initialProjectFilter.projectName;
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

  const resolveProject = useCallback(
    (cwd: string | null): { id: string | null; label: string } => {
      if (!cwd) return { id: null, label: "未知工作区" };
      const key = normalizeWinPathKey(cwd);
      const exact = projectByPath.get(key);
      if (exact) return { id: exact.id, label: projectTitle(exact) };
      for (const [pk, proj] of projectByPath.entries()) {
        if (key.startsWith(`${pk}/`)) {
          return { id: proj.id, label: projectTitle(proj) };
        }
      }
      return {
        id: null,
        label: cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd,
      };
    },
    [projectByPath]
  );

  const projectOptions = useMemo(() => {
    const map = new Map<string, { key: string; label: string; count: number }>();
    for (const s of sessions) {
      const proj = resolveProject(s.cwd);
      const key = proj.id ?? `cwd:${proj.label}`;
      const existing = map.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        map.set(key, { key, label: proj.label, count: 1 });
      }
    }
    return Array.from(map.values()).sort((a, b) => b.count - a.count);
  }, [sessions, resolveProject]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sessions.filter((s) => {
      const proj = resolveProject(s.cwd);
      if (projectFilter !== "all") {
        const key = proj.id ?? `cwd:${proj.label}`;
        if (key !== projectFilter) return false;
      }
      if (!q) return true;
      if (ftsHitById.has(s.id.toLowerCase())) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.preview.toLowerCase().includes(q) ||
        (s.cwd ?? "").toLowerCase().includes(q) ||
        (s.model ?? "").toLowerCase().includes(q) ||
        (s.gitBranch ?? "").toLowerCase().includes(q) ||
        proj.label.toLowerCase().includes(q) ||
        s.id.toLowerCase().includes(q)
      );
    });
  }, [sessions, query, projectFilter, resolveProject, ftsHitById]);

  const extraFtsHits = useMemo(() => {
    if (query.trim().length < 2 || ftsHits.length === 0) return [];
    const shownIds = new Set(filtered.map((s) => s.id.toLowerCase()));
    return ftsHits.filter((h) => {
      if (shownIds.has(h.sessionId.toLowerCase())) return false;
      if (projectFilter !== "all") {
        const proj = resolveProject(h.cwd);
        const key = proj.id ?? `cwd:${proj.label}`;
        if (key !== projectFilter) return false;
      }
      return true;
    });
  }, [query, ftsHits, filtered, projectFilter, resolveProject]);

  const activeCount = useMemo(
    () => sessions.filter((s) => !s.archived).length,
    [sessions]
  );
  const archivedCount = useMemo(
    () => sessions.filter((s) => s.archived).length,
    [sessions]
  );

  const handleResume = (s: CodexSessionEntry) => {
    api
      .openCodexResumeTerminal(s.cwd ?? "", s.id)
      .then(() => onToast(`已通过 codex resume 续聊「${s.name}」`, "success"))
      .catch((e) => onToast(`启动 Codex 续聊失败: ${String(e)}`, "error"));
  };

  const handleArchiveToggle = async (s: CodexSessionEntry) => {
    setBusyId(s.id);
    try {
      const nextArchive = !s.archived;
      const msg = await api.archiveCodexSession(s.id, nextArchive);
      onToast(msg, "success");
      window.dispatchEvent(new Event("codex-sessions-changed"));
      await loadSessions(includeArchived, true);
    } catch (err) {
      onToast(`操作失败: ${String(err)}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div
      data-testid="codex-sessions-pane"
      className="flex h-full flex-col overflow-hidden"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 py-3.5">
        <div>
          <h1 className="flex items-center gap-2 text-base font-semibold text-[var(--text-primary)]">
            <Terminal className="h-4 w-4 text-amber-500" />
            Codex CLI 会话
          </h1>
          <p className="text-[11px] text-[var(--text-muted)]">
            读取 ~/.codex/state_5.sqlite 会话记录，支持一键 codex resume 续聊、原生归档/恢复与 0 Token 进展沉淀
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              api
                .openCodexApp()
                .then((m) => onToast(m, "success"))
                .catch((e) => onToast(String(e), "error"));
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-700 transition hover:bg-amber-500/18 dark:text-amber-300"
            title="运行 codex app 启动 Codex 桌面端"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            打开 Codex App
          </button>
          <button
            type="button"
            onClick={() => void loadSessions(includeArchived)}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
            />
            刷新会话
          </button>
        </div>
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto p-6">
        {cliStatus && !cliStatus.available && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-500" />
              <span>
                未检测到本机 <code className="font-mono font-semibold">codex</code> CLI（一键续聊与打开 Codex App 需要安装 CLI）。
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                copyTextToClipboard("npm i -g @openai/codex")
                  .then(() => onToast("已复制安装命令：npm i -g @openai/codex", "success"))
                  .catch(() => onToast("复制失败", "error"));
              }}
              className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-[var(--surface-panel)] px-2 py-1 font-mono text-[11px] font-medium hover:bg-amber-500/15"
            >
              <Copy className="h-3 w-3" />
              npm i -g @openai/codex
            </button>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/25 bg-amber-500/[0.04] px-3.5 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setIncludeArchived(false)}
              className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                !includeArchived
                  ? "bg-amber-600 text-white shadow-xs"
                  : "bg-[var(--surface-panel)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              仅活跃 ({activeCount})
            </button>
            <button
              type="button"
              onClick={() => setIncludeArchived(true)}
              className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                includeArchived
                  ? "bg-amber-600 text-white shadow-xs"
                  : "bg-[var(--surface-panel)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              含已归档 ({includeArchived ? `${activeCount}+${archivedCount}` : "查看全部"})
            </button>
            {projectOptions.length > 1 && (
              <select
                value={projectFilter}
                onChange={(e) => setProjectFilter(e.target.value)}
                className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] text-[var(--text-primary)] outline-none focus:border-amber-500"
                title="按项目筛选 Codex 会话"
              >
                <option value="all">全部项目 ({sessions.length})</option>
                {projectOptions.map((opt) => (
                  <option key={opt.key} value={opt.key}>
                    {opt.label} ({opt.count})
                  </option>
                ))}
              </select>
            )}
          </div>

          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索 Codex 标题、目录、分支或对话正文..."
              className="w-72 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] py-1 pr-2.5 pl-8 text-xs text-[var(--text-primary)] outline-none focus:border-amber-500"
            />
            {ftsSearching && (
              <span className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-[10px] text-amber-600 dark:text-amber-400">
                搜正文…
              </span>
            )}
          </div>
        </div>

        {loading && sessions.length === 0 ? (
          <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] py-12 text-center text-xs text-[var(--text-muted)]">
            正在读取本机 Codex 会话记录...
          </div>
        ) : filtered.length === 0 && extraFtsHits.length === 0 ? (
          <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] py-12 text-center text-xs text-[var(--text-muted)]">
            暂无匹配的 Codex 会话记录（来自 ~/.codex/state_5.sqlite 或 sessions/*.jsonl）。
          </div>
        ) : (
          <>
          {filtered.length > 0 && (
          <div className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
            {filtered.map((s) => {
              const proj = resolveProject(s.cwd);
              const tokLabel = formatTokens(s.tokensUsed);
              const isBusy = busyId === s.id;
              const ftsHit = ftsHitById.get(s.id.toLowerCase());
              return (
                <div
                  key={s.id}
                  onDoubleClick={() => handleResume(s)}
                  className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 text-xs transition hover:bg-[var(--surface-subtle)]/60"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-semibold text-[var(--text-primary)]">
                        {s.name}
                      </span>
                      {s.archived && (
                        <span className="rounded-full bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
                          已归档
                        </span>
                      )}
                      <span className="rounded-md border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                        {proj.label}
                      </span>
                      {s.model && (
                        <span className="rounded-md bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                          {s.model}
                        </span>
                      )}
                      {s.gitBranch && (
                        <span className="inline-flex items-center gap-0.5 rounded-md bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                          <GitBranch className="h-2.5 w-2.5" />
                          {s.gitBranch}
                        </span>
                      )}
                      {tokLabel && (
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">
                          {tokLabel}
                        </span>
                      )}
                      {s.updatedTs && (
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">
                          {formatRelativeTime(s.updatedTs)}
                        </span>
                      )}
                    </div>

                    {ftsHit?.snippet ? (
                      <p className="line-clamp-2 rounded-md border border-amber-500/20 bg-amber-500/[0.06] px-2 py-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                        <span className="mr-1.5 rounded bg-amber-500/20 px-1 py-0.5 text-[9.5px] font-medium text-amber-700 dark:text-amber-300">
                          正文命中
                        </span>
                        <HighlightSnippet text={ftsHit.snippet} query={query} />
                      </p>
                    ) : s.preview && s.preview !== s.name ? (
                      <p className="line-clamp-2 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                        {s.preview}
                      </p>
                    ) : null}

                    {s.cwd && (
                      <p
                        className="truncate font-mono text-[10.5px] text-[var(--text-muted)]"
                        title={s.cwd}
                      >
                        {s.cwd}
                      </p>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
                    <button
                      type="button"
                      onClick={() => handleResume(s)}
                      className="inline-flex items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-700 transition hover:bg-amber-500/20 dark:text-amber-300"
                      title="在终端中运行 codex resume 续聊"
                    >
                      <Play className="h-3 w-3" />
                      续聊
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        copyTextToClipboard(s.id)
                          .then(() => {
                            setCopiedId(s.id);
                            onToast(`已复制会话 ID：${s.id}`, "success");
                            window.setTimeout(() => {
                              setCopiedId((cur) => (cur === s.id ? null : cur));
                            }, 1500);
                          })
                          .catch(() => onToast("复制会话 ID 失败", "error"));
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)]"
                      title={`复制会话 ID (${s.id})`}
                    >
                      {copiedId === s.id ? (
                        <Check className="h-3 w-3 text-emerald-500" />
                      ) : (
                        <Copy className="h-3 w-3 text-[var(--text-muted)]" />
                      )}
                      ID
                    </button>
                    {onRecordSessionProgress && (
                      <button
                        type="button"
                        onClick={() =>
                          onRecordSessionProgress({
                            sessionId: s.id,
                            codexRolloutPath: s.rolloutPath ?? null,
                            sessionName: s.name,
                            projectId: proj.id,
                            projectPath: s.cwd ?? null,
                            engine: "codex",
                          })
                        }
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] transition hover:border-emerald-500/40 hover:text-emerald-600 dark:hover:text-emerald-300"
                        title="从本地 rollout 抽取摘要并记入项目进展"
                      >
                        <FileText className="h-3 w-3" />
                        记进展
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleArchiveToggle(s)}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] disabled:opacity-50"
                      title={
                        s.archived
                          ? "取消归档（恢复到活跃列表）"
                          : "归档该 Codex 会话"
                      }
                    >
                      {s.archived ? (
                        <>
                          <ArchiveRestore className="h-3 w-3 text-emerald-500" />
                          恢复
                        </>
                      ) : (
                        <>
                          <Archive className="h-3 w-3 text-[var(--text-muted)]" />
                          归档
                        </>
                      )}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
          )}
          {extraFtsHits.length > 0 && (
            <div
              data-testid="codex-extra-fts-hits"
              className="overflow-hidden rounded-xl border border-amber-500/25 bg-[var(--surface-panel)]"
            >
              <div className="flex items-center justify-between border-b border-[var(--border-hairline)] bg-amber-500/[0.06] px-4 py-2 text-[11px] font-medium text-amber-800 dark:text-amber-200">
                <span>
                  其他 / 已归档 Codex 记录中另有 {extraFtsHits.length} 条对话正文命中
                </span>
                {!includeArchived && (
                  <button
                    type="button"
                    onClick={() => setIncludeArchived(true)}
                    className="text-amber-700 underline underline-offset-2 hover:opacity-80 dark:text-amber-300"
                  >
                    显示全部已归档
                  </button>
                )}
              </div>
              <div className="divide-y divide-[var(--border-hairline)]">
                {extraFtsHits.slice(0, 10).map((h) => {
                  const proj = resolveProject(h.cwd);
                  return (
                    <div
                      key={h.sessionId}
                      className="flex items-start justify-between gap-3 px-4 py-2.5 text-xs hover:bg-[var(--surface-subtle)]/50"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate font-semibold text-[var(--text-primary)]">
                            {h.name}
                          </span>
                          {h.cardState === "hidden" && (
                            <span className="rounded-full bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                              已归档
                            </span>
                          )}
                          <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                            {proj.label}
                          </span>
                          <span className="font-mono text-[10px] text-[var(--text-muted)]">
                            {formatRelativeTime(h.updatedTs)}
                          </span>
                        </div>
                        {h.snippet && (
                          <p className="line-clamp-2 text-[11px] text-[var(--text-secondary)]">
                            <HighlightSnippet text={h.snippet} query={query} />
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          api
                            .openCodexResumeTerminal(h.cwd ?? "", h.sessionId)
                            .then(() =>
                              onToast(`已通过 codex resume 续聊「${h.name}」`, "success")
                            )
                            .catch((e) =>
                              onToast(`启动 Codex 续聊失败: ${String(e)}`, "error")
                            );
                        }}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
                      >
                        <Play className="h-3 w-3" />
                        续聊
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          </>
        )}
      </div>
    </div>
  );
}
