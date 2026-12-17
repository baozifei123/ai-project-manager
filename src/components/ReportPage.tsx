import {
  Activity,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Copy,
  Download,
  Eye,
  FileBarChart2,
  Lightbulb,
  Pencil,
  RefreshCw,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, copyTextToClipboard } from "../api";
import type {
  AiEngine,
  AppSettings,
  CodexSessionEntry,
  PeriodReport,
  ProjectView,
} from "../types";
import { AgyQuotaCard } from "./AgyQuotaCard";
import { MarkdownPreview } from "./MarkdownPreview";
import type { DetailTab } from "./ProjectDetailPage";
import { TokenHeatmapCard } from "./TokenHeatmapCard";
import { TokenInsightsPanel } from "./TokenInsightsPanel";
import {
  buildCrossEngineTopSessions,
  buildProjectRoiRows,
  formatDiagnosticsMarkdown,
  generateTokenDiagnostics,
  type InsightsDateRange,
} from "../lib/tokenDiagnostics";
import {
  addDaysIso,
  dayCount,
  formatTokenCount,
  isIsoDate,
  todayIso,
} from "../lib/tokenHeatmap";

type EditorViewMode = "split" | "edit" | "preview";
type ReportSubTab = "report" | "analytics";

const DAY_PRESETS = [
  { days: 7, label: "近 7 天（周报）" },
  { days: 14, label: "近 14 天" },
  { days: 30, label: "近 30 天（月报）" },
  { days: 90, label: "近 90 天（季报）" },
];

