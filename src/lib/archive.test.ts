import { describe, expect, it, vi } from "vitest";
import { api } from "../api";
import {
  countSessionViews,
  filterSessions,
  groupSessions,
  isArchived,
  matchesDesktop,
  mergeSessionHits,
  resumeSession,
  sessionKey,
  undoRequest,
} from "./archive";
import { buildUnifiedRadarSessions, type UnifiedRadarSession } from "./unifiedRadar";
import type { AgentStealthOverview, ArchiveActionReport, ProjectView } from "../types";

const p = {
  id: "p",
  folderName: "demo",
  path: "E:/demo",
  tags: [],
  stage: "standby",
} as unknown as ProjectView;
const row = (
  id: string,
  status: UnifiedRadarSession["status"],
  updatedTs: number,
): UnifiedRadarSession => ({
  id,
  rawId: id,
  engine: "codex",
  title: "Demo " + id,
  preview: "",
  projectId: p.id,
  projectPath: p.path + "/src",
  projectName: "demo",
  status,
  updatedTs,
  isPinned: false,
});
describe("desktop and archive", () => {
  it("keeps standby projects on the desk, even without visible cards", () => {
    expect(isArchived(p)).toBe(false);
    expect(matchesDesktop(p, false, " ")).toBe(true);
    for (const saved of [
      { ...p, isHidden: true },
      { ...p, stage: "archived" as const, isPinned: true },
    ]) {
      expect(isArchived(saved)).toBe(true);
      expect(matchesDesktop(saved, false, "")).toBe(false);
      expect(matchesDesktop(saved, true, "")).toBe(true);
      expect(matchesDesktop(saved, false, " DEMO ")).toBe(true);
    }
  });
  it("filters by status and engine, recalls archived body hits and groups Windows descendants", () => {
    const rows = [
      row("a", "idle", 3),
      row("b", "archived", 5),
      { ...row("c", "blocked", 4), engine: "agy" as const },
      row("d", "running", 1),
    ];
    expect(filterSessions(rows, "attention", "all", "").map((s) => s.id)).toEqual(["c", "d"]);
    expect(filterSessions(rows, "desktop", "codex", "", "e:\\DEMO").map((s) => s.id)).toEqual([
      "a",
      "d",
    ]);
    expect(filterSessions(rows, "archived", "all", "").map((s) => s.id)).toEqual(["b"]);
    expect(filterSessions(rows, "all", "all", "").map((s) => s.id)).toEqual(["b", "c", "a", "d"]);
    expect(filterSessions(rows, "attention", "all", "DEMO")).toHaveLength(2);
    expect(filterSessions(rows, "all", "all", "DEMO")).toHaveLength(4);
    expect(filterSessions(rows, "all", "all", "正文", undefined, new Set(["codex:b"]))).toEqual([
      rows[1],
    ]);
    expect(countSessionViews(rows, "codex", "e:\\DEMO")).toEqual({
      all: 3,
      attention: 1,
      desktop: 2,
      archived: 1,
    });
    expect(groupSessions([...rows, { ...rows[0], projectId: "p2" }], true)).toHaveLength(2);
    expect(groupSessions(rows, false)).toHaveLength(1);
  });
  it("retains all archived AGY rows and binds Claude actions to card IDs", () => {
    const overview = {
      agySessions: Array.from({ length: 41 }, (_, i) => ({
        id: String(i),
        state: "idle",
        name: "old",
        isArchived: true,
        cwd: p.path,
      })),
      hiddenAgents: [{ id: "job", sessionId: "uuid", cwd: p.path }],
    } as unknown as AgentStealthOverview;
    const { sessions } = buildUnifiedRadarSessions({
      projects: [p],
      stealthOverview: overview,
      t3Overview: null,
      codexSessions: [],
      enabledEngines: ["agy", "claude"],
    });
    expect(filterSessions(sessions, "archived", "agy", "")).toHaveLength(41);
    expect(sessionKey(sessions.find((s) => s.engine === "claude")!)).toEqual({
      engine: "claude",
      id: "job",
    });
  });
  it("keeps searchable JSONL-only hits without duplicating a live card", () => {
    const hits = ["old", "existing"].map(sessionId=>({
      sessionId, shortId:sessionId, jsonlPath:"", cwd:"e:/demo/src",
      engine:"codex" as const, name:"archived",snippet:"body",updatedTs:3,cardState:"hidden" as const,
    }));
    const merged=mergeSessionHits([row("existing","live",1)],hits,[p],["codex"]);
    expect(merged).toHaveLength(2);
    expect(merged[1]).toMatchObject({projectId:p.id,status:"archived",indexOnly:true});
  });
  it("undo reuses only acknowledged IDs and never reruns the stale policy", () => {
    const r = {
      archive: false,
      projectIds: ["p"],
      sessions: [{ engine: "agy", id: "ok" }],
      skippedRunning: 2,
      errors: ["failure"],
    } as ArchiveActionReport;
    expect(undoRequest(r)).toEqual({
      archive: true,
      exact: true,
      projectIds: ["p"],
      sessions: r.sessions,
    });
  });
  it("restores before launching, and does not launch on a failed restore", async () => {
    const restore = vi
      .spyOn(api, "applyArchiveAction")
      .mockResolvedValue({
        errors: [],
        sessions: [{ engine: "agy", id: "s" }],
      } as unknown as ArchiveActionReport);
    const launch = vi.spyOn(api, "openAgyResumeTerminal").mockResolvedValue(undefined);
    try {
      await resumeSession("agy", "s", p.path, true);
      expect(restore).toHaveBeenCalledWith({
        archive: false,
        sessions: [{ engine: "agy", id: "s" }],
        exact: true,
      });
      expect(restore.mock.invocationCallOrder[0]).toBeLessThan(launch.mock.invocationCallOrder[0]);
      restore.mockResolvedValueOnce({ errors: ["offline"] } as ArchiveActionReport);
      await expect(resumeSession("agy", "s", p.path, true)).rejects.toThrow("offline");
      expect(launch).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
