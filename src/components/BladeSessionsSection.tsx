import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  FileText,
  Layers,
  Play,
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

export interface BladeSessionsSectionProps {
  projectId: string;
  projectName: string;
  projectPath: string;
  projectArchived: boolean;
  enabledAiEngines: AiEngine[];
  stealthOverview: AgentStealthOverview | null;
  t3Activity: T3ProjectActivitySummary | null;
  onStealthChanged?: () => void;
  onRecordSessionProgress: (target: SessionProgressTarget) => void;
  onOpenInSessionsCenter: (engine?: AiEngine) => void;
  onToast: ArchiveToast;
}

export function BladeSessionsSection({
  projectId,
  projectName,
  projectPath,
  projectArchived,
  enabledAiEngines,
  stealthOverview,
  t3Activity,
  onStealthChanged,
  onRecordSessionProgress,
  onOpenInSessionsCenter,
  onToast,
}: BladeSessionsSectionProps) {
  const [sectionOpen, setSectionOpen] = useState(true);
  const [archivedOpen, setArchivedOpen] = useState(false);

  // Reset collapse state when switching inspected project:
  // Active sessions stay expanded by default; archived sub-list stays collapsed.
  useEffect(() => {
    setSectionOpen(true);
    setArchivedOpen(false);
  }, [projectId]);

  const {
    t3Loading,
    codexLoading,
    activeRows,
    archivedRows,
    summary,
    preferredJumpEngine,
    busyKey,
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
    loadT3: true,
    onStealthChanged,
    onToast,
  });

  if (!summary.hasAny && !t3Loading && !codexLoading) {
    return null;
  }

  return (
    <div
      data-testid="blade-sessions-section"
      className="shrink-0 border-b border-[var(--border-hairline)] px-4 py-2"
    >
      {/* Header row: collapse toggle + summary pills + jump to sessions center */}
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          data-testid="blade-sessions-toggle"
          onClick={() => setSectionOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          <ChevronDown
            className={`h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform ${
              sectionOpen ? "" : "-rotate-90"
            }`}
          />
          <span className="shrink-0 font-mono text-[10px] font-semibold text-[var(--text-muted)] uppercase">
            关联会话
          </span>
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            {summary.t3Active > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-cyan-500/10 px-1.5 py-0.25 font-mono text-[9.5px] font-medium text-cyan-700 dark:text-cyan-300">
                {summary.t3Running > 0 && (
                  <span className="h-1.5 w-1.5 rounded-full bg-cyan-500" />
                )}
                T3 {summary.t3Active}
              </span>
            )}
            {summary.claudeActive > 0 && (
              <span className="inline-flex items-center rounded-full bg-emerald-500/10 px-1.5 py-0.25 font-mono text-[9.5px] font-medium text-emerald-700 dark:text-emerald-300">
                CC {summary.claudeActive}
              </span>
            )}
            {summary.codexActive > 0 && (
              <span className="inline-flex items-center rounded-full bg-amber-500/10 px-1.5 py-0.25 font-mono text-[9.5px] font-medium text-amber-700 dark:text-amber-300">
                CDX {summary.codexActive}
              </span>
            )}
            {summary.agyActive > 0 && (
              <span className="inline-flex items-center rounded-full bg-[var(--accent-soft)] px-1.5 py-0.25 font-mono text-[9.5px] font-medium text-[var(--accent)]">
                AGY {summary.agyActive}
              </span>
            )}
            {summary.totalArchived > 0 && (
              <span className="inline-flex items-center rounded-full bg-amber-500/12 px-1.5 py-0.25 font-mono text-[9.5px] font-medium text-amber-700 dark:text-amber-300">
                已归档 {summary.totalArchived}
              </span>
            )}
          </div>
        </button>

        <button
          type="button"
          onClick={() => onOpenInSessionsCenter(preferredJumpEngine)}
          className="inline-flex shrink-0 items-center gap-1 text-[10.5px] font-medium text-[var(--accent)] hover:underline"
        >
          <Layers className="h-3 w-3" />
          会话中心
        </button>
      </div>

      {sectionOpen && (
        <div className="mt-1.5 flex flex-col gap-1.5">
          {/* Active Sessions (scrollable within bounded height) */}
          {activeRows.length > 0 ? (
            <div className="flex max-h-44 flex-col gap-1 overflow-y-auto pr-0.5">
              {activeRows.map((row) => {
                const badge = ENGINE_BADGE[row.engine];
                const rowBusy = busyKey === row.key;
                return (
                  <div
                    key={row.key}
                    className="group flex items-center gap-1.5 rounded-md bg-[var(--surface-base)] px-2 py-1 text-[11px] transition hover:bg-[var(--surface-subtle)]/75"
                  >
                    <button
                      type="button"
                      onClick={row.onResume}
                      title={`点击续聊/定位：${row.title} (${row.statusLabel})`}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                    >
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                          row.isRunning
                            ? "bg-emerald-500"
                            : row.isLive
                            ? "bg-[var(--accent-solid)]"
                            : "bg-zinc-400/70"
                        }`}
                      />
                      <span
                        className={`shrink-0 rounded border px-1 py-0 font-mono text-[9.5px] leading-4 font-semibold ${badge.cls}`}
                      >
                        {badge.shortLabel}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[var(--text-primary)] group-hover:text-[var(--accent)]">
                        {row.title}
                      </span>
                      {row.ts && (
                        <span className="shrink-0 font-mono text-[9.5px] text-[var(--text-muted)]">
                          {formatRelativeTime(row.ts)}
                        </span>
                      )}
                    </button>

                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        onClick={() => void toggleBookmarkRow(row)}
                        title={isRowBookmarked(row) ? "取消收藏" : "收藏此会话"}
                        aria-label={isRowBookmarked(row) ? "取消收藏" : "收藏此会话"}
                        className={`rounded p-1 transition ${
                          isRowBookmarked(row)
                            ? "text-amber-500 hover:bg-amber-500/12"
                            : "text-[var(--text-muted)] opacity-0 group-hover:opacity-100 hover:bg-amber-500/12 hover:text-amber-500"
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
                        disabled={row.isRunning || rowBusy}
                        onClick={() => void archiveOne(row)}
                        title={
                          row.isRunning
                            ? "运行中的会话不可归档"
                            : "归档该会话（可随时恢复）"
                        }
                        className="rounded p-1 text-[var(--text-muted)] transition hover:bg-amber-500/12 hover:text-amber-600 disabled:opacity-35 dark:hover:text-amber-300"
                      >
                        <Archive className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          onRecordSessionProgress(row.progressTarget)
                        }
                        title="一键沉淀此会话为项目进展"
                        className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent)] transition hover:brightness-110"
                      >
                        沉淀
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (t3Loading || codexLoading) && summary.totalActive > 0 ? (
            <div className="py-1.5 text-[11px] text-[var(--text-muted)]">
              正在加载活跃会话…
            </div>
          ) : null}

          {/* Collapsible Archived Sessions Sub-Section */}
          {(summary.totalArchived > 0 || projectArchived) && (
            <div
              className={
                activeRows.length > 0
                  ? "border-t border-[var(--border-hairline)]/60 pt-1.5"
                  : ""
              }
            >
              <div className="flex items-center justify-between gap-1.5">
                <button
                  type="button"
                  data-testid="blade-archived-sessions-toggle"
                  onClick={() => setArchivedOpen((v) => !v)}
                  className="inline-flex min-w-0 items-center gap-1 text-[11px] font-medium text-[var(--text-muted)] transition hover:text-[var(--text-primary)]"
                >
                  <ChevronRight
                    className={`h-3 w-3 shrink-0 transition-transform ${
                      archivedOpen ? "rotate-90" : ""
                    }`}
                  />
                  <span className="truncate">
                    已归档会话 ({summary.totalArchived})
                  </span>
                </button>

                <div className="flex shrink-0 items-center gap-1">
                  {projectArchived && (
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
                      data-testid="blade-restore-all-archived-btn"
                      disabled={busyKey !== null}
                      onClick={() => void restoreAllArchived()}
                      title={
                        projectArchived
                          ? `一键恢复列表里全部 ${archivedRows.length} 条已归档会话（同时恢复该项目）`
                          : `一键恢复列表里全部 ${archivedRows.length} 条已归档会话`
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
                <div className="mt-1.5 flex max-h-44 flex-col gap-1 overflow-y-auto pr-0.5">
                  {archivedRows.length === 0 ? (
                    <div className="py-1 pl-4 text-[10.5px] text-[var(--text-muted)]">
                      {t3Loading || codexLoading
                        ? "正在加载已归档会话…"
                        : "暂无可展开的已归档会话"}
                    </div>
                  ) : (
                    archivedRows.map((row) => {
                      const badge = ENGINE_BADGE[row.engine];
                      const rowBusy = busyKey !== null;
                      return (
                        <div
                          key={row.key}
                          className="flex items-center gap-1.5 rounded-md bg-[var(--surface-base)]/75 px-2 py-1 text-[11px]"
                        >
                          <span
                            className={`shrink-0 rounded border px-1 py-0 font-mono text-[9px] leading-4 opacity-85 ${badge.cls}`}
                          >
                            {badge.shortLabel}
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
                          <div className="flex shrink-0 items-center gap-0.5">
                            <button
                              type="button"
                              onClick={() => void toggleBookmarkRow(row)}
                              title={isRowBookmarked(row) ? "取消收藏" : "收藏此会话"}
                              aria-label={isRowBookmarked(row) ? "取消收藏" : "收藏此会话"}
                              className={`rounded p-1 transition ${
                                isRowBookmarked(row)
                                  ? "text-amber-500 hover:bg-amber-500/12"
                                  : "text-[var(--text-muted)] hover:bg-amber-500/12 hover:text-amber-500"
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
                                  ? "恢复此会话并直接续聊（将同时恢复所属项目）"
                                  : "恢复此会话并直接续聊"
                              }
                              className="inline-flex items-center gap-0.5 rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent)] transition hover:brightness-110 disabled:opacity-45"
                            >
                              <Play className="h-2.5 w-2.5" />
                              续聊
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
                            {row.progressTarget && (
                              <button
                                type="button"
                                onClick={() =>
                                  onRecordSessionProgress(row.progressTarget!)
                                }
                                title="沉淀此会话为项目进展"
                                className="rounded p-1 text-[var(--text-muted)] transition hover:text-emerald-600 dark:hover:text-emerald-300"
                              >
                                <FileText className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
