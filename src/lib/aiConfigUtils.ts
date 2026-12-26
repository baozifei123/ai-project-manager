import type {
  AiPresetPayload,
  McpServerView,
  ProjectAiProfile,
  SkillAutoCategory,
  SkillItemInfo,
  SkillOverrideMode,
} from "../types";

export const MCP_GROUP_LABELS: Record<string, { label: string; hint: string }> = {
  qcc: {
    label: "企查查商业数据",
    hint: "企业/风控/知产/法律/标讯工具集",
  },
  finance: {
    label: "同花顺金融数据",
    hint: "A股/基金/期货/期权查询工具集",
  },
  general: {
    label: "通用与开发工具",
    hint: "CodeGraph、GitHub、Tavily、Context7 等",
  },
};

export function groupAndFilterMcps(
  items: McpServerView[],
  query: string
): Record<string, McpServerView[]> {
  const q = query.trim().toLowerCase();
  const groups: Record<string, McpServerView[]> = { qcc: [], finance: [], general: [] };
  for (const m of items) {
    if (
      q &&
      !m.name.toLowerCase().includes(q) &&
      !m.targetSummary.toLowerCase().includes(q)
    ) {
      continue;
    }
    if (!groups[m.group]) groups[m.group] = [];
    groups[m.group].push(m);
  }
  return groups;
}

const NEUTRAL_SKILL_CAT_BADGE =
  "border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-[var(--text-secondary)]";

export const SKILL_CATEGORY_META: Record<
  SkillAutoCategory,
  { label: string; badge: string; dot: string }
> = {
  dev: {
    label: "开发工程",
    badge: NEUTRAL_SKILL_CAT_BADGE,
    dot: "bg-sky-500",
  },
  audit: {
    label: "审计财税",
    badge: NEUTRAL_SKILL_CAT_BADGE,
    dot: "bg-amber-500",
  },
  finance: {
    label: "金融投研",
    badge: NEUTRAL_SKILL_CAT_BADGE,
    dot: "bg-rose-500",
  },
  office: {
    label: "办公文档",
    badge: NEUTRAL_SKILL_CAT_BADGE,
    dot: "bg-indigo-500",
  },
  media: {
    label: "视觉媒体",
    badge: NEUTRAL_SKILL_CAT_BADGE,
    dot: "bg-fuchsia-500",
  },
  thinking: {
    label: "思维框架",
    badge: NEUTRAL_SKILL_CAT_BADGE,
    dot: "bg-violet-500",
  },
  notes: {
    label: "知识检索",
    badge: NEUTRAL_SKILL_CAT_BADGE,
    dot: "bg-teal-500",
  },
  other: {
    label: "其他",
    badge: NEUTRAL_SKILL_CAT_BADGE,
    dot: "bg-zinc-400",
  },
};

export const SKILL_CATEGORY_ORDER: SkillAutoCategory[] = [
  "dev",
  "audit",
  "finance",
  "office",
  "media",
  "thinking",
  "notes",
  "other",
];

export const SKILL_MODE_META: Record<
  SkillOverrideMode,
  { label: string; short: string; hint: string; pill: string }
> = {
  on: {
    label: "启用",
    short: "启用",
    hint: "完整注入上下文并在 / 菜单显示",
    pill: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  },
  "name-only": {
    label: "仅名称",
    short: "仅名",
    hint: "只保留名称、省略描述以节省上下文 token",
    pill: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  },
  "user-invocable-only": {
    label: "仅手动",
    short: "仅手动",
    hint: "从 Claude 自动触发列表中隐藏（0 上下文占用），仍可手动 /name 调用",
    pill: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  },
  off: {
    label: "关闭",
    short: "关闭",
    hint: "从上下文与 / 菜单完全隐藏并禁止调用",
    pill: "bg-rose-500/15 text-rose-700 dark:text-rose-300",
  },
};

export function formatEstTokens(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  if (abs < 1000) return `${Math.round(n)}`;
  return `${(n / 1000).toFixed(abs >= 10000 ? 1 : 2)}k`;
}

export function formatTokenDelta(delta: number): string {
  if (delta === 0) return "0";
  const sign = delta > 0 ? "+" : "-";
  return `${sign}${formatEstTokens(Math.abs(delta))}`;
}

export function filterGlobalSkills(
  skills: SkillItemInfo[],
  opts: {
    query: string;
    category: SkillAutoCategory | "all";
    modeFilter: "all" | "overridden" | SkillOverrideMode;
    customTag?: string | null;
  }
): SkillItemInfo[] {
  const q = opts.query.trim().toLowerCase();
  return skills.filter((s) => {
    const mode = s.effectiveMode ?? "on";
    const cat = s.autoCategory ?? "other";
    if (opts.category !== "all" && cat !== opts.category) return false;
    if (opts.modeFilter === "overridden") {
      if (s.effectiveSource !== "local" && s.effectiveSource !== "shared") return false;
    } else if (opts.modeFilter !== "all" && mode !== opts.modeFilter) {
      return false;
    }
    if (opts.customTag && !(s.customTags ?? []).includes(opts.customTag)) {
      return false;
    }
    if (!q) return true;
    return (
      s.name.toLowerCase().includes(q) ||
      s.dirName.toLowerCase().includes(q) ||
      s.description.toLowerCase().includes(q) ||
      (s.customTags ?? []).some((t) => t.toLowerCase().includes(q))
    );
  });
}

export function buildPresetPayloadFromProfile(
  profile: ProjectAiProfile,
  writeScope: "local" | "shared",
  include: {
    mcp: boolean;
    skills: boolean;
    plugins: boolean;
    behavior: boolean;
  }
): AiPresetPayload {
  const disabledGlobalMcps = profile.globalMcps
    .filter((m) => !m.enabled)
    .map((m) => m.name)
    .sort();
  const enabledLocalMcps = (profile.localProjectMcps ?? [])
    .filter((m) => m.enabled)
    .map((m) => m.name)
    .sort();

  const skillOverrides: Record<string, SkillOverrideMode> = {};
  for (const s of profile.globalSkills) {
    const ov = writeScope === "local" ? s.localOverride : s.sharedOverride;
    if (ov) {
      skillOverrides[s.name] = ov;
    }
  }

  const pluginOverrides: Record<string, boolean> = {};
  for (const p of profile.plugins) {
    const ov = writeScope === "local" ? p.localEnabled : p.sharedEnabled;
    if (ov !== null && ov !== undefined) {
      pluginOverrides[p.id] = ov;
    }
  }

  const behaviorLayer =
    writeScope === "local" ? profile.behavior.local : profile.behavior.shared;

  return {
    includeMcp: include.mcp,
    disabledGlobalMcps: include.mcp ? disabledGlobalMcps : [],
    enabledLocalMcps: include.mcp ? enabledLocalMcps : [],
    includeSkills: include.skills,
    skillOverrides: include.skills ? skillOverrides : {},
    includePlugins: include.plugins,
    pluginOverrides: include.plugins ? pluginOverrides : {},
    includeBehavior: include.behavior,
    defaultMode: include.behavior ? behaviorLayer.defaultMode : null,
    model: include.behavior ? behaviorLayer.model : null,
    outputStyle: include.behavior ? behaviorLayer.outputStyle : null,
  };
}
