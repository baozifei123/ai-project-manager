import type {
  AiEngine,
  ArchiveRequest,
  ArchiveSessionKey,
  T3ProjectActivitySummary,
} from "../types";

export interface ProjectSessionsSummaryInput {
  t3Enabled: boolean;
  claudeEnabled: boolean;
  agyEnabled: boolean;
  codexEnabled: boolean;
  t3Loaded: boolean;
  t3Activity: T3ProjectActivitySummary | null;
  activeT3Count: number;
  archivedT3Count: number;
  activeClaudeCount: number;
  archivedClaudeCount: number;
  activeAgyCount: number;
  archivedAgyCount: number;
  activeCodexCount: number;
  archivedCodexCount: number;
}

export interface ProjectSessionsSummary {
  t3Active: number;
  t3Running: number;
  t3Archived: number;
  claudeActive: number;
  claudeArchived: number;
  agyActive: number;
  agyArchived: number;
  codexActive: number;
  codexArchived: number;
  totalActive: number;
  totalArchived: number;
  hasAny: boolean;
}

export function computeProjectSessionsSummary(
  input: ProjectSessionsSummaryInput
): ProjectSessionsSummary {
  const t3Active = input.t3Enabled
    ? input.t3Loaded
      ? input.activeT3Count
      : input.t3Activity?.activeThreads ?? 0
    : 0;
  const t3Running = input.t3Enabled ? input.t3Activity?.runningThreads ?? 0 : 0;
  const t3Archived = input.t3Enabled
    ? input.t3Loaded
      ? input.archivedT3Count
      : input.t3Activity?.archivedThreads ?? 0
    : 0;

  const claudeActive = input.claudeEnabled ? input.activeClaudeCount : 0;
  const claudeArchived = input.claudeEnabled ? input.archivedClaudeCount : 0;
  const agyActive = input.agyEnabled ? input.activeAgyCount : 0;
  const agyArchived = input.agyEnabled ? input.archivedAgyCount : 0;
  const codexActive = input.codexEnabled ? input.activeCodexCount : 0;
  const codexArchived = input.codexEnabled ? input.archivedCodexCount : 0;

  const totalActive = t3Active + claudeActive + agyActive + codexActive;
  const totalArchived = t3Archived + claudeArchived + agyArchived + codexArchived;
  const t3ArchivedShellOnly =
    input.t3Enabled && !input.t3Loaded && Boolean(input.t3Activity?.isArchived);

  return {
    t3Active,
    t3Running,
    t3Archived,
    claudeActive,
    claudeArchived,
    agyActive,
    agyArchived,
    codexActive,
    codexArchived,
    totalActive,
    totalArchived,
    hasAny: totalActive > 0 || totalArchived > 0 || t3ArchivedShellOnly,
  };
}

export function buildSingleSessionArchiveRequest(
  archiveKey: ArchiveSessionKey
): ArchiveRequest {
  return {
    archive: true,
    sessions: [archiveKey],
    sessionsOnly: true,
  };
}

export function buildSingleSessionRestoreRequest(
  archiveKey: ArchiveSessionKey
): ArchiveRequest {
  // Omit `sessionsOnly` and set `exact: true`: if the owner project is archived,
  // backend automatically restores the project (and T3 project shell) along with
  // ONLY this single session without pulling in other archived sessions.
  return {
    archive: false,
    sessions: [archiveKey],
    exact: true,
  };
}

export function buildRestoreAllArchivedRequest(
  archiveKeys: ArchiveSessionKey[]
): ArchiveRequest {
  return {
    archive: false,
    sessions: archiveKeys,
    exact: true,
  };
}

export function buildRestoreProjectSnapshotRequest(
  projectId: string
): ArchiveRequest {
  return {
    archive: false,
    projectIds: [projectId],
  };
}

export function sortActiveRows<
  T extends { isRunning: boolean; isLive: boolean; isPinned: boolean; ts: number | null },
>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
    if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
    if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
    return (b.ts ?? 0) - (a.ts ?? 0);
  });
}

export function sortArchivedRows<T extends { ts: number | null }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));
}

export function resolvePreferredJumpEngine(params: {
  summary: ProjectSessionsSummary;
  t3Enabled: boolean;
  t3Activity: T3ProjectActivitySummary | null;
}): AiEngine | undefined {
  const { summary, t3Enabled, t3Activity } = params;
  if (summary.t3Active > 0) return "t3";
  if (summary.claudeActive > 0 || summary.claudeArchived > 0) return "claude";
  if (summary.agyActive > 0 || summary.agyArchived > 0) return "agy";
  if (summary.codexActive > 0 || summary.codexArchived > 0) return "codex";
  if (summary.t3Archived > 0 || (t3Enabled && t3Activity?.isArchived)) return "t3";
  return undefined;
}
