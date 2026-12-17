import { describe, expect, it } from "vitest";
import type { ProjectView } from "../types";
import {
  BUILTIN_OVERVIEW_VIEWS,
  FOCUS_VISIBLE_COLS,
  GOVERNANCE_VISIBLE_COLS,
  buildKanbanLanes,
  buildProjectGroups,
  describeProjectActivity,
  effectiveLastActiveTs,
  hasAnyHealthAttention,
  isClearedSessionsProject,
  isDeletedSessionsProject,
  isGovernanceColsActive,
  isProjectDormant,
  isStealthHiddenProject,
  matchesSavedView,
  sortProjects,
  summarizeProjectHealthAlert,
  tagChipClass,
} from "./overviewUtils";

function makeProj(id: string, overrides?: Partial<ProjectView>): ProjectView {
  return {
    id,
    path: `E:\\code\\${id}`,
    folderName: id,
    displayName: null,
    stage: "active",
    projectKind: "dev",
    priority: "medium",
    groupName: null,
    currentFocus: "",
    tags: [],
    isManual: false,
    isMissing: false,
    isPinned: false,
    lastReviewedCommit: null,
    lastReviewedAt: null,
    skipGithubCheck: false,
    skipVersionCheck: false,
    skipReviewCheck: false,
    customCommands: [],
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-27T00:00:00Z",
    openChangeCount: 0,
    inProgressChangeCount: 0,
    highPriorityCount: 0,
    progressCount: 0,
    nextChange: null,
    delivery: {
      githubState: "synced",
      remoteUrl: null,
      githubWebUrl: null,
      aheadCount: 0,
      behindCount: 0,
      hasUpstream: true,
      headCommit: null,
      totalCommits: 0,
      latestTag: null,
      commitsSinceTag: null,
      declaredVersion: null,
      manifestFiles: [],
      artifacts: [],
      releaseDirArtifacts: [],
      prunableArtifacts: [],
      releaseVersionCount: 0,
      releaseIgnoredInGitignore: true,
      needsGitignoreReleaseRule: false,
      releasePolicyInClaudeMd: false,
      latestArtifactVersion: null,
      hasUnversionedArtifact: false,
      versionConsistent: true,
      versionMismatchDetail: null,
      branchCount: 1,
      mergedBranches: [],
      commitsSinceReview: 0,
      needsReview: false,
      reviewReason: null,
      alertsActive: false,
    },
    claudeActivity: {
      lastActiveTs: 1000,
      lastPromptPreview: null,
      sessionCount: 0,
      memoryCount: 0,
    },
    health: {
      git: {
        initialized: true,
        state: "clean",
        branch: "main",
        dirtyCount: 0,
        hasRemote: true,
        lastCommitTs: null,
        lastCommitSubject: null,
      },
      aiInit: {
        initialized: true,
        hasClaudeMd: true,
        hasAgentsMd: false,
        hasClaudeDir: true,
        bgIsolation: "none",
        bgIsolationSource: ".claude/settings.json",
        bgIsolationNone: true,
      },
      codegraph: {
        exists: true,
        state: "indexed",
        lastIndexedTs: 1000,
        lagSeconds: 0,
      },
      planningArtifacts: [],
      checkedAt: "2026-11-27T00:00:00Z",
    },
    ...overrides,
  };
}

describe("quiet-when-healthy overview focus presets", () => {
  it("returns null alert summary for a clean healthy dev project and general projects", () => {
    const healthy = makeProj("clean-dev");
    expect(summarizeProjectHealthAlert(healthy, true)).toBeNull();

    const general = makeProj("notes", {
      projectKind: "general",
      health: {
        ...healthy.health,
        git: { ...healthy.health.git, initialized: false },
      },
    });
    expect(summarizeProjectHealthAlert(general, true)).toBeNull();
  });

  it("summarizes actionable dirty git and ahead delivery issues into one compact alert", () => {
    const base = makeProj("dirty-dev");
    const dirty = makeProj("dirty-dev", {
      health: {
        ...base.health,
        git: { ...base.health.git, state: "dirty", dirtyCount: 4 },
      },
      delivery: {
        ...base.delivery,
        githubState: "ahead",
        aheadCount: 2,
      },
    });
    const alert = summarizeProjectHealthAlert(dirty, true);
    expect(alert).not.toBeNull();
    expect(alert?.severity).toBe("warn");
    expect(alert?.count).toBe(2);
    expect(alert?.summary).toContain("Git 4 处未提交");
    expect(alert?.summary).toContain("待推送 2 次提交");
  });

  it("distinguishes focus columns from governance columns", () => {
    expect(isGovernanceColsActive(FOCUS_VISIBLE_COLS)).toBe(false);
    expect(isGovernanceColsActive(GOVERNANCE_VISIBLE_COLS)).toBe(true);
  });
});

