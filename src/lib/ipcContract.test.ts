/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import commandsRs from "../../src-tauri/src/commands.rs?raw";
import libRs from "../../src-tauri/src/lib.rs?raw";
import apiTs from "../api.ts?raw";
import type {
  AgentSessionEntry,
  AgySessionEntry,
  BackupSnapshot,
  OrcaAgentSession,
  OrcaWorktreeEntry,
  T3ThreadEntry,
  TelemetryStatus,
} from "../types";

function extractTauriCommands(commandsRs: string): Set<string> {
  const found = new Set<string>();
  const re = /#\[tauri::command[^\]]*\]\s*(?:#\[[^\]]*\]\s*)*pub\s+(?:async\s+)?fn\s+([a-zA-Z0-9_]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(commandsRs)) !== null) {
    found.add(m[1]);
  }
  return found;
}

function extractRegisteredHandlers(libRs: string): Set<string> {
  const start = libRs.indexOf("tauri::generate_handler![");
  if (start < 0) throw new Error("generate_handler! not found in lib.rs");
  const end = libRs.indexOf("])", start);
  const block = libRs.slice(start, end);
  const found = new Set<string>();
  const re = /commands::([a-zA-Z0-9_]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(block)) !== null) {
    found.add(m[1]);
  }
  return found;
}

function extractApiInvokes(apiTs: string): Set<string> {
  const found = new Set<string>();
  const re = /invoke(?:<[\s\S]*?>)?\(\s*"([a-zA-Z0-9_]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(apiTs)) !== null) {
    found.add(m[1]);
  }
  return found;
}

