import { describe, expect, it, vi } from "vitest";
import { api } from "../api";
import {
  buildChangeDraftFromT3Thread,
  hasReversibleSessionChanges,
  hasSessionSyncChanges,
  lookupT3ActivityForProject,
  stageSessionLinkageTarget,
  undoSessionLinkageSync,
} from "./sessionLinkage";

describe("sessionLinkage", () => {
  it("maps workbench stages + hidden flag to lossless session linkage targets", () => {
    expect(stageSessionLinkageTarget("active", false)).toBe("active");
    expect(stageSessionLinkageTarget("maintained", false)).toBeNull();
    expect(stageSessionLinkageTarget("maintained", true)).toBe("archive");
    expect(stageSessionLinkageTarget("active", true)).toBe("archive");
    expect(stageSessionLinkageTarget("paused", false)).toBe("archive");
    expect(stageSessionLinkageTarget("archived", false)).toBe("archive");
    expect(stageSessionLinkageTarget("inbox", false)).toBeNull();
    expect(stageSessionLinkageTarget("idea", false)).toBeNull();
    // isHidden always takes precedence over inbox/idea/maintained
    expect(stageSessionLinkageTarget("inbox", true)).toBe("archive");
    expect(stageSessionLinkageTarget("idea", true)).toBe("archive");
  });

  it("detects whether a sync report produced any actual changes", () => {
    const empty = {
      t3Archived: 0,
      t3Unarchived: 0,
      t3Pinned: 0,
      t3Unpinned: 0,
      claudeHidden: 0,
      claudeRestored: 0,
      skippedRunning: 2,
      t3ArchivedIds: [],
      t3UnarchivedIds: [],
      t3PinnedIds: [],
      t3UnpinnedIds: [],
      claudeHiddenIds: [],
      claudeRestoredIds: [],
      message: "",
    };
    expect(hasSessionSyncChanges(empty)).toBe(false);
    expect(hasSessionSyncChanges({ ...empty, t3Archived: 1 })).toBe(true);
    expect(hasSessionSyncChanges({ ...empty, t3ThreadsArchived: 5 })).toBe(true);
    expect(hasSessionSyncChanges({ ...empty, t3ThreadsUnarchived: 2 })).toBe(true);
    expect(hasSessionSyncChanges({ ...empty, claudeHidden: 3 })).toBe(true);
    expect(hasSessionSyncChanges({ ...empty, claudeRestored: 1 })).toBe(true);
    expect(hasSessionSyncChanges({ ...empty, aiPmUpdated: 2 })).toBe(true);
    expect(hasReversibleSessionChanges({ ...empty, aiPmUpdated: 2 })).toBe(false);
    expect(hasReversibleSessionChanges({ ...empty, t3Unpinned: 1 })).toBe(true);
  });

  it("reverses exact Claude hidden & restored IDs on undo instead of bulk project restore", async () => {
    const restoreSpy = vi
      .spyOn(api, "restoreAgentSessions")
      .mockResolvedValue({} as never);
    const hideSpy = vi
      .spyOn(api, "hideAgentSessions")
      .mockResolvedValue({} as never);
    const batchSpy = vi
      .spyOn(api, "runT3ProjectBatch")
      .mockResolvedValue({} as never);
    const threadBatchSpy = vi
      .spyOn(api, "runT3ThreadBatch")
      .mockResolvedValue({} as never);

    await undoSessionLinkageSync({
      t3Archived: 1,
      t3Unarchived: 0,
      t3Pinned: 0,
      t3Unpinned: 0,
      t3ThreadsArchived: 2,
      t3ThreadsUnarchived: 1,
      claudeHidden: 2,
      claudeRestored: 1,
      skippedRunning: 0,
      t3ArchivedIds: ["t3-p1"],
      t3UnarchivedIds: [],
      t3PinnedIds: [],
      t3UnpinnedIds: [],
      t3ThreadsArchivedIds: ["th-1", "th-2"],
      t3ThreadsUnarchivedIds: ["th-3"],
      claudeHiddenIds: ["job-a", "job-b"],
      claudeRestoredIds: ["job-c"],
      message: "",
    });

    expect(batchSpy).toHaveBeenCalledWith({
      homeOverride: null,
      projectIds: ["t3-p1"],
      action: "unarchive",
      dryRun: false,
    });
    expect(threadBatchSpy).toHaveBeenCalledWith({
      homeOverride: null,
      threadIds: ["th-1", "th-2"],
      action: "unarchive",
      skipRunning: false,
      skipPinned: false,
      dryRun: false,
    });
    expect(threadBatchSpy).toHaveBeenCalledWith({
      homeOverride: null,
      threadIds: ["th-3"],
      action: "archive",
      skipRunning: true,
      skipPinned: false,
      dryRun: false,
    });
    expect(restoreSpy).toHaveBeenCalledWith(["job-a", "job-b"], null);
    expect(hideSpy).toHaveBeenCalledWith(["job-c"], false);

    restoreSpy.mockRestore();
    hideSpy.mockRestore();
    batchSpy.mockRestore();
    threadBatchSpy.mockRestore();
  });

  it("looks up T3 project activity case-insensitively across Windows and slash separators", () => {
    const mapWin = {
      "e:\\code\\demo": {
        workspaceRoot: "E:\\code\\demo",
        activeThreads: 4,
        runningThreads: 1,
        lastActiveTs: 1700000000,
      },
    };
    const mapSlash = {
      "e:/code/demo": {
        workspaceRoot: "E:\\code\\demo",
        activeThreads: 2,
        runningThreads: 0,
        lastActiveTs: 1700000000,
      },
    };
    expect(lookupT3ActivityForProject(mapWin, "E:\\Code\\Demo\\")?.activeThreads).toBe(4);
    expect(lookupT3ActivityForProject(mapWin, "E:/code/demo")?.activeThreads).toBe(4);
    expect(lookupT3ActivityForProject(mapSlash, "E:\\Code\\Demo\\")?.activeThreads).toBe(2);
    expect(lookupT3ActivityForProject(mapWin, "E:/code/other")).toBeNull();
  });

  it("builds a clean ChangeItem draft from a T3 thread", () => {
    const draft = buildChangeDraftFromT3Thread("修复登录超时重试", "增加了指数退避与错误提示");
    expect(draft.title).toBe("修复登录超时重试");
    expect(draft.description).toContain("[来源：T3 Code 线程]");
    expect(draft.description).toContain("指数退避");
  });
});