describe("sortProjects", () => {
  it("respects manual sortOrder within pinned and unpinned tiers", () => {
    const pinB = makeProj("pin-b", { isPinned: true, sortOrder: 1 });
    const pinA = makeProj("pin-a", { isPinned: true, sortOrder: 0 });
    const normB = makeProj("norm-b", { priority: "high", sortOrder: 1 });
    const normA = makeProj("norm-a", { priority: "low", sortOrder: 0 });
    const ordered = sortProjects([normB, pinB, normA, pinA], "manual");
    expect(ordered.map((p) => p.id)).toEqual(["pin-a", "pin-b", "norm-a", "norm-b"]);
  });

  it("orders active sort by pinned -> live agent -> recent activity without priority blocking", () => {
    const lowPinned = makeProj("p-low-pin", { isPinned: true, priority: "low" });
    const highOld = makeProj("p-high-old", {
      priority: "high",
      claudeActivity: {
        lastActiveTs: 100,
        lastPromptPreview: null,
        sessionCount: 0,
        memoryCount: 0,
      },
    });
    const medNew = makeProj("p-med-new", {
      priority: "medium",
      claudeActivity: {
        lastActiveTs: 9999,
        lastPromptPreview: null,
        sessionCount: 0,
        memoryCount: 0,
      },
    });
    const lowLive = makeProj("p-low-live", {
      priority: "low",
      claudeActivity: {
        lastActiveTs: 50,
        lastPromptPreview: null,
        sessionCount: 0,
        memoryCount: 0,
      },
    });

    const stealth = {
      stealthActive: false,
      pinOnRestore: false,
      vaultDir: "",
      manifestPath: "",
      protectedSessionIds: [],
      protectedProjectPaths: [],
      hiddenAgents: [],
      liveCount: 1,
      workingLiveCount: 1,
      hiddenCount: 0,
      visibleAgents: [
        {
          id: "live-1",
          sessionId: "s1",
          name: "Agent",
          cwd: lowLive.path,
          state: "working",
          tempo: null,
          detail: null,
          updatedAt: "2026-11-29T01:00:00Z",
          createdAt: "2026-11-29T00:00:00Z",
          isLive: true,
          livePids: [1],
          isPinned: false,
          isProtectedSession: false,
          isProtectedByProject: false,
          isProtected: false,
        },
      ],
    };

    const byActive = sortProjects(
      [highOld, medNew, lowPinned, lowLive],
      "active",
      stealth
    );
    expect(byActive.map((p) => p.id)).toEqual([
      "p-low-pin",
      "p-low-live",
      "p-med-new",
      "p-high-old",
    ]);

    const byPriority = sortProjects(
      [highOld, medNew, lowPinned, lowLive],
      "priority",
      stealth
    );
    expect(byPriority.map((p) => p.id)).toEqual([
      "p-low-pin",
      "p-high-old",
      "p-med-new",
      "p-low-live",
    ]);
  });
});

describe("buildProjectGroups", () => {
  it("groups by custom name with ungrouped last, and by kind/priority/stage", () => {
    const a = makeProj("a", {
      projectKind: "dev",
      priority: "high",
      stage: "active",
      groupName: "核心产品",
    });
    const b = makeProj("b", {
      projectKind: "general",
      priority: "low",
      stage: "paused",
      groupName: null,
    });
    const c = makeProj("c", {
      projectKind: "dev",
      priority: "medium",
      stage: "active",
      groupName: "效率工具",
    });

    const custom = buildProjectGroups([a, b, c], "custom");
    expect(custom.map((g) => g.label)).toEqual(["核心产品", "效率工具", "未分组"]);
    expect(custom[0].isCustomGroup).toBe(true);
    expect(custom[2].isCustomGroup).toBe(false);

    const byKind = buildProjectGroups([a, b, c], "kind");
    expect(byKind.map((g) => `${g.label}:${g.items.length}`)).toEqual([
      "开发项目:2",
      "普通项目:1",
    ]);

    const byPrio = buildProjectGroups([a, b, c], "priority");
    expect(byPrio.map((g) => g.key)).toEqual([
      "priority:high",
      "priority:medium",
      "priority:low",
    ]);

    const byStage = buildProjectGroups([a, b, c], "stage");
    expect(byStage.map((g) => g.key)).toEqual(["stage:active", "stage:paused"]);
  });
});

