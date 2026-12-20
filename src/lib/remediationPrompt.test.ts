import { describe, expect, it } from "vitest";
import type {
  PeriodReport,
  ProjectRankRecord,
  ProjectView,
  RankingsSnapshot,
} from "../types";
import {
  buildBatchRemediationPrompt,
  buildSingleProjectRemediationPrompt,
  detectBatchRemediationPlans,
  detectProjectRemediationIssues,
} from "./remediationPrompt";

function makeProjectView(overrides?: Partial<ProjectView>): ProjectView {
  return {
    id: "p1",
    path: "E:\\code\\DemoApp",
    folderName: "DemoApp",
    displayName: "示例项目",
    stage: "active",
    projectKind: "dev",
    priority: "high",
    groupName: "核心产品",
    currentFocus: "完善复盘统计闭环",
    tags: [],
    isManual: false,
    isMissing: false,
    isPinned: false,
    isHidden: false,
    lastReviewedCommit: null,
    lastReviewedAt: null,
    skipGithubCheck: false,
    skipVersionCheck: false,
    skipReviewCheck: false,
    customCommands: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
    openChangeCount: 2,
    inProgressChangeCount: 1,
    highPriorityCount: 1,
    progressCount: 3,
    nextChange: {
      id: "c1",
      title: "补齐异常边界测试",
      status: "in_progress",
      priority: "high",
    },
    health: {
      git: {
        initialized: true,
        state: "dirty",
        branch: "main",
        dirtyCount: 3,
        hasRemote: true,
        lastCommitTs: 1_766_000_000,
        lastCommitSubject: "feat: rebuild report page",
      },
      aiInit: {
        initialized: true,
        hasClaudeMd: true,
        hasAgentsMd: true,
        hasClaudeDir: true,
        bgIsolation: "none",
        bgIsolationSource: "shared",
        bgIsolationNone: true,
        stale: true,
        staleReason: "规则文档已落后 12 个提交",
      },
      codegraph: {
        exists: true,
        state: "stale",
        lastIndexedTs: 1_765_000_000,
        lagSeconds: 86_400,
      },
      planningArtifacts: [],
      checkedAt: "2026-12-20T00:00:00Z",
    },
    delivery: {
      githubState: "ahead",
      remoteUrl: "https://github.com/demo/app",
      githubWebUrl: "https://github.com/demo/app",
      aheadCount: 2,
      behindCount: 0,
      hasUpstream: true,
      headCommit: "abc123",
      totalCommits: 42,
      latestTag: "v1.0.0",
      commitsSinceTag: 5,
      declaredVersion: "1.0.0",
      manifestFiles: [],
      artifacts: [],
      releaseDirArtifacts: [],
      prunableArtifacts: [],
      releaseVersionCount: 1,
      releaseIgnoredInGitignore: true,
      needsGitignoreReleaseRule: false,
      releasePolicyInClaudeMd: true,
      latestArtifactVersion: "1.0.0",
      hasUnversionedArtifact: false,
      versionConsistent: true,
      versionMismatchDetail: null,
      branchCount: 2,
      mergedBranches: [],
      commitsSinceReview: 9,
      needsReview: true,
      reviewReason: "距上次 Review 已新增 9 个提交",
      alertsActive: true,
    },
    claudeActivity: {
      lastActiveTs: 1_766_000_000,
      lastPromptPreview: "请帮我重构榜单逻辑",
      sessionCount: 5,
      memoryCount: 1,
    },
    ...overrides,
  };
}

describe("remediationPrompt", () => {
  it("detects all 7 categories of issues accurately", () => {
    const pv = makeProjectView();
    const rank = {
      projectId: "p1",
      idleDays: 11,
      lifetimeInProgressChanges: 1,
      highPriorityOpen: 1,
      sessionCountInRange: 3,
      periodTokens: 1_200_000,
      periodCommits: 0,
    } as unknown as ProjectRankRecord;

    const plan = detectProjectRemediationIssues({
      project: pv,
      rank,
      reportItem: {
        projectId: "p1",
        projectName: "示例项目",
        completedChanges: [],
        progressEntries: [],
        commitCount: 0,
        commitSubjects: [],
        totalSessions: 3,
        tokenTotal: 1_200_000,
      },
    });

    expect(plan.issues.map((i) => i.kind)).toEqual([
      "git_dirty",
      "git_unpushed",
      "code_review",
      "codegraph",
      "ai_docs_sync",
      "uncommitted_chat",
      "stalled_restart",
    ]);
  });

  it("generates single-project prompt with strict confirm-before-write guardrail by default", () => {
    const plan = detectProjectRemediationIssues({ project: makeProjectView() });
    const prompt = buildSingleProjectRemediationPrompt(
      plan,
      ["git_dirty", "code_review", "codegraph"],
      {
        dirtyFiles: [{ status: "M", path: "src/App.tsx" }],
        extraNote: "优先看 ReportPage 的性能",
      }
    );

    expect(prompt).toContain("E:\\code\\DemoApp");
    expect(prompt).toContain("`[M] src/App.tsx`");
    expect(prompt).toContain("聚焦 Code Review");
    expect(prompt).toContain("CodeGraph 索引维护");
    expect(prompt).toContain("严禁静默执行 `git commit`");
    expect(prompt).toContain("优先看 ReportPage 的性能");

    const relaxed = buildSingleProjectRemediationPrompt(plan, ["git_dirty"], {
      guardPolicy: "allow_local_commit",
    });
    expect(relaxed).toContain("可按逻辑执行本地 `git commit`");
    expect(relaxed).toContain("严禁执行 `git push`");
  });

  it("builds prioritized batch remediation plans and master prompt", () => {
    const dirtyProj = makeProjectView({ id: "p1", displayName: "脏现场项目" });
    const cleanArchived = makeProjectView({
      id: "p2",
      displayName: "已归档",
      stage: "archived",
    });
    const plans = detectBatchRemediationPlans({
      projects: [cleanArchived, dirtyProj],
      rankings: null as unknown as RankingsSnapshot,
      report: null as unknown as PeriodReport,
    });

    expect(plans.map((p) => p.projectId)).toEqual(["p1"]);

    const batchPrompt = buildBatchRemediationPrompt(plans, {
      p1: ["git_dirty", "git_unpushed"],
    });
    expect(batchPrompt).toContain("跨项目复盘整改总控清单（共 1 个项目）");
    expect(batchPrompt).toContain("## 1. 脏现场项目");
    expect(batchPrompt).toContain("待推送提交核查");
  });
});
