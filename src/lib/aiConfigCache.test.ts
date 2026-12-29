import { beforeEach, describe, expect, it } from "vitest";
import type { ProjectAgyProfile, ProjectAiProfile } from "../types";
import {
  clearAllAiConfigCaches,
  computeCrossEngineParity,
  getCachedAgyMarketplacePlugins,
  getCachedAgyProfile,
  getCachedClaudeProfile,
  setCachedAgyMarketplacePlugins,
  setCachedAgyProfile,
  setCachedClaudeProfile,
} from "./aiConfigCache";

function makeMinimalClaudeProfile(): ProjectAiProfile {
  return {
    globalMcps: [
      {
        name: "github",
        scope: "global",
        group: "general",
        transport: "stdio",
        targetSummary: "npx mcp-github",
        enabled: true,
        estimatedAlwaysOnTokens: 550,
      },
    ],
    localProjectMcps: [
      {
        name: "qcc-local",
        scope: "local",
        group: "qcc",
        transport: "http",
        targetSummary: "https://qcc.example/mcp",
        enabled: true,
        estimatedAlwaysOnTokens: 550,
      },
    ],
    projectMcps: [
      {
        name: "postgres",
        scope: "project",
        group: "project",
        transport: "stdio",
        targetSummary: "npx postgres-mcp",
        enabled: true,
        estimatedAlwaysOnTokens: 550,
      },
    ],
    dormantMcps: [],
    plugins: [],
    projectSkills: [
      {
        name: "audit-helper",
        dirName: "audit-helper",
        kind: "skill",
        description: "Audit helper",
        scope: "project",
        entryPath: "E:\\code\\demo\\.claude\\skills\\audit-helper\\SKILL.md",
        effectiveMode: "on",
        effectiveSource: "project",
        globalOverride: null,
        sharedOverride: null,
        localOverride: null,
        autoCategory: "audit",
        customTags: [],
        estimatedAlwaysOnTokens: 80,
      },
    ],
    globalSkills: [],
    projectCommands: [],
    globalCommands: [],
    projectAgents: [],
    globalAgents: [],
    projectWorkflows: [],
    globalWorkflows: [],
    behavior: {
      global: {
        exists: false,
        fullPath: "",
        defaultMode: null,
        model: null,
        outputStyle: null,
        allowRules: [],
        denyRules: [],
      },
      shared: {
        exists: false,
        fullPath: "",
        defaultMode: null,
        model: null,
        outputStyle: null,
        allowRules: [],
        denyRules: [],
      },
      local: {
        exists: false,
        fullPath: "",
        defaultMode: null,
        model: null,
        outputStyle: null,
        allowRules: [],
        denyRules: [],
      },
      effectiveDefaultMode: null,
      effectiveDefaultModeSource: "default",
      effectiveModel: null,
      effectiveModelSource: "default",
      effectiveOutputStyle: null,
      effectiveOutputStyleSource: "default",
    },
    hooks: [],
    instructionFiles: [],
    projectRules: [],
    globalRules: [],
    sharedSettings: {
      exists: false,
      relativePath: ".claude/settings.json",
      fullPath: "",
      topLevelKeys: [],
      allowPermissionCount: 0,
      denyPermissionCount: 0,
      enabledPlugins: [],
      disabledMcpjsonServers: [],
    },
    localSettings: {
      exists: false,
      relativePath: ".claude/settings.local.json",
      fullPath: "",
      topLevelKeys: [],
      allowPermissionCount: 0,
      denyPermissionCount: 0,
      enabledPlugins: [],
      disabledMcpjsonServers: [],
    },
    claudeJsonExists: true,
    contextBudget: undefined,
  };
}

