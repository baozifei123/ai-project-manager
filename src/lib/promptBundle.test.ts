import { describe, expect, it, vi } from "vitest";
import { api } from "../api";
import {
  buildEnrichedPromptBundle,
  buildInitCreatePrompt,
  buildInitRefreshPrompt,
  buildPromptBundle,
  bumpSemver,
  formatLag,
  matchesHealthFilter,
  resolvePrimaryInitDocName,
} from "./promptBundle";
import type { ChangeItem, ProjectView } from "../types";

function makeProject(overrides?: Partial<ProjectView>): ProjectView {
  return {
    id: "p1",
    path: "E:\\code\\WorkEncourager",
    folderName: "WorkEncourager",
    displayName: "工作鼓励师",
    stage: "active",
    projectKind: "dev",
    priority: "medium",
    groupName: null,
    currentFocus: "优化目标通知提醒",
    tags: ["桌面", "AI"],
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
    openChangeCount: 2,
    inProgressChangeCount: 0,
    highPriorityCount: 1,
    progressCount: 3,
    nextChange: null,
    delivery: {
      githubState: "ahead",
      remoteUrl: "https://github.com/demo/WorkEncourager.git",
      githubWebUrl: "https://github.com/demo/WorkEncourager",
      aheadCount: 4,
      behindCount: 0,
      hasUpstream: true,
      headCommit: "abc12345",
      totalCommits: 20,
      latestTag: "v1.0.0",
      commitsSinceTag: 4,
      declaredVersion: "1.0.0",
      manifestFiles: ["package.json"],
      artifacts: [],
      releaseDirArtifacts: [],
      prunableArtifacts: [],
      releaseVersionCount: 0,
      releaseIgnoredInGitignore: true,
      needsGitignoreReleaseRule: false,
      releasePolicyInClaudeMd: false,
      latestArtifactVersion: "1.0.0",
      hasUnversionedArtifact: false,
      versionConsistent: true,
      versionMismatchDetail: null,
      branchCount: 3,
      mergedBranches: ["feat/old"],
      commitsSinceReview: 6,
      needsReview: true,
      reviewReason: "距上次 Review 已累计 6 次提交",
      alertsActive: true,
    },
    claudeActivity: {
      lastActiveTs: 1795590000,
      lastPromptPreview: "优化通知",
      sessionCount: 4,
      memoryCount: 1,
    },
    health: {
      git: {
        initialized: true,
        state: "dirty",
        branch: "main",
        dirtyCount: 3,
        hasRemote: true,
        lastCommitTs: 1795590000,
        lastCommitSubject: "feat: add panel",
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
        state: "stale",
        lastIndexedTs: 1795580000,
        lagSeconds: 10000,
      },
      planningArtifacts: [],
      checkedAt: "2026-11-27T00:00:00Z",
    },
    ...overrides,
  };
}

