import { Archive, ArchiveRestore, ChevronDown, ChevronRight } from "lucide-react";
import type { Dispatch, SetStateAction } from "react";
import { describeProjectActivity } from "../../lib/overviewUtils";
import {
  projectTitle,
  type AgentStealthOverview,
  type ProjectView,
  type T3ProjectActivitySummary,
} from "../../types";

export function OverviewArchivedSearchHits({
  matchedArchivedProjects,
  stealthOverview,
  t3ActivityMap,
  archiveBusy,
  onOpenProject,
  onRestore,
}: {
  matchedArchivedProjects: ProjectView[];
  stealthOverview: AgentStealthOverview | null;
  t3ActivityMap?: Record<string, T3ProjectActivitySummary>;
  archiveBusy: boolean;
  onOpenProject: (id: string) => void;
  onRestore: (targets: ProjectView[]) => Promise<void> | void;
}) {
  if (matchedArchivedProjects.length === 0) return null;

  return (
    <div
      data-testid="overview-archived-search-hits"
      className="overflow-hidden rounded-xl border border-amber-500/30 bg-[var(--surface-panel)]"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-amber-500/6 px-4 py-2 text-xs">
        <div className="flex items-center gap-2 font-medium text-amber-800 dark:text-amber-300">
          <Archive className="h-3.5 w-3.5" />
          <span>已归档项目匹配</span>
          <span className="rounded-full bg-amber-500/15 px-2 py-0.5 font-mono text-[10.5px] font-semibold">
            {matchedArchivedProjects.length}
          </span>
        </div>
        <span className="text-[11px] text-[var(--text-muted)]">
          点击恢复即可放回桌面并还原归档快照
        </span>
      </div>
      <div className="divide-y divide-[var(--border-hairline)]/65">
        {matchedArchivedProjects.map((p) => {
          const activity = describeProjectActivity(
            p,
            stealthOverview,
            t3ActivityMap
          );
          return (
            <div
              key={p.id}
              data-testid={`search-archived-project-row-${p.id}`}
              onClick={() => onOpenProject(p.id)}
              className="group flex cursor-pointer items-center gap-3 px-4 py-2.5 text-xs transition hover:bg-[var(--surface-subtle)]/65"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-[13px] font-medium text-[var(--text-secondary)] group-hover:text-[var(--accent)]">
                    {projectTitle(p)}
                  </span>
                  <span className="shrink-0 rounded-md bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[11px] leading-none font-medium text-[var(--text-muted)]">
                    已归档
                  </span>
                  {p.groupName && (
                    <span className="shrink-0 truncate rounded-md bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[11px] leading-none text-[var(--text-muted)]">
                      {p.groupName}
                    </span>
                  )}
                </div>
                <p className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                  {p.nextChange?.title || p.currentFocus || p.path}
                </p>
              </div>
              <span className="hidden shrink-0 font-mono text-[11px] text-[var(--text-muted)] sm:inline">
                {activity.activeTs > 0 ? activity.label : "—"}
              </span>
              <button
                type="button"
                data-testid={`search-restore-project-${p.id}`}
                disabled={archiveBusy}
                onClick={(e) => {
                  e.stopPropagation();
                  void onRestore([p]);
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-700 transition hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
              >
                <ArchiveRestore className="h-3.5 w-3.5" />
                取消归档
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function OverviewArchivedDrawer({
  archivedProjects,
  archivedOpen,
  setArchivedOpen,
  archivedSelectedIds,
  setArchivedSelectedIds,
  stealthOverview,
  t3ActivityMap,
  archiveBusy,
  onOpenProject,
  onRestore,
}: {
  archivedProjects: ProjectView[];
  archivedOpen: boolean;
  setArchivedOpen: Dispatch<SetStateAction<boolean>>;
  archivedSelectedIds: Set<string>;
  setArchivedSelectedIds: Dispatch<SetStateAction<Set<string>>>;
  stealthOverview: AgentStealthOverview | null;
  t3ActivityMap?: Record<string, T3ProjectActivitySummary>;
  archiveBusy: boolean;
  onOpenProject: (id: string) => void;
  onRestore: (targets: ProjectView[]) => Promise<void> | void;
}) {
  if (archivedProjects.length === 0) return null;

  return (
    <div
      data-testid="overview-archived-section"
      className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]/75"
    >
      <div className="flex items-center justify-between gap-2 px-4 py-2.5 text-xs">
        <button
          type="button"
          data-testid="overview-archived-toggle"
          onClick={() => setArchivedOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
        >
          {archivedOpen ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          )}
          <Archive className="h-3.5 w-3.5 shrink-0 text-amber-600/80 dark:text-amber-400/80" />
          <span className="font-medium">已归档项目</span>
          <span className="rounded-full bg-[var(--surface-subtle)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--text-muted)]">
            {archivedProjects.length}
          </span>
          <span className="hidden truncate text-[11px] text-[var(--text-muted)] sm:inline">
            · 顶部搜索随时可直达召回
          </span>
        </button>

        {archivedOpen && archivedSelectedIds.size > 0 && (
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={archiveBusy}
              onClick={() =>
                void onRestore(
                  archivedProjects.filter((p) => archivedSelectedIds.has(p.id))
                )
              }
              className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-700 transition hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
            >
              <ArchiveRestore className="h-3 w-3" />
              批量恢复 ({archivedSelectedIds.size})
            </button>
            <button
              type="button"
              onClick={() => setArchivedSelectedIds(new Set())}
              className="rounded-md px-1.5 py-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              取消
            </button>
          </div>
        )}
      </div>

      {archivedOpen && (
        <div className="divide-y divide-[var(--border-hairline)]/65 border-t border-[var(--border-hairline)]">
          {archivedProjects.map((p) => {
            const checked = archivedSelectedIds.has(p.id);
            const activity = describeProjectActivity(
              p,
              stealthOverview,
              t3ActivityMap
            );
            return (
              <div
                key={p.id}
                data-testid={`archived-project-row-${p.id}`}
                onClick={() => onOpenProject(p.id)}
                className="group flex cursor-pointer items-center gap-3 px-4 py-2.5 text-xs transition hover:bg-[var(--surface-subtle)]/65"
              >
                <input
                  type="checkbox"
                  aria-label={`选择已归档项目 ${projectTitle(p)}`}
                  checked={checked}
                  onClick={(e) => e.stopPropagation()}
                  onChange={() =>
                    setArchivedSelectedIds((prev) => {
                      const next = new Set(prev);
                      if (next.has(p.id)) next.delete(p.id);
                      else next.add(p.id);
                      return next;
                    })
                  }
                  className="rounded border-[var(--border-hairline)] accent-[var(--accent-solid)]"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[13px] font-medium text-[var(--text-secondary)] group-hover:text-[var(--accent)]">
                      {projectTitle(p)}
                    </span>
                    <span className="shrink-0 rounded bg-amber-500/12 px-1.5 py-0 text-[9.5px] leading-4 font-medium text-amber-700 dark:text-amber-300">
                      已归档
                    </span>
                    {p.groupName && (
                      <span className="shrink-0 truncate rounded bg-[var(--surface-subtle)] px-1.5 py-0 text-[9.5px] leading-4 text-[var(--text-muted)]">
                        {p.groupName}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                    {p.nextChange?.title || p.currentFocus || p.path}
                  </p>
                </div>
                <span className="hidden shrink-0 font-mono text-[11px] text-[var(--text-muted)] sm:inline">
                  {activity.activeTs > 0 ? activity.label : "—"}
                </span>
                <button
                  type="button"
                  data-testid={`restore-archived-project-${p.id}`}
                  disabled={archiveBusy}
                  onClick={(e) => {
                    e.stopPropagation();
                    void onRestore([p]);
                  }}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-700 transition hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
                >
                  <ArchiveRestore className="h-3.5 w-3.5" />
                  取消归档
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
