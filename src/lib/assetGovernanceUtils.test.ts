import { describe, expect, it } from "vitest";
import type { GovernedMcpItem, GovernedSkillItem } from "../types";
import {
  computeMcpBatchSavings,
  computeSkillBatchSavings,
  filterAndSortMcps,
  filterAndSortSkills,
  formatDiskBytes,
  groupByCategory,
  governanceDistribution,
} from "./assetGovernanceUtils";

function makeSkill(partial: Partial<GovernedSkillItem>): GovernedSkillItem {
  return {
    dirName: "demo",
    name: "demo",
    description: "desc",
    repo: null,
    branch: null,
    autoCategory: "dev",
    effectiveCategory: "dev",
    categoryOverridden: false,
    customTags: [],
    ccSwitchEnabled: { claude: true, codex: true, agy: true, gemini: false },
    liveEnabled: { claude: true, codex: true, agy: true, gemini: false },
    agyExcluded: false,
    agyGhostLoaded: false,
    inCcSwitchDb: true,
    diskBytes: 1024 * 1024,
    fileCount: 3,
    estimatedTokens: 120,
    usage: {
      invokeCount: 0,
      mentionCount: 0,
      sessionCount: 0,
      lastUsedAt: null,
      scannedAt: "2026-12-22T00:00:00Z",
    },
    signals: ["zero_usage"],
    missingDeps: [],
    localSyncedAt: null,
    entryPath: "SKILL.md",
    ...partial,
  };
}

function makeMcp(partial: Partial<GovernedMcpItem>): GovernedMcpItem {
  return {
    name: "tavily",
    description: "search",
    sourceKind: "remote",
    transport: "http",
    targetSummary: "http://localhost:8080/mcp",
    autoCategory: "notes",
    effectiveCategory: "notes",
    categoryOverridden: false,
    customTags: [],
    ccSwitchEnabled: { claude: true, codex: true, agy: true, gemini: false },
    liveEnabled: { claude: true, codex: true, agy: true, gemini: false },
    inCcSwitchDb: true,
    estimatedTokens: 260,
    usage: {
      invokeCount: 5,
      mentionCount: 0,
      sessionCount: 3,
      lastUsedAt: "2026-12-20T00:00:00Z",
      scannedAt: "2026-12-22T00:00:00Z",
    },
    signals: [],
    possibleDuplicateOf: null,
    ...partial,
  };
}

describe("assetGovernanceUtils", () => {
  it("keeps chart buckets disjoint and aligned with their drill-down filters", () => {
    const skills = [
      makeSkill({ agyGhostLoaded: true }),
      makeSkill({ liveEnabled: { claude: false, codex: false, agy: false, gemini: false } }),
      makeSkill({}),
      makeSkill({ signals: [], usage: null }),
      makeSkill({ signals: [], usage: makeMcp({}).usage }),
    ];
    const opts = { category: "all", query: "", sort: "tokens_desc" } as const;
    const { health, consumers } = governanceDistribution(skills);
    expect(consumers).toHaveLength(4);
    for (const { key, value } of health) {
      expect(value).toBe(1);
      expect(filterAndSortSkills(skills, { ...opts, status: key })).toHaveLength(value);
    }
    expect(filterAndSortSkills(skills, { ...opts, status: "zero_usage" })).toHaveLength(3);
    expect(filterAndSortSkills(skills, { ...opts, status: "active" })).toHaveLength(4);
  });

  it("limits the resident ranking to the five largest enabled consumers", () => {
    const mcps = [40, 10, 50, 20, 60, 30].map(estimatedTokens => makeMcp({ estimatedTokens }));
    mcps.push(makeMcp({ estimatedTokens: 900, liveEnabled: {
      claude: false, codex: false, agy: false, gemini: false,
    } }));
    const { consumers, health } = governanceDistribution(mcps);
    expect(consumers.map(item => item.estimatedTokens)).toEqual([60, 50, 40, 30, 20]);
    for (const { key, value } of health) {
      if (key === "agy_ghost") expect(value).toBe(0);
      else expect(filterAndSortMcps(mcps, {
        category: "all", query: "", sort: "tokens_desc", status: key,
      })).toHaveLength(value);
    }
  });

  it("filters AGY ghost skills and computes batch release savings accurately", () => {
    const s1 = makeSkill({
      dirName: "ghost",
      name: "ghost",
      agyGhostLoaded: true,
      liveEnabled: { claude: false, codex: false, agy: true, gemini: false },
      estimatedTokens: 200,
      diskBytes: 4 * 1024 * 1024,
    });
    const s2 = makeSkill({
      dirName: "disabled",
      name: "disabled",
      liveEnabled: { claude: false, codex: false, agy: false, gemini: false },
      estimatedTokens: 500,
      diskBytes: 2 * 1024 * 1024,
    });
    const ghosts = filterAndSortSkills([s1, s2], {
      query: "",
      category: "all",
      status: "agy_ghost",
      sort: "invokes_asc",
    });
    expect(ghosts.map((s) => s.dirName)).toEqual(["ghost"]);

    // Only active items count toward token savings, while all selected count toward disk savings
    const savings = computeSkillBatchSavings([s1, s2], new Set(["ghost", "disabled"]));
    expect(savings.count).toBe(2);
    expect(savings.tokens).toBe(200);
    expect(savings.bytes).toBe(6 * 1024 * 1024);
    expect(formatDiskBytes(savings.bytes)).toBe("6.00 MB");
  });

  it("filters duplicate MCPs and groups items in canonical category order", () => {
    const m1 = makeMcp({
      name: "qcc-document",
      effectiveCategory: "finance",
      possibleDuplicateOf: "qcc-document-mcp",
      liveEnabled: { claude: false, codex: false, agy: false, gemini: false },
      signals: ["all_disabled", "possible_duplicate"],
      estimatedTokens: 450,
    });
    const m2 = makeMcp({ name: "codegraph", effectiveCategory: "dev", estimatedTokens: 260 });

    const dups = filterAndSortMcps([m1, m2], {
      query: "",
      category: "all",
      status: "duplicate",
      sort: "tokens_desc",
    });
    expect(dups.map((m) => m.name)).toEqual(["qcc-document"]);

    const grouped = groupByCategory([m1, m2]);
    expect(grouped.map((g) => g.category)).toEqual(["dev", "finance"]);

    const savings = computeMcpBatchSavings([m1, m2], new Set(["qcc-document", "codegraph"]));
    expect(savings).toEqual({ count: 2, tokens: 260 });
  });
});
