import { describe, expect, it } from "vitest";
import {
  FOCUS_ACTIVE_SCAN_COOLDOWN_MS,
  FOCUS_FAST_SNAPSHOT_COOLDOWN_MS,
  PROJECT_OPEN_PROBE_COOLDOWN_MS,
  decideFocusRefreshAction,
  shouldPollOrca,
  shouldApplyScanResult,
  shouldProbeProjectOnOpen,
} from "./scanPolicy";

describe("scanPolicy", () => {
  it("only polls Orca in a visible, focused window with recent activity", () => {
    expect(shouldPollOrca("visible", true, 30_000)).toBe(true);
    expect(shouldPollOrca("visible", false, 0)).toBe(false);
    expect(shouldPollOrca("hidden", true, 0)).toBe(false);
    expect(shouldPollOrca("visible", true, 300_000)).toBe(false);
  });

  it("throttles focus refreshes within 15s, uses fast snapshot under 5m, and runs active scan after 5m", () => {
    const t0 = 1_000_000;
    expect(
      decideFocusRefreshAction({
        now: t0 + FOCUS_FAST_SNAPSHOT_COOLDOWN_MS - 1,
        lastFocusCheckAt: t0,
        lastProbeAt: t0,
      })
    ).toBe("none");

    expect(
      decideFocusRefreshAction({
        now: t0 + FOCUS_FAST_SNAPSHOT_COOLDOWN_MS,
        lastFocusCheckAt: t0,
        lastProbeAt: t0,
      })
    ).toBe("fast_snapshot");

    expect(
      decideFocusRefreshAction({
        now: t0 + FOCUS_ACTIVE_SCAN_COOLDOWN_MS - 1,
        lastFocusCheckAt: t0,
        lastProbeAt: t0,
      })
    ).toBe("fast_snapshot");

    expect(
      decideFocusRefreshAction({
        now: t0 + FOCUS_ACTIVE_SCAN_COOLDOWN_MS,
        lastFocusCheckAt: t0,
        lastProbeAt: t0,
      })
    ).toBe("active_scan");

    expect(
      decideFocusRefreshAction({
        now: t0 + FOCUS_FAST_SNAPSHOT_COOLDOWN_MS,
        lastFocusCheckAt: t0,
        lastProbeAt: 0,
      })
    ).toBe("active_scan");
  });

  it("enforces a 30s per-project cooldown when opening project detail or blade", () => {
    const map = new Map<string, number>();
    const now = 500_000;
    expect(shouldProbeProjectOnOpen(null, map, now)).toBe(false);
    expect(shouldProbeProjectOnOpen("", map, now)).toBe(false);
    expect(shouldProbeProjectOnOpen("p1", map, now)).toBe(true);

    map.set("p1", now);
    expect(
      shouldProbeProjectOnOpen("p1", map, now + PROJECT_OPEN_PROBE_COOLDOWN_MS - 1)
    ).toBe(false);
    expect(
      shouldProbeProjectOnOpen("p1", map, now + PROJECT_OPEN_PROBE_COOLDOWN_MS)
    ).toBe(true);
    expect(shouldProbeProjectOnOpen("p2", map, now + 100)).toBe(true);
  });

  it("prevents stale background scan results from overwriting newer scan results", () => {
    expect(shouldApplyScanResult(1, 0)).toBe(true);
    expect(shouldApplyScanResult(2, 2)).toBe(true);
    expect(shouldApplyScanResult(3, 2)).toBe(true);
    expect(shouldApplyScanResult(1, 2)).toBe(false);
  });
});
