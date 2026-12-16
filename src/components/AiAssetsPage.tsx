import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  CheckCircle2,
  Cloud,
  Copy,
  ExternalLink,
  GitBranch,
  Loader2,
  Package,
  Plug,
  RefreshCw,
  Search,
  Sparkles,
  Wrench,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, copyTextToClipboard } from "../api";
import type {
  AiUpdateRadarReport,
  GlobalAiAssetsInventory,
  McpUpdateItem,
  PluginUpdateItem,
  SkillRepoUpdateItem,
} from "../types";

type AssetsTab = "updates" | "plugins" | "mcps" | "skills";
type McpFilter = "all" | "outdated" | "local_pinned" | "remote_dynamic";
type SkillFilter = "all" | "upstream" | "local" | "outdated";

interface Props {
  onRadarUpdated?: (report: AiUpdateRadarReport) => void;
  onToast: (msg: string, tone?: "success" | "error" | "info") => void;
}

function formatRelativeTime(iso?: string | null): string {
  if (!iso) return "未知";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso.slice(0, 10);
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const days = Math.floor(diffSec / 86400);
  if (days < 30) return `${days} 天前`;
  return iso.slice(0, 10);
}

function mcpSourceLabel(kind: McpUpdateItem["sourceKind"]): string {
  switch (kind) {
    case "npm":
      return "npm 全局包";
    case "pypi":
      return "Python venv · PyPI";
    case "git":
      return "本地 Git 仓库";
    case "github_release":
      return "GitHub Release";
    case "remote":
      return "远程 HTTP/SSE";
    case "dynamic":
      return "按需动态拉取";
    default:
      return "本地手工维护";
  }
}

