import { effectiveLastActiveTs } from "./overviewUtils";
import { resolveEffectiveEngine } from "./aiEngine";
import {
  PRIORITY_RANK,
  projectTitle,
  type AiEngine,
  type Priority,
  type ProjectView,
} from "../types";

export type CommandInputMode =
  | "all"
  | "sessions"
  | "prompt"
  | "progress"
  | "capture"
  | "commands";

export interface ParsedQuickCapture {
  rawBody: string;
  title: string;
  priority: Priority;
  projectHint: string | null;
  matchedProject: ProjectView | null;
  candidateProjects: ProjectView[];
}

export interface ParsedDirectPrompt {
  rawBody: string;
  prompt: string;
  projectHint: string | null;
  matchedProject: ProjectView | null;
  candidateProjects: ProjectView[];
  engineOverrideFromSyntax: AiEngine | null;
  effectiveEngine: AiEngine;
}

export interface ParsedProgressLog {
  rawBody: string;
  content: string;
  projectHint: string | null;
  matchedProject: ProjectView | null;
  candidateProjects: ProjectView[];
}

export function detectCommandInputMode(rawQuery: string): {
  mode: CommandInputMode;
  body: string;
} {
  const trimmedStart = rawQuery.trimStart();
  if (trimmedStart.startsWith("?") || trimmedStart.startsWith("？")) {
    return { mode: "sessions", body: trimmedStart.slice(1).trimStart() };
  }
  if (trimmedStart.startsWith("@") || trimmedStart.startsWith("＠")) {
    return { mode: "prompt", body: trimmedStart.slice(1).trimStart() };
  }
  if (trimmedStart.startsWith("#") || trimmedStart.startsWith("＃")) {
    return { mode: "progress", body: trimmedStart.slice(1).trimStart() };
  }
  if (trimmedStart.startsWith("+")) {
    return { mode: "capture", body: trimmedStart.slice(1).trimStart() };
  }
  if (trimmedStart.startsWith(">")) {
    return { mode: "commands", body: trimmedStart.slice(1).trimStart() };
  }
  return { mode: "all", body: rawQuery.trim() };
}

function sortProjectsForDefault(projects: ProjectView[]): ProjectView[] {
  return [...projects]
    .filter((p) => p.stage !== "archived" && !p.isHidden)
    .sort((a, b) => {
      if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
      const pr = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
      if (pr !== 0) return pr;
      return effectiveLastActiveTs(b) - effectiveLastActiveTs(a);
    });
}

function scoreProjectMatch(p: ProjectView, hintLower: string): number {
  const title = projectTitle(p).toLowerCase();
  const folder = p.folderName.toLowerCase();
  const group = (p.groupName ?? "").toLowerCase();
  if (title === hintLower || folder === hintLower) return 100;
  if (title.startsWith(hintLower) || folder.startsWith(hintLower)) return 80;
  if (title.includes(hintLower) || folder.includes(hintLower)) return 60;
  if (group && group.includes(hintLower)) return 40;
  if (p.tags.some((t) => t.toLowerCase().includes(hintLower))) return 30;
  return 0;
}

/**
 * Parse `+ [@project] [!高|!中|!低|!high|!low] <todo title>` syntax for 1-second capture.
 */
