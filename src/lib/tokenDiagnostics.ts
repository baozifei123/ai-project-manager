import { formatTokenCount } from "./tokenHeatmap";
import {
  classifyT3ContextStatus,
  formatContextTokensCompact,
  resolveT3ContextThresholds,
  type T3ContextStatus,
} from "./t3codeUtils";
import { normalizeWinPathKey } from "./stealthUtils";
import {
  projectTitle,
  type AppSettings,
  type CodexSessionEntry,
  type PeriodReport,
  type ProjectView,
  type T3Overview,
  type TokenSessionRank,
} from "../types";

export interface CrossEngineSessionRow {
  id: string;
  engine: "claude" | "codex" | "t3";
  title: string;
  projectId: string | null;
  projectName: string;
  projectPath: string | null;
  /** Cumulative tokens for Claude/Codex, or current context window size for T3 */
  metricTokens: number;
  isContextWindowOnly: boolean;
  billedTokens: number | null;
  cacheHitRate: number | null;
  messages: number;
  lastActiveTs: number;
  sessionId?: string;
  t3ThreadId?: string;
  contextStatus?: T3ContextStatus | null;
}

export interface ProjectRoiRow {
  projectId: string;
  projectName: string;
  tokenTotal: number;
  tokenBilled: number;
  tokenMessages: number;
  completedChanges: number;
  commitCount: number;
  progressCount: number;
  outputScore: number;
  tokensPerOutput: number | null;
  avgCacheHitRate: number | null;
  verdict: "efficient" | "balanced" | "high_burn_low_output" | "exploration";
}

export type DiagnosticSeverity = "high" | "medium" | "info";

export interface DiagnosticAction {
  label: string;
  kind:
    | "inspect_project"
    | "open_project_ai"
    | "open_project_docs"
    | "open_sessions_radar"
    | "focus_t3_thread";
  projectId?: string;
  t3ThreadId?: string;
}

export interface TokenDiagnosticAdvice {
  id: string;
  severity: DiagnosticSeverity;
  category: "cache" | "session_bloat" | "roi" | "concentration" | "context_hygiene";
  title: string;
  detail: string;
  metricBadge: string;
  action?: DiagnosticAction;
}

export interface InsightsDateRange {
  /** "all" means all-time up to endDate; otherwise YYYY-MM-DD */
  startDate: string;
  /** YYYY-MM-DD */
  endDate: string;
  label: string;
  isPinnedDay?: boolean;
  preset?: "today" | "7d" | "14d" | "30d" | "all" | "custom";
}

export function localDateBoundsToUnixSec(
  startDate?: string | null,
  endDate?: string | null
): { minSec: number; maxSec: number } {
  const parseLocal = (iso: string, endOfDay: boolean): number | null => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
    if (!m) return null;
    const d = endOfDay
      ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999)
      : new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
    return Math.floor(d.getTime() / 1000);
  };
  const isAll = startDate?.trim().toLowerCase() === "all";
  const minSec = isAll
    ? 0
    : startDate
    ? (parseLocal(startDate, false) ?? 0)
    : 0;
  const maxSec = endDate
    ? (parseLocal(endDate, true) ?? Number.MAX_SAFE_INTEGER)
    : Number.MAX_SAFE_INTEGER;
  return { minSec, maxSec };
}

