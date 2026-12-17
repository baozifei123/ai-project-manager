import {
  ChevronRight,
  Code2,
  Compass,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FolderOpen,
  FolderSearch,
  Globe,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sliders,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api, copyTextToClipboard } from "../../api";
import {
  SKILL_CATEGORY_META,
  SKILL_CATEGORY_ORDER,
  SKILL_MODE_META,
  filterGlobalSkills,
  formatEstTokens,
} from "../../lib/aiConfigUtils";
import type {
  ExternalLocalSkillItem,
  OnlineSkillItem,
  ProjectAiProfile,
  SkillAutoCategory,
  SkillItemInfo,
  SkillOverrideMode,
  WorkflowItemView,
} from "../../types";
import type { ConfirmState } from "../ConfirmModal";
import { ContextMenu, useContextMenu, type ContextMenuEntry } from "../ContextMenu";
import { AiDetailDrawer, type DetailDrawerTarget } from "./AiDetailDrawer";

type AbilityKind = "skill" | "agent" | "command" | "workflow";
type SubView = "global" | "project" | "other";

export function SkillsAbilitiesPane({
  projectId,
  config,
  writeScope,
  onReloadProfile,
  onOpenImportGlobal,
  onOpenCreator,
  onRemoveProjectItem,
  onJumpToPlugins,
  onConfirm,
  onToast,
}: {
  projectId: string;
  config: ProjectAiProfile;
  writeScope: "local" | "shared";
  onReloadProfile: () => Promise<void>;
  onOpenImportGlobal: (kind: AbilityKind) => void;
  onOpenCreator: (kind: "agent" | "workflow") => void;
  onRemoveProjectItem: (kind: AbilityKind, itemName: string, label: string) => void;
  onJumpToPlugins?: () => void;
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [subView, setSubView] = useState<SubView>("global");
  const [otherKind, setOtherKind] = useState<"agent" | "command" | "workflow">("agent");
  const skillCtxMenu = useContextMenu<{ kind: "global" | "project"; skill: SkillItemInfo }>();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [drawerKey, setDrawerKey] = useState<
    | { kind: "global-skill"; id: string }
    | { kind: "project-skill"; id: string }
    | { kind: "external-skill"; id: string }
    | null
  >(null);

  // Global Skills filters
  const [globalSearch, setGlobalSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<SkillAutoCategory | "all">("all");
  const [modeFilter, setModeFilter] = useState<"all" | "overridden" | SkillOverrideMode>("all");
  const [customTagFilter, setCustomTagFilter] = useState<string | null>(null);

  // Discovery modal (Local Vaults + Online skills.sh)
  const [showDiscovery, setShowDiscovery] = useState(false);
  const [discoveryTab, setDiscoveryTab] = useState<"local" | "online">("local");
  const [externalSkills, setExternalSkills] = useState<ExternalLocalSkillItem[]>([]);
  const [loadingExternal, setLoadingExternal] = useState(false);
  const [externalSearch, setExternalSearch] = useState("");
  const [hideInGlobal, setHideInGlobal] = useState(true);
  const [onlineQuery, setOnlineQuery] = useState("");
  const [onlineResults, setOnlineResults] = useState<OnlineSkillItem[]>([]);
  const [searchingOnline, setSearchingOnline] = useState(false);
  const [directSpec, setDirectSpec] = useState("");

  const writeScopeLabel = writeScope === "local" ? "仅本机 (.local)" : "项目共享";

  const globalSkillNameSet = useMemo(
    () => new Set(config.globalSkills.map((s) => s.name.toLowerCase())),
    [config.globalSkills]
  );

  const drawerTarget: DetailDrawerTarget = useMemo(() => {
    if (!drawerKey) return null;
    if (drawerKey.kind === "global-skill") {
      const skill = config.globalSkills.find((s) => s.dirName === drawerKey.id);
      return skill ? { kind: "global-skill", skill } : null;
    }
    if (drawerKey.kind === "project-skill") {
      const skill = config.projectSkills.find((s) => s.dirName === drawerKey.id);
      return skill ? { kind: "project-skill", skill } : null;
    }
    const skill = externalSkills.find((s) => s.sourceDir === drawerKey.id);
    return skill ? { kind: "external-skill", skill } : null;
  }, [drawerKey, config.globalSkills, config.projectSkills, externalSkills]);

  const activePluginSkillsCount = useMemo(
    () =>
      config.plugins
        .filter((p) => p.effectiveEnabled)
        .reduce((acc, p) => acc + (p.skillNames?.length || p.skillsCount || 0), 0),
    [config.plugins]
  );

  const categoryCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const s of config.globalSkills) {
      const cat = s.autoCategory ?? "other";
      counts[cat] = (counts[cat] ?? 0) + 1;
    }
    return counts;
  }, [config.globalSkills]);

  const allCustomTags = useMemo(() => {
    const set = new Set<string>();
    for (const s of config.globalSkills) {
      for (const t of s.customTags ?? []) set.add(t);
    }
    return Array.from(set).sort();
  }, [config.globalSkills]);

  const filteredGlobalSkills = useMemo(
    () =>
      filterGlobalSkills(config.globalSkills, {
        query: globalSearch,
        category: categoryFilter,
        modeFilter,
        customTag: customTagFilter,
      }),
    [config.globalSkills, globalSearch, categoryFilter, modeFilter, customTagFilter]
  );

  const overriddenCount = useMemo(
    () =>
      config.globalSkills.filter(
        (s) => s.effectiveSource === "local" || s.effectiveSource === "shared"
      ).length,
    [config.globalSkills]
  );

  const loadExternalSkills = async () => {
    setLoadingExternal(true);
    try {
      const list = await api.listExternalLocalSkills(projectId);
      setExternalSkills(list);
    } catch (err) {
      onToast(`扫描本机冷库技能失败: ${String(err)}`, "error");
    } finally {
      setLoadingExternal(false);
    }
  };

  useEffect(() => {
    if (showDiscovery && discoveryTab === "local") {
      loadExternalSkills();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showDiscovery, discoveryTab, projectId]);

  const filteredExternal = useMemo(() => {
    const q = externalSearch.trim().toLowerCase();
    return externalSkills.filter((item) => {
      if (hideInGlobal && item.inGlobal) return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.dirName.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.sourceLabel.toLowerCase().includes(q)
      );
    });
  }, [externalSkills, hideInGlobal, externalSearch]);

  const setSingleSkillMode = async (skill: SkillItemInfo, mode: SkillOverrideMode) => {
    setBusyKey(`ov:${skill.name}`);
    try {
      const msg = await api.setProjectSkillOverrides(
        projectId,
        [{ skillName: skill.name, mode }],
        writeScope
      );
      await onReloadProfile();
      onToast(msg, "success");
    } catch (err) {
      onToast(`更新失败: ${String(err)}`, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const restoreSkillInheritance = async (skill: SkillItemInfo) => {
    setBusyKey(`ov:${skill.name}`);
    try {
      const msg = await api.clearProjectSkillOverride(projectId, skill.name);
      await onReloadProfile();
      onToast(msg, "success");
    } catch (err) {
      onToast(`恢复失败: ${String(err)}`, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const batchSetFilteredMode = (mode: SkillOverrideMode | null) => {
    if (filteredGlobalSkills.length === 0) return;
    const label = mode === null ? "恢复全局默认" : SKILL_MODE_META[mode].label;
    onConfirm({
      title: `批量将 ${filteredGlobalSkills.length} 个全局 Skill 设为「${label}」`,
      description: `写入目标：${writeScopeLabel}（自动备份，绝不修改全局 ~/.claude/skills/）。`,
      confirmLabel: `确认批量${label}`,
      onConfirm: async () => {
        setBusyKey("batch-ov");
        try {
          const msg = await api.setProjectSkillOverrides(
            projectId,
            filteredGlobalSkills.map((s) => ({ skillName: s.name, mode })),
            writeScope
          );
          await onReloadProfile();
          onToast(msg, "success");
        } catch (err) {
          onToast(`批量更新失败: ${String(err)}`, "error");
        } finally {
          setBusyKey(null);
        }
      },
    });
  };

  const handleSaveCustomTags = async (skill: SkillItemInfo, tags: string[]) => {
    await api.setSkillCustomTags(skill.name, tags);
    await onReloadProfile();
    onToast(`已更新「${skill.name}」的自定义标签`, "success");
  };

  const executeEnableExternal = async (item: ExternalLocalSkillItem) => {
    setBusyKey(`ext:${item.sourceDir}`);
    try {
      const msg = await api.enableExternalSkillForProject(
        projectId,
        item.sourceDir,
        item.dirName,
        writeScope
      );
      await Promise.all([onReloadProfile(), loadExternalSkills()]);
      setDrawerKey(null);
      onToast(msg, "success");
    } catch (err) {
      onToast(`启用失败: ${String(err)}`, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleEnableExternal = async (item: ExternalLocalSkillItem) => {
    try {
      const rep = await api.scanSkillSecurity(item.sourceDir);
      if (rep.level === "high") {
        const preview = rep.findings
          .filter((f) => f.severity === "high")
          .slice(0, 4)
          .map((f) => `• [${f.file}:${f.line}] ${f.title}`)
          .join("\n");
        onConfirm({
          title: `高风险 Skill 安全警示：${item.name}`,
          description: `静态安全快检发现 ${rep.highCount} 项高危特征（另 ${rep.mediumCount} 项留意）：\n${preview}\n\n如果确认这是你信任的自有脚本，仍可继续引入到当前项目。`,
          confirmLabel: "我已核实，继续引入",
          danger: true,
          onConfirm: () => executeEnableExternal(item),
        });
        return;
      }
    } catch {
      // Non-blocking fallback if scan fails
    }
    await executeEnableExternal(item);
  };

  const handleSyncFromSource = async (skill: SkillItemInfo) => {
    setBusyKey(`sync:${skill.dirName}`);
    try {
      const msg = await api.syncProjectSkillFromSource(projectId, skill.dirName);
      await onReloadProfile();
      onToast(msg, "success");
    } catch (err) {
      onToast(`同步失败: ${String(err)}`, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleOnlineSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = onlineQuery.trim();
    if (!q) return;
    setSearchingOnline(true);
    try {
      const items = await api.searchOnlineSkills(q);
      setOnlineResults(items);
      if (items.length === 0) {
        onToast("未搜索到匹配的在线 Skill，可换英文关键词或直接粘贴 GitHub owner/repo", "info");
      }
    } catch (err) {
      onToast(String(err), "error");
    } finally {
      setSearchingOnline(false);
    }
  };

  const handleInstallOnline = (packageSpec: string, skillHint: string | null) => {
    const clean = packageSpec.trim();
    if (!clean) return;
    onConfirm({
      title: `仅本项目安装在线 Skill「${skillHint ?? clean}」`,
      description: `来源：${clean}\n隔离拉取并校验 SKILL.md 后复制到 .claude/skills/（${writeScopeLabel}）。`,
      confirmLabel: "隔离拉取并启用",
      onConfirm: async () => {
        setBusyKey(`online:${clean}`);
        try {
          const msg = await api.installOnlineSkillToProject(
            projectId,
            clean,
            skillHint,
            writeScope
          );
          await onReloadProfile();
          setDirectSpec("");
          onToast(msg, "success");
        } catch (err) {
          onToast(String(err), "error");
        } finally {
          setBusyKey(null);
        }
      },
    });
  };

  const otherCount =
    config.projectAgents.length +
    config.projectCommands.length +
    config.projectWorkflows.length;

  return (
    <div className="space-y-3" data-testid="ai-pane-skills">
      {/* Top Segmented Switch + Discovery CTA */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-lg bg-[var(--surface-base)] p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setSubView("global")}
            className={`rounded-md px-3 py-1 font-medium transition ${
              subView === "global"
                ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            全局 Skills
            <span className="ml-1.5 font-mono text-[11px] text-[var(--text-muted)]">
              {config.globalSkills.length}
            </span>
          </button>
          <button
            type="button"
            onClick={() => setSubView("project")}
            className={`rounded-md px-3 py-1 font-medium transition ${
              subView === "project"
                ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            项目专属
            <span className="ml-1.5 font-mono text-[11px] text-[var(--text-muted)]">
              {config.projectSkills.length}
            </span>
          </button>
          <button
            type="button"
            onClick={() => setSubView("other")}
            className={`rounded-md px-3 py-1 font-medium transition ${
              subView === "other"
                ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            Agent · 命令 · Flow
            <span className="ml-1.5 font-mono text-[11px] text-[var(--text-muted)]">
              {otherCount}
            </span>
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          {subView !== "other" && (
            <button
              type="button"
              data-testid="ai-open-skill-discovery"
              onClick={() => {
                setShowDiscovery(true);
                setDiscoveryTab("local");
              }}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-2.5 py-1 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)]"
            >
              <Compass className="h-3.5 w-3.5" />
              发现未全局部署
            </button>
          )}
          {subView === "project" && (
            <button
              type="button"
              data-testid="ai-import-open-skill"
              onClick={() => onOpenImportGlobal("skill")}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
            >
              <Download className="h-3.5 w-3.5" />
              从全局复制
            </button>
          )}
        </div>
      </div>

      {/* Subtle plugin-injected skills reminder */}
      {activePluginSkillsCount > 0 && subView === "global" && (
        <div className="flex items-center justify-between gap-2 rounded-lg bg-[var(--surface-panel)] px-3.5 py-2 text-[11.5px] text-[var(--text-muted)]">
          <span className="flex items-center gap-1.5">
            <Plug className="h-3.5 w-3.5 text-[var(--accent)]" />
            当前已启用的插件还会额外注入{" "}
            <strong className="font-mono text-[var(--text-primary)]">
              {activePluginSkillsCount}
            </strong>{" "}
            个插件 Skill（由插件开关独立控制）
          </span>
          {onJumpToPlugins && (
            <button
              type="button"
              onClick={onJumpToPlugins}
              className="shrink-0 text-[11px] font-medium text-[var(--accent)] hover:underline"
            >
              前往插件页 →
            </button>
          )}
        </div>
      )}

      {/* ---------------- View 1: Global Skills (Clean 1-row list + Sticky Filter) ---------------- */}
      {subView === "global" && (
        <div className="space-y-2.5" data-testid="ai-global-skills-governance">
          {/* Sticky compact filter & batch bar */}
          <div className="sticky top-0 z-10 space-y-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-[220px] flex-1 items-center gap-2">
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                  <input
                    value={globalSearch}
                    onChange={(e) => setGlobalSearch(e.target.value)}
                    placeholder="搜索全局 Skill（点击任意行预览 SKILL.md）..."
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1 pl-8 pr-3 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </div>
                <select
                  value={modeFilter}
                  onChange={(e) =>
                    setModeFilter(e.target.value as "all" | "overridden" | SkillOverrideMode)
                  }
                  className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-xs text-[var(--text-secondary)]"
                >
                  <option value="all">全部状态</option>
                  <option value="overridden">仅已覆盖 ({overriddenCount})</option>
                  <option value="on">启用</option>
                  <option value="user-invocable-only">仅手动</option>
                  <option value="name-only">仅名称</option>
                  <option value="off">关闭</option>
                </select>
              </div>

              <div className="flex items-center gap-1 text-[11px]">
                <span className="mr-1 font-mono text-[10.5px] text-[var(--text-muted)]">
                  {filteredGlobalSkills.length} 项批量：
                </span>
                <button
                  type="button"
                  disabled={busyKey !== null || filteredGlobalSkills.length === 0}
                  onClick={() => batchSetFilteredMode("user-invocable-only")}
                  className="rounded-md bg-[var(--surface-base)] px-2 py-1 font-medium text-[var(--text-secondary)] hover:bg-amber-500/15 hover:text-amber-700 disabled:opacity-40 dark:hover:text-amber-300"
                >
                  仅手动
                </button>
                <button
                  type="button"
                  disabled={busyKey !== null || filteredGlobalSkills.length === 0}
                  onClick={() => batchSetFilteredMode("off")}
                  className="rounded-md bg-[var(--surface-base)] px-2 py-1 font-medium text-[var(--text-secondary)] hover:bg-rose-500/15 hover:text-rose-700 disabled:opacity-40 dark:hover:text-rose-300"
                >
                  关闭
                </button>
                <button
                  type="button"
                  disabled={busyKey !== null || filteredGlobalSkills.length === 0}
                  onClick={() => batchSetFilteredMode(null)}
                  className="rounded-md bg-[var(--surface-base)] px-2 py-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-40"
                >
                  恢复默认
                </button>
              </div>
            </div>

            {/* Quiet category filter row */}
            <div className="flex flex-wrap items-center gap-1 text-[11px]">
              <button
                type="button"
                onClick={() => {
                  setCategoryFilter("all");
                  setCustomTagFilter(null);
                }}
                className={`rounded-md px-2 py-0.5 font-medium transition ${
                  categoryFilter === "all" && !customTagFilter
                    ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "text-[var(--text-muted)] hover:bg-[var(--surface-base)] hover:text-[var(--text-primary)]"
                }`}
              >
                全部 {config.globalSkills.length}
              </button>
              {SKILL_CATEGORY_ORDER.filter((cat) => (categoryCounts[cat] ?? 0) > 0).map(
                (cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => {
                      setCategoryFilter(categoryFilter === cat ? "all" : cat);
                      setCustomTagFilter(null);
                    }}
                    className={`rounded-md px-2 py-0.5 font-medium transition ${
                      categoryFilter === cat
                        ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                        : "text-[var(--text-muted)] hover:bg-[var(--surface-base)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {SKILL_CATEGORY_META[cat].label}
                    <span className="ml-1 font-mono text-[10px] opacity-75">
                      {categoryCounts[cat]}
                    </span>
                  </button>
                )
              )}
              {allCustomTags.map((t) => (
                <button
                  key={`ct:${t}`}
                  type="button"
                  onClick={() => setCustomTagFilter(customTagFilter === t ? null : t)}
                  className={`inline-flex items-center gap-0.5 rounded-md px-2 py-0.5 font-medium transition ${
                    customTagFilter === t
                      ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                      : "text-[var(--text-muted)] hover:bg-[var(--surface-base)]"
                  }`}
                >
                  <Tag className="h-2.5 w-2.5" />
                  {t}
                </button>
              ))}
            </div>
          </div>

          {/* Flat, crisp 1-row list (No nested scroll box!) */}
          <div className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
            {filteredGlobalSkills.length === 0 ? (
              <p className="py-10 text-center text-xs text-[var(--text-muted)]">
                没有匹配的全局 Skill
              </p>
            ) : (
              <div className="divide-y divide-[var(--border-hairline)]">
                {filteredGlobalSkills.map((skill) => {
                  const effMode: SkillOverrideMode = skill.effectiveMode ?? "on";
                  const effSrc = skill.effectiveSource ?? "default";
                  const isOverridden = effSrc === "local" || effSrc === "shared";
                  const isRowBusy = busyKey === `ov:${skill.name}` || busyKey === "batch-ov";
                  return (
                    <div
                      key={skill.dirName}
                      data-testid={`ai-global-skill-row-${skill.dirName}`}
                      onClick={() =>
                        setDrawerKey({ kind: "global-skill", id: skill.dirName })
                      }
                      onContextMenu={(e) =>
                        skillCtxMenu.open(e, { kind: "global", skill })
                      }
                      className={`group flex cursor-pointer items-center justify-between gap-4 px-4 py-2 transition hover:bg-[var(--surface-base)] ${
                        effMode === "off" ? "opacity-60" : ""
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate font-mono text-[12.5px] font-medium text-[var(--text-primary)]">
                            {skill.name}
                          </span>
                          {isOverridden && (
                            <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                              {effSrc === "local" ? "本机" : "共享"}
                            </span>
                          )}
                          {effMode === "name-only" && (
                            <span className="shrink-0 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] text-[var(--accent)]">
                              仅名
                            </span>
                          )}
                        </div>
                        {skill.description && (
                          <p className="mt-0.5 truncate text-[11.5px] text-[var(--text-muted)]">
                            {skill.description}
                          </p>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-3">
                        <span className="w-12 text-right font-mono text-[11px] text-[var(--text-muted)]">
                          {skill.estimatedAlwaysOnTokens === 0
                            ? "0"
                            : `~${formatEstTokens(skill.estimatedAlwaysOnTokens)}`}
                        </span>

                        <div
                          onClick={(e) => e.stopPropagation()}
                          className="inline-flex rounded-md bg-[var(--surface-base)] p-0.5 text-[11px]"
                        >
                          {(
                            ["on", "user-invocable-only", "off"] as SkillOverrideMode[]
                          ).map((m) => (
                            <button
                              key={m}
                              type="button"
                              disabled={isRowBusy}
                              title={SKILL_MODE_META[m].hint}
                              onClick={() => setSingleSkillMode(skill, m)}
                              className={`rounded px-2 py-0.5 font-medium transition disabled:opacity-40 ${
                                effMode === m
                                  ? SKILL_MODE_META[m].pill
                                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                              }`}
                            >
                              {SKILL_MODE_META[m].short}
                            </button>
                          ))}
                        </div>

                        <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)] opacity-0 transition group-hover:opacity-100" />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ---------------- View 2: Project-Exclusive Skills ---------------- */}
      {subView === "project" && (
        <div className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
          {config.projectSkills.length === 0 ? (
            <div className="py-10 text-center text-xs text-[var(--text-muted)]">
              <p>当前项目还没有专属 Skill</p>
              <button
                type="button"
                onClick={() => {
                  setShowDiscovery(true);
                  setDiscoveryTab("local");
                }}
                className="mt-2 inline-flex items-center gap-1 text-[var(--accent)] hover:underline"
              >
                <Compass className="h-3.5 w-3.5" />
                从本地冷库或 skills.sh 发现并开启
              </button>
            </div>
          ) : (
            <div className="divide-y divide-[var(--border-hairline)]">
              {config.projectSkills.map((item) => (
                <div
                  key={item.dirName}
                  onClick={() =>
                    setDrawerKey({ kind: "project-skill", id: item.dirName })
                  }
                  onContextMenu={(e) =>
                    skillCtxMenu.open(e, { kind: "project", skill: item })
                  }
                  className="group flex cursor-pointer items-center justify-between gap-4 px-4 py-2.5 transition hover:bg-[var(--surface-base)]"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-mono text-[12.5px] font-medium text-[var(--text-primary)]">
                        {item.dirName}
                      </span>
                      {globalSkillNameSet.has(item.name.toLowerCase()) && (
                        <span
                          title="Claude Code 规则：全局 ~/.claude/skills/ 优先级高于项目 .claude/skills/，同名时会优先加载全局版"
                          className="rounded bg-rose-500/12 px-1.5 py-0.5 text-[10px] text-rose-600 dark:text-rose-300"
                        >
                          与全局同名（全局优先）
                        </span>
                      )}
                      {item.localGitExcluded && (
                        <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                          仅本机 .exclude
                        </span>
                      )}
                      {item.provenance?.hasSourceUpdate && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleSyncFromSource(item);
                          }}
                          className="inline-flex items-center gap-0.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300"
                        >
                          <RefreshCw className="h-2.5 w-2.5" />
                          可同步更新
                        </button>
                      )}
                    </div>
                    {item.description && (
                      <p className="mt-0.5 truncate text-[11.5px] text-[var(--text-muted)]">
                        {item.description}
                      </p>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <span className="font-mono text-[11px] text-[var(--text-muted)]">
                      ~{formatEstTokens(item.estimatedAlwaysOnTokens)}
                    </span>
                    <button
                      type="button"
                      data-testid={`ai-remove-skill-${item.dirName}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onRemoveProjectItem("skill", item.dirName, item.dirName);
                      }}
                      title="移除项目副本"
                      className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                    <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)] opacity-0 transition group-hover:opacity-100" />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ---------------- View 3: Agents / Commands / Workflows ---------------- */}
      {subView === "other" && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1 text-xs">
              {(
                [
                  ["agent", "Agents", config.projectAgents.length],
                  ["command", "Commands", config.projectCommands.length],
                  ["workflow", "Workflows", config.projectWorkflows.length],
                ] as const
              ).map(([k, label, count]) => (
                <button
                  key={k}
                  type="button"
                  data-testid={`ai-ability-tab-${k}`}
                  onClick={() => setOtherKind(k)}
                  className={`rounded-md px-2.5 py-1 font-medium transition ${
                    otherKind === k
                      ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                      : "text-[var(--text-muted)] hover:bg-[var(--surface-panel)]"
                  }`}
                >
                  {label} <span className="font-mono text-[11px]">{count}</span>
                </button>
              ))}
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                data-testid={`ai-import-open-${otherKind}`}
                onClick={() => onOpenImportGlobal(otherKind)}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
              >
                <Download className="h-3.5 w-3.5" />
                从全局复制
              </button>
              {(otherKind === "agent" || otherKind === "workflow") && (
                <button
                  type="button"
                  data-testid={
                    otherKind === "agent" ? "ai-create-agent" : "ai-create-workflow"
                  }
                  onClick={() => onOpenCreator(otherKind)}
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-2.5 py-1 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  新建 {otherKind === "agent" ? "Agent" : "Flow"}
                </button>
              )}
            </div>
          </div>

          <div className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
            {otherKind === "workflow" ? (
              config.projectWorkflows.length === 0 ? (
                <p className="py-10 text-center text-xs text-[var(--text-muted)]">
                  暂无项目专属 Workflow
                </p>
              ) : (
                <div className="divide-y divide-[var(--border-hairline)]">
                  {config.projectWorkflows.map((w: WorkflowItemView) => (
                    <div
                      key={w.fileName}
                      className="flex items-center justify-between gap-4 px-4 py-2.5 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-medium text-[var(--text-primary)]">
                            {w.name}
                          </span>
                          <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                            {w.fileName}
                          </span>
                        </div>
                        {w.description && (
                          <p className="mt-0.5 truncate text-[11.5px] text-[var(--text-muted)]">
                            {w.description}
                          </p>
                        )}
                      </div>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() =>
                            api.openInEditor(w.entryPath).catch((e) => onToast(String(e), "error"))
                          }
                          className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
                        >
                          <Code2 className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          data-testid={`ai-remove-workflow-${w.name}`}
                          onClick={() => onRemoveProjectItem("workflow", w.name, w.name)}
                          className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )
            ) : (
              (() => {
                const list =
                  otherKind === "agent"
                    ? config.projectAgents
                    : config.projectCommands;
                if (list.length === 0) {
                  return (
                    <p className="py-10 text-center text-xs text-[var(--text-muted)]">
                      暂无项目专属 {otherKind === "agent" ? "Agent" : "Command"}
                    </p>
                  );
                }
                return (
                  <div className="divide-y divide-[var(--border-hairline)]">
                    {list.map((item) => (
                      <div
                        key={item.dirName}
                        className="flex items-center justify-between gap-4 px-4 py-2.5 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="font-mono font-medium text-[var(--text-primary)]">
                              {item.dirName}
                            </span>
                            {item.model && (
                              <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                                {item.model}
                              </span>
                            )}
                          </div>
                          {item.description && (
                            <p className="mt-0.5 truncate text-[11.5px] text-[var(--text-muted)]">
                              {item.description}
                            </p>
                          )}
                        </div>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() =>
                              api
                                .openInEditor(item.entryPath)
                                .catch((e) => onToast(String(e), "error"))
                            }
                            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
                          >
                            <Code2 className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            data-testid={`ai-remove-${item.kind}-${item.dirName}`}
                            onClick={() =>
                              onRemoveProjectItem(otherKind, item.dirName, item.dirName)
                            }
                            className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                );
              })()
            )}
          </div>
        </div>
      )}

      {/* Discovery Modal */}
      {showDiscovery && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-[1px]"
          onClick={() => setShowDiscovery(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[82vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
              <div>
                <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                  发现并单项目开启 Skill
                </h3>
                <p className="text-[11px] text-[var(--text-muted)]">
                  写入目标：{writeScopeLabel}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowDiscovery(false)}
                className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex items-center gap-1 border-b border-[var(--border-hairline)] bg-[var(--surface-base)] px-4 py-2 text-xs">
              <button
                type="button"
                onClick={() => setDiscoveryTab("local")}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
                  discoveryTab === "local"
                    ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                    : "text-[var(--text-muted)]"
                }`}
              >
                <FolderSearch className="h-3.5 w-3.5" />
                本机冷库 / ~/.agents ({externalSkills.length})
              </button>
              <button
                type="button"
                onClick={() => setDiscoveryTab("online")}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition ${
                  discoveryTab === "online"
                    ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                    : "text-[var(--text-muted)]"
                }`}
              >
                <Globe className="h-3.5 w-3.5" />
                在线搜索 (skills.sh / GitHub)
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4">
              {discoveryTab === "local" ? (
                <div className="space-y-3">
                  <div className="flex items-center gap-2">
                    <div className="relative flex-1">
                      <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                      <input
                        value={externalSearch}
                        onChange={(e) => setExternalSearch(e.target.value)}
                        placeholder="搜索冷库技能（点击行预览文档）..."
                        className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1.5 pl-8 pr-3 text-xs focus:border-[var(--accent)] focus:outline-none"
                      />
                    </div>
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                      <input
                        type="checkbox"
                        checked={hideInGlobal}
                        onChange={(e) => setHideInGlobal(e.target.checked)}
                        className="rounded accent-[var(--accent-solid)]"
                      />
                      仅看未全局部署
                    </label>
                  </div>

                  {loadingExternal ? (
                    <p className="py-6 text-center text-xs text-[var(--text-muted)]">
                      正在扫描...
                    </p>
                  ) : filteredExternal.length === 0 ? (
                    <p className="py-8 text-center text-xs text-[var(--text-muted)]">
                      暂无未部署技能（可在「设置 → 本地技能冷库目录」添加更多目录）
                    </p>
                  ) : (
                    <div className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-xl border border-[var(--border-hairline)]">
                      {filteredExternal.map((item) => (
                        <div
                          key={item.sourceDir}
                          onClick={() =>
                            setDrawerKey({ kind: "external-skill", id: item.sourceDir })
                          }
                          className="flex cursor-pointer items-center justify-between gap-3 bg-[var(--surface-base)] px-3.5 py-2.5 text-xs transition hover:bg-[var(--surface-subtle)]/60"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="font-mono font-medium text-[var(--text-primary)]">
                                {item.dirName}
                              </span>
                              <span className="text-[10.5px] text-[var(--text-muted)]">
                                {item.sourceLabel}
                              </span>
                            </div>
                            {item.description && (
                              <p className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                                {item.description}
                              </p>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <span className="font-mono text-[11px] text-[var(--text-muted)]">
                              ~{formatEstTokens(item.estimatedAlwaysOnTokens)}
                            </span>
                            {item.installedInProject ? (
                              <span className="text-[11px] text-emerald-600 dark:text-emerald-400">
                                已开启
                              </span>
                            ) : (
                              <button
                                type="button"
                                disabled={busyKey !== null}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleEnableExternal(item);
                                }}
                                className="rounded-md bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-40"
                              >
                                开启
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div className="space-y-3">
                  <form onSubmit={handleOnlineSearch} className="flex gap-2">
                    <input
                      value={onlineQuery}
                      onChange={(e) => setOnlineQuery(e.target.value)}
                      placeholder="搜索 skills.sh（如 react performance、playwright）"
                      className="flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-xs focus:border-[var(--accent)] focus:outline-none"
                    />
                    <button
                      type="submit"
                      disabled={searchingOnline || !onlineQuery.trim()}
                      className="rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-40"
                    >
                      {searchingOnline ? "搜索中..." : "搜索"}
                    </button>
                  </form>

                  <div className="flex items-center gap-2 rounded-lg bg-[var(--surface-base)] p-2.5 text-xs">
                    <input
                      value={directSpec}
                      onChange={(e) => setDirectSpec(e.target.value)}
                      placeholder="或直接粘贴 owner/repo@skill"
                      className="flex-1 rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 font-mono text-[11px] focus:border-[var(--accent)] focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={busyKey !== null || !directSpec.trim()}
                      onClick={() => handleInstallOnline(directSpec, null)}
                      className="rounded-md bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-40"
                    >
                      拉取到本项目
                    </button>
                  </div>

                  {onlineResults.length > 0 && (
                    <div className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-xl border border-[var(--border-hairline)]">
                      {onlineResults.map((item) => (
                        <div
                          key={item.id}
                          className="flex items-center justify-between gap-3 bg-[var(--surface-base)] px-3.5 py-2.5 text-xs"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="font-mono font-medium text-[var(--text-primary)]">
                                {item.name}
                              </span>
                              <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                                {item.repo}
                              </span>
                              {item.installs && (
                                <span className="font-mono text-[10.5px] text-emerald-600 dark:text-emerald-400">
                                  {item.installs}
                                </span>
                              )}
                              {item.url && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    api
                                      .openUrlInBrowser(item.url!)
                                      .catch((e) => onToast(String(e), "error"))
                                  }
                                  className="text-[var(--accent)] hover:underline"
                                >
                                  <ExternalLink className="h-3 w-3" />
                                </button>
                              )}
                            </div>
                            {item.description && (
                              <p className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                                {item.description}
                              </p>
                            )}
                          </div>
                          <button
                            type="button"
                            disabled={busyKey !== null}
                            onClick={() => handleInstallOnline(item.packageSpec, item.name)}
                            className="shrink-0 rounded-md bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-40"
                          >
                            开启
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Right Slide-Over Detail & SKILL.md Preview Drawer */}
      <AiDetailDrawer
        target={drawerTarget}
        writeScope={writeScope}
        busy={busyKey}
        onClose={() => setDrawerKey(null)}
        onSetSkillMode={setSingleSkillMode}
        onRestoreSkillInheritance={restoreSkillInheritance}
        onSaveSkillTags={handleSaveCustomTags}
        onSyncProjectSkill={handleSyncFromSource}
        onRemoveProjectSkill={(skill) => {
          setDrawerKey(null);
          onRemoveProjectItem("skill", skill.dirName, skill.dirName);
        }}
        onEnableExternalSkill={handleEnableExternal}
        onToast={onToast}
      />

      {skillCtxMenu.state && (() => {
        const { kind, skill } = skillCtxMenu.state.data;
        const effMode: SkillOverrideMode = skill.effectiveMode ?? "on";
        const effSrc = skill.effectiveSource ?? "default";
        const isOverridden = effSrc === "local" || effSrc === "shared";
        const skillDir = skill.entryPath.replace(/[\\/][^\\/]+$/, "");
        const modes: SkillOverrideMode[] = [
          "on",
          "name-only",
          "user-invocable-only",
          "off",
        ];

        const menuItems: ContextMenuEntry[] = [
          {
            type: "header",
            label: skill.name,
            badge: kind === "project" ? "项目副本" : SKILL_MODE_META[effMode].label,
          },
          { type: "separator" },
          {
            type: "item",
            id: "skill-detail",
            label: "查看详情与安全审计",
            icon: <Eye className="h-3.5 w-3.5" />,
            tone: "accent",
            onSelect: () =>
              setDrawerKey({
                kind: kind === "project" ? "project-skill" : "global-skill",
                id: skill.dirName,
              }),
          },
        ];

        if (kind === "global") {
          menuItems.push({
            type: "submenu",
            id: "skill-mode",
            label: "切换常驻模式",
            icon: <Sliders className="h-3.5 w-3.5" />,
            badge: SKILL_MODE_META[effMode].label,
            items: [
              ...modes.map((m) => ({
                type: "item" as const,
                id: `skill-mode-${m}`,
                label: `${SKILL_MODE_META[m].label} · ${SKILL_MODE_META[m].hint}`,
                checked: effMode === m,
                onSelect: () => void setSingleSkillMode(skill, m),
              })),
              ...(isOverridden
                ? [
                    { type: "separator" as const },
                    {
                      type: "item" as const,
                      id: "skill-restore",
                      label: "恢复继承全局默认",
                      icon: <RotateCcw className="h-3.5 w-3.5" />,
                      onSelect: () => void restoreSkillInheritance(skill),
                    },
                  ]
                : []),
            ],
          });
        }

        menuItems.push(
          { type: "separator" },
          {
            type: "item",
            id: "skill-open-dir",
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
            id: "skill-open-md",
            label: "在编辑器打开 SKILL.md",
            icon: <Code2 className="h-3.5 w-3.5" />,
            onSelect: () => {
              api
                .openInEditor(skill.entryPath)
                .catch((err) => onToast(`打开文件失败: ${String(err)}`, "error"));
            },
          },
          {
            type: "item",
            id: "skill-copy-name",
            label: "复制 Skill 名称",
            icon: <Copy className="h-3.5 w-3.5" />,
            onSelect: () => {
              copyTextToClipboard(skill.dirName)
                .then(() => onToast(`已复制「${skill.dirName}」`, "success"))
                .catch((err) => onToast(String(err), "error"));
            },
          }
        );

        if (kind === "project") {
          menuItems.push(
            { type: "separator" },
            {
              type: "item",
              id: "skill-remove-project",
              label: "从项目移除副本...",
              icon: <Trash2 className="h-3.5 w-3.5" />,
              tone: "danger",
              onSelect: () =>
                onRemoveProjectItem("skill", skill.dirName, skill.dirName),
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
