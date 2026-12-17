import {
  AlertTriangle,
  ArrowUpRight,
  Calendar,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Flame,
  Info,
  Lightbulb,
  Link2,
  Play,
  RefreshCw,
  TrendingUp,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { engineShortTag } from "../lib/aiEngine";
import { formatRelativeTime } from "../lib/promptBundle";
import { formatContextTokensCompact } from "../lib/t3codeUtils";
import {
  buildCrossEngineTopSessions,
  buildProjectRoiRows,
  generateTokenDiagnostics,
  type CrossEngineSessionRow,
  type DiagnosticAction,
  type InsightsDateRange,
  type ProjectRoiRow,
} from "../lib/tokenDiagnostics";
import {
  addDaysIso,
  dayCount,
  formatTokenCount,
  isIsoDate,
  todayIso,
} from "../lib/tokenHeatmap";
import type {
  AiEngine,
  AppSettings,
  CodexSessionEntry,
  PeriodReport,
  ProjectView,
  T3Overview,
  TokenSessionRank,
} from "../types";
import type { DetailTab } from "./ProjectDetailPage";

type InsightsPresetKey = "today" | "7d" | "14d" | "30d" | "all" | "custom";

const RANGE_OPTIONS: { key: InsightsPresetKey; label: string }[] = [
  { key: "today", label: "今天" },
  { key: "7d", label: "7 天" },
  { key: "14d", label: "14 天" },
  { key: "30d", label: "30 天" },
  { key: "all", label: "全部" },
  { key: "custom", label: "自定义" },
];

const VERDICT_META: Record<
  ProjectRoiRow["verdict"],
  { label: string; cls: string }
> = {
  efficient: {
    label: "高产高效",
    cls: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30",
  },
  balanced: {
    label: "正常推进",
    cls: "bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]",
  },
  high_burn_low_output: {
    label: "高烧低收敛",
    cls: "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/35",
  },
  exploration: {
    label: "探索/待沉淀",
    cls: "bg-zinc-500/10 text-[var(--text-muted)] border-[var(--border-hairline)]",
  },
};

export interface TokenInsightsPanelProps {
  projects: ProjectView[];
  settings?: AppSettings | null;
  enabledAiEngines: AiEngine[];
  syncedRange?: InsightsDateRange | null;
  onClearPinnedDay?: () => void;
  onInspectProject?: (id: string) => void;
  onOpenProjectTab?: (id: string, tab: DetailTab) => void;
  onOpenSessionsRadar?: () => void;
  onOpenT3Thread?: (threadId: string) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

export function TokenInsightsPanel({
  projects,
  settings,
  enabledAiEngines,
  syncedRange,
  onClearPinnedDay,
  onInspectProject,
  onOpenProjectTab,
  onOpenSessionsRadar,
  onOpenT3Thread,
  onToast,
}: TokenInsightsPanelProps) {
  const [followHeatmap, setFollowHeatmap] = useState<boolean>(true);
  const [localPreset, setLocalPreset] = useState<InsightsPresetKey>("14d");
  const [customStart, setCustomStart] = useState<string>(() =>
    addDaysIso(todayIso(), -13)
  );
  const [customEnd, setCustomEnd] = useState<string>(() => todayIso());
  const [engineFilter, setEngineFilter] = useState<"all" | "claude" | "codex" | "t3">("all");
  const [loading, setLoading] = useState(true);
  const [claudeSessions, setClaudeSessions] = useState<TokenSessionRank[]>([]);
  const [codexSessions, setCodexSessions] = useState<CodexSessionEntry[]>([]);
  const [t3Overview, setT3Overview] = useState<T3Overview | null>(null);
  const [periodReport, setPeriodReport] = useState<PeriodReport | null>(null);
  const [scannedCount, setScannedCount] = useState(0);
  const requestIdRef = useRef(0);
  const prevPinnedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const key = syncedRange?.isPinnedDay
      ? `${syncedRange.startDate}|${syncedRange.endDate}`
      : null;
    if (key && key !== prevPinnedKeyRef.current) {
      setFollowHeatmap(true);
    }
    prevPinnedKeyRef.current = key;
  }, [syncedRange?.isPinnedDay, syncedRange?.startDate, syncedRange?.endDate]);

  const t3HomeOverride = settings?.t3codeHomePath?.trim() || null;

  const activeRange = useMemo<InsightsDateRange>(() => {
    if (followHeatmap && syncedRange) {
      return syncedRange;
    }
    const today = todayIso();
    switch (localPreset) {
      case "today":
        return { startDate: today, endDate: today, label: "今天", preset: "today" };
      case "7d":
        return {
          startDate: addDaysIso(today, -6),
          endDate: today,
          label: "近 7 天",
          preset: "7d",
        };
      case "14d":
        return {
          startDate: addDaysIso(today, -13),
          endDate: today,
          label: "近 14 天",
          preset: "14d",
        };
      case "30d":
        return {
          startDate: addDaysIso(today, -29),
          endDate: today,
          label: "近 30 天",
          preset: "30d",
        };
      case "all":
        return {
          startDate: "all",
          endDate: today,
          label: "全部历史",
          preset: "all",
        };
      case "custom":
        return {
          startDate: customStart,
          endDate: customEnd,
          label:
            customStart === customEnd
              ? customStart
              : `${customStart} ~ ${customEnd}`,
          preset: "custom",
        };
    }
  }, [followHeatmap, syncedRange, localPreset, customStart, customEnd]);

  const spanDays = useMemo(() => {
    if (activeRange.startDate === "all") return 0;
    if (isIsoDate(activeRange.startDate) && isIsoDate(activeRange.endDate)) {
      return Math.max(1, dayCount(activeRange.startDate, activeRange.endDate));
    }
    return 14;
  }, [activeRange.startDate, activeRange.endDate]);

  const selectLocalPreset = (key: InsightsPresetKey) => {
    setFollowHeatmap(false);
    setLocalPreset(key);
    if (key === "custom") {
      // Seed custom inputs from currently visible active range when switching into custom
      if (isIsoDate(activeRange.startDate) && isIsoDate(activeRange.endDate)) {
        setCustomStart(activeRange.startDate);
        setCustomEnd(activeRange.endDate);
      }
    }
  };

  const shiftCustomRange = (dir: -1 | 1) => {
    const today = todayIso();
    const span =
      isIsoDate(customStart) && isIsoDate(customEnd)
        ? Math.max(1, dayCount(customStart, customEnd))
        : 14;
    let nextEnd = addDaysIso(customEnd, dir * span);
    let nextStart = addDaysIso(customStart, dir * span);
    if (nextEnd > today) {
      nextEnd = today;
      nextStart = addDaysIso(today, -(span - 1));
    }
    if (nextStart < "2020-01-01") {
      nextStart = "2020-01-01";
    }
    setFollowHeatmap(false);
    setLocalPreset("custom");
    setCustomStart(nextStart);
    setCustomEnd(nextEnd);
  };

  const loadAll = useCallback(async () => {
    const reqId = requestIdRef.current + 1;
    requestIdRef.current = reqId;
    setLoading(true);
    try {
      const rangeArg = {
        startDate: activeRange.startDate,
        endDate: activeRange.endDate,
      };
      const [board, rep, codex, t3] = await Promise.all([
        api.getTokenSessionLeaderboard(spanDays, 25, rangeArg).catch(() => null),
        api.generatePeriodReport(spanDays, rangeArg).catch(() => null),
        enabledAiEngines.includes("codex")
          ? api.listCodexSessions(false).catch(() => [] as CodexSessionEntry[])
          : Promise.resolve([] as CodexSessionEntry[]),
        enabledAiEngines.includes("t3")
          ? api.getT3Overview(t3HomeOverride).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (requestIdRef.current !== reqId) return;
      if (board) {
        setClaudeSessions(board.sessions);
        setScannedCount(board.totalSessionsScanned);
      } else {
        setClaudeSessions([]);
        setScannedCount(0);
      }
      setPeriodReport(rep);
      setCodexSessions(codex);
      setT3Overview(t3);
    } finally {
      if (requestIdRef.current === reqId) setLoading(false);
    }
  }, [activeRange.startDate, activeRange.endDate, spanDays, enabledAiEngines, t3HomeOverride]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const crossSessions = useMemo(
    () =>
      buildCrossEngineTopSessions({
        claudeSessions,
        codexSessions,
        t3Overview,
        projects,
        settings,
        days: spanDays || 14,
        startDate: activeRange.startDate,
        endDate: activeRange.endDate,
      }),
    [
      claudeSessions,
      codexSessions,
      t3Overview,
      projects,
      settings,
      spanDays,
      activeRange.startDate,
      activeRange.endDate,
    ]
  );

  const visibleSessions = useMemo(() => {
    return crossSessions
      .filter((s) => engineFilter === "all" || s.engine === engineFilter)
      .slice(0, 15);
  }, [crossSessions, engineFilter]);

  const roiRows = useMemo(
    () => buildProjectRoiRows(periodReport, claudeSessions),
    [periodReport, claudeSessions]
  );

  const advices = useMemo(
    () =>
      generateTokenDiagnostics({
        report: periodReport,
        claudeSessions,
        crossSessions,
        roiRows,
        projects,
      }),
    [periodReport, claudeSessions, crossSessions, roiRows, projects]
  );

  const handleAction = (action: DiagnosticAction) => {
    if (action.kind === "inspect_project" && action.projectId) {
      onInspectProject?.(action.projectId);
    } else if (action.kind === "open_project_ai" && action.projectId) {
      onOpenProjectTab?.(action.projectId, "ai_profile");
    } else if (action.kind === "open_project_docs" && action.projectId) {
      onOpenProjectTab?.(action.projectId, "docs_memory");
    } else if (action.kind === "focus_t3_thread" && action.t3ThreadId) {
      onOpenT3Thread?.(action.t3ThreadId);
    } else if (action.kind === "open_sessions_radar") {
      onOpenSessionsRadar?.();
    }
  };

  const handleResumeSession = async (s: CrossEngineSessionRow) => {
    try {
      if (s.engine === "t3" && s.t3ThreadId) {
        await api.focusT3AppWindow(t3HomeOverride, s.projectPath, s.t3ThreadId);
        onToast(`已聚焦 T3 线程：${s.title}`, "success");
        return;
      }
      if (!s.projectPath || !s.sessionId) {
        if (s.projectId) onInspectProject?.(s.projectId);
        return;
      }
      if (s.engine === "claude") {
        await api.openClaudeSessionSmart(s.projectPath, s.sessionId, null);
        onToast(`已唤起 Claude 会话：${s.title}`, "success");
      } else {
        await api.openCodexResumeTerminal(s.projectPath, s.sessionId);
        onToast(`已唤起 Codex 会话：${s.title}`, "success");
      }
    } catch (e) {
      onToast(String(e), "error");
    }
  };

  return (
    <div data-testid="token-insights-panel" className="space-y-4">
      {/* Header Bar */}
      <div className="pm-card rounded-2xl border border-[var(--border-hairline)] p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                <Lightbulb className="h-4 w-4 text-amber-500" />
                深度效能诊断 · 单会话账单 · 项目投入产出比
              </h2>
              {followHeatmap && syncedRange ? (
                syncedRange.isPinnedDay ? (
                  <span className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--accent)]">
                    <Calendar className="h-3 w-3" />
                    {syncedRange.label}
                    {onClearPinnedDay && (
                      <button
                        type="button"
                        onClick={onClearPinnedDay}
                        title="取消热力图单日下钻"
                        className="ml-0.5 rounded-full p-0.5 hover:bg-black/10 dark:hover:bg-white/10"
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    )}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]">
                    <Link2 className="h-3 w-3 text-[var(--accent)]" />
                    联动上方 · {syncedRange.label}
                  </span>
                )
              ) : (
                syncedRange && (
                  <button
                    type="button"
                    onClick={() => setFollowHeatmap(true)}
                    className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--accent)] transition hover:brightness-110"
                    title="重新跟随上方热力图的时间段"
                  >
                    <Link2 className="h-3 w-3" />
                    同步上方（{syncedRange.label}）
                  </button>
                )
              )}
            </div>
            <p className="mt-0.5 text-xs text-[var(--text-muted)]">
              当前统计区间{" "}
              <span className="font-mono text-[var(--text-secondary)]">
                {activeRange.startDate === "all"
                  ? `全部历史 ~ ${activeRange.endDate}`
                  : activeRange.startDate === activeRange.endDate
                  ? activeRange.startDate
                  : `${activeRange.startDate} ~ ${activeRange.endDate}`}
              </span>{" "}
              · 已扫描 {scannedCount} 个 Claude 会话 + 区间活跃 Codex / T3
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
              {RANGE_OPTIONS.map((opt) => {
                const active = !followHeatmap && localPreset === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    data-testid={`insights-range-${opt.key}`}
                    onClick={() => selectLocalPreset(opt.key)}
                    className={`rounded-md px-2 py-1 font-medium transition ${
                      active
                        ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
            {!followHeatmap && localPreset === "custom" && (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  title="上一等长周期"
                  onClick={() => shiftCustomRange(-1)}
                  className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <ChevronLeft className="h-3 w-3" />
                </button>
                <input
                  type="date"
                  data-testid="insights-range-start"
                  aria-label="对话分析开始日期"
                  value={customStart}
                  min="2020-01-01"
                  max={customEnd}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (!isIsoDate(v) || v > customEnd) return;
                    setCustomStart(v);
                  }}
                  className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)] outline-none focus:border-[var(--accent-border)]"
                />
                <span className="text-[10px] text-[var(--text-muted)]">至</span>
                <input
                  type="date"
                  data-testid="insights-range-end"
                  aria-label="对话分析结束日期"
                  value={customEnd}
                  min={customStart}
                  max={todayIso()}
                  onChange={(e) => {
                    const v = e.target.value;
                    const capped = v > todayIso() ? todayIso() : v;
                    if (!isIsoDate(capped) || capped < customStart) return;
                    setCustomEnd(capped);
                  }}
                  className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)] outline-none focus:border-[var(--accent-border)]"
                />
                <button
                  type="button"
                  title="下一等长周期"
                  disabled={customEnd >= todayIso()}
                  onClick={() => shiftCustomRange(1)}
                  className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <ChevronRight className="h-3 w-3" />
                </button>
              </div>
            )}
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadAll()}
              className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] disabled:opacity-50"
              title="重新诊断"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>

        {/* Section A: Actionable Local Diagnostics */}
        <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
          {advices.map((a) => (
            <div
              key={a.id}
              className={`flex flex-col justify-between gap-2 rounded-xl border p-3.5 ${
                a.severity === "high"
                  ? "border-rose-500/35 bg-rose-500/6"
                  : a.severity === "medium"
                  ? "border-amber-500/35 bg-amber-500/6"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)]/60"
              }`}
            >
              <div>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                    {a.severity === "high" ? (
                      <Flame className="h-3.5 w-3.5 shrink-0 text-rose-500" />
                    ) : a.severity === "medium" ? (
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                    ) : (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                    )}
                    <span>{a.title}</span>
                  </div>
                  <span className="shrink-0 rounded-full bg-[var(--surface-panel)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-secondary)] ring-1 ring-[var(--border-hairline)]">
                    {a.metricBadge}
                  </span>
                </div>
                <p className="mt-1.5 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                  {a.detail}
                </p>
              </div>
              {a.action && (
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => handleAction(a.action!)}
                    className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--accent)] transition hover:brightness-110"
                  >
                    {a.action.label}
                    <ArrowUpRight className="h-3 w-3" />
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      </div>

      {/* Section B & C Grid: Top Sessions Leaderboard + Project ROI Matrix */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        {/* Top Token Sessions Leaderboard */}
        <div className="pm-card flex flex-col rounded-2xl border border-[var(--border-hairline)] p-5 xl:col-span-7">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                Top 烧 Token 会话榜（{activeRange.label}）
              </h3>
              <p className="text-[11px] text-[var(--text-muted)]">
                Claude 精确按区间聚合；Codex 为区间内活跃会话累计，T3 为活跃线程当前水位
              </p>
            </div>
            <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
              {(
                [
                  { id: "all", label: "全部" },
                  { id: "claude", label: "Claude" },
                  { id: "codex", label: "Codex" },
                  { id: "t3", label: "T3 水位" },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setEngineFilter(tab.id)}
                  className={`rounded-md px-2 py-0.5 font-medium transition ${
                    engineFilter === tab.id
                      ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          {loading && visibleSessions.length === 0 ? (
            <div className="py-10 text-center text-xs text-[var(--text-muted)]">
              正在汇总会话级 Token 账单…
            </div>
          ) : visibleSessions.length === 0 ? (
            <div className="py-10 text-center text-xs text-[var(--text-muted)]">
              该时间范围暂无会话消耗记录
            </div>
          ) : (
            <div className="divide-y divide-[var(--border-hairline)]">
              {visibleSessions.map((s, idx) => (
                <div
                  key={s.id}
                  className="group flex items-center gap-3 py-2.5 text-xs"
                >
                  <span className="w-5 shrink-0 font-mono text-[11px] font-semibold text-[var(--text-muted)]">
                    {String(idx + 1).padStart(2, "0")}
                  </span>
                  <span className="flex h-6 w-8 shrink-0 items-center justify-center rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] font-mono text-[10px] font-bold text-[var(--accent)]">
                    {engineShortTag(s.engine)}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span
                        className="truncate font-medium text-[var(--text-primary)]"
                        title={s.title}
                      >
                        {s.title}
                      </span>
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[10.5px] text-[var(--text-muted)]">
                      {s.projectId && onInspectProject ? (
                        <button
                          type="button"
                          onClick={() => onInspectProject(s.projectId!)}
                          className="font-medium text-[var(--text-secondary)] hover:text-[var(--accent)]"
                        >
                          {s.projectName}
                        </button>
                      ) : (
                        <span>{s.projectName}</span>
                      )}
                      {s.messages > 0 && <span>· {s.messages} 轮</span>}
                      {s.cacheHitRate != null && (
                        <span
                          className={
                            s.cacheHitRate < 0.65
                              ? "font-semibold text-rose-500"
                              : "text-emerald-600 dark:text-emerald-400"
                          }
                        >
                          · 缓存 {(s.cacheHitRate * 100).toFixed(0)}%
                        </span>
                      )}
                      {s.lastActiveTs > 0 && (
                        <span>· {formatRelativeTime(s.lastActiveTs)}</span>
                      )}
                    </div>
                  </div>
                  <div className="shrink-0 text-right font-mono">
                    <div className="font-semibold text-[var(--text-primary)]">
                      {s.isContextWindowOnly
                        ? formatContextTokensCompact(s.metricTokens)
                        : formatTokenCount(s.metricTokens)}
                    </div>
                    <div className="text-[10px] text-[var(--text-muted)]">
                      {s.isContextWindowOnly
                        ? "窗口水位"
                        : s.engine === "codex"
                        ? "会话累计"
                        : s.billedTokens != null
                        ? `新增 ${formatTokenCount(s.billedTokens)}`
                        : "累计"}
                    </div>
                  </div>
                  <button
                    type="button"
                    title="唤起/定位此会话"
                    onClick={() => void handleResumeSession(s)}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] opacity-70 transition group-hover:opacity-100 hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                  >
                    <Play className="h-3 w-3 fill-current" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Project Token vs Output ROI Matrix */}
        <div className="pm-card flex flex-col rounded-2xl border border-[var(--border-hairline)] p-5 xl:col-span-5">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h3 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                <TrendingUp className="h-4 w-4 text-[var(--accent)]" />
                项目投入产出比（ROI）
              </h3>
              <p className="text-[11px] text-[var(--text-muted)]">
                Token 消耗对照同期 Git 提交与已完成待改数
              </p>
            </div>
            <span
              title="产出分 = 完成待改×2 + Git提交 + 进展日志"
              className="text-[var(--text-muted)]"
            >
              <Info className="h-3.5 w-3.5" />
            </span>
          </div>

          {roiRows.length === 0 ? (
            <div className="py-10 text-center text-xs text-[var(--text-muted)]">
              暂无同期项目消耗与产出数据
            </div>
          ) : (
            <div className="divide-y divide-[var(--border-hairline)]">
              {roiRows.slice(0, 12).map((row) => {
                const vm = VERDICT_META[row.verdict];
                return (
                  <div
                    key={row.projectId}
                    onClick={() => onInspectProject?.(row.projectId)}
                    className="flex cursor-pointer items-center justify-between gap-2.5 py-2.5 text-xs transition hover:bg-[var(--surface-subtle)]/40 rounded-lg px-1.5 -mx-1.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-semibold text-[var(--text-primary)]">
                          {row.projectName}
                        </span>
                        <span
                          className={`shrink-0 rounded-md border px-1.5 py-0.2 text-[9.5px] font-semibold ${vm.cls}`}
                        >
                          {vm.label}
                        </span>
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-[var(--text-muted)]">
                        <span>提交 {row.commitCount}</span>
                        <span>· 待改完成 {row.completedChanges}</span>
                        <span>· 日志 {row.progressCount}</span>
                        {row.avgCacheHitRate != null && (
                          <span>
                            · 缓存 {(row.avgCacheHitRate * 100).toFixed(0)}%
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="shrink-0 text-right font-mono">
                      <div className="font-semibold text-[var(--text-primary)]">
                        {row.tokenTotal > 0
                          ? formatTokenCount(row.tokenTotal)
                          : "—"}
                      </div>
                      <div className="text-[10px] text-[var(--text-muted)]">
                        {row.tokensPerOutput != null
                          ? `${formatTokenCount(row.tokensPerOutput)}/产出`
                          : row.tokenTotal > 0
                          ? "暂无产出"
                          : "零消耗"}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
