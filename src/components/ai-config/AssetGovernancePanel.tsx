import {
  AlertTriangle,
  ArchiveRestore,
  Ban,
  BarChart3,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  FolderArchive,
  Ghost,
  Layers,
  List,
  Loader2,
  RefreshCw,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";
import { api, copyTextToClipboard } from "../../api";
import { InlineSelectPopover } from "../InlineSelectPopover";
import { DonutChart, StackedBar } from "../charts";
import {
  SKILL_CATEGORY_META,
  SKILL_CATEGORY_ORDER,
  formatEstTokens,
} from "../../lib/aiConfigUtils";
import {
  HEALTH_LABELS,
  SIGNAL_META,
  computeMcpBatchSavings,
  computeSkillBatchSavings,
  filterAndSortMcps,
  filterAndSortSkills,
  formatDiskBytes,
  formatLastUsed,
  groupByCategory,
  governanceDistribution,
  type GovernanceSortKey,
  type GovernanceViewMode,
  type McpGovStatusFilter,
  type SkillGovStatusFilter,
} from "../../lib/assetGovernanceUtils";
import type {
  AssetEngineFlags,
  AssetEnginePatch,
  AssetGovernanceSnapshot,
  AssetTrashItem,
  GovernedMcpItem,
  GovernedSkillItem,
  McpUpdateItem,
  SkillAutoCategory,
} from "../../types";
import { ConfirmModal, type ConfirmState } from "../ConfirmModal";

interface Props {
  kind: "skill" | "mcp";
  snapshot: AssetGovernanceSnapshot | null;
  loading: boolean;
  refreshingUsage: boolean;
  searchQuery: string;
  outdatedSkillRepoSet?: Set<string>;
  mcpUpdateByName?: Map<string, McpUpdateItem>;
  onReload: () => Promise<void>;
  onRefreshUsage: () => Promise<void>;
  onToast: (msg: string, tone?: "success" | "error" | "info") => void;
}

const ENGINE_META: Array<{
  key: keyof AssetEngineFlags;
  short: string;
  label: string;
}> = [
  { key: "claude", short: "C", label: "Claude Code" },
  { key: "codex", short: "X", label: "Codex" },
  { key: "agy", short: "A", label: "Antigravity (AGY)" },
  { key: "gemini", short: "G", label: "Gemini CLI" },
];

export function AssetGovernancePanel({
  kind,
  snapshot,
  loading,
  refreshingUsage,
  searchQuery,
  outdatedSkillRepoSet,
  mcpUpdateByName,
  onReload,
  onRefreshUsage,
  onToast,
}: Props) {
  const [viewMode, setViewMode] = useState<GovernanceViewMode>("grouped");
  const [sortKey, setSortKey] = useState<GovernanceSortKey>("invokes_desc");
  const [categoryFilter, setCategoryFilter] = useState<SkillAutoCategory | "all">("all");
  const [skillStatus, setSkillStatus] = useState<SkillGovStatusFilter>("all");
  const [mcpStatus, setMcpStatus] = useState<McpGovStatusFilter>("all");
  const [collapsedCats, setCollapsedCats] = useState<Set<string>>(() => new Set());
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [showTrash, setShowTrash] = useState(false);
  const [showCharts, setShowCharts] = useState(false);
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);

  // Inline category / custom tags editor modal state
  const [editingMeta, setEditingMeta] = useState<{
    id: string;
    name: string;
    autoCategory: SkillAutoCategory;
    category: SkillAutoCategory | "auto";
    tagsInput: string;
  } | null>(null);

  const skills = snapshot?.skills ?? [];
  const mcps = snapshot?.mcps ?? [];
  const trashItems = snapshot?.trash ?? [];
  const summary = snapshot?.summary;
  const status = kind === "skill" ? skillStatus : mcpStatus;
  const { health, consumers } = useMemo(
    () => governanceDistribution(kind === "skill" ? skills : mcps),
    [kind, skills, mcps]
  );

  const filteredSkills = useMemo(
    () =>
      kind === "skill"
        ? filterAndSortSkills(skills, {
            query: searchQuery,
            category: categoryFilter,
            status: skillStatus,
            sort: sortKey,
          })
        : [],
    [kind, skills, searchQuery, categoryFilter, skillStatus, sortKey]
  );

  const filteredMcps = useMemo(
    () =>
      kind === "mcp"
        ? filterAndSortMcps(mcps, {
            query: searchQuery,
            category: categoryFilter,
            status: mcpStatus,
            sort: sortKey,
          })
        : [],
    [kind, mcps, searchQuery, categoryFilter, mcpStatus, sortKey]
  );

  const categoryCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    const list = kind === "skill" ? skills : mcps;
    for (const item of list) {
      counts[item.effectiveCategory] = (counts[item.effectiveCategory] ?? 0) + 1;
    }
    return counts;
  }, [kind, skills, mcps]);

  const groupedSkills = useMemo(
    () => groupByCategory(filteredSkills),
    [filteredSkills]
  );
  const groupedMcps = useMemo(
    () => groupByCategory(filteredMcps),
    [filteredMcps]
  );

  const skillSavings = useMemo(
    () => computeSkillBatchSavings(skills, selectedIds),
    [skills, selectedIds]
  );
  const mcpSavings = useMemo(
    () => computeMcpBatchSavings(mcps, selectedIds),
    [mcps, selectedIds]
  );

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAllFiltered = () => {
    const ids =
      kind === "skill"
        ? filteredSkills.map((s) => s.dirName)
        : filteredMcps.map((m) => m.name);
    setSelectedIds(new Set(ids));
  };

  const clearSelection = () => setSelectedIds(new Set());

  const toggleCategoryCollapse = (cat: string) => {
    setCollapsedCats((prev) => {
      const next = new Set(prev);
      if (next.has(cat)) next.delete(cat);
      else next.add(cat);
      return next;
    });
  };

  const handleEngineToggle = async (
    id: string,
    engine: keyof AssetEngineFlags,
    nextVal: boolean
  ) => {
    const key = `eng:${id}:${engine}`;
    setBusyKey(key);
    try {
      const patch: AssetEnginePatch = { [engine]: nextVal };
      const rep =
        kind === "skill"
          ? await api.setGlobalSkillEngines([id], patch)
          : await api.setGlobalMcpEngines([id], patch);
      if (rep.warnings.length > 0) {
        onToast(`${rep.message}（注意：${rep.warnings[0]}）`, "info");
      } else {
        onToast(rep.message, "success");
      }
      await onReload();
    } catch (e) {
      onToast(`切换引擎状态失败：${String(e)}`, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleDisableAll = async (ids: string[]) => {
    if (ids.length === 0) return;
    setBusyKey(`disable:${ids.join(",")}`);
    try {
      const patch: AssetEnginePatch = {
        claude: false,
        codex: false,
        agy: false,
        gemini: false,
      };
      const rep =
        kind === "skill"
          ? await api.setGlobalSkillEngines(ids, patch)
          : await api.setGlobalMcpEngines(ids, patch);
      if (rep.warnings.length > 0) {
        onToast(`${rep.message}（${rep.warnings[0]}）`, "info");
      } else {
        onToast(rep.message, "success");
      }
      clearSelection();
      await onReload();
    } catch (e) {
      onToast(`禁用失败：${String(e)}`, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const requestTrash = (ids: string[], label: string) => {
    if (ids.length === 0) return;
    setConfirmState({
      title: `将 ${label} 移入可恢复回收舱？`,
      description:
        kind === "skill"
          ? "操作会同步移除 Claude/Codex 软链、AGY exclude 与 CC-Switch 记录，并将目录移入 ~/.cc-switch/.skills-trash/。可随时在回收舱一键还原。"
          : "操作会从 ~/.claude.json、~/.gemini/config/mcp_config.json、~/.codex/config.toml 与 CC-Switch 中移除该 MCP，并在回收舱保留完整配置快照以供一键还原。",
      confirmLabel: "移入回收舱",
      danger: true,
      onConfirm: async () => {
        setConfirmState(null);
        setBusyKey("trash");
        try {
          const rep =
            kind === "skill"
              ? await api.trashGlobalSkills(ids)
              : await api.trashGlobalMcps(ids);
          if (rep.warnings.length > 0) {
            onToast(`${rep.message}（${rep.warnings[0]}）`, "info");
          } else {
            onToast(rep.message, "success");
          }
          clearSelection();
          await onReload();
        } catch (e) {
          onToast(`移入回收舱失败：${String(e)}`, "error");
        } finally {
          setBusyKey(null);
        }
      },
    });
  };

  const handleRestoreTrash = async (item: AssetTrashItem) => {
    setBusyKey(`restore:${item.id}`);
    try {
      const rep = await api.restoreTrashedAsset(item.id);
      onToast(rep.message, "success");
      await onReload();
    } catch (e) {
      onToast(`还原失败：${String(e)}`, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const requestPurgeTrash = (ids: string[], label: string) => {
    if (ids.length === 0) return;
    setConfirmState({
      title: `彻底永久删除 ${label}？`,
      description:
        "此操作会物理删除回收舱里的目录文件与配置快照，无法撤销。请确认不再需要这些资产。",
      confirmLabel: "确认彻底删除",
      danger: true,
      onConfirm: async () => {
        setConfirmState(null);
        setBusyKey("purge");
        try {
          const rep = await api.purgeTrashedAssets(ids);
          onToast(rep.message, "success");
          await onReload();
        } catch (e) {
          onToast(`彻底删除失败：${String(e)}`, "error");
        } finally {
          setBusyKey(null);
        }
      },
    });
  };

  const handleSaveMeta = async () => {
    if (!editingMeta) return;
    setBusyKey("meta");
    try {
      const tags = editingMeta.tagsInput
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      await api.setAssetGovernanceMeta(
        kind,
        editingMeta.id,
        editingMeta.category,
        tags
      );
      onToast(`已更新「${editingMeta.name}」的用途归类与标签`, "success");
      setEditingMeta(null);
      await onReload();
    } catch (e) {
      onToast(`保存分类失败：${String(e)}`, "error");
    } finally {
      setBusyKey(null);
    }
  };

  if (loading && !snapshot) {
    return (
      <div className="flex items-center justify-center py-14 text-xs text-[var(--text-muted)]">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        正在加载全局资产治理数据...
      </div>
    );
  }

  const renderEnginePills = (
    id: string,
    live: AssetEngineFlags,
    isSkill: boolean
  ) => {
    const engines = isSkill
      ? ENGINE_META
      : ENGINE_META.filter((e) => e.key !== "gemini");
    return (
      <div className="inline-flex items-center gap-1">
        {engines.map((eng) => {
          const on = live[eng.key];
          const k = `eng:${id}:${eng.key}`;
          const isBusy = busyKey === k;
          return (
            <button
              key={eng.key}
              type="button"
              disabled={busyKey !== null}
              title={`${eng.label}：当前${on ? "已启用（点击停用）" : "已停用（点击启用）"}`}
              onClick={() => void handleEngineToggle(id, eng.key, !on)}
              className={`inline-flex h-6 min-w-6 items-center justify-center rounded-md border px-1.5 font-mono text-[10px] font-semibold transition disabled:opacity-50 ${
                on
                  ? "border-[var(--tone-ok-border)] bg-[var(--tone-ok-soft)] text-[var(--tone-ok)] hover:brightness-95"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              }`}
            >
              {isBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : eng.short}
            </button>
          );
        })}
      </div>
    );
  };

  const renderSkillRow = (s: GovernedSkillItem) => {
    const selected = selectedIds.has(s.dirName);
    const catMeta = SKILL_CATEGORY_META[s.effectiveCategory] ?? SKILL_CATEGORY_META.other;
    const isOutdated = Boolean(
      s.repo && outdatedSkillRepoSet?.has(s.repo.toLowerCase())
    );
    const anyLive =
      s.liveEnabled.claude ||
      s.liveEnabled.codex ||
      s.liveEnabled.agy ||
      s.liveEnabled.gemini;

    return (
      <div
        key={s.dirName}
        className={`group flex flex-col gap-2 px-3.5 py-2 text-xs transition sm:flex-row sm:items-center sm:justify-between ${
          selected
            ? "bg-[var(--accent-soft)]/50"
            : "hover:bg-[var(--surface-subtle)]/40"
        }`}
      >
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <input
            type="checkbox"
            checked={selected}
            onChange={() => toggleSelect(s.dirName)}
            aria-label={`选择 ${s.name}`}
            className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-mono font-semibold text-[var(--text-primary)]">
                {s.name}
              </span>
              {s.dirName !== s.name && (
                <span className="font-mono text-[11px] text-[var(--text-muted)]">
                  ({s.dirName})
                </span>
              )}
              <button
                type="button"
                onClick={() =>
                  setEditingMeta({
                    id: s.dirName,
                    name: s.name,
                    autoCategory: s.autoCategory,
                    category: s.categoryOverridden ? s.effectiveCategory : "auto",
                    tagsInput: s.customTags.join(", "),
                  })
                }
                title="点击修改用途分类或自定义标签"
                className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] leading-none font-medium transition hover:border-[var(--border-strong)] ${catMeta.badge}`}
              >
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${catMeta.dot}`} />
                {catMeta.label}
                {s.categoryOverridden && <span className="opacity-70">·手</span>}
              </button>
              {isOutdated && (
                <span className="rounded border border-[var(--tone-warn-border)] bg-[var(--tone-warn-soft)] px-1.5 py-0.5 text-[11px] leading-none font-medium text-[var(--tone-warn)]">
                  上游有更新
                </span>
              )}
              {s.signals.map((sig) => {
                const m = SIGNAL_META[sig];
                if (!m) return null;
                return (
                  <span
                    key={sig}
                    title={
                      sig === "missing_dependency" && s.missingDeps.length > 0
                        ? s.missingDeps.join("；")
                        : m.hint
                    }
                    className={`rounded px-1.5 py-0.5 text-[11px] leading-none ${m.cls}`}
                  >
                    {m.label}
                  </span>
                );
              })}
              <span className="font-mono text-[11px] text-[var(--text-muted)]">
                {s.repo ?? "本地/自研"}
                {s.customTags.length > 0
                  ? ` · ${s.customTags.map((t) => `#${t}`).join(" ")}`
                  : ""}
              </span>
            </div>
            {s.description && (
              <p className="mt-0.5 line-clamp-1 text-[11px] text-[var(--text-muted)]">
                {s.description}
              </p>
            )}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-3 pl-6 sm:pl-0">
          {/* Usage metrics */}
          <div className="min-w-[105px] text-right font-mono text-[11px]">
            {snapshot?.lastUsageScanAt ? (
              <>
                <div
                  className={
                    (s.usage?.invokeCount ?? 0) > 0
                      ? "font-semibold text-[var(--text-primary)]"
                      : "text-[var(--text-muted)]"
                  }
                >
                  调用 {s.usage?.invokeCount ?? 0} 次
                  {(s.usage?.mentionCount ?? 0) > 0 && (
                    <span className="ml-1 font-normal text-[var(--text-muted)]">
                      (提 {s.usage?.mentionCount})
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  {s.usage?.lastUsedAt
                    ? `最近 ${formatLastUsed(s.usage.lastUsedAt)}`
                    : s.usage?.sessionCount
                    ? `${s.usage.sessionCount} 会话`
                    : "无调用记录"}
                </div>
              </>
            ) : (
              <span className="text-[11px] text-[var(--text-muted)]">待扫描频次</span>
            )}
          </div>

          {/* Token tax & disk */}
          <div className="min-w-[76px] text-right font-mono text-[11px] text-[var(--text-muted)]">
            <div title="估算常驻系统提示词上下文占用">
              {formatEstTokens(s.estimatedTokens)}
            </div>
            <div>{formatDiskBytes(s.diskBytes)}</div>
          </div>

          {/* Per-engine live toggles */}
          {renderEnginePills(s.dirName, s.liveEnabled, true)}

          {/* Row actions (borderless ghost icons to reduce box clutter) */}
          <div className="inline-flex items-center gap-0.5 opacity-60 transition group-hover:opacity-100 focus-within:opacity-100">
            <button
              type="button"
              disabled={busyKey !== null}
              title="修改用途分类与自定义标签"
              onClick={() =>
                setEditingMeta({
                  id: s.dirName,
                  name: s.name,
                  autoCategory: s.autoCategory,
                  category: s.categoryOverridden ? s.effectiveCategory : "auto",
                  tagsInput: s.customTags.join(", "),
                })
              }
              className="rounded-md p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-40"
            >
              <Tag className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              disabled={busyKey !== null || !anyLive}
              title={anyLive ? "一键全引擎禁用（含 AGY exclude）" : "已全引擎禁用"}
              onClick={() => void handleDisableAll([s.dirName])}
              className="rounded-md p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--tone-warn-soft)] hover:text-[var(--tone-warn)] disabled:opacity-35"
            >
              <Ban className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              disabled={busyKey !== null}
              title="移入可恢复回收舱"
              onClick={() => requestTrash([s.dirName], `Skill「${s.name}」`)}
              className="rounded-md p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger)] disabled:opacity-40"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>
    );
  };

  const renderMcpRow = (m: GovernedMcpItem) => {
    const selected = selectedIds.has(m.name);
    const catMeta = SKILL_CATEGORY_META[m.effectiveCategory] ?? SKILL_CATEGORY_META.other;
    const upd = mcpUpdateByName?.get(m.name);
    const anyLive =
      m.liveEnabled.claude ||
      m.liveEnabled.codex ||
      m.liveEnabled.agy ||
      m.liveEnabled.gemini;

    return (
      <div
        key={m.name}
        className={`group flex flex-col gap-2 px-3.5 py-2 text-xs transition sm:flex-row sm:items-center sm:justify-between ${
          selected
            ? "bg-[var(--accent-soft)]/50"
            : "hover:bg-[var(--surface-subtle)]/40"
        }`}
      >
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <input
            type="checkbox"
            checked={selected}
            onChange={() => toggleSelect(m.name)}
            aria-label={`选择 ${m.name}`}
            className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-mono font-semibold text-[var(--text-primary)]">
                {m.name}
              </span>
              <button
                type="button"
                onClick={() =>
                  setEditingMeta({
                    id: m.name,
                    name: m.name,
                    autoCategory: m.autoCategory,
                    category: m.categoryOverridden ? m.effectiveCategory : "auto",
                    tagsInput: m.customTags.join(", "),
                  })
                }
                title="点击修改用途分类或自定义标签"
                className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] leading-none font-medium transition hover:border-[var(--border-strong)] ${catMeta.badge}`}
              >
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${catMeta.dot}`} />
                {catMeta.label}
                {m.categoryOverridden && <span className="opacity-70">·手</span>}
              </button>
              {upd?.status === "outdated" && (
                <span className="rounded border border-[var(--tone-warn-border)] bg-[var(--tone-warn-soft)] px-1.5 py-0.5 font-mono text-[11px] leading-none font-semibold text-[var(--tone-warn)]">
                  {upd.currentVersion ?? "-"} → {upd.latestVersion ?? "-"}
                </span>
              )}
              {m.signals.map((sig) => {
                const sm = SIGNAL_META[sig];
                if (!sm) return null;
                return (
                  <span
                    key={sig}
                    title={
                      sig === "possible_duplicate" && m.possibleDuplicateOf
                        ? `疑似与 ${m.possibleDuplicateOf} 重复`
                        : sm.hint
                    }
                    className={`rounded px-1.5 py-0.5 text-[11px] leading-none ${sm.cls}`}
                  >
                    {sig === "possible_duplicate" && m.possibleDuplicateOf
                      ? `疑似重复: ${m.possibleDuplicateOf}`
                      : sm.label}
                  </span>
                );
              })}
              <span className="font-mono text-[11px] text-[var(--text-muted)]">
                {m.transport || m.sourceKind}
                {m.customTags.length > 0
                  ? ` · ${m.customTags.map((t) => `#${t}`).join(" ")}`
                  : ""}
              </span>
            </div>
            <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-muted)]">
              {m.description ? `${m.description} · ` : ""}
              {m.targetSummary}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-3 pl-6 sm:pl-0">
          {/* Strict tool_use usage */}
          <div className="min-w-[100px] text-right font-mono text-[11px]">
            {snapshot?.lastUsageScanAt ? (
              <>
                <div
                  className={
                    (m.usage?.invokeCount ?? 0) > 0
                      ? "font-semibold text-[var(--text-primary)]"
                      : "text-[var(--text-muted)]"
                  }
                >
                  执行 {m.usage?.invokeCount ?? 0} 次
                </div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  {m.usage?.lastUsedAt
                    ? `最近 ${formatLastUsed(m.usage.lastUsedAt)}`
                    : "无 tool_use 记录"}
                </div>
              </>
            ) : (
              <span className="text-[11px] text-[var(--text-muted)]">待扫描频次</span>
            )}
          </div>

          {/* Token tax */}
          <div
            className="min-w-[64px] text-right font-mono text-[11px] text-[var(--text-muted)]"
            title="估算开启时注入系统提示词的工具定义上下文开销"
          >
            {formatEstTokens(m.estimatedTokens)}
          </div>

          {/* Engine toggles */}
          {renderEnginePills(m.name, m.liveEnabled, false)}

          {/* Row actions (borderless ghost icons) */}
          <div className="inline-flex items-center gap-0.5 opacity-60 transition group-hover:opacity-100 focus-within:opacity-100">
            {upd?.upgradeCommand && (
              <button
                type="button"
                title={`复制升级命令：${upd.upgradeCommand}`}
                onClick={() =>
                  copyTextToClipboard(upd.upgradeCommand!)
                    .then(() =>
                      onToast(`已复制升级命令：${upd.upgradeCommand}`, "success")
                    )
                    .catch((e) => onToast(String(e), "error"))
                }
                className="rounded-md p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              >
                <Copy className="h-3.5 w-3.5" />
              </button>
            )}
            {upd?.releaseUrl && upd.sourceKind !== "remote" && (
              <button
                type="button"
                title="打开上游发布页"
                onClick={() =>
                  api
                    .openUrlInBrowser(upd.releaseUrl!)
                    .catch((e) => onToast(String(e), "error"))
                }
                className="rounded-md p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              >
                <ExternalLink className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              disabled={busyKey !== null}
              title="修改用途分类与自定义标签"
              onClick={() =>
                setEditingMeta({
                  id: m.name,
                  name: m.name,
                  autoCategory: m.autoCategory,
                  category: m.categoryOverridden ? m.effectiveCategory : "auto",
                  tagsInput: m.customTags.join(", "),
                })
              }
              className="rounded-md p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-40"
            >
              <Tag className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              disabled={busyKey !== null || !anyLive}
              title={anyLive ? "一键全引擎禁用" : "已全引擎禁用"}
              onClick={() => void handleDisableAll([m.name])}
              className="rounded-md p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--tone-warn-soft)] hover:text-[var(--tone-warn)] disabled:opacity-35"
            >
              <Ban className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              disabled={busyKey !== null}
              title="移入可恢复回收舱"
              onClick={() => requestTrash([m.name], `MCP「${m.name}」`)}
              className="rounded-md p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger)] disabled:opacity-40"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>
    );
  };

  const totalVisible = kind === "skill" ? filteredSkills.length : filteredMcps.length;

  return (
    <div className="space-y-2.5">
      {/* Unified Single-Row Governance Telemetry Strip + Collapsible Charts Drawer */}
      <section className="rounded-[10px] border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
        <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1">
            {kind === "skill" && summary ? (
              <>
                <span className="text-[var(--text-secondary)]">
                  活跃{" "}
                  <strong className="font-mono text-[var(--text-primary)]">
                    {summary.skillsActive}/{summary.skillsTotal}
                  </strong>
                </span>
                <span className="text-[var(--text-secondary)]">
                  全禁用{" "}
                  <strong className="font-mono text-[var(--text-primary)]">
                    {summary.skillsAllDisabled}
                  </strong>
                </span>
                <span className="text-[var(--text-secondary)]">
                  上下文税{" "}
                  <strong className="font-mono text-[var(--tone-warn)]">
                    {formatEstTokens(summary.skillsActiveTokens)}
                  </strong>
                </span>
                <span className="text-[var(--text-secondary)]">
                  磁盘{" "}
                  <strong className="font-mono text-[var(--text-primary)]">
                    {formatDiskBytes(summary.skillsTotalBytes)}
                  </strong>
                </span>
                {summary.skillsAgyGhost > 0 && (
                  <button
                    type="button"
                    onClick={() => setSkillStatus("agy_ghost")}
                    className="inline-flex items-center gap-1 rounded border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] px-1.5 py-0.5 text-[11px] leading-none font-medium text-[var(--tone-danger)] transition hover:brightness-95"
                  >
                    <Ghost className="h-3 w-3" />
                    AGY 幽灵 {summary.skillsAgyGhost}
                  </button>
                )}
                {snapshot?.lastUsageScanAt && (
                  <button
                    type="button"
                    onClick={() => setSkillStatus("zero_usage")}
                    className="rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5 text-[11px] leading-none text-[var(--text-secondary)] transition hover:border-[var(--border-strong)]"
                  >
                    0 调用 {summary.skillsZeroUsage}
                  </button>
                )}
              </>
            ) : summary ? (
              <>
                <span className="text-[var(--text-secondary)]">
                  活跃{" "}
                  <strong className="font-mono text-[var(--text-primary)]">
                    {summary.mcpsActive}/{summary.mcpsTotal}
                  </strong>
                </span>
                <span className="text-[var(--text-secondary)]">
                  休眠{" "}
                  <strong className="font-mono text-[var(--text-primary)]">
                    {summary.mcpsAllDisabled}
                  </strong>
                </span>
                <span className="text-[var(--text-secondary)]">
                  上下文税{" "}
                  <strong className="font-mono text-[var(--tone-warn)]">
                    {formatEstTokens(summary.mcpsActiveTokens)}
                  </strong>
                </span>
                {snapshot?.lastUsageScanAt && (
                  <button
                    type="button"
                    onClick={() => setMcpStatus("zero_usage")}
                    className="rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5 text-[11px] leading-none text-[var(--text-secondary)] transition hover:border-[var(--border-strong)]"
                  >
                    0 调用 {summary.mcpsZeroUsage}
                  </button>
                )}
              </>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="hidden text-[11px] text-[var(--text-muted)] xl:inline">
              {snapshot?.lastUsageScanAt
                ? `频次 ${formatLastUsed(snapshot.lastUsageScanAt)}`
                : "未扫频次"}
            </span>
            <button
              type="button"
              aria-expanded={showCharts}
              onClick={() => setShowCharts((v) => !v)}
              className={`inline-flex h-7 items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition ${
                showCharts
                  ? "pm-pill-active"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              }`}
            >
              <BarChart3 className="h-3 w-3" />
              <span>分布图</span>
              <ChevronDown
                className={`h-3 w-3 transition-transform ${showCharts ? "rotate-180" : ""}`}
              />
            </button>
            <button
              type="button"
              disabled={refreshingUsage}
              onClick={() => void onRefreshUsage()}
              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 text-[11px] font-medium text-[var(--accent)] transition hover:bg-[var(--accent-soft-hover)] disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3 w-3 ${refreshingUsage ? "animate-spin" : ""}`}
              />
              {refreshingUsage ? "扫描中..." : "刷新频次"}
            </button>
            <button
              type="button"
              onClick={() => setShowTrash(true)}
              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              <FolderArchive className="h-3 w-3" />
              回收舱
              {(summary?.trashCount ?? 0) > 0 && (
                <span className="rounded-full bg-[var(--tone-danger-soft)] px-1.5 font-mono text-[10px] font-semibold text-[var(--tone-danger)]">
                  {summary?.trashCount}
                </span>
              )}
            </button>
          </div>
        </div>

        {showCharts && (
          <div className="grid items-center gap-5 border-t border-[var(--border-hairline)] px-4 py-3 lg:grid-cols-2">
            <DonutChart label="健康状态分布" sublabel={kind === "skill" ? "Skills" : "MCP"}
              data={health} activeKey={status}
              onSelect={key => {
                if (kind === "skill") setSkillStatus(key === skillStatus ? "all" : key);
                else if (key !== "agy_ghost") setMcpStatus(key === mcpStatus ? "all" : key);
              }} />
            <div className="min-w-0 space-y-1.5 text-[11px] text-[var(--text-secondary)] lg:border-l lg:border-[var(--border-hairline)] lg:pl-5">
              <h4 className="font-medium">常驻上下文 · Token 消耗前五</h4>
              {!consumers.length && <p className="text-[var(--text-muted)]">暂无常驻开销</p>}
              {consumers.map(item => (
                <div key={"dirName" in item ? item.dirName : item.name}
                  className="grid grid-cols-[minmax(0,2fr)_3fr_3rem] items-center gap-2"
                  title={`${item.name} · 约 ${item.estimatedTokens.toLocaleString()} Token`}>
                  <span className="truncate">{item.name}</span>
                  <div className="h-1.5 rounded-full bg-[var(--surface-subtle)]">
                    <div className="h-full rounded-full bg-[var(--accent)] opacity-75"
                      style={{ width: `${item.estimatedTokens / consumers[0].estimatedTokens * 100}%` }} />
                  </div>
                  <span className="text-right tabular-nums">{formatEstTokens(item.estimatedTokens)}</span>
                </div>
              ))}
              <div className="flex items-center gap-3 pt-1">
                <span>用途分类</span>
                <div className="min-w-0 flex-1">
                  <StackedBar label="用途分类占比" activeKey={categoryFilter}
                    data={SKILL_CATEGORY_ORDER.map(key => ({
                      key, label: SKILL_CATEGORY_META[key].label, value: categoryCounts[key] ?? 0,
                    }))}
                    onSelect={key => setCategoryFilter(key === categoryFilter ? "all" : key)} />
                </div>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Consolidated Filter + Category + View Mode + Sort Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          <InlineSelectPopover<SkillAutoCategory | "all">
            ariaLabel="按用途分类筛选"
            value={categoryFilter}
            onChange={(next) => setCategoryFilter(next)}
            align="left"
            menuWidth={156}
            showChevron
            options={[
              {
                value: "all" as const,
                label: `全部分类 (${kind === "skill" ? skills.length : mcps.length})`,
              },
              ...SKILL_CATEGORY_ORDER.filter((cat) => (categoryCounts[cat] ?? 0) > 0).map(
                (cat) => ({
                  value: cat,
                  label: `${SKILL_CATEGORY_META[cat].label} (${categoryCounts[cat] ?? 0})`,
                  dotClass: SKILL_CATEGORY_META[cat].dot,
                })
              ),
            ]}
            triggerClassName="group/select inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)]"
          />

          {(status === "used" || status === "unused" || status === "unknown") && (
            <button type="button" className="inline-flex items-center gap-1 text-[11px] text-[var(--accent)]"
              onClick={() => kind === "skill" ? setSkillStatus("all") : setMcpStatus("all")}>
              {HEALTH_LABELS[status]} <X className="size-3" />
            </button>
          )}
          {kind === "skill"
            ? (
                [
                  ["all", "全部"],
                  ["active", "已启用"],
                  ["all_disabled", "全禁用"],
                  ["zero_usage", "0 调用"],
                  ["agy_ghost", "AGY 幽灵"],
                  ["missing_dep", "缺依赖"],
                  ["large_disk", ">5MB"],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setSkillStatus(k)}
                  className={`h-7 rounded-md border px-2 text-[11px] transition ${
                    skillStatus === k
                      ? "pm-pill-active font-medium"
                      : "border-[var(--border-hairline)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {label}
                </button>
              ))
            : (
                [
                  ["all", "全部"],
                  ["active", "已启用"],
                  ["all_disabled", "休眠"],
                  ["zero_usage", "0 调用"],
                  ["duplicate", "疑似重复"],
                  ["drift", "配置漂移"],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setMcpStatus(k)}
                  className={`h-7 rounded-md border px-2 text-[11px] transition ${
                    mcpStatus === k
                      ? "pm-pill-active font-medium"
                      : "border-[var(--border-hairline)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {label}
                </button>
              ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-mono text-[11px] text-[var(--text-muted)]">
            {totalVisible} 项
          </span>
          <button
            type="button"
            onClick={selectedIds.size === totalVisible && totalVisible > 0 ? clearSelection : selectAllFiltered}
            className="h-7 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            {selectedIds.size === totalVisible && totalVisible > 0
              ? "取消全选"
              : "全选"}
          </button>

          <InlineSelectPopover<GovernanceSortKey>
            ariaLabel="排序方式"
            value={sortKey}
            onChange={(next) => setSortKey(next)}
            align="right"
            menuWidth={184}
            showChevron
            options={[
              { value: "invokes_desc", label: "调用次数（高→低）" },
              { value: "invokes_asc", label: "调用次数（低→高 · 揪冷门）" },
              { value: "last_used", label: "最近使用时间" },
              { value: "tokens_desc", label: "上下文 Token 税（高→低）" },
              ...(kind === "skill"
                ? [{ value: "disk_desc" as const, label: "磁盘体积（大→小）" }]
                : []),
              { value: "name_asc", label: "名称 A-Z" },
            ]}
            triggerClassName="group/select inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)]"
          />

          <div className="inline-flex h-7 items-center rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5">
            <button
              type="button"
              onClick={() => setViewMode("grouped")}
              title="按用途分组折叠"
              className={`inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] font-medium transition ${
                viewMode === "grouped"
                  ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Layers className="h-3 w-3" />
              分组
            </button>
            <button
              type="button"
              onClick={() => setViewMode("flat")}
              title="平铺排行榜"
              className={`inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] font-medium transition ${
                viewMode === "flat"
                  ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <List className="h-3 w-3" />
              排行
            </button>
          </div>
        </div>
      </div>

      {/* Main List (Grouped or Flat) */}
      {totalVisible === 0 ? (
        <div className="pm-card rounded-xl border border-[var(--border-hairline)] py-12 text-center text-xs text-[var(--text-muted)]">
          当前筛选条件下没有匹配的{kind === "skill" ? "全局 Skills" : "全局 MCP"}
        </div>
      ) : viewMode === "grouped" ? (
        <div className="space-y-3">
          {(kind === "skill" ? groupedSkills : groupedMcps).map((group) => {
            const meta = SKILL_CATEGORY_META[group.category] ?? SKILL_CATEGORY_META.other;
            const collapsed = collapsedCats.has(group.category);
            const groupTokens = group.items.reduce(
              (acc, it) =>
                it.liveEnabled.claude ||
                it.liveEnabled.codex ||
                it.liveEnabled.agy ||
                it.liveEnabled.gemini
                  ? acc + it.estimatedTokens
                  : acc,
              0
            );
            return (
              <section
                key={group.category}
                className="pm-card overflow-hidden rounded-xl border border-[var(--border-hairline)]"
              >
                <button
                  type="button"
                  onClick={() => toggleCategoryCollapse(group.category)}
                  className="flex w-full items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2 text-left text-xs hover:bg-[var(--surface-subtle)]/50"
                >
                  <div className="flex items-center gap-2">
                    {collapsed ? (
                      <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    ) : (
                      <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    )}
                    <span
                      className={`inline-flex items-center gap-1.5 rounded px-2 py-0.5 text-[11px] font-semibold ${meta.badge}`}
                    >
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${meta.dot}`} />
                      {meta.label}
                    </span>
                    <span className="font-mono text-[11px] text-[var(--text-muted)]">
                      {group.items.length} 项
                    </span>
                  </div>
                  <span className="font-mono text-[11px] text-[var(--text-muted)]">
                    活跃税 {formatEstTokens(groupTokens)}
                  </span>
                </button>
                {!collapsed && (
                  <div className="divide-y divide-[var(--border-hairline)]">
                    {kind === "skill"
                      ? (group.items as GovernedSkillItem[]).map(renderSkillRow)
                      : (group.items as GovernedMcpItem[]).map(renderMcpRow)}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      ) : (
        <section className="pm-card overflow-hidden rounded-xl border border-[var(--border-hairline)]">
          <div className="divide-y divide-[var(--border-hairline)]">
            {kind === "skill"
              ? filteredSkills.map(renderSkillRow)
              : filteredMcps.map(renderMcpRow)}
          </div>
        </section>
      )}

      {/* Floating Batch Action Bar */}
      {selectedIds.size > 0 && (
        <div className="sticky bottom-3 z-20 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--accent)] bg-[var(--surface-panel)]/95 px-4 py-2.5 text-xs shadow-lg backdrop-blur">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="font-semibold text-[var(--text-primary)]">
              已选 {selectedIds.size} 项
            </span>
            <span className="rounded-md bg-emerald-500/12 px-2 py-0.5 font-mono text-[11px] text-emerald-700 dark:text-emerald-300">
              预计释放{" "}
              {formatEstTokens(
                kind === "skill" ? skillSavings.tokens : mcpSavings.tokens
              )}
              {kind === "skill" &&
                skillSavings.bytes > 0 &&
                ` · ${formatDiskBytes(skillSavings.bytes)}`}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => void handleDisableAll(Array.from(selectedIds))}
              className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 font-medium text-amber-700 hover:bg-amber-500/25 disabled:opacity-50 dark:text-amber-300"
            >
              <Ban className="h-3.5 w-3.5" />
              批量全引擎禁用
            </button>
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() =>
                requestTrash(
                  Array.from(selectedIds),
                  `已选的 ${selectedIds.size} 个${kind === "skill" ? "Skill" : "MCP"}`
                )
              }
              className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-3 py-1.5 font-medium text-white hover:bg-rose-500 disabled:opacity-50"
            >
              <Trash2 className="h-3.5 w-3.5" />
              批量移入回收舱
            </button>
            <button
              type="button"
              onClick={clearSelection}
              className="rounded-lg border border-[var(--border-hairline)] px-2.5 py-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              取消
            </button>
          </div>
        </div>
      )}

      {/* Category & Custom Tags Editor Modal */}
      {editingMeta && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
          onClick={() => setEditingMeta(null)}
        >
          <div
            className="w-full max-w-md rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                调整用途分类与标签 ·{" "}
                <span className="font-mono text-[var(--accent)]">
                  {editingMeta.name}
                </span>
              </h3>
              <button
                type="button"
                onClick={() => setEditingMeta(null)}
                className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-4 space-y-3 text-xs">
              <div>
                <label className="mb-1.5 block font-medium text-[var(--text-secondary)]">
                  用途大类（自动判定：
                  {SKILL_CATEGORY_META[editingMeta.autoCategory]?.label ?? "其他"}）
                </label>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      setEditingMeta({ ...editingMeta, category: "auto" })
                    }
                    className={`rounded-full border px-2.5 py-1 text-[11px] ${
                      editingMeta.category === "auto"
                        ? "pm-pill-active"
                        : "border-[var(--border-hairline)] text-[var(--text-muted)]"
                    }`}
                  >
                    跟随自动判定
                  </button>
                  {SKILL_CATEGORY_ORDER.map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      onClick={() =>
                        setEditingMeta({ ...editingMeta, category: cat })
                      }
                      className={`rounded-full border px-2.5 py-1 text-[11px] ${
                        editingMeta.category === cat
                          ? "pm-pill-active"
                          : "border-[var(--border-hairline)] text-[var(--text-muted)]"
                      }`}
                    >
                      {SKILL_CATEGORY_META[cat].label}
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                  自定义标签（空格或逗号分隔）
                </label>
                <input
                  value={editingMeta.tagsInput}
                  onChange={(e) =>
                    setEditingMeta({ ...editingMeta, tagsInput: e.target.value })
                  }
                  placeholder="例如：主力 核心 审计必备"
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-xs text-[var(--text-primary)]"
                />
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2 text-xs">
              <button
                type="button"
                onClick={() => setEditingMeta(null)}
                className="rounded-lg border border-[var(--border-hairline)] px-3 py-1.5 text-[var(--text-secondary)]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={busyKey !== null}
                onClick={() => void handleSaveMeta()}
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-3.5 py-1.5 font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-50"
              >
                <Check className="h-3.5 w-3.5" />
                保存
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Recoverable Trash Vault Modal */}
      {showTrash && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
          onClick={() => setShowTrash(false)}
        >
          <div
            className="flex max-h-[80vh] w-full max-w-2xl flex-col rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-3.5">
              <div>
                <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                  <FolderArchive className="h-4 w-4 text-[var(--accent)]" />
                  AI 资产回收舱（{trashItems.length}）
                </h3>
                <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  已停用并移出引擎上下文；可随时一键还原目录与 CC-Switch / 引擎配置，或二次确认彻底删除。
                </p>
              </div>
              <div className="flex items-center gap-2">
                {trashItems.length > 0 && (
                  <button
                    type="button"
                    disabled={busyKey !== null}
                    onClick={() =>
                      requestPurgeTrash(
                        trashItems.map((t) => t.id),
                        `回收舱内全部 ${trashItems.length} 项`
                      )
                    }
                    className="inline-flex items-center gap-1 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-500/20 dark:text-rose-300"
                  >
                    <AlertTriangle className="h-3 w-3" />
                    清空回收舱
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setShowTrash(false)}
                  className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto divide-y divide-[var(--border-hairline)]">
              {trashItems.length === 0 ? (
                <div className="py-14 text-center text-xs text-[var(--text-muted)]">
                  回收舱为空
                </div>
              ) : (
                trashItems.map((item) => (
                  <div
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] uppercase text-[var(--text-muted)]">
                          {item.assetKind}
                        </span>
                        <span className="font-mono font-semibold text-[var(--text-primary)]">
                          {item.displayName}
                        </span>
                        {item.sizeBytes > 0 && (
                          <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                            {formatDiskBytes(item.sizeBytes)}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                        移入时间：{formatLastUsed(item.deletedAt)}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        disabled={busyKey !== null}
                        onClick={() => void handleRestoreTrash(item)}
                        className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/12 px-2.5 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
                      >
                        <ArchiveRestore className="h-3.5 w-3.5" />
                        一键还原
                      </button>
                      <button
                        type="button"
                        disabled={busyKey !== null}
                        onClick={() =>
                          requestPurgeTrash([item.id], `「${item.displayName}」`)
                        }
                        className="inline-flex items-center gap-1 rounded-lg border border-rose-500/35 px-2.5 py-1 text-[11px] text-rose-600 hover:bg-rose-500/10 disabled:opacity-50 dark:text-rose-300"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        彻底删除
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* Confirmation Modal */}
      {confirmState && (
        <ConfirmModal
          state={confirmState}
          onClose={() => setConfirmState(null)}
        />
      )}
    </div>
  );
}
