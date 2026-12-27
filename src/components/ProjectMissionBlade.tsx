import { PromptTemplatePicker } from "./PromptTemplatePicker";
import { renderProjectPrompt } from "../lib/promptTemplates";
import {
  ArrowLeftRight,
  BookOpen,
  CheckCircle2,
  Circle,
  Code2,
  Compass,
  CornerDownLeft,
  ExternalLink,
  FolderOpen,
  GitBranch,
  History,
  ListChecks,
  Pin,
  Play,
  Plus,
  Send,
  Star,
  Terminal,
  X,
  Zap,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import {
  ENGINE_DOT_CLASS,
  engineDisplayName,
  engineShortTag,
  launchEngineContinue,
  launchEngineWithPrompt,
  resolveEffectiveEngine,
} from "../lib/aiEngine";
import { isArchived } from "../lib/archive";
import { buildResumeContextSnapshot } from "../lib/contextRelay";
import { buildEnrichedPromptBundle } from "../lib/promptBundle";
import { lookupT3ActivityForProject } from "../lib/sessionLinkage";
import { normalizeWinPathKey } from "../lib/stealthUtils";
import {
  NEXT_CHANGE_STATUS,
  PRIORITY_META,
  STAGE_META,
  projectTitle,
  type AgentStealthOverview,
  type AiEngine,
  type ChangeItem,
  type LifecycleStage,
  type Priority,
  type ProjectDetail,
  type ProjectView,
  type T3ProjectActivitySummary,
} from "../types";
import { ProjectSessionsStrip } from "./ProjectSessionsStrip";
import type { CrossEngineRelayTarget } from "./CrossEngineRelayModal";
import type { DetailTab } from "./ProjectDetailPage";
import type { SessionProgressTarget } from "./SessionToProgressModal";

const BLADE_STAGES: LifecycleStage[] = [
  "inbox",
  "active",
  "standby",
  "archived",
];

export interface ProjectMissionBladeProps {
  project: ProjectView;
  refreshNonce: number;
  defaultAiEngine: AiEngine;
  enabledAiEngines: AiEngine[];
  stealthOverview: AgentStealthOverview | null;
  t3ActivityMap: Record<string, T3ProjectActivitySummary>;
  onStealthChanged?: () => void;
  onClose: () => void;
  onOpenFullDetail: (projectId: string, tab?: DetailTab) => void;
  onOpenInSessionsCenter: (
    project: ProjectView,
    engine?: AiEngine,
    displayMode?: "list" | "tree"
  ) => void;
  onQuickChangeStage: (projectId: string, stage: LifecycleStage) => Promise<void> | void;
  onTogglePin: (project: ProjectView) => Promise<void> | void;
  isStarred?: boolean;
  onToggleStar?: (project: ProjectView) => Promise<void> | void;
  onRecordSessionProgress: (target: SessionProgressTarget) => void;
  onStartRelay?: (target: CrossEngineRelayTarget) => void;
  onProjectMutated: (projectId: string) => void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}

const BLADE_DETAIL_CACHE_MAX = 40;
const bladeDetailCache = new Map<string, ProjectDetail>();

function writeBladeDetailCache(id: string, data: ProjectDetail) {
  if (bladeDetailCache.has(id)) bladeDetailCache.delete(id);
  bladeDetailCache.set(id, data);
  if (bladeDetailCache.size > BLADE_DETAIL_CACHE_MAX) {
    const oldest = bladeDetailCache.keys().next().value;
    if (oldest !== undefined) bladeDetailCache.delete(oldest);
  }
}

export function ProjectMissionBlade({
  project,
  refreshNonce,
  defaultAiEngine,
  enabledAiEngines,
  stealthOverview,
  t3ActivityMap,
  onStealthChanged,
  onClose,
  onOpenFullDetail,
  onOpenInSessionsCenter,
  onQuickChangeStage,
  onTogglePin,
  isStarred = false,
  onToggleStar,
  onRecordSessionProgress,
  onStartRelay,
  onProjectMutated,
  onToast,
}: ProjectMissionBladeProps) {
  const [detail, setDetail] = useState<ProjectDetail | null>(
    () => bladeDetailCache.get(project.id) ?? null
  );
  const [loading, setLoading] = useState(
    () => !bladeDetailCache.has(project.id)
  );
  const [activeEngine, setActiveEngine] = useState<AiEngine>(() =>
    resolveEffectiveEngine(project, {
      defaultAiEngine,
      enabledAiEngines,
    })
  );
  const [promptDraft, setPromptDraft] = useState("");
  const [promptFocused, setPromptFocused] = useState(false);
  const [feedTab, setFeedTab] = useState<"changes" | "progress">("progress");
  const [newTodoTitle, setNewTodoTitle] = useState("");
  const [newTodoPriority, setNewTodoPriority] = useState<Priority>("medium");
  const [newLogText, setNewLogText] = useState("");
  const [busy, setBusy] = useState(false);
  const [detailTick, setDetailTick] = useState(0);

  const todoInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setActiveEngine(
      resolveEffectiveEngine(project, { defaultAiEngine, enabledAiEngines })
    );
  }, [project.id, project.preferredAiEngine, defaultAiEngine, enabledAiEngines]);

  useEffect(() => {
    let cancelled = false;
    const cached = bladeDetailCache.get(project.id) ?? null;
    setDetail(cached);
    setLoading(!cached);
    api
      .getProjectDetail(project.id)
      .then((res) => {
        writeBladeDetailCache(project.id, res);
        if (!cancelled) setDetail(res);
      })
      .catch(() => {
        if (!cancelled && !cached) setDetail(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [project.id, project.updatedAt, refreshNonce, detailTick]);

  // Close blade on Escape when not typing in an input
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const el = e.target as HTMLElement | null;
      if (
        el &&
        (el.tagName === "INPUT" ||
          el.tagName === "TEXTAREA" ||
          el.tagName === "SELECT" ||
          el.isContentEditable)
      ) {
        return;
      }
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const linkedClaudeSessions = useMemo(() => {
    if (!stealthOverview) return [];
    const pKey = normalizeWinPathKey(project.path);
    const prefix = pKey.endsWith("\\") ? pKey : `${pKey}\\`;
    return (stealthOverview.visibleAgents ?? [])
      .filter((a) => {
        if (!a.cwd) return false;
        const k = normalizeWinPathKey(a.cwd);
        return k === pKey || k.startsWith(prefix);
      })
      .slice(0, 3);
  }, [stealthOverview, project.path]);

  const t3Summary = useMemo(
    () => lookupT3ActivityForProject(t3ActivityMap, project.path),
    [t3ActivityMap, project.path]
  );

  const activeDetail =
    detail && detail.view.id === project.id ? detail : null;

  const openChanges = useMemo(
    () =>
      (activeDetail?.changeItems ?? []).filter(
        (c) => c.status === "open" || c.status === "in_progress"
      ),
    [activeDetail]
  );
  const doneCount = useMemo(
    () =>
      (activeDetail?.changeItems ?? []).filter((c) => c.status === "done")
        .length,
    [activeDetail]
  );
  const progressEntries = activeDetail?.progressEntries ?? [];

  const handleSelectEngine = async (engine: AiEngine) => {
    setActiveEngine(engine);
    try {
      await api.updateProject({ id: project.id, preferredAiEngine: engine });
      onProjectMutated(project.id);
    } catch {
      // Non-fatal preference update
    }
  };

  const handleContinueAi = async () => {
    try {
      await launchEngineContinue(activeEngine, project.path, projectTitle(project));
      onToast(
        `已唤起 ${engineDisplayName(activeEngine)} 继续「${projectTitle(project)}」`,
        "success"
      );
    } catch (e) {
      onToast(String(e), "error");
    }
  };

  const handleFirePrompt = async (customPrompt?: string, customTitle?: string) => {
    const raw = (customPrompt ?? promptDraft).trim();
    if (!raw || busy) return;
    setBusy(true);
    try {
      const ctxPrefix = project.currentFocus.trim()
        ? `[项目: ${projectTitle(project)} · 当前焦点: ${project.currentFocus.trim()}]\n\n`
        : `[项目: ${projectTitle(project)}]\n\n`;
      await launchEngineWithPrompt(
        activeEngine,
        project.path,
        `${ctxPrefix}${raw}`,
        customTitle ?? raw.slice(0, 48)
      );
      if (!customPrompt) setPromptDraft("");
      onToast(`已向 ${engineDisplayName(activeEngine)} 发射指令`, "success");
    } catch (e) {
      onToast(String(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const handleDispatchTodo = async (item: ChangeItem) => {
    try {
      const enriched = await buildEnrichedPromptBundle(project, [item], {
        prefetchedProgress: progressEntries,
      });
      await launchEngineWithPrompt(
        activeEngine,
        project.path,
        enriched,
        item.title
      );
      if (item.status === "open") {
        await api.updateChangeItem({ id: item.id, status: "in_progress" });
        setDetailTick((n) => n + 1);
        onProjectMutated(project.id);
      }
      onToast(
        `已派发给 ${engineDisplayName(activeEngine)}：${item.title}`,
        "success"
      );
    } catch (e) {
      onToast(String(e), "error");
    }
  };

  const handleCreateTodo = async () => {
    const title = newTodoTitle.trim();
    if (!title || busy) return;
    setBusy(true);
    try {
      await api.createChangeItem({
        projectId: project.id,
        title,
        priority: newTodoPriority,
        kind: "feature",
      });
      setNewTodoTitle("");
      setDetailTick((n) => n + 1);
      onProjectMutated(project.id);
      onToast(`已新增待改：${title}`, "success");
    } catch (e) {
      onToast(String(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const handleCycleTodo = async (item: ChangeItem) => {
    const next = NEXT_CHANGE_STATUS[item.status];
    try {
      await api.updateChangeItem({ id: item.id, status: next });
      setDetailTick((n) => n + 1);
      onProjectMutated(project.id);
      onToast(
        next === "done"
          ? `已完成：${item.title}`
          : next === "in_progress"
          ? `进行中：${item.title}`
          : `已重开：${item.title}`,
        "success"
      );
    } catch (e) {
      onToast(String(e), "error");
    }
  };

  const handleAddProgress = async () => {
    const content = newLogText.trim();
    if (!content || busy) return;
    setBusy(true);
    try {
      await api.addProgressEntry(project.id, content);
      setNewLogText("");
      setDetailTick((n) => n + 1);
      onProjectMutated(project.id);
      onToast("已记录项目进展", "success");
    } catch (e) {
      onToast(String(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const prioMeta = PRIORITY_META[project.priority];
  const resumeSnap = useMemo(
    () =>
      buildResumeContextSnapshot({
        project,
        progressEntries,
        openChanges,
      }),
    [project, progressEntries, openChanges]
  );

  return (
    <aside
      data-testid="project-mission-blade"
      className="flex h-full w-full flex-col overflow-hidden border-l border-[var(--border-hairline)] bg-[var(--surface-panel)]"
    >
      {/* Sticky Header: Title + 4-Stage Stepper + Primary Launch Row (~148px max) */}
      <div className="pm-blade-section shrink-0 border-b border-[var(--border-hairline)] px-4 pt-3 pb-2.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="mb-1 flex flex-wrap items-center gap-1.5">
              <span
                className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[11px] leading-none font-semibold ${prioMeta.badgeClass}`}
              >
                {prioMeta.label}优
              </span>
              {project.groupName && (
                <span className="truncate rounded-md bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[11px] leading-none text-[var(--text-secondary)]">
                  {project.groupName}
                </span>
              )}
              {project.delivery.declaredVersion && (
                <span className="font-mono text-[11px] text-[var(--text-muted)]">
                  v{project.delivery.declaredVersion}
                </span>
              )}
            </div>
            <h2
              className="truncate text-sm font-semibold tracking-tight text-[var(--text-primary)]"
              title={projectTitle(project)}
            >
              {projectTitle(project)}
            </h2>
            <p
              className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-muted)]"
              title={project.path}
            >
              {project.path}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {onToggleStar && (
              <button
                type="button"
                data-testid="mission-blade-star-btn"
                onClick={() => void onToggleStar(project)}
                title={
                  isStarred
                    ? "取消收藏"
                    : "收藏项目（不置顶、跨归档保留）"
                }
                className={`flex h-7 w-7 items-center justify-center rounded-lg border transition ${
                  isStarred
                    ? "border-amber-500/40 bg-amber-500/12 text-amber-500 hover:bg-amber-500/20"
                    : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-amber-500"
                }`}
              >
                <Star
                  className={`h-3.5 w-3.5 ${isStarred ? "fill-amber-500" : ""}`}
                />
              </button>
            )}
            <button
              type="button"
              onClick={() => void onTogglePin(project)}
              title={project.isPinned ? "取消置顶" : "置顶项目"}
              className={`flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-hairline)] transition hover:border-[var(--border-strong)] ${
                project.isPinned
                  ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "bg-[var(--surface-base)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Pin className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              data-testid="mission-blade-deep-dive"
              onClick={() => onOpenFullDetail(project.id, "overview")}
              title="打开完整项目详情页"
              className="flex h-7 items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 text-[11px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              <span>详情</span>
              <ExternalLink className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={onClose}
              title="收起项目速览 (Esc)"
              aria-label="收起项目速览"
              className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Clickable 4-Stage Stepper */}
        <div className="mt-2 grid grid-cols-4 gap-1 rounded-lg bg-[var(--surface-base)] p-0.5 ring-1 ring-[var(--border-hairline)]">
          {BLADE_STAGES.map((st) => {
            const active = project.stage === st;
            return (
              <button
                key={st}
                type="button"
                onClick={() => {
                  if (!active) void onQuickChangeStage(project.id, st);
                }}
                className={`rounded-md py-1 text-[11px] font-medium transition ${
                  active
                    ? "bg-[var(--accent-soft)] font-semibold text-[var(--accent)] shadow-2xs ring-1 ring-[var(--accent-border)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {STAGE_META[st].label}
              </button>
            );
          })}
        </div>

        {/* Primary Launch Row (Sticky for instant ignition) */}
        <div className="mt-2 grid grid-cols-12 gap-1.5">
          <button
            type="button"
            onClick={() => void handleContinueAi()}
            className="pm-btn-primary col-span-6 flex h-8 items-center justify-center gap-1.5 rounded-lg text-xs font-semibold shadow-2xs"
          >
            <Play className="h-3.5 w-3.5 fill-current" />
            继续 {engineShortTag(activeEngine)}
          </button>
          <button
            type="button"
            title="在编辑器打开"
            onClick={() =>
              api.openInEditor(project.path).catch((e) => onToast(String(e), "error"))
            }
            className="col-span-2 flex h-8 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            <Code2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="打开终端"
            onClick={() =>
              api.openInTerminal(project.path).catch((e) => onToast(String(e), "error"))
            }
            className="col-span-2 flex h-8 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            <Terminal className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="打开目录"
            onClick={() =>
              api.openInExplorer(project.path).catch((e) => onToast(String(e), "error"))
            }
            className="col-span-2 flex h-8 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            <FolderOpen className="h-3.5 w-3.5" />
          </button>
        </div>

        {project.isMissing && (
          <div className="mt-2 flex flex-wrap gap-1">
            <button
              type="button"
              data-testid="mission-blade-alert-missing"
              onClick={() => onOpenFullDetail(project.id, "overview")}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--tone-danger)] hover:brightness-95"
            >
              目录路径失效 · 点击重定位
            </button>
          </div>
        )}
      </div>

      {/* Unified Scrollable Body (keeps progress & changes reachable even on 680px / 150% DPI) */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
      {/* 3-Line Resume Context Card (3 秒恢复现场 + 一键跨引擎接力) */}
      <div
        data-testid="mission-blade-resume-card"
        className="pm-blade-section border-b border-[var(--border-hairline)] bg-[var(--surface-base)]/65 px-4 py-2.5"
      >
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1 text-[11px] font-semibold tracking-wider text-[var(--accent)]">
            <Compass className="h-3 w-3" />
            3 秒现场恢复
          </span>
          {onStartRelay && (
            <button
              type="button"
              data-testid="mission-blade-relay-btn"
              onClick={() =>
                onStartRelay({
                  project,
                  sourceEngine: activeEngine,
                  sourceSessionTitle:
                    linkedClaudeSessions[0]?.name ||
                    linkedClaudeSessions[0]?.note ||
                    undefined,
                  sourceSessionId: linkedClaudeSessions[0]?.sessionId ?? undefined,
                  sourceJobId: linkedClaudeSessions[0]?.id ?? undefined,
                  sourcePreviewFallback: resumeSnap.lastStopped,
                  isSourceRunning:
                    linkedClaudeSessions[0]?.state === "working" ||
                    linkedClaudeSessions[0]?.state === "blocked",
                })
              }
              title="将当前项目现场、脏文件与最近结论一键交接给另一 AI 引擎"
              className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--accent)] transition hover:brightness-105"
            >
              <ArrowLeftRight className="h-3 w-3" />
              跨引擎接力
            </button>
          )}
        </div>
        <div className="space-y-1 text-xs leading-snug">
          <div className="flex items-baseline gap-2">
            <span className="w-12 shrink-0 text-[11px] text-[var(--text-muted)]">
              上次停
            </span>
            <span
              className="min-w-0 flex-1 truncate text-[var(--text-primary)]"
              title={resumeSnap.lastStopped}
            >
              {resumeSnap.lastStopped}
            </span>
          </div>
          <div className="flex items-baseline gap-2">
            <span className="w-12 shrink-0 text-[11px] text-[var(--text-muted)]">
              工作区
            </span>
            <span
              className={`min-w-0 flex-1 truncate font-mono text-[11px] ${
                resumeSnap.hasDirtyWorkspace
                  ? "text-[var(--tone-warn)]"
                  : "text-[var(--text-secondary)]"
              }`}
            >
              {resumeSnap.workspaceState}
            </span>
          </div>
          <div className="flex items-baseline gap-2">
            <span className="w-12 shrink-0 text-[11px] text-[var(--text-muted)]">
              下一步
            </span>
            <span
              className="min-w-0 flex-1 truncate font-medium text-[var(--text-primary)]"
              title={resumeSnap.nextAction}
            >
              {resumeSnap.nextAction}
            </span>
          </div>
        </div>
      </div>

      {/* Direct Prompt Console (single-line compact at rest, expands to 3 rows on focus) */}
      <div className="pm-blade-section border-b border-[var(--border-hairline)] bg-[var(--surface-base)]/35 px-4 py-2.5">
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <span className="text-[11px] font-semibold tracking-wider text-[var(--text-muted)]">
            直发指令
          </span>
          <div className="flex items-center gap-1">
            {enabledAiEngines.map((eng) => {
              const selected = activeEngine === eng;
              return (
                <button
                  key={eng}
                  type="button"
                  onClick={() => void handleSelectEngine(eng)}
                  title={engineDisplayName(eng)}
                  className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-semibold transition ${
                    selected
                      ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                      : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${ENGINE_DOT_CLASS[eng]}`}
                  />
                  {engineShortTag(eng)}
                </button>
              );
            })}
          </div>
        </div>

        <PromptTemplatePicker key={project.id} onApply={async (content) => {
          setPromptDraft(await renderProjectPrompt(content, project, activeDetail ? openChanges.map((item) => item.title) : undefined));
        }} />
        {/* Inline Direct Prompt Box */}
        <div className="mt-1.5 flex items-end gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-1.5 transition focus-within:border-[var(--accent)]">
          <textarea
            rows={promptFocused || promptDraft.includes("\n") || promptDraft.length > 36 ? 3 : 1}
            value={promptDraft}
            onFocus={() => setPromptFocused(true)}
            onBlur={() => setPromptFocused(false)}
            onChange={(e) => setPromptDraft(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                void handleFirePrompt();
              }
            }}
            placeholder={`向 ${engineDisplayName(activeEngine)} 直发任务… (Ctrl+Enter)`}
            className="min-w-0 flex-1 resize-none bg-transparent px-1 py-0.5 text-xs leading-relaxed text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
          />
          <button
            type="button"
            disabled={!promptDraft.trim() || busy}
            onClick={() => void handleFirePrompt()}
            className="flex h-7 shrink-0 items-center gap-1 rounded-lg bg-[var(--accent-soft)] px-2 text-[11px] font-semibold text-[var(--accent)] transition hover:brightness-105 disabled:opacity-40"
          >
            <Send className="h-3 w-3" />
            发射
          </button>
        </div>
      </div>

      {/* 2x2 Click-Through Health Matrix (wide enough to prevent branch/status clipping at 340-380px) */}
      <div className="grid grid-cols-2 border-b border-[var(--border-hairline)] [&>button]:border-[var(--border-hairline)] [&>button:nth-child(-n+2)]:border-b [&>button:nth-child(odd)]:border-r">
        <button
          type="button"
          onClick={() => onOpenFullDetail(project.id, "git_workflow")}
          title="点击直达详情 · Git 与交付"
          className="px-3 py-1.5 text-left transition hover:bg-[var(--surface-subtle)]/60"
        >
          <div className="font-mono text-[10px] text-[var(--text-muted)] uppercase">
            GIT
          </div>
          <div className="mt-0.5 flex items-center gap-1 truncate font-mono text-[11px] font-semibold text-[var(--text-primary)]">
            <GitBranch className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
            <span className="truncate">{project.health.git.branch || "无"}</span>
          </div>
          <div
            className={`text-[11px] ${
              project.health.git.dirtyCount > 0
                ? "text-[var(--tone-warn)]"
                : "text-[var(--tone-ok)]"
            }`}
          >
            {project.health.git.dirtyCount > 0
              ? `${project.health.git.dirtyCount} 未提交`
              : "干净"}
          </div>
        </button>

        <button
          type="button"
          onClick={() => onOpenFullDetail(project.id, "overview")}
          title="点击直达详情 · 交付状态"
          className="px-3 py-1.5 text-left transition hover:bg-[var(--surface-subtle)]/60"
        >
          <div className="font-mono text-[10px] text-[var(--text-muted)] uppercase">
            REMOTE
          </div>
          <div
            className={`mt-0.5 truncate font-mono text-[11px] font-semibold ${
              project.delivery.aheadCount > 0 ||
              (project.stage === "active" &&
                !project.skipReviewCheck &&
                project.delivery.needsReview)
                ? "text-[var(--tone-warn)]"
                : "text-[var(--text-primary)]"
            }`}
          >
            {project.delivery.aheadCount > 0
              ? `↑${project.delivery.aheadCount} 待推`
              : project.delivery.githubState === "synced"
              ? "已同步"
              : "本地"}
          </div>
          <div className="truncate text-[11px] text-[var(--text-muted)]">
            {project.stage === "active" &&
            !project.skipReviewCheck &&
            project.delivery.needsReview
              ? "待 Review"
              : project.delivery.latestTag || "无 Tag"}
          </div>
        </button>

        <button
          type="button"
          onClick={() => onOpenFullDetail(project.id, "ai_profile")}
          title="点击直达详情 · AI 配置"
          className="px-3 py-1.5 text-left transition hover:bg-[var(--surface-subtle)]/60"
        >
          <div className="text-[11px] text-[var(--text-muted)]">
            AI 配置
          </div>
          <div
            className={`mt-0.5 text-[11px] font-semibold ${
              project.health.aiInit.stale ||
              (enabledAiEngines.includes("claude") &&
                !project.health.aiInit.bgIsolationNone)
                ? "text-[var(--tone-warn)]"
                : project.health.aiInit.initialized
                ? "text-[var(--tone-ok)]"
                : "text-[var(--text-muted)]"
            }`}
          >
            {project.health.aiInit.stale
              ? "需更新"
              : project.health.aiInit.initialized
              ? "就绪"
              : "未初始化"}
          </div>
          <div className="truncate font-mono text-[11px] text-[var(--text-muted)]">
            {enabledAiEngines.includes("claude") &&
            !project.health.aiInit.bgIsolationNone
              ? "未配 bg:none"
              : project.health.aiInit.hasAgentsMd
              ? "AGENTS.md"
              : project.health.aiInit.hasClaudeMd
              ? "CLAUDE.md"
              : "去配置 ↗"}
          </div>
        </button>

        <button
          type="button"
          onClick={() => onOpenFullDetail(project.id, "docs_memory")}
          title="点击直达详情 · 文档与记忆"
          className="px-3 py-1.5 text-left transition hover:bg-[var(--surface-subtle)]/60"
        >
          <div className="font-mono text-[10px] text-[var(--text-muted)] uppercase">
            GRAPH
          </div>
          <div
            className={`mt-0.5 text-[11px] font-semibold ${
              project.health.codegraph.state === "indexed"
                ? "text-[var(--tone-ok)]"
                : project.health.codegraph.state === "stale"
                ? "text-[var(--tone-warn)]"
                : "text-[var(--text-muted)]"
            }`}
          >
            {project.health.codegraph.state === "indexed"
              ? "已索引"
              : project.health.codegraph.state === "stale"
              ? "滞后"
              : "未建"}
          </div>
          <div className="text-[11px] text-[var(--text-muted)]">
            记忆 {project.claudeActivity.memoryCount}
          </div>
        </button>
      </div>

      {/* Collapsible 4-Engine Linked Sessions (Active + Archived with 1-Click Restore) */}
      <ProjectSessionsStrip
        variant="blade"
        projectId={project.id}
        projectName={projectTitle(project)}
        projectPath={project.path}
        projectArchived={isArchived(project)}
        enabledAiEngines={enabledAiEngines}
        stealthOverview={stealthOverview}
        t3Activity={t3Summary}
        onStealthChanged={onStealthChanged}
        onRecordSessionProgress={onRecordSessionProgress}
        onOpenInSessionsCenter={(engine, displayMode) =>
          onOpenInSessionsCenter(project, engine, displayMode)
        }
        onToast={onToast}
      />

      {/* Dual-Feed Switcher (sticky inside unified scroll body) */}
      <div className="sticky top-0 z-10 flex items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-4 py-2">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setFeedTab("progress")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
              feedTab === "progress"
                ? "bg-[var(--accent-soft)] font-semibold text-[var(--accent)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
            }`}
          >
            <History className="h-3.5 w-3.5" />
            进展 ({progressEntries.length})
          </button>
          <button
            type="button"
            onClick={() => setFeedTab("changes")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
              feedTab === "changes"
                ? "bg-[var(--accent-soft)] font-semibold text-[var(--accent)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
            }`}
          >
            <ListChecks className="h-3.5 w-3.5" />
            待改 ({openChanges.length})
          </button>
        </div>
        {feedTab === "changes" && doneCount > 0 && (
          <span className="font-mono text-[11px] text-[var(--text-muted)]">
            已完成 {doneCount}
          </span>
        )}
      </div>

      {/* Feed Body */}
      <div className="px-4 py-3">
        {feedTab === "changes" ? (
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1.5 focus-within:border-[var(--accent)]">
              <Plus className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
              <input
                ref={todoInputRef}
                type="text"
                value={newTodoTitle}
                onChange={(e) => setNewTodoTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleCreateTodo();
                  }
                }}
                placeholder="速记一条待改，回车入列…"
                className="min-w-0 flex-1 bg-transparent text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
              />
                <button
                  type="button"
                  onClick={() =>
                    setNewTodoPriority((p) =>
                      p === "high" ? "medium" : p === "medium" ? "low" : "high"
                    )
                  }
                  title="点击切换优先级"
                  className={`rounded-md px-1.5 py-0.5 text-[11px] font-semibold ${PRIORITY_META[newTodoPriority].badgeClass}`}
                >
                  {PRIORITY_META[newTodoPriority].label}
                </button>
              <button
                type="button"
                disabled={!newTodoTitle.trim() || busy}
                onClick={() => void handleCreateTodo()}
                className="rounded p-1 text-[var(--accent)] disabled:opacity-35"
              >
                <CornerDownLeft className="h-3.5 w-3.5" />
              </button>
            </div>

            {loading && openChanges.length === 0 ? (
              <p className="py-6 text-center text-xs text-[var(--text-muted)]">
                加载中…
              </p>
            ) : openChanges.length === 0 ? (
              <p className="py-6 text-center text-xs text-[var(--text-muted)]">
                暂无未完成待改项
              </p>
            ) : (
              openChanges.map((item) => (
                <div
                  key={item.id}
                  className="group flex items-start gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/55 px-2.5 py-2 transition hover:border-[var(--border-strong)]"
                >
                  <button
                    type="button"
                    onClick={() => void handleCycleTodo(item)}
                    title="点击流转状态（待处理 → 进行中 → 已完成）"
                    className="mt-0.5 shrink-0 transition hover:scale-110"
                  >
                    {item.status === "in_progress" ? (
                      <CheckCircle2 className="h-4 w-4 text-[var(--accent)]" />
                    ) : (
                      <Circle className="h-4 w-4 text-[var(--text-muted)]" />
                    )}
                  </button>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${PRIORITY_META[item.priority].dotClass}`}
                      />
                      <span className="text-[11px] text-[var(--text-muted)]">
                        {PRIORITY_META[item.priority].label}
                      </span>
                      {item.status === "in_progress" && (
                        <span className="rounded-md bg-[var(--accent-soft)] px-1.5 py-0 text-[11px] font-semibold text-[var(--accent)]">
                          进行中
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-xs leading-snug font-medium text-[var(--text-primary)]">
                      {item.title}
                    </p>
                  </div>
                  <button
                    type="button"
                    title={`派发给 ${engineDisplayName(activeEngine)}`}
                    onClick={() => void handleDispatchTodo(item)}
                    className="flex shrink-0 items-center gap-0.5 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-1 text-[11px] font-semibold text-[var(--accent)] opacity-80 transition group-hover:opacity-100 hover:border-[var(--accent-border)]"
                  >
                    <Zap className="h-3 w-3" />
                    派发
                  </button>
                </div>
              ))
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-2.5">
            <div className="flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1.5 focus-within:border-[var(--accent)]">
              <Plus className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ok)]" />
              <input
                type="text"
                value={newLogText}
                onChange={(e) => setNewLogText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleAddProgress();
                  }
                }}
                placeholder="记一条进展日志，回车落库…"
                className="min-w-0 flex-1 bg-transparent text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
              />
              <button
                type="button"
                disabled={!newLogText.trim() || busy}
                onClick={() => void handleAddProgress()}
                className="rounded p-1 text-[var(--tone-ok)] disabled:opacity-35"
              >
                <CornerDownLeft className="h-3.5 w-3.5" />
              </button>
            </div>

            {progressEntries.length === 0 ? (
              <p className="py-6 text-center text-xs text-[var(--text-muted)]">
                暂无进展记录
              </p>
            ) : (
              progressEntries.slice(0, 15).map((entry) => (
                <div
                  key={entry.id}
                  className="border-l-2 border-[var(--border-strong)] py-0.5 pl-3"
                >
                  <div className="font-mono text-[11px] text-[var(--text-muted)]">
                    {new Date(entry.createdAt).toLocaleString("zh-CN", {
                      month: "2-digit",
                      day: "2-digit",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </div>
                  <p className="mt-0.5 text-xs leading-relaxed text-[var(--text-primary)]">
                    {entry.content}
                  </p>
                </div>
              ))
            )}
          </div>
        )}
      </div>
      </div>

      {/* Footer Quick Deep-Dive Bar */}
      <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-hairline)] bg-[var(--surface-base)]/40 px-4 py-2 text-[11px] text-[var(--text-muted)]">
        <span className="truncate">
          {project.currentFocus ? `焦点：${project.currentFocus}` : "点击顶部「详情」进入完整管理"}
        </span>
        <button
          type="button"
          onClick={() => onOpenFullDetail(project.id, "docs_memory")}
          className="ml-2 inline-flex shrink-0 items-center gap-1 font-medium text-[var(--text-secondary)] hover:text-[var(--accent)]"
        >
          <BookOpen className="h-3 w-3" />
          文档
        </button>
      </div>
    </aside>
  );
}
