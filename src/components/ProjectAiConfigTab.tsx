import {
  ArrowRightLeft,
  Code2,
  Download,
  FileCode2,
  FileText,
  FolderGit2,
  Layers,
  Lock,
  Plug,
  Plus,
  Search,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Webhook,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import type {
  BehaviorLayerSnapshot,
  McpServerView,
  PluginItemView,
  ProjectAiProfile,
  SkillItemInfo,
  WorkflowItemView,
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

type WriteScope = "local" | "shared";
type WorkspaceTab = "mcp" | "abilities" | "behavior" | "instructions";
type AbilityKind = "skill" | "agent" | "command" | "workflow";
type ImportKind = "skill" | "command" | "agent" | "workflow";

type CreatorState = {
  kind: "agent" | "workflow" | "rule";
  template: string;
  name: string;
  paths: string;
} | null;

const CREATOR_META: Record<
  Exclude<CreatorState, null>["kind"],
  {
    title: string;
    hint: string;
    namePlaceholder: string;
    templates: { value: string; label: string; description: string }[];
  }
> = {
  agent: {
    title: "按模板新建项目 Agent",
    hint: "创建到 .claude/agents/（YAML frontmatter + 职责说明），随后可用编辑器补充 Prompt。",
    namePlaceholder: "如 read-only-auditor",
    templates: [
      {
        value: "reviewer",
        label: "只读审查 Agent",
        description: "工具限定 Read/Grep/Glob/Bash，只输出问题清单",
      },
      {
        value: "implement",
        label: "专项实现 Agent",
        description: "允许 Read/Edit/Write，最小侵入改动",
      },
    ],
  },
  workflow: {
    title: "按模板新建项目 Workflow（Flow）",
    hint: "创建到 .claude/workflows/（含标准 export const meta 与阶段骨架），可直接在 Workflow 工具中运行。",
    namePlaceholder: "如 review-pipeline",
    templates: [
      {
        value: "pipeline",
        label: "多维审查 + 验证流水线",
        description: "pipeline 并行审查每个维度，再逐条验证结论",
      },
      {
        value: "blank",
        label: "空白工作流",
        description: "Analyze -> Implement 两阶段最小骨架",
      },
    ],
  },
  rule: {
    title: "按模板新建项目规则",
    hint: "创建到 .claude/rules/（含 paths 条件 frontmatter 骨架），用编辑器补充约束内容。",
    namePlaceholder: "如 rust-style",
    templates: [
      { value: "empty", label: "空白路径规则", description: "仅含 frontmatter 骨架" },
      {
        value: "rust",
        label: "Rust 源码规则",
        description: "预填 paths: src/**/*.rs",
      },
      {
        value: "ts",
        label: "前端源码规则",
        description: "预填 paths: src/**/*.{ts,tsx}",
      },
    ],
  },
};

const TAB_STORAGE_KEY = "ai-pm-project-ai-workspace-tab-v1";
const SCOPE_STORAGE_KEY = "ai-pm-project-ai-write-scope-v1";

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

const ABILITY_KIND_META: Record<
  AbilityKind,
  { label: string; badge: string; empty: string }
> = {
  skill: {
    label: "Skills",
    badge: "bg-violet-500/15 text-violet-600 dark:text-violet-300",
    empty: "项目暂无专属 Skill（全局技能默认可用）",
  },
  agent: {
    label: "Agents",
    badge: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300",
    empty: "项目暂无专属 Agent 子代理",
  },
  command: {
    label: "Commands",
    badge: "bg-sky-500/15 text-sky-600 dark:text-sky-300",
    empty: "项目暂无专属斜杠命令",
  },
  workflow: {
    label: "Workflows",
    badge: "bg-amber-500/15 text-amber-600 dark:text-amber-300",
    empty: "项目暂无专属工作流（Flow）",
  },
};

const DEFAULT_MODE_OPTIONS = [
  { value: "", label: "继承（未覆盖）" },
  { value: "default", label: "default · 每次询问" },
  { value: "acceptEdits", label: "acceptEdits · 自动接受编辑" },
  { value: "plan", label: "plan · 只读规划模式" },
  { value: "auto", label: "auto · 自动判断" },
  { value: "dontAsk", label: "dontAsk · 不再询问" },
] as const;

const MODEL_OPTIONS = [
  { value: "", label: "继承（未覆盖）" },
  { value: "default", label: "default · 默认模型" },
  { value: "claude-opus-5", label: "claude-opus-5" },
  { value: "claude-sonnet-5", label: "claude-sonnet-5" },
  { value: "claude-haiku-5", label: "claude-haiku-5" },
  { value: "claude-fable-5", label: "claude-fable-5" },
] as const;

const OUTPUT_STYLE_OPTIONS = [
  { value: "", label: "继承（未覆盖）" },
  { value: "Explanatory", label: "Explanatory" },
  { value: "Learning", label: "Learning" },
  { value: "default", label: "default · 默认" },
] as const;

const ALLOW_PERMISSION_PRESETS = [
  "Bash(git status)",
  "Bash(git diff *)",
  "Bash(npm run *)",
  "Bash(npx vitest *)",
  "Bash(cargo test *)",
  "Bash(cargo clippy *)",
] as const;

const DENY_PERMISSION_PRESETS = [
  "Bash(rm -rf *)",
  "Bash(git push --force*)",
  "Bash(git reset --hard*)",
] as const;

function formatBytes(n: number): string {
  if (n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function sourceLabel(source: string): string {
  if (source === "local") return "本机覆盖";
  if (source === "shared") return "项目共享";
  if (source === "global") return "全局";
  return "默认";
}

function sourceBadgeClass(source: string): string {
  if (source === "local")
    return "bg-amber-500/15 text-amber-700 dark:text-amber-300";
  if (source === "shared") return "bg-sky-500/15 text-sky-700 dark:text-sky-300";
  if (source === "global") return "bg-zinc-500/15 text-zinc-600 dark:text-zinc-300";
  return "bg-[var(--surface-subtle)] text-[var(--text-muted)]";
}

function scopeBadgeClass(scope: string): string {
  if (scope === "project") return "bg-sky-500/15 text-sky-700 dark:text-sky-300";
  if (scope === "local") return "bg-amber-500/15 text-amber-700 dark:text-amber-300";
  if (scope === "shared") return "bg-violet-500/15 text-violet-700 dark:text-violet-300";
  return "bg-zinc-500/15 text-zinc-600 dark:text-zinc-300";
}

function scopeLabel(scope: string): string {
  if (scope === "project") return "项目";
  if (scope === "global") return "全局";
  if (scope === "local") return "本机";
  if (scope === "shared") return "共享";
  if (scope === "rule") return "规则";
  return scope;
}

function readStored<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const v = window.localStorage.getItem(key);
    if (v && (allowed as readonly string[]).includes(v)) return v as T;
  } catch {}
  return fallback;
}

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
  const [busy, setBusy] = useState<string | null>(null);

  const [writeScope, setWriteScope] = useState<WriteScope>(() =>
    readStored(SCOPE_STORAGE_KEY, ["local", "shared"] as const, "local")
  );
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>(() =>
    readStored(
      TAB_STORAGE_KEY,
      ["mcp", "abilities", "behavior", "instructions"] as const,
      "mcp"
    )
  );
  const [abilityKind, setAbilityKind] = useState<AbilityKind>("skill");
  const [creator, setCreator] = useState<CreatorState>(null);
  const [ruleDrafts, setRuleDrafts] = useState<{ allow: string; deny: string }>({
    allow: "",
    deny: "",
  });

  // Import picker modal (global library -> project)
  const [importKind, setImportKind] = useState<ImportKind | null>(null);
  const [importSearch, setImportSearch] = useState("");

  // Add project .mcp.json form
  const [showAddMcp, setShowAddMcp] = useState(
    () => mcpDrafts.get(projectId)?.show ?? false
  );
  const [mcpName, setMcpName] = useState(() => mcpDrafts.get(projectId)?.name ?? "");
  const [mcpTransport, setMcpTransport] = useState<"stdio" | "http" | "sse">(
    () => mcpDrafts.get(projectId)?.transport ?? "stdio"
  );
  const [mcpCommand, setMcpCommand] = useState(
    () => mcpDrafts.get(projectId)?.command ?? ""
  );
  const [mcpArgs, setMcpArgs] = useState(() => mcpDrafts.get(projectId)?.args ?? "");
  const [mcpUrl, setMcpUrl] = useState(() => mcpDrafts.get(projectId)?.url ?? "");
  const draftRef = useRef<McpDraft>({
    show: showAddMcp,
    name: mcpName,
    transport: mcpTransport,
    command: mcpCommand,
    args: mcpArgs,
    url: mcpUrl,
  });
  draftRef.current = {
    show: showAddMcp,
    name: mcpName,
    transport: mcpTransport,
    command: mcpCommand,
    args: mcpArgs,
    url: mcpUrl,
  };

  useEffect(
    () => () => {
      mcpDrafts.set(projectId, draftRef.current);
    },
    [projectId]
  );

  useEffect(() => {
    try {
      window.localStorage.setItem(SCOPE_STORAGE_KEY, writeScope);
    } catch {}
  }, [writeScope]);
  useEffect(() => {
    try {
      window.localStorage.setItem(TAB_STORAGE_KEY, workspaceTab);
    } catch {}
  }, [workspaceTab]);

  const loadConfig = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const data = await api.getProjectAiProfile(projectId);
      setConfig(data);
    } catch (err) {
      onToast(`读取项目 AI 配置失败: ${String(err)}`, "error");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadConfig();
    // eslint-disable-next-line react-hooks/exhaustive-deps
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

  const installedByKind = useMemo(() => {
    if (!config) {
      return {
        skill: new Set<string>(),
        command: new Set<string>(),
        agent: new Set<string>(),
        workflow: new Set<string>(),
      };
    }
    return {
      skill: new Set(config.projectSkills.map((s) => s.dirName)),
      command: new Set(config.projectCommands.map((s) => s.dirName)),
      agent: new Set(config.projectAgents.map((s) => s.dirName)),
      workflow: new Set(config.projectWorkflows.map((w) => w.fileName.replace(/\.m?js$/i, ""))),
    };
  }, [config]);

  if (loading && !config) {
    return (
      <div className="py-12 text-center text-xs text-[var(--text-muted)]">
        正在读取项目 AI 配置全景（MCP / 插件 / 能力 / 行为 / 指令）...
      </div>
    );
  }
  if (!config) return null;

  const enabledGlobalCount = config.globalMcps.filter((m) => m.enabled).length;
  const enabledPluginCount = config.plugins.filter((p) => p.effectiveEnabled).length;
  const overriddenPluginCount = config.plugins.filter(
    (p) => p.effectiveSource === "local" || p.effectiveSource === "shared"
  ).length;
  const abilityCounts: Record<AbilityKind, number> = {
    skill: config.projectSkills.length,
    agent: config.projectAgents.length,
    command: config.projectCommands.length,
    workflow: config.projectWorkflows.length,
  };
  const globalAbilityCounts: Record<AbilityKind, number> = {
    skill: config.globalSkills.length,
    agent: config.globalAgents.length,
    command: config.globalCommands.length,
    workflow: config.globalWorkflows.length,
  };
  const writeScopeLabel = writeScope === "local" ? "仅本机 (.local)" : "项目共享";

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
      const args = mcpArgs.trim().split(/\s+/).filter(Boolean);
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

  const togglePlugin = async (plugin: PluginItemView) => {
    setBusy(`plugin:${plugin.id}`);
    try {
      const msg = await api.setProjectPluginEnabled(
        projectId,
        plugin.id,
        !plugin.effectiveEnabled,
        writeScope
      );
      await loadConfig(true);
      onToast(msg, "success");
    } catch (err) {
      onToast(`切换插件失败: ${String(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const restorePluginInheritance = async (plugin: PluginItemView) => {
    setBusy(`plugin:${plugin.id}`);
    try {
      const msg = await api.clearProjectPluginOverride(projectId, plugin.id);
      await loadConfig(true);
      onToast(msg, "success");
    } catch (err) {
      onToast(`恢复继承失败: ${String(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const removeProjectItem = (kind: AbilityKind, itemName: string, label: string) => {
    onConfirm({
      title: `移除项目${ABILITY_KIND_META[kind].label}「${label}」`,
      description: `将从项目 .claude 中删除该${ABILITY_KIND_META[kind].label}副本。\n\n全局库中的同名条目绝不会被改动。`,
      confirmLabel: "移除副本",
      danger: true,
      onConfirm: async () => {
        try {
          const msg = await api.removeProjectItem(projectId, kind, itemName);
          await loadConfig(true);
          onToast(msg, "info");
        } catch (err) {
          onToast(`移除失败: ${String(err)}`, "error");
        }
      },
    });
  };

  const handleImport = async (kind: ImportKind, itemName: string) => {
    setBusy(`import:${kind}:${itemName}`);
    try {
      const msg = await api.importGlobalItem(projectId, kind, itemName);
      await loadConfig(true);
      onToast(msg, "success");
      setImportKind(null);
      setImportSearch("");
    } catch (err) {
      onToast(`引入失败: ${String(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const openLocalMdCreator = () => {
    onConfirm({
      title: "创建本机私有指令 CLAUDE.local.md",
      description:
        "将在项目根目录创建 CLAUDE.local.md（仅本机生效，建议加入 .gitignore）。\n\n若已存在会拒绝覆盖。",
      confirmLabel: "创建",
      onConfirm: async () => {
        try {
          const msg = await api.createProjectLocalMd(projectId);
          await loadConfig(true);
          onToast(msg, "success");
        } catch (err) {
          onToast(`创建失败: ${String(err)}`, "error");
        }
      },
    });
  };

  const commitBehavior = async (patch: {
    defaultMode?: string | null;
    model?: string | null;
    outputStyle?: string | null;
    allowRules?: string[];
    denyRules?: string[];
  }) => {
    setBusy("behavior");
    try {
      const msg = await api.updateProjectBehaviorSettings(projectId, {
        scope: writeScope,
        ...patch,
      });
      await loadConfig(true);
      onToast(msg, "success");
    } catch (err) {
      onToast(`保存项目行为配置失败: ${String(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const targetLayer: BehaviorLayerSnapshot =
    writeScope === "local" ? config.behavior.local : config.behavior.shared;

  const behaviorRow = (
    label: string,
    localVal: string | null,
    sharedVal: string | null,
    globalVal: string | null,
    effective: string | null,
    effectiveSource: string,
    options: readonly { value: string; label: string }[],
    onCommit: (value: string) => void
  ) => {
    const current = writeScope === "local" ? localVal : sharedVal;
    return (
      <div
        key={label}
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-medium text-[var(--text-primary)]">{label}</span>
          <span
            className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${sourceBadgeClass(effectiveSource)}`}
          >
            生效来自{sourceLabel(effectiveSource)}
          </span>
          <span className="text-[11px] text-[var(--text-muted)]">
            全局 {globalVal ?? "继承"} · 共享 {sharedVal ?? "继承"} · 本机{" "}
            {localVal ?? "继承"}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="font-mono text-[11px] text-[var(--text-secondary)]">
            {effective ?? "未设置"}
          </span>
          <select
            data-testid={`ai-behavior-${label}`}
            aria-label={label}
            value={current ?? ""}
            disabled={busy === "behavior"}
            onChange={(e) => onCommit(e.target.value)}
            className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-1 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)] disabled:opacity-50"
          >
            {options.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
            {current !== null && !options.some((o) => o.value === current) && (
              <option value={current}>{current}（当前自定义值）</option>
            )}
          </select>
        </div>
      </div>
    );
  };

  const ruleList = (
    title: string,
    rules: string[],
    kind: "allow" | "deny",
    tone: "emerald" | "rose",
    editable: boolean
  ) => (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between text-[11px] font-medium text-[var(--text-secondary)]">
        <span>
          {title}（{rules.length}）
        </span>
        {rules.length === 0 && (
          <span className="text-[10px] font-normal text-[var(--text-muted)]">
            暂无
          </span>
        )}
      </div>
      {rules.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {rules.map((rule) => (
            <span
              key={`${kind}:${editable ? "proj" : "global"}:${rule}`}
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[10.5px] ${
                !editable
                  ? "border-[var(--border-hairline)] bg-[var(--surface-subtle)]/70 text-[var(--text-secondary)]"
                  : tone === "emerald"
                  ? "border-emerald-500/25 bg-emerald-500/8 text-emerald-700 dark:text-emerald-300"
                  : "border-rose-500/25 bg-rose-500/8 text-rose-700 dark:text-rose-300"
              }`}
            >
              {rule}
              {editable && (
                <button
                  type="button"
                  aria-label={`删除规则 ${rule}`}
                  title="从当前写入目标的规则清单中删除"
                  disabled={busy === "behavior"}
                  onClick={() => {
                    const next = rules.filter((r) => r !== rule);
                    commitBehavior(
                      kind === "allow" ? { allowRules: next } : { denyRules: next }
                    );
                  }}
                  className="rounded-full opacity-60 transition hover:bg-black/10 hover:opacity-100 disabled:opacity-30"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              )}
            </span>
          ))}
        </div>
      )}
      {rules.length === 0 && (
        <span className="text-[10.5px] text-[var(--text-muted)]">—</span>
      )}
    </div>
  );

  const permissionRulesEditor = (
    kind: "allow" | "deny",
    layerRules: string[],
    globalRules: string[]
  ) => {
    const [draft, setDraft] = [
      ruleDrafts[kind],
      (v: string) => setRuleDrafts((cur) => ({ ...cur, [kind]: v })),
    ];
    const presets =
      kind === "allow" ? ALLOW_PERMISSION_PRESETS : DENY_PERMISSION_PRESETS;
    const addRule = (value: string) => {
      const clean = value.trim();
      if (!clean) return;
      if (layerRules.includes(clean)) {
        onToast(`规则已存在于${writeScopeLabel}：${clean}`, "info");
        return;
      }
      commitBehavior(
        kind === "allow" ? { allowRules: [...layerRules, clean] } : { denyRules: [...layerRules, clean] }
      );
      setRuleDrafts((cur) => ({ ...cur, [kind]: "" }));
    };
    return (
      <div className="space-y-2">
        <div className="flex items-center gap-1.5">
          <input
            data-testid={`ai-rule-input-${kind}`}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addRule(draft);
              }
            }}
            placeholder={
              kind === "allow"
                ? "新增允许规则，如 Bash(cargo test *)"
                : "新增拒绝规则，如 Bash(rm -rf *)"
            }
            className="flex-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] focus:border-sky-500 focus:outline-none"
          />
          <button
            type="button"
            data-testid={`ai-rule-add-${kind}`}
            disabled={busy === "behavior" || !draft.trim()}
            onClick={() => addRule(draft)}
            className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)] disabled:opacity-40"
          >
            添加
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <span className="text-[10px] text-[var(--text-muted)]">常用预设：</span>
          {presets.map((preset) => {
            const inLayer = layerRules.includes(preset);
            const inherited = globalRules.includes(preset);
            return (
              <button
                key={preset}
                type="button"
                data-testid={`ai-rule-preset-${kind}-${preset}`}
                disabled={busy === "behavior" || inLayer}
                title={inLayer ? "当前写入目标已包含" : inherited ? "全局已有，可添加项目覆盖" : "一键添加"}
                onClick={() => addRule(preset)}
                className={`rounded px-1.5 py-0.5 font-mono text-[10px] transition ${
                  inLayer
                    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                    : inherited
                    ? "bg-[var(--surface-subtle)] text-[var(--text-muted)]"
                    : "bg-[var(--surface-subtle)] text-[var(--text-secondary)] hover:bg-sky-500/15 hover:text-sky-700 dark:hover:text-sky-300"
                }`}
              >
                + {preset}
              </button>
            );
          })}
        </div>
      </div>
    );
  };

  const importCandidates: { label: string; kind: ImportKind; items: (SkillItemInfo | WorkflowItemView)[] }[] =
    importKind === "skill"
      ? [{ label: "全局 Skills", kind: "skill", items: config.globalSkills }]
      : importKind === "agent"
      ? [{ label: "全局 Agents", kind: "agent", items: config.globalAgents }]
      : importKind === "command"
      ? [{ label: "全局 Commands", kind: "command", items: config.globalCommands }]
      : importKind === "workflow"
      ? [{ label: "全局 Workflows", kind: "workflow", items: config.globalWorkflows }]
      : [];

  const filteredCandidates = (() => {
    const q = importSearch.trim().toLowerCase();
    if (!q) return importCandidates;
    return importCandidates.map((group) => ({
      ...group,
      items: group.items.filter((it) => {
        const name = "dirName" in it ? it.dirName : it.name;
        const desc = it.description ?? "";
        return (
          name.toLowerCase().includes(q) ||
          it.name.toLowerCase().includes(q) ||
          desc.toLowerCase().includes(q)
        );
      }),
    }));
  })();

  const currentProjectItems = (kind: AbilityKind): SkillItemInfo[] => {
    if (kind === "skill") return config.projectSkills;
    if (kind === "agent") return config.projectAgents;
    if (kind === "command") return config.projectCommands;
    return [];
  };

  const renderAbilityCard = (item: SkillItemInfo) => (
    <div
      key={`${item.kind}:${item.dirName}`}
      className="flex items-start justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs"
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="truncate font-mono font-medium text-[var(--text-primary)]">
            {item.dirName}
          </span>
          {item.model && (
            <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
              {item.model}
            </span>
          )}
        </div>
        {item.description && (
          <p className="mt-1 line-clamp-2 text-[11px] text-[var(--text-secondary)]">
            {item.description}
          </p>
        )}
        {item.tools && (
          <p className="mt-0.5 truncate font-mono text-[10px] text-[var(--text-muted)]" title={item.tools}>
            工具：{item.tools}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          onClick={() =>
            api.openInEditor(item.entryPath).catch((e) => onToast(String(e), "error"))
          }
          title="在编辑器中打开"
          className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-sky-500"
        >
          <Code2 className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          data-testid={`ai-remove-${item.kind}-${item.dirName}`}
          onClick={() => removeProjectItem(item.kind as AbilityKind, item.dirName, item.dirName)}
          title={`移除项目${ABILITY_KIND_META[item.kind as AbilityKind].label}副本`}
          className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );

  const renderWorkflowCard = (item: WorkflowItemView) => (
    <div
      key={`workflow:${item.fileName}`}
      className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate font-mono font-medium text-[var(--text-primary)]">
              {item.name}
            </span>
            <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
              {item.fileName}
            </span>
          </div>
          {item.description && (
            <p className="mt-1 line-clamp-2 text-[11px] text-[var(--text-secondary)]">
              {item.description}
            </p>
          )}
          {item.phases.length > 0 && (
            <div className="mt-1.5 flex flex-wrap items-center gap-1">
              {item.phases.map((phase, idx) => (
                <span
                  key={`${phase}:${idx}`}
                  className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300"
                >
                  {idx + 1}. {phase}
                </span>
              ))}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() =>
              api.openInEditor(item.entryPath).catch((e) => onToast(String(e), "error"))
            }
            title="在编辑器中打开"
            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-sky-500"
          >
            <Code2 className="h-3.5 w-3.5" />
          </button>
          {item.scope === "project" && (
            <button
              type="button"
              data-testid={`ai-remove-workflow-${item.name}`}
              onClick={() => removeProjectItem("workflow", item.name, item.name)}
              title="移除项目工作流副本"
              className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>
    </div>
  );

  const renderImportButton = (kind: ImportKind, extraClass = "") => (
    <button
      type="button"
      data-testid={`ai-import-open-${kind}`}
      onClick={() => {
        setImportKind(kind);
        setImportSearch("");
      }}
      title={`从全局库把 ${ABILITY_KIND_META[kind].label} 引入当前项目`}
      className={`inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)] ${extraClass}`}
    >
      <Download className="h-3.5 w-3.5" />
      从全局库引入
    </button>
  );

  const tabs: { key: WorkspaceTab; label: string; count: string }[] = [
    {
      key: "mcp",
      label: "MCP 工具",
      count: `${enabledGlobalCount}/${config.globalMcps.length} · 项目 ${config.projectMcps.length}`,
    },
    {
      key: "abilities",
      label: "插件与能力",
      count: `插件 ${enabledPluginCount} · 能力 ${config.projectSkills.length + config.projectAgents.length + config.projectCommands.length + config.projectWorkflows.length}`,
    },
    {
      key: "behavior",
      label: "行为与钩子",
      count: `Hooks ${config.hooks.length} · 权限 ${targetLayer.allowRules.length}/${targetLayer.denyRules.length}`,
    },
    {
      key: "instructions",
      label: "指令与规则",
      count: `指令 ${config.instructionFiles.filter((f) => f.exists).length}/${config.instructionFiles.length} · 规则 ${config.projectRules.length + config.globalRules.length}`,
    },
  ];

  return (
    <div className="space-y-4">
      {/* Top summary + write-scope control */}
      <div
        data-testid="ai-workspace-header"
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-4 py-2.5"
      >
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="mr-1 flex items-center gap-1 font-semibold text-[var(--text-primary)]">
            <Sparkles className="h-3.5 w-3.5 text-violet-500" />
            AI 配置全景
          </span>
          <button
            type="button"
            data-testid="ai-overview-mcp"
            onClick={() => setWorkspaceTab("mcp")}
            className="rounded-full border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            MCP <strong className="font-mono text-[var(--text-primary)]">{enabledGlobalCount}/{config.globalMcps.length}</strong>
          </button>
          <button
            type="button"
            data-testid="ai-overview-plugins"
            onClick={() => setWorkspaceTab("abilities")}
            className="rounded-full border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            插件 <strong className="font-mono text-[var(--text-primary)]">{enabledPluginCount}</strong>
            <span className="text-[var(--text-muted)]">/{config.plugins.length}</span>
            {overriddenPluginCount > 0 && (
              <span className="ml-1 rounded bg-amber-500/15 px-1 text-[9.5px] text-amber-700 dark:text-amber-300">
                覆盖 {overriddenPluginCount}
              </span>
            )}
          </button>
          <button
            type="button"
            data-testid="ai-overview-abilities"
            onClick={() => setWorkspaceTab("abilities")}
            className="rounded-full border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            Agent <strong className="font-mono text-[var(--text-primary)]">{abilityCounts.agent}</strong>
            <span className="text-[var(--text-muted)]"> · Flow </span>
            <strong className="font-mono text-[var(--text-primary)]">{abilityCounts.workflow}</strong>
          </button>
          <button
            type="button"
            data-testid="ai-overview-hooks"
            onClick={() => setWorkspaceTab("behavior")}
            className="rounded-full border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            Hooks <strong className="font-mono text-[var(--text-primary)]">{config.hooks.length}</strong>
          </button>
          <button
            type="button"
            data-testid="ai-overview-rules"
            onClick={() => setWorkspaceTab("instructions")}
            className="rounded-full border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            规则 <strong className="font-mono text-[var(--text-primary)]">{config.projectRules.length + config.globalRules.length}</strong>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="flex items-center gap-1 text-[10.5px] text-[var(--text-muted)]">
            <ArrowRightLeft className="h-3 w-3" />
            写入目标
          </span>
          <div
            data-testid="ai-write-scope"
            className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]"
          >
            <button
              type="button"
              data-testid="ai-scope-local"
              onClick={() => setWriteScope("local")}
              title="写入 .claude/settings.local.json（仅本机生效，不污染 Git 仓库）"
              className={`rounded-md px-2 py-0.5 font-medium transition ${
                writeScope === "local"
                  ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              仅本机 (.local)
            </button>
            <button
              type="button"
              data-testid="ai-scope-shared"
              onClick={() => setWriteScope("shared")}
              title="写入 .claude/settings.json（项目共享，会提交到 Git）"
              className={`rounded-md px-2 py-0.5 font-medium transition ${
                writeScope === "shared"
                  ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              项目共享
            </button>
          </div>
          <span
            data-testid="ai-scope-hint"
            className="hidden items-center gap-1 text-[10px] text-[var(--text-muted)] lg:flex"
          >
            <Lock className="h-2.5 w-2.5" />
            {writeScope === "local"
              ? "默认本机生效 · 自动 .ai-pm.bak 备份"
              : "会随 Git 提交共享给团队"}
          </span>
        </div>
      </div>

      {/* Sub-tab bar */}
      <div
        data-testid="ai-workspace-tabs"
        className="flex flex-wrap items-center gap-1 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1 text-[11.5px]"
      >
        {tabs.map((tab) => (
          <button
            key={tab.key}
            type="button"
            data-testid={`ai-tab-${tab.key}`}
            onClick={() => setWorkspaceTab(tab.key)}
            className={`inline-flex flex-wrap items-center gap-1.5 rounded-lg px-2.5 py-1 font-medium transition ${
              workspaceTab === tab.key
                ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            <span>{tab.label}</span>
            <span className="font-mono text-[10px] font-normal text-[var(--text-muted)]">
              {tab.count}
            </span>
          </button>
        ))}
      </div>

      {/* ---------------- Tab: MCP ---------------- */}
      {workspaceTab === "mcp" && (
        <div className="space-y-4" data-testid="ai-pane-mcp">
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
                            type="button"
                            disabled={savingMcp || enabledInGroup === list.length}
                            onClick={() => setGroupGlobalMcp(groupKey, true)}
                            className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-0.5 text-[11px] font-medium text-emerald-600 hover:bg-emerald-500/10 disabled:opacity-40 dark:text-emerald-400"
                          >
                            整组启用
                          </button>
                          <button
                            type="button"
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

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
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
                  type="button"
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
                        type="button"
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

            <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
              <h2 className="mb-1 flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                <Settings2 className="h-4 w-4 text-[var(--text-muted)]" />
                项目级 .claude/settings 摘要
              </h2>
              <p className="mb-3 text-xs text-[var(--text-muted)]">
                仅展示顶层键与权限/插件计数；修改入口见「行为与钩子」与「插件与能力」。
              </p>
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
                          type="button"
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
          </div>
        </div>
      )}

      {/* ---------------- Tab: Plugins & Abilities ---------------- */}
      {workspaceTab === "abilities" && (
        <div className="space-y-4" data-testid="ai-pane-abilities">
          <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                  <Plug className="h-4 w-4 text-violet-500" />
                  插件（Plugins）
                </h2>
                <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                  继承自全局 <code className="font-mono">enabledPlugins</code>；在当前项目切换会写入
                  <strong> {writeScopeLabel} </strong>
                  并可与全局状态解耦，随时「恢复继承」。
                </p>
              </div>
              <span className="rounded-full border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                {enabledPluginCount}/{config.plugins.length} 生效
              </span>
            </div>

            {config.plugins.length === 0 ? (
              <p className="py-4 text-center text-xs text-[var(--text-muted)]">
                未检测到已安装插件（~/.claude/plugins/installed_plugins.json）
              </p>
            ) : (
              <div className="grid grid-cols-1 gap-1.5 xl:grid-cols-2">
                {config.plugins.map((plugin) => (
                  <div
                    key={plugin.id}
                    data-testid={`ai-plugin-row-${plugin.id}`}
                    className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs transition ${
                      plugin.effectiveEnabled
                        ? "border-emerald-500/25 bg-[var(--surface-base)]"
                        : "border-[var(--border-hairline)] bg-[var(--surface-subtle)]/40"
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate font-mono font-medium text-[var(--text-primary)]">
                          {plugin.name}
                        </span>
                        {plugin.version && (
                          <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                            v{plugin.version}
                          </span>
                        )}
                        {plugin.marketplace && (
                          <span className="truncate text-[10px] text-[var(--text-muted)]">
                            @{plugin.marketplace}
                          </span>
                        )}
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${sourceBadgeClass(plugin.effectiveSource)}`}
                        >
                          {sourceLabel(plugin.effectiveSource)}
                        </span>
                        {!plugin.installed && (
                          <span className="rounded bg-rose-500/10 px-1.5 py-0.5 text-[10px] text-rose-600 dark:text-rose-300">
                            仅配置未安装
                          </span>
                        )}
                      </div>
                      {plugin.description && (
                        <p className="mt-0.5 line-clamp-1 text-[11px] text-[var(--text-secondary)]">
                          {plugin.description}
                        </p>
                      )}
                      <p className="mt-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                        全局{" "}
                        {plugin.globalEnabled === null
                          ? "未设置"
                          : plugin.globalEnabled
                          ? "开"
                          : "关"}{" "}
                        · 共享{" "}
                        {plugin.sharedEnabled === null
                          ? "继承"
                          : plugin.sharedEnabled
                          ? "开"
                          : "关"}{" "}
                        · 本机{" "}
                        {plugin.localEnabled === null
                          ? "继承"
                          : plugin.localEnabled
                          ? "开"
                          : "关"}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {(plugin.effectiveSource === "local" ||
                        plugin.effectiveSource === "shared") && (
                        <button
                          type="button"
                          data-testid={`ai-plugin-restore-${plugin.id}`}
                          disabled={busy === `plugin:${plugin.id}`}
                          onClick={() => restorePluginInheritance(plugin)}
                          title="移除项目级覆盖，恢复全局继承状态"
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] disabled:opacity-40"
                        >
                          <ArrowRightLeft className="h-3 w-3" />
                          恢复继承
                        </button>
                      )}
                      <button
                        type="button"
                        data-testid={`ai-plugin-toggle-${plugin.id}`}
                        disabled={busy === `plugin:${plugin.id}`}
                        onClick={() => togglePlugin(plugin)}
                        aria-pressed={plugin.effectiveEnabled}
                        title={`${plugin.effectiveEnabled ? "禁用" : "启用"}（写入${writeScopeLabel}）`}
                        className={`relative h-4.5 w-8 shrink-0 rounded-full transition disabled:opacity-40 ${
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
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                  <Layers className="h-4 w-4 text-sky-500" />
                  项目能力库（Skills / Agents / Commands / Workflows）
                </h2>
                <p className="text-xs text-[var(--text-muted)]">
                  项目专属能力随仓库生效；可从全局库一键复制，或按模板新建。全局条目始终只读。
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {renderImportButton(abilityKind)}
                {abilityKind === "agent" && (
                  <button
                    type="button"
                    data-testid="ai-create-agent"
                    onClick={() =>
                      setCreator({ kind: "agent", template: "reviewer", name: "", paths: "" })
                    }
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-700"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    新建 Agent
                  </button>
                )}
                {abilityKind === "workflow" && (
                  <button
                    type="button"
                    data-testid="ai-create-workflow"
                    onClick={() =>
                      setCreator({ kind: "workflow", template: "pipeline", name: "", paths: "" })
                    }
                    className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-amber-700"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    新建 Flow
                  </button>
                )}
              </div>
            </div>

            <div className="mb-3 flex flex-wrap items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
              {(["skill", "agent", "command", "workflow"] as AbilityKind[]).map(
                (kind) => (
                  <button
                    key={kind}
                    type="button"
                    data-testid={`ai-ability-tab-${kind}`}
                    onClick={() => setAbilityKind(kind)}
                    className={`inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 font-medium transition ${
                      abilityKind === kind
                        ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {ABILITY_KIND_META[kind].label}
                    <span className="font-mono text-[10px] font-normal">
                      {abilityCounts[kind]}
                    </span>
                    <span className="font-mono text-[10px] font-normal text-[var(--text-muted)]">
                      / 全局 {globalAbilityCounts[kind]}
                    </span>
                  </button>
                )
              )}
            </div>

            {abilityKind === "workflow" ? (
              config.projectWorkflows.length === 0 ? (
                <p className="py-5 text-center text-xs text-[var(--text-muted)]">
                  {ABILITY_KIND_META.workflow.empty}
                </p>
              ) : (
                <div className="max-h-80 space-y-1.5 overflow-y-auto pr-1">
                  {config.projectWorkflows.map(renderWorkflowCard)}
                </div>
              )
            ) : currentProjectItems(abilityKind).length === 0 ? (
              <p className="py-5 text-center text-xs text-[var(--text-muted)]">
                {ABILITY_KIND_META[abilityKind].empty}
              </p>
            ) : (
              <div className="max-h-80 space-y-1.5 overflow-y-auto pr-1">
                {currentProjectItems(abilityKind).map(renderAbilityCard)}
              </div>
            )}

            {globalAbilityCounts[abilityKind] > 0 && (
              <p className="mt-2.5 border-t border-[var(--border-hairline)] pt-2 text-[10.5px] text-[var(--text-muted)]">
                全局库有 {globalAbilityCounts[abilityKind]} 个{ABILITY_KIND_META[abilityKind].label}默认可用；
                仅当需要固定版本到仓库时才复制到项目。
              </p>
            )}
          </section>
        </div>
      )}

      {/* ---------------- Tab: Behavior & Hooks ---------------- */}
      {workspaceTab === "behavior" && (
        <div className="space-y-4" data-testid="ai-pane-behavior">
          <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
            <div className="mb-3">
              <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                <Settings2 className="h-4 w-4 text-sky-500" />
                项目行为覆盖（写入 {writeScopeLabel}）
              </h2>
              <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                优先级：本机 &gt; 项目共享 &gt; 全局。下拉选择「继承（未覆盖）」会删除该层键，回到上一层生效值。
              </p>
            </div>
            <div className="space-y-1.5">
              {behaviorRow(
                "权限模式",
                config.behavior.local.defaultMode,
                config.behavior.shared.defaultMode,
                config.behavior.global.defaultMode,
                config.behavior.effectiveDefaultMode,
                config.behavior.effectiveDefaultModeSource,
                DEFAULT_MODE_OPTIONS,
                (v) => commitBehavior({ defaultMode: v })
              )}
              {behaviorRow(
                "模型",
                config.behavior.local.model,
                config.behavior.shared.model,
                config.behavior.global.model,
                config.behavior.effectiveModel,
                config.behavior.effectiveModelSource,
                MODEL_OPTIONS,
                (v) => commitBehavior({ model: v })
              )}
              {behaviorRow(
                "输出风格",
                config.behavior.local.outputStyle,
                config.behavior.shared.outputStyle,
                config.behavior.global.outputStyle,
                config.behavior.effectiveOutputStyle,
                config.behavior.effectiveOutputStyleSource,
                OUTPUT_STYLE_OPTIONS,
                (v) => commitBehavior({ outputStyle: v })
              )}
            </div>
          </section>

          <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                  <ShieldCheck className="h-4 w-4 text-emerald-500" />
                  权限规则（permissions.allow / deny）
                </h2>
                <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                  修改仅作用于{writeScopeLabel}
                  （{writeScope === "local" ? ".claude/settings.local.json" : ".claude/settings.json"}），
                  写入前自动备份并保留其他权限字段。
                </p>
              </div>
              {busy === "behavior" && (
                <span className="text-xs text-sky-600 dark:text-sky-400">正在保存...</span>
              )}
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="space-y-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3">
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  允许（allow）
                </div>
                {permissionRulesEditor("allow", targetLayer.allowRules, config.behavior.global.allowRules)}
                <div className="border-t border-[var(--border-hairline)]/70 pt-2">
                  {ruleList(
                    `当前${writeScopeLabel}允许`,
                    targetLayer.allowRules,
                    "allow",
                    "emerald",
                    true
                  )}
                  <div className="mt-2">
                    {ruleList(
                      "全局继承允许（只读）",
                      config.behavior.global.allowRules,
                      "allow",
                      "emerald",
                      false
                    )}
                  </div>
                </div>
              </div>

              <div className="space-y-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3">
                <div className="flex items-center justify-between text-xs font-semibold text-[var(--text-primary)]">
                  <span>拒绝（deny）</span>
                  <span className="inline-flex items-center gap-1 text-[10px] font-normal text-rose-500">
                    <ShieldAlert className="h-3 w-3" />
                    优先级高于允许
                  </span>
                </div>
                {permissionRulesEditor("deny", targetLayer.denyRules, config.behavior.global.denyRules)}
                <div className="border-t border-[var(--border-hairline)]/70 pt-2">
                  {ruleList(
                    `当前${writeScopeLabel}拒绝`,
                    targetLayer.denyRules,
                    "deny",
                    "rose",
                    true
                  )}
                  <div className="mt-2">
                    {ruleList(
                      "全局继承拒绝（只读）",
                      config.behavior.global.denyRules,
                      "deny",
                      "rose",
                      false
                    )}
                  </div>
                </div>
              </div>
            </div>
          </section>

          <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                  <Webhook className="h-4 w-4 text-violet-500" />
                  Hooks 钩子（{config.hooks.length}，已脱敏只读）
                </h2>
                <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                  仅展示事件、匹配器与命令/URL 摘要；Token、Authorization 等凭据已自动打码。编辑请打开对应 settings 文件。
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                {config.behavior.shared.exists && (
                  <button
                    type="button"
                    onClick={() =>
                      api
                        .openInEditor(config.behavior.shared.fullPath)
                        .catch((e) => onToast(String(e), "error"))
                    }
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                  >
                    <Code2 className="h-3 w-3" />
                    共享 settings
                  </button>
                )}
                {config.behavior.local.exists && (
                  <button
                    type="button"
                    onClick={() =>
                      api
                        .openInEditor(config.behavior.local.fullPath)
                        .catch((e) => onToast(String(e), "error"))
                    }
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                  >
                    <Code2 className="h-3 w-3" />
                    本机 settings
                  </button>
                )}
              </div>
            </div>

            {config.hooks.length === 0 ? (
              <p className="py-4 text-center text-xs text-[var(--text-muted)]">
                全局与项目均未配置 hooks。
              </p>
            ) : (
              <div
                data-testid="ai-hooks-table"
                className="max-h-72 overflow-y-auto rounded-lg border border-[var(--border-hairline)]"
              >
                <table className="w-full text-left text-[11px]">
                  <thead className="sticky top-0 bg-[var(--surface-subtle)] text-[10px] text-[var(--text-muted)]">
                    <tr>
                      <th className="px-2.5 py-1.5 font-medium">层级</th>
                      <th className="px-2.5 py-1.5 font-medium">事件</th>
                      <th className="px-2.5 py-1.5 font-medium">匹配器</th>
                      <th className="px-2.5 py-1.5 font-medium">类型</th>
                      <th className="px-2.5 py-1.5 font-medium">命令 / URL 摘要</th>
                      <th className="px-2.5 py-1.5 font-medium">属性</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-hairline)]">
                    {config.hooks.map((hook, idx) => (
                      <tr key={`${hook.scope}:${hook.event}:${idx}`}>
                        <td className="px-2.5 py-1.5">
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${scopeBadgeClass(hook.scope)}`}
                          >
                            {scopeLabel(hook.scope)}
                          </span>
                        </td>
                        <td className="px-2.5 py-1.5 font-mono text-[var(--text-primary)]">
                          {hook.event}
                        </td>
                        <td className="px-2.5 py-1.5 font-mono text-[var(--text-secondary)]">
                          {hook.matcher ?? "—"}
                        </td>
                        <td className="px-2.5 py-1.5 font-mono text-[var(--text-secondary)]">
                          {hook.hookType}
                        </td>
                        <td
                          className="max-w-[380px] truncate px-2.5 py-1.5 font-mono text-[var(--text-secondary)]"
                          title={hook.summary}
                        >
                          {hook.summary}
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-1.5 text-[10px] text-[var(--text-muted)]">
                          {hook.timeout ? `${hook.timeout}s` : "—"}
                          {hook.isAsync ? " · async" : ""}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}

      {/* ---------------- Tab: Instructions & Rules ---------------- */}
      {workspaceTab === "instructions" && (
        <div className="space-y-4" data-testid="ai-pane-instructions">
          <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                  <FileText className="h-4 w-4 text-sky-500" />
                  指令文件（CLAUDE.md / CLAUDE.local.md / AGENTS.md）
                </h2>
                <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                  按优先级从全局到本机叠加。CLAUDE.local.md 仅本机生效，适合个人备忘，建议加入 .gitignore。
                </p>
              </div>
              {(() => {
                const localMd = config.instructionFiles.find(
                  (f) => f.relativePath === "CLAUDE.local.md"
                );
                return localMd?.exists ? (
                  <button
                    type="button"
                    data-testid="ai-open-local-md"
                    onClick={() =>
                      api
                        .openInEditor(localMd.fullPath)
                        .catch((e) => onToast(String(e), "error"))
                    }
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                  >
                    <Code2 className="h-3.5 w-3.5" />
                    打开 CLAUDE.local.md
                  </button>
                ) : (
                  <button
                    type="button"
                    data-testid="ai-create-local-md"
                    onClick={openLocalMdCreator}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    创建 CLAUDE.local.md
                  </button>
                );
              })()}
            </div>

            <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]">
              {config.instructionFiles.map((file) => (
                <div
                  key={file.relativePath}
                  data-testid={`ai-instruction-${file.relativePath}`}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${scopeBadgeClass(file.scope)}`}
                    >
                      {scopeLabel(file.scope)}
                    </span>
                    <span className="truncate font-medium text-[var(--text-primary)]">
                      {file.label}
                    </span>
                    <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                      {file.relativePath}
                    </span>
                    {file.exists ? (
                      <span className="text-[10.5px] text-[var(--text-muted)]">
                        · {file.lineCount} 行 · {formatBytes(file.sizeBytes)}
                      </span>
                    ) : (
                      <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                        未创建
                      </span>
                    )}
                  </div>
                  {file.exists && (
                    <button
                      type="button"
                      onClick={() =>
                        api
                          .openInEditor(file.fullPath)
                          .catch((e) => onToast(String(e), "error"))
                      }
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                    >
                      <Code2 className="h-3 w-3" />
                      打开
                    </button>
                  )}
                </div>
              ))}
            </div>
          </section>

          <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                  <FolderGit2 className="h-4 w-4 text-amber-500" />
                  规则文件（.claude/rules/*.md）
                </h2>
                <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                  支持 YAML frontmatter 的 <code className="font-mono">paths:</code> 条件匹配，按文件路径生效。
                </p>
              </div>
              <button
                type="button"
                data-testid="ai-create-rule"
                onClick={() =>
                  setCreator({ kind: "rule", template: "empty", name: "", paths: "" })
                }
                className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-amber-700"
              >
                <Plus className="h-3.5 w-3.5" />
                新建规则
              </button>
            </div>

            {config.projectRules.length === 0 && config.globalRules.length === 0 ? (
              <p className="py-4 text-center text-xs text-[var(--text-muted)]">
                暂无规则文件。
              </p>
            ) : (
              <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]">
                {[...config.projectRules, ...config.globalRules].map((rule) => (
                  <div
                    key={`${rule.scope}:${rule.fullPath}`}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${scopeBadgeClass(rule.scope)}`}
                      >
                        {scopeLabel(rule.scope)}
                      </span>
                      <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      <span className="font-mono font-medium text-[var(--text-primary)]">
                        {rule.relativePath}
                      </span>
                      {rule.pathsFilter && (
                        <span
                          className="truncate rounded bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-700 dark:text-amber-300"
                          title={`paths: ${rule.pathsFilter}`}
                        >
                          paths: {rule.pathsFilter}
                        </span>
                      )}
                      <span className="text-[10.5px] text-[var(--text-muted)]">
                        · {rule.lineCount} 行 · {formatBytes(rule.sizeBytes)}
                      </span>
                    </div>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() =>
                          api
                            .openInEditor(rule.fullPath)
                            .catch((e) => onToast(String(e), "error"))
                        }
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                      >
                        <Code2 className="h-3 w-3" />
                        打开
                      </button>
                      {rule.scope === "project" && (
                        <button
                          type="button"
                          data-testid={`ai-remove-rule-${rule.label}`}
                          onClick={() => {
                            onConfirm({
                              title: `移除项目规则「${rule.label}」`,
                              description: `将删除 ${rule.relativePath}。全局规则绝不会被改动。`,
                              confirmLabel: "删除规则",
                              danger: true,
                              onConfirm: async () => {
                                try {
                                  const msg = await api.removeProjectRule(
                                    projectId,
                                    rule.relativePath
                                  );
                                  await loadConfig(true);
                                  onToast(msg, "info");
                                } catch (err) {
                                  onToast(String(err), "error");
                                }
                              },
                            });
                          }}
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
      )}

      {/* ---------------- Template creator modal ---------------- */}
      {creator && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-6 backdrop-blur-[2px]"
          onClick={() => setCreator(null)}
        >
          <div
            data-testid="ai-creator-modal"
            className="flex w-full max-w-lg flex-col overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
              <div>
                <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                  {CREATOR_META[creator.kind].title}
                </h3>
                <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  {CREATOR_META[creator.kind].hint}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCreator(null)}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3 p-4 text-xs">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                  名称（英文短横线）
                </label>
                <input
                  autoFocus
                  data-testid="ai-creator-name"
                  value={creator.name}
                  onChange={(e) => setCreator({ ...creator, name: e.target.value })}
                  placeholder={CREATOR_META[creator.kind].namePlaceholder}
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-sky-500 focus:outline-none"
                />
              </div>

              <div className="space-y-1.5">
                <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
                  起步模板
                </span>
                {CREATOR_META[creator.kind].templates.map((tpl) => (
                  <label
                    key={tpl.value}
                    className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 text-xs transition ${
                      creator.template === tpl.value
                        ? "border-sky-500/60 bg-sky-500/8"
                        : "border-[var(--border-hairline)] bg-[var(--surface-base)] hover:bg-[var(--surface-subtle)]"
                    }`}
                  >
                    <input
                      type="radio"
                      name="creator-template"
                      value={tpl.value}
                      checked={creator.template === tpl.value}
                      onChange={() => setCreator({ ...creator, template: tpl.value })}
                      className="mt-0.5 accent-sky-600"
                    />
                    <div>
                      <div className="font-medium text-[var(--text-primary)]">
                        {tpl.label}
                      </div>
                      <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                        {tpl.description}
                      </div>
                    </div>
                  </label>
                ))}
              </div>

              {creator.kind === "rule" && (
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                    paths 条件（可选，逗号分隔）
                  </label>
                  <input
                    data-testid="ai-creator-paths"
                    value={creator.paths}
                    onChange={(e) => setCreator({ ...creator, paths: e.target.value })}
                    placeholder="留空则跟随模板"
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-primary)] focus:border-sky-500 focus:outline-none"
                  />
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-[var(--border-hairline)] px-4 py-3">
              <button
                type="button"
                onClick={() => setCreator(null)}
                className="rounded-lg border border-[var(--border-hairline)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
              >
                取消
              </button>
              <button
                type="button"
                data-testid="ai-creator-submit"
                disabled={busy !== null || !creator.name.trim()}
                onClick={async () => {
                  const { kind, name, template } = creator;
                  setBusy("creator");
                  try {
                    let msg = "";
                    if (kind === "agent") {
                      msg = await api.createProjectAgent(
                        projectId,
                        name,
                        template as "reviewer" | "implement"
                      );
                    } else if (kind === "workflow") {
                      msg = await api.createProjectWorkflow(
                        projectId,
                        name,
                        template as "pipeline" | "blank"
                      );
                    } else {
                      const pathFilter =
                        creator.paths.trim() ||
                        (template === "rust"
                          ? "src/**/*.rs"
                          : template === "ts"
                          ? "src/**/*.{ts,tsx}"
                          : null);
                      msg = await api.createProjectRule(
                        projectId,
                        name,
                        pathFilter
                      );
                    }
                    await loadConfig(true);
                    onToast(msg, "success");
                    setCreator(null);
                  } catch (err) {
                    onToast(`创建失败: ${String(err)}`, "error");
                  } finally {
                    setBusy(null);
                  }
                }}
                className="rounded-lg bg-sky-600 px-3.5 py-1.5 text-xs font-medium text-white shadow-sm hover:bg-sky-700 disabled:opacity-40"
              >
                创建
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ---------------- Global import picker modal ---------------- */}
      {importKind && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-6 backdrop-blur-[2px]"
          onClick={() => setImportKind(null)}
        >
          <div
            data-testid="ai-import-modal"
            className="flex max-h-[80vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
              <div>
                <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                  从全局库引入{ABILITY_KIND_META[importKind].label}到当前项目
                </h3>
                <p className="text-[11px] text-[var(--text-muted)]">
                  共扫描到{" "}
                  {importCandidates.reduce((n, g) => n + g.items.length, 0)} 个全局条目（完整复制，不修改全局源）
                </p>
              </div>
              <button
                type="button"
                onClick={() => setImportKind(null)}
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
                  value={importSearch}
                  onChange={(e) => setImportSearch(e.target.value)}
                  placeholder="搜索名称或描述..."
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1.5 pr-3 pl-8 text-xs text-[var(--text-primary)] focus:border-sky-500 focus:outline-none"
                />
              </div>
            </div>

            <div className="flex-1 divide-y divide-[var(--border-hairline)] overflow-y-auto p-2">
              {filteredCandidates.map((group) => (
                <div key={group.kind}>
                  {group.items.map((it) => {
                    const itemName = "dirName" in it ? it.dirName : it.name;
                    const alreadyIn = installedByKind[group.kind].has(itemName);
                    return (
                      <div
                        key={itemName}
                        className="flex items-start justify-between gap-3 px-2.5 py-2.5 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono font-medium text-[var(--text-primary)]">
                              {itemName}
                            </span>
                            {it.description && (
                              <span className="truncate text-[10.5px] text-[var(--text-muted)]">
                                {it.description}
                              </span>
                            )}
                          </div>
                        </div>
                        <button
                          type="button"
                          data-testid={`ai-import-item-${itemName}`}
                          disabled={alreadyIn || busy === `import:${group.kind}:${itemName}`}
                          onClick={() => handleImport(group.kind, itemName)}
                          className={`shrink-0 rounded-md px-2.5 py-1 text-xs font-medium ${
                            alreadyIn
                              ? "bg-[var(--surface-subtle)] text-[var(--text-muted)]"
                              : "bg-violet-600 text-white hover:bg-violet-700 disabled:opacity-50"
                          }`}
                        >
                          {alreadyIn ? "已在项目内" : "复制到项目"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              ))}
              {filteredCandidates.every((g) => g.items.length === 0) && (
                <div className="flex flex-col items-center py-10 text-xs text-[var(--text-muted)]">
                  <ShieldAlert className="mb-1.5 h-5 w-5 opacity-60" />
                  没有匹配的全局{ABILITY_KIND_META[importKind].label}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