describe("buildPromptBundle", () => {
  it("formats project context and selected change items as structured markdown", () => {
    const proj = makeProject();
    const items: ChangeItem[] = [
      {
        id: "c1",
        projectId: "p1",
        title: "修复通知弹窗闪烁",
        description: "切换到后台时偶发重复弹窗\n需要去重",
        kind: "bug",
        priority: "high",
        status: "open",
        tags: ["通知"],
        createdAt: "2026-11-27T00:00:00Z",
        updatedAt: "2026-11-27T00:00:00Z",
        completedAt: null,
      },
    ];

    const prompt = buildPromptBundle(proj, items);
    expect(prompt).toContain("# 任务清单：工作鼓励师");
    expect(prompt).toContain("E:\\code\\WorkEncourager");
    expect(prompt).toContain("项目目标：优化目标通知提醒");
    expect(prompt).toContain("CLAUDE.md");
    expect(prompt).toContain("CodeGraph");
    expect(prompt).toContain("[修复 · 优先级:高] 修复通知弹窗闪烁");
    expect(prompt).toContain("   需要去重");
  });

  it("includes truncated recent progress (max 2, <=260 chars) and dirty files (max 15) when enabled", () => {
    const proj = makeProject();
    const items: ChangeItem[] = [
      {
        id: "c1",
        projectId: "p1",
        title: "补齐收尾流程",
        description: "",
        kind: "feature",
        priority: "medium",
        status: "in_progress",
        tags: [],
        createdAt: "2026-12-15T00:00:00Z",
        updatedAt: "2026-12-15T00:00:00Z",
        completedAt: null,
      },
    ];
    const longText = "甲".repeat(320);
    const dirtyFiles = Array.from({ length: 18 }, (_, i) => ({
      status: "M",
      path: `src/file-${i + 1}.ts`,
    }));

    const enriched = buildPromptBundle(proj, items, {
      includeContext: true,
      recentProgress: [
        { content: longText, createdAt: "2026-12-14T10:00:00Z" },
        { content: "第二条进展", createdAt: "2026-12-13T09:00:00Z" },
        { content: "第三条不应出现", createdAt: "2026-12-12T08:00:00Z" },
      ],
      dirtyFiles,
    });

    expect(enriched).toContain("## 近期上下文与现场");
    expect(enriched).toContain("### 最近进展");
    expect(enriched).toContain(`${"甲".repeat(260)}…`);
    expect(enriched).toContain("第二条进展");
    expect(enriched).not.toContain("第三条不应出现");
    expect(enriched).toContain("工作区未提交改动（共 18 处");
    expect(enriched).toContain("`src/file-15.ts`");
    expect(enriched).not.toContain("`src/file-16.ts`");
    expect(enriched).toContain("其余 3 处未提交改动");

    const pure = buildPromptBundle(proj, items, {
      includeContext: false,
      recentProgress: [{ content: "不应注入", createdAt: "2026-12-14T10:00:00Z" }],
      dirtyFiles,
    });
    expect(pure).not.toContain("## 近期上下文与现场");
    expect(pure).not.toContain("不应注入");
  });

  it("buildEnrichedPromptBundle skips git IPC for clean repos and reuses prefetchedProgress", async () => {
    const cleanProj = makeProject({
      health: {
        ...makeProject().health,
        git: {
          ...makeProject().health.git,
          state: "clean",
          dirtyCount: 0,
        },
      },
    });
    const detailSpy = vi.spyOn(api, "getProjectDetail");
    const gitSpy = vi.spyOn(api, "getGitWorkflow");

    const text = await buildEnrichedPromptBundle(
      cleanProj,
      [
        {
          id: "c1",
          projectId: "p1",
          title: "快速验证",
          description: "",
          kind: "chore",
          priority: "low",
          status: "open",
          tags: [],
          createdAt: "2026-12-15T00:00:00Z",
          updatedAt: "2026-12-15T00:00:00Z",
          completedAt: null,
        },
      ],
      {
        includeContext: true,
        prefetchedProgress: [
          {
            id: "pr1",
            projectId: "p1",
            content: "已预取的最近进展",
            createdAt: "2026-12-15T00:10:00Z",
            updatedAt: "2026-12-15T00:10:00Z",
          },
        ],
      }
    );

    expect(detailSpy).not.toHaveBeenCalled();
    expect(gitSpy).not.toHaveBeenCalled();
    expect(text).toContain("已预取的最近进展");
    detailSpy.mockRestore();
    gitSpy.mockRestore();
  });
});

