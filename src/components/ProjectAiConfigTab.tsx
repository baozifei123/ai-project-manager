import { listen } from "@tauri-apps/api/event";
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpCircle,
  Code2,
  FileCode2,
  FileText,
  FolderGit2,
  Gauge,
  Plus,
  Search,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Sparkles,
  Terminal,
  Trash2,
  Webhook,
  X,
} from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import {
  computeCrossEngineParity,
  getCachedAgyProfile,
  getCachedClaudeProfile,
  setCachedAgyProfile,
  setCachedClaudeProfile,
} from "../lib/aiConfigCache";
import { MCP_GROUP_LABELS, formatEstTokens } from "../lib/aiConfigUtils";
import type {
  AiEngine,
  AiUpdateRadarReport,
  BehaviorLayerSnapshot,
  McpServerView,
  PluginItemView,
  ProjectAgyProfile,
  ProjectAiProfile,
  SkillItemInfo,
  WorkflowItemView,
} from "../types";
import type { ConfirmState } from "./ConfirmModal";
import { McpWorkspacePane } from "./ai-config/McpWorkspacePane";

const AgyConfigWorkspace = lazy(() =>
  import("./ai-config/AgyConfigWorkspace").then((m) => ({
    default: m.AgyConfigWorkspace,
  }))
);
const CodexConfigWorkspace = lazy(() =>
  import("./ai-config/CodexConfigWorkspace").then((m) => ({
    default: m.CodexConfigWorkspace,
  }))
);
const PluginsMarketplacePane = lazy(() =>
  import("./ai-config/PluginsMarketplacePane").then((m) => ({
    default: m.PluginsMarketplacePane,
  }))
);
const SkillsAbilitiesPane = lazy(() =>
  import("./ai-config/SkillsAbilitiesPane").then((m) => ({
    default: m.SkillsAbilitiesPane,
  }))
);
const PresetManagerModal = lazy(() =>
  import("./ai-config/PresetManagerModal").then((m) => ({
    default: m.PresetManagerModal,
  }))
);
const AiUpdateRadarDrawer = lazy(() =>
  import("./ai-config/AiUpdateRadarDrawer").then((m) => ({
    default: m.AiUpdateRadarDrawer,
  }))
);

