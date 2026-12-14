import {
  ArrowUpRight,
  Code2,
  Copy,
  Flag,
  FolderKanban,
  FolderOpen,
  Layers,
  Pin,
  PinOff,
  Play,
  Plus,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Terminal,
} from "lucide-react";
import { api, copyTextToClipboard } from "../api";
import {
  PRIORITY_META,
  PRIORITY_ORDER,
  STAGE_META,
  STAGE_ORDER,
  projectTitle,
  type AiEngine,
  type LifecycleStage,
  type Priority,
  type ProjectView,
} from "../types";
import { ContextMenu, type ContextMenuEntry } from "./ContextMenu";

export interface ProjectContextMenuProps {
  project: ProjectView;
  x: number;
  y: number;
  enabledAiEngines?: AiEngine[];
  allGroupNames?: string[];
  onClose: () => void;
  onOpenProject: (id: string) => void;
  onTogglePin?: (p: ProjectView) => void;
  onQuickChangeStage?: (id: string, stage: LifecycleStage) => void;
  onQuickChangePriority?: (id: string, priority: Priority) => void;
  onQuickChangeGroup?: (id: string, groupName: string | null) => void;
  onQuickCaptureForProject?: (projectId: string) => void;
  onContinueClaude?: (path: string) => void;
  onOpenEditor?: (path: string) => void;
  onOpenTerminal?: (path: string) => void;
  onOpenExplorer?: (path: string) => void;
  hasRestorableSessions?: boolean;
  onRestoreProjectSessions?: (projectId: string) => void;
  onToast?: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}

