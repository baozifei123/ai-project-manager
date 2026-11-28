import {
  Code2,
  Download,
  Plug,
  Plus,
  Search,
  Settings2,
  ShieldAlert,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import type {
  McpServerView,
  ProjectAiProfile,
  SkillItemInfo,
} from "../types";
import type { ConfirmState } from "./ConfirmModal";

// Form inputs may contain credentials; keep drafts in memory only, never storage.
type McpDraft = {
  show: boolean;
  name: string;
  transport: "stdio" | "http" | "sse";
  command: string;
  args: string;
  url: string;
};
const mcpDrafts = new Map<string, McpDraft>();

const MCP_GROUP_LABELS: Record<string, { label: string; hint: string }> = {
  qcc: {
    label: "企查查商业数据",
    hint: "纯开发项目关闭后可显著减少工具上下文占用",
  },
  finance: {
    label: "同花顺金融数据",
    hint: "A股/基金/期货/期权查询工具集",
  },
  general: {
    label: "通用与开发工具",
    hint: "CodeGraph、GitHub、Tavily、Context7、滴答清单等",
  },
};

export function ProjectAiConfigTab({
  projectId,
  projectPath,
  onConfirm,
  onToast,
}: {
  projectId: string;
  projectPath: string;
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [config, setConfig] = useState<ProjectAiProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [savingMcp, setSavingMcp] = useState(false);

  // Global skill picker modal
  const [skillModalOpen, setSkillModalOpen] = useState(false);
  const [globalSkills, setGlobalSkills] = useState<SkillItemInfo[]>([]);
  const [skillSearch, setSkillSearch] = useState("");

  // Add project .mcp.json form
  const [showAddMcp, setShowAddMcp] = useState(() => mcpDrafts.get(projectId)?.show ?? false);
  const [mcpName, setMcpName] = useState(() => mcpDrafts.get(projectId)?.name ?? "");
  const [mcpTransport, setMcpTransport] = useState<"stdio" | "http" | "sse">(
    () => mcpDrafts.get(projectId)?.transport ?? "stdio"
  );
  const [mcpCommand, setMcpCommand] = useState(() => mcpDrafts.get(projectId)?.command ?? "");
  const [mcpArgs, setMcpArgs] = useState(() => mcpDrafts.get(projectId)?.args ?? "");
  const [mcpUrl, setMcpUrl] = useState(() => mcpDrafts.get(projectId)?.url ?? "");
  const draftRef = useRef<McpDraft>({
    show: showAddMcp, name: mcpName, transport: mcpTransport,
    command: mcpCommand, args: mcpArgs, url: mcpUrl,
  });
  draftRef.current = {
    show: showAddMcp, name: mcpName, transport: mcpTransport,
    command: mcpCommand, args: mcpArgs, url: mcpUrl,
  };

  useEffect(() => () => {
    mcpDrafts.set(projectId, draftRef.current);
  }, [projectId]);

  const loadConfig = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const data = await api.getProjectAiProfile(projectId);
      setConfig(data);
    } catch (err) {
      onToast(`读取 MCP 作用域配置失败: ${String(err)}`, "error");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadConfig();
  }, [projectId]);

  const groupedGlobalMcps = useMemo(() => {
    const groups: Record<string, McpServerView[]> = {
      general: [],
      qcc: [],
      finance: [],
    };
    if (!config) return groups;
    for (const m of config.globalMcps) {
      if (!groups[m.group]) groups[m.group] = [];
      groups[m.group].push(m);
    }
    return groups;
  }, [config]);

  const installedSkillNames = useMemo(
    () => new Set((config?.projectSkills ?? []).map((s) => s.dirName)),
    [config]
  );

  const filteredGlobalSkills = useMemo(() => {
    const q = skillSearch.trim().toLowerCase();
    return globalSkills.filter((s) => {
      if (!q) return true;
      return (
        s.dirName.toLowerCase().includes(q) ||
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q)
      );
    });
  }, [globalSkills, skillSearch]);

  if (loading && !config) {
    return (
      <div className="py-12 text-center text-xs text-[var(--text-muted)]">
        正在读取项目技能与 MCP 作用域配置...
      </div>
    );
  }
  if (!config) return null;

  const updateGlobalDisabled = async (nextDisabled: string[]) => {
    setSavingMcp(true);
    try {
      await api.setProjectDisabledMcpServers(projectId, nextDisabled);
      await loadConfig(true);
      onToast("已安全更新该项目在 ~/.claude.json 中的 MCP 启用状态", "success");
    } catch (err) {
      onToast(`更新全局 MCP 禁用列表失败: ${String(err)}`, "error");
    } finally {
      setSavingMcp(false);
    }
  };

  const toggleSingleGlobalMcp = (server: McpServerView) => {
    const curDisabled = new Set(
      config.globalMcps.filter((m) => !m.enabled).map((m) => m.name)
    );
    if (server.enabled) curDisabled.add(server.name);
    else curDisabled.delete(server.name);
    updateGlobalDisabled(Array.from(curDisabled));
  };

  const setGroupGlobalMcp = (groupKey: string, enable: boolean) => {
    const groupServers = groupedGlobalMcps[groupKey] ?? [];
    if (groupServers.length === 0) return;
    const curDisabled = new Set(
      config.globalMcps.filter((m) => !m.enabled).map((m) => m.name)
    );
    for (const s of groupServers) {
      if (enable) curDisabled.delete(s.name);
      else curDisabled.add(s.name);
    }
    const label = MCP_GROUP_LABELS[groupKey]?.label ?? groupKey;
    onConfirm({
      title: `${enable ? "整组启用" : "整组禁用"}「${label}」`,
      description: `将修改 ~/.claude.json 中当前项目的 disabledMcpServers（写入前自动备份到 ~/.claude.json.ai-pm.bak），影响 ${groupServers.length} 个全局 MCP。\n\n仅对当前项目生效，不会影响其他项目或全局定义。`,
      confirmLabel: enable ? "整组启用" : "整组禁用",
      onConfirm: () => updateGlobalDisabled(Array.from(curDisabled)),
    });
  };

  const toggleProjectMcp = (server: McpServerView) => {
    // Re-enabling clears the server from every layer that disabled it (shared/local/~/.claude.json)
    if (!server.enabled) {
      api
        .toggleProjectMcpjsonServer(projectId, server.name, true, "shared")
        .then(async (msg) => {
          await loadConfig(true);
          onToast(msg, "success");
        })
        .catch((err) => onToast(`启用失败: ${String(err)}`, "error"));
      return;
    }

    onConfirm({
      title: `禁用项目 MCP「${server.name}」`,
      description: "选择将该项禁用记录写入哪个配置文件：",
      confirmLabel: "禁用",
      choices: [
        {
          value: "shared",
          label: ".claude/settings.json（项目共享，默认）",
          description: "团队成员共享该项目的 MCP 开关",
        },
        {
          value: "local",
          label: ".claude/settings.local.json（仅本机生效）",
          description: "不污染仓库共享配置",
        },
      ],
      defaultChoice: "shared",
      onConfirm: async (picked) => {
        try {
          const msg = await api.toggleProjectMcpjsonServer(
            projectId,
            server.name,
            false,
            (picked as "shared" | "local") ?? "shared"
          );
          await loadConfig(true);
          onToast(msg, "success");
        } catch (err) {
          onToast(`更新失败: ${String(err)}`, "error");
        }
      },
    });
  };

  const handleAddProjectMcp = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const args = mcpArgs
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const msg = await api.upsertProjectMcpServer(projectId, {
        name: mcpName.trim(),
        transport: mcpTransport,
        command: mcpTransport === "stdio" ? mcpCommand.trim() : undefined,
        args: mcpTransport === "stdio" ? args : undefined,
        url: mcpTransport !== "stdio" ? mcpUrl.trim() : undefined,
      });
      setMcpName("");
      setMcpCommand("");
      setMcpArgs("");
      setMcpUrl("");
      setShowAddMcp(false);
      mcpDrafts.delete(projectId);
      await loadConfig(true);
      onToast(msg, "success");
    } catch (err) {
      onToast(`添加项目 MCP 失败: ${String(err)}`, "error");
    }
  };

  const openSkillPicker = async () => {
    setSkillModalOpen(true);
    try {
      const list = await api.listGlobalSkills();
      setGlobalSkills(list);
    } catch (err) {
      onToast(`读取全局 Skill 库失败: ${String(err)}`, "error");
    }
  };

  const enabledGlobalCount = config.globalMcps.filter((m) => m.enabled).length;

  return (
    <div className="space-y-5">
      {/* 1. Global MCP Per-Project Switches (Desensitized) */}
      <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
              <Plug className="h-4 w-4 text-sky-500" />
              全局 MCP 在本项目的生效状态（已脱敏）
            </h2>
            <p className="mt-0.5 text-xs text-[var(--text-muted)]">
              已启用 <strong className="font-mono">{enabledGlobalCount}</strong> /{" "}
              <span className="font-mono">{config.globalMcps.length}</span> 个全局
              MCP · 仅展示名称与连接方式，绝不读取或显示 API Key / Token；改动仅作用于本项目且自动备份{" "}
              <code className="font-mono">~/.claude.json.ai-pm.bak</code>
            </p>
          </div>
          {savingMcp && (
            <span className="text-xs text-sky-600 dark:text-sky-400">
              正在保存...
            </span>
          )}
        </div>

        {!config.claudeJsonExists || config.globalMcps.length === 0 ? (
          <p className="py-3 text-xs text-[var(--text-muted)]">
            未在 ~/.claude.json 中检测到全局 MCP 作用域配置。
          </p>
        ) : (
          <div className="space-y-4">
            {(["general", "qcc", "finance"] as const).map((groupKey) => {
              const list = groupedGlobalMcps[groupKey] ?? [];
              if (list.length === 0) return null;
              const enabledInGroup = list.filter((m) => m.enabled).length;
              const meta = MCP_GROUP_LABELS[groupKey];
              return (
                <div
                  key={groupKey}
                  className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3"
                >
                  <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <span className="text-xs font-semibold text-[var(--text-primary)]">
                        {meta.label}
                      </span>
                      <span className="ml-2 font-mono text-[11px] text-[var(--text-muted)]">
                        {enabledInGroup}/{list.length} 启用
                      </span>
                      <span className="ml-2 hidden text-[11px] text-[var(--text-muted)] sm:inline">
                        · {meta.hint}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        disabled={savingMcp || enabledInGroup === list.length}
                        onClick={() => setGroupGlobalMcp(groupKey, true)}
                        className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-0.5 text-[11px] font-medium text-emerald-600 hover:bg-emerald-500/10 disabled:opacity-40 dark:text-emerald-400"
                      >
                        整组启用
                      </button>
                      <button
                        disabled={savingMcp || enabledInGroup === 0}
                        onClick={() => setGroupGlobalMcp(groupKey, false)}
                        className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-0.5 text-[11px] font-medium text-amber-600 hover:bg-amber-500/10 disabled:opacity-40 dark:text-amber-400"
                      >
                        整组禁用
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                    {list.map((srv) => (
                      <label
                        key={srv.name}
                        className={`flex cursor-pointer items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs transition ${
                          srv.enabled
                            ? "border-emerald-500/25 bg-[var(--surface-panel)]"
                            : "border-[var(--border-hairline)] bg-[var(--surface-subtle)]/50 opacity-65"
                        }`}
                        title={`${srv.name} (${srv.transport}) · ${srv.targetSummary}`}
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <input
                            type="checkbox"
                            checked={srv.enabled}
                            disabled={savingMcp}
                            onChange={() => toggleSingleGlobalMcp(srv)}
                            className="rounded accent-emerald-600"
                          />
                          <span className="truncate font-mono text-[11px] text-[var(--text-primary)]">
                            {srv.name}
                          </span>
                        </div>
                        <span className="shrink-0 rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                          {srv.transport}
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 2. Project-local .mcp.json + Project Skills Grid */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        {/* Project .mcp.json */}
        <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                项目级 MCP（.mcp.json）
              </h2>
              <p className="text-xs text-[var(--text-muted)]">
                仅在打开当前项目时生效的专属 MCP 作用域定义
              </p>
            </div>
            <button
              onClick={() => setShowAddMcp((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
            >
              <Plus className="h-3.5 w-3.5" />
              新增 MCP
            </button>
          </div>

          {showAddMcp && (
            <form
              onSubmit={handleAddProjectMcp}
              className="mb-3 space-y-2 rounded-lg border border-sky-500/35 bg-[var(--surface-base)] p-3 text-xs"
            >
              <div className="flex gap-2">
                <input
                  required
                  value={mcpName}
                  onChange={(e) => setMcpName(e.target.value)}
                  placeholder="服务名（如 postgres）"
                  className="flex-1 rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 focus:border-sky-500 focus:outline-none"
                />
                <select
                  value={mcpTransport}
                  onChange={(e) =>
                    setMcpTransport(e.target.value as "stdio" | "http" | "sse")
                  }
                  className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1"
                >
                  <option value="stdio">stdio</option>
                  <option value="http">http</option>
                  <option value="sse">sse</option>
                </select>
              </div>
              {mcpTransport === "stdio" ? (
                <div className="grid grid-cols-2 gap-2">
                  <input
                    required
                    value={mcpCommand}
                    onChange={(e) => setMcpCommand(e.target.value)}
                    placeholder="命令（如 npx / uvx）"
                    className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 font-mono"
                  />
                  <input
                    value={mcpArgs}
                    onChange={(e) => setMcpArgs(e.target.value)}
                    placeholder="参数（空格分隔）"
                    className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 font-mono"
                  />
                </div>
              ) : (
                <input
                  required
                  value={mcpUrl}
                  onChange={(e) => setMcpUrl(e.target.value)}
                  placeholder="服务 URL（如 http://localhost:8080/mcp）"
                  className="w-full rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 font-mono"
                />
              )}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setShowAddMcp(false);
                    setMcpName("");
                    setMcpCommand("");
                    setMcpArgs("");
                    setMcpUrl("");
                    mcpDrafts.delete(projectId);
                  }}
                  className="rounded px-2 py-1 text-[var(--text-muted)]"
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="rounded bg-sky-600 px-3 py-1 font-medium text-white hover:bg-sky-700"
                >
                  写入 .mcp.json
                </button>
              </div>
            </form>
          )}

          {config.projectMcps.length === 0 ? (
            <p className="py-5 text-center text-xs text-[var(--text-muted)]">
              当前项目尚未配置 .mcp.json
            </p>
          ) : (
            <div className="space-y-1.5">
              {config.projectMcps.map((srv) => (
                <div
                  key={srv.name}
                  className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs"
                >
                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      checked={srv.enabled}
                      onChange={() => toggleProjectMcp(srv)}
                      className="rounded accent-emerald-600"
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono font-medium text-[var(--text-primary)]">
                          {srv.name}
                        </span>
                        <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                          {srv.transport}
                        </span>
                      </div>
                      <div className="truncate font-mono text-[11px] text-[var(--text-muted)]">
                        {srv.targetSummary}
                      </div>
                    </div>
                  </label>
                  <button
                    onClick={() =>
                      onConfirm({
                        title: `从 .mcp.json 移除「${srv.name}」`,
                        description: `将从 ${projectPath}\\.mcp.json 删除该 MCP 定义。`,
                        confirmLabel: "移除",
                        danger: true,
                        onConfirm: async () => {
                          const msg = await api.removeProjectMcpServer(
                            projectId,
                            srv.name
                          );
                          await loadConfig(true);
                          onToast(msg, "info");
                        },
                      })
                    }
                    className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Project Skills / Commands / Agents */}
        <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
          <div className="mb-3 flex items-center justify-between gap-2">
            <div>
              <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                <Sparkles className="h-4 w-4 text-violet-500" />
                项目技能与命令（.claude/）
              </h2>
              <p className="text-xs text-[var(--text-muted)]">
                Skills {config.projectSkills.length} · Commands{" "}
                {config.projectCommands.length} · Agents{" "}
                {config.projectAgents.length}
              </p>
            </div>
            <button
              onClick={openSkillPicker}
              className="inline-flex items-center gap-1 rounded-lg bg-violet-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-violet-700"
            >
              <Download className="h-3.5 w-3.5" />
              从全局库引入
            </button>
          </div>

          {config.projectSkills.length === 0 &&
          config.projectCommands.length === 0 &&
          config.projectAgents.length === 0 ? (
            <p className="py-5 text-center text-xs text-[var(--text-muted)]">
              当前项目暂无专属 Skill、Command 或 Agent（全局技能默认可用）
            </p>
          ) : (
            <div className="max-h-72 space-y-1.5 overflow-y-auto pr-1">
              {[
                ...config.projectSkills,
                ...config.projectCommands,
                ...config.projectAgents,
              ].map((item) => (
                <div
                  key={`${item.kind}:${item.dirName}`}
                  className="flex items-start justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                          item.kind === "skill"
                            ? "bg-violet-500/15 text-violet-600 dark:text-violet-300"
                            : item.kind === "command"
                            ? "bg-sky-500/15 text-sky-600 dark:text-sky-300"
                            : "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300"
                        }`}
                      >
                        {item.kind}
                      </span>
                      <span className="truncate font-mono font-medium text-[var(--text-primary)]">
                        {item.dirName}
                      </span>
                    </div>
                    {item.description && (
                      <p className="mt-1 line-clamp-2 text-[11px] text-[var(--text-secondary)]">
                        {item.description}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      onClick={() =>
                        api
                          .openInEditor(item.entryPath)
                          .catch((e) => onToast(String(e), "error"))
                      }
                      title="在编辑器中打开"
                      className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-sky-500"
                    >
                      <Code2 className="h-3.5 w-3.5" />
                    </button>
                    {item.kind === "skill" && (
                      <button
                        onClick={() =>
                          onConfirm({
                            title: `移除项目技能副本「${item.dirName}」`,
                            description: `将删除该项目目录下的 .claude/skills/${item.dirName}（绝不会影响 ~/.claude/skills/ 中的全局技能）。`,
                            confirmLabel: "移除副本",
                            danger: true,
                            onConfirm: async () => {
                              const msg = await api.removeProjectSkill(
                                projectId,
                                item.dirName
                              );
                              await loadConfig(true);
                              onToast(msg, "info");
                            },
                          })
                        }
                        title="移除项目技能副本"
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
        </section>
      </div>

      {/* 3. Settings Files Summary */}
      <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
        <h2 className="mb-3 flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
          <Settings2 className="h-4 w-4 text-[var(--text-muted)]" />
          项目级 .claude/settings 摘要
        </h2>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {[config.sharedSettings, config.localSettings].map((sf) => (
            <div
              key={sf.relativePath}
              className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3 text-xs"
            >
              <div className="flex items-center justify-between">
                <span className="font-mono font-medium text-[var(--text-primary)]">
                  {sf.relativePath}
                </span>
                {sf.exists ? (
                  <button
                    onClick={() =>
                      api
                        .openInEditor(sf.fullPath)
                        .catch((e) => onToast(String(e), "error"))
                    }
                    className="inline-flex items-center gap-1 text-[11px] text-sky-600 hover:underline dark:text-sky-400"
                  >
                    <Code2 className="h-3 w-3" />
                    打开
                  </button>
                ) : (
                  <span className="text-[11px] text-[var(--text-muted)]">
                    未创建
                  </span>
                )}
              </div>
              {sf.exists && (
                <div className="mt-2 space-y-1 text-[11px] text-[var(--text-secondary)]">
                  <div>
                    配置项：
                    <span className="font-mono">
                      {sf.topLevelKeys.join(", ") || "空"}
                    </span>
                  </div>
                  {(sf.allowPermissionCount > 0 ||
                    sf.denyPermissionCount > 0) && (
                    <div>
                      权限规则：允许 {sf.allowPermissionCount} 条 · 拒绝{" "}
                      {sf.denyPermissionCount} 条
                    </div>
                  )}
                  {sf.enabledPlugins.length > 0 && (
                    <div>启用插件：{sf.enabledPlugins.join(", ")}</div>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* Global Skill Picker Modal */}
      {skillModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-6 backdrop-blur-[2px]"
          onClick={() => setSkillModalOpen(false)}
        >
          <div
            className="flex max-h-[80vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
              <div>
                <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                  从全局 Skill 库引入到当前项目
                </h3>
                <p className="text-[11px] text-[var(--text-muted)]">
                  共扫描到 {globalSkills.length} 个有效全局技能（将完整复制到项目{" "}
                  <code className="font-mono">.claude/skills/</code>）
                </p>
              </div>
              <button
                onClick={() => setSkillModalOpen(false)}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="border-b border-[var(--border-hairline)] p-3">
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  autoFocus
                  value={skillSearch}
                  onChange={(e) => setSkillSearch(e.target.value)}
                  placeholder="搜索技能名称或描述..."
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1.5 pr-3 pl-8 text-xs text-[var(--text-primary)] focus:border-sky-500 focus:outline-none"
                />
              </div>
            </div>

            <div className="flex-1 divide-y divide-[var(--border-hairline)] overflow-y-auto p-2">
              {filteredGlobalSkills.map((sk) => {
                const alreadyIn = installedSkillNames.has(sk.dirName);
                return (
                  <div
                    key={sk.dirName}
                    className="flex items-start justify-between gap-3 px-2.5 py-2.5 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="font-mono font-medium text-[var(--text-primary)]">
                        {sk.dirName}
                      </div>
                      {sk.description && (
                        <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--text-secondary)]">
                          {sk.description}
                        </p>
                      )}
                    </div>
                    <button
                      disabled={alreadyIn}
                      onClick={async () => {
                        try {
                          const msg = await api.importGlobalSkill(
                            projectId,
                            sk.dirName
                          );
                          await loadConfig(true);
                          onToast(msg, "success");
                        } catch (err) {
                          onToast(`引入失败: ${String(err)}`, "error");
                        }
                      }}
                      className={`shrink-0 rounded-md px-2.5 py-1 text-xs font-medium ${
                        alreadyIn
                          ? "bg-[var(--surface-subtle)] text-[var(--text-muted)]"
                          : "bg-violet-600 text-white hover:bg-violet-700"
                      }`}
                    >
                      {alreadyIn ? "已在项目内" : "复制到项目"}
                    </button>
                  </div>
                );
              })}
              {filteredGlobalSkills.length === 0 && (
                <div className="flex flex-col items-center py-10 text-xs text-[var(--text-muted)]">
                  <ShieldAlert className="mb-1.5 h-5 w-5 opacity-60" />
                  没有匹配的全局技能
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
