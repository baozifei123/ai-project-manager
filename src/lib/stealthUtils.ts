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
  unreadCount: number;
  unreadSessions: AgentSessionEntry[];
  blockedSessions: AgentSessionEntry[];
  latestActivityTs: number | null;
  isProtected: boolean;
  presenceKind: AgentPresenceKind;
}

function parseIsoSeconds(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  if (Number.isNaN(ms) || ms <= 0) return null;
  return Math.floor(ms / 1000);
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
      unreadCount: 0,
      unreadSessions: [],
      blockedSessions: [],
      latestActivityTs: null,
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
  const unreadSessions = visible.filter((a) => Boolean(a.isUnread));
  const blockedSessions = visible.filter((a) => a.isLive && a.state === "blocked");
  const unreadCount = unreadSessions.length;
  let latestActivityTs: number | null = null;
  for (const a of visible) {
    const ts = parseIsoSeconds(a.updatedAt) ?? parseIsoSeconds(a.createdAt);
    if (ts !== null && (latestActivityTs === null || ts > latestActivityTs)) {
      latestActivityTs = ts;
    }
  }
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
    unreadCount,
    unreadSessions,
    blockedSessions,
    latestActivityTs,
    isProtected,
    presenceKind,
  };
}
