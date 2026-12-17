import {
  ChevronDown,
  ChevronRight,
  FolderOpen,
  Loader2,
  MessageSquare,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { formatRelativeTime } from "../lib/promptBundle";
import { normalizeWinPathKey } from "../lib/stealthUtils";
import {
  projectTitle,
  type ProjectView,
  type SessionSearchHit,
  type T3MessageSearchHit,
} from "../types";
import { HighlightSnippet } from "./HighlightSnippet";

interface UnifiedHit {
  key: string;
  engine: "claude" | "codex" | "agy" | "t3";
  title: string;
  snippet: string;
  cwd: string | null;
  projectLabel: string;
  matchedProjectId: string | null;
  timeLabel: string;
  sortTs: number;
  onOpen: () => void;
}

function engineBadgeStyle(engine: UnifiedHit["engine"]): {
  label: string;
  cls: string;
} {
  switch (engine) {
    case "t3":
      return {
        label: "T3",
        cls: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
      };
    case "codex":
      return {
        label: "CDX",
        cls: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
      };
    case "agy":
      return {
        label: "AGY",
        cls: "bg-[var(--accent-soft)] text-[var(--accent)]",
      };
    default:
      return {
        label: "CC",
        cls: "bg-[var(--accent-soft)] text-[var(--accent)]",
      };
  }
}

export function OverviewConversationHitsStrip({
  query,
  projects,
  t3HomeOverride = null,
  onOpenProject,
  onOpenT3Thread,
  onStealthChanged,
  onToast,
}: {
  query: string;
  projects: ProjectView[];
  t3HomeOverride?: string | null;
  onOpenProject: (id: string) => void;
  onOpenT3Thread?: (threadId: string) => void;
  onStealthChanged?: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [sessionHits, setSessionHits] = useState<SessionSearchHit[]>([]);
  const [t3Hits, setT3Hits] = useState<T3MessageSearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [collapsed, setCollapsed] = useState(false);

  const trimmed = query.trim();

  useEffect(() => {
    if (trimmed.length < 2) {
      setSessionHits([]);
      setT3Hits([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    setCollapsed(false);
    const timer = window.setTimeout(() => {
      Promise.allSettled([
        api.searchClaudeSessions(trimmed, 12, false, null),
        api.searchT3Messages(trimmed, null, 8, t3HomeOverride ?? null),
      ])
        .then(([sessRes, t3Res]) => {
          if (cancelled) return;
          setSessionHits(
            sessRes.status === "fulfilled" ? sessRes.value.hits : []
          );
          setT3Hits(t3Res.status === "fulfilled" ? t3Res.value : []);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [trimmed, t3HomeOverride]);

  const projectMatchers = useMemo(() => {
    return [...projects]
      .map((p) => {
        const key = normalizeWinPathKey(p.path);
        return {
          project: p,
          key,
          prefix: key.endsWith("/") ? key : `${key}/`,
        };
      })
      .filter((x) => x.key.length > 0)
      .sort((a, b) => b.key.length - a.key.length);
  }, [projects]);

  const resolveProjectByCwd = useMemo(() => {
    return (cwd: string | null): ProjectView | null => {
      if (!cwd) return null;
      const ck = normalizeWinPathKey(cwd);
      for (const m of projectMatchers) {
        if (ck === m.key || ck.startsWith(m.prefix)) {
          return m.project;
        }
      }
      return null;
    };
  }, [projectMatchers]);

  const unifiedHits = useMemo<UnifiedHit[]>(() => {
    const out: UnifiedHit[] = [];

    for (const h of sessionHits) {
      const matched = resolveProjectByCwd(h.cwd);
      const leaf = h.cwd
        ? h.cwd.split(/[\\/]/).filter(Boolean).pop() ?? h.cwd
        : "未知目录";
      const engine: UnifiedHit["engine"] =
        h.engine === "codex"
          ? "codex"
          : h.engine === "agy"
          ? "agy"
          : "claude";
      out.push({
        key: `${engine}:${h.sessionId}`,
        engine,
        title: h.name,
        snippet: h.snippet || h.shortId,
        cwd: h.cwd,
        projectLabel: matched ? projectTitle(matched) : leaf,
        matchedProjectId: matched?.id ?? null,
        timeLabel: formatRelativeTime(h.updatedTs),
        sortTs: h.updatedTs || 0,
        onOpen: () => {
          if (engine === "codex") {
            api
              .openCodexResumeTerminal(h.cwd ?? "", h.sessionId)
              .then(() =>
                onToast(`已通过 codex resume 续聊「${h.name}」`, "success")
              )
              .catch((e) => onToast(`启动 Codex 续聊失败: ${String(e)}`, "error"));
            return;
          }
          if (engine === "agy") {
            api
              .openAgyResumeTerminal(h.cwd ?? "", h.sessionId)
              .then(() => {
                onStealthChanged?.();
                onToast(`已通过 agy -r 打开「${h.name}」`, "success");
              })
              .catch((e) => onToast(`打开反重力会话失败: ${String(e)}`, "error"));
            return;
          }
          api
            .openClaudeSessionSmart(h.cwd ?? "", h.sessionId, h.shortId)
            .then((mode) => {
              if (mode === "restored_and_attached") {
                onStealthChanged?.();
                onToast(`已还原隐身并接入「${h.name}」`, "success");
              } else if (mode === "attached") {
                onToast(`已接入原会话「${h.name}」`, "success");
              } else {
                onToast(`已打开终端续聊「${h.name}」`, "success");
              }
            })
            .catch((e) => onToast(`打开会话失败: ${String(e)}`, "error"));
        },
      });
    }

    for (const t of t3Hits) {
      const matched = resolveProjectByCwd(t.workspaceRoot || null);
      const parsedMs = t.matchedAt ? Date.parse(t.matchedAt) : 0;
      const sortTs = Number.isFinite(parsedMs) ? Math.floor(parsedMs / 1000) : 0;
      out.push({
        key: `t3:${t.threadId}`,
        engine: "t3",
        title: t.threadTitle,
        snippet: t.snippet,
        cwd: t.workspaceRoot || null,
        projectLabel: matched ? projectTitle(matched) : t.projectTitle,
        matchedProjectId: matched?.id ?? null,
        timeLabel: `${t.matchCount} 处命中`,
        sortTs,
        onOpen: () => {
          if (onOpenT3Thread) {
            onOpenT3Thread(t.threadId);
          } else {
            api
              .focusT3AppWindow(null, t.workspaceRoot || null, t.threadId)
              .catch((e) => onToast(String(e), "error"));
          }
        },
      });
    }

    return out.sort((a, b) => b.sortTs - a.sortTs).slice(0, 12);
  }, [
    sessionHits,
    t3Hits,
    resolveProjectByCwd,
    onOpenT3Thread,
    onStealthChanged,
    onToast,
  ]);

  if (trimmed.length < 2) return null;
  if (!searching && unifiedHits.length === 0) return null;

  return (
    <div
      data-testid="overview-conversation-hits"
      className="pm-card mt-4 overflow-hidden rounded-xl border border-[var(--accent-border)]"
    >
      <button
        type="button"
        onClick={() => setCollapsed((v) => !v)}
        className="flex w-full items-center justify-between gap-2 bg-[var(--accent-soft)] px-4 py-2 text-left text-xs transition hover:bg-[var(--accent-soft)]"
      >
        <div className="flex items-center gap-2 font-medium text-[var(--text-primary)]">
          {collapsed ? (
            <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          )}
          <MessageSquare className="h-3.5 w-3.5 text-[var(--accent)]" />
          <span>
            对话正文命中
            {!searching && (
              <span className="ml-1 font-mono text-[11px] text-[var(--accent)]">
                ({unifiedHits.length})
              </span>
            )}
          </span>
          {searching && (
            <span className="inline-flex items-center gap-1 text-[11px] font-normal text-[var(--text-muted)]">
              <Loader2 className="h-3 w-3 animate-spin" />
              检索四引擎对话正文…
            </span>
          )}
        </div>
        <span className="text-[11px] text-[var(--text-muted)]">
          点击条目一键续聊 / 预览
        </span>
      </button>

      {!collapsed && unifiedHits.length > 0 && (
        <div className="divide-y divide-[var(--border-hairline)]">
          {unifiedHits.map((hit) => {
            const badge = engineBadgeStyle(hit.engine);
            return (
              <div
                key={hit.key}
                onClick={hit.onOpen}
                className="group flex cursor-pointer items-start justify-between gap-3 px-4 py-2.5 text-xs transition hover:bg-[var(--surface-subtle)]/60"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${badge.cls}`}
                    >
                      {badge.label}
                    </span>
                    <span className="truncate font-medium text-[var(--text-primary)]">
                      {hit.title}
                    </span>
                    <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                      {hit.projectLabel}
                    </span>
                    <span className="font-mono text-[10px] text-[var(--text-muted)]">
                      {hit.timeLabel}
                    </span>
                  </div>
                  {hit.snippet && (
                    <p className="line-clamp-2 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                      <HighlightSnippet text={hit.snippet} query={trimmed} />
                    </p>
                  )}
                </div>

                {hit.matchedProjectId && (
                  <button
                    type="button"
                    data-testid={`overview-hit-open-project-${hit.matchedProjectId}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenProject(hit.matchedProjectId!);
                    }}
                    title={`打开项目「${hit.projectLabel}」详情页`}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] opacity-85 transition hover:border-[var(--accent-border)] hover:text-[var(--accent)] group-hover:opacity-100"
                  >
                    <FolderOpen className="h-3 w-3" />
                    打开项目
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
