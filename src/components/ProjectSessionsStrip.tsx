import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
  Layers,
  MessageSquare,
  Network,
  Play,
  RefreshCw,
  RotateCcw,
  Star,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { ArchiveToast } from "../lib/archive";
import { formatRelativeTime } from "../lib/promptBundle";
import type {
  AgentStealthOverview,
  AiEngine,
  T3ProjectActivitySummary,
} from "../types";
import type { SessionProgressTarget } from "./SessionToProgressModal";
import { ENGINE_BADGE, useProjectSessions } from "./useProjectSessions";

export interface ProjectSessionsStripProps {
  projectId: string;
  projectName: string;
  projectPath: string;
  projectArchived?: boolean;
  variant?: "strip" | "blade";
  enabledAiEngines: AiEngine[];
  stealthOverview: AgentStealthOverview | null;
  t3Activity: T3ProjectActivitySummary | null;
  onStealthChanged?: () => void;
  onRecordSessionProgress?: (target: SessionProgressTarget) => void;
  onOpenInSessionsCenter?: (engine?: AiEngine, displayMode?: "list" | "tree") => void;
  onToast: ArchiveToast;
}

export function ProjectSessionsStrip({
  projectId,
  projectName,
  projectPath,
  projectArchived = false,
  variant = "strip",
  enabledAiEngines,
  stealthOverview,
  t3Activity,
  onStealthChanged,
  onRecordSessionProgress,
  onOpenInSessionsCenter,
  onToast,
}: ProjectSessionsStripProps) {
  const isBlade = variant === "blade";
  const [expanded, setExpanded] = useState(isBlade);
  const [showAllActive, setShowAllActive] = useState(false);
  const [showAllArchived, setShowAllArchived] = useState(false);
  const [archivedOpen, setArchivedOpen] = useState(false);

  // Reset collapse state when switching projects
  useEffect(() => {
    setExpanded(isBlade);
    setShowAllActive(false);
    setShowAllArchived(false);
    setArchivedOpen(false);
  }, [projectId, isBlade]);

  const {
    t3Enabled,
    claudeEnabled,
    agyEnabled,
    codexEnabled,
    stealthStats,
    t3Loading,
    codexLoading,
    activeRows,
    archivedRows,
    summary,
    preferredJumpEngine,
    busyKey,
    refreshAll,
    archiveOne,
    restoreOne,
    resumeAndRestoreOne,
    restoreProjectSnapshot,
    restoreAllArchived,
    isRowBookmarked,
    toggleBookmarkRow,
  } = useProjectSessions({
    projectId,
    projectName,
    projectPath,
    enabledAiEngines,
    stealthOverview,
    t3Activity,
    loadT3: isBlade || expanded,
    onStealthChanged,
    onToast,
  });

  if (isBlade && !summary.hasAny && !t3Loading && !codexLoading) {
    return null;
  }

  const visibleActive =
    isBlade || showAllActive ? activeRows : activeRows.slice(0, 6);
  const visibleArchived =
    isBlade || showAllArchived ? archivedRows : archivedRows.slice(0, 12);
  const archivedCount = summary.totalArchived;

  return (
    <div
      data-testid={isBlade ? "blade-sessions-section" : "project-sessions-strip"}
      className={
        isBlade
          ? "shrink-0 border-b border-[var(--border-hairline)] px-4 py-2"
          : "overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]"
      }
    >
      {/* Header Row */}
      <div
        className={
          isBlade
            ? "flex items-center justify-between gap-2"
            : "flex w-full flex-wrap items-center justify-between gap-2 px-4 py-2.5"
        }
      >
        <button
          type="button"
          data-testid={
            isBlade ? "blade-sessions-toggle" : "project-sessions-strip-toggle"
          }
          onClick={() => setExpanded((v) => !v)}
          className={
            isBlade
              ? "flex min-w-0 flex-1 items-center gap-1.5 text-left"
              : "flex min-w-0 flex-1 flex-wrap items-center gap-2.5 text-left"
          }
        >
          {isBlade ? (
            <>
              <ChevronDown
                className={`h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform ${
                  expanded ? "" : "-rotate-90"
                }`}
              />
              <span className="shrink-0 font-mono text-[10px] font-semibold text-[var(--text-muted)] uppercase">
                关联会话
              </span>
            </>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
              <MessageSquare className="h-3.5 w-3.5 text-cyan-500" />
              关联会话
            </span>
          )}

          {!summary.hasAny ? (
            <span className="text-[11px] text-[var(--text-muted)]">
              暂无关联会话
            </span>
          ) : (
            <div
              className={
                isBlade
                  ? "flex min-w-0 flex-wrap items-center gap-1"
                  : "flex flex-wrap items-center gap-1.5 text-[11px]"
              }
            >
              {t3Enabled && summary.t3Active > 0 && (
                <span
                  className={
                    isBlade
                      ? "inline-flex items-center gap-1 rounded-full bg-cyan-500/10 px-1.5 py-0.25 font-mono text-[9.5px] font-medium text-cyan-700 dark:text-cyan-300"
                      : "inline-flex items-center gap-1 rounded-full bg-cyan-500/10 px-2 py-0.5 font-mono text-[10.5px] font-medium text-cyan-700 dark:text-cyan-300"
                  }
                >
                  {(summary.t3Running > 0 || !isBlade) && (
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        summary.t3Running > 0 ? "bg-cyan-500" : "bg-cyan-500/60"
                      }`}
                    />
                  )}
                  {isBlade
                    ? `T3 ${summary.t3Active}`
                    : `T3 ${summary.t3Active} 活跃${
                        summary.t3Running > 0
                          ? ` · ${summary.t3Running} 运行中`
                          : ""
                      }`}
                </span>
              )}
              {!isBlade &&
                t3Enabled &&
                summary.t3Active === 0 &&
                t3Activity?.isArchived && (
                  <span className="inline-flex items-center rounded-full bg-amber-500/10 px-2 py-0.5 text-[10.5px] text-amber-700 dark:text-amber-300">
                    T3 已归档
                  </span>
                )}
              {claudeEnabled && summary.claudeActive > 0 && (
                <span
                  className={
                    isBlade
                      ? "inline-flex items-center rounded-full bg-emerald-500/10 px-1.5 py-0.25 font-mono text-[9.5px] font-medium text-emerald-700 dark:text-emerald-300"
                      : "inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 font-mono text-[10.5px] font-medium text-emerald-700 dark:text-emerald-300"
                  }
                >
                  {!isBlade && stealthStats.liveCount > 0 && (
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                  )}
                  {isBlade
                    ? `CC ${summary.claudeActive}`
                    : `CC ${summary.claudeActive} 活跃${
                        stealthStats.liveCount > 0
                          ? ` · ${stealthStats.liveCount} 在线`
                          : ""
                      }`}
                </span>
              )}
              {codexEnabled && summary.codexActive > 0 && (
                <span
                  className={
                    isBlade
                      ? "inline-flex items-center rounded-full bg-amber-500/10 px-1.5 py-0.25 font-mono text-[9.5px] font-medium text-amber-700 dark:text-amber-300"
                      : "inline-flex items-center rounded-full bg-amber-500/10 px-2 py-0.5 font-mono text-[10.5px] font-medium text-amber-700 dark:text-amber-300"
                  }
                >
                  CDX {summary.codexActive}
                </span>
              )}
              {agyEnabled && summary.agyActive > 0 && (
                <span
                  className={
                    isBlade
                      ? "inline-flex items-center rounded-full bg-[var(--accent-soft)] px-1.5 py-0.25 font-mono text-[9.5px] font-medium text-[var(--accent)]"
                      : "inline-flex items-center rounded-full bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--accent)]"
                  }
                >
                  AGY {summary.agyActive}
                </span>
              )}
              {archivedCount > 0 && (
                <span
                  className={
                    isBlade
                      ? "inline-flex items-center rounded-full bg-amber-500/12 px-1.5 py-0.25 font-mono text-[9.5px] font-medium text-amber-700 dark:text-amber-300"
                      : "inline-flex items-center rounded-full bg-amber-500/10 px-2 py-0.5 font-mono text-[10.5px] font-medium text-amber-700 dark:text-amber-300"
                  }
                >
                  已归档 {archivedCount}
                </span>
              )}
            </div>
          )}
        </button>

        {isBlade ? (
          onOpenInSessionsCenter && (
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={() => onOpenInSessionsCenter(undefined, "tree")}
                className="inline-flex shrink-0 items-center gap-1 text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--accent)] hover:underline"
                title="在 Agent 拓扑图中聚焦当前项目子树"
              >
                <Network className="h-3 w-3" />
                拓扑
              </button>
              <button
                type="button"
                onClick={() => onOpenInSessionsCenter(preferredJumpEngine, "list")}
                className="inline-flex shrink-0 items-center gap-1 text-[10.5px] font-medium text-[var(--accent)] hover:underline"
              >
                <Layers className="h-3 w-3" />
                会话中心
              </button>
            </div>
          )
        ) : (
          <div className="flex shrink-0 items-center gap-2">
            {projectArchived && (
              <button
                type="button"
                disabled={busyKey !== null}
                onClick={(e) => {
                  e.stopPropagation();
                  void restoreProjectSnapshot();
                }}
                className="inline-flex items-center gap-1 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 transition hover:bg-emerald-500/20 disabled:opacity-45 dark:text-emerald-300"
                title="恢复该项目及归档时随项目带走的快照会话"
              >
                <RotateCcw className="h-3 w-3" />
                恢复项目
              </button>
            )}
            {onOpenInSessionsCenter && (
              <>
                <button
                  type="button"
                  data-testid="project-sessions-tree-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenInSessionsCenter(undefined, "tree");
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                  title="在会话中心打开并聚焦当前项目的 Agent 拓扑子树"
                >
                  <Network className="h-3 w-3" />
                  拓扑
                </button>
                <button
                  type="button"
                  data-testid="project-sessions-jump-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenInSessionsCenter(preferredJumpEngine, "list");
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                  title="前往会话并自动筛选当前项目"
                >
                  会话
                  <ExternalLink className="h-3 w-3" />
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              {expanded ? "收起" : "展开"}
              <ChevronDown
                className={`h-3.5 w-3.5 transition-transform ${
                  expanded ? "rotate-180" : ""
                }`}
              />
            </button>
          </div>
        )}
      </div>

      {/* Expanded Body */}
      {expanded && (
        <div
          className={
            isBlade
              ? "mt-1.5 flex flex-col gap-1.5"
              : "border-t border-[var(--border-hairline)] px-4 py-2.5 text-xs"
          }
        >
          {/* Active Sessions */}
          {(t3Loading || codexLoading) && activeRows.length === 0 ? (
            <div
              className={
                isBlade
                  ? "py-1.5 text-[11px] text-[var(--text-muted)]"
                  : "py-3 text-center text-[11px] text-[var(--text-muted)]"
              }
            >
              正在加载活跃会话…
            </div>
          ) : activeRows.length === 0 ? (
            !isBlade && (
              <div className="py-2 text-[11px] text-[var(--text-muted)]">
                当前没有活跃会话。
                {archivedCount > 0 ? "可展开下方已归档列表随时恢复或续聊。" : ""}
              </div>
            )
          ) : (
            <div
              className={
                isBlade
                  ? "flex max-h-44 flex-col gap-1 overflow-y-auto pr-0.5"
                  : "divide-y divide-[var(--border-hairline)]/60"
              }
            >
              {visibleActive.map((row) => {
                const badge = ENGINE_BADGE[row.engine];
                const rowBusy = busyKey === row.key;
                const bookmarked = isRowBookmarked(row);
                return (
                  <div
                    key={row.key}
                    className={
                      isBlade
                        ? "group flex items-center gap-1.5 rounded-md bg-[var(--surface-base)] px-2 py-1 text-[11px] transition hover:bg-[var(--surface-subtle)]/75"
                        : "flex items-center justify-between gap-2 py-1.5"
                    }
                  >
                    <button
                      type="button"
                      onClick={row.onResume}
                      title={`点击续聊/定位：${row.title} (${row.statusLabel})`}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                    >
                      {!isBlade && (
                        <span
                          className={`shrink-0 rounded border px-1.5 py-0.25 font-mono text-[10px] font-semibold ${badge.cls}`}
                        >
                          {badge.label}
                        </span>
                      )}
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                          row.isRunning
                            ? "bg-emerald-500"
                            : row.isLive
                            ? "bg-[var(--accent-solid)]"
                            : "bg-zinc-400/70"
                        }`}
                      />
                      {isBlade && (
                        <span
                          className={`shrink-0 rounded border px-1 py-0 font-mono text-[9.5px] leading-4 font-semibold ${badge.cls}`}
                        >
                          {badge.shortLabel}
                        </span>
                      )}
                      <span
                        className={
                          isBlade
                            ? "min-w-0 flex-1 truncate text-[var(--text-primary)] group-hover:text-[var(--accent)]"
                            : "min-w-0 truncate text-[12px] text-[var(--text-primary)] hover:text-[var(--accent)]"
                        }
                      >
                        {row.title}
                      </span>
                      {row.ts && (
                        <span className="shrink-0 font-mono text-[9.5px] text-[var(--text-muted)]">
                          {formatRelativeTime(row.ts)}
                        </span>
                      )}
                    </button>

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => void toggleBookmarkRow(row)}
                        title={bookmarked ? "取消收藏" : "收藏此会话"}
                        aria-label={bookmarked ? "取消收藏" : "收藏此会话"}
                        className={
                          isBlade
                            ? `rounded p-1 transition ${
                                bookmarked
                                  ? "text-amber-500 hover:bg-amber-500/12"
                                  : "text-[var(--text-muted)] opacity-0 group-hover:opacity-100 hover:bg-amber-500/12 hover:text-amber-500"
                              }`
                            : `inline-flex items-center justify-center rounded-md border p-1 transition ${
                                bookmarked
                                  ? "border-amber-500/40 bg-amber-500/12 text-amber-500"
                                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] hover:border-amber-500/40 hover:text-amber-500"
                              }`
                        }
                      >
                        <Star
                          className={`h-3 w-3 ${
                            bookmarked ? "fill-current" : ""
                          }`}
                        />
                      </button>
                      {!isBlade && (
                        <button
                          type="button"
                          onClick={row.onResume}
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                          title="打开并续聊该会话"
                        >
                          <Play className="h-2.5 w-2.5" />
                          续聊
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={row.isRunning || rowBusy}
                        onClick={() => void archiveOne(row)}
                        title={
                          row.isRunning
                            ? "运行中的会话不可归档"
                            : "归档该会话（可随时恢复）"
                        }
                        className={
                          isBlade
                            ? "rounded p-1 text-[var(--text-muted)] transition hover:bg-amber-500/12 hover:text-amber-600 disabled:opacity-35 dark:hover:text-amber-300"
                            : "inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:border-amber-500/40 hover:text-amber-700 disabled:opacity-45 dark:hover:text-amber-300"
                        }
                      >
                        <Archive className={isBlade ? "h-3 w-3" : "h-2.5 w-2.5"} />
                        {!isBlade && "归档"}
                      </button>
                      {onRecordSessionProgress && (
                        <button
                          type="button"
                          onClick={() =>
                            onRecordSessionProgress(row.progressTarget)
                          }
                          title="自动提取对话摘要并记入项目进展"
                          className={
                            isBlade
                              ? "rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent)] transition hover:brightness-110"
                              : "inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:border-emerald-500/40 hover:text-emerald-600 dark:hover:text-emerald-300"
                          }
                        >
                          {isBlade ? (
                            "沉淀"
                          ) : (
                            <>
                              <FileText className="h-2.5 w-2.5" />
                              记进展
                            </>
                          )}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {!isBlade && activeRows.length > 6 && (
            <button
              type="button"
              onClick={() => setShowAllActive((v) => !v)}
              className="mt-1.5 text-[11px] text-[var(--accent)] hover:underline"
            >
              {showAllActive
                ? "仅看最近 6 条"
                : `展开其余 ${activeRows.length - 6} 条活跃会话`}
            </button>
          )}

          {/* Archived Sessions Sub-Section */}
          {(archivedCount > 0 || (isBlade && projectArchived)) && (
            <div
              className={
                isBlade
                  ? activeRows.length > 0
                    ? "border-t border-[var(--border-hairline)]/60 pt-1.5"
                    : ""
                  : "mt-2 border-t border-[var(--border-hairline)]/60 pt-2"
              }
            >
              <div className="flex items-center justify-between gap-1.5">
                <button
                  type="button"
                  data-testid={
                    isBlade ? "blade-archived-sessions-toggle" : undefined
                  }
                  onClick={() => setArchivedOpen((v) => !v)}
                  className="inline-flex min-w-0 items-center gap-1 text-[11px] font-medium text-[var(--text-muted)] transition hover:text-[var(--text-primary)]"
                >
                  <ChevronRight
                    className={`h-3 w-3 shrink-0 transition-transform ${
                      archivedOpen ? "rotate-90" : ""
                    }`}
                  />
                  <span className="truncate">
                    已归档会话 ({archivedCount})
                  </span>
                </button>

                <div className="flex shrink-0 items-center gap-1">
                  {isBlade && projectArchived && (
                    <button
                      type="button"
                      data-testid="blade-restore-project-btn"
                      disabled={busyKey !== null}
                      onClick={() => void restoreProjectSnapshot()}
                      title="恢复此项目（含上次随项目归档的快照会话，不会恢复更早手动结项的旧会话）"
                      className="inline-flex items-center gap-1 rounded border border-emerald-500/35 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 transition hover:bg-emerald-500/20 disabled:opacity-45 dark:text-emerald-300"
                    >
                      <RotateCcw className="h-2.5 w-2.5" />
                      恢复项目
                    </button>
                  )}
                  {archivedOpen && archivedRows.length > 0 && (
                    <button
                      type="button"
                      data-testid={
                        isBlade ? "blade-restore-all-archived-btn" : undefined
                      }
                      disabled={busyKey !== null}
                      onClick={() => void restoreAllArchived()}
                      title={
                        projectArchived
                          ? `一键恢复全部 ${archivedRows.length} 条已归档会话（同时恢复该项目）`
                          : `一键恢复全部 ${archivedRows.length} 条已归档会话`
                      }
                      className="inline-flex items-center gap-1 rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] transition hover:border-emerald-500/40 hover:text-emerald-700 disabled:opacity-45 dark:hover:text-emerald-300"
                    >
                      <ArchiveRestore className="h-2.5 w-2.5" />
                      全部恢复 ({archivedRows.length})
                    </button>
                  )}
                </div>
              </div>

              {archivedOpen && (
                <div
                  className={
                    isBlade
                      ? "mt-1.5 flex max-h-44 flex-col gap-1 overflow-y-auto pr-0.5"
                      : "mt-1.5 space-y-1 pl-3"
                  }
                >
                  {archivedRows.length === 0 ? (
                    <div className="py-1 pl-4 text-[10.5px] text-[var(--text-muted)]">
                      {t3Loading || codexLoading
                        ? "正在加载已归档会话…"
                        : "暂无可展开的已归档会话"}
                    </div>
                  ) : (
                    visibleArchived.map((row) => {
                      const badge = ENGINE_BADGE[row.engine];
                      const rowBusy = busyKey !== null;
                      const bookmarked = isRowBookmarked(row);
                      return (
                        <div
                          key={row.key}
                          className={
                            isBlade
                              ? "flex items-center gap-1.5 rounded-md bg-[var(--surface-base)]/75 px-2 py-1 text-[11px]"
                              : "flex items-center justify-between gap-2 py-1 text-[11px]"
                          }
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-1.5">
                            <span
                              className={`shrink-0 rounded border px-1 font-mono leading-4 ${
                                isBlade
                                  ? "py-0 text-[9px] opacity-85"
                                  : "py-0.25 text-[9.5px]"
                              } ${badge.cls}`}
                            >
                              {isBlade ? badge.shortLabel : `${badge.label}·已归档`}
                            </span>
                            <span
                              className="min-w-0 flex-1 truncate text-[var(--text-secondary)]"
                              title={row.title}
                            >
                              {row.title}
                            </span>
                            {row.ts && (
                              <span className="shrink-0 font-mono text-[9.5px] text-[var(--text-muted)]">
                                {formatRelativeTime(row.ts)}
                              </span>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              onClick={() => void toggleBookmarkRow(row)}
                              title={bookmarked ? "取消收藏" : "收藏此会话"}
                              aria-label={bookmarked ? "取消收藏" : "收藏此会话"}
                              className={
                                isBlade
                                  ? `rounded p-1 transition ${
                                      bookmarked
                                        ? "text-amber-500 hover:bg-amber-500/12"
                                        : "text-[var(--text-muted)] hover:bg-amber-500/12 hover:text-amber-500"
                                    }`
                                  : `inline-flex items-center justify-center rounded border p-1 transition ${
                                      bookmarked
                                        ? "border-amber-500/40 bg-amber-500/12 text-amber-500"
                                        : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] hover:border-amber-500/40 hover:text-amber-500"
                                    }`
                              }
                            >
                              <Star
                                className={`h-2.5 w-2.5 ${
                                  bookmarked ? "fill-current" : ""
                                }`}
                              />
                            </button>
                            <button
                              type="button"
                              disabled={rowBusy}
                              onClick={() => void resumeAndRestoreOne(row)}
                              title={
                                projectArchived
                                  ? "恢复此会话并直接续聊（将同时恢复所属项目）"
                                  : "恢复此会话并直接续聊"
                              }
                              className="inline-flex items-center gap-0.5 rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent)] transition hover:brightness-110 disabled:opacity-45"
                            >
                              <Play className="h-2.5 w-2.5" />
                              {isBlade ? "续聊" : "恢复并续聊"}
                            </button>
                            <button
                              type="button"
                              disabled={rowBusy}
                              onClick={() => void restoreOne(row)}
                              title={
                                projectArchived
                                  ? "仅恢复到活跃列表（不立即打开终端/窗口；将同时恢复所属项目）"
                                  : "仅恢复到活跃列表（不立即打开终端/窗口）"
                              }
                              className="inline-flex items-center gap-0.5 rounded border border-emerald-500/35 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 transition hover:bg-emerald-500/20 disabled:opacity-45 dark:text-emerald-300"
                            >
                              <ArchiveRestore className="h-2.5 w-2.5" />
                              恢复
                            </button>
                            {onRecordSessionProgress && row.progressTarget && (
                              <button
                                type="button"
                                onClick={() =>
                                  onRecordSessionProgress(row.progressTarget!)
                                }
                                title="沉淀此会话为项目进展"
                                className={
                                  isBlade
                                    ? "rounded p-1 text-[var(--text-muted)] transition hover:text-emerald-600 dark:hover:text-emerald-300"
                                    : "inline-flex items-center gap-1 rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:text-emerald-600"
                                }
                              >
                                <FileText
                                  className={isBlade ? "h-3 w-3" : "h-2.5 w-2.5"}
                                />
                                {!isBlade && "记进展"}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                  {!isBlade && archivedRows.length > 12 && (
                    <button
                      type="button"
                      onClick={() => setShowAllArchived((v) => !v)}
                      className="pt-1 text-[11px] text-[var(--accent)] hover:underline"
                    >
                      {showAllArchived
                        ? "仅看最近 12 条已归档"
                        : `展开其余 ${archivedRows.length - 12} 条已归档会话`}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {!isBlade && (
            <div className="mt-2.5 flex items-center justify-between border-t border-[var(--border-hairline)]/60 pt-2 text-[11px]">
              <button
                type="button"
                onClick={refreshAll}
                className="inline-flex items-center gap-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <RefreshCw
                  className={`h-3 w-3 ${
                    t3Loading || codexLoading ? "animate-spin" : ""
                  }`}
                />
                刷新列表
              </button>
              {onOpenInSessionsCenter && (
                <button
                  type="button"
                  onClick={() => onOpenInSessionsCenter(preferredJumpEngine)}
                  className="inline-flex items-center gap-1 font-medium text-[var(--accent)] hover:underline"
                >
                  去会话页管理该项目全部会话 →
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
