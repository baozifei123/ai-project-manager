import type {
  T3DispatchGroup,
  T3DispatchState,
  T3LaunchPreset,
  T3ThreadEntry,
} from "../types";

export type DispatchNodeBucket =
  | "attention"
  | "running"
  | "recent_done"
  | "idle"
  | "closed";

export interface DispatchSubagentNode {
  thread: T3ThreadEntry;
  bucket: DispatchNodeBucket;
  isInteractive: boolean;
  isSynthetic: boolean;
}

export interface DispatchRootNode {
  thread: T3ThreadEntry;
  ownBucket: DispatchNodeBucket;
  effectiveBucket: DispatchNodeBucket;
  children: DispatchSubagentNode[];
  runningChildCount: number;
  attentionChildCount: number;
  recentDoneChildCount: number;
  earliestActiveStartAt: string | null;
}

export interface DispatchTreeSummary {
  attentionCount: number;
  runningCount: number;
  activeSubagentCount: number;
  recentDoneCount: number;
  idleCount: number;
  closedCount: number;
}

export interface DispatchTreeResult {
  roots: DispatchRootNode[];
  sections: Record<DispatchNodeBucket, DispatchRootNode[]>;
  summary: DispatchTreeSummary;
  threadMap: Map<string, T3ThreadEntry>;
}

export interface DispatchControlTarget {
  targetThreadId: string;
  targetTitle: string;
  redirectedToParent: boolean;
  canDirectPreview: boolean;
  canSendMessage: boolean;
  canInterrupt: boolean;
  canFocusT3: boolean;
  canCloseThread: boolean;
  prefillPrefix: string;
  readonlyNotice: string | null;
}

export const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

