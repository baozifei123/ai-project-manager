import { effectiveLastActiveTs } from "./overviewUtils";
import {
  PRIORITY_RANK,
  projectTitle,
  type Priority,
  type ProjectView,
} from "../types";

export type CommandInputMode = "all" | "capture" | "commands";

export interface ParsedQuickCapture {
  rawBody: string;
  title: string;
  priority: Priority;
  projectHint: string | null;
  matchedProject: ProjectView | null;
  candidateProjects: ProjectView[];
}

export function detectCommandInputMode(rawQuery: string): {
  mode: CommandInputMode;
  body: string;
} {
  const trimmedStart = rawQuery.trimStart();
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
