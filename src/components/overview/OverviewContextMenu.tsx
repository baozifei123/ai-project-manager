import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ArrowUpRight,
  ArrowUpToLine,
  Check,
  Code2,
  FolderOpen,
  Layers,
  Pin,
  Play,
  Plus,
  Shield,
  ShieldCheck,
  Sparkles,
  Star,
  Tag,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../../api";
import { engineShortTag, resolveEffectiveEngine } from "../../lib/aiEngine";
import { isArchived } from "../../lib/archive";
import { tagChipClass } from "../../lib/overviewUtils";
import { getProjectStealthStats } from "../../lib/stealthUtils";
import {
  projectTitle,
  type AgentStealthOverview,
  type AiEngine,
  type ProjectView,
} from "../../types";
import { ContextMenu, type ContextMenuEntry } from "../ContextMenu";

export interface OverviewProjectOverlaysProps {
  projectMenu: { project: ProjectView; x: number; y: number } | null;
  setProjectMenu: (v: { project: ProjectView; x: number; y: number } | null) => void;
  groupPicker: { projectId: string; x: number; y: number } | null;
  setGroupPicker: (v: { projectId: string; x: number; y: number } | null) => void;
  groupPickerDraft: string;
  setGroupPickerDraft: (v: string) => void;
  tagPicker: { projectId: string; x: number; y: number } | null;
  setTagPicker: (v: { projectId: string; x: number; y: number } | null) => void;
  tagPickerDraft: string;
  setTagPickerDraft: (v: string) => void;
  projects: ProjectView[];
  filtered: ProjectView[];
  existingGroupNames: string[];
  allTags: { tag: string; count: number }[];
  defaultAiEngine: AiEngine;
  enabledAiEngines: AiEngine[];
  claudeEnabled: boolean;
  t3Enabled: boolean;
  agyEnabled: boolean;
  codexEnabled: boolean;
  stealthOverview: AgentStealthOverview | null;
  starredProjectIds?: Set<string>;
  canManualReorder: boolean;
  continueProject: (p: ProjectView) => void;
  onContinueClaude?: (path: string) => void;
  onOpenProjectInSessions?: (p: ProjectView, engine?: AiEngine) => void;
  onOpenEditor: (path: string) => void;
  onOpenTerminal: (path: string) => void;
  onOpenExplorer: (path: string) => void;
  onQuickCaptureForProject?: (projectId: string) => void;
  onQuickChangeGroup: (id: string, groupName: string | null) => void;
  onUpdateProjectTags: (projectId: string, nextTags: string[]) => Promise<void> | void;
  onTogglePin: (p: ProjectView) => void;
  onToggleStar?: (p: ProjectView) => void;
  onMoveProject: (p: ProjectView, dir: "top" | "up" | "down") => Promise<void> | void;
  onToggleProtectProject?: (p: ProjectView) => void;
  onToggleHideProject?: (p: ProjectView) => void;
  onRemoveProject: (p: ProjectView) => void;
  onStealthChanged: () => void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}

