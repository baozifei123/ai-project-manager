import type {
  AgentSessionEntry,
  AgentStealthOverview,
  HiddenAgentEntry,
} from "../types";

export function normalizeWinPathKey(raw: string): string {
  const replaced = raw.trim().replace(/\//g, "\\");
  if (replaced.length === 3 && replaced.endsWith(":\\")) {
    return replaced.toLowerCase();
  }
  const trimmed = replaced.replace(/\\+$/, "");
  if (trimmed.length === 2 && trimmed.endsWith(":")) {
    return `${trimmed}\\`.toLowerCase();
  }
  return trimmed.toLowerCase();
}

export function cwdMatchesProject(
  cwd: string | null | undefined,
  projectPath: string
): boolean {
  if (!cwd) return false;
  const cwdKey = normalizeWinPathKey(cwd);
  const projKey = normalizeWinPathKey(projectPath);
  if (!projKey) return false;
  if (cwdKey === projKey) return true;
  const prefix = projKey.endsWith("\\") ? projKey : `${projKey}\\`;
  return cwdKey.startsWith(prefix);
}

export interface ProjectStealthStats {
  visible: AgentSessionEntry[];
  hidden: HiddenAgentEntry[];
  liveCount: number;
  workingLiveCount: number;
  isProtected: boolean;
}

export function getProjectStealthStats(
  overview: AgentStealthOverview | null,
  projectPath: string
): ProjectStealthStats {
  if (!overview) {
    return {
      visible: [],
      hidden: [],
      liveCount: 0,
      workingLiveCount: 0,
      isProtected: false,
    };
  }
  const projKey = normalizeWinPathKey(projectPath);
  const visible = overview.visibleAgents.filter((a) =>
    cwdMatchesProject(a.cwd, projectPath)
  );
  const hidden = overview.hiddenAgents.filter((h) =>
    cwdMatchesProject(h.cwd, projectPath)
  );
  const liveCount = visible.filter((a) => a.isLive).length;
  const workingLiveCount = visible.filter(
    (a) => a.isLive && a.state === "working"
  ).length;
  const isProtected = overview.protectedProjectPaths.some(
    (p) => normalizeWinPathKey(p) === projKey
  );
  return { visible, hidden, liveCount, workingLiveCount, isProtected };
}