export function AiAssetsPage({ onRadarUpdated, onToast }: Props) {
  const [inventory, setInventory] = useState<GlobalAiAssetsInventory | null>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [tab, setTab] = useState<AssetsTab>("updates");
  const [search, setSearch] = useState("");
  const [mcpFilter, setMcpFilter] = useState<McpFilter>("all");
  const [skillFilter, setSkillFilter] = useState<SkillFilter>("all");

  const loadInventory = useCallback(async () => {
    try {
      const inv = await api.getGlobalAiAssetsInventory();
      setInventory(inv);
      if (inv.cachedRadar) {
        onRadarUpdated?.(inv.cachedRadar);
      }
    } catch (e) {
      onToast(`加载全局 AI 资产失败：${String(e)}`, "error");
    } finally {
      setLoading(false);
    }
  }, [onRadarUpdated, onToast]);

  useEffect(() => {
    void loadInventory();
  }, [loadInventory]);

  const radar = inventory?.cachedRadar ?? null;

  const handleCheckUpdates = async (forceRefresh: boolean) => {
    setChecking(true);
    try {
      const next = await api.checkAiAssetUpdates(forceRefresh);
      onRadarUpdated?.(next);
      const inv = await api.getGlobalAiAssetsInventory();
      setInventory({ ...inv, cachedRadar: next });
      if (next.totalOutdated > 0) {
        onToast(
          `检查完成：共 ${next.totalOutdated} 项可更新（插件 ${next.pluginsOutdated} · MCP ${next.mcpsOutdated} · Skills 仓库 ${next.skillsOutdated}）`,
          "info"
        );
      } else {
        onToast("检查完成：可追踪的插件、本地 MCP 与上游 Skills 均为最新", "success");
      }
    } catch (e) {
      onToast(`检查更新失败：${String(e)}`, "error");
    } finally {
      setChecking(false);
    }
  };

  const handleUpdateMarketplace = async (name: string | null) => {
    const key = name ? `mkt:${name}` : "mkt:all";
    setBusyKey(key);
    try {
      const res = await api.updateClaudePluginMarketplace(name);
      onToast(res.message, res.ok ? "success" : "error");
      if (res.ok) {
        await handleCheckUpdates(true);
      }
    } catch (e) {
      onToast(`刷新市场失败：${String(e)}`, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleUpdatePlugin = async (plugin: PluginUpdateItem) => {
    setBusyKey(`plugin:${plugin.id}`);
    try {
      const res = await api.updateClaudePlugin(plugin.id);
      onToast(res.message, res.ok ? "success" : "error");
      if (res.ok) {
        await handleCheckUpdates(true);
      }
    } catch (e) {
      onToast(`更新插件失败：${String(e)}`, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const q = search.trim().toLowerCase();

  const outdatedPlugins = useMemo(
    () => (inventory?.plugins ?? []).filter((p) => p.status === "outdated"),
    [inventory]
  );
  const outdatedMcps = useMemo(
    () => (inventory?.mcps ?? []).filter((m) => m.status === "outdated"),
    [inventory]
  );
  const outdatedSkillRepos = useMemo(
    () => (radar?.skills ?? []).filter((s) => s.status === "outdated"),
    [radar]
  );
  const outdatedRepoSet = useMemo(
    () => new Set(outdatedSkillRepos.map((s) => s.repo.toLowerCase())),
    [outdatedSkillRepos]
  );

  const filteredPlugins = useMemo(() => {
    const list = inventory?.plugins ?? [];
    if (!q) return list;
    return list.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.marketplace.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q)
    );
  }, [inventory, q]);

  const filteredMcps = useMemo(() => {
    let list = inventory?.mcps ?? [];
    if (mcpFilter === "outdated") {
      list = list.filter((m) => m.status === "outdated");
    } else if (mcpFilter === "local_pinned") {
      list = list.filter((m) =>
        ["npm", "pypi", "git", "github_release", "manual"].includes(m.sourceKind)
      );
    } else if (mcpFilter === "remote_dynamic") {
      list = list.filter((m) => ["remote", "dynamic"].includes(m.sourceKind));
    }
    if (!q) return list;
    return list.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        (m.packageName ?? "").toLowerCase().includes(q) ||
        m.engines.some((e) => e.toLowerCase().includes(q))
    );
  }, [inventory, mcpFilter, q]);

  const filteredSkills = useMemo(() => {
    let list = inventory?.skills ?? [];
    if (skillFilter === "upstream") {
      list = list.filter((s) => Boolean(s.repo));
    } else if (skillFilter === "local") {
      list = list.filter((s) => !s.repo);
    } else if (skillFilter === "outdated") {
      list = list.filter((s) => s.repo && outdatedRepoSet.has(s.repo.toLowerCase()));
    }
    if (!q) return list;
    return list.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        (s.description ?? "").toLowerCase().includes(q) ||
        (s.repo ?? "").toLowerCase().includes(q)
    );
  }, [inventory, skillFilter, outdatedRepoSet, q]);

  const filteredSkillRepos = useMemo(() => {
    const list = radar?.skills ?? [];
    if (!q) return list;
    return list.filter(
      (r) =>
        r.repo.toLowerCase().includes(q) ||
        r.skillNames.some((n) => n.toLowerCase().includes(q))
    );
  }, [radar, q]);

  const totalOutdated = radar?.totalOutdated ?? 0;

  return (
    <div
      data-testid="ai-assets-page"
      className="mx-auto flex w-full max-w-6xl flex-col gap-5 px-6 py-6"
    >
      {/* Page Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5">
            <h1 className="text-xl font-semibold tracking-tight text-[var(--text-primary)]">
              AI 资产总览
            </h1>
            {radar && (
              <span
                className={`rounded-full px-2.5 py-0.5 font-mono text-[11px] font-medium ${
                  totalOutdated > 0
                    ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                    : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                }`}
              >
                {totalOutdated > 0 ? `${totalOutdated} 项待更新` : "全部最新"}
              </span>
            )}
          </div>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            整机全局 Claude 插件、跨引擎 MCP 矩阵（Claude / AGY / Codex）与 CC-Switch 全局 Skills 的统一总览与按需更新雷达
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {radar && (
            <span className="font-mono text-[11px] text-[var(--text-muted)]">
              上次检查：{formatRelativeTime(radar.checkedAt)}
              {radar.fromCache ? "（24h 缓存）" : `（${(radar.durationMs / 1000).toFixed(1)}s）`}
            </span>
          )}
          <button
            type="button"
            disabled={checking || busyKey !== null}
            onClick={() => void handleUpdateMarketplace(null)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:border-sky-500/50 disabled:opacity-50"
          >
            {busyKey === "mkt:all" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <GitBranch className="h-3.5 w-3.5 text-sky-500" />
            )}
            刷新全部插件市场
          </button>
          <button
            type="button"
            data-testid="ai-assets-check-updates-btn"
            disabled={checking || busyKey !== null}
            onClick={() => void handleCheckUpdates(true)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-1.5 text-xs font-medium text-white shadow-xs transition hover:bg-sky-700 disabled:opacity-50"
          >
            {checking ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            {checking ? "正在检查上游..." : "检查全部更新"}
          </button>
        </div>
      </div>

      {/* 4 KPI Summary Cards */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <button
          type="button"
          onClick={() => setTab("updates")}
          className={`pm-card rounded-xl border p-3.5 text-left transition ${
            tab === "updates"
              ? "border-amber-500/50 ring-1 ring-amber-500/25"
              : "border-[var(--border-hairline)] hover:border-amber-500/35"
          }`}
        >
          <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
            <span>待更新资产</span>
            <ArrowUpCircle
              className={`h-4 w-4 ${totalOutdated > 0 ? "text-amber-500" : "text-emerald-500"}`}
            />
          </div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="font-mono text-2xl font-bold text-[var(--text-primary)]">
              {radar ? totalOutdated : "—"}
            </span>
            <span className="text-[11px] text-[var(--text-muted)]">
              {radar
                ? totalOutdated > 0
                  ? `插件 ${radar.pluginsOutdated} · MCP ${radar.mcpsOutdated} · Skill 仓 ${radar.skillsOutdated}`
                  : "可追踪项均为最新"
                : "点击右上角按需检测"}
            </span>
          </div>
        </button>

        <button
          type="button"
          onClick={() => setTab("plugins")}
          className={`pm-card rounded-xl border p-3.5 text-left transition ${
            tab === "plugins"
              ? "border-sky-500/50 ring-1 ring-sky-500/25"
              : "border-[var(--border-hairline)] hover:border-sky-500/35"
          }`}
        >
          <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
            <span>Claude 插件</span>
            <Package className="h-4 w-4 text-sky-500" />
          </div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="font-mono text-2xl font-bold text-[var(--text-primary)]">
              {inventory?.plugins.length ?? 0}
            </span>
            <span className="text-[11px] text-[var(--text-muted)]">
              {inventory?.marketplaces.length ?? 0} 个 Git 市场源
            </span>
          </div>
        </button>

        <button
          type="button"
          onClick={() => setTab("mcps")}
          className={`pm-card rounded-xl border p-3.5 text-left transition ${
            tab === "mcps"
              ? "border-indigo-500/50 ring-1 ring-indigo-500/25"
              : "border-[var(--border-hairline)] hover:border-indigo-500/35"
          }`}
        >
          <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
            <span>全局 MCP 服务</span>
            <Plug className="h-4 w-4 text-indigo-500" />
          </div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="font-mono text-2xl font-bold text-[var(--text-primary)]">
              {inventory?.mcps.length ?? 0}
            </span>
            <span className="text-[11px] text-[var(--text-muted)]">
              跨 Claude / AGY / Codex 去重
            </span>
          </div>
        </button>

        <button
          type="button"
          onClick={() => setTab("skills")}
          className={`pm-card rounded-xl border p-3.5 text-left transition ${
            tab === "skills"
              ? "border-violet-500/50 ring-1 ring-violet-500/25"
              : "border-[var(--border-hairline)] hover:border-violet-500/35"
          }`}
        >
          <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
            <span>全局 Skills</span>
            <Sparkles className="h-4 w-4 text-violet-500" />
          </div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="font-mono text-2xl font-bold text-[var(--text-primary)]">
              {inventory?.totalSkills ?? 0}
            </span>
            <span className="text-[11px] text-[var(--text-muted)]">
              上游 {inventory?.repoBackedSkillsCount ?? 0} · 自研 {inventory?.localOnlySkillsCount ?? 0}
            </span>
          </div>
        </button>
      </div>

      {/* Tabs + Search Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-hairline)] pb-3">
        <div className="flex flex-wrap items-center gap-1 text-xs">
          {(
            [
              {
                key: "updates" as const,
                label: "待更新总览",
                badge: radar && totalOutdated > 0 ? totalOutdated : undefined,
                badgeTone: "bg-amber-500/20 text-amber-700 dark:text-amber-300",
              },
              {
                key: "plugins" as const,
                label: "Claude 插件与市场",
                badge: inventory?.plugins.length ?? 0,
              },
              {
                key: "mcps" as const,
                label: "全局 MCP 矩阵",
                badge: inventory?.mcps.length ?? 0,
              },
              {
                key: "skills" as const,
                label: "全局 Skills 总览",
                badge: inventory?.totalSkills ?? 0,
              },
            ] as const
          ).map((t) => (
            <button
              key={t.key}
              type="button"
              data-testid={`assets-tab-${t.key}`}
              onClick={() => setTab(t.key)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition ${
                tab === t.key
                  ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-hairline)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <span>{t.label}</span>
              {t.badge !== undefined && (
                <span
                  className={`rounded-full px-1.5 py-0.2 font-mono text-[10.5px] ${
                    "badgeTone" in t && t.badgeTone
                      ? t.badgeTone
                      : "bg-[var(--surface-subtle)] text-[var(--text-muted)]"
                  }`}
                >
                  {t.badge}
                </span>
              )}
            </button>
          ))}
        </div>

        <div className="relative w-full sm:w-64">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            data-search-input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索插件 / MCP / Skill / 仓库..."
            className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] py-1.5 pr-3 pl-8 text-xs text-[var(--text-primary)] focus:border-sky-500 focus:outline-none"
          />
        </div>
      </div>

      {/* Loading */}
      {loading && !inventory ? (
        <div className="flex items-center justify-center py-16 text-xs text-[var(--text-muted)]">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          正在读取本机全局 AI 资产...
        </div>
      ) : null}

      {/* TAB 1: Updates Overview */}
      {inventory && tab === "updates" && (
        <div className="space-y-4">
          {!radar ? (
            <div className="pm-card flex flex-col items-center rounded-2xl border border-[var(--border-hairline)] px-6 py-12 text-center">
              <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-500/12 text-amber-500">
                <ArrowUpCircle className="h-6 w-6" />
              </div>
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                尚未执行过联网更新检查
              </h2>
              <p className="mt-1.5 max-w-lg text-xs leading-relaxed text-[var(--text-muted)]">
                为保证零开机开销，AI 项目管理器不会在启动时联网扫描。点击下方按钮并发比对本机{" "}
                {inventory.plugins.length} 个 Claude 插件、{inventory.mcps.length} 个全局 MCP 与{" "}
                {inventory.repoBackedSkillsCount} 个 GitHub 上游 Skills（结果自动缓存 24h）。
              </p>
              <button
                type="button"
                disabled={checking}
                onClick={() => void handleCheckUpdates(true)}
                className="mt-4 inline-flex items-center gap-2 rounded-xl bg-sky-600 px-4 py-2 text-xs font-medium text-white shadow-xs hover:bg-sky-700 disabled:opacity-50"
              >
                {checking ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                {checking ? "正在并发探测上游版本..." : "立即检查全部更新"}
              </button>
            </div>
          ) : (
            <>
              {radar.warnings.length > 0 && (
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/[0.06] px-4 py-2.5 text-xs text-amber-700 dark:text-amber-300">
                  {radar.warnings.map((w, i) => (
                    <div key={i} className="flex items-center gap-1.5">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      <span>{w}</span>
                    </div>
                  ))}
                </div>
              )}

              {totalOutdated === 0 ? (
                <div className="pm-card flex flex-col items-center rounded-2xl border border-emerald-500/30 bg-emerald-500/[0.04] px-6 py-12 text-center">
                  <CheckCircle2 className="mb-2 h-8 w-8 text-emerald-500" />
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    全部可追踪资产均为最新
                  </h2>
                  <p className="mt-1 text-xs text-[var(--text-muted)]">
                    已跳过 {radar.localOnlySkillsCount} 个本地/自研 Skills，远程 HTTP MCP 由服务端自动维护。
                  </p>
                </div>
              ) : (
                <div className="space-y-4">
                  {/* Outdated MCPs first (highest practical upgrade value) */}
                  {outdatedMcps.length > 0 && (
                    <section className="pm-card overflow-hidden rounded-xl border border-[var(--border-hairline)]">
                      <div className="flex items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--surface-base)] px-4 py-2.5 text-xs">
                        <span className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                          <Plug className="h-3.5 w-3.5 text-amber-500" />
                          本地固定版 MCP 有新版本（{outdatedMcps.length}）
                        </span>
                        <span className="text-[11px] text-[var(--text-muted)]">
                          复制命令到终端升级，避免强杀运行中 MCP
                        </span>
                      </div>
                      <div className="divide-y divide-[var(--border-hairline)]">
                        {outdatedMcps.map((m) => (
                          <div
                            key={m.name}
                            className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono font-semibold text-[var(--text-primary)]">
                                  {m.name}
                                </span>
                                <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                                  {mcpSourceLabel(m.sourceKind)}
                                </span>
                                {m.engines.map((eng) => (
                                  <span
                                    key={eng}
                                    className="rounded bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] text-sky-700 dark:text-sky-300"
                                  >
                                    {eng}
                                  </span>
                                ))}
                              </div>
                              <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[11px] text-[var(--text-muted)]">
                                {m.packageName && <span>{m.packageName}</span>}
                                <span className="font-semibold text-amber-700 dark:text-amber-300">
                                  {m.currentVersion ?? "-"} → {m.latestVersion ?? "-"}
                                </span>
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              {m.upgradeCommand && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    copyTextToClipboard(m.upgradeCommand!)
                                      .then(() =>
                                        onToast(`已复制升级命令：${m.upgradeCommand}`, "success")
                                      )
                                      .catch((e) => onToast(String(e), "error"))
                                  }
                                  className="inline-flex items-center gap-1 rounded-lg bg-amber-500/15 px-2.5 py-1 text-[11px] font-medium text-amber-700 hover:bg-amber-500/25 dark:text-amber-300"
                                >
                                  <Copy className="h-3 w-3" />
                                  复制升级命令
                                </button>
                              )}
                              {m.releaseUrl && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    api
                                      .openUrlInBrowser(m.releaseUrl!)
                                      .catch((e) => onToast(String(e), "error"))
                                  }
                                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] text-[var(--text-primary)] hover:border-sky-500/50"
                                >
                                  <ExternalLink className="h-3 w-3" />
                                  Release
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  {/* Outdated Claude Plugins */}
                  {outdatedPlugins.length > 0 && (
                    <section className="pm-card overflow-hidden rounded-xl border border-[var(--border-hairline)]">
                      <div className="flex items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--surface-base)] px-4 py-2.5 text-xs">
                        <span className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                          <Package className="h-3.5 w-3.5 text-amber-500" />
                          Claude 插件可更新（{outdatedPlugins.length}）
                        </span>
                        <span className="text-[11px] text-[var(--text-muted)]">
                          调用官方 claude plugin update 安全更新
                        </span>
                      </div>
                      <div className="grid grid-cols-1 divide-y divide-[var(--border-hairline)] md:grid-cols-2 md:divide-y-0">
                        {outdatedPlugins.map((p) => (
                          <div
                            key={p.id}
                            className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-4 py-2.5 text-xs md:odd:border-r"
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate font-mono font-medium text-[var(--text-primary)]">
                                  {p.name}
                                </span>
                                <span className="shrink-0 rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                                  @{p.marketplace}
                                </span>
                              </div>
                              <div className="mt-0.5 font-mono text-[10.5px] text-amber-700 dark:text-amber-300">
                                {p.installedSha ?? "-"} → {p.latestSha ?? "-"}
                              </div>
                            </div>
                            <button
                              type="button"
                              disabled={busyKey !== null || checking}
                              onClick={() => void handleUpdatePlugin(p)}
                              className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-amber-500 px-2.5 py-1 text-[11px] font-medium text-slate-950 hover:bg-amber-400 disabled:opacity-50"
                            >
                              {busyKey === `plugin:${p.id}` ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <ArrowUpCircle className="h-3 w-3" />
                              )}
                              一键更新
                            </button>
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  {/* Outdated CC-Switch Skill Repos */}
                  {outdatedSkillRepos.length > 0 && (
                    <section className="pm-card overflow-hidden rounded-xl border border-[var(--border-hairline)]">
                      <div className="flex items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--surface-base)] px-4 py-2.5 text-xs">
                        <span className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                          <Sparkles className="h-3.5 w-3.5 text-amber-500" />
                          CC-Switch 上游 Skill 仓库有新提交（{outdatedSkillRepos.length} 个仓库）
                        </span>
                        <span className="text-[11px] text-[var(--text-muted)]">
                          只读监测，建议在 CC-Switch 中同步
                        </span>
                      </div>
                      <div className="divide-y divide-[var(--border-hairline)]">
                        {outdatedSkillRepos.map((s) => (
                          <div
                            key={`${s.repo}:${s.branch ?? ""}`}
                            className="flex flex-wrap items-start justify-between gap-3 px-4 py-2.5 text-xs"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono font-medium text-[var(--text-primary)]">
                                  {s.repo}
                                </span>
                                {s.skillNames.map((sk) => (
                                  <span
                                    key={sk}
                                    className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]"
                                  >
                                    {sk}
                                  </span>
                                ))}
                              </div>
                              <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-[var(--text-muted)]">
                                {s.localSyncedAt && (
                                  <span>本地同步 {formatRelativeTime(s.localSyncedAt)}</span>
                                )}
                                {s.latestCommitAt && (
                                  <span className="text-amber-700 dark:text-amber-300">
                                    上游提交 {formatRelativeTime(s.latestCommitAt)} (
                                    {s.latestCommitSha ?? "-"})
                                  </span>
                                )}
                              </div>
                              {s.latestCommitMessage && (
                                <p className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                                  {s.latestCommitMessage}
                                </p>
                              )}
                            </div>
                            <button
                              type="button"
                              onClick={() =>
                                api
                                  .openUrlInBrowser(s.commitsUrl)
                                  .catch((e) => onToast(String(e), "error"))
                              }
                              className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] text-[var(--text-primary)] hover:border-sky-500/50"
                            >
                              <ExternalLink className="h-3 w-3" />
                              查看变更
                            </button>
                          </div>
                        ))}
                      </div>
                    </section>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* TAB 2: Claude Plugins & Marketplaces */}
      {inventory && tab === "plugins" && (
        <div className="space-y-4">
          {inventory.marketplaces.length > 0 && (
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
              {inventory.marketplaces.map((m) => (
                <div
                  key={m.name}
                  className="pm-card flex flex-col justify-between gap-2 rounded-xl border border-[var(--border-hairline)] p-3 text-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate font-mono font-semibold text-[var(--text-primary)]">
                        {m.name}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                        {m.repo ?? "本地市场"}
                        {m.branch ? ` · ${m.branch}` : ""}
                      </div>
                    </div>
                    {m.status === "outdated" ? (
                      <span className="shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                        有新提交
                      </span>
                    ) : m.status === "error" ? (
                      <span className="shrink-0 rounded-full bg-rose-500/15 px-2 py-0.5 text-[10px] text-rose-700 dark:text-rose-300">
                        异常
                      </span>
                    ) : (
                      <span className="shrink-0 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
                        {m.remoteSha ? "最新" : "已就绪"}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-2 font-mono text-[10.5px] text-[var(--text-muted)]">
                    <span>
                      {m.localSha && m.remoteSha && m.status === "outdated"
                        ? `${m.localSha} → ${m.remoteSha}`
                        : `HEAD ${m.localSha ?? "-"}`}
                    </span>
                    <div className="flex items-center gap-1">
                      {m.repoUrl && (
                        <button
                          type="button"
                          onClick={() =>
                            api
                              .openUrlInBrowser(m.repoUrl!)
                              .catch((e) => onToast(String(e), "error"))
                          }
                          title="打开市场仓库"
                          className="rounded p-1 hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                        >
                          <ExternalLink className="h-3 w-3" />
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busyKey !== null || checking}
                        onClick={() => void handleUpdateMarketplace(m.name)}
                        title={`刷新 ${m.name} 市场`}
                        className="rounded px-1.5 py-0.5 text-[10.5px] text-sky-600 hover:bg-sky-500/10 disabled:opacity-50 dark:text-sky-400"
                      >
                        {busyKey === `mkt:${m.name}` ? "刷新中..." : "刷新"}
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="pm-card overflow-hidden rounded-xl border border-[var(--border-hairline)]">
            <div className="divide-y divide-[var(--border-hairline)]">
              {filteredPlugins.length === 0 ? (
                <div className="py-10 text-center text-xs text-[var(--text-muted)]">
                  没有匹配的 Claude 插件
                </div>
              ) : (
                filteredPlugins.map((p) => (
                  <div
                    key={p.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono font-semibold text-[var(--text-primary)]">
                          {p.name}
                        </span>
                        {p.marketplace && (
                          <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                            @{p.marketplace}
                          </span>
                        )}
                        {p.status === "outdated" ? (
                          <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                            可更新
                          </span>
                        ) : p.status === "up_to_date" ? (
                          <span className="rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
                            最新
                          </span>
                        ) : (
                          <span className="rounded-full bg-zinc-500/12 px-2 py-0.5 text-[10px] text-[var(--text-muted)]">
                            待检查
                          </span>
                        )}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-2.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                        {p.installedVersion && <span>v{p.installedVersion}</span>}
                        {p.installedSha && p.latestSha && p.status === "outdated" ? (
                          <span className="text-amber-700 dark:text-amber-300">
                            {p.installedSha} → {p.latestSha}
                          </span>
                        ) : p.installedSha ? (
                          <span>commit {p.installedSha}</span>
                        ) : null}
                        {p.lastUpdated && (
                          <span>上次更新 {formatRelativeTime(p.lastUpdated)}</span>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {p.repoUrl && (
                        <button
                          type="button"
                          onClick={() =>
                            api
                              .openUrlInBrowser(p.repoUrl!)
                              .catch((e) => onToast(String(e), "error"))
                          }
                          title="打开上游仓库"
                          className="rounded-lg border border-[var(--border-hairline)] p-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                        </button>
                      )}
                      {p.status === "outdated" && (
                        <button
                          type="button"
                          disabled={busyKey !== null || checking}
                          onClick={() => void handleUpdatePlugin(p)}
                          className="inline-flex items-center gap-1 rounded-lg bg-amber-500 px-2.5 py-1 text-[11px] font-medium text-slate-950 hover:bg-amber-400 disabled:opacity-50"
                        >
                          {busyKey === `plugin:${p.id}` ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <ArrowUpCircle className="h-3 w-3" />
                          )}
                          一键更新
                        </button>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: Global MCP Matrix */}
      {inventory && tab === "mcps" && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            {(
              [
                { key: "all" as const, label: "全部" },
                { key: "outdated" as const, label: `有新版 (${outdatedMcps.length})` },
                { key: "local_pinned" as const, label: "本地固定版" },
                { key: "remote_dynamic" as const, label: "远程与动态" },
              ] as const
            ).map((f) => (
              <button
                key={f.key}
                type="button"
                onClick={() => setMcpFilter(f.key)}
                className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition ${
                  mcpFilter === f.key
                    ? "bg-sky-600 text-white"
                    : "border border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          <div className="pm-card overflow-x-auto rounded-xl border border-[var(--border-hairline)]">
            <table className="w-full min-w-[680px] text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--border-hairline)] bg-[var(--surface-base)] text-[11px] text-[var(--text-muted)]">
                  <th className="px-4 py-2.5 font-medium">MCP 名称与来源</th>
                  <th className="px-3 py-2.5 text-center font-medium">Claude</th>
                  <th className="px-3 py-2.5 text-center font-medium">AGY</th>
                  <th className="px-3 py-2.5 text-center font-medium">Codex</th>
                  <th className="px-3 py-2.5 font-medium">版本状态</th>
                  <th className="px-4 py-2.5 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-hairline)]">
                {filteredMcps.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-10 text-center text-[var(--text-muted)]">
                      没有匹配的 MCP 服务
                    </td>
                  </tr>
                ) : (
                  filteredMcps.map((m) => {
                    const hasEngine = (eng: string) => m.engines.includes(eng);
                    return (
                      <tr key={m.name} className="hover:bg-[var(--surface-subtle)]/40">
                        <td className="px-4 py-2.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono font-semibold text-[var(--text-primary)]">
                              {m.name}
                            </span>
                            <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                              {mcpSourceLabel(m.sourceKind)}
                            </span>
                          </div>
                          {m.packageName && (
                            <div className="mt-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                              {m.packageName}
                            </div>
                          )}
                        </td>
                        {["Claude", "AGY", "Codex"].map((eng) => (
                          <td key={eng} className="px-3 py-2.5 text-center">
                            {hasEngine(eng) ? (
                              <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                                <Check className="h-3 w-3" />
                              </span>
                            ) : (
                              <span className="text-[var(--text-muted)]/40">—</span>
                            )}
                          </td>
                        ))}
                        <td className="px-3 py-2.5">
                          {m.status === "outdated" ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 font-mono text-[10.5px] font-semibold text-amber-700 dark:text-amber-300">
                              {m.currentVersion ?? "-"} → {m.latestVersion ?? "-"}
                            </span>
                          ) : m.status === "remote_managed" ? (
                            <span className="inline-flex items-center gap-1 text-[11px] text-sky-600 dark:text-sky-400">
                              <Cloud className="h-3 w-3" />
                              远程托管
                            </span>
                          ) : m.status === "dynamic" ? (
                            <span className="text-[11px] text-violet-600 dark:text-violet-400">
                              按需动态拉取
                            </span>
                          ) : m.status === "manual" ? (
                            <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
                              <Wrench className="h-3 w-3" />
                              手工维护
                            </span>
                          ) : m.status === "error" ? (
                            <span className="text-[11px] text-rose-600 dark:text-rose-400">
                              {m.detail ?? "查询失败"}
                            </span>
                          ) : (
                            <span className="font-mono text-[11px] text-emerald-700 dark:text-emerald-300">
                              {m.currentVersion ? `${m.currentVersion}（最新）` : "已就绪"}
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            {m.upgradeCommand && (
                              <button
                                type="button"
                                onClick={() =>
                                  copyTextToClipboard(m.upgradeCommand!)
                                    .then(() =>
                                      onToast(`已复制升级命令：${m.upgradeCommand}`, "success")
                                    )
                                    .catch((e) => onToast(String(e), "error"))
                                }
                                title={m.upgradeCommand}
                                className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium ${
                                  m.status === "outdated"
                                    ? "bg-amber-500/15 text-amber-700 hover:bg-amber-500/25 dark:text-amber-300"
                                    : "border border-[var(--border-hairline)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                                }`}
                              >
                                <Copy className="h-3 w-3" />
                                复制命令
                              </button>
                            )}
                            {m.releaseUrl && m.sourceKind !== "remote" && (
                              <button
                                type="button"
                                onClick={() =>
                                  api
                                    .openUrlInBrowser(m.releaseUrl!)
                                    .catch((e) => onToast(String(e), "error"))
                                }
                                title="打开上游页面"
                                className="rounded-lg border border-[var(--border-hairline)] p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                              >
                                <ExternalLink className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 4: Global Skills Inventory & Upstream Repos */}
      {inventory && tab === "skills" && (
        <div className="space-y-4">
          {/* Engine coverage + Filter strip */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-4 py-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-[var(--text-primary)]">CC-Switch 托管分布：</span>
              {Object.entries(inventory.engineSkillCounts).map(([eng, cnt]) => (
                <span
                  key={eng}
                  className="rounded-md bg-[var(--surface-subtle)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]"
                >
                  {eng} {cnt}
                </span>
              ))}
              <span className="text-[11px] text-[var(--text-muted)]">
                （只读展示，同步请前往 CC-Switch）
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1">
              {(
                [
                  { key: "all" as const, label: `全部 (${inventory.totalSkills})` },
                  { key: "upstream" as const, label: `GitHub 上游 (${inventory.repoBackedSkillsCount})` },
                  { key: "local" as const, label: `本地/自研 (${inventory.localOnlySkillsCount})` },
                  ...(outdatedSkillRepos.length > 0
                    ? [{ key: "outdated" as const, label: "上游有更新" }]
                    : []),
                ] as const
              ).map((f) => (
                <button
                  key={f.key}
                  type="button"
                  onClick={() => setSkillFilter(f.key)}
                  className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium transition ${
                    skillFilter === f.key
                      ? "bg-violet-600 text-white"
                      : "border border-[var(--border-hairline)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          {/* Upstream GitHub Repo Status (when checked) */}
          {filteredSkillRepos.length > 0 && skillFilter !== "local" && (
            <section className="pm-card overflow-hidden rounded-xl border border-[var(--border-hairline)]">
              <div className="border-b border-[var(--border-hairline)] bg-[var(--surface-base)] px-4 py-2 text-xs font-semibold text-[var(--text-primary)]">
                GitHub 上游 Skill 仓库状态（{filteredSkillRepos.length}）
              </div>
              <div className="divide-y divide-[var(--border-hairline)]">
                {filteredSkillRepos.map((r: SkillRepoUpdateItem) => (
                  <div
                    key={`${r.repo}:${r.branch ?? ""}`}
                    className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono font-medium text-[var(--text-primary)]">
                          {r.repo}
                        </span>
                        {r.status === "outdated" ? (
                          <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                            有新提交
                          </span>
                        ) : r.status === "up_to_date" ? (
                          <span className="rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
                            最新
                          </span>
                        ) : (
                          <span className="rounded-full bg-zinc-500/12 px-2 py-0.5 text-[10px] text-[var(--text-muted)]">
                            待确认
                          </span>
                        )}
                        {r.skillNames.map((n) => (
                          <span
                            key={n}
                            className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]"
                          >
                            {n}
                          </span>
                        ))}
                      </div>
                      {r.latestCommitMessage && (
                        <div className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                          {r.latestCommitSha ? `[${r.latestCommitSha}] ` : ""}
                          {r.latestCommitMessage}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        api
                          .openUrlInBrowser(r.commitsUrl)
                          .catch((e) => onToast(String(e), "error"))
                      }
                      className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-[11px] text-[var(--text-primary)] hover:border-sky-500/50"
                    >
                      <ExternalLink className="h-3 w-3" />
                      查看变更
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* All Global Skills List */}
          <section className="pm-card overflow-hidden rounded-xl border border-[var(--border-hairline)]">
            <div className="border-b border-[var(--border-hairline)] bg-[var(--surface-base)] px-4 py-2 text-xs font-semibold text-[var(--text-primary)]">
              本机全部全局 Skills 清单（{filteredSkills.length}）
            </div>
            <div className="grid grid-cols-1 divide-y divide-[var(--border-hairline)] md:grid-cols-2 md:divide-y-0">
              {filteredSkills.length === 0 ? (
                <div className="col-span-2 py-10 text-center text-xs text-[var(--text-muted)]">
                  没有匹配的全局 Skills
                </div>
              ) : (
                filteredSkills.map((s) => {
                  const isOutdated = Boolean(
                    s.repo && outdatedRepoSet.has(s.repo.toLowerCase())
                  );
                  return (
                    <div
                      key={`${s.directory}:${s.name}`}
                      className="flex flex-col justify-between gap-1.5 border-b border-[var(--border-hairline)] px-4 py-2.5 text-xs md:odd:border-r"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono font-medium text-[var(--text-primary)]">
                              {s.name}
                            </span>
                            {isOutdated && (
                              <span className="rounded-full bg-amber-500/15 px-1.5 py-0.2 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                                上游有更新
                              </span>
                            )}
                          </div>
                          {s.description && (
                            <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--text-muted)]">
                              {s.description}
                            </p>
                          )}
                        </div>
                        <span className="shrink-0 rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                          {s.repo ?? "本地/自研"}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1">
                        {s.enabledEngines.map((eng) => (
                          <span
                            key={eng}
                            className="rounded bg-violet-500/10 px-1.5 py-0.2 font-mono text-[9.5px] text-violet-700 dark:text-violet-300"
                          >
                            {eng}
                          </span>
                        ))}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
