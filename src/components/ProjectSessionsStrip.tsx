import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
  MessageSquare,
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

export function ProjectSessionsStrip({
  projectId,
  projectName,
  projectPath,
  projectArchived = false,
  enabledAiEngines,
  stealthOverview,
  t3Activity,
  onStealthChanged,
  onRecordSessionProgress,
  onOpenInSessionsCenter,
  onToast,
}: {
  projectId: string;
  projectName: string;
  projectPath: string;
  projectArchived?: boolean;
  enabledAiEngines: AiEngine[];
  stealthOverview: AgentStealthOverview | null;
  t3Activity: T3ProjectActivitySummary | null;
  onStealthChanged: () => void;
  onRecordSessionProgress?: (target: SessionProgressTarget) => void;
  onOpenInSessionsCenter?: (engine?: AiEngine) => void;
  onToast: ArchiveToast;
}) {
  const [expanded, setExpanded] = useState(false);
  const [showAllActive, setShowAllActive] = useState(false);
  const [showAllArchived, setShowAllArchived] = useState(false);
  const [inactiveOpen, setInactiveOpen] = useState(false);

  // Reset collapse state when switching projects
  useEffect(() => {
    setExpanded(false);
    setShowAllActive(false);
    setShowAllArchived(false);
    setInactiveOpen(false);
  }, [projectId]);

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
    loadT3: expanded,
    onStealthChanged,
    onToast,
  });

  const visibleSlice = showAllActive ? activeRows : activeRows.slice(0, 6);
  const archivedSlice = showAllArchived
    ? archivedRows
    : archivedRows.slice(0, 12);
  const archivedCount = summary.totalArchived;

  return (
    <div
      data-testid="project-sessions-strip"
      className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]"
    >
      <div className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-2.5">
        <button
          type="button"
          data-testid="project-sessions-strip-toggle"
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5 text-left"
        >
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
            <MessageSquare className="h-3.5 w-3.5 text-cyan-500" />
            关联会话
          </span>

          {!summary.hasAny ? (
            <span className="text-[11px] text-[var(--text-muted)]">
              暂无关联会话
            </span>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              {t3Enabled && summary.t3Active > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full bg-cyan-500/10 px-2 py-0.5 font-mono text-[10.5px] font-medium text-cyan-700 dark:text-cyan-300">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      summary.t3Running > 0 ? "bg-cyan-500" : "bg-cyan-500/60"
                    }`}
                  />
                  T3 {summary.t3Active} 活跃
                  {summary.t3Running > 0 ? ` · ${summary.t3Running} 运行中` : ""}
                </span>
              )}
              {t3Enabled &&
                summary.t3Active === 0 &&
                t3Activity?.isArchived && (
                  <span className="inline-flex items-center rounded-full bg-amber-500/10 px-2 py-0.5 text-[10.5px] text-amber-700 dark:text-amber-300">
                    T3 已归档
                  </span>
                )}
              {claudeEnabled && summary.claudeActive > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 font-mono text-[10.5px] font-medium text-emerald-700 dark:text-emerald-300">
                  {stealthStats.liveCount > 0 && (
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                  )}
                  CC {summary.claudeActive} 活跃
                  {stealthStats.liveCount > 0
                    ? ` · ${stealthStats.liveCount} 在线`
                    : ""}
                </span>
              )}
              {agyEnabled && summary.agyActive > 0 && (
                <span className="inline-flex items-center rounded-full bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--accent)]">
                  AGY {summary.agyActive}
                </span>
              )}
              {codexEnabled && summary.codexActive > 0 && (
                <span className="inline-flex items-center rounded-full bg-amber-500/10 px-2 py-0.5 font-mono text-[10.5px] font-medium text-amber-700 dark:text-amber-300">
                  CDX {summary.codexActive}
                </span>
              )}
              {archivedCount > 0 && (
                <span className="inline-flex items-center rounded-full bg-amber-500/10 px-2 py-0.5 font-mono text-[10.5px] font-medium text-amber-700 dark:text-amber-300">
                  {archivedCount} 已归档
                </span>
              )}
            </div>
          )}
        </button>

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
            <button
              type="button"
              data-testid="project-sessions-jump-btn"
              onClick={(e) => {
                e.stopPropagation();
                onOpenInSessionsCenter(preferredJumpEngine);
              }}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
              title="前往会话并自动筛选当前项目"
            >
              会话
              <ExternalLink className="h-3 w-3" />
            </button>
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
      </div>

      {expanded && (
        <div className="border-t border-[var(--border-hairline)] px-4 py-2.5 text-xs">
          {(t3Loading || codexLoading) && activeRows.length === 0 ? (
            <div className="py-3 text-center text-[11px] text-[var(--text-muted)]">
              正在加载该项目关联会话...
            </div>
          ) : activeRows.length === 0 ? (
            <div className="py-2 text-[11px] text-[var(--text-muted)]">
              当前没有活跃会话。
              {archivedCount > 0 ? "可展开下方已归档列表随时恢复或续聊。" : ""}
            </div>
          ) : (
            <div className="divide-y divide-[var(--border-hairline)]/60">
              {visibleSlice.map((row) => {
                const badge = ENGINE_BADGE[row.engine];
                return (
                  <div
                    key={row.key}
                    className="flex items-center justify-between gap-2 py-1.5"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span
                        className={`shrink-0 rounded border px-1.5 py-0.25 font-mono text-[10px] font-semibold ${badge.cls}`}
                      >
                        {badge.label}
                      </span>
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                          row.isRunning
                            ? "bg-emerald-500"
                            : row.isLive
                            ? "bg-[var(--accent-solid)]"
                            : "bg-[var(--text-muted)]/40"
                        }`}
                        title={row.statusLabel}
                      />
                      <span
                        className="min-w-0 truncate text-[12px] text-[var(--text-primary)]"
                        title={row.title}
                      >
                        {row.title}
                      </span>
                      {row.ts && (
                        <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                          {formatRelativeTime(row.ts)}
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => void toggleBookmarkRow(row)}
                        title={isRowBookmarked(row) ? "取消收藏" : "收藏此会话"}
                        aria-label={isRowBookmarked(row) ? "取消收藏" : "收藏此会话"}
                        className={`inline-flex items-center justify-center rounded-md border p-1 transition ${
                          isRowBookmarked(row)
                            ? "border-amber-500/40 bg-amber-500/12 text-amber-500"
                            : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] hover:border-amber-500/40 hover:text-amber-500"
                        }`}
                      >
                        <Star
                          className={`h-3 w-3 ${
                            isRowBookmarked(row) ? "fill-current" : ""
                          }`}
                        />
                      </button>
                      <button
                        type="button"
                        onClick={row.onResume}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                        title="打开并续聊该会话"
                      >
                        <Play className="h-2.5 w-2.5" />
                        续聊
                      </button>
                      <button
                        type="button"
                        disabled={row.isRunning || busyKey === row.key}
                        onClick={() => void archiveOne(row)}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:border-amber-500/40 hover:text-amber-700 disabled:opacity-45 dark:hover:text-amber-300"
                        title={
                          row.isRunning
                            ? "运行中的会话不可归档"
                            : "归档该会话（可随时恢复）"
                        }
                      >
                        <Archive className="h-2.5 w-2.5" />
                        归档
                      </button>
                      {onRecordSessionProgress && (
                        <button
                          type="button"
                          onClick={() =>
                            onRecordSessionProgress(row.progressTarget)
                          }
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:border-emerald-500/40 hover:text-emerald-600 dark:hover:text-emerald-300"
                          title="自动提取对话摘要并记入项目进展"
                        >
                          <FileText className="h-2.5 w-2.5" />
                          记进展
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {activeRows.length > 6 && (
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

          {archivedCount > 0 && (
            <div className="mt-2 border-t border-[var(--border-hairline)]/60 pt-2">
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setInactiveOpen((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <ChevronRight
                    className={`h-3 w-3 transition-transform ${
                      inactiveOpen ? "rotate-90" : ""
                    }`}
                  />
                  已归档会话 ({archivedCount})
                </button>
                {inactiveOpen && archivedRows.length > 0 && (
                  <button
                    type="button"
                    disabled={busyKey !== null}
                    onClick={() => void restoreAllArchived()}
                    title={
                      projectArchived
                        ? `一键恢复全部 ${archivedRows.length} 条已归档会话（同时恢复该项目）`
                        : `一键恢复全部 ${archivedRows.length} 条已归档会话`
                    }
                    className="inline-flex items-center gap-1 rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:border-emerald-500/40 hover:text-emerald-700 disabled:opacity-45 dark:hover:text-emerald-300"
                  >
                    <ArchiveRestore className="h-2.5 w-2.5" />
                    全部恢复 ({archivedRows.length})
                  </button>
                )}
              </div>

              {inactiveOpen && (
                <div className="mt-1.5 space-y-1 pl-3">
                  {archivedSlice.map((row) => {
                    const badge = ENGINE_BADGE[row.engine];
                    const rowBusy = busyKey !== null;
                    return (
                      <div
                        key={row.key}
                        className="flex items-center justify-between gap-2 py-1 text-[11px]"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-1.5">
                          <span
                            className={`shrink-0 rounded border px-1 py-0.25 font-mono text-[9.5px] ${badge.cls}`}
                          >
                            {badge.label}·已归档
                          </span>
                          <span
                            className="truncate text-[var(--text-secondary)]"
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
                            title={isRowBookmarked(row) ? "取消收藏" : "收藏此会话"}
                            aria-label={isRowBookmarked(row) ? "取消收藏" : "收藏此会话"}
                            className={`inline-flex items-center justify-center rounded border p-1 transition ${
                              isRowBookmarked(row)
                                ? "border-amber-500/40 bg-amber-500/12 text-amber-500"
                                : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] hover:border-amber-500/40 hover:text-amber-500"
                            }`}
                          >
                            <Star
                              className={`h-2.5 w-2.5 ${
                                isRowBookmarked(row) ? "fill-current" : ""
                              }`}
                            />
                          </button>
                          <button
                            type="button"
                            disabled={rowBusy}
                            onClick={() => void resumeAndRestoreOne(row)}
                            title={
                              projectArchived
                                ? "恢复该会话并直接打开续聊（将同时恢复所属项目）"
                                : "恢复该会话并直接打开续聊"
                            }
                            className="inline-flex items-center gap-1 rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10.5px] text-[var(--accent)] hover:bg-[var(--accent-soft-hover)] disabled:opacity-50"
                          >
                            <Play className="h-2.5 w-2.5" />
                            恢复并续聊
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
                            className="inline-flex items-center gap-1 rounded border border-emerald-500/35 bg-emerald-500/10 px-1.5 py-0.5 text-[10.5px] text-emerald-700 hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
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
                              className="inline-flex items-center gap-1 rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:text-emerald-600"
                            >
                              <FileText className="h-2.5 w-2.5" />
                              记进展
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                  {archivedRows.length > 12 && (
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
        </div>
      )}
    </div>
  );
}
