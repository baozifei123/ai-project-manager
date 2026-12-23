import { api } from "../api";
import type {
  AppSettings,
  ArchiveRequest,
  ArchiveActionReport,
  ArchiveSessionKey,
  ProjectView,
  AiEngine,
  SessionSearchHit,
} from "../types";
import { invalidateT3OverviewCache } from "./pageCache";
import { cwdMatchesProject, normalizeWinPathKey } from "./stealthUtils";
import type { UnifiedRadarSession as Session } from "./unifiedRadar";

export const isArchived = (p: Pick<ProjectView, "stage" | "isHidden">) =>
  Boolean(p.isHidden) || p.stage === "archived";

export function matchesDesktop(p: ProjectView, archived: boolean, query: string) {
  const q = query.trim().toLowerCase();
  if (!q) return isArchived(p) === archived;
  return [
    p.displayName,
    p.folderName,
    p.path,
    p.currentFocus,
    p.groupName,
    p.nextChange?.title,
    ...p.tags,
  ].some((x) => x?.toLowerCase().includes(q));
}

export type SessionView = "all" | "attention" | "desktop" | "archived" | "favorites";
export const sessionArchived = (s: Session) => s.status === "archived" || s.status === "hidden";
export const sessionKey = (s: Session): ArchiveSessionKey => ({
  engine: s.engine,
  id: s.jobId || s.rawId,
});

export function countSessionViews(
  rows: Session[],
  engine: AiEngine | "all",
  path?: string,
) {
  const root = path && normalizeWinPathKey(path);
  let all = 0;
  let attention = 0;
  let desktop = 0;
  let archived = 0;
  for (const s of rows) {
    if (engine !== "all" && s.engine !== engine) continue;
    if (root && !cwdMatchesProject(s.projectPath, root)) continue;
    all += 1;
    if (s.status === "running" || s.status === "blocked") attention += 1;
    if (sessionArchived(s)) archived += 1;
    else desktop += 1;
  }
  return { all, attention, desktop, archived };
}

export function filterSessions(
  rows: Session[],
  view: SessionView,
  engine: AiEngine | "all",
  query: string,
  path?: string,
  hits = new Set<string>(),
) {
  const q = query.trim().toLowerCase();
  const root = path && normalizeWinPathKey(path);
  return rows
    .filter((s) => {
      if (engine !== "all" && s.engine !== engine) return false;
      if (root && !cwdMatchesProject(s.projectPath, root)) return false;
      if (view === "attention" && s.status !== "running" && s.status !== "blocked") {
        return false;
      }
      if (view === "desktop" && sessionArchived(s)) return false;
      if (view === "archived" && !sessionArchived(s)) return false;
      if (q) {
        return (
          hits.has(s.engine + ":" + s.rawId) ||
          [s.title, s.preview, s.rawId, s.projectPath, s.projectName, s.jobId].some((x) =>
            x?.toLowerCase().includes(q),
          )
        );
      }
      return true;
    })
    .sort((a, b) => b.updatedTs - a.updatedTs);
}

export function groupSessions(rows: Session[], grouped: boolean) {
  const groups = new Map<string, Session[]>();
  for (const s of rows) {
    const k = grouped ? s.projectId || normalizeWinPathKey(s.projectPath || "") || "unmanaged" : "all";
    const group = groups.get(k) ?? [];
    group.push(s);
    groups.set(k, group);
  }
  return Array.from(groups, ([id, items]) => ({
    id,
    items,
    title: items[0].projectName || items[0].projectPath || "未关联项目",
  }));
}

export const undoRequest = (report: ArchiveActionReport): ArchiveRequest => ({
  archive: !report.archive,
  projectIds: report.projectIds,
  sessions: report.sessions,
  exact: true,
});
export const staleDays = (settings?: Pick<AppSettings, "staleArchiveDays"> | null) => {
  const fromSettings = settings?.staleArchiveDays;
  if (typeof fromSettings === "number" && Number.isFinite(fromSettings) && fromSettings >= 1) {
    return Math.min(3650, Math.max(1, Math.round(fromSettings)));
  }
  try {
    const raw = Number(localStorage.getItem("archive-days"));
    if (Number.isFinite(raw) && raw >= 1) return Math.min(3650, Math.max(1, Math.round(raw)));
  } catch {}
  return 30;
};

export async function previewStaleArchive(
  days: number,
  sessionsOnly: boolean,
): Promise<ArchiveActionReport> {
  return api.applyArchiveAction({
    archive: true,
    staleDays: Math.min(3650, Math.max(1, Math.round(days))),
    sessionsOnly,
    dryRun: true,
  });
}
export type ArchiveToast = (
  msg: string,
  tone?: "info" | "success" | "error",
  action?: { label: string; onClick: () => void },
) => void;

