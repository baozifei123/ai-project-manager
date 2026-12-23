import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  CopyPlus,
  Download,
  ExternalLink,
  FolderOpen,
  FolderPlus,
  Link2,
  Package,
  Plus,
  Power,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Store,
  Trash2,
  Webhook,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api, copyTextToClipboard } from "../../api";
import {
  getCachedAgyMarketplacePlugins,
  setCachedAgyMarketplacePlugins,
} from "../../lib/aiConfigCache";
import { formatEstTokens } from "../../lib/aiConfigUtils";
import type {
  AgyMarketplacePluginItem,
  AgyPluginItem,
  ProjectAgyProfile,
} from "../../types";
import type { ConfirmState } from "../ConfirmModal";
import { ContextMenu, useContextMenu, type ContextMenuEntry } from "../ContextMenu";

function formatBytesCompact(n: number): string {
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KB`;
}

// ============================================================================
// Tab 3: Plugins Pane (CLI + .agents/plugins + config.json overrides)
// ============================================================================

export function AgyPluginsPane({
  profile,
  busy,
  onBusyChange,
  onReload,
  onConfirm,
  onToast,
}: {
  profile: ProjectAgyProfile;
  busy: boolean;
  onBusyChange: (b: boolean) => void;
  onReload: (silent?: boolean) => Promise<void>;
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [subView, setSubView] = useState<"installed" | "market">("installed");
  const pluginCtxMenu = useContextMenu<AgyPluginItem>();
  const [pluginInstallTarget, setPluginInstallTarget] = useState("");
  const [catalog, setCatalog] = useState<AgyMarketplacePluginItem[]>(
    () => getCachedAgyMarketplacePlugins() ?? []
  );
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const [marketSearch, setMarketSearch] = useState("");
  const [marketFilter, setMarketFilter] = useState("all");
  const [onlyUninstalled, setOnlyUninstalled] = useState(true);
  const [installingId, setInstallingId] = useState<string | null>(null);

  const loadCatalog = async (silent = false) => {
    if (!silent) setLoadingCatalog(true);
    try {
      const items = await api.listAgyMarketplacePlugins();
      setCatalog(items);
      setCachedAgyMarketplacePlugins(items);
    } catch (err) {
      if (!silent) onToast(`加载本地插件市场目录失败: ${String(err)}`, "error");
    } finally {
      setLoadingCatalog(false);
    }
  };

  useEffect(() => {
    loadCatalog(Boolean(getCachedAgyMarketplacePlugins()));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const marketplaces = useMemo(() => {
    const counts = new Map<string, number>();
    for (const it of catalog) {
      counts.set(it.marketplace, (counts.get(it.marketplace) ?? 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
  }, [catalog]);

  const filteredMarket = useMemo(() => {
    const q = marketSearch.trim().toLowerCase();
    return catalog.filter((it) => {
      if (onlyUninstalled && it.installedInAgy) return false;
      if (marketFilter !== "all" && it.marketplace !== marketFilter) return false;
      if (!q) return true;
      return (
        it.name.toLowerCase().includes(q) ||
        it.id.toLowerCase().includes(q) ||
        it.description.toLowerCase().includes(q) ||
        (it.author ?? "").toLowerCase().includes(q)
      );
    });
  }, [catalog, onlyUninstalled, marketFilter, marketSearch]);

  const handleTogglePlugin = async (name: string, scope: string, nextEnabled: boolean) => {
    onBusyChange(true);
    try {
      if (scope === "project") {
        const msg = await api.toggleAgyPluginConfig(name, nextEnabled);
        onToast(msg, "success");
      } else {
        try {
          const out = await api.runAgyPluginAction(nextEnabled ? "enable" : "disable", name);
          onToast(out, "success");
        } catch {
          const msg = await api.toggleAgyPluginConfig(name, nextEnabled);
          onToast(msg, "success");
        }
      }
      await onReload(true);
    } catch (err) {
      onToast(`切换插件失败: ${String(err)}`, "error");
    } finally {
      onBusyChange(false);
    }
  };

  const handleInstallMarketPlugin = async (item: AgyMarketplacePluginItem) => {
    setInstallingId(item.id);
    try {
      const out = await api.installAgyMarketplacePlugin(item.marketplace, item.name);
      onToast(out || `已将插件 ${item.name} 安装到 Antigravity`, "success");
      await Promise.all([onReload(true), loadCatalog(true)]);
    } catch (err) {
      onToast(`安装插件失败: ${String(err)}`, "error");
    } finally {
      setInstallingId(null);
    }
  };

  return (
    <div className="space-y-4">
      {/* Sub-view Switcher: Installed vs Marketplace */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setSubView("installed")}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 font-medium transition ${
              subView === "installed"
                ? "bg-[var(--accent-solid)] text-white shadow-xs"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Package className="h-3.5 w-3.5" />
            已安装 ({profile.plugins.length})
          </button>
          <button
            type="button"
            onClick={() => setSubView("market")}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 font-medium transition ${
              subView === "market"
                ? "bg-[var(--accent-solid)] text-white shadow-xs"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Store className="h-3.5 w-3.5" />
            插件市场浏览 ({catalog.length})
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          {subView === "market" && (
            <button
              type="button"
              disabled={busy || loadingCatalog}
              onClick={async () => {
                onBusyChange(true);
                try {
                  const msg = await api.updatePluginMarketplaces();
                  onToast(msg, "success");
                  await loadCatalog(false);
                } catch (err) {
                  onToast(`刷新市场失败: ${String(err)}`, "error");
                } finally {
                  onBusyChange(false);
                }
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingCatalog ? "animate-spin" : ""}`} />
              更新本地市场镜像
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              onBusyChange(true);
              try {
                const out = await api.runAgyPluginAction("import_claude");
                onToast(out, "success");
                await onReload(true);
              } catch (err) {
                onToast(`导入失败: ${String(err)}`, "error");
              } finally {
                onBusyChange(false);
              }
            }}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1.5 text-xs font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
          >
            <CopyPlus className="h-3.5 w-3.5" />
            从 Claude 一键导入插件
          </button>
        </div>
      </div>

      {subView === "market" ? (
        <div className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[200px] flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                value={marketSearch}
                onChange={(e) => setMarketSearch(e.target.value)}
                placeholder="搜索已同步的 5 个插件市场（官方 + 社区插件，由 agy plugin install 原生导入转换）..."
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1.5 pr-3 pl-8 text-xs"
              />
            </div>
            <select
              value={marketFilter}
              onChange={(e) => setMarketFilter(e.target.value)}
              className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-mono text-xs"
            >
              <option value="all">全部市场 ({catalog.length})</option>
              {marketplaces.map(([mp, cnt]) => (
                <option key={mp} value={mp}>
                  @{mp} ({cnt})
                </option>
              ))}
            </select>
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={onlyUninstalled}
                onChange={(e) => setOnlyUninstalled(e.target.checked)}
                className="rounded accent-[var(--accent-solid)]"
              />
              仅看未装
            </label>
          </div>

          {loadingCatalog && catalog.length === 0 ? (
            <p className="py-8 text-center text-xs text-[var(--text-muted)]">
              正在读取本机插件市场目录...
            </p>
          ) : filteredMarket.length === 0 ? (
            <p className="py-8 text-center text-xs text-[var(--text-muted)]">
              暂无匹配的插件市场条目。
            </p>
          ) : (
            <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)]">
              {filteredMarket.slice(0, 100).map((item) => {
                const isInstalling = installingId === item.id;
                return (
                  <div
                    key={item.id}
                    className="flex items-start justify-between gap-3 px-3.5 py-2.5 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono font-semibold text-[var(--text-primary)]">
                          {item.name}
                        </span>
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">
                          @{item.marketplace}
                        </span>
                        {item.isOfficial && (
                          <span className="inline-flex items-center gap-0.5 rounded bg-emerald-500/12 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
                            <ShieldCheck className="h-2.5 w-2.5" />
                            官方
                          </span>
                        )}
                        {item.localInstallSupported && (
                          <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] text-[var(--accent)]">
                            本地直装
                          </span>
                        )}
                        {item.skillsCount > 0 && (
                          <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                            {item.skillsCount} Skills
                          </span>
                        )}
                        {item.commandsCount > 0 && (
                          <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                            {item.commandsCount} Cmds
                          </span>
                        )}
                        {item.alwaysOnTokens != null && (
                          <span className="font-mono text-[10px] text-[var(--text-muted)]">
                            ~{formatEstTokens(item.alwaysOnTokens)}
                          </span>
                        )}
                      </div>
                      {item.description && (
                        <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--text-muted)]">
                          {item.description}
                        </p>
                      )}
                    </div>
                    <div className="shrink-0">
                      {item.installedInAgy ? (
                        <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/12 px-2.5 py-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                          <CheckCircle2 className="h-3 w-3" />
                          已安装
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={installingId !== null}
                          onClick={() => handleInstallMarketPlugin(item)}
                          className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-45"
                        >
                          <Download className="h-3 w-3" />
                          {isInstalling ? "安装中..." : "安装到 AGY"}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={pluginInstallTarget}
              onChange={(e) => setPluginInstallTarget(e.target.value)}
              placeholder="手动输入本地插件目录路径或 plugin@marketplace（通过 agy plugin install）"
              className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 font-mono text-xs"
            />
            <button
              type="button"
              disabled={busy || !pluginInstallTarget.trim()}
              onClick={async () => {
                onBusyChange(true);
                try {
                  const out = await api.runAgyPluginAction("install", pluginInstallTarget.trim());
                  setPluginInstallTarget("");
                  onToast(out, "success");
                  await onReload(true);
                } catch (err) {
                  onToast(`安装失败: ${String(err)}`, "error");
                } finally {
                  onBusyChange(false);
                }
              }}
              className="rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-40"
            >
              手动安装
            </button>
          </div>

          {profile.plugins.length === 0 ? (
            <p className="py-6 text-center text-xs text-[var(--text-muted)]">
              未检测到已安装的全局或项目级 Antigravity 插件。可切换到上方「插件市场浏览」直接安装，或点击「从 Claude 一键导入插件」。
            </p>
          ) : (
            <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)]">
              {profile.plugins.map((pl) => (
                <div
                  key={`${pl.scope}-${pl.name}`}
                  onContextMenu={(e) => pluginCtxMenu.open(e, pl)}
                  className={`flex items-start justify-between gap-3 px-3.5 py-2.5 text-xs ${
                    pl.enabled ? "" : "opacity-65"
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Package className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                      <span className="font-mono font-semibold text-[var(--text-primary)]">
                        {pl.name}
                      </span>
                      {pl.version && (
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">
                          v{pl.version}
                        </span>
                      )}
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                          pl.scope === "project"
                            ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                            : "bg-[var(--surface-subtle)] text-[var(--text-muted)]"
                        }`}
                      >
                        {pl.scope === "project" ? "项目 .agents/plugins" : "全局插件"}
                      </span>
                      {pl.isManagedMcpBundle && (
                        <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent)]">
                          项目 MCP 承载包
                        </span>
                      )}
                      {pl.hasMcp && (
                        <span className="rounded bg-emerald-500/12 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700 dark:text-emerald-300">
                          MCP
                        </span>
                      )}
                      {pl.hasHooks && (
                        <span className="rounded bg-amber-500/12 px-1.5 py-0.5 font-mono text-[10px] text-amber-700 dark:text-amber-300">
                          Hooks
                        </span>
                      )}
                      {pl.skillsCount > 0 && (
                        <span className="rounded bg-violet-500/12 px-1.5 py-0.5 font-mono text-[10px] text-violet-700 dark:text-violet-300">
                          {pl.skillsCount} Skills
                        </span>
                      )}
                      {pl.hasRules && (
                        <span className="rounded bg-cyan-500/12 px-1.5 py-0.5 font-mono text-[10px] text-cyan-700 dark:text-cyan-300">
                          Rules
                        </span>
                      )}
                      {!pl.enabled && (
                        <span className="rounded bg-zinc-500/15 px-1.5 py-0.5 text-[10px] text-zinc-500">
                          已禁用
                        </span>
                      )}
                    </div>
                    {pl.description && (
                      <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                        {pl.description}
                      </p>
                    )}
                    {pl.path && (
                      <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--text-muted)]">
                        {pl.path}
                      </div>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleTogglePlugin(pl.name, pl.scope, !pl.enabled)}
                      className={`rounded-md border px-2.5 py-1 text-[11px] font-medium ${
                        pl.enabled
                          ? "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                          : "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                      }`}
                    >
                      {pl.enabled ? "禁用" : "启用"}
                    </button>
                    {pl.scope !== "project" && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          onConfirm({
                            title: `卸载 Antigravity 插件「${pl.name}」`,
                            description: `将执行 agy plugin uninstall ${pl.name}。`,
                            confirmLabel: "卸载",
                            danger: true,
                            onConfirm: async () => {
                              const out = await api.runAgyPluginAction("uninstall", pl.name);
                              onToast(out, "success");
                              await onReload(true);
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
              ))}
            </div>
          )}
        </div>
      )}

      {pluginCtxMenu.state && (() => {
        const pl = pluginCtxMenu.state.data;
        const menuItems: ContextMenuEntry[] = [
          {
            type: "header",
            label: pl.name,
            badge: pl.enabled ? "已启用" : "已禁用",
          },
          { type: "separator" },
          {
            type: "item",
            id: "agy-pl-toggle",
            label: pl.enabled ? "禁用插件" : "启用插件",
            icon: <Power className="h-3.5 w-3.5" />,
            tone: pl.enabled ? "warning" : "indigo",
            onSelect: () => void handleTogglePlugin(pl.name, pl.scope, !pl.enabled),
          },
          ...(pl.path
            ? [
                {
                  type: "item" as const,
                  id: "agy-pl-open-dir",
                  label: "在资源管理器打开插件目录",
                  icon: <FolderOpen className="h-3.5 w-3.5" />,
                  onSelect: () => {
                    api
                      .openInExplorer(pl.path!)
                      .catch((err) => onToast(`打开目录失败: ${String(err)}`, "error"));
                  },
                },
              ]
            : []),
          {
            type: "item",
            id: "agy-pl-copy",
            label: "复制插件名称",
            icon: <Copy className="h-3.5 w-3.5" />,
            onSelect: () => {
              copyTextToClipboard(pl.name)
                .then(() => onToast(`已复制「${pl.name}」`, "success"))
                .catch((err) => onToast(String(err), "error"));
            },
          },
          ...(pl.scope !== "project"
            ? [
                { type: "separator" as const },
                {
                  type: "item" as const,
                  id: "agy-pl-uninstall",
                  label: "卸载插件...",
                  icon: <Trash2 className="h-3.5 w-3.5" />,
                  tone: "danger" as const,
                  onSelect: () =>
                    onConfirm({
                      title: `卸载 Antigravity 插件「${pl.name}」`,
                      description: `将执行 agy plugin uninstall ${pl.name}。`,
                      confirmLabel: "卸载",
                      danger: true,
                      onConfirm: async () => {
                        const out = await api.runAgyPluginAction("uninstall", pl.name);
                        onToast(out, "success");
                        await onReload(true);
                      },
                    }),
                },
              ]
            : []),
        ];
        return (
          <ContextMenu
            x={pluginCtxMenu.state.x}
            y={pluginCtxMenu.state.y}
            items={menuItems}
            onClose={pluginCtxMenu.close}
          />
        );
      })()}
    </div>
  );
}

