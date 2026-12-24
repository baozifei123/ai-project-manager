import {
  ChevronDown,
  ChevronRight,
  Pin,
  Settings2,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { formatRelativeTime } from "../../lib/promptBundle";
import {
  STAGE_META,
  type AgentSessionEntry,
  type AgentStealthOverview,
  type AutoHideRunInfo,
  type HiddenAgentEntry,
  type LifecycleStage,
  type Priority,
} from "../../types";

export interface StealthProjectGroup {
  key: string;
  path: string;
  title: string;
  fromManager: boolean;
  priority: Priority;
  isProtected: boolean;
  visible: AgentSessionEntry[];
  hidden: HiddenAgentEntry[];
  liveCount: number;
  workingLiveCount: number;
}

const AUTO_HIDE_PRESETS = [
  { hours: 24, label: "24 小时前" },
  { hours: 72, label: "3 天前" },
  { hours: 168, label: "7 天前" },
  { hours: 336, label: "14 天前" },
] as const;

const KEEP_PER_PROJECT_OPTIONS = [
  { value: 0, label: "每项目留 0 条" },
  { value: 1, label: "每项目留 1 条" },
  { value: 2, label: "每项目留 2 条" },
  { value: 3, label: "每项目留 3 条" },
] as const;

const ALL_STAGES: LifecycleStage[] = ["active", "standby", "inbox", "archived"];

function formatShortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function StealthAutomationPanel({
  statusTab,
  layoutMode,
  overview,
  busyId,
  protectedListOpen,
  setProtectedListOpen,
  protectedOnlyGroups,
  smartHideCandidates,
  smartHideCandidateCount,
  smartHidePreviewOpen,
  setSmartHidePreviewOpen,
  strategyOpen,
  setStrategyOpen,
  ageFilter,
  setAgeFilter,
  autoHideHours,
  autoHideKeepPerProject,
  autoHideSkipPinned,
  autoHideSkipLive,
  autoHibernateEnabled,
  autoHibernateMinutes,
  autoHideProtectedStages,
  autoHideStagePolicy,
  lastAutoHideRun,
  stateDot,
  onSmartHideNow,
  onUpdateAutoHideConfig,
  onTogglePinOnRestore,
  onToggleProtectProject,
  onSetSessionPins,
  onToggleProtectSession,
}: {
  statusTab: "visible" | "hidden" | "deleted";
  layoutMode: "projects" | "sessions";
  overview: AgentStealthOverview | null;
  busyId: string | null;
  protectedListOpen: boolean;
  setProtectedListOpen: (v: boolean) => void;
  protectedOnlyGroups: StealthProjectGroup[];
  smartHideCandidates: AgentSessionEntry[];
  smartHideCandidateCount: number;
  smartHidePreviewOpen: boolean;
  setSmartHidePreviewOpen: (v: boolean | ((prev: boolean) => boolean)) => void;
  strategyOpen: boolean;
  setStrategyOpen: (v: boolean | ((prev: boolean) => boolean)) => void;
  ageFilter: "all" | "24h" | "stale_3d" | "stale_7d";
  setAgeFilter: (v: "all" | "24h" | "stale_3d" | "stale_7d") => void;
  autoHideHours: number;
  autoHideKeepPerProject: number;
  autoHideSkipPinned: boolean;
  autoHideSkipLive: boolean;
  autoHibernateEnabled: boolean;
  autoHibernateMinutes: number;
  autoHideProtectedStages: LifecycleStage[];
  autoHideStagePolicy: "keep_recent" | "skip_all";
  lastAutoHideRun: AutoHideRunInfo | null;
  stateDot: (entry: AgentSessionEntry) => {
    label: string;
    dotClass: string;
    textClass: string;
  };
  onSmartHideNow: () => void;
  onUpdateAutoHideConfig: (patch: {
    autoHideHours?: number;
    autoHideKeepPerProject?: number;
    autoHideSkipPinned?: boolean;
    autoHideSkipLive?: boolean;
    autoHibernateEnabled?: boolean;
    autoHibernateMinutes?: number;
    autoHideProtectedStages?: LifecycleStage[];
    autoHideStagePolicy?: "keep_recent" | "skip_all";
  }) => void;
  onTogglePinOnRestore: (v: boolean) => void;
  onToggleProtectProject: (path: string) => void;
  onSetSessionPins: (ids: string[], pinned: boolean) => void;
  onToggleProtectSession: (entry: AgentSessionEntry) => void;
}) {
  return (
    <>
      {/* Protected Rules Drawer */}
      {protectedListOpen && (
        <div
          data-testid="stealth-protected-list-panel"
          className="rounded-xl border border-violet-500/30 bg-violet-500/[0.04] px-3.5 py-2.5 text-xs"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-medium text-violet-700 dark:text-violet-300">
              <ShieldCheck className="h-3.5 w-3.5" />
              <span>
                保护名单（{protectedOnlyGroups.length} 个项目 ·{" "}
                {overview?.protectedSessionIds.length ?? 0} 条单会话保护）
              </span>
              <span className="text-[11px] font-normal text-[var(--text-muted)]">
                受保护项目不会在一键隐身或后台自动隐身时被隐藏；无可见会话时不再在主列表占空壳
              </span>
            </div>
            <button
              type="button"
              onClick={() => setProtectedListOpen(false)}
              className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              收起
            </button>
          </div>
          {protectedOnlyGroups.length === 0 ? (
            <p className="text-[11px] text-[var(--text-muted)]">
              暂无项目级保护规则。可在项目卡片右侧点击盾牌图标添加保护。
            </p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {protectedOnlyGroups.map((g) => (
                <span
                  key={g.key}
                  title={g.path}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-violet-500/25 bg-[var(--surface-panel)] px-2.5 py-1 text-[11px]"
                >
                  <span className="font-medium text-[var(--text-primary)]">
                    {g.title}
                  </span>
                  <span className="font-mono text-[10px] text-[var(--text-muted)]">
                    可见 {g.visible.length} · 隐 {g.hidden.length}
                  </span>
                  {g.path && (
                    <button
                      type="button"
                      disabled={busyId !== null}
                      onClick={() => onToggleProtectProject(g.path)}
                      className="text-[10.5px] text-rose-600 hover:underline disabled:opacity-40 dark:text-rose-400"
                    >
                      取消保护
                    </button>
                  )}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Layer 3: Compact Automation Summary Strip + Expandable Strategy Drawer */}
      {statusTab === "visible" && (
        <div className="space-y-2 border-t border-[var(--border-hairline)]/65 pt-2 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <button
                data-testid="smart-hide-now-btn"
                onClick={onSmartHideNow}
                disabled={busyId !== null || smartHideCandidateCount === 0}
                title="将超过阈值的非受保护、非运行中会话一键移入隐身保险箱（100% 可逆）"
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-2.5 py-1 text-xs font-medium text-white shadow-2xs transition hover:bg-[var(--accent-solid-hover)] disabled:opacity-45"
              >
                <Sparkles className="h-3 w-3" />
                <span>一键智能隐身</span>
                <span className="rounded-full bg-white/20 px-1.5 py-0.2 font-mono text-[10px]">
                  {smartHideCandidateCount}
                </span>
              </button>

              {smartHideCandidateCount > 0 && (
                <button
                  data-testid="smart-hide-preview-toggle"
                  onClick={() => setSmartHidePreviewOpen((v) => !v)}
                  className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px] font-medium transition ${
                    smartHidePreviewOpen
                      ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                      : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {smartHidePreviewOpen ? (
                    <ChevronDown className="h-3 w-3" />
                  ) : (
                    <ChevronRight className="h-3 w-3" />
                  )}
                  <span>预览 {smartHideCandidateCount} 条</span>
                </button>
              )}

              <button
                type="button"
                data-testid="stealth-strategy-drawer-toggle"
                onClick={() => setStrategyOpen((v) => !v)}
                title="配置智能隐身阈值、空闲自动冬眠与阶段保底策略"
                className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px] font-medium transition ${
                  strategyOpen
                    ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Settings2 className="h-3 w-3" />
                <span>策略设置</span>
                {(autoHibernateEnabled ||
                  autoHideProtectedStages.length > 0) && (
                  <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-solid)]" />
                )}
                {strategyOpen ? (
                  <ChevronDown className="h-3 w-3" />
                ) : (
                  <ChevronRight className="h-3 w-3" />
                )}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {layoutMode === "sessions" && (
                <div className="inline-flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
                  {(
                    [
                      ["all", "全部时间"],
                      ["24h", "24h内"],
                      ["stale_3d", "3天前"],
                      ["stale_7d", "7天前"],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      onClick={() => setAgeFilter(key)}
                      className={`rounded px-2 py-0.5 transition ${
                        ageFilter === key
                          ? "bg-[var(--surface-panel)] font-medium text-[var(--accent)] shadow-2xs"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
              <span className="hidden text-[10.5px] text-[var(--text-muted)] lg:inline">
                提示：右键任意项目或会话可呼出完整菜单 · 双击会话快速接入
              </span>
            </div>
          </div>

          {strategyOpen && (
            <div
              data-testid="stealth-strategy-drawer"
              className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/90 px-3 py-2 text-[11px]"
            >
              <div className="inline-flex items-center gap-1.5">
                <span className="font-medium text-[var(--text-secondary)]">
                  智能隐身：
                </span>
                <select
                  data-testid="smart-hide-hours-select"
                  value={autoHideHours}
                  onChange={(e) =>
                    onUpdateAutoHideConfig({
                      autoHideHours: Number(e.target.value),
                    })
                  }
                  className="cursor-pointer rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 text-[11px] text-[var(--text-primary)] focus:outline-none"
                >
                  {AUTO_HIDE_PRESETS.map((opt) => (
                    <option key={opt.hours} value={opt.hours}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <select
                  data-testid="smart-hide-keep-select"
                  value={autoHideKeepPerProject}
                  onChange={(e) =>
                    onUpdateAutoHideConfig({
                      autoHideKeepPerProject: Number(e.target.value),
                    })
                  }
                  className="cursor-pointer rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 text-[11px] text-[var(--text-primary)] focus:outline-none"
                >
                  {KEEP_PER_PROJECT_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <label className="inline-flex cursor-pointer items-center gap-1 text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={autoHideSkipPinned}
                  onChange={(e) =>
                    onUpdateAutoHideConfig({
                      autoHideSkipPinned: e.target.checked,
                    })
                  }
                  className="rounded accent-[var(--accent-solid)]"
                />
                跳过置顶
              </label>

              <label className="inline-flex cursor-pointer items-center gap-1 text-[var(--text-secondary)]">
                <input
                  data-testid="smart-hide-skip-live"
                  type="checkbox"
                  checked={autoHideSkipLive}
                  onChange={(e) =>
                    onUpdateAutoHideConfig({
                      autoHideSkipLive: e.target.checked,
                    })
                  }
                  className="rounded accent-[var(--accent-solid)]"
                />
                跳过在线进程
              </label>

              <span className="text-[var(--text-muted)]">
                定时自动归档请在设置中开启
              </span>

              <span className="h-3.5 w-px bg-[var(--border-hairline)]" />

              <label
                title="仅停止已完成/失败的挂机进程释放内存，绝不触碰运行中/待确认会话，不删历史，不受保护名单阻塞"
                className="inline-flex cursor-pointer items-center gap-1 text-[var(--text-secondary)]"
              >
                <input
                  data-testid="auto-hibernate-toggle"
                  type="checkbox"
                  checked={autoHibernateEnabled}
                  onChange={(e) =>
                    onUpdateAutoHideConfig({
                      autoHibernateEnabled: e.target.checked,
                    })
                  }
                  className="rounded accent-[var(--accent-solid)]"
                />
                空闲自动冬眠
              </label>

              {autoHibernateEnabled && (
                <select
                  data-testid="auto-hibernate-minutes-select"
                  value={autoHibernateMinutes}
                  onChange={(e) =>
                    onUpdateAutoHideConfig({
                      autoHibernateMinutes: Number(e.target.value),
                    })
                  }
                  className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                >
                  <option value={15}>闲置 15 分钟</option>
                  <option value={30}>闲置 30 分钟</option>
                  <option value={60}>闲置 1 小时</option>
                  <option value={120}>闲置 2 小时</option>
                </select>
              )}

              <span className="h-3.5 w-px bg-[var(--border-hairline)]" />

              <label
                title="恢复隐身会话时，仅自动置顶活跃或等待中的会话；不会置顶已停止离线会话"
                className="inline-flex cursor-pointer items-center gap-1 text-[var(--text-secondary)]"
              >
                <input
                  type="checkbox"
                  checked={overview?.pinOnRestore ?? false}
                  onChange={(e) => onTogglePinOnRestore(e.target.checked)}
                  className="rounded accent-violet-600"
                />
                恢复活跃置顶
              </label>

              {lastAutoHideRun && (
                <span
                  data-testid="auto-hide-last-run"
                  className="ml-auto text-[10.5px] text-[var(--text-muted)]"
                >
                  上次自动隐身检查 {formatShortTime(lastAutoHideRun.at)} ·{" "}
                  {lastAutoHideRun.hiddenCount > 0
                    ? `隐身 ${lastAutoHideRun.hiddenCount} 条`
                    : "无新增"}
                </span>
              )}

              {/* Stage-aware smart-hide row */}
              <div className="flex w-full flex-wrap items-center gap-2 border-t border-[var(--border-hairline)]/70 pt-2">
                <span className="font-medium text-[var(--text-secondary)]">
                  项目阶段保护：
                </span>
                <div className="flex flex-wrap items-center gap-1">
                  {ALL_STAGES.map((st) => {
                    const selected = autoHideProtectedStages.includes(st);
                    return (
                      <button
                        key={st}
                        type="button"
                        data-testid={`smart-hide-stage-${st}`}
                        onClick={() => {
                          const next = selected
                            ? autoHideProtectedStages.filter((x) => x !== st)
                            : [...autoHideProtectedStages, st];
                          onUpdateAutoHideConfig({
                            autoHideProtectedStages: next,
                          });
                        }}
                        className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition ${
                          selected
                            ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                            : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {STAGE_META[st].label}
                      </button>
                    );
                  })}
                </div>

                {autoHideProtectedStages.length > 0 && (
                  <div className="inline-flex rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5">
                    <button
                      type="button"
                      data-testid="smart-hide-stage-policy-keep-recent"
                      onClick={() =>
                        onUpdateAutoHideConfig({
                          autoHideStagePolicy: "keep_recent",
                        })
                      }
                      title="推荐：选中阶段每项目至少保留最近 N 条会话不消失，仍清理其内部更早堆积；未选中阶段超时允许彻底清零"
                      className={`rounded px-2 py-0.5 text-[10.5px] font-medium transition ${
                        autoHideStagePolicy === "keep_recent"
                          ? "bg-[var(--accent-solid)] text-white"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      保底留最近 {Math.max(1, autoHideKeepPerProject)} 条（推荐）
                    </button>
                    <button
                      type="button"
                      data-testid="smart-hide-stage-policy-skip-all"
                      onClick={() =>
                        onUpdateAutoHideConfig({
                          autoHideStagePolicy: "skip_all",
                        })
                      }
                      title="选中阶段的项目完全跳过智能隐身；仅清理未选中阶段（如暂停/已归档/待归类）"
                      className={`rounded px-2 py-0.5 text-[10.5px] font-medium transition ${
                        autoHideStagePolicy === "skip_all"
                          ? "bg-[var(--accent-solid)] text-white"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      完全不隐身
                    </button>
                  </div>
                )}

                <span className="text-[10.5px] text-[var(--text-muted)]">
                  未选中阶段及未纳管目录超时后允许彻底清零隐身（不影响手动隐身与老板键）
                </span>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Smart Hide Candidate Preview Panel */}
      {statusTab === "visible" &&
        smartHidePreviewOpen &&
        smartHideCandidates.length > 0 && (
          <div
            data-testid="smart-hide-preview-panel"
            className="rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-2.5 text-xs"
          >
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-medium text-[var(--accent)]">
                <Sparkles className="h-3.5 w-3.5" />
                <span>即将隐身预览（{smartHideCandidates.length} 条）</span>
                <span className="text-[11px] font-normal text-[var(--text-muted)]">
                  可先点「置顶」或「保护」把想保留的会话移出本次隐身名单
                </span>
              </div>
              <button
                onClick={() => setSmartHidePreviewOpen(false)}
                className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                收起
              </button>
            </div>
            <div className="max-h-52 divide-y divide-[var(--border-hairline)]/60 overflow-y-auto rounded-lg border border-[var(--border-hairline)]/70 bg-[var(--surface-panel)]">
              {smartHideCandidates.map((entry) => {
                const st = stateDot(entry);
                const folder = entry.cwd
                  ? entry.cwd.split(/[\\/]/).filter(Boolean).pop() ?? entry.cwd
                  : null;
                return (
                  <div
                    key={entry.id}
                    data-testid={`smart-hide-preview-row-${entry.id}`}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 text-[11.5px]"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${st.dotClass}`}
                      />
                      <span className="truncate font-medium text-[var(--text-primary)]">
                        {entry.name || entry.id}
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                        {entry.id}
                      </span>
                      {folder && (
                        <span className="shrink-0 rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                          {folder}
                        </span>
                      )}
                      <span className="shrink-0 text-[10.5px] text-[var(--text-muted)]">
                        {formatRelativeTime(entry.updatedAt ?? entry.createdAt)}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        data-testid={`smart-hide-rescue-pin-${entry.id}`}
                        disabled={busyId !== null}
                        onClick={() =>
                          onSetSessionPins([entry.id], !entry.isPinned)
                        }
                        title={
                          entry.isPinned
                            ? "取消置顶"
                            : "置顶到 Agent View（开启「跳过置顶」时将保留此会话）"
                        }
                        className="inline-flex items-center gap-1 rounded-md border border-amber-500/35 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 hover:bg-amber-500/20 disabled:opacity-50 dark:text-amber-300"
                      >
                        <Pin className="h-3 w-3" />
                        {entry.isPinned ? "已置顶" : "置顶保留"}
                      </button>
                      <button
                        data-testid={`smart-hide-rescue-protect-${entry.id}`}
                        disabled={busyId !== null}
                        onClick={() => onToggleProtectSession(entry)}
                        title="加入会话保护名单，使其永不被一键/智能隐身"
                        className="inline-flex items-center gap-1 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
                      >
                        <ShieldCheck className="h-3 w-3" />
                        保护会话
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
    </>
  );
}
