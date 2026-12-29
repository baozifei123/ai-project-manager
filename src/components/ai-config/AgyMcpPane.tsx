import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  Copy,
  CopyPlus,
  Database,
  ExternalLink,
  Globe,
  Info,
  Lock,
  Pencil,
  Plug,
  Plus,
  Power,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";
import { api, copyTextToClipboard } from "../../api";
import { MCP_GROUP_LABELS, formatEstTokens } from "../../lib/aiConfigUtils";
import type {
  AgyMcpServerDetail,
  AgySyncableClaudeMcp,
  ProjectAgyProfile,
} from "../../types";
import type { ConfirmState } from "../ConfirmModal";
import { ContextMenu, useContextMenu, type ContextMenuEntry } from "../ContextMenu";

const GROUP_ORDER = ["qcc", "finance", "general"] as const;

function parseKeyValueLines(raw: string, sep: "=" | ":"): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf(sep);
    if (idx <= 0) continue;
    const k = trimmed.slice(0, idx).trim();
    const v = trimmed.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

export function AgyMcpPane({
  projectPath,
  profile,
  busy,
  onBusyChange,
  onReload,
  onOptimisticPatch,
  onOpenSyncModal,
  onConfirm,
  onToast,
}: {
  projectPath: string;
  profile: ProjectAgyProfile;
  busy: boolean;
  onBusyChange: (b: boolean) => void;
  onReload: (silent?: boolean) => Promise<void>;
  onOptimisticPatch: (updater: (cur: ProjectAgyProfile) => ProjectAgyProfile) => void;
  onOpenSyncModal: () => void;
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}) {
  const [subView, setSubView] = useState<"active" | "dormant">("active");
  const mcpCtxMenu = useContextMenu<{
    m: AgyMcpServerDetail;
    scope: "project" | "global" | "plugin";
  }>();
  const [dormantTarget, setDormantTarget] = useState<"project" | "global">("project");
  const [search, setSearch] = useState("");
  const [formOpen, setFormOpen] = useState(false);
  const [editingOriginalName, setEditingOriginalName] = useState<string | null>(null);
  const [mcpScope, setMcpScope] = useState<"project" | "global">("project");
  const [mcpName, setMcpName] = useState("");
  const [mcpTransport, setMcpTransport] = useState<"stdio" | "http">("stdio");
  const [mcpCommand, setMcpCommand] = useState("");
  const [mcpArgs, setMcpArgs] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [mcpExtraKv, setMcpExtraKv] = useState("");

  const q = search.trim().toLowerCase();

  const filterList = (list: AgyMcpServerDetail[]) => {
    if (!q) return list;
    return list.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        m.targetSummary.toLowerCase().includes(q) ||
        m.transport.toLowerCase().includes(q) ||
        (m.pluginName ?? "").toLowerCase().includes(q)
    );
  };

  const filteredProject = useMemo(
    () => filterList(profile.projectMcpDetails),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [profile.projectMcpDetails, q]
  );

  const groupedGlobal = useMemo(() => {
    const filtered = filterList(profile.globalMcpDetails);
    const groups: Record<string, AgyMcpServerDetail[]> = {
      qcc: [],
      finance: [],
      general: [],
    };
    for (const m of filtered) {
      const g = groups[m.group] ? m.group : "general";
      groups[g].push(m);
    }
    return groups;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile.globalMcpDetails, q]);

  const filteredPlugin = useMemo(
    () => filterList(profile.pluginMcpDetails),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [profile.pluginMcpDetails, q]
  );

  const dormantList = profile.dormantCcSwitchMcps ?? [];
  const groupedDormant = useMemo(() => {
    const groups: Record<string, AgySyncableClaudeMcp[]> = {
      qcc: [],
      finance: [],
      general: [],
    };
    for (const m of dormantList) {
      if (
        q &&
        !m.name.toLowerCase().includes(q) &&
        !m.targetSummary.toLowerCase().includes(q) &&
        !m.transport.toLowerCase().includes(q)
      ) {
        continue;
      }
      const g = groups[m.group] ? m.group : "general";
      groups[g].push(m);
    }
    return groups;
  }, [dormantList, q]);

  const resetForm = () => {
    setEditingOriginalName(null);
    setMcpName("");
    setMcpTransport("stdio");
    setMcpCommand("");
    setMcpArgs("");
    setMcpUrl("");
    setMcpExtraKv("");
    setFormOpen(false);
  };

  const startEdit = (m: AgyMcpServerDetail, scope: "project" | "global") => {
    setSubView("active");
    setEditingOriginalName(m.name);
    setMcpScope(scope);
    setMcpName(m.name);
    const isHttp = m.transport === "http" || Boolean(m.url && !m.command);
    setMcpTransport(isHttp ? "http" : "stdio");
    setMcpCommand(m.command ?? "");
    setMcpArgs((m.args ?? []).join(" "));
    setMcpUrl(m.url ?? "");
    setMcpExtraKv("");
    setFormOpen(true);
  };

  const handleSaveMcp = async () => {
    const cleanName = mcpName.trim();
    if (!cleanName) {
      onToast("请输入 MCP 服务名称", "info");
      return;
    }
    let configJson: Record<string, unknown>;
    if (mcpTransport === "http") {
      if (!mcpUrl.trim()) {
        onToast("请输入 Streamable HTTP MCP 地址", "info");
        return;
      }
      configJson = { url: mcpUrl.trim() };
      const headers = parseKeyValueLines(mcpExtraKv, ":");
      if (Object.keys(headers).length > 0) {
        configJson.headers = headers;
      }
    } else {
      if (!mcpCommand.trim()) {
        onToast("请输入启动命令（如 npx / node / uvx / python）", "info");
        return;
      }
      const args = mcpArgs
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      configJson = { command: mcpCommand.trim(), args };
      const env = parseKeyValueLines(mcpExtraKv, "=");
      if (Object.keys(env).length > 0) {
        configJson.env = env;
      }
    }

    onBusyChange(true);
    try {
      await api.upsertAgyMcpServer(projectPath, mcpScope, cleanName, configJson);
      onToast(
        `${editingOriginalName ? "已更新" : "已新增"} Antigravity ${mcpScope === "project" ? "项目" : "全局"} MCP：${cleanName}`,
        "success"
      );
      resetForm();
      await onReload(true);
    } catch (err) {
      onToast(`保存 MCP 失败: ${String(err)}`, "error");
    } finally {
      onBusyChange(false);
    }
  };

  const handleToggleMcp = async (scope: "project" | "global", m: AgyMcpServerDetail) => {
    const nextEnabled = !m.enabled;
    // 0 ms optimistic update
    onOptimisticPatch((cur) => {
      const patch = (list: AgyMcpServerDetail[]) =>
        list.map((item) => (item.name === m.name ? { ...item, enabled: nextEnabled } : item));
      const nextProj = scope === "project" ? patch(cur.projectMcpDetails) : cur.projectMcpDetails;
      const nextGlob = scope === "global" ? patch(cur.globalMcpDetails) : cur.globalMcpDetails;
      const deltaTok = nextEnabled ? m.estimatedTokens : -m.estimatedTokens;
      const deltaCnt = nextEnabled ? 1 : -1;
      return {
        ...cur,
        projectMcpDetails: nextProj,
        globalMcpDetails: nextGlob,
        contextBudget: {
          ...cur.contextBudget,
          activeMcpCount: Math.max(0, cur.contextBudget.activeMcpCount + deltaCnt),
          mcpTokens: Math.max(0, cur.contextBudget.mcpTokens + deltaTok),
          totalTokens: Math.max(0, cur.contextBudget.totalTokens + deltaTok),
        },
      };
    });
    try {
      await api.toggleAgyMcpServer(projectPath, scope, m.name, nextEnabled);
      onToast(`${nextEnabled ? "已启用" : "已禁用"} ${m.name}`, "success", {
        label: "撤销",
        onClick: async () => {
          try {
            await api.toggleAgyMcpServer(projectPath, scope, m.name, !nextEnabled);
            await onReload(true);
            onToast(`已撤销对 ${m.name} 的切换`, "info");
          } catch (e) {
            onToast(`撤销失败: ${String(e)}`, "error");
          }
        },
      });
      onReload(true).catch(() => {});
    } catch (err) {
      onToast(`切换失败: ${String(err)}`, "error");
      await onReload(true);
    }
  };

  const handleEnableCcSwitchMcps = async (names: string[]) => {
    if (names.length === 0) return;
    onBusyChange(true);
    try {
      const rep = await api.enableCcSwitchMcpsForAgy(projectPath, dormantTarget, names);
      onToast(rep.message, rep.syncedCount > 0 ? "success" : "info");
      await onReload(true);
    } catch (err) {
      onToast(`启用失败: ${String(err)}`, "error");
    } finally {
      onBusyChange(false);
    }
  };

  const handleMigrateLegacy = async () => {
    onBusyChange(true);
    try {
      const rep = await api.migrateLegacyAgyProjectMcps(projectPath);
      onToast(rep.message, "success");
      await onReload(true);
    } catch (err) {
      onToast(`迁移失败: ${String(err)}`, "error");
    } finally {
      onBusyChange(false);
    }
  };

  const renderMcpRow = (m: AgyMcpServerDetail, scope: "project" | "global" | "plugin") => (
    <div
      key={`${scope}-${m.pluginName ?? ""}-${m.name}`}
      onContextMenu={(e) => mcpCtxMenu.open(e, { m, scope })}
      className={`flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs transition ${
        m.enabled ? "" : "opacity-60"
      }`}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${
              m.enabled ? "bg-emerald-500" : "bg-zinc-400"
            }`}
          />
          <span className="font-mono font-semibold text-[var(--text-primary)]">{m.name}</span>
          <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent)]">
            {m.transport}
          </span>
          {m.estimatedTokens > 0 && m.enabled && (
            <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
              ~{formatEstTokens(m.estimatedTokens)}
            </span>
          )}
          {m.envKeys.length > 0 && (
            <span
              title={`环境变量键：${m.envKeys.join(", ")}`}
              className="inline-flex items-center gap-0.5 rounded bg-amber-500/12 px-1.5 py-0.5 font-mono text-[10px] text-amber-700 dark:text-amber-300"
            >
              <Lock className="h-2.5 w-2.5" />
              env:{m.envKeys.length}
            </span>
          )}
          {m.headerKeys.length > 0 && (
            <span
              title={`请求头键：${m.headerKeys.join(", ")}`}
              className="inline-flex items-center gap-0.5 rounded bg-amber-500/12 px-1.5 py-0.5 font-mono text-[10px] text-amber-700 dark:text-amber-300"
            >
              <Lock className="h-2.5 w-2.5" />
              hdr:{m.headerKeys.length}
            </span>
          )}
          {scope === "plugin" && m.pluginName && (
            <span className="rounded bg-violet-500/12 px-1.5 py-0.5 font-mono text-[10px] text-violet-700 dark:text-violet-300">
              plugin:{m.pluginName}
            </span>
          )}
          {!m.enabled && (
            <span className="rounded bg-zinc-500/15 px-1.5 py-0.5 text-[10px] text-zinc-500">
              已禁用
            </span>
          )}
        </div>
        <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-muted)]">
          {m.targetSummary}
        </div>
      </div>

      {scope !== "plugin" && (
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => startEdit(m, scope)}
            title="编辑此 MCP 配置（不填新 env/headers 将保留原有凭据）"
            className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <Pencil className="h-3 w-3" />
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => handleToggleMcp(scope, m)}
            className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition ${
              m.enabled
                ? "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                : "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
            }`}
          >
            {m.enabled ? "禁用" : "启用"}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              onConfirm({
                title: `移除 Antigravity MCP「${m.name}」`,
                description: `将从 ${
                  scope === "project"
                    ? `${profile.projectMcpPluginPath}\\mcp_config.json`
                    : "~/.gemini/config/mcp_config.json"
                } 移除该 MCP（自动备份 .ai-pm.bak）。`,
                confirmLabel: "移除",
                danger: true,
                onConfirm: async () => {
                  await api.removeAgyMcpServer(projectPath, scope, m.name);
                  await onReload(true);
                  onToast(`已移除 ${m.name}`, "success");
                },
              })
            }
            className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );

  return (
    <div className="space-y-4">
      {profile.legacyDisabledCount > 0 && (
        <div className="rounded-lg bg-rose-500/10 p-3 text-xs text-rose-600">
          AGY 不识别 disabled: true，项目或全局中有 {profile.legacyDisabledCount} 项实际仍在生效。
          <button disabled={busy} className="ml-2 underline" onClick={() => api.cleanAgyDisabled(projectPath)
            .then(() => onReload(true)).catch(e => onToast(String(e), "error"))}>移至本机停用快照</button>
        </div>
      )}
      {profile.needsPluginMigration && <button className="text-xs text-amber-600" disabled={busy} onClick={handleMigrateLegacy}>
        检测到旧版共享插件名，迁移至本项目独立目录
      </button>}
      {/* Legacy .agents/mcp_config.json migration alert */}
      {profile.legacyProjectMcpCount > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <div>
              <p className="font-semibold text-amber-900 dark:text-amber-200">
                检测到旧版 .agents/mcp_config.json 中有 {profile.legacyProjectMcpCount} 个未生效的项目 MCP
              </p>
              <p className="mt-0.5 text-[11px] text-amber-800/90 dark:text-amber-300/90">
                Antigravity 不会直接加载 <code className="font-mono">.agents/mcp_config.json</code>，项目级 MCP 必须打包在{" "}
                <code className="font-mono">.agents/plugins/{profile.projectMcpPluginName}/</code> 插件包中才会真正启动生效。
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={handleMigrateLegacy}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-50"
          >
            <Wrench className="h-3.5 w-3.5" />
            一键迁移到有效插件包
          </button>
        </div>
      )}

      {/* Sub-view switcher (Active vs cc-switch Dormant Pool) + Search & Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setSubView("active")}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 font-medium transition ${
              subView === "active"
                ? "bg-[var(--accent-solid)] text-white shadow-xs"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Plug className="h-3.5 w-3.5" />
            已配置 ({profile.projectMcpDetails.length + profile.globalMcpDetails.length})
          </button>
          <button
            type="button"
            onClick={() => setSubView("dormant")}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 font-medium transition ${
              subView === "dormant"
                ? "bg-[var(--accent-solid)] text-white shadow-xs"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Database className="h-3.5 w-3.5" />
            cc-switch 休眠库 ({dormantList.length})
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[180px]">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="筛选 MCP..."
              className="w-48 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] py-1.5 pr-3 pl-8 text-xs text-[var(--text-primary)]"
            />
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onOpenSyncModal}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1.5 text-xs font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
          >
            <CopyPlus className="h-3.5 w-3.5" />
            从 Claude 同步
          </button>
          <button
            type="button"
            onClick={() => {
              setSubView("active");
              if (formOpen && !editingOriginalName) {
                resetForm();
              } else {
                setEditingOriginalName(null);
                setMcpName("");
                setMcpCommand("");
                setMcpArgs("");
                setMcpUrl("");
                setMcpExtraKv("");
                setFormOpen(true);
              }
            }}
            className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)]"
          >
            <Plus className="h-3.5 w-3.5" />
            新增 MCP
          </button>
        </div>
      </div>

      {/* View 2: cc-switch.db Dormant MCP Pool */}
      {subView === "dormant" ? (
        <div className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] pb-3">
            <div>
              <h3 className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                <Database className="h-3.5 w-3.5 text-[var(--accent)]" />
                本机 cc-switch 休眠 MCP 库（~/.cc-switch/cc-switch.db · 尚未接入 AGY 共 {dormantList.length} 个）
              </h3>
              <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                支持单条或整组一键启用；写入项目插件包时将自动加入{" "}
                <code className="font-mono">.git/info/exclude</code> 防止 Key 误提交。
              </p>
            </div>
            <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setDormantTarget("project")}
                className={`rounded-md px-2.5 py-1 font-medium ${
                  dormantTarget === "project"
                    ? "bg-[var(--accent-solid)] text-white"
                    : "text-[var(--text-secondary)]"
                }`}
              >
                启用到当前项目
              </button>
              <button
                type="button"
                onClick={() => setDormantTarget("global")}
                className={`rounded-md px-2.5 py-1 font-medium ${
                  dormantTarget === "global"
                    ? "bg-[var(--accent-solid)] text-white"
                    : "text-[var(--text-secondary)]"
                }`}
              >
                启用到全局
              </button>
            </div>
          </div>

          {dormantList.length === 0 ? (
            <p className="py-8 text-center text-xs text-[var(--text-muted)]">
              cc-switch.db 中的全部 MCP 都已配置到 Antigravity，或本机未检测到 ~/.cc-switch/cc-switch.db。
            </p>
          ) : (
            <div className="space-y-4">
              {GROUP_ORDER.map((groupKey) => {
                const items = groupedDormant[groupKey] ?? [];
                if (items.length === 0) return null;
                const supportedNames = items
                  .filter((i) => i.supportedByAgy)
                  .map((i) => i.name);
                return (
                  <div key={groupKey} className="space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      <span className="font-semibold text-[var(--text-secondary)]">
                        {MCP_GROUP_LABELS[groupKey]?.label ?? groupKey}（{items.length} 个休眠中）
                      </span>
                      {supportedNames.length > 1 && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleEnableCcSwitchMcps(supportedNames)}
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
                        >
                          <Sparkles className="h-3 w-3" />
                          一键启用整组 ({supportedNames.length}) 到
                          {dormantTarget === "project" ? "本项目" : "全局"}
                        </button>
                      )}
                    </div>
                    <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)]">
                      {items.map((m) => (
                        <div
                          key={m.name}
                          className={`flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs ${
                            m.supportedByAgy ? "" : "opacity-65"
                          }`}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono font-semibold text-[var(--text-primary)]">
                                {m.name}
                              </span>
                              <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent)]">
                                {m.transport}
                              </span>
                              {m.hasSecrets && (
                                <span
                                  title="含凭据，启用到项目插件包时将自动写入 .git/info/exclude"
                                  className="inline-flex items-center gap-0.5 rounded bg-amber-500/12 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300"
                                >
                                  <Lock className="h-2.5 w-2.5" />
                                  含凭据
                                </span>
                              )}
                              {!m.supportedByAgy && (
                                <span className="inline-flex items-center gap-0.5 rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] text-rose-600 dark:text-rose-300">
                                  <AlertTriangle className="h-2.5 w-2.5" />
                                  不兼容 SSE
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-muted)]">
                              {m.targetSummary}
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={busy || !m.supportedByAgy}
                            onClick={() => handleEnableCcSwitchMcps([m.name])}
                            className="shrink-0 rounded-md bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-40"
                          >
                            {dormantTarget === "project" ? "启用到项目" : "启用到全局"}
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <>
          {/* Collapsible Add / Edit Form */}
          {formOpen && (
            <div className="space-y-3 rounded-xl border border-[var(--accent-border)] bg-[var(--surface-panel)] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                  {editingOriginalName ? `编辑 MCP「${editingOriginalName}」` : "新增 Antigravity MCP 服务"}
                </h3>
                <div className="flex items-center gap-2">
                  <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
                    <button
                      type="button"
                      disabled={Boolean(editingOriginalName)}
                      onClick={() => setMcpScope("project")}
                      className={`rounded-md px-2.5 py-1 font-medium ${
                        mcpScope === "project"
                          ? "bg-[var(--accent-solid)] text-white"
                          : "text-[var(--text-secondary)]"
                      }`}
                    >
                      项目插件包
                    </button>
                    <button
                      type="button"
                      disabled={Boolean(editingOriginalName)}
                      onClick={() => setMcpScope("global")}
                      className={`rounded-md px-2.5 py-1 font-medium ${
                        mcpScope === "global"
                          ? "bg-[var(--accent-solid)] text-white"
                          : "text-[var(--text-secondary)]"
                      }`}
                    >
                      全局配置
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={resetForm}
                    className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-3">
                <input
                  type="text"
                  disabled={Boolean(editingOriginalName)}
                  value={mcpName}
                  onChange={(e) => setMcpName(e.target.value)}
                  placeholder="服务名称 (如 filesystem)"
                  className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-mono text-xs disabled:opacity-60"
                />
                <select
                  value={mcpTransport}
                  onChange={(e) => setMcpTransport(e.target.value as "stdio" | "http")}
                  className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs"
                >
                  <option value="stdio">stdio（本地命令）</option>
                  <option value="http">http（Streamable HTTP · 不支持旧版 SSE）</option>
                </select>
                {mcpTransport === "stdio" ? (
                  <input
                    type="text"
                    value={mcpCommand}
                    onChange={(e) => setMcpCommand(e.target.value)}
                    placeholder="command (如 npx / uvx / node)"
                    className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-mono text-xs"
                  />
                ) : (
                  <input
                    type="text"
                    value={mcpUrl}
                    onChange={(e) => setMcpUrl(e.target.value)}
                    placeholder="https://example.com/mcp"
                    className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-mono text-xs"
                  />
                )}
              </div>

              {mcpTransport === "stdio" && (
                <input
                  type="text"
                  value={mcpArgs}
                  onChange={(e) => setMcpArgs(e.target.value)}
                  placeholder="args（空格分隔，如 -y @modelcontextprotocol/server-filesystem .）"
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-mono text-xs"
                />
              )}

              <textarea
                rows={2}
                value={mcpExtraKv}
                onChange={(e) => setMcpExtraKv(e.target.value)}
                placeholder={
                  mcpTransport === "stdio"
                    ? "可选环境变量 env（每行 KEY=VALUE；编辑已有服务时留空将保留原凭据）"
                    : "可选请求头 headers（每行 Key: Value；编辑已有服务时留空将保留原凭据）"
                }
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-mono text-[11px]"
              />

              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-[var(--text-muted)]">
                  {mcpScope === "project"
                    ? `写入 .agents/plugins/${profile.projectMcpPluginName}/mcp_config.json（自动维护 plugin.json）`
                    : "写入 ~/.gemini/config/mcp_config.json（同时作用于 agy CLI / 桌面端 / T3 内置 Antigravity）"}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={resetForm}
                    className="rounded-lg border border-[var(--border-hairline)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleSaveMcp}
                    className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-45"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    {editingOriginalName ? "保存修改" : "保存 MCP"}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Section 1: Effective Project Plugin MCPs */}
          <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Plug className="h-3.5 w-3.5 text-[var(--accent)]" />
                <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                  项目专属 MCP（.agents/plugins/{profile.projectMcpPluginName}/ · {filteredProject.length}）
                </h3>
                {!profile.needsPluginMigration && <button className="text-xs underline" disabled={busy}
                  onClick={() => api.setMcpGitExcluded(projectPath, "agy", !profile.projectMcpGitExcluded)
                    .then(() => onReload(true)).catch(e => onToast(String(e), "error"))}>
                  {profile.projectMcpGitExcluded ? "解除排除以共享" : "加入本机排除"}
                </button>}
                {profile.projectMcpGitExcluded && (
                  <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                    <ShieldCheck className="h-2.5 w-2.5" />
                    仅本机 .git/info/exclude
                  </span>
                )}
                {!profile.projectMcpPluginEnabled && (
                  <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-medium text-rose-600 dark:text-rose-300">
                    承载插件已禁用
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                {!profile.projectMcpPluginEnabled && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      onBusyChange(true);
                      try {
                        const msg = await api.toggleAgyPluginConfig(profile.projectMcpPluginName, true);
                        onToast(msg, "success");
                        await onReload(true);
                      } catch (err) {
                        onToast(`启用失败: ${String(err)}`, "error");
                      } finally {
                        onBusyChange(false);
                      }
                    }}
                    className="rounded-md bg-emerald-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-emerald-700"
                  >
                    重新启用 {profile.projectMcpPluginName} 插件
                  </button>
                )}
                {profile.projectMcpDetails.length > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      api
                        .openInEditor(profile.projectMcpPluginPath)
                        .catch((e) => onToast(`打开失败: ${String(e)}`, "error"))
                    }
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    <ExternalLink className="h-3 w-3" />
                    编辑 JSON
                  </button>
                )}
              </div>
            </div>

            {filteredProject.length === 0 ? (
              <p className="py-3 text-xs text-[var(--text-muted)]">
                当前项目暂无专属 MCP。可切到「cc-switch 休眠库」一键按组开启，或点击「从 Claude 同步」/「新增 MCP」。
              </p>
            ) : (
              <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)]">
                {filteredProject.map((m) => renderMcpRow(m, "project"))}
              </div>
            )}
          </div>

          {/* Section 2: Global MCPs grouped */}
          <div className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Globe className="h-3.5 w-3.5 text-[var(--accent)]" />
                <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                  全局 MCP（~/.gemini/config/mcp_config.json · {profile.globalMcpDetails.length}）
                </h3>
              </div>
              <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
                <Info className="h-3 w-3" />
                全局改动同步作用于 agy CLI、桌面端与 T3 Code 内置 Antigravity
              </span>
            </div>

            {profile.globalMcpDetails.length === 0 ? (
              <p className="py-3 text-xs text-[var(--text-muted)]">暂无全局 MCP 服务配置。</p>
            ) : (
              <div className="space-y-3">
                {(["general", "qcc", "finance"] as const).map((groupKey) => {
                  const items = groupedGlobal[groupKey] ?? [];
                  if (items.length === 0) return null;
                  const enabledInGroup = items.filter((i) => i.enabled).length;
                  return (
                    <div key={groupKey} className="space-y-1.5">
                      <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                        <span className="font-medium">
                          {MCP_GROUP_LABELS[groupKey]?.label ?? groupKey}（{enabledInGroup}/{items.length} 启用）
                        </span>
                      </div>
                      <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)]">
                        {items.map((m) => renderMcpRow(m, "global"))}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Section 3: Other Plugin-bundled MCPs */}
          {filteredPlugin.length > 0 && (
            <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
              <h3 className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                <CheckCircle2 className="h-3.5 w-3.5 text-violet-500" />
                由其他插件提供的 MCP（只读概览 · {filteredPlugin.length}）
              </h3>
              <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)]">
                {filteredPlugin.map((m) => renderMcpRow(m, "plugin"))}
              </div>
            </div>
          )}
        </>
      )}

      {mcpCtxMenu.state && (() => {
        const { m, scope } = mcpCtxMenu.state.data;
        const menuItems: ContextMenuEntry[] = [
          {
            type: "header",
            label: m.name,
            badge: m.transport,
          },
          { type: "separator" },
        ];

        if (scope === "project" || scope === "global") {
          menuItems.push(
            {
              type: "item",
              id: "agy-mcp-toggle",
              label: m.enabled ? "禁用此 MCP" : "启用此 MCP",
              icon: <Power className="h-3.5 w-3.5" />,
              tone: m.enabled ? "warning" : "indigo",
              onSelect: () => void handleToggleMcp(scope, m),
            },
            {
              type: "item",
              id: "agy-mcp-edit",
              label: "编辑配置",
              icon: <Pencil className="h-3.5 w-3.5" />,
              onSelect: () => startEdit(m, scope),
            }
          );
        }

        menuItems.push(
          { type: "separator" },
          {
            type: "item",
            id: "agy-mcp-open-cfg",
            label:
              scope === "project"
                ? "在编辑器打开项目 MCP 插件"
                : "在编辑器打开全局 mcp_config.json",
            icon: <Code2 className="h-3.5 w-3.5" />,
            onSelect: () => {
              const targetPath =
                scope === "project"
                  ? `${profile.projectMcpPluginPath}\\mcp_config.json`
                  : profile.behavior.configJsonPath.replace(
                      /config\.json$/i,
                      "mcp_config.json"
                    );
              api
                .openInEditor(targetPath)
                .catch((err) => onToast(`打开配置失败: ${String(err)}`, "error"));
            },
          },
          {
            type: "item",
            id: "agy-mcp-copy",
            label: "复制服务名称",
            icon: <Copy className="h-3.5 w-3.5" />,
            onSelect: () => {
              copyTextToClipboard(m.name)
                .then(() => onToast(`已复制「${m.name}」`, "success"))
                .catch((err) => onToast(String(err), "error"));
            },
          }
        );

        if (scope === "project" || scope === "global") {
          menuItems.push(
            { type: "separator" },
            {
              type: "item",
              id: "agy-mcp-delete",
              label: "删除此 MCP...",
              icon: <Trash2 className="h-3.5 w-3.5" />,
              tone: "danger",
              onSelect: () =>
                onConfirm({
                  title: `删除 Antigravity ${scope === "project" ? "项目" : "全局"} MCP「${m.name}」`,
                  description:
                    scope === "project"
                      ? `将从 ${profile.projectMcpPluginPath}\\mcp_config.json 移除「${m.name}」。`
                      : `将从 ~/.gemini/config/mcp_config.json 移除「${m.name}」（影响所有 Antigravity 工作区）。`,
                  confirmLabel: "删除",
                  danger: true,
                  onConfirm: async () => {
                    onBusyChange(true);
                    try {
                      await api.removeAgyMcpServer(projectPath, scope, m.name);
                      onToast(`已删除 MCP「${m.name}」`, "success");
                      await onReload(true);
                    } catch (err) {
                      onToast(`删除失败: ${String(err)}`, "error");
                    } finally {
                      onBusyChange(false);
                    }
                  },
                }),
            }
          );
        }

        return (
          <ContextMenu
            x={mcpCtxMenu.state.x}
            y={mcpCtxMenu.state.y}
            items={menuItems}
            onClose={mcpCtxMenu.close}
          />
        );
      })()}
    </div>
  );
}
