import { formatTokenCount } from "./tokenHeatmap";
import type { PeriodReport, PeriodReportProjectItem } from "../types";

export type RetroMode = "workload" | "briefing" | "audit";

export interface RetroModeMeta {
  id: RetroMode;
  label: string;
  description: string;
}

export const RETRO_MODES: RetroModeMeta[] = [
  {
    id: "workload",
    label: "工作量复盘",
    description: "给自己看：新增项目、四维工作量明细（代码行数 + 四引擎会话 + 在途项目）与按日节奏",
  },
  {
    id: "briefing",
    label: "对外汇报",
    description: "给团队/领导看：按业务赛道归类，过滤副业/沙盒与琐碎 commit，突出交付成果",
  },
  {
    id: "audit",
    label: "精力审计",
    description: "深度自省：上下文切换密度、赛道算力配比、高烧未收敛与纯对话在途尾账",
  },
];

const NON_WORK_GROUP_PATTERN = /(游戏|副业|沙盒|测试|娱乐|个人实验)/i;

export function isNonBriefingMeta(meta: {
  projectName: string;
  groupName?: string | null;
}): boolean {
  const g = (meta.groupName ?? "").trim();
  const name = meta.projectName.trim();
  if (NON_WORK_GROUP_PATTERN.test(g)) return true;
  if (/^(ai测试区|测试区|sandbox|playground|code)$/i.test(name)) return true;
  return false;
}

export function isNonBriefingProject(p: PeriodReportProjectItem): boolean {
  return isNonBriefingMeta(p);
}

export function isNoisyBriefingCommit(subject: string): boolean {
  const idx = subject.indexOf(" ");
  const body = (idx >= 0 ? subject.slice(idx + 1) : subject).trim().toLowerCase();
  return (
    body.startsWith("chore:") ||
    body.startsWith("chore(") ||
    body.startsWith("style:") ||
    body.startsWith("style(") ||
    body.startsWith("wip") ||
    body.includes("sync cargo.lock") ||
    body.includes("bump version")
  );
}

export interface RetroTrackBreakdown {
  groupLabel: string;
  projectCount: number;
  commits: number;
  linesAdded: number;
  linesDeleted: number;
  sessions: number;
  tokens: number;
  completedChanges: number;
  workloadScore: number;
}

export function buildRetroTrackBreakdown(
  projects: PeriodReportProjectItem[]
): RetroTrackBreakdown[] {
  const map = new Map<string, RetroTrackBreakdown>();
  for (const p of projects) {
    const label = p.groupName?.trim() || "未分类";
    const cur = map.get(label) ?? {
      groupLabel: label,
      projectCount: 0,
      commits: 0,
      linesAdded: 0,
      linesDeleted: 0,
      sessions: 0,
      tokens: 0,
      completedChanges: 0,
      workloadScore: 0,
    };
    cur.projectCount += 1;
    cur.commits += p.commitCount;
    cur.linesAdded += p.linesAdded ?? 0;
    cur.linesDeleted += p.linesDeleted ?? 0;
    cur.sessions += p.totalSessions ?? 0;
    cur.tokens += (p.tokenTotal ?? 0) + (p.codexTokens ?? 0) + (p.agyTokens ?? 0);
    cur.completedChanges += p.completedChanges.length;
    cur.workloadScore += p.workloadScore ?? 0;
    map.set(label, cur);
  }
  return Array.from(map.values()).sort(
    (a, b) =>
      b.workloadScore - a.workloadScore ||
      b.tokens - a.tokens ||
      b.commits - a.commits
  );
}

