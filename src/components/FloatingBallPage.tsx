import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  ArrowUpRight,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Eye,
  FileCheck2,
  Loader2,
  Search,
  X,
} from "lucide-react";
import { api } from "../api";
import { getEnabledEngines } from "../lib/aiEngine";
import { playSubtleChime } from "../lib/subtleAudio";
import { applyDocumentTheme } from "../lib/themeSync";
import {
  ballTransitionNotice,
  classifyFloatingBallSession,
  countFloatingBallEngines,
  floatingBallEngineLabel,
  floatingBallEngines,
  floatingBallEngineTag,
  floatingBallPollInterval,
  nativeCodexSessions,
  orcaBallStatus,
  extractSessionProjectLabel,
  floatingBallRowPresentation,
  floatingBallStatusSublabel,
  formatElapsedCompact,
  formatResetClock,
  reconcileFloatingBallSessions,
  resolveFloatingBallCollapsedTone,
  resolveFloatingBallThemeTarget,
  sortFloatingBallSessions,
} from "../lib/floatingBallUtils";
import { isHostedByOrca } from "../lib/unifiedRadar";
import {
  classifyT3ContextStatus,
  DEFAULT_T3_CONTEXT_THRESHOLDS,
  evaluateRedlineContextAlerts,
  formatContextTokensCompact,
  resolveT3ContextThresholds,
  type T3ContextThresholdConfig,
} from "../lib/t3codeUtils";
import type {
  AiEngine,
  AppSettings,
  FloatingBallDisplayMode,
  FloatingBallThemeMode,
} from "../types";
import { BrandGlyph } from "./BrandLogo";

interface NotableBallSession {
  id: string;
  sessionId?: string | null;
  markReadId: string;
  name: string | null;
  cwd: string | null;
  state: string;
  isLive: boolean;
  isUnread?: boolean;
  markedUnreadAt?: string | null;
  isStickyIssue?: boolean;
  needsReply?: boolean;
  updatedAt: string | null;
  startedAt?: string | null;
  latestRunId?: string | null;
  failureClass?: string | null;
  failureMessage?: string | null;
  activeSubagentCount?: number;
  activeSubagentTitle?: string | null;
  failedSubagentTitle?: string | null;
  waitingTaskCount?: number;
  waitingTaskTitle?: string | null;
  resetAt?: string | null;
  engine: AiEngine;
  preview?: string;
  t3Provider?: string;
  activeProviderThreadId?: string | null;
  contextUsedTokens?: number | null;
  contextMaxTokens?: number | null;
  orcaSubAgent?: string | null;
  orcaKind?: string | null;
  orcaWorktreeId?: string | null;
  orcaWorktreePath?: string | null;
  orcaWorkspaceKind?: string | null;
  orcaBotName?: string | null;
  orcaTerminalHandle?: string | null;
  orcaToolName?: string | null;
}

const DESKTOP_NOTIFY_KEY = "ai-pm-desktop-session-notify-v1";

function isDesktopNotifyEnabled(): boolean {
  try {
    return window.localStorage.getItem(DESKTOP_NOTIFY_KEY) !== "0";
  } catch {
    return true;
  }
}

type DockEdge = "left" | "right" | "top" | "free";

function toDockEdge(v: string): DockEdge {
  if (v === "left" || v === "top" || v === "free") return v;
  return "right";
}

function toDisplayMode(v: string): FloatingBallDisplayMode {
  if (v === "hover" || v === "always") return v;
  return "active";
}

function toBallThemeMode(v?: string | null): FloatingBallThemeMode {
  if (v === "follow" || v === "light") return v;
  return "obsidian";
}

function normalizeMaxItems(v: number): number {
  if (!Number.isFinite(v) || v < 0) return 4;
  if (v === 0) return 0;
  return Math.min(20, Math.max(1, Math.round(v)));
}

