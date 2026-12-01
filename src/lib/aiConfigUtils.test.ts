import { describe, expect, it } from "vitest";
import type { ProjectAiProfile, SkillItemInfo } from "../types";
import {
  buildPresetPayloadFromProfile,
  filterGlobalSkills,
  formatEstTokens,
  formatTokenDelta,
} from "./aiConfigUtils";

const sampleSkills: SkillItemInfo[] = [
  {
    name: "audit-expert",
    dirName: "audit-expert",
    description: "审计准则与底稿复核",
    kind: "skill",
    entryPath: "/skills/audit-expert/SKILL.md",
    scope: "global",
    autoCategory: "audit",
    customTags: ["高频审计"],
    effectiveMode: "user-invocable-only",
    effectiveSource: "local",
    localOverride: "user-invocable-only",
  },
  {
    name: "tdd",
    dirName: "tdd",
    description: "Test driven development",
    kind: "skill",
    entryPath: "/skills/tdd/SKILL.md",
    scope: "global",
    autoCategory: "dev",
    customTags: [],
    effectiveMode: "on",
    effectiveSource: "default",
  },
];

describe("aiConfigUtils", () => {
  it("formats token estimates and deltas cleanly", () => {
    expect(formatEstTokens(420)).toBe("420");
    expect(formatEstTokens(1250)).toBe("1.25k");
    expect(formatEstTokens(14320)).toBe("14.3k");
    expect(formatEstTokens(null)).toBe("—");
    expect(formatTokenDelta(-1500)).toBe("-1.50k");
    expect(formatTokenDelta(320)).toBe("+320");
    expect(formatTokenDelta(0)).toBe("0");
  });

  it("filters global skills by category, override status, custom tag, and keyword", () => {
    expect(
      filterGlobalSkills(sampleSkills, {
        query: "",
        category: "audit",
        modeFilter: "all",
      }).map((s) => s.name)
    ).toEqual(["audit-expert"]);

    expect(
      filterGlobalSkills(sampleSkills, {
        query: "",
        category: "all",
        modeFilter: "overridden",
      }).map((s) => s.name)
    ).toEqual(["audit-expert"]);

    expect(
      filterGlobalSkills(sampleSkills, {
        query: "高频审计",
        category: "all",
        modeFilter: "all",
      }).map((s) => s.name)
    ).toEqual(["audit-expert"]);
  });

  it("snapshots current project profile into preset payload honoring writeScope", () => {
    const mockProfile = {
      projectSkills: [],
      projectCommands: [],
      projectAgents: [],
      globalSkills: sampleSkills,
      globalCommands: [],
      globalAgents: [],
      plugins: [
        {
          id: "gflow@gflow-cli",
          name: "gflow",
          marketplace: "gflow-cli",
          version: "1.0.0",
          description: null,
          installed: true,
          globalEnabled: true,
          sharedEnabled: null,
          localEnabled: false,
          effectiveEnabled: false,
          effectiveSource: "local" as const,
        },
      ],
      projectWorkflows: [],
      globalWorkflows: [],
      hooks: [],
      instructionFiles: [],
      projectRules: [],
      globalRules: [],
      behavior: {
        global: { exists: false, fullPath: "", defaultMode: null, model: null, outputStyle: null, allowRules: [], denyRules: [] },
        shared: { exists: false, fullPath: "", defaultMode: null, model: null, outputStyle: null, allowRules: [], denyRules: [] },
        local: { exists: true, fullPath: "", defaultMode: "acceptEdits", model: "claude-opus-5", outputStyle: null, allowRules: [], denyRules: [] },
        effectiveDefaultMode: "acceptEdits",
        effectiveDefaultModeSource: "local" as const,
        effectiveModel: "claude-opus-5",
        effectiveModelSource: "local" as const,
        effectiveOutputStyle: null,
        effectiveOutputStyleSource: "default" as const,
      },
      globalMcps: [
        { name: "qcc-risk", transport: "http", targetSummary: "https://qcc", group: "qcc" as const, scope: "global" as const, enabled: false },
        { name: "github", transport: "stdio", targetSummary: "npx", group: "general" as const, scope: "global" as const, enabled: true },
      ],
      projectMcps: [],
      sharedSettings: { exists: false, relativePath: "", fullPath: "", topLevelKeys: [], allowPermissionCount: 0, denyPermissionCount: 0, enabledPlugins: [], disabledMcpjsonServers: [] },
      localSettings: { exists: true, relativePath: "", fullPath: "", topLevelKeys: [], allowPermissionCount: 0, denyPermissionCount: 0, enabledPlugins: [], disabledMcpjsonServers: [] },
      claudeJsonExists: true,
    } as ProjectAiProfile;

    const payload = buildPresetPayloadFromProfile(mockProfile, "local", {
      mcp: true,
      skills: true,
      plugins: true,
      behavior: true,
    });
    expect(payload.disabledGlobalMcps).toEqual(["qcc-risk"]);
    expect(payload.skillOverrides).toEqual({ "audit-expert": "user-invocable-only" });
    expect(payload.pluginOverrides).toEqual({ "gflow@gflow-cli": false });
    expect(payload.defaultMode).toBe("acceptEdits");
    expect(payload.model).toBe("claude-opus-5");
  });
});
