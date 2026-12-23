import { describe, expect, it } from "vitest";
import {
  buildRestoreAllArchivedRequest,
  buildRestoreProjectSnapshotRequest,
  buildSingleSessionArchiveRequest,
  buildSingleSessionRestoreRequest,
  computeProjectSessionsSummary,
  resolvePreferredJumpEngine,
  sortActiveRows,
  sortArchivedRows,
} from "./projectSessions";

describe("projectSessions helpers", () => {
  it("falls back to T3 activity counts before T3 threads load and switches to exact loaded counts after", () => {
    const beforeLoad = computeProjectSessionsSummary({
      t3Enabled: true,
      claudeEnabled: true,
      agyEnabled: true,
      codexEnabled: true,
      t3Loaded: false,
      t3Activity: {
        workspaceRoot: "E:\\demo",
        activeThreads: 2,
        runningThreads: 1,
        archivedThreads: 4,
        lastActiveTs: 100,
        isArchived: false,
      },
      activeT3Count: 0,
      archivedT3Count: 0,
      activeClaudeCount: 1,
      archivedClaudeCount: 2,
      activeAgyCount: 0,
      archivedAgyCount: 1,
      activeCodexCount: 1,
      archivedCodexCount: 3,
    });
    expect(beforeLoad.t3Active).toBe(2);
    expect(beforeLoad.t3Archived).toBe(4);
    expect(beforeLoad.totalActive).toBe(4);
    expect(beforeLoad.totalArchived).toBe(10);
    expect(beforeLoad.hasAny).toBe(true);

    const afterLoad = computeProjectSessionsSummary({
      t3Enabled: true,
      claudeEnabled: true,
      agyEnabled: false,
      codexEnabled: true,
      t3Loaded: true,
      t3Activity: {
        workspaceRoot: "E:\\demo",
        activeThreads: 2,
        runningThreads: 1,
        archivedThreads: 4,
        lastActiveTs: 100,
        isArchived: false,
      },
      activeT3Count: 1,
      archivedT3Count: 5,
      activeClaudeCount: 0,
      archivedClaudeCount: 0,
      activeAgyCount: 3,
      archivedAgyCount: 2,
      activeCodexCount: 0,
      archivedCodexCount: 1,
    });
    expect(afterLoad.t3Active).toBe(1);
    expect(afterLoad.t3Archived).toBe(5);
    expect(afterLoad.agyActive).toBe(0);
    expect(afterLoad.agyArchived).toBe(0);
    expect(afterLoad.totalActive).toBe(1);
    expect(afterLoad.totalArchived).toBe(6);
  });

  it("marks hasAny false when all enabled engines have zero active and archived sessions", () => {
    const empty = computeProjectSessionsSummary({
      t3Enabled: true,
      claudeEnabled: true,
      agyEnabled: true,
      codexEnabled: true,
      t3Loaded: true,
      t3Activity: null,
      activeT3Count: 0,
      archivedT3Count: 0,
      activeClaudeCount: 0,
      archivedClaudeCount: 0,
      activeAgyCount: 0,
      archivedAgyCount: 0,
      activeCodexCount: 0,
      archivedCodexCount: 0,
    });
    expect(empty.hasAny).toBe(false);
    expect(
      resolvePreferredJumpEngine({
        summary: empty,
        t3Enabled: true,
        t3Activity: null,
      })
    ).toBeUndefined();
  });

  it("builds exact restore requests that allow backend owner-project promotion without expanding snapshots", () => {
    expect(
      buildSingleSessionRestoreRequest({ engine: "t3", id: "th-1" })
    ).toEqual({
      archive: false,
      sessions: [{ engine: "t3", id: "th-1" }],
      exact: true,
    });

    expect(
      buildRestoreAllArchivedRequest([
        { engine: "t3", id: "th-1" },
        { engine: "codex", id: "cdx-1" },
      ])
    ).toEqual({
      archive: false,
      sessions: [
        { engine: "t3", id: "th-1" },
        { engine: "codex", id: "cdx-1" },
      ],
      exact: true,
    });

    expect(buildRestoreProjectSnapshotRequest("proj-1")).toEqual({
      archive: false,
      projectIds: ["proj-1"],
    });

    expect(
      buildSingleSessionArchiveRequest({ engine: "claude", id: "cc-1" })
    ).toEqual({
      archive: true,
      sessions: [{ engine: "claude", id: "cc-1" }],
      sessionsOnly: true,
    });
  });

  it("sorts active sessions by running > live > pinned > recency and archived by recency", () => {
    const active = sortActiveRows([
      { id: "idle", isRunning: false, isLive: false, isPinned: false, ts: 500 },
      { id: "pinned", isRunning: false, isLive: false, isPinned: true, ts: 100 },
      { id: "live", isRunning: false, isLive: true, isPinned: false, ts: 50 },
      { id: "running", isRunning: true, isLive: true, isPinned: false, ts: 10 },
    ]);
    expect(active.map((r) => r.id)).toEqual(["running", "live", "pinned", "idle"]);

    const archived = sortArchivedRows([
      { id: "old", ts: 10 },
      { id: "none", ts: null },
      { id: "new", ts: 300 },
    ]);
    expect(archived.map((r) => r.id)).toEqual(["new", "old", "none"]);
  });
});