export function parseIsoMs(iso?: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

export function isSyntheticNativeSubagent(thread: T3ThreadEntry): boolean {
  return thread.threadId.startsWith("native-subagent:");
}

export function isInteractiveSubagent(thread: T3ThreadEntry): boolean {
  if (!thread.isSubagent) return true;
  if (isSyntheticNativeSubagent(thread)) return false;
  if (thread.subagentOrigin === "app_owned") return true;
  return thread.threadId.startsWith("thread:delegated-task:");
}

export function classifyOwnBucket(
  thread: T3ThreadEntry,
  nowMs: number
): DispatchNodeBucket {
  if (thread.isArchived || thread.isSettled) return "closed";
  if (thread.needsAttention) return "attention";
  const status = (thread.subagentStatus || thread.latestRunStatus || "").toLowerCase();
  if (status === "failed") return "attention";
  if (thread.isRunning || isLiveStatus(status)) return "running";

  const primaryTs = Math.max(
    parseIsoMs(thread.runCompletedAt),
    parseIsoMs(thread.updatedAt)
  );
  const latestTs = primaryTs > 0 ? primaryTs : parseIsoMs(thread.createdAt);
  if (latestTs > 0 && nowMs - latestTs <= RECENT_WINDOW_MS) {
    return "recent_done";
  }
  return "idle";
}

function isLiveStatus(status: string): boolean {
  return (
    status === "running" ||
    status === "preparing" ||
    status === "starting" ||
    status === "queued" ||
    status === "waiting"
  );
}

const BUCKET_RANK: Record<DispatchNodeBucket, number> = {
  attention: 0,
  running: 1,
  recent_done: 2,
  idle: 3,
  closed: 4,
};

function mergeBuckets(
  a: DispatchNodeBucket,
  b: DispatchNodeBucket
): DispatchNodeBucket {
  return BUCKET_RANK[a] <= BUCKET_RANK[b] ? a : b;
}

function shouldKeepSubagent(
  thread: T3ThreadEntry,
  bucket: DispatchNodeBucket,
  nowMs: number,
  includeOlderSubagents: boolean
): boolean {
  if (bucket === "attention" || bucket === "running") return true;
  if (includeOlderSubagents) return true;
  const primaryTs = Math.max(
    parseIsoMs(thread.runCompletedAt),
    parseIsoMs(thread.updatedAt)
  );
  const ts =
    primaryTs > 0
      ? primaryTs
      : Math.max(parseIsoMs(thread.runStartedAt), parseIsoMs(thread.createdAt));
  return ts > 0 && nowMs - ts <= RECENT_WINDOW_MS;
}

function matchesSearchQuery(thread: T3ThreadEntry, q: string): boolean {
  if (!q) return true;
  const hay = [
    thread.title,
    thread.projectTitle,
    thread.branch ?? "",
    thread.model ?? "",
    thread.provider,
    thread.subagentRole ?? "",
    thread.attentionReason ?? "",
    thread.latestSummary ?? "",
    thread.threadId,
  ]
    .join(" ")
    .toLowerCase();
  return hay.includes(q);
}

export interface BuildDispatchTreeOptions {
  projectId?: string;
  query?: string;
  groupThreadIds?: Set<string> | null;
  includeClosed?: boolean;
  includeOlderSubagents?: boolean;
}

export function buildT3DispatchTree(
  threads: T3ThreadEntry[],
  nowMs: number = Date.now(),
  options: BuildDispatchTreeOptions = {}
): DispatchTreeResult {
  const threadMap = new Map<string, T3ThreadEntry>();
  for (const t of threads) {
    threadMap.set(t.threadId, t);
  }

  const childrenByParent = new Map<string, DispatchSubagentNode[]>();
  const orphanSubagents: T3ThreadEntry[] = [];
  const rootThreads: T3ThreadEntry[] = [];

  for (const t of threads) {
    if (t.isSubagent) {
      const bucket = classifyOwnBucket(t, nowMs);
      if (
        !shouldKeepSubagent(
          t,
          bucket,
          nowMs,
          Boolean(options.includeOlderSubagents)
        )
      ) {
        continue;
      }
      const parentId = t.parentThreadId?.trim() || null;
      if (parentId && threadMap.has(parentId)) {
        const list = childrenByParent.get(parentId) ?? [];
        list.push({
          thread: t,
          bucket,
          isInteractive: isInteractiveSubagent(t),
          isSynthetic: isSyntheticNativeSubagent(t),
        });
        childrenByParent.set(parentId, list);
      } else if (bucket === "attention" || bucket === "running") {
        orphanSubagents.push(t);
      }
    } else {
      rootThreads.push(t);
    }
  }

  const normalizedQuery = (options.query ?? "").trim().toLowerCase();
  const projectFilter =
    options.projectId && options.projectId !== "all" ? options.projectId : null;
  const groupIds = options.groupThreadIds ?? null;

  const summary: DispatchTreeSummary = {
    attentionCount: 0,
    runningCount: 0,
    activeSubagentCount: 0,
    recentDoneCount: 0,
    idleCount: 0,
    closedCount: 0,
  };

  const allRootCandidates: DispatchRootNode[] = [];
  for (const root of [...rootThreads, ...orphanSubagents]) {
    const rawChildren = childrenByParent.get(root.threadId) ?? [];
    rawChildren.sort((a, b) => {
      const rankDiff = BUCKET_RANK[a.bucket] - BUCKET_RANK[b.bucket];
      if (rankDiff !== 0) return rankDiff;
      return parseIsoMs(b.thread.updatedAt) - parseIsoMs(a.thread.updatedAt);
    });

    const ownBucket = classifyOwnBucket(root, nowMs);
    let effectiveBucket = ownBucket;
    let runningChildCount = 0;
    let attentionChildCount = 0;
    let recentDoneChildCount = 0;
    let earliestActiveStartAt: string | null =
      ownBucket === "running" || ownBucket === "attention"
        ? root.runStartedAt ?? null
        : null;

    for (const child of rawChildren) {
      if (child.bucket === "attention") {
        attentionChildCount += 1;
        if (effectiveBucket !== "closed") {
          effectiveBucket = mergeBuckets(effectiveBucket, "attention");
        }
      } else if (child.bucket === "running") {
        runningChildCount += 1;
        if (effectiveBucket !== "closed") {
          effectiveBucket = mergeBuckets(effectiveBucket, "running");
        }
      } else if (child.bucket === "recent_done") {
        recentDoneChildCount += 1;
      }

      if (child.bucket === "running" && child.thread.runStartedAt) {
        if (
          !earliestActiveStartAt ||
          parseIsoMs(child.thread.runStartedAt) < parseIsoMs(earliestActiveStartAt)
        ) {
          earliestActiveStartAt = child.thread.runStartedAt;
        }
      }
    }

    // Global KPI summary counts before view filtering
    if (effectiveBucket === "attention") summary.attentionCount += 1;
    else if (effectiveBucket === "running") summary.runningCount += 1;
    else if (effectiveBucket === "recent_done") summary.recentDoneCount += 1;
    else if (effectiveBucket === "idle") summary.idleCount += 1;
    else summary.closedCount += 1;
    summary.activeSubagentCount += Math.max(
      runningChildCount,
      root.activeSubagentCount ?? 0
    );

    if (!options.includeClosed && effectiveBucket === "closed") {
      continue;
    }
    if (projectFilter && root.projectId !== projectFilter) {
      continue;
    }
    if (
      groupIds &&
      !groupIds.has(root.threadId) &&
      !rawChildren.some((c) => groupIds.has(c.thread.threadId))
    ) {
      continue;
    }
    if (normalizedQuery) {
      const rootHit = matchesSearchQuery(root, normalizedQuery);
      const childHit = rawChildren.some((c) =>
        matchesSearchQuery(c.thread, normalizedQuery)
      );
      if (!rootHit && !childHit) continue;
    }

    allRootCandidates.push({
      thread: root,
      ownBucket,
      effectiveBucket,
      children: rawChildren,
      runningChildCount,
      attentionChildCount,
      recentDoneChildCount,
      earliestActiveStartAt,
    });
  }

  allRootCandidates.sort((a, b) => {
    const rankDiff =
      BUCKET_RANK[a.effectiveBucket] - BUCKET_RANK[b.effectiveBucket];
    if (rankDiff !== 0) return rankDiff;
    if (a.thread.isPinned !== b.thread.isPinned) {
      return a.thread.isPinned ? -1 : 1;
    }
    return parseIsoMs(b.thread.updatedAt) - parseIsoMs(a.thread.updatedAt);
  });

  const sections: Record<DispatchNodeBucket, DispatchRootNode[]> = {
    attention: [],
    running: [],
    recent_done: [],
    idle: [],
    closed: [],
  };
  for (const node of allRootCandidates) {
    sections[node.effectiveBucket].push(node);
  }

  return {
    roots: allRootCandidates,
    sections,
    summary,
    threadMap,
  };
}

export function resolveDispatchControlTarget(
  node: T3ThreadEntry,
  threadMap: Map<string, T3ThreadEntry>
): DispatchControlTarget {
  const interactive = isInteractiveSubagent(node);
  const synthetic = isSyntheticNativeSubagent(node);
  if (!node.isSubagent || interactive) {
    return {
      targetThreadId: node.threadId,
      targetTitle: node.title || "(无标题会话)",
      redirectedToParent: false,
      canDirectPreview: !synthetic,
      canSendMessage: true,
      canInterrupt: node.isRunning,
      canFocusT3: !synthetic,
      canCloseThread: !node.isSubagent && !node.isArchived && !node.isSettled,
      prefillPrefix: "",
      readonlyNotice: null,
    };
  }

  const parent = node.parentThreadId
    ? threadMap.get(node.parentThreadId) ?? null
    : null;
  if (parent) {
    const childLabel = node.title || node.subagentRole || "子智能体";
    return {
      targetThreadId: parent.threadId,
      targetTitle: parent.title || "(父主会话)",
      redirectedToParent: true,
      canDirectPreview: !synthetic,
      canSendMessage: true,
      canInterrupt: parent.isRunning || node.isRunning,
      canFocusT3: true,
      canCloseThread: false,
      prefillPrefix: `关于子智能体「${childLabel}」：`,
      readonlyNotice: `该节点为只读原生子代理，发送指令与打断将自动导向其父主会话「${parent.title || parent.threadId.slice(0, 8)}」。`,
    };
  }

  return {
    targetThreadId: node.threadId,
    targetTitle: node.title || "(只读子代理)",
    redirectedToParent: false,
    canDirectPreview: !synthetic,
    canSendMessage: false,
    canInterrupt: false,
    canFocusT3: false,
    canCloseThread: false,
    prefillPrefix: "",
    readonlyNotice: "该只读原生子代理缺少关联父会话，仅支持状态观测。",
  };
}

export function formatElapsedDuration(
  startedAt: string | null | undefined,
  nowMs: number = Date.now()
): string | null {
  const startMs = parseIsoMs(startedAt);
  if (!startMs) return null;
  const diffSec = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  if (mins < 60) return `${mins}m ${String(secs).padStart(2, "0")}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${String(remMins).padStart(2, "0")}m`;
}

export function toggleThreadInDispatchGroup(
  state: T3DispatchState,
  groupId: string,
  threadId: string,
  nowIso: string = new Date().toISOString()
): T3DispatchState {
  return {
    ...state,
    groups: state.groups.map((g) => {
      if (g.id !== groupId) return g;
      const exists = g.threadIds.includes(threadId);
      const nextIds = exists
        ? g.threadIds.filter((id) => id !== threadId)
        : [...g.threadIds, threadId];
      return { ...g, threadIds: nextIds, updatedAt: nowIso };
    }),
  };
}

export function upsertDispatchGroup(
  state: T3DispatchState,
  group: Omit<T3DispatchGroup, "createdAt" | "updatedAt"> & {
    createdAt?: string;
  },
  nowIso: string = new Date().toISOString()
): T3DispatchState {
  const existing = state.groups.find((g) => g.id === group.id);
  const nextGroup: T3DispatchGroup = {
    id: group.id,
    name: group.name.trim() || "未命名编组",
    threadIds: Array.from(new Set(group.threadIds)),
    note: group.note ?? null,
    createdAt: existing?.createdAt ?? group.createdAt ?? nowIso,
    updatedAt: nowIso,
  };
  return {
    ...state,
    groups: existing
      ? state.groups.map((g) => (g.id === group.id ? nextGroup : g))
      : [nextGroup, ...state.groups],
  };
}

export function deleteDispatchGroup(
  state: T3DispatchState,
  groupId: string
): T3DispatchState {
  return {
    ...state,
    groups: state.groups.filter((g) => g.id !== groupId),
  };
}

export function upsertLaunchPreset(
  state: T3DispatchState,
  preset: Omit<T3LaunchPreset, "createdAt" | "updatedAt"> & {
    createdAt?: string;
  },
  nowIso: string = new Date().toISOString()
): T3DispatchState {
  const existing = state.presets.find((p) => p.id === preset.id);
  const nextPreset: T3LaunchPreset = {
    ...preset,
    name: preset.name.trim() || "未命名配方",
    createdAt: existing?.createdAt ?? preset.createdAt ?? nowIso,
    updatedAt: nowIso,
  };
  return {
    ...state,
    presets: existing
      ? state.presets.map((p) => (p.id === preset.id ? nextPreset : p))
      : [nextPreset, ...state.presets],
  };
}

export function deleteLaunchPreset(
  state: T3DispatchState,
  presetId: string
): T3DispatchState {
  return {
    ...state,
    presets: state.presets.filter((p) => p.id !== presetId),
  };
}