export function ProjectContextMenu({
  project,
  x,
  y,
  enabledAiEngines = ["claude", "agy", "t3"],
  allGroupNames = [],
  onClose,
  onOpenProject,
  onTogglePin,
  onQuickChangeStage,
  onQuickChangePriority,
  onQuickChangeGroup,
  onQuickCaptureForProject,
  onContinueClaude,
  onOpenEditor,
  onOpenTerminal,
  onOpenExplorer,
  hasRestorableSessions = false,
  onRestoreProjectSessions,
  onToast,
}: ProjectContextMenuProps) {
  const title = projectTitle(project);
  const claudeEnabled = enabledAiEngines.includes("claude");
  const agyEnabled = enabledAiEngines.includes("agy");
  const t3Enabled = enabledAiEngines.includes("t3");
  const codexEnabled = enabledAiEngines.includes("codex");

  const aiLaunchItems: ContextMenuEntry[] = [];
  if (!project.isMissing) {
    if (claudeEnabled) {
      aiLaunchItems.push({
        type: "item",
        id: "launch-claude",
        label: "继续 Claude Code",
        icon: <Play className="h-3.5 w-3.5" />,
        tone: "accent",
        onSelect: () => {
          if (onContinueClaude) onContinueClaude(project.path);
          else
            api
              .openClaudeContinueTerminal(project.path)
              .catch((e: unknown) => onToast?.(String(e), "error"));
        },
      });
    }
    if (agyEnabled) {
      aiLaunchItems.push({
        type: "item",
        id: "launch-agy",
        label: "打开反重力 CLI (agy)",
        icon: <Sparkles className="h-3.5 w-3.5" />,
        tone: "indigo",
        onSelect: () => {
          api
            .openAgyContinueTerminal(project.path)
            .then(() => onToast?.("已打开反重力 CLI (agy)", "success"))
            .catch((e: unknown) => onToast?.(String(e), "error"));
        },
      });
    }
    if (t3Enabled) {
      aiLaunchItems.push({
        type: "item",
        id: "launch-t3",
        label: "在 T3 Code 中打开",
        icon: <Sparkles className="h-3.5 w-3.5" />,
        onSelect: () => {
          api
            .launchT3App(null, project.path)
            .then((msg) => onToast?.(msg, "success"))
            .catch((e) => onToast?.(String(e), "error"));
        },
      });
    }
    if (codexEnabled) {
      aiLaunchItems.push(
        {
          type: "item",
          id: "launch-codex",
          label: "打开 Codex CLI (codex)",
          icon: <Terminal className="h-3.5 w-3.5" />,
          tone: "warning",
          onSelect: () => {
            api
              .openCodexContinueTerminal(project.path)
              .then(() => onToast?.("已打开 Codex CLI 续聊终端", "success"))
              .catch((e: unknown) => onToast?.(String(e), "error"));
          },
        },
        {
          type: "item",
          id: "launch-codex-app",
          label: "在 Codex App 中打开",
          icon: <ArrowUpRight className="h-3.5 w-3.5" />,
          onSelect: () => {
            api
              .openCodexApp(project.path)
              .then((msg) => onToast?.(msg, "success"))
              .catch((e: unknown) => onToast?.(String(e), "error"));
          },
        }
      );
    }
    aiLaunchItems.push({ type: "separator" });
    aiLaunchItems.push({
      type: "item",
      id: "trust-dir",
      label: "信任此目录 (Claude + 反重力 + Codex)",
      icon: <ShieldCheck className="h-3.5 w-3.5" />,
      tone: "warning",
      onSelect: () => {
        Promise.all([
          api.trustClaudeDirectories([project.path]),
          api.trustAgyDirectories([project.path]).catch(() => null),
          api.trustCodexDirectories([project.path]).catch(() => null),
        ])
          .then(([rep]) =>
            onToast?.(`${rep.message}（已同步反重力与 Codex 信任）`, "success")
          )
          .catch((err) => onToast?.(String(err), "error"));
      },
    });
  }

  const items: ContextMenuEntry[] = [
    {
      type: "header",
      label: title,
      badge: STAGE_META[project.stage].shortLabel,
    },
    { type: "separator" },
    {
      type: "item",
      id: "open-detail",
      label: "打开项目详情",
      icon: <ArrowUpRight className="h-3.5 w-3.5" />,
      tone: "accent",
      onSelect: () => onOpenProject(project.id),
    },
  ];

  if (aiLaunchItems.length > 0) {
    items.push({
      type: "submenu",
      id: "launch-ai",
      label: "启动 AI 引擎",
      icon: <Sparkles className="h-3.5 w-3.5" />,
      tone: "indigo",
      items: aiLaunchItems,
    });
  }

  if (!project.isMissing) {
    items.push({
      type: "submenu",
      id: "open-tools",
      label: "打开本地工具",
      icon: <Code2 className="h-3.5 w-3.5" />,
      items: [
        {
          type: "item",
          id: "open-editor",
          label: "在编辑器中打开",
          icon: <Code2 className="h-3.5 w-3.5" />,
          onSelect: () => {
            if (onOpenEditor) onOpenEditor(project.path);
            else api.openInEditor(project.path).catch((e) => onToast?.(String(e), "error"));
          },
        },
        {
          type: "item",
          id: "open-terminal",
          label: "打开终端",
          icon: <Terminal className="h-3.5 w-3.5" />,
          onSelect: () => {
            if (onOpenTerminal) onOpenTerminal(project.path);
            else api.openInTerminal(project.path).catch((e) => onToast?.(String(e), "error"));
          },
        },
        {
          type: "item",
          id: "open-explorer",
          label: "在资源管理器打开",
          icon: <FolderOpen className="h-3.5 w-3.5" />,
          onSelect: () => {
            if (onOpenExplorer) onOpenExplorer(project.path);
            else api.openInExplorer(project.path).catch((e) => onToast?.(String(e), "error"));
          },
        },
        { type: "separator" },
        {
          type: "item",
          id: "copy-path",
          label: "复制项目路径",
          icon: <Copy className="h-3.5 w-3.5" />,
          onSelect: () => {
            copyTextToClipboard(project.path)
              .then(() => onToast?.("已复制项目路径", "success"))
              .catch((e) => onToast?.(String(e), "error"));
          },
        },
      ],
    });
  }

  items.push({ type: "separator" });

  if (onQuickCaptureForProject) {
    items.push({
      type: "item",
      id: "quick-capture",
      label: "快速添加需求",
      icon: <Plus className="h-3.5 w-3.5" />,
      onSelect: () => onQuickCaptureForProject(project.id),
    });
  }

  if (onQuickChangeStage) {
    const prevStage = project.stage;
    items.push({
      type: "submenu",
      id: "change-stage",
      label: "更改阶段",
      icon: <Layers className="h-3.5 w-3.5" />,
      badge: STAGE_META[project.stage].shortLabel,
      items: STAGE_ORDER.map((st) => ({
        type: "item" as const,
        id: `stage-${st}`,
        label: STAGE_META[st].label,
        checked: project.stage === st,
        onSelect: () => {
          if (st === prevStage) return;
          onQuickChangeStage(project.id, st);
        },
      })),
    });
  }

  if (onQuickChangePriority) {
    const prevPriority = project.priority;
    items.push({
      type: "submenu",
      id: "change-priority",
      label: "设置优先级",
      icon: <Flag className="h-3.5 w-3.5" />,
      badge: PRIORITY_META[project.priority].label,
      items: PRIORITY_ORDER.map((pr) => ({
        type: "item" as const,
        id: `priority-${pr}`,
        label: `${PRIORITY_META[pr].label}优先级`,
        checked: project.priority === pr,
        onSelect: () => {
          if (pr === prevPriority) return;
          onQuickChangePriority(project.id, pr);
          onToast?.(
            `已将「${title}」设为${PRIORITY_META[pr].label}优先级`,
            "success",
            {
              label: "撤销",
              onClick: () => onQuickChangePriority(project.id, prevPriority),
            }
          );
        },
      })),
    });
  }

  if (onQuickChangeGroup && allGroupNames.length > 0) {
    const prevGroup = project.groupName ?? null;
    items.push({
      type: "submenu",
      id: "change-group",
      label: "移动分组",
      icon: <FolderKanban className="h-3.5 w-3.5" />,
      badge: project.groupName ?? "未分组",
      items: [
        {
          type: "item",
          id: "group-none",
          label: "取消分组",
          checked: !project.groupName,
          onSelect: () => {
            onQuickChangeGroup(project.id, null);
            onToast?.(`已取消「${title}」的分组`, "success", {
              label: "撤销",
              onClick: () => onQuickChangeGroup(project.id, prevGroup),
            });
          },
        },
        { type: "separator" },
        ...allGroupNames.map((g) => ({
          type: "item" as const,
          id: `group-${g}`,
          label: g,
          checked: project.groupName === g,
          onSelect: () => {
            onQuickChangeGroup(project.id, g);
            onToast?.(`已将「${title}」移至分组「${g}」`, "success", {
              label: "撤销",
              onClick: () => onQuickChangeGroup(project.id, prevGroup),
            });
          },
        })),
      ],
    });
  }

  if (hasRestorableSessions && onRestoreProjectSessions) {
    items.push({
      type: "item",
      id: "restore-project-sessions",
      label: "恢复该项目关联会话",
      icon: <RotateCcw className="h-3.5 w-3.5" />,
      tone: "accent",
      onSelect: () => onRestoreProjectSessions(project.id),
    });
  }

  if (onTogglePin) {
    items.push({
      type: "item",
      id: "toggle-pin",
      label: project.isPinned ? "取消置顶" : "置顶项目",
      icon: project.isPinned ? (
        <PinOff className="h-3.5 w-3.5" />
      ) : (
        <Pin className="h-3.5 w-3.5" />
      ),
      onSelect: () => onTogglePin(project),
    });
  }

  return <ContextMenu x={x} y={y} items={items} onClose={onClose} />;
}