export function buildCrossEngineTopSessions(params: {
  claudeSessions: TokenSessionRank[];
  codexSessions: CodexSessionEntry[];
  t3Overview: T3Overview | null;
  projects: ProjectView[];
  settings?: AppSettings | null;
  days?: number;
  startDate?: string | null;
  endDate?: string | null;
  nowSec?: number;
}): CrossEngineSessionRow[] {
  const {
    claudeSessions,
    codexSessions,
    t3Overview,
    projects,
    settings,
    days = 14,
    startDate,
    endDate,
    nowSec = Math.floor(Date.now() / 1000),
  } = params;

  const hasExplicitRange = Boolean(startDate || endDate);
  const { minSec, maxSec } = hasExplicitRange
    ? localDateBoundsToUnixSec(startDate, endDate)
    : { minSec: nowSec - days * 86_400, maxSec: Number.MAX_SAFE_INTEGER };
  const ctxCfg = resolveT3ContextThresholds(settings ?? undefined);

  const projectByPath = new Map<string, ProjectView>();
  for (const p of projects) {
    projectByPath.set(normalizeWinPathKey(p.path), p);
  }
  const projectEntriesDesc = [...projectByPath.entries()].sort(
    (a, b) => b[0].length - a[0].length
  );
  const matchProject = (cwd?: string | null): ProjectView | null => {
    if (!cwd) return null;
    const key = normalizeWinPathKey(cwd);
    const exact = projectByPath.get(key);
    if (exact) return exact;
    for (const [pk, pv] of projectEntriesDesc) {
      if (key.startsWith(pk + "/")) return pv;
    }
    const wtMarker = "/.t3/worktrees/";
    const wtIdx = key.indexOf(wtMarker);
    if (wtIdx >= 0) {
      const wtFolder = key
        .slice(wtIdx + wtMarker.length)
        .split("/")[0]
        ?.trim()
        .toLowerCase();
      if (wtFolder) {
        const matches = projects.filter(
          (p) => p.folderName.toLowerCase() === wtFolder
        );
        if (matches.length === 1) return matches[0];
      }
    }
    return null;
  };

  const rows: CrossEngineSessionRow[] = [];

  for (const c of claudeSessions) {
    rows.push({
      id: `claude:${c.sessionId}`,
      engine: "claude",
      title: c.title,
      projectId: c.projectId,
      projectName: c.projectName,
      projectPath: c.projectPath,
      metricTokens: c.totalTokens,
      isContextWindowOnly: false,
      billedTokens: c.billedTokens,
      cacheHitRate: c.cacheHitRate,
      messages: c.messages,
      lastActiveTs: c.lastActiveTs,
      sessionId: c.sessionId,
    });
  }

  for (const cx of codexSessions) {
    const ts = cx.updatedTs ?? 0;
    if (cx.tokensUsed <= 0) continue;
    if (hasExplicitRange ? ts <= 0 || ts < minSec || ts > maxSec : ts > 0 && (ts < minSec || ts > maxSec)) {
      continue;
    }
    const mp = matchProject(cx.cwd);
    rows.push({
      id: `codex:${cx.id}`,
      engine: "codex",
      title: cx.name || `Codex ${cx.id.slice(0, 8)}`,
      projectId: mp?.id ?? null,
      projectName: mp ? projectTitle(mp) : "未归属",
      projectPath: mp?.path ?? cx.cwd,
      metricTokens: cx.tokensUsed,
      isContextWindowOnly: false,
      billedTokens: cx.tokensUsed,
      cacheHitRate: null,
      messages: 0,
      lastActiveTs: ts,
      sessionId: cx.id,
    });
  }

  for (const th of t3Overview?.threads ?? []) {
    const used = th.contextUsedTokens ?? 0;
    if (used <= 0 || th.isArchived) continue;
    const ts = Number.isFinite(Date.parse(th.updatedAt))
      ? Math.floor(Date.parse(th.updatedAt) / 1000)
      : 0;
    if (hasExplicitRange && (ts <= 0 || ts < minSec || ts > maxSec)) continue;
    const mp = matchProject(th.workspaceRoot);
    const ctxStatus = classifyT3ContextStatus(
      {
        provider: th.provider,
        contextUsedTokens: used,
        idleDays: th.idleDays,
        isArchived: th.isArchived,
        isSettled: th.isSettled,
      },
      ctxCfg
    );
    rows.push({
      id: `t3:${th.threadId}`,
      engine: "t3",
      title: th.title || "T3 线程",
      projectId: mp?.id ?? null,
      projectName: mp ? projectTitle(mp) : th.projectTitle || "未归属",
      projectPath: mp?.path ?? th.workspaceRoot,
      metricTokens: used,
      isContextWindowOnly: true,
      billedTokens: null,
      cacheHitRate: null,
      messages: th.itemCount,
      lastActiveTs: ts,
      t3ThreadId: th.threadId,
      contextStatus: ctxStatus,
    });
  }

  rows.sort((a, b) => b.metricTokens - a.metricTokens);
  return rows;
}

