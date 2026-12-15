import type {
  CliToolboxOverview,
  DiscoveredLocalBinEntry,
  ProjectCliEntry,
  SkillEngineVisibility,
  ThirdPartyCliSkillEntry,
} from "../types";

export interface CliArmoryCard {
  id: string;
  command: string;
  title: string;
  kind: "project" | "third_party" | "local_skill";
  available: boolean;
  status: "ready" | "stale" | "missing";
  staleSeconds?: number | null;
  summary: string | null;
  version: string | null;
  binaryPath: string | null;
  projectId?: string | null;
  projectName?: string | null;
  projectPath?: string | null;
  installCommand?: string | null;
  skillName: string | null;
  skillPath: string | null;
  skillFound: boolean;
  skillStale: boolean;
  engineVisibility: SkillEngineVisibility[];
  missingEngines: string[];
  supportsJson?: boolean | null;
  supportsDryRun?: boolean | null;
  maturityScore?: number;
  projectEntry?: ProjectCliEntry;
  thirdPartyEntry?: ThirdPartyCliSkillEntry;
  localBinEntry?: DiscoveredLocalBinEntry;
}

const MUTATING_TOKENS = new Set([
  "delete",
  "del",
  "rm",
  "remove",
  "clean",
  "cleanup",
  "purge",
  "prune",
  "wipe",
  "reset",
  "drop",
  "destroy",
  "kill",
  "stop",
  "push",
  "post",
  "apply",
  "write",
  "import",
  "restore",
  "sync",
  "migrate",
  "submit",
  "unbind",
  "archive",
  "hide",
  "reinstall",
  "install",
  "update",
  "upgrade",
  "edit",
  "set",
  "patch",
  "modify",
  "rename",
  "move",
  "mv",
]);

/**
 * Splits a CLI argument string into an argv array, honoring single and double quotes.
 */
export function tokenizeCliArgs(raw: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    args.push(current);
  }
  return args;
}

/**
 * Detects whether a CLI invocation looks like a mutating/destructive write action
 * that does not currently include a `--dry-run` or `--help` safeguard.
 */
export function assessCliWriteRisk(args: string[]): {
  isMutating: boolean;
  hasDryRun: boolean;
  matchedTokens: string[];
} {
  const lowerArgs = args.map((a) => a.trim().toLowerCase()).filter(Boolean);
  if (lowerArgs.includes("--help") || lowerArgs.includes("-h") || lowerArgs.includes("--version")) {
    return { isMutating: false, hasDryRun: false, matchedTokens: [] };
  }
  const hasDryRun =
    lowerArgs.includes("--dry-run") ||
    lowerArgs.includes("--dryrun") ||
    lowerArgs.includes("--preview") ||
    lowerArgs.includes("-n");

  const matched: string[] = [];
  for (const tok of lowerArgs) {
    if (tok.startsWith("-")) continue;
    const parts = tok.split(/[-_:]/);
    if (MUTATING_TOKENS.has(tok) || parts.some((p) => MUTATING_TOKENS.has(p))) {
      if (!matched.includes(tok)) matched.push(tok);
    }
  }
  return {
    isMutating: matched.length > 0,
    hasDryRun,
    matchedTokens: matched,
  };
}

/**
 * Builds the unified capability cards for Tab 1 (AI Armory):
 * includes all bound project CLIs, available third-party CLI skills, and ~/.local/bin tools that already have a Skill.
 * Noise (system bins, ignored bins, skill-less unbound tools, unavailable third-party skills) stays in the Maintenance Drawer.
 */
