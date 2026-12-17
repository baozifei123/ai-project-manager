import {
  AlertTriangle,
  Check,
  Code2,
  Edit3,
  EyeOff,
  Pin,
  Plus,
  Terminal,
  X,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { useContextMenu } from "./ContextMenu";
import { ProjectContextMenu } from "./ProjectContextMenu";
import {
  preventDoubleClickSelection,
  useClickVsDoubleClick,
} from "../lib/clickVsDoubleClick";
import {
  buildKanbanLanes,
  type KanbanLane,
  type KanbanLaneMode,
} from "../lib/overviewUtils";
import { lookupT3ActivityForProject } from "../lib/sessionLinkage";
import { getProjectStealthStats } from "../lib/stealthUtils";
import {
  PRIORITY_META,
  PRIORITY_ORDER,
  PROJECT_KIND_META,
  STATUS_META,
  projectTitle,
  type AgentStealthOverview,
  type LifecycleStage,
  type Priority,
  type ProjectKind,
  type ProjectView,
  type T3ProjectActivitySummary,
} from "../types";
import {
  DeliveryCompactIndicator,
  HealthIconStrip,
  StageBadge,
} from "./HealthBadges";

export function OverviewKanbanView({
  projects,
  laneMode,
  showArchivedLane,
  onToggleShowArchived,
  stealthOverview,
  t3ActivityMap,
  onRestoreProjectSessions,
  inspectedProjectId = null,
  onOpenProject,
  onDeepOpenProject,
  onTogglePin,
  onQuickChangeStage,
  onQuickChangePriority,
  onQuickChangeGroup,
  onQuickChangeKind,
  onRenameGroup,
  onCompleteNextChange,
  onOpenEditor,
  onOpenTerminal,
}: {
  projects: ProjectView[];
  laneMode: KanbanLaneMode;
  showArchivedLane: boolean;
  onToggleShowArchived: (next: boolean) => void;
  stealthOverview: AgentStealthOverview | null;
  t3ActivityMap?: Record<string, T3ProjectActivitySummary>;
  onRestoreProjectSessions?: (projectId: string) => void;
  inspectedProjectId?: string | null;
  onOpenProject: (id: string) => void;
  onDeepOpenProject?: (id: string) => void;
  onTogglePin: (p: ProjectView) => void;
  onQuickChangeStage: (id: string, stage: LifecycleStage) => void;
  onQuickChangePriority: (id: string, priority: Priority) => void;
  onQuickChangeGroup: (id: string, groupName: string | null) => void;
  onQuickChangeKind: (id: string, kind: ProjectKind) => void;
  onRenameGroup: (oldName: string, newName: string) => void;
  onCompleteNextChange?: (p: ProjectView) => void;
  onOpenEditor: (path: string) => void;
  onOpenTerminal: (path: string) => void;
}) {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverLaneId, setDragOverLaneId] = useState<string | null>(null);
  const [extraCustomGroups, setExtraCustomGroups] = useState<string[]>([]);
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [newGroupDraft, setNewGroupDraft] = useState("");
  const [renamingGroup, setRenamingGroup] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const didDragRef = useRef(false);
  const ctxMenu = useContextMenu<ProjectView>();
  const cardGesture = useClickVsDoubleClick<string>(
    (id) => onOpenProject(id),
    (id) => (onDeepOpenProject ?? onOpenProject)(id)
  );

  const allGroupNames = useMemo(
    () =>
      Array.from(
        new Set(
          projects
            .map((p) => p.groupName?.trim())
            .filter((g): g is string => Boolean(g))
        )
      ).sort(),
    [projects]
  );

  const projectMap = useMemo(
    () => new Map(projects.map((p) => [p.id, p])),
    [projects]
  );

  const lanes = useMemo(
    () =>
      buildKanbanLanes(projects, laneMode, {
        showArchived: showArchivedLane,
        extraCustomGroups,
      }),
    [projects, laneMode, showArchivedLane, extraCustomGroups]
  );

  const currentLaneIdOf = (p: ProjectView): string => {
    switch (laneMode) {
      case "stage":
        return `stage:${p.stage}`;
      case "priority":
        return `priority:${p.priority}`;
      case "kind":
        return `kind:${p.projectKind ?? "dev"}`;
      case "custom": {
        const g = p.groupName?.trim() ?? "";
        return g ? `custom:${g}` : "custom:__ungrouped__";
      }
    }
  };

  const handleDropToLane = (lane: KanbanLane, e: React.DragEvent) => {
    e.preventDefault();
    const pid = e.dataTransfer.getData("text/plain") || draggingId;
    setDragOverLaneId(null);
    setDraggingId(null);
    if (!pid) return;
    const proj = projectMap.get(pid);
    if (!proj) return;
    if (currentLaneIdOf(proj) === lane.id) return;

    switch (laneMode) {
      case "stage":
        onQuickChangeStage(proj.id, lane.targetValue as LifecycleStage);
        break;
      case "priority":
        onQuickChangePriority(proj.id, lane.targetValue as Priority);
        break;
      case "kind":
        onQuickChangeKind(proj.id, lane.targetValue as ProjectKind);
        break;
      case "custom":
        onQuickChangeGroup(proj.id, lane.targetValue || null);
        break;
    }
  };

  const commitNewGroupLane = () => {
    const clean = newGroupDraft.trim();
    setCreatingGroup(false);
    setNewGroupDraft("");
    if (!clean) return;
    setExtraCustomGroups((prev) =>
      prev.includes(clean) ? prev : [...prev, clean]
    );
  };

  const commitRenameLane = (oldName: string) => {
    const clean = renameDraft.trim();
    setRenamingGroup(null);
    if (clean === oldName) return;
    setExtraCustomGroups((prev) => {
      const filtered = prev.filter((g) => g !== oldName);
      if (clean && !filtered.includes(clean)) filtered.push(clean);
      return filtered;
    });
    const hasMembers = projects.some(
      (p) => (p.groupName?.trim() ?? "") === oldName
    );
    if (hasMembers) {
      onRenameGroup(oldName, clean);
    }
  };

  const removeCustomLane = (name: string) => {
    setExtraCustomGroups((prev) => prev.filter((g) => g !== name));
    const hasMembers = projects.some(
      (p) => (p.groupName?.trim() ?? "") === name
    );
    if (hasMembers) {
      onRenameGroup(name, "");
    }
  };

  return (
    <div
      data-testid="overview-kanban"
      className="flex h-full flex-col overflow-hidden"
    >
      {/* Subtle Kanban Sub-bar */}
      <div className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-2 text-xs text-[var(--text-muted)]">
        <span>拖动项目卡片跨列即可快速更新状态</span>
        <div className="flex items-center gap-3">
          {laneMode === "stage" && (
            <label className="inline-flex cursor-pointer items-center gap-1.5 select-none hover:text-[var(--text-primary)]">
              <input
                data-testid="kanban-show-archived"
                type="checkbox"
                checked={showArchivedLane}
                onChange={(e) => onToggleShowArchived(e.target.checked)}
                className="rounded border-[var(--border-hairline)] accent-[var(--accent-solid)]"
              />
              <span>显示「已归档」列</span>
            </label>
          )}
        </div>
      </div>

      {/* Horizontal Lanes */}
      <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto pb-2">
        {lanes.map((lane) => {
          const draggingProj = draggingId ? projectMap.get(draggingId) : null;
          const isValidDropTarget =
            Boolean(draggingProj) &&
            currentLaneIdOf(draggingProj!) !== lane.id;
          const isOver = dragOverLaneId === lane.id && isValidDropTarget;
          const lanePending = lane.items.reduce(
            (sum, item) =>
              sum + item.openChangeCount + item.inProgressChangeCount,
            0
          );
          const isRenaming =
            lane.isCustomGroup && renamingGroup === lane.label;

          return (
            <div
              key={lane.id}
              data-testid={`kanban-lane-${lane.id}`}
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                if (dragOverLaneId !== lane.id) {
                  setDragOverLaneId(lane.id);
                }
              }}
              onDragLeave={(e) => {
                if (
                  !e.currentTarget.contains(e.relatedTarget as Node | null) &&
                  dragOverLaneId === lane.id
                ) {
                  setDragOverLaneId(null);
                }
              }}
              onDrop={(e) => handleDropToLane(lane, e)}
              className={`flex h-full w-[264px] shrink-0 flex-col rounded-xl border transition ${
                isOver
                  ? "border-[var(--accent-border)] bg-[var(--accent-soft)] ring-1 ring-[var(--accent-border)]"
                  : "border-[var(--border-hairline)] bg-[var(--surface-subtle)]/40"
              }`}
            >
              {/* Lane Header */}
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-hairline)]/80 px-3 py-2.5">
                <div className="flex min-w-0 items-center gap-1.5">
                  {lane.dotClass && (
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${lane.dotClass}`}
                    />
                  )}
                  {isRenaming ? (
                    <input
                      autoFocus
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onBlur={() => commitRenameLane(lane.label)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") commitRenameLane(lane.label);
                        if (e.key === "Escape") setRenamingGroup(null);
                      }}
                      className="w-32 rounded border border-[var(--accent)] bg-[var(--surface-panel)] px-1.5 py-0.5 text-xs font-semibold text-[var(--text-primary)] focus:outline-none"
                    />
                  ) : (
                    <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                      {lane.label}
                    </span>
                  )}
                  <span className="rounded-full bg-[var(--surface-panel)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                    {lane.items.length}
                  </span>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  {lanePending > 0 && (
                    <span className="font-mono text-[10px] text-[var(--text-muted)]">
                      待改 {lanePending}
                    </span>
                  )}
                  {lane.isCustomGroup && !isRenaming && (
                    <>
                      <button
                        onClick={() => {
                          setRenamingGroup(lane.label);
                          setRenameDraft(lane.label);
                        }}
                        title="重命名分组"
                        className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-panel)] hover:text-[var(--text-primary)]"
                      >
                        <Edit3 className="h-3 w-3" />
                      </button>
                      <button
                        onClick={() => removeCustomLane(lane.label)}
                        title="解散分组"
                        className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </>
                  )}
                </div>
              </div>

              {/* Lane Cards */}
              <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2.5">
                {isOver && (
                  <div className="rounded-lg border border-dashed border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1.5 text-center text-[11px] font-medium text-[var(--accent)]">
                    松手移入「{lane.label}」
                  </div>
                )}

                {lane.items.length === 0 ? (
                  <div className="flex h-24 items-center justify-center rounded-lg border border-dashed border-[var(--border-hairline)]/80 px-3 text-center text-[11px] text-[var(--text-muted)]/70">
                    {isOver ? "松手放置于此" : "暂无项目，可拖入卡片"}
                  </div>
                ) : (
                  lane.items.map((p) => {
                    const title = projectTitle(p);
                    const pending =
                      p.openChangeCount + p.inProgressChangeCount;
                    const stealthStats = getProjectStealthStats(
                      stealthOverview,
                      p.path
                    );
                    const isDragging = draggingId === p.id;
                    const showStageTag = laneMode !== "stage";
                    const showGroupTag =
                      laneMode !== "custom" && Boolean(p.groupName);
                    return (
                      <div
                        key={p.id}
                        data-testid={`kanban-card-${p.id}`}
                        draggable
                        onDragStart={(e) => {
                          cardGesture.cancel();
                          didDragRef.current = true;
                          setDraggingId(p.id);
                          e.dataTransfer.setData("text/plain", p.id);
                          e.dataTransfer.effectAllowed = "move";
                        }}
                        onDragEnd={() => {
                          setDraggingId(null);
                          setDragOverLaneId(null);
                          window.setTimeout(() => {
                            didDragRef.current = false;
                          }, 50);
                        }}
                        onMouseDown={preventDoubleClickSelection}
                        onClick={(e) => {
                          if (didDragRef.current) return;
                          cardGesture.handleClick(p.id, e);
                        }}
                        onDoubleClick={(e) => {
                          if (didDragRef.current) return;
                          cardGesture.handleDoubleClick(p.id, e);
                        }}
                        onContextMenu={(e) => {
                          cardGesture.cancel();
                          ctxMenu.open(e, p);
                        }}
                        className={`pm-card pm-card-interactive group cursor-grab rounded-xl border p-3 active:cursor-grabbing ${
                          isDragging
                            ? "border-[var(--accent)] opacity-45"
                            : inspectedProjectId === p.id
                            ? "border-[var(--accent)] bg-[var(--accent-soft)]/55 ring-1 ring-[var(--accent-border)]"
                            : "border-[var(--border-hairline)]"
                        }`}
                      >
                        {/* Row 1: Pin + Priority + Title + Agent dot */}
                        <div className="flex items-center gap-1.5">
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              onTogglePin(p);
                            }}
                            title={p.isPinned ? "取消置顶" : "置顶项目"}
                            className={`shrink-0 rounded p-0.5 transition ${
                              p.isPinned
                                ? "text-amber-500"
                                : "text-[var(--text-muted)]/35 opacity-0 group-hover:opacity-100 hover:text-amber-500"
                            }`}
                          >
                            <Pin
                              className={`h-3 w-3 ${
                                p.isPinned ? "fill-amber-500" : ""
                              }`}
                            />
                          </button>
                          <select
                            value={p.priority}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => {
                              e.stopPropagation();
                              onQuickChangePriority(
                                p.id,
                                e.target.value as Priority
                              );
                            }}
                            title="选择项目优先级"
                            className={`shrink-0 cursor-pointer rounded-md border px-1 py-0.5 text-[10px] font-semibold focus:outline-none ${PRIORITY_META[p.priority].badgeClass}`}
                          >
                            {PRIORITY_ORDER.map((pr) => (
                              <option
                                key={pr}
                                value={pr}
                                className="bg-[var(--surface-panel)] text-[var(--text-primary)]"
                              >
                                {PRIORITY_META[pr].label}
                              </option>
                            ))}
                          </select>
                          <span
                            className="min-w-0 flex-1 truncate text-[13px] font-semibold text-[var(--text-primary)] group-hover:text-[var(--accent)]"
                            title={p.path}
                          >
                            {title}
                          </span>
                          {p.isMissing && (
                            <AlertTriangle
                              className="h-3.5 w-3.5 shrink-0 text-rose-500"
                              aria-label="目录不可访问"
                            />
                          )}
                          {stealthStats.hidden.length > 0 ? (
                            <span
                              title={`${stealthStats.hidden.length} 条会话隐身中`}
                              className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-violet-500/12 px-1.5 py-0.5 font-mono text-[10px] font-medium text-violet-700 dark:text-violet-300"
                            >
                              <EyeOff className="h-2.5 w-2.5" />
                              {stealthStats.hidden.length}
                            </span>
                          ) : stealthStats.liveCount > 0 ? (
                            <span
                              title={`${stealthStats.liveCount} 个活跃进程`}
                              className={`h-2 w-2 shrink-0 rounded-full ${
                                stealthStats.workingLiveCount > 0
                                  ? "bg-emerald-500"
                                  : "bg-[var(--accent-solid)]"
                              }`}
                            />
                          ) : null}
                        </div>

                        {/* Row 2: Derived Next Step (or quiet goal fallback) */}
                        <div className="mt-2 min-h-[1.75rem] text-xs leading-snug text-[var(--text-secondary)]">
                          {p.nextChange ? (
                            <div
                              className="flex items-start gap-1.5"
                              title={[
                                `${PRIORITY_META[p.nextChange.priority].label}优先级 · ${STATUS_META[p.nextChange.status].label}`,
                                p.currentFocus
                                  ? `项目目标：${p.currentFocus}`
                                  : null,
                              ]
                                .filter(Boolean)
                                .join("\n")}
                            >
                              {onCompleteNextChange ? (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onCompleteNextChange(p);
                                  }}
                                  title="一键完成此下一步（5 秒内可撤销）"
                                  className="mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border border-[var(--border-hairline)] text-transparent transition-colors hover:border-emerald-500 hover:bg-emerald-500/15 hover:text-emerald-600 dark:hover:text-emerald-400"
                                >
                                  <Check className="h-2.5 w-2.5" strokeWidth={2.75} />
                                </button>
                              ) : (
                                <span
                                  className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${PRIORITY_META[p.nextChange.priority].dotClass}`}
                                />
                              )}
                              <span className="line-clamp-2">
                                {p.nextChange.title}
                              </span>
                            </div>
                          ) : p.currentFocus ? (
                            <p className="line-clamp-2 text-[11px] text-[var(--text-muted)]">
                              目标：{p.currentFocus}
                            </p>
                          ) : (
                            <span className="text-[11px] text-[var(--text-muted)]/55">
                              暂无待改项
                            </span>
                          )}
                        </div>

                        {/* Optional compact tags row when stage/group badge is relevant */}
                        {(showStageTag || showGroupTag) && (
                          <div className="mt-2 flex flex-wrap items-center gap-1.5">
                            {showStageTag && (
                              <span className="shrink-0 whitespace-nowrap">
                                <StageBadge stage={p.stage} />
                              </span>
                            )}
                            {showGroupTag && p.groupName && (
                              <span className="max-w-[120px] shrink-0 truncate whitespace-nowrap rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                                {p.groupName}
                              </span>
                            )}
                          </div>
                        )}

                        {/* Row 3: Kind/Health + Delivery + Pending (hover actions float cleanly on right) */}
                        <div className="relative mt-2.5 flex items-center justify-between gap-2 border-t border-[var(--border-hairline)]/65 pt-2">
                          <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
                            {p.projectKind === "general" ? (
                              <span
                                className={`inline-flex shrink-0 whitespace-nowrap rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${PROJECT_KIND_META.general.badgeClass}`}
                              >
                                {PROJECT_KIND_META.general.label}
                              </span>
                            ) : !p.isMissing ? (
                              <>
                                <HealthIconStrip health={p.health} />
                                <DeliveryCompactIndicator project={p} />
                              </>
                            ) : null}
                          </div>

                          <div
                            className="flex shrink-0 items-center gap-1"
                            onClick={(e) => e.stopPropagation()}
                          >
                            {pending > 0 && (
                              <span
                                className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                                  p.highPriorityCount > 0
                                    ? "bg-rose-500/15 text-rose-600 dark:text-rose-300"
                                    : "bg-[var(--accent-soft)] text-[var(--accent)]"
                                }`}
                                title={`待改 ${pending} 项`}
                              >
                                {pending}
                              </span>
                            )}
                          </div>

                          {!p.isMissing && (
                            <div
                              onClick={(e) => e.stopPropagation()}
                              className="pointer-events-none absolute right-0 bottom-0 flex items-center gap-0.5 rounded-md bg-[var(--surface-panel)] pl-1 opacity-0 shadow-xs transition group-hover:pointer-events-auto group-hover:opacity-100"
                            >
                              <button
                                onClick={() => onOpenEditor(p.path)}
                                title="打开编辑器"
                                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--accent)]"
                              >
                                <Code2 className="h-3.5 w-3.5" />
                              </button>
                              <button
                                onClick={() => onOpenTerminal(p.path)}
                                title="打开终端"
                                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                              >
                                <Terminal className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          );
        })}

        {/* Add Custom Group Lane Slot */}
        {laneMode === "custom" && (
          <div className="flex h-fit w-[240px] shrink-0 flex-col rounded-xl border border-dashed border-[var(--border-hairline)] bg-[var(--surface-subtle)]/25 p-3">
            {creatingGroup ? (
              <div className="space-y-2">
                <input
                  autoFocus
                  data-testid="kanban-new-group-input"
                  value={newGroupDraft}
                  onChange={(e) => setNewGroupDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") commitNewGroupLane();
                    if (e.key === "Escape") {
                      setCreatingGroup(false);
                      setNewGroupDraft("");
                    }
                  }}
                  placeholder="输入分组名，回车新建..."
                  className="w-full rounded-lg border border-[var(--accent)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:outline-none"
                />
                <div className="flex items-center justify-end gap-1.5">
                  <button
                    onClick={() => {
                      setCreatingGroup(false);
                      setNewGroupDraft("");
                    }}
                    className="rounded-md px-2 py-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    取消
                  </button>
                  <button
                    onClick={commitNewGroupLane}
                    className="rounded-md bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)]"
                  >
                    创建列
                  </button>
                </div>
              </div>
            ) : (
              <button
                data-testid="kanban-add-group-btn"
                onClick={() => setCreatingGroup(true)}
                className="flex items-center justify-center gap-1.5 py-2 text-xs font-medium text-[var(--text-muted)] transition hover:text-[var(--accent)]"
              >
                <Plus className="h-3.5 w-3.5" />
                新建分组列
              </button>
            )}
          </div>
        )}
      </div>

      {ctxMenu.state && (
        <ProjectContextMenu
          project={ctxMenu.state.data}
          x={ctxMenu.state.x}
          y={ctxMenu.state.y}
          allGroupNames={allGroupNames}
          hasRestorableSessions={
            getProjectStealthStats(stealthOverview, ctxMenu.state.data.path)
              .hidden.length > 0 ||
            Boolean(
              lookupT3ActivityForProject(
                t3ActivityMap,
                ctxMenu.state.data.path
              )?.isArchived
            )
          }
          onRestoreProjectSessions={onRestoreProjectSessions}
          onClose={ctxMenu.close}
          onOpenProject={onOpenProject}
          onTogglePin={onTogglePin}
          onQuickChangeStage={onQuickChangeStage}
          onQuickChangePriority={onQuickChangePriority}
          onQuickChangeGroup={onQuickChangeGroup}
          onOpenEditor={onOpenEditor}
          onOpenTerminal={onOpenTerminal}
        />
      )}
    </div>
  );
}