export function buildProjectRoiRows(
  report: PeriodReport | null,
  claudeSessions: TokenSessionRank[]
): ProjectRoiRow[] {
  if (!report && claudeSessions.length === 0) return [];

  const cacheByProject = new Map<string, { read: number; denom: number }>();
  const claudeTotalsByProject = new Map<
    string,
    { projectName: string; total: number; billed: number; messages: number }
  >();
  for (const s of claudeSessions) {
    if (!s.projectId) continue;
    const cur = cacheByProject.get(s.projectId) ?? { read: 0, denom: 0 };
    cur.read += s.cacheReadTokens;
    cur.denom += s.inputTokens + s.cacheCreationTokens + s.cacheReadTokens;
    cacheByProject.set(s.projectId, cur);

    const agg = claudeTotalsByProject.get(s.projectId) ?? {
      projectName: s.projectName,
      total: 0,
      billed: 0,
      messages: 0,
    };
    agg.total += s.totalTokens;
    agg.billed += s.billedTokens;
    agg.messages += s.messages;
    claudeTotalsByProject.set(s.projectId, agg);
  }

  const seenIds = new Set<string>();
  const rows: ProjectRoiRow[] = (report?.projects ?? []).map((p): ProjectRoiRow => {
    seenIds.add(p.projectId);
    const tokenTotal =
      (p.tokenTotal ?? 0) + (p.codexTokens ?? 0) + (p.agyTokens ?? 0);
    const tokenBilled = p.tokenBilled ?? 0;
    const tokenMessages = p.tokenMessages ?? 0;
    const completedChanges = p.completedChanges.length;
    const commitCount = p.commitCount;
    const progressCount = p.progressEntries.length;
    const outputScore = completedChanges * 2 + commitCount + progressCount;
    const tokensPerOutput =
      outputScore > 0 && tokenTotal > 0 ? Math.round(tokenTotal / outputScore) : null;
    const cacheStat = cacheByProject.get(p.projectId);
    const avgCacheHitRate =
      cacheStat && cacheStat.denom > 0 ? cacheStat.read / cacheStat.denom : null;

    let verdict: ProjectRoiRow["verdict"] = "balanced";
    if (tokenTotal >= 2_000_000 && completedChanges === 0 && commitCount === 0) {
      verdict = "high_burn_low_output";
    } else if (tokenTotal === 0) {
      verdict = "exploration";
    } else if (outputScore >= 4 && tokensPerOutput !== null && tokensPerOutput <= 1_500_000) {
      verdict = "efficient";
    } else if (outputScore === 0) {
      verdict = "exploration";
    }

    return {
      projectId: p.projectId,
      projectName: p.projectName,
      tokenTotal,
      tokenBilled,
      tokenMessages,
      completedChanges,
      commitCount,
      progressCount,
      outputScore,
      tokensPerOutput,
      avgCacheHitRate,
      verdict,
    };
  });

  // Include projects that burned tokens in the selected window even with 0 commits/changes/progress
  for (const [projectId, agg] of claudeTotalsByProject.entries()) {
    if (seenIds.has(projectId) || agg.total <= 0) continue;
    const cacheStat = cacheByProject.get(projectId);
    const avgCacheHitRate =
      cacheStat && cacheStat.denom > 0 ? cacheStat.read / cacheStat.denom : null;
    rows.push({
      projectId,
      projectName: agg.projectName,
      tokenTotal: agg.total,
      tokenBilled: agg.billed,
      tokenMessages: agg.messages,
      completedChanges: 0,
      commitCount: 0,
      progressCount: 0,
      outputScore: 0,
      tokensPerOutput: null,
      avgCacheHitRate,
      verdict: agg.total >= 2_000_000 ? "high_burn_low_output" : "exploration",
    });
  }

  return rows
    .filter((r) => r.tokenTotal > 0 || r.outputScore > 0)
    .sort((a, b) => b.tokenTotal - a.tokenTotal || b.outputScore - a.outputScore);
}

