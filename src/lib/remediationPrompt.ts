import {
  projectTitle,
  type PeriodReport,
  type PeriodReportProjectItem,
  type ProjectRankRecord,
  type ProjectView,
  type RankingsSnapshot,
} from "../types";
import { isSandboxOrExperimentalProject } from "./rankingMarkdown";
import { formatTokenCount } from "./tokenHeatmap";

export type RemediationIssueKind =
  | "git_dirty"
  | "git_unpushed"
  | "code_review"
  | "codegraph"
  | "ai_docs_sync"
  | "uncommitted_chat"
  | "stalled_restart";

export type RemediationCategory = "git_review" | "infra" | "retro_resume";

export type GitGuardPolicy = "confirm_before_write" | "allow_local_commit";

export interface DetectedRemediationIssue {
  kind: RemediationIssueKind;
  category: RemediationCategory;
  label: string;
  detail: string;
  defaultSelected: boolean;
}

export interface ProjectRemediationPlan {
  projectId: string;
  projectName: string;
  projectPath: string;
  groupName: string | null;
  stage: string;
  branch: string | null;
  currentFocus: string;
  nextChangeTitle: string | null;
  lastCommitSubject: string | null;
  hasAgentsMd: boolean;
  hasClaudeMd: boolean;
  issues: DetectedRemediationIssue[];
}

export interface DirtyFileBrief {
  status: string;
  path: string;
}

export const REMEDIATION_CATEGORY_LABELS: Record<RemediationCategory, string> = {
  git_review: "Git 与 Review 收尾",
  infra: "工程基建维护",
  retro_resume: "复盘续接梳理",
};

const ISSUE_PRIORITY: Record<RemediationIssueKind, number> = {
  git_dirty: 1,
  git_unpushed: 2,
  code_review: 3,
  codegraph: 4,
  ai_docs_sync: 5,
  uncommitted_chat: 6,
  stalled_restart: 7,
};

function isSandboxGroup(groupName?: string | null): boolean {
  const g = (groupName ?? "").trim().toLowerCase();
  if (!g) return false;
  return (
    g.includes("沙盒") ||
    g.includes("实验") ||
    g.includes("学习") ||
    g.includes("副业") ||
    g.includes("sandbox") ||
    g.includes("demo")
  );
}

/**
 * Detects up to 7 concrete, actionable remediation issues for a single project
 * based on live ProjectView health/delivery + retro period metrics.
 */
