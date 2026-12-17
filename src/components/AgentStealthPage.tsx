import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Edit3,
  Eye,
  EyeOff,
  FileText,
  FolderLock,
  FolderOpen,
  Layers,
  Moon,
  MoreHorizontal,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  Shield,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api, copyTextToClipboard } from "../api";
import { formatRelativeTime } from "../lib/promptBundle";
import { cwdMatchesProject, normalizeWinPathKey } from "../lib/stealthUtils";
import {
  PRIORITY_RANK,
  STAGE_META,
  projectTitle,
  type AgentSessionEntry,
  type AgentStealthOverview,
  type AutoHideRunInfo,
  type ClaudeTrustOverview,
  type HiddenAgentEntry,
  type JobsTmpStats,
  type LifecycleStage,
  type Priority,
  type ProjectView,
} from "../types";
import { AgySessionsPane } from "./AgySessionsPane";
import { ClaudeTrustCard } from "./ClaudeTrustCard";
import type { ConfirmState } from "./ConfirmModal";
import { DeletedSessionsPane } from "./DeletedSessionsPane";
import { HighlightSnippet } from "./HighlightSnippet";
import type { SessionsProjectFilter } from "./SessionsCenterPage";
import type { SessionProgressTarget } from "./SessionToProgressModal";

type StealthStatusTab = "visible" | "agy" | "hidden" | "deleted";
type StealthLayoutMode = "projects" | "sessions";
type VisibleFilter = "active_pinned" | "live" | "protected" | "all";
type VisibleProjectFilter = "all" | "live" | "protected";
type AgeFilter = "all" | "24h" | "stale_3d" | "stale_7d";

const AUTO_HIDE_PRESETS = [
  { hours: 24, label: "24 小时前" },
  { hours: 72, label: "3 天前" },
  { hours: 168, label: "7 天前" },
  { hours: 336, label: "14 天前" },
] as const;

const KEEP_PER_PROJECT_OPTIONS = [
  { value: 0, label: "每项目留 0 条" },
  { value: 1, label: "每项目留 1 条" },
  { value: 2, label: "每项目留 2 条" },
  { value: 3, label: "每项目留 3 条" },
] as const;

function formatShortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

const ALL_STAGES: LifecycleStage[] = [
  "active",
  "idea",
  "maintained",
  "inbox",
  "paused",
  "archived",
];

function resolveCwdStage(
  cwd: string | null | undefined,
  stageByPath: Map<string, LifecycleStage>
): LifecycleStage | null {
  if (!cwd) return null;
  const key = normalizeWinPathKey(cwd);
  if (!key) return null;
  const exact = stageByPath.get(key);
  if (exact) return exact;
  let bestLen = -1;
  let best: LifecycleStage | null = null;
  for (const [pk, st] of stageByPath.entries()) {
    if (key.length > pk.length && key.startsWith(`${pk}/`) && pk.length > bestLen) {
      bestLen = pk.length;
      best = st;
    }
  }
  return best;
}

