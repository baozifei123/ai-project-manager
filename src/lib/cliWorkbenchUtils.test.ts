import { describe, expect, it } from "vitest";
import {
  assessCliWriteRisk,
  buildArmoryCards,
  buildMultiCliTaskPrompt,
  tokenizeCliArgs,
} from "./cliWorkbenchUtils";
import type { CliToolboxOverview } from "../types";

describe("cliWorkbenchUtils", () => {
  it("tokenizes CLI args preserving quoted paths and flags", () => {
    expect(tokenizeCliArgs('project list --stage active --json')).toEqual([
      "project",
      "list",
      "--stage",
      "active",
      "--json",
    ]);
    expect(
      tokenizeCliArgs('import "E:\\code\\my folder\\a.pdf" --tag \'high priority\'')
    ).toEqual(["import", "E:\\code\\my folder\\a.pdf", "--tag", "high priority"]);
  });

  it("classifies read-only vs mutating CLI invocations accurately", () => {
    expect(assessCliWriteRisk(["project", "list", "--json"]).isMutating).toBe(false);
    expect(assessCliWriteRisk(["delete", "--help"]).isMutating).toBe(false);

    const risk = assessCliWriteRisk(["project", "remove", "foo"]);
    expect(risk.isMutating).toBe(true);
    expect(risk.hasDryRun).toBe(false);
    expect(risk.matchedTokens).toContain("remove");

    const dry = assessCliWriteRisk(["sync", "--dry-run"]);
    expect(dry.isMutating).toBe(true);
    expect(dry.hasDryRun).toBe(true);
  });

  it("merges bound project CLIs, skill-backed local bins and available third-party CLIs without duplicates", () => {
    const overview: CliToolboxOverview = {
      localBinDir: "C:/Users/test/.local/bin",
      probedVersions: false,
      checkedAt: "2026-12-15T00:00:00Z",
      projectClis: [
        {
          projectId: "p1",
          projectName: "AI项目管理器",
          projectPath: "E:/code/AI项目管理器",
          config: { command: "aipm" },
          status: "ready",
          binaryPath: "C:/Users/test/.local/bin/aipm.exe",
          binaryMtimeTs: 100,
          lastCommitTs: 90,
          staleSeconds: null,
          version: "2.13.0",
          probeError: null,
          skillFound: true,
          skillName: "aipm",
          skillPath: "C:/Users/test/.cc-switch/skills/aipm/SKILL.md",
          summary: "操控 AI 项目管理器",
          missingEngines: ["codex"],
        },
      ],
      unboundCustomBins: [
        {
          name: "cfa.cmd",
          command: "cfa",
          path: "C:/Users/test/.local/bin/cfa.cmd",
          sizeBytes: 150,
          mtimeTs: 100,
          isSystemTool: false,
          matchedSkillName: "cfa-workpaper-cli",
          matchedSkillPath: "C:/Users/test/.cc-switch/skills/cfa-workpaper-cli/SKILL.md",
          summary: "操作 CF-A 底稿",
          missingEngines: ["claude", "codex"],
          version: null,
        },
        {
          name: "random.exe",
          command: "random",
          path: "C:/Users/test/.local/bin/random.exe",
          sizeBytes: 100,
          mtimeTs: 100,
          isSystemTool: false,
          matchedSkillName: null,
          matchedSkillPath: null,
          version: null,
        },
      ],
      systemBins: [],
      thirdPartyCliSkills: [
        {
          skillName: "tb-cli",
          skillPath: "C:/Users/test/.cc-switch/skills/tb-cli/SKILL.md",
          inferredCommand: "tb-cli",
          available: true,
          binaryPath: "C:/tb-cli.exe",
          summary: "中汇试算 TB 引擎",
          missingEngines: ["claude"],
          version: null,
        },
        {
          skillName: "orca-cli",
          skillPath: "C:/Users/test/.cc-switch/skills/orca-cli/SKILL.md",
          inferredCommand: "orca",
          available: false,
          binaryPath: null,
          version: null,
        },
      ],
    };

    const cards = buildArmoryCards(overview, new Set(), ["claude", "codex", "agy"]);
    expect(cards.map((c) => c.command)).toEqual(["aipm", "cfa", "tb-cli"]);
    // Unavailable third-party (orca) and skill-less local bin (random) stay in Maintenance Drawer
    expect(cards.find((c) => c.command === "random")).toBeUndefined();
    expect(cards.find((c) => c.command === "orca")).toBeUndefined();
  });

  it("builds multi-CLI AI task prompt including skill paths and guardrails", () => {
    const prompt = buildMultiCliTaskPrompt(
      [
        {
          id: "tp:tb-cli",
          command: "tb-cli",
          title: "tb-cli",
          kind: "third_party",
          available: true,
          status: "ready",
          summary: "试算表体检",
          version: null,
          binaryPath: "C:/tb-cli.exe",
          skillName: "tb-cli",
          skillPath: "C:/skills/tb-cli/SKILL.md",
          skillFound: true,
          skillStale: false,
          engineVisibility: [],
          missingEngines: [],
        },
      ],
      "体检当前项目的试算表"
    );
    expect(prompt).toContain("`tb-cli`");
    expect(prompt).toContain("C:/skills/tb-cli/SKILL.md");
    expect(prompt).toContain("--dry-run");
    expect(prompt).toContain("体检当前项目的试算表");
  });
});
