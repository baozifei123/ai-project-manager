import type {
  ShipLogEvent,
  ShowcaseCategory,
  ShowcaseInclusion,
  ShowcaseItem,
  ShowcaseItemKind,
  ShowcaseSnapshot,
  ShowcaseSummary,
} from "../types";

export type ShowcaseViewMode = "board" | "shelf" | "timeline";
export type ShowcaseSortBy = "maturity" | "recent" | "depth" | "name";
export type ShowcaseShelfGroupBy = "track" | "category";
export type ShowcaseExportPreset = "portfolio" | "work";

export interface ShowcaseCategoryMeta {
  id: ShowcaseCategory;
  label: string;
  shortLabel: string;
  badgeClass: string;
}

export const SHOWCASE_CATEGORIES: ShowcaseCategoryMeta[] = [
  {
    id: "desktop",
    label: "桌面应用",
    shortLabel: "桌面",
    badgeClass:
      "border-sky-500/25 bg-sky-500/10 text-sky-700 dark:text-sky-300",
  },
  {
    id: "cli",
    label: "CLI 工具",
    shortLabel: "CLI",
    badgeClass:
      "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  },
  {
    id: "skill",
    label: "AI Skill",
    shortLabel: "Skill",
    badgeClass:
      "border-violet-500/25 bg-violet-500/10 text-violet-700 dark:text-violet-300",
  },
  {
    id: "office",
    label: "办公与表格工具",
    shortLabel: "办公",
    badgeClass:
      "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  },
  {
    id: "web",
    label: "Web 应用",
    shortLabel: "Web",
    badgeClass:
      "border-indigo-500/25 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300",
  },
  {
    id: "automation",
    label: "自动化与脚本",
    shortLabel: "脚本",
    badgeClass:
      "border-teal-500/25 bg-teal-500/10 text-teal-700 dark:text-teal-300",
  },
  {
    id: "knowledge",
    label: "方法论与知识库",
    shortLabel: "知识库",
    badgeClass:
      "border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300",
  },
];

const CATEGORY_MAP = new Map(SHOWCASE_CATEGORIES.map((c) => [c.id, c]));

export function getShowcaseCategoryMeta(
  category: ShowcaseCategory | string
): ShowcaseCategoryMeta {
  return (
    CATEGORY_MAP.get(category as ShowcaseCategory) ?? SHOWCASE_CATEGORIES[5]
  );
}

export function getPitchSourceLabel(source: ShowcaseItem["pitchSource"]): string {
  switch (source) {
    case "manual":
      return "手写定位";
    case "package_json":
      return "自动提取自 package.json";
    case "cargo_toml":
      return "自动提取自 Cargo.toml";
    case "pyproject":
      return "自动提取自 pyproject.toml";
    case "readme":
      return "自动提取自 README";
    case "skill_md":
      return "自动提取自 SKILL.md";
    case "focus":
      return "兜底自当前焦点";
    default:
      return "暂未提取到简介";
  }
}

export interface AllTimeShowcaseMetrics {
  activeCount: number;
  releasedCount: number;
  totalCommits: number;
  totalDoneChanges: number;
}

/**
 * Computes all-time delivery/iteration summary metrics across included showcase items,
 * used when the date range is `"all"` (`snapshot.isAllTime === true`).
 */
export function computeAllTimeShowcaseMetrics(
  items: ShowcaseItem[]
): AllTimeShowcaseMetrics {
  let activeCount = 0;
  let releasedCount = 0;
  let totalCommits = 0;
  let totalDoneChanges = 0;

  for (const it of items) {
    if (!it.isIncluded) continue;
    const isReleased =
      it.tagCount > 0 ||
      it.releaseArtifactCount > 0 ||
      Boolean(it.latestVersion?.trim());
    const isActive =
      isReleased ||
      it.totalCommits > 0 ||
      it.lifetimeDoneChanges > 0 ||
      it.lifetimeProgress > 0 ||
      it.itemKind === "cli" ||
      it.itemKind === "skill" ||
      Boolean(it.lastShippedTs);

    if (isActive) activeCount += 1;
    if (isReleased) releasedCount += 1;
    totalCommits += it.totalCommits;
    totalDoneChanges += it.lifetimeDoneChanges;
  }

  return {
    activeCount,
    releasedCount,
    totalCommits,
    totalDoneChanges,
  };
}

export function isItemActiveInPeriod(item: ShowcaseItem): boolean {
  return (
    item.isNewInPeriod ||
    item.hasReleaseInPeriod ||
    item.hasIterationInPeriod
  );
}

export function getPeriodBadgeText(item: ShowcaseItem): string | null {
  if (item.isNewInPeriod) return "本期新增";
  if (item.hasReleaseInPeriod) return "本期发版";
  if (item.hasIterationInPeriod) return "本期迭代";
  return null;
}

export function formatShortDate(ts: number | null | undefined): string {
  if (!ts || ts <= 0) return "—";
  const d = new Date(ts * 1000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface OptimisticShowcasePatch {
  itemKey: string;
  itemKind?: ShowcaseItemKind;
  inclusion?: ShowcaseInclusion;
  isFlagship?: boolean;
  category?: ShowcaseCategory | null;
  pitch?: string | null;
  highlights?: string[];
  groupName?: string | null;
  coverDataUrl?: string | null;
}

function recomputeShowcaseSummary(
  items: ShowcaseItem[],
  shipLogCount: number
): ShowcaseSummary {
  const byCategory: Record<string, number> = {};
  const byKind: Record<string, number> = {};
  let totalIncluded = 0;
  let flagshipCount = 0;
  let newInPeriodCount = 0;
  let upgradedInPeriodCount = 0;
  let excludedCount = 0;
  let candidateCount = 0;
  let withArtifactCount = 0;
  let withCliCount = 0;
  let withSkillCount = 0;

  for (const it of items) {
    if (it.isIncluded) {
      totalIncluded += 1;
      if (it.isFlagship) flagshipCount += 1;
      if (it.isNewInPeriod) {
        newInPeriodCount += 1;
      } else if (it.hasReleaseInPeriod || it.hasIterationInPeriod) {
        upgradedInPeriodCount += 1;
      }
      if (it.releaseArtifactCount > 0) withArtifactCount += 1;
      if (it.hasCompanionCli) withCliCount += 1;
      if (it.skillCount > 0) withSkillCount += 1;
      byCategory[it.category] = (byCategory[it.category] ?? 0) + 1;
      byKind[it.itemKind] = (byKind[it.itemKind] ?? 0) + 1;
    } else if (it.inclusion === "exclude") {
      excludedCount += 1;
    } else {
      candidateCount += 1;
    }
  }

  return {
    totalIncluded,
    flagshipCount,
    newInPeriodCount,
    upgradedInPeriodCount,
    excludedCount,
    candidateCount,
    withArtifactCount,
    withCliCount,
    withSkillCount,
    totalMilestones: shipLogCount,
    byCategory,
    byKind,
  };
}

/**
 * Applies a 0ms optimistic mutation directly onto the in-memory `ShowcaseSnapshot`
 * so removing, including, starring, or editing an item updates every view instantaneously.
 */
export function applyOptimisticShowcasePatch(
  snapshot: ShowcaseSnapshot,
  patch: OptimisticShowcasePatch
): ShowcaseSnapshot {
  let found = false;
  let nextItems = snapshot.items.map((it) => {
    if (it.itemKey !== patch.itemKey) return it;
    found = true;

    const inclusion = patch.inclusion ?? it.inclusion;
    const isIncluded =
      inclusion === "include"
        ? true
        : inclusion === "exclude"
        ? false
        : it.itemKind === "skill"
        ? false
        : it.autoQualified;
    const isFlagship = isIncluded
      ? patch.isFlagship !== undefined
        ? patch.isFlagship
        : it.isFlagship
      : false;

    const categoryOverridden =
      patch.category === undefined
        ? it.categoryOverridden
        : patch.category !== null;
    const category =
      patch.category === undefined
        ? it.category
        : patch.category ?? it.inferredCategory;

    let pitch = it.pitch;
    let pitchSource = it.pitchSource;
    if (patch.pitch !== undefined) {
      const trimmed = (patch.pitch ?? "").trim();
      if (trimmed.length > 0) {
        pitch = trimmed;
        pitchSource = "manual";
      } else {
        pitch = it.autoPitch ?? "";
        pitchSource = it.autoPitch ? "readme" : "none";
      }
    }

    const highlights = patch.highlights ?? it.highlights;
    const groupName =
      patch.groupName === undefined ? it.groupName : patch.groupName;
    const coverDataUrl =
      patch.coverDataUrl === undefined ? it.coverDataUrl : patch.coverDataUrl;

    return {
      ...it,
      inclusion,
      isIncluded,
      isFlagship,
      category,
      categoryOverridden,
      pitch,
      pitchSource,
      highlights,
      groupName,
      coverDataUrl,
    };
  });

  // Update standalone skill candidate flag & synthesize item immediately on opt-in
  let nextSkillCandidates = snapshot.skillCandidates;
  if (patch.itemKey.startsWith("skill:") && patch.inclusion !== undefined) {
    const skillLower = patch.itemKey.slice("skill:".length).toLowerCase();
    const included = patch.inclusion === "include";
    nextSkillCandidates = snapshot.skillCandidates.map((sk) =>
      sk.skillName.toLowerCase() === skillLower
        ? { ...sk, alreadyIncluded: included }
        : sk
    );

    if (!found && included) {
      const cand = snapshot.skillCandidates.find(
        (sk) => sk.skillName.toLowerCase() === skillLower
      );
      if (cand) {
        const synthetic: ShowcaseItem = {
          itemKey: patch.itemKey,
          itemKind: "skill",
          projectId: null,
          cliCommand: null,
          skillName: cand.skillName,
          title: cand.skillName,
          groupName: "AI Skills",
          stage: null,
          valueTier: null,
          inclusion: "include",
          autoQualified: false,
          autoQualifyReasons: ["手动收录自研 Skill"],
          isIncluded: true,
          isFlagship: Boolean(patch.isFlagship),
          isNonWorkGroup: false,
          category: "skill",
          inferredCategory: "skill",
          categoryOverridden: false,
          pitch: cand.summary ?? "",
          autoPitch: cand.summary ?? null,
          pitchSource: cand.summary ? "skill_md" : "none",
          highlights: [],
          coverImage: null,
          coverDataUrl: null,
          latestVersion: null,
          releaseArtifactCount: 0,
          artifacts: [],
          hasCompanionCli: false,
          companionCliCommand: null,
          companionCliMaturity: null,
          pairedSkillName: cand.skillName,
          skillCount: 1,
          githubUrl: null,
          deliveryDirPath: cand.skillPath,
          projectPath: null,
          installCommand: null,
          runCommand: null,
          maturityScore: 55,
          maturityGrade: "C",
          maturityFactors: [],
          totalCommits: 0,
          lifetimeDoneChanges: 0,
          lifetimeProgress: 0,
          periodCommits: 0,
          periodCompletedChanges: 0,
          periodProgress: 0,
          isNewInPeriod: false,
          hasReleaseInPeriod: false,
          hasIterationInPeriod: false,
          lastShippedTs: Math.floor(Date.now() / 1000),
          firstSeenTs: Math.floor(Date.now() / 1000),
          tagCount: 0,
        };
        nextItems = [...nextItems, synthetic];
      }
    }
  }

  return {
    ...snapshot,
    items: nextItems,
    skillCandidates: nextSkillCandidates,
    summary: recomputeShowcaseSummary(nextItems, snapshot.shipLog.length),
  };
}

export function selectFlagshipItems(items: ShowcaseItem[]): {
  items: ShowcaseItem[];
  isAutoSelected: boolean;
} {
  const included = items.filter((i) => i.isIncluded);
  const pinned = included.filter((i) => i.isFlagship);
  if (pinned.length > 0) {
    return {
      items: pinned.sort(
        (a, b) =>
          b.maturityScore - a.maturityScore ||
          (b.lastShippedTs ?? 0) - (a.lastShippedTs ?? 0)
      ),
      isAutoSelected: false,
    };
  }
  const autoTop = [...included]
    .sort(
      (a, b) =>
        b.maturityScore - a.maturityScore ||
        b.releaseArtifactCount - a.releaseArtifactCount ||
        (b.lastShippedTs ?? 0) - (a.lastShippedTs ?? 0)
    )
    .slice(0, 3);
  return { items: autoTop, isAutoSelected: true };
}

export interface ShowcaseFilterOptions {
  category: ShowcaseCategory | "all";
  group: string; // "all" | "__ungrouped__" | groupName
  periodOnly: boolean;
  excludeNonWork: boolean;
  search: string;
  sortBy: ShowcaseSortBy;
}

export function filterAndSortShowcaseItems(
  items: ShowcaseItem[],
  opts: ShowcaseFilterOptions
): ShowcaseItem[] {
  const q = opts.search.trim().toLowerCase();
  const filtered = items
    .filter((it) => it.isIncluded)
    .filter((it) => !opts.excludeNonWork || !it.isNonWorkGroup)
    .filter((it) => opts.category === "all" || it.category === opts.category)
    .filter((it) => {
      if (opts.group === "all") return true;
      const g = it.groupName?.trim() || "";
      if (opts.group === "__ungrouped__") return g.length === 0;
      return g === opts.group;
    })
    .filter((it) => !opts.periodOnly || isItemActiveInPeriod(it))
    .filter((it) => {
      if (!q) return true;
      const haystack = [
        it.title,
        it.pitch,
        it.groupName ?? "",
        it.latestVersion ?? "",
        it.companionCliCommand ?? "",
        it.pairedSkillName ?? "",
        ...it.highlights,
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });

  return filtered.sort((a, b) => {
    if (opts.sortBy === "recent") {
      return (
        (b.lastShippedTs ?? 0) - (a.lastShippedTs ?? 0) ||
        b.maturityScore - a.maturityScore ||
        a.title.localeCompare(b.title, "zh-CN")
      );
    }
    if (opts.sortBy === "depth") {
      const da = a.totalCommits + a.lifetimeDoneChanges * 3 + a.releaseArtifactCount * 5;
      const db = b.totalCommits + b.lifetimeDoneChanges * 3 + b.releaseArtifactCount * 5;
      return db - da || b.maturityScore - a.maturityScore;
    }
    if (opts.sortBy === "name") {
      return a.title.localeCompare(b.title, "zh-CN");
    }
    // default: maturity (flagships stay slightly prioritized on tie)
    return (
      Number(b.isFlagship) - Number(a.isFlagship) ||
      b.maturityScore - a.maturityScore ||
      (b.lastShippedTs ?? 0) - (a.lastShippedTs ?? 0) ||
      a.title.localeCompare(b.title, "zh-CN")
    );
  });
}

export interface ShowcaseShelfGroup {
  key: string;
  label: string;
  items: ShowcaseItem[];
}

export function groupShowcaseItems(
  items: ShowcaseItem[],
  by: ShowcaseShelfGroupBy
): ShowcaseShelfGroup[] {
  const map = new Map<string, ShowcaseShelfGroup>();
  for (const it of items) {
    if (by === "category") {
      const meta = getShowcaseCategoryMeta(it.category);
      const cur = map.get(meta.id) ?? {
        key: meta.id,
        label: meta.label,
        items: [],
      };
      cur.items.push(it);
      map.set(meta.id, cur);
    } else {
      const label = it.groupName?.trim() || "未分类";
      const cur = map.get(label) ?? { key: label, label, items: [] };
      cur.items.push(it);
      map.set(label, cur);
    }
  }
  return Array.from(map.values()).sort(
    (a, b) => b.items.length - a.items.length || a.label.localeCompare(b.label, "zh-CN")
  );
}

export interface ShowcaseExportOptions {
  preset: ShowcaseExportPreset;
  periodOnly: boolean;
  includeGithub: boolean;
  includeShipLog: boolean;
  includeCovers: boolean;
  customTitle?: string;
}

export function selectExportShowcaseItems(
  snapshot: ShowcaseSnapshot,
  opts: Pick<ShowcaseExportOptions, "preset" | "periodOnly">
): ShowcaseItem[] {
  const applyPeriodOnly = opts.periodOnly && !snapshot.isAllTime;
  return snapshot.items
    .filter((it) => it.isIncluded)
    .filter((it) => opts.preset !== "work" || !it.isNonWorkGroup)
    .filter((it) => !applyPeriodOnly || isItemActiveInPeriod(it))
    .sort(
      (a, b) =>
        Number(b.isFlagship) - Number(a.isFlagship) ||
        b.maturityScore - a.maturityScore ||
        (b.lastShippedTs ?? 0) - (a.lastShippedTs ?? 0)
    );
}

export function selectExportShipLog(
  snapshot: ShowcaseSnapshot,
  includedItemKeys: Set<string>,
  periodOnly: boolean
): ShipLogEvent[] {
  const applyPeriodOnly = periodOnly && !snapshot.isAllTime;
  return snapshot.shipLog
    .filter((e) => includedItemKeys.has(e.itemKey))
    .filter((e) => !applyPeriodOnly || e.isInPeriod);
}

/**
 * Sanitized Markdown exporter:
 * Hard-strips local filesystem paths, Token/cost metrics, internal change items,
 * AI session logs, and excluded/hidden items.
 */
export function formatShowcaseMarkdown(
  snapshot: ShowcaseSnapshot,
  opts: ShowcaseExportOptions
): string {
  const items = selectExportShowcaseItems(snapshot, opts);
  const keys = new Set(items.map((i) => i.itemKey));
  const log = opts.includeShipLog
    ? selectExportShipLog(snapshot, keys, opts.periodOnly)
    : [];

  const defaultTitle =
    opts.preset === "work"
      ? "个人工具与交付成果清单（汇报版）"
      : "个人工具与作品成果墙";
  const heading = opts.customTitle?.trim() || defaultTitle;
  const rangeLabel = opts.periodOnly
    ? snapshot.isAllTime
      ? "全部历史"
      : `${snapshot.startDate} ~ ${snapshot.endDate}`
    : "全部累计成果";

  const lines: string[] = [
    `# ${heading}`,
    "",
    `- 统计口径：${rangeLabel} · 共收录 **${items.length}** 项成果（含安装包 **${
      items.filter((i) => i.releaseArtifactCount > 0).length
    }** 项 · 伴生 CLI **${
      items.filter((i) => i.hasCompanionCli).length
    }** 项 · 配套 Skill **${items.filter((i) => i.skillCount > 0).length}** 项）`,
    `- 隐私脱敏：已自动剥离本地目录路径、算力 Token/费用与内部开发明细${
      opts.preset === "work" ? "，并过滤个人实验/副业分组" : ""
    }`,
    "",
  ];

  if (items.length === 0) {
    lines.push("_当前筛选条件下暂无可展示成果。_");
    return lines.join("\n");
  }

  const { items: flagships } = selectFlagshipItems(items);
  if (flagships.length > 0 && !opts.periodOnly) {
    lines.push("## 代表作精选", "");
    for (const it of flagships) {
      const cat = getShowcaseCategoryMeta(it.category).label;
      const ver = it.latestVersion ? ` ${it.latestVersion}` : "";
      const pitch = it.pitch ? ` — ${it.pitch}` : "";
      lines.push(`- **${it.title}${ver}**（${cat}）${pitch}`);
    }
    lines.push("");
  }

  const groups = groupShowcaseItems(items, "track");
  for (const grp of groups) {
    lines.push(`## ${grp.label}（${grp.items.length}）`, "");
    for (const it of grp.items) {
      const badges: string[] = [getShowcaseCategoryMeta(it.category).label];
      if (it.latestVersion) badges.push(it.latestVersion);
      if (it.releaseArtifactCount > 0) badges.push("桌面/安装包");
      if (it.hasCompanionCli && it.companionCliCommand) {
        badges.push(`CLI: \`${it.companionCliCommand}\``);
      } else if (it.hasCompanionCli) {
        badges.push("CLI");
      }
      if (it.skillCount > 0) badges.push("AI Skill");

      const star = it.isFlagship ? "★ " : "";
      lines.push(`### ${star}${it.title}（${badges.join(" · ")}）`);
      if (it.pitch) {
        lines.push(`> ${it.pitch}`);
      }
      if (it.highlights.length > 0) {
        lines.push(`- 成果亮点：${it.highlights.join(" · ")}`);
      }
      if (opts.includeGithub && it.githubUrl) {
        lines.push(`- 项目地址：${it.githubUrl}`);
      }
      lines.push("");
    }
  }

  if (opts.includeShipLog && log.length > 0) {
    lines.push(`## 发版里程碑（最近 ${Math.min(log.length, 30)} 条）`, "");
    for (const ev of log.slice(0, 30)) {
      const ver = ev.version ? ` \`${ev.version}\`` : "";
      lines.push(`- **${ev.date}** · **${ev.itemTitle}**${ver} — ${ev.title}`);
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}

/**
 * Concise Markdown section for RetroModal's `briefing` mode.
 */
export function formatShowcaseBriefingSection(
  snapshot: ShowcaseSnapshot,
  excludeNonWork: boolean
): string {
  const periodItems = snapshot.isAllTime
    ? []
    : selectExportShowcaseItems(snapshot, {
        preset: excludeNonWork ? "work" : "portfolio",
        periodOnly: true,
      });
  const items =
    periodItems.length > 0
      ? periodItems
      : selectExportShowcaseItems(snapshot, {
          preset: excludeNonWork ? "work" : "portfolio",
          periodOnly: false,
        }).slice(0, 8);

  const lines: string[] = [
    periodItems.length > 0
      ? `## 本期交付成果清单（${periodItems.length} 项）`
      : `## 核心交付成果概览（Top ${items.length}）`,
  ];
  if (items.length === 0) {
    lines.push("- 暂无符合口径的成果项");
    return lines.join("\n");
  }
  for (const it of items) {
    const cat = getShowcaseCategoryMeta(it.category).label;
    const ver = it.latestVersion ? ` ${it.latestVersion}` : "";
    const status = getPeriodBadgeText(it);
    const extras: string[] = [];
    if (it.releaseArtifactCount > 0) extras.push("含安装包");
    if (it.hasCompanionCli) extras.push("含 CLI");
    if (it.skillCount > 0) extras.push("含 Skill");
    const extraStr = extras.length > 0 ? ` [${extras.join("/")}]` : "";
    const hl =
      it.highlights.length > 0 ? `；亮点：${it.highlights.join("、")}` : "";
    const pitch = it.pitch ? `：${it.pitch}` : "";
    lines.push(
      `- **${it.title}${ver}**（${cat}${status ? ` · ${status}` : ""}）${extraStr}${pitch}${hl}`
    );
  }
  return lines.join("\n");
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHttpUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
    return trimmed;
  }
  return null;
}

/**
 * Generates a 100% self-contained, zero-dependency single-file HTML portfolio board
 * with dark/light theme switch, category & track filtering, search, inline base64 covers,
 * optional Ship Log view, and print-friendly layout.
 */
export function formatShowcaseHtml(
  snapshot: ShowcaseSnapshot,
  opts: ShowcaseExportOptions
): string {
  const items = selectExportShowcaseItems(snapshot, opts);
  const keys = new Set(items.map((i) => i.itemKey));
  const log = opts.includeShipLog
    ? selectExportShipLog(snapshot, keys, opts.periodOnly)
    : [];
  const { items: flagships } = selectFlagshipItems(items);

  const title =
    opts.customTitle?.trim() ||
    (opts.preset === "work" ? "工具与交付成果清单" : "个人工具与作品成果墙");
  const exportedDate = new Date().toISOString().slice(0, 10);

  const presentCategories = SHOWCASE_CATEGORIES.filter((c) =>
    items.some((i) => i.category === c.id)
  );

  const renderCard = (it: ShowcaseItem, isHero: boolean): string => {
    const catMeta = getShowcaseCategoryMeta(it.category);
    const coverHtml =
      opts.includeCovers && it.coverDataUrl
        ? `<div class="card-cover"><img src="${escapeHtml(
            it.coverDataUrl
          )}" alt="${escapeHtml(it.title)}" loading="lazy" /></div>`
        : "";
    const badges: string[] = [];
    if (it.releaseArtifactCount > 0) badges.push("安装包");
    if (it.hasCompanionCli) {
      badges.push(it.companionCliCommand ? `CLI · ${it.companionCliCommand}` : "CLI");
    }
    if (it.skillCount > 0) badges.push("AI Skill");
    const safeUrl = opts.includeGithub ? safeHttpUrl(it.githubUrl) : null;

    const highlightsHtml =
      it.highlights.length > 0
        ? `<div class="highlights">${it.highlights
            .map((h) => `<span class="hl-chip">${escapeHtml(h)}</span>`)
            .join("")}</div>`
        : "";

    const searchData = escapeHtml(
      [
        it.title,
        it.pitch,
        it.groupName ?? "",
        catMeta.label,
        it.latestVersion ?? "",
        ...it.highlights,
      ]
        .join(" ")
        .toLowerCase()
    );

    return `<article class="card${isHero ? " card-hero" : ""}" data-cat="${escapeHtml(
      it.category
    )}" data-search="${searchData}">
      ${coverHtml}
      <div class="card-body">
        <div class="card-top">
          <span class="cat-pill cat-${escapeHtml(it.category)}">${escapeHtml(
      catMeta.label
    )}</span>
          ${
            it.latestVersion
              ? `<span class="ver-pill">${escapeHtml(it.latestVersion)}</span>`
              : ""
          }
          ${
            it.isFlagship
              ? `<span class="star-pill">★ 代表作</span>`
              : ""
          }
        </div>
        <h3 class="card-title">${escapeHtml(it.title)}</h3>
        ${
          it.pitch
            ? `<p class="card-pitch">${escapeHtml(it.pitch)}</p>`
            : `<p class="card-pitch muted">已交付可用工具</p>`
        }
        ${highlightsHtml}
        <div class="card-foot">
          <div class="stack-badges">
            ${
              it.groupName
                ? `<span class="track-pill">${escapeHtml(it.groupName)}</span>`
                : ""
            }
            ${badges
              .map((b) => `<span class="stack-pill">${escapeHtml(b)}</span>`)
              .join("")}
          </div>
          ${
            safeUrl
              ? `<a class="repo-link" href="${escapeHtml(
                  safeUrl
                )}" target="_blank" rel="noopener noreferrer">仓库 ↗</a>`
              : ""
          }
        </div>
      </div>
    </article>`;
  };

  const timelineHtml =
    log.length > 0
      ? `<section id="tab-timeline" class="section hidden">
          <div class="timeline">
            ${log
              .slice(0, 80)
              .map(
                (ev) => `<div class="tl-row">
                  <div class="tl-date">${escapeHtml(ev.date)}</div>
                  <div class="tl-dot tl-${escapeHtml(ev.eventKind)}"></div>
                  <div class="tl-content">
                    <div class="tl-head">
                      <strong>${escapeHtml(ev.itemTitle)}</strong>
                      ${
                        ev.version
                          ? `<span class="ver-pill">${escapeHtml(ev.version)}</span>`
                          : ""
                      }
                      <span class="cat-pill cat-${escapeHtml(ev.category)}">${escapeHtml(
                  getShowcaseCategoryMeta(ev.category).shortLabel
                )}</span>
                    </div>
                    <div class="tl-title">${escapeHtml(ev.title)}</div>
                    ${
                      ev.detail
                        ? `<div class="tl-detail">${escapeHtml(ev.detail)}</div>`
                        : ""
                    }
                  </div>
                </div>`
              )
              .join("")}
          </div>
        </section>`
      : "";

  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(title)}</title>
<style>
  :root {
    --bg: #f8fafc; --panel: #ffffff; --subtle: #f1f5f9;
    --text: #0f172a; --muted: #64748b; --border: #e2e8f0;
    --accent: #2563eb; --accent-soft: rgba(37,99,235,.09);
  }
  [data-theme="dark"] {
    --bg: #0b1120; --panel: #111827; --subtle: #1e293b;
    --text: #f1f5f9; --muted: #94a3b8; --border: #1f2937;
    --accent: #60a5fa; --accent-soft: rgba(96,165,250,.14);
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; background: var(--bg); color: var(--text); line-height: 1.55; }
  .wrap { max-width: 1180px; margin: 0 auto; padding: 32px 24px 64px; }
  header { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 16px; border-bottom: 1px solid var(--border); padding-bottom: 20px; margin-bottom: 24px; }
  h1 { margin: 0; font-size: 26px; letter-spacing: -0.02em; }
  .sub { margin-top: 6px; font-size: 13px; color: var(--muted); }
  .stats { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 14px; }
  .stat { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 8px 14px; font-size: 12px; color: var(--muted); }
  .stat strong { color: var(--text); font-size: 16px; margin-right: 4px; font-variant-numeric: tabular-nums; }
  .btn { cursor: pointer; border: 1px solid var(--border); background: var(--panel); color: var(--text); border-radius: 8px; padding: 7px 12px; font-size: 12px; font-weight: 500; }
  .btn:hover { border-color: var(--accent); color: var(--accent); }
  .btn.active { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); }
  .toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 20px; }
  .pills { display: flex; flex-wrap: wrap; gap: 6px; }
  .search { border: 1px solid var(--border); background: var(--panel); color: var(--text); border-radius: 8px; padding: 7px 12px; font-size: 12px; min-width: 210px; outline: none; }
  .search:focus { border-color: var(--accent); }
  .sec-title { font-size: 13px; font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; margin: 22px 0 12px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(310px, 1fr)); gap: 16px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; overflow: hidden; display: flex; flex-direction: column; transition: transform .15s, border-color .15s; }
  .card:hover { transform: translateY(-2px); border-color: var(--accent); }
  .card-hero { border-color: color-mix(in srgb, var(--accent) 40%, var(--border)); }
  .card-cover { aspect-ratio: 16 / 9; background: var(--subtle); overflow: hidden; border-bottom: 1px solid var(--border); }
  .card-cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .card-body { padding: 16px; display: flex; flex-direction: column; flex: 1; gap: 10px; }
  .card-top { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .cat-pill, .ver-pill, .star-pill, .stack-pill, .track-pill, .hl-chip { font-size: 11px; border-radius: 6px; padding: 2px 8px; font-weight: 500; }
  .cat-pill { background: var(--accent-soft); color: var(--accent); }
  .ver-pill { font-family: ui-monospace, SFMono-Regular, monospace; background: var(--subtle); color: var(--text); }
  .star-pill { background: rgba(245,158,11,.15); color: #d97706; }
  .card-title { margin: 0; font-size: 16px; font-weight: 650; }
  .card-pitch { margin: 0; font-size: 13px; color: var(--text); opacity: .88; flex: 1; }
  .card-pitch.muted { color: var(--muted); }
  .highlights { display: flex; flex-wrap: wrap; gap: 6px; }
  .hl-chip { background: var(--subtle); color: var(--text); border: 1px solid var(--border); }
  .card-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-top: 10px; border-top: 1px solid var(--border); }
  .stack-badges { display: flex; flex-wrap: wrap; gap: 5px; }
  .track-pill { background: var(--subtle); color: var(--muted); }
  .stack-pill { border: 1px solid var(--border); color: var(--muted); }
  .repo-link { font-size: 12px; color: var(--accent); text-decoration: none; white-space: nowrap; font-weight: 500; }
  .repo-link:hover { text-decoration: underline; }
  .hidden { display: none !important; }
  .timeline { display: flex; flex-direction: column; gap: 14px; border-left: 2px solid var(--border); padding-left: 20px; margin-left: 8px; }
  .tl-row { position: relative; background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 12px 16px; }
  .tl-dot { position: absolute; left: -27px; top: 18px; width: 10px; height: 10px; border-radius: 50%; background: var(--accent); border: 2px solid var(--bg); }
  .tl-date { font-family: ui-monospace, monospace; font-size: 11px; color: var(--muted); margin-bottom: 4px; }
  .tl-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 4px; }
  .tl-title { font-size: 13px; }
  .tl-detail { font-size: 12px; color: var(--muted); margin-top: 3px; }
  footer { margin-top: 40px; text-align: center; font-size: 12px; color: var(--muted); }
  @media print { .toolbar, .no-print { display: none !important; } body { background: #fff; } .card { break-inside: avoid; } }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>${escapeHtml(title)}</h1>
      <div class="sub">生成于 ${escapeHtml(exportedDate)} · 已脱敏（不含本地路径、算力消耗与内部待办）</div>
      <div class="stats">
        <div class="stat"><strong>${items.length}</strong>项交付成果</div>
        <div class="stat"><strong>${items.filter((i) => i.releaseArtifactCount > 0).length}</strong>含安装包</div>
        <div class="stat"><strong>${items.filter((i) => i.hasCompanionCli).length}</strong>含 CLI</div>
        <div class="stat"><strong>${items.filter((i) => i.skillCount > 0).length}</strong>含 Skill</div>
      </div>
    </div>
    <div class="pills no-print">
      ${
        log.length > 0
          ? `<button class="btn active" id="btn-grid" onclick="switchTab('grid')">成果墙</button>
             <button class="btn" id="btn-timeline" onclick="switchTab('timeline')">发版时间轴 (${log.length})</button>`
          : ""
      }
      <button class="btn" onclick="toggleTheme()">切换明暗主题</button>
    </div>
  </header>

  <section id="tab-grid">
    <div class="toolbar no-print">
      <div class="pills" id="cat-pills">
        <button class="btn active" data-filter="all" onclick="setCat('all')">全部 (${items.length})</button>
        ${presentCategories
          .map((c) => {
            const cnt = items.filter((i) => i.category === c.id).length;
            return `<button class="btn" data-filter="${escapeHtml(
              c.id
            )}" onclick="setCat('${escapeHtml(c.id)}')">${escapeHtml(
              c.label
            )} (${cnt})</button>`;
          })
          .join("")}
      </div>
      <input class="search" id="search-input" type="search" placeholder="搜索工具名、简介或亮点..." oninput="applyFilter()" />
    </div>

    ${
      flagships.length > 0 && !opts.periodOnly
        ? `<div class="sec-title">代表作精选</div>
           <div class="grid" id="hero-grid">${flagships
             .map((it) => renderCard(it, true))
             .join("")}</div>`
        : ""
    }

    <div class="sec-title">全部成果 (${items.length})</div>
    <div class="grid" id="all-grid">
      ${items.map((it) => renderCard(it, false)).join("")}
    </div>
  </section>

  ${timelineHtml}

  <footer>由 AI 项目管理器 · 成果榜离线生成</footer>
</div>
<script>
let activeCat = 'all';
function toggleTheme() {
  const cur = document.documentElement.getAttribute('data-theme');
  document.documentElement.setAttribute('data-theme', cur === 'dark' ? 'light' : 'dark');
}
function switchTab(tab) {
  document.getElementById('tab-grid').classList.toggle('hidden', tab !== 'grid');
  const tl = document.getElementById('tab-timeline');
  if (tl) tl.classList.toggle('hidden', tab !== 'timeline');
  const bg = document.getElementById('btn-grid');
  const bt = document.getElementById('btn-timeline');
  if (bg) bg.classList.toggle('active', tab === 'grid');
  if (bt) bt.classList.toggle('active', tab === 'timeline');
}
function setCat(cat) {
  activeCat = cat;
  document.querySelectorAll('#cat-pills .btn').forEach(b => {
    b.classList.toggle('active', b.getAttribute('data-filter') === cat);
  });
  applyFilter();
}
function applyFilter() {
  const q = (document.getElementById('search-input')?.value || '').trim().toLowerCase();
  document.querySelectorAll('#all-grid .card').forEach(el => {
    const matchCat = activeCat === 'all' || el.getAttribute('data-cat') === activeCat;
    const matchQ = !q || (el.getAttribute('data-search') || '').includes(q);
    el.classList.toggle('hidden', !(matchCat && matchQ));
  });
}
</script>
</body>
</html>`;
}