export const ARCHIVE_CHANGED_EVENT = "ai-pm-archive-changed";

function notifyArchiveChanged(report: ArchiveActionReport) {
  if (
    typeof window !== "undefined" &&
    (report.projectIds.length > 0 || report.sessions.length > 0)
  ) {
    window.dispatchEvent(new CustomEvent(ARCHIVE_CHANGED_EVENT, { detail: report }));
  }
}

export async function runArchive(
  request: ArchiveRequest,
  toast: ArchiveToast,
  refresh?: () => void,
  undo = false,
) {
  try {
    const r = await api.applyArchiveAction(request);
    invalidateT3OverviewCache();
    notifyArchiveChanged(r);
    refresh?.();
    const count = r.projectIds.length + r.sessions.length;
    const message = [
      (undo ? "已撤销 · " : "") +
        (r.archive ? "归档" : "恢复") +
        " " +
        r.projectIds.length +
        " 个项目、" +
        r.sessions.length +
        " 条会话",
      r.skippedRunning && "跳过运行中 " + r.skippedRunning,
      r.skippedProtected && "跳过受保护或置顶 " + r.skippedProtected,
      r.errors[0],
    ]
      .filter(Boolean)
      .join(" · ");
    const hasT3OfflineErr = r.errors.some((e) => e.includes("T3 离线") || e.includes("服务状态"));
    toast(
      message,
      r.errors.length ? "error" : count ? "success" : "info",
      hasT3OfflineErr && !r.t3OfflinePending
        ? {
            label: "拉起 T3",
            onClick: () =>
              void api
                .launchT3App()
                .then(() => {
                  toast("正在拉起 T3 Code，就绪后可重试", "info");
                })
                .catch((e) => toast(String(e), "error")),
          }
        : !undo && count
          ? {
              label: "撤销",
              onClick: () => void runArchive(undoRequest(r), toast, refresh, true),
            }
          : undefined,
    );
    if (r.t3OfflinePending)
      toast("T3 待同步，上线后自动补齐", "info", {
        label: "拉起 T3",
        onClick: () =>
          void api
            .launchT3App()
            .then(() => api.retryPendingArchives())
            .catch((e) => toast(String(e), "error")),
      });
    return r;
  } catch (e) {
    toast(String(e), "error");
  }
}

export async function resumeSession(
  engine: AiEngine,
  id: string,
  cwd: string | null,
  archived: boolean,
  jobId?: string | null,
  home?: string | null,
) {
  if (archived) {
    const r = await api.applyArchiveAction({
      archive: false,
      sessions: [{ engine, id: jobId || id }],
      exact: true,
    });
    if (r.errors.length || r.skippedRunning) throw new Error(r.errors[0] || "会话运行中，未恢复");
    if (!r.sessions.length && engine !== "claude") throw new Error("没有找到可恢复的会话，请刷新列表");
    invalidateT3OverviewCache();
    notifyArchiveChanged(r);
  }
  if (engine === "t3") return api.focusT3AppWindow(home, cwd, id);
  if (engine === "agy") return api.openAgyResumeTerminal(cwd || "", id);
  if (engine === "codex") return api.openCodexResumeTerminal(cwd || "", id);
  return api.openClaudeSessionSmart(cwd || "", id, jobId);
}

// A deleted Claude card may still have a searchable JSONL. Keep it resumable
// without manufacturing a live card or offering a destructive operation.
export function mergeSessionHits(
  rows: Session[],
  hits: SessionSearchHit[],
  projects: ProjectView[],
  enabled: AiEngine[],
) {
  if (!hits.length) return rows;
  const known = new Set(rows.map((s) => s.engine + ":" + s.rawId));
  const extra: Session[] = [];
  for (const h of hits) {
    const engine = h.engine ?? "claude";
    const id = engine + ":" + h.sessionId;
    if (!enabled.includes(engine) || known.has(id)) continue;
    known.add(id);
    const p = projects
      .filter((p) => cwdMatchesProject(h.cwd, p.path))
      .sort((a, b) => b.path.length - a.path.length)[0];
    extra.push({
      id,
      engine,
      rawId: h.sessionId,
      sessionId: h.sessionId,
      jobId: engine === "claude" ? h.shortId : null,
      title: h.name,
      preview: h.snippet,
      projectPath: h.cwd,
      projectName: p?.displayName || p?.folderName || null,
      projectId: p?.id ?? null,
      status:
        h.cardState === "hidden"
          ? "archived"
          : h.cardState === "working"
            ? "running"
            : h.cardState === "blocked"
              ? "blocked"
              : "idle",
      updatedTs: h.updatedTs,
      isPinned: false,
      indexOnly: true,
    });
  }
  return extra.length ? [...rows, ...extra] : rows;
}
