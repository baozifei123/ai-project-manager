import { normalizeWinPathKey } from "./stealthUtils";
import {
  projectTitle,
  type AgentStealthOverview,
  type AiEngine,
  type CodexSessionEntry,
  type ProjectView,
  type T3Overview,
} from "../types";

export type RadarSessionStatus =
  | "running"
  | "blocked"
  | "live"
  | "idle"
  | "hidden"
  | "archived";

export interface UnifiedRadarSession {
  id: string;
  rawId: string;
  engine: AiEngine;
  title: string;
  preview: string;
  projectPath: string | null;
  projectName: string | null;
  projectId: string | null;
  status: RadarSessionStatus;
  updatedTs: number;
  isPinned: boolean;
  branch?: string | null;
  sessionId?: string | null;
  jobId?: string | null;
  t3ThreadId?: string | null;
  t3Provider?: string | null;
  contextUsedTokens?: number | null;
  contextMaxTokens?: number | null;
  idleDays?: number;
  isSettled?: boolean;
  codexRolloutPath?: string | null;
  codexTokensUsed?: number | null;
}

export interface RadarEngineStat {
  total: number;
  active: number;
  running: number;
  blocked: number;
}

function parseTsSec(iso?: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

const STATUS_RANK: Record<RadarSessionStatus, number> = {
  blocked: 0,
  running: 1,
  live: 2,
  idle: 3,
  hidden: 4,
  archived: 5,
};

export function buildUnifiedRadarSessions(params: {
  projects: ProjectView[];
  stealthOverview: AgentStealthOverview | null;
  t3Overview: T3Overview | null;
  codexSessions: CodexSessionEntry[] | null;
  enabledEngines: AiEngine[];
  nowSec?: number;
}): {
  sessions: UnifiedRadarSession[];
  stats: Record<AiEngine, RadarEngineStat>;
} {
  const {
    projects,
    stealthOverview,
    t3Overview,
    codexSessions,
    enabledEngines,
    nowSec = Math.floor(Date.now() / 1000),
  } = params;

  const enabledSet = new Set<AiEngine>(enabledEngines);
  const projectByPath = new Map<string, ProjectView>();
  for (const p of projects) {
    projectByPath.set(normalizeWinPathKey(p.path), p);
  }

  const matchProject = (cwd?: string | null): ProjectView | null => {
    if (!cwd) return null;
    const key = normalizeWinPathKey(cwd);
    const exact = projectByPath.get(key);
    if (exact) return exact;
    for (const [pk, pv] of projectByPath.entries()) {
      if (key.startsWith(pk + "/")) return pv;
    }
    return null;
  };

  const out: UnifiedRadarSession[] = [];

  if (enabledSet.has("claude") && stealthOverview) {
    for (const a of stealthOverview.visibleAgents ?? []) {
      const mp = matchProject(a.cwd);
      const st = a.state.toLowerCase();
      const status: RadarSessionStatus =
        st === "blocked"
          ? "blocked"
          : st === "working"
          ? "running"
          : a.isLive
          ? "live"
          : "idle";
      out.push({
        id: `claude:${a.id}`,
        rawId: a.sessionId || a.id,
        engine: "claude",
        title: a.name?.trim() || a.note?.trim() || `Claude ${a.id.slice(0, 8)}`,
        preview: a.detail?.trim() || a.cwd || "Claude Code 本地会话",
        projectPath: a.cwd,
        projectName: mp ? projectTitle(mp) : null,
        projectId: mp?.id ?? null,
        status,
        updatedTs: parseTsSec(a.updatedAt) || parseTsSec(a.createdAt),
        isPinned: a.isPinned,
        sessionId: a.sessionId,
        jobId: a.id,
      });
    }
    for (const h of (stealthOverview.hiddenAgents ?? []).slice(0, 15)) {
      const mp = matchProject(h.cwd);
      out.push({
        id: `claude-hidden:${h.id}`,
        rawId: h.sessionId || h.id,
        engine: "claude",
        title: h.name?.trim() || h.note?.trim() || `隐身会话 ${h.id.slice(0, 8)}`,
        preview: h.detail?.trim() || "已迁入隐身保险箱（原始对话完好）",
        projectPath: h.cwd,
        projectName: mp ? projectTitle(mp) : null,
        projectId: mp?.id ?? null,
        status: "hidden",
        updatedTs: parseTsSec(h.hiddenAt),
        isPinned: h.wasPinned,
        sessionId: h.sessionId,
        jobId: h.id,
      });
    }
  }

  if (enabledSet.has("t3") && t3Overview) {
    for (const th of (t3Overview.threads ?? []).slice(0, 50)) {
      const mp = matchProject(th.workspaceRoot);
      const st = th.latestRunStatus.toLowerCase();
      const status: RadarSessionStatus = th.isRunning
        ? "running"
        : st.includes("error") ||
          st.includes("fail") ||
          st.includes("interrupt") ||
          st.includes("wait")
        ? "blocked"
        : th.isArchived
        ? "archived"
        : th.idleDays <= 1
        ? "live"
        : "idle";
      out.push({
        id: `t3:${th.threadId}`,
        rawId: th.threadId,
        engine: "t3",
        title: th.title || "T3 线程",
        preview: `${th.provider}${th.model ? ` · ${th.model}` : ""} · ${th.itemCount} 条消息`,
        projectPath: th.workspaceRoot,
        projectName: mp ? projectTitle(mp) : th.projectTitle,
        projectId: mp?.id ?? null,
        status,
        updatedTs: parseTsSec(th.updatedAt),
        isPinned: th.isPinned,
        branch: th.branch,
        t3ThreadId: th.threadId,
        t3Provider: th.provider,
        contextUsedTokens: th.contextUsedTokens ?? null,
        contextMaxTokens: th.contextMaxTokens ?? null,
        idleDays: th.idleDays,
        isSettled: th.isSettled,
      });
    }
  }

  if (enabledSet.has("agy") && stealthOverview?.agySessions) {
    for (const a of stealthOverview.agySessions.slice(0, 30)) {
      const mp = matchProject(a.cwd);
      const status: RadarSessionStatus =
        a.state === "blocked"
          ? "blocked"
          : a.state === "working"
          ? "running"
          : a.isLive
          ? "live"
          : "idle";
      out.push({
        id: `agy:${a.id}`,
        rawId: a.id,
        engine: "agy",
        title: a.name || `Antigravity ${a.shortId}`,
        preview: a.preview || `${a.stepCount} steps · ${a.sourceApp}`,
        projectPath: a.cwd,
        projectName: mp ? projectTitle(mp) : null,
        projectId: mp?.id ?? null,
        status,
        updatedTs: a.updatedTs ?? parseTsSec(a.updatedAt),
        isPinned: Boolean(a.isPinned),
      });
    }
  }

  if (enabledSet.has("codex") && codexSessions) {
    const recentCutoff = nowSec - 3600 * 6;
    for (const c of codexSessions.slice(0, 30)) {
      const mp = matchProject(c.cwd);
      const updatedSec = c.updatedTs ?? parseTsSec(c.updatedAt);
      const status: RadarSessionStatus = c.archived
        ? "archived"
        : updatedSec >= recentCutoff
        ? "live"
        : "idle";
      out.push({
        id: `codex:${c.id}`,
        rawId: c.id,
        engine: "codex",
        title: c.name || `Codex ${c.id.slice(0, 8)}`,
        preview: c.preview || c.cwd || "Codex CLI 会话",
        projectPath: c.cwd,
        projectName: mp ? projectTitle(mp) : null,
        projectId: mp?.id ?? null,
        status,
        updatedTs: updatedSec,
        isPinned: Boolean(c.isPinned),
        branch: c.gitBranch,
        codexRolloutPath: c.rolloutPath,
        codexTokensUsed: c.tokensUsed > 0 ? c.tokensUsed : null,
      });
    }
  }

  out.sort((a, b) => {
    const rd = STATUS_RANK[a.status] - STATUS_RANK[b.status];
    if (rd !== 0) return rd;
    return b.updatedTs - a.updatedTs;
  });

  const stats: Record<AiEngine, RadarEngineStat> = {
    claude: { total: 0, active: 0, running: 0, blocked: 0 },
    t3: { total: 0, active: 0, running: 0, blocked: 0 },
    agy: { total: 0, active: 0, running: 0, blocked: 0 },
    codex: { total: 0, active: 0, running: 0, blocked: 0 },
  };
  for (const s of out) {
    const b = stats[s.engine];
    b.total += 1;
    if (s.status === "blocked") {
      b.blocked += 1;
      b.active += 1;
    } else if (s.status === "running") {
      b.running += 1;
      b.active += 1;
    } else if (s.status === "live") {
      b.active += 1;
    }
  }

  return { sessions: out, stats };
}