export function detectProjectRemediationIssues(params: {
  project: ProjectView;
  rank?: ProjectRankRecord | null;
  reportItem?: PeriodReportProjectItem | null;
  stalledThresholdDays?: number;
}): ProjectRemediationPlan {
  const { project, rank = null, reportItem = null, stalledThresholdDays = 7 } = params;
  const issues: DetectedRemediationIssue[] = [];
  const isDevProject = project.projectKind !== "general";
  const git = project.health?.git;
  const delivery = project.delivery;
  const codegraph = project.health?.codegraph;
  const aiInit = project.health?.aiInit;

  // 1. Git uncommitted / dirty working tree
  if (git?.initialized && (git.state === "dirty" || git.dirtyCount > 0)) {
    const cnt = Math.max(1, git.dirtyCount);
    issues.push({
      kind: "git_dirty",
      category: "git_review",
      label: `工作区未提交改动 (${cnt} 处)`,
      detail: `当前分支 ${git.branch || "HEAD"} 有 ${cnt} 个未提交文件变更，需盘点、去噪并规划提交分组`,
      defaultSelected: true,
    });
  }

  // 2. Local commits ahead of remote
  if (
    git?.initialized &&
    !project.skipGithubCheck &&
    (delivery?.aheadCount ?? 0) > 0
  ) {
    const ahead = delivery.aheadCount;
    issues.push({
      kind: "git_unpushed",
      category: "git_review",
      label: `待推送提交 (${ahead} 个)`,
      detail: `本地分支领先远端 ${ahead} 个提交，推送前需核对提交历史、敏感文件与远程同步状态`,
      defaultSelected: true,
    });
  }

  // 3. Needs focused Code Review
  if (!project.skipReviewCheck && delivery?.needsReview) {
    const reason =
      delivery.reviewReason?.trim() ||
      (delivery.commitsSinceReview
        ? `距上次 Review 已新增 ${delivery.commitsSinceReview} 个提交`
        : "近期改动尚未完成代码复盘");
    issues.push({
      kind: "code_review",
      category: "git_review",
      label: "聚焦 Code Review",
      detail: reason,
      defaultSelected: true,
    });
  }

  // 4. CodeGraph index missing or stale (dev repos only)
  if (
    isDevProject &&
    (codegraph?.state === "missing" || codegraph?.state === "stale")
  ) {
    const isMissing = codegraph.state === "missing";
    issues.push({
      kind: "codegraph",
      category: "infra",
      label: isMissing ? "缺失 CodeGraph 索引" : "CodeGraph 索引滞后",
      detail: isMissing
        ? "仓库尚未初始化 .codegraph 索引，影响代码精准定位"
        : "代码已有新提交，.codegraph 索引落后于当前工作区，需增量更新",
      defaultSelected: true,
    });
  }

  // 5. AGENTS.md / CLAUDE.md missing or stale
  if (aiInit && (!aiInit.initialized || aiInit.stale)) {
    const isMissing = !aiInit.initialized;
    const reason =
      aiInit.staleReason?.trim() ||
      (aiInit.commitsSinceInit
        ? `规则文档已滞后 ${aiInit.commitsSinceInit} 个提交`
        : "项目规则文档与当前代码现状可能存在漂移");
    issues.push({
      kind: "ai_docs_sync",
      category: "infra",
      label: isMissing ? "缺少 AGENTS/CLAUDE 规范" : "AI 规则文档滞后",
      detail: isMissing
        ? "根目录缺少 AGENTS.md / CLAUDE.md 协作规范，需按当前代码结构初始化精简规则"
        : reason,
      defaultSelected: true,
    });
  }

  // 6. Chat-only in period (AI sessions/tokens burned, 0 Git commits)
  if (project.stage !== "archived") {
    const sessions = reportItem?.totalSessions ?? rank?.sessionCountInRange ?? 0;
    const tokens = Math.max(
      (reportItem?.tokenTotal ?? 0) +
        (reportItem?.codexTokens ?? 0) +
        (reportItem?.agyTokens ?? 0),
      rank?.periodTokens ?? 0
    );
    const commits = reportItem?.commitCount ?? rank?.periodCommits ?? 0;
    if (commits === 0 && (sessions > 0 || tokens > 0)) {
      issues.push({
        kind: "uncommitted_chat",
        category: "retro_resume",
        label: "仅聊未落盘",
        detail: `本周期产生 ${sessions} 次 AI 会话${
          tokens > 0 ? `（${formatTokenCount(tokens)}）` : ""
        }但 0 次提交，需盘点现状并给出最小可落地步骤`,
        defaultSelected: true,
      });
    }
  }

  // 7. Stalled active/committed project
  if (project.stage !== "archived" && project.stage !== "standby") {
    const idleDays = rank?.idleDays ?? null;
    const inProgress =
      rank?.lifetimeInProgressChanges ?? project.inProgressChangeCount ?? 0;
    const highPrio = rank?.highPriorityOpen ?? project.highPriorityCount ?? 0;
    const hasCommitment =
      project.stage === "active" || inProgress > 0 || highPrio > 0;
    if (
      idleDays !== null &&
      idleDays >= stalledThresholdDays &&
      hasCommitment
    ) {
      const nextHint = project.nextChange?.title
        ? `；下一步待办「${project.nextChange.title}」`
        : "";
      issues.push({
        kind: "stalled_restart",
        category: "retro_resume",
        label: `半途搁置 (${idleDays} 天)`,
        detail: `项目已闲置 ${idleDays} 天，仍有 ${project.openChangeCount} 项未结待改${nextHint}`,
        defaultSelected: true,
      });
    }
  }

  issues.sort((a, b) => ISSUE_PRIORITY[a.kind] - ISSUE_PRIORITY[b.kind]);

  return {
    projectId: project.id,
    projectName: projectTitle(project),
    projectPath: project.path,
    groupName: project.groupName ?? null,
    stage: project.stage,
    branch: git?.branch ?? null,
    currentFocus: project.currentFocus?.trim() || "",
    nextChangeTitle: project.nextChange?.title ?? null,
    lastCommitSubject: git?.lastCommitSubject?.trim() || null,
    hasAgentsMd: Boolean(aiInit?.hasAgentsMd),
    hasClaudeMd: Boolean(aiInit?.hasClaudeMd),
    issues,
  };
}