export function generateTokenDiagnostics(params: {
  report: PeriodReport | null;
  claudeSessions: TokenSessionRank[];
  crossSessions: CrossEngineSessionRow[];
  roiRows: ProjectRoiRow[];
  projects: ProjectView[];
  rangeLabel?: string;
}): TokenDiagnosticAdvice[] {
  const { report, claudeSessions, crossSessions, roiRows, projects } = params;
  const advices: TokenDiagnosticAdvice[] = [];
  const projectById = new Map(projects.map((p) => [p.id, p]));

  // 1. T3 active critical or zombie bloated threads
  const t3Critical = crossSessions.filter(
    (s) => s.engine === "t3" && s.contextStatus === "active_critical"
  );
  const t3Zombies = crossSessions.filter(
    (s) => s.engine === "t3" && s.contextStatus === "zombie_bloated"
  );
  if (t3Critical.length > 0) {
    const top = t3Critical[0];
    advices.push({
      id: "t3-critical",
      severity: "high",
      category: "session_bloat",
      title: `${t3Critical.length} 条 T3 活跃线程上下文已破红线`,
      detail: `最重线程「${top.title}」（${top.projectName}）当前窗口已达 ${formatContextTokensCompact(
        top.metricTokens
      )}，继续追问每轮都在重复计费。建议立刻执行 /compact 或开新线程交接。`,
      metricBadge: formatContextTokensCompact(top.metricTokens),
      action: top.t3ThreadId
        ? {
            label: "直跳该线程",
            kind: "focus_t3_thread",
            t3ThreadId: top.t3ThreadId,
          }
        : { label: "打开脉冲雷达", kind: "open_sessions_radar" },
    });
  }
  if (t3Zombies.length > 0) {
    advices.push({
      id: "t3-zombies",
      severity: "medium",
      category: "session_bloat",
      title: `${t3Zombies.length} 条高水位 T3 僵尸线程可零成本清理`,
      detail: `这些线程已闲置多日且上下文偏大，到「会话」页筛选 T3，检查上下文后归档空闲会话，可避免误续聊造成突发高消耗。`,
      metricBadge: `${t3Zombies.length} 条僵尸`,
      action: { label: "去一键清理", kind: "open_sessions_radar" },
    });
  }

  // 2. Low cache hit rate heavy Claude sessions
  const lowCacheSessions = claudeSessions.filter(
    (s) => s.totalTokens >= 1_000_000 && s.cacheHitRate < 0.65 && s.messages >= 6
  );
  if (lowCacheSessions.length > 0) {
    const worst = lowCacheSessions[0];
    const pct = (worst.cacheHitRate * 100).toFixed(0);
    advices.push({
      id: "low-cache-hit",
      severity: "high",
      category: "cache",
      title: `缓存命中率偏低：「${worst.projectName}」存在高重建开销`,
      detail: `会话「${worst.title}」消耗 ${formatTokenCount(
        worst.totalTokens
      )}，但缓存读命中仅 ${pct}%（通常源于频繁切换模型、超过 5 分钟缓存 TTL 间歇追问，或系统提示/MCP 频繁变动）。建议同类任务集中推进、固定模型并减少无用常驻 MCP。`,
      metricBadge: `命中率 ${pct}%`,
      action: worst.projectId
        ? {
            label: "检查项目 AI 配置",
            kind: "open_project_ai",
            projectId: worst.projectId,
          }
        : undefined,
    });
  }

  // 3. Long / runaway Claude sessions
  const bloatedClaude = claudeSessions.filter(
    (s) => s.totalTokens >= 8_000_000 || s.messages >= 65
  );
  if (bloatedClaude.length > 0) {
    const top = bloatedClaude[0];
    advices.push({
      id: "claude-bloated-session",
      severity: "medium",
      category: "session_bloat",
      title: `检测到超长高耗会话：「${top.title}」`,
      detail: `单会话累计 ${formatTokenCount(top.totalTokens)}（${
        top.messages
      } 轮，所属 ${top.projectName}）。长对话后期每发一句都会把历史全量重算一遍，建议阶段性「记进展」后另起干净会话。`,
      metricBadge: `${formatTokenCount(top.totalTokens)} · ${top.messages}轮`,
      action: top.projectId
        ? {
            label: "打开项目速览",
            kind: "inspect_project",
            projectId: top.projectId,
          }
        : undefined,
    });
  }

  // 4. High burn, low output ROI alert
  const lowRoi = roiRows.filter((r) => r.verdict === "high_burn_low_output");
  if (lowRoi.length > 0) {
    const top = lowRoi[0];
    advices.push({
      id: "high-burn-low-roi",
      severity: "high",
      category: "roi",
      title: `高消耗低收敛：「${top.projectName}」尚未落地产出`,
      detail: `${params.rangeLabel ?? `近 ${report?.days ?? 14} 天`}已消耗 ${formatTokenCount(
        top.tokenTotal
      )}${top.tokenMessages > 0 ? `（${top.tokenMessages} 轮）` : ""}，但同期 Git 提交 0 次、完成待改 0 项。建议先切 Plan 模式收口边界，或将大任务拆成 2~3 条小待改逐个闭环。`,
      metricBadge: `${formatTokenCount(top.tokenTotal)} / 0 提交`,
      action: {
        label: "打开项目拆任务",
        kind: "inspect_project",
        projectId: top.projectId,
      },
    });
  }

  // 5. Top-2 session concentration insight (use total Claude tokens from report when larger than top-25 cap)
  const totalClaudeTop = claudeSessions.reduce((acc, s) => acc + s.totalTokens, 0);
  const totalClaude = Math.max(totalClaudeTop, report?.totalTokens ?? 0);
  if (claudeSessions.length >= 4 && totalClaude >= 3_000_000) {
    const top2 = claudeSessions[0].totalTokens + claudeSessions[1].totalTokens;
    const share = top2 / totalClaude;
    if (share >= 0.48) {
      advices.push({
        id: "session-concentration",
        severity: "info",
        category: "concentration",
        title: `消耗高度集中：Top 2 会话占用了 ${(share * 100).toFixed(0)}% 总额度`,
        detail: `「${claudeSessions[0].title}」与「${claudeSessions[1].title}」合计消耗 ${formatTokenCount(
          top2
        )}。优化这类核心长会话的上下文裁剪，比普遍限制小任务省流效果高得多。`,
        metricBadge: `占比 ${(share * 100).toFixed(0)}%`,
      });
    }
  }

  // 6. Active high-burn project missing/stale CodeGraph or AGENTS.md
  for (const row of roiRows.slice(0, 5)) {
    if (row.tokenTotal < 1_500_000) continue;
    const proj = projectById.get(row.projectId);
    if (!proj) continue;
    const missingCg = proj.health.codegraph.state !== "indexed";
    const staleInit = Boolean(proj.health.aiInit.stale || !proj.health.aiInit.initialized);
    if (missingCg || staleInit) {
      advices.push({
        id: `hygiene-${proj.id}`,
        severity: "medium",
        category: "context_hygiene",
        title: `高频项目「${row.projectName}」缺少最新代码导航底座`,
        detail: `该项目近周期消耗 ${formatTokenCount(row.tokenTotal)}，但 ${
          missingCg ? "CodeGraph 未索引或滞后" : ""
        }${missingCg && staleInit ? "且" : ""}${
          staleInit ? "AGENTS.md / CLAUDE.md 未初始化或已过期" : ""
        }。补齐索引与规则文件可大幅减少 Agent 盲目全仓 grep 烧掉的输入 Token。`,
        metricBadge: missingCg ? "CodeGraph 待建" : "AI Init 过期",
        action: {
          label: "去补齐文档/索引",
          kind: "open_project_docs",
          projectId: proj.id,
        },
      });
      break;
    }
  }

  if (advices.length === 0 && (claudeSessions.length > 0 || roiRows.length > 0)) {
    advices.push({
      id: "healthy-baseline",
      severity: "info",
      category: "roi",
      title: "当前 Token 使用结构健康",
      detail:
        "近期活跃项目缓存命中良好，未检测到明显的失控长会话或高烧零产出异常，保持当前工作节奏即可。",
      metricBadge: "健康",
    });
  }

  const sevRank: Record<DiagnosticSeverity, number> = {
    high: 0,
    medium: 1,
    info: 2,
  };
  advices.sort((a, b) => sevRank[a.severity] - sevRank[b.severity]);
  return advices;
}

