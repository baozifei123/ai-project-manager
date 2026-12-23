import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  Compass,
  Copy,
  CopyPlus,
  Eye,
  EyeOff,
  FolderOpen,
  FolderPlus,
  Info,
  Plus,
  Search,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useMemo, useState } from "react";
import { api, copyTextToClipboard } from "../../api";
import {
  SKILL_CATEGORY_META,
  SKILL_CATEGORY_ORDER,
  formatEstTokens,
} from "../../lib/aiConfigUtils";
import type {
  ProjectAgyProfile,
  SkillAutoCategory,
  SkillItemInfo,
} from "../../types";
import type { ConfirmState } from "../ConfirmModal";
import { ContextMenu, useContextMenu, type ContextMenuEntry } from "../ContextMenu";

type SkillsSubView = "global" | "project" | "manifests";
type StatusFilter = "all" | "active" | "excluded";

export function AgySkillsPane({
  projectPath,
  profile,
  busy,
  onBusyChange,
  onReload,
  onOptimisticPatch,
  onOpenDiscovery,
  onSelectSkillDetail,
  onConfirm,
  onToast,
}: {
  projectPath: string;
  profile: ProjectAgyProfile;
  busy: boolean;
  onBusyChange: (b: boolean) => void;
  onReload: (silent?: boolean) => Promise<void>;
  onOptimisticPatch: (updater: (cur: ProjectAgyProfile) => ProjectAgyProfile) => void;
  onOpenDiscovery: () => void;
  onSelectSkillDetail: (skill: SkillItemInfo, isProject: boolean) => void;
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}) {
  const [subView, setSubView] = useState<SkillsSubView>("global");
  const skillCtxMenu = useContextMenu<{ skill: SkillItemInfo; isProject: boolean }>();
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<SkillAutoCategory | "all">("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [showAllGlobal, setShowAllGlobal] = useState(false);

  // Add manifest entry form
  const [manifestScope, setManifestScope] = useState<"project" | "global">("project");
  const [manifestPathInput, setManifestPathInput] = useState("");

  const projectDirNameSet = useMemo(
    () => new Set(profile.projectSkills.map((s) => s.dirName.toLowerCase())),
    [profile.projectSkills]
  );

  const categoryCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const s of profile.globalSkills) {
      const cat = s.autoCategory ?? "other";
      counts[cat] = (counts[cat] ?? 0) + 1;
    }
    return counts;
  }, [profile.globalSkills]);

  const filteredGlobal = useMemo(() => {
    const q = search.trim().toLowerCase();
    return profile.globalSkills.filter((s) => {
      if (statusFilter === "active" && s.effectiveMode !== "on") return false;
      if (statusFilter === "excluded" && s.effectiveMode !== "off") return false;
      if (categoryFilter !== "all" && (s.autoCategory ?? "other") !== categoryFilter) {
        return false;
      }
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.dirName.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q)
      );
    });
  }, [profile.globalSkills, search, categoryFilter, statusFilter]);

  const displayedGlobal = showAllGlobal ? filteredGlobal : filteredGlobal.slice(0, 60);

  const activeGlobalCount = useMemo(
    () => profile.globalSkills.filter((s) => s.effectiveMode === "on").length,
    [profile.globalSkills]
  );
  const excludedGlobalCount = profile.globalSkills.length - activeGlobalCount;

  const handleToggleGlobalExclude = async (s: SkillItemInfo) => {
    const excludeIt = s.effectiveMode === "on";
    const shadows = profile.skillShadowMap?.[s.dirName.toLowerCase()] ?? [];
    // 0 ms optimistic patch
    onOptimisticPatch((cur) => ({
      ...cur,
      globalSkills: cur.globalSkills.map((item) =>
        item.dirName === s.dirName
          ? {
              ...item,
              effectiveMode: excludeIt ? "off" : "on",
              effectiveSource: excludeIt ? "global_exclude" : "skills_json",
            }
          : item
      ),
    }));
    try {
      const msg = await api.toggleAgyGlobalSkillExclude(s.dirName, excludeIt);
      if (excludeIt && shadows.length > 0) {
        onToast(
          `${msg}（注意：${shadows.join("、")} 存在同名阴影副本，AGY 仍可能加载该目录）`,
          "info",
          {
            label: "撤销",
            onClick: async () => {
              await api.toggleAgyGlobalSkillExclude(s.dirName, !excludeIt);
              await onReload(true);
              onToast(`已撤销对「${s.name}」的屏蔽切换`, "info");
            },
          }
        );
      } else {
        onToast(msg, "success", {
          label: "撤销",
          onClick: async () => {
            await api.toggleAgyGlobalSkillExclude(s.dirName, !excludeIt);
            await onReload(true);
            onToast(`已撤销对「${s.name}」的屏蔽切换`, "info");
          },
        });
      }
      onReload(true).catch(() => {});
    } catch (err) {
      onToast(String(err), "error");
      await onReload(true);
    }
  };

  const handleAddManifestEntry = async () => {
    const p = manifestPathInput.trim();
    if (!p) {
      onToast("请输入或选择一个包含 Skills 的目录", "info");
      return;
    }
    onBusyChange(true);
    try {
      const msg = await api.addAgySkillsManifestEntry(projectPath, manifestScope, p);
      setManifestPathInput("");
      onToast(msg, "success");
      await onReload();
    } catch (err) {
      onToast(`挂载失败: ${String(err)}`, "error");
    } finally {
      onBusyChange(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Honest AGY scope explanation banner */}
      <div className="flex items-start gap-2 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3.5 py-2.5 text-[11px] text-[var(--text-secondary)]">
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
        <span>
          <strong>Antigravity 作用域机制：</strong>全局 Skills 通过{" "}
          <code className="font-mono">~/.gemini/config/skills.json</code> 统一挂载与{" "}
          <code className="font-mono">exclude</code> 屏蔽（对 agy CLI / 桌面端 / T3 内置 Antigravity 同步生效）；项目级{" "}
          <code className="font-mono">.agents/skills/</code> 与{" "}
          <code className="font-mono">.agents/skills.json</code> 用于叠加或覆盖项目专属技能，
          <strong>不支持在单个项目内屏蔽全局技能</strong>。
        </span>
      </div>

      {/* Sub-view switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
          {(
            [
              ["global", `全局技能库 (${activeGlobalCount}/${profile.globalSkills.length})`],
              ["project", `项目专属 (${profile.projectSkills.length})`],
              ["manifests", `挂载源 skills.json (${profile.skillsManifests.length})`],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setSubView(id)}
              className={`rounded-md px-3 py-1 font-medium transition ${
                subView === id
                  ? "bg-[var(--accent-solid)] text-white shadow-xs"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={busy}
            onClick={onOpenDiscovery}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 text-xs font-medium text-white shadow-xs hover:bg-[var(--accent-solid-hover)]"
          >
            <Compass className="h-3.5 w-3.5" />
            发现与安装 Skill（冷库 / 精选 / skills.sh）
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              onBusyChange(true);
              try {
                const rep = await api.syncClaudeSkillsToAgy(projectPath);
                onToast(rep.message, rep.syncedCount > 0 ? "success" : "info");
                await onReload(true);
              } catch (err) {
                onToast(`同步失败: ${String(err)}`, "error");
              } finally {
                onBusyChange(false);
              }
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--accent-border)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs font-medium text-[var(--accent)] hover:bg-[var(--accent-soft)]"
          >
            <CopyPlus className="h-3.5 w-3.5" />
            同步 .claude/skills
            {profile.claudeSyncableSkillsCount > 0 && (
              <span className="font-mono">({profile.claudeSyncableSkillsCount})</span>
            )}
          </button>
        </div>
      </div>

      {/* Sub-view 1: Global Skills Library */}
      {subView === "global" && (
        <div className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[200px] flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索 Skill 名称、目录名或触发描述..."
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1.5 pr-3 pl-8 text-xs text-[var(--text-primary)]"
              />
            </div>
            <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
              {(
                [
                  ["all", `全部 (${profile.globalSkills.length})`],
                  ["active", `已启用 (${activeGlobalCount})`],
                  ["excluded", `已屏蔽 (${excludedGlobalCount})`],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setStatusFilter(id)}
                  className={`rounded-md px-2 py-1 font-medium ${
                    statusFilter === id
                      ? "bg-[var(--accent-solid)] text-white"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* Auto-category filter pills */}
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setCategoryFilter("all")}
              className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium transition ${
                categoryFilter === "all"
                  ? "bg-[var(--accent-solid)] text-white"
                  : "bg-[var(--surface-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              全部分类 ({profile.globalSkills.length})
            </button>
            {SKILL_CATEGORY_ORDER.map((cat) => {
              const cnt = categoryCounts[cat] ?? 0;
              if (cnt === 0) return null;
              const meta = SKILL_CATEGORY_META[cat];
              const active = categoryFilter === cat;
              return (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setCategoryFilter(active ? "all" : cat)}
                  className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium transition ${
                    active
                      ? "bg-[var(--accent-solid)] text-white"
                      : "bg-[var(--surface-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {meta.label} ({cnt})
                </button>
              );
            })}
          </div>

          {/* Skills list */}
          {filteredGlobal.length === 0 ? (
            <p className="py-6 text-center text-xs text-[var(--text-muted)]">
              没有匹配的全局 Skill。可在「挂载源 skills.json」检查挂载路径。
            </p>
          ) : (
            <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)]">
              {displayedGlobal.map((s) => {
                const isExcluded = s.effectiveMode === "off";
                const fromSkillsJson =
                  s.effectiveSource === "skills_json" || s.effectiveSource === "global_exclude";
                const catMeta =
                  SKILL_CATEGORY_META[(s.autoCategory as SkillAutoCategory) ?? "other"] ??
                  SKILL_CATEGORY_META.other;
                const alreadyInProject = projectDirNameSet.has(s.dirName.toLowerCase());

                return (
                  <div
                    key={`${s.effectiveSource}-${s.dirName}`}
                    onContextMenu={(e) =>
                      skillCtxMenu.open(e, { skill: s, isProject: false })
                    }
                    className={`flex items-start justify-between gap-3 px-3.5 py-2.5 text-xs transition hover:bg-[var(--surface-subtle)]/40 ${
                      isExcluded ? "opacity-60" : ""
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectSkillDetail(s, false)}
                      className="min-w-0 flex-1 text-left focus:outline-none"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-[var(--text-primary)]">{s.name}</span>
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">
                          {s.dirName}
                        </span>
                        <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${catMeta.badge}`}>
                          {catMeta.label}
                        </span>
                        <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                          {fromSkillsJson
                            ? "skills.json"
                            : s.effectiveSource === "global_config"
                            ? "~/.gemini/config"
                            : "~/.gemini/skills"}
                        </span>
                        {!isExcluded && (s.estimatedAlwaysOnTokens ?? 0) > 0 && (
                          <span className="font-mono text-[10px] text-[var(--text-muted)]">
                            ~{formatEstTokens(s.estimatedAlwaysOnTokens ?? 0)}
                          </span>
                        )}
                        {isExcluded && (
                          <span className="rounded bg-rose-500/15 px-1.5 py-0.5 font-mono text-[10px] text-rose-600 dark:text-rose-300">
                            已屏蔽{s.localOverride ? ` (${s.localOverride})` : ""}
                          </span>
                        )}
                        {(profile.skillShadowMap?.[s.dirName.toLowerCase()]?.length ?? 0) > 0 && (
                          <span
                            title={`以下目录存在同名阴影副本：${profile.skillShadowMap[s.dirName.toLowerCase()].join("、")}${
                              isExcluded ? "（当前仅在 skills.json 中屏蔽，阴影副本仍可能被 AGY 加载）" : ""
                            }`}
                            className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                              isExcluded
                                ? "bg-amber-500/20 text-amber-800 dark:text-amber-200"
                                : "bg-amber-500/10 text-amber-700 dark:text-amber-300"
                            }`}
                          >
                            <AlertTriangle className="h-2.5 w-2.5" />
                            阴影副本
                          </span>
                        )}
                        {alreadyInProject && (
                          <span className="inline-flex items-center gap-0.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
                            <CheckCircle2 className="h-2.5 w-2.5" />
                            项目已有覆盖版
                          </span>
                        )}
                      </div>
                      {s.description && (
                        <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--text-muted)]">
                          {s.description}
                        </p>
                      )}
                    </button>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => onSelectSkillDetail(s, false)}
                        className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        详情
                      </button>
                      {fromSkillsJson && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleToggleGlobalExclude(s)}
                          title={
                            isExcluded
                              ? "从 ~/.gemini/config/skills.json exclude 移出以恢复全局加载"
                              : "写入 ~/.gemini/config/skills.json exclude，全局屏蔽此 Skill"
                          }
                          className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition ${
                            isExcluded
                              ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                              : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:border-rose-500/40 hover:text-rose-600 dark:hover:text-rose-300"
                          }`}
                        >
                          {isExcluded ? (
                            <>
                              <Eye className="h-3 w-3" />
                              恢复
                            </>
                          ) : (
                            <>
                              <EyeOff className="h-3 w-3" />
                              屏蔽
                            </>
                          )}
                        </button>
                      )}
                      {!alreadyInProject && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={async () => {
                            onBusyChange(true);
                            try {
                              await api.importSkillToAgyProject(projectPath, s.entryPath);
                              await onReload();
                              onToast(`已复制到项目 .agents/skills/${s.dirName}`, "success");
                            } catch (err) {
                              onToast(`导入失败: ${String(err)}`, "error");
                            } finally {
                              onBusyChange(false);
                            }
                          }}
                          title="复制独立副本到项目 .agents/skills/（便于项目定制或提交 Git 团队共享）"
                          className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-solid)] px-2 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)]"
                        >
                          <Plus className="h-3 w-3" />
                          复制到项目
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {filteredGlobal.length > 60 && (
            <div className="flex justify-center pt-1">
              <button
                type="button"
                onClick={() => setShowAllGlobal((v) => !v)}
                className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
              >
                {showAllGlobal
                  ? "收起到前 60 条"
                  : `显示全部 ${filteredGlobal.length} 条（当前展示前 60 条）`}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Sub-view 2: Project-Specific Skills */}
      {subView === "project" && (
        <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
          <div className="mb-2.5 flex items-center justify-between">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
              <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
              项目专属 Skills（.agents/skills/ & .agents/skills.json · {profile.projectSkills.length}）
            </h3>
          </div>
          {profile.projectSkills.length === 0 ? (
            <p className="py-6 text-center text-xs text-[var(--text-muted)]">
              暂无项目专属 Skill；可直接从「全局技能库」复制定制、点击右上角「从 Claude 同步」，或在「挂载源」中通过 .agents/skills.json 挂载团队共享目录。
            </p>
          ) : (
            <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)]">
              {profile.projectSkills.map((s) => {
                const isDirectCopy = s.effectiveSource === "project";
                return (
                  <div
                    key={`${s.effectiveSource}-${s.dirName}`}
                    onContextMenu={(e) =>
                      skillCtxMenu.open(e, { skill: s, isProject: true })
                    }
                    className="flex items-start justify-between gap-3 px-3.5 py-2.5 text-xs"
                  >
                    <button
                      type="button"
                      onClick={() => onSelectSkillDetail(s, true)}
                      className="min-w-0 flex-1 text-left focus:outline-none"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-[var(--text-primary)]">{s.name}</span>
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">
                          {s.dirName}
                        </span>
                        <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent)]">
                          {isDirectCopy ? ".agents/skills/" : ".agents/skills.json"}
                        </span>
                      </div>
                      {s.description && (
                        <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--text-muted)]">
                          {s.description}
                        </p>
                      )}
                    </button>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => onSelectSkillDetail(s, true)}
                        className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        详情
                      </button>
                      {isDirectCopy && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            onConfirm({
                              title: `移除项目 Skill「${s.name}」`,
                              description: `将删除 .agents/skills/${s.dirName} 目录（不影响全局技能库）。`,
                              confirmLabel: "移除",
                              danger: true,
                              onConfirm: async () => {
                                await api.removeAgyProjectSkill(projectPath, s.dirName);
                                await onReload();
                                onToast(`已移除 .agents/skills/${s.dirName}`, "success");
                              },
                            })
                          }
                          className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Sub-view 3: skills.json Manifest Sources */}
      {subView === "manifests" && (
        <div className="space-y-4">
          <div className="space-y-2.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                添加外部 Skills 挂载目录（写入 skills.json entries）
              </h3>
              <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setManifestScope("project")}
                  className={`rounded-md px-2.5 py-1 font-medium ${
                    manifestScope === "project"
                      ? "bg-[var(--accent-solid)] text-white"
                      : "text-[var(--text-secondary)]"
                  }`}
                >
                  项目 .agents/skills.json
                </button>
                <button
                  type="button"
                  onClick={() => setManifestScope("global")}
                  className={`rounded-md px-2.5 py-1 font-medium ${
                    manifestScope === "global"
                      ? "bg-[var(--accent-solid)] text-white"
                      : "text-[var(--text-secondary)]"
                  }`}
                >
                  全局 ~/.gemini/config/skills.json
                </button>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={manifestPathInput}
                onChange={(e) => setManifestPathInput(e.target.value)}
                placeholder={
                  manifestScope === "project"
                    ? "相对路径（如 tools/skills）或绝对路径"
                    : "绝对路径或 ~/path（如 C:/Users/.../skills）"
                }
                className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-mono text-xs"
              />
              <button
                type="button"
                onClick={async () => {
                  const picked = await api.pickDirectory("选择 Skills 根目录");
                  if (picked) setManifestPathInput(picked);
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                浏览
              </button>
              <button
                type="button"
                disabled={busy || !manifestPathInput.trim()}
                onClick={handleAddManifestEntry}
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-45"
              >
                <FolderPlus className="h-3.5 w-3.5" />
                挂载目录
              </button>
            </div>
          </div>

          <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
            <h3 className="mb-2.5 text-xs font-semibold text-[var(--text-primary)]">
              当前生效的 skills.json 挂载源（{profile.skillsManifests.length}）
            </h3>
            {profile.skillsManifests.length === 0 ? (
              <p className="py-4 text-xs text-[var(--text-muted)]">
                未发现 ~/.gemini/config/skills.json 或 .agents/skills.json 条目。
              </p>
            ) : (
              <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)]">
                {profile.skillsManifests.map((m, idx) => (
                  <div
                    key={`${m.scope}-${m.entryType}-${m.path}-${idx}`}
                    className="flex items-start justify-between gap-3 px-3.5 py-2.5 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                            m.scope === "project"
                              ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                              : "bg-[var(--accent-soft)] text-[var(--accent)]"
                          }`}
                        >
                          {m.scope === "project" ? "项目" : "全局"} · {m.entryType}
                        </span>
                        <span className="truncate font-mono font-semibold text-[var(--text-primary)]">
                          {m.path}
                        </span>
                        <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                          {m.skillCount} 生效
                        </span>
                        {!m.exists && (
                          <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] text-rose-600 dark:text-rose-300">
                            路径不存在
                          </span>
                        )}
                      </div>
                      {m.exclude.length > 0 && (
                        <div className="mt-1 flex flex-wrap items-center gap-1 text-[10px] text-[var(--text-muted)]">
                          <span>exclude:</span>
                          {m.exclude.slice(0, 8).map((pat) => (
                            <span
                              key={pat}
                              className="rounded bg-rose-500/10 px-1.5 py-0.5 font-mono text-rose-600 dark:text-rose-300"
                            >
                              {pat}
                            </span>
                          ))}
                          {m.exclude.length > 8 && <span>+{m.exclude.length - 8}</span>}
                        </div>
                      )}
                      {m.includeOnly.length > 0 && (
                        <div className="mt-1 flex flex-wrap items-center gap-1 text-[10px] text-[var(--text-muted)]">
                          <span>include_only:</span>
                          {m.includeOnly.map((pat) => (
                            <span
                              key={pat}
                              className="rounded bg-emerald-500/10 px-1.5 py-0.5 font-mono text-emerald-700 dark:text-emerald-300"
                            >
                              {pat}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                    {m.entryType === "entry" && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          onConfirm({
                            title: `移除 skills.json 挂载源`,
                            description: `确认从 ${
                              m.scope === "project"
                                ? ".agents/skills.json"
                                : "~/.gemini/config/skills.json"
                            } 移除目录「${m.path}」？（不会删除磁盘上的任何技能文件）`,
                            confirmLabel: "移除挂载",
                            danger: true,
                            onConfirm: async () => {
                              await api.removeAgySkillsManifestEntry(
                                projectPath,
                                m.scope === "project" ? "project" : "global",
                                m.path
                              );
                              await onReload();
                              onToast(`已移除挂载源 ${m.path}`, "success");
                            },
                          })
                        }
                        className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {skillCtxMenu.state && (() => {
        const { skill: s, isProject } = skillCtxMenu.state.data;
        const isExcluded = s.effectiveMode === "off";
        const fromSkillsJson =
          s.effectiveSource === "skills_json" || s.effectiveSource === "global_exclude";
        const alreadyInProject = projectDirNameSet.has(s.dirName.toLowerCase());
        const isDirectCopy = s.effectiveSource === "project";
        const skillDir = s.entryPath.replace(/[\\/][^\\/]+$/, "");

        const menuItems: ContextMenuEntry[] = [
          {
            type: "header",
            label: s.name,
            badge: isProject ? "项目 Skill" : isExcluded ? "已屏蔽" : "全局启用",
          },
          { type: "separator" },
          {
            type: "item",
            id: "agy-skill-detail",
            label: "查看详情与安全审计",
            icon: <Eye className="h-3.5 w-3.5" />,
            tone: "indigo",
            onSelect: () => onSelectSkillDetail(s, isProject),
          },
        ];

        if (!isProject && fromSkillsJson) {
          menuItems.push({
            type: "item",
            id: "agy-skill-toggle-exclude",
            label: isExcluded ? "恢复全局启用" : "全局屏蔽此 Skill",
            icon: isExcluded ? (
              <Eye className="h-3.5 w-3.5" />
            ) : (
              <EyeOff className="h-3.5 w-3.5" />
            ),
            tone: isExcluded ? "indigo" : "warning",
            onSelect: () => void handleToggleGlobalExclude(s),
          });
        }

        if (!isProject && !alreadyInProject) {
          menuItems.push({
            type: "item",
            id: "agy-skill-copy-project",
            label: "复制到项目 .agents/skills/",
            icon: <Plus className="h-3.5 w-3.5" />,
            onSelect: async () => {
              onBusyChange(true);
              try {
                await api.importSkillToAgyProject(projectPath, s.entryPath);
                await onReload(true);
                onToast(`已复制到项目 .agents/skills/${s.dirName}`, "success");
              } catch (err) {
                onToast(`导入失败: ${String(err)}`, "error");
              } finally {
                onBusyChange(false);
              }
            },
          });
        }

        menuItems.push(
          { type: "separator" },
          {
            type: "item",
            id: "agy-skill-open-dir",
            label: "在资源管理器打开目录",
            icon: <FolderOpen className="h-3.5 w-3.5" />,
            onSelect: () => {
              api
                .openInExplorer(skillDir)
                .catch((err) => onToast(`打开目录失败: ${String(err)}`, "error"));
            },
          },
          {
            type: "item",
            id: "agy-skill-open-md",
            label: "在编辑器打开 SKILL.md",
            icon: <Code2 className="h-3.5 w-3.5" />,
            onSelect: () => {
              api
                .openInEditor(s.entryPath)
                .catch((err) => onToast(`打开文件失败: ${String(err)}`, "error"));
            },
          },
          {
            type: "item",
            id: "agy-skill-copy-name",
            label: "复制 Skill 名称",
            icon: <Copy className="h-3.5 w-3.5" />,
            onSelect: () => {
              copyTextToClipboard(s.dirName)
                .then(() => onToast(`已复制「${s.dirName}」`, "success"))
                .catch((err) => onToast(String(err), "error"));
            },
          }
        );

        if (isProject && isDirectCopy) {
          menuItems.push(
            { type: "separator" },
            {
              type: "item",
              id: "agy-skill-remove",
              label: "移除项目副本...",
              icon: <Trash2 className="h-3.5 w-3.5" />,
              tone: "danger",
              onSelect: () =>
                onConfirm({
                  title: `移除项目 Skill「${s.name}」`,
                  description: `将删除 .agents/skills/${s.dirName} 目录（不影响全局技能库）。`,
                  confirmLabel: "移除",
                  danger: true,
                  onConfirm: async () => {
                    await api.removeAgyProjectSkill(projectPath, s.dirName);
                    await onReload(true);
                    onToast(`已移除 .agents/skills/${s.dirName}`, "success");
                  },
                }),
            }
          );
        }

        return (
          <ContextMenu
            x={skillCtxMenu.state.x}
            y={skillCtxMenu.state.y}
            items={menuItems}
            onClose={skillCtxMenu.close}
          />
        );
      })()}
    </div>
  );
}
