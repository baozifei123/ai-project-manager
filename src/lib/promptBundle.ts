import { api } from "../api";
import {
  KIND_META,
  PRIORITY_META,
  projectTitle,
  type ChangeItem,
  type ProgressEntry,
  type ProjectView,
} from "../types";

export const PROMPT_CONTEXT_PREF_KEY = "ai-pm-prompt-include-context-v1";
const MAX_PROGRESS_ITEMS = 2;
const MAX_PROGRESS_CHARS = 260;
const MAX_DIRTY_FILES = 15;

export interface PromptBundleContextOptions {
  recentProgress?: Pick<ProgressEntry, "content" | "createdAt">[];
  dirtyFiles?: { status: string; path: string }[];
  includeContext?: boolean;
}

export function readIncludePromptContextPref(): boolean {
  try {
    const v = window.localStorage.getItem(PROMPT_CONTEXT_PREF_KEY);
    if (v === "0") return false;
    if (v === "1") return true;
  } catch {}
  return true;
}

export function writeIncludePromptContextPref(enabled: boolean): void {
  try {
    window.localStorage.setItem(PROMPT_CONTEXT_PREF_KEY, enabled ? "1" : "0");
  } catch {}
}

function truncatePromptText(raw: string, maxChars: number): string {
  const compact = raw.replace(/\r?\n+/g, " / ").replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars).trimEnd()}…`;
}

export function buildPromptBundle(
  project: ProjectView,
  items: ChangeItem[],
  options?: PromptBundleContextOptions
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

  const includeContext = options?.includeContext !== false;
  if (includeContext) {
    const progressSlice = (options?.recentProgress ?? [])
      .filter((p) => p.content.trim().length > 0)
      .slice(0, MAX_PROGRESS_ITEMS);
    const dirtyAll = options?.dirtyFiles ?? [];
    const dirtySlice = dirtyAll.slice(0, MAX_DIRTY_FILES);

    if (progressSlice.length > 0 || dirtySlice.length > 0) {
      lines.push("");
      lines.push("## 近期上下文与现场");
      if (progressSlice.length > 0) {
        lines.push("");
        lines.push("### 最近进展");
        for (const entry of progressSlice) {
          const ts = entry.createdAt ? entry.createdAt.slice(0, 16).replace("T", " ") : "";
          const prefix = ts ? `[${ts}] ` : "";
          lines.push(`- ${prefix}${truncatePromptText(entry.content, MAX_PROGRESS_CHARS)}`);
        }
      }
      if (dirtySlice.length > 0) {
        lines.push("");
        lines.push(`### 工作区未提交改动（共 ${dirtyAll.length} 处，请避免误覆盖）`);
        for (const f of dirtySlice) {
          lines.push(`- \`[${f.status.trim() || "M"}]\` \`${f.path}\``);
        }
        if (dirtyAll.length > MAX_DIRTY_FILES) {
          lines.push(`- …其余 ${dirtyAll.length - MAX_DIRTY_FILES} 处未提交改动`);
        }
      }
    }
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

export async function buildEnrichedPromptBundle(
  project: ProjectView,
  items: ChangeItem[],
  opts?: {
    includeContext?: boolean;
    prefetchedProgress?: ProgressEntry[];
  }
): Promise<string> {
  const includeContext = opts?.includeContext ?? readIncludePromptContextPref();
  if (!includeContext) {
    return buildPromptBundle(project, items, { includeContext: false });
  }

  const needGit = Boolean(
    !project.isMissing &&
      project.health.git.initialized &&
      project.health.git.state === "dirty"
  );
  const [detailRes, gitRes] = await Promise.all([
    opts?.prefetchedProgress
      ? Promise.resolve(null)
      : api.getProjectDetail(project.id).catch(() => null),
    needGit ? api.getGitWorkflow(project.id).catch(() => null) : Promise.resolve(null),
  ]);

  const recentProgress = opts?.prefetchedProgress ?? detailRes?.progressEntries ?? [];
  const dirtyFiles = (gitRes?.changedFiles ?? []).map((f) => ({
    status: f.statusLabel || f.worktreeStatus || f.indexStatus || "M",
    path: f.path,
  }));

  return buildPromptBundle(project, items, {
    recentProgress,
    dirtyFiles,
    includeContext: true,
  });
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
    `请为本项目（${name}）初始化面向所有 AI 引擎通用的**极简根宪章** \`AGENTS.md\`（避免写成长篇说明书束缚后续开发）：`,
    "",
    "1. 先扫描当前仓库核心技术栈、实测可用的构建/检查/测试命令，以及真正容易踩雷的安全/数据/架构底线（若已有 `.codegraph/` 优先使用 `codegraph_explore`）；",
    "2. 在项目根目录生成精炼、低禁令密度的 `AGENTS.md`（目标 **25~45 行**）：",
    "   - 顶部写明「**演进优先原则**」（明确本文件仅作入口名片与防踩坑指引，不是开发禁令；用户提出重构或新能力时直接推进）；",
    "   - 只写 4 样：① 一句话定位 ② 实测验证命令 ③ 测试不易兜底的 2~4 条核心底线 ④ 权威文档与按需参考入口；",
    "   - 避免写死易过期的版本号、测试/功能计数或大段源码文件清单；若确有复杂双代/底层暗坑，下沉到 `docs/AGENT_REFERENCE.md` 并在根目录留一行按需指针；",
    "3. 在项目根目录同时创建/维护薄指针文件 `CLAUDE.md`，内容仅保留 `@AGENTS.md` 指针（使 Claude Code 与 Codex / Antigravity / T3 共用单一事实源，避免双份文档漂移）；",
    "4. 完成后简要总结生成的章节与行数（不要自动 git commit，由我确认）。",
  ];
  return lines.join("\n");
}

export function buildInitRefreshPrompt(project: ProjectView): string {
  const name = projectTitle(project);
  const ai = project.health.aiInit;
  const docName = resolvePrimaryInitDocName(ai);
  const lines: string[] = [];

  lines.push(
    `请按「**错题本增量模式**」对本项目（${name}）的 \`${docName}\` 做一次轻量同步（不要从零覆盖重写，也不要把它扩写成冗长说明书）：`
  );
  lines.push("");
  if (ai.initBaseCommit) {
    lines.push(
      `1. 先执行 \`git log ${ai.initBaseCommit}..HEAD --oneline\` 和 \`git diff ${ai.initBaseCommit}..HEAD --stat\`，了解自上次同步（\`${ai.initBaseCommit}\`）以来的主要变更；`
    );
  } else {
    lines.push(
      "1. 先检查项目最新配置清单与最近 Git 提交历史，识别失效命令或新增的隐性陷阱；"
    );
  }
  if (ai.staleReason) {
    lines.push(`   - 当前滞后摘要：${ai.staleReason}`);
  }
  lines.push(
    `2. 对照现有 \`${docName}\`，仅增量修正已失效的构建/测试命令、变更的核心底线与新踩过的反直觉陷阱（不补写易过期版本号、测试计数或代码文件清单；超长实现细节可下沉至 \`docs/AGENT_REFERENCE.md\`）；`
  );
  lines.push(
    `3. **严禁删除或改写我手写的规则、偏好、发布规范与安全红线**，保持根目录精简与「演进优先原则」；`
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
