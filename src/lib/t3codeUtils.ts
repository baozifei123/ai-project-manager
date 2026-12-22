import type {
  AppSettings,
  ExternalSessionItem,
  T3FloatingBallSession,
  T3ProjectEntry,
  T3ThreadEntry,
  T3WorktreeEntry,
} from "../types";

export type ThreadSortKey =
  | "updated_desc"
  | "context_desc"
  | "idle_desc"
  | "items_desc"
  | "title_asc"
  | "project_asc";

export type T3ContextStatus =
  | "normal"
  | "active_warn"
  | "active_critical"
  | "zombie_bloated";

export interface T3ContextThresholdConfig {
  warnTokens: number;
  criticalTokens: number;
  codexWarnTokens: number;
  codexCriticalTokens: number;
  zombieIdleDays: number;
  notifyEnabled: boolean;
}

export const DEFAULT_T3_CONTEXT_THRESHOLDS: T3ContextThresholdConfig = {
  warnTokens: 150_000,
  criticalTokens: 250_000,
  codexWarnTokens: 120_000,
  codexCriticalTokens: 180_000,
  zombieIdleDays: 3,
  notifyEnabled: true,
};

export function resolveT3ContextThresholds(
  settings?: Partial<AppSettings> | null
): T3ContextThresholdConfig {
  const warn = Math.min(
    990_000,
    Math.max(30_000, Math.round(settings?.t3ContextWarnTokens ?? DEFAULT_T3_CONTEXT_THRESHOLDS.warnTokens))
  );
  const critical = Math.min(
    1_000_000,
    Math.max(
      warn + 10_000,
      Math.round(settings?.t3ContextCriticalTokens ?? DEFAULT_T3_CONTEXT_THRESHOLDS.criticalTokens)
    )
  );
  const codexWarn = Math.min(
    490_000,
    Math.max(
      30_000,
      Math.round(settings?.t3CodexContextWarnTokens ?? DEFAULT_T3_CONTEXT_THRESHOLDS.codexWarnTokens)
    )
  );
  const codexCritical = Math.min(
    500_000,
    Math.max(
      codexWarn + 10_000,
      Math.round(
        settings?.t3CodexContextCriticalTokens ?? DEFAULT_T3_CONTEXT_THRESHOLDS.codexCriticalTokens
      )
    )
  );
  const zombieIdleDays = Math.min(
    60,
    Math.max(1, Math.round(settings?.t3ContextZombieIdleDays ?? DEFAULT_T3_CONTEXT_THRESHOLDS.zombieIdleDays))
  );
  return {
    warnTokens: warn,
    criticalTokens: critical,
    codexWarnTokens: codexWarn,
    codexCriticalTokens: codexCritical,
    zombieIdleDays,
    notifyEnabled: settings?.t3ContextNotifyEnabled ?? true,
  };
}

export function getT3ProviderThresholds(
  provider: string,
  config: T3ContextThresholdConfig = DEFAULT_T3_CONTEXT_THRESHOLDS
): { warn: number; critical: number } {
  if (provider.toLowerCase() === "codex") {
    return { warn: config.codexWarnTokens, critical: config.codexCriticalTokens };
  }
  return { warn: config.warnTokens, critical: config.criticalTokens };
}

export function classifyT3ContextStatus(
  thread: {
    provider: string;
    contextUsedTokens?: number | null;
    idleDays?: number;
    isArchived?: boolean;
    isSettled?: boolean;
  },
  config: T3ContextThresholdConfig = DEFAULT_T3_CONTEXT_THRESHOLDS
): T3ContextStatus {
  if (thread.isArchived || thread.isSettled) return "normal";
  const used = thread.contextUsedTokens;
  if (used == null || !Number.isFinite(used) || used <= 0) return "normal";
  const { warn, critical } = getT3ProviderThresholds(thread.provider, config);
  if (used < warn) return "normal";
  if ((thread.idleDays ?? 0) >= config.zombieIdleDays) return "zombie_bloated";
  return used >= critical ? "active_critical" : "active_warn";
}

export function formatContextTokensCompact(tokens?: number | null): string {
  if (tokens == null || !Number.isFinite(tokens) || tokens <= 0) return "—";
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(2)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return `${Math.round(tokens)}`;
}

export interface RedlineContextAlertItem {
  threadId: string;
  title: string;
  provider: string;
  usedTokens: number;
  maxTokens: number | null;
}

const CONTEXT_ALERT_BASELINE_KEY = "__baseline_initialized__";
const CONTEXT_ALERT_ESCALATION_STEP = 100_000;

