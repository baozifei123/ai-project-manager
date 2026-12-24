import {
  ArrowUpToLine,
  Copy,
  Edit3,
  Flag,
  Layers,
  Play,
  Send,
  Sparkles,
  Terminal,
  Trash2,
} from "lucide-react";
import { api, copyTextToClipboard } from "../../api";
import {
  engineDisplayName,
  launchEngineBackground,
  launchEngineWithPrompt,
} from "../../lib/aiEngine";
import { buildEnrichedPromptBundle } from "../../lib/promptBundle";
import {
  PRIORITY_META,
  PRIORITY_ORDER,
  STATUS_META,
  type AiEngine,
  type ChangeItem,
  type ChangeKind,
  type ChangeStatus,
  type Priority,
  type ProgressEntry,
  type ProjectView,
} from "../../types";
import { ContextMenu, type ContextMenuEntry } from "../ContextMenu";

export function ProjectChangeContextMenu({
  menuState,
  onClose,
  view,
  progressEntries,
  includePromptContext,
  firstOpenChangeId,
  enabledAiEngines,
  onReloadDetail,
  onProjectUpdated,
  onStartEditItem,
  onDeleteItem,
  onToast,
}: {
  menuState: { x: number; y: number; data: ChangeItem } | null;
  onClose: () => void;
  view: ProjectView;
  progressEntries: ProgressEntry[];
  includePromptContext: boolean;
  firstOpenChangeId: string | null;
  enabledAiEngines: AiEngine[];
  onReloadDetail: () => Promise<void>;
  onProjectUpdated: () => void;
  onStartEditItem: (
    itemId: string,
    draft: {
      title: string;
      description: string;
      kind: ChangeKind;
      priority: Priority;
      status: ChangeStatus;
      tagsStr: string;
    }
  ) => void;
  onDeleteItem: (item: ChangeItem) => Promise<void> | void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}) {
  if (!menuState) return null;

  const item = menuState.data;
  const resolvePrompt = () =>
    buildEnrichedPromptBundle(view, [item], {
      includeContext: includePromptContext,
      prefetchedProgress: progressEntries,
    });
  const isUnfinished = item.status === "open" || item.status === "in_progress";
  const isNextItem = item.id === firstOpenChangeId;
  const statusOrder: ChangeStatus[] = ["open", "in_progress", "done", "dropped"];

  const dispatchToEngine = async (engine: AiEngine, background = false) => {
    try {
      const prompt = await resolvePrompt();
      if (background) {
        const out = await launchEngineBackground(
          engine,
          view.path,
          prompt,
          false,
          item.title,
          view.health.git.branch || "HEAD"
        );
        await api.batchMarkInProgress([item.id]);
        await onReloadDetail();
        onProjectUpdated();
        onToast(
          `已通过 ${engineDisplayName(engine)} 后台派发「${item.title}」· ${out.split(/\r?\n/)[0]}`,
          "success"
        );
      } else {
        await launchEngineWithPrompt(engine, view.path, prompt, item.title);
        await api.batchMarkInProgress([item.id]);
        await onReloadDetail();
        onProjectUpdated();
        onToast(
          `已启动 ${engineDisplayName(engine)} 执行「${item.title}」`,
          "success"
        );
      }
    } catch (err) {
      onToast(`派发失败: ${String(err)}`, "error");
    }
  };

  const menuItems: ContextMenuEntry[] = [
    {
      type: "header",
      label: item.title,
      badge: STATUS_META[item.status].label,
    },
    { type: "separator" },
  ];

  if (isUnfinished && !view.isMissing) {
    const dispatchEntries: ContextMenuEntry[] = [];
    if (enabledAiEngines.includes("claude")) {
      dispatchEntries.push(
        {
          type: "item",
          id: "detail-dispatch-claude",
          label: "派发给 Claude Code 终端",
          icon: <Play className="h-3.5 w-3.5" />,
          tone: "accent",
          onSelect: () => void dispatchToEngine("claude", false),
        },
        {
          type: "item",
          id: "detail-dispatch-claude-bg",
          label: "Claude 后台静默执行 (--bg)",
          icon: <Send className="h-3.5 w-3.5" />,
          onSelect: () => void dispatchToEngine("claude", true),
        }
      );
    }
    if (enabledAiEngines.includes("agy")) {
      dispatchEntries.push({
        type: "item",
        id: "detail-dispatch-agy",
        label: "派发给 Antigravity (AGY)",
        icon: <Sparkles className="h-3.5 w-3.5" />,
        tone: "indigo",
        onSelect: () => void dispatchToEngine("agy", false),
      });
    }
    if (enabledAiEngines.includes("t3")) {
      dispatchEntries.push({
        type: "item",
        id: "detail-dispatch-t3",
        label: "在 T3 Code 新建线程执行",
        icon: <Sparkles className="h-3.5 w-3.5" />,
        onSelect: () => void dispatchToEngine("t3", true),
      });
    }
    if (enabledAiEngines.includes("codex")) {
      dispatchEntries.push(
        {
          type: "item",
          id: "detail-dispatch-codex",
          label: "派发给 Codex CLI",
          icon: <Terminal className="h-3.5 w-3.5" />,
          tone: "warning",
          onSelect: () => void dispatchToEngine("codex", false),
        },
        {
          type: "item",
          id: "detail-dispatch-codex-bg",
          label: "Codex 后台静默执行 (exec)",
          icon: <Send className="h-3.5 w-3.5" />,
          onSelect: () => void dispatchToEngine("codex", true),
        }
      );
    }
    if (dispatchEntries.length > 0) {
      menuItems.push({
        type: "submenu",
        id: "detail-dispatch-ai",
        label: "派发给 AI 执行",
        icon: <Sparkles className="h-3.5 w-3.5" />,
        tone: "accent",
        items: dispatchEntries,
      });
    }
  }

  menuItems.push(
    {
      type: "submenu",
      id: "detail-change-status",
      label: "更改状态",
      icon: <Layers className="h-3.5 w-3.5" />,
      badge: STATUS_META[item.status].label,
      items: statusOrder.map((st) => ({
        type: "item" as const,
        id: `detail-st-${st}`,
        label: STATUS_META[st].label,
        checked: item.status === st,
        onSelect: async () => {
          if (st === item.status) return;
          const prevStatus = item.status;
          try {
            await api.updateChangeItem({ id: item.id, status: st });
            await onReloadDetail();
            onProjectUpdated();
            onToast(
              `已将「${item.title}」设为 ${STATUS_META[st].label}`,
              "success",
              {
                label: "撤销",
                onClick: async () => {
                  await api.updateChangeItem({ id: item.id, status: prevStatus });
                  await onReloadDetail();
                  onProjectUpdated();
                },
              }
            );
          } catch (err) {
            onToast(`更新状态失败: ${String(err)}`, "error");
          }
        },
      })),
    },
    {
      type: "submenu",
      id: "detail-change-priority",
      label: "设置优先级",
      icon: <Flag className="h-3.5 w-3.5" />,
      badge: PRIORITY_META[item.priority].label,
      items: PRIORITY_ORDER.map((pr) => ({
        type: "item" as const,
        id: `detail-pr-${pr}`,
        label: `${PRIORITY_META[pr].label}优先级`,
        checked: item.priority === pr,
        onSelect: async () => {
          if (pr === item.priority) return;
          const prevPriority = item.priority;
          try {
            await api.updateChangeItem({ id: item.id, priority: pr });
            await onReloadDetail();
            onProjectUpdated();
            onToast(
              `已将「${item.title}」设为${PRIORITY_META[pr].label}优先级`,
              "success",
              {
                label: "撤销",
                onClick: async () => {
                  await api.updateChangeItem({
                    id: item.id,
                    priority: prevPriority,
                  });
                  await onReloadDetail();
                  onProjectUpdated();
                },
              }
            );
          } catch (err) {
            onToast(`更新优先级失败: ${String(err)}`, "error");
          }
        },
      })),
    }
  );

  if (isUnfinished && !isNextItem) {
    menuItems.push({
      type: "item",
      id: "detail-promote-next",
      label: "置顶为项目「下一步」",
      icon: <ArrowUpToLine className="h-3.5 w-3.5" />,
      onSelect: async () => {
        try {
          await api.promoteChangeItemToNext(item.id);
          await onReloadDetail();
          onProjectUpdated();
          onToast(`已将「${item.title}」设为下一步`, "success");
        } catch (err) {
          onToast(`设为下一步失败: ${String(err)}`, "error");
        }
      },
    });
  }

  menuItems.push(
    { type: "separator" },
    {
      type: "item",
      id: "detail-copy-prompt",
      label: "复制任务 Prompt 包",
      icon: <Copy className="h-3.5 w-3.5" />,
      onSelect: () => {
        resolvePrompt()
          .then((p) => copyTextToClipboard(p))
          .then(() => onToast("已复制任务 Prompt 包", "success"))
          .catch((err) => onToast(String(err), "error"));
      },
    },
    {
      type: "item",
      id: "detail-edit-change",
      label: "编辑待改项",
      icon: <Edit3 className="h-3.5 w-3.5" />,
      onSelect: () => {
        onStartEditItem(item.id, {
          title: item.title,
          description: item.description,
          kind: item.kind,
          priority: item.priority,
          status: item.status,
          tagsStr: item.tags.join(", "),
        });
      },
    },
    { type: "separator" },
    {
      type: "item",
      id: "detail-delete-change",
      label: "删除待改项",
      icon: <Trash2 className="h-3.5 w-3.5" />,
      tone: "danger",
      onSelect: () => void onDeleteItem(item),
    }
  );

  return (
    <ContextMenu
      x={menuState.x}
      y={menuState.y}
      items={menuItems}
      onClose={onClose}
    />
  );
}