// ============================================================================
// Tab 4: Behavior, Trust & Lifecycle Hooks (`hooks.json` & `config.json`)
// ============================================================================

export function AgyBehaviorHooksPane({
  projectPath,
  profile,
  busy,
  onBusyChange,
  onReload,
  onConfirm,
  onToast,
}: {
  projectPath: string;
  profile: ProjectAgyProfile;
  busy: boolean;
  onBusyChange: (b: boolean) => void;
  onReload: () => Promise<void>;
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [hookScope, setHookScope] = useState<"project" | "global">("project");
  const [hookName, setHookName] = useState("");
  const [hookTemplate, setHookTemplate] = useState<
    "post_edit_lint" | "pre_cmd_guard" | "session_context" | "stop_check"
  >("post_edit_lint");

  const handleTrustNow = async () => {
    onBusyChange(true);
    try {
      const rep = await api.trustAgyDirectories([projectPath]);
      onToast(`已将当前项目加入 Antigravity 信任列表（更新 ${rep.updatedPaths} 条）`, "success");
      await onReload();
    } catch (err) {
      onToast(`添加信任失败: ${String(err)}`, "error");
    } finally {
      onBusyChange(false);
    }
  };

  const handleCreateHook = async () => {
    const clean = hookName.trim();
    if (!clean) {
      onToast("请先输入 Hook 名称（如 lint-check）", "info");
      return;
    }
    onBusyChange(true);
    try {
      const p = await api.createAgyHookTemplate(projectPath, hookScope, clean, hookTemplate);
      setHookName("");
      onToast(`已创建 Hook 模板：${clean}（位于 ${p}）`, "success");
      await onReload();
    } catch (err) {
      onToast(`创建 Hook 失败: ${String(err)}`, "error");
    } finally {
      onBusyChange(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Workspace Trust & Runtime Defaults */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2">
              {profile.behavior.isTrustedWorkspace ? (
                <ShieldCheck className="h-4 w-4 text-emerald-500" />
              ) : (
                <ShieldAlert className="h-4 w-4 text-amber-500" />
              )}
              <div>
                <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                  工作区信任状态（trustedWorkspaces）
                </h3>
                <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  {profile.behavior.isTrustedWorkspace
                    ? "当前项目已被 Antigravity 信任，可直接执行命令与工具。"
                    : "当前项目尚未加入 ~/.gemini/antigravity-cli/settings.json 信任列表。"}
                </p>
              </div>
            </div>
            {!profile.behavior.isTrustedWorkspace && (
              <button
                type="button"
                disabled={busy}
                onClick={handleTrustNow}
                className="shrink-0 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-700"
              >
                立即信任
              </button>
            )}
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-[var(--border-hairline)] pt-2.5 text-[11px] text-[var(--text-muted)]">
            <span>
              默认模式：<strong className="font-mono text-[var(--text-primary)]">{profile.behavior.defaultMode || "auto"}</strong>
            </span>
            <span>·</span>
            <span>
              模型：<strong className="font-mono text-[var(--text-primary)]">{profile.behavior.defaultModel || "跟随 AGY 默认"}</strong>
            </span>
            {profile.behavior.defaultEffort && (
              <>
                <span>·</span>
                <span>
                  Effort：<strong className="font-mono text-[var(--text-primary)]">{profile.behavior.defaultEffort}</strong>
                </span>
              </>
            )}
          </div>
        </div>

        <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-[var(--text-primary)]">
              全局权限放行规则（config.json · {profile.behavior.globalPermissionAllows.length}）
            </h3>
            <button
              type="button"
              onClick={() =>
                api
                  .openInEditor(profile.behavior.configJsonPath)
                  .catch((e) => onToast(`打开失败: ${String(e)}`, "error"))
              }
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              <ExternalLink className="h-3 w-3" />
              打开 config.json
            </button>
          </div>
          {profile.behavior.globalPermissionAllows.length === 0 ? (
            <p className="mt-2 text-[11px] text-[var(--text-muted)]">
              ~/.gemini/config/config.json 中暂无 globalPermissionGrants.allow 规则。
            </p>
          ) : (
            <div className="mt-2 max-h-24 space-y-1 overflow-y-auto">
              {profile.behavior.globalPermissionAllows.map((rule) => (
                <div
                  key={rule}
                  className="truncate rounded bg-[var(--surface-base)] px-2 py-1 font-mono text-[10.5px] text-[var(--text-secondary)]"
                  title={rule}
                >
                  {rule}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Lifecycle Hooks (`hooks.json`) */}
      <div className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Webhook className="h-3.5 w-3.5 text-[var(--accent)]" />
            <h3 className="text-xs font-semibold text-[var(--text-primary)]">
              生命周期 Hooks（.agents/hooks.json & ~/.gemini/config/hooks.json · {profile.hooks.length}）
            </h3>
          </div>
          <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setHookScope("project")}
              className={`rounded-md px-2 py-0.5 font-medium ${
                hookScope === "project"
                  ? "bg-[var(--accent-solid)] text-white"
                  : "text-[var(--text-secondary)]"
              }`}
            >
              项目
            </button>
            <button
              type="button"
              onClick={() => setHookScope("global")}
              className={`rounded-md px-2 py-0.5 font-medium ${
                hookScope === "global"
                  ? "bg-[var(--accent-solid)] text-white"
                  : "text-[var(--text-secondary)]"
              }`}
            >
              全局
            </button>
          </div>
        </div>

        {/* Create hook template bar */}
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/60 p-2.5">
          <input
            type="text"
            value={hookName}
            onChange={(e) => setHookName(e.target.value)}
            placeholder="新 Hook 名（如 lint-checker）"
            className="w-44 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 font-mono text-xs"
          />
          <select
            value={hookTemplate}
            onChange={(e) => setHookTemplate(e.target.value as typeof hookTemplate)}
            className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs"
          >
            <option value="post_edit_lint">PostToolUse · 编辑后检查 (edit_file|write_file)</option>
            <option value="pre_cmd_guard">PreToolUse · 命令安全闸门 (run_command)</option>
            <option value="session_context">SessionStart · 会话启动注入上下文</option>
            <option value="stop_check">Stop · 回合结束校验</option>
          </select>
          <button
            type="button"
            disabled={busy || !hookName.trim()}
            onClick={handleCreateHook}
            className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-45"
          >
            <Plus className="h-3.5 w-3.5" />
            按模板新建 Hook
          </button>
        </div>

        {profile.hooks.length === 0 ? (
          <p className="py-4 text-center text-xs text-[var(--text-muted)]">
            未检测到项目或全局 hooks.json 配置。可在上方按模板快速创建一个 Hook 骨架，再用编辑器完善脚本。
          </p>
        ) : (
          <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)]">
            {profile.hooks.map((h) => (
              <div
                key={`${h.scope}-${h.name}`}
                className={`flex items-start justify-between gap-3 px-3.5 py-2.5 text-xs ${
                  h.enabled ? "" : "opacity-60"
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`h-2 w-2 rounded-full ${
                        h.enabled ? "bg-emerald-500" : "bg-zinc-400"
                      }`}
                    />
                    <span className="font-mono font-semibold text-[var(--text-primary)]">
                      {h.name}
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                        h.scope === "project"
                          ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                          : "bg-[var(--accent-soft)] text-[var(--accent)]"
                      }`}
                    >
                      {h.scope === "project" ? "项目" : "全局"}
                    </span>
                    {h.events.map((ev) => (
                      <span
                        key={ev}
                        className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]"
                      >
                        {ev}
                      </span>
                    ))}
                    <span className="text-[10px] text-[var(--text-muted)]">
                      {h.handlerCount} 个处理器
                    </span>
                  </div>
                  <div className="mt-1 truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                    {h.summary}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      api
                        .openInEditor(h.filePath)
                        .catch((e) => onToast(`打开失败: ${String(e)}`, "error"))
                    }
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    <ExternalLink className="h-3 w-3" />
                    编辑
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      onBusyChange(true);
                      try {
                        await api.toggleAgyHook(
                          projectPath,
                          h.scope === "project" ? "project" : "global",
                          h.name,
                          !h.enabled
                        );
                        await onReload();
                        onToast(`${h.enabled ? "已禁用" : "已启用"} Hook「${h.name}」`, "success");
                      } catch (err) {
                        onToast(`切换失败: ${String(err)}`, "error");
                      } finally {
                        onBusyChange(false);
                      }
                    }}
                    className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                  >
                    {h.enabled ? "禁用" : "启用"}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      onConfirm({
                        title: `删除 Hook「${h.name}」`,
                        description: `确认从 ${h.filePath} 移除该 Hook 配置（自动备份 .ai-pm.bak）？`,
                        confirmLabel: "移除",
                        danger: true,
                        onConfirm: async () => {
                          await api.removeAgyHook(
                            projectPath,
                            h.scope === "project" ? "project" : "global",
                            h.name
                          );
                          await onReload();
                          onToast(`已移除 Hook「${h.name}」`, "success");
                        },
                      })
                    }
                    className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// Tab 5: Instructions & Rules (`GEMINI.md`, `AGENTS.md`, `.agents/rules/`)
// ============================================================================

export function AgyInstructionsPane({
  projectPath,
  profile,
  busy,
  onBusyChange,
  onReload,
  onPreviewDoc,
  onConfirm,
  onToast,
}: {
  projectPath: string;
  profile: ProjectAgyProfile;
  busy: boolean;
  onBusyChange: (b: boolean) => void;
  onReload: () => Promise<void>;
  onPreviewDoc: (title: string, fullPath: string) => void;
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [newRuleName, setNewRuleName] = useState("");
  const rulesPct = Math.min(
    100,
    Math.round((profile.contextBudget.rulesTokens / Math.max(1, profile.contextBudget.rulesBudgetLimit)) * 100)
  );
  const rulesOverBudget = profile.contextBudget.rulesTokens > profile.contextBudget.rulesBudgetLimit;

  const handleCreateRule = async (
    target: "gemini_md" | "gemini_md_link_claude" | "agents_md" | "rule"
  ) => {
    if (target === "rule" && !newRuleName.trim()) {
      onToast("请先输入规则文件名（如 rust-style）", "info");
      return;
    }
    onBusyChange(true);
    try {
      const created = await api.createAgyRuleFile(
        projectPath,
        target,
        target === "rule" ? newRuleName.trim() : null
      );
      if (target === "rule") setNewRuleName("");
      onToast(`已创建：${created}`, "success");
      await onReload();
    } catch (err) {
      onToast(`创建失败: ${String(err)}`, "error");
    } finally {
      onBusyChange(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Rules budget meter (20K official defaultRulesBudget + 24KB per-file cap) */}
      <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-semibold text-[var(--text-primary)]">
            规则常驻预算（AGY 官方上限 20K Token · 单文件上限 24 KB）
          </span>
          <span
            className={`font-mono text-[11px] font-semibold ${
              rulesOverBudget
                ? "text-rose-600 dark:text-rose-400"
                : "text-emerald-600 dark:text-emerald-400"
            }`}
          >
            ~{formatEstTokens(profile.contextBudget.rulesTokens)} / 20K ({rulesPct}%)
          </span>
        </div>
        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-subtle)]">
          <div
            className={`h-full rounded-full transition-all ${
              rulesOverBudget
                ? "bg-rose-500"
                : rulesPct > 75
                ? "bg-amber-500"
                : "bg-[var(--accent-solid)]"
            }`}
            style={{ width: `${rulesPct}%` }}
          />
        </div>
        {rulesOverBudget && (
          <p className="mt-1.5 text-[11px] text-rose-600 dark:text-rose-400">
            总规则量超过 20K Token 时，Antigravity 会把超出部分降级为路径指针按需读取。
          </p>
        )}
      </div>

      {/* Creators & Rules List */}
      <div className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
        <div className="flex flex-wrap items-center gap-2">
          {!profile.hasGeminiMd && profile.hasClaudeMd && (
            <button
              type="button"
              disabled={busy}
              onClick={() => handleCreateRule("gemini_md_link_claude")}
              title="生成包含 @[CLAUDE.md](./CLAUDE.md) 引用的 GEMINI.md，与 Claude 共享同一份规范，零重复维护"
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)]"
            >
              <Link2 className="h-3.5 w-3.5" />
              新建引用 CLAUDE.md 的 GEMINI.md（推荐）
            </button>
          )}
          {!profile.hasGeminiMd && (
            <button
              type="button"
              disabled={busy}
              onClick={() => handleCreateRule("gemini_md")}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-1.5 text-xs font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
            >
              <Plus className="h-3.5 w-3.5" />
              新建独立 GEMINI.md
            </button>
          )}
          {!profile.hasAgentsMd && (
            <button
              type="button"
              disabled={busy}
              onClick={() => handleCreateRule("agents_md")}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
            >
              <Plus className="h-3.5 w-3.5" />
              新建跨引擎 AGENTS.md
            </button>
          )}
          <div className="ml-auto flex items-center gap-1.5">
            <input
              type="text"
              value={newRuleName}
              onChange={(e) => setNewRuleName(e.target.value)}
              placeholder="新规则名 (如 rust-style)"
              className="w-44 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => handleCreateRule("rule")}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
            >
              <FolderPlus className="h-3.5 w-3.5 text-[var(--accent)]" />
              创建 .agents/rules/
            </button>
          </div>
        </div>

        {profile.rules.length === 0 ? (
          <p className="py-6 text-center text-xs text-[var(--text-muted)]">
            尚未发现 GEMINI.md、AGENTS.md 或 .agents/rules/ 规则文件。
            {profile.hasClaudeMd && " 检测到项目已有 CLAUDE.md，可直接点击上方「新建引用 CLAUDE.md 的 GEMINI.md」复用！"}
          </p>
        ) : (
          <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)]">
            {profile.rules.map((r) => (
              <div
                key={r.fullPath}
                className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                    <span className="font-mono font-semibold text-[var(--text-primary)]">
                      {r.relPath}
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                        r.scope === "global_rule"
                          ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                          : "bg-[var(--accent-soft)] text-[var(--accent)]"
                      }`}
                    >
                      {r.scope === "global_rule" ? "全局" : "项目"}
                    </span>
                    <span className="font-mono text-[10px] text-[var(--text-muted)]">
                      {formatBytesCompact(r.sizeBytes)} · ~{formatEstTokens(r.estimatedTokens)}
                    </span>
                    {r.exceedsPerFileCap && (
                      <span
                        title="Antigravity 单条规则文件超过 24,000 字节会被截断，建议拆分为多条规则或按需引用的 Skill"
                        className="inline-flex items-center gap-0.5 rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-medium text-rose-600 dark:text-rose-300"
                      >
                        <AlertTriangle className="h-2.5 w-2.5" />
                        超出 24KB 上限
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onPreviewDoc(r.relPath, r.fullPath)}
                    className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    预览
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      api
                        .openInEditor(r.fullPath)
                        .catch((e) => onToast(`打开编辑器失败: ${String(e)}`, "error"))
                    }
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    <ExternalLink className="h-3 w-3" />
                    编辑
                  </button>
                  {r.scope !== "global_rule" && (
                    <button
                      type="button"
                      onClick={() =>
                        onConfirm({
                          title: `删除规则文件「${r.relPath}」`,
                          description: `确认删除项目中的 ${r.relPath}？`,
                          confirmLabel: "删除",
                          danger: true,
                          onConfirm: async () => {
                            await api.removeAgyRuleFile(projectPath, r.fullPath);
                            await onReload();
                            onToast(`已删除 ${r.relPath}`, "success");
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
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
