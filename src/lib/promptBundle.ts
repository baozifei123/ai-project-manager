import {
  KIND_META,
  PRIORITY_META,
  projectTitle,
  type ChangeItem,
  type ProjectView,
} from "../types";

export function buildPromptBundle(
  project: ProjectView,
  items: ChangeItem[]
): string {
  const name = projectTitle(project);
  const lines: string[] = [];

  lines.push(`# 任务清单：${name}`);
  lines.push("");
  lines.push(`- 项目目录：\`${project.path}\``);
  if (project.currentFocus.trim()) {
    lines.push(`- 项目目标：${project.currentFocus.trim()}`);
  }

  const contextHints: string[] = [];
  if (project.health.aiInit.hasAgentsMd) {
    contextHints.push("先遵循项目根目录的 `AGENTS.md`");
  } else if (project.health.aiInit.hasClaudeMd) {
    contextHints.push("先遵循项目根目录的 `CLAUDE.md`");
  } else if (project.health.aiInit.hasGeminiMd) {
    contextHints.push("先遵循项目根目录的 `GEMINI.md`");
  }
  if (project.health.codegraph.exists) {
    contextHints.push("优先使用 CodeGraph (`codegraph_explore`) 定位代码与调用关系");
  }
  if (project.health.git.initialized && project.health.git.branch) {
    contextHints.push(`当前 Git 分支：\`${project.health.git.branch}\``);
  }
  if (contextHints.length > 0) {
    lines.push(`- 工程上下文：${contextHints.join("；")}`);
  }

  lines.push("");
  lines.push(`## 待处理事项（共 ${items.length} 项）`);
  lines.push("");

  items.forEach((item, idx) => {
    const kindLabel = KIND_META[item.kind].label;
    const prioLabel = PRIORITY_META[item.priority].label;
    const tagPart =
      item.tags.length > 0 ? ` [${item.tags.join(", ")}]` : "";
    lines.push(
      `${idx + 1}. **[${kindLabel} · 优先级:${prioLabel}] ${item.title}**${tagPart}`
    );
    if (item.description.trim()) {
      const indented = item.description
        .trim()
        .split("\n")
        .map((l) => `   ${l}`)
        .join("\n");
      lines.push(indented);
    }
  });

  lines.push("");
  lines.push("请先核对相关实现与影响范围，再按上述优先级逐项推进并验证。");

  return lines.join("\n");
}

export function resolvePrimaryInitDocName(
  ai: ProjectView["health"]["aiInit"]
): "AGENTS.md" | "CLAUDE.md" | "GEMINI.md" {
  if (ai.hasAgentsMd) return "AGENTS.md";
  if (ai.hasClaudeMd) return "CLAUDE.md";
  if (ai.hasGeminiMd) return "GEMINI.md";
  return "AGENTS.md";
}

export function buildInitCreatePrompt(project: ProjectView): string {
  const name = projectTitle(project);
  const lines: string[] = [
    `请为本项目（${name}）初始化面向所有 AI 引擎通用的项目上下文文档 \`AGENTS.md\`：`,
    "",
    "1. 先扫描当前仓库目录结构、核心技术栈、包管理/构建/测试/运行命令与现有配置约定；",
    "2. 在项目根目录生成精炼、高信息密度的 `AGENTS.md`（包含：项目定位、目录与模块地图、常用构建/检查/测试命令、开发规范与安全红线）；",
    "3. 在项目根目录同时创建/维护薄指针文件 `CLAUDE.md`，内容仅需一行 `@AGENTS.md`（使 Claude Code 与 Codex / Antigravity / T3 共用同一份事实来源，避免双份文档漂移）；",
    "4. 完成后简要总结生成的章节（不要自动 git commit，由我确认）。",
  ];
  return lines.join("\n");
}

