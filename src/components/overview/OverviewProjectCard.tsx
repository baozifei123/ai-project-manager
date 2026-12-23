import { memo } from "react";
import type { OverviewProjectProps } from "./overviewProjectProps";
import { projectTitle, type Priority, PRIORITY_META, PRIORITY_ORDER, PROJECT_KIND_META, STATUS_META } from "../../types";
import { getProjectStealthStats } from "../../lib/stealthUtils";
import { matchProjectAlertStatus } from "../../lib/unifiedRadar";
import { preventDoubleClickSelection } from "../../lib/clickVsDoubleClick";
import { GripVertical, ShieldCheck, EyeOff, AlertTriangle, Check, Code2, Terminal, ArchiveRestore, Archive, Trash2 } from "lucide-react";
import { isArchived } from "../../lib/archive";
import { StageBadge, CompactHealthDot, HealthIconStrip, DeliveryCompactIndicator } from "../HealthBadges";
import { lookupT3ActivityForProject } from "../../lib/sessionLinkage";
import { tagChipClass, describeProjectActivity, describeProjectTemperature } from "../../lib/overviewUtils";
import { InlineSelectPopover } from "../InlineSelectPopover";
import { NextChangeSwitcher } from "../NextChangePopover";

const CARD_PRIORITY_OPTIONS = PRIORITY_ORDER.map((pr) => ({
  value: pr,
  label: PRIORITY_META[pr].label,
  dotClass: PRIORITY_META[pr].dotClass,
}));