export function buildArmoryCards(
  overview: CliToolboxOverview | null,
  ignoredCommands: Set<string>,
  enabledEngines: string[] = ["claude", "codex", "agy"]
): CliArmoryCard[] {
  if (!overview) return [];
  const activeEngineSet = new Set<string>(
    enabledEngines.filter((e) => e === "claude" || e === "codex" || e === "agy")
  );
  const filterMissing = (missing?: string[]) =>
    (missing ?? []).filter((e) =>
      activeEngineSet.size === 0 ? true : activeEngineSet.has(e)
    );

  const cards: CliArmoryCard[] = [];
  const seenCmds = new Set<string>();

  for (const p of overview.projectClis) {
    const key = p.config.command.trim().toLowerCase();
    seenCmds.add(key);
    cards.push({
      id: `proj:${p.projectId}`,
      command: p.config.command,
      title: p.projectName,
      kind: "project",
      available: p.status !== "missing",
      status: p.status,
      staleSeconds: p.staleSeconds,
      summary: p.summary ?? null,
      version: p.version,
      binaryPath: p.binaryPath,
      projectId: p.projectId,
      projectName: p.projectName,
      projectPath: p.projectPath,
      installCommand: p.config.installCommand ?? null,
      skillName: p.skillName ?? p.config.skillName ?? null,
      skillPath: p.skillPath,
      skillFound: p.skillFound,
      skillStale: Boolean(p.skillStale),
      engineVisibility: p.engineVisibility ?? [],
      missingEngines: filterMissing(p.missingEngines),
      supportsJson: p.supportsJson,
      supportsDryRun: p.supportsDryRun,
      maturityScore: p.maturityScore,
      projectEntry: p,
    });
  }

  // ~/.local/bin tools that already have a paired Skill (e.g. aipm / cfa / audit-ledger before binding)
  for (const b of overview.unboundCustomBins) {
    const key = b.command.trim().toLowerCase();
    if (seenCmds.has(key) || ignoredCommands.has(key) || !b.matchedSkillName) continue;
    seenCmds.add(key);
    cards.push({
      id: `local:${b.command}`,
      command: b.command,
      title: b.matchedSkillName,
      kind: "local_skill",
      available: true,
      status: "ready",
      summary: b.summary ?? null,
      version: b.version,
      binaryPath: b.path,
      skillName: b.matchedSkillName,
      skillPath: b.matchedSkillPath,
      skillFound: true,
      skillStale: false,
      engineVisibility: b.engineVisibility ?? [],
      missingEngines: filterMissing(b.missingEngines),
      localBinEntry: b,
    });
  }

  // Available third-party / PATH CLI skills (e.g. tb-cli, invoice-cli, officecli, obsidian, dreamina-canvas)
  for (const tp of overview.thirdPartyCliSkills) {
    if (!tp.available) continue;
    const key = tp.inferredCommand.trim().toLowerCase();
    if (seenCmds.has(key) || ignoredCommands.has(key)) continue;
    seenCmds.add(key);
    cards.push({
      id: `tp:${tp.skillName}`,
      command: tp.inferredCommand,
      title: tp.skillName,
      kind: "third_party",
      available: true,
      status: "ready",
      summary: tp.summary ?? null,
      version: tp.version,
      binaryPath: tp.binaryPath,
      skillName: tp.skillName,
      skillPath: tp.skillPath,
      skillFound: true,
      skillStale: false,
      engineVisibility: tp.engineVisibility ?? [],
      missingEngines: filterMissing(tp.missingEngines),
      thirdPartyEntry: tp,
    });
  }

  return cards;
}

/**
 * Builds a structured prompt to launch an AI engine equipped with 1 or more selected CLI tools.
 */
export function buildMultiCliTaskPrompt(
  selectedCards: CliArmoryCard[],
  taskText: string
): string {
  const cleanTask = taskText.trim();
  const toolLines = selectedCards.map((c) => {
    const parts = [`- \`${c.command}\`（${c.title}）`];
    if (c.summary) parts.push(`：${c.summary}`);
    if (c.skillPath) parts.push(`；先阅读 Skill 手册：\`${c.skillPath}\``);
    return parts.join("");
  });

  return [
    "请使用以下本机命令行工具（CLI）协作完成任务：",
    ...toolLines,
    "",
    "执行要求：",
    "1. 调用前先遵循对应 `SKILL.md` 规范，优先使用 `--json` 读取结构化信息；",
    "2. 涉及写入、批量修改或不可逆操作时，优先用 `--dry-run` 预演并汇报影响范围；",
    "3. 完成后给出简洁的结果摘要与关键数据。",
    "",
    `目标任务：${cleanTask || "请先检查上述工具当前状态，询问我接下来要执行的具体操作。"}`,
  ].join("\n");
}
