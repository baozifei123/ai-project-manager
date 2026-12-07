import { api } from "../api";
import type { AiEngine, AppSettings, ProjectView } from "../types";

export function resolveEffectiveEngine(
  project?: Pick<ProjectView, "preferredAiEngine"> | null,
  settings?: Pick<AppSettings, "defaultAiEngine"> | null
): AiEngine {
  if (project?.preferredAiEngine === "agy" || project?.preferredAiEngine === "claude") {
    return project.preferredAiEngine;
  }
  return settings?.defaultAiEngine === "agy" ? "agy" : "claude";
}

export function engineDisplayName(engine: AiEngine): string {
  return engine === "agy" ? "反重力 CLI" : "Claude Code";
}

export function engineShortTag(engine: AiEngine): string {
  return engine === "agy" ? "AGY" : "CC";
}

export async function launchEngineInit(
  engine: AiEngine,
  projectPath: string
): Promise<void> {
  if (engine === "agy") {
    await api.openAgyInitTerminal(projectPath);
  } else {
    await api.openClaudeInitTerminal(projectPath);
  }
}

export async function launchEngineContinue(
  engine: AiEngine,
  projectPath: string
): Promise<void> {
  if (engine === "agy") {
    await api.openAgyContinueTerminal(projectPath);
  } else {
    await api.openClaudeContinueTerminal(projectPath);
  }
}

export async function launchEngineWithPrompt(
  engine: AiEngine,
  projectPath: string,
  prompt: string
): Promise<void> {
  if (engine === "agy") {
    await api.openAgyWithPromptTerminal(projectPath, prompt);
  } else {
    await api.openClaudeWithPromptTerminal(projectPath, prompt);
  }
}

export async function launchEngineBackground(
  engine: AiEngine,
  projectPath: string,
  prompt: string,
  useWorktree = false,
  name?: string | null
): Promise<string> {
  if (engine === "agy") {
    return api.launchAgyBackgroundTask(projectPath, prompt, null);
  }
  return api.launchClaudeBackgroundTask(projectPath, prompt, useWorktree, name);
}
