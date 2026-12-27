import { normalizeWinPathKey } from "./stealthUtils";
import {
  classifyT3ContextStatus,
  resolveT3ContextThresholds,
} from "./t3codeUtils";
import {
  projectTitle,
  type AgentStealthOverview,
  type AiEngine,
  type AppSettings,
  type CodexSessionEntry,
  type OrcaAgentSession,
  type OrcaMainWorktreeFingerprint,
  type OrcaOverview,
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
  indexOnly?: boolean;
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
  orcaSessionId?: string | null;
  orcaSubAgent?: string | null;
  orcaKind?: string | null;
  orcaWorktreeId?: string | null;
  orcaWorktreePath?: string | null;
  orcaWorkspaceKind?: string | null;
  orcaBotName?: string | null;
  orcaTerminalHandle?: string | null;
  orcaUnread?: boolean;
  orcaIsLocalArchived?: boolean;
  orcaIsWorktreeArchived?: boolean;
  orcaOnline?: boolean;
}

export function mapOrcaStatus(s: Pick<OrcaAgentSession, "state" | "outcome" | "unread" | "isArchived">): RadarSessionStatus {
  if (s.isArchived) return "archived";
  const st = (s.state || "").toLowerCase();
  if (st === "blocked" || st === "waiting") return "blocked";
  if (st === "working" || st === "running") return "running";
  const outcome = (s.outcome || "").toLowerCase();
  if (s.unread || outcome === "error" || outcome === "failed") return "live";
  return "idle";
}

function canonicalNativeSubAgent(engine: AiEngine): string {
  if (engine === "agy") return "agy";
  if (engine === "claude") return "claude";
  if (engine === "codex") return "codex";
  return engine;
}

