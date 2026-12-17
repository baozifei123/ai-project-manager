import {
  CheckCircle2,
  ChevronRight,
  Copy,
  Download,
  Eye,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api, copyTextToClipboard } from "../../api";
import { formatEstTokens } from "../../lib/aiConfigUtils";
import type { MarketplacePluginItem, PluginItemView } from "../../types";
import type { ConfirmState } from "../ConfirmModal";
import { ContextMenu, useContextMenu, type ContextMenuEntry } from "../ContextMenu";
import { AiDetailDrawer, type DetailDrawerTarget } from "./AiDetailDrawer";

export function PluginsMarketplacePane({
  projectId,
  plugins,
  writeScope,
  busy,
  onTogglePlugin,
  onRestorePluginInheritance,
  onReloadProfile,
  onConfirm,
  onToast,
}: {
  projectId: string;
  plugins: PluginItemView[];
  writeScope: "local" | "shared";
  busy: string | null;
  onTogglePlugin: (plugin: PluginItemView) => void;
  onRestorePluginInheritance: (plugin: PluginItemView) => void;
  onReloadProfile: () => Promise<void>;
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [subView, setSubView] = useState<"installed" | "market">("installed");
  const [catalog, setCatalog] = useState<MarketplacePluginItem[]>([]);
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const [opBusy, setOpBusy] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [marketplaceFilter, setMarketplaceFilter] = useState<string>("all");
  const [onlyUninstalled, setOnlyUninstalled] = useState(true);
  const [showAddMarket, setShowAddMarket] = useState(false);
  const [newMarketSource, setNewMarketSource] = useState("");
  const pluginCtxMenu = useContextMenu<PluginItemView>();
  const [drawerKey, setDrawerKey] = useState<
    | { kind: "installed-plugin"; id: string }
    | { kind: "market-plugin"; id: string }
    | null
  >(null);

  const writeScopeLabel = writeScope === "local" ? "仅本机 (.local)" : "项目共享";
  const enabledPluginCount = plugins.filter((p) => p.effectiveEnabled).length;

  const loadCatalog = async () => {
    setLoadingCatalog(true);
    try {
      const items = await api.listMarketplacePlugins(projectId);
      setCatalog(items);
    } catch (err) {
      onToast(`读取本地插件市场目录失败: ${String(err)}`, "error");
    } finally {
      setLoadingCatalog(false);
    }
  };

  useEffect(() => {
    loadCatalog();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  const drawerTarget: DetailDrawerTarget = useMemo(() => {
    if (!drawerKey) return null;
    if (drawerKey.kind === "installed-plugin") {
      const plugin = plugins.find((p) => p.id === drawerKey.id);
      return plugin ? { kind: "installed-plugin", plugin } : null;
    }
    const plugin = catalog.find((p) => p.id === drawerKey.id);
    return plugin ? { kind: "market-plugin", plugin } : null;
  }, [drawerKey, plugins, catalog]);

  const marketplaces = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of catalog) {
      counts.set(item.marketplace, (counts.get(item.marketplace) ?? 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
  }, [catalog]);

  const filteredInstalled = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return plugins;
    return plugins.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q) ||
        (p.description ?? "").toLowerCase().includes(q)
    );
  }, [plugins, search]);

  const filteredCatalog = useMemo(() => {
    const q = search.trim().toLowerCase();
    return catalog.filter((item) => {
      if (onlyUninstalled && item.installed) return false;
      if (marketplaceFilter !== "all" && item.marketplace !== marketplaceFilter)
        return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.id.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        (item.author ?? "").toLowerCase().includes(q)
      );
    });
  }, [catalog, onlyUninstalled, marketplaceFilter, search]);

  const executeInstall = async (
    item: MarketplacePluginItem,
    acceptSha256?: string | null
  ) => {
    setOpBusy(`install:${item.id}`);
    try {
      const res = await api.installProjectPlugin(
        projectId,
        item.id,
        writeScope,
        acceptSha256
      );
      if (res.needsCommandConfirm && res.shownCommandSha256) {
        onConfirm({
          title: `确认插件「${item.name}」的安装命令`,
          description: `该市场声明了安装命令，请核对后放行：\n\n${res.shownCommand ?? "(无命令详情)"}\n\nSHA-256: ${res.shownCommandSha256}`,
          confirmLabel: "确认并安装到当前项目",
          danger: true,
          onConfirm: () => executeInstall(item, res.shownCommandSha256),
        });
        return;
      }
      await Promise.all([onReloadProfile(), loadCatalog()]);
      setDrawerKey(null);
      onToast(res.message, "success");
    } catch (err) {
      onToast(String(err), "error");
    } finally {
      setOpBusy(null);
    }
  };

  const requestInstall = (item: MarketplacePluginItem) => {
    if (!item.isOfficial) {
      onConfirm({
        title: `安装第三方市场插件「${item.name}」`,
        description: `来源：@${item.marketplace}\n作用域：${writeScopeLabel}（不影响全局）`,
        confirmLabel: "仅本项目安装",
        onConfirm: () => executeInstall(item),
      });
      return;
    }
    executeInstall(item);
  };

  const handleUpdateMarketplaces = async () => {
    setOpBusy("update-markets");
    try {
      const msg = await api.updatePluginMarketplaces();
      await loadCatalog();
      onToast(msg, "success");
    } catch (err) {
      onToast(String(err), "error");
    } finally {
      setOpBusy(null);
    }
  };

  const handleUpdatePlugin = async (plugin: PluginItemView) => {
    setOpBusy(`update:${plugin.id}`);
    try {
      const msg = await api.updateProjectPlugin(projectId, plugin.id);
      await onReloadProfile();
      onToast(msg, "success");
    } catch (err) {
      onToast(String(err), "error");
    } finally {
      setOpBusy(null);
    }
  };

  const handleUninstallPlugin = (plugin: PluginItemView) => {
    onConfirm({
      title: `从此项目卸载插件「${plugin.name}」`,
      description: `将执行 claude plugin uninstall ${plugin.id} --scope ${
        writeScope === "local" ? "local" : "project"
      }。`,
      confirmLabel: "确认卸载",
      danger: true,
      onConfirm: async () => {
        setOpBusy(`uninstall:${plugin.id}`);
        try {
          const msg = await api.uninstallProjectPlugin(
            projectId,
            plugin.id,
            writeScope
          );
          await Promise.all([onReloadProfile(), loadCatalog()]);
          setDrawerKey(null);
          onToast(msg, "info");
        } catch (err) {
          onToast(String(err), "error");
        } finally {
          setOpBusy(null);
        }
      },
    });
  };

  const handleAddMarketplace = async (e: React.FormEvent) => {
    e.preventDefault();
    const src = newMarketSource.trim();
    if (!src) return;
    setOpBusy("add-market");
    try {
      const msg = await api.addPluginMarketplace(src);
      setNewMarketSource("");
      setShowAddMarket(false);
      await loadCatalog();
      onToast(msg, "success");
    } catch (err) {
      onToast(String(err), "error");
    } finally {
      setOpBusy(null);
    }
  };

  return (
    <div className="space-y-3" data-testid="ai-pane-plugins">
      {/* Calm Segmented Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-lg bg-[var(--surface-base)] p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setSubView("installed")}
            className={`rounded-md px-3 py-1 font-medium transition ${
              subView === "installed"
                ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            已安装
            <span className="ml-1.5 font-mono text-[11px] text-[var(--text-muted)]">
              {enabledPluginCount}/{plugins.length}
            </span>
          </button>
          <button
            type="button"
            onClick={() => setSubView("market")}
            className={`rounded-md px-3 py-1 font-medium transition ${
              subView === "market"
                ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            发现市场
            <span className="ml-1.5 font-mono text-[11px] text-[var(--text-muted)]">
              {catalog.length}
            </span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={subView === "installed" ? "筛选插件..." : "搜索 300+ 市场插件..."}
              className="w-52 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] py-1 pl-8 pr-2.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            />
          </div>
          {subView === "market" && (
            <>
              <select
                value={marketplaceFilter}
                onChange={(e) => setMarketplaceFilter(e.target.value)}
                className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-xs text-[var(--text-secondary)]"
              >
                <option value="all">全部市场</option>
                {marketplaces.map(([mp, count]) => (
                  <option key={mp} value={mp}>
                    @{mp} ({count})
                  </option>
                ))}
              </select>
              <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-[var(--text-muted)]">
                <input
                  type="checkbox"
                  checked={onlyUninstalled}
                  onChange={(e) => setOnlyUninstalled(e.target.checked)}
                  className="rounded accent-[var(--accent-solid)]"
                />
                仅未装
              </label>
              <button
                type="button"
                disabled={opBusy !== null}
                onClick={handleUpdateMarketplaces}
                title="执行 claude plugin marketplace update 刷新上游目录"
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] disabled:opacity-40"
              >
                <RefreshCw
                  className={`h-3 w-3 ${opBusy === "update-markets" ? "animate-spin" : ""}`}
                />
                更新市场
              </button>
              <button
                type="button"
                onClick={() => setShowAddMarket((v) => !v)}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
              >
                <Plus className="h-3 w-3" />
                添加市场
              </button>
            </>
          )}
        </div>
      </div>

      {showAddMarket && subView === "market" && (
        <form
          onSubmit={handleAddMarketplace}
          className="flex items-center gap-2 rounded-xl border border-[var(--accent-border)] bg-[var(--surface-panel)] p-2.5 text-xs"
        >
          <input
            required
            value={newMarketSource}
            onChange={(e) => setNewMarketSource(e.target.value)}
            placeholder="GitHub owner/repo、Git URL 或本地目录"
            className="flex-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 font-mono text-xs focus:border-[var(--accent)] focus:outline-none"
          />
          <button
            type="submit"
            disabled={opBusy === "add-market" || !newMarketSource.trim()}
            className="rounded-md bg-[var(--accent-solid)] px-3 py-1 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-40"
          >
            {opBusy === "add-market" ? "添加中..." : "添加"}
          </button>
        </form>
      )}

      {/* Clean Single-Row List (No Nested Scroll Trap) */}
      <div className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
        {subView === "installed" ? (
          filteredInstalled.length === 0 ? (
            <p className="py-10 text-center text-xs text-[var(--text-muted)]">
              暂无匹配的已安装插件
            </p>
          ) : (
            <div className="divide-y divide-[var(--border-hairline)]">
              {filteredInstalled.map((plugin) => {
                const isOverridden =
                  plugin.effectiveSource === "local" ||
                  plugin.effectiveSource === "shared";
                return (
                  <div
                    key={plugin.id}
                    data-testid={`ai-plugin-row-${plugin.id}`}
                    onClick={() =>
                      setDrawerKey({ kind: "installed-plugin", id: plugin.id })
                    }
                    onContextMenu={(e) => pluginCtxMenu.open(e, plugin)}
                    className="group flex cursor-pointer items-center justify-between gap-4 px-4 py-2.5 transition hover:bg-[var(--surface-base)]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-mono text-[12.5px] font-medium text-[var(--text-primary)]">
                          {plugin.name}
                        </span>
                        {plugin.marketplace && (
                          <span className="hidden truncate text-[11px] text-[var(--text-muted)] sm:inline">
                            @{plugin.marketplace}
                          </span>
                        )}
                        {isOverridden && (
                          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                            {plugin.effectiveSource === "local" ? "本机" : "共享"}
                          </span>
                        )}
                        {!plugin.installed && (
                          <span className="rounded bg-rose-500/12 px-1.5 py-0.5 text-[10px] text-rose-600 dark:text-rose-300">
                            未安装
                          </span>
                        )}
                      </div>
                      {plugin.description && (
                        <p className="mt-0.5 truncate text-[11.5px] text-[var(--text-muted)]">
                          {plugin.description}
                        </p>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-3">
                      {plugin.alwaysOnTokens !== null &&
                        plugin.alwaysOnTokens !== undefined && (
                          <span className="font-mono text-[11px] text-[var(--text-muted)]">
                            ~{formatEstTokens(plugin.alwaysOnTokens)}
                          </span>
                        )}
                      <button
                        type="button"
                        data-testid={`ai-plugin-toggle-${plugin.id}`}
                        disabled={busy === `plugin:${plugin.id}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onTogglePlugin(plugin);
                        }}
                        aria-pressed={plugin.effectiveEnabled}
                        title={`${plugin.effectiveEnabled ? "禁用" : "启用"}（${writeScopeLabel}）`}
                        className={`relative h-4.5 w-8 rounded-full transition disabled:opacity-40 ${
                          plugin.effectiveEnabled
                            ? "bg-emerald-500"
                            : "bg-[var(--border-strong)]"
                        }`}
                      >
                        <span
                          className={`absolute top-0.5 h-3.5 w-3.5 rounded-full bg-white shadow transition-all ${
                            plugin.effectiveEnabled ? "left-4" : "left-0.5"
                          }`}
                        />
                      </button>
                      <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)] opacity-0 transition group-hover:opacity-100" />
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : loadingCatalog && catalog.length === 0 ? (
          <p className="py-10 text-center text-xs text-[var(--text-muted)]">
            正在加载插件市场目录...
          </p>
        ) : filteredCatalog.length === 0 ? (
          <p className="py-10 text-center text-xs text-[var(--text-muted)]">
            没有匹配的市场插件
          </p>
        ) : (
          <div className="divide-y divide-[var(--border-hairline)]">
            {filteredCatalog.slice(0, 80).map((item) => (
              <div
                key={item.id}
                onClick={() =>
                  setDrawerKey({ kind: "market-plugin", id: item.id })
                }
                className="group flex cursor-pointer items-center justify-between gap-4 px-4 py-2.5 transition hover:bg-[var(--surface-base)]"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-mono text-[12.5px] font-medium text-[var(--text-primary)]">
                      {item.name}
                    </span>
                    <span className="text-[11px] text-[var(--text-muted)]">
                      @{item.marketplace}
                    </span>
                    {item.isOfficial && (
                      <ShieldCheck
                        className="h-3.5 w-3.5 shrink-0 text-emerald-500"
                        aria-label="官方市场"
                      />
                    )}
                  </div>
                  {item.description && (
                    <p className="mt-0.5 truncate text-[11.5px] text-[var(--text-muted)]">
                      {item.description}
                    </p>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-3">
                  {item.alwaysOnTokens !== null && (
                    <span className="font-mono text-[11px] text-[var(--text-muted)]">
                      ~{formatEstTokens(item.alwaysOnTokens)}
                    </span>
                  )}
                  {item.installed ? (
                    <span className="inline-flex items-center gap-1 text-[11px] text-emerald-600 dark:text-emerald-400">
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      已安装
                    </span>
                  ) : (
                    <button
                      type="button"
                      disabled={opBusy !== null}
                      onClick={(e) => {
                        e.stopPropagation();
                        requestInstall(item);
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)] disabled:opacity-40"
                    >
                      <Download className="h-3 w-3" />
                      {opBusy === `install:${item.id}` ? "安装中..." : "启用"}
                    </button>
                  )}
                  <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)] opacity-0 transition group-hover:opacity-100" />
                </div>
              </div>
            ))}
            {filteredCatalog.length > 80 && (
              <p className="py-3 text-center text-[11px] text-[var(--text-muted)]">
                已显示前 80 / {filteredCatalog.length} 项，输入关键词可进一步精确筛选
              </p>
            )}
          </div>
        )}
      </div>

      <AiDetailDrawer
        target={drawerTarget}
        writeScope={writeScope}
        busy={opBusy ?? busy}
        onClose={() => setDrawerKey(null)}
        onTogglePlugin={onTogglePlugin}
        onRestorePluginInheritance={onRestorePluginInheritance}
        onUpdatePlugin={handleUpdatePlugin}
        onUninstallPlugin={handleUninstallPlugin}
        onInstallMarketPlugin={requestInstall}
        onToast={onToast}
      />

      {pluginCtxMenu.state && (() => {
        const plugin = pluginCtxMenu.state.data;
        const isOverridden =
          plugin.effectiveSource === "local" || plugin.effectiveSource === "shared";
        const menuItems: ContextMenuEntry[] = [
          {
            type: "header",
            label: plugin.name,
            badge: plugin.effectiveEnabled ? "已启用" : "已禁用",
          },
          { type: "separator" },
          {
            type: "item",
            id: "plugin-toggle",
            label: plugin.effectiveEnabled ? "在此项目禁用" : "在此项目启用",
            icon: <Power className="h-3.5 w-3.5" />,
            tone: plugin.effectiveEnabled ? "warning" : "accent",
            onSelect: () => onTogglePlugin(plugin),
          },
          ...(isOverridden
            ? [
                {
                  type: "item" as const,
                  id: "plugin-restore",
                  label: "恢复继承全局设置",
                  icon: <RotateCcw className="h-3.5 w-3.5" />,
                  onSelect: () => onRestorePluginInheritance(plugin),
                },
              ]
            : []),
          {
            type: "item",
            id: "plugin-detail",
            label: "查看插件组件详情",
            icon: <Eye className="h-3.5 w-3.5" />,
            onSelect: () =>
              setDrawerKey({ kind: "installed-plugin", id: plugin.id }),
          },
          {
            type: "item",
            id: "plugin-update",
            label: "检查更新",
            icon: <RefreshCw className="h-3.5 w-3.5" />,
            onSelect: () => void handleUpdatePlugin(plugin),
          },
          { type: "separator" },
          {
            type: "item",
            id: "plugin-copy-id",
            label: "复制插件 ID",
            icon: <Copy className="h-3.5 w-3.5" />,
            onSelect: () => {
              copyTextToClipboard(plugin.id)
                .then(() => onToast(`已复制「${plugin.id}」`, "success"))
                .catch((err) => onToast(String(err), "error"));
            },
          },
          { type: "separator" },
          {
            type: "item",
            id: "plugin-uninstall",
            label: "卸载插件...",
            icon: <Trash2 className="h-3.5 w-3.5" />,
            tone: "danger",
            onSelect: () => void handleUninstallPlugin(plugin),
          },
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