export function ReportPage({
  projects = [],
  settings = null,
  enabledAiEngines = ["claude", "agy", "t3"],
  onOpenProject,
  onInspectProject,
  onOpenProjectTab,
  onOpenSessionsRadar,
  onOpenT3Thread,
  onToast,
}: {
  projects?: ProjectView[];
  settings?: AppSettings | null;
  enabledAiEngines?: AiEngine[];
  onOpenProject?: (id: string) => void;
  onInspectProject?: (id: string) => void;
  onOpenProjectTab?: (id: string, tab: DetailTab) => void;
  onOpenSessionsRadar?: () => void;
  onOpenT3Thread?: (threadId: string) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [subTab, setSubTab] = useState<ReportSubTab>(() => {
    try {
      const v = window.localStorage.getItem("ai-pm-report-subtab-v1");
      if (v === "report" || v === "analytics") return v;
    } catch {}
    return "report";
  });
  const [days, setDays] = useState<number>(() => {
    try {
      const v = Number(window.localStorage.getItem("ai-pm-report-days-v1"));
      if (v === 7 || v === 14 || v === 30 || v === 90) return v;
    } catch {}
    return 7;
  });
  const [reportRangeMode, setReportRangeMode] = useState<"preset" | "custom">("preset");
  const [reportCustomStart, setReportCustomStart] = useState<string>(() =>
    addDaysIso(todayIso(), -6)
  );
  const [reportCustomEnd, setReportCustomEnd] = useState<string>(() => todayIso());
  const [report, setReport] = useState<PeriodReport | null>(null);
  const [markdownDraft, setMarkdownDraft] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(true);
  const [appendingDiag, setAppendingDiag] = useState<boolean>(false);
  const [heatmapRange, setHeatmapRange] = useState<InsightsDateRange | null>(null);
  const [clearPinnedDayNonce, setClearPinnedDayNonce] = useState<number>(0);
  const [viewMode, setViewMode] = useState<EditorViewMode>(() => {
    try {
      const v = window.localStorage.getItem("ai-pm-report-view-mode-v1");
      if (v === "split" || v === "edit" || v === "preview") return v;
    } catch {}
    return "split";
  });
  const requestIdRef = useRef(0);

  useEffect(() => {
    try {
      window.localStorage.setItem("ai-pm-report-subtab-v1", subTab);
      window.localStorage.setItem("ai-pm-report-days-v1", String(days));
      window.localStorage.setItem("ai-pm-report-view-mode-v1", viewMode);
    } catch {}
  }, [subTab, days, viewMode]);

  const generate = useCallback(
    async (
      targetDays: number,
      customRange?: { startDate: string; endDate: string } | null
    ) => {
      const reqId = requestIdRef.current + 1;
      requestIdRef.current = reqId;
      setLoading(true);
      try {
        const span =
          customRange &&
          isIsoDate(customRange.startDate) &&
          isIsoDate(customRange.endDate)
            ? Math.max(1, dayCount(customRange.startDate, customRange.endDate))
            : targetDays;
        const res = await api.generatePeriodReport(
          span,
          customRange ?? undefined
        );
        if (requestIdRef.current !== reqId) return;
        setReport(res);
        setMarkdownDraft(res.markdown);
      } catch (err) {
        if (requestIdRef.current !== reqId) return;
        onToast(`生成复盘报告失败: ${String(err)}`, "error");
      } finally {
        if (requestIdRef.current === reqId) setLoading(false);
      }
    },
    [onToast]
  );

  useEffect(() => {
    if (subTab !== "report") return;
    if (reportRangeMode === "custom") {
      void generate(days, {
        startDate: reportCustomStart,
        endDate: reportCustomEnd,
      });
    } else {
      void generate(days, null);
    }
  }, [
    subTab,
    days,
    reportRangeMode,
    reportCustomStart,
    reportCustomEnd,
    generate,
  ]);

  const shiftReportCustomRange = (dir: -1 | 1) => {
    const today = todayIso();
    const span =
      isIsoDate(reportCustomStart) && isIsoDate(reportCustomEnd)
        ? Math.max(1, dayCount(reportCustomStart, reportCustomEnd))
        : 7;
    let nextEnd = addDaysIso(reportCustomEnd, dir * span);
    let nextStart = addDaysIso(reportCustomStart, dir * span);
    if (nextEnd > today) {
      nextEnd = today;
      nextStart = addDaysIso(today, -(span - 1));
    }
    if (nextStart < "2020-01-01") {
      nextStart = "2020-01-01";
    }
    setReportCustomStart(nextStart);
    setReportCustomEnd(nextEnd);
  };

  const handleCopy = async () => {
    try {
      await copyTextToClipboard(markdownDraft);
      onToast("已复制 Markdown 进展复盘报告到剪贴板", "success");
    } catch (err) {
      onToast(`复制失败: ${String(err)}`, "error");
    }
  };

  const handleExport = async () => {
    const defaultName = report
      ? `AI项目进展复盘-${report.sinceDate}-至-${report.untilDate}.md`
      : "AI项目进展复盘.md";
    const filePath = await api.pickSaveMarkdownFile(defaultName);
    if (!filePath) return;
    try {
      await api.writeTextFile(filePath, markdownDraft);
      onToast(`已导出报告到 ${filePath}`, "success");
    } catch (err) {
      onToast(`导出失败: ${String(err)}`, "error");
    }
  };

  const handleAppendDiagnostics = async () => {
    if (!report || appendingDiag) return;
    setAppendingDiag(true);
    try {
      const t3HomeOverride = settings?.t3codeHomePath?.trim() || null;
      const diagRange = {
        startDate: report.sinceDate,
        endDate: report.untilDate,
      };
      const [board, codex, t3] = await Promise.all([
        api.getTokenSessionLeaderboard(report.days || days, 20, diagRange).catch(() => null),
        enabledAiEngines.includes("codex")
          ? api.listCodexSessions(false).catch(() => [] as CodexSessionEntry[])
          : Promise.resolve([] as CodexSessionEntry[]),
        enabledAiEngines.includes("t3")
          ? api.getT3Overview(t3HomeOverride).catch(() => null)
          : Promise.resolve(null),
      ]);
      const claudeSessions = board?.sessions ?? [];
      const cross = buildCrossEngineTopSessions({
        claudeSessions,
        codexSessions: codex,
        t3Overview: t3,
        projects,
        settings,
        days: report.days || days,
        startDate: report.sinceDate,
        endDate: report.untilDate,
      });
      const roi = buildProjectRoiRows(report, claudeSessions);
      const advices = generateTokenDiagnostics({
        report,
        claudeSessions,
        crossSessions: cross,
        roiRows: roi,
        projects,
      });
      const section = formatDiagnosticsMarkdown({
        days: report.days || days,
        advices,
        topSessions: cross,
        roiRows: roi,
      });
      const marker = "## Token 效能诊断与省流建议";
      setMarkdownDraft((prev) => {
        const idx = prev.indexOf(marker);
        const base = idx >= 0 ? prev.slice(0, idx).trimEnd() : prev.trimEnd();
        return `${base}\n\n${section}`;
      });
      onToast("已将 Token 效能诊断与 Top 会话表附入周报", "success");
    } catch (err) {
      onToast(`生成诊断附录失败: ${String(err)}`, "error");
    } finally {
      setAppendingDiag(false);
    }
  };

  const hasTokenData = Boolean(
    report &&
      ((report.totalTokens ?? 0) > 0 || (report.totalTokenMessages ?? 0) > 0)
  );

  return (
    <div className="flex h-full flex-col overflow-hidden" data-testid="report-page">
      {/* Header */}
      <div className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 py-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-4">
            <div>
              <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight text-[var(--text-primary)]">
                <FileBarChart2 className="h-5 w-5 text-violet-500" />
                复盘与统计
              </h1>
              <p className="text-xs text-[var(--text-muted)]">
                {subTab === "report"
                  ? "按本地日历自动汇总指定区间内各项目的已完成待改项、进度日志、Git 提交与 Token 消耗"
                  : "查看全机 Token 消耗趋势、项目排行与模型配额监控"}
              </p>
            </div>

            <div className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1 text-xs">
              <button
                type="button"
                data-testid="report-subtab-report"
                onClick={() => setSubTab("report")}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
                  subTab === "report"
                    ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <FileBarChart2 className="h-3.5 w-3.5 text-violet-500" />
                进展周报
              </button>
              <button
                type="button"
                data-testid="report-subtab-analytics"
                onClick={() => setSubTab("analytics")}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
                  subTab === "analytics"
                    ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Activity className="h-3.5 w-3.5 text-[var(--accent)]" />
                Token 与配额
              </button>
            </div>
          </div>

          {subTab === "report" && (
            <div className="flex flex-wrap items-center gap-2">
              {DAY_PRESETS.map((p) => (
                <button
                  key={p.days}
                  type="button"
                  data-testid={`report-preset-${p.days}`}
                  onClick={() => {
                    setReportRangeMode("preset");
                    setDays(p.days);
                  }}
                  className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                    reportRangeMode === "preset" && days === p.days
                      ? "border-violet-500/50 bg-violet-500/12 text-violet-700 dark:text-violet-300"
                      : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                  }`}
                >
                  {p.label}
                </button>
              ))}
              <button
                type="button"
                data-testid="report-preset-custom"
                onClick={() => {
                  if (reportRangeMode !== "custom" && report) {
                    if (isIsoDate(report.sinceDate) && isIsoDate(report.untilDate)) {
                      setReportCustomStart(report.sinceDate);
                      setReportCustomEnd(report.untilDate);
                    }
                  }
                  setReportRangeMode("custom");
                }}
                className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                  reportRangeMode === "custom"
                    ? "border-violet-500/50 bg-violet-500/12 text-violet-700 dark:text-violet-300"
                    : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                }`}
              >
                自定义
              </button>
              {reportRangeMode === "custom" && (
                <div className="inline-flex items-center gap-1">
                  <button
                    type="button"
                    title="上一等长周期"
                    onClick={() => shiftReportCustomRange(-1)}
                    className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                  </button>
                  <input
                    type="date"
                    data-testid="report-custom-start"
                    aria-label="复盘开始日期"
                    value={reportCustomStart}
                    min="2020-01-01"
                    max={reportCustomEnd}
                    onChange={(e) => {
                      const v = e.target.value;
                      if (!isIsoDate(v) || v > reportCustomEnd) return;
                      setReportCustomStart(v);
                    }}
                    className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-1 font-mono text-[11px] text-[var(--text-secondary)] outline-none focus:border-violet-500/60"
                  />
                  <span className="text-[10px] text-[var(--text-muted)]">至</span>
                  <input
                    type="date"
                    data-testid="report-custom-end"
                    aria-label="复盘结束日期"
                    value={reportCustomEnd}
                    min={reportCustomStart}
                    max={todayIso()}
                    onChange={(e) => {
                      const v = e.target.value;
                      const capped = v > todayIso() ? todayIso() : v;
                      if (!isIsoDate(capped) || capped < reportCustomStart) return;
                      setReportCustomEnd(capped);
                    }}
                    className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-1 font-mono text-[11px] text-[var(--text-secondary)] outline-none focus:border-violet-500/60"
                  />
                  <button
                    type="button"
                    title="下一等长周期"
                    disabled={reportCustomEnd >= todayIso()}
                    onClick={() => shiftReportCustomRange(1)}
                    className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
              <button
                type="button"
                onClick={() =>
                  void generate(
                    days,
                    reportRangeMode === "custom"
                      ? { startDate: reportCustomStart, endDate: reportCustomEnd }
                      : null
                  )
                }
                disabled={loading}
                className="rounded-lg border border-[var(--border-hairline)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                title="重新汇总"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
                />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Body */}
      {subTab === "analytics" ? (
        <div
          data-testid="report-analytics-pane"
          className="flex-1 space-y-4 overflow-y-auto p-6"
        >
          <TokenHeatmapCard
            onOpenProject={(id) => (onInspectProject ?? onOpenProject)?.(id)}
            onEffectiveRangeChange={setHeatmapRange}
            clearPinnedDayNonce={clearPinnedDayNonce}
          />
          <TokenInsightsPanel
            projects={projects}
            settings={settings}
            enabledAiEngines={enabledAiEngines}
            syncedRange={heatmapRange}
            onClearPinnedDay={() => setClearPinnedDayNonce((n) => n + 1)}
            onInspectProject={onInspectProject ?? onOpenProject}
            onOpenProjectTab={onOpenProjectTab}
            onOpenSessionsRadar={onOpenSessionsRadar}
            onOpenT3Thread={onOpenT3Thread}
            onToast={onToast}
          />
          {enabledAiEngines.includes("agy") && (
            <AgyQuotaCard onToast={onToast} />
          )}
        </div>
      ) : (
      <div className="flex flex-1 flex-col gap-4 overflow-y-auto p-6">
        {/* KPI Strip */}
        {report && (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
            {[
              { label: "活跃项目", val: `${report.activeProjectCount} 个` },
              {
                label: "已完成待改项",
                val: `${report.totalCompletedChanges} 项`,
              },
              { label: "进度日志", val: `${report.totalProgressEntries} 条` },
              { label: "Git 提交", val: `${report.totalCommits} 次` },
              {
                label: "Claude Token（含缓存）",
                val: hasTokenData
                  ? formatTokenCount(report.totalTokens ?? 0)
                  : "无本地记录",
                sub:
                  hasTokenData && report.tokenCacheHitRate != null
                    ? `仅新增 ${formatTokenCount(
                        report.totalBilledTokens ?? 0
                      )} · 缓存读 ${(
                        Math.round(report.tokenCacheHitRate * 1000) / 10
                      ).toFixed(1)}%`
                    : `${report.sinceDate} ~ ${report.untilDate}`,
              },
            ].map((card) => (
              <div
                key={card.label}
                className="pm-card rounded-xl border border-[var(--border-hairline)] px-4 py-3"
              >
                <div className="text-[11px] text-[var(--text-muted)]">
                  {card.label}
                </div>
                <div className="mt-1 font-mono text-lg font-semibold text-[var(--text-primary)]">
                  {card.val}
                </div>
                {card.sub && (
                  <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--text-muted)]">
                    {card.sub}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        {/* Markdown Editor / Preview */}
        <div className="pm-card flex min-h-[420px] flex-1 flex-col overflow-hidden rounded-xl border border-[var(--border-hairline)]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-4 py-2.5">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-[var(--text-secondary)]">
                Markdown 报告
              </span>
              {report && (
                <span className="font-mono text-[11px] text-[var(--text-muted)]">
                  {report.sinceDate} ~ {report.untilDate}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
                {(
                  [
                    ["edit", "编辑", Pencil],
                    ["split", "分栏", Columns2],
                    ["preview", "预览", Eye],
                  ] as const
                ).map(([mode, label, Icon]) => (
                  <button
                    key={mode}
                    type="button"
                    data-testid={`report-view-${mode}`}
                    onClick={() => setViewMode(mode)}
                    className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-medium transition ${
                      viewMode === mode
                        ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <Icon className="h-3 w-3" />
                    {label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => void handleAppendDiagnostics()}
                disabled={loading || appendingDiag || !report}
                title="把本周期本地规则诊断、Top 5 高耗会话与项目 ROI 附入 Markdown 周报"
                className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-xs font-medium text-amber-700 transition hover:bg-amber-500/18 disabled:opacity-50 dark:text-amber-300"
              >
                <Lightbulb className="h-3.5 w-3.5" />
                {appendingDiag ? "诊断中..." : "附入效能诊断"}
              </button>
              <button
                type="button"
                onClick={handleCopy}
                disabled={loading}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
              >
                <Copy className="h-3.5 w-3.5" />
                一键复制
              </button>
              <button
                type="button"
                onClick={handleExport}
                disabled={loading}
                className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-violet-700"
              >
                <Download className="h-3.5 w-3.5" />
                导出 .md 文件
              </button>
            </div>
          </div>

          {loading && !report ? (
            <div className="flex flex-1 items-center justify-center py-16 text-xs text-[var(--text-muted)]">
              正在并发汇总所有项目的 Git 提交、进度、待改项与 Token 消耗...
            </div>
          ) : (
            <div
              className={`grid flex-1 overflow-hidden ${
                viewMode === "split" ? "grid-cols-1 lg:grid-cols-2" : "grid-cols-1"
              } ${loading ? "opacity-55 transition-opacity" : ""}`}
            >
              {viewMode !== "preview" && (
                <textarea
                  data-testid="report-markdown-editor"
                  value={markdownDraft}
                  onChange={(e) => setMarkdownDraft(e.target.value)}
                  className={`min-h-[380px] w-full flex-1 resize-none bg-transparent p-4 font-mono text-xs leading-relaxed text-[var(--text-primary)] focus:outline-none ${
                    viewMode === "split"
                      ? "border-b border-[var(--border-hairline)] lg:border-r lg:border-b-0"
                      : ""
                  }`}
                />
              )}
              {viewMode !== "edit" && (
                <div
                  data-testid="report-markdown-preview"
                  className="min-h-[380px] overflow-y-auto bg-[var(--surface-base)]/30 p-5"
                >
                  <MarkdownPreview content={markdownDraft} />
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      )}
    </div>
  );
}