export function formatRetroMarkdown(
  report: PeriodReport,
  mode: RetroMode,
  opts?: { excludeNonWork?: boolean }
): string {
  const excludeNonWork = Boolean(opts?.excludeNonWork);
  const items = excludeNonWork
    ? report.projects.filter((p) => !isNonBriefingProject(p))
    : report.projects;

  const headingRange =
    report.sinceDate === report.untilDate
      ? report.untilDate
      : `${report.sinceDate} ~ ${report.untilDate}，共 ${report.days} 天`;

  const lines: string[] = [];

  if (mode === "briefing") {
    lines.push(`# 阶段工作汇报（${headingRange}）`, "");
    const totalCommits = items.reduce((s, p) => s + p.commitCount, 0);
    const totalDone = items.reduce((s, p) => s + p.completedChanges.length, 0);
    const totalAdded = items.reduce((s, p) => s + (p.linesAdded ?? 0), 0);
    const totalDeleted = items.reduce((s, p) => s + (p.linesDeleted ?? 0), 0);
    const totalSessions = items.reduce((s, p) => s + (p.totalSessions ?? 0), 0);
    lines.push(
      `- 推进项目：**${items.length}** 个 · 交付提交：**${totalCommits}** 次（\`+${totalAdded}\` / \`-${totalDeleted}\` 行）· 完成需求：**${totalDone}** 项 · AI 协作：**${totalSessions}** 次`
    );
    if (excludeNonWork) {
      lines.push("- 口径：已自动过滤游戏副业与测试沙盒项目");
    }

    const newProjs = (report.newProjects ?? []).filter(
      (np) => !excludeNonWork || !isNonBriefingMeta(np)
    );
    if (newProjs.length > 0) {
      lines.push("", "## 本期新增项目");
      for (const np of newProjs) {
        lines.push(
          `- **${np.projectName}**（${np.groupName ?? "未分类"} · ${np.reason}）：${np.commitCount} 次提交 / +${np.linesAdded} 行 / ${np.totalSessions} 次会话`
        );
      }
    }

    const byGroup = new Map<string, PeriodReportProjectItem[]>();
    for (const p of items) {
      const g = p.groupName?.trim() || "未分类";
      const arr = byGroup.get(g) ?? [];
      arr.push(p);
      byGroup.set(g, arr);
    }
    for (const [g, groupItems] of byGroup.entries()) {
      lines.push("", `## ${g}（${groupItems.length} 个项目）`);
      for (const item of groupItems) {
        const meta: string[] = [];
        if (item.commitCount > 0) {
          meta.push(
            `${item.commitCount} 提交 (+${item.linesAdded ?? 0}/-${item.linesDeleted ?? 0})`
          );
        }
        if (item.completedChanges.length > 0) {
          meta.push(`完成 ${item.completedChanges.length} 项`);
        }
        if ((item.totalSessions ?? 0) > 0) {
          meta.push(`${item.totalSessions} 次协作`);
        }
        lines.push(
          `### ${item.projectName}${meta.length ? `（${meta.join(" · ")}）` : ""}`
        );
        for (const c of item.completedChanges) lines.push(`- [x] ${c}`);
        for (const e of item.progressEntries)
          lines.push(`- ${e.replace(/\r?\n/g, " ")}`);
        const cleanCommits = item.commitSubjects
          .filter((c) => !isNoisyBriefingCommit(c))
          .slice(0, 8);
        for (const c of cleanCommits) lines.push(`- \`${c}\``);
      }
    }
    return lines.join("\n");
  }

  if (mode === "audit") {
    lines.push(`# 精力与效率审计复盘（${headingRange}）`, "");
    const activeCount = excludeNonWork ? items.length : report.activeProjectCount;
    const totalClaude = excludeNonWork
      ? items.reduce((s, p) => s + (p.tokenTotal ?? 0), 0)
      : (report.totalTokens ?? 0);
    const totalCodex = excludeNonWork
      ? items.reduce((s, p) => s + (p.codexTokens ?? 0), 0)
      : (report.totalCodexTokens ?? 0);
    const totalAgy = excludeNonWork
      ? items.reduce((s, p) => s + (p.agyTokens ?? 0), 0)
      : (report.totalAgyTokens ?? 0);
    const combinedTokens = totalClaude + totalCodex + totalAgy;
    const totalSessions = excludeNonWork
      ? items.reduce((s, p) => s + (p.totalSessions ?? 0), 0)
      : (report.totalSessions ?? 0);
    const totalAdded = excludeNonWork
      ? items.reduce((s, p) => s + (p.linesAdded ?? 0), 0)
      : (report.totalLinesAdded ?? 0);
    const totalDeleted = excludeNonWork
      ? items.reduce((s, p) => s + (p.linesDeleted ?? 0), 0)
      : (report.totalLinesDeleted ?? 0);
    const filteredNew = (report.newProjects ?? []).filter(
      (np) => !excludeNonWork || !isNonBriefingMeta(np)
    );
    const archivedGroupByName = new Map(
      report.projects.map((p) => [p.projectName, p.groupName])
    );
    const filteredArchived = (report.archivedInPeriod ?? []).filter(
      (name) =>
        !excludeNonWork ||
        !isNonBriefingMeta({
          projectName: name,
          groupName: archivedGroupByName.get(name),
        })
    );
    const perDay =
      report.days > 0 ? (activeCount / report.days).toFixed(1) : String(activeCount);
    lines.push(
      `- 上下文切换密度：**${report.days} 天触达 ${activeCount} 个项目**（日均 ${perDay} 个）· 新增开坑 **${filteredNew.length}** 个 · 归档收口 **${filteredArchived.length}** 个`
    );
    lines.push(
      `- 四引擎与代码：总 Token **${formatTokenCount(combinedTokens)}**（Claude ${formatTokenCount(totalClaude)} + Codex ${formatTokenCount(totalCodex)} + AGY ${formatTokenCount(totalAgy)}）· 会话 **${totalSessions}** 次 · 代码 \`+${totalAdded}\` / \`-${totalDeleted}\` 行`
    );
    if (excludeNonWork) {
      lines.push("- 口径：已自动过滤游戏副业与测试沙盒项目");
    }

    const tracks = buildRetroTrackBreakdown(items);
    if (tracks.length > 0) {
      lines.push(
        "",
        "## 各赛道精力与算力分配",
        "| 赛道 | 活跃项目 | 算力 Token | 四引擎会话 | Git 提交 | 代码增删 |",
        "|---|---:|---:|---:|---:|---|"
      );
      for (const t of tracks) {
        lines.push(
          `| ${t.groupLabel} | ${t.projectCount} | ${formatTokenCount(t.tokens)} | ${t.sessions} | ${t.commits} | \`+${t.linesAdded}\` / \`-${t.linesDeleted}\` |`
        );
      }
    }

    const sessionOnly = items.filter((p) => p.sessionOnly);
    if (sessionOnly.length > 0) {
      lines.push("", `## 仅对话/未提交在途项目（${sessionOnly.length} 个）`);
      for (const p of sessionOnly.slice(0, 15)) {
        lines.push(
          `- **${p.projectName}**（${p.groupName ?? "未分类"}）：${p.totalSessions ?? 0} 次会话 · Token ${formatTokenCount((p.tokenTotal ?? 0) + (p.codexTokens ?? 0) + (p.agyTokens ?? 0))}`
        );
      }
    }
    return lines.join("\n");
  }

  // Default: workload mode (use backend markdown unless user filtered non-work groups)
  if (!excludeNonWork && report.markdown.trim().length > 0) {
    return report.markdown;
  }

  lines.push(`# AI 项目工作量复盘（${headingRange}）`, "");
  const combinedTokens = items.reduce(
    (s, p) => s + (p.tokenTotal ?? 0) + (p.codexTokens ?? 0) + (p.agyTokens ?? 0),
    0
  );
  const filteredNew = (report.newProjects ?? []).filter((np) => !isNonBriefingMeta(np));
  const archivedGroupByName = new Map(
    report.projects.map((p) => [p.projectName, p.groupName])
  );
  const filteredArchived = (report.archivedInPeriod ?? []).filter(
    (name) =>
      !isNonBriefingMeta({
        projectName: name,
        groupName: archivedGroupByName.get(name),
      })
  );
  lines.push(
    `- 活跃项目：**${items.length}** 个 · Git 提交：**${items.reduce((s, p) => s + p.commitCount, 0)}** 次（\`+${items.reduce((s, p) => s + (p.linesAdded ?? 0), 0)}\` / \`-${items.reduce((s, p) => s + (p.linesDeleted ?? 0), 0)}\` 行）· 四引擎会话：**${items.reduce((s, p) => s + (p.totalSessions ?? 0), 0)}** 次 · Token：**${formatTokenCount(combinedTokens)}**`
  );
  lines.push("- 口径：已自动过滤游戏副业与测试沙盒项目");
  if (filteredNew.length > 0) {
    lines.push("", "## 本期新增项目");
    for (const np of filteredNew) {
      lines.push(
        `- **${np.projectName}**（${np.groupName ?? "未分类"} · ${np.reason}）：${np.commitCount} 次提交 / +${np.linesAdded} 行 / ${np.totalSessions} 次会话`
      );
    }
  }
  if (filteredArchived.length > 0) {
    lines.push("", "## 本期归档项目");
    for (const name of filteredArchived) {
      lines.push(`- **${name}**`);
    }
  }
  lines.push("");
  for (const item of items) {
    lines.push(`### ${item.projectName}（${item.groupName ?? "未分类"}）`);
    lines.push(
      `> 工作量 **${item.workloadScore ?? 0}** · ${item.commitCount} 提交 (\`+${item.linesAdded ?? 0}\` / \`-${item.linesDeleted ?? 0}\`) · ${item.totalSessions ?? 0} 会话 · Token ${formatTokenCount((item.tokenTotal ?? 0) + (item.codexTokens ?? 0) + (item.agyTokens ?? 0))}`
    );
    for (const c of item.completedChanges) lines.push(`- [x] ${c}`);
    for (const e of item.progressEntries)
      lines.push(`- 📝 ${e.replace(/\r?\n/g, " ")}`);
    for (const c of item.commitSubjects.slice(0, 10)) lines.push(`- \`${c}\``);
    lines.push("");
  }
  return lines.join("\n");
}