export function evaluateRedlineContextAlerts(
  sessions: T3FloatingBallSession[],
  watermarks: Record<string, number>,
  config: T3ContextThresholdConfig = DEFAULT_T3_CONTEXT_THRESHOLDS
): {
  alerts: RedlineContextAlertItem[];
  nextWatermarks: Record<string, number>;
  changed: boolean;
} {
  const nextWatermarks: Record<string, number> = { ...watermarks };
  const alerts: RedlineContextAlertItem[] = [];
  let changed = false;

  const baselineReady = nextWatermarks[CONTEXT_ALERT_BASELINE_KEY] === 1;
  if (!baselineReady) {
    nextWatermarks[CONTEXT_ALERT_BASELINE_KEY] = 1;
    changed = true;
    for (const s of sessions) {
      const used = s.contextUsedTokens;
      if (used == null || used <= 0) continue;
      const { critical } = getT3ProviderThresholds(s.provider, config);
      if (used >= critical) {
        const key = `${s.threadId}::${s.activeProviderThreadId || "default"}`;
        nextWatermarks[key] = used;
      }
    }
    return { alerts, nextWatermarks, changed };
  }

  if (!config.notifyEnabled) {
    return { alerts, nextWatermarks, changed };
  }

  for (const s of sessions) {
    // Only notify after a turn has finished (never interrupt while live running/blocked).
    if (s.isLive) continue;
    const used = s.contextUsedTokens;
    if (used == null || used <= 0) continue;
    const { critical } = getT3ProviderThresholds(s.provider, config);
    if (used < critical) continue;

    const key = `${s.threadId}::${s.activeProviderThreadId || "default"}`;
    const prevNotified = nextWatermarks[key];
    const shouldAlert =
      prevNotified === undefined || used >= prevNotified + CONTEXT_ALERT_ESCALATION_STEP;
    if (shouldAlert) {
      alerts.push({
        threadId: s.threadId,
        title: s.title || s.projectTitle,
        provider: s.provider,
        usedTokens: used,
        maxTokens: s.contextMaxTokens ?? null,
      });
      nextWatermarks[key] = used;
      changed = true;
    }
  }

  return { alerts, nextWatermarks, changed };
}

export interface ThreadFilterState {
  projectId: string;
  provider: string;
  statusFilter:
    | "all"
    | "active"
    | "archived"
    | "settled"
    | "running"
    | "pinned"
    | "bloated_active"
    | "bloated_zombie";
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

export function isT3ThreadArchived(thread: {
  isArchived?: boolean;
  isSettled?: boolean;
}): boolean {
  return Boolean(thread.isArchived || thread.isSettled);
}

export function filterT3Threads(
  threads: T3ThreadEntry[],
  filter: ThreadFilterState,
  contextConfig: T3ContextThresholdConfig = DEFAULT_T3_CONTEXT_THRESHOLDS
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
        if (!t.isArchived && !t.isSettled) return false;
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
      case "bloated_active": {
        const st = classifyT3ContextStatus(t, contextConfig);
        if (st !== "active_warn" && st !== "active_critical") return false;
        break;
      }
      case "bloated_zombie": {
        const st = classifyT3ContextStatus(t, contextConfig);
        if (st !== "zombie_bloated") return false;
        break;
      }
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
      case "context_desc":
        return (
          (b.contextUsedTokens ?? -1) - (a.contextUsedTokens ?? -1) ||
          b.updatedAt.localeCompare(a.updatedAt)
        );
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
  activeBloatedThreadIds: string[];
  zombieBloatedThreadIds: string[];
}

export function computeSmartCleanupBuckets(
  threads: T3ThreadEntry[],
  projects: T3ProjectEntry[],
  config: SmartCleanupRuleConfig,
  contextConfig: T3ContextThresholdConfig = DEFAULT_T3_CONTEXT_THRESHOLDS
): SmartCleanupBuckets {
  // 1. Tiny / throwaway threads (itemCount <= tinyMaxItems, non-running, non-pinned, non-archived)
  const tinyThreadIds = threads
    .filter(
      (t) =>
        !t.isArchived &&
        !t.isSettled &&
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

  // 4. Context bloat buckets (non-subagent, non-archived, non-settled)
  const activeBloated: T3ThreadEntry[] = [];
  const zombieBloated: T3ThreadEntry[] = [];
  for (const t of threads) {
    if (t.isSubagent || t.isArchived || t.isSettled) continue;
    const st = classifyT3ContextStatus(t, contextConfig);
    if (st === "active_warn" || st === "active_critical") {
      activeBloated.push(t);
    } else if (st === "zombie_bloated" && !t.isRunning && !t.isPinned) {
      zombieBloated.push(t);
    }
  }
  activeBloated.sort(
    (a, b) => (b.contextUsedTokens ?? 0) - (a.contextUsedTokens ?? 0)
  );
  zombieBloated.sort(
    (a, b) => (b.contextUsedTokens ?? 0) - (a.contextUsedTokens ?? 0)
  );

  return {
    tinyThreadIds,
    staleSettledThreadIds,
    emptyProjectIds,
    activeBloatedThreadIds: activeBloated.map((t) => t.threadId),
    zombieBloatedThreadIds: zombieBloated.map((t) => t.threadId),
  };
}
