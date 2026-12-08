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

const EMPTY_STEALTH_STATS: ProjectStealthStats = Object.freeze({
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
  presenceKind: "none" as const,
}) as ProjectStealthStats;

interface IndexedVisibleAgent {
  entry: AgentSessionEntry;
  cwdKey: string;
  ts: number | null;
}

interface IndexedHiddenAgent {
  entry: HiddenAgentEntry;
  cwdKey: string;
}

interface StealthOverviewIndex {
  visible: IndexedVisibleAgent[];
  hidden: IndexedHiddenAgent[];
  protectedKeys: Set<string>;
  cacheByProjKey: Map<string, ProjectStealthStats>;
}

const stealthIndexWeakMap = new WeakMap<AgentStealthOverview, StealthOverviewIndex>();

function getOrBuildStealthIndex(overview: AgentStealthOverview): StealthOverviewIndex {
  const existing = stealthIndexWeakMap.get(overview);
  if (existing) return existing;

  const visible: IndexedVisibleAgent[] = [];
  for (const entry of overview.visibleAgents) {
    if (!entry.cwd) continue;
    const cwdKey = normalizeWinPathKey(entry.cwd);
    if (!cwdKey) continue;
    visible.push({
      entry,
      cwdKey,
      ts: parseIsoSeconds(entry.updatedAt) ?? parseIsoSeconds(entry.createdAt),
    });
  }

  const hidden: IndexedHiddenAgent[] = [];
  for (const entry of overview.hiddenAgents) {
    if (!entry.cwd) continue;
    const cwdKey = normalizeWinPathKey(entry.cwd);
    if (!cwdKey) continue;
    hidden.push({ entry, cwdKey });
  }

  const protectedKeys = new Set<string>();
  for (const p of overview.protectedProjectPaths) {
    const k = normalizeWinPathKey(p);
    if (k) protectedKeys.add(k);
  }

  const index: StealthOverviewIndex = {
    visible,
    hidden,
    protectedKeys,
    cacheByProjKey: new Map(),
  };
  stealthIndexWeakMap.set(overview, index);
  return index;
}

export function getProjectStealthStats(
  overview: AgentStealthOverview | null,
  projectPath: string
): ProjectStealthStats {
  if (!overview) {
    return EMPTY_STEALTH_STATS;
  }
  const projKey = normalizeWinPathKey(projectPath);
  if (!projKey) {
    return EMPTY_STEALTH_STATS;
  }

  const index = getOrBuildStealthIndex(overview);
  const cached = index.cacheByProjKey.get(projKey);
  if (cached) return cached;

  const prefix = projKey.endsWith("\\") ? projKey : `${projKey}\\`;

  const visible: AgentSessionEntry[] = [];
  const unreadSessions: AgentSessionEntry[] = [];
  const blockedSessions: AgentSessionEntry[] = [];
  let liveCount = 0;
  let activeInViewCount = 0;
  let workingLiveCount = 0;
  let latestActivityTs: number | null = null;

  for (let i = 0; i < index.visible.length; i++) {
    const item = index.visible[i];
    if (item.cwdKey === projKey || item.cwdKey.startsWith(prefix)) {
      const a = item.entry;
      visible.push(a);
      if (a.isLive) {
        liveCount += 1;
        if (a.state === "working") workingLiveCount += 1;
        else if (a.state === "blocked") blockedSessions.push(a);
      }
      if (a.isLive || a.isPinned || a.state !== "done") {
        activeInViewCount += 1;
      }
      if (a.isUnread) {
        unreadSessions.push(a);
      }
      if (item.ts !== null && (latestActivityTs === null || item.ts > latestActivityTs)) {
        latestActivityTs = item.ts;
      }
    }
  }

  const hidden: HiddenAgentEntry[] = [];
  for (let i = 0; i < index.hidden.length; i++) {
    const item = index.hidden[i];
    if (item.cwdKey === projKey || item.cwdKey.startsWith(prefix)) {
      hidden.push(item.entry);
    }
  }

  const unreadCount = unreadSessions.length;
  const isProtected = index.protectedKeys.has(projKey);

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

  const result: ProjectStealthStats = {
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
  index.cacheByProjKey.set(projKey, result);
  return result;
}
