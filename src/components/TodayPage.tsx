import {
  Activity,
  ArrowDown,
  ArrowUpRight,
  Check,
  Clock,
  FileBarChart2,
  Flame,
  Pin,
  Play,
  Plus,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import {
  getCachedTodayHighChanges,
  setCachedTodayHighChanges,
} from "../lib/pageCache";
import { useContextMenu } from "./ContextMenu";
import { ProjectContextMenu } from "./ProjectContextMenu";
import {
  describeProjectActivity,
  effectiveLastActiveTs,
} from "../lib/overviewUtils";
import { formatRelativeTime, matchesHealthFilter } from "../lib/promptBundle";
import { getProjectStealthStats } from "../lib/stealthUtils";
import {
  NEXT_CHANGE_STATUS,
  PRIORITY_META,
  PRIORITY_RANK,
  PROJECT_KIND_META,
  STATUS_META,
  projectTitle,
  type AgentStealthOverview,
  type GlobalChangeItem,
  type ProjectView,
  type T3ProjectActivitySummary,
} from "../types";
import {
  ChangeStatusBadge,
  DeliveryCompactIndicator,
  HealthIconStrip,
  StageBadge,
} from "./HealthBadges";
import {
  TokenHeatmapCard,
  formatTokenCount,
  type TokenSummaryInfo,
} from "./TokenHeatmapCard";
import { AgyQuotaCard } from "./AgyQuotaCard";
import { NextChangeSwitcher } from "./NextChangePopover";

export function TodayPage({
  projects,
  stealthOverview,
  t3ActivityMap,
  onOpenProject,
  onOpenReport,
  onCompleteNextChange,
  onQuickCaptureForProject,
  onContinueClaude,
  onDataChanged,
  onToast,
}: {
  projects: ProjectView[];
  stealthOverview?: AgentStealthOverview | null;
  t3ActivityMap?: Record<string, T3ProjectActivitySummary> | null;
  onOpenProject: (id: string) => void;
  onOpenReport: () => void;
  onCompleteNextChange?: (p: ProjectView) => void;
  onQuickCaptureForProject?: (projectId: string) => void;
  onContinueClaude?: (path: string) => void;
  onDataChanged: () => void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}) {
  const [highItems, setHighItems] = useState<GlobalChangeItem[]>(
    () => getCachedTodayHighChanges() ?? []
  );
  const [tokenSummary, setTokenSummary] = useState<TokenSummaryInfo | null>(
    null
  );
  const tokenSectionRef = useRef<HTMLDivElement | null>(null);
  const ctxMenu = useContextMenu<ProjectView>();

  const scrollToTokenAnalytics = () => {
    tokenSectionRef.current?.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
  };

  const loadHigh = () => {
    api
      .listGlobalChangeItems(false)
      .then((list) => {
        const filtered = list.filter((i) => i.priority === "high");
        setHighItems(filtered);
        setCachedTodayHighChanges(filtered);
      })
      .catch(() => {});
  };

  useEffect(() => {
    loadHigh();
  }, [projects]);

  const pinnedProjects = useMemo(
    () =>
      projects
        .filter(
          (p) =>
            p.stage !== "archived" && (p.isPinned || p.priority === "high")
        )
        .sort((a, b) => {
          if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
          const pr = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
          if (pr !== 0) return pr;
          return (
            effectiveLastActiveTs(b, stealthOverview, t3ActivityMap) -
            effectiveLastActiveTs(a, stealthOverview, t3ActivityMap)
          );
        }),
    [projects, stealthOverview, t3ActivityMap]
  );

  const deliveryAlerts = useMemo(
    () =>
      projects.filter(
        (p) =>
          p.stage !== "archived" &&
          p.projectKind !== "general" &&
          (matchesHealthFilter(p, "unpushed_commits") ||
            matchesHealthFilter(p, "missing_github") ||
            matchesHealthFilter(p, "needs_review") ||
            (p.delivery.alertsActive &&
              !p.skipVersionCheck &&
              (!p.delivery.versionConsistent ||
                p.delivery.hasUnversionedArtifact)))
      ),
    [projects]
  );

  const recentActiveProjects = useMemo(() => {
    const alreadyShown = new Set([
      ...pinnedProjects.map((p) => p.id),
      ...deliveryAlerts.map((p) => p.id),
    ]);
    return projects
      .filter(
        (p) =>
          p.stage !== "archived" &&
          !p.isHidden &&
          effectiveLastActiveTs(p, stealthOverview, t3ActivityMap) > 0 &&
          !alreadyShown.has(p.id)
      )
      .sort(
        (a, b) =>
          effectiveLastActiveTs(b, stealthOverview, t3ActivityMap) -
          effectiveLastActiveTs(a, stealthOverview, t3ActivityMap)
      )
      .slice(0, 6);
  }, [projects, pinnedProjects, deliveryAlerts, stealthOverview, t3ActivityMap]);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Header */}
      <div className="pm-glass shrink-0 border-b border-[var(--border-hairline)] px-6 py-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-4">
            <h1 className="flex items-center gap-2 text-base font-semibold tracking-tight text-[var(--text-primary)]">
              <Sparkles className="h-4 w-4 text-[var(--accent)]" />
              今日聚焦
            </h1>
            <div className="hidden items-center gap-3 text-xs text-[var(--text-muted)] sm:flex">
              <span>
                重点项目{" "}
                <strong className="font-mono text-[var(--text-primary)]">
                  {pinnedProjects.length}
                </strong>
              </span>
              <span>·</span>
              <span>
                高优待改{" "}
                <strong
                  className={`font-mono ${
                    highItems.length > 0
                      ? "text-rose-500"
                      : "text-[var(--text-primary)]"
                  }`}
                >
                  {highItems.length}
                </strong>
              </span>
              <span>·</span>
              <span>
                交付提醒{" "}
                <strong
                  className={`font-mono ${
                    deliveryAlerts.length > 0
                      ? "text-amber-500"
                      : "text-[var(--text-primary)]"
                  }`}
                >
                  {deliveryAlerts.length}
                </strong>
              </span>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="today-token-pill"
              onClick={scrollToTokenAnalytics}
              title="跳转到页面底部的 Token 消耗分析"
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] shadow-2xs transition hover:border-[var(--border-strong)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <Activity className="h-3.5 w-3.5 text-[var(--heat-3)]" />
              <span>
                {tokenSummary
                  ? `Token · ${tokenSummary.presetLabel}`
                  : "Token 分析"}
              </span>
              {tokenSummary && (
                <strong className="font-mono font-semibold text-[var(--text-primary)]">
                  {tokenSummary.hasRecords
                    ? formatTokenCount(tokenSummary.totalTokens)
                    : "0"}
                </strong>
              )}
              <ArrowDown className="h-3 w-3 opacity-60" />
            </button>
            <button
              onClick={onOpenReport}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] shadow-2xs transition hover:border-[var(--border-strong)] hover:bg-[var(--surface-subtle)]"
            >
              <FileBarChart2 className="h-3.5 w-3.5 text-violet-500" />
              复盘报告
            </button>
          </div>
        </div>
      </div>

      {/* Scrollable Body */}
      <div className="flex-1 space-y-6 overflow-y-auto p-6">
        {/* 1. Pinned & High Priority Projects */}
        <section>
          <div className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            <Pin className="h-3.5 w-3.5 text-amber-500" />
            置顶与高优项目（{pinnedProjects.length}）
          </div>
          {pinnedProjects.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border-hairline)] bg-[var(--surface-panel)]/50 p-5 text-center text-xs text-[var(--text-muted)]">
              暂无置顶或高优先级项目
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
              {pinnedProjects.map((p) => {
                const pending = p.openChangeCount + p.inProgressChangeCount;
                const liveStats = getProjectStealthStats(
                  stealthOverview ?? null,
                  p.path
                );
                return (
                  <div
                    key={p.id}
                    onClick={() => onOpenProject(p.id)}
                    onContextMenu={(e) => ctxMenu.open(e, p)}
                    className={`pm-card pm-card-interactive group cursor-pointer rounded-xl border p-4 ${
                      p.isPinned
                        ? "border-amber-500/25"
                        : "border-rose-500/25"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          {p.isPinned && (
                            <Pin className="h-3.5 w-3.5 shrink-0 fill-amber-500 text-amber-500" />
                          )}
                          <span
                            className={`inline-flex shrink-0 rounded px-1 py-0.5 text-[10px] font-medium ${PRIORITY_META[p.priority].badgeClass}`}
                          >
                            {PRIORITY_META[p.priority].label}
                          </span>
                          <h3 className="truncate text-sm font-semibold text-[var(--text-primary)] group-hover:text-sky-600 dark:group-hover:text-sky-400">
                            {projectTitle(p)}
                          </h3>
                          {liveStats.liveCount > 0 && (
                            <span
                              data-testid={`today-live-dot-${p.id}`}
                              title={`Agent 对话中：${liveStats.liveCount} 个在线会话`}
                              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/12 px-1.5 py-0.5 font-mono text-[9.5px] font-medium text-emerald-700 dark:text-emerald-300"
                            >
                              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 shadow-[0_0_5px_rgba(16,185,129,0.7)]" />
                              {liveStats.liveCount}
                            </span>
                          )}
                          {p.groupName && (
                            <span className="shrink-0 truncate rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                              {p.groupName}
                            </span>
                          )}
                        </div>
                        <div className="mt-1.5 flex items-start gap-1.5 text-xs text-[var(--text-secondary)]">
                          {p.nextChange ? (
                            <>
                              {onCompleteNextChange ? (
                                <button
                                  type="button"
                                  data-testid={`today-complete-next-${p.id}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onCompleteNextChange(p);
                                  }}
                                  title="勾选完成此下一步（5 秒内可撤销）"
                                  className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-[var(--border-hairline)] text-transparent transition-colors hover:border-emerald-500 hover:bg-emerald-500/15 hover:text-emerald-600 dark:hover:text-emerald-400"
                                >
                                  <Check className="h-2.5 w-2.5" />
                                </button>
                              ) : (
                                <span
                                  className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${PRIORITY_META[p.nextChange.priority].dotClass}`}
                                />
                              )}
                              <span
                                className="line-clamp-2 flex-1"
                                title={`${PRIORITY_META[p.nextChange.priority].label}优先级 · ${STATUS_META[p.nextChange.status].label}`}
                              >
                                {p.nextChange.title}
                              </span>
                              <NextChangeSwitcher
                                project={p}
                                pendingCount={pending}
                                onOpenProject={onOpenProject}
                                onDataChanged={onDataChanged}
                                onToast={onToast}
                              />
                            </>
                          ) : (
                            <span className="text-[var(--text-muted)]/60">
                              暂无待改项
                            </span>
                          )}
                        </div>
                        {p.currentFocus && (
                          <p
                            className="mt-1 line-clamp-1 text-[11px] text-[var(--text-muted)]"
                            title={`项目目标：${p.currentFocus}`}
                          >
                            目标：{p.currentFocus}
                          </p>
                        )}
                      </div>
                      <StageBadge stage={p.stage} />
                    </div>
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-2.5 text-xs">
                      <div className="flex items-center gap-1.5">
                        {p.projectKind === "general" ? (
                          <span
                            className={`inline-flex rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${PROJECT_KIND_META.general.badgeClass}`}
                          >
                            {PROJECT_KIND_META.general.label}
                          </span>
                        ) : (
                          <HealthIconStrip health={p.health} />
                        )}
                        {p.projectKind !== "general" && (
                          <DeliveryCompactIndicator project={p} />
                        )}
                      </div>
                      <div
                        className="flex items-center gap-1.5"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {onQuickCaptureForProject && (
                          <button
                            type="button"
                            data-testid={`today-quick-add-${p.id}`}
                            onClick={() => onQuickCaptureForProject(p.id)}
                            title="为此项目快速记一条待改项"
                            className="inline-flex items-center gap-0.5 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                          >
                            <Plus className="h-2.5 w-2.5" />
                            待改
                          </button>
                        )}
                        {!p.isMissing && onContinueClaude && (
                          <button
                            type="button"
                            data-testid={`today-continue-claude-${p.id}`}
                            onClick={() => onContinueClaude(p.path)}
                            title="一键续聊 Claude (--continue)"
                            className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 transition hover:bg-emerald-500/20 dark:text-emerald-300"
                          >
                            <Play className="h-2.5 w-2.5" />
                            续聊
                          </button>
                        )}
                        <span className="font-mono text-[11px] text-[var(--text-muted)]">
                          待改 {pending}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* 2. High Priority Change Items + Delivery Alerts */}
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          {/* High Priority Items */}
          <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4 lg:col-span-7">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                <Flame className="h-4 w-4 text-rose-500" />
                高优先级待改项（{highItems.length}）
              </h2>
            </div>

            {highItems.length === 0 ? (
              <p className="py-8 text-center text-xs text-[var(--text-muted)]">
                目前没有未完成的高优先级待改项
              </p>
            ) : (
              <div className="divide-y divide-[var(--border-hairline)]">
                {highItems.map((item) => (
                  <div
                    key={item.id}
                    className="flex items-start justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          onClick={async () => {
                            try {
                              await api.updateChangeItem({
                                id: item.id,
                                status: NEXT_CHANGE_STATUS[item.status],
                              });
                              loadHigh();
                              onDataChanged();
                            } catch (err) {
                              onToast(`更新失败: ${String(err)}`, "error");
                            }
                          }}
                          title="点击切换状态"
                          className="cursor-pointer"
                        >
                          <ChangeStatusBadge status={item.status} />
                        </button>
                        <span className="text-sm font-medium text-[var(--text-primary)]">
                          {item.title}
                        </span>
                      </div>
                      <div className="mt-1 flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
                        <button
                          onClick={() => onOpenProject(item.projectId)}
                          className="inline-flex items-center gap-0.5 font-medium text-sky-600 hover:underline dark:text-sky-400"
                        >
                          {item.projectName}
                          <ArrowUpRight className="h-3 w-3" />
                        </button>
                        <span>·</span>
                        <span>{formatRelativeTime(item.updatedAt)}</span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Delivery & Review Alerts + Recent Activity */}
          <div className="space-y-5 lg:col-span-5">
            <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
              <h2 className="mb-3 flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                <ShieldCheck className="h-4 w-4 text-amber-500" />
                待交付与待审查提醒（{deliveryAlerts.length}）
              </h2>
              {deliveryAlerts.length === 0 ? (
                <p className="py-5 text-center text-xs text-emerald-600 dark:text-emerald-400">
                  所有进行中/维护中项目交付状态良好
                </p>
              ) : (
                <div className="max-h-64 space-y-2 overflow-y-auto pr-1">
                  {deliveryAlerts.map((p) => (
                    <div
                      key={p.id}
                      onClick={() => onOpenProject(p.id)}
                      onContextMenu={(e) => ctxMenu.open(e, p)}
                      className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs hover:border-sky-500/40"
                    >
                      <span className="truncate font-medium text-[var(--text-primary)]">
                        {projectTitle(p)}
                      </span>
                      <DeliveryCompactIndicator project={p} />
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
              <h2 className="mb-3 flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                <Clock className="h-4 w-4 text-sky-500" />
                其他近期活跃项目
              </h2>
              {recentActiveProjects.length === 0 ? (
                <p className="py-4 text-center text-xs text-[var(--text-muted)]">
                  其他项目暂无近期活跃记录
                </p>
              ) : (
                <div className="space-y-1.5">
                  {recentActiveProjects.map((p) => {
                    const activity = describeProjectActivity(
                      p,
                      stealthOverview,
                      t3ActivityMap
                    );
                    return (
                      <button
                        key={p.id}
                        onClick={() => onOpenProject(p.id)}
                        onContextMenu={(e) => ctxMenu.open(e, p)}
                        title={
                          activity.tooltipLines.length > 0
                            ? activity.tooltipLines.join("\n")
                            : undefined
                        }
                        className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs hover:bg-[var(--surface-subtle)]"
                      >
                        <span className="truncate font-medium text-[var(--text-primary)]">
                          {projectTitle(p)}
                        </span>
                        <span
                          className={`shrink-0 font-mono text-[11px] ${
                            activity.liveState !== "idle"
                              ? "font-medium text-emerald-600 dark:text-emerald-400"
                              : "text-[var(--text-muted)]"
                          }`}
                        >
                          {activity.label || "—"}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        </div>

        {/* 3. Token Usage Analytics (placed at bottom so daily priorities own the first fold) */}
        <div ref={tokenSectionRef} data-testid="today-token-section" className="space-y-4">
          <TokenHeatmapCard
            onOpenProject={onOpenProject}
            onSummaryChange={setTokenSummary}
          />
          <AgyQuotaCard onToast={onToast} />
        </div>
      </div>

      {ctxMenu.state && (
        <ProjectContextMenu
          project={ctxMenu.state.data}
          x={ctxMenu.state.x}
          y={ctxMenu.state.y}
          onClose={ctxMenu.close}
          onOpenProject={onOpenProject}
          onQuickCaptureForProject={onQuickCaptureForProject}
          onContinueClaude={onContinueClaude}
          onToast={onToast}
        />
      )}
    </div>
  );
}