export function OverviewProjectOverlays({
  projectMenu,
  setProjectMenu,
  groupPicker,
  setGroupPicker,
  groupPickerDraft,
  setGroupPickerDraft,
  tagPicker,
  setTagPicker,
  tagPickerDraft,
  setTagPickerDraft,
  projects,
  filtered,
  existingGroupNames,
  allTags,
  defaultAiEngine,
  enabledAiEngines,
  claudeEnabled,
  t3Enabled,
  agyEnabled,
  codexEnabled,
  stealthOverview,
  starredProjectIds,
  canManualReorder,
  continueProject,
  onContinueClaude,
  onOpenProjectInSessions,
  onOpenEditor,
  onOpenTerminal,
  onOpenExplorer,
  onQuickCaptureForProject,
  onQuickChangeGroup,
  onUpdateProjectTags,
  onTogglePin,
  onToggleStar,
  onMoveProject,
  onToggleProtectProject,
  onToggleHideProject,
  onRemoveProject,
  onStealthChanged,
  onToast,
}: OverviewProjectOverlaysProps) {
  return (
    <>
      {projectMenu &&
        (() => {
          const p =
            projects.find((item) => item.id === projectMenu.project.id) ??
            projectMenu.project;
          const st = getProjectStealthStats(stealthOverview, p.path);
          const effEngine = resolveEffectiveEngine(p, {
            defaultAiEngine,
            enabledAiEngines,
          });
          const latestVisible = st.visible[0] ?? null;
          const notable = [
            ...st.blockedSessions.map((s) => ({ s, kind: "blocked" as const })),
            ...st.unreadSessions.map((s) => ({ s, kind: "unread" as const })),
          ].slice(0, 3);

          const engineSubItems: ContextMenuEntry[] = [];
          if (!p.isMissing) {
            if (claudeEnabled) {
              for (const { s, kind } of notable) {
                engineSubItems.push({
                  type: "item",
                  label: `接入${kind === "blocked" ? "阻塞" : "未读"}：${s.name || s.id}`,
                  icon: <Play className="h-3.5 w-3.5" />,
                  tone: kind === "blocked" ? "warning" : "accent",
                  onSelect: () => {
                    api
                      .openClaudeAttachTerminal(s.cwd ?? p.path, s.id, s.sessionId)
                      .then(() => {
                        onStealthChanged();
                        onToast(`已接入「${s.name || s.id}」`, "success");
                      })
                      .catch((err) => onToast(String(err), "error"));
                  },
                });
              }
              if (notable.length > 0) engineSubItems.push({ type: "separator" });
              engineSubItems.push({
                type: "item",
                label: "Claude 新对话",
                icon: <Plus className="h-3.5 w-3.5" />,
                badge: "claude",
                onSelect: () => {
                  api
                    .openClaudeInitTerminal(p.path)
                    .then(() =>
                      onToast(`已打开「${projectTitle(p)}」新对话`, "success")
                    )
                    .catch((err) => onToast(String(err), "error"));
                },
              });
              engineSubItems.push({
                type: "item",
                label: "Claude 续聊最新",
                icon: <Play className="h-3.5 w-3.5" />,
                badge: latestVisible ? "attach" : "-c",
                onSelect: () => {
                  if (latestVisible) {
                    api
                      .openClaudeAttachTerminal(
                        latestVisible.cwd ?? p.path,
                        latestVisible.id,
                        latestVisible.sessionId
                      )
                      .then(() => {
                        onStealthChanged();
                        onToast(
                          `已接入最新会话「${latestVisible.name || latestVisible.id}」`,
                          "success"
                        );
                      })
                      .catch((err) => onToast(String(err), "error"));
                  } else if (onContinueClaude) {
                    onContinueClaude(p.path);
                  }
                },
              });
              engineSubItems.push({
                type: "item",
                label: "Claude 会话选择器",
                icon: <Layers className="h-3.5 w-3.5" />,
                badge: "--resume",
                onSelect: () => {
                  api
                    .openClaudeResumePickerTerminal(p.path)
                    .then(() =>
                      onToast(
                        `已打开「${projectTitle(p)}」会话选择器`,
                        "success"
                      )
                    )
                    .catch((err) => onToast(String(err), "error"));
                },
              });
            }
            if (t3Enabled) {
              if (engineSubItems.length > 0)
                engineSubItems.push({ type: "separator" });
              engineSubItems.push({
                type: "item",
                label: "在 T3 Code 打开",
                icon: <Layers className="h-3.5 w-3.5" />,
                badge: "t3",
                onSelect: () => {
                  api
                    .openT3Project(p.path, projectTitle(p))
                    .then(() =>
                      onToast(
                        `已在 T3 Code 打开「${projectTitle(p)}」`,
                        "success"
                      )
                    )
                    .catch((err) => onToast(String(err), "error"));
                },
              });
            }
            if (agyEnabled) {
              if (engineSubItems.length > 0)
                engineSubItems.push({ type: "separator" });
              engineSubItems.push({
                type: "item",
                label: "Antigravity 新对话",
                icon: <Sparkles className="h-3.5 w-3.5" />,
                badge: "agy",
                onSelect: () => {
                  api
                    .openAgyInitTerminal(p.path)
                    .then(() =>
                      onToast(
                        `已打开「${projectTitle(p)}」Antigravity (agy)`,
                        "success"
                      )
                    )
                    .catch((err) => onToast(String(err), "error"));
                },
              });
              engineSubItems.push({
                type: "item",
                label: "Antigravity 续聊最新",
                icon: <Play className="h-3.5 w-3.5" />,
                badge: "agy -c",
                onSelect: () => {
                  api
                    .openAgyContinueTerminal(p.path)
                    .then(() =>
                      onToast(
                        `已续聊「${projectTitle(p)}」Antigravity`,
                        "success"
                      )
                    )
                    .catch((err) => onToast(String(err), "error"));
                },
              });
            }
            if (codexEnabled) {
              if (engineSubItems.length > 0)
                engineSubItems.push({ type: "separator" });
              engineSubItems.push({
                type: "item",
                label: "Codex 新对话",
                icon: <Terminal className="h-3.5 w-3.5" />,
                badge: "codex",
                onSelect: () => {
                  api
                    .openCodexInitTerminal(p.path)
                    .then(() =>
                      onToast(
                        `已打开「${projectTitle(p)}」Codex 新对话`,
                        "success"
                      )
                    )
                    .catch((err) => onToast(String(err), "error"));
                },
              });
              engineSubItems.push({
                type: "item",
                label: "Codex 续聊最新",
                icon: <Play className="h-3.5 w-3.5" />,
                badge: "resume",
                onSelect: () => {
                  api
                    .openCodexContinueTerminal(p.path)
                    .then(() =>
                      onToast(
                        `已续聊「${projectTitle(p)}」Codex 对话`,
                        "success"
                      )
                    )
                    .catch((err) => onToast(String(err), "error"));
                },
              });
              engineSubItems.push({
                type: "item",
                label: "在 Codex App 中打开",
                icon: <ArrowUpRight className="h-3.5 w-3.5" />,
                onSelect: () => {
                  api
                    .openCodexApp(p.path)
                    .then((msg) => onToast(msg, "success"))
                    .catch((err) => onToast(String(err), "error"));
                },
              });
            }
            if (engineSubItems.length > 0)
              engineSubItems.push({ type: "separator" });
            engineSubItems.push({
              type: "item",
              label: "信任此目录 (Claude + AGY + Codex)",
              icon: <ShieldCheck className="h-3.5 w-3.5" />,
              tone: "warning",
              onSelect: () => {
                Promise.all([
                  api.trustClaudeDirectories([p.path]),
                  api.trustAgyDirectories([p.path]).catch(() => null),
                  api.trustCodexDirectories([p.path]).catch(() => null),
                ])
                  .then(([rep]) =>
                    onToast(
                      `${rep.message}（已同步 Antigravity 与 Codex 信任）`,
                      "success"
                    )
                  )
                  .catch((err) => onToast(String(err), "error"));
              },
            });
          }

          const items: ContextMenuEntry[] = [
            {
              type: "header",
              label: projectTitle(p),
              badge: `默认 ${engineShortTag(effEngine)}`,
            },
          ];

          if (!p.isMissing) {
            items.push({
              type: "item",
              label: `默认引擎直达 (${engineShortTag(effEngine)})`,
              icon: <Play className="h-3.5 w-3.5" />,
              tone: "accent",
              onSelect: () => continueProject(p),
            });
          }
          if (onOpenProjectInSessions) {
            items.push({
              type: "item",
              label: "查看项目会话",
              icon: <Layers className="h-3.5 w-3.5 text-[var(--accent)]" />,
              onSelect: () => onOpenProjectInSessions(p),
            });
          }
          if (!p.isMissing && engineSubItems.length > 0) {
            items.push({
              type: "submenu",
              label: "切换其他 AI 引擎",
              icon: <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />,
              items: engineSubItems,
            });
          }

          if (!p.isMissing) {
            items.push({ type: "separator" });
            items.push({
              type: "item",
              label: "在编辑器中打开",
              icon: <Code2 className="h-3.5 w-3.5" />,
              onSelect: () => onOpenEditor(p.path),
            });
            items.push({
              type: "item",
              label: "打开终端",
              icon: <Terminal className="h-3.5 w-3.5" />,
              onSelect: () => onOpenTerminal(p.path),
            });
            items.push({
              type: "item",
              label: "打开目录",
              icon: <FolderOpen className="h-3.5 w-3.5" />,
              onSelect: () => onOpenExplorer(p.path),
            });
          }

          items.push({ type: "separator" });
          if (onQuickCaptureForProject) {
            items.push({
              type: "item",
              label: "快速记待改",
              icon: <Plus className="h-3.5 w-3.5 text-[var(--accent)]" />,
              shortcut: "N",
              onSelect: () => onQuickCaptureForProject(p.id),
            });
          }
          items.push({
            type: "item",
            label: "设置分组",
            icon: <Layers className="h-3.5 w-3.5 text-[var(--accent)]" />,
            badge: p.groupName || undefined,
            onSelect: () => {
              const x = Math.max(
                8,
                Math.min(projectMenu.x, window.innerWidth - 220)
              );
              const y = Math.max(
                8,
                Math.min(projectMenu.y, window.innerHeight - 240)
              );
              setGroupPickerDraft("");
              setGroupPicker({ projectId: p.id, x, y });
            },
          });
          items.push({
            type: "item",
            label: "管理标签",
            icon: <Tag className="h-3.5 w-3.5 text-[var(--accent)]" />,
            badge: p.tags.length > 0 ? String(p.tags.length) : undefined,
            onSelect: () => {
              const x = Math.max(
                8,
                Math.min(projectMenu.x, window.innerWidth - 248)
              );
              const y = Math.max(
                8,
                Math.min(projectMenu.y, window.innerHeight - 250)
              );
              setTagPickerDraft("");
              setTagPicker({ projectId: p.id, x, y });
            },
          });
          items.push({
            type: "item",
            label: p.isPinned ? "取消置顶" : "置顶项目",
            icon: <Pin className="h-3.5 w-3.5 text-amber-500" />,
            shortcut: "P",
            onSelect: () => onTogglePin(p),
          });
          if (onToggleStar) {
            const starred = Boolean(starredProjectIds?.has(p.id));
            items.push({
              type: "item",
              label: starred ? "取消收藏" : "收藏项目",
              icon: (
                <Star
                  className={`h-3.5 w-3.5 text-amber-500 ${
                    starred ? "fill-amber-500" : ""
                  }`}
                />
              ),
              onSelect: () => onToggleStar(p),
            });
          }

          if (canManualReorder && !isArchived(p)) {
            const sameTier = filtered.filter(
              (item) => item.isPinned === p.isPinned
            );
            const tierIdx = sameTier.findIndex((item) => item.id === p.id);
            if (tierIdx >= 0 && sameTier.length > 1) {
              items.push({
                type: "submenu",
                label: "手动调整排序",
                icon: (
                  <ArrowUpDown className="h-3.5 w-3.5 text-[var(--accent)]" />
                ),
                items: [
                  {
                    type: "item",
                    label: "移至顶部",
                    icon: <ArrowUpToLine className="h-3.5 w-3.5" />,
                    disabled: tierIdx === 0,
                    onSelect: () => void onMoveProject(p, "top"),
                  },
                  {
                    type: "item",
                    label: "上移一位",
                    icon: <ArrowUp className="h-3.5 w-3.5" />,
                    disabled: tierIdx === 0,
                    onSelect: () => void onMoveProject(p, "up"),
                  },
                  {
                    type: "item",
                    label: "下移一位",
                    icon: <ArrowDown className="h-3.5 w-3.5" />,
                    disabled: tierIdx === sameTier.length - 1,
                    onSelect: () => void onMoveProject(p, "down"),
                  },
                ],
              });
            }
          }

          if (onToggleProtectProject) {
            items.push({
              type: "item",
              label: st.isProtected
                ? "取消项目保护"
                : "保护项目（防自动清理）",
              icon: st.isProtected ? (
                <ShieldCheck className="h-3.5 w-3.5 text-violet-500" />
              ) : (
                <Shield className="h-3.5 w-3.5 text-violet-500" />
              ),
              onSelect: () => onToggleProtectProject(p),
            });
          }

          if (onToggleHideProject) {
            const blockedByProtect = !isArchived(p) && st.isProtected;
            items.push({
              type: "item",
              label: isArchived(p)
                ? "取消归档"
                : blockedByProtect
                ? "已保护（不可归档）"
                : "归档项目",
              icon: isArchived(p) ? (
                <ArchiveRestore className="h-3.5 w-3.5 text-emerald-500" />
              ) : (
                <Archive className="h-3.5 w-3.5 text-amber-500" />
              ),
              disabled: blockedByProtect,
              onSelect: () => onToggleHideProject(p),
            });
          }

          items.push({ type: "separator" });
          items.push({
            type: "item",
            label: "从管理器移除",
            icon: <Trash2 className="h-3.5 w-3.5" />,
            tone: "danger",
            onSelect: () => onRemoveProject(p),
          });

          return (
            <ContextMenu
              x={projectMenu.x}
              y={projectMenu.y}
              items={items}
              onClose={() => setProjectMenu(null)}
            />
          );
        })()}

      {/* Inline 1-Click Group Picker Popover */}
      {groupPicker && (
        <div
          data-group-picker
          data-testid="inline-group-picker"
          style={{ left: groupPicker.x, top: groupPicker.y }}
          className="pm-popover fixed z-50 w-52 rounded-xl p-2 text-xs"
        >
          <div className="mb-1.5 text-[10.5px] font-medium text-[var(--text-muted)]">
            选择或新建自定义分组
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const clean = groupPickerDraft.trim();
              if (!clean) return;
              onQuickChangeGroup(groupPicker.projectId, clean);
              setGroupPicker(null);
              setGroupPickerDraft("");
            }}
            className="mb-1.5 flex gap-1"
          >
            <input
              type="text"
              autoFocus
              data-testid="inline-group-input"
              value={groupPickerDraft}
              onChange={(e) => setGroupPickerDraft(e.target.value)}
              placeholder="输入新分组名回车..."
              className="min-w-0 flex-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            />
          </form>
          <div className="max-h-40 space-y-0.5 overflow-y-auto">
            {existingGroupNames.map((g) => {
              const targetProj = projects.find(
                (item) => item.id === groupPicker.projectId
              );
              const active = targetProj?.groupName === g;
              return (
                <button
                  key={g}
                  type="button"
                  onClick={() => {
                    onQuickChangeGroup(
                      groupPicker.projectId,
                      active ? null : g
                    );
                    setGroupPicker(null);
                  }}
                  className={`flex w-full items-center justify-between rounded-md px-2 py-1 text-left text-[11px] transition hover:bg-[var(--surface-subtle)] ${
                    active
                      ? "bg-[var(--accent-soft)] font-semibold text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)]"
                  }`}
                >
                  <span className="truncate">{g}</span>
                  {active && (
                    <Check className="h-3 w-3 shrink-0 text-[var(--accent)]" />
                  )}
                </button>
              );
            })}
            {projects.find((item) => item.id === groupPicker.projectId)
              ?.groupName && (
              <button
                type="button"
                onClick={() => {
                  onQuickChangeGroup(groupPicker.projectId, null);
                  setGroupPicker(null);
                }}
                className="mt-1 flex w-full items-center gap-1 rounded-md border-t border-[var(--border-hairline)] px-2 pt-1.5 pb-1 text-[11px] text-rose-500 hover:bg-rose-500/10"
              >
                <X className="h-3 w-3" />
                清除分组
              </button>
            )}
          </div>
        </div>
      )}

      {/* Inline Quick Tag Picker Popover */}
      {tagPicker &&
        (() => {
          const targetProj = projects.find(
            (item) => item.id === tagPicker.projectId
          );
          if (!targetProj) return null;
          const currentTags = targetProj.tags;
          const addTag = (raw: string) => {
            const clean = raw.trim().replace(/^#+/, "");
            if (!clean) return;
            if (!currentTags.includes(clean)) {
              void onUpdateProjectTags(targetProj.id, [...currentTags, clean]);
            }
            setTagPickerDraft("");
          };
          const toggleTag = (t: string) => {
            const next = currentTags.includes(t)
              ? currentTags.filter((item) => item !== t)
              : [...currentTags, t];
            void onUpdateProjectTags(targetProj.id, next);
          };
          return (
            <div
              data-tag-picker
              data-testid="inline-tag-picker"
              style={{ left: tagPicker.x, top: tagPicker.y }}
              className="pm-popover fixed z-50 w-60 rounded-xl p-2.5 text-xs shadow-xl"
            >
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="truncate text-[11px] font-semibold text-[var(--text-primary)]">
                  管理标签 · {projectTitle(targetProj)}
                </span>
                <button
                  type="button"
                  onClick={() => setTagPicker(null)}
                  className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  addTag(tagPickerDraft);
                }}
                className="mb-2 flex gap-1"
              >
                <input
                  type="text"
                  autoFocus
                  data-testid="inline-tag-input"
                  value={tagPickerDraft}
                  onChange={(e) => setTagPickerDraft(e.target.value)}
                  placeholder="输入新标签按回车..."
                  className="min-w-0 flex-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
                <button
                  type="submit"
                  data-testid="inline-tag-submit"
                  disabled={!tagPickerDraft.trim()}
                  className="rounded-md bg-[var(--accent-solid)] px-2 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-40"
                >
                  添加
                </button>
              </form>
              {currentTags.length > 0 && (
                <div className="mb-2">
                  <div className="mb-1 text-[10px] text-[var(--text-muted)]">
                    当前标签（点击移除）
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {currentTags.map((t) => (
                      <button
                        key={t}
                        type="button"
                        data-testid={`tag-picker-current-${t}`}
                        onClick={() => toggleTag(t)}
                        className={`inline-flex items-center gap-0.5 rounded-full border px-2 py-0.5 text-[10.5px] font-medium transition hover:opacity-80 ${tagChipClass(t)}`}
                      >
                        <span>#{t}</span>
                        <X className="h-2.5 w-2.5" />
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {allTags.some((item) => !currentTags.includes(item.tag)) && (
                <div>
                  <div className="mb-1 text-[10px] text-[var(--text-muted)]">
                    常用标签（点击快速添加）
                  </div>
                  <div className="flex max-h-28 flex-wrap gap-1 overflow-y-auto">
                    {allTags
                      .filter((item) => !currentTags.includes(item.tag))
                      .slice(0, 12)
                      .map(({ tag }) => (
                        <button
                          key={tag}
                          type="button"
                          data-testid={`tag-picker-suggest-${tag}`}
                          onClick={() => toggleTag(tag)}
                          className="rounded-full border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                        >
                          + #{tag}
                        </button>
                      ))}
                  </div>
                </div>
              )}
            </div>
          );
        })()}
    </>
  );
}