/**
 * Scans all active/non-archived projects to collect a prioritized batch remediation list.
 */
export function detectBatchRemediationPlans(params: {
  projects: ProjectView[];
  rankings: RankingsSnapshot | null;
  report: PeriodReport | null;
  excludeSandbox?: boolean;
}): ProjectRemediationPlan[] {
  const { projects, rankings, report, excludeSandbox = false } = params;
  const rankById = new Map(
    (rankings?.projects ?? []).map((p) => [p.projectId, p])
  );
  const reportById = new Map(
    (report?.projects ?? []).map((p) => [p.projectId, p])
  );

  const plans: ProjectRemediationPlan[] = [];
  for (const project of projects) {
    if (project.stage === "archived" || project.isHidden || project.isMissing) {
      continue;
    }
    const rank = rankById.get(project.id) ?? null;
    if (
      excludeSandbox &&
      ((rank && isSandboxOrExperimentalProject(rank)) ||
        isSandboxGroup(project.groupName))
    ) {
      continue;
    }
    const plan = detectProjectRemediationIssues({
      project,
      rank,
      reportItem: reportById.get(project.id) ?? null,
    });
    if (plan.issues.length > 0) {
      plans.push(plan);
    }
  }

  plans.sort((a, b) => {
    const aMin = Math.min(...a.issues.map((i) => ISSUE_PRIORITY[i.kind]));
    const bMin = Math.min(...b.issues.map((i) => ISSUE_PRIORITY[i.kind]));
    if (aMin !== bMin) return aMin - bMin;
    if (a.issues.length !== b.issues.length) {
      return b.issues.length - a.issues.length;
    }
    return a.projectName.localeCompare(b.projectName, "zh-CN");
  });

  return plans;
}

