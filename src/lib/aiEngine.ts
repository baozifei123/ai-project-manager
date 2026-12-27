import { api } from "../api";
import type {
  AiEngine,
  AppSettings,
  PrimaryWorkbenchMode,
  ProjectView,
} from "../types";

export const ALL_AI_ENGINES: readonly AiEngine[] = [
  "claude",
  "agy",
  "t3",
  "codex",
  "orca",
] as const;

function isKnownAiEngine(v: unknown): v is AiEngine {
  return (
    v === "claude" ||
    v === "agy" ||
    v === "t3" ||
    v === "codex" ||
    v === "orca"
  );
}

export function getEnabledEngines(
  settings?: Pick<AppSettings, "enabledAiEngines"> | null
): AiEngine[] {
  const raw = settings?.enabledAiEngines;
  if (!Array.isArray(raw) || raw.length === 0) {
    return [...ALL_AI_ENGINES];
  }
  const clean: AiEngine[] = [];
  for (const item of raw) {
    if (isKnownAiEngine(item) && !clean.includes(item)) {
      clean.push(item);
    }
  }
  return clean.length > 0 ? clean : [...ALL_AI_ENGINES];
}

/** Neutral monospace pill base shared by all 4 AI engines */
export const ENGINE_NEUTRAL_PILL_CLASS =
  "border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-[var(--text-secondary)]";

/** Canonical 6px identity dot per engine across all views */
export const ENGINE_DOT_CLASS: Record<AiEngine, string> = {
  claude: "bg-violet-500",
  t3: "bg-sky-500",
  codex: "bg-amber-500",
  agy: "bg-emerald-500",
  orca: "bg-cyan-500",
};

export const ENGINE_UI_META: Record<
  AiEngine,
  {
    label: string;
    shortLabel: string;
    dotClass: string;
    badgeClass: string;
    chipClass: string;
  }
> = {
  t3: {
    label: "T3",
    shortLabel: "T3",
    dotClass: ENGINE_DOT_CLASS.t3,
    badgeClass: ENGINE_NEUTRAL_PILL_CLASS,
    chipClass: "bg-[var(--surface-subtle)] text-[var(--text-secondary)]",
  },
  claude: {
    label: "Claude",
    shortLabel: "CC",
    dotClass: ENGINE_DOT_CLASS.claude,
    badgeClass: ENGINE_NEUTRAL_PILL_CLASS,
    chipClass: "bg-[var(--surface-subtle)] text-[var(--text-secondary)]",
  },
  agy: {
    label: "AGY",
    shortLabel: "AGY",
    dotClass: ENGINE_DOT_CLASS.agy,
    badgeClass: ENGINE_NEUTRAL_PILL_CLASS,
    chipClass: "bg-[var(--surface-subtle)] text-[var(--text-secondary)]",
  },
  codex: {
    label: "Codex",
    shortLabel: "CDX",
    dotClass: ENGINE_DOT_CLASS.codex,
    badgeClass: ENGINE_NEUTRAL_PILL_CLASS,
    chipClass: "bg-[var(--surface-subtle)] text-[var(--text-secondary)]",
  },
  orca: {
    label: "Orca",
    shortLabel: "ORC",
    dotClass: ENGINE_DOT_CLASS.orca,
    badgeClass: ENGINE_NEUTRAL_PILL_CLASS,
    chipClass: "bg-[var(--surface-subtle)] text-[var(--text-secondary)]",
  },
};

export function resolvePrimaryWorkbench(
  settings?: Pick<AppSettings, "primaryWorkbench" | "t3ArchiveMode"> | null
): PrimaryWorkbenchMode {
  const raw = settings?.primaryWorkbench;
  if (raw === "orca" || raw === "t3" || raw === "dual") {
    return raw;
  }
  return settings?.t3ArchiveMode ? "orca" : "dual";
}

/**
 * Returns whether an engine is active in the current primary workbench mode.
 * Atomic engines (`claude`, `codex`, `agy`) are always active when enabled;
 * outer host workbenches (`orca`, `t3`) yield to each other in single-host mode.
 */
export function isWorkbenchActiveInMode(
  engine: AiEngine,
  settings?: Pick<AppSettings, "primaryWorkbench" | "t3ArchiveMode"> | null
): boolean {
  const mode = resolvePrimaryWorkbench(settings);
  if (mode === "orca" && engine === "t3") return false;
  if (mode === "t3" && engine === "orca") return false;
  return true;
}

export function workbenchModeLabel(mode: PrimaryWorkbenchMode): string {
  if (mode === "orca") return "Orca 主力";
  if (mode === "t3") return "T3 主力";
  return "双开并行";
}