export function buildInitRefreshPrompt(project: ProjectView): string {
  const name = projectTitle(project);
  const ai = project.health.aiInit;
  const docName = resolvePrimaryInitDocName(ai);
  const lines: string[] = [];

  lines.push(`请对本项目（${name}）的 \`${docName}\` 进行一次**增量刷新**（不要从零覆盖重写）：`);
  lines.push("");
  if (ai.initBaseCommit) {
    lines.push(
      `1. 先执行 \`git log ${ai.initBaseCommit}..HEAD --oneline\` 和 \`git diff ${ai.initBaseCommit}..HEAD --stat\`，了解自上次同步（\`${ai.initBaseCommit}\`）以来的主要变更；`
    );
  } else {
    lines.push(
      "1. 先检查项目最新目录结构、核心配置清单与最近 Git 提交历史；"
    );
  }
  if (ai.staleReason) {
    lines.push(`   - 当前滞后摘要：${ai.staleReason}`);
  }
  lines.push(
    `2. 对照现有 \`${docName}\`，只增量更新已经过时的目录结构、构建/测试命令、关键模块入口与架构约定；`
  );
  lines.push(
    `3. **严禁删除或改写我手写的规则、偏好、发布规范与安全红线**，保留原有章节结构；`
  );
  if (ai.hasAgentsMd && ai.hasClaudeMd && !ai.claudeMdPointsToAgents) {
    lines.push(
      "4. 当前仓库同时存在 `AGENTS.md` 与非指针版 `CLAUDE.md`：请以 `AGENTS.md` 作为单一事实来源，如无特殊差异可建议将 `CLAUDE.md` 简化为 `@AGENTS.md`；"
    );
    lines.push(
      "5. 改完后简明列出具体更新了哪些条目（不要自动 git commit，由我确认）。"
    );
  } else {
    lines.push(
      "4. 改完后简明列出具体更新了哪些条目（不要自动 git commit，由我确认）。"
    );
  }

  return lines.join("\n");
}

export type HealthFilter =
  | "missing_init"
  | "init_stale"
  | "missing_bg_isolation"
  | "missing_codegraph"
  | "stale_codegraph"
  | "missing_git"
  | "dirty_git"
  | "missing_github"
  | "unpushed_commits"
  | "needs_review"
  | "missing_path";

export function matchesHealthFilter(
  p: ProjectView,
  filter: HealthFilter
): boolean {
  // General projects opt out of Git / CodeGraph / delivery checks, but AI
  // initialization and a missing path are still meaningful for them.
  if (p.projectKind === "general") {
    if (
      filter !== "missing_path" &&
      filter !== "missing_init" &&
      filter !== "missing_bg_isolation"
    ) {
      return false;
    }
  }
  switch (filter) {
    case "missing_init":
      return !p.isMissing && !p.health.aiInit.initialized;
    case "init_stale":
      return !p.isMissing && Boolean(p.health.aiInit.stale);
    case "missing_bg_isolation":
      return !p.isMissing && !p.health.aiInit.bgIsolationNone;
    case "missing_codegraph":
      return !p.isMissing && !p.health.codegraph.exists;
    case "stale_codegraph":
      return !p.isMissing && p.health.codegraph.state === "stale";
    case "missing_git":
      return !p.isMissing && !p.health.git.initialized;
    case "dirty_git":
      return !p.isMissing && p.health.git.state === "dirty";
    case "missing_github":
      return (
        p.delivery.alertsActive &&
        !p.skipGithubCheck &&
        (p.delivery.githubState === "no_remote" ||
          p.delivery.githubState === "no_git")
      );
    case "unpushed_commits":
      return (
        p.delivery.alertsActive &&
        !p.skipGithubCheck &&
        p.delivery.githubState === "ahead"
      );
    case "needs_review":
      return (
        p.delivery.alertsActive &&
        !p.skipReviewCheck &&
        p.delivery.needsReview
      );
    case "missing_path":
      return p.isMissing;
  }
}

export function formatRelativeTime(isoOrUnix: string | number | null): string {
  if (isoOrUnix === null || isoOrUnix === undefined) return "—";
  const ms =
    typeof isoOrUnix === "number"
      ? isoOrUnix * 1000
      : Date.parse(isoOrUnix);
  if (Number.isNaN(ms)) return "—";
  const diffSec = Math.floor((Date.now() - ms) / 1000);
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay} 天前`;
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate()
  ).padStart(2, "0")}`;
}

export function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

export function formatLag(seconds: number | null): string {
  if (seconds === null || seconds <= 0) return "已同步";
  if (seconds < 60) return `滞后 ${seconds} 秒`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `滞后 ${mins} 分钟`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `滞后 ${hrs} 小时`;
  return `滞后 ${Math.floor(hrs / 24)} 天`;
}

export function bumpSemver(
  raw: string | null | undefined,
  part: "patch" | "minor" | "major"
): string {
  const clean = (raw ?? "").trim().replace(/^v/i, "").split(/[-+]/)[0];
  const m = clean.match(/^(\d+)\.(\d+)\.(\d+)$/);
  const major = m ? Number(m[1]) : 0;
  const minor = m ? Number(m[2]) : 1;
  const patch = m ? Number(m[3]) : 0;
  if (!m) {
    return part === "major" ? "1.0.0" : part === "minor" ? "0.2.0" : "0.1.0";
  }
  if (part === "major") return `${major + 1}.0.0`;
  if (part === "minor") return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}
