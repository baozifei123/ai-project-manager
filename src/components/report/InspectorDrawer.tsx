import { RadarChart } from "../charts";
import {
  Archive,
  ArrowUpRight,
  GitBranch,
  Pin,
  Play,
  Send,
  Sparkles,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import { engineShortTag } from "../../lib/aiEngine";
import { formatRelativeTime } from "../../lib/promptBundle";
import {
  getProjectLensScore,
  VALUE_TIER_OPTIONS,
  valueTierLabel,
} from "../../lib/rankingMarkdown";
import { detectProjectRemediationIssues } from "../../lib/remediationPrompt";
import { formatTokenCount } from "../../lib/tokenHeatmap";
import type {
  AiEngine,
  LensScore,
  LifecycleStage,
  PeriodReportProjectItem,
  ProjectRankingLens,
  ProjectRankRecord,
  ProjectValueTier,
  ProjectView,
  SessionDrilldownItem,
  SessionRankRecord,
} from "../../types";
import type { DetailTab } from "../ProjectDetailPage";

export type InspectorTarget =
  | {
      kind: "project";
      project: ProjectRankRecord;
      reportItem?: PeriodReportProjectItem | null;
      lens?: ProjectRankingLens;
    }
  | {
      kind: "session";
      session: SessionRankRecord;
    };

interface InspectorDrawerProps {
  target: InspectorTarget | null;
  projects?: ProjectView[];
  t3HomeOverride: string | null;
  onClose: () => void;
  onInspectProject?: (projectId: string) => void;
  onOpenProjectTab?: (projectId: string, tab: DetailTab) => void;
  onOpenT3Thread?: (threadId: string) => void;
  onOpenRemediation?: (projectId: string) => void;
  onJumpToProjectSessions?: (projectName: string) => void;
  onMutated: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

const STAGE_ACTIONS: { stage: LifecycleStage; label: string }[] = [
  { stage: "active", label: "进行中" },
  { stage: "standby", label: "转待命" },
  { stage: "archived", label: "归档" },
];

const LENS_TABS: { id: ProjectRankingLens; label: string }[] = [
  { id: "value", label: "价值" },
  { id: "potential", label: "潜力" },
  { id: "roi", label: "ROI" },
  { id: "health", label: "健康" },
  { id: "risk", label: "风险" },
  { id: "archived", label: "归档复盘" },
];

function toneClass(tone: string): string {
  switch (tone) {
    case "positive":
      return "text-emerald-600 dark:text-emerald-400";
    case "warning":
      return "text-amber-600 dark:text-amber-400";
    case "negative":
      return "text-rose-600 dark:text-rose-400";
    default:
      return "text-[var(--text-muted)]";
  }
}

function renderLensBlock(title: string, lens: LensScore) {
  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-[var(--text-primary)]">
          {title}
        </span>
        <div className="flex items-center gap-2 font-mono text-xs tabular-nums">
          <span className="rounded-md bg-[var(--surface-subtle)] px-1.5 py-0.5 font-semibold text-[var(--text-primary)]">
            {lens.grade}
          </span>
          <span className="font-semibold text-[var(--text-primary)]">
            {lens.score}
          </span>
        </div>
      </div>
      {lens.verdict && (
        <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
          {lens.verdict}
        </p>
      )}
      {lens.factors.length > 0 && (
        <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/50">
          {lens.factors.map((f) => (
            <div
              key={f.key}
              className="flex items-start justify-between gap-3 px-3 py-2 text-[11.5px]"
            >
              <div className="min-w-0">
                <div className="font-medium text-[var(--text-primary)]">
                  {f.label}
                </div>
                {f.detail && (
                  <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                    {f.detail}
                  </div>
                )}
              </div>
              <span
                className={`shrink-0 font-mono text-[11px] font-medium tabular-nums ${toneClass(
                  f.tone
                )}`}
              >
                {f.points >= 0 ? `+${f.points}` : f.points}
                {f.maxPoints > 0 ? `/${f.maxPoints}` : ""}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function InspectorDrawer({
  target,
  projects = [],
  t3HomeOverride,
  onClose,
  onInspectProject,
  onOpenProjectTab,
  onOpenT3Thread,
  onOpenRemediation,
  onJumpToProjectSessions,
  onMutated,
  onToast,
}: InspectorDrawerProps) {
  const [activeLens, setActiveLens] = useState<ProjectRankingLens>("value");
  const [memoText, setMemoText] = useState<string>("");
  const [expandCommits, setExpandCommits] = useState<boolean>(false);
  const [expandAllSessions, setExpandAllSessions] = useState<boolean>(false);
  const [busy, setBusy] = useState<string | null>(null);

  const targetProjectId =
    target?.kind === "project" ? target.project.projectId : null;
  useEffect(() => {
    setExpandAllSessions(false);
  }, [targetProjectId]);

  const projectViewById = useMemo(
    () => new Map(projects.map((pv) => [pv.id, pv])),
    [projects]
  );

  useEffect(() => {
    if (target?.kind === "project") {
      const next =
        target.lens && target.lens !== "burn" ? target.lens : "value";
      setActiveLens(next);
      setMemoText("");
      setExpandCommits(false);
    }
  }, [target]);

  useEffect(() => {
    if (!target) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [target, onClose]);

  if (!target) return null;

  const handleResumeSession = async (
    s: Pick<
      SessionRankRecord | SessionDrilldownItem,
      "engine" | "title" | "t3ThreadId" | "projectPath" | "sessionId"
    >,
    fallbackProjectId?: string | null
  ) => {
    try {
      if (s.engine === "t3" && s.t3ThreadId) {
        if (onOpenT3Thread) {
          onOpenT3Thread(s.t3ThreadId);
        } else {
          await api.focusT3AppWindow(t3HomeOverride, s.projectPath, s.t3ThreadId);
        }
        onToast(`已聚焦 T3 线程：${s.title}`, "success");
        return;
      }
      if (!s.projectPath || !s.sessionId) {
        if (fallbackProjectId) onInspectProject?.(fallbackProjectId);
        return;
      }
      if (s.engine === "claude") {
        await api.openClaudeSessionSmart(s.projectPath, s.sessionId, null);
        onToast(`已唤起 Claude 会话：${s.title}`, "success");
      } else if (s.engine === "codex") {
        await api.openCodexResumeTerminal(s.projectPath, s.sessionId);
        onToast(`已唤起 Codex 会话：${s.title}`, "success");
      } else if (s.engine === "agy") {
        await api.openAgyResumeTerminal(s.projectPath, s.sessionId);
        onToast(`已唤起 AGY 会话：${s.title}`, "success");
      }
    } catch (err) {
      onToast(String(err), "error");
    }
  };

  if (target.kind === "session") {
    const s = target.session;
    const canResume = Boolean(
      (s.engine === "t3" && s.t3ThreadId) || (s.projectPath && s.sessionId)
    );

    const handleArchiveT3 = async () => {
      if (!s.t3ThreadId || busy) return;
      setBusy("archive-t3");
      try {
        const rep = await api.runT3ThreadBatch({
          homeOverride: t3HomeOverride,
          threadIds: [s.t3ThreadId],
          action: "archive",
          skipRunning: true,
        });
        if (rep.succeeded > 0) {
          onToast(`已归档 T3 线程：${s.title}`, "success");
          onMutated();
        } else {
          onToast(
            rep.items[0]?.detail || "跳过归档（线程可能正在运行中）",
            "info"
          );
        }
      } catch (err) {
        onToast(`归档失败: ${String(err)}`, "error");
      } finally {
        setBusy(null);
      }
    };

    return (
      <div
        data-testid="report-inspector-drawer"
        className="fixed inset-0 z-40 flex justify-end bg-black/30 backdrop-blur-[1px]"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <aside className="flex h-full w-[min(460px,92vw)] flex-col border-l border-[var(--border-strong)] bg-[var(--surface-panel)] shadow-2xl">
          <div className="flex items-start justify-between gap-3 border-b border-[var(--border-hairline)] px-5 py-4">
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
                <span className="font-mono uppercase">
                  {engineShortTag(s.engine as AiEngine)}
                </span>
                {s.model && <span className="truncate font-mono">{s.model}</span>}
                {s.isArchived && (
                  <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5">
                    已归档
                  </span>
                )}
              </div>
              <h3 className="mt-1 text-sm font-semibold text-[var(--text-primary)]">
                {s.title}
              </h3>
              {s.projectId ? (
                <button
                  type="button"
                  onClick={() => onInspectProject?.(s.projectId!)}
                  className="mt-1 inline-flex items-center gap-1 text-xs text-[var(--accent)] hover:underline"
                >
                  {s.projectName}
                  <ArrowUpRight className="h-3 w-3" />
                </button>
              ) : (
                <span className="mt-1 block text-xs text-[var(--text-muted)]">
                  {s.projectName || "未归属目录"}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭检视面板"
              className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4 text-xs">
            {/* Primary Actions */}
            <div className="flex flex-wrap items-center gap-2">
              {canResume && (
                <button
                  type="button"
                  onClick={() => void handleResumeSession(s, s.projectId)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 font-medium text-white transition hover:bg-[var(--accent-solid-hover)]"
                >
                  <Play className="h-3 w-3" />
                  {s.engine === "t3" ? "聚焦 T3 线程" : "唤起继续对话"}
                </button>
              )}
              {s.engine === "t3" && s.t3ThreadId && !s.isArchived && (
                <button
                  type="button"
                  disabled={busy === "archive-t3"}
                  onClick={() => void handleArchiveT3()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  <Archive className="h-3.5 w-3.5" />
                  归档线程
                </button>
              )}
            </div>

            {/* Key Metrics */}
            <div className="grid grid-cols-2 gap-2.5">
              <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/60 px-3 py-2.5">
                <div className="text-[11px] text-[var(--text-muted)]">消耗 Token</div>
                <div className="mt-1 font-mono text-base font-semibold tabular-nums text-[var(--text-primary)]">
                  {s.metricTokens > 0 ? formatTokenCount(s.metricTokens) : "—"}
                </div>
                {s.billedTokens !== null && s.billedTokens > 0 && (
                  <div className="mt-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                    新增 {formatTokenCount(s.billedTokens)}
                  </div>
                )}
              </div>
              <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/60 px-3 py-2.5">
                <div className="text-[11px] text-[var(--text-muted)]">
                  缓存命中 / 轮次
                </div>
                <div className="mt-1 font-mono text-base font-semibold tabular-nums text-[var(--text-primary)]">
                  {s.cacheHitRate !== null
                    ? `${Math.round(s.cacheHitRate * 100)}%`
                    : "—"}
                  <span className="ml-2 text-xs font-normal text-[var(--text-muted)]">
                    {s.messages > 0 ? `${s.messages} 轮` : `${s.activityUnits} ${s.activityUnitLabel}`}
                  </span>
                </div>
                <div className="mt-0.5 text-[10.5px] text-[var(--text-muted)]">
                  最近活跃{" "}
                  {s.lastActiveTs > 0
                    ? formatRelativeTime(new Date(s.lastActiveTs * 1000).toISOString())
                    : "—"}
                </div>
              </div>
            </div>

            {s.notePreview && (
              <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/50 px-3 py-2.5 text-[11.5px] text-[var(--text-secondary)]">
                <div className="mb-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                  会话备注
                </div>
                {s.notePreview}
              </div>
            )}

            {renderLensBlock("膨胀与上下文风险", s.bloat)}
            {renderLensBlock("效率与纪律", s.discipline)}
          </div>
        </aside>
      </div>
    );
  }

  // Project Inspector
  const p = target.project;
  const rep = target.reportItem ?? null;
  const pv = projectViewById.get(p.projectId) ?? null;
  const activeScore = getProjectLensScore(p, activeLens);
  const riskKeys = new Set(p.risk.factors.map((f) => f.key));
  const hasFixableRisk =
    riskKeys.has("dirty_git") ||
    riskKeys.has("needs_review") ||
    riskKeys.has("ai_init_missing") ||
    riskKeys.has("ai_init_stale");

  const remediationIssueCount = pv
    ? detectProjectRemediationIssues({
        project: pv,
        rank: p,
        reportItem: rep,
      }).issues.length
    : 0;

  const nextChange = pv?.nextChange ?? null;
  const dirtyCount = pv?.health?.git?.dirtyCount ?? 0;
  const aheadCount = pv?.delivery?.aheadCount ?? 0;
  const lastCommitSubject = pv?.health?.git?.lastCommitSubject?.trim() || null;
  const lastPromptPreview = pv?.claudeActivity?.lastPromptPreview?.trim() || null;
  const commitSubjects = rep?.commitSubjects ?? [];
  const completedChanges = rep?.completedChanges ?? [];
  const progressEntries = rep?.progressEntries ?? [];
  const hasContextRecall = Boolean(
    nextChange ||
      dirtyCount > 0 ||
      aheadCount > 0 ||
      lastPromptPreview ||
      commitSubjects.length > 0 ||
      completedChanges.length > 0 ||
      progressEntries.length > 0 ||
      lastCommitSubject
  );

  const handleSetStage = async (stage: LifecycleStage) => {
    if (busy || p.stage === stage) return;
    setBusy(`stage-${stage}`);
    try {
      await api.updateProject({ id: p.projectId, stage });
      const label = STAGE_ACTIONS.find((a) => a.stage === stage)?.label ?? stage;
      onToast(`已将「${p.projectName}」调整为「${label}」`, "success");
      onMutated();
    } catch (err) {
      onToast(`更新阶段失败: ${String(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const handleTogglePin = async () => {
    if (busy) return;
    setBusy("pin");
    try {
      await api.updateProject({ id: p.projectId, isPinned: !p.isPinned });
      onToast(
        p.isPinned ? `已取消置顶「${p.projectName}」` : `已置顶「${p.projectName}」`,
        "success"
      );
      onMutated();
    } catch (err) {
      onToast(`更新置顶失败: ${String(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const handleSetTier = async (tier: ProjectValueTier | null) => {
    if (busy) return;
    setBusy("tier");
    try {
      await api.setProjectValueTier(p.projectId, tier);
      onToast(
        tier
          ? `已标定价值档位为「${valueTierLabel(tier)}」`
          : "已恢复自动客观评估",
        "success"
      );
      onMutated();
    } catch (err) {
      onToast(`更新档位失败: ${String(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const handleAddMemo = async () => {
    const trimmed = memoText.trim();
    if (!trimmed || busy) return;
    setBusy("memo");
    try {
      await api.addProgressEntry(p.projectId, trimmed);
      setMemoText("");
      onToast(`已写入「${p.projectName}」进展日志`, "success");
      onMutated();
    } catch (err) {
      onToast(`写入复盘备忘失败: ${String(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const handleFixRisk = () => {
    if (onOpenProjectTab) {
      if (riskKeys.has("dirty_git") || riskKeys.has("needs_review")) {
        onOpenProjectTab(p.projectId, "git_workflow");
        return;
      }
      if (riskKeys.has("ai_init_missing") || riskKeys.has("ai_init_stale")) {
        onOpenProjectTab(p.projectId, "ai_profile");
        return;
      }
    }
    onInspectProject?.(p.projectId);
  };

  return (
    <div
      data-testid="report-inspector-drawer"
      className="fixed inset-0 z-40 flex justify-end bg-black/30 backdrop-blur-[1px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside className="flex h-full w-[min(480px,94vw)] flex-col border-l border-[var(--border-strong)] bg-[var(--surface-panel)] shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border-hairline)] px-5 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="truncate text-[15px] font-semibold text-[var(--text-primary)]">
                {p.projectName}
              </h3>
              {p.groupName && (
                <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[11px] text-[var(--text-muted)]">
                  {p.groupName}
                </span>
              )}
              {p.isNewInPeriod && (
                <span className="rounded bg-emerald-500/12 px-1.5 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:text-emerald-400">
                  本期新增
                </span>
              )}
            </div>
            {p.currentFocus && (
              <p className="mt-1 truncate text-xs text-[var(--text-muted)]">
                {p.currentFocus}
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => onInspectProject?.(p.projectId)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
            >
              详情页
              <ArrowUpRight className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭检视面板"
              className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4 text-xs">
          <section aria-label="项目五维能力">
            <RadarChart axes={[
              { label: "价值", score: p.value.score },
              { label: "ROI", score: p.roi.score },
              { label: "健康", score: p.health.score },
              { label: "潜力", score: p.potential.score },
              { label: "稳健", score: 100 - p.risk.score, hint: "100 减去风险分" },
            ]} />
          </section>
          {/* 1. Quick Review Decision Bar (Anti-Amnesia Closure) */}
          <div className="space-y-2.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)]/50 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-[var(--text-muted)]">
                复盘拍板
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                {STAGE_ACTIONS.map((a) => {
                  const current = p.stage === a.stage;
                  return (
                    <button
                      key={a.stage}
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void handleSetStage(a.stage)}
                      className={`rounded-md border px-2 py-1 text-[11px] font-medium transition ${
                        current
                          ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                          : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {a.label}
                    </button>
                  );
                })}
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void handleTogglePin()}
                  title={p.isPinned ? "取消置顶" : "置顶该项目"}
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition ${
                    p.isPinned
                      ? "border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-300"
                      : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Pin className="h-3 w-3" />
                  {p.isPinned ? "已置顶" : "置顶"}
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-2.5">
              <span className="text-[11px] font-medium text-[var(--text-muted)]">
                价值档位
              </span>
              <div className="flex flex-wrap items-center gap-1">
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void handleSetTier(null)}
                  className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                    p.valueTier === null
                      ? "bg-[var(--surface-panel)] text-[var(--text-primary)] ring-1 ring-[var(--border-strong)]"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  自动
                </button>
                {VALUE_TIER_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void handleSetTier(opt.value)}
                    className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                      p.valueTier === opt.value
                        ? "bg-[var(--accent-soft)] text-[var(--accent)] ring-1 ring-[var(--accent-border)]"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {(hasFixableRisk || (remediationIssueCount > 0 && onOpenRemediation)) && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-2">
                {remediationIssueCount > 0 && onOpenRemediation ? (
                  <button
                    type="button"
                    data-testid="inspector-remediation-btn"
                    onClick={() => onOpenRemediation(p.projectId)}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent)] transition hover:brightness-95"
                  >
                    <Sparkles className="h-3 w-3" />
                    AI 整改提示词 ({remediationIssueCount})
                  </button>
                ) : (
                  <span />
                )}
                {hasFixableRisk && (
                  <button
                    type="button"
                    onClick={handleFixRisk}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-700 hover:underline dark:text-amber-400"
                  >
                    <Wrench className="h-3 w-3" />
                    跳转处理风险项
                  </button>
                )}
              </div>
            )}
          </div>

          {/* 2. Key Metrics Strip */}
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/50 px-3 py-2">
              <div className="text-[10.5px] text-[var(--text-muted)]">本期提交</div>
              <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-[var(--text-primary)]">
                {rep?.commitCount ?? p.periodCommits}
              </div>
              {rep && ((rep.linesAdded ?? 0) > 0 || (rep.linesDeleted ?? 0) > 0) && (
                <div className="mt-0.5 font-mono text-[10px] tabular-nums text-[var(--text-muted)]">
                  +{rep.linesAdded ?? 0} / -{rep.linesDeleted ?? 0}
                </div>
              )}
            </div>
            <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/50 px-3 py-2">
              <div className="text-[10.5px] text-[var(--text-muted)]">算力 / 会话</div>
              <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-[var(--text-primary)]">
                {p.periodTokens > 0 ? formatTokenCount(p.periodTokens) : "0"}
              </div>
              <div className="mt-0.5 font-mono text-[10px] tabular-nums text-[var(--text-muted)]">
                {p.sessionCountInRange} 次会话
                {p.avgCacheHitRate !== null
                  ? ` · 缓存 ${Math.round(p.avgCacheHitRate * 100)}%`
                  : ""}
              </div>
            </div>
            <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/50 px-3 py-2">
              <div className="text-[10.5px] text-[var(--text-muted)]">闲置 / 待改</div>
              <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-[var(--text-primary)]">
                {p.idleDays !== null ? `${p.idleDays} 天` : "—"}
              </div>
              <div className="mt-0.5 font-mono text-[10px] tabular-nums text-[var(--text-muted)]">
                未结 {p.lifetimeOpenChanges} · 已完 {p.lifetimeDoneChanges}
              </div>
            </div>
          </div>

          {/* 3. Context Recall ("上次停在哪 & 本期干了啥") */}
          {hasContextRecall && (
            <div
              data-testid="inspector-context-recall"
              className="space-y-2.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)]/45 p-3.5"
            >
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-[var(--text-muted)]">
                  上次停在哪 &amp; 本期干了啥
                </span>
                {(dirtyCount > 0 || aheadCount > 0) && onOpenProjectTab && (
                  <button
                    type="button"
                    onClick={() => onOpenProjectTab(p.projectId, "git_workflow")}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-700 hover:underline dark:text-amber-400"
                  >
                    <GitBranch className="h-3 w-3" />
                    去 Git 收尾
                  </button>
                )}
              </div>

              {(dirtyCount > 0 || aheadCount > 0) && (
                <div className="flex flex-wrap items-center gap-2 rounded-lg bg-amber-500/8 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-300">
                  {dirtyCount > 0 && <span>{dirtyCount} 个未提交改动</span>}
                  {dirtyCount > 0 && aheadCount > 0 && <span>·</span>}
                  {aheadCount > 0 && <span>{aheadCount} 个待推送提交</span>}
                  {pv?.health?.git?.branch && (
                    <span className="font-mono text-[10.5px] opacity-80">
                      ({pv.health.git.branch})
                    </span>
                  )}
                </div>
              )}

              {nextChange && (
                <div className="flex items-start justify-between gap-2 text-[11.5px]">
                  <div className="min-w-0">
                    <span className="mr-1.5 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent)]">
                      {nextChange.status === "in_progress" ? "进行中" : "下一步"}
                    </span>
                    <span className="text-[var(--text-primary)]">
                      {nextChange.title}
                    </span>
                  </div>
                </div>
              )}

              {lastPromptPreview && (
                <div className="truncate text-[11px] text-[var(--text-muted)]">
                  最近提问：{lastPromptPreview}
                </div>
              )}

              {completedChanges.length > 0 && (
                <div className="space-y-1 border-t border-[var(--border-hairline)] pt-2">
                  <div className="text-[10.5px] font-medium text-[var(--text-muted)]">
                    本期完成待改 ({completedChanges.length})
                  </div>
                  <ul className="space-y-0.5 text-[11.5px] text-[var(--text-secondary)]">
                    {completedChanges.slice(0, 4).map((item, idx) => (
                      <li key={idx} className="truncate">
                        · {item}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {progressEntries.length > 0 && (
                <div className="space-y-1 border-t border-[var(--border-hairline)] pt-2">
                  <div className="text-[10.5px] font-medium text-[var(--text-muted)]">
                    本期进展日志 ({progressEntries.length})
                  </div>
                  <ul className="space-y-0.5 text-[11.5px] text-[var(--text-secondary)]">
                    {progressEntries.slice(0, 3).map((entry, idx) => (
                      <li key={idx} className="line-clamp-2">
                        · {entry}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {commitSubjects.length > 0 ? (
                <div className="space-y-1 border-t border-[var(--border-hairline)] pt-2">
                  <div className="flex items-center justify-between text-[10.5px] font-medium text-[var(--text-muted)]">
                    <span>本期提交摘要 ({commitSubjects.length})</span>
                    {commitSubjects.length > 3 && (
                      <button
                        type="button"
                        onClick={() => setExpandCommits((v) => !v)}
                        className="text-[var(--accent)] hover:underline"
                      >
                        {expandCommits ? "收起" : `展开全部`}
                      </button>
                    )}
                  </div>
                  <ul className="space-y-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                    {(expandCommits
                      ? commitSubjects.slice(0, 12)
                      : commitSubjects.slice(0, 3)
                    ).map((subj, idx) => (
                      <li key={idx} className="truncate">
                        · {subj}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                lastCommitSubject && (
                  <div className="truncate border-t border-[var(--border-hairline)] pt-2 font-mono text-[11px] text-[var(--text-muted)]">
                    最近一次提交：{lastCommitSubject}
                  </div>
                )
              )}
            </div>
          )}

          {/* 4. One-Line Review Memo */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleAddMemo();
            }}
            className="flex items-center gap-2"
          >
            <input
              type="text"
              value={memoText}
              onChange={(e) => setMemoText(e.target.value)}
              placeholder="随手记一条复盘备忘或下次接续点（写入进展日志）..."
              className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)]"
            />
            <button
              type="submit"
              disabled={!memoText.trim() || busy === "memo"}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)] disabled:opacity-45"
            >
              <Send className="h-3 w-3" />
              记入日志
            </button>
          </form>

          {/* 4. Transparent Score Breakdown */}
          <div className="space-y-3 border-t border-[var(--border-hairline)] pt-4">
            <div className="flex flex-wrap items-center gap-1">
              {LENS_TABS.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setActiveLens(t.id)}
                  className={`rounded-md px-2 py-1 text-[11px] font-medium transition ${
                    activeLens === t.id
                      ? "bg-[var(--surface-subtle)] text-[var(--text-primary)]"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
            {activeScore &&
              renderLensBlock(
                `${LENS_TABS.find((t) => t.id === activeLens)?.label ?? ""}评分拆解`,
                activeScore
              )}
          </div>

          {/* 5. Top Sessions in Project */}
          {p.topSessions.length > 0 && (
            <div className="space-y-2 border-t border-[var(--border-hairline)] pt-4">
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-medium text-[var(--text-primary)]">
                  近期关键会话（{p.topSessions.length}）
                </div>
                {onJumpToProjectSessions && (
                  <button
                    type="button"
                    onClick={() => onJumpToProjectSessions(p.projectName)}
                    className="inline-flex items-center gap-0.5 text-[11px] font-medium text-[var(--accent)] hover:underline"
                  >
                    会话榜查看全部
                    <ArrowUpRight className="h-3 w-3" />
                  </button>
                )}
              </div>
              <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/40">
                {(expandAllSessions
                  ? p.topSessions
                  : p.topSessions.slice(0, 5)
                ).map((s) => {
                  const canResume = Boolean(
                    (s.engine === "t3" && s.t3ThreadId) ||
                      (s.projectPath && s.sessionId)
                  );
                  return (
                    <div
                      key={s.id}
                      className="flex items-center justify-between gap-2 px-3 py-2"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-medium text-[var(--text-primary)]">
                          {s.title}
                        </div>
                        <div className="mt-0.5 flex items-center gap-2 font-mono text-[10.5px] text-[var(--text-muted)]">
                          <span>{engineShortTag(s.engine as AiEngine)}</span>
                          {s.metricTokens > 0 && (
                            <span>{formatTokenCount(s.metricTokens)}</span>
                          )}
                          {s.activityUnits > 0 && <span>{s.activityUnits} 轮</span>}
                        </div>
                      </div>
                      {canResume && (
                        <button
                          type="button"
                          onClick={() => void handleResumeSession(s, p.projectId)}
                          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                        >
                          <Play className="h-2.5 w-2.5" />
                          {s.engine === "t3" ? "聚焦" : "续接"}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
              {p.topSessions.length > 5 && (
                <button
                  type="button"
                  onClick={() => setExpandAllSessions((v) => !v)}
                  className="w-full rounded-md border border-dashed border-[var(--border-hairline)] py-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                >
                  {expandAllSessions
                    ? "收起会话列表"
                    : `展开全部 ${p.topSessions.length} 条关键会话`}
                </button>
              )}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