export const OverviewProjectCard = memo(function OverviewProjectCard({
  p, checked, inspected, dragOver, stealthOverview,
  draggingProjectId, crossEngineAlerts, canManualReorder, rowGesture, setDraggingProjectId,
  setDragOverProjectId, handleProjectDrop, setContextMenu, batchMode, toggleOne,
  sortKey, onQuickChangePriority, groupBy, t3Enabled, t3ActivityMap,
  setTagFilter, tagFilter, compactHealthMode, claudeEnabled, onCompleteNextChange,
  onOpenProject, onBatchDone, onToast, onOpenEditor, onOpenTerminal,
  archiveBusy, handleArchiveAction, onRemoveProject,
}: OverviewProjectProps) {
  const title = projectTitle(p);
  const pending =
    p.openChangeCount + p.inProgressChangeCount;
  const stealthStats = getProjectStealthStats(
    stealthOverview,
    p.path
  );
  const isDragging = draggingProjectId === p.id;
  const isDragOver =
    dragOver &&
    draggingProjectId !== p.id;
  const alertStatus = matchProjectAlertStatus(
    p.path,
    crossEngineAlerts
  );
  return (
    <div
      key={p.id}
      data-testid={`overview-card-${p.id}`}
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
      className={`pm-card pm-card-interactive group relative flex cursor-pointer flex-col justify-between overflow-hidden rounded-xl border p-4 ${
        alertStatus === "blocked"
          ? "border-l-2 border-l-rose-500"
          : alertStatus === "redline"
          ? "border-l-2 border-l-amber-500"
          : alertStatus === "running"
          ? "border-l-2 border-l-emerald-500"
          : ""
      } ${
        checked
          ? "border-[var(--accent)] bg-[var(--accent-soft)]"
          : inspected
          ? "border-[var(--accent)] bg-[var(--accent-soft)]/55 ring-1 ring-[var(--accent-border)]"
          : isDragOver
          ? "border-[var(--accent)] ring-1 ring-[var(--accent-border)]"
          : "border-[var(--border-hairline)]"
      } ${isDragging ? "opacity-45" : ""}`}
    >
      <div>
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            {batchMode && (
              <input
                type="checkbox"
                data-testid={`overview-batch-checkbox-${p.id}`}
                checked={checked}
                onClick={(e) => e.stopPropagation()}
                onChange={() => toggleOne(p.id)}
                className="rounded border-[var(--border-hairline)] accent-[var(--accent)]"
              />
            )}
            {canManualReorder && (
              <span
                data-testid={`overview-drag-${p.id}`}
                onClick={(e) => e.stopPropagation()}
                title={
                  sortKey === "manual"
                    ? "拖动调整项目顺序"
                    : "拖动调整项目顺序（自动切换为手动排序）"
                }
                className={`shrink-0 cursor-grab text-[var(--text-muted)] transition active:cursor-grabbing ${
                  sortKey === "manual"
                    ? "opacity-55 group-hover:opacity-100"
                    : "opacity-0 group-hover:opacity-55 hover:opacity-100"
                }`}
              >
                <GripVertical className="h-3.5 w-3.5" />
              </span>
            )}
            <h3
              className={`truncate text-sm font-semibold group-hover:text-[var(--accent)] ${
                isArchived(p)
                  ? "text-[var(--text-muted)]"
                  : "text-[var(--text-primary)]"
              }`}
              title={p.path}
            >
              {title}
            </h3>
            {isArchived(p) && (
              <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0 text-[9.5px] leading-4 font-medium text-amber-700 dark:text-amber-300">
                已归档
              </span>
            )}
          </div>
          <StageBadge stage={p.stage} />
        </div>

        {/* Calm secondary metadata row */}
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <InlineSelectPopover<Priority>
            ariaLabel={`${title} 优先级`}
            title="点击切换项目优先级（高 / 中 / 低）"
            value={p.priority}
            options={CARD_PRIORITY_OPTIONS}
            onChange={(next) => onQuickChangePriority(p.id, next)}
            align="left"
            menuWidth={96}
            triggerClassName={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border px-1.5 py-0 text-[10px] leading-4 font-semibold transition hover:brightness-95 focus:outline-none ${PRIORITY_META[p.priority].badgeClass}`}
          />
          {stealthStats.isProtected && (
            <span
              title="受保护项目（防自动清理与归档）"
              className="inline-flex shrink-0 text-violet-500"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
            </span>
          )}
          {p.groupName && groupBy !== "custom" && (
            <span className="max-w-[120px] shrink-0 truncate rounded bg-[var(--surface-subtle)] px-1.5 py-0 text-[10px] leading-4 text-[var(--text-muted)]">
              {p.groupName}
            </span>
          )}
          {stealthStats.hidden.length > 0 ? (
            <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-violet-500/12 px-1.5 py-0 font-mono text-[10px] leading-4 font-medium text-violet-700 dark:text-violet-300">
              <EyeOff className="h-2.5 w-2.5" />
              {stealthStats.hidden.length}
            </span>
          ) : stealthStats.liveCount > 0 ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/12 px-1.5 py-0 font-mono text-[10px] leading-4 font-medium text-emerald-700 dark:text-emerald-300">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
              {stealthStats.liveCount}
            </span>
          ) : null}
          {t3Enabled && (() => {
            const t3Act = lookupT3ActivityForProject(t3ActivityMap, p.path);
            if (!t3Act || t3Act.activeThreads === 0) return null;
            return (
              <span
                title={`T3 Code：${t3Act.activeThreads} 条活跃线程`}
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-cyan-500/12 px-1.5 py-0 font-mono text-[10px] leading-4 font-medium text-cyan-700 dark:text-cyan-300"
              >
                <span className="h-1.5 w-1.5 rounded-full bg-cyan-500" />
                T3·{t3Act.activeThreads}
              </span>
            );
          })()}
        </div>

        {p.tags.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1">
            {p.tags.slice(0, 4).map((t) => (
              <button
                key={t}
                type="button"
                data-testid={`card-project-tag-${p.id}-${t}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setTagFilter((cur) =>
                    cur === t ? null : t
                  );
                }}
                title={`点击按标签 #${t} 筛选`}
                className={`rounded-full border px-1.5 py-0 text-[10px] leading-4 font-medium transition hover:brightness-95 ${tagChipClass(t)} ${
                  tagFilter === t
                    ? "ring-1 ring-[var(--accent)]"
                    : ""
                }`}
              >
                #{t}
              </button>
            ))}
            {p.tags.length > 4 && (
              <span className="font-mono text-[10px] text-[var(--text-muted)]">
                +{p.tags.length - 4}
              </span>
            )}
          </div>
        )}

        {p.isMissing ? (
          <div className="mt-3 flex items-center gap-1.5 text-xs text-rose-500">
            <AlertTriangle className="h-3.5 w-3.5" />
            路径不可访问
          </div>
        ) : compactHealthMode ? (
          <div className="mt-3 flex items-center justify-between gap-2">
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
          </div>
        ) : (
          <div className="mt-3 flex items-center justify-between gap-2">
            {p.projectKind === "general" ? (
              <span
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
            {p.projectKind !== "general" && (
              <DeliveryCompactIndicator project={p} />
            )}
          </div>
        )}

        <div className="mt-3 line-clamp-2 min-h-[2.25rem] text-xs leading-relaxed text-[var(--text-secondary)]">
          {p.nextChange ? (
            <span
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
                  title="勾选完成此下一步（5 秒内可撤销）"
                  className="mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border border-[var(--border-hairline)] text-transparent transition-colors hover:border-emerald-500 hover:bg-emerald-500/15 hover:text-emerald-600 dark:hover:text-emerald-400"
                >
                  <Check className="h-2.5 w-2.5" />
                </button>
              ) : (
                <span
                  className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${PRIORITY_META[p.nextChange.priority].dotClass}`}
                />
              )}
              <span className="line-clamp-2 flex-1">
                {p.nextChange.title}
              </span>
              <NextChangeSwitcher
                project={p}
                pendingCount={pending}
                onOpenProject={onOpenProject}
                onDataChanged={() => onBatchDone(true)}
                onToast={onToast}
              />
            </span>
          ) : (
            <span className="text-[var(--text-muted)]/60">
              暂无待改项
            </span>
          )}
        </div>
      </div>

      <div className="mt-3 flex items-center justify-between border-t border-[var(--border-hairline)]/70 pt-2.5 text-xs">
        <div className="flex items-center gap-2 text-[var(--text-muted)]">
          {pending > 0 && (
            <span>
              待改{" "}
              <strong
                className={`font-mono ${
                  p.highPriorityCount > 0
                    ? "text-rose-500"
                    : "text-[var(--text-primary)]"
                }`}
              >
                {pending}
              </strong>
            </span>
          )}
          {(() => {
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
              <span
                title={tooltip}
                className={`inline-flex items-center gap-1.5 font-mono text-[11px] ${
                  activity.liveState !== "idle"
                    ? "font-medium text-emerald-600 dark:text-emerald-400"
                    : ""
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
                {hasActivity ? activity.label : "未动过"}
              </span>
            );
          })()}
        </div>
        <div
          className="flex items-center gap-0.5 opacity-60 transition group-hover:opacity-100"
          onClick={(e) => e.stopPropagation()}
        >
          {!p.isMissing && (
            <>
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
            </>
          )}
          <button
            type="button"
            disabled={archiveBusy || (!isArchived(p) && stealthStats.isProtected)}
            onClick={() =>
              void handleArchiveAction([p], !isArchived(p))
            }
            title={
              isArchived(p)
                ? "取消归档（还原上次随项目归档的会话）"
                : stealthStats.isProtected
                ? "项目已受保护，请先取消保护后再归档"
                : "一键归档项目并连带归档四引擎非运行中会话"
            }
            className={`rounded p-1 transition disabled:opacity-50 ${
              isArchived(p)
                ? "text-emerald-600 hover:bg-emerald-500/10 dark:text-emerald-400"
                : "text-[var(--text-muted)] hover:bg-amber-500/10 hover:text-amber-600 dark:hover:text-amber-300"
            }`}
          >
            {isArchived(p) ? (
              <ArchiveRestore className="h-3.5 w-3.5" />
            ) : (
              <Archive className="h-3.5 w-3.5" />
            )}
          </button>
          <button
            onClick={() => onRemoveProject(p)}
            title="从管理器移除（不删磁盘文件）"
            className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
});
