export const FOCUS_FAST_SNAPSHOT_COOLDOWN_MS = 15_000;
export const FOCUS_ACTIVE_SCAN_COOLDOWN_MS = 5 * 60_000;
export const PROJECT_OPEN_PROBE_COOLDOWN_MS = 30_000;

export function shouldPollOrca(
  visibility: DocumentVisibilityState,
  focused: boolean,
  idleMs: number
): boolean {
  return visibility === "visible" && focused && idleMs < 5 * 60_000;
}

export type FocusRefreshAction = "none" | "fast_snapshot" | "active_scan";

export function decideFocusRefreshAction(params: {
  now: number;
  lastFocusCheckAt: number;
  lastProbeAt: number;
}): FocusRefreshAction {
  const { now, lastFocusCheckAt, lastProbeAt } = params;
  if (now - lastFocusCheckAt < FOCUS_FAST_SNAPSHOT_COOLDOWN_MS) {
    return "none";
  }
  if (lastProbeAt <= 0 || now - lastProbeAt >= FOCUS_ACTIVE_SCAN_COOLDOWN_MS) {
    return "active_scan";
  }
  return "fast_snapshot";
}

export function shouldProbeProjectOnOpen(
  projectId: string | null | undefined,
  lastProbedAtMap: ReadonlyMap<string, number>,
  now: number
): boolean {
  if (!projectId) return false;
  const prev = lastProbedAtMap.get(projectId) ?? 0;
  return prev <= 0 || now - prev >= PROJECT_OPEN_PROBE_COOLDOWN_MS;
}

export function shouldApplyScanResult(
  requestSeq: number,
  latestAppliedSeq: number
): boolean {
  return requestSeq >= latestAppliedSeq;
}
