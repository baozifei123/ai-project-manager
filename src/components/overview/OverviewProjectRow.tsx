import { memo } from "react";
import type { OverviewRowProps } from "./overviewProjectProps";
import { projectTitle, STAGE_META, type Priority, PRIORITY_META, PRIORITY_ORDER, type LifecycleStage, STAGE_ORDER, PROJECT_KIND_META, STATUS_META } from "../../types";
import { getProjectStealthStats } from "../../lib/stealthUtils";
import { matchProjectAlertStatus } from "../../lib/unifiedRadar";
import { preventDoubleClickSelection } from "../../lib/clickVsDoubleClick";
import { GripVertical, Pin, AlertTriangle, Check, Plus, Play, Code2, Terminal, ArchiveRestore, Archive, MoreHorizontal } from "lucide-react";
import { isArchived } from "../../lib/archive";
import { summarizeProjectHealthAlert, tagChipClass, describeProjectActivity, describeProjectTemperature } from "../../lib/overviewUtils";
import { api } from "../../api";
import { lookupT3ActivityForProject } from "../../lib/sessionLinkage";
import { CompactHealthDot, HealthIconStrip, DeliveryCompactIndicator } from "../HealthBadges";
import { InlineSelectPopover } from "../InlineSelectPopover";
import { NextChangeSwitcher } from "../NextChangePopover";

const PRIORITY_SELECT_OPTIONS = PRIORITY_ORDER.map((pr) => ({
  value: pr,
  label: PRIORITY_META[pr].label,
  dotClass: PRIORITY_META[pr].dotClass,
}));

const STAGE_SELECT_OPTIONS = STAGE_ORDER.map((s) => ({
  value: s,
  label: STAGE_META[s].label,
  dotClass: STAGE_META[s].dotClass,
}));

