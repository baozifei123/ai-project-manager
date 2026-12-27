import { PromptTemplatePicker } from "./PromptTemplatePicker";
import { renderProjectPrompt } from "../lib/promptTemplates";
import { isArchived, runArchive, resumeSession } from "../lib/archive";
import { SearchHint, useDeepBody, useSessionSearch } from "./SessionSearch";
import {
  ArrowLeft,
  Blocks,
  ChevronRight,
  Code2,
  FolderKanban,
  FolderOpen,
  FolderPlus,
  History,
  ListChecks,
  MessageSquare,
  Palette,
  Pin,
  Play,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Settings,
  Sparkles,
  Star,
  Terminal,
  X,
  Zap,
} from "lucide-react";
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import {
  engineDisplayName,
  launchEngineContinue,
  launchEngineWithPrompt,
  resolveEffectiveEngine,
} from "../lib/aiEngine";
import { buildProjectBookmarkInput } from "../lib/bookmarks";
import {
  detectCommandInputMode,
  parseDirectPromptInput,
  parseProgressLogInput,
  parseQuickCaptureInput,
} from "../lib/commandEngineUtils";
import { formatResetClock } from "../lib/floatingBallUtils";
import { effectiveLastActiveTs } from "../lib/overviewUtils";
import { formatRelativeTime } from "../lib/promptBundle";
import {
  PRIORITY_META,
  PRIORITY_RANK,
  STAGE_META,
  projectTitle,
  type AgentStealthOverview,
  type AiEngine,
  type BookmarkRecord,
  type LifecycleStage,
  type Priority,
  type ProjectView,
  type SessionSearchHit,
  type T3ProjectActivitySummary,
} from "../types";
import { HighlightSnippet } from "./HighlightSnippet";
import type { DetailTab } from "./ProjectDetailPage";
import type { NavTab } from "./Sidebar";

interface PaletteItem {
  id: string;
  kind: "action" | "project" | "session" | "project_action";
  title: string;
  subtitle: string;
  badge?: string;
  dotClass?: string;
  pinned?: boolean;
  starred?: boolean;
  project?: ProjectView;
  projectId?: string;
  projectPath?: string;
  hasGit?: boolean;
  sessionHit?: SessionSearchHit;
  onSelect: () => void;
}

function sessionStateMeta(
  state: SessionSearchHit["cardState"],
  engine?: SessionSearchHit["engine"]
): {
  label: string;
  cls: string;
} {
  if (engine === "codex") {
    return state === "hidden"
      ? {
          label: "Codex 已归档",
          cls: "bg-zinc-500/15 text-zinc-600 dark:text-zinc-300",
        }
      : {
          label: "Codex",
          cls: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
        };
  }
  if (engine === "agy") {
    return {
      label: state==="hidden" ? "AGY 已归档" : "AGY",
      cls: "bg-[var(--accent-soft)] text-[var(--accent)]",
    };
  }
  switch (state) {
    case "blocked":
      return {
        label: "待确认",
        cls: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
      };
    case "working":
    case "live":
      return {
        label: "运行中",
        cls: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
      };
    case "visible":
      return {
        label: "Claude 活跃",
        cls: "bg-[var(--accent-soft)] text-[var(--accent)]",
      };
    case "hidden":
      return {
        label: "已归档",
        cls: "bg-violet-500/15 text-violet-700 dark:text-violet-300",
      };
    default:
      return {
        label: "已删卡片",
        cls: "bg-zinc-500/15 text-zinc-600 dark:text-zinc-300",
      };
  }
}

export interface CommandPaletteProps {
  open: boolean;
  standalone?: boolean;
  initialQuery?: string;
  focusNonce?: number;
  onClose: () => void;
  projects: ProjectView[];
  stealthOverview?: AgentStealthOverview | null;
  t3ActivityMap?: Record<string, T3ProjectActivitySummary> | null;
  defaultAiEngine?: AiEngine;
  enabledAiEngines?: AiEngine[];
  onOpenProject: (id: string) => void;
  onOpenProjectTab?: (id: string, tab: DetailTab) => void;
  onContinueClaude?: (path: string) => void;
  onOpenEditor?: (path: string) => void;
  onOpenTerminal?: (path: string) => void;
  onOpenExplorer?: (path: string) => void;
  onQuickAddChange?: (
    projectId: string,
    title: string,
    priority?: Priority
  ) => Promise<void> | void;
  onQuickChangeStage?: (
    projectId: string,
    stage: LifecycleStage
  ) => Promise<void> | void;
  onTogglePin?: (project: ProjectView) => Promise<void> | void;
  starredProjectIds?: Set<string>;
  onToggleStar?: (project: ProjectView) => Promise<void> | void;
  onSelectTab: (tab: NavTab) => void;
  onRefreshAll: () => void;
  onAddManualProject: () => void;
  onQuickCapture?: () => void;
  onSmartHideStale?: () => void;
  onSyncAllSessions?: () => void;
  onCycleVisualPreset?: () => void;
  onToggleUiDensity?: () => void;
  onToggleFloatingBall?: () => void;
  onOpenShortcuts?: () => void;
  onOpenCliToolbox?: () => void;
  onOpenAiAssets?: () => void;
  onCheckAiUpdates?: () => void;
  onStealthChanged?: () => void;
  onOpenT3Thread?: (threadId: string) => void;
  bookmarks?: BookmarkRecord[];
  onOpenBookmarkedSession?: (bookmark: BookmarkRecord) => void;
  onOpenFavorites?: () => void;
  primaryWorkbench?: import("../types").PrimaryWorkbenchMode;
  onSwitchPrimaryWorkbench?: (mode: import("../types").PrimaryWorkbenchMode) => void;
  t3HomeOverride?: string | null;
  onToast?: (msg: string, tone?: "info" | "success" | "error") => void;
}

const DEFAULT_ENABLED_AI_ENGINES: AiEngine[] = ["claude", "agy", "t3"];

