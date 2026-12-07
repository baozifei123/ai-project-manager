import {
  CheckCircle2,
  CopyPlus,
  ExternalLink,
  FileText,
  FolderPlus,
  Package,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import type { McpServerView, ProjectAgyProfile, SkillItemInfo } from "../../types";
import type { ConfirmState } from "../ConfirmModal";

type AgySubTab = "instructions" | "skills" | "mcp" | "plugins";

export function AgyConfigWorkspace({
  projectPath,
  onConfirm,
  onToast,
}: {
  projectPath: string;
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [profile, setProfile] = useState<ProjectAgyProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [subTab, setSubTab] = useState<AgySubTab>("instructions");
  const [skillQuery, setSkillQuery] = useState("");
  const [newRuleName, setNewRuleName] = useState("");
  const [previewDoc, setPreviewDoc] = useState<{ title: string; content: string } | null>(null);

  // Add MCP form
  const [mcpScope, setMcpScope] = useState<"project" | "global">("project");
  const [mcpName, setMcpName] = useState("");
  const [mcpTransport, setMcpTransport] = useState<"stdio" | "http">("stdio");
  const [mcpCommand, setMcpCommand] = useState("");
  const [mcpArgs, setMcpArgs] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");

  // Install plugin input
  const [pluginInstallTarget, setPluginInstallTarget] = useState("");

  const loadProfile = useCallback(async () => {
    setLoading(true);
    try {
      const p = await api.getProjectAgyProfile(projectPath);
      setProfile(p);
    } catch (err) {
      onToast(`加载反重力配置失败: ${String(err)}`, "error");
    } finally {
      setLoading(false);
    }
  }, [projectPath, onToast]);

  useEffect(() => {
    loadProfile();
  }, [loadProfile]);

  const handlePreviewMd = async (title: string, fullPath: string) => {
    try {
      const content = await api.readAiMarkdownPreview(fullPath);
      setPreviewDoc({ title, content });
    } catch (err) {
      onToast(`预览失败: ${String(err)}`, "error");
    }
  };

  const handleCreateRule = async (target: "gemini_md" | "agents_md" | "rule") => {
    if (target === "rule" && !newRuleName.trim()) {
      onToast("请先输入规则文件名（如 rust-style）", "info");
      return;
    }
    setBusy(true);
    try {
      const created = await api.createAgyRuleFile(
        projectPath,
        target,
        target === "rule" ? newRuleName.trim() : null
      );
      if (target === "rule") setNewRuleName("");
      onToast(`已创建：${created}`, "success");
      await loadProfile();
    } catch (err) {
      onToast(`创建失败: ${String(err)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  const handleAddMcp = async () => {
    const cleanName = mcpName.trim();
    if (!cleanName) {
      onToast("请输入 MCP 服务名称", "info");
      return;
    }
    let configJson: Record<string, unknown>;
    if (mcpTransport === "http") {
      if (!mcpUrl.trim()) {
        onToast("请输入 HTTP MCP 地址", "info");
        return;
      }
      configJson = { url: mcpUrl.trim() };
    } else {
      if (!mcpCommand.trim()) {
        onToast("请输入启动命令（如 npx / node / python）", "info");
        return;
      }
      const args = mcpArgs
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      configJson = { command: mcpCommand.trim(), args };
    }
    setBusy(true);
    try {
      await api.upsertAgyMcpServer(projectPath, mcpScope, cleanName, configJson);
      setMcpName("");
      setMcpCommand("");
      setMcpArgs("");
      setMcpUrl("");
      onToast(`已保存反重力 MCP：${cleanName}`, "success");
      await loadProfile();
    } catch (err) {
      onToast(`保存 MCP 失败: ${String(err)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  const filteredGlobalSkills = useMemo(() => {
    if (!profile) return [];
    const projNames = new Set(profile.projectSkills.map((s) => s.dirName.toLowerCase()));
    const q = skillQuery.trim().toLowerCase();
    return profile.globalSkills.filter((s) => {
      if (projNames.has(s.dirName.toLowerCase())) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.dirName.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q)
      );
    });
  }, [profile, skillQuery]);

  if (loading && !profile) {
    return (
      <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-6 text-xs text-[var(--text-muted)]">
        正在扫描反重力配置（GEMINI.md / AGENTS.md / .agents/ / ~/.gemini/config/）...
      </div>
    );
  }

  if (!profile) {
    return null;
  }

  const renderMcpList = (items: McpServerView[], scope: "project" | "global") => {
    if (items.length === 0) {
      return (
        <p className="py-3 text-xs text-[var(--text-muted)]">
          暂无 {scope === "project" ? "项目 (.agents/mcp_config.json)" : "全局 (~/.gemini/config/mcp_config.json)"} MCP 服务。
        </p>
      );
    }
    return (
      <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)]">
        {items.map((m) => (
          <div
            key={`${scope}-${m.name}`}
            className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="font-mono font-semibold text-[var(--text-primary)]">
                  {m.name}
                </span>
                <span className="rounded bg-indigo-500/12 px-1.5 py-0.5 font-mono text-[10px] text-indigo-600 dark:text-indigo-300">
                  {m.transport}
                </span>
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
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await api.toggleAgyMcpServer(projectPath, scope, m.name, !m.enabled);
                    await loadProfile();
                    onToast(`${m.enabled ? "已禁用" : "已启用"} ${m.name}`, "success");
                  } catch (err) {
                    onToast(`切换失败: ${String(err)}`, "error");
                  } finally {
                    setBusy(false);
                  }
                }}
                className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
              >
                {m.enabled ? "禁用" : "启用"}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  onConfirm({
                    title: `移除反重力 MCP「${m.name}」`,
                    description: `将从 ${scope === "project" ? ".agents/mcp_config.json" : "~/.gemini/config/mcp_config.json"} 移除该 MCP 配置（自动备份 .ai-pm.bak）。`,
                    confirmLabel: "移除",
                    danger: true,
                    onConfirm: async () => {
                      await api.removeAgyMcpServer(projectPath, scope, m.name);
                      await loadProfile();
                      onToast(`已移除 ${m.name}`, "success");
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
    );
  };

  const renderSkillRow = (s: SkillItemInfo, isProject: boolean) => (
    <div
      key={`${s.scope}-${s.dirName}`}
      className="flex items-start justify-between gap-3 px-3.5 py-2.5 text-xs"
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="font-semibold text-[var(--text-primary)]">{s.name}</span>
          <span className="font-mono text-[10px] text-[var(--text-muted)]">
            {s.dirName}
          </span>
        </div>
        {s.description && (
          <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--text-muted)]">
            {s.description}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={() => handlePreviewMd(s.name, s.entryPath)}
          className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        >
          预览
        </button>
        {isProject ? (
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
                  await loadProfile();
                  onToast(`已移除 .agents/skills/${s.dirName}`, "success");
                },
              })
            }
            className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await api.importSkillToAgyProject(projectPath, s.entryPath);
                await loadProfile();
                onToast(`已导入 ${s.name} 到项目 .agents/skills/`, "success");
              } catch (err) {
                onToast(`导入失败: ${String(err)}`, "error");
              } finally {
                setBusy(false);
              }
            }}
            className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-indigo-700"
          >
            <Plus className="h-3 w-3" />
            导入项目
          </button>
        )}
      </div>
    </div>
  );

  return (
    <div data-testid="agy-config-workspace" className="space-y-4">
      {/* Header & Cross-Engine Sync Bar */}
      <div className="rounded-xl border border-indigo-500/25 bg-indigo-500/[0.04] p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Sparkles className="h-4 w-4 text-indigo-500" />
            <span className="text-sm font-semibold text-[var(--text-primary)]">
              反重力 CLI (agy) 配置工作台
            </span>
            <span
              className={`rounded-full px-2 py-0.5 font-mono text-[10.5px] font-medium ${
                profile.cliStatus.available
                  ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300"
                  : "bg-amber-500/15 text-amber-700 dark:text-amber-300"
              }`}
            >
              {profile.cliStatus.available
                ? `agy v${profile.cliStatus.version ?? "已就绪"}`
                : "未检测到 agy.exe"}
            </span>
            {profile.hasGeminiMd && (
              <span className="inline-flex items-center gap-1 rounded-full bg-indigo-500/15 px-2 py-0.5 text-[10.5px] font-medium text-indigo-600 dark:text-indigo-300">
                <CheckCircle2 className="h-3 w-3" />
                GEMINI.md
              </span>
            )}
            {profile.hasAgentsMd && (
              <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/15 px-2 py-0.5 text-[10.5px] font-medium text-sky-600 dark:text-sky-300">
                <CheckCircle2 className="h-3 w-3" />
                AGENTS.md
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  const rep = await api.syncClaudeSkillsToAgy(projectPath);
                  onToast(rep.message, "success");
                  await loadProfile();
                } catch (err) {
                  onToast(`同步失败: ${String(err)}`, "error");
                } finally {
                  setBusy(false);
                }
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-indigo-500/35 bg-[var(--surface-panel)] px-2.5 py-1 text-[11px] font-medium text-indigo-700 hover:bg-indigo-500/10 dark:text-indigo-300"
            >
              <CopyPlus className="h-3 w-3" />
              从 Claude 同步 Skills
              {profile.claudeSyncableSkillsCount > 0 && (
                <span className="font-mono">({profile.claudeSyncableSkillsCount})</span>
              )}
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  const rep = await api.syncClaudeMcpsToAgy(projectPath, "project");
                  onToast(rep.message, "success");
                  await loadProfile();
                } catch (err) {
                  onToast(`同步 MCP 失败: ${String(err)}`, "error");
                } finally {
                  setBusy(false);
                }
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-indigo-500/35 bg-[var(--surface-panel)] px-2.5 py-1 text-[11px] font-medium text-indigo-700 hover:bg-indigo-500/10 dark:text-indigo-300"
            >
              <Plug className="h-3 w-3" />
              同步项目 MCP
              {profile.claudeSyncableMcpCount > 0 && (
                <span className="font-mono">({profile.claudeSyncableMcpCount})</span>
              )}
            </button>

            <button
              type="button"
              disabled={loading}
              onClick={loadProfile}
              className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
              title="刷新反重力配置"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>
      </div>

      {/* Sub-tabs */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-hairline)] pb-2">
        {(
          [
            ["instructions", `指令与规则 (${profile.rules.length})`, FileText],
            [
              "skills",
              `Skills (项目 ${profile.projectSkills.length} / 全局 ${profile.globalSkills.length})`,
              Sparkles,
            ],
            [
              "mcp",
              `MCP 服务 (${profile.projectMcpServers.length + profile.globalMcpServers.length})`,
              Plug,
            ],
            ["plugins", `插件 (${profile.plugins.length})`, Package],
          ] as const
        ).map(([id, label, Icon]) => {
          const active = subTab === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => setSubTab(id)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                active
                  ? "bg-indigo-600 text-white shadow-xs"
                  : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </button>
          );
        })}
      </div>

      {/* Sub-tab 1: Instructions & Rules */}
      {subTab === "instructions" && (
        <div className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
          <div className="flex flex-wrap items-center gap-2">
            {!profile.hasGeminiMd && (
              <button
                type="button"
                disabled={busy}
                onClick={() => handleCreateRule("gemini_md")}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
              >
                <Plus className="h-3.5 w-3.5" />
                新建 GEMINI.md
              </button>
            )}
            {!profile.hasAgentsMd && (
              <button
                type="button"
                disabled={busy}
                onClick={() => handleCreateRule("agents_md")}
                className="inline-flex items-center gap-1 rounded-lg border border-indigo-500/40 bg-indigo-500/10 px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-500/20 dark:text-indigo-300"
              >
                <Plus className="h-3.5 w-3.5" />
                新建通用 AGENTS.md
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
                <FolderPlus className="h-3.5 w-3.5 text-indigo-500" />
                创建 .agents/rules/
              </button>
            </div>
          </div>

          {profile.rules.length === 0 ? (
            <p className="py-4 text-xs text-[var(--text-muted)]">
              尚未发现 GEMINI.md、AGENTS.md 或 .agents/rules/ 规则文件。
            </p>
          ) : (
            <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)]">
              {profile.rules.map((r) => (
                <div
                  key={r.fullPath}
                  className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="font-mono font-semibold text-[var(--text-primary)]">
                        {r.relPath}
                      </span>
                      <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                        {r.scope === "global_rule" ? "全局" : "项目"}
                      </span>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => handlePreviewMd(r.relPath, r.fullPath)}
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
                              await loadProfile();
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
      )}

      {/* Sub-tab 2: Skills */}
      {subTab === "skills" && (
        <div className="space-y-4">
          <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
            <h3 className="mb-2 text-xs font-semibold text-[var(--text-primary)]">
              项目专属 Skills（.agents/skills/ · {profile.projectSkills.length}）
            </h3>
            {profile.projectSkills.length === 0 ? (
              <p className="py-3 text-xs text-[var(--text-muted)]">
                暂无项目级 .agents/skills；可直接从下方全局技能导入，或点击顶部「从 Claude 同步 Skills」。
              </p>
            ) : (
              <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)]">
                {profile.projectSkills.map((s) => renderSkillRow(s, true))}
              </div>
            )}
          </div>

          <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                反重力全局技能库（~/.gemini/config/skills & ~/.gemini/skills · {filteredGlobalSkills.length}）
              </h3>
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  type="text"
                  value={skillQuery}
                  onChange={(e) => setSkillQuery(e.target.value)}
                  placeholder="筛选全局 Skill..."
                  className="w-52 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1 pr-2.5 pl-8 text-xs text-[var(--text-primary)]"
                />
              </div>
            </div>
            <div className="max-h-72 divide-y divide-[var(--border-hairline)] overflow-y-auto rounded-lg border border-[var(--border-hairline)]">
              {filteredGlobalSkills.length === 0 ? (
                <p className="p-3 text-xs text-[var(--text-muted)]">
                  没有匹配的全局 Skill。
                </p>
              ) : (
                filteredGlobalSkills.slice(0, 60).map((s) => renderSkillRow(s, false))
              )}
            </div>
          </div>
        </div>
      )}

      {/* Sub-tab 3: MCP */}
      {subTab === "mcp" && (
        <div className="space-y-4">
          <div className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                新增 / 更新反重力 MCP 服务
              </h3>
              <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setMcpScope("project")}
                  className={`rounded-md px-2.5 py-1 font-medium ${
                    mcpScope === "project"
                      ? "bg-indigo-600 text-white"
                      : "text-[var(--text-secondary)]"
                  }`}
                >
                  项目 .agents/mcp_config.json
                </button>
                <button
                  type="button"
                  onClick={() => setMcpScope("global")}
                  className={`rounded-md px-2.5 py-1 font-medium ${
                    mcpScope === "global"
                      ? "bg-indigo-600 text-white"
                      : "text-[var(--text-secondary)]"
                  }`}
                >
                  全局 ~/.gemini/config/mcp_config.json
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-3">
              <input
                type="text"
                value={mcpName}
                onChange={(e) => setMcpName(e.target.value)}
                placeholder="服务名称 (如 filesystem)"
                className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-mono text-xs"
              />
              <select
                value={mcpTransport}
                onChange={(e) => setMcpTransport(e.target.value as "stdio" | "http")}
                className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs"
              >
                <option value="stdio">stdio（本地命令）</option>
                <option value="http">http（Streamable HTTP）</option>
              </select>
              {mcpTransport === "stdio" ? (
                <input
                  type="text"
                  value={mcpCommand}
                  onChange={(e) => setMcpCommand(e.target.value)}
                  placeholder="command (如 npx)"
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
            <div className="flex flex-wrap items-center gap-2">
              {mcpTransport === "stdio" && (
                <input
                  type="text"
                  value={mcpArgs}
                  onChange={(e) => setMcpArgs(e.target.value)}
                  placeholder="args（空格分隔，如 -y @modelcontextprotocol/server-filesystem .）"
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-mono text-xs"
                />
              )}
              <button
                type="button"
                disabled={busy}
                onClick={handleAddMcp}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
              >
                <Plus className="h-3.5 w-3.5" />
                保存 MCP
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    const rep = await api.syncClaudeMcpsToAgy(projectPath, "global");
                    onToast(rep.message, "success");
                    await loadProfile();
                  } catch (err) {
                    onToast(`同步全局 MCP 失败: ${String(err)}`, "error");
                  } finally {
                    setBusy(false);
                  }
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
              >
                同步全局 Claude MCP
              </button>
            </div>
          </div>

          <div className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
            <h3 className="text-xs font-semibold text-[var(--text-primary)]">
              项目 MCP（.agents/mcp_config.json · {profile.projectMcpServers.length}）
            </h3>
            {renderMcpList(profile.projectMcpServers, "project")}

            <h3 className="pt-2 text-xs font-semibold text-[var(--text-primary)]">
              全局 MCP（~/.gemini/config/mcp_config.json · {profile.globalMcpServers.length}）
            </h3>
            {renderMcpList(profile.globalMcpServers, "global")}
          </div>
        </div>
      )}

      {/* Sub-tab 4: Plugins */}
      {subTab === "plugins" && (
        <div className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={pluginInstallTarget}
              onChange={(e) => setPluginInstallTarget(e.target.value)}
              placeholder="输入插件名或 plugin@marketplace"
              className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 font-mono text-xs"
            />
            <button
              type="button"
              disabled={busy || !pluginInstallTarget.trim()}
              onClick={async () => {
                setBusy(true);
                try {
                  const out = await api.runAgyPluginAction(
                    "install",
                    pluginInstallTarget.trim()
                  );
                  setPluginInstallTarget("");
                  onToast(out, "success");
                  await loadProfile();
                } catch (err) {
                  onToast(`安装失败: ${String(err)}`, "error");
                } finally {
                  setBusy(false);
                }
              }}
              className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-40"
            >
              安装插件
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  const out = await api.runAgyPluginAction("import_claude");
                  onToast(out, "success");
                  await loadProfile();
                } catch (err) {
                  onToast(`导入失败: ${String(err)}`, "error");
                } finally {
                  setBusy(false);
                }
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-indigo-500/35 bg-indigo-500/10 px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-500/20 dark:text-indigo-300"
            >
              <CopyPlus className="h-3.5 w-3.5" />
              从 Claude 导入插件
            </button>
          </div>

          {profile.plugins.length === 0 ? (
            <p className="py-4 text-xs text-[var(--text-muted)]">
              当前未安装反重力插件（或 `agy plugin list` 为空）。可点击上方「从 Claude 导入插件」直接迁移。
            </p>
          ) : (
            <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)]">
              {profile.plugins.map((pl) => (
                <div
                  key={pl.name}
                  className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-[var(--text-primary)]">
                        {pl.name}
                      </span>
                      {pl.version && (
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">
                          v{pl.version}
                        </span>
                      )}
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] ${
                          pl.enabled
                            ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300"
                            : "bg-zinc-500/15 text-zinc-500"
                        }`}
                      >
                        {pl.enabled ? "已启用" : "已禁用"}
                      </span>
                    </div>
                    {pl.description && (
                      <p className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                        {pl.description}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        try {
                          await api.runAgyPluginAction(
                            pl.enabled ? "disable" : "enable",
                            pl.name
                          );
                          await loadProfile();
                          onToast(
                            `${pl.enabled ? "已禁用" : "已启用"}插件 ${pl.name}`,
                            "success"
                          );
                        } catch (err) {
                          onToast(`操作失败: ${String(err)}`, "error");
                        } finally {
                          setBusy(false);
                        }
                      }}
                      className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                    >
                      {pl.enabled ? "禁用" : "启用"}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        onConfirm({
                          title: `卸载插件「${pl.name}」`,
                          description: `将通过 agy plugin uninstall ${pl.name} 卸载该插件。`,
                          confirmLabel: "卸载",
                          danger: true,
                          onConfirm: async () => {
                            await api.runAgyPluginAction("uninstall", pl.name);
                            await loadProfile();
                            onToast(`已卸载插件 ${pl.name}`, "success");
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
      )}

      {/* Markdown Preview Modal */}
      {previewDoc && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setPreviewDoc(null)}
        >
          <div
            className="flex max-h-[80vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
              <span className="font-mono text-xs font-semibold text-[var(--text-primary)]">
                {previewDoc.title}
              </span>
              <button
                type="button"
                onClick={() => setPreviewDoc(null)}
                className="rounded-md px-2 py-1 text-xs text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
              >
                关闭
              </button>
            </div>
            <pre className="flex-1 overflow-auto p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap text-[var(--text-primary)]">
              {previewDoc.content}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