export const OverviewProjectRow = memo(function OverviewProjectRow({
  p, checked, inspected, dragOver, menuOpen,
  engineMenuOpen, stealthOverview, draggingProjectId, crossEngineAlerts, canManualReorder,
  rowGesture, setDraggingProjectId, setDragOverProjectId, handleProjectDrop, setRowMenu,
  setGroupPicker, setContextMenu, batchMode, toggleOne, sortKey,
  visibleCols, claudeEnabled, onStealthChanged, onToast, onOpenProjectInSessions,
  t3Enabled, t3ActivityMap, groupBy, setTagFilter, tagFilter,
  onQuickChangePriority, onQuickChangeStage, compactHealthMode, onCompleteNextChange, onOpenProject,
  onBatchDone, onQuickAddChange, setQuickAddTarget, setQuickAddTitle, setQuickAddPriority,
  onContinueClaude, setClaudeMenu, onOpenEditor, onOpenTerminal, archiveBusy,
  handleArchiveAction,
}: OverviewRowProps) {
  const title = projectTitle(p);
  const pending =
    p.openChangeCount + p.inProgressChangeCount;
  const stealthStats = getProjectStealthStats(
    stealthOverview,
    p.path
  );
  const isStealthHiddenOnly =
    stealthStats.hidden.length > 0 &&
    stealthStats.visible.length === 0;
  const isDragging = draggingProjectId === p.id;
  const isDragOver =
    dragOver &&
    draggingProjectId !== p.id;
  const alertStatus = matchProjectAlertStatus(
    p.path,
    crossEngineAlerts
  );
  return (
    <tr
      key={p.id}
      data-testid={`overview-row-${p.id}`}
      draggable={canManualReorder}
      onDragStart={(e) => {
        rowGesture.cancel();
        if (!canManualReorder) return;
        setDraggingProjectId(p.id);
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", p.id);
      }}
      onDragOver={(e) => {
        if (!canManualReorder || !draggingProjectId) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        if (!dragOver) {
          setDragOverProjectId(p.id);
        }
      }}
      onDragLeave={() => {
        if (dragOver) {
          setDragOverProjectId(null);
        }
      }}
      onDrop={(e) => {
        if (!canManualReorder) return;
        e.preventDefault();
        void handleProjectDrop(p);
      }}
      onDragEnd={() => {
        setDraggingProjectId(null);
        setDragOverProjectId(null);
      }}
      onMouseDown={preventDoubleClickSelection}
      onClick={(e) => rowGesture.handleClick(p.id, e)}
      onDoubleClick={(e) =>
        rowGesture.handleDoubleClick(p.id, e)
      }
      onContextMenu={(e) => {
        rowGesture.cancel();
        e.preventDefault();
        setRowMenu(null);
        setGroupPicker(null);
        const x = Math.min(
          e.clientX,
          window.innerWidth - 210
        );
        const y = Math.min(
          e.clientY,
          window.innerHeight - 400
        );
        setContextMenu({ project: p, x, y });
      }}
      className={`group cursor-pointer transition hover:bg-[var(--surface-subtle)]/55 ${
        alertStatus === "blocked"
          ? "border-l-2 border-l-rose-500"
          : alertStatus === "redline"
          ? "border-l-2 border-l-amber-500"
          : alertStatus === "running"
          ? "border-l-2 border-l-emerald-500"
          : ""
      } ${
        checked
          ? "bg-[var(--accent-soft)]"
          : inspected
          ? "bg-[var(--accent-soft)]/70 ring-1 ring-inset ring-[var(--accent-border)]"
          : ""
      } ${isDragging ? "opacity-45" : ""} ${
        isDragOver
          ? "bg-[var(--accent-soft)] ring-1 ring-inset ring-[var(--accent-border)]"
          : ""
      }`}
    >
      {batchMode && (
        <td
          className="py-2.5 pr-1 pl-2.5 text-center"
          onClick={(e) => e.stopPropagation()}
        >
          <input
            type="checkbox"
            data-testid={`overview-batch-checkbox-${p.id}`}
            checked={checked}
            onChange={() => toggleOne(p.id)}
            className="rounded border-[var(--border-hairline)] accent-[var(--accent-solid)]"
          />
        </td>
      )}

      {/* Project cell */}
      <td className="relative overflow-hidden py-2 pr-2 pl-4">
        {canManualReorder && (
          <span
            data-testid={`overview-drag-${p.id}`}
            onClick={(e) => e.stopPropagation()}
            title={
              sortKey === "manual"
                ? "拖动调整项目顺序"
                : "拖动调整项目顺序（自动切换为手动排序）"
            }
            className={`absolute top-1/2 left-0.5 -translate-y-1/2 cursor-grab text-[var(--text-muted)] transition active:cursor-grabbing ${
              sortKey === "manual"
                ? "opacity-50 group-hover:opacity-100"
                : "opacity-0 group-hover:opacity-55 hover:opacity-100"
            }`}
          >
            <GripVertical className="h-3.5 w-3.5" />
          </span>
        )}
        <div className="flex min-w-0 items-center gap-1.5">
          {!visibleCols.stage && (
            <span
              title={`阶段：${STAGE_META[p.stage].label}`}
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${STAGE_META[p.stage].dotClass}`}
            />
          )}
          {p.isPinned && (
            <span
              title="已置顶（右键可取消置顶）"
              className="inline-flex shrink-0 text-amber-500"
            >
              <Pin className="h-3 w-3 fill-amber-500" />
            </span>
          )}
          <span
            className={`truncate text-[13px] font-medium group-hover:text-[var(--accent)] ${
              isArchived(p)
                ? "text-[var(--text-muted)]"
                : "text-[var(--text-primary)]"
            }`}
            title={p.path}
          >
            {title}
          </span>
          {isArchived(p) && (
            <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0 text-[9.5px] leading-4 font-medium text-amber-700 dark:text-amber-300">
              已归档
            </span>
          )}
          {p.isMissing && (
            <span
              title="目录不可访问，点击进入重定位"
              className="shrink-0 text-rose-500"
            >
              <AlertTriangle className="h-3.5 w-3.5" />
            </span>
          )}
          {!p.isMissing &&
            !visibleCols.health &&
            !visibleCols.delivery &&
            (() => {
              const focusAlert =
                summarizeProjectHealthAlert(
                  p,
                  claudeEnabled
                );
              if (!focusAlert) return null;
              return (
                <span
                  data-testid={`project-focus-alert-dot-${p.id}`}
                  title={focusAlert.summary}
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    focusAlert.severity === "error"
                      ? "bg-rose-500"
                      : "bg-amber-400/90"
                  }`}
                />
              );
            })()}
          {claudeEnabled && stealthStats.unreadCount > 0 && (
            <button
              type="button"
              data-testid={`project-unread-dot-${p.id}`}
              onClick={(e) => {
                e.stopPropagation();
                const target = stealthStats.unreadSessions[0];
                if (target) {
                  api
                    .openClaudeAttachTerminal(
                      target.cwd ?? p.path,
                      target.id,
                      target.sessionId
                    )
                    .then(() => {
                      onStealthChanged();
                      onToast(
                        `已打开刚完成的会话「${target.name || target.id}」`,
                        "success"
                      );
                    })
                    .catch((err) => onToast(String(err), "error"));
                }
              }}
              title={`有 ${stealthStats.unreadCount} 条刚完成未查看：${stealthStats.unreadSessions
                .map((s) => s.name || s.id)
                .join("、")}（点击查看并消红点）`}
              aria-label={`查看 ${stealthStats.unreadCount} 条刚完成的会话`}
              className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full hover:bg-rose-500/15"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-rose-500" />
            </button>
          )}
          {claudeEnabled && stealthStats.liveCount > 0 && (
            <button
              type="button"
              data-testid={`project-live-dot-${p.id}`}
              onClick={(e) => {
                e.stopPropagation();
                onOpenProjectInSessions?.(p, "claude");
              }}
              title={
                stealthStats.workingLiveCount > 0
                  ? `Agent 工作中：${stealthStats.workingLiveCount} 个运行中 / 共 ${stealthStats.liveCount} 个在线会话（点击直达会话中心筛选此项目）`
                  : `Agent 对话中：${stealthStats.liveCount} 个在线会话（点击直达会话中心筛选此项目）`
              }
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/12 px-1.5 py-0 font-mono text-[9.5px] leading-4 font-medium text-emerald-700 transition hover:bg-emerald-500/20 dark:text-emerald-300"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
              {stealthStats.liveCount}
            </button>
          )}
          {t3Enabled && (() => {
            const t3Act = lookupT3ActivityForProject(t3ActivityMap, p.path);
            if (!t3Act || t3Act.activeThreads === 0) return null;
            return (
              <button
                type="button"
                data-testid={`project-t3-dot-${p.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenProjectInSessions?.(p, "t3");
                }}
                title={
                  t3Act.runningThreads > 0
                    ? `T3 Code：${t3Act.runningThreads} 条运行中 / 共 ${t3Act.activeThreads} 条活跃线程（点击直达会话中心筛选此项目）`
                    : `T3 Code：${t3Act.activeThreads} 条活跃线程（点击直达会话中心筛选此项目）`
                }
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--accent-soft)] px-1.5 py-0 font-mono text-[9.5px] leading-4 font-medium text-[var(--accent)] transition hover:bg-[var(--accent-soft-hover)]"
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    t3Act.runningThreads > 0
                      ? "bg-[var(--accent)]"
                      : "bg-[var(--accent)]/60"
                  }`}
                />
                T3·{t3Act.activeThreads}
              </button>
            );
          })()}
        </div>
        {((groupBy !== "custom" && p.groupName) ||
          p.tags.length > 0) && (
          <div className="mt-0.5 flex flex-nowrap items-center gap-1 overflow-hidden">
            {groupBy !== "custom" && p.groupName && (
              <span
                data-testid={`project-group-badge-${p.id}`}
                title={`自定义分组：${p.groupName}（右键可调整分组）`}
                className="max-w-[84px] shrink-0 truncate rounded bg-[var(--surface-subtle)] px-1.5 py-0 text-[9.5px] leading-[15px] text-[var(--text-muted)]"
              >
                {p.groupName}
              </span>
            )}
            {p.tags.slice(0, 2).map((t) => (
              <button
                key={t}
                type="button"
                data-testid={`project-tag-${p.id}-${t}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setTagFilter((cur) =>
                    cur === t ? null : t
                  );
                }}
                title={`点击按标签 #${t} 筛选`}
                className={`max-w-[76px] shrink-0 truncate rounded-full border px-1.5 py-0 text-[9.5px] leading-[15px] font-medium transition hover:brightness-95 ${tagChipClass(t)} ${
                  tagFilter === t
                    ? "ring-1 ring-[var(--accent)]"
                    : ""
                }`}
              >
                #{t}
              </button>
            ))}
            {p.tags.length > 2 && (
              <span
                title={p.tags
                  .slice(2)
                  .map((t) => `#${t}`)
                  .join(" ")}
                className="shrink-0 font-mono text-[9.5px] text-[var(--text-muted)]"
              >
                +{p.tags.length - 2}
              </span>
            )}
          </div>
        )}
      </td>

      {/* Priority Badge Popover */}
      {visibleCols.priority && (
        <td
          className="overflow-hidden px-1 py-2.5 text-center"
          onClick={(e) => e.stopPropagation()}
        >
          <InlineSelectPopover<Priority>
            testId={`priority-select-${p.id}`}
            ariaLabel={`${title} 优先级`}
            title="点击切换项目优先级（高 / 中 / 低）"
            value={p.priority}
            options={PRIORITY_SELECT_OPTIONS}
            onChange={(next) => onQuickChangePriority(p.id, next)}
            align="center"
            menuWidth={96}
            triggerClassName={`inline-flex cursor-pointer items-center justify-center gap-1 rounded-md border px-2 py-0.5 text-[10.5px] font-semibold transition hover:brightness-95 focus:outline-none ${PRIORITY_META[p.priority].badgeClass}`}
          />
        </td>
      )}

      {/* Stage */}
      {visibleCols.stage && (
        <td
          className="overflow-hidden px-1.5 py-2.5"
          onClick={(e) => e.stopPropagation()}
        >
          <InlineSelectPopover<LifecycleStage>
            ariaLabel={`${title} 阶段`}
            title="点击切换项目阶段"
            value={p.stage}
            options={STAGE_SELECT_OPTIONS}
            onChange={(next) => onQuickChangeStage(p.id, next)}
            align="left"
            menuWidth={112}
            showChevron
            triggerClassName="group/select inline-flex w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 text-xs text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] focus:outline-none"
          />
        </td>
      )}

      {/* Health */}
      {visibleCols.health && (
        <td className="overflow-hidden px-1.5 py-2.5">
          {compactHealthMode ? (
            <CompactHealthDot
              project={p}
              sessionInfo={
                claudeEnabled
                  ? {
                      liveCount: stealthStats.liveCount,
                      hiddenCount: stealthStats.hidden.length,
                      unreadCount: stealthStats.unreadCount,
                      isProtected: stealthStats.isProtected,
                    }
                  : null
              }
            />
          ) : p.isMissing ? (
            <span className="text-xs text-[var(--text-muted)]/50">
              —
            </span>
          ) : p.projectKind === "general" ? (
            <span
              title="普通项目：不参与 Git / CodeGraph / 交付检查"
              className={`inline-flex rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${PROJECT_KIND_META.general.badgeClass}`}
            >
              {PROJECT_KIND_META.general.label}
            </span>
          ) : (
            <HealthIconStrip
              health={p.health}
              showBgIsolation={claudeEnabled}
            />
          )}
        </td>
      )}

      {/* Delivery */}
      {!compactHealthMode && visibleCols.delivery && (
        <td className="overflow-hidden px-1.5 py-2.5">
          {p.projectKind === "general" ? (
            <span className="text-xs text-[var(--text-muted)]/50">
              —
            </span>
          ) : (
            <DeliveryCompactIndicator project={p} />
          )}
        </td>
      )}

      {/* Next step */}
      {visibleCols.focus && (
        <td className="overflow-hidden px-2 py-2.5">
          {p.nextChange ? (
            <div
              className="flex items-center gap-1.5"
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
                  data-testid={`quick-complete-next-${p.id}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onCompleteNextChange(p);
                  }}
                  title="勾选完成此下一步（5 秒内可撤销）"
                  className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border border-[var(--border-hairline)] text-transparent transition-colors hover:border-emerald-500 hover:bg-emerald-500/15 hover:text-emerald-600 dark:hover:text-emerald-400"
                >
                  <Check className="h-2.5 w-2.5" />
                </button>
              ) : (
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${PRIORITY_META[p.nextChange.priority].dotClass}`}
                />
              )}
              <span className="block min-w-0 flex-1 truncate text-xs text-[var(--text-secondary)]">
                {p.nextChange.title}
              </span>
              <NextChangeSwitcher
                project={p}
                pendingCount={pending}
                onOpenProject={onOpenProject}
                onDataChanged={() => onBatchDone(true)}
                onToast={onToast}
              />
              {onQuickAddChange && (
                <button
                  type="button"
                  data-testid={`quick-add-change-trigger-${p.id}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setQuickAddTarget(p);
                    setQuickAddTitle("");
                    setQuickAddPriority("medium");
                  }}
                  title="快速新增一条待改项"
                  className="shrink-0 rounded p-0.5 text-[var(--text-muted)] opacity-0 transition-opacity group-hover:opacity-100 hover:bg-[var(--surface-subtle)] hover:text-[var(--accent)]"
                >
                  <Plus className="h-3 w-3" />
                </button>
              )}
            </div>
          ) : (
            <div className="flex items-center gap-1.5">
              <span className="text-xs text-[var(--text-muted)]/40">
                —
              </span>
              {onQuickAddChange && (
                <button
                  type="button"
                  data-testid={`quick-add-change-trigger-${p.id}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setQuickAddTarget(p);
                    setQuickAddTitle("");
                    setQuickAddPriority("medium");
                  }}
                  title="快速记一条待改项"
                  className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] opacity-0 transition-opacity group-hover:opacity-100 hover:bg-[var(--surface-subtle)] hover:text-[var(--accent)]"
                >
                  <Plus className="h-2.5 w-2.5" />
                  记待改
                </button>
              )}
            </div>
          )}
        </td>
      )}

      {/* Last Active + Unified Temperature Dot (Zero extra columns) */}
      {visibleCols.active && (() => {
        const activity = describeProjectActivity(
          p,
          stealthOverview,
          t3ActivityMap
        );
        const temp = describeProjectTemperature(
          p,
          stealthOverview,
          Math.floor(Date.now() / 1000),
          t3ActivityMap
        );
        const hasActivity =
          activity.liveState !== "idle" ||
          activity.activeTs > 0;
        const tooltip = [
          `温冷状态：${temp.label}（${temp.hint}）`,
          ...activity.tooltipLines,
        ].join("\n");
        return (
          <td className="overflow-hidden px-1.5 py-2.5">
            <span
              title={tooltip}
              className={`inline-flex max-w-full items-center gap-1.5 font-mono text-[11px] ${
                activity.liveState !== "idle"
                  ? "font-medium text-emerald-600 dark:text-emerald-400"
                  : "text-[var(--text-muted)]"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  activity.liveState !== "idle"
                    ? "animate-pulse bg-emerald-500"
                    : ""
                }`}
                style={
                  activity.liveState === "idle"
                    ? { backgroundColor: temp.dotColor }
                    : undefined
                }
              />
              <span className="truncate">
                {hasActivity ? activity.label : "未动过"}
              </span>
            </span>
          </td>
        );
      })()}

      {/* Pending Changes */}
      {visibleCols.changes && (
        <td className="px-1.5 py-2.5 text-center">
          {pending > 0 ? (
            <span
              className={`inline-flex rounded-full px-1.5 py-0.5 font-mono text-[11px] font-medium ${
                p.highPriorityCount > 0
                  ? "bg-rose-500/15 text-rose-600 dark:text-rose-300"
                  : "bg-[var(--accent-soft)] text-[var(--accent)]"
              }`}
              title={`待处理 ${p.openChangeCount} · 进行中 ${p.inProgressChangeCount} · 高优 ${p.highPriorityCount}`}
            >
              {pending}
            </span>
          ) : (
            <span className="font-mono text-[11px] text-[var(--text-muted)]/35">
              —
            </span>
          )}
        </td>
      )}

      {/* Sticky Compact Quick Actions + More Menu */}
      <td
        className="sticky right-0 z-10 border-l border-[var(--border-hairline)]/45 whitespace-nowrap bg-[var(--surface-panel)] py-2.5 pr-2 pl-1.5 text-right transition-colors group-hover:bg-[var(--surface-subtle)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div
          data-row-action-menu
          className={`inline-flex items-center justify-end gap-0.5 transition-opacity duration-150 ${
            inspected ||
            menuOpen ||
            engineMenuOpen
              ? "opacity-100"
              : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"
          }`}
        >
          {!p.isMissing && (
            <>
              {onContinueClaude && (
                <button
                  type="button"
                  data-testid={`quick-continue-claude-${p.id}`}
                  onClick={(e) => {
                    if (engineMenuOpen) {
                      setClaudeMenu(null);
                      return;
                    }
                    setRowMenu(null);
                    const rect =
                      e.currentTarget.getBoundingClientRect();
                    const openUp =
                      window.innerHeight - rect.bottom < 250;
                    setClaudeMenu({
                      project: p,
                      top: openUp
                        ? rect.top - 4
                        : rect.bottom + 4,
                      left: Math.min(
                        window.innerWidth - 244,
                        Math.max(8, rect.right - 236)
                      ),
                      openUp,
                    });
                  }}
                  title="多引擎快捷续聊（默认引擎直达 / 活跃会话 / 切换引擎）"
                  className={`shrink-0 rounded-md p-1 transition hover:bg-emerald-500/12 hover:text-emerald-600 dark:hover:text-emerald-400 ${
                    menuOpen ||
                    engineMenuOpen
                      ? "text-emerald-600 opacity-100"
                      : "text-[var(--text-muted)] opacity-55 group-hover:opacity-100"
                  }`}
                >
                  <Play className="h-3.5 w-3.5" />
                </button>
              )}
              <button
                type="button"
                onClick={() => onOpenEditor(p.path)}
                title="打开编辑器"
                className={`shrink-0 rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--surface-panel)] hover:text-[var(--accent)] ${
                  menuOpen
                    ? "opacity-100"
                    : "opacity-50 group-hover:opacity-100"
                }`}
              >
                <Code2 className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => onOpenTerminal(p.path)}
                title="打开终端"
                className={`shrink-0 rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--surface-panel)] hover:text-[var(--text-primary)] ${
                  menuOpen
                    ? "opacity-100"
                    : "opacity-50 group-hover:opacity-100"
                }`}
              >
                <Terminal className="h-3.5 w-3.5" />
              </button>
            </>
          )}
          {isArchived(p) ? (
            <button
              type="button"
              data-testid={`quick-restore-project-${p.id}`}
              disabled={archiveBusy}
              onClick={() =>
                void handleArchiveAction([p], false)
              }
              title="取消归档（还原上次随项目归档的会话）"
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-1.5 py-0.5 text-[10.5px] font-medium text-emerald-700 transition hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
            >
              <ArchiveRestore className="h-3 w-3" />
              恢复
            </button>
          ) : (
            <button
              type="button"
              data-testid={`quick-archive-project-${p.id}`}
              disabled={archiveBusy || stealthStats.isProtected}
              onClick={() =>
                void handleArchiveAction([p], true)
              }
              title={
                stealthStats.isProtected
                  ? "项目已受保护，请先取消保护后再归档"
                  : "一键归档项目并连带归档四引擎非运行中会话（可撤销）"
              }
              className={`shrink-0 rounded-md p-1 text-[var(--text-muted)] transition hover:bg-amber-500/12 hover:text-amber-600 disabled:opacity-50 dark:hover:text-amber-300 ${
                menuOpen
                  ? "opacity-100"
                  : "opacity-55 group-hover:opacity-100"
              }`}
            >
              <Archive className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            data-testid={`row-more-btn-${p.id}`}
            onClick={(e) => {
              if (menuOpen) {
                setRowMenu(null);
                return;
              }
              setContextMenu(null);
              setGroupPicker(null);
              const rect =
                e.currentTarget.getBoundingClientRect();
              const menuWidth = 188;
              const estHeight = 320;
              const openUp =
                rect.bottom + estHeight >
                  window.innerHeight && rect.top > 200;
              const left = Math.max(
                8,
                Math.min(
                  rect.right - menuWidth,
                  window.innerWidth - menuWidth - 8
                )
              );
              const top = openUp
                ? Math.max(8, rect.top - 6)
                : Math.min(
                    rect.bottom + 6,
                    window.innerHeight - 24
                  );
              setRowMenu({
                projectId: p.id,
                top,
                left,
                openUp,
              });
            }}
            title="更多操作"
            className={`shrink-0 rounded-md p-1 transition ${
              menuOpen || isStealthHiddenOnly
                ? "bg-[var(--surface-subtle)] text-[var(--text-primary)] opacity-100"
                : "text-[var(--text-muted)] opacity-60 group-hover:opacity-100 hover:bg-[var(--surface-panel)] hover:text-[var(--text-primary)]"
            }`}
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </button>
        </div>
      </td>
    </tr>
  );
});