export function CommandPalette({
  open,
  standalone = false,
  initialQuery = "",
  focusNonce = 0,
  onClose,
  projects,
  stealthOverview,
  t3ActivityMap,
  defaultAiEngine = "claude",
  enabledAiEngines = DEFAULT_ENABLED_AI_ENGINES,
  onOpenProject,
  onOpenProjectTab,
  onContinueClaude,
  onOpenEditor,
  onOpenTerminal,
  onOpenExplorer,
  onQuickAddChange,
  onQuickChangeStage,
  onTogglePin,
  starredProjectIds,
  onToggleStar,
  onSelectTab,
  onRefreshAll,
  onAddManualProject,
  onQuickCapture,
  onSmartHideStale,
  onSyncAllSessions,
  onCycleVisualPreset,
  onToggleUiDensity,
  onToggleFloatingBall,
  onOpenShortcuts,
  onOpenCliToolbox,
  onOpenAiAssets,
  onCheckAiUpdates,
  onStealthChanged,
  onOpenT3Thread,
  bookmarks = [],
  onOpenBookmarkedSession,
  onOpenFavorites,
  primaryWorkbench = "dual",
  onSwitchPrimaryWorkbench,
  t3HomeOverride,
  onToast,
}: CommandPaletteProps) {
  const [query, setQuery] = useState(initialQuery);
  const [drilledProject, setDrilledProject] = useState<ProjectView | null>(null);
  const [captureProjectOverrideId, setCaptureProjectOverrideId] = useState<
    string | null
  >(null);
  const [captureSubmitting, setCaptureSubmitting] = useState(false);
  const [promptEngineOverride, setPromptEngineOverride] = useState<AiEngine | null>(
    null
  );
  const [templateDraft, setTemplateDraft] = useState<string | null>(null);
  const [promptSubmitting, setPromptSubmitting] = useState(false);
  const [progressUpdateFocus, setProgressUpdateFocus] = useState(false);
  const [progressSubmitting, setProgressSubmitting] = useState(false);
  const [livePulse, setLivePulse] = useState<{
    runningCount: number;
    urgentCount: number;
    rateLimitedCount: number;
    earliestResetAt: string | null;
    firstUrgentT3Id: string | null;
    firstUrgentT3Path: string | null;
    agyMinQuotaPct: number | null;
  } | null>(null);
  const [activeIdx, setActiveIdx] = useState(0);
  const [totalIndexed, setTotalIndexed] = useState<number | null>(null);
  const [indexingFull, setIndexingFull] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery(initialQuery);
      setDrilledProject(null);
      setCaptureProjectOverrideId(null);
      setPromptEngineOverride(null);
      setTemplateDraft(null);
      setProgressUpdateFocus(false);
      setActiveIdx(0);
      window.setTimeout(() => {
        inputRef.current?.focus();
        if (initialQuery) {
          const len = initialQuery.length;
          inputRef.current?.setSelectionRange(len, len);
        }
      }, 10);
    }
  }, [open, initialQuery, focusNonce]);

  // Lightweight live four-engine pulse & quota fetch only for standalone Spotlight window
  // (Main window TitleBar already displays the live pulse pill right above Ctrl+K)
  useEffect(() => {
    if (!open || !standalone) return;
    let cancelled = false;
    const t3On = enabledAiEngines.includes("t3");
    const claudeOn = enabledAiEngines.includes("claude");
    const agyOn = enabledAiEngines.includes("agy");
    Promise.all([
      t3On
        ? api.getT3FloatingBallSnapshot(t3HomeOverride ?? null).catch(() => null)
        : Promise.resolve(null),
      claudeOn || agyOn
        ? api.getAgentStealthOverview().catch(() => null)
        : Promise.resolve(null),
      agyOn ? api.getAgyUsage().catch(() => null) : Promise.resolve(null),
    ]).then(([t3Snap, ov, agyUsage]) => {
      if (cancelled) return;
      const t3Sessions = t3Snap?.sessions ?? [];
      const claudeVisible = claudeOn && ov ? ov.visibleAgents : [];
      const agyList = agyOn && ov ? ov.agySessions ?? [] : [];

      const runningCount =
        (t3Snap?.workingCount ?? 0) +
        claudeVisible.filter((a) => a.isLive && a.state === "working").length +
        agyList.filter((a) => a.isLive && a.state === "working").length;

      const urgentT3 = t3Sessions.filter(
        (s) =>
          s.state === "blocked" ||
          s.state === "failed" ||
          s.state === "interrupted" ||
          Boolean(s.needsReply) ||
          Boolean(s.isStickyIssue && s.state !== "rate_limited")
      );
      const urgentClaude = claudeVisible.filter(
        (a) => a.isLive && a.state === "blocked"
      );
      const rateLimited = t3Sessions.filter((s) => s.state === "rate_limited");
      let earliestResetAt: string | null = null;
      let earliestMs = Number.POSITIVE_INFINITY;
      for (const rl of rateLimited) {
        if (rl.resetAt) {
          const ms = Date.parse(rl.resetAt);
          if (Number.isFinite(ms) && ms < earliestMs) {
            earliestMs = ms;
            earliestResetAt = rl.resetAt;
          }
        }
      }

      let agyMinQuotaPct: number | null = null;
      if (agyUsage?.available && agyUsage.signedIn && agyUsage.summaryText) {
        const matches = agyUsage.summaryText.matchAll(/(\d{1,3})\s*%/g);
        for (const m of matches) {
          const pct = Number(m[1]);
          if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
            if (agyMinQuotaPct === null || pct < agyMinQuotaPct) {
              agyMinQuotaPct = pct;
            }
          }
        }
      }

      setLivePulse({
        runningCount,
        urgentCount: urgentT3.length + urgentClaude.length,
        rateLimitedCount: rateLimited.length,
        earliestResetAt,
        firstUrgentT3Id: urgentT3[0]?.threadId ?? rateLimited[0]?.threadId ?? null,
        firstUrgentT3Path:
          urgentT3[0]?.workspaceRoot ?? rateLimited[0]?.workspaceRoot ?? null,
        agyMinQuotaPct,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [open, standalone, focusNonce, enabledAiEngines, t3HomeOverride]);

  const inputModeInfo = useMemo(
    () =>
      drilledProject
        ? { mode: "all" as const, body: query.trim() }
        : detectCommandInputMode(query),
    [query, drilledProject]
  );

  const parsedCapture = useMemo(() => {
    if (inputModeInfo.mode !== "capture") return null;
    return parseQuickCaptureInput(
      inputModeInfo.body,
      projects,
      captureProjectOverrideId
    );
  }, [inputModeInfo, projects, captureProjectOverrideId]);

  const parsedPrompt = useMemo(() => {
    if (inputModeInfo.mode !== "prompt") return null;
    return parseDirectPromptInput(
      inputModeInfo.body,
      projects,
      defaultAiEngine,
      enabledAiEngines,
      captureProjectOverrideId,
      promptEngineOverride
    );
  }, [
    inputModeInfo,
    projects,
    defaultAiEngine,
    enabledAiEngines,
    captureProjectOverrideId,
    promptEngineOverride,
  ]);

  const directText = templateDraft?.trim() ?? parsedPrompt?.prompt ?? "";
  const parsedProgress = useMemo(() => {
    if (inputModeInfo.mode !== "progress") return null;
    return parseProgressLogInput(
      inputModeInfo.body,
      projects,
      captureProjectOverrideId
    );
  }, [inputModeInfo, projects, captureProjectOverrideId]);

  const launchProjectEngine = useCallback(
    (project: ProjectView, engineOverride?: AiEngine) => {
      const eff =
        engineOverride ??
        resolveEffectiveEngine(project, { defaultAiEngine, enabledAiEngines });
      if (eff === "claude" && onContinueClaude && !engineOverride) {
        onContinueClaude(project.path);
        return;
      }
      launchEngineContinue(eff, project.path, projectTitle(project))
        .then(() => {
          onToast?.(
            `已使用 ${engineDisplayName(eff)} 打开「${projectTitle(project)}」`,
            "success"
          );
        })
        .catch((err) => onToast?.(String(err), "error"));
    },
    [defaultAiEngine, enabledAiEngines, onContinueClaude, onToast]
  );

  const submitInlineCapture = useCallback(async () => {
    if (!parsedCapture || captureSubmitting) return;
    const targetProject = parsedCapture.matchedProject;
    if (!targetProject) {
      onToast?.("请先输入有效项目或导入至少一个项目", "info");
      return;
    }
    if (!parsedCapture.title) {
      onToast?.("请输入待改项内容", "info");
      return;
    }
    setCaptureSubmitting(true);
    try {
      if (onQuickAddChange) {
        await onQuickAddChange(
          targetProject.id,
          parsedCapture.title,
          parsedCapture.priority
        );
      } else {
        await api.createChangeItem({
          projectId: targetProject.id,
          title: parsedCapture.title,
          kind: "feature",
          priority: parsedCapture.priority,
        });
        onToast?.(
          `已记入「${projectTitle(targetProject)}」：${parsedCapture.title}`,
          "success"
        );
      }
      onClose();
    } catch (err) {
      onToast?.(`创建待改项失败: ${String(err)}`, "error");
    } finally {
      setCaptureSubmitting(false);
    }
  }, [parsedCapture, captureSubmitting, onQuickAddChange, onToast, onClose]);

  const submitDirectPrompt = useCallback(async () => {
    if (!parsedPrompt || promptSubmitting) return;
    const targetProject = parsedPrompt.matchedProject;
    if (!targetProject) {
      onToast?.("请先输入有效项目或导入至少一个项目", "info");
      return;
    }
    if (targetProject.isMissing) {
      onToast?.("该项目目录已失效，无法启动会话", "error");
      return;
    }
    if (!directText) {
      onToast?.("请输入要发送给 AI 引擎的 Prompt 内容", "info");
      return;
    }
    setPromptSubmitting(true);
    try {
      await launchEngineWithPrompt(
        parsedPrompt.effectiveEngine,
        targetProject.path,
        templateDraft === null ? directText : await renderProjectPrompt(directText, targetProject),
        projectTitle(targetProject)
      );
      onToast?.(
        `已通过 ${engineDisplayName(parsedPrompt.effectiveEngine)} 向「${projectTitle(targetProject)}」发起新会话`,
        "success"
      );
      onClose();
    } catch (err) {
      onToast?.(`启动会话失败: ${String(err)}`, "error");
    } finally {
      setPromptSubmitting(false);
    }
  }, [parsedPrompt, promptSubmitting, onToast, onClose, directText, templateDraft]);

  const submitInlineProgress = useCallback(async () => {
    if (!parsedProgress || progressSubmitting) return;
    const targetProject = parsedProgress.matchedProject;
    if (!targetProject) {
      onToast?.("请先输入有效项目或导入至少一个项目", "info");
      return;
    }
    if (!parsedProgress.content) {
      onToast?.("请输入进展日志内容", "info");
      return;
    }
    setProgressSubmitting(true);
    try {
      await api.addProgressEntry(targetProject.id, parsedProgress.content);
      if (progressUpdateFocus) {
        await api.updateProject({
          id: targetProject.id,
          currentFocus: parsedProgress.content,
        });
      }
      onToast?.(
        `已记入「${projectTitle(targetProject)}」进展${
          progressUpdateFocus ? "并更新焦点" : ""
        }`,
        "success"
      );
      onClose();
    } catch (err) {
      onToast?.(`保存进展失败: ${String(err)}`, "error");
    } finally {
      setProgressSubmitting(false);
    }
  }, [parsedProgress, progressSubmitting, progressUpdateFocus, onToast, onClose]);

  const direct = inputModeInfo.mode === "sessions";
  const sessionsOnly = direct;
  const sessionQuery = open && !drilledProject && (direct || inputModeInfo.mode === "all")
    ? inputModeInfo.body.trim() : "";
  const body = useDeepBody(sessionQuery);
  const { sessionHits, t3Hits, searching: sessionSearching, truncated, totalIndexed: count } =
    useSessionSearch({
      query: sessionQuery, scope: "palette", deep: body.deep,
      sessionLimit: sessionsOnly ? 24 : 8, t3Limit: sessionsOnly ? 12 : 4, home: t3HomeOverride,
    });
  useEffect(() => { if (count !== undefined) setTotalIndexed(count); }, [count]);
  const deferredMode = useDeferredValue(inputModeInfo);
  const deferredQuery = useDeferredValue(query);

  const items = useMemo<PaletteItem[]>(() => {
    // Mode 1: Drilled into a specific project (Raycast-style sub-actions)
    if (drilledProject) {
      const p = drilledProject;
      const title = projectTitle(p);
      const q = deferredQuery.trim().toLowerCase();
      const effEngine = resolveEffectiveEngine(p, {
        defaultAiEngine,
        enabledAiEngines,
      });
      const subActions: PaletteItem[] = [
        ...(!p.isMissing
          ? [
              {
                id: "drill:continue-default",
                kind: "project_action" as const,
                title: `使用默认引擎续聊 (${engineDisplayName(effEngine)})`,
                subtitle: `在 ${p.path} 启动或续聊 ${engineDisplayName(effEngine)}`,
                badge: "Ctrl+Enter",
                onSelect: () => {
                  onClose();
                  launchProjectEngine(p);
                },
              },
              ...enabledAiEngines
                .filter((eng) => eng !== effEngine)
                .map((eng) => ({
                  id: `drill:engine-${eng}`,
                  kind: "project_action" as const,
                  title: `使用 ${engineDisplayName(eng)} 续聊`,
                  subtitle: `切换到 ${engineDisplayName(eng)} 打开该项目`,
                  onSelect: () => {
                    onClose();
                    launchProjectEngine(p, eng);
                  },
                })),
            ]
          : []),
        {
          id: "drill:quick-todo",
          kind: "project_action",
          title: `给「${title}」速记一条待改项`,
          subtitle: "切换到 + 速记模式，支持 !高 / !低 优先级标签",
          badge: "+",
          onSelect: () => {
            setDrilledProject(null);
            setCaptureProjectOverrideId(p.id);
            setQuery(`+ `);
            window.setTimeout(() => inputRef.current?.focus(), 10);
          },
        },
        ...(!p.isMissing
          ? [
              {
                id: "drill:editor",
                kind: "project_action" as const,
                title: "在编辑器中打开",
                subtitle: p.path,
                badge: "Alt+Enter",
                onSelect: () => {
                  onClose();
                  if (onOpenEditor) {
                    onOpenEditor(p.path);
                  } else {
                    api
                      .openInEditor(p.path)
                      .catch((err) => onToast?.(String(err), "error"));
                  }
                },
              },
              {
                id: "drill:terminal",
                kind: "project_action" as const,
                title: "在终端中打开",
                subtitle: p.path,
                onSelect: () => {
                  onClose();
                  if (onOpenTerminal) {
                    onOpenTerminal(p.path);
                  } else {
                    api
                      .openInTerminal(p.path)
                      .catch((err) => onToast?.(String(err), "error"));
                  }
                },
              },
              {
                id: "drill:explorer",
                kind: "project_action" as const,
                title: "在资源管理器中定位文件夹",
                subtitle: p.path,
                onSelect: () => {
                  onClose();
                  if (onOpenExplorer) {
                    onOpenExplorer(p.path);
                  } else {
                    api
                      .openInExplorer(p.path)
                      .catch((err) => onToast?.(String(err), "error"));
                  }
                },
              },
            ]
          : []),
        {
          id: "drill:detail-overview",
          kind: "project_action",
          title: "打开项目完整详情页",
          subtitle: "查看进度日志、全部待改、会话与发布交付",
          onSelect: () => {
            onClose();
            onOpenProject(p.id);
          },
        },
        ...(onOpenProjectTab
          ? [
              {
                id: "drill:tab-ai",
                kind: "project_action" as const,
                title: "打开 AI 画像与 MCP / Skills 配置",
                subtitle: "管理该项目的 Claude / AGY / Codex 能力与规则",
                onSelect: () => {
                  onClose();
                  onOpenProjectTab(p.id, "ai_profile");
                },
              },
              ...(p.health?.git?.initialized
                ? [
                    {
                      id: "drill:tab-git",
                      kind: "project_action" as const,
                      title: "打开 Git 与交付",
                      subtitle: "查看改动、提交、切换分支与推送",
                      onSelect: () => {
                        onClose();
                        onOpenProjectTab(p.id, "git_workflow");
                      },
                    },
                  ]
                : []),
              {
                id: "drill:tab-docs",
                kind: "project_action" as const,
                title: "打开文档与记忆（AGENTS.md / Memory）",
                subtitle: "查阅项目规范文档与 AI 持久记忆",
                onSelect: () => {
                  onClose();
                  onOpenProjectTab(p.id, "docs_memory");
                },
              },
            ]
          : []),
        {
          id: "drill:toggle-pin",
          kind: "project_action",
          title: p.isPinned ? "取消置顶该项目" : "置顶该项目到侧边栏与顶部",
          subtitle: p.isPinned ? "当前已置顶" : "置顶后在侧边栏任意页面 1 秒直达",
          onSelect: () => {
            onClose();
            if (onTogglePin) {
              void onTogglePin(p);
            } else {
              api
                .updateProject({ id: p.id, isPinned: !p.isPinned })
                .then(() =>
                  onToast?.(
                    p.isPinned ? `已取消置顶「${title}」` : `已置顶「${title}」`,
                    "success"
                  )
                )
                .catch((err) => onToast?.(String(err), "error"));
            }
          },
        },
        {
          id: "drill:toggle-star",
          kind: "project_action",
          title: starredProjectIds?.has(p.id) ? "取消收藏该项目" : "收藏该项目",
          subtitle: starredProjectIds?.has(p.id)
            ? "当前已收藏（不干扰置顶排序）"
            : "轻量星标留存，跨归档可检索，不改变置顶顺序",
          onSelect: () => {
            const wasStarred = Boolean(starredProjectIds?.has(p.id));
            onClose();
            if (onToggleStar) {
              void onToggleStar(p);
            } else if (wasStarred) {
              api
                .removeBookmark("project", p.id)
                .then(() => onToast?.(`已取消收藏「${title}」`, "success"))
                .catch((err) => onToast?.(String(err), "error"));
            } else {
              api
                .upsertBookmark(buildProjectBookmarkInput(p))
                .then(() => onToast?.(`已收藏「${title}」`, "success"))
                .catch((err) => onToast?.(String(err), "error"));
            }
          },
        },
        ...(["active", "standby", "inbox", "archived"] as LifecycleStage[])
          .filter((st) => st !== p.stage)
          .map((st) => ({
            id: `drill:stage-${st}`,
            kind: "project_action" as const,
            title: `将阶段切换为「${STAGE_META[st].label}」`,
            subtitle: `当前阶段：${STAGE_META[p.stage].label}`,
            onSelect: () => {
              onClose();
              if (onQuickChangeStage) {
                void onQuickChangeStage(p.id, st);
              } else if (st === "archived" || isArchived(p)) {
                void runArchive(
                  {
                    archive: st === "archived",
                    projectIds: [p.id],
                    restoreStage: st === "archived" ? undefined : st,
                  },
                  onToast ?? (() => {})
                );
              } else {
                api
                  .updateProject({ id: p.id, stage: st })
                  .then(() =>
                    onToast?.(
                      `已将「${title}」切换为${STAGE_META[st].label}`,
                      "success"
                    )
                  )
                  .catch((err) => onToast?.(String(err), "error"));
              }
            },
          })),
      ];
      return subActions.filter(
        (a) =>
          !q ||
          a.title.toLowerCase().includes(q) ||
          a.subtitle.toLowerCase().includes(q)
      );
    }

    // Mode 2: Inline forms (`+` capture, `@` direct prompt, `#` progress log)
    if (
      deferredMode.mode === "capture" ||
      deferredMode.mode === "prompt" ||
      deferredMode.mode === "progress"
    ) {
      return [];
    }

    const q = deferredMode.body.toLowerCase();

    const projectItems: PaletteItem[] =
      deferredMode.mode === "commands"
        ? []
        : [...projects]
            .sort((a, b) => {
              if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
              const pr = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
              if (pr !== 0) return pr;
              if (q && starredProjectIds) {
                const aStar = starredProjectIds.has(a.id);
                const bStar = starredProjectIds.has(b.id);
                if (aStar !== bStar) return aStar ? -1 : 1;
              }
              return (
                effectiveLastActiveTs(b, stealthOverview, t3ActivityMap) -
                effectiveLastActiveTs(a, stealthOverview, t3ActivityMap)
              );
            })
            .filter((p) => {
              if (!q) return !isArchived(p);
              const starred = Boolean(starredProjectIds?.has(p.id));
              const hay = [
                p.displayName ?? "",
                p.folderName,
                p.path,
                p.groupName ?? "",
                p.currentFocus,
                p.nextChange?.title ?? "",
                p.tags.join(" "),
                starred ? "收藏 已收藏 star starred fav favorite" : "",
              ]
                .join(" ")
                .toLowerCase();
              return hay.includes(q);
            })
            .slice(0, 12)
            .map((p) => {
              const pending = p.openChangeCount + p.inProgressChangeCount;
              const subtitleCore = p.nextChange?.title || p.currentFocus || p.path;
              const starred = Boolean(starredProjectIds?.has(p.id));
              return {
                id: `proj:${p.id}`,
                kind: "project",
                title: (isArchived(p) ? "[已归档] " : "") + projectTitle(p),
                subtitle: p.groupName
                  ? `[${p.groupName}] ${subtitleCore}`
                  : subtitleCore,
                badge: isArchived(p) ? "已归档" :
                  pending > 0 ? `${pending} 待改` : STAGE_META[p.stage].shortLabel,
                dotClass: STAGE_META[p.stage].dotClass,
                pinned: p.isPinned,
                starred,
                project: p,
                projectId: p.id,
                projectPath: p.isMissing ? undefined : p.path,
                hasGit:
                  !p.isMissing &&
                  p.projectKind !== "general" &&
                  p.health.git.initialized,
                onSelect: () => {
                  onClose();
                  onOpenProject(p.id);
                },
              };
            });

    const rawActions: PaletteItem[] = [
      ...(onQuickCapture
        ? [
            {
              id: "act:capture",
              kind: "action" as const,
              title: "快速记一条待改项",
              subtitle: "直接输入 + 内容（支持 @项目 !高）或按 Ctrl+Shift+N",
              onSelect: () => {
                setQuery("+ ");
                window.setTimeout(() => inputRef.current?.focus(), 10);
              },
            },
          ]
        : []),
      ...(onSmartHideStale
        ? [
            {
              id: "act:smart-hide",
              kind: "action" as const,
              title: "归档超期空闲会话（预览）",
              subtitle: "按统一阈值预览并归档四引擎超期非运行中会话（不删对话）",
              onSelect: () => {
                onClose();
                onSmartHideStale();
              },
            },
          ]
        : []),
      ...(onSyncAllSessions
        ? [
            {
              id: "act:sync-sessions",
              kind: "action" as const,
              title: "同步项目与四引擎归档状态",
              subtitle: "补齐项目与 T3 / Claude 的置顶与归档/恢复状态，跳过运行中会话",
              onSelect: () => {
                onClose();
                onSyncAllSessions();
              },
            },
          ]
        : []),
      ...(onCycleVisualPreset
        ? [
            {
              id: "act:preset",
              kind: "action" as const,
              title: "切换界面视觉风格预设",
              subtitle:
                "在精密中性 / 暖纸柔光 / 深海曜石 / 工业先锋之间快速循环切换",
              onSelect: () => {
                onClose();
                onCycleVisualPreset();
              },
            },
          ]
        : []),
      ...(onToggleUiDensity
        ? [
            {
              id: "act:density",
              kind: "action" as const,
              title: "切换界面显示密度（舒适 / 紧凑）",
              subtitle: "收紧或放宽列表行高与间距，适配多项目或小屏视图",
              onSelect: () => {
                onClose();
                onToggleUiDensity();
              },
            },
          ]
        : []),
      ...(onToggleFloatingBall
        ? [
            {
              id: "act:floating-ball",
              kind: "action" as const,
              title: "切换桌面悬浮条显示/隐藏",
              subtitle: "一键呼出或收起桌面常驻 AI 进程监控悬浮条",
              onSelect: () => {
                onClose();
                onToggleFloatingBall();
              },
            },
          ]
        : []),
      ...(onOpenCliToolbox
        ? [
            {
              id: "act:cli-toolbox",
              kind: "action" as const,
              title: "前往 CLI 工具箱（项目伴生 CLI 与本机工具台账）",
              subtitle: "扩展与工具 → CLI · 检查伴生 CLI 是否落后源码、一键重装与 --help 预览",
              onSelect: () => {
                onClose();
                onOpenCliToolbox();
              },
            },
          ]
        : []),
      ...(onOpenAiAssets
        ? [
            {
              id: "act:assets",
              kind: "action" as const,
              title: "前往扩展与工具（插件、Skills、MCP、CLI 与更新雷达）",
              subtitle: "Ctrl+4 · 统一查看全局 AI 扩展资产与版本更新状态",
              onSelect: () => {
                onClose();
                onOpenAiAssets();
              },
            },
          ]
        : []),
      ...(onCheckAiUpdates
        ? [
            {
              id: "act:check-ai-updates",
              kind: "action" as const,
              title: "立即检查 AI 资产更新",
              subtitle: "打开 AI 资产页并立即联网检测插件市场、Skills 与 MCP 更新",
              onSelect: () => {
                onClose();
                onCheckAiUpdates();
              },
            },
          ]
        : []),
      ...(onOpenShortcuts
        ? [
            {
              id: "act:shortcuts",
              kind: "action" as const,
              title: "查看快捷键速查表",
              subtitle: "按 ? 随时呼出所有页面导航、快速记录与全局热键",
              onSelect: () => {
                onClose();
                onOpenShortcuts();
              },
            },
          ]
        : []),
      {
        id: "act:overview",
        kind: "action",
        title: "前往项目",
        subtitle: "Ctrl+1 · 查看全部项目、状态筛选与一键启动",
        onSelect: () => {
          onClose();
          onSelectTab("overview");
        },
      },
      {
        id: "act:pool",
        kind: "action",
        title: "前往待办",
        subtitle: "跨项目查看和派发待改项",
        onSelect: () => {
          onClose();
          onSelectTab("pool");
        },
      },
      {
        id: "act:sessions",
        kind: "action",
        title: "前往会话（T3 / Claude / Codex / AGY）",
        subtitle: "统一管理四引擎活跃与已归档会话、搜索召回与引擎工具",
        onSelect: () => {
          onClose();
          onSelectTab("sessions");
        },
      },
      ...(onOpenFavorites
        ? [
            {
              id: "act:favorites",
              kind: "action" as const,
              title: `前往收藏会话（★ 已收藏 ${bookmarks.length} 条）`,
              subtitle: "查看你收藏的四引擎精选会话、备注与自定义标签",
              onSelect: () => {
                onClose();
                onOpenFavorites();
              },
            },
          ]
        : []),
      {
        id: "act:report",
        kind: "action",
        title: "前往复盘与统计",
        subtitle: "生成近 7 / 30 天周报，查看 Token 热力图与模型配额",
        onSelect: () => {
          onClose();
          onSelectTab("report");
        },
      },
      {
        id: "act:refresh",
        kind: "action",
        title: "刷新全部工程状态",
        subtitle: "重新扫描 Git / Init / CodeGraph / 交付状态",
        onSelect: () => {
          onClose();
          onRefreshAll();
        },
      },
      {
        id: "act:add",
        kind: "action",
        title: "批量导入项目目录",
        subtitle: "从 Agent View 发现或本地多选文件夹批量纳入追踪",
        onSelect: () => {
          onClose();
          onAddManualProject();
        },
      },
      ...(onSwitchPrimaryWorkbench &&
      enabledAiEngines.includes("orca") &&
      enabledAiEngines.includes("t3")
        ? [
            {
              id: "act:wb-orca",
              kind: "action" as const,
              title: "切换主力工作台：Orca 主力",
              subtitle:
                primaryWorkbench === "orca"
                  ? "当前已处于 Orca 主力模式（T3 历史只读可查）"
                  : "默认发起/悬浮球/雷达聚焦 Orca，T3 退居历史只读，随时可无损切回",
              onSelect: () => {
                onClose();
                onSwitchPrimaryWorkbench("orca");
              },
            },
            {
              id: "act:wb-t3",
              kind: "action" as const,
              title: "切换主力工作台：T3 Code 主力",
              subtitle:
                primaryWorkbench === "t3"
                  ? "当前已处于 T3 主力模式（Orca 历史只读可查）"
                  : "默认发起/悬浮球/雷达聚焦 T3 Code，Orca 退居历史只读，随时可无损切回",
              onSelect: () => {
                onClose();
                onSwitchPrimaryWorkbench("t3");
              },
            },
            {
              id: "act:wb-dual",
              kind: "action" as const,
              title: "切换主力工作台：双开并行",
              subtitle:
                primaryWorkbench === "dual"
                  ? "当前已处于双开并行模式"
                  : "Orca 与 T3 Code 同时活跃监控、同时出现在悬浮球与雷达",
              onSelect: () => {
                onClose();
                onSwitchPrimaryWorkbench("dual");
              },
            },
          ]
        : []),
      {
        id: "act:settings",
        kind: "action",
        title: "打开设置",
        subtitle: "配置活跃 AI 引擎、扫描目录、悬浮条、全局轻浮窗与数据备份",
        onSelect: () => {
          onClose();
          onSelectTab("settings");
        },
      },
    ];

    const actions = rawActions.filter(
      (a) =>
        !q ||
        a.title.toLowerCase().includes(q) ||
        a.subtitle.toLowerCase().includes(q)
    );

    if (deferredMode.mode === "commands") {
      return actions;
    }

    const sessionItems: PaletteItem[] = sessionHits.map((hit) => {
      const leaf = hit.cwd
        ? hit.cwd.split(/[\\/]/).filter(Boolean).pop() ?? hit.cwd
        : "未知目录";
      const isAgy = hit.engine === "agy";
      const isCodex = hit.engine === "codex";
      return {
        id: `sess:${hit.engine ?? "claude"}:${hit.sessionId}`,
        kind: "session",
        title: isAgy
          ? `[AGY] ${hit.name}`
          : isCodex
          ? `[Codex] ${hit.name}`
          : hit.name,
        subtitle: `[${leaf}] ${hit.snippet || hit.shortId}`,
        badge: hit.cardState==="hidden" ? "[已归档] 恢复并续聊" : formatRelativeTime(hit.updatedTs),
        sessionHit: hit,
        onSelect: () => {
          onClose();
          void resumeSession(hit.engine ?? "claude",hit.sessionId,hit.cwd,hit.cardState==="hidden",hit.engine==="claude" ? hit.shortId : undefined)
            .then(()=>onStealthChanged?.()).catch(e=>onToast?.(String(e),"error"));
        },
      };
    });

    const t3SessionItems: PaletteItem[] = t3Hits.map((hit) => ({
      id: `t3:${hit.threadId}`,
      kind: "session",
      title: `[T3] ${hit.threadTitle}`,
      subtitle: `[${hit.projectTitle}] ${hit.snippet}`,
      badge: hit.isArchived ? "[已归档] 恢复并续聊" : hit.role === "thread" ? "会话信息" : `${hit.matchCount} 处命中`,
      onSelect: () => {
        onClose();
        if (hit.isArchived) {
          void resumeSession("t3",hit.threadId,hit.workspaceRoot,true,null,t3HomeOverride).catch(e=>onToast?.(String(e),"error"));
        } else if (onOpenT3Thread) {
          onOpenT3Thread(hit.threadId);
        } else {
          onSelectTab("sessions");
        }
      },
    }));

    const bookmarkItems: PaletteItem[] = onOpenBookmarkedSession
      ? bookmarks
          .filter((bm) => {
            if (!q) return false;
            return [
              bm.titleSnapshot,
              bm.subtitleSnapshot,
              bm.note,
              bm.projectName,
              bm.engine,
              bm.rawId,
              ...bm.tags,
            ].some((v) => v?.toLowerCase().includes(q));
          })
          .slice(0, 8)
          .map((bm) => ({
            id: `fav:${bm.entityKey}`,
            kind: "session" as const,
            title: `★ [${(bm.engine ?? "session").toUpperCase()}] ${bm.titleSnapshot}`,
            subtitle: [
              bm.projectName ? `[${bm.projectName}]` : "",
              bm.note ?? bm.subtitleSnapshot ?? "",
              bm.tags.length > 0 ? bm.tags.map((t) => `#${t}`).join(" ") : "",
            ]
              .filter(Boolean)
              .join(" · "),
            badge: "★ 已收藏",
            onSelect: () => {
              onClose();
              onOpenBookmarkedSession(bm);
            },
          }))
      : [];

    const combinedSessions = [...bookmarkItems, ...sessionItems, ...t3SessionItems];

    if (deferredMode.mode === "sessions") {
      return combinedSessions;
    }
    return [...projectItems, ...combinedSessions, ...actions];
  }, [
    drilledProject,
    deferredMode,
    projects,
    deferredQuery,
    bookmarks,
    onOpenBookmarkedSession,
    onOpenFavorites,
    sessionHits,
    t3Hits,
    defaultAiEngine,
    enabledAiEngines,
    launchProjectEngine,
    onClose,
    onOpenProject,
    onOpenProjectTab,
    onOpenEditor,
    onOpenTerminal,
    onOpenExplorer,
    onTogglePin,
    starredProjectIds,
    onToggleStar,
    onQuickChangeStage,
    onOpenT3Thread, t3HomeOverride,
    onSelectTab,
    onRefreshAll,
    onAddManualProject,
    onQuickCapture,
    onSmartHideStale,
    onSyncAllSessions,
    onCycleVisualPreset,
    onToggleUiDensity,
    onToggleFloatingBall,
    onOpenShortcuts,
    onOpenCliToolbox,
    onOpenAiAssets,
    onCheckAiUpdates,
    onStealthChanged,
    onToast,
    stealthOverview,
    t3ActivityMap,
  ]);

  const itemRefs = useRef<Array<HTMLDivElement | null>>([]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query, drilledProject]);

  useEffect(() => {
    if (!open) return;
    itemRefs.current[activeIdx]?.scrollIntoView({ block: "nearest" });
  }, [activeIdx, open]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (sessionsOnly && e.target === inputRef.current && body.onKeyDown(e)) return;
    if (e.key === "Enter" && deferredQuery !== query && (direct || inputModeInfo.mode === "all")) {
      e.preventDefault();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      if (drilledProject) {
        setDrilledProject(null);
        setQuery("");
        return;
      }
      onClose();
      return;
    }
    if (e.key === "Backspace" && query.length === 0 && drilledProject) {
      e.preventDefault();
      setDrilledProject(null);
      return;
    }

    // Inline Direct Prompt submit (`@project [/engine] prompt`)
    if (inputModeInfo.mode === "prompt") {
      if (e.key === "Enter") {
        e.preventDefault();
        void submitDirectPrompt();
      } else if (e.key === "Tab" && parsedPrompt && parsedPrompt.candidateProjects.length > 1) {
        e.preventDefault();
        const list = parsedPrompt.candidateProjects;
        const curIdx = list.findIndex((p) => p.id === parsedPrompt.matchedProject?.id);
        const nextProj = list[(curIdx + 1) % list.length];
        if (nextProj) setCaptureProjectOverrideId(nextProj.id);
      }
      return;
    }

    // Inline Progress Log submit (`# [@project] content`)
    if (inputModeInfo.mode === "progress") {
      if (e.key === "Enter") {
        e.preventDefault();
        void submitInlineProgress();
      } else if (e.key === "Tab" && parsedProgress && parsedProgress.candidateProjects.length > 1) {
        e.preventDefault();
        const list = parsedProgress.candidateProjects;
        const curIdx = list.findIndex((p) => p.id === parsedProgress.matchedProject?.id);
        const nextProj = list[(curIdx + 1) % list.length];
        if (nextProj) setCaptureProjectOverrideId(nextProj.id);
      }
      return;
    }

    // Inline Quick Capture submit
    if (inputModeInfo.mode === "capture") {
      if (e.key === "Enter") {
        e.preventDefault();
        void submitInlineCapture();
      } else if (e.key === "Tab" && parsedCapture && parsedCapture.candidateProjects.length > 1) {
        e.preventDefault();
        const list = parsedCapture.candidateProjects;
        const curIdx = list.findIndex((p) => p.id === parsedCapture.matchedProject?.id);
        const nextProj = list[(curIdx + 1) % list.length];
        if (nextProj) setCaptureProjectOverrideId(nextProj.id);
      }
      return;
    }

    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIdx((i) => (items.length === 0 ? 0 : (i + 1) % items.length));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIdx((i) =>
        items.length === 0 ? 0 : (i - 1 + items.length) % items.length
      );
    } else if (
      (e.key === "Tab" || (e.key === "ArrowRight" && query.length === 0)) &&
      !drilledProject &&
      items[activeIdx]?.kind === "project" &&
      items[activeIdx]?.project
    ) {
      e.preventDefault();
      setDrilledProject(items[activeIdx].project!);
      setQuery("");
      setActiveIdx(0);
    } else if (e.key === "Enter" && items[activeIdx]) {
      e.preventDefault();
      const cur = items[activeIdx];
      if (cur.kind === "project" && cur.project && !cur.project.isMissing) {
        if (e.ctrlKey || e.metaKey) {
          onClose();
          launchProjectEngine(cur.project);
          return;
        }
        if (e.altKey) {
          onClose();
          if (onOpenEditor) {
            onOpenEditor(cur.project.path);
          } else {
            api
              .openInEditor(cur.project.path)
              .catch((err) => onToast?.(String(err), "error"));
          }
          return;
        }
      }
      cur.onSelect();
    }
  };

  const renderActionIcon = (id: string) => {
    if (id.startsWith("drill:continue") || id.startsWith("drill:engine")) {
      return <Play className="h-3.5 w-3.5 text-emerald-500" />;
    }
    if (id === "drill:quick-todo") return <Plus className="h-3.5 w-3.5 text-[var(--accent)]" />;
    if (id === "drill:editor") return <Code2 className="h-3.5 w-3.5 text-[var(--accent)]" />;
    if (id === "drill:terminal") return <Terminal className="h-3.5 w-3.5 text-amber-500" />;
    if (id === "drill:explorer") return <FolderOpen className="h-3.5 w-3.5 text-[var(--text-muted)]" />;
    if (id === "drill:toggle-pin") return <Pin className="h-3.5 w-3.5 text-amber-500" />;
    if (id === "drill:toggle-star") return <Star className="h-3.5 w-3.5 fill-amber-500 text-amber-500" />;
    if (id.startsWith("drill:")) return <ChevronRight className="h-3.5 w-3.5 text-[var(--accent)]" />;
    if (id === "act:capture") return <Plus className="h-3.5 w-3.5 text-[var(--accent)]" />;
    if (id === "act:smart-hide") return <Sparkles className="h-3.5 w-3.5 text-violet-500" />;
    if (id === "act:sync-sessions") return <RefreshCw className="h-3.5 w-3.5 text-emerald-500" />;
    if (id === "act:cli-toolbox") return <Terminal className="h-3.5 w-3.5 text-[var(--accent)]" />;
    if (id === "act:assets") return <Blocks className="h-3.5 w-3.5 text-[var(--accent)]" />;
    if (id === "act:check-ai-updates") return <RefreshCw className="h-3.5 w-3.5 text-[var(--accent)]" />;
    if (id === "act:preset") return <Palette className="h-3.5 w-3.5 text-[var(--accent)]" />;
    if (id === "act:overview") return <FolderKanban className="h-3.5 w-3.5" />;
    if (id === "act:pool") return <ListChecks className="h-3.5 w-3.5" />;
    if (id === "act:refresh") return <RefreshCw className="h-3.5 w-3.5" />;
    if (id === "act:add") return <FolderPlus className="h-3.5 w-3.5" />;
    return <Settings className="h-3.5 w-3.5" />;
  };

  const panel = (
    <div
      data-testid="command-palette"
      className={`pm-popover flex w-full flex-col overflow-hidden rounded-2xl ${
        standalone
          ? "h-full border border-[var(--border-strong)]"
          : "max-w-xl"
      }`}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={handleKeyDown}
    >
      {/* Top Live Four-Engine Pulse & Quota Capsule Bar (standalone Spotlight only) */}
      {standalone && (
      <div
        data-testid="palette-live-pulse-bar"
        className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)]/80 bg-[var(--surface-base)]/75 px-4 py-1.5 text-[11px]"
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              if (livePulse?.firstUrgentT3Id) {
                onClose();
                api
                  .focusT3AppWindow(
                    t3HomeOverride ?? null,
                    livePulse.firstUrgentT3Path,
                    livePulse.firstUrgentT3Id
                  )
                  .catch(() => onSelectTab("sessions"));
              } else {
                onClose();
                onSelectTab("sessions");
              }
            }}
            className="inline-flex items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-0.5 font-medium text-[var(--text-secondary)] transition hover:border-[var(--accent-border)] hover:text-[var(--text-primary)]"
            title="点击直跳待介入会话或打开会话中心"
          >
            <Radio className="h-3 w-3 text-[var(--accent)]" />
            <span>运行 {livePulse?.runningCount ?? 0}</span>
          </button>
          {(livePulse?.urgentCount ?? 0) > 0 && (
            <button
              type="button"
              onClick={() => {
                onClose();
                if (livePulse?.firstUrgentT3Id) {
                  api
                    .focusT3AppWindow(
                      t3HomeOverride ?? null,
                      livePulse.firstUrgentT3Path,
                      livePulse.firstUrgentT3Id
                    )
                    .catch(() => onSelectTab("sessions"));
                } else {
                  onSelectTab("sessions");
                }
              }}
              className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2 py-0.5 font-semibold text-rose-600 transition hover:bg-rose-500/25 dark:text-rose-300"
            >
              待介入 {livePulse!.urgentCount}
            </button>
          )}
          {(livePulse?.rateLimitedCount ?? 0) > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-fuchsia-500/15 px-2 py-0.5 font-mono text-[10.5px] font-medium text-fuchsia-700 dark:text-fuchsia-300">
              限流 {livePulse!.rateLimitedCount}
              {livePulse!.earliestResetAt
                ? ` · ${formatResetClock(livePulse!.earliestResetAt)}`
                : ""}
            </span>
          )}
          {livePulse?.agyMinQuotaPct !== null &&
            livePulse?.agyMinQuotaPct !== undefined && (
              <span
                className={`inline-flex items-center rounded-full px-2 py-0.5 font-mono text-[10.5px] ${
                  livePulse.agyMinQuotaPct <= 20
                    ? "bg-amber-500/15 font-medium text-amber-700 dark:text-amber-300"
                    : "bg-[var(--surface-panel)] text-[var(--text-muted)]"
                }`}
              >
                AGY 配额 {livePulse.agyMinQuotaPct}%
              </span>
            )}
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              setDrilledProject(null);
              setQuery("@");
              inputRef.current?.focus();
            }}
            className="rounded px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-muted)] transition hover:bg-[var(--surface-panel)] hover:text-[var(--accent)]"
            title="输入 @项目名 [/引擎] Prompt 直接启动会话"
          >
            @ 发Prompt
          </button>
          <button
            type="button"
            onClick={() => {
              setDrilledProject(null);
              setQuery("# ");
              inputRef.current?.focus();
            }}
            className="rounded px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-muted)] transition hover:bg-[var(--surface-panel)] hover:text-emerald-600 dark:hover:text-emerald-400"
            title="输入 # [@项目名] 进展内容 1 秒落库"
          >
            # 记进展
          </button>
          <button
            type="button"
            onClick={() => {
              setDrilledProject(null);
              setQuery("? ");
              inputRef.current?.focus();
            }}
            className="rounded px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-muted)] transition hover:bg-[var(--surface-panel)] hover:text-[var(--accent)]"
            title="输入 ? 关键词 秒搜四引擎对话正文"
          >
            ? 全文搜
          </button>
        </div>
      </div>
      )}

      {/* Input Bar with Optional Project Drill-Down Breadcrumb Chip */}
      <div className="flex items-center gap-2 border-b border-[var(--border-hairline)] px-4 py-3">
        {drilledProject ? (
          <button
            type="button"
            data-testid="palette-drill-back"
            onClick={() => {
              setDrilledProject(null);
              setQuery("");
              inputRef.current?.focus();
            }}
            title="返回上级搜索 (Esc / Backspace)"
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-xs font-medium text-[var(--accent)] transition hover:brightness-95"
          >
            <ArrowLeft className="h-3 w-3" />
            <span className="max-w-[140px] truncate">
              {projectTitle(drilledProject)}
            </span>
            <X className="h-3 w-3 opacity-70" />
          </button>
        ) : inputModeInfo.mode === "prompt" ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-cyan-500/15 px-2 py-0.5 text-xs font-semibold text-cyan-700 dark:text-cyan-300">
            <Zap className="h-3 w-3" />
            直发 Prompt
          </span>
        ) : inputModeInfo.mode === "progress" ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-emerald-500/15 px-2 py-0.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
            <History className="h-3 w-3" />
            记进展
          </span>
        ) : inputModeInfo.mode === "sessions" ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-indigo-500/15 px-2 py-0.5 text-xs font-semibold text-indigo-700 dark:text-indigo-300">
            <MessageSquare className="h-3 w-3" />
            全文搜
          </span>
        ) : inputModeInfo.mode === "capture" ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--accent-soft)] px-2 py-0.5 text-xs font-semibold text-[var(--accent)]">
            <Plus className="h-3 w-3" />
            速记
          </span>
        ) : inputModeInfo.mode === "commands" ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-violet-500/15 px-2 py-0.5 font-mono text-xs font-semibold text-violet-600 dark:text-violet-300">
            &gt; 命令
          </span>
        ) : (
          <Search className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
        )}

        <input
          ref={inputRef}
          data-testid="command-palette-input"
          value={query}
          onChange={(e) => { setQuery(e.target.value); setTemplateDraft(null); }}
          placeholder={
            drilledProject
              ? `搜索「${projectTitle(drilledProject)}」的专属动作...`
              : inputModeInfo.mode === "sessions"
              ? "搜索四引擎会话，短词按 Enter 搜近期正文"
              : "搜项目/会话 · @ 发Prompt · # 记进展 · ? 搜全文 · + 待改 · > 命令"
          }
          className="min-w-0 flex-1 bg-transparent text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
        />
        <kbd className="shrink-0 rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
          ESC
        </kbd>
      </div>

      {/* Session search status & full-index rebuild (only shown in ? sessions mode) */}
      <SearchHint body={body} truncated={truncated} buttonOnly={!sessionsOnly} />
      {!drilledProject && inputModeInfo.mode === "sessions" && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)]/70 bg-[var(--surface-base)]/60 px-4 py-1.5 text-[10.5px] text-[var(--text-muted)]">
          <span>
            {sessionSearching
              ? "正在跨四引擎检索历史会话..."
              : totalIndexed !== null
              ? `已索引 ${totalIndexed} 条会话`
              : "四引擎全文检索"}
          </span>
          <button
            type="button"
            disabled={indexingFull}
            onClick={async () => {
              setIndexingFull(true);
              try {
                const st = await api.rebuildSessionSearchIndex(true);
                setTotalIndexed(st.totalIndexed);
                onToast?.(
                  `已完成全量历史会话索引（共 ${st.totalIndexed} 条，新增 ${st.newlyIndexed} 条）`,
                  "success"
                );
              } catch (e) {
                onToast?.(`建索引失败: ${String(e)}`, "error");
              } finally {
                setIndexingFull(false);
              }
            }}
            title="默认增量索引近 90 天；点击可覆盖全部历史 .jsonl 会话"
            className="text-[var(--accent)] hover:underline disabled:opacity-40"
          >
            {indexingFull ? "建全量索引中..." : "建全量索引"}
          </button>
        </div>
      )}

      {/* Body: Inline Direct Prompt / Progress / Quick Capture OR Result List */}
      {inputModeInfo.mode === "prompt" && parsedPrompt ? (
        <div
          data-testid="palette-direct-prompt"
          className="flex-1 space-y-3 overflow-y-auto p-4"
        >
          <PromptTemplatePicker onApply={setTemplateDraft} />
          {templateDraft !== null && (
            <textarea aria-label="派发模板（按目标项目填入变量）" value={templateDraft} rows={3}
              onChange={(e) => setTemplateDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key !== "Enter" || e.shiftKey) e.stopPropagation(); }}
              className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-2 text-xs" />
          )}
          <div className="rounded-xl border border-cyan-500/35 bg-cyan-500/8 p-3.5">
            <div className="flex items-start justify-between gap-2 text-xs">
              <span className="font-semibold text-[var(--text-primary)]">
                {templateDraft !== null ? "派发时自动填入目标项目的变量" : parsedPrompt.prompt || "输入要发送给 AI 的指令，回车直接启动会话（免切主窗口）..."}
              </span>
              <span className="shrink-0 rounded-md bg-cyan-500/15 px-2 py-0.5 font-mono text-[10.5px] font-semibold text-cyan-700 dark:text-cyan-300">
                {engineDisplayName(parsedPrompt.effectiveEngine)}
              </span>
            </div>
            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
              <span>
                目标项目：
                <strong className="text-[var(--text-primary)]">
                  {parsedPrompt.matchedProject
                    ? projectTitle(parsedPrompt.matchedProject)
                    : "未匹配到项目"}
                </strong>
              </span>
              <button
                type="button"
                disabled={
                  promptSubmitting ||
                  !directText ||
                  !parsedPrompt.matchedProject ||
                  parsedPrompt.matchedProject.isMissing
                }
                onClick={() => void submitDirectPrompt()}
                className="pm-btn-primary inline-flex items-center gap-1 rounded-lg px-3 py-1 text-xs font-medium disabled:opacity-40"
              >
                <Send className="h-3 w-3" />
                {promptSubmitting ? "启动中..." : "回车直发 (Enter)"}
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[10.5px] text-[var(--text-muted)]">执行引擎：</span>
            {enabledAiEngines.map((eng) => {
              const active = parsedPrompt.effectiveEngine === eng;
              return (
                <button
                  key={eng}
                  type="button"
                  onClick={() => {
                    setPromptEngineOverride(eng);
                    inputRef.current?.focus();
                  }}
                  className={`rounded-lg border px-2 py-0.5 text-[11px] font-medium transition ${
                    active
                      ? "border-cyan-500/50 bg-cyan-500/15 text-cyan-700 dark:text-cyan-300"
                      : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {engineDisplayName(eng)}
                </button>
              );
            })}
          </div>

          {parsedPrompt.candidateProjects.length > 0 && (
            <div>
              <div className="mb-1.5 text-[10.5px] font-medium text-[var(--text-muted)]">
                快速切换项目（Tab 循环 / 输入 @项目名）：
              </div>
              <div className="flex flex-wrap gap-1.5">
                {parsedPrompt.candidateProjects.map((proj) => {
                  const selected = parsedPrompt.matchedProject?.id === proj.id;
                  return (
                    <button
                      key={proj.id}
                      type="button"
                      onClick={() => {
                        setCaptureProjectOverrideId(proj.id);
                        inputRef.current?.focus();
                      }}
                      className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] transition ${
                        selected
                          ? "border-[var(--accent-border)] bg-[var(--accent-soft)] font-medium text-[var(--accent)]"
                          : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {proj.isPinned && (
                        <Pin className="h-2.5 w-2.5 fill-amber-500 text-amber-500" />
                      )}
                      {projectTitle(proj)}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <p className="text-[11px] text-[var(--text-muted)]">
            语法提示：<code className="font-mono">@项目名 /t3 帮我排查登录超时</code>{" "}
            （可选引擎标记：<code className="font-mono">/t3 /claude /codex /agy</code>）
          </p>
        </div>
      ) : inputModeInfo.mode === "progress" && parsedProgress ? (
        <div
          data-testid="palette-inline-progress"
          className="flex-1 space-y-3 overflow-y-auto p-4"
        >
          <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/8 p-3.5">
            <div className="flex items-start justify-between gap-2 text-xs">
              <span className="font-semibold text-[var(--text-primary)]">
                {parsedProgress.content || "输入今日进展，回车 1 秒写入项目日志（免切主窗口）..."}
              </span>
              <span className="shrink-0 rounded-md bg-emerald-500/15 px-2 py-0.5 text-[10.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                进展日志
              </span>
            </div>
            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
              <div className="flex flex-wrap items-center gap-3">
                <span>
                  目标项目：
                  <strong className="text-[var(--text-primary)]">
                    {parsedProgress.matchedProject
                      ? projectTitle(parsedProgress.matchedProject)
                      : "未匹配到项目"}
                  </strong>
                </span>
                <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-[var(--text-muted)]">
                  <input
                    type="checkbox"
                    checked={progressUpdateFocus}
                    onChange={(e) => setProgressUpdateFocus(e.target.checked)}
                    className="rounded accent-emerald-600"
                  />
                  同时更新为「当前焦点」
                </label>
              </div>
              <button
                type="button"
                disabled={
                  progressSubmitting ||
                  !parsedProgress.content ||
                  !parsedProgress.matchedProject
                }
                onClick={() => void submitInlineProgress()}
                className="pm-btn-primary rounded-lg px-3 py-1 text-xs font-medium disabled:opacity-40"
              >
                {progressSubmitting ? "保存中..." : "回车落库 (Enter)"}
              </button>
            </div>
          </div>

          {parsedProgress.candidateProjects.length > 0 && (
            <div>
              <div className="mb-1.5 text-[10.5px] font-medium text-[var(--text-muted)]">
                快速切换项目（Tab 循环 / 输入 @项目名）：
              </div>
              <div className="flex flex-wrap gap-1.5">
                {parsedProgress.candidateProjects.map((proj) => {
                  const selected = parsedProgress.matchedProject?.id === proj.id;
                  return (
                    <button
                      key={proj.id}
                      type="button"
                      onClick={() => {
                        setCaptureProjectOverrideId(proj.id);
                        inputRef.current?.focus();
                      }}
                      className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] transition ${
                        selected
                          ? "border-emerald-500/45 bg-emerald-500/12 font-medium text-emerald-700 dark:text-emerald-300"
                          : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {proj.isPinned && (
                        <Pin className="h-2.5 w-2.5 fill-amber-500 text-amber-500" />
                      )}
                      {projectTitle(proj)}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <p className="text-[11px] text-[var(--text-muted)]">
            语法提示：<code className="font-mono"># @项目名 完成导航精简并全量过测</code>
          </p>
        </div>
      ) : inputModeInfo.mode === "capture" && parsedCapture ? (
        <div
          data-testid="palette-inline-capture"
          className="flex-1 space-y-3 overflow-y-auto p-4"
        >
          <div className="rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)]/35 p-3.5">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-[var(--text-primary)]">
                {parsedCapture.title || "输入待改项内容，回车 1 秒入库..."}
              </span>
              <span
                className={`shrink-0 rounded-md border px-1.5 py-0.5 text-[10.5px] font-semibold ${PRIORITY_META[parsedCapture.priority].badgeClass}`}
              >
                {PRIORITY_META[parsedCapture.priority].label}优先级
              </span>
            </div>
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
              <span>
                目标项目：
                <strong className="text-[var(--text-primary)]">
                  {parsedCapture.matchedProject
                    ? projectTitle(parsedCapture.matchedProject)
                    : "未匹配到项目"}
                </strong>
              </span>
              <button
                type="button"
                disabled={
                  captureSubmitting ||
                  !parsedCapture.title ||
                  !parsedCapture.matchedProject
                }
                onClick={() => void submitInlineCapture()}
                className="pm-btn-primary rounded-lg px-3 py-1 text-xs font-medium disabled:opacity-40"
              >
                {captureSubmitting ? "保存中..." : "回车保存 (Enter)"}
              </button>
            </div>
          </div>

          {parsedCapture.candidateProjects.length > 0 && (
            <div>
              <div className="mb-1.5 text-[10.5px] font-medium text-[var(--text-muted)]">
                快速切换目标项目（或按 Tab 循环 / 输入 @项目名）：
              </div>
              <div className="flex flex-wrap gap-1.5">
                {parsedCapture.candidateProjects.map((proj) => {
                  const selected = parsedCapture.matchedProject?.id === proj.id;
                  return (
                    <button
                      key={proj.id}
                      type="button"
                      onClick={() => {
                        setCaptureProjectOverrideId(proj.id);
                        inputRef.current?.focus();
                      }}
                      className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] transition ${
                        selected
                          ? "border-[var(--accent-border)] bg-[var(--accent-soft)] font-medium text-[var(--accent)]"
                          : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {proj.isPinned && (
                        <Pin className="h-2.5 w-2.5 fill-amber-500 text-amber-500" />
                      )}
                      {projectTitle(proj)}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <p className="text-[11px] text-[var(--text-muted)]">
            语法提示：<code className="font-mono">+ @项目名 修复登录闪烁 !高</code>{" "}
            （支持 <code className="font-mono">!高 / !中 / !低</code>）
          </p>
        </div>
      ) : (
        <div
          className={`overflow-y-auto p-2 ${standalone ? "min-h-0 flex-1" : "max-h-80"}`}
        >
          {items.length === 0 ? (
            <div className="py-8 text-center text-xs text-[var(--text-muted)]">
              {inputModeInfo.mode === "sessions"
                ? inputModeInfo.body.length === 0
                  ? "输入任意中文或英文关键词，即可跨项目检索四引擎历史会话"
                  : sessionSearching
                  ? "正在检索历史会话..."
                  : "没有匹配的历史会话（可点上方「建全量索引」覆盖 90 天前的记录）"
                : "没有匹配的项目、会话或命令"}
            </div>
          ) : (
            items.map((item, idx) => {
              const selected = idx === activeIdx;
              const hit = item.sessionHit;
              const stateBadge = hit
                ? sessionStateMeta(hit.cardState, hit.engine)
                : null;
              return (
                <div
                  key={item.id}
                  ref={(el) => {
                    itemRefs.current[idx] = el;
                  }}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={item.onSelect}
                  style={{opacity:item.project&&isArchived(item.project)||item.badge?.includes("[已归档]") ? 0.76:1}}
                  className={`group flex w-full cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2 text-left transition ${
                    selected
                      ? "bg-[var(--accent-soft)] text-[var(--text-primary)]"
                      : "text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]/70"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    {item.kind === "project" ? (
                      item.pinned ? (
                        <Pin className="h-3.5 w-3.5 shrink-0 fill-amber-500 text-amber-500" />
                      ) : (
                        <span
                          className={`h-2 w-2 shrink-0 rounded-full ${
                            item.dotClass ?? "bg-slate-400"
                          }`}
                        />
                      )
                    ) : item.kind === "session" ? (
                      <MessageSquare className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                    ) : (
                      <span className="text-[var(--text-muted)]">
                        {renderActionIcon(item.id)}
                      </span>
                    )}
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-xs font-medium">
                          {item.title}
                        </span>
                        {item.starred && (
                          <Star className="h-3 w-3 shrink-0 fill-amber-500 text-amber-500" />
                        )}
                        {stateBadge && (
                          <span
                            className={`shrink-0 rounded px-1.5 py-0.5 text-[9.5px] font-medium ${stateBadge.cls}`}
                          >
                            {stateBadge.label}
                          </span>
                        )}
                      </div>
                      <div className="truncate text-[11px] text-[var(--text-muted)]">
                        {item.kind === "session" && deferredQuery.trim() ? (
                          <HighlightSnippet text={item.subtitle} query={deferredMode.body} />
                        ) : (
                          item.subtitle
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {hit &&
                      (!hit.engine || hit.engine === "claude") &&
                      hit.cardState === "deleted" && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            api
                              .restoreDeletedAgentSessions([hit.jsonlPath], false)
                              .then((rep) => {
                                onToast?.(rep.message, "success");
                                onStealthChanged?.();
                              })
                              .catch((err) => onToast?.(String(err), "error"));
                          }}
                          title="重建该会话的原生 Agent View 卡片"
                          className="inline-flex items-center gap-0.5 rounded-md border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
                        >
                          <RotateCcw className="h-2.5 w-2.5" />
                          恢复卡片
                        </button>
                      )}
                    {hit && hit.cardState!=="hidden" && (
                      <span className="inline-flex items-center gap-0.5 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent)]">
                        <Terminal className="h-2.5 w-2.5" />
                        {hit.cardState === "deleted" ? "续聊" : "接入"}
                      </span>
                    )}
                    {item.kind === "project" && item.project && (
                      <div
                        className={`flex items-center gap-1 transition ${
                          selected
                            ? "opacity-100"
                            : "opacity-0 group-hover:opacity-100"
                        }`}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          data-testid={`palette-drill-btn-${item.project.id}`}
                          title="原地展开项目专属动作 (Tab)"
                          onClick={() => {
                            setDrilledProject(item.project!);
                            setQuery("");
                            setActiveIdx(0);
                            inputRef.current?.focus();
                          }}
                          className="inline-flex items-center gap-0.5 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                        >
                          动作
                          <kbd className="font-mono text-[9px] opacity-70">Tab</kbd>
                        </button>
                        {!item.project.isMissing && (
                          <button
                            type="button"
                            title={`使用默认引擎续聊 (Ctrl+Enter)`}
                            onClick={() => {
                              onClose();
                              launchProjectEngine(item.project!);
                            }}
                            className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                          >
                            <Play className="h-2.5 w-2.5" />
                            续聊
                          </button>
                        )}
                      </div>
                    )}
                    {item.badge && (
                      <span className="rounded-md bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                        {item.badge}
                      </span>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-hairline)] bg-[var(--surface-base)]/60 px-4 py-2 text-[10.5px] text-[var(--text-muted)]">
        <span>
          {drilledProject
            ? "↑↓ 选择 · Enter 执行 · Backspace 返回"
            : inputModeInfo.mode === "prompt"
            ? "Enter 立即直发会话 · Tab 切换项目 · Esc 取消"
            : inputModeInfo.mode === "progress"
            ? "Enter 写入进展日志 · Tab 切换项目 · Esc 取消"
            : inputModeInfo.mode === "capture"
            ? "Enter 立即记入 · Tab 切换项目 · Esc 取消"
            : "↑↓ 选择 · Tab 项目动作 · @ 发Prompt · # 记进展 · ? 搜全文 · + 待改 · > 命令"}
        </span>
        <span>Ctrl+Enter 默认引擎续聊 · Alt+Enter 编辑器</span>
      </div>
    </div>
  );

  if (standalone) {
    return panel;
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/45 px-4 pt-[13vh] backdrop-blur-[2px]"
      onClick={onClose}
    >
      {panel}
    </div>
  );
}
