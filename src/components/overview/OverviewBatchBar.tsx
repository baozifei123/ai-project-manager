import {
  ArchiveRestore,
  ChevronDown,
  MoreHorizontal,
  Network,
  ShieldCheck,
  SlidersHorizontal,
  Star,
  Terminal,
} from "lucide-react";
import { api } from "../../api";
import { isArchived } from "../../lib/archive";
import {
  PRIORITY_META,
  PRIORITY_ORDER,
  STAGE_META,
  STAGE_ORDER,
  type LifecycleStage,
  type Priority,
  type ProjectView,
} from "../../types";

export function OverviewBatchBar({
  selectedList,
  batchPicker,
  setBatchPicker,
  batchGroupInput,
  setBatchGroupInput,
  existingGroupNames,
  archiveBusy,
  starredProjectIds,
  onCancelSelection,
  onBatchStage,
  onBatchPriority,
  onBatchGroup,
  onOpenBatchMission,
  onArchiveRestore,
  onBatchSetStar,
  onClearSelectionOnly,
  onStealthChanged,
  onOpenBatchPreset,
  onBatchBgIsolation,
  onBatchCodegraph,
  onToast,
}: {
  selectedList: ProjectView[];
  batchPicker: "stage" | "priority" | "more" | null;
  setBatchPicker: (
    next:
      | "stage"
      | "priority"
      | "more"
      | null
      | ((
          prev: "stage" | "priority" | "more" | null
        ) => "stage" | "priority" | "more" | null)
  ) => void;
  batchGroupInput: string;
  setBatchGroupInput: (v: string) => void;
  existingGroupNames: string[];
  archiveBusy: boolean;
  starredProjectIds?: Set<string>;
  onCancelSelection: () => void;
  onBatchStage: (stage: LifecycleStage) => Promise<void> | void;
  onBatchPriority: (priority: Priority) => Promise<void> | void;
  onBatchGroup: () => void;
  onOpenBatchMission: () => void;
  onArchiveRestore: (targets: ProjectView[]) => Promise<void> | void;
  onBatchSetStar?: (targets: ProjectView[], starred: boolean) => Promise<void> | void;
  onClearSelectionOnly: () => void;
  onStealthChanged: () => void;
  onOpenBatchPreset: () => void;
  onBatchBgIsolation: () => void;
  onBatchCodegraph: () => void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}) {
  if (selectedList.length === 0) return null;

  return (
    <div
      data-testid="overview-batch-bar"
      className="shrink-0 border-t border-[var(--accent-border)] bg-[var(--surface-panel)] px-[var(--space-page-x)] py-2 shadow-lg"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2">
          <span className="rounded-full bg-[var(--accent-soft)] px-2.5 py-0.5 font-mono font-semibold text-[var(--accent)]">
            已选 {selectedList.length}
          </span>
          <button
            onClick={onCancelSelection}
            className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            取消
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* 1-Click Batch Stage Popover */}
          <div className="relative" data-batch-picker>
            <button
              type="button"
              data-testid="overview-batch-stage-btn"
              onClick={() =>
                setBatchPicker((prev) => (prev === "stage" ? null : "stage"))
              }
              className="pm-btn-primary inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 font-medium"
            >
              <span>改阶段</span>
              <ChevronDown className="h-3 w-3 opacity-80" />
            </button>
            {batchPicker === "stage" && (
              <div className="pm-popover absolute right-0 bottom-full z-40 mb-1.5 w-36 rounded-xl p-1 shadow-xl">
                {STAGE_ORDER.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => void onBatchStage(s)}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${STAGE_META[s].dotClass}`}
                    />
                    <span>{STAGE_META[s].label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* 1-Click Batch Priority Popover */}
          <div className="relative" data-batch-picker>
            <button
              type="button"
              data-testid="overview-batch-priority-btn"
              onClick={() =>
                setBatchPicker((prev) =>
                  prev === "priority" ? null : "priority"
                )
              }
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-medium text-[var(--text-primary)] transition hover:bg-[var(--surface-subtle)]"
            >
              <span>设优先级</span>
              <ChevronDown className="h-3 w-3 opacity-70" />
            </button>
            {batchPicker === "priority" && (
              <div className="pm-popover absolute right-0 bottom-full z-40 mb-1.5 w-32 rounded-xl p-1 shadow-xl">
                {PRIORITY_ORDER.map((pr) => (
                  <button
                    key={pr}
                    type="button"
                    onClick={() => void onBatchPriority(pr)}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  >
                    <span>{PRIORITY_META[pr].label}优先级</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5">
            <input
              value={batchGroupInput}
              onChange={(e) => setBatchGroupInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") onBatchGroup();
              }}
              list="overview-batch-groups"
              placeholder="分组名（留空移出）"
              className="w-28 bg-transparent px-1.5 py-0.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)]/70 focus:outline-none"
            />
            <datalist id="overview-batch-groups">
              {existingGroupNames.map((g) => (
                <option key={g} value={g} />
              ))}
            </datalist>
            <button
              onClick={onBatchGroup}
              className="rounded-md bg-[var(--surface-subtle)] px-2 py-1 font-medium text-[var(--text-primary)] transition hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
            >
              设分组
            </button>
          </div>

          <button
            type="button"
            data-testid="overview-batch-mission-btn"
            onClick={onOpenBatchMission}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 font-medium text-[var(--accent)] transition hover:bg-[var(--accent-soft-hover)]"
          >
            <Terminal className="h-3.5 w-3.5" />
            批量派发
          </button>

          {selectedList.some(isArchived) && (
            <button
              disabled={archiveBusy}
              onClick={() => void onArchiveRestore(selectedList)}
              className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1.5 font-medium text-emerald-700 hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
            >
              <ArchiveRestore className="h-3.5 w-3.5" />
              批量恢复
            </button>
          )}

          {/* Overflow Batch Governance Actions */}
          <div className="relative" data-batch-picker>
            <button
              type="button"
              data-testid="overview-batch-more-btn"
              onClick={() =>
                setBatchPicker((prev) => (prev === "more" ? null : "more"))
              }
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-medium text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
              <span>更多</span>
            </button>
            {batchPicker === "more" && (
              <div className="pm-popover absolute right-0 bottom-full z-40 mb-1.5 w-44 rounded-xl p-1 shadow-xl">
                {onBatchSetStar &&
                  selectedList.some((p) => !starredProjectIds?.has(p.id)) && (
                    <button
                      type="button"
                      data-testid="overview-batch-star-btn"
                      onClick={async () => {
                        setBatchPicker(null);
                        const targets = selectedList.filter(
                          (p) => !starredProjectIds?.has(p.id)
                        );
                        await onBatchSetStar(targets, true);
                        onClearSelectionOnly();
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-amber-700 hover:bg-amber-500/10 dark:text-amber-300"
                    >
                      <Star className="h-3.5 w-3.5 fill-amber-500 text-amber-500" />
                      批量收藏
                    </button>
                  )}
                {onBatchSetStar &&
                  selectedList.some((p) => starredProjectIds?.has(p.id)) && (
                    <button
                      type="button"
                      data-testid="overview-batch-unstar-btn"
                      onClick={async () => {
                        setBatchPicker(null);
                        const targets = selectedList.filter((p) =>
                          starredProjectIds?.has(p.id)
                        );
                        await onBatchSetStar(targets, false);
                        onClearSelectionOnly();
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                    >
                      <Star className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                      批量取消收藏
                    </button>
                  )}
                <button
                  type="button"
                  onClick={async () => {
                    setBatchPicker(null);
                    try {
                      const [added] = await api.batchAddProtectedProjects(
                        selectedList.map((p) => p.path)
                      );
                      onToast(
                        added > 0
                          ? `已将 ${added} 个项目加入防自动清理保护名单`
                          : "所选项目均已在保护名单中",
                        "success"
                      );
                      onStealthChanged();
                      onClearSelectionOnly();
                    } catch (err) {
                      onToast(`加入保护名单失败: ${String(err)}`, "error");
                    }
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                >
                  <ShieldCheck className="h-3.5 w-3.5 text-violet-500" />
                  加入保护名单
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setBatchPicker(null);
                    onOpenBatchPreset();
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                  应用 AI 预设
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setBatchPicker(null);
                    onBatchBgIsolation();
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                >
                  <ShieldCheck className="h-3.5 w-3.5" />
                  批量写 bg:none
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    setBatchPicker(null);
                    try {
                      const rep = await api.syncProjectsToOrca({
                        projectIds: selectedList.map((p) => p.id),
                        syncVisibility: true,
                      });
                      onToast(rep.message, rep.ok ? "success" : "error");
                      onClearSelectionOnly();
                    } catch (err) {
                      onToast(`同步到 Orca 失败: ${String(err)}`, "error");
                    }
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-cyan-700 hover:bg-cyan-500/10 dark:text-cyan-300"
                >
                  <Network className="h-3.5 w-3.5" />
                  同步到 Orca 侧边栏
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setBatchPicker(null);
                    onBatchCodegraph();
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
                >
                  <Network className="h-3.5 w-3.5" />
                  批量初始化 CodeGraph
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