function computeLocalSmartHideCandidates(
  visibleAgents: AgentSessionEntry[],
  olderThanHours: number,
  skipPinned: boolean,
  skipLive: boolean,
  keepPerProject: number,
  stageByPath: Map<string, LifecycleStage>,
  protectedStages: LifecycleStage[],
  stagePolicy: "keep_recent" | "skip_all"
): AgentSessionEntry[] {
  const cutoffMs = Date.now() - olderThanHours * 3600_000;
  const keepN = Math.max(0, Math.min(10, keepPerProject));
  const stageAware = protectedStages.length > 0 && stageByPath.size > 0;
  const policySkipAll = stageAware && stagePolicy === "skip_all";
  const stageSet = new Set(protectedStages);
  const isStageProtected = (a: AgentSessionEntry) => {
    if (!stageAware) return false;
    const st = resolveCwdStage(a.cwd, stageByPath);
    return st !== null && stageSet.has(st);
  };

  const keptByProject = new Set<string>();
  const effectiveKeep = stageAware
    ? policySkipAll
      ? 0
      : Math.max(1, keepN)
    : keepN;
  if (effectiveKeep > 0) {
    const groups = new Map<string, Array<{ entry: AgentSessionEntry; ms: number }>>();
    for (const a of visibleAgents) {
      if (stageAware && !isStageProtected(a)) continue;
      if (!a.cwd) continue;
      const key = normalizeWinPathKey(a.cwd);
      if (!key) continue;
      const ms = parseIsoMs(a.updatedAt ?? a.createdAt) ?? Number.NEGATIVE_INFINITY;
      const list = groups.get(key) ?? [];
      list.push({ entry: a, ms });
      groups.set(key, list);
    }
    for (const list of groups.values()) {
      list.sort((x, y) => y.ms - x.ms || x.entry.id.localeCompare(y.entry.id));
      for (const item of list.slice(0, effectiveKeep)) {
        keptByProject.add(item.entry.id);
      }
    }
  }
  return visibleAgents.filter((a) => {
    if (a.isProtected) return false;
    if (policySkipAll && isStageProtected(a)) return false;
    if (skipLive && a.isLive) return false;
    if (!skipLive && a.isLive && (a.state === "working" || a.state === "blocked")) {
      return false;
    }
    if (skipPinned && a.isPinned) return false;
    if (keptByProject.has(a.id)) return false;
    const ms = parseIsoMs(a.updatedAt ?? a.createdAt);
    return ms !== null && ms <= cutoffMs;
  });
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

function matchesAgeFilter(
  iso: string | null | undefined,
  filter: AgeFilter,
  nowMs: number
): boolean {
  if (filter === "all") return true;
  const ms = parseIsoMs(iso);
  if (ms === null) return filter !== "24h";
  const ageHours = (nowMs - ms) / 3600_000;
  if (filter === "24h") return ageHours <= 24;
  if (filter === "stale_3d") return ageHours >= 72;
  if (filter === "stale_7d") return ageHours >= 168;
  return true;
}

function stateDot(entry: AgentSessionEntry): {
  label: string;
  dotClass: string;
  textClass: string;
  pulse?: boolean;
} {
  if (entry.isLive && entry.state === "working") {
    return {
      label: "运行",
      dotClass: "bg-emerald-500",
      textClass: "text-emerald-600 dark:text-emerald-400",
      pulse: true,
    };
  }
  if (entry.isLive && entry.state === "blocked") {
    return {
      label: "等待",
      dotClass: "bg-amber-500",
      textClass: "text-amber-600 dark:text-amber-400",
    };
  }
  if (entry.isLive) {
    return {
      label: "空闲",
      dotClass: "bg-[var(--accent-solid)]",
      textClass: "text-[var(--accent)]",
    };
  }
  if (entry.state === "blocked") {
    return {
      label: "等待",
      dotClass: "bg-amber-400/70",
      textClass: "text-[var(--text-muted)]",
    };
  }
  return {
    label: entry.state === "stopped" ? "已停" : "完成",
    dotClass: "bg-zinc-400/50",
    textClass: "text-[var(--text-muted)]",
  };
}

interface ProjectGroup {
  key: string;
  path: string;
  title: string;
  fromManager: boolean;
  priority: Priority;
  isProtected: boolean;
  visible: AgentSessionEntry[];
  hidden: HiddenAgentEntry[];
  liveCount: number;
  workingLiveCount: number;
}

export function AgentStealthPage({
  projects,
  overview,
  loading,
  lastAutoHideRun = null,
  hideAgyTab = false,
  initialProjectFilter = null,
  onClearInitialProjectFilter,
  onReloadOverview,
  onRecordSessionProgress,
  promptProgressOnSessionClose = true,
  onConfirm,
  onToast,
}: {
  projects: ProjectView[];
  overview: AgentStealthOverview | null;
  loading: boolean;
  lastAutoHideRun?: AutoHideRunInfo | null;
  hideAgyTab?: boolean;
  initialProjectFilter?: SessionsProjectFilter | null;
  onClearInitialProjectFilter?: () => void;
  onReloadOverview: (silent?: boolean) => Promise<void>;
  onRecordSessionProgress?: (target: SessionProgressTarget) => void;
  promptProgressOnSessionClose?: boolean;
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [statusTab, setStatusTab] = useState<StealthStatusTab>(() => {
    try {
      const v = window.localStorage.getItem("ai-pm-stealth-status-tab-v1");
      if (v === "agy" && hideAgyTab) return "visible";
      if (v === "visible" || v === "agy" || v === "hidden" || v === "deleted") return v;
    } catch {}
    return "visible";
  });
  const [layoutMode, setLayoutMode] = useState<StealthLayoutMode>(() => {
    try {
      const v = window.localStorage.getItem("ai-pm-stealth-layout-mode-v1");
      if (v === "projects" || v === "sessions") return v;
      const legacy = window.localStorage.getItem("ai-pm-stealth-view-mode-v1");
      if (legacy === "projects" || legacy === "sessions") return legacy;
    } catch {}
    return "projects";
  });
  const [protectedListOpen, setProtectedListOpen] = useState(false);
  const [trustDrawerOpen, setTrustDrawerOpen] = useState(false);
  const [trustOverview, setTrustOverview] = useState<ClaudeTrustOverview | null>(
    null
  );
  const reloadTrustOverview = () => {
    api
      .getClaudeTrustOverview()
      .then((ov) => setTrustOverview(ov))
      .catch(() => {});
  };
  useEffect(() => {
    reloadTrustOverview();
  }, [overview?.visibleAgents.length, projects.length]);
  const untrustedKeySet = useMemo(() => {
    const s = new Set<string>();
    if (!trustOverview) return s;
    for (const item of trustOverview.untrustedManagedItems) {
      s.add(normalizeWinPathKey(item.path));
    }
    for (const item of trustOverview.untrustedExternalItems) {
      s.add(normalizeWinPathKey(item.path));
    }
    return s;
  }, [trustOverview]);
  const handleTrustSinglePath = async (dirPath: string) => {
    try {
      const rep = await api.trustClaudeDirectories([dirPath]);
      onToast(rep.message, "success");
      reloadTrustOverview();
    } catch (err) {
      onToast(`信任目录失败: ${String(err)}`, "error");
    }
  };
  const [strategyOpen, setStrategyOpen] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("ai-pm-stealth-strategy-open-v1") === "1";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem(
        "ai-pm-stealth-strategy-open-v1",
        strategyOpen ? "1" : "0"
      );
    } catch {}
  }, [strategyOpen]);

  type StealthContextMenu =
    | { kind: "visibleSession"; entry: AgentSessionEntry; x: number; y: number }
    | { kind: "hiddenSession"; entry: HiddenAgentEntry; x: number; y: number }
    | { kind: "projectGroup"; group: ProjectGroup; x: number; y: number };
  const [contextMenu, setContextMenu] = useState<StealthContextMenu | null>(null);

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", close, true);
    };
  }, [contextMenu]);

  const openContextMenu = (
    e: React.MouseEvent,
    menu:
      | { kind: "visibleSession"; entry: AgentSessionEntry }
      | { kind: "hiddenSession"; entry: HiddenAgentEntry }
      | { kind: "projectGroup"; group: ProjectGroup }
  ) => {
    e.preventDefault();
    e.stopPropagation();
    const x = Math.max(8, Math.min(e.clientX, window.innerWidth - 230));
    const y = Math.max(8, Math.min(e.clientY, window.innerHeight - 340));
    setContextMenu({ ...menu, x, y } as StealthContextMenu);
  };
  const [tmpStats, setTmpStats] = useState<JobsTmpStats | null>(null);
  useEffect(() => {
    api
      .inspectJobsTmpCache()
      .then((stats) => setTmpStats(stats))
      .catch(() => {});
  }, [overview?.visibleAgents.length, overview?.hiddenCount]);
  const [visibleProjectFilter, setVisibleProjectFilter] =
    useState<VisibleProjectFilter>("all");
  const [visibleFilter, setVisibleFilter] = useState<VisibleFilter>(() => {
    try {
      const v = window.localStorage.getItem("ai-pm-stealth-visible-filter-v1");
      if (v === "active_pinned" || v === "live" || v === "protected" || v === "all") {
        return v;
      }
    } catch {}
    return "active_pinned";
  });
  const [ageFilter, setAgeFilter] = useState<AgeFilter>(() => {
    try {
      const v = window.localStorage.getItem("ai-pm-stealth-age-filter-v1");
      if (v === "all" || v === "24h" || v === "stale_3d" || v === "stale_7d") {
        return v;
      }
    } catch {}
    return "all";
  });
  const [query, setQuery] = useState(() => {
    try {
      return window.sessionStorage.getItem("ai-pm-stealth-query-v1") ?? "";
    } catch {
      return "";
    }
  });
  const [ftsHits, setFtsHits] = useState<
    import("../types").SessionSearchHit[]
  >([]);
  const [ftsSearching, setFtsSearching] = useState(false);

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setFtsHits([]);
      setFtsSearching(false);
      return;
    }
    let cancelled = false;
    setFtsSearching(true);
    const timer = window.setTimeout(() => {
      api
        .searchClaudeSessions(q, 30, false, "claude+agy")
        .then((res) => {
          if (!cancelled) setFtsHits(res.hits);
        })
        .catch(() => {
          if (!cancelled) setFtsHits([]);
        })
        .finally(() => {
          if (!cancelled) setFtsSearching(false);
        });
    }, 240);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query]);

  const ftsHitByKey = useMemo(() => {
    const map = new Map<string, import("../types").SessionSearchHit>();
    for (const h of ftsHits) {
      if (h.sessionId) map.set(h.sessionId.toLowerCase(), h);
      if (h.shortId) map.set(h.shortId.toLowerCase(), h);
    }
    return map;
  }, [ftsHits]);

  const findFtsHit = (id: string, sessionId?: string | null) =>
    (sessionId ? ftsHitByKey.get(sessionId.toLowerCase()) : undefined) ??
    ftsHitByKey.get(id.toLowerCase());
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(
    new Set()
  );
  const [showAllHistoryInProject, setShowAllHistoryInProject] = useState<
    Set<string>
  >(new Set());
  const [showOlderHiddenVault, setShowOlderHiddenVault] = useState(false);
  const [batchMode, setBatchMode] = useState(false);

  const switchStatusTab = (next: StealthStatusTab) => {
    setStatusTab(next);
    setSelectedSessionIds(new Set());
    if (next === "deleted" || next === "agy") {
      setBatchMode(false);
    }
  };

  useEffect(() => {
    if (!batchMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setBatchMode(false);
        setSelectedSessionIds(new Set());
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [batchMode]);

  useEffect(() => {
    try {
      window.localStorage.setItem("ai-pm-stealth-status-tab-v1", statusTab);
      window.localStorage.setItem("ai-pm-stealth-layout-mode-v1", layoutMode);
      window.localStorage.setItem("ai-pm-stealth-visible-filter-v1", visibleFilter);
      window.localStorage.setItem("ai-pm-stealth-age-filter-v1", ageFilter);
      window.sessionStorage.setItem("ai-pm-stealth-query-v1", query);
    } catch {}
  }, [statusTab, layoutMode, visibleFilter, ageFilter, query]);

  useEffect(() => {
    if (!initialProjectFilter) return;
    const targetKey = normalizeWinPathKey(initialProjectFilter.projectPath);
    const leaf =
      initialProjectFilter.projectPath.split(/[\\/]/).filter(Boolean).pop() ||
      initialProjectFilter.projectName;
    const hasVisible = (overview?.visibleAgents ?? []).some((a) =>
      cwdMatchesProject(a.cwd, initialProjectFilter.projectPath)
    );
    const hasHidden = (overview?.hiddenAgents ?? []).some((h) =>
      cwdMatchesProject(h.cwd, initialProjectFilter.projectPath)
    );
    setStatusTab(!hasVisible && hasHidden ? "hidden" : "visible");
    setLayoutMode("projects");
    setVisibleProjectFilter("all");
    setQuery(leaf);
    if (targetKey) {
      setExpandedProjects((prev) => {
        const next = new Set(prev);
        next.add(targetKey);
        return next;
      });
    }
    onClearInitialProjectFilter?.();
  }, [initialProjectFilter, overview, onClearInitialProjectFilter]);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [lastSkippedMsg, setLastSkippedMsg] = useState<string | null>(null);
  const [selectedSessionIds, setSelectedSessionIds] = useState<Set<string>>(
    new Set()
  );

  const toggleSelectedSession = (id: string) => {
    setSelectedSessionIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleProjectGroupSelection = (
    group: ProjectGroup,
    mode: "visible" | "hidden"
  ) => {
    const ids =
      mode === "visible"
        ? group.visible.map((a) => a.id)
        : group.hidden.map((h) => h.id);
    if (ids.length === 0) return;
    const allChecked = ids.every((id) => selectedSessionIds.has(id));
    setSelectedSessionIds((prev) => {
      const next = new Set(prev);
      if (allChecked) {
        ids.forEach((id) => next.delete(id));
      } else {
        ids.forEach((id) => next.add(id));
      }
      return next;
    });
  };

  const toggleExpandProject = (key: string) => {
    setExpandedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleGlobalToggle = async () => {
    setBusyId("__global__");
    setLastSkippedMsg(null);
    try {
      const rep = await api.toggleGlobalAgentStealth();
      if (rep.skippedWorking.length > 0) {
        const names = rep.skippedWorking
          .map((s) => s.name || s.id)
          .join("、");
        setLastSkippedMsg(
          `跳过 ${rep.skippedWorking.length} 条运行中会话：${names}`
        );
      }
      onToast(rep.message, rep.failed.length > 0 ? "error" : "success");
      await onReloadOverview(true);
    } catch (err) {
      onToast(String(err), "error");
    } finally {
      setBusyId(null);
    }
  };

  const executeHideProject = async (
    group: ProjectGroup,
    forceWorking: boolean
  ) => {
    setBusyId(`proj:${group.key}`);
    setLastSkippedMsg(null);
    try {
      const rep = await api.hideProjectAgentSessions(group.path, forceWorking);
      if (rep.skippedWorking.length > 0) {
        const names = rep.skippedWorking
          .map((s) => s.name || s.id)
          .join("、");
        setLastSkippedMsg(
          `「${group.title}」跳过 ${rep.skippedWorking.length} 条运行中会话：${names}`
        );
      }
      if (rep.failed.length > 0) {
        onToast(rep.failed.join("；"), "error");
      } else {
        onToast(`【${group.title}】${rep.message}`, "success");
      }
      await onReloadOverview(true);
    } catch (err) {
      onToast(`隐身项目失败: ${String(err)}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleHideProject = (group: ProjectGroup) => {
    const nonWorkingCount = group.visible.length - group.workingLiveCount;
    if (group.workingLiveCount > 0 && nonWorkingCount === 0) {
      onConfirm({
        title: `强制中止并隐身「${group.title}」`,
        description: `该项目仅有 ${group.workingLiveCount} 条正在运行中（working）的会话。\n\n确认要强制中止其后台进程并移入隐身箱吗？（对话历史完好保留）`,
        confirmLabel: "确认强停并隐身",
        danger: true,
        onConfirm: async () => {
          await executeHideProject(group, true);
        },
      });
      return;
    }
    executeHideProject(group, false);
  };

  const handleRestoreProject = async (group: ProjectGroup) => {
    setBusyId(`proj:${group.key}`);
    try {
      const rep = await api.restoreProjectAgentSessions(group.path, null);
      if (rep.failed.length > 0) {
        onToast(rep.failed.join("；"), "error");
      } else {
        onToast(`【${group.title}】${rep.message}`, "success");
      }
      await onReloadOverview(true);
    } catch (err) {
      onToast(`恢复项目失败: ${String(err)}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  const executeHideSingle = async (
    entry: AgentSessionEntry,
    forceWorking: boolean
  ) => {
    setBusyId(entry.id);
    try {
      const rep = await api.hideAgentSessions([entry.id], forceWorking);
      if (rep.failed.length > 0) {
        onToast(rep.failed.join("；"), "error");
      } else if (
        promptProgressOnSessionClose &&
        onRecordSessionProgress &&
        rep.succeeded.length > 0
      ) {
        onToast(rep.message, "success", {
          label: "记入项目进展",
          onClick: () =>
            onRecordSessionProgress({
              sessionId: entry.sessionId,
              jobId: entry.id,
              sessionName: entry.name || entry.id,
              projectPath: entry.cwd,
              engine: "claude",
              isRunning: false,
            }),
        });
      } else {
        onToast(rep.message, "success");
      }
      await onReloadOverview(true);
    } catch (err) {
      onToast(`隐身失败: ${String(err)}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleHideSingle = (entry: AgentSessionEntry) => {
    if (entry.isLive && entry.state === "working") {
      onConfirm({
        title: "强制中止并隐身运行中的会话",
        description: `会话「${entry.name || entry.id}」正在运行中（working）。\n\n确认立即中止进程并隐身吗？（对话记录不会丢失）`,
        confirmLabel: "确认强停并隐身",
        danger: true,
        onConfirm: async () => {
          await executeHideSingle(entry, true);
        },
      });
      return;
    }
    executeHideSingle(entry, false);
  };

  const handleRestore = async (
    ids: string[],
    resumeEntry?: HiddenAgentEntry
  ) => {
    if (ids.length === 0) return;
    setBusyId(ids.length === 1 ? ids[0] : "__restore_all__");
    try {
      const rep = await api.restoreAgentSessions(ids, null);
      if (rep.failed.length > 0) {
        onToast(rep.failed.join("；"), "error");
      } else {
        onToast(rep.message, "success");
      }
      await onReloadOverview(true);
      if (resumeEntry && rep.succeeded.includes(resumeEntry.id)) {
        await api
          .openClaudeAttachTerminal(
            resumeEntry.cwd ?? "",
            resumeEntry.id,
            resumeEntry.sessionId
          )
          .catch((e) => onToast(`接入会话失败: ${String(e)}`, "error"));
      }
    } catch (err) {
      onToast(`恢复失败: ${String(err)}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleTogglePinOnRestore = async (checked: boolean) => {
    try {
      await api.updateAgentStealthConfig({ pinOnRestore: checked });
      await onReloadOverview(true);
    } catch (err) {
      onToast(`更新设置失败: ${String(err)}`, "error");
    }
  };

  const handleToggleProtectSession = async (entry: AgentSessionEntry) => {
    if (!overview) return;
    const protect = !entry.isProtectedSession;
    try {
      await api.setAgentSessionProtection([entry.id], protect);
      await onReloadOverview(true);
      onToast(
        !protect && entry.isProtectedByProject
          ? "已取消会话级保护，但所属项目仍受保护；如需解除请先取消项目保护"
          : protect ? "已加入会话保护" : "已取消会话保护",
        "success"
      );
    } catch (err) {
      onToast(`更新保护名单失败: ${String(err)}`, "error");
    }
  };

  const handleSetSessionPins = async (ids: string[], pinned: boolean) => {
    if (ids.length === 0) return;
    setBusyId("__pin__");
    try {
      const changed = await api.setAgentSessionPins(ids, pinned);
      await onReloadOverview(true);
      onToast(
        changed ? `已${pinned ? "置顶" : "取消置顶"} ${changed} 条会话` : "所选会话状态无需更改",
        "success"
      );
      clearSelectedSessions();
    } catch (err) {
      onToast(`更新置顶失败: ${String(err)}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleProtectProject = async (dirPath: string) => {
    if (!overview) return;
    const targetKey = normalizeWinPathKey(dirPath);
    const exists = overview.protectedProjectPaths.some(
      (p) => normalizeWinPathKey(p) === targetKey
    );
    const next = exists
      ? overview.protectedProjectPaths.filter(
          (p) => normalizeWinPathKey(p) !== targetKey
        )
      : [...overview.protectedProjectPaths, dirPath];
    try {
      await api.updateAgentStealthConfig({ protectedProjectPaths: next });
      await onReloadOverview(true);
    } catch (err) {
      onToast(`更新保护名单失败: ${String(err)}`, "error");
    }
  };

  const allProjectGroups = useMemo<ProjectGroup[]>(() => {
    const protectedKeys = new Set(
      (overview?.protectedProjectPaths ?? []).map(normalizeWinPathKey)
    );
    const map = new Map<string, ProjectGroup>();
    const managerProjects = [...projects].sort(
      (a, b) => b.path.length - a.path.length
    );

    for (const p of projects) {
      const key = normalizeWinPathKey(p.path);
      map.set(key, {
        key,
        path: p.path,
        title: projectTitle(p),
        fromManager: true,
        priority: p.priority,
        isProtected: protectedKeys.has(key),
        visible: [],
        hidden: [],
        liveCount: 0,
        workingLiveCount: 0,
      });
    }

    for (const p of overview?.protectedProjectPaths ?? []) {
      const key = normalizeWinPathKey(p);
      if (!map.has(key)) {
        const leaf = p.split(/[\\/]/).filter(Boolean).pop() ?? p;
        map.set(key, {
          key,
          path: p,
          title: leaf,
          fromManager: false,
          priority: "medium",
          isProtected: true,
          visible: [],
          hidden: [],
          liveCount: 0,
          workingLiveCount: 0,
        });
      }
    }

    const resolveGroup = (cwd: string | null): ProjectGroup => {
      if (!cwd) {
        const unkKey = "__unknown__";
        let g = map.get(unkKey);
        if (!g) {
          g = {
            key: unkKey,
            path: "",
            title: "未记录目录",
            fromManager: false,
            priority: "low",
            isProtected: false,
            visible: [],
            hidden: [],
            liveCount: 0,
            workingLiveCount: 0,
          };
          map.set(unkKey, g);
        }
        return g;
      }
      const exactKey = normalizeWinPathKey(cwd);
      const exact = map.get(exactKey);
      if (exact) return exact;
      const parent = managerProjects.find((mp) =>
        cwdMatchesProject(cwd, mp.path)
      );
      if (parent) {
        return map.get(normalizeWinPathKey(parent.path))!;
      }
      const leaf = cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd;
      const g: ProjectGroup = {
        key: exactKey,
        path: cwd,
        title: leaf,
        fromManager: false,
        priority: "medium",
        isProtected: protectedKeys.has(exactKey),
        visible: [],
        hidden: [],
        liveCount: 0,
        workingLiveCount: 0,
      };
      map.set(exactKey, g);
      return g;
    };

    for (const a of overview?.visibleAgents ?? []) {
      const g = resolveGroup(a.cwd);
      g.visible.push(a);
      if (a.isLive) g.liveCount += 1;
      if (a.isLive && a.state === "working") g.workingLiveCount += 1;
    }

    for (const h of overview?.hiddenAgents ?? []) {
      const g = resolveGroup(h.cwd);
      g.hidden.push(h);
    }

    return [...map.values()].sort((a, b) => {
      if ((a.hidden.length > 0) !== (b.hidden.length > 0)) {
        return a.hidden.length > 0 ? -1 : 1;
      }
      if ((a.liveCount > 0) !== (b.liveCount > 0)) {
        return a.liveCount > 0 ? -1 : 1;
      }
      if (a.isProtected !== b.isProtected) return a.isProtected ? -1 : 1;
      const pr = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
      if (pr !== 0) return pr;
      const totalA = a.visible.length + a.hidden.length;
      const totalB = b.visible.length + b.hidden.length;
      if (totalA !== totalB) return totalB - totalA;
      return a.title.localeCompare(b.title);
    });
  }, [projects, overview]);

  const visibleProjectGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allProjectGroups.filter((g) => {
      if (g.visible.length === 0) return false;
      if (visibleProjectFilter === "live" && g.liveCount === 0) return false;
      if (visibleProjectFilter === "protected" && !g.isProtected) return false;
      if (!q) return true;
      if (
        g.title.toLowerCase().includes(q) ||
        g.path.toLowerCase().includes(q)
      ) {
        return true;
      }
      return g.visible.some(
        (a) =>
          (a.name ?? "").toLowerCase().includes(q) ||
          (a.note ?? "").toLowerCase().includes(q) ||
          a.id.toLowerCase().includes(q) ||
          Boolean(findFtsHit(a.id, a.sessionId))
      );
    });
  }, [allProjectGroups, visibleProjectFilter, query, ftsHitByKey]);

  const hiddenProjectGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allProjectGroups.filter((g) => {
      if (g.hidden.length === 0) return false;
      if (!q) return true;
      if (
        g.title.toLowerCase().includes(q) ||
        g.path.toLowerCase().includes(q)
      ) {
        return true;
      }
      return g.hidden.some(
        (h) =>
          (h.name ?? "").toLowerCase().includes(q) ||
          (h.note ?? "").toLowerCase().includes(q) ||
          h.id.toLowerCase().includes(q) ||
          Boolean(findFtsHit(h.id, h.sessionId))
      );
    });
  }, [allProjectGroups, query, ftsHitByKey]);

  const visibleProjectsCount = useMemo(
    () => allProjectGroups.filter((g) => g.visible.length > 0).length,
    [allProjectGroups]
  );
  const liveVisibleProjectsCount = useMemo(
    () =>
      allProjectGroups.filter((g) => g.visible.length > 0 && g.liveCount > 0)
        .length,
    [allProjectGroups]
  );
  const protectedVisibleProjectsCount = useMemo(
    () =>
      allProjectGroups.filter((g) => g.visible.length > 0 && g.isProtected)
        .length,
    [allProjectGroups]
  );
  const protectedOnlyGroups = useMemo(
    () => allProjectGroups.filter((g) => g.isProtected),
    [allProjectGroups]
  );

  const projectPriorityByCwd = useMemo(() => {
    const indexed = [...projects]
      .map((p) => {
        const key = normalizeWinPathKey(p.path);
        return {
          key,
          prefix: key.endsWith("\\") ? key : `${key}\\`,
          priority: p.priority,
        };
      })
      .filter((x) => x.key.length > 0)
      .sort((a, b) => b.key.length - a.key.length);
    const cache = new Map<string, Priority>();
    return (cwd: string | null): Priority => {
      if (!cwd) return "medium";
      const hit = cache.get(cwd);
      if (hit !== undefined) return hit;
      const cwdKey = normalizeWinPathKey(cwd);
      let res: Priority = "medium";
      for (let i = 0; i < indexed.length; i++) {
        const item = indexed[i];
        if (cwdKey === item.key || cwdKey.startsWith(item.prefix)) {
          res = item.priority;
          break;
        }
      }
      cache.set(cwd, res);
      return res;
    };
  }, [projects]);

  const filteredVisibleFlat = useMemo(() => {
    if (!overview) return [];
    const q = query.trim().toLowerCase();
    const nowMs = Date.now();
    const list = overview.visibleAgents.filter((a) => {
      if (visibleFilter === "active_pinned") {
        if (!a.isLive && !a.isPinned && a.state === "done") return false;
      } else if (visibleFilter === "live") {
        if (!a.isLive) return false;
      } else if (visibleFilter === "protected") {
        if (!a.isProtected) return false;
      }
      if (!matchesAgeFilter(a.updatedAt ?? a.createdAt, ageFilter, nowMs)) {
        return false;
      }
      if (!q) return true;
      if (findFtsHit(a.id, a.sessionId)) return true;
      const hay = [
        a.id,
        a.name ?? "",
        a.note ?? "",
        a.cwd ?? "",
        a.detail ?? "",
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
    return [...list].sort((a, b) => {
      const aWork = a.isLive && a.state === "working" ? 0 : a.isLive ? 1 : 2;
      const bWork = b.isLive && b.state === "working" ? 0 : b.isLive ? 1 : 2;
      if (aWork !== bWork) return aWork - bWork;
      if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
      if (a.isProtected !== b.isProtected) return a.isProtected ? -1 : 1;
      const pr =
        PRIORITY_RANK[projectPriorityByCwd(a.cwd)] -
        PRIORITY_RANK[projectPriorityByCwd(b.cwd)];
      if (pr !== 0) return pr;
      return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
    });
  }, [overview, visibleFilter, ageFilter, query, projectPriorityByCwd, ftsHitByKey]);

  const autoHideEnabled = overview?.autoHideEnabled ?? false;
  const autoHideHours = overview?.autoHideHours ?? 72;
  const autoHideSkipPinned = overview?.autoHideSkipPinned ?? true;
  const autoHideSkipLive = overview?.autoHideSkipLive ?? true;
  const autoHideKeepPerProject = overview?.autoHideKeepPerProject ?? 1;
  const autoHideProtectedStages: LifecycleStage[] =
    overview?.autoHideProtectedStages ?? ["active", "idea", "maintained"];
  const autoHideStagePolicy: "keep_recent" | "skip_all" =
    overview?.autoHideStagePolicy === "skip_all" ? "skip_all" : "keep_recent";
  const autoHibernateEnabled = overview?.autoHibernateEnabled ?? true;
  const autoHibernateMinutes = overview?.autoHibernateMinutes ?? 30;
  const stageByPath = useMemo(() => {
    const m = new Map<string, LifecycleStage>();
    for (const p of projects) {
      const k = normalizeWinPathKey(p.path);
      if (k) m.set(k, p.stage);
    }
    return m;
  }, [projects]);
  const protectedStagesKey = autoHideProtectedStages.join(",");
  const idleLiveCount =
    overview?.idleLiveCount ??
    (overview?.visibleAgents.filter(
      (a) =>
        a.isLive &&
        (a.state === "done" || a.state === "stopped" || a.state === "failed")
    ).length ?? 0);

  const [smartHidePreviewOpen, setSmartHidePreviewOpen] = useState(false);
  const [backendSmartHideCandidates, setBackendSmartHideCandidates] = useState<
    AgentSessionEntry[] | null
  >(null);

  const fallbackSmartHideCandidates = useMemo(() => {
    if (!overview) return [];
    return computeLocalSmartHideCandidates(
      overview.visibleAgents,
      autoHideHours,
      autoHideSkipPinned,
      autoHideSkipLive,
      autoHideKeepPerProject,
      stageByPath,
      autoHideProtectedStages,
      autoHideStagePolicy
    );
  }, [
    overview,
    autoHideHours,
    autoHideSkipPinned,
    autoHideSkipLive,
    autoHideKeepPerProject,
    stageByPath,
    protectedStagesKey,
    autoHideStagePolicy,
  ]);

  useEffect(() => {
    // Only invoke backend preview IPC when the preview drawer is actually open (eliminates wasted 8s IPC storm!)
    if (!overview || !smartHidePreviewOpen) {
      if (!overview) setBackendSmartHideCandidates(null);
      return;
    }
    let cancelled = false;
    api
      .previewSmartHideStaleAgentSessions(
        autoHideHours,
        autoHideSkipPinned,
        autoHideSkipLive,
        autoHideKeepPerProject
      )
      .then((list) => {
        if (!cancelled) setBackendSmartHideCandidates(list);
      })
      .catch(() => {
        if (!cancelled) setBackendSmartHideCandidates(null);
      });
    return () => {
      cancelled = true;
    };
  }, [
    smartHidePreviewOpen,
    overview,
    autoHideHours,
    autoHideSkipPinned,
    autoHideSkipLive,
    autoHideKeepPerProject,
    protectedStagesKey,
    autoHideStagePolicy,
  ]);

  const smartHideCandidates =
    backendSmartHideCandidates ?? fallbackSmartHideCandidates;
  const smartHideCandidateCount = smartHideCandidates.length;

  useEffect(() => {
    if (smartHideCandidateCount === 0 && smartHidePreviewOpen) {
      setSmartHidePreviewOpen(false);
    }
  }, [smartHideCandidateCount, smartHidePreviewOpen]);

  const prunableVaultCount = useMemo(() => {
    if (!overview) return 0;
    const cutoffMs = Date.now() - 30 * 86400_000;
    return overview.hiddenAgents.filter((h) => {
      if (h.isProtected) return false;
      const ms = parseIsoMs(h.hiddenAt);
      return ms !== null && ms <= cutoffMs;
    }).length;
  }, [overview]);

  const { recentHiddenAgents, olderHiddenAgents } = useMemo(() => {
    const all = overview?.hiddenAgents ?? [];
    const q = query.trim().toLowerCase();
    const matched = q
      ? all.filter(
          (h) =>
            Boolean(findFtsHit(h.id, h.sessionId)) ||
            [h.id, h.name ?? "", h.note ?? "", h.cwd ?? ""]
              .join(" ")
              .toLowerCase()
              .includes(q)
        )
      : all;
    const cutoffMs = Date.now() - 7 * 86400_000;
    const recent: HiddenAgentEntry[] = [];
    const older: HiddenAgentEntry[] = [];
    for (const h of matched) {
      const ms = parseIsoMs(h.hiddenAt);
      if (ms !== null && ms < cutoffMs && !q) {
        older.push(h);
      } else {
        recent.push(h);
      }
    }
    return { recentHiddenAgents: recent, olderHiddenAgents: older };
  }, [overview, query]);

  const handleSmartHideNow = async () => {
    setBusyId("__smart_hide__");
    setLastSkippedMsg(null);
    try {
      const rep = await api.smartHideStaleAgentSessions(
        autoHideHours,
        autoHideSkipPinned,
        autoHideSkipLive,
        autoHideKeepPerProject
      );
      onToast(rep.message, rep.failed.length > 0 ? "error" : "success");
      await onReloadOverview(true);
    } catch (err) {
      onToast(`智能隐身失败: ${String(err)}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleUpdateAutoHideConfig = async (patch: {
    autoHideEnabled?: boolean;
    autoHideHours?: number;
    autoHideSkipPinned?: boolean;
    autoHideSkipLive?: boolean;
    autoHideKeepPerProject?: number;
    autoHideProtectedStages?: LifecycleStage[];
    autoHideStagePolicy?: "keep_recent" | "skip_all";
    autoHibernateEnabled?: boolean;
    autoHibernateMinutes?: number;
  }) => {
    try {
      await api.updateAgentStealthConfig(patch);
      await onReloadOverview(true);
    } catch (err) {
      onToast(`保存自动化配置失败: ${String(err)}`, "error");
    }
  };

  const handleHibernateAllIdle = async () => {
    if (idleLiveCount === 0) {
      onToast("当前没有可冬眠的空闲活进程会话", "info");
      return;
    }
    setBusyId("hibernate-all");
    try {
      const rep = await api.hibernateIdleAgentSessions(0);
      await onReloadOverview(true);
      onToast(rep.message, rep.failed.length > 0 ? "error" : "success");
    } catch (err) {
      onToast(`冬眠空闲会话失败: ${String(err)}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleHibernateSingle = async (entry: AgentSessionEntry) => {
    setBusyId(entry.id);
    try {
      const rep = await api.hibernateAgentSession(entry.id);
      await onReloadOverview(true);
      onToast(rep.message, rep.failed.length > 0 ? "error" : "success");
    } catch (err) {
      onToast(`冬眠会话失败: ${String(err)}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleHibernateProject = async (group: ProjectGroup) => {
    if (!group.path) return;
    setBusyId(`hibernate:${group.key}`);
    try {
      const rep = await api.hibernateProjectIdleAgentSessions(group.path);
      await onReloadOverview(true);
      onToast(rep.message, rep.failed.length > 0 ? "error" : "success");
    } catch (err) {
      onToast(`冬眠项目空闲会话失败: ${String(err)}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveSessionNote = async (id: string) => {
    const draft = noteDraft.trim();
    setEditingNoteId(null);
    try {
      await api.setAgentSessionNote(id, draft);
      await onReloadOverview(true);
      onToast(draft ? "已保存会话备注" : "已清除会话备注", "success");
    } catch (err) {
      onToast(`保存备注失败: ${String(err)}`, "error");
    }
  };

  const handlePruneOldVault = () => {
    if (prunableVaultCount === 0) return;
    onConfirm({
      title: `清理 30 天前的已隐身旧卡片（${prunableVaultCount} 条）`,
      description:
        "将移除隐身保险箱（~/.claude/jobs-stealth/）中超过 30 天且未受保护的旧任务卡片文件夹。\n\n• 绝不会删除 ~/.claude/projects/*.jsonl 中的真实对话历史；\n• 随时仍可在对应项目详情的「文档与记忆」中续聊。",
      confirmLabel: "确认清理旧卡片",
      danger: true,
      onConfirm: async () => {
        setBusyId("__prune_vault__");
        try {
          const [pruned] = await api.pruneHiddenAgentVault(30);
          onToast(`已清理 ${pruned} 条 30 天前旧隐身卡片`, "success");
          await onReloadOverview(true);
        } catch (err) {
          onToast(`清理失败: ${String(err)}`, "error");
        } finally {
          setBusyId(null);
        }
      },
    });
  };

  const selectedVisibleSessions = useMemo(
    () =>
      (overview?.visibleAgents ?? []).filter((a) =>
        selectedSessionIds.has(a.id)
      ),
    [overview, selectedSessionIds]
  );
  const selectedHiddenSessions = useMemo(
    () =>
      (overview?.hiddenAgents ?? []).filter((h) =>
        selectedSessionIds.has(h.id)
      ),
    [overview, selectedSessionIds]
  );
  const selectedWorkingSessions = selectedVisibleSessions.filter(
    (a) => a.isLive && a.state === "working"
  );
  const selectedProtectableIds = [
    ...selectedVisibleSessions.map((a) => a.id),
    ...selectedHiddenSessions.map((h) => h.id),
  ];

  const selectAllInCurrentView = () => {
    const next = new Set(selectedSessionIds);
    if (statusTab === "visible") {
      if (layoutMode === "projects") {
        for (const group of visibleProjectGroups) {
          if (!expandedProjects.has(group.key)) continue;
          const active = group.visible.filter(
            (a) => a.isLive || a.isPinned || a.state !== "done"
          );
          const shown =
            showAllHistoryInProject.has(group.key) || active.length === 0
              ? group.visible
              : active;
          shown.forEach((a) => next.add(a.id));
        }
      } else {
        filteredVisibleFlat.forEach((a) => next.add(a.id));
      }
    } else if (statusTab === "hidden") {
      if (layoutMode === "projects") {
        for (const group of hiddenProjectGroups) {
          if (!expandedProjects.has(group.key)) continue;
          group.hidden.forEach((h) => next.add(h.id));
        }
      } else {
        recentHiddenAgents.forEach((h) => next.add(h.id));
        if (showOlderHiddenVault) {
          olderHiddenAgents.forEach((h) => next.add(h.id));
        }
      }
    }
    setSelectedSessionIds(next);
  };

  const clearSelectedSessions = () => setSelectedSessionIds(new Set());

  const executeBatchHide = async (forceWorking: boolean) => {
    const ids = selectedVisibleSessions.map((a) => a.id);
    if (ids.length === 0) return;
    setBusyId("__batch_hide__");
    setLastSkippedMsg(null);
    try {
      const rep = await api.hideAgentSessions(ids, forceWorking);
      if (rep.skippedWorking.length > 0) {
        const names = rep.skippedWorking
          .map((s) => s.name || s.id)
          .join("、");
        setLastSkippedMsg(
          `跳过 ${rep.skippedWorking.length} 条运行中会话：${names}`
        );
      }
      if (rep.failed.length > 0) {
        onToast(rep.failed.join("；"), "error");
      } else {
        onToast(rep.message, "success");
      }
      clearSelectedSessions();
      await onReloadOverview(true);
    } catch (err) {
      onToast(`批量隐身失败: ${String(err)}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  const confirmBatchForceHide = () => {
    if (selectedVisibleSessions.length === 0) return;
    onConfirm({
      title: `强制中止并隐身 ${selectedWorkingSessions.length} 条运行中会话`,
      description: `所选 ${selectedVisibleSessions.length} 条会话中有 ${selectedWorkingSessions.length} 条正在运行中（working）。\n\n确认立即中止这些进程并移入隐身箱吗？（对话记录完好保留）`,
      confirmLabel: "确认强停并隐身",
      danger: true,
      onConfirm: async () => {
        await executeBatchHide(true);
      },
    });
  };

  const handleBatchHide = () => {
    if (selectedVisibleSessions.length === 0) return;
    if (
      selectedWorkingSessions.length > 0 &&
      selectedWorkingSessions.length === selectedVisibleSessions.length
    ) {
      confirmBatchForceHide();
      return;
    }
    executeBatchHide(false);
  };

  const handleBatchRestore = async () => {
    const ids = selectedHiddenSessions.map((h) => h.id);
    if (ids.length === 0) return;
    await handleRestore(ids);
    clearSelectedSessions();
  };

  const handleBatchProtect = async (protect: boolean) => {
    if (!overview || selectedProtectableIds.length === 0) return;
    setBusyId("__protect__");
    try {
      const result = await api.setAgentSessionProtection(selectedProtectableIds, protect);
      const stillProtected = protect ? 0 : result.visibleAgents.filter(
        (entry) => selectedProtectableIds.includes(entry.id) && entry.isProtectedByProject
      ).length + result.hiddenAgents.filter(
        (entry) => selectedProtectableIds.includes(entry.id) && entry.isProtected
      ).length;
      await onReloadOverview(true);
      clearSelectedSessions();
      onToast(
        stillProtected > 0
          ? `已移出会话级保护；${stillProtected} 条仍因项目保护而受保护`
          : protect ? `已保护 ${selectedProtectableIds.length} 条会话` : "已移出会话级保护",
        "success"
      );
    } catch (err) {
      onToast(`更新保护名单失败: ${String(err)}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  const activePinnedCount = useMemo(() => {
    if (!overview) return 0;
    return overview.visibleAgents.filter(
      (a) => a.isLive || a.isPinned || a.state !== "done"
    ).length;
  }, [overview]);

  const protectedVisibleCount = overview?.visibleAgents.filter((entry) => entry.isProtected).length ?? 0;
  const hasHidden = (overview?.hiddenCount ?? 0) > 0;
  const globalHiddenCount =
    overview?.globalHiddenCount ??
    (overview?.hiddenAgents.filter((h) => h.hiddenByGlobalToggle).length ?? 0);
  const globalWillRestore = globalHiddenCount > 0;

  const extraFtsHits = useMemo(() => {
    if (query.trim().length < 2 || ftsHits.length === 0) return [];
    const shownKeys = new Set<string>();
    if (statusTab === "visible") {
      const rows =
        layoutMode === "projects"
          ? visibleProjectGroups.flatMap((g) => g.visible)
          : filteredVisibleFlat;
      for (const a of rows) {
        shownKeys.add(a.id.toLowerCase());
        if (a.sessionId) shownKeys.add(a.sessionId.toLowerCase());
      }
    } else if (statusTab === "hidden") {
      const rows =
        layoutMode === "projects"
          ? hiddenProjectGroups.flatMap((g) => g.hidden)
          : [...recentHiddenAgents, ...olderHiddenAgents];
      for (const h of rows) {
        shownKeys.add(h.id.toLowerCase());
        if (h.sessionId) shownKeys.add(h.sessionId.toLowerCase());
      }
    }
    return ftsHits.filter(
      (h) =>
        !shownKeys.has(h.sessionId.toLowerCase()) &&
        !shownKeys.has(h.shortId.toLowerCase())
    );
  }, [
    query,
    ftsHits,
    statusTab,
    layoutMode,
    visibleProjectGroups,
    filteredVisibleFlat,
    hiddenProjectGroups,
    recentHiddenAgents,
    olderHiddenAgents,
  ]);

  const renderVisibleSessionRow = (
    entry: AgentSessionEntry,
    showCwd: boolean
  ) => {
    const st = stateDot(entry);
    const isBusy = busyId === entry.id;
    const ftsHit = query.trim().length >= 2 ? findFtsHit(entry.id, entry.sessionId) : undefined;
    return (
      <div
        key={entry.id}
        onContextMenu={(e) =>
          openContextMenu(e, { kind: "visibleSession", entry })
        }
        onDoubleClick={() => {
          if (editingNoteId === entry.id) return;
          api
            .openClaudeAttachTerminal(entry.cwd ?? "", entry.id, entry.sessionId)
            .then(() =>
              onToast(
                entry.isLive
                  ? `已接入运行中会话：${entry.name || entry.id}`
                  : `已唤醒原卡片会话：${entry.name || entry.id}`,
                "success"
              )
            )
            .catch((e) => onToast(`接入会话失败: ${String(e)}`, "error"));
        }}
        className="group px-4 py-2.5 text-xs transition hover:bg-[var(--surface-subtle)]/50"
      >
        <div className="flex items-center justify-between gap-3">
        {batchMode && (
          <input
            type="checkbox"
            checked={selectedSessionIds.has(entry.id)}
            onChange={() => toggleSelectedSession(entry.id)}
            title="选择此会话以批量操作"
            className="shrink-0 rounded border-[var(--border-hairline)] accent-[var(--accent-solid)]"
          />
        )}
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span
            title={st.label}
            className={`h-2 w-2 shrink-0 rounded-full ${st.dotClass}`}
          />
          <span
            className="truncate font-medium text-[var(--text-primary)]"
            title={
              [entry.name || entry.id, entry.note, entry.cwd, entry.detail]
                .filter(Boolean)
                .join("\n")
            }
          >
            {entry.name || entry.id}
          </span>
          {editingNoteId === entry.id ? (
            <div className="inline-flex items-center gap-1">
              <input
                autoFocus
                data-testid={`session-note-input-${entry.id}`}
                value={noteDraft}
                onChange={(e) => setNoteDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleSaveSessionNote(entry.id);
                  if (e.key === "Escape") setEditingNoteId(null);
                }}
                onBlur={() => handleSaveSessionNote(entry.id)}
                placeholder="写一句备注（回车保存）..."
                className="w-36 rounded border border-[var(--accent)] bg-[var(--surface-panel)] px-1.5 py-0.5 text-[11px] text-[var(--text-primary)] focus:outline-none"
              />
              <button
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault();
                  handleSaveSessionNote(entry.id);
                }}
                className="rounded bg-[var(--accent-solid)] p-0.5 text-white"
              >
                <Check className="h-3 w-3" />
              </button>
            </div>
          ) : entry.note ? (
            <button
              type="button"
              onClick={() => {
                setEditingNoteId(entry.id);
                setNoteDraft(entry.note ?? "");
              }}
              title="点击修改会话备注"
              className="max-w-[160px] shrink-0 truncate rounded bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
            >
              {entry.note}
            </button>
          ) : null}
          {entry.isUnread && (
            <span
              data-testid={`session-unread-dot-${entry.id}`}
              title="刚刚完成尚未查看（点开接入或点已读自动消除）"
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-medium text-rose-600 dark:text-rose-300"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-rose-500" />
              刚完成
            </span>
          )}
          {entry.isPinned && (
            <Pin className="h-3 w-3 shrink-0 text-amber-500/80" />
          )}
          {entry.isProtected && (
            <span
              title={
                entry.isProtectedSession
                  ? "会话级保护（防隐身）"
                  : "由所属项目保护（防隐身）"
              }
              className="shrink-0 text-violet-500/85"
            >
              <ShieldCheck className="h-3 w-3" />
            </span>
          )}
          {showCwd && entry.cwd && (
            <span className="hidden truncate font-mono text-[11px] text-[var(--text-muted)] md:inline">
              {entry.cwd.split(/[\\/]/).filter(Boolean).pop()}
            </span>
          )}
          {entry.updatedAt && (
            <span className="shrink-0 font-mono text-[11px] text-[var(--text-muted)]">
              {formatRelativeTime(entry.updatedAt)}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1 opacity-80 transition group-hover:opacity-100">
          {entry.isUnread && (
            <button
              type="button"
              data-testid={`session-mark-read-${entry.id}`}
              disabled={busyId !== null}
              onClick={async () => {
                setBusyId(`read:${entry.id}`);
                try {
                  await api.markAgentSessionsRead([entry.id]);
                  await onReloadOverview(true);
                } catch (err) {
                  onToast(`标记已读失败: ${String(err)}`, "error");
                } finally {
                  setBusyId(null);
                }
              }}
              title="标记为已读并消除红点"
              className="inline-flex items-center gap-0.5 rounded-md border border-rose-500/30 bg-rose-500/10 px-1.5 py-1 text-[10.5px] font-medium text-rose-600 hover:bg-rose-500/20 disabled:opacity-40 dark:text-rose-300"
            >
              <Check className="h-3 w-3" />
              已读
            </button>
          )}
          {entry.isLive &&
            (entry.state === "done" ||
              entry.state === "stopped" ||
              entry.state === "failed") && (
              <button
                type="button"
                data-testid={`stealth-hibernate-${entry.id}`}
                disabled={busyId !== null}
                onClick={() => handleHibernateSingle(entry)}
                title="冬眠此空闲会话（claude stop）：立即释放进程与 MCP 内存，完整保留历史随时可续聊"
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-[var(--accent)] transition hover:bg-[var(--accent-soft)] disabled:opacity-40"
              >
                <Moon className="h-3.5 w-3.5" />
                冬眠
              </button>
            )}

          <button
            onClick={() => handleHideSingle(entry)}
            disabled={busyId !== null}
            title="从 Agent View 隐身此会话"
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition disabled:opacity-50 ${
              entry.isLive && (entry.state === "working" || entry.state === "blocked")
                ? "text-amber-600 hover:bg-amber-500/12 dark:text-amber-400"
                : "text-violet-700 hover:bg-violet-500/12 dark:text-violet-300"
            }`}
          >
            <EyeOff className="h-3 w-3" />
            {isBusy ? "..." : "隐身"}
          </button>

          <button
            type="button"
            onClick={() =>
              api
                .openClaudeAttachTerminal(entry.cwd ?? "", entry.id, entry.sessionId)
                .then(() =>
                  onToast(
                    entry.isLive
                      ? `已接入运行中会话：${entry.name || entry.id}`
                      : `已唤醒原卡片会话：${entry.name || entry.id}`,
                    "success"
                  )
                )
                .catch((e) => onToast(`接入会话失败: ${String(e)}`, "error"))
            }
            title={
              entry.isLive
                ? "直接接入运行中的原会话（claude attach，双击本行也可快速接入）"
                : "通过 claude attach 唤醒该 Agent View 卡片继续对话（双击本行也可快速接入）"
            }
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition ${
              entry.isLive
                ? "bg-[var(--accent-soft)] text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
                : "text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--accent)]"
            }`}
          >
            <Terminal className="h-3.5 w-3.5" />
            {entry.isLive ? "接入" : ""}
          </button>

          <button
            type="button"
            data-testid={`session-more-btn-${entry.id}`}
            onClick={(e) =>
              openContextMenu(e, { kind: "visibleSession", entry })
            }
            title="更多操作：置顶 / 保护 / 备注 / 记入进展 / 打开目录（也可直接右键本行）"
            className="rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </button>
        </div>
        </div>
        {ftsHit?.snippet && (
          <div className="mt-1.5 ml-4.5 line-clamp-2 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
            <span className="mr-1.5 rounded bg-[var(--accent-soft)] px-1 py-0.5 text-[9.5px] font-medium text-[var(--accent)]">
              正文命中
            </span>
            <HighlightSnippet text={ftsHit.snippet} query={query} />
          </div>
        )}
      </div>
    );
  };

  const renderHiddenSessionRow = (h: HiddenAgentEntry, showCwd: boolean) => {
    const ftsHit = query.trim().length >= 2 ? findFtsHit(h.id, h.sessionId) : undefined;
    return (
    <div
      key={h.id}
      onContextMenu={(e) =>
        openContextMenu(e, { kind: "hiddenSession", entry: h })
      }
      className="bg-violet-500/5 px-4 py-2.5 text-xs transition hover:bg-violet-500/10"
    >
      <div className="flex items-center justify-between gap-3">
      {batchMode && (
        <input
          type="checkbox"
          checked={selectedSessionIds.has(h.id)}
          onChange={() => toggleSelectedSession(h.id)}
          title="选择此会话以批量操作"
          className="shrink-0 rounded border-[var(--border-hairline)] accent-[var(--accent-solid)]"
        />
      )}
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <EyeOff className="h-3.5 w-3.5 shrink-0 text-violet-500" />
        <span
          className="truncate font-medium text-[var(--text-primary)]"
          title={h.cwd ?? undefined}
        >
          {h.name || h.id}
        </span>
        {h.note && (
          <span className="max-w-[160px] shrink-0 truncate rounded bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
            {h.note}
          </span>
        )}
        {showCwd && h.cwd && (
          <span className="hidden truncate font-mono text-[11px] text-[var(--text-muted)] md:inline">
            {h.cwd.split(/[\\/]/).filter(Boolean).pop()}
          </span>
        )}
        <span className="shrink-0 font-mono text-[11px] text-[var(--text-muted)]">
          {formatRelativeTime(h.hiddenAt)}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <button
          onClick={() => handleRestore([h.id])}
          disabled={busyId !== null}
          className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/12 disabled:opacity-50 dark:text-emerald-300"
        >
          <Eye className="h-3 w-3" />
          恢复
        </button>
        {h.cwd && h.sessionId && (
          <button
            onClick={() => handleRestore([h.id], h)}
            disabled={busyId !== null}
            title="恢复并在终端直接续聊"
            className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--accent)] disabled:opacity-50"
          >
            <Terminal className="h-3.5 w-3.5" />
          </button>
        )}
        <button
          type="button"
          onClick={(e) =>
            openContextMenu(e, { kind: "hiddenSession", entry: h })
          }
          title="更多操作（或直接右键本行）"
          className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
        >
          <MoreHorizontal className="h-3.5 w-3.5" />
        </button>
      </div>
      </div>
      {ftsHit?.snippet && (
        <div className="mt-1.5 ml-6 line-clamp-2 rounded-md border border-violet-500/20 bg-violet-500/[0.06] px-2 py-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
          <span className="mr-1.5 rounded bg-violet-500/15 px-1 py-0.5 text-[9.5px] font-medium text-violet-700 dark:text-violet-300">
            正文命中
          </span>
          <HighlightSnippet text={ftsHit.snippet} query={query} />
        </div>
      )}
    </div>
    );
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Compact Header */}
      <div className="shrink-0 space-y-2 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 py-2.5">
        {/* Layer 1: Title + Inline Stats + Global Actions */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-sm font-semibold tracking-tight text-[var(--text-primary)]">
              Agent 隐身
            </h1>
            <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
              <span>
                <strong className="font-mono text-[var(--accent)]">
                  {overview?.liveCount ?? 0}
                </strong>{" "}
                活进程
              </span>
              {(overview?.unreadCount ?? 0) > 0 && (
                <>
                  <span>·</span>
                  <span className="inline-flex items-center gap-1 text-rose-600 dark:text-rose-300">
                    <span className="h-1.5 w-1.5 rounded-full bg-rose-500" />
                    <strong className="font-mono">{overview?.unreadCount}</strong>{" "}
                    未读完成
                    <button
                      type="button"
                      data-testid="stealth-mark-all-read-btn"
                      disabled={busyId !== null}
                      onClick={async () => {
                        setBusyId("__mark_all_read__");
                        try {
                          await api.markAllAgentSessionsRead();
                          await onReloadOverview(true);
                          onToast("已将全部已完成会话标为已读", "success");
                        } catch (err) {
                          onToast(`操作失败: ${String(err)}`, "error");
                        } finally {
                          setBusyId(null);
                        }
                      }}
                      className="ml-0.5 rounded bg-rose-500/12 px-1.5 py-0.5 text-[10.5px] font-medium hover:bg-rose-500/20 disabled:opacity-40"
                    >
                      全部已读
                    </button>
                  </span>
                </>
              )}
              <span>·</span>
              <span>
                <strong
                  className={`font-mono ${
                    hasHidden
                      ? "text-violet-600 dark:text-violet-300"
                      : "text-[var(--text-primary)]"
                  }`}
                >
                  {overview?.hiddenCount ?? 0}
                </strong>{" "}
                隐身中
              </span>
              <span>·</span>
              <button
                type="button"
                data-testid="stealth-protected-list-toggle"
                onClick={() => setProtectedListOpen((v) => !v)}
                title="查看或管理免被一键隐身/自动隐身的受保护项目名单"
                className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 transition ${
                  protectedListOpen
                    ? "bg-violet-500/15 text-violet-700 dark:text-violet-300"
                    : "hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                }`}
              >
                <ShieldCheck className="h-3 w-3 text-violet-500" />
                <strong className="font-mono text-[var(--text-primary)]">
                  {(overview?.protectedProjectPaths.length ?? 0) +
                    (overview?.protectedSessionIds.length ?? 0)}
                </strong>{" "}
                保护名单
              </button>
              {trustOverview &&
                (trustOverview.untrustedManagedCount > 0 ||
                  trustOverview.untrustedExternalCount > 0) && (
                  <>
                    <span>·</span>
                    <button
                      type="button"
                      data-testid="stealth-trust-drawer-toggle"
                      onClick={() => setTrustDrawerOpen((v) => !v)}
                      title="查看或一键修复 ~/.claude.json 中未信任目录与盘符大小写冲突"
                      className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-medium transition ${
                        trustDrawerOpen
                          ? "bg-amber-500/20 text-amber-800 dark:text-amber-200"
                          : "bg-amber-500/12 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
                      }`}
                    >
                      <AlertTriangle className="h-3 w-3" />
                      <strong className="font-mono">
                        {trustOverview.untrustedManagedCount +
                          trustOverview.untrustedExternalCount}
                      </strong>{" "}
                      目录待信任
                    </button>
                  </>
                )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            {(() => {
              const pinnedStoppedCount = (overview?.visibleAgents ?? []).filter(
                (a) =>
                  a.isPinned &&
                  !a.isLive &&
                  (a.state === "stopped" ||
                    a.state === "done" ||
                    a.state === "unknown")
              ).length;
              if (pinnedStoppedCount === 0) return null;
              return (
                <button
                  type="button"
                  data-testid="stealth-unpin-stopped-btn"
                  disabled={busyId !== null}
                  onClick={async () => {
                    setBusyId("unpin-stopped");
                    try {
                      const removed = await api.unpinStoppedAgentSessions();
                      onToast(
                        removed > 0
                          ? `已取消 ${removed} 条已停止会话的置顶`
                          : "没有需要清理的已停止置顶会话",
                        "success"
                      );
                      await onReloadOverview(true);
                    } catch (err) {
                      onToast(`清理置顶失败: ${String(err)}`, "error");
                    } finally {
                      setBusyId(null);
                    }
                  }}
                  title="仅取消离线且处于 stopped / done 状态的置顶会话，保留活跃会话的置顶"
                  className="inline-flex items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-xs font-medium text-amber-700 transition hover:bg-amber-500/20 disabled:opacity-60 dark:text-amber-300"
                >
                  <PinOff className="h-3.5 w-3.5" />
                  清理已停止置顶 ({pinnedStoppedCount})
                </button>
              );
            })()}
            {idleLiveCount > 0 && (
              <button
                type="button"
                data-testid="hibernate-idle-sessions-btn"
                disabled={busyId !== null}
                onClick={handleHibernateAllIdle}
                title={`对 ${idleLiveCount} 个已完成/失败且未受保护的挂机活进程执行 claude stop，释放 Claude 与 MCP 内存；绝不碰运行中/待确认会话，历史记录完好保留`}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1.5 text-xs font-medium text-[var(--accent)] transition hover:bg-[var(--accent-soft-hover)] disabled:opacity-50"
              >
                <Moon className="h-3.5 w-3.5" />
                {busyId === "hibernate-all"
                  ? "冬眠释放中..."
                  : `冬眠空闲会话 (${idleLiveCount})`}
              </button>
            )}
            {tmpStats && tmpStats.totalBytes > 0 && (
              <button
                type="button"
                data-testid="clean-jobs-tmp-btn"
                disabled={busyId !== null}
                onClick={() => {
                  const mb = tmpStats.totalBytes / 1024 / 1024;
                  const human =
                    mb >= 1024
                      ? `${(mb / 1024).toFixed(2)} GB`
                      : `${mb.toFixed(1)} MB`;
                  onConfirm({
                    title: `清理任务 tmp 缓存（约 ${human}）？`,
                    description: `将仅清理 ${tmpStats.cleanableDirCount} 个已停止任务目录内的 tmp/ 临时缓存（跳过 ${tmpStats.skippedLiveCount} 个运行中会话）。所有 Agent View 卡片与 .jsonl 对话记录 100% 保留。`,
                    confirmLabel: "安全清理 tmp",
                    danger: false,
                    onConfirm: async () => {
                      setBusyId("clean-tmp");
                      try {
                        const rep = await api.cleanJobsTmpCache();
                        onToast(rep.message, "success");
                        const fresh = await api.inspectJobsTmpCache();
                        setTmpStats(fresh);
                      } catch (err) {
                        onToast(`清理 tmp 失败: ${String(err)}`, "error");
                      } finally {
                        setBusyId(null);
                      }
                    },
                  });
                }}
                title="只清理已停止会话的 tmp/ 临时缓存，绝不删除任务卡片和真实对话记录"
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5 text-[var(--accent)]" />
                清 tmp (
                {tmpStats.totalBytes >= 1024 * 1024 * 1024
                  ? `${(tmpStats.totalBytes / 1024 / 1024 / 1024).toFixed(1)} GB`
                  : `${Math.max(1, Math.round(tmpStats.totalBytes / 1024 / 1024))} MB`}
                )
              </button>
            )}

            <button
              onClick={handleGlobalToggle}
              disabled={busyId !== null}
              title="快捷键 Alt + Shift + H（仅作用于老板键一键隐身/恢复，不影响手动或智能隐身的条目）"
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium text-white shadow-xs transition disabled:opacity-60 ${
                globalWillRestore
                  ? "bg-emerald-600 hover:bg-emerald-700"
                  : "bg-violet-600 hover:bg-violet-700"
              }`}
            >
              {globalWillRestore ? (
                <>
                  <Eye className="h-3.5 w-3.5" />
                  一键恢复 ({globalHiddenCount})
                </>
              ) : (
                <>
                  <EyeOff className="h-3.5 w-3.5" />
                  一键隐身
                </>
              )}
              <kbd className="rounded bg-white/15 px-1 py-0.5 font-mono text-[10px]">
                Alt+Shift+H
              </kbd>
            </button>

            <button
              onClick={() => onReloadOverview(false)}
              disabled={loading}
              title="刷新 Agent View 状态"
              className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
              />
            </button>
          </div>
        </div>

        {/* Layer 2: Primary Status Tabs (Visible | Hidden | Deleted) + Layout + Filters */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {/* Primary 3 mutually-exclusive status tabs */}
            <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
              <button
                type="button"
                data-testid="stealth-tab-visible"
                onClick={() => switchStatusTab("visible")}
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                  statusTab === "visible"
                    ? "bg-[var(--surface-panel)] text-[var(--accent)] shadow-xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Eye className="h-3.5 w-3.5" />
                当前可见
                <span className="font-mono text-[10px] opacity-75">
                  {overview?.visibleAgents.length ?? 0}
                </span>
              </button>
              {!hideAgyTab && (
                <button
                  type="button"
                  data-testid="stealth-tab-agy"
                  onClick={() => switchStatusTab("agy")}
                  className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                    statusTab === "agy"
                      ? "bg-[var(--surface-panel)] text-[var(--accent)] shadow-xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  反重力会话
                  <span className="font-mono text-[10px] opacity-75">
                    {overview?.agySessions?.length ?? 0}
                  </span>
                </button>
              )}
              <button
                type="button"
                data-testid="stealth-tab-hidden"
                onClick={() => switchStatusTab("hidden")}
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                  statusTab === "hidden"
                    ? "bg-[var(--surface-panel)] text-violet-700 shadow-xs dark:text-violet-300"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <EyeOff className="h-3.5 w-3.5" />
                已隐身
                <span className="font-mono text-[10px] opacity-75">
                  {overview?.hiddenCount ?? 0}
                </span>
              </button>
              <button
                type="button"
                data-testid="stealth-tab-deleted"
                onClick={() => switchStatusTab("deleted")}
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                  statusTab === "deleted"
                    ? "bg-[var(--surface-panel)] text-amber-700 shadow-xs dark:text-amber-300"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                已删除
              </button>
            </div>

            {statusTab !== "deleted" && statusTab !== "agy" && (
              <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setLayoutMode("projects")}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium transition ${
                    layoutMode === "projects"
                      ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <FolderLock className="h-3 w-3" />
                  按项目
                </button>
                <button
                  type="button"
                  onClick={() => setLayoutMode("sessions")}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium transition ${
                    layoutMode === "sessions"
                      ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Layers className="h-3 w-3" />
                  按会话
                </button>
              </div>
            )}

            {statusTab === "visible" ? (
              layoutMode === "projects" ? (
                <div className="flex items-center gap-1 text-xs">
                  {(
                    [
                      ["all", "全部", visibleProjectsCount],
                      ["live", "活进程", liveVisibleProjectsCount],
                      ["protected", "受保护", protectedVisibleProjectsCount],
                    ] as const
                  ).map(([key, label, cnt]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setVisibleProjectFilter(key)}
                      className={`rounded-md px-2 py-1 text-xs font-medium transition ${
                        visibleProjectFilter === key
                          ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                      }`}
                    >
                      {label}
                      <span className="ml-1 font-mono text-[10px] opacity-65">
                        {cnt}
                      </span>
                    </button>
                  ))}
                </div>
              ) : (
                <div className="flex items-center gap-1 text-xs">
                  {(
                    [
                      ["active_pinned", "活跃", activePinnedCount],
                      ["live", "活进程", overview?.liveCount ?? 0],
                      ["protected", "保护", protectedVisibleCount],
                      ["all", "全部", overview?.visibleAgents.length ?? 0],
                    ] as const
                  ).map(([key, label, cnt]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setVisibleFilter(key)}
                      className={`rounded-md px-2 py-1 text-xs font-medium transition ${
                        visibleFilter === key
                          ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                      }`}
                    >
                      {label}
                      <span className="ml-1 font-mono text-[10px] opacity-65">
                        {cnt}
                      </span>
                    </button>
                  ))}
                </div>
              )
            ) : statusTab === "hidden" ? (
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                {hasHidden && overview && (
                  <button
                    type="button"
                    data-testid="stealth-restore-all-hidden-btn"
                    onClick={() =>
                      handleRestore(overview.hiddenAgents.map((h) => h.id))
                    }
                    disabled={busyId !== null}
                    className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/12 px-2.5 py-1 text-[11px] font-medium text-emerald-700 transition hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
                  >
                    <Eye className="h-3 w-3" />
                    全部恢复 ({overview.hiddenCount})
                  </button>
                )}
                {prunableVaultCount > 0 && (
                  <button
                    type="button"
                    data-testid="prune-vault-btn"
                    onClick={handlePruneOldVault}
                    disabled={busyId !== null}
                    title="仅清理 jobs-stealth 保险箱中超过 30 天的旧卡片，绝不删除真实 .jsonl 对话记录"
                    className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/8 px-2 py-1 text-[11px] font-medium text-rose-600 transition hover:bg-rose-500/15 disabled:opacity-50 dark:text-rose-300"
                  >
                    <Trash2 className="h-3 w-3" />
                    清理30天前旧卡片 ({prunableVaultCount})
                  </button>
                )}
              </div>
            ) : (
              <span className="text-[11px] text-[var(--text-muted)]">
                扫描 ~/.claude/projects 中完整留存但卡片已从 Agent View 删除的历史会话
              </span>
            )}
          </div>

          {statusTab !== "deleted" && (
            <div className="flex items-center gap-1.5">
              <div className="relative w-52">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  type="text"
                  data-search-input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索项目、标题或对话正文..."
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1 pr-2.5 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                />
                {ftsSearching && (
                  <span className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-[10px] text-[var(--accent)]">
                    搜正文…
                  </span>
                )}
              </div>
              <button
                type="button"
                data-testid="stealth-batch-toggle"
                onClick={() => {
                  setBatchMode((prev) => {
                    if (prev) setSelectedSessionIds(new Set());
                    return !prev;
                  });
                }}
                title="开启或退出批量选择模式"
                className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                  batchMode
                    ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                }`}
              >
                {batchMode ? "退出批量" : "批量"}
              </button>
              {batchMode && (
                <button
                  type="button"
                  onClick={selectAllInCurrentView}
                  title="选择当前筛选下已展开、可见的会话"
                  className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                >
                  全选
                </button>
              )}
            </div>
          )}
        </div>

        {/* Inline Claude Trust Governance Drawer */}
        {trustDrawerOpen && (
          <ClaudeTrustCard
            compact
            onChanged={reloadTrustOverview}
            onToast={onToast}
          />
        )}

        {/* Protected Rules Drawer (lightweight, replaces showing 0-session protected shells in main list) */}
        {protectedListOpen && (
          <div
            data-testid="stealth-protected-list-panel"
            className="rounded-xl border border-violet-500/30 bg-violet-500/[0.04] px-3.5 py-2.5 text-xs"
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-medium text-violet-700 dark:text-violet-300">
                <ShieldCheck className="h-3.5 w-3.5" />
                <span>
                  保护名单（{protectedOnlyGroups.length} 个项目 ·{" "}
                  {overview?.protectedSessionIds.length ?? 0} 条单会话保护）
                </span>
                <span className="text-[11px] font-normal text-[var(--text-muted)]">
                  受保护项目不会在一键隐身或后台自动隐身时被隐藏；无可见会话时不再在主列表占空壳
                </span>
              </div>
              <button
                type="button"
                onClick={() => setProtectedListOpen(false)}
                className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                收起
              </button>
            </div>
            {protectedOnlyGroups.length === 0 ? (
              <p className="text-[11px] text-[var(--text-muted)]">
                暂无项目级保护规则。可在项目卡片右侧点击盾牌图标添加保护。
              </p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {protectedOnlyGroups.map((g) => (
                  <span
                    key={g.key}
                    title={g.path}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-violet-500/25 bg-[var(--surface-panel)] px-2.5 py-1 text-[11px]"
                  >
                    <span className="font-medium text-[var(--text-primary)]">
                      {g.title}
                    </span>
                    <span className="font-mono text-[10px] text-[var(--text-muted)]">
                      可见 {g.visible.length} · 隐 {g.hidden.length}
                    </span>
                    {g.path && (
                      <button
                        type="button"
                        disabled={busyId !== null}
                        onClick={() => handleToggleProtectProject(g.path)}
                        className="text-[10.5px] text-rose-600 hover:underline disabled:opacity-40 dark:text-rose-400"
                      >
                        取消保护
                      </button>
                    )}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Layer 3: Compact Automation Summary Strip + Expandable Strategy Drawer (only on Visible tab) */}
        {statusTab === "visible" && (
        <div className="space-y-2 border-t border-[var(--border-hairline)]/65 pt-2 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              data-testid="smart-hide-now-btn"
              onClick={handleSmartHideNow}
              disabled={busyId !== null || smartHideCandidateCount === 0}
              title="将超过阈值的非受保护、非运行中会话一键移入隐身保险箱（100% 可逆）"
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-2.5 py-1 text-xs font-medium text-white shadow-2xs transition hover:bg-[var(--accent-solid-hover)] disabled:opacity-45"
            >
              <Sparkles className="h-3 w-3" />
              <span>一键智能隐身</span>
              <span className="rounded-full bg-white/20 px-1.5 py-0.2 font-mono text-[10px]">
                {smartHideCandidateCount}
              </span>
            </button>

            <span
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] ${
                autoHibernateEnabled
                  ? "bg-[var(--accent-soft)] font-medium text-[var(--accent)]"
                  : "bg-[var(--surface-subtle)] text-[var(--text-muted)]"
              }`}
              title="空闲自动冬眠：仅停止已完成/失败的挂机进程释放内存，保留历史，不受保护名单阻塞"
            >
              <Moon className="h-3 w-3" />
              {autoHibernateEnabled
                ? `自动冬眠: ${autoHibernateMinutes >= 60 ? `${autoHibernateMinutes / 60}小时` : `${autoHibernateMinutes}分钟`}`
                : "自动冬眠: 关闭"}
            </span>

            <span
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] ${
                autoHideEnabled
                  ? "bg-emerald-500/12 font-medium text-emerald-700 dark:text-emerald-300"
                  : "bg-[var(--surface-subtle)] text-[var(--text-muted)]"
              }`}
            >
              <Clock className="h-3 w-3" />
              {autoHideEnabled
                ? `自动隐身: ${AUTO_HIDE_PRESETS.find((o) => o.hours === autoHideHours)?.label ?? `${autoHideHours}h`}`
                : "自动隐身: 关闭"}
            </span>

            <span
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] ${
                autoHideProtectedStages.length > 0
                  ? "bg-[var(--accent-soft)] font-medium text-[var(--accent)]"
                  : "bg-[var(--surface-subtle)] text-[var(--text-muted)]"
              }`}
              title={
                autoHideProtectedStages.length > 0
                  ? `智能隐身阶段保护（${autoHideStagePolicy === "skip_all" ? "完全不隐身" : `保底留最近 ${Math.max(1, autoHideKeepPerProject)} 条`}）：${autoHideProtectedStages.map((s) => STAGE_META[s].label).join("、")}；其余阶段超时可清零`
                  : "未启用按阶段区分"
              }
            >
              <Shield className="h-3 w-3" />
              {autoHideProtectedStages.length > 0
                ? `阶段保底: ${autoHideProtectedStages.map((s) => STAGE_META[s].label).join("/")}${autoHideStagePolicy === "skip_all" ? " (全免)" : ""}`
                : "阶段保底: 关闭"}
            </span>

            {smartHideCandidateCount > 0 && (
              <button
                data-testid="smart-hide-preview-toggle"
                onClick={() => setSmartHidePreviewOpen((v) => !v)}
                className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px] font-medium transition ${
                  smartHidePreviewOpen
                    ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {smartHidePreviewOpen ? (
                  <ChevronDown className="h-3 w-3" />
                ) : (
                  <ChevronRight className="h-3 w-3" />
                )}
                <span>预览 {smartHideCandidateCount} 条</span>
              </button>
            )}

            <button
              type="button"
              data-testid="stealth-strategy-drawer-toggle"
              onClick={() => setStrategyOpen((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px] font-medium transition ${
                strategyOpen
                  ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Settings2 className="h-3 w-3" />
              <span>策略设置</span>
              {strategyOpen ? (
                <ChevronDown className="h-3 w-3" />
              ) : (
                <ChevronRight className="h-3 w-3" />
              )}
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {layoutMode === "sessions" && (
              <div className="inline-flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
                {(
                  [
                    ["all", "全部时间"],
                    ["24h", "24h内"],
                    ["stale_3d", "3天前"],
                    ["stale_7d", "7天前"],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    onClick={() => setAgeFilter(key)}
                    className={`rounded px-2 py-0.5 transition ${
                      ageFilter === key
                        ? "bg-[var(--surface-panel)] font-medium text-[var(--accent)] shadow-2xs"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
            {statusTab === "visible" && (
              <span className="hidden text-[10.5px] text-[var(--text-muted)] lg:inline">
                提示：右键任意项目或会话可呼出完整菜单 · 双击会话快速接入
              </span>
            )}
          </div>
          </div>

          {strategyOpen && (
            <div
              data-testid="stealth-strategy-drawer"
              className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/90 px-3 py-2 text-[11px]"
            >
              <div className="inline-flex items-center gap-1.5">
                <span className="font-medium text-[var(--text-secondary)]">智能隐身：</span>
                <select
                  data-testid="smart-hide-hours-select"
                  value={autoHideHours}
                  onChange={(e) =>
                    handleUpdateAutoHideConfig({
                      autoHideHours: Number(e.target.value),
                    })
                  }
                  className="cursor-pointer rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 text-[11px] text-[var(--text-primary)] focus:outline-none"
                >
                  {AUTO_HIDE_PRESETS.map((opt) => (
                    <option key={opt.hours} value={opt.hours}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <select
                  data-testid="smart-hide-keep-select"
                  value={autoHideKeepPerProject}
                  onChange={(e) =>
                    handleUpdateAutoHideConfig({
                      autoHideKeepPerProject: Number(e.target.value),
                    })
                  }
                  className="cursor-pointer rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 text-[11px] text-[var(--text-primary)] focus:outline-none"
                >
                  {KEEP_PER_PROJECT_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <label className="inline-flex cursor-pointer items-center gap-1 text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={autoHideSkipPinned}
                  onChange={(e) =>
                    handleUpdateAutoHideConfig({
                      autoHideSkipPinned: e.target.checked,
                    })
                  }
                  className="rounded accent-[var(--accent-solid)]"
                />
                跳过置顶
              </label>

              <label className="inline-flex cursor-pointer items-center gap-1 text-[var(--text-secondary)]">
                <input
                  data-testid="smart-hide-skip-live"
                  type="checkbox"
                  checked={autoHideSkipLive}
                  onChange={(e) =>
                    handleUpdateAutoHideConfig({
                      autoHideSkipLive: e.target.checked,
                    })
                  }
                  className="rounded accent-[var(--accent-solid)]"
                />
                跳过在线进程
              </label>

              <label className="inline-flex cursor-pointer items-center gap-1 text-[var(--text-secondary)]">
                <input
                  data-testid="auto-hide-toggle"
                  type="checkbox"
                  checked={autoHideEnabled}
                  onChange={(e) =>
                    handleUpdateAutoHideConfig({
                      autoHideEnabled: e.target.checked,
                    })
                  }
                  className="rounded accent-emerald-600"
                />
                后台自动隐身
              </label>

              <span className="h-3.5 w-px bg-[var(--border-hairline)]" />

              <label
                title="仅停止已完成/失败的挂机进程释放内存，绝不触碰运行中/待确认会话，不删历史，不受保护名单阻塞"
                className="inline-flex cursor-pointer items-center gap-1 text-[var(--text-secondary)]"
              >
                <input
                  data-testid="auto-hibernate-toggle"
                  type="checkbox"
                  checked={autoHibernateEnabled}
                  onChange={(e) =>
                    handleUpdateAutoHideConfig({
                      autoHibernateEnabled: e.target.checked,
                    })
                  }
                  className="rounded accent-[var(--accent-solid)]"
                />
                空闲自动冬眠
              </label>

              {autoHibernateEnabled && (
                <select
                  data-testid="auto-hibernate-minutes-select"
                  value={autoHibernateMinutes}
                  onChange={(e) =>
                    handleUpdateAutoHideConfig({
                      autoHibernateMinutes: Number(e.target.value),
                    })
                  }
                  className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                >
                  <option value={15}>闲置 15 分钟</option>
                  <option value={30}>闲置 30 分钟</option>
                  <option value={60}>闲置 1 小时</option>
                  <option value={120}>闲置 2 小时</option>
                </select>
              )}

              <span className="h-3.5 w-px bg-[var(--border-hairline)]" />

              <label
                title="恢复隐身会话时，仅自动置顶活跃或等待中的会话；不会置顶已停止离线会话"
                className="inline-flex cursor-pointer items-center gap-1 text-[var(--text-secondary)]"
              >
                <input
                  type="checkbox"
                  checked={overview?.pinOnRestore ?? false}
                  onChange={(e) => handleTogglePinOnRestore(e.target.checked)}
                  className="rounded accent-violet-600"
                />
                恢复活跃置顶
              </label>

              {lastAutoHideRun && (
                <span
                  data-testid="auto-hide-last-run"
                  className="ml-auto text-[10.5px] text-[var(--text-muted)]"
                >
                  上次自动隐身检查 {formatShortTime(lastAutoHideRun.at)} ·{" "}
                  {lastAutoHideRun.hiddenCount > 0
                    ? `隐身 ${lastAutoHideRun.hiddenCount} 条`
                    : "无新增"}
                </span>
              )}

              {/* Stage-aware smart-hide row */}
              <div className="flex w-full flex-wrap items-center gap-2 border-t border-[var(--border-hairline)]/70 pt-2">
                <span className="font-medium text-[var(--text-secondary)]">
                  项目阶段保护：
                </span>
                <div className="flex flex-wrap items-center gap-1">
                  {ALL_STAGES.map((st) => {
                    const selected = autoHideProtectedStages.includes(st);
                    return (
                      <button
                        key={st}
                        type="button"
                        data-testid={`smart-hide-stage-${st}`}
                        onClick={() => {
                          const next = selected
                            ? autoHideProtectedStages.filter((x) => x !== st)
                            : [...autoHideProtectedStages, st];
                          handleUpdateAutoHideConfig({
                            autoHideProtectedStages: next,
                          });
                        }}
                        className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition ${
                          selected
                            ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                            : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {STAGE_META[st].label}
                      </button>
                    );
                  })}
                </div>

                {autoHideProtectedStages.length > 0 && (
                  <div className="inline-flex rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5">
                    <button
                      type="button"
                      data-testid="smart-hide-stage-policy-keep-recent"
                      onClick={() =>
                        handleUpdateAutoHideConfig({
                          autoHideStagePolicy: "keep_recent",
                        })
                      }
                      title="推荐：选中阶段每项目至少保留最近 N 条会话不消失，仍清理其内部更早堆积；未选中阶段超时允许彻底清零"
                      className={`rounded px-2 py-0.5 text-[10.5px] font-medium transition ${
                        autoHideStagePolicy === "keep_recent"
                          ? "bg-[var(--accent-solid)] text-white"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      保底留最近 {Math.max(1, autoHideKeepPerProject)} 条（推荐）
                    </button>
                    <button
                      type="button"
                      data-testid="smart-hide-stage-policy-skip-all"
                      onClick={() =>
                        handleUpdateAutoHideConfig({
                          autoHideStagePolicy: "skip_all",
                        })
                      }
                      title="选中阶段的项目完全跳过智能隐身；仅清理未选中阶段（如暂停/已归档/待归类）"
                      className={`rounded px-2 py-0.5 text-[10.5px] font-medium transition ${
                        autoHideStagePolicy === "skip_all"
                          ? "bg-[var(--accent-solid)] text-white"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      完全不隐身
                    </button>
                  </div>
                )}

                <span className="text-[10.5px] text-[var(--text-muted)]">
                  未选中阶段及未纳管目录超时后允许彻底清零隐身（不影响手动隐身与老板键）
                </span>
              </div>
            </div>
          )}
        </div>
        )}

        {/* Smart Hide Candidate Preview Panel */}
        {statusTab === "visible" &&
          smartHidePreviewOpen &&
          smartHideCandidates.length > 0 && (
          <div
            data-testid="smart-hide-preview-panel"
            className="rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-2.5 text-xs"
          >
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-medium text-[var(--accent)]">
                <Sparkles className="h-3.5 w-3.5" />
                <span>
                  即将隐身预览（{smartHideCandidates.length} 条）
                </span>
                <span className="text-[11px] font-normal text-[var(--text-muted)]">
                  可先点「置顶」或「保护」把想保留的会话移出本次隐身名单
                </span>
              </div>
              <button
                onClick={() => setSmartHidePreviewOpen(false)}
                className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                收起
              </button>
            </div>
            <div className="max-h-52 divide-y divide-[var(--border-hairline)]/60 overflow-y-auto rounded-lg border border-[var(--border-hairline)]/70 bg-[var(--surface-panel)]">
              {smartHideCandidates.map((entry) => {
                const st = stateDot(entry);
                const folder = entry.cwd
                  ? entry.cwd.split(/[\\/]/).filter(Boolean).pop() ?? entry.cwd
                  : null;
                return (
                  <div
                    key={entry.id}
                    data-testid={`smart-hide-preview-row-${entry.id}`}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 text-[11.5px]"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${st.dotClass}`}
                      />
                      <span className="truncate font-medium text-[var(--text-primary)]">
                        {entry.name || entry.id}
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                        {entry.id}
                      </span>
                      {folder && (
                        <span className="shrink-0 rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                          {folder}
                        </span>
                      )}
                      <span className="shrink-0 text-[10.5px] text-[var(--text-muted)]">
                        {formatRelativeTime(entry.updatedAt ?? entry.createdAt)}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        data-testid={`smart-hide-rescue-pin-${entry.id}`}
                        disabled={busyId !== null}
                        onClick={() => handleSetSessionPins([entry.id], !entry.isPinned)}
                        title={
                          entry.isPinned
                            ? "取消置顶"
                            : "置顶到 Agent View（开启「跳过置顶」时将保留此会话）"
                        }
                        className="inline-flex items-center gap-1 rounded-md border border-amber-500/35 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 hover:bg-amber-500/20 disabled:opacity-50 dark:text-amber-300"
                      >
                        <Pin className="h-3 w-3" />
                        {entry.isPinned ? "已置顶" : "置顶保留"}
                      </button>
                      <button
                        data-testid={`smart-hide-rescue-protect-${entry.id}`}
                        disabled={busyId !== null}
                        onClick={() => handleToggleProtectSession(entry)}
                        title="加入会话保护名单，使其永不被一键/智能隐身"
                        className="inline-flex items-center gap-1 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
                      >
                        <ShieldCheck className="h-3 w-3" />
                        保护会话
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Main Content */}
      <div className="flex-1 space-y-3 overflow-y-auto px-6 py-4">
        {selectedSessionIds.size > 0 && (
          <div
            data-testid="stealth-batch-bar"
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-4 py-2.5 text-xs"
          >
            <span className="font-medium text-[var(--accent)]">
              已选 {selectedSessionIds.size} 条（可见{" "}
              {selectedVisibleSessions.length} / 隐身{" "}
              {selectedHiddenSessions.length}）
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {selectedVisibleSessions.length > 0 && (
                <button
                  onClick={handleBatchHide}
                  disabled={busyId !== null}
                  className="inline-flex items-center gap-1 rounded-md border border-violet-500/35 bg-[var(--surface-panel)] px-2.5 py-1 font-medium text-violet-700 hover:bg-violet-500/20 disabled:opacity-50 dark:text-violet-300"
                >
                  <EyeOff className="h-3 w-3" />
                  隐身
                </button>
              )}
              {selectedWorkingSessions.length > 0 && (
                <button
                  onClick={confirmBatchForceHide}
                  disabled={busyId !== null}
                  className="inline-flex items-center gap-1 rounded-md border border-rose-500/35 bg-[var(--surface-panel)] px-2.5 py-1 font-medium text-rose-600 hover:bg-rose-500/15 disabled:opacity-50 dark:text-rose-300"
                >
                  强停隐身
                </button>
              )}
              {selectedHiddenSessions.length > 0 && (
                <button
                  onClick={handleBatchRestore}
                  disabled={busyId !== null}
                  className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  <Eye className="h-3 w-3" />
                  恢复
                </button>
              )}
              {selectedVisibleSessions.length > 0 && (
                <>
                  <button
                    type="button"
                    data-testid="stealth-batch-pin"
                    onClick={() => handleSetSessionPins(selectedVisibleSessions.map((a) => a.id), true)}
                    disabled={busyId !== null}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] disabled:opacity-50"
                  >
                    <Pin className="h-3 w-3" /> 置顶
                  </button>
                  <button
                    type="button"
                    data-testid="stealth-batch-unpin"
                    onClick={() => handleSetSessionPins(selectedVisibleSessions.map((a) => a.id), false)}
                    disabled={busyId !== null}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] disabled:opacity-50"
                  >
                    取消置顶
                  </button>
                </>
              )}
              {selectedProtectableIds.length > 0 && (
                <>
                  <button
                    data-testid="stealth-batch-protect"
                    onClick={() => handleBatchProtect(true)}
                    disabled={busyId !== null}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] disabled:opacity-50"
                  >
                    <Shield className="h-3 w-3" />
                    加入保护
                  </button>
                  <button
                    data-testid="stealth-batch-unprotect"
                    onClick={() => handleBatchProtect(false)}
                    disabled={busyId !== null}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 font-medium text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] disabled:opacity-50"
                  >
                    <ShieldCheck className="h-3 w-3" />
                    移出保护
                  </button>
                </>
              )}
              <button
                onClick={clearSelectedSessions}
                className="px-1.5 py-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                取消选择
              </button>
            </div>
          </div>
        )}
        {lastSkippedMsg && (
          <div className="flex items-center justify-between gap-3 rounded-lg border border-amber-500/30 bg-amber-500/8 px-3.5 py-2 text-xs text-amber-800 dark:text-amber-200">
            <span className="flex items-center gap-2">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
              {lastSkippedMsg}
            </span>
            <button
              onClick={() => setLastSkippedMsg(null)}
              className="text-[11px] opacity-75 hover:opacity-100"
            >
              关闭
            </button>
          </div>
        )}

        {statusTab === "agy" ? (
          <AgySessionsPane
            sessions={overview?.agySessions ?? []}
            projects={projects}
            onReload={onReloadOverview}
            onConfirm={onConfirm}
            onToast={onToast}
          />
        ) : statusTab === "deleted" ? (
          <DeletedSessionsPane
            onRestored={async () => {
              await onReloadOverview(true);
            }}
            onRecordSessionProgress={onRecordSessionProgress}
            onToast={onToast}
          />
        ) : statusTab === "visible" ? (
          layoutMode === "projects" ? (
            visibleProjectGroups.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--border-hairline)] py-12 text-center text-xs text-[var(--text-muted)]">
                当前 Agent View 中没有可见会话的项目
                {hasHidden && (
                  <button
                    type="button"
                    onClick={() => switchStatusTab("hidden")}
                    className="ml-2 text-violet-600 hover:underline dark:text-violet-400"
                  >
                    前往「已隐身 ({overview?.hiddenCount ?? 0})」查看 →
                  </button>
                )}
              </div>
            ) : (
              <div className="space-y-2">
                {visibleProjectGroups.map((group) => {
                  const expanded = expandedProjects.has(group.key);
                  const isBusy = busyId === `proj:${group.key}`;
                  const showAllDone = showAllHistoryInProject.has(group.key);
                  const activeVisible = group.visible.filter(
                    (a) => a.isLive || a.isPinned || a.state !== "done"
                  );
                  const olderDoneCount =
                    group.visible.length - activeVisible.length;
                  const shownVisible =
                    showAllDone || activeVisible.length === 0
                      ? group.visible
                      : activeVisible;

                  return (
                    <div
                      key={group.key}
                      className="pm-card overflow-hidden rounded-xl border border-[var(--border-hairline)] transition"
                    >
                      <div
                        onContextMenu={(e) =>
                          openContextMenu(e, { kind: "projectGroup", group })
                        }
                        className="flex items-center justify-between gap-3 px-4 py-3"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2.5">
                          {batchMode && group.visible.length > 0 && (
                            <input
                              type="checkbox"
                              data-testid={`stealth-project-select-${group.title}`}
                              checked={group.visible.every((a) =>
                                selectedSessionIds.has(a.id)
                              )}
                              onChange={() =>
                                toggleProjectGroupSelection(group, "visible")
                              }
                              title={`一键全选/取消勾选「${group.title}」的可见会话`}
                              className="shrink-0 rounded border-[var(--border-hairline)] accent-[var(--accent-solid)]"
                            />
                          )}
                          <button
                            type="button"
                            onClick={() => toggleExpandProject(group.key)}
                            className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                          >
                            <span className="text-[var(--text-muted)]">
                              {expanded ? (
                                <ChevronDown className="h-4 w-4" />
                              ) : (
                                <ChevronRight className="h-4 w-4" />
                              )}
                            </span>
                            <span
                              className="truncate text-sm font-medium text-[var(--text-primary)]"
                              title={group.path || undefined}
                            >
                              {group.title}
                            </span>
                            {(() => {
                              const unreadInGroup = group.visible.filter(
                                (a) => a.isUnread
                              ).length;
                              if (unreadInGroup === 0) return null;
                              return (
                                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-rose-500/15 px-2 py-0.5 font-mono text-[10px] font-medium text-rose-600 dark:text-rose-300">
                                  <span className="h-1.5 w-1.5 rounded-full bg-rose-500" />
                                  {unreadInGroup} 刚完成
                                </span>
                              );
                            })()}
                            {group.liveCount > 0 && (
                              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--accent)]">
                                <span
                                  className={`h-1.5 w-1.5 rounded-full ${
                                    group.workingLiveCount > 0
                                      ? "bg-emerald-500"
                                      : "bg-[var(--accent-solid)]"
                                  }`}
                                />
                                {group.liveCount} 活
                              </span>
                            )}
                            <span className="shrink-0 font-mono text-[11px] text-[var(--text-muted)]">
                              {group.visible.length}
                            </span>
                          </button>
                          {group.hidden.length > 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                switchStatusTab("hidden");
                                setLayoutMode("projects");
                                setExpandedProjects((prev) => {
                                  const next = new Set(prev);
                                  next.add(group.key);
                                  return next;
                                });
                              }}
                              title="跳转到「已隐身」页签查看该项目的隐身会话"
                              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-violet-500/12 px-2 py-0.5 font-mono text-[10px] font-medium text-violet-700 transition hover:bg-violet-500/20 dark:text-violet-300"
                            >
                              另有 {group.hidden.length} 隐身 →
                            </button>
                          )}
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {group.path && (
                            <button
                              type="button"
                              onClick={() =>
                                handleToggleProtectProject(group.path)
                              }
                              disabled={busyId !== null}
                              title={
                                group.isProtected
                                  ? "已受项目保护（点击取消）"
                                  : "保护该项目，跳过会话隐身"
                              }
                              className={`rounded-md p-1.5 transition ${
                                group.isProtected
                                  ? "bg-violet-500/12 text-violet-600 dark:text-violet-400"
                                  : "text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                              }`}
                            >
                              {group.isProtected ? (
                                <ShieldCheck className="h-3.5 w-3.5" />
                              ) : (
                                <Shield className="h-3.5 w-3.5" />
                              )}
                            </button>
                          )}
                          {group.path && (
                            <button
                              type="button"
                              onClick={() => handleHideProject(group)}
                              disabled={busyId !== null}
                              className="inline-flex items-center gap-1 rounded-md border border-violet-500/30 bg-violet-500/10 px-2.5 py-1 text-[11px] font-medium text-violet-700 hover:bg-violet-500/20 disabled:opacity-50 dark:text-violet-300"
                            >
                              <EyeOff className="h-3 w-3" />
                              {isBusy ? "..." : "隐身"}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={(e) =>
                              openContextMenu(e, { kind: "projectGroup", group })
                            }
                            title="项目快捷菜单（新开对话 / 冬眠该项目空闲 / 保护 / 打开目录；也可右键项目栏）"
                            className="rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                          >
                            <MoreHorizontal className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      {expanded && (
                        <div className="divide-y divide-[var(--border-hairline)] border-t border-[var(--border-hairline)] bg-[var(--surface-base)]/40">
                          {shownVisible.map((entry) =>
                            renderVisibleSessionRow(entry, false)
                          )}
                          {olderDoneCount > 0 && activeVisible.length > 0 && (
                            <div className="px-4 py-2 text-center">
                              <button
                                type="button"
                                onClick={() =>
                                  setShowAllHistoryInProject((prev) => {
                                    const next = new Set(prev);
                                    if (next.has(group.key))
                                      next.delete(group.key);
                                    else next.add(group.key);
                                    return next;
                                  })
                                }
                                className="text-[11px] text-[var(--accent)] hover:underline"
                              >
                                {showAllDone
                                  ? "收起历史会话"
                                  : `展开其余 ${olderDoneCount} 条历史会话`}
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )
          ) : filteredVisibleFlat.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border-hairline)] py-12 text-center text-xs text-[var(--text-muted)]">
              当前筛选下没有可见会话
            </div>
          ) : (
            <div className="pm-card divide-y divide-[var(--border-hairline)] overflow-hidden rounded-xl border border-[var(--border-hairline)]">
              {filteredVisibleFlat.map((entry) =>
                renderVisibleSessionRow(entry, true)
              )}
            </div>
          )
        ) : layoutMode === "projects" ? (
          hiddenProjectGroups.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border-hairline)] py-12 text-center text-xs text-[var(--text-muted)]">
              隐身保险箱当前为空
            </div>
          ) : (
            <div className="space-y-2">
              {hiddenProjectGroups.map((group) => {
                const expanded = expandedProjects.has(group.key);
                const isBusy = busyId === `proj:${group.key}`;
                return (
                  <div
                    key={group.key}
                    className="pm-card overflow-hidden rounded-xl border border-violet-500/30 transition"
                  >
                    <div
                      onContextMenu={(e) =>
                        openContextMenu(e, { kind: "projectGroup", group })
                      }
                      className="flex items-center justify-between gap-3 px-4 py-3"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2.5">
                        {batchMode && group.hidden.length > 0 && (
                          <input
                            type="checkbox"
                            data-testid={`stealth-project-select-${group.title}`}
                            checked={group.hidden.every((h) =>
                              selectedSessionIds.has(h.id)
                            )}
                            onChange={() =>
                              toggleProjectGroupSelection(group, "hidden")
                            }
                            title={`一键全选/取消勾选「${group.title}」的已隐身会话`}
                            className="shrink-0 rounded border-[var(--border-hairline)] accent-violet-600"
                          />
                        )}
                        <button
                          type="button"
                          onClick={() => toggleExpandProject(group.key)}
                          className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                        >
                          <span className="text-[var(--text-muted)]">
                            {expanded ? (
                              <ChevronDown className="h-4 w-4" />
                            ) : (
                              <ChevronRight className="h-4 w-4" />
                            )}
                          </span>
                          <span
                            className="truncate text-sm font-medium text-[var(--text-primary)]"
                            title={group.path || undefined}
                          >
                            {group.title}
                          </span>
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-violet-500/12 px-2 py-0.5 font-mono text-[10px] font-medium text-violet-700 dark:text-violet-300">
                            隐 {group.hidden.length}
                          </span>
                          {group.visible.length > 0 && (
                            <span className="shrink-0 font-mono text-[10.5px] text-[var(--text-muted)]">
                              （另有 {group.visible.length} 可见）
                            </span>
                          )}
                        </button>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {group.path && (
                          <button
                            type="button"
                            onClick={() => handleRestoreProject(group)}
                            disabled={busyId !== null}
                            className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/12 px-2.5 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
                          >
                            <Eye className="h-3 w-3" />
                            {isBusy ? "..." : "恢复"}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={(e) =>
                            openContextMenu(e, { kind: "projectGroup", group })
                          }
                          title="项目快捷菜单（也可直接右键项目栏）"
                          className="rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                        >
                          <MoreHorizontal className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    {expanded && (
                      <div className="divide-y divide-violet-500/12 border-t border-violet-500/15 bg-[var(--surface-base)]/40">
                        {group.hidden.map((h) =>
                          renderHiddenSessionRow(h, false)
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )
        ) : recentHiddenAgents.length === 0 &&
          olderHiddenAgents.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--border-hairline)] py-12 text-center text-xs text-[var(--text-muted)]">
            隐身保险箱当前为空
          </div>
        ) : (
          <div
            data-testid="stealth-hidden-vault-section"
            className="pm-card divide-y divide-violet-500/12 overflow-hidden rounded-xl border border-violet-500/25"
          >
            {recentHiddenAgents.map((h) => renderHiddenSessionRow(h, true))}
            {olderHiddenAgents.length > 0 && (
              <>
                <div className="flex items-center justify-between bg-violet-500/[0.03] px-4 py-2 text-[11px] text-violet-700 dark:text-violet-300">
                  <button
                    type="button"
                    onClick={() => setShowOlderHiddenVault((v) => !v)}
                    className="inline-flex items-center gap-1.5 font-medium hover:underline"
                  >
                    {showOlderHiddenVault ? (
                      <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                    {showOlderHiddenVault
                      ? `收起 7 天前更早的隐身记录（${olderHiddenAgents.length} 条）`
                      : `展开 7 天前更早的隐身记录（${olderHiddenAgents.length} 条）`}
                  </button>
                </div>
                {showOlderHiddenVault &&
                  olderHiddenAgents.map((h) => renderHiddenSessionRow(h, true))}
              </>
            )}
          </div>
        )}

        {/* Cross-state / history full-text hits not in current tab */}
        {extraFtsHits.length > 0 && statusTab !== "agy" && statusTab !== "deleted" && (
          <div
            data-testid="stealth-extra-fts-hits"
            className="overflow-hidden rounded-xl border border-[var(--accent-border)] bg-[var(--surface-panel)]"
          >
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--accent-soft)] px-4 py-2 text-[11px] font-medium text-[var(--accent)]">
              <span>
                其他状态 / 历史记录中另有 {extraFtsHits.length} 条对话正文命中
              </span>
            </div>
            <div className="divide-y divide-[var(--border-hairline)]">
              {extraFtsHits.slice(0, 10).map((h) => {
                const isAgy = h.engine === "agy";
                const leaf = h.cwd
                  ? h.cwd.split(/[\\/]/).filter(Boolean).pop() ?? h.cwd
                  : "未知目录";
                return (
                  <div
                    key={`${h.engine ?? "claude"}:${h.sessionId}`}
                    className="flex items-start justify-between gap-3 px-4 py-2.5 text-xs hover:bg-[var(--surface-subtle)]/50"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate font-medium text-[var(--text-primary)]">
                          {isAgy ? `[反重力] ${h.name}` : h.name}
                        </span>
                        <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                          {isAgy
                            ? "AGY"
                            : h.cardState === "hidden"
                            ? "已隐身"
                            : h.cardState === "deleted"
                            ? "已删卡片"
                            : "其他视图"}
                        </span>
                        <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                          {leaf}
                        </span>
                      </div>
                      {h.snippet && (
                        <p className="line-clamp-2 text-[11px] text-[var(--text-secondary)]">
                          <HighlightSnippet text={h.snippet} query={query} />
                        </p>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        if (isAgy) {
                          api
                            .openAgyResumeTerminal(h.cwd ?? "", h.sessionId)
                            .then(() =>
                              onToast(`已通过 agy -r 打开「${h.name}」`, "success")
                            )
                            .catch((e) => onToast(String(e), "error"));
                          return;
                        }
                        api
                          .openClaudeSessionSmart(h.cwd ?? "", h.sessionId, h.shortId)
                          .then((openMode) => {
                            if (openMode === "restored_and_attached") {
                              void onReloadOverview(true);
                              onToast(`已还原隐身并接入「${h.name}」`, "success");
                            } else {
                              onToast(`已打开会话「${h.name}」`, "success");
                            }
                          })
                          .catch((e) => onToast(String(e), "error"));
                      }}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
                    >
                      <Terminal className="h-3 w-3" />
                      续聊
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Quiet vault link */}
        {overview && (
          <div className="flex justify-end pt-1">
            <button
              onClick={() =>
                api
                  .openInExplorer(overview.vaultDir)
                  .catch(() =>
                    onToast("隐身箱将在首次隐藏后自动创建", "info")
                  )
              }
              title={overview.manifestPath}
              className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              <FolderOpen className="h-3 w-3" />
              打开保险箱目录
            </button>
          </div>
        )}
      </div>

      {/* Unified Right-Click / More Context Menu */}
      {contextMenu && (
        <div
          data-testid="stealth-context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onClick={(e) => e.stopPropagation()}
          className="fixed z-50 w-56 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-1.5 text-xs shadow-2xl"
        >
          {contextMenu.kind === "visibleSession" && (() => {
            const entry = contextMenu.entry;
            const canHibernate =
              entry.isLive &&
              (entry.state === "done" ||
                entry.state === "stopped" ||
                entry.state === "failed");
            return (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setContextMenu(null);
                    api
                      .openClaudeAttachTerminal(entry.cwd ?? "", entry.id, entry.sessionId)
                      .then(() =>
                        onToast(`已接入会话：${entry.name || entry.id}`, "success")
                      )
                      .catch((e) => onToast(`接入会话失败: ${String(e)}`, "error"));
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-medium text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                >
                  <Terminal className="h-3.5 w-3.5" />
                  接入终端 (claude attach)
                </button>
                {entry.isUnread && (
                  <button
                    type="button"
                    onClick={async () => {
                      setContextMenu(null);
                      try {
                        await api.markAgentSessionsRead([entry.id]);
                        await onReloadOverview(true);
                      } catch (err) {
                        onToast(`标记已读失败: ${String(err)}`, "error");
                      }
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-rose-600 hover:bg-rose-500/10 dark:text-rose-300"
                  >
                    <Check className="h-3.5 w-3.5" />
                    标为已读（消红点）
                  </button>
                )}
                {canHibernate && (
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null);
                      handleHibernateSingle(entry);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                  >
                    <Moon className="h-3.5 w-3.5" />
                    冬眠释放内存 (claude stop)
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setContextMenu(null);
                    handleHideSingle(entry);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-violet-700 hover:bg-violet-500/10 dark:text-violet-300"
                >
                  <EyeOff className="h-3.5 w-3.5" />
                  隐身此会话
                </button>
                <div className="my-1 border-t border-[var(--border-hairline)]" />
                <button
                  type="button"
                  onClick={() => {
                    setContextMenu(null);
                    handleSetSessionPins([entry.id], !entry.isPinned);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                >
                  <Pin className="h-3.5 w-3.5 text-amber-500" />
                  {entry.isPinned ? "取消置顶" : "置顶会话"}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setContextMenu(null);
                    handleToggleProtectSession(entry);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                >
                  {entry.isProtectedSession ? (
                    <ShieldCheck className="h-3.5 w-3.5 text-violet-500" />
                  ) : (
                    <Shield className="h-3.5 w-3.5 text-violet-500" />
                  )}
                  {entry.isProtectedSession
                    ? "取消会话保护（防隐身）"
                    : "加入会话保护（防隐身）"}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setContextMenu(null);
                    setEditingNoteId(entry.id);
                    setNoteDraft(entry.note ?? "");
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                >
                  <Edit3 className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  {entry.note ? "编辑备注" : "添加备注"}
                </button>
                {onRecordSessionProgress && (
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null);
                      onRecordSessionProgress({
                        sessionId: entry.sessionId,
                        jobId: entry.id,
                        sessionName: entry.name || entry.id,
                        projectPath: entry.cwd,
                      });
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
                  >
                    <FileText className="h-3.5 w-3.5" />
                    记入进展日志（0 Token）
                  </button>
                )}
                <div className="my-1 border-t border-[var(--border-hairline)]" />
                {entry.cwd &&
                  untrustedKeySet.has(normalizeWinPathKey(entry.cwd)) && (
                    <button
                      type="button"
                      onClick={() => {
                        const cwd = entry.cwd!;
                        setContextMenu(null);
                        handleTrustSinglePath(cwd);
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-medium text-amber-700 hover:bg-amber-500/10 dark:text-amber-300"
                    >
                      <ShieldCheck className="h-3.5 w-3.5" />
                      信任此目录 (Claude)
                    </button>
                  )}
                {entry.cwd && (
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null);
                      api
                        .openInExplorer(entry.cwd!)
                        .catch((e) => onToast(String(e), "error"));
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    打开项目目录
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    const id = entry.sessionId || entry.id;
                    setContextMenu(null);
                    copyTextToClipboard(id)
                      .then(() => onToast(`已复制 ID：${id.slice(0, 12)}…`, "success"))
                      .catch(() => {});
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                >
                  <Copy className="h-3.5 w-3.5" />
                  复制会话 ID
                </button>
              </>
            );
          })()}

          {contextMenu.kind === "hiddenSession" && (() => {
            const h = contextMenu.entry;
            return (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setContextMenu(null);
                    handleRestore([h.id]);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-medium text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
                >
                  <Eye className="h-3.5 w-3.5" />
                  恢复到 Agent View
                </button>
                {h.cwd && h.sessionId && (
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null);
                      handleRestore([h.id], h);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                  >
                    <Terminal className="h-3.5 w-3.5" />
                    恢复并直接续聊
                  </button>
                )}
                {onRecordSessionProgress && (
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null);
                      onRecordSessionProgress({
                        sessionId: h.sessionId,
                        jobId: h.id,
                        sessionName: h.name || h.id,
                        projectPath: h.cwd,
                      });
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                  >
                    <FileText className="h-3.5 w-3.5 text-emerald-500" />
                    记入进展日志（0 Token）
                  </button>
                )}
                <div className="my-1 border-t border-[var(--border-hairline)]" />
                {h.cwd && (
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null);
                      api
                        .openInExplorer(h.cwd!)
                        .catch((e) => onToast(String(e), "error"));
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    打开项目目录
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    const id = h.sessionId || h.id;
                    setContextMenu(null);
                    copyTextToClipboard(id)
                      .then(() => onToast(`已复制 ID：${id.slice(0, 12)}…`, "success"))
                      .catch(() => {});
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                >
                  <Copy className="h-3.5 w-3.5" />
                  复制会话 ID
                </button>
              </>
            );
          })()}

          {contextMenu.kind === "projectGroup" && (() => {
            const g = contextMenu.group;
            const projIdleLive = g.visible.filter(
              (a) =>
                a.isLive &&
                (a.state === "done" || a.state === "stopped" || a.state === "failed")
            ).length;
            return (
              <>
                {g.path && (
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null);
                      api
                        .openClaudeInitTerminal(g.path)
                        .then(() => onToast(`已打开「${g.title}」新对话`, "success"))
                        .catch((e) => onToast(String(e), "error"));
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-medium text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    新开 Claude 对话
                  </button>
                )}
                {g.path && projIdleLive > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null);
                      handleHibernateProject(g);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                  >
                    <Moon className="h-3.5 w-3.5" />
                    冬眠该项目空闲会话 ({projIdleLive})
                  </button>
                )}
                {g.path && g.visible.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null);
                      handleHideProject(g);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-violet-700 hover:bg-violet-500/10 dark:text-violet-300"
                  >
                    <EyeOff className="h-3.5 w-3.5" />
                    隐身该项目全部可见会话 ({g.visible.length})
                  </button>
                )}
                {g.path && g.hidden.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null);
                      handleRestoreProject(g);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
                  >
                    <Eye className="h-3.5 w-3.5" />
                    恢复该项目已隐身会话 ({g.hidden.length})
                  </button>
                )}
                {g.path && (
                  <>
                    <div className="my-1 border-t border-[var(--border-hairline)]" />
                    <button
                      type="button"
                      onClick={() => {
                        setContextMenu(null);
                        handleToggleProtectProject(g.path);
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                    >
                      {g.isProtected ? (
                        <ShieldCheck className="h-3.5 w-3.5 text-violet-500" />
                      ) : (
                        <Shield className="h-3.5 w-3.5 text-violet-500" />
                      )}
                      {g.isProtected
                        ? "取消项目保护（防隐身）"
                        : "加入项目保护（防隐身）"}
                    </button>
                    {untrustedKeySet.has(normalizeWinPathKey(g.path)) && (
                      <button
                        type="button"
                        onClick={() => {
                          setContextMenu(null);
                          handleTrustSinglePath(g.path);
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-medium text-amber-700 hover:bg-amber-500/10 dark:text-amber-300"
                      >
                        <ShieldCheck className="h-3.5 w-3.5" />
                        信任此目录 (Claude)
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setContextMenu(null);
                        api
                          .openInExplorer(g.path)
                          .catch((e) => onToast(String(e), "error"));
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      打开项目目录
                    </button>
                  </>
                )}
              </>
            );
          })()}
        </div>
      )}
    </div>
  );
}
