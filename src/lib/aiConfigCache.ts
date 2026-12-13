import type {
  AgyMarketplacePluginItem,
  ProjectAgyProfile,
  ProjectAiProfile,
} from "../types";

// Module-level SWR caches so switching Claude <-> AGY or Overview <-> AI Config renders in 0 ms.
const claudeProfileCache = new Map<string, ProjectAiProfile>();
const agyProfileCache = new Map<string, ProjectAgyProfile>();
let agyMarketplaceCache: AgyMarketplacePluginItem[] | null = null;

export function getCachedClaudeProfile(projectId: string): ProjectAiProfile | null {
  return claudeProfileCache.get(projectId) ?? null;
}

export function setCachedClaudeProfile(projectId: string, profile: ProjectAiProfile): void {
  claudeProfileCache.set(projectId, profile);
}

export function getCachedAgyProfile(projectPath: string): ProjectAgyProfile | null {
  return agyProfileCache.get(projectPath.toLowerCase()) ?? null;
}

export function setCachedAgyProfile(projectPath: string, profile: ProjectAgyProfile): void {
  agyProfileCache.set(projectPath.toLowerCase(), profile);
}

export function getCachedAgyMarketplacePlugins(): AgyMarketplacePluginItem[] | null {
  return agyMarketplaceCache;
}

export function setCachedAgyMarketplacePlugins(
  items: AgyMarketplacePluginItem[] | null
): void {
  agyMarketplaceCache = items;
}

export function clearAllAiConfigCaches(): void {
  claudeProfileCache.clear();
  agyProfileCache.clear();
  agyMarketplaceCache = null;
}

export interface CrossEngineParitySummary {
  claudeOnlyProjectMcps: string[];
  agyOnlyProjectMcps: string[];
  unsupportedSseMcps: string[];
  claudeOnlyProjectSkills: string[];
  agyShadowSkillCount: number;
  missingGeminiLink: boolean;
}

/**
 * Pure cross-engine drift analysis between Claude Code and Antigravity profiles for a project.
 */
export function computeCrossEngineParity(
  claude: ProjectAiProfile | null,
  agy: ProjectAgyProfile | null
): CrossEngineParitySummary | null {
  if (!claude || !agy) return null;

  const claudeProjMcpSet = new Map<string, string>();
  for (const m of [...claude.projectMcps, ...(claude.localProjectMcps ?? [])]) {
    if (m.enabled) claudeProjMcpSet.set(m.name.toLowerCase(), m.name);
  }
  const agyAllMcpSet = new Set<string>();
  for (const m of [...agy.projectMcpDetails, ...agy.globalMcpDetails]) {
    if (m.enabled) agyAllMcpSet.add(m.name.toLowerCase());
  }

  const claudeOnlyProjectMcps: string[] = [];
  for (const [low, orig] of claudeProjMcpSet) {
    if (!agyAllMcpSet.has(low)) claudeOnlyProjectMcps.push(orig);
  }

  const claudeAllMcpSet = new Set<string>();
  for (const m of [
    ...claude.globalMcps,
    ...claude.projectMcps,
    ...(claude.localProjectMcps ?? []),
  ]) {
    if (m.enabled) claudeAllMcpSet.add(m.name.toLowerCase());
  }
  const agyOnlyProjectMcps: string[] = agy.projectMcpDetails
    .filter((m) => m.enabled && !claudeAllMcpSet.has(m.name.toLowerCase()))
    .map((m) => m.name);

  const unsupportedSseMcps = agy.claudeSyncableMcps
    .filter((m) => !m.supportedByAgy && m.transport === "sse")
    .map((m) => m.name);

  const agyProjSkills = new Set(agy.projectSkills.map((s) => s.dirName.toLowerCase()));
  const claudeOnlyProjectSkills = claude.projectSkills
    .filter((s) => !agyProjSkills.has(s.dirName.toLowerCase()))
    .map((s) => s.dirName);

  const agyShadowSkillCount = Object.keys(agy.skillShadowMap ?? {}).length;
  const missingGeminiLink = agy.hasClaudeMd && !agy.hasGeminiMd && !agy.hasAgentsMd;

  return {
    claudeOnlyProjectMcps,
    agyOnlyProjectMcps,
    unsupportedSseMcps,
    claudeOnlyProjectSkills,
    agyShadowSkillCount,
    missingGeminiLink,
  };
}