type WriteScope = "local" | "shared";
type WorkspaceTab = "mcp" | "plugins" | "skills" | "behavior" | "instructions";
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
  defaultEngine = "claude",
  enabledAiEngines = ["claude", "agy", "t3"],
  onConfirm,
  onToast,
}: {
  projectId: string;
  projectPath: string;
  defaultEngine?: AiEngine;
  enabledAiEngines?: AiEngine[];
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}) {
  const claudeEnabled = enabledAiEngines.includes("claude");
  const agyEnabled = enabledAiEngines.includes("agy");
  const codexEnabled = enabledAiEngines.includes("codex");
  const configEngineCount =
    (claudeEnabled ? 1 : 0) + (agyEnabled ? 1 : 0) + (codexEnabled ? 1 : 0);
  const [engineView, setEngineView] = useState<"claude" | "agy" | "codex">(() => {
    if (defaultEngine === "codex" && codexEnabled) return "codex";
    if (defaultEngine === "agy" && agyEnabled) return "agy";
    if (claudeEnabled) return "claude";
    if (agyEnabled) return "agy";
    if (codexEnabled) return "codex";
    return "claude";
  });

  useEffect(() => {
    if (engineView === "claude" && !claudeEnabled) {
      if (agyEnabled) setEngineView("agy");
      else if (codexEnabled) setEngineView("codex");
    } else if (engineView === "agy" && !agyEnabled) {
      if (claudeEnabled) setEngineView("claude");
      else if (codexEnabled) setEngineView("codex");
    } else if (engineView === "codex" && !codexEnabled) {
      if (claudeEnabled) setEngineView("claude");
      else if (agyEnabled) setEngineView("agy");
    }
  }, [engineView, claudeEnabled, agyEnabled, codexEnabled]);
  const [config, setConfig] = useState<ProjectAiProfile | null>(() =>
    getCachedClaudeProfile(projectId)
  );
  const [agyParityProfile, setAgyParityProfile] = useState<ProjectAgyProfile | null>(() =>
    getCachedAgyProfile(projectPath)
  );
  const [loading, setLoading] = useState(() => !getCachedClaudeProfile(projectId));
  const [savingMcp, setSavingMcp] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const mountedProjectRef = useRef(projectId);
  mountedProjectRef.current = projectId;

  const [writeScope, setWriteScope] = useState<WriteScope>(() =>
    readStored(SCOPE_STORAGE_KEY, ["local", "shared"] as const, "local")
  );
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>(() => {
    try {
      const raw = window.localStorage.getItem(TAB_STORAGE_KEY);
      if (raw === "abilities") return "skills";
    } catch {}
    return readStored(
      TAB_STORAGE_KEY,
      ["mcp", "plugins", "skills", "behavior", "instructions"] as const,
      "mcp"
    );
  });
  const [showPresets, setShowPresets] = useState(false);
  const [showUpdateRadar, setShowUpdateRadar] = useState(false);
  const [cachedUpdateRadar, setCachedUpdateRadar] =
    useState<AiUpdateRadarReport | null>(null);

  // Load 24h local SQLite cache on mount (zero network calls on startup)
  useEffect(() => {
    let active = true;
    api
      .getCachedAiUpdateRadar()
      .then((rep) => {
        if (active && rep) setCachedUpdateRadar(rep);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  const [showBudgetBreakdown, setShowBudgetBreakdown] = useState(false);
  const [creator, setCreator] = useState<CreatorState>(null);
  const [ruleDrafts, setRuleDrafts] = useState<{ allow: string; deny: string }>({
    allow: "",
    deny: "",
  });

  // Import picker modal (global library -> project)
  const [importKind, setImportKind] = useState<ImportKind | null>(null);
  const [importSearch, setImportSearch] = useState("");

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

  const loadConfig = useCallback(
    async (silent = false) => {
      const targetProjectId = projectId;
      if (!silent && !getCachedClaudeProfile(targetProjectId)) setLoading(true);
      try {
        const data = await api.getProjectAiProfile(targetProjectId);
        if (mountedProjectRef.current !== targetProjectId) return;
        setConfig(data);
        setCachedClaudeProfile(targetProjectId, data);
      } catch (err) {
        if (!silent) {
          onToast(`读取项目 AI 配置失败: ${String(err)}`, "error");
        }
      } finally {
        if (mountedProjectRef.current === targetProjectId) {
          setLoading(false);
        }
      }
    },
    [projectId, onToast]
  );

  useEffect(() => {
    const cached = getCachedClaudeProfile(projectId);
    if (cached) {
      setConfig(cached);
      setLoading(false);
      void loadConfig(true);
    } else {
      setConfig(null);
      setLoading(true);
      void loadConfig(false);
    }
  }, [projectId, loadConfig]);

  // Quietly prefetch AGY profile when both engines are enabled so Claude<->AGY switch is 0ms & parity strip works immediately
  useEffect(() => {
    if (!claudeEnabled || !agyEnabled) {
      setAgyParityProfile(null);
      return;
    }
    const cachedAgy = getCachedAgyProfile(projectPath);
    setAgyParityProfile(cachedAgy);
    if (cachedAgy) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      api
        .getProjectAgyProfile(projectPath)
        .then((p) => {
          if (cancelled) return;
          setCachedAgyProfile(projectPath, p);
          setAgyParityProfile(p);
        })
        .catch(() => {});
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [projectPath, claudeEnabled, agyEnabled]);

  // Auto-refresh when backend FS watcher detects external AI config edits
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let debounceTimer: number | null = null;
    try {
      void listen("ai-config-changed", () => {
        if (debounceTimer !== null) window.clearTimeout(debounceTimer);
        debounceTimer = window.setTimeout(() => {
          void loadConfig(true);
          if (claudeEnabled && agyEnabled) {
            api
              .getProjectAgyProfile(projectPath)
              .then((p) => {
                setCachedAgyProfile(projectPath, p);
                setAgyParityProfile(p);
              })
              .catch(() => {});
          }
        }, 250);
      })
        .then((fn) => {
          unlisten = fn;
        })
        .catch(() => {});
    } catch {}
    return () => {
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      if (unlisten) unlisten();
    };
  }, [loadConfig, projectPath, claudeEnabled, agyEnabled]);

  const crossEngineParity = useMemo(
    () => (claudeEnabled && agyEnabled ? computeCrossEngineParity(config, agyParityProfile) : null),
    [claudeEnabled, agyEnabled, config, agyParityProfile]
  );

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

  if (!claudeEnabled && !agyEnabled && !codexEnabled) {
    return (
      <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-6 text-center">
        <Sparkles className="mx-auto h-6 w-6 text-cyan-500" />
        <p className="mt-2 text-sm font-medium text-[var(--text-primary)]">
          当前仅启用了 T3 Code 引擎
        </p>
        <p className="mt-1 text-xs text-[var(--text-muted)]">
          T3 Code 的全局 MCP 与模型配置由 T3 Code 自身管理；如需管理本项目的 .claude/、.agents/ 或 Codex config.toml 配置，可在「设置 → AI 引擎与 MCP」中勾选对应引擎。
        </p>
      </div>
    );
  }

  const renderEngineSwitcher = () => {
    if (configEngineCount <= 1) return null;
    return (
      <div
        data-testid="ai-config-engine-switcher"
        className="inline-flex flex-wrap items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs"
      >
        {claudeEnabled && (
          <button
            type="button"
            onClick={() => setEngineView("claude")}
            className={`rounded-md px-3 py-1 font-medium transition ${
              engineView === "claude"
                ? "bg-sky-600 text-white shadow-xs"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            Claude Code (.claude)
          </button>
        )}
        {agyEnabled && (
          <button
            type="button"
            onClick={() => setEngineView("agy")}
            className={`inline-flex items-center gap-1 rounded-md px-3 py-1 font-medium transition ${
              engineView === "agy"
                ? "bg-indigo-600 text-white shadow-xs"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Sparkles
              className={`h-3 w-3 ${
                engineView === "agy" ? "text-white" : "text-indigo-500"
              }`}
            />
            反重力 AGY (.agents / GEMINI.md)
          </button>
        )}
        {codexEnabled && (
          <button
            type="button"
            onClick={() => setEngineView("codex")}
            className={`inline-flex items-center gap-1 rounded-md px-3 py-1 font-medium transition ${
              engineView === "codex"
                ? "bg-amber-600 text-white shadow-xs"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Terminal
              className={`h-3 w-3 ${
                engineView === "codex" ? "text-white" : "text-amber-500"
              }`}
            />
            Codex CLI (config.toml / AGENTS.md)
          </button>
        )}
      </div>
    );
  };

  if (engineView === "codex") {
    return (
      <div className="space-y-4">
        {configEngineCount > 1 && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            {renderEngineSwitcher()}
          </div>
        )}
        <Suspense
          fallback={
            <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-6 text-xs text-[var(--text-muted)]">
              正在加载 Codex CLI 配置工作台...
            </div>
          }
        >
          <CodexConfigWorkspace
            projectPath={projectPath}
            onConfirm={onConfirm}
            onToast={onToast}
          />
        </Suspense>
      </div>
    );
  }

  if (engineView === "agy") {
    return (
      <div className="space-y-4">
        {configEngineCount > 1 && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            {renderEngineSwitcher()}
          </div>
        )}
        <Suspense
          fallback={
            <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-6 text-xs text-[var(--text-muted)]">
              正在加载反重力 AGY 配置工作台...
            </div>
          }
        >
          <AgyConfigWorkspace
            projectPath={projectPath}
            onProfileLoaded={setAgyParityProfile}
            onConfirm={onConfirm}
            onToast={onToast}
          />
        </Suspense>
      </div>
    );
  }

  if (loading && !config) {
    return (
      <div className="py-12 text-center text-xs text-[var(--text-muted)]">
        正在读取项目 AI 配置全景（MCP / 插件 / 能力 / 行为 / 指令）...
      </div>
    );
  }
  if (!config) return null;

  const enabledPluginCount = config.plugins.filter((p) => p.effectiveEnabled).length;
  const overriddenSkillCount = config.globalSkills.filter(
    (s) => s.effectiveSource === "local" || s.effectiveSource === "shared"
  ).length;
  const contextBudget = config.contextBudget;
  const writeScopeLabel = writeScope === "local" ? "仅本机 (.local)" : "项目共享";

  const updateGlobalDisabled = async (nextDisabled: string[]) => {
    const prevDisabled = [
      ...config.globalMcps.filter((m) => !m.enabled).map((m) => m.name),
      ...(config.localProjectMcps ?? []).filter((m) => !m.enabled).map((m) => m.name),
    ];
    const disabledSet = new Set(nextDisabled);
    const prevConfig = config;
    const optimistic: ProjectAiProfile = {
      ...config,
      globalMcps: config.globalMcps.map((m) => ({
        ...m,
        enabled: !disabledSet.has(m.name),
      })),
      localProjectMcps: (config.localProjectMcps ?? []).map((m) => ({
        ...m,
        enabled: !disabledSet.has(m.name),
      })),
    };
    setConfig(optimistic);
    setCachedClaudeProfile(projectId, optimistic);
    setSavingMcp(true);
    try {
      await api.setProjectDisabledMcpServers(projectId, nextDisabled);
      await loadConfig(true);
      onToast("已安全更新该项目在 ~/.claude.json 中的 MCP 启用状态", "success", {
        label: "撤销",
        onClick: async () => {
          try {
            await api.setProjectDisabledMcpServers(projectId, prevDisabled);
            await loadConfig(true);
            onToast("已撤销 MCP 启用状态修改", "info");
          } catch (e) {
            onToast(`撤销失败: ${String(e)}`, "error");
          }
        },
      });
    } catch (err) {
      setConfig(prevConfig);
      setCachedClaudeProfile(projectId, prevConfig);
      onToast(`更新全局 MCP 禁用列表失败: ${String(err)}`, "error");
    } finally {
      setSavingMcp(false);
    }
  };

  const toggleSingleGlobalMcp = (server: McpServerView) => {
    const curDisabled = new Set([
      ...config.globalMcps.filter((m) => !m.enabled).map((m) => m.name),
      ...(config.localProjectMcps ?? []).filter((m) => !m.enabled).map((m) => m.name),
    ]);
    if (server.enabled) curDisabled.add(server.name);
    else curDisabled.delete(server.name);
    updateGlobalDisabled(Array.from(curDisabled));
  };

  const setGroupGlobalMcp = (groupKey: string, enable: boolean) => {
    const groupServers = groupedGlobalMcps[groupKey] ?? [];
    if (groupServers.length === 0) return;
    const curDisabled = new Set([
      ...config.globalMcps.filter((m) => !m.enabled).map((m) => m.name),
      ...(config.localProjectMcps ?? []).filter((m) => !m.enabled).map((m) => m.name),
    ]);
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

  const togglePlugin = async (plugin: PluginItemView) => {
    const nextEnabled = !plugin.effectiveEnabled;
    const prevEnabled = plugin.effectiveEnabled;
    const prevConfig = config;
    const optimistic: ProjectAiProfile = {
      ...config,
      plugins: config.plugins.map((p) =>
        p.id === plugin.id
          ? {
              ...p,
              effectiveEnabled: nextEnabled,
              effectiveSource: writeScope,
              ...(writeScope === "local"
                ? { localOverride: nextEnabled }
                : { sharedOverride: nextEnabled }),
            }
          : p
      ),
    };
    setConfig(optimistic);
    setCachedClaudeProfile(projectId, optimistic);
    setBusy(`plugin:${plugin.id}`);
    try {
      const msg = await api.setProjectPluginEnabled(
        projectId,
        plugin.id,
        nextEnabled,
        writeScope
      );
      await loadConfig(true);
      onToast(msg, "success", {
        label: "撤销",
        onClick: async () => {
          try {
            await api.setProjectPluginEnabled(
              projectId,
              plugin.id,
              prevEnabled,
              writeScope
            );
            await loadConfig(true);
            onToast(`已撤销插件「${plugin.name}」切换`, "info");
          } catch (e) {
            onToast(`撤销失败: ${String(e)}`, "error");
          }
        },
      });
    } catch (err) {
      setConfig(prevConfig);
      setCachedClaudeProfile(projectId, prevConfig);
      onToast(`切换插件失败: ${String(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const handleSyncParityToAgy = async () => {
    if (!crossEngineParity || !agyParityProfile) return;
    setBusy("parity-sync-agy");
    const summaryParts: string[] = [];
    try {
      const missingMcpNames = new Set(
        crossEngineParity.claudeOnlyProjectMcps.map((n) => n.toLowerCase())
      );
      const mcpSelections = agyParityProfile.claudeSyncableMcps
        .filter(
          (m) =>
            m.supportedByAgy &&
            !m.existsInAgyProject &&
            !m.existsInAgyGlobal &&
            missingMcpNames.has(m.name.toLowerCase())
        )
        .map((m) => ({ name: m.name, sourceScope: m.sourceScope }));

      if (mcpSelections.length > 0) {
        const rep = await api.syncSelectedClaudeMcpsToAgy(
          projectPath,
          "project",
          mcpSelections
        );
        if (rep.syncedCount > 0) {
          summaryParts.push(`MCP ${rep.syncedCount} 个`);
        }
      }

      if (crossEngineParity.claudeOnlyProjectSkills.length > 0) {
        const rep = await api.syncClaudeSkillsToAgy(projectPath);
        if (rep.syncedCount > 0) {
          summaryParts.push(`Skills ${rep.syncedCount} 个`);
        }
      }

      if (crossEngineParity.missingGeminiLink) {
        await api.createAgyRuleFile(projectPath, "gemini_md_link_claude");
        summaryParts.push("GEMINI.md 链接");
      }

      const freshAgy = await api.getProjectAgyProfile(projectPath);
      setCachedAgyProfile(projectPath, freshAgy);
      setAgyParityProfile(freshAgy);
      await loadConfig(true);

      onToast(
        summaryParts.length > 0
          ? `已一键对齐到反重力 AGY：${summaryParts.join(" · ")}`
          : "当前可自动同步的差异已全部对齐（SSE / 影子副本需手动处理）",
        summaryParts.length > 0 ? "success" : "info"
      );
    } catch (err) {
      onToast(`一键同步到反重力失败: ${String(err)}`, "error");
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

  const activeMcpNames = new Set([
    ...config.globalMcps.filter((m) => m.enabled).map((m) => m.name),
    ...(config.localProjectMcps ?? []).filter((m) => m.enabled).map((m) => m.name),
    ...config.projectMcps.filter((m) => m.enabled).map((m) => m.name),
  ]);
  const totalUniqueMcpNames = new Set([
    ...config.globalMcps.map((m) => m.name),
    ...(config.localProjectMcps ?? []).map((m) => m.name),
    ...config.projectMcps.map((m) => m.name),
    ...(config.dormantMcps ?? []).map((m) => m.name),
  ]);

  const tabs: { key: WorkspaceTab; label: string; count: string }[] = [
    {
      key: "mcp",
      label: "MCP",
      count: `${activeMcpNames.size}/${totalUniqueMcpNames.size}`,
    },
    {
      key: "plugins",
      label: "插件",
      count: `${enabledPluginCount}/${config.plugins.length}`,
    },
    {
      key: "skills",
      label: "Skills",
      count: `${config.globalSkills.length}${overriddenSkillCount > 0 ? ` · ${overriddenSkillCount}` : ""}`,
    },
    {
      key: "behavior",
      label: "行为",
      count: `${config.hooks.length}`,
    },
    {
      key: "instructions",
      label: "指令",
      count: `${config.projectRules.length + config.globalRules.length}`,
    },
  ];

  return (
    <div className="space-y-4">
      {configEngineCount > 1 && (
      <div className="flex flex-wrap items-center justify-between gap-2">
        {renderEngineSwitcher()}

        {crossEngineParity &&
          (crossEngineParity.claudeOnlyProjectMcps.length > 0 ||
            crossEngineParity.unsupportedSseMcps.length > 0 ||
            crossEngineParity.claudeOnlyProjectSkills.length > 0 ||
            crossEngineParity.agyShadowSkillCount > 0 ||
            crossEngineParity.missingGeminiLink) && (
            <div
              data-testid="cross-engine-parity-strip"
              className="flex flex-wrap items-center gap-1.5 rounded-lg border border-indigo-500/25 bg-indigo-500/[0.05] px-2.5 py-1 text-[11px]"
            >
              <span className="font-medium text-indigo-700 dark:text-indigo-300">
                双引擎差异：
              </span>
              {crossEngineParity.claudeOnlyProjectMcps.length > 0 && (
                <span
                  title={`仅在 Claude 启用的项目 MCP：${crossEngineParity.claudeOnlyProjectMcps.join(", ")}`}
                  className="rounded-full bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:text-indigo-300"
                >
                  AGY 缺 {crossEngineParity.claudeOnlyProjectMcps.length} 个 MCP
                </span>
              )}
              {crossEngineParity.claudeOnlyProjectSkills.length > 0 && (
                <span
                  title={`仅在 Claude 的项目 Skill：${crossEngineParity.claudeOnlyProjectSkills.join(", ")}`}
                  className="rounded-full bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 dark:text-violet-300"
                >
                  AGY 缺 {crossEngineParity.claudeOnlyProjectSkills.length} 个 Skill
                </span>
              )}
              {crossEngineParity.unsupportedSseMcps.length > 0 && (
                <span
                  title={`AGY 不支持旧 SSE 传输：${crossEngineParity.unsupportedSseMcps.join(", ")}`}
                  className="inline-flex items-center gap-0.5 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
                >
                  <AlertTriangle className="h-2.5 w-2.5" />
                  {crossEngineParity.unsupportedSseMcps.length} SSE 不兼容
                </span>
              )}
              {crossEngineParity.agyShadowSkillCount > 0 && (
                <span className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                  {crossEngineParity.agyShadowSkillCount} 影子副本
                </span>
              )}
              {crossEngineParity.missingGeminiLink && (
                <span className="rounded-full bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-300">
                  缺 GEMINI.md 链接
                </span>
              )}
              {(crossEngineParity.claudeOnlyProjectMcps.length > 0 ||
                crossEngineParity.claudeOnlyProjectSkills.length > 0 ||
                crossEngineParity.missingGeminiLink) && (
                <button
                  type="button"
                  data-testid="parity-sync-agy-btn"
                  disabled={busy === "parity-sync-agy"}
                  onClick={() => void handleSyncParityToAgy()}
                  title="自动同步缺失的兼容 MCP（含密钥自动 .git/info/exclude）、项目 Skills 及 GEMINI.md 链接到反重力 AGY"
                  className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2 py-0.5 text-[10.5px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  <Sparkles className="h-2.5 w-2.5" />
                  {busy === "parity-sync-agy" ? "同步中..." : "一键同步差异到 AGY"}
                </button>
              )}
              <button
                type="button"
                onClick={() => setEngineView("agy")}
                className="inline-flex items-center gap-0.5 rounded-md bg-indigo-600/90 px-2 py-0.5 text-[10.5px] font-medium text-white hover:bg-indigo-600"
              >
                去反重力处理
                <ArrowRight className="h-2.5 w-2.5" />
              </button>
            </div>
          )}
      </div>
      )}

      {/* Single unified, calm top bar: 5 clean tabs on left; Budget + Presets + WriteScope on right */}
      <div
        data-testid="ai-workspace-header"
        className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] pb-2.5"
      >
        <div
          data-testid="ai-workspace-tabs"
          className="flex flex-wrap items-center gap-1 text-xs"
        >
          {tabs.map((tab) => {
            const active = workspaceTab === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                data-testid={`ai-tab-${tab.key}`}
                onClick={() => setWorkspaceTab(tab.key)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-medium transition ${
                  active
                    ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-hairline)]"
                    : "text-[var(--text-muted)] hover:bg-[var(--surface-panel)]/60 hover:text-[var(--text-primary)]"
                }`}
              >
                <span>{tab.label}</span>
                <span className="font-mono text-[10.5px] font-normal text-[var(--text-muted)]">
                  {tab.count}
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {contextBudget && (
            <button
              type="button"
              data-testid="ai-context-budget-bar"
              onClick={() => setShowBudgetBreakdown((v) => !v)}
              title={`点击展开常驻上下文 Top 消耗排行：\n• MCP: ~${contextBudget.mcpTokens} tokens\n• Skills: ~${contextBudget.skillsTokens} tokens\n• 插件: ~${contextBudget.pluginsTokens} tokens\n• 已通过项目精简节省: ~${contextBudget.savedTokens} tokens`}
              className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] ring-1 transition ${
                showBudgetBreakdown
                  ? "bg-sky-500/12 text-sky-700 ring-sky-500/40 dark:text-sky-300"
                  : "bg-[var(--surface-panel)] ring-[var(--border-hairline)] hover:ring-sky-500/40"
              }`}
            >
              <Gauge className="h-3.5 w-3.5 text-sky-500" />
              <span className="font-mono font-medium text-[var(--text-primary)]">
                ~{formatEstTokens(contextBudget.totalTokens)} tok
              </span>
              {contextBudget.savedTokens > 0 && (
                <span className="font-mono text-[10.5px] text-emerald-600 dark:text-emerald-400">
                  -{formatEstTokens(contextBudget.savedTokens)}
                </span>
              )}
            </button>
          )}

          <button
            type="button"
            data-testid="ai-open-update-radar"
            onClick={() => setShowUpdateRadar(true)}
            title="按需检查 Claude 插件、本地固定版 MCP 与 CC-Switch 上游 Skills 是否有新版本"
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
          >
            <ArrowUpCircle
              className={`h-3.5 w-3.5 ${
                cachedUpdateRadar && cachedUpdateRadar.totalOutdated > 0
                  ? "text-amber-500"
                  : "text-sky-500"
              }`}
            />
            更新雷达
            {cachedUpdateRadar && cachedUpdateRadar.totalOutdated > 0 && (
              <span className="rounded-full bg-amber-500/20 px-1.5 py-0.2 font-mono text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                {cachedUpdateRadar.totalOutdated}
              </span>
            )}
          </button>

          <button
            type="button"
            data-testid="ai-open-presets"
            onClick={() => setShowPresets(true)}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
          >
            <Sliders className="h-3.5 w-3.5 text-sky-500" />
            预设
          </button>

          <div
            data-testid="ai-write-scope"
            className="inline-flex rounded-lg bg-[var(--surface-base)] p-0.5 text-[11px] ring-1 ring-[var(--border-hairline)]"
          >
            <button
              type="button"
              data-testid="ai-scope-local"
              onClick={() => setWriteScope("local")}
              title="写入 .claude/settings.local.json（仅本机生效，不污染 Git，自动 .ai-pm.bak 备份）"
              className={`rounded-md px-2 py-0.5 font-medium transition ${
                writeScope === "local"
                  ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              仅本机
            </button>
            <button
              type="button"
              data-testid="ai-scope-shared"
              onClick={() => setWriteScope("shared")}
              title="写入 .claude/settings.json（项目共享，会提交到 Git，自动 .ai-pm.bak 备份）"
              className={`rounded-md px-2 py-0.5 font-medium transition ${
                writeScope === "shared"
                  ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              项目共享
            </button>
          </div>
        </div>
      </div>

      {/* Expandable Always-On Context Top Consumers Breakdown */}
      {showBudgetBreakdown && contextBudget && (() => {
        const activeGlobalMcps = config.globalMcps.filter((m) => m.enabled);
        const activeLocalMcps = (config.localProjectMcps ?? []).filter((m) => m.enabled);
        const activeProjectMcps = config.projectMcps.filter((m) => m.enabled);
        const mcpConsumers = [
          ...activeGlobalMcps.map((m) => ({
            key: `g-mcp:${m.name}`,
            name: m.name,
            scope: "全局 MCP",
            tokens: m.estimatedAlwaysOnTokens ?? 550,
            onQuickReduce: () => toggleSingleGlobalMcp(m),
            reduceLabel: "该项目禁用",
          })),
          ...activeLocalMcps.map((m) => ({
            key: `l-mcp:${m.name}`,
            name: m.name,
            scope: "本机项目 MCP",
            tokens: m.estimatedAlwaysOnTokens ?? 550,
            onQuickReduce: () => toggleSingleGlobalMcp(m),
            reduceLabel: "该项目禁用",
          })),
          ...activeProjectMcps.map((m) => ({
            key: `p-mcp:${m.name}`,
            name: m.name,
            scope: "共享 MCP",
            tokens: m.estimatedAlwaysOnTokens ?? 550,
            onQuickReduce: () => setWorkspaceTab("mcp"),
            reduceLabel: "去 MCP 管理",
          })),
        ];
        const skillConsumers = config.globalSkills
          .filter((s) => s.effectiveMode === "on" || s.effectiveMode === "name-only")
          .map((s) => ({
            key: `g-skill:${s.name}`,
            name: s.name,
            scope: s.effectiveMode === "name-only" ? "全局 Skill (仅名称)" : "全局 Skill",
            tokens:
              s.effectiveMode === "name-only"
                ? 25
                : Math.max(40, s.estimatedAlwaysOnTokens ?? 80),
            onQuickReduce: async () => {
              try {
                await api.setProjectSkillOverrides(
                  projectId,
                  [{ skillName: s.name, mode: "user-invocable-only" }],
                  writeScope
                );
                await loadConfig(true);
                onToast(`已将「${s.name}」设为仅手动 /${s.name}（0 常驻消耗）`, "success");
              } catch (e) {
                onToast(String(e), "error");
              }
            },
            reduceLabel: "设为 0 消耗",
          }))
          .sort((a, b) => b.tokens - a.tokens);

        const topItems = [...mcpConsumers, ...skillConsumers]
          .sort((a, b) => b.tokens - a.tokens)
          .slice(0, 8);

        return (
          <div
            data-testid="ai-context-breakdown-panel"
            className="rounded-xl border border-sky-500/30 bg-sky-500/[0.04] p-3.5 text-xs"
          >
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-[var(--text-primary)]">
                  常驻上下文 Top 消耗排行
                </span>
                <span className="font-mono text-[11px] text-[var(--text-muted)]">
                  MCP ~{formatEstTokens(contextBudget.mcpTokens)} · Skills ~
                  {formatEstTokens(contextBudget.skillsTokens)} · 插件 ~
                  {formatEstTokens(contextBudget.pluginsTokens)}
                </span>
                {contextBudget.savedTokens > 0 && (
                  <span className="rounded bg-emerald-500/12 px-1.5 py-0.5 font-mono text-[10.5px] text-emerald-700 dark:text-emerald-300">
                    已节省 ~{formatEstTokens(contextBudget.savedTokens)} tok
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => setShowBudgetBreakdown(false)}
                className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                收起
              </button>
            </div>
            {topItems.length === 0 ? (
              <p className="text-[11px] text-[var(--text-muted)]">
                当前没有高消耗的常驻 MCP 或全局 Skill。
              </p>
            ) : (
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {topItems.map((it) => (
                  <div
                    key={it.key}
                    className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-medium text-[var(--text-primary)]">
                        {it.name}
                      </div>
                      <div className="text-[10.5px] text-[var(--text-muted)]">
                        {it.scope} ·{" "}
                        <span className="font-mono text-sky-600 dark:text-sky-400">
                          ~{it.tokens} tok
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={it.onQuickReduce}
                      className="shrink-0 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:border-amber-500/40 hover:text-amber-700 dark:hover:text-amber-300"
                    >
                      {it.reduceLabel}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })()}

      {/* ---------------- Tab: MCP ---------------- */}
      {workspaceTab === "mcp" && (
        <McpWorkspacePane
          projectId={projectId}
          projectPath={projectPath}
          config={config}
          writeScope={writeScope}
          savingMcp={savingMcp}
          onToggleSingleGlobalMcp={toggleSingleGlobalMcp}
          onSetGroupGlobalMcp={setGroupGlobalMcp}
          onToggleProjectMcp={toggleProjectMcp}
          onReloadProfile={() => loadConfig(true)}
          onConfirm={onConfirm}
          onToast={onToast}
        />
      )}

      {/* ---------------- Tab: Plugins & Marketplace ---------------- */}
      {workspaceTab === "plugins" && (
        <Suspense
          fallback={
            <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-6 text-xs text-[var(--text-muted)]">
              正在加载插件与市场工作区...
            </div>
          }
        >
          <PluginsMarketplacePane
            projectId={projectId}
            plugins={config.plugins}
            writeScope={writeScope}
            busy={busy}
            onTogglePlugin={togglePlugin}
            onRestorePluginInheritance={restorePluginInheritance}
            onReloadProfile={() => loadConfig(true)}
            onConfirm={onConfirm}
            onToast={onToast}
          />
        </Suspense>
      )}

      {/* ---------------- Tab: Skills & Abilities ---------------- */}
      {workspaceTab === "skills" && (
        <Suspense
          fallback={
            <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-6 text-xs text-[var(--text-muted)]">
              正在加载 Skills 与能力工作区...
            </div>
          }
        >
          <SkillsAbilitiesPane
            projectId={projectId}
            config={config}
            writeScope={writeScope}
            onReloadProfile={() => loadConfig(true)}
            onOpenImportGlobal={(kind) => {
              setImportKind(kind);
              setImportSearch("");
            }}
            onOpenCreator={(kind) =>
              setCreator({
                kind,
                template: kind === "agent" ? "reviewer" : "pipeline",
                name: "",
                paths: "",
              })
            }
            onRemoveProjectItem={removeProjectItem}
            onJumpToPlugins={() => setWorkspaceTab("plugins")}
            onConfirm={onConfirm}
            onToast={onToast}
          />
        </Suspense>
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

      {/* ---------------- Preset Manager Modal ---------------- */}
      {showUpdateRadar && (
        <Suspense fallback={null}>
          <AiUpdateRadarDrawer
            initialReport={cachedUpdateRadar}
            onReportChange={(next) => setCachedUpdateRadar(next)}
            onPluginsUpdated={() => {
              void loadConfig(true);
            }}
            onToast={onToast}
            onClose={() => setShowUpdateRadar(false)}
          />
        </Suspense>
      )}

      {showPresets && (
        <Suspense fallback={null}>
          <PresetManagerModal
            projectId={projectId}
            profile={config}
            writeScope={writeScope}
            onClose={() => setShowPresets(false)}
            onApplied={() => loadConfig(true)}
            onToast={onToast}
          />
        </Suspense>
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
