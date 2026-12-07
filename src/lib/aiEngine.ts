import { api } from "../api";
import type { AiEngine, AppSettings, ProjectView } from "../types";

export function resolveEffectiveEngine(
  project?: Pick<ProjectView, "preferredAiEngine"> | null,
  settings?: Pick<AppSettings, "defaultAiEngine"> | null
): AiEngine {
  if (
    project?.preferredAiEngine === "agy" ||
    project?.preferredAiEngine === "claude" ||
    project?.preferredAiEngine === "t3"
  ) {
    return project.preferredAiEngine;
  }
  if (settings?.defaultAiEngine === "agy") return "agy";
  if (settings?.defaultAiEngine === "t3") return "t3";
  return "claude";
}

export function engineDisplayName(engine: AiEngine): string {
  if (engine === "agy") return "反重力 CLI";
  if (engine === "t3") return "T3 Code";
  return "Claude Code";
}

export function engineShortTag(engine: AiEngine): string {
  if (engine === "agy") return "AGY";
  if (engine === "t3") return "T3";
  return "CC";
}

export async function launchEngineInit(
  engine: AiEngine,
  projectPath: string,
  projectTitle?: string | null
): Promise<void> {
  if (engine === "t3") {
    await api.openT3Project(projectPath, projectTitle);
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
  if (engine === "t3") {
    await api.openT3Project(projectPath, projectTitle);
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
  if (engine === "t3") {
    const rep = await api.startT3Thread(projectPath, prompt, title, worktreeBase);
    return { t3ThreadId: rep.threadId };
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
  if (engine === "t3") {
    const rep = await api.startT3Thread(
      projectPath,
      prompt,
      name,
      useWorktree ? worktreeBase ?? "HEAD" : null
    );
    return `T3 线程已创建 (${rep.threadId.slice(0, 8)})`;
  }
  if (engine === "agy") {
    return api.launchAgyBackgroundTask(projectPath, prompt, null);
  }
  return api.launchClaudeBackgroundTask(projectPath, prompt, useWorktree, name);
}