describe("buildKanbanLanes", () => {
  it("builds lanes for stage (archived toggle), priority, kind, and custom with empty draft lanes", () => {
    const a = makeProj("a", {
      stage: "active",
      priority: "high",
      projectKind: "dev",
      groupName: "核心产品",
    });
    const b = makeProj("b", {
      stage: "archived",
      priority: "low",
      projectKind: "general",
      groupName: null,
    });

    const stageHidden = buildKanbanLanes([a, b], "stage", {
      showArchived: false,
    });
    expect(stageHidden.map((l) => l.targetValue)).toEqual([
      "inbox",
      "idea",
      "active",
      "maintained",
      "paused",
    ]);

    const stageShown = buildKanbanLanes([a, b], "stage", {
      showArchived: true,
    });
    expect(stageShown.map((l) => l.targetValue)).toContain("archived");
    expect(
      stageShown.find((l) => l.targetValue === "archived")?.items.map((p) => p.id)
    ).toEqual(["b"]);

    const customLanes = buildKanbanLanes([a, b], "custom", {
      extraCustomGroups: ["新方向"],
    });
    expect(customLanes.map((l) => l.label)).toEqual([
      "核心产品",
      "新方向",
      "未分组",
    ]);
    expect(customLanes[1].items).toEqual([]);

    const kindLanes = buildKanbanLanes([a, b], "kind");
    expect(kindLanes.map((l) => `${l.targetValue}:${l.items.length}`)).toEqual([
      "dev:1",
      "general:1",
    ]);
  });
});