function normSnippetText(s?: string | null): string {
  return (s || "").trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Two-tier conservative cross-engine deduplication for Orca-hosted sessions (ADR-0006):
 * - L1 (strong): native session `cwd` lies inside an Orca linked (non-main) worktree.
 * - L2 (conservative): same main-worktree normalized `cwd` + matching `subAgent`
 *   + updated timestamp within +/-120s + non-empty title/prompt prefix or containment match.
 */
export function isHostedByOrca(params: {
  nativeEngine: "claude" | "codex" | "agy";
  cwd?: string | null;
  title?: string | null;
  updatedTs?: number | null;
  linkedWorktreePaths: readonly string[];
  mainWorktreeFingerprints: readonly OrcaMainWorktreeFingerprint[];
}): boolean {
  const {
    nativeEngine,
    cwd,
    title,
    updatedTs,
    linkedWorktreePaths,
    mainWorktreeFingerprints,
  } = params;
  if (!cwd) return false;
  const cwdKey = normalizeWinPathKey(cwd);
  if (!cwdKey) return false;

  // L1: Linked Orca worktree strong ownership
  for (const wt of linkedWorktreePaths) {
    if (!wt) continue;
    const wtKey = normalizeWinPathKey(wt);
    if (cwdKey === wtKey || cwdKey.startsWith(wtKey + "\\")) {
      return true;
    }
  }

  // L2: Main-worktree conservative weak fingerprint
  const ts = updatedTs ?? 0;
  const nt = normSnippetText(title);
  if (!ts || !nt || nt.length < 4 || mainWorktreeFingerprints.length === 0) {
    return false;
  }
  const canon = canonicalNativeSubAgent(nativeEngine);
  for (const fp of mainWorktreeFingerprints) {
    if (fp.subAgent !== canon) continue;
    if (normalizeWinPathKey(fp.normalizedCwd) !== cwdKey) continue;
    if (Math.abs(fp.updatedTs - ts) > 120) continue;
    const ot = normSnippetText(fp.title);
    const op = normSnippetText(fp.prompt);
    const titleHit =
      ot.length >= 4 && (nt.includes(ot.slice(0, 24)) || ot.includes(nt.slice(0, 24)));
    const promptHit =
      op.length >= 4 && (nt.includes(op.slice(0, 24)) || op.includes(nt.slice(0, 24)));
    if (titleHit || promptHit) {
      return true;
    }
  }
  return false;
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
  orcaOverview?: OrcaOverview | null;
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
    orcaOverview,
    enabledEngines,
    nowSec = Math.floor(Date.now() / 1000),
  } = params;

  const enabledSet = new Set<AiEngine>(enabledEngines);
  const orcaEnabled = enabledSet.has("orca") && Boolean(orcaOverview);
  const orcaLinkedWorktrees = orcaEnabled ? (orcaOverview?.linkedWorktreePaths ?? []) : [];
  const orcaMainFingerprints = orcaEnabled ? (orcaOverview?.mainWorktreeFingerprints ?? []) : [];
  const projectByPath = new Map<string, ProjectView>();
  for (const p of [...projects].sort((a,b) => b.path.length - a.path.length)) {
    projectByPath.set(normalizeWinPathKey(p.path), p);
  }

  const matchProject = (cwd?: string | null): ProjectView | null => {
    if (!cwd) return null;
    const key = normalizeWinPathKey(cwd);
    const exact = projectByPath.get(key);
    if (exact) return exact;
    for (const [pk, pv] of projectByPath.entries()) {
      if (key.startsWith(pk + "\\")) return pv;
    }
    return null;
  };

  const out: UnifiedRadarSession[] = [];

  if (enabledSet.has("claude") && stealthOverview) {
    for (const a of stealthOverview.visibleAgents ?? []) {
      const aTs = parseTsSec(a.updatedAt) || parseTsSec(a.createdAt);
      const aTitle = a.name?.trim() || a.note?.trim() || `Claude ${a.id.slice(0, 8)}`;
      if (
        orcaEnabled &&
        isHostedByOrca({
          nativeEngine: "claude",
          cwd: a.cwd,
          title: aTitle,
          updatedTs: aTs,
          linkedWorktreePaths: orcaLinkedWorktrees,
          mainWorktreeFingerprints: orcaMainFingerprints,
        })
      ) {
        continue;
      }
      const mp = matchProject(a.cwd);
      const st = a.state.toLowerCase();
      const status: RadarSessionStatus =
        st === "blocked"
          ? "blocked"
          : (st === "working" || st === "running")
          ? "running"
          : a.isLive
          ? "live"
          : "idle";
      out.push({
        id: `claude:${a.id}`,
        rawId: a.sessionId || a.id,
        engine: "claude",
        title: aTitle,
        preview: a.detail?.trim() || a.cwd || "Claude Code 本地会话",
        projectPath: a.cwd,
        projectName: mp ? projectTitle(mp) : null,
        projectId: mp?.id ?? null,
        status,
        updatedTs: aTs,
        isPinned: a.isPinned,
        sessionId: a.sessionId,
        jobId: a.id,
      });
    }
    for (const h of (stealthOverview.hiddenAgents ?? [])) {
      const mp = matchProject(h.cwd);
      out.push({
        id: `claude-hidden:${h.id}`,
        rawId: h.sessionId || h.id,
        engine: "claude",
        title: h.name?.trim() || h.note?.trim() || `已归档会话 ${h.id.slice(0, 8)}`,
        preview: h.detail?.trim() || "已归档（原始对话完好）",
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
    // Delegated work may continue after the parent's timestamp leaves the recent list.
    const threads = (t3Overview.threads ?? []).filter((t) => !t.isSubagent);
    for (const th of threads) {
      const mp = matchProject(th.workspaceRoot);
      const st = th.latestRunStatus.toLowerCase();
      const status: RadarSessionStatus =
        th.isArchived || th.isSettled
          ? "archived"
          : th.isRunning
        ? "running"
        : st.includes("error") ||
          st.includes("fail") ||
          st.includes("interrupt") ||
          st.includes("pending") ||
          st.includes("blocked") ||
          st.includes("wait")
        ? "blocked"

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
    for (const a of stealthOverview.agySessions) {
      const aTs = a.updatedTs ?? parseTsSec(a.updatedAt);
      if (
        orcaEnabled &&
        !a.isArchived &&
        isHostedByOrca({
          nativeEngine: "agy",
          cwd: a.cwd,
          title: a.name,
          updatedTs: aTs,
          linkedWorktreePaths: orcaLinkedWorktrees,
          mainWorktreeFingerprints: orcaMainFingerprints,
        })
      ) {
        continue;
      }
      const mp = matchProject(a.cwd);
      const status: RadarSessionStatus =
        a.isArchived ? "archived" : a.state === "blocked"
          ? "blocked"
          : (a.state === "working" || a.state === "running")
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
        updatedTs: aTs,
        isPinned: Boolean(a.isPinned),
      });
    }
  }

  if (enabledSet.has("codex") && codexSessions) {
    const recentCutoff = nowSec - 3600 * 6;
    for (const c of codexSessions) {
      const updatedSec = c.updatedTs ?? parseTsSec(c.updatedAt);
      if (
        orcaEnabled &&
        !c.archived &&
        isHostedByOrca({
          nativeEngine: "codex",
          cwd: c.cwd,
          title: c.name,
          updatedTs: updatedSec,
          linkedWorktreePaths: orcaLinkedWorktrees,
          mainWorktreeFingerprints: orcaMainFingerprints,
        })
      ) {
        continue;
      }
      const mp = matchProject(c.cwd);
      const status: RadarSessionStatus = c.archived
        ? "archived"
        : c.isRunning ? "running" : updatedSec >= recentCutoff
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

  if (enabledSet.has("orca") && orcaOverview) {
    for (const o of orcaOverview.sessions ?? []) {
      const mp =
        (o.projectId ? projects.find((p) => p.id === o.projectId) ?? null : null) ||
        matchProject(o.projectPath || o.repoPath || o.worktreePath);
      const status = mapOrcaStatus(o);
      out.push({
        id: `orca:${o.orcaSessionId}`,
        rawId: o.orcaSessionId,
        engine: "orca",
        title: o.title || `Orca ${o.subAgent} 会话`,
        preview:
          o.lastAssistantMessage ||
          o.prompt ||
          `${o.subAgent} · ${o.worktreeName || o.repoName}`,
        projectPath: mp?.path ?? o.projectPath ?? o.repoPath ?? o.worktreePath,
        projectName: mp ? projectTitle(mp) : o.projectName || o.repoName || null,
        projectId: mp?.id ?? o.projectId ?? null,
        status,
        updatedTs: o.updatedTs || o.lastSeenTs,
        isPinned: Boolean(o.isPinned),
        branch: o.branch,
        sessionId: o.orcaSessionId,
        orcaSessionId: o.orcaSessionId,
        orcaSubAgent: o.subAgent,
        orcaKind: o.kind,
        orcaWorktreeId: o.worktreeId,
        orcaWorktreePath: o.worktreePath,
        orcaWorkspaceKind: o.workspaceKind,
        orcaBotName: o.botName ?? null,
        orcaTerminalHandle: o.terminalHandle,
        orcaUnread: o.unread,
        orcaIsLocalArchived: o.isLocalArchived,
        orcaIsWorktreeArchived: o.isWorktreeArchived,
        orcaOnline: orcaOverview.online,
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
    orca: { total: 0, active: 0, running: 0, blocked: 0 },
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

export interface CrossEngineAlertSummary {
  blockedCount: number;
  runningCount: number;
  redlineCount: number;
  claudeBlockedCount: number;
  claudeRunningCount: number;
  t3BlockedCount: number;
  t3RunningCount: number;
  t3RedlineCount: number;
  agyBlockedCount: number;
  agyRunningCount: number;
  orcaBlockedCount: number;
  orcaRunningCount: number;
  blockedProjectKeys: Set<string>;
  runningProjectKeys: Set<string>;
  redlineProjectKeys: Set<string>;
}

export function computeCrossEngineAlertSummary(params: {
  stealthOverview: AgentStealthOverview | null;
  t3Overview: T3Overview | null;
  orcaOverview?: OrcaOverview | null;
  enabledEngines: AiEngine[];
  settings?: AppSettings | null;
}): CrossEngineAlertSummary {
  const { stealthOverview, t3Overview, orcaOverview, enabledEngines, settings } = params;
  const enabled = new Set<AiEngine>(enabledEngines);
  const ctxCfg = resolveT3ContextThresholds(settings ?? undefined);

  const blockedProjectKeys = new Set<string>();
  const runningProjectKeys = new Set<string>();
  const redlineProjectKeys = new Set<string>();

  let claudeBlockedCount = 0;
  let claudeRunningCount = 0;
  let t3BlockedCount = 0;
  let t3RunningCount = 0;
  let t3RedlineCount = 0;
  let agyBlockedCount = 0;
  let agyRunningCount = 0;
  let orcaBlockedCount = 0;
  let orcaRunningCount = 0;

  if (enabled.has("claude") && stealthOverview) {
    let unreadAccounted = 0;
    for (const a of stealthOverview.visibleAgents ?? []) {
      const st = a.state.toLowerCase();
      const key = a.cwd ? normalizeWinPathKey(a.cwd) : "";
      const isBlocked = st === "blocked" || Boolean(a.isUnread);
      if (isBlocked) {
        claudeBlockedCount += 1;
        if (a.isUnread) unreadAccounted += 1;
        if (key) blockedProjectKeys.add(key);
      } else if (st === "working") {
        claudeRunningCount += 1;
        if (key) runningProjectKeys.add(key);
      }
    }
    const extraUnread = Math.max(
      0,
      (stealthOverview.unreadCount ?? 0) - unreadAccounted
    );
    claudeBlockedCount += extraUnread;
  }

  if (enabled.has("t3") && t3Overview) {
    for (const th of t3Overview.threads ?? []) {
      if (th.isArchived || th.isSettled || th.isSubagent) continue;
      const key = th.workspaceRoot ? normalizeWinPathKey(th.workspaceRoot) : "";
      const st = th.latestRunStatus.toLowerCase();
      if (th.isRunning) {
        t3RunningCount += 1;
        if (key) runningProjectKeys.add(key);
      } else if (
        st.includes("error") ||
        st.includes("fail") ||
        st.includes("interrupt") ||
        st.includes("wait")
      ) {
        t3BlockedCount += 1;
        if (key) blockedProjectKeys.add(key);
      }
      const ctxStatus = classifyT3ContextStatus(
        {
          provider: th.provider,
          contextUsedTokens: th.contextUsedTokens,
          idleDays: th.idleDays,
          isArchived: th.isArchived,
          isSettled: th.isSettled,
        },
        ctxCfg
      );
      if (ctxStatus === "active_critical") {
        t3RedlineCount += 1;
        if (key) redlineProjectKeys.add(key);
      }
    }
  }

  if (enabled.has("agy") && stealthOverview?.agySessions) {
    for (const a of stealthOverview.agySessions) {
      const key = a.cwd ? normalizeWinPathKey(a.cwd) : "";
      if (a.isArchived) continue;
      if (a.state === "blocked") {
        agyBlockedCount += 1;
        if (key) blockedProjectKeys.add(key);
      } else if (a.state === "working") {
        agyRunningCount += 1;
        if (key) runningProjectKeys.add(key);
      }
    }
  }

  if (enabled.has("orca") && orcaOverview) {
    for (const o of orcaOverview.sessions ?? []) {
      if (o.isArchived) continue;
      const key = (o.projectPath || o.repoPath || o.worktreePath)
        ? normalizeWinPathKey(o.projectPath || o.repoPath || o.worktreePath)
        : "";
      const st = mapOrcaStatus(o);
      if (st === "blocked") {
        orcaBlockedCount += 1;
        if (key) blockedProjectKeys.add(key);
      } else if (st === "running") {
        orcaRunningCount += 1;
        if (key) runningProjectKeys.add(key);
      }
    }
  }

  return {
    blockedCount: claudeBlockedCount + t3BlockedCount + agyBlockedCount + orcaBlockedCount,
    runningCount: claudeRunningCount + t3RunningCount + agyRunningCount + orcaRunningCount,
    redlineCount: t3RedlineCount,
    claudeBlockedCount,
    claudeRunningCount,
    t3BlockedCount,
    t3RunningCount,
    t3RedlineCount,
    agyBlockedCount,
    agyRunningCount,
    orcaBlockedCount,
    orcaRunningCount,
    blockedProjectKeys,
    runningProjectKeys,
    redlineProjectKeys,
  };
}

function setMatchesProjectPath(keys: Set<string>, projectKey: string): boolean {
  if (keys.size === 0 || !projectKey) return false;
  if (keys.has(projectKey)) return true;
  const prefix = projectKey.endsWith("\\") ? projectKey : `${projectKey}\\`;
  for (const k of keys) {
    if (k.startsWith(prefix)) return true;
  }
  return false;
}

export function matchProjectAlertStatus(
  projectPath: string,
  alerts?: CrossEngineAlertSummary | null
): "blocked" | "redline" | "running" | null {
  if (!alerts) return null;
  const key = normalizeWinPathKey(projectPath);
  if (setMatchesProjectPath(alerts.blockedProjectKeys, key)) return "blocked";
  if (setMatchesProjectPath(alerts.redlineProjectKeys, key)) return "redline";
  if (setMatchesProjectPath(alerts.runningProjectKeys, key)) return "running";
  return null;
}