describe("P2-06 4-way Tauri IPC contract & serde alignment", () => {
  it("keeps commands.rs, lib.rs generate_handler!, and src/api.ts invokes in exact 1:1 sync", () => {
    const defined = extractTauriCommands(commandsRs);
    const registered = extractRegisteredHandlers(libRs);
    const invoked = extractApiInvokes(apiTs);

    const diff = (a: Set<string>, b: Set<string>) => [...a].filter((x) => !b.has(x)).sort();

    expect(defined.size).toBeGreaterThanOrEqual(350);
    expect(diff(defined, registered)).toEqual([]);
    expect(diff(registered, defined)).toEqual([]);
    expect(diff(defined, invoked)).toEqual([]);
    expect(diff(invoked, defined)).toEqual([]);

    // File backup commands must run async on blocking workers and return BackupSnapshot on import
    expect(commandsRs).toMatch(/pub async fn export_backup_to_file\b/);
    expect(commandsRs).toMatch(/pub async fn import_backup_from_file\b/);
    expect(apiTs).toMatch(/importBackupFromFile:\s*\(filePath:\s*string\)\s*=>\s*invoke<BackupSnapshot>\("import_backup_from_file"/);
  });

  it("aligns camelCase optional fields emitted by Rust across engines and telemetry", () => {
    const claude: AgentSessionEntry = {
      id: "a1b2c3d4",
      sessionId: "a1b2c3d4-full",
      name: "Forked Worker",
      cwd: "E:\\code\\Demo",
      state: "working",
      tempo: "active",
      detail: null,
      updatedAt: null,
      createdAt: null,
      isLive: true,
      livePids: [1234],
      isPinned: false,
      isProtectedSession: false,
      isProtectedByProject: false,
      isProtected: false,
      forkParentSessionId: "parent-0001",
    };

    const agy: AgySessionEntry = {
      id: "agy-child",
      shortId: "agy-chil",
      name: "Subagent",
      preview: "",
      cwd: "E:\\code\\Demo",
      workspaces: [],
      state: "idle",
      rawStatus: "idle",
      isLive: false,
      stepCount: 2,
      updatedTs: 1_765_000_000,
      updatedAt: null,
      sourceApp: "cli",
      parentConversationId: "agy-root",
      spawnerConversationId: "agy-root",
      nestingDepth: 1,
      agentName: "research",
    };

    const t3: T3ThreadEntry = {
      threadId: "th-sub",
      projectId: "p-1",
      projectTitle: "Demo",
      workspaceRoot: "E:\\code\\Demo",
      title: "Child Thread",
      provider: "claudeAgent",
      model: null,
      runtimeMode: "full-access",
      interactionMode: "default",
      latestRunStatus: "idle",
      isRunning: false,
      isPinned: false,
      pinnedAt: null,
      isArchived: false,
      archivedAt: null,
      isSettled: false,
      settledAt: null,
      isSnoozed: false,
      snoozedUntil: null,
      isSubagent: true,
      parentThreadId: "th-parent",
      branch: "main",
      worktreePath: null,
      itemCount: 1,
      idleDays: 0,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      linkedPrUrl: null,
    };

    const wt: OrcaWorktreeEntry = {
      worktreeId: "wt-child",
      repoId: "r1",
      repoName: "Demo",
      repoPath: "E:\\code\\Demo",
      path: "C:\\Users\\u\\orca\\workspaces\\Demo\\feat",
      displayName: "feat",
      branch: "feat/x",
      workspaceKind: "git",
      parentWorktreeId: "wt-main",
      childWorktreeIds: [],
      isMainWorktree: false,
      isArchived: false,
      isPinned: false,
      isActive: true,
      unread: false,
      workspaceStatus: null,
      liveTerminalCount: 0,
      lastActivityTs: 1_765_000_000,
      agentCount: 1,
    };

    const orcaSession: OrcaAgentSession = {
      orcaSessionId: "s1",
      kind: "chat",
      subAgent: "codex",
      state: "working",
      outcome: null,
      unread: false,
      isPinned: false,
      isArchived: false,
      isWorktreeArchived: false,
      isLocalArchived: false,
      title: "Root",
      prompt: "",
      lastAssistantMessage: "",
      worktreeId: "wt-child",
      worktreePath: wt.path,
      worktreeName: "feat",
      workspaceKind: "git",
      isMainWorktree: false,
      repoId: "r1",
      repoName: "Demo",
      repoPath: "E:\\code\\Demo",
      branch: "feat/x",
      paneKey: "p1",
      terminalHandle: null,
      hostId: "local",
      updatedTs: 1_765_000_000,
      lastSeenTs: 1_765_000_000,
      projectId: "proj-1",
      projectName: "Demo",
      projectPath: "E:\\code\\Demo",
      cachedExcerpt: null,
      children: [{ id: "sub-1", title: "Helper", state: "working", agentType: "research" }],
    };

    const telemetry: TelemetryStatus = {
      epoch: 10,
      schemaVersion: "ulte-v1",
      watcherActive: true,
      gitReposIndexed: 2,
      gitCommitsIndexed: 50,
      claudeFilesIndexed: 3,
      claudeDailyRows: 4,
      t3ThreadsIndexed: 1,
      codexSessionsIndexed: 1,
      agySessionsIndexed: 1,
      orcaSessionsIndexed: 2,
      ccSwitchHourlyRows: 0,
      estimatedBytes: 4096,
      sourceStatuses: {
        orca: { status: "stale", detail: "offline", staleSinceTs: 1_700_000_111 },
      },
    };

    const safety: BackupSnapshot = {
      filename: "manual_20261229.json",
      path: "C:\\tmp\\manual_20261229.json",
      kind: "manual",
      createdAt: "2026-12-29T00:00:00Z",
      sizeBytes: 1024,
      projectCount: 1,
      changeItemCount: 0,
      progressCount: 0,
    };

    expect(claude.forkParentSessionId).toBe("parent-0001");
    expect(agy.parentConversationId).toBe("agy-root");
    expect(t3.parentThreadId).toBe("th-parent");
    expect(wt.parentWorktreeId).toBe("wt-main");
    expect(orcaSession.children?.[0].id).toBe("sub-1");
    expect(telemetry.sourceStatuses?.orca.status).toBe("stale");
    expect(safety.kind).toBe("manual");
  });
});
