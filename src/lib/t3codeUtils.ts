import type {
  ExternalSessionItem,
  T3ProjectEntry,
  T3ThreadEntry,
  T3WorktreeEntry,
} from "../types";

export type ThreadSortKey =
  | "updated_desc"
  | "idle_desc"
  | "items_desc"
  | "title_asc"
  | "project_asc";

export interface ThreadFilterState {
  projectId: string;
  provider: string;
  statusFilter:
    | "all"
    | "active"
    | "archived"
    | "settled"
    | "running"
    | "pinned";
  minIdleDays: number;
  hideSubagents: boolean;
  query: string;
  sortBy?: ThreadSortKey;
}

export interface ThreadProjectGroup {
  projectId: string;
  projectTitle: string;
  workspaceRoot: string;
  threads: T3ThreadEntry[];
  activeCount: number;
  runningCount: number;
}

export function filterT3Threads(
  threads: T3ThreadEntry[],
  filter: ThreadFilterState
): T3ThreadEntry[] {
  const q = filter.query.trim().toLowerCase();
  const matched = threads.filter((t) => {
    if (filter.hideSubagents && t.isSubagent) return false;
    if (filter.projectId !== "all" && t.projectId !== filter.projectId) {
      return false;
    }
    if (filter.provider !== "all" && t.provider !== filter.provider) {
      return false;
    }
    if (filter.minIdleDays > 0 && t.idleDays < filter.minIdleDays) {
      return false;
    }
    switch (filter.statusFilter) {
      case "active":
        // Truly active = not archived AND not settled (matches T3 Code sidebar)
        if (t.isArchived || t.isSettled) return false;
        break;
      case "archived":
        if (!t.isArchived) return false;
        break;
      case "settled":
        if (t.isArchived || !t.isSettled) return false;
        break;
      case "running":
        if (!t.isRunning) return false;
        break;
      case "pinned":
        if (!t.isPinned) return false;
        break;
      default:
        break;
    }
    if (q) {
      const hay = `${t.title}\n${t.projectTitle}\n${t.branch ?? ""}\n${t.provider}\n${t.model ?? ""}\n${t.threadId}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const sortBy = filter.sortBy ?? "updated_desc";
  const sorted = [...matched];
  sorted.sort((a, b) => {
    switch (sortBy) {
      case "idle_desc":
        return b.idleDays - a.idleDays || a.updatedAt.localeCompare(b.updatedAt);
      case "items_desc":
        return b.itemCount - a.itemCount || b.updatedAt.localeCompare(a.updatedAt);
      case "title_asc":
        return a.title.localeCompare(b.title, "zh-CN");
      case "project_asc":
        return (
          a.projectTitle.localeCompare(b.projectTitle, "zh-CN") ||
          b.updatedAt.localeCompare(a.updatedAt)
        );
      case "updated_desc":
      default:
        return b.updatedAt.localeCompare(a.updatedAt);
    }
  });
  return sorted;
}

export function groupT3ThreadsByProject(
  threads: T3ThreadEntry[]
): ThreadProjectGroup[] {
  const map = new Map<string, ThreadProjectGroup>();
  for (const t of threads) {
    let g = map.get(t.projectId);
    if (!g) {
      g = {
        projectId: t.projectId,
        projectTitle: t.projectTitle,
        workspaceRoot: t.workspaceRoot,
        threads: [],
        activeCount: 0,
        runningCount: 0,
      };
      map.set(t.projectId, g);
    }
    g.threads.push(t);
    if (!t.isArchived && !t.isSettled) g.activeCount += 1;
    if (t.isRunning) g.runningCount += 1;
  }
  return Array.from(map.values()).sort(
    (a, b) =>
      b.runningCount - a.runningCount ||
      b.threads.length - a.threads.length ||
      a.projectTitle.localeCompare(b.projectTitle, "zh-CN")
  );
}

export function computeShiftRangeSelection(
  orderedIds: string[],
  anchorId: string | null,
  targetId: string,
  prevSelected: Set<string>
): Set<string> {
  const next = new Set(prevSelected);
  if (!anchorId) {
    if (next.has(targetId)) next.delete(targetId);
    else next.add(targetId);
    return next;
  }
  const startIdx = orderedIds.indexOf(anchorId);
  const endIdx = orderedIds.indexOf(targetId);
  if (startIdx === -1 || endIdx === -1) {
    next.add(targetId);
    return next;
  }
  const [lo, hi] = startIdx <= endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
  for (let i = lo; i <= hi; i += 1) {
    next.add(orderedIds[i]);
  }
  return next;
}

export function filterT3Projects(
  projects: T3ProjectEntry[],
  opts: {
    statusFilter: "all" | "active" | "archived" | "pinned" | "missing_path" | "empty";
    query: string;
  }
): T3ProjectEntry[] {
  const q = opts.query.trim().toLowerCase();
  return projects.filter((p) => {
    switch (opts.statusFilter) {
      case "active":
        if (p.isArchived) return false;
        break;
      case "archived":
        if (!p.isArchived) return false;
        break;
      case "pinned":
        if (!p.isPinned) return false;
        break;
      case "missing_path":
        if (p.pathExists) return false;
        break;
      case "empty":
        if (p.threadCount > 0) return false;
        break;
      default:
        break;
    }
    if (q) {
      const hay = `${p.title}\n${p.workspaceRoot}\n${p.defaultModel ?? ""}\n${p.linkedAiPmProjectName ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function filterExternalSessions(
  sessions: ExternalSessionItem[],
  opts: {
    source: "all" | "claude" | "codex" | "antigravity";
    hideAlreadyInT3: boolean;
    query: string;
  }
): ExternalSessionItem[] {
  const q = opts.query.trim().toLowerCase();
  return sessions.filter((s) => {
    if (opts.source !== "all" && s.source !== opts.source) return false;
    if (opts.hideAlreadyInT3 && s.alreadyInT3) return false;
    if (q) {
      const hay = `${s.title}\n${s.preview}\n${s.cwd ?? ""}\n${s.sessionId}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function pickSafeCleanableWorktrees(entries: T3WorktreeEntry[]): string[] {
  return entries
    .filter((e) => !e.lockedBySafety && (e.status === "orphan" || e.status === "archived_only"))
    .map((e) => e.path);
}

export function providerDisplayLabel(provider: string): string {
  switch (provider) {
    case "claudeAgent":
    case "claude":
      return "Claude";
    case "antigravity":
      return "Antigravity";
    case "codex":
      return "Codex";
    default:
      return provider || "未知";
  }
}

export interface SmartCleanupRuleConfig {
  tinyMaxItems: number;
  tinyMinIdleDays: number;
  staleSettledDays: number;
  keepRecentPerProject: number;
}

export interface SmartCleanupBuckets {
  tinyThreadIds: string[];
  staleSettledThreadIds: string[];
  emptyProjectIds: string[];
}

export function computeSmartCleanupBuckets(
  threads: T3ThreadEntry[],
  projects: T3ProjectEntry[],
  config: SmartCleanupRuleConfig
): SmartCleanupBuckets {
  // 1. Tiny / throwaway threads (itemCount <= tinyMaxItems, non-running, non-pinned, non-archived)
  const tinyThreadIds = threads
    .filter(
      (t) =>
        !t.isArchived &&
        !t.isRunning &&
        !t.isPinned &&
        t.itemCount <= config.tinyMaxItems &&
        t.idleDays >= config.tinyMinIdleDays
    )
    .map((t) => t.threadId);
  const tinySet = new Set(tinyThreadIds);

  // 2. Stale settled threads keeping newest N settled threads per project
  const settledByProject = new Map<string, T3ThreadEntry[]>();
  for (const t of threads) {
    if (
      t.isSettled &&
      !t.isArchived &&
      !t.isRunning &&
      !t.isPinned &&
      !tinySet.has(t.threadId)
    ) {
      const list = settledByProject.get(t.projectId) ?? [];
      list.push(t);
      settledByProject.set(t.projectId, list);
    }
  }
  const staleSettledThreadIds: string[] = [];
  for (const list of settledByProject.values()) {
    list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const candidates = list.slice(Math.max(0, config.keepRecentPerProject));
    for (const t of candidates) {
      if (t.idleDays >= config.staleSettledDays) {
        staleSettledThreadIds.push(t.threadId);
      }
    }
  }

  // 3. Empty non-archived, non-pinned projects
  const emptyProjectIds = projects
    .filter((p) => !p.isArchived && !p.isPinned && p.threadCount === 0)
    .map((p) => p.projectId);

  return { tinyThreadIds, staleSettledThreadIds, emptyProjectIds };
}