export function formatDiagnosticsMarkdown(params: {
  days: number;
  rangeLabel?: string;
  advices: TokenDiagnosticAdvice[];
  topSessions: CrossEngineSessionRow[];
  roiRows: ProjectRoiRow[];
}): string {
  const { days, rangeLabel, advices, topSessions, roiRows } = params;
  const label = rangeLabel?.trim() || (days <= 0 ? "全部历史" : `近 ${days} 天`);
  const lines: string[] = [];
  lines.push(`## Token 效能诊断与省流建议（${label}）`);
  lines.push("");

  if (advices.length > 0) {
    lines.push("### 诊断与优化建议");
    for (const a of advices) {
      const icon = a.severity === "high" ? "🔴" : a.severity === "medium" ? "🟡" : "🟢";
      lines.push(`- ${icon} **${a.title}**（${a.metricBadge}）：${a.detail}`);
    }
    lines.push("");
  }

  const top5 = topSessions.slice(0, 5);
  if (top5.length > 0) {
    lines.push("### Top 5 高消耗会话");
    lines.push("| 引擎 | 会话 | 项目 | 消耗 / 水位 | 缓存命中 |");
    lines.push("| :--- | :--- | :--- | ---: | ---: |");
    for (const s of top5) {
      const val = s.isContextWindowOnly
        ? `${formatContextTokensCompact(s.metricTokens)} (窗口)`
        : formatTokenCount(s.metricTokens);
      const hit =
        s.cacheHitRate != null ? `${(s.cacheHitRate * 100).toFixed(0)}%` : "—";
      lines.push(
        `| ${s.engine.toUpperCase()} | ${s.title.replace(/\|/g, "/")} | ${s.projectName} | ${val} | ${hit} |`
      );
    }
    lines.push("");
  }

  const topRoi = roiRows.filter((r) => r.tokenTotal > 0).slice(0, 6);
  if (topRoi.length > 0) {
    lines.push("### 项目 Token 投入产出概览");
    lines.push("| 项目 | Token 总计 | 仅新增 | 提交 | 完成待改 | 状态 |");
    lines.push("| :--- | ---: | ---: | ---: | ---: | :--- |");
    const labelMap: Record<ProjectRoiRow["verdict"], string> = {
      efficient: "高产高效",
      balanced: "正常推进",
      high_burn_low_output: "高烧低收敛",
      exploration: "探索/无提交",
    };
    for (const r of topRoi) {
      lines.push(
        `| ${r.projectName} | ${formatTokenCount(r.tokenTotal)} | ${formatTokenCount(
          r.tokenBilled
        )} | ${r.commitCount} | ${r.completedChanges} | ${labelMap[r.verdict]} |`
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}