export function parseQuickCaptureInput(
  body: string,
  projects: ProjectView[],
  fallbackProjectId?: string | null
): ParsedQuickCapture {
  let priority: Priority = "medium";
  let projectHint: string | null = null;
  const keptTokens: string[] = [];

  const tokens = body.split(/\s+/).filter(Boolean);
  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (
      tok === "!高" ||
      tok === "！高" ||
      lower === "!high" ||
      lower === "!h" ||
      lower === "!p0" ||
      tok === "!紧急"
    ) {
      priority = "high";
      continue;
    }
    if (tok === "!低" || tok === "！低" || lower === "!low" || lower === "!l") {
      priority = "low";
      continue;
    }
    if (
      tok === "!中" ||
      tok === "！中" ||
      lower === "!med" ||
      lower === "!medium" ||
      lower === "!m"
    ) {
      priority = "medium";
      continue;
    }
    if ((tok.startsWith("@") || tok.startsWith("＠")) && tok.length > 1 && !projectHint) {
      projectHint = tok.slice(1);
      continue;
    }
    keptTokens.push(tok);
  }

  const ordered = sortProjectsForDefault(projects);
  let candidateProjects = ordered.slice(0, 6);
  let matchedProject: ProjectView | null = null;

  if (projectHint) {
    const hintLower = projectHint.toLowerCase();
    const scored = ordered
      .map((p) => ({ p, score: scoreProjectMatch(p, hintLower) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);
    candidateProjects = scored.slice(0, 6).map((x) => x.p);
    matchedProject = candidateProjects[0] ?? null;
  } else {
    matchedProject =
      (fallbackProjectId
        ? ordered.find((p) => p.id === fallbackProjectId) ?? null
        : null) ??
      ordered[0] ??
      projects[0] ??
      null;
  }

  return {
    rawBody: body,
    title: keptTokens.join(" ").trim(),
    priority,
    projectHint,
    matchedProject,
    candidateProjects,
  };
}

function parseEngineToken(tok: string): AiEngine | null {
  switch (tok.toLowerCase()) {
    case "/t3":
    case ":t3":
      return "t3";
    case "/claude":
    case "/cc":
    case ":claude":
    case ":cc":
      return "claude";
    case "/codex":
    case "/cx":
    case ":codex":
    case ":cx":
      return "codex";
    case "/agy":
    case ":agy":
      return "agy";
    default:
      return null;
  }
}

/**
 * Parse `@<project-hint> [/t3|/claude|/codex|/agy] <prompt>` for zero-switch direct AI launch.
 */
export function parseDirectPromptInput(
  body: string,
  projects: ProjectView[],
  defaultAiEngine: AiEngine,
  enabledAiEngines: AiEngine[],
  fallbackProjectId?: string | null,
  explicitEngineOverride?: AiEngine | null
): ParsedDirectPrompt {
  const ordered = sortProjectsForDefault(projects);
  const trimmed = body.trim();
  const tokens = trimmed ? trimmed.split(/\s+/) : [];

  let projectHint: string | null = null;
  let engineOverrideFromSyntax: AiEngine | null = null;
  const promptTokens: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const eng = parseEngineToken(tok);
    if (eng && !engineOverrideFromSyntax) {
      engineOverrideFromSyntax = eng;
      continue;
    }
    if (i === 0 && !projectHint) {
      // First token after `@` is treated as project hint if it matches any project
      const matches = ordered.some((p) => scoreProjectMatch(p, tok.toLowerCase()) > 0);
      if (matches) {
        projectHint = tok;
        continue;
      }
    }
    promptTokens.push(tok);
  }

  let candidateProjects = ordered.slice(0, 6);
  let matchedProject: ProjectView | null = null;
  if (projectHint) {
    const hintLower = projectHint.toLowerCase();
    const scored = ordered
      .map((p) => ({ p, score: scoreProjectMatch(p, hintLower) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);
    candidateProjects = scored.slice(0, 6).map((x) => x.p);
    matchedProject =
      (fallbackProjectId
        ? candidateProjects.find((p) => p.id === fallbackProjectId) ?? null
        : null) ??
      candidateProjects[0] ??
      null;
  } else {
    matchedProject =
      (fallbackProjectId
        ? ordered.find((p) => p.id === fallbackProjectId) ?? null
        : null) ??
      ordered[0] ??
      projects[0] ??
      null;
  }

  const chosenEngine =
    explicitEngineOverride ??
    engineOverrideFromSyntax ??
    (matchedProject
      ? resolveEffectiveEngine(matchedProject, { defaultAiEngine, enabledAiEngines })
      : defaultAiEngine);
  const effectiveEngine = enabledAiEngines.includes(chosenEngine)
    ? chosenEngine
    : enabledAiEngines[0] ?? defaultAiEngine;

  return {
    rawBody: body,
    prompt: promptTokens.join(" ").trim(),
    projectHint,
    matchedProject,
    candidateProjects,
    engineOverrideFromSyntax,
    effectiveEngine,
  };
}

/**
 * Parse `# [@project] <progress entry>` for 1-second progress logging from Spotlight.
 */
export function parseProgressLogInput(
  body: string,
  projects: ProjectView[],
  fallbackProjectId?: string | null
): ParsedProgressLog {
  let projectHint: string | null = null;
  const keptTokens: string[] = [];

  for (const tok of body.split(/\s+/).filter(Boolean)) {
    if ((tok.startsWith("@") || tok.startsWith("＠")) && tok.length > 1 && !projectHint) {
      projectHint = tok.slice(1);
      continue;
    }
    keptTokens.push(tok);
  }

  const ordered = sortProjectsForDefault(projects);
  let candidateProjects = ordered.slice(0, 6);
  let matchedProject: ProjectView | null = null;

  if (projectHint) {
    const hintLower = projectHint.toLowerCase();
    const scored = ordered
      .map((p) => ({ p, score: scoreProjectMatch(p, hintLower) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);
    candidateProjects = scored.slice(0, 6).map((x) => x.p);
    matchedProject = candidateProjects[0] ?? null;
  } else {
    matchedProject =
      (fallbackProjectId
        ? ordered.find((p) => p.id === fallbackProjectId) ?? null
        : null) ??
      ordered[0] ??
      projects[0] ??
      null;
  }

  return {
    rawBody: body,
    content: keptTokens.join(" ").trim(),
    projectHint,
    matchedProject,
    candidateProjects,
  };
}