function renderIssueTaskBlock(
  issue: DetectedRemediationIssue,
  plan: ProjectRemediationPlan,
  guardPolicy: GitGuardPolicy,
  dirtyFiles?: DirtyFileBrief[]
): string[] {
  const lines: string[] = [];
  switch (issue.kind) {
    case "git_dirty": {
      lines.push(`**【Git 工作区收尾】** ${issue.detail}`);
      lines.push(
        "  - 执行 `git status -sb` 与 `git diff --stat` 盘点所有改动，区分有效功能/修复、调试残余和生成物（检查 `.gitignore` 是否漏配）。"
      );
      if (dirtyFiles && dirtyFiles.length > 0) {
        const preview = dirtyFiles
          .slice(0, 12)
          .map((f) => `\`[${f.status.trim() || "M"}] ${f.path}\``)
          .join("、");
        lines.push(
          `  - 当前探测到的变更文件：${preview}${
            dirtyFiles.length > 12 ? ` 等共 ${dirtyFiles.length} 处` : ""
          }。`
        );
      }
      lines.push(
        guardPolicy === "allow_local_commit"
          ? "  - 确认通过项目基础构建/测试后，可按逻辑拆分为清晰的本地 commit（Conventional Commits 风格），但仍禁止执行 `git push`。"
          : "  - 给出建议的提交分组、每组对应文件清单及 Conventional Commits 风格的 commit message，**等我明确确认后再执行 `git commit`**。"
      );
      break;
    }
    case "git_unpushed": {
      lines.push(`**【待推送提交核查】** ${issue.detail}`);
      lines.push(
        "  - 执行 `git log @{u}..HEAD --oneline --stat`（无 upstream 时查 `git log -n 10 --oneline`）核对每个未推送提交是否包含密钥、临时文件或半成品代码。"
      );
      lines.push(
        "  - 汇报推送前检查结论与风险点；**严禁擅自执行 `git push` 或强制推送**，待我确认后由我或我授权执行。"
      );
      break;
    }
    case "code_review": {
      lines.push(`**【聚焦 Code Review】** ${issue.detail}`);
      lines.push(
        "  - 审查近期提交与工作区改动，重点排查：逻辑边界缺陷、异常/空值处理、潜在并发或路径问题、以及缺失的单元测试。"
      );
      lines.push(
        "  - 按「严重 / 建议 / 细节」分级列出问题（附精确文件路径与行号），若发现明确低风险 bug 可先列出修复方案供确认。"
      );
      break;
    }
    case "codegraph": {
      lines.push(`**【CodeGraph 索引维护】** ${issue.detail}`);
      lines.push(
        "  - 检查 `.codegraph` 状态，按仓库环境执行索引初始化或增量重建（如 `codegraph init` / `codegraph index`），并确认索引产物被 `.gitignore` 合理忽略。"
      );
      break;
    }
    case "ai_docs_sync": {
      const targetDoc = plan.hasAgentsMd
        ? "`AGENTS.md`"
        : plan.hasClaudeMd
        ? "`CLAUDE.md`"
        : "`AGENTS.md`（若项目以 Claude 为主则同时保留薄指针 `CLAUDE.md`）";
      lines.push(`**【AI 协作规范同步】** ${issue.detail}`);
      lines.push(
        `  - 对照仓库最新目录结构、常用构建/测试命令与架构边界，检查 ${targetDoc} 中的过时条目或缺失护栏。`
      );
      lines.push(
        "  - 先给出精简、高信噪比的修改要点/diff 建议（避免堆砌废话），确认无误后再落盘更新。"
      );
      break;
    }
    case "uncommitted_chat": {
      lines.push(`**【仅聊未落盘收口】** ${issue.detail}`);
      lines.push(
        "  - 检查当前工作区现状、最近文档/计划文件及最近提交，判断前期讨论的方案是否已经部分改在磁盘上或仍停留在构想阶段。"
      );
      lines.push(
        "  - 总结当前真实状态，给出 1~3 个最小可执行的落地/提交步骤，避免前期思路流失。"
      );
      break;
    }
    case "stalled_restart": {
      lines.push(`**【搁置项目重启梳理】** ${issue.detail}`);
      lines.push(
        `  - 快速梳理仓库当前可运行状态与最后一次提交${
          plan.lastCommitSubject ? `（\`${plan.lastCommitSubject}\`）` : ""
        }，对照待办${
          plan.nextChangeTitle ? `「${plan.nextChangeTitle}」` : ""
        }给出 3 步最小重启路径（每步控制在 30 分钟内可验收）。`
      );
      break;
    }
  }
  return lines;
}

function renderSafetyGuardrails(guardPolicy: GitGuardPolicy): string[] {
  const lines: string[] = ["## 安全与执行护栏（必须严格遵守）"];
  if (guardPolicy === "allow_local_commit") {
    lines.push(
      "- **允许范围**：可直接执行只读分析、运行检查/测试、更新 `.codegraph` 索引；在验证通过且无遗留调试垃圾的前提下，可按逻辑执行本地 `git commit`。"
    );
    lines.push(
      "- **硬性禁止**：**严禁执行 `git push`、`git push --force`、`git reset --hard`、`git clean -fd` 或删除业务文件**；推送与破坏性操作必须先说明并等我明确回复确认。"
    );
  } else {
    lines.push(
      "- **允许直接执行**：只读探测（`git status/diff/log`）、代码 Review 分析、测试/类型检查、`.codegraph` 索引检查或重建、以及文档更新草案。"
    );
    lines.push(
      "- **写操作必须先确认**：**严禁静默执行 `git commit`、`git push`、`git stash`、`git reset` 或删除文件**。涉及 Git 写入或大范围代码改动前，必须先展示文件分组、拟用 commit message 与改动摘要，等我明确确认后再动手。"
    );
  }
  lines.push(
    "- **输出格式**：处理结束后请按「① 已完成检查/维护」「② 待我确认的写操作（含命令/分组建议）」「③ 仍需留意的风险与下一步」三段精简汇报。"
  );
  return lines;
}

export function buildSingleProjectRemediationPrompt(
  plan: ProjectRemediationPlan,
  selectedKinds: RemediationIssueKind[],
  opts?: {
    guardPolicy?: GitGuardPolicy;
    dirtyFiles?: DirtyFileBrief[];
    extraNote?: string;
  }
): string {
  const guardPolicy = opts?.guardPolicy ?? "confirm_before_write";
  const selectedSet = new Set(selectedKinds);
  const chosen = plan.issues.filter((i) => selectedSet.has(i.kind));

  const lines: string[] = [];
  lines.push(`# 复盘整改与工程收尾任务：${plan.projectName}`);
  lines.push("");
  lines.push(`- **项目目录**：\`${plan.projectPath}\``);
  if (plan.branch) {
    lines.push(`- **当前分支**：\`${plan.branch}\``);
  }
  if (plan.currentFocus) {
    lines.push(`- **当前重心**：${plan.currentFocus}`);
  }
  if (plan.nextChangeTitle) {
    lines.push(`- **下一步待办**：${plan.nextChangeTitle}`);
  }
  if (plan.hasAgentsMd) {
    lines.push("- **项目规则**：请先阅读并遵循根目录 `AGENTS.md`。");
  } else if (plan.hasClaudeMd) {
    lines.push("- **项目规则**：请先阅读并遵循根目录 `CLAUDE.md`。");
  }

  lines.push("");
  lines.push(`## 本次需处理的复盘问题（共 ${chosen.length} 项）`);
  lines.push("");

  if (chosen.length === 0) {
    lines.push(
      "1. 请对当前仓库做一次轻量工程体检（`git status`、近期变更 Review 与可运行性核对），并给出下一步建议。"
    );
  } else {
    chosen.forEach((issue, idx) => {
      const block = renderIssueTaskBlock(
        issue,
        plan,
        guardPolicy,
        opts?.dirtyFiles
      );
      lines.push(`${idx + 1}. ${block[0]}`);
      for (let i = 1; i < block.length; i++) {
        lines.push(block[i]);
      }
      lines.push("");
    });
  }

  if (opts?.extraNote?.trim()) {
    lines.push("## 补充要求");
    lines.push(opts.extraNote.trim());
    lines.push("");
  }

  lines.push(...renderSafetyGuardrails(guardPolicy));
  return lines.join("\n").trim();
}

export function buildBatchRemediationPrompt(
  plans: ProjectRemediationPlan[],
  selectedKindsByProject: Record<string, RemediationIssueKind[]>,
  opts?: {
    guardPolicy?: GitGuardPolicy;
    extraNote?: string;
  }
): string {
  const guardPolicy = opts?.guardPolicy ?? "confirm_before_write";
  const activeEntries = plans
    .map((plan) => {
      const kinds =
        selectedKindsByProject[plan.projectId] ??
        plan.issues.map((i) => i.kind);
      const kindSet = new Set(kinds);
      const chosen = plan.issues.filter((i) => kindSet.has(i.kind));
      return { plan, chosen };
    })
    .filter((entry) => entry.chosen.length > 0);

  const lines: string[] = [];
  lines.push(
    `# 跨项目复盘整改总控清单（共 ${activeEntries.length} 个项目）`
  );
  lines.push("");
  lines.push(
    "请按顺序逐个进入以下本地项目目录完成复盘发现的工程收尾与巡检任务；项目之间相互独立，**切勿混淆目录或跨仓误操作**。"
  );

  activeEntries.forEach(({ plan, chosen }, idx) => {
    lines.push("");
    lines.push(`## ${idx + 1}. ${plan.projectName}`);
    lines.push(`- **目录**：\`${plan.projectPath}\``);
    if (plan.branch) {
      lines.push(`- **分支**：\`${plan.branch}\``);
    }
    if (plan.nextChangeTitle) {
      lines.push(`- **下一步待办**：${plan.nextChangeTitle}`);
    }
    lines.push("");
    chosen.forEach((issue, j) => {
      const block = renderIssueTaskBlock(issue, plan, guardPolicy);
      lines.push(`${j + 1}. ${block[0]}`);
      for (let k = 1; k < block.length; k++) {
        lines.push(block[k]);
      }
    });
  });

  if (opts?.extraNote?.trim()) {
    lines.push("");
    lines.push("## 统一补充要求");
    lines.push(opts.extraNote.trim());
  }

  lines.push("");
  lines.push(...renderSafetyGuardrails(guardPolicy));
  return lines.join("\n").trim();
}