function makeMinimalAgyProfile(): ProjectAgyProfile {
  return {
    projectPath: "E:\\code\\demo",
    cliStatus: { available: true, binaryPath: "agy.exe", version: "1.0.0" },
    hasGeminiMd: false,
    hasAgentsMd: false,
    hasClaudeMd: true,
    hasAgentsDir: true,
    projectMcpServers: [],
    globalMcpServers: [],
    projectMcpDetails: [
      {
        name: "agy-only-tool",
        scope: "project",
        group: "general",
        transport: "stdio",
        targetSummary: "node tool.js",
        enabled: true,
        estimatedTokens: 550,
        command: "node",
        args: ["tool.js"],
        url: null,
        envKeys: [],
        headerKeys: [],
        pluginName: "project-mcps",
      },
    ],
    globalMcpDetails: [
      {
        name: "github",
        scope: "global",
        group: "general",
        transport: "stdio",
        targetSummary: "npx mcp-github",
        enabled: true,
        estimatedTokens: 550,
        command: "npx",
        args: ["mcp-github"],
        url: null,
        envKeys: [],
        headerKeys: [],
        pluginName: null,
      },
    ],
    pluginMcpDetails: [],
    legacyProjectMcpCount: 0,
    legacyProjectMcpPath: null,
    projectMcpPluginName: "project-mcps",
    needsPluginMigration: false,
    legacyDisabledCount: 0,
    projectMcpPluginPath: "E:\\code\\demo\\.agents\\plugins\\project-mcps",
    projectMcpPluginEnabled: true,
    projectMcpGitExcluded: true,
    projectSkills: [],
    globalSkills: [],
    skillsManifests: [],
    skillShadowMap: {
      "my-skill": ["C:\\Users\\demo\\.gemini\\skills\\my-skill"],
    },
    plugins: [],
    hooks: [],
    rules: [],
    behavior: {
      isTrustedWorkspace: true,
      globalPermissionAllows: [],
      defaultModel: "default",
      defaultMode: "default",
      defaultEffort: "medium",
      configJsonPath: "~/.gemini/config/config.json",
      cliSettingsPath: "~/.gemini/settings.json",
    },
    contextBudget: {
      rulesTokens: 0,
      rulesBudgetLimit: 20000,
      skillsTokens: 0,
      activeSkillsCount: 0,
      excludedSkillsCount: 0,
      mcpTokens: 1100,
      activeMcpCount: 2,
      totalTokens: 1100,
    },
    claudeSyncableMcps: [
      {
        name: "legacy-sse",
        sourceScope: "global",
        group: "finance",
        transport: "sse",
        targetSummary: "https://sse.example",
        supportedByAgy: false,
        unsupportedReason: "AGY 不支持 SSE",
        existsInAgyGlobal: false,
        existsInAgyProject: false,
        hasSecrets: false,
      },
    ],
    dormantCcSwitchMcps: [],
    claudeSyncableSkillsCount: 1,
    claudeSyncableMcpCount: 1,
  };
}

describe("aiConfigCache", () => {
  beforeEach(() => {
    clearAllAiConfigCaches();
  });

  it("caches Claude, AGY (case-insensitive path), and marketplace catalogs", () => {
    const claude = makeMinimalClaudeProfile();
    const agy = makeMinimalAgyProfile();

    expect(getCachedClaudeProfile("p1")).toBeNull();
    setCachedClaudeProfile("p1", claude);
    expect(getCachedClaudeProfile("p1")).toBe(claude);

    setCachedAgyProfile("E:\\Code\\Demo", agy);
    expect(getCachedAgyProfile("e:\\code\\demo")).toBe(agy);

    setCachedAgyMarketplacePlugins([]);
    expect(getCachedAgyMarketplacePlugins()).toEqual([]);

    clearAllAiConfigCaches();
    expect(getCachedClaudeProfile("p1")).toBeNull();
    expect(getCachedAgyProfile("E:\\Code\\Demo")).toBeNull();
    expect(getCachedAgyMarketplacePlugins()).toBeNull();
  });

  it("computes cross-engine parity drift accurately", () => {
    const claude = makeMinimalClaudeProfile();
    const agy = makeMinimalAgyProfile();

    expect(computeCrossEngineParity(null, agy)).toBeNull();
    expect(computeCrossEngineParity(claude, null)).toBeNull();

    const parity = computeCrossEngineParity(claude, agy);
    expect(parity).not.toBeNull();
    expect(parity!.claudeOnlyProjectMcps).toEqual(["postgres", "qcc-local"]);
    expect(parity!.agyOnlyProjectMcps).toEqual(["agy-only-tool"]);
    expect(parity!.unsupportedSseMcps).toEqual(["legacy-sse"]);
    expect(parity!.claudeOnlyProjectSkills).toEqual(["audit-helper"]);
    expect(parity!.agyShadowSkillCount).toBe(1);
    expect(parity!.missingGeminiLink).toBe(true);
  });
});
