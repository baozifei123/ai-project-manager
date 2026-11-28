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

export type AgentPresenceKind =
  | "hidden"
  | "active_live"
  | "active_panel"
  | "history_only"
  | "none";

export interface ProjectStealthStats {
  visible: AgentSessionEntry[];
  hidden: HiddenAgentEntry[];
  liveCount: number;
  activeInViewCount: number;
  workingLiveCount: number;
  isProtected: boolean;
  presenceKind: AgentPresenceKind;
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
      activeInViewCount: 0,
      workingLiveCount: 0,
      isProtected: false,
      presenceKind: "none",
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
  const activeInViewCount = visible.filter(
    (a) => a.isLive || a.isPinned || a.state !== "done"
  ).length;
  const workingLiveCount = visible.filter(
    (a) => a.isLive && a.state === "working"
  ).length;
  const isProtected = overview.protectedProjectPaths.some(
    (p) => normalizeWinPathKey(p) === projKey
  );

  let presenceKind: AgentPresenceKind = "none";
  if (hidden.length > 0) {
    presenceKind = "hidden";
  } else if (liveCount > 0) {
    presenceKind = "active_live";
  } else if (activeInViewCount > 0) {
    presenceKind = "active_panel";
  } else if (visible.length > 0) {
    presenceKind = "history_only";
  }

  return {
    visible,
    hidden,
    liveCount,
    activeInViewCount,
    workingLiveCount,
    isProtected,
    presenceKind,
  };
}