export function resolveEffectiveEngine(
  project?: Pick<ProjectView, "preferredAiEngine"> | null,
  settings?: Pick<
    AppSettings,
    "defaultAiEngine" | "enabledAiEngines" | "primaryWorkbench" | "t3ArchiveMode"
  > | null
): AiEngine {
  const enabled = getEnabledEngines(settings);
  const mode = resolvePrimaryWorkbench(settings);
  const mapHostToPrimary = (candidate: AiEngine): AiEngine => {
    if (mode === "orca" && candidate === "t3" && enabled.includes("orca")) {
      return "orca";
    }
    if (mode === "t3" && candidate === "orca" && enabled.includes("t3")) {
      return "t3";
    }
    return candidate;
  };
  if (
    isKnownAiEngine(project?.preferredAiEngine) &&
    enabled.includes(project.preferredAiEngine)
  ) {
    return mapHostToPrimary(project.preferredAiEngine);
  }
  if (
    isKnownAiEngine(settings?.defaultAiEngine) &&
    enabled.includes(settings.defaultAiEngine)
  ) {
    return mapHostToPrimary(settings.defaultAiEngine);
  }
  // When no explicit default/project preference is set, favor the primary host if enabled.
  if (mode === "orca" && enabled.includes("orca")) return "orca";
  if (mode === "t3" && enabled.includes("t3")) return "t3";
  return mapHostToPrimary(enabled[0]);
}

export function engineDisplayName(engine: AiEngine): string {
  if (engine === "agy") return "Antigravity";
  if (engine === "t3") return "T3 Code";
  if (engine === "codex") return "Codex";
  if (engine === "orca") return "Orca";
  return "Claude Code";
}

export function engineShortTag(engine: AiEngine): string {
  if (engine === "agy") return "AGY";
  if (engine === "t3") return "T3";
  if (engine === "codex") return "Codex";
  if (engine === "orca") return "Orca";
  return "Claude";
}

export async function launchEngineInit(
  engine: AiEngine,
  projectPath: string,
  projectTitle?: string | null
): Promise<void> {
  if (engine === "orca") {
    await api.launchOrcaAgent({ projectPath, focus: true });
    return;
  }
  if (engine === "t3") {
    await api.openT3Project(projectPath, projectTitle);
    return;
  }
  if (engine === "codex") {
    await api.openCodexInitTerminal(projectPath);
    return;
  }
  if (engine === "agy") {
    await api.openAgyInitTerminal(projectPath);
  } else {
    await api.openClaudeInitTerminal(projectPath);
  }
}

export async function launchEngineContinue(
  engine: AiEngine,
  projectPath: string,
  projectTitle?: string | null
): Promise<void> {
  if (engine === "orca") {
    await api.launchOrcaAgent({ projectPath, focus: true });
    return;
  }
  if (engine === "t3") {
    await api.openT3Project(projectPath, projectTitle);
    return;
  }
  if (engine === "codex") {
    await api.openCodexContinueTerminal(projectPath);
    return;
  }
  if (engine === "agy") {
    await api.openAgyContinueTerminal(projectPath);
  } else {
    await api.openClaudeContinueTerminal(projectPath);
  }
}

export async function launchEngineWithPrompt(
  engine: AiEngine,
  projectPath: string,
  prompt: string,
  title?: string | null,
  worktreeBase?: string | null
): Promise<{ t3ThreadId?: string }> {
  if (engine === "orca") {
    await api.launchOrcaAgent({ projectPath, prompt, focus: true });
    return {};
  }
  if (engine === "t3") {
    const rep = await api.startT3Thread(projectPath, prompt, title, worktreeBase);
    return { t3ThreadId: rep.threadId };
  }
  if (engine === "codex") {
    await api.openCodexWithPromptTerminal(projectPath, prompt);
    return {};
  }
  if (engine === "agy") {
    await api.openAgyWithPromptTerminal(projectPath, prompt);
  } else {
    await api.openClaudeWithPromptTerminal(projectPath, prompt);
  }
  return {};
}

export async function launchEngineBackground(
  engine: AiEngine,
  projectPath: string,
  prompt: string,
  useWorktree = false,
  name?: string | null,
  worktreeBase?: string | null
): Promise<string> {
  if (engine === "orca") {
    const rep = await api.launchOrcaAgent({
      projectPath,
      prompt,
      focus: false,
    });
    const suffix = rep.orcaSessionId ? ` (${rep.orcaSessionId.slice(0, 8)})` : "";
    return `Orca 会话已启动${suffix}`;
  }
  if (engine === "t3") {
    const rep = await api.startT3Thread(
      projectPath,
      prompt,
      name,
      useWorktree ? worktreeBase ?? "HEAD" : null
    );
    return `T3 线程已创建 (${rep.threadId.slice(0, 8)})`;
  }
  if (engine === "codex") {
    return api.launchCodexBackgroundTask(projectPath, prompt);
  }
  if (engine === "agy") {
    return api.launchAgyBackgroundTask(projectPath, prompt, null);
  }
  return api.launchClaudeBackgroundTask(projectPath, prompt, useWorktree, name);
}