export function FloatingBallPage() {
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [displayMode, setDisplayMode] = useState<FloatingBallDisplayMode>("active");
  const [ballTheme, setBallTheme] = useState<FloatingBallThemeMode>("obsidian");
  const [twoLineMode, setTwoLineMode] = useState<boolean>(false);
  const [snoozedCollapsed, setSnoozedCollapsed] = useState<boolean>(false);
  const [attentionFilterOnly, setAttentionFilterOnly] = useState<boolean>(false);
  const refreshBall = useRef<(() => void) | null>(null);
  const [archiving, setArchiving] = useState(false);
  const archiveSession = async (s: NotableBallSession) => {
    setArchiving(true);
    try {
      const report = await api.applyArchiveAction({ archive: true, sessions: [{ engine: s.engine, id: s.id }] });
      if (!report.sessions.length) throw new Error(report.errors[0] || (report.skippedRunning ? "会话运行中" : "会话已归档或受保护"));
      setInlinePreviewKey(null);
      setNotableSessions((prev) => prev.filter((item) => !(item.engine === s.engine && item.id === s.id)));
      setDisplayedSessions((prev) => prev.filter((item) => !(item.engine === s.engine && item.id === s.id)));
      refreshBall.current?.();
    } catch (err) {
      setInlinePreviewKey(s.engine + ":" + s.id);
      setInlinePreviewData({ loading: false, text: "", error: "归档失败：" + String(err) });
    } finally {
      setArchiving(false);
    }
  };
  const [inlinePreviewKey, setInlinePreviewKey] = useState<string | null>(null);
  const [inlinePreviewData, setInlinePreviewData] = useState<{
    loading: boolean;
    text: string;
    meta?: string;
    error?: string;
  } | null>(null);
  const [focusNotice, setFocusNotice] = useState<string | null>(null);
  const focusNoticeTimerRef = useRef<number | null>(null);
  const showFocusNotice = (msg: string) => {
    setFocusNotice(msg);
    if (focusNoticeTimerRef.current !== null) {
      window.clearTimeout(focusNoticeTimerRef.current);
    }
    focusNoticeTimerRef.current = window.setTimeout(() => {
      focusNoticeTimerRef.current = null;
      setFocusNotice(null);
    }, 4500);
  };
  useEffect(() => {
    return () => {
      if (focusNoticeTimerRef.current !== null) {
        window.clearTimeout(focusNoticeTimerRef.current);
      }
    };
  }, []);
  const prevUrgentSigRef = useRef<string>("");
  const expandTimerRef = useRef<number | null>(null);
  const [themeSettings, setThemeSettings] = useState<
    Pick<AppSettings, "theme" | "visualPreset" | "uiDensity">
  >({ theme: "system", visualPreset: "neutral", uiDensity: "comfortable" });
  const subtleAudioRef = useRef<boolean>(false);
  const [maxItems, setMaxItems] = useState<number>(4);
  const showT3Ref = useRef(true);
  const showOrcaRef = useRef(true);
  const enabledEnginesRef = useRef<AiEngine[]>([]);
  const [listExpanded, setListExpanded] = useState(false);
  const pollReqIdRef = useRef(0);
  const mountedAtMsRef = useRef<number>(Date.now());
  const notifiedTerminalKeysRef = useRef<Set<string>>(new Set());
  const notifiedResetRunKeysRef = useRef<Set<string>>(new Set());
  const contextMenuOpenRef = useRef(false);
  const [clockNowMs, setClockNowMs] = useState<number>(() => Date.now());
  const lastAutoModeRef = useRef<"active" | "hover">("active");
  const [edge, setEdge] = useState<DockEdge>("right");
  const [mainVisible, setMainVisible] = useState(true);
  const [liveCount, setLiveCount] = useState(0);
  const [workingCount, setWorkingCount] = useState(0);
  const [hiddenCount, setHiddenCount] = useState(0);
  const [globalHiddenCount, setGlobalHiddenCount] = useState(0);
  const [notableSessions, setNotableSessions] = useState<NotableBallSession[]>([]);
  const [displayedSessions, setDisplayedSessions] = useState<NotableBallSession[]>([]);
  const hoverFreezeActive = hovered || inlinePreviewKey !== null;
  const hoverFreezeRef = useRef(hoverFreezeActive);
  hoverFreezeRef.current = hoverFreezeActive;
  const [recentCompletedPulse, setRecentCompletedPulse] = useState(false);
  const prevStateByIdRef = useRef<Map<string, string>>(new Map());
  const initializedPollRef = useRef(false);
  const [contextConfig, setContextConfig] = useState<T3ContextThresholdConfig>(
    DEFAULT_T3_CONTEXT_THRESHOLDS
  );
  const contextConfigRef = useRef<T3ContextThresholdConfig>(
    DEFAULT_T3_CONTEXT_THRESHOLDS
  );
  const contextWatermarksRef = useRef<Record<string, number> | null>(null);
  const draggingRef = useRef(false);
  const collapseTimerRef = useRef<number | null>(null);

  // Transparent frameless viewport with zero scrollbars
  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const root = document.getElementById("root");
    html.style.background = "transparent";
    body.style.background = "transparent";
    body.style.overflow = "hidden";
    body.style.margin = "0";
    if (root) root.style.background = "transparent";
  }, []);

  // Independent Floating Ball surface + theme (obsidian carbon / follow / clean light)
  useEffect(() => {
    document.documentElement.setAttribute("data-fb-surface", ballTheme);
    return applyDocumentTheme(
      resolveFloatingBallThemeTarget(ballTheme, themeSettings)
    );
  }, [ballTheme, themeSettings.theme, themeSettings.visualPreset]);

  // Load initial edge & main window visibility
  useEffect(() => {
    let active = true;
    api
      .isMainWindowVisible()
      .then((vis) => {
        if (active) setMainVisible(Boolean(vis));
      })
      .catch(() => {});
    api
      .getFloatingBallEdge()
      .then((e) => {
        if (!active) return;
        setEdge(toDockEdge(e));
      })
      .catch(() => {});
    api
      .getFloatingBallDisplayMode()
      .then((m) => {
        if (!active) return;
        const norm = toDisplayMode(m);
        setDisplayMode(norm);
        if (norm !== "always") lastAutoModeRef.current = norm;
      })
      .catch(() => {});
    api
      .getFloatingBallMaxItems()
      .then((n) => {
        if (!active) return;
        setMaxItems(normalizeMaxItems(n));
      })
      .catch(() => {});
    api
      .getFloatingBallTwoLine()
      .then((enabled) => {
        if (active) setTwoLineMode(Boolean(enabled));
      })
      .catch(() => {});
    let settingsRequest = 0;
    const reloadSettings = async () => {
      const request = ++settingsRequest;
      const [s, showT3] = await Promise.all([
        api.getSettings().catch(() => null),
        api.getFloatingBallShowT3().catch(() => showT3Ref.current),
      ]);
      if (!active || request !== settingsRequest) return;
      pollReqIdRef.current += 1;
      showT3Ref.current = showT3;
      if (s) {
        const cfg = resolveT3ContextThresholds(s);
        contextConfigRef.current = cfg;
        setContextConfig(cfg);
        enabledEnginesRef.current = getEnabledEngines(s);
        showOrcaRef.current = s.floatingBallShowOrca !== false;
        setThemeSettings({
          theme: s.theme,
          visualPreset: s.visualPreset ?? "neutral",
          uiDensity: s.uiDensity ?? "comfortable",
        });
        setBallTheme(toBallThemeMode(s.floatingBallTheme));
        subtleAudioRef.current = Boolean(s.subtleAudioEnabled);
      } else if (!enabledEnginesRef.current.length) {
        enabledEnginesRef.current = getEnabledEngines();
      }
      refreshBall.current?.();
    };
    void reloadSettings();
    api
      .getT3ContextAlertWatermarks()
      .then((wm) => {
        if (!active) return;
        contextWatermarksRef.current = wm ?? {};
      })
      .catch(() => {
        if (active && contextWatermarksRef.current === null) {
          contextWatermarksRef.current = {};
        }
      });

    let unVis: (() => void) | null = null;
    let unEdge: (() => void) | null = null;
    let unMode: (() => void) | null = null;
    let unTheme: (() => void) | null = null;
    let unTwoLine: (() => void) | null = null;
    let unMax: (() => void) | null = null;
    let unShowT3: (() => void) | null = null;
    let unShowOrca: (() => void) | null = null;
    let unSettings: (() => void) | null = null;
    listen<boolean>("main-window-visibility", (ev) => {
      setMainVisible(Boolean(ev.payload));
    })
      .then((fn) => {
        if (!active) fn();
        else unVis = fn;
      })
      .catch(() => {});
    listen<string>("floating-ball-edge-changed", (ev) => {
      setEdge(toDockEdge(ev.payload));
      setHovered(false);
    })
      .then((fn) => {
        if (!active) fn();
        else unEdge = fn;
      })
      .catch(() => {});
    listen<string>("floating-ball-mode-changed", (ev) => {
      const norm = toDisplayMode(ev.payload);
      setDisplayMode(norm);
      if (norm !== "always") lastAutoModeRef.current = norm;
    })
      .then((fn) => {
        if (!active) fn();
        else unMode = fn;
      })
      .catch(() => {});
    listen<string>("floating-ball-theme-changed", (ev) => {
      setBallTheme(toBallThemeMode(ev.payload));
    })
      .then((fn) => {
        if (!active) fn();
        else unTheme = fn;
      })
      .catch(() => {});
    listen<boolean>("floating-ball-two-line-changed", (ev) => {
      setTwoLineMode(Boolean(ev.payload));
    })
      .then((fn) => {
        if (!active) fn();
        else unTwoLine = fn;
      })
      .catch(() => {});
    listen<number>("floating-ball-max-items-changed", (ev) => {
      setMaxItems(normalizeMaxItems(Number(ev.payload)));
      setListExpanded(false);
    })
      .then((fn) => {
        if (!active) fn();
        else unMax = fn;
      })
      .catch(() => {});
    listen<boolean>("floating-ball-show-t3-changed", (ev) => {
      pollReqIdRef.current += 1;
      showT3Ref.current = ev.payload;
      refreshBall.current?.();
    })
      .then((fn) => {
        if (!active) fn();
        else unShowT3 = fn;
      })
      .catch(() => {});
    listen<boolean>("floating-ball-show-orca-changed", (ev) => {
      pollReqIdRef.current += 1;
      showOrcaRef.current = ev.payload;
      refreshBall.current?.();
    })
      .then((fn) => {
        if (!active) fn();
        else unShowOrca = fn;
      })
      .catch(() => {});
    listen("settings-changed", () => void reloadSettings())
      .then((fn) => {
        if (!active) fn();
        else unSettings = fn;
      })
      .catch(() => {});

    return () => {
      active = false;
      if (unVis) unVis();
      if (unEdge) unEdge();
      if (unMode) unMode();
      if (unTheme) unTheme();
      if (unTwoLine) unTwoLine();
      if (unMax) unMax();
      if (unShowT3) unShowT3();
      if (unShowOrca) unShowOrca();
      if (unSettings) unSettings();
    };
  }, []);

  // Poll & listen for live / blocked / completion status indicator
  useEffect(() => {
    let active = true;
    let pulseTimer: number | null = null;
    let pollTimer: number | null = null;
    let eventCoalesceTimer: number | null = null;
    const scheduleNextPoll = (sessions: NotableBallSession[]) => {
      if (!active) return;
      if (pollTimer !== null) window.clearTimeout(pollTimer);
      // OS notify watcher pushes bounded real-time changes (<=1.2s); fallback poll catches silent PID exit
      pollTimer = window.setTimeout(refreshStatus, floatingBallPollInterval(sessions));
    };
    let inFlight = false;
    let refreshPending = false;
    const refreshStatus = () => {
      if (!active || !enabledEnginesRef.current.length) return;
      if (inFlight) {
        refreshPending = true;
        return;
      }
      inFlight = true;
      if (pollTimer !== null) {
        window.clearTimeout(pollTimer);
        pollTimer = null;
      }
      const reqId = ++pollReqIdRef.current;
      const engSet = floatingBallEngines(
        enabledEnginesRef.current, showT3Ref.current, showOrcaRef.current
      );
      const claudeEnabled = engSet.has("claude");
      const agyEnabled = engSet.has("agy");
      const t3Enabled = engSet.has("t3");
      const orcaEnabled = engSet.has("orca");
      const codexEnabled = engSet.has("codex");

      Promise.all([
        claudeEnabled || agyEnabled
          ? api.getAgentStealthOverview().catch(() => null)
          : Promise.resolve(null),
        t3Enabled
          ? api.getT3FloatingBallSnapshot().catch(() => null)
          : Promise.resolve(null),
        orcaEnabled
          ? api.getOrcaFloatingBallSnapshot().catch(() => null)
          : Promise.resolve(null),
        codexEnabled
          ? api.getCodexFloatingBallSnapshot().catch(() => null)
          : Promise.resolve(null),
      ])
        .then(([ov, t3Snap, orcaSnap, codexSnap]) => {
          if (!active || reqId !== pollReqIdRef.current) return;
          const hostedSet = new Set(
            (t3Snap?.hostedNativeIds ?? []).map((id) => id.toLowerCase())
          );
          const orcaLinked = orcaSnap?.linkedWorktreePaths ?? [];
          const orcaMainFps = orcaSnap?.mainWorktreeFingerprints ?? [];

          // Exact deduplication + Orca L1/L2 dedup + honor enabledAiEngines toggles
          const claudeVisible =
            claudeEnabled && ov
              ? ov.visibleAgents.filter((a) => {
                  const sid = a.sessionId?.toLowerCase();
                  if (hostedSet.size > 0) {
                    if (sid && hostedSet.has(sid)) return false;
                    if (hostedSet.has(a.id.toLowerCase())) return false;
                  }
                  if (
                    orcaEnabled &&
                    orcaSnap &&
                    isHostedByOrca({
                      nativeEngine: "claude",
                      cwd: a.cwd,
                      title: a.name,
                      updatedTs: a.updatedAt ? Math.floor(Date.parse(a.updatedAt) / 1000) : 0,
                      linkedWorktreePaths: orcaLinked,
                      mainWorktreeFingerprints: orcaMainFps,
                    })
                  ) {
                    return false;
                  }
                  return true;
                })
              : [];
          const agyList =
            agyEnabled && ov
              ? (ov.agySessions ?? []).filter((s) => {
                  if (s.isArchived || hostedSet.has(s.id.toLowerCase())) return false;
                  if (
                    orcaEnabled &&
                    orcaSnap &&
                    isHostedByOrca({
                      nativeEngine: "agy",
                      cwd: s.cwd,
                      title: s.name,
                      updatedTs: s.updatedTs ?? 0,
                      linkedWorktreePaths: orcaLinked,
                      mainWorktreeFingerprints: orcaMainFps,
                    })
                  ) {
                    return false;
                  }
                  return true;
                })
              : [];
          const t3Sessions = t3Enabled ? (t3Snap?.sessions ?? []) : [];
          const orcaSessions = (orcaSnap?.sessions ?? []).map(o => ({
            ...orcaBallStatus(o),
            id: o.orcaSessionId,
            markReadId: `orca:${o.orcaSessionId}`,
            name: o.title || o.projectName || o.repoName,
            cwd: o.projectPath || o.worktreePath || null,
            updatedAt: o.updatedTs > 0 ? new Date(o.updatedTs * 1000).toISOString() : null,
            startedAt: o.startedAt ?? null,
            activeSubagentCount: o.activeSubagentCount ?? 0,
            activeSubagentTitle: o.activeSubagentTitle ?? null,
            failedSubagentTitle: o.failedSubagentTitle ?? null,
            engine: "orca" as const,
            preview: o.preview,
            orcaSubAgent: o.subAgent,
            orcaKind: o.kind,
            orcaWorktreeId: o.worktreeId,
            orcaWorktreePath: o.worktreePath,
            orcaWorkspaceKind: o.workspaceKind,
            orcaBotName: o.botName ?? null,
            orcaTerminalHandle: o.terminalHandle,
            orcaToolName: o.toolName ?? null,
          }));
          const codexSessions = nativeCodexSessions(codexSnap?.sessions ?? [], hostedSet, orcaSnap)
            .map(s => ({
              ...s,
              name: s.title,
              engine: "codex" as const,
              markReadId: `codex:${s.id}`,
            }));
          const codexWorking = codexSessions.filter(s => s.isLive).length;

          const claudeLive = claudeVisible.filter((a) => a.isLive).length;
          const claudeWorking = claudeVisible.filter(
            (a) => a.isLive && a.state === "working"
          ).length;
          const agyLiveCount = agyList.filter((s) => s.isLive).length;
          const agyWorkingCount = agyList.filter(
            (s) => s.isLive && s.state === "working"
          ).length;
          const t3LiveCount = t3Enabled ? (t3Snap?.liveCount ?? 0) : 0;
          const t3WorkingCount = t3Enabled ? (t3Snap?.workingCount ?? 0) : 0;
          const orcaLiveCount = orcaEnabled ? (orcaSnap?.liveCount ?? 0) : 0;
          const orcaWorkingCount = orcaEnabled ? (orcaSnap?.workingCount ?? 0) : 0;

          setLiveCount(claudeLive + agyLiveCount + t3LiveCount + orcaLiveCount + codexWorking);
          setWorkingCount(claudeWorking + agyWorkingCount + t3WorkingCount + orcaWorkingCount + codexWorking);
          setHiddenCount(claudeEnabled && ov ? ov.hiddenCount : 0);
          setGlobalHiddenCount(
            claudeEnabled && ov
              ? ov.globalHiddenCount ??
                  ov.hiddenAgents.filter((h) => h.hiddenByGlobalToggle).length
              : 0
          );

          const mergedNotable: NotableBallSession[] = [
            ...claudeVisible
              .filter(
                (a) =>
                  (a.isLive && a.state === "blocked") ||
                  Boolean(a.isUnread) ||
                  (a.isLive && a.state === "working")
              )
              .map((a) => ({
                id: a.id,
                sessionId: a.sessionId ?? null,
                markReadId: a.id,
                name: a.name,
                cwd: a.cwd,
                state: a.state,
                isLive: a.isLive,
                isUnread: a.isUnread,
                updatedAt: a.updatedAt,
                engine: "claude" as const,
              })),
            ...agyList
              .filter(
                (s) =>
                  (s.isLive && s.state === "blocked") ||
                  Boolean(s.isUnread) ||
                  (s.isLive && s.state === "working")
              )
              .map((s) => ({
                id: s.id,
                markReadId: `agy:${s.id}`,
                name: s.name,
                cwd: s.cwd,
                state: s.state,
                isLive: s.isLive,
                isUnread: s.isUnread,
                updatedAt: s.updatedAt,
                engine: "agy" as const,
              })),
            ...t3Sessions.map((t) => ({
              id: t.threadId,
              markReadId: `t3:${t.threadId}`,
              name: t.title || t.projectTitle,
              cwd: t.workspaceRoot || null,
              state: t.state,
              isLive: t.isLive,
              isUnread: t.isUnread,
              markedUnreadAt: t.markedUnreadAt ?? null,
              isStickyIssue: Boolean(t.isStickyIssue),
              needsReply: Boolean(t.needsReply),
              updatedAt: t.updatedAt,
              startedAt: t.startedAt ?? null,
              latestRunId: t.latestRunId ?? null,
              failureClass: t.failureClass ?? null,
              failureMessage: t.failureMessage ?? null,
              activeSubagentCount: t.activeSubagentCount,
              activeSubagentTitle: t.activeSubagentTitle,
              failedSubagentTitle: t.failedSubagentTitle,
              waitingTaskCount: t.waitingTaskCount,
              waitingTaskTitle: t.waitingTaskTitle,
              resetAt: t.resetAt ?? null,
              engine: "t3" as const,
              t3Provider: t.provider,
              activeProviderThreadId: t.activeProviderThreadId ?? null,
              contextUsedTokens: t.contextUsedTokens ?? null,
              contextMaxTokens: t.contextMaxTokens ?? null,
            })),
            ...orcaSessions.filter(o => o.isLive || o.isUnread || o.isStickyIssue),
            ...codexSessions,
          ];
          const nextSorted = sortFloatingBallSessions(mergedNotable);
          setNotableSessions(nextSorted);
          setDisplayedSessions((prev) =>
            reconcileFloatingBallSessions(prev, nextSorted, hoverFreezeRef.current)
          );

          // Detect transitions into live `blocked` or `working -> done/idle` for gentle pulse & Windows toast
          const prevMap = prevStateByIdRef.current;
          const nextMap = new Map<string, string>();
          let anyJustDone = false;
          const notifyOn = isDesktopNotifyEnabled();

          for (const a of claudeVisible) {
            const eff = a.isLive && a.state === "blocked" ? "live_blocked" : a.state;
            nextMap.set(a.id, eff);
            if (!initializedPollRef.current) continue;
            const prev = prevMap.get(a.id);
            const title = a.name || a.id;
            if (eff === "live_blocked" && prev !== "live_blocked") {
              if (notifyOn) {
                api
                  .sendDesktopNotification(
                    "Claude 等待你的确认",
                    `会话「${title}」已暂停等待审批或输入，点击悬浮球可一键接入`
                  )
                  .catch(() => {});
              }
            } else if (prev === "working" && eff === "done") {
              anyJustDone = true;
              if (notifyOn) {
                api
                  .sendDesktopNotification(
                    "Claude 任务已完成",
                    `会话「${title}」已完成本轮执行`
                  )
                  .catch(() => {});
              }
            }
          }

          for (const s of agyList) {
            const key = `agy:${s.id}`;
            const eff = s.isLive && s.state === "blocked" ? "live_blocked" : s.state;
            nextMap.set(key, eff);
            if (!initializedPollRef.current) continue;
            const prev = prevMap.get(key);
            const title = s.name || s.shortId;
            if (eff === "live_blocked" && prev !== "live_blocked") {
              if (notifyOn) {
                api
                  .sendDesktopNotification(
                    "Antigravity 等待你的确认",
                    `会话「${title}」已暂停等待输入或审批，点击悬浮球可一键 agy -r 接管`
                  )
                  .catch(() => {});
              }
            } else if (prev === "working" && eff === "idle") {
              anyJustDone = true;
              if (notifyOn) {
                api
                  .sendDesktopNotification(
                    "Antigravity 任务已完成",
                    `会话「${title}」已完成本轮执行`
                  )
                  .catch(() => {});
              }
            }
          }

          for (const s of [...orcaSessions, ...codexSessions]) {
            if (s.engine === "orca" && !orcaSnap?.online) continue;
            const key = s.markReadId;
            nextMap.set(key, s.state);
            if (!initializedPollRef.current) continue;
            const needsReply = "needsReply" in s ? Boolean(s.needsReply) : false;
            const notice = ballTransitionNotice(s.engine, prevMap.get(key), s.state, needsReply);
            if (!notice) continue;
            if (s.state === "completed" || s.state === "interrupted" || s.state === "failed") {
              anyJustDone = true;
            }
            if (notifyOn) {
              const detail =
                s.state === "blocked"
                  ? "正在等待审批或输入"
                  : s.state === "failed"
                  ? "执行失败，请切回 Orca 查看"
                  : s.state === "interrupted"
                  ? "已中断，点击悬浮球可一键查看现场"
                  : needsReply
                  ? "已结束并等待你的确认或回复"
                  : "已完成本轮执行";
              api.sendDesktopNotification(notice, `会话「${s.name || s.id}」${detail}`).catch(() => {});
            }
          }

          for (const t of t3Sessions) {
            const key = `t3:${t.threadId}`;
            const eff = t.isLive && t.state === "blocked" ? "live_blocked" : t.state;
            nextMap.set(key, eff);
            if (!initializedPollRef.current) continue;
            const prev = prevMap.get(key);
            const title = t.title || t.projectTitle;
            const subject = t.failedSubagentTitle
              ? `会话「${title}」的子代理「${t.failedSubagentTitle}」`
              : `会话「${title}」`;
            const wasActive =
              prev === "working" || prev === "waiting" || prev === "live_blocked";
            const updatedMs = t.updatedAt ? Date.parse(t.updatedAt) : NaN;
            // Short-run / instant-failure fallback: if a fresh terminal unread event arrived
            // after this floating ball mounted, notify even if we never caught its `working` poll.
            // Never fire a fake "任务已完成" desktop toast when the user manually marked unread in T3.
            const isFreshUnseenTerminal =
              (prev === undefined || (t.failedSubagentTitle && prev !== eff)) &&
              t.isUnread &&
              !t.markedUnreadAt &&
              Number.isFinite(updatedMs) &&
              updatedMs >= mountedAtMsRef.current - 5_000;
            const eventId = t.failedSubagentTitle ? t.updatedAt : t.latestRunId || t.updatedAt;
            const terminalNotifyKey = `${key}:${eventId}:${eff}`;
            const shouldFireTerminal =
              (wasActive || isFreshUnseenTerminal) &&
              !notifiedTerminalKeysRef.current.has(terminalNotifyKey);

            if (eff === "live_blocked" && prev !== "live_blocked") {
              if (notifyOn) {
                api
                  .sendDesktopNotification(
                    "T3 Code 等待你的确认",
                    `会话「${title}」正在等待审批或回答，点击悬浮球可一键切到 T3 Code`
                  )
                  .catch(() => {});
              }
            } else if (shouldFireTerminal && eff === "rate_limited") {
              notifiedTerminalKeysRef.current.add(terminalNotifyKey);
              anyJustDone = true;
              if (notifyOn) {
                const resetInfo = formatResetClock(t.resetAt);
                api
                  .sendDesktopNotification(
                    "T3 Code 额度受限",
                    resetInfo && !resetInfo.ready
                      ? `${subject}已触发额度受限（预计 ${resetInfo.clockText} 恢复），将常驻悬浮窗提醒`
                      : `${subject}已触发额度受限，将常驻悬浮窗提醒直至解决`
                  )
                  .catch(() => {});
              }
            } else if (shouldFireTerminal && eff === "failed") {
              notifiedTerminalKeysRef.current.add(terminalNotifyKey);
              anyJustDone = true;
              if (notifyOn) {
                api
                  .sendDesktopNotification(
                    "T3 Code 任务执行出错",
                    t.failureMessage
                      ? `${subject}失败：${t.failureMessage}`
                      : `${subject}执行失败，点击悬浮球可一键查看报错`
                  )
                  .catch(() => {});
              }
            } else if (shouldFireTerminal && eff === "interrupted") {
              notifiedTerminalKeysRef.current.add(terminalNotifyKey);
              anyJustDone = true;
              if (notifyOn) {
                api
                  .sendDesktopNotification(
                    "T3 Code 任务已中断",
                    `${subject}已中断，点击悬浮球可一键查看现场`
                  )
                  .catch(() => {});
              }
            } else if (shouldFireTerminal && eff === "completed") {
              notifiedTerminalKeysRef.current.add(terminalNotifyKey);
              anyJustDone = true;
              if (notifyOn) {
                api
                  .sendDesktopNotification(
                    t.needsReply ? "T3 Code 等待你的回复" : "T3 Code 任务已完成",
                    t.needsReply
                      ? `会话「${title}」已结束并等待你的确认或补充信息`
                      : `会话「${title}」已完成本轮执行`
                  )
                  .catch(() => {});
              }
            }
          }

          prevStateByIdRef.current = nextMap;
          initializedPollRef.current = true;

          // Debounced redline context bloat notification (with first-run silent baseline)
          if (t3Sessions.length > 0 && contextWatermarksRef.current !== null) {
            const evalRes = evaluateRedlineContextAlerts(
              t3Sessions,
              contextWatermarksRef.current,
              contextConfigRef.current
            );
            if (evalRes.changed) {
              contextWatermarksRef.current = evalRes.nextWatermarks;
              api
                .saveT3ContextAlertWatermarks(evalRes.nextWatermarks)
                .catch(() => {});
            }
            if (notifyOn && evalRes.alerts.length > 0) {
              for (const alert of evalRes.alerts) {
                const sz = formatContextTokensCompact(alert.usedTokens);
                api
                  .sendDesktopNotification(
                    `T3 会话上下文超红线（${sz}）`,
                    `「${alert.title}」当前上下文已达 ${sz}，点击悬浮条红色水位胶囊可直跳 T3 执行 /compact 或 handoff`
                  )
                  .catch(() => {});
              }
            }
          }

          if (anyJustDone) {
            setRecentCompletedPulse(true);
            if (subtleAudioRef.current) {
              playSubtleChime("complete");
            }
            if (pulseTimer !== null) window.clearTimeout(pulseTimer);
            pulseTimer = window.setTimeout(() => {
              if (active) setRecentCompletedPulse(false);
            }, 12000);
          }

          scheduleNextPoll(mergedNotable);
        })
        .catch(() => {
          scheduleNextPoll([]);
        })
        .finally(() => {
          inFlight = false;
          if (active && (refreshPending || reqId !== pollReqIdRef.current)) {
            refreshPending = false;
            triggerCoalescedRefresh();
          }
        });
    };
    const triggerCoalescedRefresh = () => {
      if (!active) return;
      if (eventCoalesceTimer !== null) window.clearTimeout(eventCoalesceTimer);
      eventCoalesceTimer = window.setTimeout(() => {
        eventCoalesceTimer = null;
        if (active) refreshStatus();
      }, 60);
    };
    refreshBall.current = triggerCoalescedRefresh;
    const subscriptions = [
      listen("agent-stealth-changed", triggerCoalescedRefresh),
      listen("t3-state-changed", triggerCoalescedRefresh),
      listen("orca-state-changed", triggerCoalescedRefresh),
      listen<{ source: string }>("telemetry-dirty", ev => {
        if (ev.payload.source === "codex" && enabledEnginesRef.current.includes("codex")) {
          triggerCoalescedRefresh();
        }
      }),
    ].map(sub => sub.catch(() => null));

    return () => {
      active = false;
      if (pollTimer !== null) window.clearTimeout(pollTimer);
      if (pulseTimer !== null) window.clearTimeout(pulseTimer);
      if (eventCoalesceTimer !== null) window.clearTimeout(eventCoalesceTimer);
      refreshBall.current = null;
      for (const sub of subscriptions) void sub.then(unlisten => unlisten?.());
    };
  }, []);

  // Lightweight 30s ticker for live running elapsed time + `resetAt` quota recovery flip
  const needsClockTick = notableSessions.some(
    (s) =>
      (s.isLive && Boolean(s.startedAt)) ||
      (s.state === "rate_limited" && Boolean(s.resetAt))
  );
  useEffect(() => {
    if (!needsClockTick) return;
    const id = window.setInterval(() => setClockNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [needsClockTick]);

  // One-time desktop notification when a rate-limited session crosses its `resetAt` recovery time
  useEffect(() => {
    if (!isDesktopNotifyEnabled()) return;
    for (const s of notableSessions) {
      if (s.state !== "rate_limited" || !s.resetAt) continue;
      const resetMs = Date.parse(s.resetAt);
      if (!Number.isFinite(resetMs) || resetMs > clockNowMs) continue;
      if (resetMs < mountedAtMsRef.current - 60_000) continue;
      const runKey = s.latestRunId || `${s.id}:${s.resetAt}`;
      if (notifiedResetRunKeysRef.current.has(runKey)) continue;
      notifiedResetRunKeysRef.current.add(runKey);
      api
        .sendDesktopNotification(
          "T3 Code 额度已恢复，可重试",
          `会话「${s.name || s.id}」的受限时间已结束，点击悬浮窗可一键切回 T3 继续执行`
        )
        .catch(() => {});
      if (subtleAudioRef.current) {
        playSubtleChime("attention");
      }
    }
  }, [notableSessions, clockNowMs]);

  const markSessionsReadOptimistic = (ids: string[], keepRowInPlace = false) => {
    if (ids.length === 0) return;
    pollReqIdRef.current += 1;
    const idSet = new Set(ids.map((x) => x.toLowerCase()));
    const applyRead = (list: NotableBallSession[], filterDone: boolean) => {
      const updated = list.map((s) =>
        idSet.has(s.markReadId.toLowerCase())
          ? { ...s, isUnread: false, markedUnreadAt: null }
          : s
      );
      if (!filterDone) return updated;
      return updated.filter(
        (s) =>
          Boolean(s.isUnread) ||
          Boolean(s.isStickyIssue) ||
          (s.isLive &&
            (s.state === "working" ||
              s.state === "waiting" ||
              s.state === "blocked"))
      );
    };
    setNotableSessions((prev) => applyRead(prev, true));
    setDisplayedSessions((prev) =>
      applyRead(prev, !(keepRowInPlace && hoverFreezeRef.current))
    );
    api.markAgentSessionsRead(ids).catch(() => {});
  };

  const markAllSessionsReadOptimistic = () => {
    pollReqIdRef.current += 1;
    const applyReadAll = (list: NotableBallSession[]) =>
      list
        .map((s) => ({ ...s, isUnread: false, markedUnreadAt: null }))
        .filter(
          (s) =>
            Boolean(s.isStickyIssue) ||
            (s.isLive &&
              (s.state === "working" ||
                s.state === "waiting" ||
                s.state === "blocked"))
        );
    setNotableSessions(applyReadAll);
    setDisplayedSessions(applyReadAll);
    api.markAllAgentSessionsRead().catch(() => {});
  };

  const dismissStickyIssueOptimistic = (s: NotableBallSession) => {
    pollReqIdRef.current += 1;
    const without = (list: NotableBallSession[]) =>
      list.filter((item) => !(item.engine === s.engine && item.id === s.id));
    setNotableSessions(without);
    setDisplayedSessions(without);
    api
      .markAgentSessionsRead([`${s.engine}-dismiss:${s.id}`, s.markReadId])
      .catch(() => {});
  };

  const sortedNotable = sortFloatingBallSessions(notableSessions, clockNowMs);
  // Flush queued re-ordering / additions / removals once the pointer leaves and preview closes.
  useEffect(() => {
    if (!hoverFreezeActive) {
      setDisplayedSessions(sortFloatingBallSessions(notableSessions, clockNowMs));
    }
  }, [hoverFreezeActive, notableSessions, clockNowMs]);

  const distinctEngineCount = countFloatingBallEngines(displayedSessions);
  const blockedCount = sortedNotable.filter(
    (a) => a.isLive && a.state === "blocked"
  ).length;
  const rateLimitReadyCount = sortedNotable.filter(
    (a) => classifyFloatingBallSession(a, clockNowMs) === "rate_limit_ready"
  ).length;
  const rateLimitedCount = sortedNotable.filter(
    (a) => classifyFloatingBallSession(a, clockNowMs) === "rate_limited"
  ).length;
  const errorCount = sortedNotable.filter((a) => {
    const k = classifyFloatingBallSession(a, clockNowMs);
    return k === "failed" || k === "interrupted";
  }).length;
  const needsReplyCount = sortedNotable.filter(
    (a) => classifyFloatingBallSession(a, clockNowMs) === "needs_reply"
  ).length;
  const pendingDecisionCount = sortedNotable.filter(
    (a) => classifyFloatingBallSession(a, clockNowMs) === "pending_decision"
  ).length;
  const waitingCount = sortedNotable.filter(
    (a) => classifyFloatingBallSession(a, clockNowMs) === "waiting"
  ).length;
  const unreadDoneCount = sortedNotable.filter((a) => Boolean(a.isUnread)).length;
  const displayedUnreadDoneCount = displayedSessions.filter((a) => Boolean(a.isUnread)).length;
  const actionableSessions = displayedSessions.filter((a) => {
    const k = classifyFloatingBallSession(a, clockNowMs);
    return k !== "working" && k !== "waiting";
  });
  const effectiveFilterActive =
    attentionFilterOnly && actionableSessions.length > 0;
  const displayedPool = effectiveFilterActive
    ? actionableSessions
    : displayedSessions;
  const canToggleExpand = maxItems > 0 && displayedPool.length > maxItems;
  const visibleSessions =
    maxItems === 0 || listExpanded
      ? displayedPool
      : displayedPool.slice(0, maxItems);
  const overflowCount = Math.max(0, displayedPool.length - visibleSessions.length);

  // Auto-reset attention filter when actionable items clear out
  useEffect(() => {
    if (attentionFilterOnly && actionableSessions.length === 0) {
      setAttentionFilterOnly(false);
    }
  }, [attentionFilterOnly, actionableSessions.length]);

  // Auto-unsnooze when a brand-new urgent alert arrives (blocked / error / ready / unread)
  const urgentSig = `${blockedCount}:${errorCount}:${rateLimitReadyCount}:${needsReplyCount}:${unreadDoneCount}`;
  useEffect(() => {
    if (
      prevUrgentSigRef.current &&
      prevUrgentSigRef.current !== urgentSig &&
      (blockedCount > 0 ||
        errorCount > 0 ||
        rateLimitReadyCount > 0 ||
        needsReplyCount > 0 ||
        unreadDoneCount > 0)
    ) {
      setSnoozedCollapsed(false);
    }
    prevUrgentSigRef.current = urgentSig;
  }, [
    urgentSig,
    blockedCount,
    errorCount,
    rateLimitReadyCount,
    needsReplyCount,
    unreadDoneCount,
  ]);

  // Clear inline preview if that session disappeared or dock collapsed
  useEffect(() => {
    if (!inlinePreviewKey) return;
    const stillExists = visibleSessions.some(
      (s) => `${s.engine}:${s.id}` === inlinePreviewKey
    );
    if (!stillExists) {
      setInlinePreviewKey(null);
      setInlinePreviewData(null);
    }
  }, [inlinePreviewKey, visibleSessions]);

  // Auto-reset inline expansion when count drops back within default limit,
  // or when leaving hover in "hover" display mode.
  useEffect(() => {
    if (listExpanded && (!canToggleExpand || (displayMode === "hover" && !hovered))) {
      setListExpanded(false);
    }
  }, [listExpanded, canToggleExpand, displayMode, hovered]);

  const shouldStayExpanded =
    !snoozedCollapsed &&
    (displayMode === "always" ||
      (displayMode === "active" && notableSessions.length > 0));
  const expanded =
    shouldStayExpanded || hovered || dragging || inlinePreviewKey !== null;

  const hasFooterBar = canToggleExpand || displayedUnreadDoneCount >= 2;

  // Keep native floating window size synchronized with expanded state, row density & inline preview
  useEffect(() => {
    if (dragging) return;
    const rows =
      expanded && visibleSessions.length > 0
        ? Math.min(visibleSessions.length, 10) + (hasFooterBar ? 1 : 0)
        : 0;
    const extraHeightPx =
      (expanded && inlinePreviewKey ? 118 : 0) +
      (expanded && focusNotice ? 28 : 0);
    api
      .setFloatingBallExpanded(expanded, rows, extraHeightPx)
      .then((e) => setEdge(toDockEdge(e)))
      .catch(() => {});
  }, [
    expanded,
    visibleSessions.length,
    hasFooterBar,
    dragging,
    twoLineMode,
    inlinePreviewKey,
    focusNotice,
  ]);

  const clearExpandTimer = () => {
    if (expandTimerRef.current !== null) {
      window.clearTimeout(expandTimerRef.current);
      expandTimerRef.current = null;
    }
  };

  const clearCollapseTimer = () => {
    if (collapseTimerRef.current !== null) {
      window.clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
  };

  const expandDock = () => {
    clearCollapseTimer();
    if (expanded || edge === "free") {
      clearExpandTimer();
      hoverFreezeRef.current = true;
      setSnoozedCollapsed(false);
      setHovered(true);
      return;
    }
    // 130ms Hover Intent on 9px edge fin prevents accidental pop-out when brushing scrollbar
    if (expandTimerRef.current !== null) return;
    expandTimerRef.current = window.setTimeout(() => {
      expandTimerRef.current = null;
      hoverFreezeRef.current = true;
      setSnoozedCollapsed(false);
      setHovered(true);
    }, 130);
  };

  const scheduleCollapseDock = () => {
    clearExpandTimer();
    clearCollapseTimer();
    if (draggingRef.current || contextMenuOpenRef.current || inlinePreviewKey) {
      return;
    }
    collapseTimerRef.current = window.setTimeout(() => {
      if (draggingRef.current || contextMenuOpenRef.current) return;
      hoverFreezeRef.current = false;
      setHovered(false);
    }, 260);
  };

  // Reading a completed row removes it from the list. Keep it mounted until the preview closes.
  const closeInlinePreview = () => {
    const current =
      notableSessions.find(s => `${s.engine}:${s.id}` === inlinePreviewKey) ??
      displayedSessions.find(s => `${s.engine}:${s.id}` === inlinePreviewKey);
    if (current?.isUnread && !inlinePreviewData?.error && !inlinePreviewData?.loading) {
      markSessionsReadOptimistic([current.markReadId]);
    }
    setInlinePreviewKey(null);
    setInlinePreviewData(null);
  };

  const previewRequest = useRef(0);
  const handleToggleInlinePreview = async (s: NotableBallSession) => {
    const key = `${s.engine}:${s.id}`;
    if (inlinePreviewKey) closeInlinePreview();
    if (inlinePreviewKey === key) return;
    const request = ++previewRequest.current;
    setInlinePreviewKey(key);
    setInlinePreviewData({ loading: true, text: "" });
    try {
      if (s.engine === "orca" || s.engine === "codex") {
        let text = s.preview?.trim();
        if (!text && s.engine === "orca") {
          const rep = await api.readOrcaAgentMessages(s.id, 4);
          text = [...rep.messages].reverse().find(m => m.role === "assistant")?.text
            || rep.fallbackExcerpt || undefined;
        } else if (!text) {
          const rep = await api.extractCodexSessionSummary(s.id);
          text = rep.summary?.trim() || rep.suggestedFocus?.trim();
        }
        if (request !== previewRequest.current) return;
        setInlinePreviewData({ loading: false, text: text || "暂无可预览的对话正文" });
      } else if (s.engine === "t3") {
        const preview = await api.getT3ThreadPreview(s.id, null, 4);
        if (request !== previewRequest.current) return;
        const latestAssistant = [...preview.messages]
          .reverse()
          .find((m) => m.role === "assistant");
        const latestAny = preview.messages[preview.messages.length - 1];
        const chosen = latestAssistant ?? latestAny;
        const body = chosen?.text?.trim() || "暂无可预览的对话正文";
        setInlinePreviewData({
          loading: false,
          text: body,
          meta: preview.projectTitle || extractSessionProjectLabel(s.cwd) || undefined,
        });
      } else if (s.engine === "claude") {
        const rep = await api.extractSessionSummary(s.sessionId ?? null, s.id);
        if (request !== previewRequest.current) return;
        const body =
          rep.summary?.trim() ||
          rep.suggestedFocus?.trim() ||
          "暂无可提取的回复摘要";
        setInlinePreviewData({
          loading: false,
          text: body,
          meta: extractSessionProjectLabel(rep.projectPath ?? s.cwd) ?? undefined,
        });
      } else {
        setInlinePreviewData({
          loading: false,
          text: s.failureMessage?.trim() || "点击下方按钮直达 Antigravity 终端查看详情",
          meta: extractSessionProjectLabel(s.cwd) ?? undefined,
        });
      }
    } catch (err) {
      if (request !== previewRequest.current) return;
      setInlinePreviewData({
        loading: false,
        text: "",
        error: `加载摘要失败：${String(err)}`,
      });
    }
  };

  const startDragOrClick = (
    e: React.PointerEvent<HTMLElement>,
    onClickAction?: () => void
  ) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const target = e.currentTarget;
    const pointerId = e.pointerId;
    try {
      target.setPointerCapture(pointerId);
    } catch {}

    const startX = e.screenX;
    const startY = e.screenY;
    const dpr = window.devicePixelRatio || 1;
    let dragged = false;
    let dragStartedPromise: Promise<void> | null = null;
    let rafId: number | null = null;
    let pendingDx = 0;
    let pendingDy = 0;

    const flushMove = () => {
      rafId = null;
      if (!dragged) return;
      api.moveFloatingBallBy(pendingDx, pendingDy).catch(() => {});
    };

    const cleanup = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      try {
        if (target.hasPointerCapture(pointerId)) {
          target.releasePointerCapture(pointerId);
        }
      } catch {}
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };

    const onMove = (ev: PointerEvent) => {
      const dxCss = ev.screenX - startX;
      const dyCss = ev.screenY - startY;
      if (!dragged) {
        if (Math.hypot(dxCss, dyCss) < 5) return;
        dragged = true;
        draggingRef.current = true;
        setDragging(true);
        clearCollapseTimer();
        dragStartedPromise = api.beginFloatingBallDrag().catch(() => {});
      }
      pendingDx = Math.round(dxCss * dpr);
      pendingDy = Math.round(dyCss * dpr);
      if (rafId === null) {
        rafId = window.requestAnimationFrame(() => {
          if (dragStartedPromise) {
            dragStartedPromise.then(flushMove);
          } else {
            flushMove();
          }
        });
      }
    };

    const finishDrag = () => {
      const done = dragStartedPromise ?? Promise.resolve();
      done
        .then(() => api.endFloatingBallDrag())
        .then((newEdge) => {
          setEdge(toDockEdge(newEdge));
        })
        .catch(() => {})
        .finally(() => {
          draggingRef.current = false;
          setDragging(false);
        });
    };

    const onUp = () => {
      cleanup();
      if (dragged) {
        finishDrag();
      } else if (onClickAction) {
        onClickAction();
      }
    };

    const onCancel = () => {
      cleanup();
      if (dragged) {
        finishDrag();
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    clearCollapseTimer();
    contextMenuOpenRef.current = true;
    api
      .showFloatingBallMenu()
      .catch(() => {})
      .finally(() => {
        window.setTimeout(() => {
          contextMenuOpenRef.current = false;
        }, 180);
      });
  };

  const isHorizontal = edge === "top";
  const collapsedIndicator = resolveFloatingBallCollapsedTone({
    blockedCount,
    rateLimitReadyCount,
    errorCount,
    rateLimitedCount,
    needsReplyCount,
    unreadDoneCount,
    recentCompletedPulse,
    liveCount,
    hiddenCount,
  });
  const gradDir = isHorizontal ? "bg-gradient-to-r" : "bg-gradient-to-b";
  const filamentClass =
    collapsedIndicator.tone === "blocked"
      ? `${gradDir} from-amber-400 to-orange-400`
      : collapsedIndicator.tone === "rate_limit_ready"
      ? `${gradDir} from-emerald-400 to-teal-300`
      : collapsedIndicator.tone === "error"
      ? `${gradDir} from-rose-500 to-red-400`
      : collapsedIndicator.tone === "rate_limited"
      ? `${gradDir} from-fuchsia-400 to-purple-400`
      : collapsedIndicator.tone === "needs_reply"
      ? `${gradDir} from-orange-400 to-amber-300`
      : collapsedIndicator.tone === "unread"
      ? `${gradDir} from-rose-400 to-pink-400`
      : collapsedIndicator.tone === "done_pulse"
      ? `${gradDir} from-emerald-400 to-teal-300`
      : collapsedIndicator.tone === "live"
      ? `${gradDir} from-sky-400/90 to-emerald-400/90`
      : collapsedIndicator.tone === "stealth"
      ? `${gradDir} from-violet-400/80 to-indigo-400/80`
      : `${gradDir} from-zinc-400/55 to-zinc-500/35`;

  const containerAlign =
    edge === "left" || edge === "free"
      ? "items-center justify-start"
      : edge === "right"
      ? "items-center justify-end"
      : "items-start justify-center";

  const pillMargin =
    edge === "left" || edge === "free"
      ? "ml-1"
      : edge === "right"
      ? "mr-1"
      : "mt-1";

  return (
    <div
      data-testid="floating-ball-root"
      data-expanded={expanded ? "1" : "0"}
      data-edge={edge}
      onMouseEnter={expandDock}
      onMouseLeave={scheduleCollapseDock}
      onContextMenu={handleContextMenu}
      className={`fb-root flex h-screen w-screen select-none bg-transparent ${containerAlign}`}
    >
      {!expanded && edge === "free" ? (
        /* Collapsed Free-Floating State: compact smoked-glass circular orb */
        <button
          type="button"
          data-testid="floating-free-orb"
          onPointerDown={(e) =>
            startDragOrClick(e, () => {
              api.toggleMainWindow().catch(() => {});
            })
          }
          title="单击唤起/收起主界面 · 移入展开快捷功能 · 按住拖动可自由定位或贴边收纳"
          aria-label="AI 项目管理器 悬浮球"
          className={`relative ml-1 flex h-10 w-10 cursor-grab items-center justify-center rounded-full border border-[var(--fb-border)] bg-[var(--fb-bg)] [box-shadow:var(--fb-specular)] backdrop-blur-md transition-all duration-200 hover:opacity-100 active:scale-95 active:cursor-grabbing focus:outline-none ${
            mainVisible ? "opacity-90" : "opacity-100"
          }`}
        >
          <BrandGlyph className="h-5 w-5" />
          {collapsedIndicator.tone === "blocked" ? (
            <span
              data-testid="floating-ball-blocked-badge"
              className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-400 px-1 font-mono text-[9.5px] font-bold text-slate-950 ring-1 ring-[#0d111a]"
            >
              {collapsedIndicator.badgeCount}
            </span>
          ) : collapsedIndicator.tone === "rate_limit_ready" ? (
            <span
              data-testid="floating-ball-reset-ready-badge"
              className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-emerald-400 px-1 font-mono text-[9.5px] font-bold text-slate-950 ring-1 ring-[#0d111a]"
            >
              {collapsedIndicator.badgeCount}
            </span>
          ) : collapsedIndicator.tone === "error" ? (
            <span
              data-testid="floating-ball-error-badge"
              className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-500 px-1 font-mono text-[9.5px] font-bold text-white ring-1 ring-[#0d111a]"
            >
              {collapsedIndicator.badgeCount}
            </span>
          ) : collapsedIndicator.tone === "rate_limited" ? (
            <span
              data-testid="floating-ball-limited-badge"
              className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-fuchsia-500 px-1 font-mono text-[9.5px] font-bold text-white ring-1 ring-[#0d111a]"
            >
              {collapsedIndicator.badgeCount}
            </span>
          ) : collapsedIndicator.tone === "needs_reply" ? (
            <span
              data-testid="floating-ball-reply-badge"
              className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-orange-400 px-1 font-mono text-[9.5px] font-bold text-slate-950 ring-1 ring-[#0d111a]"
            >
              {collapsedIndicator.badgeCount}
            </span>
          ) : collapsedIndicator.tone === "unread" ? (
            <span
              data-testid="floating-ball-unread-badge"
              className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-rose-500 px-1 font-mono text-[9.5px] font-bold text-white ring-1 ring-[#0d111a]"
            >
              {collapsedIndicator.badgeCount}
            </span>
          ) : collapsedIndicator.tone === "live" ? (
            <span
              data-testid="floating-ball-live-dot"
              className="absolute top-0.5 right-0.5 flex h-2.5 w-2.5 items-center justify-center"
            >
              <span className="relative inline-flex h-2 w-2 rounded-full border border-[#0d111a] bg-[var(--accent)]" />
            </span>
          ) : hiddenCount > 0 ? (
            <span
              data-testid="floating-ball-stealth-dot"
              className="absolute top-0.5 right-0.5 h-2 w-2 rounded-full border border-[#0d111a] bg-violet-400"
            />
          ) : null}
        </button>
      ) : !expanded ? (
        /* Collapsed Edge-Docked State: slender 6px smoked-glass edge fin */
        <button
          type="button"
          data-testid="floating-edge-handle"
          onPointerDown={(e) =>
            startDragOrClick(e, () => {
              api.toggleMainWindow().catch(() => {});
            })
          }
          title="停顿展开快捷浮层 · 单击唤起主界面 · 拖离边缘变为自由悬浮球"
          aria-label="AI 项目管理器 贴边悬浮条"
          className={`flex cursor-pointer items-center justify-center overflow-hidden border border-[var(--fb-border)] bg-[var(--fb-bg)] opacity-85 backdrop-blur-md transition-opacity duration-200 hover:opacity-100 focus:outline-none ${
            edge === "top"
              ? "h-[6px] w-11 rounded-b-full border-t-0"
              : edge === "left"
              ? "h-11 w-[6px] rounded-r-full border-l-0"
              : "h-11 w-[6px] rounded-l-full border-r-0"
          }`}
        >
          <span
            data-testid="floating-edge-filament"
            className={`rounded-full ${
              edge === "top" ? "h-[2px] w-4" : "h-4 w-[2px]"
            } ${filamentClass}`}
          />
        </button>
      ) : (
        /* Expanded Smoked-Glass Micro-HUD (Apple / Raycast aesthetic) */
        <div
          data-testid="floating-dock-pill"
          data-display-mode={displayMode}
          onPointerDown={(e) => {
            if ((e.target as HTMLElement).closest("button")) return;
            startDragOrClick(e);
          }}
          className={`flex max-h-[calc(100vh-8px)] flex-col border border-[var(--fb-border)] bg-[var(--fb-bg)] text-[var(--fb-text)] [box-shadow:var(--fb-specular)] backdrop-blur-md transition-opacity duration-200 ${
            visibleSessions.length > 0
              ? "w-[300px] rounded-[14px] px-2 py-2"
              : "h-[38px] w-[176px] justify-center rounded-full px-2.5"
          } ${
            !hovered &&
            !dragging &&
            blockedCount === 0 &&
            errorCount === 0 &&
            rateLimitReadyCount === 0 &&
            !inlinePreviewKey
              ? "opacity-82"
              : "opacity-100"
          } ${pillMargin}`}
        >
          {/* Minimalist Header: Left = Clean Emblem + Sans Status Label | Right = 3 Light Actions */}
          <div className="flex items-center justify-between gap-2 px-0.5">
            <div className="flex min-w-0 items-center gap-2">
              <button
                type="button"
                data-testid="floating-ball-btn"
                data-main-visible={mainVisible ? "1" : "0"}
                onPointerDown={(e) =>
                  startDragOrClick(e, () => {
                    api.toggleMainWindow().catch(() => {});
                  })
                }
                title="单击唤起/收起主界面 · 按住拖动可自由定位或贴边 · 右键设置外观/隐身/常显"
                aria-label="唤起或收起 AI 项目管理器主界面"
                className="flex h-6 w-6 shrink-0 cursor-grab items-center justify-center rounded-md transition hover:bg-[var(--fb-row-hover)] active:scale-95 active:cursor-grabbing focus:outline-none"
              >
                <BrandGlyph className="h-[17px] w-[17px]" />
              </button>

              {sortedNotable.length > 0 ? (
                <button
                  type="button"
                  data-testid="floating-ball-filter-pill"
                  onClick={() => {
                    if (actionableSessions.length === 0) return;
                    setAttentionFilterOnly((v) => !v);
                  }}
                  title={
                    actionableSessions.length === 0
                      ? "当前均为安静运行中会话（右键可切外观/双行/隐身）"
                      : effectiveFilterActive
                      ? "当前：仅看需处理 · 点击恢复显示全部"
                      : "点击一键过滤：仅看需处理（待确认/待回复/出错/刚完成）"
                  }
                  className={`inline-flex min-w-0 cursor-pointer items-center gap-1.5 truncate rounded-md px-1 py-0.5 text-[11px] font-normal tracking-[0.01em] transition hover:bg-[var(--fb-row-hover)] focus:outline-none ${
                    effectiveFilterActive
                      ? "text-[var(--accent)]"
                      : "text-[var(--fb-text-muted)]"
                  }`}
                >
                  {effectiveFilterActive ? (
                    <span>仅看需处理 · {actionableSessions.length}</span>
                  ) : blockedCount > 0 ? (
                    <span className="text-amber-500 dark:text-amber-300/95">
                      {blockedCount} 待确认
                    </span>
                  ) : rateLimitReadyCount > 0 ? (
                    <span className="text-emerald-600 dark:text-emerald-300/95">
                      {rateLimitReadyCount} 可重试
                    </span>
                  ) : errorCount > 0 ? (
                    <span className="text-rose-500 dark:text-rose-300/95">
                      {errorCount} 异常
                    </span>
                  ) : rateLimitedCount > 0 ? (
                    <span className="text-fuchsia-500 dark:text-fuchsia-300/95">
                      {rateLimitedCount} 受限
                    </span>
                  ) : needsReplyCount > 0 ? (
                    <span className="text-orange-500 dark:text-orange-300/95">
                      {needsReplyCount} 待回复
                    </span>
                  ) : unreadDoneCount > 0 ? (
                    <span className="text-rose-500 dark:text-rose-300/95">
                      {unreadDoneCount} 刚完成
                    </span>
                  ) : workingCount > 0 ? (
                    <span>
                      {workingCount} 运行中
                      {waitingCount > 0 ? ` · ${waitingCount} 等待` : ""}
                    </span>
                  ) : waitingCount > 0 ? (
                    <span className="text-cyan-600 dark:text-cyan-300/90">
                      {waitingCount} 等待中
                    </span>
                  ) : pendingDecisionCount > 0 ? (
                    <span>{pendingDecisionCount} 待拍板</span>
                  ) : (
                    <span>{sortedNotable.length} 活跃</span>
                  )}
                </button>
              ) : (
                <span className="truncate text-[11px] font-normal text-[var(--fb-text-muted)]">
                  {globalHiddenCount > 0 ? `已隐身 ${globalHiddenCount}` : "就绪"}
                </span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                data-testid="floating-ball-spotlight-btn"
                onClick={() => api.openSpotlightWindow().catch(() => {})}
                title="极速启动器 / 全局检索 (Alt+Space · 支持 @ 发Prompt / # 记进展 / ? 全文搜)"
                aria-label="打开全局极速启动器"
                className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-[var(--fb-text-muted)] transition hover:bg-[var(--fb-row-hover)] hover:text-[var(--fb-text-strong)] active:scale-95 focus:outline-none"
              >
                <Search className="h-3.5 w-3.5" />
              </button>

              {edge !== "free" && (
                <button
                  type="button"
                  data-testid="floating-ball-snooze-btn"
                  onClick={() => {
                    clearExpandTimer();
                    clearCollapseTimer();
                    setInlinePreviewKey(null);
                    setInlinePreviewData(null);
                    setHovered(false);
                    setSnoozedCollapsed(true);
                  }}
                  title="暂时缩回边缘（移入或新告警自动恢复 · 右键切外观/隐身/双行）"
                  aria-label="暂时缩回边缘"
                  className="flex h-6 w-5 cursor-pointer items-center justify-center rounded-md text-[var(--fb-text-muted)] transition hover:bg-[var(--fb-row-hover)] hover:text-[var(--fb-text-strong)] active:scale-95 focus:outline-none"
                >
                  {edge === "left" ? (
                    <ChevronLeft className="h-3.5 w-3.5" />
                  ) : edge === "top" ? (
                    <ChevronUp className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5" />
                  )}
                </button>
              )}
            </div>
          </div>

          {focusNotice && (
            <div
              data-testid="floating-ball-focus-notice"
              className="mt-1.5 flex items-center justify-between gap-2 rounded-md border border-amber-500/25 bg-amber-500/10 px-2 py-1 text-[10px] leading-tight text-amber-600 dark:text-amber-200/90"
            >
              <span className="min-w-0 truncate" title={focusNotice}>
                {focusNotice}
              </span>
              <button
                type="button"
                onClick={() => setFocusNotice(null)}
                aria-label="关闭提示"
                className="shrink-0 opacity-70 hover:opacity-100"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}

          {visibleSessions.length > 0 && (
            <div className="mt-1.5 flex min-h-0 flex-1 flex-col border-t border-[var(--fb-divider)] pt-1.5">
              <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto [scrollbar-width:thin]">
                {visibleSessions.map((s) => {
                  const isUnread = Boolean(s.isUnread);
                  const isSticky = Boolean(s.isStickyIssue);
                  const rowUi = floatingBallRowPresentation(s, clockNowMs);
                  const elapsed =
                    s.isLive && (s.state === "working" || s.state === "waiting")
                      ? formatElapsedCompact(s.startedAt, clockNowMs)
                      : null;
                  const resetInfo =
                    s.state === "rate_limited"
                      ? formatResetClock(s.resetAt, clockNowMs)
                      : null;
                  const rowTooltip =
                    s.engine === "orca"
                      ? rowUi.kind === "blocked"
                        ? "等待确认或输入 · 点击切回 Orca 会话窗口"
                        : rowUi.kind === "failed"
                        ? "执行出错常驻提醒 · 重新运行或点 × 前一直保留"
                        : rowUi.kind === "interrupted"
                        ? "该会话已中断 · 点击切回 Orca 查看（自动消红点）"
                        : rowUi.kind === "needs_reply"
                        ? "该会话已结束并等待你的决策/回复 · 点进去看一眼后会转为柔和「待拍板」继续保留"
                        : rowUi.kind === "pending_decision"
                        ? "你已查看过此提问，暂未回复 · 发出新消息或点右侧 ✓ 即可清除"
                        : rowUi.kind === "working"
                        ? elapsed
                          ? `运行中（已耗时 ${elapsed}）· 点击切回 Orca 会话窗口`
                          : "运行中 · 点击切回 Orca 会话窗口"
                        : "已完成未读 · 点击切回 Orca 会话窗口（自动消红点）"
                      : s.engine === "codex"
                      ? `${isUnread ? "已完成未读" : "运行中"} · 点击在终端执行 codex resume 恢复会话`
                      : s.engine === "t3"
                      ? rowUi.kind === "rate_limit_ready"
                        ? `配额受限已于 ${resetInfo?.clockText ?? ""} 恢复 · 点击直达 T3 Code 继续重试${s.failureMessage ? `\n原原因：${s.failureMessage}` : ""}`
                        : rowUi.kind === "rate_limited"
                        ? `额度受限常驻提醒${resetInfo ? `（预计 ${resetInfo.clockText} 恢复）` : ""} · 解决或手动点 × 前一直保留${s.failureMessage ? `\n原因：${s.failureMessage}` : ""}`
                        : rowUi.kind === "failed"
                        ? `执行出错常驻提醒 · 重新运行或点 × 前一直保留${s.failureMessage ? `\n原因：${s.failureMessage}` : ""}`
                        : rowUi.kind === "interrupted"
                        ? "该会话已中断 · 点击直达 T3 Code 查看（自动消红点）"
                        : rowUi.kind === "needs_reply"
                        ? "该会话已结束并等待你的决策/回复 · 点进去看一眼后会转为柔和「待拍板」继续保留"
                        : rowUi.kind === "pending_decision"
                        ? "你已查看过此提问，暂未回复 · 发出新消息 / 归档或点右侧完成按钮即可清除"
                        : rowUi.kind === "waiting"
                        ? elapsed
                          ? `等待后台任务完成（已等待 ${elapsed}）· 完成后自动唤醒，点击可切到 T3 Code`
                          : "等待后台任务完成 · 完成后自动唤醒，点击可切到 T3 Code"
                        : elapsed
                        ? `运行中（已耗时 ${elapsed}）· 点击直达 T3 Code 该具体会话`
                        : "点击直达 T3 Code 该具体会话（自动消红点）"
                      : s.engine === "agy"
                      ? `点击执行 agy -r ${s.id} 接管 Antigravity 会话`
                      : isUnread
                      ? `点击切回原终端或接管刚完成的会话（自动消红点）`
                      : `点击优先切回原终端，无原窗口时执行 claude attach ${s.id}`;
                  const projectLabel =
                    s.engine === "orca" && s.orcaBotName
                      ? `Bot · ${s.orcaBotName}`
                      : extractSessionProjectLabel(s.cwd);
                  const sublabel = floatingBallStatusSublabel(s, clockNowMs);
                  const engineLabel = floatingBallEngineLabel(s.engine, s.orcaSubAgent ?? s.t3Provider);
                  const ctxAlert =
                    s.engine === "t3" &&
                    s.contextUsedTokens != null &&
                    s.contextUsedTokens > 0
                      ? (() => {
                          const st = classifyT3ContextStatus(
                            {
                              provider: s.t3Provider || "",
                              contextUsedTokens: s.contextUsedTokens,
                              idleDays: 0,
                            },
                            contextConfig
                          );
                          const sz = formatContextTokensCompact(s.contextUsedTokens);
                          const cap = formatContextTokensCompact(s.contextMaxTokens);
                          return {
                            status: st,
                            sz,
                            cap,
                            showPill:
                              st === "active_critical" || st === "active_warn",
                          };
                        })()
                      : null;
                  const fullTooltip = [
                    `${s.name || s.id}`,
                    [
                      engineLabel,
                      projectLabel,
                      ctxAlert
                        ? `上下文 ${ctxAlert.sz}${ctxAlert.cap !== "—" ? ` / ${ctxAlert.cap}` : ""}`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · "),
                    s.activeSubagentTitle ? `运行中的子代理 · ${s.activeSubagentTitle}` : null,
                    s.isLive && s.orcaToolName ? `正在执行 · ${s.orcaToolName}` : null,
                    s.waitingTaskTitle ? `等待后台任务 · ${s.waitingTaskTitle}` : null,
                    s.failedSubagentTitle ? `子代理 · ${s.failedSubagentTitle}` : null,
                    rowTooltip,
                  ].filter(Boolean).join("\n");

                  const rowKey = `${s.engine}:${s.id}`;
                  const isPreviewOpen = inlinePreviewKey === rowKey;
                  const openSessionDirect = () => {
                    if (s.engine === "orca") {
                      api.focusOrcaSession({
                        orcaSessionId: s.id,
                        kind: s.orcaKind ?? "chat",
                        worktreeId: s.orcaWorktreeId ?? null,
                        worktreePath: s.orcaWorktreePath || s.cwd,
                        workspaceKind: s.orcaWorkspaceKind ?? null,
                        botName: s.orcaBotName ?? null,
                        terminalHandle: s.orcaTerminalHandle ?? null,
                        sessionTitle: s.name || null,
                      }).then((res) => {
                        if (res.navigated) {
                          if (isUnread) markSessionsReadOptimistic([s.markReadId], true);
                        } else if (res.detail) {
                          showFocusNotice(res.detail);
                        } else if (!res.ok) {
                          showFocusNotice("未能找到运行中的 Orca 窗口");
                        } else {
                          showFocusNotice(`未能确认切到「${s.name || s.id}」，请直接在 Orca 标签栏点选`);
                        }
                      }).catch((err) => {
                        showFocusNotice(`跳转 Orca 失败：${String(err)}`);
                      });
                      return;
                    }
                    if (isUnread) markSessionsReadOptimistic([s.markReadId], true);
                    if (s.engine === "t3") {
                      api.focusT3AppWindow(null, s.cwd, s.id).catch(() => {});
                    } else if (s.engine === "agy") {
                      api.openAgyResumeTerminal(s.cwd ?? "", s.id).catch(() => {});
                    } else if (s.engine === "codex") {
                      api.openCodexResumeTerminal(s.cwd ?? "", s.id).catch(() => {});
                    } else {
                      api
                        .openClaudeAttachTerminal(s.cwd ?? "", s.id, s.sessionId)
                        .catch(() => {});
                    }
                  };

                  return (
                    <div
                      key={rowKey}
                      className={`overflow-hidden rounded-lg transition-colors duration-150 ${
                        isPreviewOpen
                          ? "bg-[var(--fb-row-hover)]"
                          : "bg-transparent hover:bg-[var(--fb-row-hover)]"
                      }`}
                    >
                      <div className="group relative flex w-full items-center">
                        <button
                          type="button"
                          onClick={openSessionDirect}
                          onContextMenu={isUnread ? e => {
                            e.preventDefault();
                            e.stopPropagation();
                            markSessionsReadOptimistic([s.markReadId]);
                          } : undefined}
                          title={fullTooltip}
                          className={`flex w-full min-w-0 cursor-pointer flex-col px-2 text-left focus:outline-none ${
                            twoLineMode ? "py-1.5" : "py-[5px]"
                          }`}
                        >
                          {/* Line 1: Crisp 6px status dot + delicate 400-weight unobstructed title */}
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              className={`h-[6px] w-[6px] shrink-0 rounded-full ${rowUi.dotClass}`}
                            />
                            {!twoLineMode && distinctEngineCount >= 2 && (
                              <span className="-mx-0.5 shrink-0 font-mono text-[9px] leading-none text-[var(--fb-text-muted)]">
                                {floatingBallEngineTag[s.engine]}
                              </span>
                            )}
                            <span className="min-w-0 flex-1 truncate text-[11.5px] leading-[1.35] font-normal tracking-[0.01em] text-[var(--fb-text)] transition-colors group-hover:text-[var(--fb-text-strong)]">
                              {s.name || s.id}
                            </span>
                            {/* Compact 1-line: zero status words — only numeric exceptions */}
                            {!twoLineMode &&
                              rowUi.kind === "rate_limited" &&
                              resetInfo && (
                                <span className="shrink-0 font-mono text-[9.5px] text-fuchsia-500 dark:text-fuchsia-300/90">
                                  {resetInfo.clockText}
                                </span>
                              )}
                            {!twoLineMode && ctxAlert?.showPill && (
                              <span
                                data-testid={`floating-ball-ctx-${s.id}`}
                                className={`shrink-0 rounded px-1 py-0 font-mono text-[9px] ${
                                  ctxAlert.status === "active_critical"
                                    ? "bg-rose-500/18 text-rose-500 dark:text-rose-300"
                                    : "bg-amber-500/16 text-amber-600 dark:text-amber-300"
                                }`}
                              >
                                {ctxAlert.sz}
                              </span>
                            )}
                          </div>

                          {/* Optional Line 2 (Right-click: 双行显示项目名) */}
                          {twoLineMode && (
                            <div className="mt-0.5 flex min-w-0 items-center justify-between gap-2 pl-3.5 text-[10px] leading-tight font-normal">
                              <span className="flex min-w-0 items-center gap-1 truncate">
                                <span className="shrink-0 font-mono text-[var(--fb-text-muted)]">{engineLabel}</span>
                                <span className="text-[var(--fb-text-muted)]/45">·</span>
                                {projectLabel && (
                                  <>
                                    <span className="truncate text-[var(--fb-text-muted)]">
                                      {projectLabel}
                                    </span>
                                    <span className="text-[var(--fb-text-muted)]/45">·</span>
                                  </>
                                )}
                                <span className={`shrink-0 ${sublabel.toneClass}`}>
                                  {sublabel.label}
                                </span>
                              </span>
                              {ctxAlert?.showPill && (
                                <span
                                  data-testid={`floating-ball-ctx-${s.id}`}
                                  title={`当前上下文 ${ctxAlert.sz}${ctxAlert.cap !== "—" ? ` / ${ctxAlert.cap}` : ""} · ${
                                    ctxAlert.status === "active_critical"
                                      ? "已超红线，点击直跳 T3 执行 /compact 或 handoff"
                                      : "已达预警线，点击直跳 T3 查看"
                                  }`}
                                  className={`shrink-0 rounded px-1 py-0 font-mono text-[9px] ${
                                    ctxAlert.status === "active_critical"
                                      ? "bg-rose-500/18 text-rose-500 dark:text-rose-300"
                                      : "bg-amber-500/16 text-amber-600 dark:text-amber-300"
                                  }`}
                                >
                                  {ctxAlert.sz}
                                </span>
                              )}
                            </div>
                          )}
                        </button>

                        {/* Hover-Only Action Overlay (blends seamlessly into smoked glass) */}
                        <div className="pointer-events-none absolute inset-y-0.5 right-0.5 flex items-center gap-0.5 rounded-md bg-[var(--fb-overlay-bg)] pr-0.5 pl-1.5 opacity-0 transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100">
                          {!["working", "waiting", "running", "in_progress"].includes(s.state) && !(s.isLive && s.state === "blocked") && (
                            <button type="button" disabled={archiving}
                              className="rounded px-1 text-[10px] text-[var(--fb-text-muted)] hover:text-[var(--accent)] disabled:opacity-50"
                              onClick={(e) => { e.stopPropagation(); void archiveSession(s); }}>
                              归档
                            </button>
                          )}
                          <button
                            type="button"
                            data-testid={`floating-ball-preview-${s.id}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleToggleInlinePreview(s);
                            }}
                            title={
                              isPreviewOpen
                                ? "收起原地微预览"
                                : "原地展开 AI 最后一条结论/提问（免弹主窗口）"
                            }
                            aria-label="原地微预览"
                            className={`flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded transition focus:outline-none ${
                              isPreviewOpen
                                ? "text-[var(--accent)]"
                                : "text-[var(--fb-text-muted)] hover:text-[var(--fb-text-strong)]"
                            }`}
                          >
                            <Eye className="h-3 w-3" />
                          </button>
                          {!(s.isLive && (s.state === "working" || s.state === "waiting" || s.state === "blocked")) && (
                            <button
                              type="button"
                              data-testid={`floating-ball-closeout-${s.id}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (isUnread) {
                                  markSessionsReadOptimistic([s.markReadId]);
                                }
                                const payload = {
                                  engine: s.engine,
                                  sessionName: s.name,
                                  projectPath: s.cwd,
                                  isRunning: false,
                                  ...(s.engine === "t3"
                                    ? { t3ThreadId: s.id }
                                    : s.engine === "claude"
                                    ? { sessionId: s.sessionId ?? null, jobId: s.id }
                                    : { sessionId: s.id }),
                                };
                                api
                                  .floatingBallOpenSessionProgress(payload)
                                  .catch(() => {});
                              }}
                              title="一键收尾：唤起主窗口记进展、勾待改并收口该会话"
                              aria-label="一键收尾"
                              className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded text-[var(--fb-text-muted)] transition hover:text-emerald-500 dark:hover:text-emerald-300 focus:outline-none"
                            >
                              <FileCheck2 className="h-3 w-3" />
                            </button>
                          )}
                          {isSticky && rowUi.kind === "pending_decision" ? (
                            <button
                              type="button"
                              data-testid={`floating-ball-dismiss-${s.id}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                dismissStickyIssueOptimistic(s);
                              }}
                              title="标记已处理（移出待拍板，不再提醒）"
                              aria-label="标记已处理"
                              className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded text-[var(--fb-text-muted)] transition hover:text-emerald-500 dark:hover:text-emerald-300 focus:outline-none"
                            >
                              <Check className="h-3 w-3" />
                            </button>
                          ) : isSticky &&
                            (rowUi.kind === "rate_limited" ||
                              rowUi.kind === "rate_limit_ready" ||
                              rowUi.kind === "failed") ? (
                            <button
                              type="button"
                              data-testid={`floating-ball-dismiss-${s.id}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                dismissStickyIssueOptimistic(s);
                              }}
                              title="忽略此受限/出错常驻提醒"
                              aria-label="忽略异常提醒"
                              className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded text-[var(--fb-text-muted)] transition hover:text-rose-500 dark:hover:text-rose-300 focus:outline-none"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          ) : isUnread ? (
                            <button
                              type="button"
                              data-testid={`floating-ball-mark-read-${s.id}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (s.isStickyIssue && s.needsReply) {
                                  dismissStickyIssueOptimistic(s);
                                } else {
                                  markSessionsReadOptimistic([s.markReadId]);
                                }
                              }}
                              title={
                                s.isStickyIssue && s.needsReply
                                  ? "标记已处理（移出待回复）"
                                  : "标记已读（清除红点）"
                              }
                              aria-label="标记已读"
                              className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded text-[var(--fb-text-muted)] transition hover:text-emerald-500 dark:hover:text-emerald-300 focus:outline-none"
                            >
                              <Check className="h-3 w-3" />
                            </button>
                          ) : null}
                        </div>
                      </div>

                      {/* In-Place Accordion Micro-Preview */}
                      {isPreviewOpen && (
                        <div
                          data-testid={`floating-ball-inline-preview-${s.id}`}
                          className="border-t border-[var(--fb-divider)] bg-[var(--fb-preview-bg)] px-2.5 py-2 text-[10.5px] font-normal"
                        >
                          <div className="mb-1 flex items-center justify-between gap-2 text-[9.5px] text-[var(--fb-text-muted)]">
                            <span className="truncate">
                              {[
                                engineLabel,
                                inlinePreviewData?.meta || projectLabel,
                                sublabel.label,
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </span>
                            <button
                              type="button"
                              onClick={closeInlinePreview}
                              className="shrink-0 text-[var(--fb-text-muted)] hover:text-[var(--fb-text-strong)]"
                            >
                              收起
                            </button>
                          </div>
                          {inlinePreviewData?.loading ? (
                            <div className="flex items-center gap-1.5 py-1.5 text-[var(--fb-text-muted)]">
                              <Loader2 className="h-3 w-3 animate-spin" />
                              <span>正在读取最新回复...</span>
                            </div>
                          ) : inlinePreviewData?.error ? (
                            <p className="text-rose-500 dark:text-rose-300">
                              {inlinePreviewData.error}
                            </p>
                          ) : (
                            <p className="line-clamp-4 leading-relaxed whitespace-pre-wrap text-[var(--fb-text)]">
                              {inlinePreviewData?.text}
                            </p>
                          )}
                          <div className="mt-1.5 flex items-center justify-end gap-2.5 text-[10px]">
                            {s.engine === "t3" && (
                              <button
                                type="button"
                                onClick={() => {
                                  setInlinePreviewKey(null);
                                  setInlinePreviewData(null);
                                  api
                                    .floatingBallOpenT3ThreadPreview(s.id)
                                    .catch(() => {});
                                }}
                                className="text-[var(--fb-text-muted)] hover:text-[var(--fb-text-strong)] hover:underline"
                              >
                                主窗详情
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                setInlinePreviewKey(null);
                                setInlinePreviewData(null);
                                openSessionDirect();
                              }}
                              className="inline-flex items-center gap-0.5 text-[var(--accent)] hover:underline"
                            >
                              直达会话
                              <ArrowUpRight className="h-2.5 w-2.5" />
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {hasFooterBar && (
                <div className="mt-1 flex items-center gap-1 border-t border-[var(--fb-divider)] pt-1">
                  {canToggleExpand && (
                    <button
                      type="button"
                      data-testid="floating-ball-expand-toggle"
                      onClick={() => setListExpanded((v) => !v)}
                      className="flex min-w-0 flex-1 cursor-pointer items-center justify-center gap-1 rounded-md px-2 py-1 text-[10px] font-normal text-[var(--fb-text-muted)] transition hover:bg-[var(--fb-row-hover)] hover:text-[var(--fb-text-strong)] focus:outline-none"
                    >
                      {overflowCount > 0 ? (
                        <>
                          <ChevronDown className="h-3 w-3 shrink-0" />
                          <span className="truncate">
                            展开其余 {overflowCount} 条
                          </span>
                        </>
                      ) : (
                        <>
                          <ChevronUp className="h-3 w-3 shrink-0" />
                          <span className="truncate">
                            收起（前 {maxItems} 条）
                          </span>
                        </>
                      )}
                    </button>
                  )}
                  {displayedUnreadDoneCount >= 2 && (
                    <button
                      type="button"
                      data-testid="floating-ball-mark-all-read"
                      onClick={() => {
                        markAllSessionsReadOptimistic();
                      }}
                      title="清除全部未读红点"
                      className={`inline-flex shrink-0 cursor-pointer items-center justify-center gap-1 rounded-md px-2 py-1 text-[10px] font-normal text-rose-500 transition hover:bg-rose-500/12 dark:text-rose-300/90 focus:outline-none ${
                        canToggleExpand ? "" : "flex-1"
                      }`}
                    >
                      <CheckCheck className="h-3 w-3" />
                      全标已读
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
