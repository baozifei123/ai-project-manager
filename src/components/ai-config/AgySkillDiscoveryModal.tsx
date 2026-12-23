import {
  CheckCircle2,
  Compass,
  ExternalLink,
  FolderSearch,
  Globe,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import {
  SKILL_CATEGORY_META,
  formatEstTokens,
} from "../../lib/aiConfigUtils";
import type {
  CuratedSkillItem,
  ExternalLocalSkillItem,
  OnlineSkillItem,
  SkillAutoCategory,
} from "../../types";

type DiscoveryTab = "local" | "curated" | "online";

export function AgySkillDiscoveryModal({
  open,
  projectPath,
  activeGlobalSkillNames,
  projectSkillNames,
  onClose,
  onInstalled,
  onPreviewExternalSkill,
  onToast,
}: {
  open: boolean;
  projectPath: string;
  activeGlobalSkillNames: Set<string>;
  projectSkillNames: Set<string>;
  onClose: () => void;
  onInstalled: () => Promise<void>;
  onPreviewExternalSkill: (item: ExternalLocalSkillItem) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [tab, setTab] = useState<DiscoveryTab>("local");
  const [targetScope, setTargetScope] = useState<"project" | "global">("project");
  const [gitExclude, setGitExclude] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Tab 1: Local Vaults
  const [localSkills, setLocalSkills] = useState<ExternalLocalSkillItem[]>([]);
  const [loadingLocal, setLoadingLocal] = useState(false);
  const [localSearch, setLocalSearch] = useState("");
  const [hideActiveGlobal, setHideActiveGlobal] = useState(true);

  // Tab 2: cc-switch Curated 1,244 Skills Cache
  const [curatedSkills, setCuratedSkills] = useState<CuratedSkillItem[]>([]);
  const [loadingCurated, setLoadingCurated] = useState(false);
  const [curatedSearch, setCuratedSearch] = useState("");
  const [curatedRepo, setCuratedRepo] = useState("all");

  // Tab 3: Online skills.sh
  const [onlineQuery, setOnlineQuery] = useState("");
  const [onlineResults, setOnlineResults] = useState<OnlineSkillItem[]>([]);
  const [searchingOnline, setSearchingOnline] = useState(false);
  const [directSpec, setDirectSpec] = useState("");

  useEffect(() => {
    if (!open) return;
    setLoadingLocal(true);
    api
      .listAgyExternalLocalSkills(projectPath)
      .then(setLocalSkills)
      .catch((e) => onToast(`扫描本机技能冷库失败: ${String(e)}`, "error"))
      .finally(() => setLoadingLocal(false));

    setLoadingCurated(true);
    api
      .listCcSwitchCuratedSkills(null, null, 400)
      .then(setCuratedSkills)
      .catch(() => setCuratedSkills([]))
      .finally(() => setLoadingCurated(false));
  }, [open, projectPath, onToast]);

  // Fast server-side curated search when typing
  useEffect(() => {
    if (!open || tab !== "curated") return;
    const timer = window.setTimeout(() => {
      api
        .listCcSwitchCuratedSkills(curatedSearch || null, curatedRepo === "all" ? null : curatedRepo, 200)
        .then(setCuratedSkills)
        .catch(() => {});
    }, 120);
    return () => window.clearTimeout(timer);
  }, [open, tab, curatedSearch, curatedRepo]);

  const curatedRepos = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of curatedSkills) {
      const k = `${s.repoOwner}/${s.repoName}`;
      map.set(k, (map.get(k) ?? 0) + 1);
    }
    return Array.from(map.entries()).sort((a, b) => b[1] - a[1]);
  }, [curatedSkills]);

  const filteredLocal = useMemo(() => {
    const q = localSearch.trim().toLowerCase();
    return localSkills.filter((it) => {
      if (hideActiveGlobal && it.inGlobal) return false;
      if (!q) return true;
      return (
        it.name.toLowerCase().includes(q) ||
        it.dirName.toLowerCase().includes(q) ||
        it.description.toLowerCase().includes(q) ||
        it.sourceLabel.toLowerCase().includes(q)
      );
    });
  }, [localSkills, localSearch, hideActiveGlobal]);

  if (!open) return null;

  const handleInstallLocal = async (item: ExternalLocalSkillItem) => {
    setBusyKey(`local:${item.sourceDir}`);
    try {
      const msg = await api.installLocalSkillForAgy(
        projectPath,
        item.sourceDir,
        targetScope,
        gitExclude
      );
      onToast(msg, "success");
      await onInstalled();
      // Refresh local list badges
      api
        .listAgyExternalLocalSkills(projectPath)
        .then(setLocalSkills)
        .catch(() => {});
    } catch (err) {
      onToast(`安装失败: ${String(err)}`, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleInstallOnline = async (spec: string, hint: string | null) => {
    const clean = spec.trim();
    if (!clean) return;
    setBusyKey(`online:${clean}`);
    try {
      const msg = await api.installOnlineSkillForAgy(
        projectPath,
        clean,
        hint,
        targetScope,
        gitExclude
      );
      onToast(msg, "success");
      await onInstalled();
    } catch (err) {
      onToast(`安装失败: ${String(err)}`, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleOnlineSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = onlineQuery.trim();
    if (!q) return;
    setSearchingOnline(true);
    try {
      const res = await api.searchOnlineSkills(q);
      setOnlineResults(res);
      if (res.length === 0) onToast(`未在 skills.sh 找到「${q}」相关技能`, "info");
    } catch (err) {
      onToast(String(err), "error");
    } finally {
      setSearchingOnline(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Compass className="h-4 w-4 text-[var(--accent)]" />
            <div>
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                Antigravity Skill 发现与安装中心
              </h3>
              <p className="text-[11px] text-[var(--text-muted)]">
                打通本机多端冷库、cc-switch 精选仓库缓存（毫秒级离线搜索）与 skills.sh 直连在线市场
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Target Scope Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-base)]/65 px-5 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-medium text-[var(--text-secondary)]">安装目标：</span>
            <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setTargetScope("project")}
                className={`rounded-md px-2.5 py-1 font-medium ${
                  targetScope === "project"
                    ? "bg-[var(--accent-solid)] text-white"
                    : "text-[var(--text-secondary)]"
                }`}
              >
                当前项目 (.agents/skills/)
              </button>
              <button
                type="button"
                onClick={() => setTargetScope("global")}
                className={`rounded-md px-2.5 py-1 font-medium ${
                  targetScope === "global"
                    ? "bg-[var(--accent-solid)] text-white"
                    : "text-[var(--text-secondary)]"
                }`}
              >
                全局 (~/.gemini/config/skills/)
              </button>
            </div>
          </div>
          {targetScope === "project" && (
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={gitExclude}
                onChange={(e) => setGitExclude(e.target.checked)}
                className="rounded accent-[var(--accent-solid)]"
              />
              写入 .git/info/exclude（仅本机不污染 Git）
            </label>
          )}
        </div>

        {/* 3 Source Tabs */}
        <div className="flex items-center gap-1 border-b border-[var(--border-hairline)] bg-[var(--surface-base)] px-5 py-2 text-xs">
          <button
            type="button"
            onClick={() => setTab("local")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition ${
              tab === "local"
                ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-hairline)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            <FolderSearch className="h-3.5 w-3.5 text-[var(--accent)]" />
            本机多端冷库 ({filteredLocal.length})
          </button>
          <button
            type="button"
            onClick={() => setTab("curated")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition ${
              tab === "curated"
                ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-hairline)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Sparkles className="h-3.5 w-3.5 text-amber-500" />
            cc-switch 精选市场 ({curatedSkills.length})
          </button>
          <button
            type="button"
            onClick={() => setTab("online")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition ${
              tab === "online"
                ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-hairline)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Globe className="h-3.5 w-3.5 text-[var(--accent)]" />
            skills.sh 在线搜索
          </button>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto p-5">
          {/* Tab 1: Local Multi-Client Vaults */}
          {tab === "local" && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                  <input
                    value={localSearch}
                    onChange={(e) => setLocalSearch(e.target.value)}
                    placeholder="搜索 ~/.claude / ~/.codex / ~/.cc-switch / 自定义冷库（点行预览文档与安全快检）..."
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1.5 pr-3 pl-8 text-xs"
                  />
                </div>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                  <input
                    type="checkbox"
                    checked={hideActiveGlobal}
                    onChange={(e) => setHideActiveGlobal(e.target.checked)}
                    className="rounded accent-[var(--accent-solid)]"
                  />
                  仅看 AGY 尚未全局生效
                </label>
              </div>

              {loadingLocal ? (
                <p className="py-8 text-center text-xs text-[var(--text-muted)]">
                  正在扫描本机多端技能目录...
                </p>
              ) : filteredLocal.length === 0 ? (
                <p className="py-8 text-center text-xs text-[var(--text-muted)]">
                  未发现符合条件的本机冷库技能（取消勾选「仅看 AGY 尚未全局生效」可浏览全部，或在「设置 → 本地技能冷库目录」添加自定义目录）。
                </p>
              ) : (
                <div className="divide-y divide-[var(--border-hairline)] rounded-xl border border-[var(--border-hairline)]">
                  {filteredLocal.slice(0, 120).map((item) => {
                    const isBusy = busyKey === `local:${item.sourceDir}`;
                    return (
                      <div
                        key={item.sourceDir}
                        onClick={() => onPreviewExternalSkill(item)}
                        className="flex cursor-pointer items-center justify-between gap-3 bg-[var(--surface-base)]/50 px-3.5 py-2.5 text-xs transition hover:bg-[var(--surface-subtle)]/60"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono font-semibold text-[var(--text-primary)]">
                              {item.dirName}
                            </span>
                            <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                              {item.sourceLabel}
                            </span>
                            {item.inGlobal && (
                              <span className="inline-flex items-center gap-0.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
                                <CheckCircle2 className="h-2.5 w-2.5" />
                                全局已生效
                              </span>
                            )}
                            {item.installedInProject && (
                              <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] text-[var(--accent)]">
                                项目已装
                              </span>
                            )}
                          </div>
                          {item.description && (
                            <p className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                              {item.description}
                            </p>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                            ~{formatEstTokens(item.estimatedAlwaysOnTokens)}
                          </span>
                          <button
                            type="button"
                            disabled={busyKey !== null}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleInstallLocal(item);
                            }}
                            className="rounded-md bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-45"
                          >
                            {isBusy
                              ? "安装中..."
                              : targetScope === "project"
                              ? "装到项目"
                              : "装到全局"}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Tab 2: cc-switch Curated Offline Market */}
          {tab === "curated" && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                  <input
                    value={curatedSearch}
                    onChange={(e) => setCuratedSearch(e.target.value)}
                    placeholder="毫秒级检索 cc-switch 已索引的 16 个精选仓库技能（如 react / obsidian / audit / browser）..."
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1.5 pr-3 pl-8 text-xs"
                  />
                </div>
                <select
                  value={curatedRepo}
                  onChange={(e) => setCuratedRepo(e.target.value)}
                  className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-mono text-xs"
                >
                  <option value="all">全部精选仓库</option>
                  {curatedRepos.map(([repo, cnt]) => (
                    <option key={repo} value={repo}>
                      {repo} ({cnt})
                    </option>
                  ))}
                </select>
              </div>

              {loadingCurated ? (
                <p className="py-8 text-center text-xs text-[var(--text-muted)]">
                  正在加载 cc-switch 精选技能索引...
                </p>
              ) : curatedSkills.length === 0 ? (
                <p className="py-8 text-center text-xs text-[var(--text-muted)]">
                  未在 ~/.cc-switch/skill-discovery-cache.json 找到匹配技能。可切换到「skills.sh 在线搜索」。
                </p>
              ) : (
                <div className="divide-y divide-[var(--border-hairline)] rounded-xl border border-[var(--border-hairline)]">
                  {curatedSkills.map((sk) => {
                    const low = sk.name.toLowerCase();
                    const already =
                      activeGlobalSkillNames.has(low) || projectSkillNames.has(low);
                    const catMeta =
                      SKILL_CATEGORY_META[(sk.autoCategory as SkillAutoCategory) ?? "other"] ??
                      SKILL_CATEGORY_META.other;
                    const isBusy = busyKey === `online:${sk.packageSpec}`;
                    return (
                      <div
                        key={sk.key}
                        className="flex items-start justify-between gap-3 bg-[var(--surface-base)]/50 px-3.5 py-2.5 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono font-semibold text-[var(--text-primary)]">
                              {sk.name}
                            </span>
                            <span className="font-mono text-[10px] text-[var(--text-muted)]">
                              {sk.repoOwner}/{sk.repoName}
                            </span>
                            <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${catMeta.badge}`}>
                              {catMeta.label}
                            </span>
                            {already && (
                              <span className="inline-flex items-center gap-0.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
                                <CheckCircle2 className="h-2.5 w-2.5" />
                                已安装
                              </span>
                            )}
                            {sk.readmeUrl && (
                              <button
                                type="button"
                                onClick={() =>
                                  api
                                    .openUrlInBrowser(sk.readmeUrl!)
                                    .catch((e) => onToast(String(e), "error"))
                                }
                                title="在浏览器查看 SKILL.md"
                                className="text-[var(--accent)] hover:underline"
                              >
                                <ExternalLink className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                          {sk.description && (
                            <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--text-muted)]">
                              {sk.description}
                            </p>
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() => handleInstallOnline(sk.packageSpec, sk.name)}
                          className="shrink-0 rounded-md bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-45"
                        >
                          {isBusy ? "拉取中..." : "安装"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Tab 3: Direct skills.sh Online Search */}
          {tab === "online" && (
            <div className="space-y-3">
              <form onSubmit={handleOnlineSearch} className="flex gap-2">
                <input
                  value={onlineQuery}
                  onChange={(e) => setOnlineQuery(e.target.value)}
                  placeholder="直连 skills.sh 实时搜索（如 react、playwright、rust、mcp）..."
                  className="flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-xs"
                />
                <button
                  type="submit"
                  disabled={searchingOnline || !onlineQuery.trim()}
                  className="rounded-lg bg-[var(--accent-solid)] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-45"
                >
                  {searchingOnline ? "搜索中..." : "直连搜索"}
                </button>
              </form>

              <div className="flex items-center gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-2.5 text-xs">
                <input
                  value={directSpec}
                  onChange={(e) => setDirectSpec(e.target.value)}
                  placeholder="或直接粘贴 GitHub / skills.sh 标识：owner/repo@skill"
                  className="flex-1 rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 font-mono text-[11px]"
                />
                <button
                  type="button"
                  disabled={busyKey !== null || !directSpec.trim()}
                  onClick={() => handleInstallOnline(directSpec, null)}
                  className="rounded-md bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-45"
                >
                  拉取安装
                </button>
              </div>

              {onlineResults.length > 0 && (
                <div className="divide-y divide-[var(--border-hairline)] rounded-xl border border-[var(--border-hairline)]">
                  {onlineResults.map((item) => {
                    const isBusy = busyKey === `online:${item.packageSpec}`;
                    return (
                      <div
                        key={item.id}
                        className="flex items-center justify-between gap-3 bg-[var(--surface-base)]/50 px-3.5 py-2.5 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono font-semibold text-[var(--text-primary)]">
                              {item.name}
                            </span>
                            <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                              {item.repo}
                            </span>
                            {item.installs && (
                              <span className="rounded bg-emerald-500/12 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700 dark:text-emerald-300">
                                {item.installs} 安装
                              </span>
                            )}
                            {item.url && (
                              <button
                                type="button"
                                onClick={() =>
                                  api
                                    .openUrlInBrowser(item.url!)
                                    .catch((e) => onToast(String(e), "error"))
                                }
                                className="text-[var(--accent)] hover:underline"
                              >
                                <ExternalLink className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                          {item.description && (
                            <p className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                              {item.description}
                            </p>
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() => handleInstallOnline(item.packageSpec, item.name)}
                          className="shrink-0 rounded-md bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-45"
                        >
                          {isBusy ? "安装中..." : "安装"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