describe("saved views, attention, dormancy & tags", () => {
  it("detects health attention including stale AI Init and respects general project rules", () => {
    const cleanDev = makeProj("clean");
    expect(hasAnyHealthAttention(cleanDev)).toBe(false);

    const staleInit = makeProj("stale", {
      health: {
        ...cleanDev.health,
        aiInit: { ...cleanDev.health.aiInit, stale: true },
      },
    });
    expect(hasAnyHealthAttention(staleInit)).toBe(true);

    const dirtyGeneral = makeProj("gen", {
      projectKind: "general",
      health: {
        ...cleanDev.health,
        git: { ...cleanDev.health.git, state: "dirty", dirtyCount: 3 },
      },
    });
    expect(hasAnyHealthAttention(dirtyGeneral)).toBe(false);
  });

  it("identifies dormant active projects older than 14 days without live sessions", () => {
    const now = 2_000_000_000;
    const oldProj = makeProj("old", {
      claudeActivity: {
        lastActiveTs: now - 20 * 86400,
        lastPromptPreview: null,
        sessionCount: 1,
        memoryCount: 0,
      },
    });
    const freshProj = makeProj("fresh", {
      claudeActivity: {
        lastActiveTs: now - 2 * 86400,
        lastPromptPreview: null,
        sessionCount: 1,
        memoryCount: 0,
      },
    });
    const pausedOld = makeProj("paused", {
      stage: "paused",
      claudeActivity: {
        lastActiveTs: now - 40 * 86400,
        lastPromptPreview: null,
        sessionCount: 0,
        memoryCount: 0,
      },
    });
    expect(isProjectDormant(oldProj, null, now, 14)).toBe(true);
    expect(isProjectDormant(freshProj, null, now, 14)).toBe(false);
    expect(isProjectDormant(pausedOld, null, now, 14)).toBe(false);
  });

  it("matches built-in and custom saved views deterministically and gives stable tag colors", () => {
    const dormantView = BUILTIN_OVERVIEW_VIEWS.find(
      (v) => v.id === "builtin:dormant"
    )!;
    expect(
      matchesSavedView(
        {
          search: "",
          stageFilter: "all",
          healthFilter: null,
          attentionOnly: false,
          dormantOnly: true,
          agentFilter: null,
          tagFilter: null,
          groupBy: "none",
          sortKey: "updated",
          viewMode: "table",
        },
        dormantView
      )
    ).toBe(true);
    expect(tagChipClass("前端")).toBe(tagChipClass("前端"));
    expect(tagChipClass("前端")).toContain("border-");
  });

  it("detects stealth-only hidden projects accurately", () => {
    const pHidden = makeProj("p-hid");
    const pMixed = makeProj("p-mix");
    const stealth = {
      stealthActive: true,
      pinOnRestore: false,
      vaultDir: "",
      manifestPath: "",
      protectedSessionIds: [],
      protectedProjectPaths: [],
      liveCount: 0,
      workingLiveCount: 0,
      hiddenCount: 2,
      visibleAgents: [
        {
          id: "v1",
          sessionId: "v1",
          name: "Visible",
          cwd: pMixed.path,
          state: "idle",
          tempo: null,
          detail: null,
          updatedAt: "2026-11-29T00:00:00Z",
          createdAt: "2026-11-29T00:00:00Z",
          isLive: false,
          livePids: [],
          isPinned: false,
          isProtectedSession: false,
          isProtectedByProject: false,
          isProtected: false,
        },
      ],
      hiddenAgents: [
        {
          id: "h1",
          sessionId: "h1",
          name: "HiddenOnly",
          cwd: pHidden.path,
          detail: null,
          originalState: "idle",
          wasPinned: false,
          wasLive: false,
          hiddenAt: "2026-11-29T00:00:00Z",
          hiddenByGlobalToggle: false,
          isProtected: false,
          vaultFolderExists: true,
        },
        {
          id: "h2",
          sessionId: "h2",
          name: "HiddenMixed",
          cwd: pMixed.path,
          detail: null,
          originalState: "idle",
          wasPinned: false,
          wasLive: false,
          hiddenAt: "2026-11-29T00:00:00Z",
          hiddenByGlobalToggle: false,
          isProtected: false,
          vaultFolderExists: true,
        },
      ],
    };
    expect(isStealthHiddenProject(pHidden, stealth)).toBe(true);
    expect(isStealthHiddenProject(pMixed, stealth)).toBe(false);
    expect(isStealthHiddenProject(pHidden, null)).toBe(false);

    // Plan B: previously chatted project with 0 visible & 0 hidden cards -> deleted sessions project
    const pDeletedAll = makeProj("deleted-all", {
      path: "E:\\code\\7+win11",
      claudeActivity: {
        lastActiveTs: 1_700_000_000,
        lastPromptPreview: "old chat",
        sessionCount: 2,
        memoryCount: 0,
      },
    });
    const pDeletedPinned = makeProj("deleted-pinned", {
      path: "E:\\code\\PinnedEmpty",
      isPinned: true,
      claudeActivity: {
        lastActiveTs: 1_700_000_000,
        lastPromptPreview: "pinned chat",
        sessionCount: 3,
        memoryCount: 0,
      },
    });
    const pNeverChatted = makeProj("never-chatted", {
      path: "E:\\code\\BrandNew",
      claudeActivity: {
        lastActiveTs: null,
        lastPromptPreview: null,
        sessionCount: 0,
        memoryCount: 0,
      },
    });

    expect(isDeletedSessionsProject(pDeletedAll, stealth)).toBe(true);
    expect(isDeletedSessionsProject(pDeletedPinned, stealth)).toBe(false);
    expect(isDeletedSessionsProject(pNeverChatted, stealth)).toBe(false);
    expect(isDeletedSessionsProject(pHidden, stealth)).toBe(false);
    expect(isDeletedSessionsProject(pMixed, stealth)).toBe(false);
    expect(isDeletedSessionsProject(pDeletedAll, null)).toBe(false);

    expect(isClearedSessionsProject(pHidden, stealth)).toBe(true);
    expect(isClearedSessionsProject(pDeletedAll, stealth)).toBe(true);
    expect(isClearedSessionsProject(pDeletedPinned, stealth)).toBe(false);
    expect(isClearedSessionsProject(pNeverChatted, stealth)).toBe(false);
    expect(isClearedSessionsProject(pMixed, stealth)).toBe(false);
  });

  it("unifies 4 AI engines + git commit into effectiveLastActiveTs and describeProjectActivity", () => {
    const baseProj = makeProj("audit-tree", {
      path: "E:\\code\\审计技能树项目开发",
      updatedAt: "2099-01-01T00:00:00Z", // DB metadata edit must NOT inflate activity ts
      claudeActivity: {
        lastActiveTs: 1_700_000_000,
        lastPromptPreview: "old claude",
        sessionCount: 3,
        memoryCount: 0,
      },
      agyActivity: {
        lastActiveTs: 1_700_001_000,
        lastSessionId: "agy-1",
        lastTitle: "agy chat",
        sessionCount: 1,
        liveCount: 0,
      },
      codexActivity: {
        lastActiveTs: 1_700_002_000,
        lastSessionId: "cx-1",
        lastTitle: "codex fix",
        sessionCount: 2,
      },
      health: {
        ...makeProj("tmp").health,
        git: {
          ...makeProj("tmp").health.git,
          lastCommitTs: 1_700_003_000,
          lastCommitSubject: "fix(audit-tree): shuffle choices",
        },
      },
    });

    // Without T3 map -> Git commit wins over Codex/AGY/Claude
    expect(effectiveLastActiveTs(baseProj, null, null)).toBe(1_700_003_000);
    const descNoT3 = describeProjectActivity(baseProj, null, null);
    expect(descNoT3.latestSource?.key).toBe("git");
    expect(descNoT3.sources.map((s) => s.key)).toEqual([
      "git",
      "codex",
      "agy",
      "claude",
    ]);

    // With T3 map newer than Git -> T3 wins and tooltip starts with T3 Code
    const t3Map = {
      "e:\\code\\审计技能树项目开发": {
        workspaceRoot: "E:\\code\\审计技能树项目开发",
        activeThreads: 2,
        runningThreads: 0,
        lastActiveTs: 1_700_009_000,
        isArchived: false,
      },
    };
    expect(effectiveLastActiveTs(baseProj, null, t3Map)).toBe(1_700_009_000);
    const descWithT3 = describeProjectActivity(baseProj, null, t3Map);
    expect(descWithT3.latestSource?.key).toBe("t3");
    expect(descWithT3.liveState).toBe("idle");
    expect(descWithT3.tooltipLines[0]).toContain("最近来源：T3 Code");
    expect(descWithT3.tooltipLines.some((l) => l.includes("Git 提交"))).toBe(true);
    expect(descWithT3.tooltipLines.some((l) => l.includes("Codex"))).toBe(true);

    // T3 running thread promotes liveState to "working" ("运行中") and pins above idle projects
    const t3RunningMap = {
      "e:\\code\\审计技能树项目开发": {
        workspaceRoot: "E:\\code\\审计技能树项目开发",
        activeThreads: 1,
        runningThreads: 1,
        lastActiveTs: 1_700_000_500,
        isArchived: false,
      },
    };
    const descRunning = describeProjectActivity(baseProj, null, t3RunningMap);
    expect(descRunning.liveState).toBe("working");
    expect(descRunning.liveTier).toBe(2);
    expect(descRunning.label).toBe("运行中");

    const newerIdle = makeProj("newer-idle", {
      claudeActivity: {
        lastActiveTs: 1_700_999_999,
        lastPromptPreview: null,
        sessionCount: 1,
        memoryCount: 0,
      },
    });
    const sorted = sortProjects(
      [newerIdle, baseProj],
      "active",
      null,
      t3RunningMap
    );
    expect(sorted.map((p) => p.id)).toEqual(["audit-tree", "newer-idle"]);

    // Dormant check respects recent T3 & Codex activity
    const now = 1_700_009_500;
    const oldClaudeOnly = makeProj("old-claude", {
      path: "E:\\code\\审计技能树项目开发",
      claudeActivity: {
        lastActiveTs: now - 30 * 86400,
        lastPromptPreview: null,
        sessionCount: 1,
        memoryCount: 0,
      },
    });
    expect(isProjectDormant(oldClaudeOnly, null, now, 14, null)).toBe(true);
    expect(isProjectDormant(oldClaudeOnly, null, now, 14, t3Map)).toBe(false);
    const recentCodex = makeProj("recent-codex", {
      claudeActivity: {
        lastActiveTs: now - 30 * 86400,
        lastPromptPreview: null,
        sessionCount: 1,
        memoryCount: 0,
      },
      codexActivity: {
        lastActiveTs: now - 3600,
        lastSessionId: "cx-new",
        lastTitle: "recent",
        sessionCount: 1,
      },
    });
    expect(isProjectDormant(recentCodex, null, now, 14, null)).toBe(false);
  });
});