describe("matchesHealthFilter", () => {
  it("correctly evaluates engineering health filter chips", () => {
    const proj = makeProject();
    expect(matchesHealthFilter(proj, "dirty_git")).toBe(true);
    expect(matchesHealthFilter(proj, "stale_codegraph")).toBe(true);
    expect(matchesHealthFilter(proj, "missing_init")).toBe(false);
    expect(matchesHealthFilter(proj, "missing_bg_isolation")).toBe(false);
    expect(matchesHealthFilter(proj, "missing_path")).toBe(false);

    const noBg = makeProject({
      health: {
        ...proj.health,
        aiInit: {
          ...proj.health.aiInit,
          bgIsolation: null,
          bgIsolationSource: null,
          bgIsolationNone: false,
        },
      },
    });
    expect(matchesHealthFilter(noBg, "missing_bg_isolation")).toBe(true);
    expect(matchesHealthFilter(proj, "unpushed_commits")).toBe(true);
    expect(matchesHealthFilter(proj, "needs_review")).toBe(true);

    const exempted = makeProject({
      skipGithubCheck: true,
      skipReviewCheck: true,
    });
    expect(matchesHealthFilter(exempted, "unpushed_commits")).toBe(false);
    expect(matchesHealthFilter(exempted, "needs_review")).toBe(false);

    const missing = makeProject({ isMissing: true });
    expect(matchesHealthFilter(missing, "missing_path")).toBe(true);
    expect(matchesHealthFilter(missing, "dirty_git")).toBe(false);

    const general = makeProject({ projectKind: "general" });
    expect(matchesHealthFilter(general, "dirty_git")).toBe(false);
    expect(matchesHealthFilter(general, "stale_codegraph")).toBe(false);
    expect(matchesHealthFilter(general, "needs_review")).toBe(false);
    expect(matchesHealthFilter(general, "missing_path")).toBe(false);
    expect(matchesHealthFilter(general, "missing_init")).toBe(false);
    expect(matchesHealthFilter(general, "missing_bg_isolation")).toBe(false);

    const uninitGeneral = makeProject({
      projectKind: "general",
      health: {
        ...proj.health,
        aiInit: {
          ...proj.health.aiInit,
          initialized: false,
          hasClaudeMd: false,
          bgIsolation: null,
          bgIsolationSource: null,
          bgIsolationNone: false,
        },
      },
    });
    expect(matchesHealthFilter(uninitGeneral, "missing_init")).toBe(true);
    expect(matchesHealthFilter(uninitGeneral, "init_stale")).toBe(false);
    expect(matchesHealthFilter(uninitGeneral, "missing_bg_isolation")).toBe(
      true
    );

    const staleProj = makeProject({
      health: {
        ...proj.health,
        aiInit: {
          ...proj.health.aiInit,
          initialized: true,
          hasClaudeMd: true,
          stale: true,
          staleReason: "距上次同步已新增 18 次提交 · 涉及核心清单变更",
          initBaseCommit: "deadbeef1234",
        },
      },
    });
    expect(matchesHealthFilter(staleProj, "init_stale")).toBe(true);
    const refreshPrompt = buildInitRefreshPrompt(staleProj);
    expect(refreshPrompt).toContain("CLAUDE.md");
    expect(refreshPrompt).toContain("deadbeef1234..HEAD");
    expect(refreshPrompt).toContain("严禁删除或改写");
    expect(refreshPrompt).toContain("错题本增量模式");
    expect(refreshPrompt).toContain("docs/AGENT_REFERENCE.md");

    // AGENTS.md takes precedence when both AGENTS.md and CLAUDE.md exist
    const dualProj = makeProject({
      health: {
        ...proj.health,
        aiInit: {
          ...proj.health.aiInit,
          initialized: true,
          hasAgentsMd: true,
          hasClaudeMd: true,
          claudeMdPointsToAgents: false,
        },
      },
    });
    expect(resolvePrimaryInitDocName(dualProj.health.aiInit)).toBe("AGENTS.md");
    const dualRefresh = buildInitRefreshPrompt(dualProj);
    expect(dualRefresh).toContain("AGENTS.md");
    expect(dualRefresh).not.toContain("@AGENTS.md");

    const createPrompt = buildInitCreatePrompt(uninitGeneral);
    expect(createPrompt).toContain("AGENTS.md");
    expect(createPrompt).not.toContain("@AGENTS.md");
    expect(createPrompt).toContain("演进优先原则");
    expect(createPrompt).toContain("docs/AGENT_REFERENCE.md");
    expect(matchesHealthFilter(uninitGeneral, "dirty_git")).toBe(false);

    const missingGeneral = makeProject({
      projectKind: "general",
      isMissing: true,
    });
    expect(matchesHealthFilter(missingGeneral, "missing_init")).toBe(false);
    expect(matchesHealthFilter(missingGeneral, "missing_bg_isolation")).toBe(
      false
    );
    expect(matchesHealthFilter(missingGeneral, "missing_path")).toBe(true);
  });
});

describe("formatLag", () => {
  it("renders readable Chinese lag intervals", () => {
    expect(formatLag(0)).toBe("已同步");
    expect(formatLag(900)).toBe("滞后 15 分钟");
    expect(formatLag(7200)).toBe("滞后 2 小时");
  });
});

describe("bumpSemver", () => {
  it("bumps patch, minor, and major cleanly", () => {
    expect(bumpSemver("v1.0.0", "patch")).toBe("1.0.1");
    expect(bumpSemver("1.0.4", "minor")).toBe("1.1.0");
    expect(bumpSemver("1.2.3", "major")).toBe("2.0.0");
  });
});
